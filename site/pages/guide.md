---
title: Getting started with tokenpace: queue AI requests in Node.js
description: Install tokenpace, set request and token limits, connect it to the OpenAI or Anthropic SDK, and use priorities, cancelling, timeouts and budgets.
h1: Getting started
lead: Set your limits once, then send requests without thinking about them.
nav: Getting started
group: Start here
order: 2
---
## Install

```bash
npm install tokenpace
```

It needs Node.js 20 or later and works with both `import` and `require`.

## Find your limits

Your limits depend on your account and the model. Look them up in your provider's console, and set them a little lower if other programs use the same key.

```ts
import { createPacer } from 'tokenpace';

const pacer = createPacer({
  requestsPerMinute: 500,
  tokensPerMinute: 200_000,
  concurrency: 20, // at most 20 running at once
});
```

You can leave out any limit. Even with none, tokenpace follows the limit headers in the replies.

## Use it with an SDK

```ts
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

const openai = new OpenAI({ fetch: pacer.fetch, maxRetries: 0 });
const anthropic = new Anthropic({ fetch: pacer.fetch, maxRetries: 0 });
```

`maxRetries: 0` turns off the SDK's own retries, so that only one of them retries. In a real app, give each provider its own pacer, because their limits are separate.

## Use it with anything else

`run` works with any function that returns a promise:

```ts
const answer = await pacer.run(({ signal }) => callModel(prompt, { signal }), {
  tokens: { input: 1200, output: 300 },
});
```

`tokens` is your estimate. If the result has a `usage` object, the count is corrected. If it does not, report it yourself:

```ts
await pacer.run(async ({ report }) => {
  const result = await callModel(prompt);
  report({ input: result.promptTokens, output: result.replyTokens });
  return result;
});
```

## Put urgent work first

```ts
await pacer.run(task, { priority: 10 }); // a person is waiting
await pacer.run(task, { priority: 0 });  // background work
```

Higher numbers go first. Work with the same priority runs in the order it was added.

## Cancel

```ts
const controller = new AbortController();
const promise = pacer.run(({ signal }) => callModel(prompt, { signal }), { signal: controller.signal });
controller.abort(); // leaves the queue, or stops the request if you passed the signal on
```

## Set a budget

```ts
const pacer = createPacer({ budget: { requests: 1000, tokens: 2_000_000 }, maxQueue: 5000 });
```

When the budget is used up, new work fails with a `TokenPaceError` whose code is `budget`. This stops a loop from spending all your money. `maxQueue` stops the queue from growing without end.

## Finish cleanly

```ts
await pacer.onIdle(); // wait until everything is done
pacer.close();        // refuse new work and fail whatever is waiting
```

## See what is happening

```ts
console.log(pacer.stats()); // { queued, active, completed, failed, retries, requests, tokens }
```

To log waits and retries as they happen:

```ts
const pacer = createPacer({
  onWait: (ms) => console.log(`waiting ${ms} ms for a limit`),
  onRetry: ({ attempt, delayMs }) => console.log(`attempt ${attempt} failed, trying again in ${delayMs} ms`),
});
```
