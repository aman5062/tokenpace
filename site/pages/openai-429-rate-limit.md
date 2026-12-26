---
title: Fix OpenAI 429 "Rate limit reached" errors in Node.js | tokenpace
description: Why OpenAI returns 429 Too Many Requests, how to tell a rate limit from insufficient_quota, and how to pace requests and tokens so it stops happening.
h1: Fix OpenAI 429 rate limit errors
lead: A 429 can mean two different things. Find out which one you have, then stop it from happening.
nav: OpenAI 429 errors
group: Use with
order: 3
---
## First, check which 429 it is

| Error code | Meaning | What to do |
|---|---|---|
| `rate_limit_exceeded` | You sent requests or tokens too fast | Slow down and try again |
| `insufficient_quota` | Your account has no credit left, or reached its spending limit | Check billing. Waiting does not help |

tokenpace retries the first and passes the second straight to you.

## Why retrying alone is not enough

If 200 requests run at once and most of them fail, they all retry at about the same time and hit the limit again. Failed requests can also count towards your limit. It is better not to send a request before there is room for it.

## The fix

```ts
import OpenAI from 'openai';
import { createPacer } from 'tokenpace';

const pacer = createPacer({
  requestsPerMinute: 500,   // your limits, from the OpenAI console
  tokensPerMinute: 200_000,
  concurrency: 20,
});

const openai = new OpenAI({ fetch: pacer.fetch, maxRetries: 0 });

const replies = await Promise.all(
  questions.map((question) =>
    openai.chat.completions.create({
      model: 'gpt-4o-mini',
      max_completion_tokens: 300,
      messages: [{ role: 'user', content: question }],
    }),
  ),
);
```

## Limits for each model

OpenAI limits most models separately. A group makes one pacer per model, chosen by the `model` in each request:

```ts
import OpenAI from 'openai';
import { createPacerGroup } from 'tokenpace';

const pacers = createPacerGroup((model) =>
  model.includes('mini') ? { tokensPerMinute: 2_000_000 } : { tokensPerMinute: 200_000 },
);
const openai = new OpenAI({ fetch: pacers.fetch, maxRetries: 0 });
```

## Set the output limit

Before a reply arrives, tokenpace has to guess its size. It counts the full `max_completion_tokens`, so a limit far above what you need makes requests wait longer than necessary. Set it close to your longest real reply, or give your own estimate:

```ts
import { createPacer, estimateTokens } from 'tokenpace';

const pacer = createPacer({
  tokensPerMinute: 200_000,
  estimate: (body) => ({ ...estimateTokens(body), output: 250 }),
});
```

## What it reads from OpenAI

tokenpace uses `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`, their `reset` times, `retry-after` and `retry-after-ms`. If another program uses up your limit, tokenpace sees it in the next reply and waits.
