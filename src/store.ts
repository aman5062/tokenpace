/** One limit, and how much of it a request uses. */
export interface Charge {
  id: string;
  limit: number;
  windowMs: number;
  amount: number;
}

export type Taken = { waitMs: 0; ticket: unknown } | { waitMs: number; ticket?: undefined };

/** Keeps count of what has been used. Implement this to share limits through your own database. */
export interface Store {
  /** Uses all charges at once, or none and says how long to wait before trying again. */
  take(charges: Charge[]): Taken | Promise<Taken>;
  /** Corrects an earlier `take`. `amount` is the difference and may be negative. */
  adjust(ticket: unknown, changes: Array<{ id: string; amount: number }>): void | Promise<void>;
  /** Stops everything that shares this store for a while. */
  pause(ms: number): void | Promise<void>;
}

interface Entry {
  at: number;
  amount: number;
}

/** Counts exactly, for one process: never more than the limit in any window. */
export class MemoryStore implements Store {
  private readonly windows = new Map<string, Entry[]>();
  private pausedUntil = 0;

  take(charges: Charge[]): Taken {
    const now = performance.now();
    let waitMs = this.pausedUntil - now;

    for (const { id, limit, windowMs, amount } of charges) {
      const entries = this.windows.get(id) ?? [];
      const firstLive = entries.findIndex((e) => e.at > now - windowMs);
      const live = firstLive === 0 ? entries : firstLive === -1 ? [] : entries.slice(firstLive);
      this.windows.set(id, live);

      let used = live.reduce((sum, e) => sum + e.amount, 0);
      for (const entry of live) {
        if (used + amount <= limit) break;
        used -= entry.amount;
        waitMs = Math.max(waitMs, entry.at + windowMs - now);
      }
    }
    if (waitMs > 0) return { waitMs };

    const ticket = new Map<string, Entry>();
    for (const { id, amount } of charges) {
      const entry = { at: now, amount };
      this.windows.get(id)!.push(entry);
      ticket.set(id, entry);
    }
    return { waitMs: 0, ticket };
  }

  adjust(ticket: unknown, changes: Array<{ id: string; amount: number }>): void {
    for (const { id, amount } of changes) {
      const entry = (ticket as Map<string, Entry>).get(id);
      if (entry) entry.amount = Math.max(0, entry.amount + amount);
    }
  }

  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, performance.now() + ms);
  }
}
