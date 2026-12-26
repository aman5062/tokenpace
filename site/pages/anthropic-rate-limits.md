---
title: Handle Anthropic Claude rate limits in Node.js | tokenpace
description: Stay under Claude API limits for requests, input tokens and output tokens per minute. Pace requests, follow retry-after and handle 429 and 529 errors.
h1: Handle Anthropic rate limits
lead: Claude's API counts input and output tokens separately. tokenpace does too.
nav: Anthropic limits
group: Use with
order: 4
---
## Set the limits

```ts
import Anthropic from '@anthropic-ai/sdk';
import { createPacer } from 'tokenpace';

const pacer = createPacer({
  requestsPerMinute: 50, // your limits, from the Claude Console
  inputTokensPerMinute: 40_000,
  outputTokensPerMinute: 8_000,
  concurrency: 5,
});

const anthropic = new Anthropic({ fetch: pacer.fetch, maxRetries: 0 });
```

These numbers are examples. Your own depend on your usage tier and the model.

## Which errors are retried

| Status | Meaning | tokenpace |
|---|---|---|
| 429 | You reached a rate limit | Waits as long as `retry-after` says, then tries again |
| 529 | The API is overloaded | Tries again, waiting longer each time |
| 500, 502, 503, 504 | A server problem | Tries again, waiting longer each time |
| 400, 401, 403, 404 | Something is wrong with the request or key | Gives you the error at once |

If the server asks for a longer wait than `maxRetryDelayMs` (one minute by default), you get the error, so your program does not hang.

## What it learns from replies

Claude's replies include headers with your remaining requests and tokens and the time they reset. tokenpace follows them, even if you set no limits yourself. It also corrects its count with the reply's `usage`. Tokens written to the prompt cache are counted, and tokens read from it are not.

## Streaming

`pacer.fetch` works with streamed replies. The request keeps its estimated token count, because the real one is inside the stream. A streamed request stops counting towards `concurrency` once the reply starts.
