import assert from "node:assert";
import { randomUUID } from "node:crypto";
import type {
	BatchResultErrorEntry,
	MessageAttributeValue,
	PublishBatchMessage,
	PublishBatchResponse,
	PublishMessage,
	PublishResponse,
	SNSClientLike,
} from "./index.ts";

export interface SQSSendTarget {
	sendMessage(
		queueARN: string,
		message: {
			MessageBody: string;
			MessageAttributes?: Record<string, MessageAttributeValue>;
			MessageGroupId?: string;
			MessageDeduplicationId?: string;
		},
	): Promise<unknown>;
}

export interface SubscribeOptions {
	rawMessageDelivery?: boolean;
}

export type FakeSNSMethod = "publishMessage" | "publishMessageBatch";

export type EntryFailure = Omit<BatchResultErrorEntry, "Id">;

interface Subscription {
	target: SQSSendTarget;
	queueARN: string;
	raw: boolean;
}

const topicKey = (message: PublishMessage) =>
	message.TopicArn ?? message.TargetArn ?? message.PhoneNumber ?? "";

export class FakeSNSClient implements SNSClientLike {
	private readonly messages = new Map<string, PublishMessage[]>();
	private readonly subscriptions = new Map<string, Subscription[]>();
	private readonly failures = new Map<FakeSNSMethod, Error[]>();
	private entryFailures: {
		predicate: (message: PublishMessage) => boolean;
		error: EntryFailure;
	}[] = [];
	// SequenceNumber for .fifo topics: AWS returns a 20-digit, increasing number,
	// beyond Number.MAX_SAFE_INTEGER, hence a bigint starting at 10^19.
	private sequence = 10_000_000_000_000_000_000n;

	async publishMessage(payload: PublishMessage): Promise<PublishResponse> {
		this.throwIfFailing("publishMessage");
		const message = structuredClone(payload);
		const result = this.nextIds(topicKey(message));
		await this.record(message, result.MessageId);
		return result;
	}

	async publishMessageBatch(
		payload: PublishBatchMessage,
	): Promise<PublishBatchResponse> {
		this.throwIfFailing("publishMessageBatch");
		const rules = this.entryFailures;
		this.entryFailures = [];
		const response: PublishBatchResponse = {};

		for (const entry of payload.PublishBatchRequestEntries ?? []) {
			const { Id = randomUUID(), ...rest } = structuredClone(entry);
			const message: PublishMessage = { ...rest, TopicArn: payload.TopicArn };
			const rule = rules.find((r) => r.predicate(message));
			if (rule) {
				response.Failed ??= [];
				response.Failed.push({ ...rule.error, Id });
				continue;
			}
			const result = this.nextIds(topicKey(message));
			await this.record(message, result.MessageId);
			response.Successful ??= [];
			response.Successful.push({ Id, ...result });
		}
		return response;
	}

	// biome-ignore lint/suspicious/noConfusingVoidType: mirrors the Promise.all result of MiniSNSClient.destroy
	async destroy(signer = true): Promise<[void, boolean | void]> {
		return [undefined, signer ? undefined : true];
	}

	published(topicARN: string): PublishMessage[] {
		return structuredClone(this.messages.get(topicARN) ?? []);
	}

	assertPublished(
		topicARN: string,
		predicate?: (message: PublishMessage) => boolean,
	) {
		const messages = this.messages.get(topicARN) ?? [];
		const matching = predicate ? messages.filter(predicate) : messages;
		assert.ok(
			matching.length > 0,
			`Expected a message published to ${topicARN}${predicate ? " matching the predicate" : ""}; ${messages.length} published there`,
		);
	}

	assertPublishedTimes(topicARN: string, times: number) {
		const count = this.messages.get(topicARN)?.length ?? 0;
		assert.strictEqual(
			count,
			times,
			`Expected ${times} messages published to ${topicARN}, got ${count}`,
		);
	}

	assertNothingPublished(topicARN?: string) {
		const topics =
			topicARN !== undefined ? [topicARN] : [...this.messages.keys()];
		const dirty = topics.filter((t) => this.messages.get(t)?.length);
		assert.deepStrictEqual(
			dirty,
			[],
			`Expected nothing published, got messages on: ${dirty.join(", ")}`,
		);
	}

	failNext(method: FakeSNSMethod, error: Error) {
		const queue = this.failures.get(method) ?? [];
		queue.push(error);
		this.failures.set(method, queue);
	}

	failNextEntries(
		predicate: (message: PublishMessage) => boolean,
		error: EntryFailure,
	) {
		this.entryFailures.push({ predicate, error });
	}

	subscribe(
		topicARN: string,
		target: SQSSendTarget,
		queueARN: string,
		options: SubscribeOptions = {},
	) {
		const subscriptions = this.subscriptions.get(topicARN) ?? [];
		subscriptions.push({
			target,
			queueARN,
			raw: options.rawMessageDelivery ?? false,
		});
		this.subscriptions.set(topicARN, subscriptions);
	}

	private throwIfFailing(method: FakeSNSMethod) {
		const error = this.failures.get(method)?.shift();
		if (error) throw error;
	}

	private nextIds(topicARN: string) {
		const result: { MessageId: string; SequenceNumber?: string } = {
			MessageId: randomUUID(),
		};
		if (topicARN.endsWith(".fifo")) {
			result.SequenceNumber = (this.sequence++).toString();
		}
		return result;
	}

	private async record(message: PublishMessage, messageId: string) {
		const topicARN = topicKey(message);
		const messages = this.messages.get(topicARN) ?? [];
		messages.push(message);
		this.messages.set(topicARN, messages);

		for (const { target, queueARN, raw } of this.subscriptions.get(topicARN) ??
			[]) {
			await target.sendMessage(queueARN, {
				MessageBody: raw
					? (message.Message ?? "")
					: this.envelope(message, messageId),
				...(raw &&
					message.MessageAttributes && {
						MessageAttributes: structuredClone(message.MessageAttributes),
					}),
				...(message.MessageGroupId && {
					MessageGroupId: message.MessageGroupId,
				}),
				...(message.MessageDeduplicationId && {
					MessageDeduplicationId: message.MessageDeduplicationId,
				}),
			});
		}
	}

	private envelope(message: PublishMessage, messageId: string) {
		const attributes = Object.entries(message.MessageAttributes ?? {});
		return JSON.stringify({
			Type: "Notification",
			MessageId: messageId,
			TopicArn: message.TopicArn,
			Subject: message.Subject,
			Message: message.Message,
			Timestamp: new Date().toISOString(),
			MessageAttributes: attributes.length
				? Object.fromEntries(
						attributes.map(([name, value]) => [
							name,
							{
								Type: value.DataType,
								Value:
									value.DataType === "Binary"
										? Buffer.from(value.BinaryValue ?? []).toString("base64")
										: value.StringValue,
							},
						]),
					)
				: undefined,
		});
	}
}
