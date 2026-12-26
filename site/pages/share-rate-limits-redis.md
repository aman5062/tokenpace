---
title: Share an API rate limit between servers with Redis | tokenpace
description: Keep several Node.js workers or servers under one AI API rate limit. A Redis sliding window for requests and tokens, with ioredis or node-redis.
h1: Share one rate limit between servers
lead: Several workers, one API key. Keep the count in Redis so that together they stay under the limit.
nav: Share limits with Redis
group: Use with
order: 5
---
## Why memory is not enough

If four workers each allow 500 requests per minute, together they can send 2,000. Dividing the limit by four wastes most of it when only one worker is busy. A shared count solves both.

## With ioredis

```ts
import { Redis } from 'ioredis';
import { createPacer, RedisStore } from 'tokenpace';

const pacer = createPacer({
  requestsPerMinute: 500,
  tokensPerMinute: 200_000,
  store: new RedisStore(new Redis('redis://localhost:6379'), { name: 'openai-main' }),
});
```

## With node-redis

```ts
import { createClient } from 'redis';
import { createPacer, RedisStore } from 'tokenpace';

const client = createClient({ url: 'redis://localhost:6379' });
await client.connect();

const pacer = createPacer({
  tokensPerMinute: 200_000,
  store: new RedisStore(client, { name: 'openai-main' }),
});
```

Everything that uses the same `name` shares the same limits. Use a different name for each API key or model.

## What is shared

| Shared through Redis | Separate in each process |
|---|---|
| Requests and tokens per minute and per day | `concurrency` |
| Waiting when the provider says to slow down | `budget` |
| | `priority` and the queue itself |

## How it counts

Each check is one small script that runs inside Redis, so two workers cannot both take the last place. It uses Redis's clock, so your servers' clocks do not have to agree. All keys for one name are kept together, so it works with Redis Cluster, and they expire on their own.

The count is slightly cautious: used requests and tokens are given back up to one second late for a one-minute limit.

## Use another database

Implement the small `Store` interface, which has three methods: `take`, `adjust` and `pause`. See the [API reference](api/#store).
