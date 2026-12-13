export interface DemoPaymentLink {
  car: string;
  paymentLink: string;
  expiresAt: string;
}

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

export class DemoLinkStore {
  private readonly links = new Map<string, DemoPaymentLink>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ttlMs = DEFAULT_TTL_MS) {}

  record(pair: string, link: DemoPaymentLink): void {
    const existing = this.timers.get(pair);
    if (existing) clearTimeout(existing);
    this.links.set(pair, link);
    const timer = setTimeout(() => {
      this.links.delete(pair);
      this.timers.delete(pair);
    }, this.ttlMs);
    timer.unref();
    this.timers.set(pair, timer);
  }

  get(pair: string): DemoPaymentLink | undefined {
    return this.links.get(pair);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.links.clear();
  }
}
