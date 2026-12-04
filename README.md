# mini sns client using undici

[![NPM version](https://img.shields.io/npm/v/@fgiova/mini-sns-client.svg?style=flat)](https://www.npmjs.com/package/@fgiova/mini-sns-client)
![CI workflow](https://github.com/fgiova/mini-sns-client/actions/workflows/node.js.yml/badge.svg)
[![TypeScript](https://img.shields.io/badge/%3C%2F%3E-TypeScript-%230074c1.svg)](http://www.typescriptlang.org/)
[![Linted with Biome](https://img.shields.io/badge/Linted_with-Biome-60a5fa?style=flat&logo=biome)](https://biomejs.dev)
[![Maintainability](https://qlty.sh/gh/fgiova/projects/mini-sns-client/maintainability.svg)](https://qlty.sh/gh/fgiova/projects/mini-sns-client)
[![Code Coverage](https://qlty.sh/gh/fgiova/projects/mini-sns-client/coverage.svg)](https://qlty.sh/gh/fgiova/projects/mini-sns-client)

## Description
This module allows minimal set of SNS service functions using "undici" as http agent.<br />
The @fgiova/aws-signature module is used for signing requests to optimize performance. <br />

Are supported:
- publish single message
- publish message batch (automatically splits batches larger than 10 items)

## Requirements
Node.js ^22.14.0 || >= 24.10.0

## Installation
```bash
npm install @fgiova/mini-sns-client
```
## Usage

```typescript
import {MiniSNSClient} from '@fgiova/mini-sns-client'

const client = new MiniSNSClient("eu-central-1");

await client.publishMessage({
	TopicArn: "arn:aws:sns:eu-central-1:000000000000:test",
	Message:  "Hello World!",
	MessageAttributes: {
		"my-attribute": {
			DataType: "String",
			StringValue: "my-value"
		}
	}
});

await client.publishMessageBatch({
	TopicArn: "arn:aws:sns:eu-central-1:000000000000:test",
	PublishBatchRequestEntries: [
		{
            Id: "31afb534-e25e-5812-a92f-e8ff0921f9dd",
			Message:  "Hello World!",
			MessageAttributes: {
				"my-attribute": {
					DataType: "String",
					StringValue: "my-value"
				}
			}
        },
		{
			Id: "85565b18-6ad4-5ba5-89b2-06d381ab1a6a",
			Message:  "Hello World! Again",
		}
    ]
	
});


```

## API

```typescript
MiniSNSClient(region: string, endpoint?: string, undiciOptions?: Pool.Options, signer?: Signer | SignerOptions)
MiniSNSClient.publishMessage(message: PublishMessage): Promise<PublishResponse>
MiniSNSClient.publishMessageBatch(messages: PublishBatchMessage): Promise<PublishBatchResponse>
MiniSNSClient.destroy(signer?: boolean): Promise<[void, boolean | void]> // signer destroy default true
```

All types are defined in [schemas.ts](./src/schemas.ts) and are derived from the [AWS SNS API](https://docs.aws.amazon.com/sns/latest/api/API_Operations.html)
The main difference is that batch operations are not limited to 10 items, but accept any number of items and provide for running the batches needed to exhaust the total number of items.

## Testing

`FakeSNSClient` is an in-memory fake for your own tests: no HTTP calls, no request signing, no undici. It works from both ESM and CJS.

```typescript
import { FakeSNSClient } from "@fgiova/mini-sns-client/testing";
import type { SNSClientLike } from "@fgiova/mini-sns-client";

// type your dependency as SNSClientLike, so the fake can replace MiniSNSClient
class Notifier {
	constructor(private readonly sns: SNSClientLike) {}
	async notify(text: string) {
		await this.sns.publishMessage({ TopicArn: topic, Message: text });
	}
}

const topic = "arn:aws:sns:eu-central-1:000000000000:test";
const sns = new FakeSNSClient();
await new Notifier(sns).notify("hello");

sns.assertPublished(topic, (m) => m.Message === "hello");
sns.assertPublishedTimes(topic, 1);
sns.assertNothingPublished("arn:aws:sns:eu-central-1:000000000000:other");
sns.published(topic); // recorded PublishMessage[]
```

Assertions throw a `node:assert` `AssertionError`, so they work with any test runner.
Any topic is accepted (there is no "topic not found" error).

### Simulating failures

```typescript
// the next publishMessage call rejects (one queued error per call, per method)
sns.failNext("publishMessage", new Error("boom"));

// entries of the next publishMessageBatch matching the predicate go to `Failed`
sns.failNextEntries((m) => m.Message === "bad", {
	Code: "InternalError", Message: "oops", SenderFault: false,
});
```

### Delivering to queues

`subscribe(topicArn, target, queueArn, { rawMessageDelivery? })` forwards every published message to `target.sendMessage(queueArn, { MessageBody, MessageAttributes?, MessageGroupId?, MessageDeduplicationId? })`.
The target can be a [mini-sqs-client](https://github.com/fgiova/mini-sqs-client) instance or its fake.

```typescript
const queueArn = "arn:aws:sqs:eu-central-1:000000000000:queue";
// sqs: a MiniSQSClient, a FakeSQSClient or any object with sendMessage()
sns.subscribe(topic, sqs, queueArn);
sns.subscribe(topic, sqs, queueArn, { rawMessageDelivery: true });
```

- Default: `MessageBody` is the SNS JSON envelope (`Type`, `MessageId`, `TopicArn`, `Subject`, `Message`, `Timestamp`, `MessageAttributes` as `{ name: { Type, Value } }`).
- With `rawMessageDelivery`: `MessageBody` is the message itself.
- Topics ending in `.fifo` get a `SequenceNumber`; `MessageGroupId` and `MessageDeduplicationId` are forwarded. Deduplication is not emulated.

## License
Licensed under [MIT](./LICENSE).
