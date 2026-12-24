import type { BackendClient } from './backend/client.js';
import type { LinkWay } from './link-way.js';
import { maskPhonesIn } from './phone.js';

function errorText(error: unknown): string {
  return maskPhonesIn(error instanceof Error ? error.message : String(error));
}

export type OwnerResult = { outcome: 'yes' } | { outcome: 'no'; busyUntil?: string } | { outcome: 'no_answer' };

export type WaitResult = OwnerResult | { outcome: 'hold_gone' } | { outcome: 'not_recorded' };

export interface OwnerRequest {
  bookingId: string;
  renterCallSid: string;
  ownerTarget: string;
  car: string;
  start: string;
  end: string;
  area: string;
  linkWay?: LinkWay;
}

export interface ResolveResult {
  status: 'recorded' | 'duplicate' | 'moved_on' | 'failed' | 'unknown';
}

export type CoordinatorBackend = Pick<BackendClient, 'ownerAnswer' | 'paymentLink'>;

export interface CoordinatorDeps {
  backend: CoordinatorBackend;
  placeCall(target: string, bookingId: string): Promise<string>;
  placeRenterCall?(target: string, bookingId: string): Promise<string>;
  endCall?(callSid: string): Promise<void>;
  onCancel?(ownerTarget: string, bookingId: string): void;
  onPaymentLink?(notice: { bookingId: string; ownerTarget: string; car: string; paymentLink: string; expiresAt: string }): void;
  log(entry: Record<string, unknown>): void;
  simulatedYesMs?: number;
  forgetAfterMs?: number;
  retryDelayMs?: number;
  now?: () => number;
}

export interface LinkDelivery {
  status?: 'sending' | 'sent';
}

interface Entry {
  delivery: LinkDelivery;
  request: OwnerRequest;
  waiting: Promise<WaitResult>;
  settle(result: WaitResult): void;
  settled: WaitResult | undefined;
  answered: 'yes' | 'no' | undefined;
  renterGone: boolean;
  saidNo: boolean;
  noAnswerRecorded: boolean;
  final: boolean;
  cancelled: boolean;
  answering: boolean;
  ownerCallSid: string | undefined;
  linkHeldBack: boolean;
  callback: Callback | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  expiryTimer: ReturnType<typeof setTimeout> | undefined;
}

export type CallbackKind = 'yes' | 'no' | 'expired' | 'link_failed';

export interface Callback {
  target: string;
  car: string;
  linkWay?: LinkWay;
  kind?: CallbackKind;
}

export type LinkAnswerStatus = 'called_back' | 'no_callback' | 'failed';
export type TextAnswerStatus = 'recorded' | 'closed' | 'busy' | 'failed';

export const DEFAULT_OWNER_TIMEOUT_MS = 60000;
export const LINK_EXPIRY_GRACE_MS = 30_000;
export type ScheduleCallbackResult = 'scheduled' | 'unknown' | 'answered_yes' | 'answered_no';
export const SIMULATED_OWNER_TARGET = 'simulated';

export class Coordinator {
  private readonly entries = new Map<string, Entry>();
  private readonly ownerCalls = new Map<string, string>();

  constructor(private readonly deps: CoordinatorDeps) {}

