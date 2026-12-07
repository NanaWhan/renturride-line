import type { BackendClient } from './backend/client.js';

export type OwnerResult = { outcome: 'yes' } | { outcome: 'no'; busyUntil?: string } | { outcome: 'no_answer' };

export interface OwnerRequest {
  bookingId: string;
  renterCallSid: string;
  ownerTarget: string;
  car: string;
  start: string;
  end: string;
  area: string;
}

export interface ResolveResult {
  status: 'recorded' | 'duplicate' | 'moved_on' | 'failed' | 'unknown';
}

export type CoordinatorBackend = Pick<BackendClient, 'ownerAnswer' | 'paymentLink'>;

export interface CoordinatorDeps {
  backend: CoordinatorBackend;
  placeCall(target: string, bookingId: string): Promise<string>;
  placeRenterCall?(target: string, bookingId: string): Promise<string>;
  log(entry: Record<string, unknown>): void;
  simulatedYesMs?: number;
  forgetAfterMs?: number;
}

interface Entry {
  request: OwnerRequest;
  waiting: Promise<OwnerResult>;
  settle(result: OwnerResult): void;
  settled: OwnerResult | undefined;
  renterGone: boolean;
  noAnswerRecorded: boolean;
  final: boolean;
  callback: Callback | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export type CallbackKind = 'yes' | 'no' | 'expired';

export interface Callback {
  target: string;
  car: string;
  kind?: CallbackKind;
}

export type LinkAnswerStatus = 'called_back' | 'no_callback' | 'failed';

export const DEFAULT_OWNER_TIMEOUT_MS = 30000;
export const SIMULATED_OWNER_TARGET = 'simulated';

export class Coordinator {
  private readonly entries = new Map<string, Entry>();
  private readonly ownerCalls = new Map<string, string>();

  constructor(private readonly deps: CoordinatorDeps) {}

  requestOwnerAnswer(request: OwnerRequest, timeoutMs = DEFAULT_OWNER_TIMEOUT_MS): Promise<OwnerResult> {
    const existing = this.entries.get(request.bookingId);
    if (existing) return existing.waiting;

    let settleWaiting: (result: OwnerResult) => void = () => undefined;
    const waiting = new Promise<OwnerResult>((resolve) => (settleWaiting = resolve));
    const entry: Entry = {
      request,
      waiting,
      settled: undefined,
      settle: (result) => {
        if (entry.settled) return;
        entry.settled = result;
        if (entry.timer) clearTimeout(entry.timer);
        settleWaiting(result);
      },
      renterGone: false,
      noAnswerRecorded: false,
      final: false,
      callback: undefined,
      timer: undefined,
    };
    this.entries.set(request.bookingId, entry);

    entry.timer = setTimeout(() => {
      entry.settle({ outcome: 'no_answer' });
      void this.resolve(request.bookingId, { outcome: 'no_answer' });
    }, timeoutMs);
    setTimeout(() => this.forget(request.bookingId), this.deps.forgetAfterMs ?? 2 * 60 * 60 * 1000).unref();

    if (request.ownerTarget === SIMULATED_OWNER_TARGET) {
      setTimeout(() => void this.resolve(request.bookingId, { outcome: 'yes' }), this.deps.simulatedYesMs ?? 8000);
    } else {
      this.deps.placeCall(request.ownerTarget, request.bookingId).then(
        (callSid) => this.ownerCalls.set(callSid, request.bookingId),
        (error: unknown) => {
          this.deps.log({
            event: 'owner_call_failed',
            bookingId: request.bookingId,
            message: error instanceof Error ? error.message : String(error),
          });
          entry.settle({ outcome: 'no_answer' });
          void this.resolve(request.bookingId, { outcome: 'no_answer' });
        },
      );
    }
    return waiting;
  }

