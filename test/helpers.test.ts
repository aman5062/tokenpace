import { describe, expect, it } from 'vitest';
import { estimateTokens, usageFrom } from '../src/index.js';
import { parseReset, retryAfterMs } from '../src/headers.js';

it.each<[string, number | undefined]>([
  ['6m0s', 360_000],
  ['23h56m12.07s', 86_172_070],
  ['9ms', 9],
  ['1s', 1000],
  ['2.5', 2500],
  ['soon', undefined],
])('parseReset(%s)', (text, expected) => {
  const ms = parseReset(text);
  if (expected === undefined) expect(ms).toBeUndefined();
  else expect(ms).toBeCloseTo(expected, 3);
});

it('reads every form of retry-after', () => {
  expect(retryAfterMs({ 'retry-after-ms': '150', 'retry-after': '9' })).toBe(150);
  expect(retryAfterMs(new Headers({ 'Retry-After': '2' }))).toBe(2000);
  expect(retryAfterMs({ 'retry-after': new Date(Date.now() + 5000).toUTCString() })).toBeGreaterThan(3000);
  expect(retryAfterMs({})).toBeUndefined();
});

describe('tokens', () => {
  it('reads usage from each provider', () => {
    expect(usageFrom({ usage: { prompt_tokens: 3, completion_tokens: 4 } })).toEqual({ input: 3, output: 4 });
    expect(usageFrom({ usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 99, output_tokens: 4 } })).toEqual({ input: 13, output: 4 });
    expect(usageFrom('text')).toBeUndefined();
  });

  it('estimates from a request body', () => {
    expect(estimateTokens({ messages: [{ role: 'user', content: 'x '.repeat(200) }], max_tokens: 50 })).toEqual({ input: 101, output: 50 });
    const image = estimateTokens({ input: [{ type: 'input_image', image_url: `data:image/png;base64,${'A'.repeat(500_000)}` }] });
    expect(image.input).toBeLessThan(1100);
  });
});