  requestOwnerAnswer(request: OwnerRequest, timeoutMs = DEFAULT_OWNER_TIMEOUT_MS): Promise<WaitResult> {
    const existing = this.entries.get(request.bookingId);
    if (existing) {
      existing.linkHeldBack = false;
      if (!existing.settled) existing.renterGone = false;
      return existing.waiting;
    }

    let settleWaiting: (result: WaitResult) => void = () => undefined;
    const waiting = new Promise<WaitResult>((resolve) => (settleWaiting = resolve));
    const entry: Entry = {
      delivery: {},
      request,
      waiting,
      settled: undefined,
      answered: undefined,
      settle: (result) => {
        if (entry.settled) return;
        entry.settled = result;
        if (entry.timer) clearTimeout(entry.timer);
        settleWaiting(result);
      },
      renterGone: false,
      saidNo: false,
      noAnswerRecorded: false,
      final: false,
      cancelled: false,
      answering: false,
      ownerCallSid: undefined,
      linkHeldBack: false,
      callback: undefined,
      timer: undefined,
      expiryTimer: undefined,
    };
    this.entries.set(request.bookingId, entry);

    entry.timer = setTimeout(() => {
      if (entry.saidNo) {
        entry.settle({ outcome: 'no' });
        return;
      }
      entry.settle({ outcome: 'no_answer' });
      void this.resolve(request.bookingId, { outcome: 'no_answer' });
    }, timeoutMs);
    setTimeout(() => this.forget(request.bookingId), this.deps.forgetAfterMs ?? 2 * 60 * 60 * 1000).unref();

    if (request.ownerTarget === SIMULATED_OWNER_TARGET) {
      setTimeout(() => void this.resolve(request.bookingId, { outcome: 'yes' }), this.deps.simulatedYesMs ?? 8000);
    } else {
      this.deps.placeCall(request.ownerTarget, request.bookingId).then(
        (callSid) => {
          this.ownerCalls.set(callSid, request.bookingId);
          entry.ownerCallSid = callSid;
          if (entry.cancelled) this.endOwnerCall(request.bookingId, callSid);
        },
        (error: unknown) => {
          this.deps.log({
            event: 'owner_call_failed',
            bookingId: request.bookingId,
            message: errorText(error),
          });
          entry.settle({ outcome: 'no_answer' });
          void this.resolve(request.bookingId, { outcome: 'no_answer' });
        },
      );
    }
    return waiting;
  }

  ownerSaidNo(bookingId: string): void {
    const entry = this.entries.get(bookingId);
    if (entry) entry.saidNo = true;
  }

  async resolve(bookingId: string, answer: OwnerResult): Promise<ResolveResult> {
    const entry = this.entries.get(bookingId);
    if (!entry) return { status: 'unknown' };
    if (entry.cancelled) return { status: 'moved_on' };
    if (answer.outcome === 'yes' && entry.settled?.outcome === 'no') {
      await this.resolve(bookingId, { outcome: 'no' });
      return { status: 'moved_on' };
    }
    if (entry.final) return { status: 'duplicate' };
    const result: OwnerResult = answer.outcome === 'no_answer' && entry.saidNo ? { outcome: 'no' } : answer;
    if (result.outcome === 'no_answer' && entry.noAnswerRecorded) {
      entry.settle(result);
      return { status: 'duplicate' };
    }
    if (result.outcome === 'no_answer') entry.noAnswerRecorded = true;
    else entry.final = true;

    const body = {
      outcome: result.outcome,
      channel: 'call' as const,
      ...(result.outcome === 'no' && result.busyUntil ? { busyUntil: result.busyUntil } : {}),
    };
    const attempts = result.outcome === 'no_answer' ? 1 : 2;
    let recorded;
    for (let attempt = 1; ; attempt++) {
      try {
        recorded = await this.deps.backend.ownerAnswer(bookingId, body);
        break;
      } catch (error) {
        this.deps.log({
          event: 'owner_answer_failed',
          bookingId,
          outcome: result.outcome,
          attempt,
          message: errorText(error),
        });
        if (attempt < attempts) {
          await new Promise((wake) => setTimeout(wake, this.deps.retryDelayMs ?? 1000));
          continue;
        }
        if (result.outcome === 'no_answer') entry.noAnswerRecorded = false;
        else {
          entry.final = false;
          entry.settle({ outcome: 'not_recorded' });
        }
        return { status: 'failed' };
      }
    }
    if (!recorded.ok) {
      this.deps.log({ event: 'owner_answer_refused', bookingId, outcome: result.outcome, code: recorded.code });
      entry.final = true;
      entry.settle({ outcome: 'hold_gone' });
      return { status: 'moved_on' };
    }

    if (this.entries.get(bookingId)?.cancelled) return { status: 'moved_on' };
    if (result.outcome !== 'no_answer') entry.answered = result.outcome;
    const renterWasWaiting = !entry.settled && !entry.renterGone;
    entry.settle(result);
    if (result.outcome !== 'no_answer' && !renterWasWaiting && !entry.linkHeldBack) {
      if (entry.callback) {
        if (!entry.callback.kind) {
          this.clearExpiryTimer(entry);
          await this.callBackRenter(bookingId, entry.callback, result.outcome);
        }
      } else if (result.outcome === 'yes') {
        await this.sendLinkDirectly(bookingId);
      }
    }
    return { status: 'recorded' };
  }

