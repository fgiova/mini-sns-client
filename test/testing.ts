import { AssertionError } from "node:assert";
import { test } from "tap";
import type { PublishBatchRequestEntry, PublishMessage } from "../src/index.ts";
import { FakeSNSClient, type SQSSendTarget } from "../src/testing.ts";

const topic = "arn:aws:sns:eu-central-1:000000000000:test";
const fifoTopic = "arn:aws:sns:eu-central-1:000000000000:test.fifo";
const queue = "arn:aws:sqs:eu-central-1:000000000000:queue";
const uuidRegex =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Sent = Parameters<SQSSendTarget["sendMessage"]>[1];

const makeTarget = () => {
	const sent: { queue: string; msg: Sent }[] = [];
	const target: SQSSendTarget & { sent: typeof sent } = {
		sent,
		async sendMessage(q, m) {
			sent.push({ queue: q, msg: m });
			return {};
		},
	};
	return target;
};

test("FakeSNSClient", async (t) => {
	t.test("publishMessage records per topic and returns copies", async (t) => {
		const client = new FakeSNSClient();
		const payload: PublishMessage = { TopicArn: topic, Message: "hello" };
		const result = await client.publishMessage(payload);
		t.match(result.MessageId, uuidRegex);
		t.equal(result.SequenceNumber, undefined);
		t.same(payload, { TopicArn: topic, Message: "hello" });

		const list = client.published(topic);
		t.same(list, [{ TopicArn: topic, Message: "hello" }]);
		list[0].Message = "mutated";
		list.push({ Message: "x" });
		t.same(client.published(topic), [{ TopicArn: topic, Message: "hello" }]);
		t.same(client.published("unknown"), []);
	});

	t.test("topic key falls back to TargetArn, PhoneNumber, empty", async (t) => {
		const client = new FakeSNSClient();
		await client.publishMessage({ TargetArn: "target", Message: "a" });
		await client.publishMessage({ PhoneNumber: "+391", Message: "b" });
		await client.publishMessage({ Message: "c" });
		t.equal(client.published("target").length, 1);
		t.equal(client.published("+391").length, 1);
		t.equal(client.published("").length, 1);
	});

	t.test("SequenceNumber only on fifo topics and increasing", async (t) => {
		const client = new FakeSNSClient();
		const a = await client.publishMessage({
			TopicArn: fifoTopic,
			Message: "1",
		});
		const b = await client.publishMessage({
			TopicArn: fifoTopic,
			Message: "2",
		});
		t.ok(a.SequenceNumber);
		t.ok(b.SequenceNumber);
		t.ok(
			BigInt(b.SequenceNumber as string) > BigInt(a.SequenceNumber as string),
		);
	});

	t.test("publishMessageBatch", async (t) => {
		const client = new FakeSNSClient();
		const result = await client.publishMessageBatch({
			TopicArn: topic,
			PublishBatchRequestEntries: [
				{ Id: "one", Message: "1" },
				{ Message: "2" } as PublishBatchRequestEntry,
			],
		});
		t.equal(result.Failed, undefined);
		t.equal(result.Successful?.length, 2);
		t.equal(result.Successful?.[0].Id, "one");
		t.match(result.Successful?.[0].MessageId, uuidRegex);
		t.match(result.Successful?.[1].Id, uuidRegex);
		t.equal(result.Successful?.[0].SequenceNumber, undefined);
		const published = client.published(topic);
		t.equal(published.length, 2);
		t.equal(published[0].TopicArn, topic);
		t.equal(published[0].Message, "1");
	});

	t.test("publishMessageBatch empty entries", async (t) => {
		const client = new FakeSNSClient();
		t.same(
			await client.publishMessageBatch({
				TopicArn: topic,
				PublishBatchRequestEntries: [],
			}),
			{},
		);
		t.same(
			await client.publishMessageBatch({
				TopicArn: topic,
			} as unknown as Parameters<FakeSNSClient["publishMessageBatch"]>[0]),
			{},
		);
	});

	t.test("publishMessageBatch fifo sequence numbers", async (t) => {
		const client = new FakeSNSClient();
		const result = await client.publishMessageBatch({
			TopicArn: fifoTopic,
			PublishBatchRequestEntries: [
				{ Id: "a", Message: "1" },
				{ Id: "b", Message: "2" },
			],
		});
		const [a, b] = result.Successful ?? [];
		t.ok(a.SequenceNumber);
		t.ok(
			BigInt(b.SequenceNumber as string) > BigInt(a.SequenceNumber as string),
		);
	});

	t.test("failNext on publishMessage", async (t) => {
		const client = new FakeSNSClient();
		const e1 = new Error("first");
		const e2 = new Error("second");
		client.failNext("publishMessage", e1);
		client.failNext("publishMessage", e2);
		await t.rejects(
			client.publishMessage({ TopicArn: topic, Message: "x" }),
			e1,
		);
		await t.rejects(
			client.publishMessage({ TopicArn: topic, Message: "x" }),
			e2,
		);
		t.same(client.published(topic), []);
		await client.publishMessage({ TopicArn: topic, Message: "ok" });
		t.equal(client.published(topic).length, 1);
	});

	t.test("failNext on publishMessageBatch", async (t) => {
		const client = new FakeSNSClient();
		const err = new Error("batch");
		client.failNext("publishMessageBatch", err);
		const batch = {
			TopicArn: topic,
			PublishBatchRequestEntries: [{ Id: "a", Message: "1" }],
		};
		await t.rejects(client.publishMessageBatch(batch), err);
		t.same(client.published(topic), []);
		// publishMessage unaffected
		await client.publishMessage({ TopicArn: topic, Message: "x" });
		const ok = await client.publishMessageBatch(batch);
		t.equal(ok.Successful?.length, 1);
	});

	t.test("failNextEntries", async (t) => {
		const client = new FakeSNSClient();
		client.failNextEntries((m) => m.Message === "bad", {
			Code: "InvalidParameter",
			Message: "nope",
			SenderFault: true,
		});
		const batch = {
			TopicArn: topic,
			PublishBatchRequestEntries: [
				{ Id: "good", Message: "good" },
				{ Id: "bad", Message: "bad" },
			],
		};
		const result = await client.publishMessageBatch(batch);
		t.same(result.Failed, [
			{
				Id: "bad",
				Code: "InvalidParameter",
				Message: "nope",
				SenderFault: true,
			},
		]);
		t.equal(result.Successful?.length, 1);
		t.same(
			client.published(topic).map((m) => m.Message),
			["good"],
		);

		// rules apply only to next batch
		const second = await client.publishMessageBatch(batch);
		t.equal(second.Failed, undefined);
		t.equal(second.Successful?.length, 2);
	});

	t.test("failNextEntries two rules, each own entry", async (t) => {
		const client = new FakeSNSClient();
		client.failNextEntries((m) => m.Message === "a", {
			Code: "CodeA",
			Message: "a",
			SenderFault: true,
		});
		client.failNextEntries((m) => m.Message === "b", {
			Code: "CodeB",
			Message: "b",
			SenderFault: false,
		});
		const result = await client.publishMessageBatch({
			TopicArn: topic,
			PublishBatchRequestEntries: [
				{ Id: "a", Message: "a" },
				{ Id: "b", Message: "b" },
				{ Id: "c", Message: "c" },
			],
		});
		t.same(result.Failed, [
			{ Id: "a", Code: "CodeA", Message: "a", SenderFault: true },
			{ Id: "b", Code: "CodeB", Message: "b", SenderFault: false },
		]);
		t.equal(result.Successful?.length, 1);
	});

	t.test("failNextEntries first matching rule wins", async (t) => {
		const client = new FakeSNSClient();
		client.failNextEntries((m) => m.Message === "x", {
			Code: "First",
			Message: "first",
			SenderFault: true,
		});
		client.failNextEntries((m) => m.Message === "x", {
			Code: "Second",
			Message: "second",
			SenderFault: true,
		});
		const result = await client.publishMessageBatch({
			TopicArn: topic,
			PublishBatchRequestEntries: [{ Id: "x", Message: "x" }],
		});
		t.equal(result.Failed?.length, 1);
		t.equal(result.Failed?.[0].Code, "First");
	});

	t.test("failNextEntries rules survive a failNext batch throw", async (t) => {
		const client = new FakeSNSClient();
		const err = new Error("batch");
		client.failNext("publishMessageBatch", err);
		client.failNextEntries((m) => m.Message === "bad", {
			Code: "InvalidParameter",
			Message: "nope",
			SenderFault: true,
		});
		const batch = {
			TopicArn: topic,
			PublishBatchRequestEntries: [
				{ Id: "good", Message: "good" },
				{ Id: "bad", Message: "bad" },
			],
		};
		await t.rejects(client.publishMessageBatch(batch), err);
		const result = await client.publishMessageBatch(batch);
		t.equal(result.Failed?.length, 1);
		t.equal(result.Failed?.[0].Id, "bad");
		t.equal(result.Successful?.length, 1);
	});

	t.test("failNextEntries unmatched rules are discarded", async (t) => {
		const client = new FakeSNSClient();
		client.failNextEntries((m) => m.Message === "bad", {
			Code: "InvalidParameter",
			Message: "nope",
			SenderFault: true,
		});
		const first = await client.publishMessageBatch({
			TopicArn: topic,
			PublishBatchRequestEntries: [{ Id: "good", Message: "good" }],
		});
		t.equal(first.Failed, undefined);
		const second = await client.publishMessageBatch({
			TopicArn: topic,
			PublishBatchRequestEntries: [{ Id: "bad", Message: "bad" }],
		});
		t.equal(second.Failed, undefined);
		t.equal(second.Successful?.length, 1);
	});

	t.test("assertPublished", async (t) => {
		const client = new FakeSNSClient();
		t.throws(() => client.assertPublished(topic), AssertionError);
		await client.publishMessage({ TopicArn: topic, Message: "hello" });
		t.doesNotThrow(() => client.assertPublished(topic));
		t.doesNotThrow(() =>
			client.assertPublished(topic, (m) => m.Message === "hello"),
		);
		t.throws(
			() => client.assertPublished(topic, (m) => m.Message === "other"),
			AssertionError,
		);
	});

	t.test("assertPublishedTimes", async (t) => {
		const client = new FakeSNSClient();
		t.doesNotThrow(() => client.assertPublishedTimes("unknown", 0));
		t.throws(() => client.assertPublishedTimes("unknown", 1), AssertionError);
		await client.publishMessage({ TopicArn: topic, Message: "1" });
		await client.publishMessage({ TopicArn: topic, Message: "2" });
		t.doesNotThrow(() => client.assertPublishedTimes(topic, 2));
		t.throws(() => client.assertPublishedTimes(topic, 1), AssertionError);
	});

	t.test("assertNothingPublished", async (t) => {
		const client = new FakeSNSClient();
		t.doesNotThrow(() => client.assertNothingPublished());
		t.doesNotThrow(() => client.assertNothingPublished(topic));
		await client.publishMessage({ TopicArn: topic, Message: "1" });
		t.throws(() => client.assertNothingPublished(), AssertionError);
		t.throws(() => client.assertNothingPublished(topic), AssertionError);
		t.doesNotThrow(() => client.assertNothingPublished("other"));
	});

	t.test("assertNothingPublished with empty topic key", async (t) => {
		const client = new FakeSNSClient();
		await client.publishMessage({ TopicArn: topic, Message: "1" });
		t.doesNotThrow(() => client.assertNothingPublished(""));
		await client.publishMessage({ Message: "no topic" } as PublishMessage);
		t.throws(() => client.assertNothingPublished(""), AssertionError);
	});

	t.test("subscribe non-raw envelope", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		client.subscribe(topic, target, queue);
		const result = await client.publishMessage({
			TopicArn: topic,
			Message: "hello",
			Subject: "subj",
			MessageGroupId: "group",
			MessageDeduplicationId: "dedup",
			MessageAttributes: {
				str: { DataType: "String", StringValue: "value" },
				bin: { DataType: "Binary", BinaryValue: Buffer.from("bytes") },
			},
		});
		t.equal(target.sent.length, 1);
		t.equal(target.sent[0].queue, queue);
		const { msg } = target.sent[0];
		t.equal(msg.MessageGroupId, "group");
		t.equal(msg.MessageDeduplicationId, "dedup");
		t.equal(msg.MessageAttributes, undefined);
		const body = JSON.parse(msg.MessageBody);
		t.equal(body.Type, "Notification");
		t.equal(body.MessageId, result.MessageId);
		t.equal(body.TopicArn, topic);
		t.equal(body.Message, "hello");
		t.equal(body.Subject, "subj");
		t.equal(new Date(body.Timestamp).toISOString(), body.Timestamp);
		t.same(body.MessageAttributes, {
			str: { Type: "String", Value: "value" },
			bin: { Type: "Binary", Value: Buffer.from("bytes").toString("base64") },
		});
	});

	t.test("subscribe binary attribute without value", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		client.subscribe(topic, target, queue, { rawMessageDelivery: false });
		await client.publishMessage({
			TopicArn: topic,
			Message: "m",
			MessageAttributes: { bin: { DataType: "Binary" } },
		});
		const body = JSON.parse(target.sent[0].msg.MessageBody);
		t.same(body.MessageAttributes, { bin: { Type: "Binary", Value: "" } });
	});

	t.test("subscribe non-raw without attributes", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		client.subscribe(topic, target, queue);
		await client.publishMessage({ TopicArn: topic, Message: "m" });
		const { msg } = target.sent[0];
		const body = JSON.parse(msg.MessageBody);
		t.equal(body.MessageAttributes, undefined);
		t.equal(msg.MessageGroupId, undefined);
		t.equal(msg.MessageDeduplicationId, undefined);
	});

	t.test("subscribe raw", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		client.subscribe(topic, target, queue, { rawMessageDelivery: true });
		await client.publishMessage({
			TopicArn: topic,
			Message: "plain",
			MessageAttributes: {
				str: { DataType: "String", StringValue: "value" },
			},
		});
		await client.publishMessage({ TopicArn: topic, Message: "no attrs" });
		await client.publishMessage({ TopicArn: topic } as PublishMessage);
		t.equal(target.sent[0].msg.MessageBody, "plain");
		t.same(target.sent[0].msg.MessageAttributes, {
			str: { DataType: "String", StringValue: "value" },
		});
		t.equal(target.sent[1].msg.MessageBody, "no attrs");
		t.equal(target.sent[1].msg.MessageAttributes, undefined);
		t.equal(target.sent[2].msg.MessageBody, "");
	});

	t.test("subscribe fan-out from batch", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		client.subscribe(topic, target, queue, { rawMessageDelivery: true });
		await client.publishMessageBatch({
			TopicArn: topic,
			PublishBatchRequestEntries: [
				{ Id: "a", Message: "1", MessageGroupId: "g" },
				{ Id: "b", Message: "2" },
			],
		});
		t.same(
			target.sent.map((s) => s.msg.MessageBody),
			["1", "2"],
		);
		t.equal(target.sent[0].msg.MessageGroupId, "g");
	});

	t.test("subscribe two subscriptions on same topic", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		const queue2 = "arn:aws:sqs:eu-central-1:000000000000:queue2";
		client.subscribe(topic, target, queue);
		client.subscribe(topic, target, queue2);
		await client.publishMessage({ TopicArn: topic, Message: "hello" });
		t.same(target.sent.map((s) => s.queue).sort(), [queue, queue2].sort());
	});

	t.test("subscribe other topic receives nothing", async (t) => {
		const client = new FakeSNSClient();
		const target = makeTarget();
		client.subscribe(`${topic}-b`, target, queue);
		await client.publishMessage({ TopicArn: topic, Message: "hello" });
		t.equal(target.sent.length, 0);
	});

	t.test("subscribe rejecting target propagates but records", async (t) => {
		const client = new FakeSNSClient();
		const err = new Error("sqs down");
		const target: SQSSendTarget = {
			async sendMessage() {
				throw err;
			},
		};
		client.subscribe(topic, target, queue);
		await t.rejects(
			client.publishMessage({ TopicArn: topic, Message: "hello" }),
			err,
		);
		t.equal(client.published(topic).length, 1);
		t.equal(client.published(topic)[0].Message, "hello");
	});

	t.test("destroy resolves like MiniSNSClient", async (t) => {
		const client = new FakeSNSClient();
		t.same(await client.destroy(), [undefined, undefined]);
		t.same(await client.destroy(false), [undefined, true]);
	});
});
