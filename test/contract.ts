import { randomUUID } from "node:crypto";
import "./helpers/localtest.ts";
import {
	CreateTopicCommand,
	SNSClient,
	SubscribeCommand,
} from "@aws-sdk/client-sns";
import {
	CreateQueueCommand,
	DeleteMessageCommand,
	GetQueueAttributesCommand,
	ReceiveMessageCommand,
	SQSClient,
} from "@aws-sdk/client-sqs";
import { type Test, test } from "tap";
import { MiniSNSClient, type SNSClientLike } from "../src/index.ts";
import { FakeSNSClient } from "../src/testing.ts";

const topicArn = "arn:aws:sns:eu-central-1:000000000000:test";
const queueArn = "arn:aws:sqs:eu-central-1:000000000000:test-queue";

type Target = {
	client: SNSClientLike;
	topicArn: string;
	receive(expected: string): Promise<string | undefined>;
	receiveEnvelope(expected: string): Promise<string | undefined>;
	close(): Promise<void>;
};

const fakeTarget = async (): Promise<Target> => {
	const bodies: string[] = [];
	const envelopes: string[] = [];
	const client = new FakeSNSClient();
	client.subscribe(
		topicArn,
		{
			async sendMessage(_queue, message) {
				bodies.push(message.MessageBody);
			},
		},
		queueArn,
		{ rawMessageDelivery: true },
	);
	client.subscribe(
		topicArn,
		{
			async sendMessage(_queue, message) {
				envelopes.push(message.MessageBody);
			},
		},
		`${queueArn}-envelope`,
	);
	return {
		client,
		topicArn,
		receive: async () => bodies.shift(),
		receiveEnvelope: async (expected) =>
			envelopes.find((body) => JSON.parse(body).Message === expected),
		close: async () => {
			await client.destroy();
		},
	};
};

// Own topic and queue: integration.ts drains test-queue in parallel.
let resources:
	| Promise<{ topicArn: string; queueUrl: string; envelopeQueueUrl: string }>
	| undefined;
const contractResources = () => {
	resources ??= (async () => {
		const config = {
			endpoint: process.env.LOCALSTACK_ENDPOINT,
			region: "eu-central-1",
		};
		const sns = new SNSClient(config);
		const sqs = new SQSClient(config);
		const { TopicArn } = await sns.send(
			new CreateTopicCommand({ Name: "contract" }),
		);
		const { QueueUrl } = await sqs.send(
			new CreateQueueCommand({ QueueName: "contract-queue" }),
		);
		const { Attributes } = await sqs.send(
			new GetQueueAttributesCommand({
				QueueUrl,
				AttributeNames: ["QueueArn"],
			}),
		);
		await sns.send(
			new SubscribeCommand({
				TopicArn,
				Protocol: "sqs",
				Endpoint: Attributes?.QueueArn,
				Attributes: { RawMessageDelivery: "true" },
			}),
		);
		// Second, non-raw subscription: receives the SNS JSON envelope.
		const envelopeQueue = await sqs.send(
			new CreateQueueCommand({ QueueName: "contract-envelope-queue" }),
		);
		const envelopeAttributes = await sqs.send(
			new GetQueueAttributesCommand({
				QueueUrl: envelopeQueue.QueueUrl,
				AttributeNames: ["QueueArn"],
			}),
		);
		await sns.send(
			new SubscribeCommand({
				TopicArn,
				Protocol: "sqs",
				Endpoint: envelopeAttributes.Attributes?.QueueArn,
			}),
		);
		sns.destroy();
		sqs.destroy();
		return {
			topicArn: TopicArn as string,
			queueUrl: QueueUrl as string,
			envelopeQueueUrl: envelopeQueue.QueueUrl as string,
		};
	})();
	return resources;
};

const localstackTarget = async (): Promise<Target> => {
	const { topicArn, queueUrl, envelopeQueueUrl } = await contractResources();
	const client = new MiniSNSClient(
		"eu-central-1",
		process.env.LOCALSTACK_ENDPOINT,
	);
	const sqs = new SQSClient({
		endpoint: process.env.LOCALSTACK_ENDPOINT,
		region: "eu-central-1",
	});
	const poll = async (
		url: string,
		matches: (body: string) => boolean,
	): Promise<string | undefined> => {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const res = await sqs.send(
				new ReceiveMessageCommand({
					QueueUrl: url,
					WaitTimeSeconds: 2,
					MaxNumberOfMessages: 10,
				}),
			);
			for (const msg of res.Messages ?? []) {
				await sqs.send(
					new DeleteMessageCommand({
						QueueUrl: url,
						ReceiptHandle: msg.ReceiptHandle,
					}),
				);
				if (msg.Body !== undefined && matches(msg.Body)) return msg.Body;
			}
		}
		return undefined;
	};
	return {
		client,
		topicArn,
		receive: (expected) => poll(queueUrl, (body) => body === expected),
		receiveEnvelope: (expected) =>
			poll(envelopeQueueUrl, (body) => {
				try {
					return JSON.parse(body).Message === expected;
				} catch {
					return false;
				}
			}),
		async close() {
			await client.destroy();
			sqs.destroy();
		},
	};
};

