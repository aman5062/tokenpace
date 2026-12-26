import type { Charge, Store, Taken } from './store.js';

/** An `ioredis` or `redis` (node-redis 4 or later) client, or anything that can run a script. */
export type RedisClient =
  | { defineCommand: unknown; eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown> }
  | { sendCommand: unknown; eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> }
  | { runScript(script: string, keys: string[], args: string[]): Promise<unknown> };

export interface RedisStoreOptions {
  /** Everything using the same name shares the same limits. */
  name: string;
  /** Start of every key. Default: `tokenpace`. */
  prefix?: string;
}

/** Each window is counted in this many slices. A slice expires as a whole, so counting errs on the safe side. */
const SLICES = 60;

// KEYS: pause key, then one hash per limit. ARGV: slices, then limit, window and amount per limit.
const TAKE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local wait = math.max(0, redis.call('PTTL', KEYS[1]))
local slices = tonumber(ARGV[1])
for i = 2, #KEYS do
  local a = (i - 2) * 3 + 2
  local limit, window, amount = tonumber(ARGV[a]), tonumber(ARGV[a + 1]), tonumber(ARGV[a + 2])
  local size = window / slices
  local oldest = math.floor((now - window) / size)
  local raw, live, used = redis.call('HGETALL', KEYS[i]), {}, 0
  for j = 1, #raw, 2 do
    local slice = tonumber(raw[j])
    if slice < oldest then redis.call('HDEL', KEYS[i], raw[j])
    else
      local n = tonumber(raw[j + 1])
      used = used + n
      live[#live + 1] = { slice, n }
    end
  end
  if used + amount > limit then
    table.sort(live, function(x, y) return x[1] < y[1] end)
    for _, s in ipairs(live) do
      if used + amount <= limit then break end
      used = used - s[2]
      wait = math.max(wait, math.ceil((s[1] + 1) * size + window - now) + 1)
    end
  end
end
if wait > 0 then return { wait, 0 } end
for i = 2, #KEYS do
  local a = (i - 2) * 3 + 2
  local window = tonumber(ARGV[a + 1])
  redis.call('HINCRBYFLOAT', KEYS[i], string.format('%.0f', math.floor(now / (window / slices))), ARGV[a + 2])
  redis.call('PEXPIRE', KEYS[i], math.ceil(window * 1.1) + 1000)
end
return { 0, now }
`;

// ARGV: slices, time of the take, then window and amount per limit.
const ADJUST = `
for i = 1, #KEYS do
  local size = tonumber(ARGV[i * 2 + 1]) / tonumber(ARGV[1])
  local slice = string.format('%.0f', math.floor(tonumber(ARGV[2]) / size))
  local n = redis.call('HGET', KEYS[i], slice)
  if n then redis.call('HSET', KEYS[i], slice, tostring(math.max(0, tonumber(n) + tonumber(ARGV[i * 2 + 2])))) end
end
return 1
`;

const PAUSE = `
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then redis.call('SET', KEYS[1], '1', 'PX', ARGV[1]) end
return 1
`;

/** Shares limits between processes and machines. Uses Redis time, so clocks do not need to agree. */
export class RedisStore implements Store {
  private readonly base: string;

  constructor(
    private readonly client: RedisClient,
    options: RedisStoreOptions,
  ) {
    // The braces keep all keys on one node in Redis Cluster.
    this.base = `${options.prefix ?? 'tokenpace'}:{${options.name}}`;
  }

  async take(charges: Charge[]): Promise<Taken> {
    const [waitMs, at] = (await this.run(
      TAKE,
      [`${this.base}:pause`, ...charges.map((c) => `${this.base}:${c.id}`)],
      [SLICES, ...charges.flatMap((c) => [c.limit, c.windowMs, c.amount])],
    )) as [number, number];
    if (Number(waitMs) > 0) return { waitMs: Number(waitMs) };
    return { waitMs: 0, ticket: { at: Number(at), windows: new Map(charges.map((c) => [c.id, c.windowMs])) } };
  }

  async adjust(ticket: unknown, changes: Array<{ id: string; amount: number }>): Promise<void> {
    const { at, windows } = ticket as { at: number; windows: Map<string, number> };
    const known = changes.filter((c) => c.amount !== 0 && windows.has(c.id));
    if (known.length === 0) return;
    await this.run(ADJUST, known.map((c) => `${this.base}:${c.id}`), [SLICES, at, ...known.flatMap((c) => [windows.get(c.id)!, c.amount])]);
  }

  async pause(ms: number): Promise<void> {
    if (ms > 0) await this.run(PAUSE, [`${this.base}:pause`], [Math.ceil(ms)]);
  }

  private run(script: string, keys: string[], args: number[]): Promise<unknown> {
    const client = this.client;
    const text = args.map(String);
    if ('runScript' in client) return client.runScript(script, keys, text);
    if ('defineCommand' in client) return client.eval(script, keys.length, ...keys, ...text);
    return client.eval(script, { keys, arguments: text });
  }
}
