# tokenpace

[![CI](https://github.com/aman5062/tokenpace/actions/workflows/ci.yml/badge.svg)](https://github.com/aman5062/tokenpace/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Documentation](https://aman5062.github.io/tokenpace/) · [Fix OpenAI 429 errors](https://aman5062.github.io/tokenpace/openai-429-rate-limit/) · [API](https://aman5062.github.io/tokenpace/api/)

**Send as many AI requests as your limits allow, without hitting them.** tokenpace queues requests, counts tokens, follows the provider's limit headers and retries safely.

- **Counts requests and tokens**, per minute and per day, with input and output tokens together or apart
- **Drops into the OpenAI and Anthropic SDKs** with one line
- **Learns from replies:** reads limit headers and `retry-after`, and corrects estimates with the tokens really used
- **Retries what can work:** rate limits, server errors and lost connections, but not "out of credit"
- **Shares limits between servers** through Redis, with `ioredis` or `redis`
- **Priorities, cancelling, timeouts and a spending cap**
- **Zero dependencies**, for Node.js 20+

## Install

```bash
npm install tokenpace
```

## Use it with an SDK

```ts
import OpenAI from 'openai';
import { createPacer } from 'tokenpace';

const pacer = createPacer({ requestsPerMinute: 500, tokensPerMinute: 200_000, concurrency: 20 });
const openai = new OpenAI({ fetch: pacer.fetch, maxRetries: 0 }); // tokenpace does the retrying

const replies = await Promise.all(questions.map((q) => openai.chat.completions.create({ /* ... */ })));
```

The same works for Anthropic: `new Anthropic({ fetch: pacer.fetch, maxRetries: 0 })`, with `inputTokensPerMinute` and `outputTokensPerMinute`.

Providers limit each model separately. To do the same, use a group:

```ts
const pacers = createPacerGroup((model) => (model.includes('mini') ? { tokensPerMinute: 2_000_000 } : { tokensPerMinute: 200_000 }));
const openai = new OpenAI({ fetch: pacers.fetch, maxRetries: 0 });
```

## Use it with anything

```ts
const answer = await pacer.run(({ signal }) => callModel(prompt, { signal }), {
  tokens: { input: 1200, output: 300 }, // your estimate; corrected if the reply has `usage`
  priority: 5,                          // higher goes first
  signal: request.signal,               // stops waiting, or the request itself
});
```

## Share limits between servers

```ts
import { Redis } from 'ioredis'; // or createClient from 'redis'
import { createPacer, RedisStore } from 'tokenpace';

const pacer = createPacer({
  tokensPerMinute: 200_000,
  store: new RedisStore(new Redis(), { name: 'openai-main' }),
});
```

Every process using the same `name` shares the request and token limits, and all of them pause when the provider says to wait. `concurrency` and `budget` apply to each process. For another database, implement the small `Store` interface.

## Options

| Option | Default | Meaning |
|---|---|---|
| `requestsPerMinute`, `requestsPerDay` | none | Request limits |
| `tokensPerMinute`, `tokensPerDay` | none | Input and output tokens together |
| `inputTokensPerMinute`, `outputTokensPerMinute` | none | Each counted alone |
| `concurrency` | none | Most requests running at once |
| `minGapMs` | `0` | Shortest gap between two starts, to spread out bursts |
| `maxRetries` | `5` | Retries for temporary failures |
| `retryDelayMs`, `maxRetryDelayMs` | `500`, `60000` | First and longest delay. If the server asks for longer, you get the error |
| `timeoutMs` | none | Longest time for one attempt |
| `maxQueue` | none | Refuse new work beyond this many waiting |
| `budget` | none | Total `{ requests, tokens }` allowed, to stop runaway spending |
| `estimate` | built in | Your own token estimate for `pacer.fetch` |
| `shouldRetry` | built in | Your own retry rule |
| `onRetry`, `onWait` | none | Called on each retry or wait, for logging |

`pacer.stats()` shows what is queued, running and used. `pacer.onIdle()` waits for everything to finish. `pacer.close()` refuses new work and fails what is waiting.

Errors from tokenpace are `TokenPaceError` with a `code`: `too_large`, `budget`, `queue_full`, `closed` or `timeout`. When retries run out, you get the provider's own error.

## Good to know

- **Limits hold for any 60 seconds**, not only for each clock minute.
- **Token counts start as estimates.** For `pacer.fetch`, that is about one token per four characters, plus the request's maximum output. The count is corrected when a JSON reply arrives. Streamed replies keep the estimate, though the provider's headers still apply.
- **Estimates count the full `max_tokens`.** If yours is much higher than real replies, pass your own `estimate`, or requests will wait longer than they need to.
- **For `pacer.fetch`, a streamed reply counts as running only until it starts.** Reading it does not use a `concurrency` slot.
- **With Redis, counting is slightly cautious**: usage is freed up to one second late per minute window.

## License

[MIT](LICENSE)
