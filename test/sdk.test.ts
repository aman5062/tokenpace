// Uses the real OpenAI and Anthropic SDKs against a local server that behaves like the providers.
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPacer, createPacerGroup } from '../src/index.js';

type Handler = (body: any, res: ServerResponse, call: number) => void;
const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));

async function serve(handler: Handler) {
  let calls = 0;
  const server = createServer(async (req: IncomingMessage, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    handler(text ? JSON.parse(text) : undefined, res, ++calls);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: () => calls };
}
const send = (res: ServerResponse, status: number, body: unknown, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
const chat = { id: 'c', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' } }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } };
const ask = { model: 'test-model', messages: [{ role: 'user' as const, content: 'hello' }], max_tokens: 50 };

describe('OpenAI SDK', () => {
  it('retries a rate limit and counts the tokens really used', async () => {
    const server = await serve((_body, res, call) => (call === 1 ? send(res, 429, { error: { code: 'rate_limit_exceeded' } }, { 'retry-after-ms': '40' }) : send(res, 200, chat)));
    const pacer = createPacer({ tokensPerMinute: 1000 });
    const client = new OpenAI({ apiKey: 'test', baseURL: server.url, fetch: pacer.fetch, maxRetries: 0 });
    const reply = await client.chat.completions.create(ask);
    expect(reply.choices[0]!.message.content).toBe('hi');
    await new Promise((r) => setTimeout(r, 20));
    expect(pacer.stats()).toMatchObject({ completed: 1, retries: 1, requests: 2, tokens: 9 });
  });

  it('gives the SDK its normal error when the account has no credit', async () => {
    const server = await serve((_body, res) => send(res, 429, { error: { code: 'insufficient_quota', message: 'Add credit' } }));
    const client = new OpenAI({ apiKey: 'test', baseURL: server.url, fetch: createPacer().fetch, maxRetries: 0 });
    await expect(client.chat.completions.create(ask)).rejects.toMatchObject({ status: 429, code: 'insufficient_quota' });
    expect(server.calls()).toBe(1);
  });

  it('streams, and can still be cancelled while streaming', async () => {
    let closed = false;
    const server = await serve((_body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.on('close', () => (closed = true));
      const timer = setInterval(() => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'a' } }] })}\n\n`), 5);
      res.on('close', () => clearInterval(timer));
    });
    const client = new OpenAI({ apiKey: 'test', baseURL: server.url, fetch: createPacer().fetch, maxRetries: 0 });
    const stream = await client.chat.completions.create({ ...ask, stream: true });
    let text = '';
    for await (const event of stream) {
      text += event.choices[0]!.delta.content;
      if (text.length === 3) stream.controller.abort();
    }
    expect(text).toMatch(/^aaa/);
    await expect.poll(() => closed).toBe(true);
  });
});

describe('Anthropic SDK', () => {
  it('works, and slows down when headers say little is left', async () => {
    const reset = () => new Date(Date.now() + 300).toISOString();
    const server = await serve((_body, res) =>
      send(res, 200, { id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 5, output_tokens: 1 } }, {
        'anthropic-ratelimit-requests-limit': '50',
        'anthropic-ratelimit-requests-remaining': '0',
        'anthropic-ratelimit-requests-reset': reset(),
      }),
    );
    const waits: number[] = [];
    const pacer = createPacer({ onWait: (ms) => waits.push(ms) });
    const client = new Anthropic({ apiKey: 'test', baseURL: server.url, fetch: pacer.fetch, maxRetries: 0 });
    await client.messages.create(ask);
    await client.messages.create(ask);
    expect(server.calls()).toBe(2);
    expect(waits.length).toBeGreaterThan(0);
  });
});

it('a group keeps a separate limit for each model', async () => {
  const server = await serve((_body, res) => send(res, 200, chat));
  const group = createPacerGroup((model) => ({ requestsPerMinute: model === 'big' ? 1 : 100 }));
  const client = new OpenAI({ apiKey: 'test', baseURL: server.url, fetch: group.fetch, maxRetries: 0 });
  await Promise.all(['big', 'small', 'small', 'small'].map((model) => client.chat.completions.create({ ...ask, model })));
  expect(group.for('big').stats().requests).toBe(1);
  expect(group.for('small').stats().requests).toBe(3);
});

it('a large max_tokens does not make a request impossible', async () => {
  const server = await serve((_body, res) => send(res, 200, chat));
  const pacer = createPacer({ outputTokensPerMinute: 1000 });
  const reply = await pacer.fetch(server.url, { method: 'POST', body: JSON.stringify({ ...ask, max_tokens: 64_000 }) });
  expect(reply.status).toBe(200);
});
