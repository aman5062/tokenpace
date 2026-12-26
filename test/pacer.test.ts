import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPacer, type PacerOptions } from '../src/index.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const httpError = (status: number, headers: Record<string, string> = {}, code?: string) => Object.assign(new Error(`HTTP ${status}`), { status, headers, code });

/** Runs many requests and checks no 60-second window goes over the limit. */
async function startsOf(options: PacerOptions, jobs: Array<{ tokens: number; takes?: number }>) {
  const pacer = createPacer(options);
  const starts: Array<{ at: number; tokens: number }> = [];
  const all = jobs.map(({ tokens, takes = 0 }) =>
    pacer.run(async () => {
      starts.push({ at: performance.now(), tokens });
      await new Promise((r) => setTimeout(r, takes));
    }, { tokens }),
  );
  await vi.runAllTimersAsync();
  await Promise.all(all);
  return starts;
}
const busiest = (starts: Array<{ at: number; tokens: number }>, amount: (s: { tokens: number }) => number) =>
  Math.max(...starts.map((a) => starts.filter((b) => b.at >= a.at && b.at < a.at + 60_000).reduce((n, s) => n + amount(s), 0)));

describe('limits', () => {
  it('never passes the request or token limit in any minute', async () => {
    const jobs = Array.from({ length: 200 }, (_, i) => ({ tokens: 10 + ((i * 37) % 90), takes: (i * 13) % 700 }));
    const starts = await startsOf({ requestsPerMinute: 20, tokensPerMinute: 1000, concurrency: 7 }, jobs);
    expect(starts).toHaveLength(200);
    expect(busiest(starts, () => 1)).toBeLessThanOrEqual(20);
    expect(busiest(starts, (s) => s.tokens)).toBeLessThanOrEqual(1000);
    // And it uses what it is given: 200 requests at 20 a minute need just over 9 minutes.
    expect(starts.at(-1)!.at - starts[0]!.at).toBeLessThan(13 * 60_000);
  });

  it('keeps to the concurrency limit', async () => {
    const pacer = createPacer({ concurrency: 3 });
    let running = 0;
    let most = 0;
    const all = Array.from({ length: 20 }, () =>
      pacer.run(async () => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 10));
        running--;
      }),
    );
    await vi.runAllTimersAsync();
    await Promise.all(all);
    expect(most).toBe(3);
  });

  it('spaces out starts', async () => {
    const starts = await startsOf({ minGapMs: 100 }, Array(4).fill({ tokens: 0 }));
    expect(starts.map((s) => Math.round(s.at - starts[0]!.at))).toEqual([0, 100, 200, 300]);
  });

  it('counts input and output separately', async () => {
    const pacer = createPacer({ outputTokensPerMinute: 100 });
    const start = performance.now();
    const at: number[] = [];
    const run = (tokens: object) => pacer.run(() => void at.push(performance.now() - start), { tokens });
    const all = [run({ input: 9999, output: 60 }), run({ output: 40 }), run({ output: 1 })];
    await vi.runAllTimersAsync();
    await Promise.all(all);
    expect(at.map((t) => Math.round(t / 1000))).toEqual([0, 0, 60]);
  });

  it('corrects its count from the reply', async () => {
    const pacer = createPacer({ tokensPerMinute: 1000 });
    let done = 0;
    for (let i = 0; i < 5; i++) void pacer.run(async () => ({ usage: { input_tokens: 100, output_tokens: 50 } }), { tokens: 900 }).then(() => done++);
    await vi.advanceTimersByTimeAsync(10);
    // Without the correction only one would have run. 150 used, then 900 does not fit, so estimates still matter.
    expect(done).toBe(1);
    expect(pacer.stats().tokens).toBe(150);
    const small = pacer.run(async () => 'ok', { tokens: 800, priority: 1 });
    await vi.advanceTimersByTimeAsync(10);
    expect(await small).toBe('ok');
  });

  it('refuses a request that could never run', async () => {
    await expect(createPacer({ tokensPerMinute: 100 }).run(() => 1, { tokens: 101 })).rejects.toMatchObject({ code: 'too_large' });
  });

  it('rejects limits that make no sense', () => {
    expect(() => createPacer({ requestsPerMinute: 0 })).toThrow(RangeError);
    expect(() => createPacer({ concurrency: 0 })).toThrow(RangeError);
  });
});