  scheduleCallback(bookingId: string, target: string, linkExpiresAt?: string): ScheduleCallbackResult {
    const entry = this.entries.get(bookingId);
    if (!entry || entry.cancelled) return 'unknown';
    if (entry.final && entry.answered) return `answered_${entry.answered}`;
    if (!entry.callback) {
      entry.linkHeldBack = false;
      const { car, linkWay } = entry.request;
      entry.callback = { target, car, ...(linkWay ? { linkWay } : {}) };
      this.startExpiryTimer(bookingId, entry, linkExpiresAt);
    }
    return 'scheduled';
  }

  private startExpiryTimer(bookingId: string, entry: Entry, linkExpiresAt: string | undefined): void {
    const expiresAt = linkExpiresAt === undefined ? Number.NaN : Date.parse(linkExpiresAt);
    if (Number.isNaN(expiresAt)) {
      this.deps.log({ event: 'callback_no_expiry', bookingId });
      return;
    }
    const delay = Math.max(0, expiresAt - (this.deps.now ?? Date.now)()) + LINK_EXPIRY_GRACE_MS;
    entry.expiryTimer = setTimeout(() => {
      entry.expiryTimer = undefined;
      void this.callBackExpired(bookingId, entry);
    }, delay);
  }

  private clearExpiryTimer(entry: Entry): void {
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
    entry.expiryTimer = undefined;
  }

  private async callBackExpired(bookingId: string, entry: Entry): Promise<LinkAnswerStatus> {
    const callback = entry.callback;
    if (!callback || callback.kind) return 'no_callback';
    entry.final = true;
    entry.settle({ outcome: 'no_answer' });
    this.deps.log({ event: 'renter_callback_expired', bookingId });
    return this.callBackRenter(bookingId, callback, 'expired');
  }

  callbackFor(bookingId: string): Callback | undefined {
    return this.entries.get(bookingId)?.callback;
  }

  async onLinkAnswer(bookingId: string, outcome: 'yes' | 'no'): Promise<LinkAnswerStatus> {
    const entry = this.entries.get(bookingId);
    const callback = entry?.callback;
    if (!entry || entry.cancelled || entry.final || callback?.kind) return 'no_callback';
    this.clearExpiryTimer(entry);
    entry.final = true;
    entry.answered = outcome;
    entry.settle({ outcome });
    if (callback && !entry.linkHeldBack) return this.callBackRenter(bookingId, callback, outcome);
    if (outcome === 'yes') await this.sendLinkDirectly(bookingId);
    return 'no_callback';
  }

  async answerByText(bookingId: string, ownerTarget: string, outcome: 'yes' | 'no'): Promise<TextAnswerStatus> {
    const entry = this.entries.get(bookingId);
    if (entry?.request.ownerTarget !== ownerTarget || entry.cancelled || entry.final) return 'closed';
    if (entry.answering) return 'busy';
    entry.answering = true;
    try {
      const recorded = await this.deps.backend.ownerAnswer(bookingId, { outcome, channel: 'sms_link' });
      if (!recorded.ok) {
        this.deps.log({ event: 'owner_answer_refused', bookingId, outcome, code: recorded.code });
        return 'closed';
      }
      if (this.entries.get(bookingId)?.cancelled) return 'closed';
      await this.onLinkAnswer(bookingId, outcome);
      return entry.answered === outcome ? 'recorded' : 'closed';
    } catch (error) {
      this.deps.log({ event: 'owner_answer_failed', bookingId, outcome, message: errorText(error) });
      return 'failed';
    } finally {
      entry.answering = false;
    }
  }

  deliveryFor(bookingId: string): LinkDelivery | undefined {
    return this.entries.get(bookingId)?.delivery;
  }

  holdBackLink(bookingId: string): void {
    const entry = this.entries.get(bookingId);
    if (entry) entry.linkHeldBack = true;
  }

  cancel(bookingId: string): void {
    const entry = this.entries.get(bookingId);
    if (!entry) return;
    const ownerCallSid = entry.settled ? undefined : entry.ownerCallSid;
    entry.cancelled = true;
    this.deps.onCancel?.(entry.request.ownerTarget, bookingId);
    entry.final = true;
    entry.callback = undefined;
    this.clearExpiryTimer(entry);
    entry.settle({ outcome: 'hold_gone' });
    if (ownerCallSid) this.endOwnerCall(bookingId, ownerCallSid);
  }

