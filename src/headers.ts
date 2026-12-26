export type HeadersLike = { get(name: string): string | null } | Record<string, string | string[] | number | null | undefined>;

export type LimitKind = 'requests' | 'tokens' | 'input' | 'output';

export interface ProviderLimit {
  kind: LimitKind;
  remaining: number;
  /** Milliseconds until the limit is fully restored. */
  resetMs: number;
  limit?: number;
}

export function getHeader(headers: HeadersLike | null | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const record = headers as Record<string, unknown>;
  const value = record[name] ?? record[Object.keys(record).find((key) => key.toLowerCase() === name) ?? ''];
  return value === undefined || value === null ? undefined : String(Array.isArray(value) ? value[0] : value);
}

/** How long the server asked us to wait, from `retry-after-ms` or `retry-after`. */
export function retryAfterMs(headers: HeadersLike | null | undefined): number | undefined {
  const ms = Number(getHeader(headers, 'retry-after-ms') || NaN);
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const value = getHeader(headers, 'retry-after');
  if (!value) return undefined;
  const wait = Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(wait) ? Math.max(0, wait) : undefined;
}

/** Reads `6m0s`, `23h56m12.07s`, `9ms`, a number of seconds, or a date. */
export function parseReset(value: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(value)) {
    const n = Number(value);
    return n > 1e9 ? Math.max(0, n * 1000 - Date.now()) : n * 1000;
  }
  if (/^(\d+(\.\d+)?(ms|[dhms]))+$/.test(value)) {
    const units: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
    let total = 0;
    for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|[dhms])/g)) total += Number(amount) * units[unit!]!;
    return total;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const NAMES: Array<[LimitKind, (part: string) => string]> = [
  // OpenAI, and the many providers that copy its headers
  ['requests', (part) => `x-ratelimit-${part}-requests`],
  ['tokens', (part) => `x-ratelimit-${part}-tokens`],
  ['tokens', (part) => `x-ratelimit-${part}-project-tokens`],
  // Anthropic
  ['requests', (part) => `anthropic-ratelimit-requests-${part}`],
  ['tokens', (part) => `anthropic-ratelimit-tokens-${part}`],
  ['input', (part) => `anthropic-ratelimit-input-tokens-${part}`],
  ['output', (part) => `anthropic-ratelimit-output-tokens-${part}`],
];

export function readLimits(headers: HeadersLike | null | undefined): ProviderLimit[] {
  const found = new Map<LimitKind, ProviderLimit>();
  for (const [kind, name] of NAMES) {
    const remainingText = getHeader(headers, name('remaining'));
    const resetText = getHeader(headers, name('reset'));
    if (!remainingText || !resetText) continue;
    const remaining = Number(remainingText);
    const resetMs = parseReset(resetText);
    const limit = Number(getHeader(headers, name('limit')) || NaN);
    // Some OpenAI replies carry -1 or 0 placeholders instead of real numbers.
    if (!(remaining >= 0) || resetMs === undefined || limit <= 0) continue;
    const previous = found.get(kind);
    if (previous && previous.remaining <= remaining) continue;
    found.set(kind, { kind, remaining, resetMs, ...(Number.isFinite(limit) ? { limit } : {}) });
  }
  return [...found.values()];
}