async function contractSuite(
	t: Test,
	name: string,
	factory: () => Promise<Target>,
) {
	await t.test(name, async (t) => {
		let target: Target;
		t.beforeEach(async () => {
			target = await factory();
		});
		t.afterEach(async () => {
			await target.close();
		});

		await t.test("publishMessage", async (t) => {
			const result = await target.client.publishMessage({
				Message: "Hello World!",
				TopicArn: target.topicArn,
			});
			t.type(result.MessageId, "string");
			t.ok(result.MessageId?.length);
		});

		await t.test("publishMessage with String attribute", async (t) => {
			const result = await target.client.publishMessage({
				Message: "Hello World!",
				TopicArn: target.topicArn,
				MessageAttributes: {
					test: { DataType: "String", StringValue: "test-value" },
				},
			});
			t.type(result.MessageId, "string");
			t.ok(result.MessageId?.length);
		});

		await t.test("publishMessage with Binary attribute", async (t) => {
			const result = await target.client.publishMessage({
				Message: "Hello World!",
				TopicArn: target.topicArn,
				MessageAttributes: {
					test: {
						DataType: "Binary",
						BinaryValue: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
					},
				},
			});
			t.type(result.MessageId, "string");
			t.ok(result.MessageId?.length);
		});

		for (const size of [1, 2, 15]) {
			await t.test(`publishMessageBatch ${size} entries`, async (t) => {
				const ids = Array.from({ length: size }, () => randomUUID());
				const result = await target.client.publishMessageBatch({
					TopicArn: target.topicArn,
					PublishBatchRequestEntries: ids.map((Id, i) => ({
						Id,
						Message: `Hello World ${i}!`,
					})),
				});
				t.equal(result.Successful?.length, size);
				t.same(
					result.Successful?.map((e) => e.Id),
					ids,
				);
				for (const entry of result.Successful ?? []) {
					t.type(entry.MessageId, "string");
					t.ok(entry.MessageId?.length);
				}
				t.equal(result.Failed, undefined);
			});
		}

		await t.test("delivers raw body to subscribed queue", async (t) => {
			const body = `contract-${randomUUID()}`;
			const result = await target.client.publishMessage({
				Message: body,
				TopicArn: target.topicArn,
			});
			t.type(result.MessageId, "string");
			t.equal(await target.receive(body), body);
		});

		await t.test("delivers SNS envelope to non-raw queue", async (t) => {
			const body = `envelope-${randomUUID()}`;
			const subject = `subject-${randomUUID()}`;
			const result = await target.client.publishMessage({
				Message: body,
				Subject: subject,
				TopicArn: target.topicArn,
				MessageAttributes: {
					str: { DataType: "String", StringValue: "value" },
					num: { DataType: "Number", StringValue: "42" },
					bin: {
						DataType: "Binary",
						BinaryValue: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
					},
				},
			});
			const raw = await target.receiveEnvelope(body);
			t.type(raw, "string");
			const envelope = JSON.parse(raw as string);
			t.equal(envelope.Type, "Notification");
			t.equal(envelope.MessageId, result.MessageId);
			t.equal(envelope.TopicArn, target.topicArn);
			t.equal(envelope.Message, body);
			t.equal(envelope.Subject, subject);
			t.ok(!Number.isNaN(Date.parse(envelope.Timestamp)));
			t.same(envelope.MessageAttributes, {
				str: { Type: "String", Value: "value" },
				num: { Type: "Number", Value: "42" },
				bin: { Type: "Binary", Value: "3q2+7w==" },
			});
		});
	});
}

test("SNSClientLike contract", async (t) => {
	await contractSuite(t, "FakeSNSClient", fakeTarget);
	await contractSuite(t, "MiniSNSClient (LocalStack)", localstackTarget);
});