  private endOwnerCall(bookingId: string, callSid: string): void {
    this.deps
      .endCall?.(callSid)
      .catch((error: unknown) => this.deps.log({ event: 'owner_call_not_ended', bookingId, message: errorText(error) }));
  }

  onRenterHangup(renterCallSid: string): void {
    for (const entry of this.entries.values()) {
      if (entry.request.renterCallSid !== renterCallSid || entry.renterGone) continue;
      entry.renterGone = true;
      if (entry.answered === 'yes' && !entry.cancelled && !entry.linkHeldBack && !entry.callback) {
        void this.sendLinkDirectly(entry.request.bookingId);
      }
    }
  }

  ownerRequest(bookingId: string): OwnerRequest | undefined {
    const entry = this.entries.get(bookingId);
    return entry?.cancelled ? undefined : entry?.request;
  }

  bookingForOwnerCall(callSid: string): string | undefined {
    return this.ownerCalls.get(callSid);
  }

  private async callBackRenter(bookingId: string, callback: Callback, outcome: 'yes' | 'no' | 'expired'): Promise<LinkAnswerStatus> {
    callback.kind = outcome;
    let kind: CallbackKind = outcome;
    const entry = this.entries.get(bookingId);
    if (outcome === 'yes' && entry && !entry.delivery.status) {
      entry.delivery.status = 'sending';
      try {
        const link = await this.deps.backend.paymentLink(bookingId);
        if (entry.cancelled) return 'no_callback';
        if (link.ok) {
          entry.delivery.status = 'sent';
          this.deps.onPaymentLink?.({
            bookingId,
            ownerTarget: entry.request.ownerTarget,
            car: callback.car,
            paymentLink: link.value.paymentLink,
            expiresAt: link.value.expiresAt,
          });
        } else {
          kind = 'expired';
          this.deps.log({ event: 'payment_link_refused', bookingId, code: link.code });
        }
      } catch (error) {
        kind = 'link_failed';
        this.deps.log({ event: 'payment_link_failed', bookingId, message: errorText(error) });
      } finally {
        if (entry.delivery.status === 'sending') delete entry.delivery.status;
      }
    }
    if (entry?.cancelled) return 'no_callback';
    callback.kind = kind;

    if (!this.deps.placeRenterCall) {
      this.deps.log({ event: 'renter_callback_failed', bookingId, message: 'no renter dialler configured' });
      return 'failed';
    }
    try {
      await this.deps.placeRenterCall(callback.target, bookingId);
      return 'called_back';
    } catch (error) {
      this.deps.log({ event: 'renter_callback_failed', bookingId, message: errorText(error) });
      return 'failed';
    }
  }

  private async sendLinkDirectly(bookingId: string): Promise<void> {
    const entry = this.entries.get(bookingId);
    if (!entry || entry.cancelled || entry.linkHeldBack || entry.delivery.status) return;
    entry.delivery.status = 'sending';
    try {
      const link = await this.deps.backend.paymentLink(bookingId);
      if (link.ok) {
        entry.delivery.status = 'sent';
        if (this.ownerRequest(bookingId)) {
          this.deps.onPaymentLink?.({
            bookingId,
            ownerTarget: entry.request.ownerTarget,
            car: entry.request.car,
            paymentLink: link.value.paymentLink,
            expiresAt: link.value.expiresAt,
          });
        }
      }
      this.deps.log(
        link.ok ? { event: 'payment_link_sent_after_late_yes', bookingId } : { event: 'payment_link_refused', bookingId, code: link.code },
      );
    } catch (error) {
      this.deps.log({ event: 'payment_link_failed', bookingId, message: errorText(error) });
    } finally {
      if (entry.delivery.status === 'sending') delete entry.delivery.status;
    }
  }

  private forget(bookingId: string): void {
    const entry = this.entries.get(bookingId);
    if (entry?.timer) clearTimeout(entry.timer);
    if (entry) {
      this.clearExpiryTimer(entry);
      if (entry.callback && !entry.callback.kind) void this.callBackExpired(bookingId, entry);
    }
    this.entries.delete(bookingId);
    for (const [callSid, id] of this.ownerCalls) if (id === bookingId) this.ownerCalls.delete(callSid);
  }
}