describe('queue', () => {
  it('runs higher priority first, then in order', async () => {
    const pacer = createPacer({ concurrency: 1 });
    const order: string[] = [];
    const add = (name: string, priority = 0) => pacer.run(async () => void order.push(name), { priority });
    const all = [add('first'), add('a'), add('b'), add('urgent', 5), add('c')];
    await vi.runAllTimersAsync();
    await Promise.all(all);
    expect(order.indexOf('urgent')).toBeLessThan(order.indexOf('a'));
    expect(order.filter((n) => 'abc'.includes(n))).toEqual(['a', 'b', 'c']);
  });

  it('never stalls when work is added at any moment', async () => {
    const pacer = createPacer({ concurrency: 2, requestsPerMinute: 1000 });
    let done = 0;
    for (let i = 0; i < 300; i++) {
      void pacer.run(async () => void done++);
      for (let ticks = i % 7; ticks > 0; ticks--) await Promise.resolve();
    }
    await vi.runAllTimersAsync();
    expect(done).toBe(300);
  });

  it('refuses work when the queue is full', async () => {
    const pacer = createPacer({ concurrency: 1, maxQueue: 1 });
    const hold = pacer.run(() => new Promise((r) => setTimeout(r, 100)));
    await vi.advanceTimersByTimeAsync(1);
    const waiting = pacer.run(() => 1);
    await expect(pacer.run(() => 2)).rejects.toMatchObject({ code: 'queue_full' });
    await vi.runAllTimersAsync();
    await Promise.all([hold, waiting]);
  });

  it('stops at the budget', async () => {
    const pacer = createPacer({ budget: { tokens: 100 } });
    await pacer.run(async () => ({ usage: { prompt_tokens: 90, completion_tokens: 5 } }), { tokens: 50 });
    await expect(pacer.run(() => 1, { tokens: 10 })).rejects.toMatchObject({ code: 'budget' });
    await expect(pacer.run(() => 1, { tokens: 5 })).resolves.toBe(1);
  });

  it('onIdle waits for running and retrying work; close fails what is waiting', async () => {
    const pacer = createPacer({ concurrency: 1 });
    const running = pacer.run(() => new Promise((r) => setTimeout(() => r('done'), 100)));
    const waiting = pacer.run(() => 1).catch((e) => e.code);
    await vi.advanceTimersByTimeAsync(1);
    let idle = false;
    void pacer.onIdle().then(() => (idle = true));
    pacer.close();
    expect(await waiting).toBe('closed');
    expect(idle).toBe(false);
    await vi.runAllTimersAsync();
    expect(await running).toBe('done');
    expect(idle).toBe(true);
    await expect(pacer.run(() => 1)).rejects.toMatchObject({ code: 'closed' });
  });
});