  async resolve(bookingId: string, result: OwnerResult): Promise<ResolveResult> {
    const entry = this.entries.get(bookingId);
    if (!entry) return { status: 'unknown' };
    if (entry.final) return { status: 'duplicate' };
    if (result.outcome === 'no_answer' && entry.noAnswerRecorded) {
      entry.settle(result);
      return { status: 'duplicate' };
    }
    if (result.outcome === 'no_answer') entry.noAnswerRecorded = true;
    else entry.final = true;

    let recorded;
    try {
      recorded = await this.deps.backend.ownerAnswer(bookingId, {
        outcome: result.outcome,
        channel: 'call',
        ...(result.outcome === 'no' && result.busyUntil ? { busyUntil: result.busyUntil } : {}),
      });
    } catch (error) {
      if (result.outcome === 'no_answer') entry.noAnswerRecorded = false;
      else entry.final = false;
      this.deps.log({
        event: 'owner_answer_failed',
        bookingId,
        outcome: result.outcome,
        message: error instanceof Error ? error.message : String(error),
      });
      return { status: 'failed' };
    }
    if (!recorded.ok) {
      this.deps.log({ event: 'owner_answer_refused', bookingId, outcome: result.outcome, code: recorded.code });
      entry.final = true;
      return { status: 'moved_on' };
    }

    const renterWasWaiting = !entry.settled && !entry.renterGone;
    entry.settle(result);
    if (result.outcome === 'yes' && !renterWasWaiting) await this.sendLinkDirectly(bookingId);
    return { status: 'recorded' };
  }

  scheduleCallback(bookingId: string, target: string): boolean {
    const entry = this.entries.get(bookingId);
    if (!entry) return false;
    entry.callback ??= { target, car: entry.request.car };
    return true;
  }

  callbackFor(bookingId: string): Callback | undefined {
    return this.entries.get(bookingId)?.callback;
  }

  async onLinkAnswer(bookingId: string, outcome: 'yes' | 'no'): Promise<LinkAnswerStatus> {
    const entry = this.entries.get(bookingId);
    const callback = entry?.callback;
    if (!entry || !callback || callback.kind) return 'no_callback';
    entry.final = true;
    entry.settle({ outcome });

    let kind: CallbackKind = outcome;
    if (outcome === 'yes') {
      try {
        const link = await this.deps.backend.paymentLink(bookingId);
        if (!link.ok) {
          kind = 'expired';
          this.deps.log({ event: 'payment_link_refused', bookingId, code: link.code });
        }
      } catch (error) {
        kind = 'expired';
        this.deps.log({ event: 'payment_link_failed', bookingId, message: error instanceof Error ? error.message : String(error) });
      }
    }
    callback.kind = kind;

    if (!this.deps.placeRenterCall) {
      this.deps.log({ event: 'renter_callback_failed', bookingId, message: 'no renter dialler configured' });
      return 'failed';
    }
    try {
      await this.deps.placeRenterCall(callback.target, bookingId);
      return 'called_back';
    } catch (error) {
      this.deps.log({ event: 'renter_callback_failed', bookingId, message: error instanceof Error ? error.message : String(error) });
      return 'failed';
    }
  }

  onRenterHangup(renterCallSid: string): void {
    for (const entry of this.entries.values()) {
      if (entry.request.renterCallSid === renterCallSid) entry.renterGone = true;
    }
  }

  ownerRequest(bookingId: string): OwnerRequest | undefined {
    return this.entries.get(bookingId)?.request;
  }

  bookingForOwnerCall(callSid: string): string | undefined {
    return this.ownerCalls.get(callSid);
  }

  private async sendLinkDirectly(bookingId: string): Promise<void> {
    try {
      const link = await this.deps.backend.paymentLink(bookingId);
      this.deps.log(
        link.ok ? { event: 'payment_link_sent_after_late_yes', bookingId } : { event: 'payment_link_refused', bookingId, code: link.code },
      );
    } catch (error) {
      this.deps.log({ event: 'payment_link_failed', bookingId, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private forget(bookingId: string): void {
    const entry = this.entries.get(bookingId);
    if (entry?.timer) clearTimeout(entry.timer);
    this.entries.delete(bookingId);
    for (const [callSid, id] of this.ownerCalls) if (id === bookingId) this.ownerCalls.delete(callSid);
  }
}
