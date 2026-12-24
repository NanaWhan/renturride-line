export interface DemoPaymentLink {
  bookingId: string;
  car: string;
  paymentLink: string;
  expiresAt: string;
  reference?: string;
}

export interface DemoOwnerText {
  bookingId: string;
  car: string;
  start: string;
  end: string;
  area: string;
  expiresAt: string;
  status: 'open' | 'yes' | 'no' | 'closed';
}

export interface DemoEvent {
  step: string;
  detail: string;
  ms?: number;
  at: string;
}

export interface DemoCallerMemory {
  customerName?: string;
  customerPhone?: string;
  lastCar?: string;
  lastReference?: string;
}

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_EVENTS_PER_PAIR = 120;
const MAX_CAPTION_LENGTH = 600;

export function captionText(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_CAPTION_LENGTH ? `${clean.slice(0, MAX_CAPTION_LENGTH - 1)}…` : clean;
}

export class DemoLinkStore {
  private readonly links = new Map<string, DemoPaymentLink>();
  private readonly cancelled = new Map<string, Set<string>>();
  private readonly ownerTexts = new Map<string, DemoOwnerText>();
  private readonly events = new Map<string, DemoEvent[]>();
  private readonly callers = new Map<string, DemoCallerMemory>();
  private readonly calls = new Map<string, string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ttlMs = DEFAULT_TTL_MS) {}

  private touch(pair: string): void {
    const existing = this.timers.get(pair);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.links.delete(pair);
      this.cancelled.delete(pair);
      this.ownerTexts.delete(pair);
      this.events.delete(pair);
      this.callers.delete(pair);
      this.timers.delete(pair);
      for (const [sid, p] of this.calls) {
        if (p === pair) this.calls.delete(sid);
      }
    }, this.ttlMs);
    timer.unref();
    this.timers.set(pair, timer);
  }

  record(pair: string, link: DemoPaymentLink): void {
    if (this.cancelled.get(pair)?.has(link.bookingId)) return;
    this.links.set(pair, link);
    this.touch(pair);
  }

  cancel(pair: string, bookingId: string): void {
    const ids = this.cancelled.get(pair) ?? new Set<string>();
    ids.add(bookingId);
    this.cancelled.set(pair, ids);
    if (this.links.get(pair)?.bookingId === bookingId) this.links.delete(pair);
    this.touch(pair);
  }

  cancelledBookings(pair: string): string[] {
    return [...(this.cancelled.get(pair) ?? [])];
  }

  get(pair: string): DemoPaymentLink | undefined {
    return this.links.get(pair);
  }

  recordOwnerText(pair: string, text: Omit<DemoOwnerText, 'status'>): void {
    if (this.ownerTexts.get(pair)?.bookingId === text.bookingId) return;
    this.ownerTexts.set(pair, { ...text, status: 'open' });
    this.touch(pair);
  }

  settleOwnerText(pair: string, bookingId: string, status: 'yes' | 'no' | 'closed'): void {
    const text = this.ownerTexts.get(pair);
    if (text?.bookingId === bookingId && text.status === 'open') text.status = status;
  }

  ownerText(pair: string): DemoOwnerText | undefined {
    const text = this.ownerTexts.get(pair);
    if (!text) return undefined;
    const over = this.cancelled.get(pair)?.has(text.bookingId) === true || Date.parse(text.expiresAt) <= Date.now();
    return { ...text, status: text.status === 'open' && over ? 'closed' : text.status };
  }

  rememberCaller(pair: string, patch: DemoCallerMemory): void {
    const current = this.callers.get(pair) ?? {};
    this.callers.set(pair, { ...current, ...patch });
    this.touch(pair);
  }

  getCaller(pair: string): DemoCallerMemory | undefined {
    const found = this.callers.get(pair);
    return found ? { ...found } : undefined;
  }

  addEvent(pair: string, event: Omit<DemoEvent, 'at'> & { at?: string }): void {
    const list = this.events.get(pair) ?? [];
    list.push({
      step: event.step,
      detail: event.detail,
      ...(event.ms !== undefined ? { ms: Math.round(event.ms) } : {}),
      at: event.at ?? new Date().toISOString(),
    });
    if (list.length > MAX_EVENTS_PER_PAIR) {
      list.splice(0, list.length - MAX_EVENTS_PER_PAIR);
    }
    this.events.set(pair, list);
    this.touch(pair);
  }

  getEvents(pair: string): DemoEvent[] {
    return [...(this.events.get(pair) ?? [])];
  }

  bindCall(callSid: string, pair: string): void {
    this.calls.set(callSid, pair);
    this.touch(pair);
  }

  pairForCall(callSid: string): string | undefined {
    return this.calls.get(callSid);
  }

  unbindCall(callSid: string): void {
    this.calls.delete(callSid);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.links.clear();
    this.cancelled.clear();
    this.ownerTexts.clear();
    this.events.clear();
    this.callers.clear();
    this.calls.clear();
  }
}
