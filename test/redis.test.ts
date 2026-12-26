// Runs only when REDIS_URL is set: npm run test:redis
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPacer, RedisStore, type RedisClient } from '../src/index.js';

const url = process.env.REDIS_URL;

describe.skipIf(!url)('RedisStore', () => {
  let io: Redis;
  let node: ReturnType<typeof createClient>;
  beforeAll(async () => {
    io = new Redis(url!);
    node = createClient({ url: url! });
    await node.connect();
  });
  afterAll(async () => {
    io.disconnect();
    node.destroy();
  });

  for (const kind of ['ioredis', 'node-redis'] as const) {
    const client = () => (kind === 'ioredis' ? io : node) as RedisClient;

    it(`shares one limit between pacers (${kind})`, async () => {
      const name = randomUUID();
      const windowMs = 1200;
      const charge = [{ id: 'r', limit: 10, windowMs, amount: 1 }];
      const starts: number[] = [];
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          const store = new RedisStore(client(), { name });
          for (let left = 8; left > 0; ) {
            const { waitMs } = await store.take(charge);
            // Ask again early on purpose: the store itself must hold the line.
            if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 15)));
            else left--, starts.push(performance.now());
          }
        }),
      );
      expect(starts).toHaveLength(32);
      starts.sort((a, b) => a - b);
      // The 11th start is always at least one window after the 1st. Allow a little for network time.
      for (let i = 10; i < starts.length; i++) expect(starts[i]! - starts[i - 10]!).toBeGreaterThan(windowMs - 60);
    });

    it(`corrects counts and pauses everyone (${kind})`, async () => {
      const name = randomUUID();
      const [a, b] = [new RedisStore(client(), { name }), new RedisStore(client(), { name })];
      const charge = [{ id: 't', limit: 100, windowMs: 60_000, amount: 90 }];
      const taken = await a.take(charge);
      expect((await b.take(charge)).waitMs).toBeGreaterThan(50_000);
      await a.adjust(taken.ticket, [{ id: 't', amount: -85 }]);
      expect((await b.take(charge)).waitMs).toBe(0);
      await a.pause(5000);
      expect((await b.take([{ ...charge[0]!, amount: 1 }])).waitMs).toBeGreaterThan(4000);
    });
  }

  it('uses nothing when only some limits have room, and cleans up its keys', async () => {
    const name = randomUUID();
    const store = new RedisStore(io as RedisClient, { name });
    const small = { id: 'small', limit: 1, windowMs: 60_000, amount: 1 };
    const large = { id: 'large', limit: 100, windowMs: 60_000, amount: 1 };
    await store.take([small, large]);
    await store.take([small, large]);
    const used = Object.values(await io.hgetall(`tokenpace:{${name}}:large`));
    expect(used).toEqual(['1']);
    expect(await io.pttl(`tokenpace:{${name}}:large`)).toBeGreaterThan(60_000);
  });

  it('works through a pacer', async () => {
    const store = new RedisStore(io as RedisClient, { name: randomUUID() });
    const pacer = createPacer({ requestsPerMinute: 5, tokensPerMinute: 1000, store });
    const results = await Promise.all([1, 2, 3].map((n) => pacer.run(async () => ({ n, usage: { input_tokens: 5, output_tokens: 5 } }), { tokens: 300 })));
    expect(results.map((r) => r.n)).toEqual([1, 2, 3]);
  });
});
