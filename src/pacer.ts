import { TokenPaceError } from './errors.js';
import { getHeader, readLimits, retryAfterMs, type HeadersLike, type LimitKind } from './headers.js';
import { MemoryStore, type Charge, type Store } from './store.js';
import { estimateTokens, usageFrom, type Tokens } from './tokens.js';

export interface Limits {
  requestsPerMinute?: number;
  /** Input and output tokens together, as OpenAI counts them. */
  tokensPerMinute?: number;
  /** Input tokens only, as Anthropic counts them. */
  inputTokensPerMinute?: number;
  outputTokensPerMinute?: number;
  requestsPerDay?: number;
  tokensPerDay?: number;
}

export interface RetryInfo {
  /** The attempt that failed, counting from 1. */
  attempt: number;
  delayMs: number;
  error: unknown;
}

export interface PacerOptions extends Limits {
  /** Most requests running at once in this process. Default: no limit. */
  concurrency?: number;
  /** Shortest gap between two starts, in milliseconds. Default: 0. */
  minGapMs?: number;
  /** Retries after a rate limit, server error or lost connection. Default: 5. */
  maxRetries?: number;
  /** First retry delay. Doubles each time, with some randomness. Default: 500. */
  retryDelayMs?: number;
  /** Longest wait before a retry. If the server asks for longer, the error is passed on. Default: 60,000. */
  maxRetryDelayMs?: number;
  /** Longest time for one attempt. Default: no limit. */
  timeoutMs?: number;
  /** Most requests waiting. Beyond this, new ones fail with `queue_full`. Default: no limit. */
  maxQueue?: number;
  /** Total allowed over the life of this pacer, to stop runaway spending. */
  budget?: { requests?: number; tokens?: number };
  /** Where usage is counted. Default: this process's memory. */
  store?: Store;
  /** Decides whether an error is worth retrying, instead of the built-in rules. */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Estimates tokens for `pacer.fetch`, instead of the built-in guess. */
  estimate?: (body: unknown) => Tokens;
  onRetry?: (info: RetryInfo) => void;
  /** Called when the next request has to wait for a limit. */
  onWait?: (ms: number) => void;
}

export interface RunOptions {
  /** Expected tokens. A plain number counts as input. Corrected from the reply's `usage` when there is one. */
  tokens?: number | Partial<Tokens>;
  /** Higher runs first. Default: 0. */
  priority?: number;
  signal?: AbortSignal;
}

export interface RunContext {
  /** Aborts on cancellation or timeout. Pass it to your request. */
  signal: AbortSignal;
  /** Counts from 1. */
  attempt: number;
  /** Sets the tokens really used, when the reply has no `usage`. */
  report(tokens: number | Partial<Tokens>): void;
  /** Learns the provider's limits from response headers. */
  observe(headers: HeadersLike): void;
}

export interface PacerStats {
  queued: number;
  active: number;
  completed: number;
  failed: number;
  retries: number;
  requests: number;
  tokens: number;
}

interface Job {
  task: (context: RunContext) => unknown;
  tokens: Tokens;
  priority: number;
  order: number;
  attempt: number;
  signal: AbortSignal | undefined;
  settled: boolean;
  cancelRetry?: () => void;
  stopListening?: () => void;
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
}

/** What the provider last said about one limit. */
interface ProviderState {
  /** Left at `at`, less what has been started since. */
  remaining: number;
  at: number;
  resetAt: number;
  /** How much comes back per millisecond. */
  refill: number;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const RETRY_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);
/** `setTimeout` treats anything longer as zero. */
const MAX_TIMER = 2 ** 31 - 1;

const amountOf = (kind: LimitKind, t: Tokens) => (kind === 'requests' ? 1 : kind === 'tokens' ? t.input + t.output : t[kind]);
const toTokens = (t: number | Partial<Tokens> | undefined): Tokens => (typeof t === 'number' ? { input: t, output: 0 } : { input: t?.input ?? 0, output: t?.output ?? 0 });

