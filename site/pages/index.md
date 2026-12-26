---
title: tokenpace: rate limiter and queue for AI APIs in Node.js
description: Stay under OpenAI and Anthropic rate limits. Queue requests by tokens and requests per minute, retry 429 errors safely, and share limits through Redis.
h1: Send AI requests as fast as your limits allow, and no faster
lead: tokenpace queues requests, counts tokens, follows the provider's limit headers and retries safely.
nav: Overview
group: Start here
order: 1
---
```bash
npm install tokenpace
```

<div class="demo" data-demo="pace"><div class="controls"><label>Requests<input type="number" name="total" min="1" max="40" value="16"></label><label>Limit per minute<input type="number" name="rpm" min="0" value="8"></label><label>At once<input type="number" name="concurrency" min="0" value="4"></label><label>Refused with 429, %<input type="number" name="failures" min="0" max="100" value="12"></label><button type="button" class="main" name="play">Run</button></div><div class="lanes" role="img" aria-label="Timeline of each request: waiting, running or refused"></div><div class="legend"><span><i class="waiting"></i>Waiting</span><span><i></i>Running</span><span><i class="failed"></i>Refused, then retried</span></div><p class="status"></p></div>

This runs the real library in your browser with made-up requests. One simulated minute lasts six seconds.

## The short version

```ts
import OpenAI from 'openai';
import { createPacer } from 'tokenpace';

const pacer = createPacer({ requestsPerMinute: 500, tokensPerMinute: 200_000, concurrency: 20 });
const openai = new OpenAI({ fetch: pacer.fetch, maxRetries: 0 });
```

Use `openai` as usual. Send a thousand requests at once, and each one starts when there is room for it.

## Why use it

- **It counts tokens as well as requests**, because AI providers limit both.
- **It learns from every reply.** It reads the limit headers and `retry-after`, and corrects its estimates with the tokens really used.
- **It retries only what can work:** rate limits, server errors and lost connections, but not "out of credit".
- **It shares limits between servers** through [Redis](share-rate-limits-redis/), so several workers can use one API key.
- **It can stop runaway spending** with a total budget.
- **It has no dependencies** and is written in TypeScript.

## When you do not need it

If you send a few requests at a time, the retries built into the OpenAI and Anthropic SDKs are enough. If you only need to limit how many things run at once, [p-limit](https://www.npmjs.com/package/p-limit) is smaller. For huge jobs that can wait up to a day, look at your provider's batch API first, because it is usually cheaper.
