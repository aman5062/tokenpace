---
title: API reference: createPacer, options, RedisStore | tokenpace
description: Every option, method, error code and type in tokenpace, the rate-limited queue for AI APIs in Node.js and TypeScript, with defaults and examples.
h1: API reference
lead: Everything the package exports.
nav: API reference
group: Reference
order: 7
---
## createPacer

`createPacer(options?)` makes a queue that follows your limits.

| Option | Default | Meaning |
|---|---|---|
| `requestsPerMinute` | none | Requests in any 60 seconds |
| `requestsPerDay` | none | Requests in any 24 hours |
| `tokensPerMinute` | none | Input and output tokens together |
| `tokensPerDay` | none | The same, for 24 hours |
| `inputTokensPerMinute` | none | Input tokens alone |
| `outputTokensPerMinute` | none | Output tokens alone |
| `concurrency` | none | Most requests running at once in this process |
| `minGapMs` | `0` | Shortest gap between two starts |
| `maxRetries` | `5` | Retries for temporary failures |
| `retryDelayMs` | `500` | First retry delay. Doubles each time, with some randomness |
| `maxRetryDelayMs` | `60000` | Longest delay. If the server asks for longer, you get the error |
| `timeoutMs` | none | Longest time for one attempt |
| `maxQueue` | none | Most requests waiting |
| `budget` | none | Total `{ requests, tokens }` allowed for this pacer |
| `store` | memory | Where usage is counted |
| `estimate` | built in | Token estimate for `pacer.fetch`, from the request body |
| `shouldRetry` | built in | `(error, attempt) => boolean` |
| `onRetry` | none | Called with `{ attempt, delayMs, error }` |
| `onWait` | none | Called with the wait in milliseconds when a limit is reached |

## Pacer

| Member | What it does |
|---|---|
| `run(task, options?)` | Runs a function when there is room, with retries |
| `fetch` | A `fetch` that is paced and retried, for SDKs |
| `observe(headers)` | Learns limits from response headers. `fetch` does this for you |
| `stats()` | `{ queued, active, completed, failed, retries, requests, tokens }` |
| `onIdle()` | Resolves when nothing is waiting or running |
| `close()` | Refuses new work and fails what is waiting |

### run options

| Option | Meaning |
|---|---|
| `tokens` | Expected `{ input, output }`. A plain number counts as input |
| `priority` | Higher runs first. Default: 0 |
| `signal` | An `AbortSignal` to cancel with |

### What your task receives

`run` calls your task with one object:

| Field | Meaning |
|---|---|
| `signal` | Aborts when the work is cancelled or times out. Pass it to your request |
| `attempt` | Which attempt this is, counting from 1 |
| `report(tokens)` | Sets the tokens really used |
| `observe(headers)` | Learns limits from response headers |

## createPacerGroup

`createPacerGroup((key) => options)` makes a separate pacer for each key.

```ts
const pacers = createPacerGroup((customer) => ({ requestsPerMinute: 60 }));
await pacers.for('customer-1').run(task);
```

`pacers.fetch` picks the pacer by the `model` in the request. `pacers.close()` closes them all.

## RedisStore

`new RedisStore(client, { name, prefix? })` keeps the count in Redis. `client` can come from `ioredis` or `redis`. For any other client, pass an object with `runScript(script, keys, args)`.

## Store

Implement this to keep the count somewhere else:

```ts
interface Store {
  take(charges: Charge[]): Taken | Promise<Taken>;
  adjust(ticket: unknown, changes: Array<{ id: string; amount: number }>): void | Promise<void>;
  pause(ms: number): void | Promise<void>;
}
```

`take` must use all the charges or none, and return `{ waitMs: 0, ticket }` or how long to wait. `adjust` corrects an earlier `take`. `pause` stops everyone who shares the store for a while. `MemoryStore` is the default.

## TokenPaceError

| Code | Meaning |
|---|---|
| `too_large` | One request needs more than a whole limit allows, so it could never run |
| `budget` | The budget is used up |
| `queue_full` | `maxQueue` requests are already waiting |
| `closed` | `close()` was called |
| `timeout` | One attempt ran longer than `timeoutMs` |

When retries run out, you get the provider's own error or response.

## Helpers

- `estimateTokens(body)` guesses `{ input, output }` from a request body, at about four characters per token.
- `usageFrom(result)` reads the tokens used from an OpenAI, Anthropic or Vercel AI SDK result.
- `isTemporary(error)` is the built-in retry rule.