/** An HTTP error reply, kept so `fetch` can hand it back once retries run out. */
class ReplyError extends Error {
  constructor(readonly response: Response, readonly code: string | undefined) {
    super(`HTTP ${response.status}`);
  }
  get status() {
    return this.response.status;
  }
  get headers() {
    return this.response.headers;
  }
}

export class Pacer {
  private readonly rules: Array<{ id: string; kind: LimitKind; limit: number; windowMs: number }>;
  private readonly store: Store;
  private readonly queue: Job[] = [];
  private readonly provider = new Map<LimitKind, ProviderState>();
  private readonly retrying = new Set<Job>();
  private readonly counts = { active: 0, completed: 0, failed: 0, retries: 0, requests: 0, tokens: 0 };
  private idle: Array<() => void> = [];
  private order = 0;
  private lastStart = -Infinity;
  private pumping = false;
  private pumpAgain = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly options: PacerOptions = {}) {
    const rule = (id: string, kind: LimitKind, limit: number | undefined, windowMs: number) => {
      if (limit === undefined) return [];
      if (!(limit > 0)) throw new RangeError(`${id} must be more than 0`);
      return [{ id, kind, limit, windowMs }];
    };
    this.rules = [
      ...rule('requestsPerMinute', 'requests', options.requestsPerMinute, MINUTE),
      ...rule('tokensPerMinute', 'tokens', options.tokensPerMinute, MINUTE),
      ...rule('inputTokensPerMinute', 'input', options.inputTokensPerMinute, MINUTE),
      ...rule('outputTokensPerMinute', 'output', options.outputTokensPerMinute, MINUTE),
      ...rule('requestsPerDay', 'requests', options.requestsPerDay, DAY),
      ...rule('tokensPerDay', 'tokens', options.tokensPerDay, DAY),
    ];
    if (options.concurrency !== undefined && !(options.concurrency >= 1)) throw new RangeError('concurrency must be at least 1');
    this.store = options.store ?? new MemoryStore();
  }

  /** Runs `task` when the limits allow it, retrying if it fails for a temporary reason. */
  run<T>(task: (context: RunContext) => T | PromiseLike<T>, options: RunOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const { signal } = options;
      const tokens = toTokens(options.tokens);
      if (this.closed) return reject(new TokenPaceError('closed', 'This pacer is closed'));
      if (signal?.aborted) return reject(signal.reason);
      if (this.queue.length >= (this.options.maxQueue ?? Infinity)) return reject(new TokenPaceError('queue_full', `${this.queue.length} requests are already waiting`));
      const tooSmall = this.rules.find((r) => amountOf(r.kind, tokens) > r.limit);
      if (tooSmall) {
        return reject(new TokenPaceError('too_large', `This request needs ${amountOf(tooSmall.kind, tokens)} but ${tooSmall.id} is ${tooSmall.limit}`));
      }

      const job: Job = { task, tokens, priority: options.priority ?? 0, order: this.order++, attempt: 0, signal, settled: false, resolve, reject };
      if (signal) {
        const onAbort = () => this.cancel(job, signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        job.stopListening = () => signal.removeEventListener('abort', onAbort);
      }
      this.enqueue(job);
    });
  }

  /**
   * A `fetch` that follows the limits, retries, and reads the provider's limit headers. Give it to an SDK:
   * `new OpenAI({ fetch: pacer.fetch, maxRetries: 0 })`.
   */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const body = await readBody(input, init);
    // A streamed body can only be sent once.
    const replayable = !(init?.body instanceof ReadableStream);
    const tokens = body === undefined ? undefined : this.fit((this.options.estimate ?? estimateTokens)(body));
    const countsTokens = this.rules.some((r) => r.kind !== 'requests') || this.options.budget?.tokens !== undefined;

    try {
      return await this.run(
        async (context) => {
          const response = await globalThis.fetch(input instanceof Request ? input.clone() : input, {
            ...init,
            // The caller's own signal must keep working after this returns, while a streamed reply is read.
            signal: signal ? AbortSignal.any([context.signal, signal]) : context.signal,
          });
          context.observe(response.headers);
          if (!response.ok) {
            const error = new ReplyError(response, await errorCode(response));
            if (!replayable) return response;
            throw error;
          }
          if (countsTokens && response.headers.get('content-type')?.includes('application/json')) {
            void response.clone().json().then((reply) => {
              const usage = usageFrom(reply);
              if (usage) context.report(usage);
            }, () => {});
          }
          return response;
        },
        { ...(tokens ? { tokens } : {}), ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      if (error instanceof ReplyError) return error.response;
      throw error;
    }
  };

  /** Learns the provider's limits from response headers. `fetch` does this for you. */
  observe(headers: HeadersLike): void {
    const now = performance.now();
    for (const { kind, remaining, resetMs, limit } of readLimits(headers)) {
      const refill = limit !== undefined && limit > remaining && resetMs > 0 ? (limit - remaining) / resetMs : 0;
      this.provider.set(kind, { remaining, at: now, resetAt: now + resetMs, refill });
    }
    this.pump();
  }

  stats(): PacerStats {
    return { queued: this.queue.length + this.retrying.size, ...this.counts };
  }

  /** Resolves when nothing is waiting or running. */
  onIdle(): Promise<void> {
    return new Promise((resolve) => {
      this.idle.push(resolve);
      this.checkIdle();
    });
  }

  /** Fails everything still waiting and accepts nothing new. Running requests may finish. */
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const job of [...this.queue, ...this.retrying]) this.cancel(job, new TokenPaceError('closed', 'This pacer is closed'));
  }

  // --- internals -------------------------------------------------------------------------------

  private enqueue(job: Job): void {
    let i = this.queue.length;
    while (i > 0 && (this.queue[i - 1]!.priority < job.priority || (this.queue[i - 1]!.priority === job.priority && this.queue[i - 1]!.order > job.order))) i--;
    this.queue.splice(i, 0, job);
    this.pump();
  }

  private cancel(job: Job, reason: unknown): void {
    if (job.settled) return;
    job.cancelRetry?.();
    const i = this.queue.indexOf(job);
    if (i >= 0) this.queue.splice(i, 1);
    this.settle(job, () => job.reject(reason), false);
    this.pump();
  }

  private settle(job: Job, finish: () => void, ok: boolean): void {
    if (job.settled) return;
    job.settled = true;
    job.stopListening?.();
    this.counts[ok ? 'completed' : 'failed']++;
    finish();
    this.checkIdle();
  }

  private checkIdle(): void {
    if (this.queue.length + this.retrying.size + this.counts.active > 0) return;
    for (const resolve of this.idle.splice(0)) resolve();
  }

  private pump(): void {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    this.pumpAgain = false;
    clearTimeout(this.timer);
    void this.startReady().then((waitMs) => {
      this.pumping = false;
      if (this.closed) return;
      if (this.pumpAgain) return this.pump();
      if (waitMs === undefined) return;
      if (waitMs > 0) this.options.onWait?.(waitMs);
      this.timer = setTimeout(() => this.pump(), Math.min(Math.ceil(waitMs), MAX_TIMER));
    });
  }

  /** Starts every request that may start now. Returns how long to wait if a limit stopped it. */
  private async startReady(): Promise<number | undefined> {
    while (this.queue.length > 0 && this.counts.active < (this.options.concurrency ?? Infinity)) {
      const job = this.queue[0]!;
      const over = this.overBudget(job);
      if (over) {
        this.cancel(job, over);
        continue;
      }
      const localWait = Math.max(this.lastStart + (this.options.minGapMs ?? 0) - performance.now(), this.providerWait(job));
      if (localWait > 0) return localWait;

      const charges: Charge[] = this.rules.map((r) => ({ id: r.id, limit: r.limit, windowMs: r.windowMs, amount: amountOf(r.kind, job.tokens) }));
      let taken;
      try {
        taken = await this.store.take(charges);
      } catch (error) {
        this.cancel(job, error);
        continue;
      }
      if (taken.waitMs > 0) return taken.waitMs;
      const i = this.queue.indexOf(job);
      if (i === -1) {
        // Cancelled while the store was answering, so give back what it took.
        this.adjust(taken.ticket, charges.map((c) => ({ id: c.id, amount: -c.amount })));
        continue;
      }
      this.queue.splice(i, 1);
      void this.start(job, taken.ticket);
    }
    return undefined;
  }

  private overBudget(job: Job): TokenPaceError | undefined {
    const { budget } = this.options;
    if (budget?.requests !== undefined && this.counts.requests + 1 > budget.requests) return new TokenPaceError('budget', `The budget of ${budget.requests} requests is used up`);
    if (budget?.tokens !== undefined && this.counts.tokens + amountOf('tokens', job.tokens) > budget.tokens) {
      return new TokenPaceError('budget', `This request would pass the budget of ${budget.tokens} tokens`);
    }
    return undefined;
  }

  private providerWait(job: Job): number {
    const now = performance.now();
    let wait = 0;
    for (const [kind, state] of this.provider) {
      if (state.resetAt <= now) {
        this.provider.delete(kind);
        continue;
      }
      const short = amountOf(kind, job.tokens) - state.remaining;
      if (short <= 0) continue;
      // Capacity comes back steadily, so there is no need to wait for a full reset.
      const readyAt = state.refill > 0 ? Math.min(state.resetAt, state.at + short / state.refill) : state.resetAt;
      wait = Math.max(wait, readyAt - now);
    }
    return wait;
  }

  private async start(job: Job, ticket: unknown): Promise<void> {
    job.attempt++;
    this.lastStart = performance.now();
    this.counts.active++;
    this.counts.requests++;
    let charged = job.tokens;
    this.counts.tokens += amountOf('tokens', charged);
    for (const [kind, state] of this.provider) state.remaining -= amountOf(kind, job.tokens);

    const setTokens = (actual: Tokens) => {
      this.counts.tokens += amountOf('tokens', actual) - amountOf('tokens', charged);
      const before = charged;
      charged = actual;
      this.adjust(ticket, this.rules.filter((r) => r.kind !== 'requests').map((r) => ({ id: r.id, amount: amountOf(r.kind, actual) - amountOf(r.kind, before) })));
    };

    const abort = new AbortController();
    const onAbort = () => abort.abort(job.signal!.reason);
    job.signal?.addEventListener('abort', onAbort, { once: true });
    const { timeoutMs } = this.options;
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => abort.abort(new TokenPaceError('timeout', `The request took longer than ${timeoutMs} ms`)), timeoutMs);

    let reported = false;
    const context: RunContext = {
      signal: abort.signal,
      attempt: job.attempt,
      report: (tokens) => {
        reported = true;
        setTokens(toTokens(tokens));
      },
      observe: (headers) => this.observe(headers),
    };

    try {
      const aborted = new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }));
      const result = await Promise.race([(async () => job.task(context))(), aborted]);
      const usage = reported ? undefined : usageFrom(result);
      if (usage) setTokens(usage);
      this.counts.active--;
      this.settle(job, () => job.resolve(result), true);
    } catch (error) {
      this.counts.active--;
      // Rejected requests use no tokens.
      if (statusOf(error) === 429) setTokens({ input: 0, output: 0 });
      this.failed(job, error);
    } finally {
      clearTimeout(timeout);
      job.signal?.removeEventListener('abort', onAbort);
      this.pump();
    }
  }

  private failed(job: Job, error: unknown): void {
    const headers = headersOf(error);
    if (headers) this.observe(headers);
    const asked = retryAfterMs(headers);
    const { maxRetries = 5, retryDelayMs = 500, maxRetryDelayMs = 60_000 } = this.options;
    const retry =
      !job.settled &&
      !this.closed &&
      !job.signal?.aborted &&
      job.attempt <= maxRetries &&
      (asked ?? 0) <= maxRetryDelayMs &&
      (this.options.shouldRetry ?? isTemporary)(error, job.attempt);
    if (!retry) return this.settle(job, () => job.reject(error), false);

    const backoff = Math.min(maxRetryDelayMs, retryDelayMs * 2 ** (job.attempt - 1));
    const delayMs = asked === undefined ? backoff * (0.5 + Math.random() / 2) : asked + Math.random() * Math.min(250, asked / 10);
    // The server's request to wait applies to every caller, not just this one.
    if (asked !== undefined && statusOf(error) === 429) void Promise.resolve(this.store.pause(asked)).catch(() => {});

    this.counts.retries++;
    this.options.onRetry?.({ attempt: job.attempt, delayMs, error });
    this.retrying.add(job);
    const timer = setTimeout(() => {
      this.retrying.delete(job);
      this.enqueue(job);
    }, delayMs);
    job.cancelRetry = () => {
      clearTimeout(timer);
      this.retrying.delete(job);
    };
  }

  /** An estimate is only a guess, so it must not be the reason a request can never run. */
  private fit(tokens: Tokens): Tokens {
    let { input, output } = tokens;
    for (const { kind, limit } of this.rules) {
      if (kind === 'input' || kind === 'tokens') input = Math.min(input, limit);
      if (kind === 'output') output = Math.min(output, limit);
      if (kind === 'tokens') output = Math.min(output, limit - input);
    }
    return { input, output };
  }

  private adjust(ticket: unknown, changes: Array<{ id: string; amount: number }>): void {
    if (changes.length === 0) return;
    // Losing a correction only makes the count slightly off, so it must not fail the request.
    void Promise.resolve()
      .then(() => this.store.adjust(ticket, changes))
      .then(() => this.pump(), () => {});
  }
}

