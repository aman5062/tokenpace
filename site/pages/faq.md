---
title: AI API rate limits in Node.js: common questions | tokenpace
description: Answers about tokens per minute, 429 errors, retries, streaming, queues that seem stuck, serverless functions and sharing one API key between workers.
h1: Common questions
lead: Short answers about rate limits and queues for AI APIs.
nav: Questions
group: Reference
order: 8
---
## What are RPM and TPM?

RPM is requests per minute and TPM is tokens per minute. AI providers check both, and you are refused when you pass either one. A few very long prompts can reach the token limit long before the request limit.

## Why are my requests waiting longer than I expected?

The most common cause is a high output limit. Before a reply arrives, tokenpace counts the full `max_tokens`, because the model might use it. Lower it, or [give your own estimate](openai-429-rate-limit/#set-the-output-limit). Use `onWait` to see when a limit is reached.

## How accurate is the token estimate?

It is rough: about four characters per token, plus the output limit. It is less accurate for languages such as Hindi or Chinese, which use more tokens per character. The count is corrected when a JSON reply arrives, so errors do not add up. For exact numbers, pass a tokenizer's result through `estimate` or `tokens`.

## Will I never see a 429 again?

You will see far fewer, but not none. Another program may use the same key, and providers can also limit short bursts. tokenpace retries those. To spread out bursts, set `minGapMs`.

## Does it work in serverless functions?

Yes, but each instance has its own memory. Use the [Redis store](share-rate-limits-redis/) so that all instances share the limit, and remember that time spent waiting counts towards the function's time limit.

## Does it save the queue if my program stops?

No. The queue is in memory. If work must survive a restart, use a job queue such as BullMQ and call tokenpace inside the job.

## Can I use it with other providers?

Yes. `pacer.fetch` reads the header names OpenAI uses, which many providers copy, and those from Anthropic. With other APIs, your own limits and `retry-after` still work.

## Can I use it for APIs that are not AI?

Yes. Set `requestsPerMinute` and leave out the token limits.

## Can I use it in the browser?

It runs there, as the demo shows. But never put an AI provider's secret key in a web page. Send requests through your own server.

## Can I use it in a commercial project?

Yes. It is free under the MIT license.
