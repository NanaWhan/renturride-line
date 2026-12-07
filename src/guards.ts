export const CALLS_PER_HOUR = 5;
export const TOO_MANY_CALLS = 'Sorry, too many calls from this number. Please try again later.';

const HOUR_MS = 60 * 60 * 1000;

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
