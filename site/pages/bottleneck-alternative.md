---
title: Bottleneck alternative for AI APIs in Node.js | tokenpace
description: How tokenpace compares with Bottleneck, p-queue and p-limit for AI rate limits: token counting, 429 retries, Redis support, and when to use each one.
h1: tokenpace compared with Bottleneck, p-queue and p-limit
lead: All four control how fast work runs. They are made for different jobs.
nav: Compare queues
group: Learn
order: 6
---
## Quick answer

- **Calls to AI APIs with token limits:** tokenpace.
- **General rate limiting in an app that already uses it:** [Bottleneck](https://www.npmjs.com/package/bottleneck) works, but its last release was in August 2019.
- **A queue in one process, with priorities:** [p-queue](https://www.npmjs.com/package/p-queue).
- **Only a limit on how many things run at once:** [p-limit](https://www.npmjs.com/package/p-limit).

## Side by side

| | tokenpace | Bottleneck |
|---|---|---|
| Limit running tasks | Yes | Yes |
| Requests per minute | Yes, in any 60 seconds | Yes, with a reservoir that refills at set times |
| Tokens per minute | Yes | You can give jobs a weight, and work out the tokens yourself |
| Correct the count after the reply | Yes, from `usage` | You write this |
| Follow provider limit headers | Yes | You write this |
| Retries | Built in, with `retry-after` | You write a handler for failed jobs |
| Drop-in `fetch` for SDKs | Yes | No |
| Share limits through Redis | Yes, current `ioredis` and `redis` | Yes, made for the client versions of 2019 |
| Limit running tasks across servers | No, only in each process | Yes |

If you need a limit on running tasks across several servers, Bottleneck does that and tokenpace does not.

## Moving from Bottleneck

Before:

```js
const limiter = new Bottleneck({
  maxConcurrent: 10,
  reservoir: 500,
  reservoirRefreshAmount: 500,
  reservoirRefreshInterval: 60_000,
});
const reply = await limiter.schedule(() => callModel(prompt));
```

After:

```js
const pacer = createPacer({ concurrency: 10, requestsPerMinute: 500 });
const reply = await pacer.run(() => callModel(prompt));
```

| Bottleneck | tokenpace |
|---|---|
| `maxConcurrent` | `concurrency` |
| `minTime` | `minGapMs` |
| `reservoir` with a refresh interval | `requestsPerMinute` or `requestsPerDay` |
| `highWater`, which drops old work by default | `maxQueue`, which refuses new work |
| `schedule({ priority }, task)`, lower first | `run(task, { priority })`, **higher first** |
| `Bottleneck.Group` | `createPacerGroup` |

Check your priorities when you move, because the order is reversed.