describe('cancelling', () => {
  it('removes a waiting request without using any limit', async () => {
    const pacer = createPacer({ concurrency: 1 });
    const hold = pacer.run(() => new Promise((r) => setTimeout(r, 100)));
    const abort = new AbortController();
    const task = vi.fn();
    const waiting = pacer.run(task, { signal: abort.signal }).catch((e) => e);
    abort.abort(new Error('changed my mind'));
    expect((await waiting).message).toBe('changed my mind');
    await vi.runAllTimersAsync();
    await hold;
    expect(task).not.toHaveBeenCalled();
    expect(pacer.stats().requests).toBe(1);
  });

  it('stops a running request and one waiting to retry', async () => {
    const pacer = createPacer();
    const abort = new AbortController();
    let inner: AbortSignal | undefined;
    const running = pacer.run(({ signal }) => ((inner = signal), new Promise(() => {})), { signal: abort.signal }).catch((e) => e.message);
    const retrying = pacer.run(() => Promise.reject(httpError(500)), { signal: abort.signal }).catch((e) => e.message);
    await vi.advanceTimersByTimeAsync(1);
    abort.abort(new Error('stop'));
    expect(await running).toBe('stop');
    expect(await retrying).toBe('stop');
    expect(inner!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(pacer.stats()).toMatchObject({ queued: 0, active: 0 });
  });

  it('leaves no listeners behind on a shared signal', async () => {
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    const pacer = createPacer();
    await Promise.all(Array.from({ length: 5 }, () => pacer.run(() => 1, { signal })));
    await vi.advanceTimersByTimeAsync(0);
    expect(add).toHaveBeenCalled();
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });
});

describe('retries', () => {
  it('retries temporary errors with growing delays', async () => {
    const delays: number[] = [];
    const pacer = createPacer({ onRetry: ({ delayMs }) => delays.push(delayMs) });
    let calls = 0;
    const result = pacer.run(({ attempt }) => {
      calls++;
      if (attempt < 4) throw httpError(503);
      return 'ok';
    });
    await vi.runAllTimersAsync();
    expect(await result).toBe('ok');
    expect(calls).toBe(4);
    [500, 1000, 2000].forEach((max, i) => {
      expect(delays[i]).toBeGreaterThanOrEqual(max / 2);
      expect(delays[i]).toBeLessThanOrEqual(max);
    });
  });

  it.each([
    ['a bad request', httpError(400)],
    ['no credit left', httpError(429, {}, 'insufficient_quota')],
    ['a server that says not to', httpError(500, { 'x-should-retry': 'false' })],
    ['a bug in the task', new TypeError('x is not a function')],
    ['a wait that is too long', httpError(429, { 'retry-after': '3600' })],
  ])('does not retry %s', async (_name, error) => {
    const task = vi.fn(() => Promise.reject(error));
    const result = createPacer().run(task).catch((e) => e);
    await vi.runAllTimersAsync();
    expect(await result).toBe(error);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('gives up after maxRetries and passes on the real error', async () => {
    const error = httpError(500);
    const task = vi.fn(() => Promise.reject(error));
    const result = createPacer({ maxRetries: 2 }).run(task).catch((e) => e);
    await vi.runAllTimersAsync();
    expect(await result).toBe(error);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it('makes everyone wait when the server says to', async () => {
    const pacer = createPacer();
    const start = performance.now();
    const limited = pacer.run(({ attempt }) => {
      if (attempt === 1) throw httpError(429, { 'Retry-After': '20' });
      return performance.now() - start;
    });
    await vi.advanceTimersByTimeAsync(5);
    const other = pacer.run(() => performance.now() - start);
    await vi.runAllTimersAsync();
    expect(await limited).toBeGreaterThanOrEqual(20_000);
    expect(await other).toBeGreaterThanOrEqual(20_000);
  });

  it('times out slow attempts and tries again', async () => {
    const pacer = createPacer({ timeoutMs: 1000 });
    const result = pacer.run(({ attempt }) => (attempt === 1 ? new Promise(() => {}) : 'second'));
    await vi.runAllTimersAsync();
    expect(await result).toBe('second');
  });
});

describe('provider headers', () => {
  const waitAfter = async (headers: Record<string, string>, tokens: number) => {
    const pacer = createPacer();
    pacer.observe(headers);
    const start = performance.now();
    const result = pacer.run(() => performance.now() - start, { tokens });
    await vi.runAllTimersAsync();
    return Math.round((await result) / 1000);
  };

  it('waits only as long as it takes to have enough again (OpenAI)', async () => {
    const headers = { 'x-ratelimit-limit-tokens': '1000', 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '1m0s' };
    expect(await waitAfter(headers, 500)).toBe(30);
    expect(await waitAfter(headers, 1000)).toBe(60);
    expect(await waitAfter({ ...headers, 'x-ratelimit-remaining-tokens': '600' }, 500)).toBe(0);
  });

  it('reads reset dates (Anthropic)', async () => {
    const reset = new Date(Date.now() + 40_000).toISOString();
    expect(await waitAfter({ 'anthropic-ratelimit-input-tokens-remaining': '0', 'anthropic-ratelimit-input-tokens-reset': reset }, 10)).toBe(40);
  });

  it('ignores placeholder values', async () => {
    expect(await waitAfter({ 'x-ratelimit-limit-tokens': '-1', 'x-ratelimit-remaining-tokens': '-1', 'x-ratelimit-reset-tokens': '0' }, 10)).toBe(0);
    expect(await waitAfter({ 'x-ratelimit-limit-tokens': '0', 'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '1m' }, 10)).toBe(0);
  });
});