export function createPacer(options?: PacerOptions): Pacer {
  return new Pacer(options);
}

/** A separate pacer for each model or API key, because providers limit each one separately. */
export class PacerGroup {
  private readonly pacers = new Map<string, Pacer>();

  constructor(private readonly optionsFor: (key: string) => PacerOptions) {}

  for(key: string): Pacer {
    let pacer = this.pacers.get(key);
    if (!pacer) this.pacers.set(key, (pacer = new Pacer(this.optionsFor(key))));
    return pacer;
  }

  /** Like `pacer.fetch`, choosing the pacer by the request's `model`. */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const model = ((await readBody(input, init)) as { model?: unknown } | undefined)?.model;
    return this.for(typeof model === 'string' ? model : 'default').fetch(input, init);
  };

  close(): void {
    for (const pacer of this.pacers.values()) pacer.close();
  }
}

export function createPacerGroup(optionsFor: (key: string) => PacerOptions): PacerGroup {
  return new PacerGroup(optionsFor);
}

/** The built-in retry rule: rate limits, server errors and lost connections, but not billing problems. */
export function isTemporary(error: unknown): boolean {
  if (error instanceof TokenPaceError) return error.code === 'timeout';
  const e = error as any;
  const told = getHeader(headersOf(error), 'x-should-retry');
  if (told === 'true') return true;
  if (told === 'false') return false;
  // OpenAI also sends 429 when the account has no credit left. Waiting does not help.
  const code = e?.code ?? e?.error?.code ?? e?.error?.type;
  if (code === 'insufficient_quota' || code === 'billing_hard_limit_reached') return false;
  const status = statusOf(error);
  if (status !== undefined) return RETRY_STATUS.has(status);
  if (RETRY_CODES.has(e?.code) || RETRY_CODES.has(e?.cause?.code)) return true;
  return e?.name === 'APIConnectionError' || e?.name === 'APIConnectionTimeoutError' || (e instanceof TypeError && e.message === 'fetch failed');
}

function statusOf(error: unknown): number | undefined {
  const e = error as any;
  const status = e?.status ?? e?.statusCode ?? e?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

function headersOf(error: unknown): HeadersLike | undefined {
  const e = error as any;
  return e?.headers ?? e?.responseHeaders ?? e?.response?.headers ?? undefined;
}

async function readBody(input: string | URL | Request, init?: RequestInit): Promise<unknown> {
  try {
    if (typeof init?.body === 'string') return JSON.parse(init.body);
    if (!init?.body && input instanceof Request && input.body) return await input.clone().json();
  } catch {
    // Not JSON, so there is nothing to estimate from.
  }
  return undefined;
}

async function errorCode(response: Response): Promise<string | undefined> {
  if (response.status !== 429) return undefined;
  try {
    const { error } = (await response.clone().json()) as { error?: { code?: string; type?: string } };
    return error?.code ?? error?.type;
  } catch {
    return undefined;
  }
}
