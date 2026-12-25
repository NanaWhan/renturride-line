import { createHash, timingSafeEqual } from 'node:crypto';

export const CALLS_PER_HOUR = 5;
export const TOO_MANY_CALLS = 'Sorry, too many calls from this number. Please try again later.';
export const DAILY_LIMIT_REACHED = 'Sorry, this demo has used up its calls for today. Please try again tomorrow. Goodbye.';
export const OUT_OF_CREDIT = 'Sorry, this demo has run out of phone credit. You can still watch the sample call on the demo page. Goodbye.';

const HOUR_MS = 60 * 60 * 1000;

const codeDigest = (code: string) => createHash('sha256').update(code.trim().toLowerCase()).digest();

export function accessCodeMatches(expected: string, given: string): boolean {
  return timingSafeEqual(codeDigest(expected), codeDigest(given));
}

export class CallRateLimiter {
  private readonly calls = new Map<string, number[]>();
  private lastPrune = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly limit = CALLS_PER_HOUR,
    private readonly windowMs = HOUR_MS,
  ) {}

  get size(): number {
    return this.calls.size;
  }

  allow(caller: string, now = Date.now()): boolean {
    this.pruneStale(now);
    const recent = (this.calls.get(caller) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.calls.set(caller, recent);
      return false;
    }
    recent.push(now);
    this.calls.set(caller, recent);
    return true;
  }

  private pruneStale(now: number): void {
    if (now - this.lastPrune < this.windowMs) return;
    this.lastPrune = now;
    for (const [caller, times] of this.calls) {
      if (!times.some((t) => now - t < this.windowMs)) this.calls.delete(caller);
    }
  }
}

export type CallsSince = (since: Date) => Promise<string[]>;

const LONGEST_COUNT_MS = 1500;

interface DailyCallOptions {
  callsSince?: CallsSince | undefined;
  onError?: (error: unknown) => void;
  waitMs?: number;
}

export class DailyCallLimit {
  private day = Number.NaN;
  private calls = new Set<string>();
  private counting: Promise<void> | undefined;
  private counted = false;

  constructor(
    private readonly limit: number,
    private readonly options: DailyCallOptions = {},
  ) {}

  async allow(callSid: string, now = Date.now()): Promise<boolean> {
    await this.countToday(now);
    const others = this.calls.size - (this.calls.has(callSid) ? 1 : 0);
    if (others >= this.limit) return false;
    this.calls.add(callSid);
    return true;
  }

  async isFull(now = Date.now()): Promise<boolean> {
    await this.countToday(now);
    return this.calls.size >= this.limit;
  }

  private async countToday(now: number): Promise<void> {
    const day = new Date(now).setUTCHours(0, 0, 0, 0);
    if (day !== this.day) {
      this.day = day;
      this.calls = new Set();
      this.counting = undefined;
      this.counted = false;
    }
    const { callsSince, waitMs = LONGEST_COUNT_MS } = this.options;
    if (this.counted || !callsSince) return;
    this.counting ??= this.addCallsSince(callsSince, day);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.counting, new Promise((resolve) => (timer = setTimeout(resolve, waitMs)))]);
    clearTimeout(timer);
  }

  private async addCallsSince(callsSince: CallsSince, day: number): Promise<void> {
    try {
      const calls = await callsSince(new Date(day));
      if (day !== this.day) return;
      for (const callSid of calls) this.calls.add(callSid);
      this.counted = true;
    } catch (error) {
      if (day === this.day) this.counting = undefined;
      this.options.onError?.(error);
    }
  }
}

export interface Balance {
  amount: number;
  currency: string;
}

const ONE_BOOKING_USD = 0.35;
const BALANCE_MAX_AGE_MS = 60 * 1000;

interface CreditCheckOptions {
  balance?: (() => Promise<Balance>) | undefined;
  onError?: (error: unknown) => void;
  waitMs?: number;
}

export class CreditCheck {
  private read: { at: number; out: Promise<boolean> } | undefined;

  constructor(private readonly options: CreditCheckOptions) {}

  async isOut(now = Date.now()): Promise<boolean> {
    const { balance, waitMs = LONGEST_COUNT_MS } = this.options;
    if (!balance) return false;
    if (!this.read || now - this.read.at >= BALANCE_MAX_AGE_MS) this.read = { at: now, out: this.readInTime(balance, waitMs) };
    return this.read.out;
  }

  private async readInTime(balance: () => Promise<Balance>, waitMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), waitMs)));
    const out = await Promise.race([this.readBalance(balance), tooSlow]);
    clearTimeout(timer);
    return out;
  }

  private async readBalance(balance: () => Promise<Balance>): Promise<boolean> {
    try {
      const { amount, currency } = await balance();
      return currency === 'USD' && amount < ONE_BOOKING_USD;
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
  }
}
