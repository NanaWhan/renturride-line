import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendError, type OwnerAnswerBody, type Result } from '../src/backend/client.js';
import {
  Coordinator,
  DEFAULT_OWNER_TIMEOUT_MS,
  LINK_EXPIRY_GRACE_MS,
  type CoordinatorBackend,
  type OwnerRequest,
} from '../src/coordinator.js';

interface Calls {
  ownerAnswer: { bookingId: string; body: OwnerAnswerBody }[];
  paymentLink: string[];
  placed: { target: string; bookingId: string }[];
  renterCalls: { target: string; bookingId: string; kind: string | undefined }[];
}

function setup(
  options: {
    ownerAnswer?: (body: OwnerAnswerBody) => Promise<Result<{ holdStatus: 'owner_confirmed' | 'released' | 'waiting' }>>;
    placeCall?: () => Promise<string>;
    paymentLinkDelayMs?: number;
    renterDialler?: boolean;
    renterCallError?: string;
    paymentLinkRefused?: boolean;
    now?: () => number;
  } = {},
) {
  const calls: Calls = { ownerAnswer: [], paymentLink: [], placed: [], renterCalls: [] };
  const events: Record<string, unknown>[] = [];
  const backend: CoordinatorBackend = {
    ownerAnswer: async (bookingId, body) => {
      calls.ownerAnswer.push({ bookingId, body });
      if (options.ownerAnswer) return options.ownerAnswer(body);
      const holdStatus = body.outcome === 'yes' ? 'owner_confirmed' : body.outcome === 'no' ? 'released' : 'waiting';
      return { ok: true, value: { holdStatus } };
    },
    paymentLink: async (bookingId) => {
      calls.paymentLink.push(bookingId);
      if (options.paymentLinkDelayMs) await new Promise((wake) => setTimeout(wake, options.paymentLinkDelayMs));
      if (options.paymentLinkRefused) return { ok: false, code: 'hold_expired' };
      return { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-11T10:30:00Z' } };
    },
  };
  const coordinator = new Coordinator({
    backend,
    placeCall: async (target, bookingId) => {
      calls.placed.push({ target, bookingId });
      return options.placeCall ? options.placeCall() : `CA-owner-${calls.placed.length}`;
    },
    ...(options.renterDialler
      ? {
          placeRenterCall: async (target: string, bookingId: string) => {
            calls.renterCalls.push({ target, bookingId, kind: coordinator.callbackFor(bookingId)?.kind });
            if (options.renterCallError) throw new Error(options.renterCallError);
            return `CA-renter-${calls.renterCalls.length}`;
          },
        }
      : {}),
    log: (e) => events.push(e),
    ...(options.now ? { now: options.now } : {}),
  });
  return { coordinator, calls, events };
}

const request = (overrides: Partial<OwnerRequest> = {}): OwnerRequest => ({
  bookingId: 'b1',
  renterCallSid: 'CA-renter',
  ownerTarget: '+233244000001',
  car: 'Toyota Corolla 2019',
  start: '2026-12-11T10:00:00Z',
  end: '2026-12-13T18:00:00Z',
  area: 'East Legon',
  ...overrides,
});

describe('Coordinator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('placesOneOwnerCallAndMapsItsSid', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.placed).toEqual([{ target: '+233244000001', bookingId: 'b1' }]);
    expect(coordinator.bookingForOwnerCall('CA-owner-1')).toBe('b1');
    expect(coordinator.ownerRequest('b1')?.car).toBe('Toyota Corolla 2019');
  });

  it('yesResolvesRenter', async () => {
    const { coordinator, calls } = setup();
    const answer = coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'recorded' });
    await expect(answer).resolves.toEqual({ outcome: 'yes' });
    expect(calls.ownerAnswer).toEqual([{ bookingId: 'b1', body: { outcome: 'yes', channel: 'call' } }]);
    expect(calls.paymentLink).toEqual([]);
  });

  it('noRecordsBusyUntil', async () => {
    const { coordinator, calls } = setup();
    const answer = coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.resolve('b1', { outcome: 'no', busyUntil: '2026-12-20T00:00:00Z' });
    await expect(answer).resolves.toEqual({ outcome: 'no', busyUntil: '2026-12-20T00:00:00Z' });
    expect(calls.ownerAnswer[0]?.body).toEqual({ outcome: 'no', channel: 'call', busyUntil: '2026-12-20T00:00:00Z' });
  });

  it('timeoutGivesNoAnswer', async () => {
    const { coordinator } = setup();
    let settled: unknown;
    void coordinator.requestOwnerAnswer(request(), 30000).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(29999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ outcome: 'no_answer' });
  });

  it('timeoutRecordsNoAnswerInBackend', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls.ownerAnswer).toEqual([{ bookingId: 'b1', body: { outcome: 'no_answer', channel: 'call' } }]);
  });

  it('noAnswerIsRecordedOnceWhenCallStatusFollowsTimeout', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await coordinator.resolve('b1', { outcome: 'no_answer' })).toEqual({ status: 'duplicate' });
    expect(calls.ownerAnswer).toHaveLength(1);
  });

  it('lateYesAfterTimeoutRecordsAndTexts', async () => {
    const { coordinator, calls } = setup();
    const answer = coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    await expect(answer).resolves.toEqual({ outcome: 'no_answer' });
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'recorded' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['no_answer', 'yes']);
    expect(calls.paymentLink).toEqual(['b1']);
  });

  it('lateNoAfterTimeoutRecordsWithoutText', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    await coordinator.resolve('b1', { outcome: 'no' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['no_answer', 'no']);
    expect(calls.paymentLink).toEqual([]);
  });

  it('renterHangupStillSendsLinkOnYes', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    coordinator.onRenterHangup('CA-renter');
    await coordinator.resolve('b1', { outcome: 'yes' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['yes']);
    expect(calls.paymentLink).toEqual(['b1']);
  });

  it('hangupOfAnotherCallChangesNothing', async () => {
    const { coordinator, calls } = setup();
    const answer = coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    coordinator.onRenterHangup('CA-someone-else');
    await coordinator.resolve('b1', { outcome: 'yes' });
    await expect(answer).resolves.toEqual({ outcome: 'yes' });
    expect(calls.paymentLink).toEqual([]);
  });

  it('secondRequestForSameBookingDoesNotDialAgain', async () => {
    const { coordinator, calls } = setup();
    const first = coordinator.requestOwnerAnswer(request());
    const second = coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.resolve('b1', { outcome: 'yes' });
    await expect(first).resolves.toEqual({ outcome: 'yes' });
    await expect(second).resolves.toEqual({ outcome: 'yes' });
    expect(calls.placed).toHaveLength(1);
    await expect(coordinator.requestOwnerAnswer(request())).resolves.toEqual({ outcome: 'yes' });
    expect(calls.placed).toHaveLength(1);
  });

  it('answerAfterFinalAnswerIsDuplicate', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request());
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.resolve('b1', { outcome: 'yes' });
    expect(await coordinator.resolve('b1', { outcome: 'no' })).toEqual({ status: 'duplicate' });
    expect(await coordinator.resolve('b1', { outcome: 'no_answer' })).toEqual({ status: 'duplicate' });
    expect(calls.ownerAnswer).toHaveLength(1);
  });

  it('ownerYesAfterExpiryIsMovedOn', async () => {
    const { coordinator, calls } = setup({ ownerAnswer: async () => ({ ok: false, code: 'hold_expired' }) });
    let settled: unknown;
    void coordinator.requestOwnerAnswer(request(), 30000).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(0);
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'moved_on' });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual({ outcome: 'hold_gone' });
    expect(calls.paymentLink).toEqual([]);
  });

  it('backendErrorOnAnswerIsFailedAndTheRenterGetsNotRecorded', async () => {
    const { coordinator, events } = setup({
      ownerAnswer: async () => {
        throw new BackendError('Backend returned 500', 500);
      },
    });
    let settled: unknown;
    void coordinator.requestOwnerAnswer(request(), 60000).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(0);
    const resolved = coordinator.resolve('b1', { outcome: 'yes' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await resolved).toEqual({ status: 'failed' });
    expect(settled).toEqual({ outcome: 'not_recorded' });
    expect(events).toContainEqual(expect.objectContaining({ event: 'owner_answer_failed', bookingId: 'b1' }));
  });

  it('ownerAnswerThatFailsOnceIsRetriedAndRecorded', async () => {
    let attempts = 0;
    const { coordinator, calls, events } = setup({
      ownerAnswer: async () => {
        if (++attempts === 1) throw new BackendError('Backend returned 502', 502);
        return { ok: true, value: { holdStatus: 'owner_confirmed' } };
      },
    });
    const answer = coordinator.requestOwnerAnswer(request(), 60000);
    await vi.advanceTimersByTimeAsync(0);
    const resolved = coordinator.resolve('b1', { outcome: 'yes' });
    await vi.advanceTimersByTimeAsync(999);
    expect(calls.ownerAnswer).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await resolved).toEqual({ status: 'recorded' });
    await expect(answer).resolves.toEqual({ outcome: 'yes' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['yes', 'yes']);
    expect(events.filter((e) => e.event === 'owner_answer_failed')).toHaveLength(1);
  });

  it('retryWaitsRetryDelayMs', async () => {
    const calls: number[] = [];
    const coordinator = new Coordinator({
      backend: {
        ownerAnswer: async () => {
          calls.push(Date.now());
          throw new Error('down');
        },
        paymentLink: async () => ({ ok: true, value: { paymentLink: 'x', expiresAt: 'y' } }),
      },
      placeCall: async () => 'CA-owner-1',
      log: () => undefined,
      retryDelayMs: 250,
    });
    void coordinator.requestOwnerAnswer(request(), 60000);
    await vi.advanceTimersByTimeAsync(0);
    const resolved = coordinator.resolve('b1', { outcome: 'no' });
    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await resolved;
    expect(calls).toHaveLength(2);
  });

  it('afterTwoFailuresALaterAnswerCanStillBeRecorded', async () => {
    let fail = true;
    const { coordinator, calls } = setup({
      ownerAnswer: async () => {
        if (fail) throw new BackendError('Backend returned 500', 500);
        return { ok: true, value: { holdStatus: 'owner_confirmed' } };
      },
    });
    const answer = coordinator.requestOwnerAnswer(request(), 60000);
    await vi.advanceTimersByTimeAsync(0);
    const first = coordinator.resolve('b1', { outcome: 'yes' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toEqual({ status: 'failed' });
    await expect(answer).resolves.toEqual({ outcome: 'not_recorded' });
    fail = false;
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'recorded' });
    expect(calls.ownerAnswer).toHaveLength(3);
    expect(calls.paymentLink).toEqual(['b1']);
  });

  it('noAnswerThatFailsIsNotRetried', async () => {
    const { coordinator, calls } = setup({
      ownerAnswer: async () => {
        throw new BackendError('Backend returned 500', 500);
      },
    });
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.ownerAnswer).toHaveLength(1);
  });

  it('defaultOwnerTimeoutIsSixtySeconds', async () => {
    expect(DEFAULT_OWNER_TIMEOUT_MS).toBe(60000);
    const { coordinator } = setup();
    let settled: unknown;
    void coordinator.requestOwnerAnswer(request()).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(59999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ outcome: 'no_answer' });
  });

  it('unknownBookingIsUnknown', async () => {
    const { coordinator, calls } = setup();
    expect(await coordinator.resolve('nope', { outcome: 'yes' })).toEqual({ status: 'unknown' });
    expect(calls.ownerAnswer).toEqual([]);
  });

  it('failedDialGivesNoAnswerAndRecordsIt', async () => {
    const { coordinator, calls, events } = setup({
      placeCall: async () => {
        throw new Error('Twilio said no');
      },
    });
    const answer = coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(0);
    await expect(answer).resolves.toEqual({ outcome: 'no_answer' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['no_answer']);
    expect(events).toContainEqual(expect.objectContaining({ event: 'owner_call_failed', bookingId: 'b1' }));
  });

  it('simulatedOwnerSaysYesAfter8s', async () => {
    const { coordinator, calls } = setup();
    let settled: unknown;
    void coordinator.requestOwnerAnswer(request({ ownerTarget: 'simulated' }), 30000).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(7999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({ outcome: 'yes' });
    expect(calls.placed).toEqual([]);
    expect(calls.ownerAnswer).toEqual([{ bookingId: 'b1', body: { outcome: 'yes', channel: 'call' } }]);
  });

  it('scheduleCallbackNeedsAKnownBooking', () => {
    const { coordinator } = setup();
    expect(coordinator.scheduleCallback('nope', '+233244123456')).toBe('unknown');
  });

  it.each(['yes', 'no'] as const)('keepsAnEarlyTextAnswerOf%sWithoutCallingBack', async (outcome) => {
    const { coordinator, calls } = setup();
    const waiting = coordinator.requestOwnerAnswer(request());
    expect(await coordinator.onLinkAnswer('b1', outcome)).toBe('no_callback');
    expect(await waiting).toEqual({ outcome });
    await coordinator.onLinkAnswer('b1', 'yes');
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe(`answered_${outcome}`);
    expect(calls.paymentLink).toEqual(outcome === 'yes' ? ['b1'] : []);
    expect(calls.ownerAnswer).toEqual([]);
  });

  it('scheduleCallbackAfterAYesIsAnsweredYes', async () => {
    const { coordinator } = setup();
    void coordinator.requestOwnerAnswer(request(), 60000);
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.resolve('b1', { outcome: 'yes' });
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe('answered_yes');
    expect(coordinator.callbackFor('b1')).toBeUndefined();
  });

  it('scheduleCallbackAfterANoIsAnsweredNo', async () => {
    const { coordinator } = setup();
    void coordinator.requestOwnerAnswer(request(), 60000);
    await vi.advanceTimersByTimeAsync(0);
    await coordinator.resolve('b1', { outcome: 'no' });
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe('answered_no');
    expect(coordinator.callbackFor('b1')).toBeUndefined();
  });

  it('scheduleCallbackAfterALateYesIsAnsweredYes', async () => {
    const { coordinator } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    await coordinator.resolve('b1', { outcome: 'yes' });
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe('answered_yes');
  });

  it('scheduleCallbackAfterNoAnswerIsScheduledAndRepeatsKeepTheFirst', async () => {
    const { coordinator } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe('scheduled');
    expect(coordinator.scheduleCallback('b1', '+233244999999')).toBe('scheduled');
    expect(coordinator.callbackFor('b1')?.target).toBe('+233244123456');
  });

  it('linkAnswerAfterCallbackMarksTheAnswerFinal', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe('scheduled');
    expect(await coordinator.onLinkAnswer('b1', 'no')).toBe('failed');
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'duplicate' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['no_answer']);
  });

  describe('a booked call back', () => {
    const CALLER = '+233244123456';

    async function booked(options: Parameters<typeof setup>[0] = {}) {
      const made = setup({ renterDialler: true, ...options });
      void made.coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      expect(made.coordinator.scheduleCallback('b1', CALLER)).toBe('scheduled');
      return made;
    }

    it('twoConcurrentLinkAnswersGiveOnePaymentLinkAndOneRenterCall', async () => {
      const { coordinator, calls } = await booked({ paymentLinkDelayMs: 50 });
      const first = coordinator.onLinkAnswer('b1', 'yes');
      const second = coordinator.onLinkAnswer('b1', 'yes');
      await vi.advanceTimersByTimeAsync(100);
      expect(await first).toBe('called_back');
      expect(await second).toBe('no_callback');
      expect(calls.paymentLink).toEqual(['b1']);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'yes' }]);
    });

    it('aConcurrentOppositeLinkAnswerIsIgnored', async () => {
      const { coordinator, calls } = await booked({ paymentLinkDelayMs: 50 });
      const yes = coordinator.onLinkAnswer('b1', 'yes');
      const no = coordinator.onLinkAnswer('b1', 'no');
      await vi.advanceTimersByTimeAsync(100);
      expect(await yes).toBe('called_back');
      expect(await no).toBe('no_callback');
      expect(calls.renterCalls).toHaveLength(1);
      expect(calls.renterCalls[0]?.kind).toBe('yes');
    });

    it('lateYesOnThePhoneCallsTheRenterBackWithOneLink', async () => {
      const { coordinator, calls, events } = await booked();
      expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'recorded' });
      expect(calls.paymentLink).toEqual(['b1']);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'yes' }]);
      expect(events.some((e) => e.event === 'payment_link_sent_after_late_yes')).toBe(false);
    });

    it('lateNoOnThePhoneCallsTheRenterBackWithoutALink', async () => {
      const { coordinator, calls } = await booked();
      expect(await coordinator.resolve('b1', { outcome: 'no' })).toEqual({ status: 'recorded' });
      expect(calls.paymentLink).toEqual([]);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'no' }]);
    });

    it('lateYesOnThePhoneWithARefusedLinkCallsBackAsExpired', async () => {
      const { coordinator, calls, events } = setup({ renterDialler: true, paymentLinkRefused: true });
      void coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      coordinator.scheduleCallback('b1', CALLER);
      await coordinator.resolve('b1', { outcome: 'yes' });
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'expired' }]);
      expect(events).toContainEqual({ event: 'payment_link_refused', bookingId: 'b1', code: 'hold_expired' });
    });

    it('aLinkAnswerAfterThePhoneAnswerDoesNotCallBackAgain', async () => {
      const { coordinator, calls } = await booked();
      await coordinator.resolve('b1', { outcome: 'yes' });
      expect(await coordinator.onLinkAnswer('b1', 'yes')).toBe('no_callback');
      expect(calls.paymentLink).toEqual(['b1']);
      expect(calls.renterCalls).toHaveLength(1);
    });

    it('aPhoneAnswerAfterTheLinkAnswerIsADuplicate', async () => {
      const { coordinator, calls } = await booked();
      await coordinator.onLinkAnswer('b1', 'yes');
      expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'duplicate' });
      expect(calls.paymentLink).toEqual(['b1']);
      expect(calls.renterCalls).toHaveLength(1);
    });

    it('lateYesWithNoCallBackBookedStillTextsTheLinkDirectly', async () => {
      const { coordinator, calls } = setup({ renterDialler: true });
      void coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      await coordinator.resolve('b1', { outcome: 'yes' });
      expect(calls.paymentLink).toEqual(['b1']);
      expect(calls.renterCalls).toEqual([]);
    });

    it('anAnswerWhileTheRenterIsStillWaitingBooksNoCallBack', async () => {
      const { coordinator, calls } = setup({ renterDialler: true });
      const answer = coordinator.requestOwnerAnswer(request(), 60000);
      await vi.advanceTimersByTimeAsync(0);
      await coordinator.resolve('b1', { outcome: 'yes' });
      await expect(answer).resolves.toEqual({ outcome: 'yes' });
      expect(calls.paymentLink).toEqual([]);
      expect(calls.renterCalls).toEqual([]);
    });
  });

  describe('an owner link that expires', () => {
    const CALLER = '+233244123456';
    const MINUTE = 60_000;

    async function pending(options: Parameters<typeof setup>[0] = {}) {
      const made = setup({ renterDialler: true, ...options });
      void made.coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      return made;
    }

    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();

    it('callsTheRenterBackAsExpiredAfterTheGraceAndAsksForNoPaymentLink', async () => {
      const { coordinator, calls, events } = await pending();
      expect(coordinator.scheduleCallback('b1', CALLER, inMinutes(5))).toBe('scheduled');
      await vi.advanceTimersByTimeAsync(5 * MINUTE + LINK_EXPIRY_GRACE_MS - 1);
      expect(calls.renterCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'expired' }]);
      expect(calls.paymentLink).toEqual([]);
      expect(events).toContainEqual({ event: 'renter_callback_expired', bookingId: 'b1' });
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(calls.renterCalls).toHaveLength(1);
    });

    it('theGraceIs30Seconds', () => {
      expect(LINK_EXPIRY_GRACE_MS).toBe(30_000);
    });

    it('usesTheInjectedClockForTheDelay', async () => {
      vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
      const { coordinator, calls } = await pending({ now: () => Date.parse('2026-12-07T10:00:00Z') });
      coordinator.scheduleCallback('b1', CALLER, '2026-12-07T10:05:00Z');
      await vi.advanceTimersByTimeAsync(5 * MINUTE + LINK_EXPIRY_GRACE_MS - 1);
      expect(calls.renterCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.renterCalls).toHaveLength(1);
    });

    it('aYesOnTheLinkBeforeExpiryCallsOnceAndTheTimerAddsNothing', async () => {
      const { coordinator, calls } = await pending();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5));
      expect(await coordinator.onLinkAnswer('b1', 'yes')).toBe('called_back');
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'yes' }]);
      expect(calls.paymentLink).toEqual(['b1']);
    });

    it('aLinkAnswerClearsTheExpiryTimer', async () => {
      const { coordinator } = await pending();
      const before = vi.getTimerCount();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5));
      expect(vi.getTimerCount()).toBe(before + 1);
      await coordinator.onLinkAnswer('b1', 'no');
      expect(vi.getTimerCount()).toBe(before);
    });

    it('aLinkAnswerAfterTheExpiryCallIsNoCallbackWithNoSecondCallOrLink', async () => {
      const { coordinator, calls } = await pending();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5));
      await vi.advanceTimersByTimeAsync(5 * MINUTE + LINK_EXPIRY_GRACE_MS);
      expect(await coordinator.onLinkAnswer('b1', 'yes')).toBe('no_callback');
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'expired' }]);
      expect(calls.paymentLink).toEqual([]);
    });

    it('aLateYesOnThePhoneBeforeExpiryCallsOnceAndClearsTheTimer', async () => {
      const { coordinator, calls } = await pending();
      const before = vi.getTimerCount();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5));
      expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'recorded' });
      expect(vi.getTimerCount()).toBe(before);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'yes' }]);
      expect(calls.paymentLink).toEqual(['b1']);
    });

    it('anExpiryInThePastCallsBackOnlyAfterTheGrace', async () => {
      const { coordinator, calls } = await pending();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(-10));
      await vi.advanceTimersByTimeAsync(LINK_EXPIRY_GRACE_MS - 1);
      expect(calls.renterCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'expired' }]);
    });

    it.each([[undefined], ['not a date'], ['']])('startsNoTimerForTheExpiry %j and logsItOnce', async (expiry) => {
      const { coordinator, calls, events } = await pending();
      const before = vi.getTimerCount();
      coordinator.scheduleCallback('b1', CALLER, expiry);
      coordinator.scheduleCallback('b1', CALLER, expiry);
      expect(vi.getTimerCount()).toBe(before);
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(calls.renterCalls).toEqual([]);
      expect(events.filter((e) => e.event === 'callback_no_expiry')).toEqual([{ event: 'callback_no_expiry', bookingId: 'b1' }]);
      expect(coordinator.callbackFor('b1')?.kind).toBeUndefined();
    });

    it('bookingTwiceKeepsOneTimerFromTheFirstExpiry', async () => {
      const { coordinator, calls } = await pending();
      const before = vi.getTimerCount();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5));
      coordinator.scheduleCallback('b1', CALLER, inMinutes(1));
      expect(vi.getTimerCount()).toBe(before + 1);
      await vi.advanceTimersByTimeAsync(MINUTE + LINK_EXPIRY_GRACE_MS);
      expect(calls.renterCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect(calls.renterCalls).toHaveLength(1);
    });

    it('anAlreadyAnsweredBookingStartsNoTimer', async () => {
      const { coordinator, calls } = await pending();
      await coordinator.resolve('b1', { outcome: 'yes' });
      const before = vi.getTimerCount();
      expect(coordinator.scheduleCallback('b1', CALLER, inMinutes(5))).toBe('answered_yes');
      expect(vi.getTimerCount()).toBe(before);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(calls.renterCalls).toEqual([]);
    });

    it('forgettingAPendingCallbackPlacesTheExpiredCallOnce', async () => {
      const { coordinator, calls } = await pending();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5 * 60));
      await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'expired' }]);
      expect(calls.paymentLink).toEqual([]);
      expect(coordinator.callbackFor('b1')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
      expect(calls.renterCalls).toHaveLength(1);
    });

    it('forgettingAHandledCallbackPlacesNothingMore', async () => {
      const { coordinator, calls } = await pending();
      coordinator.scheduleCallback('b1', CALLER, inMinutes(5 * 60));
      await coordinator.onLinkAnswer('b1', 'no');
      await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
      expect(calls.renterCalls).toEqual([{ target: CALLER, bookingId: 'b1', kind: 'no' }]);
    });

    it('forgettingWithNoCallbackBookedPlacesNothing', async () => {
      const { calls } = await pending();
      await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
      expect(calls.renterCalls).toEqual([]);
    });

    it('aFailedExpiryCallIsLoggedAndDoesNotThrowOutOfTheTimer', async () => {
      const { coordinator, events } = await pending({ renterCallError: 'Twilio said no' });
      coordinator.scheduleCallback('b1', CALLER, inMinutes(1));
      await vi.advanceTimersByTimeAsync(MINUTE + LINK_EXPIRY_GRACE_MS);
      expect(events).toContainEqual({ event: 'renter_callback_failed', bookingId: 'b1', message: 'Twilio said no' });
    });

    it('withoutARenterDiallerTheExpiryIsLoggedAsFailed', async () => {
      const { coordinator, events } = await pending({ renterDialler: false });
      coordinator.scheduleCallback('b1', CALLER, inMinutes(1));
      await vi.advanceTimersByTimeAsync(MINUTE + LINK_EXPIRY_GRACE_MS);
      expect(events).toContainEqual({ event: 'renter_callback_failed', bookingId: 'b1', message: 'no renter dialler configured' });
    });
  });

  describe('a request the caller cancelled', () => {
    it('stopsTheWaitAndTellsTheOwnerNoActionIsNeeded', async () => {
      const { coordinator, calls } = setup();
      const waiting = coordinator.requestOwnerAnswer(request());
      await vi.advanceTimersByTimeAsync(0);
      coordinator.cancel('b1');
      expect(await waiting).toEqual({ outcome: 'hold_gone' });
      expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'moved_on' });
      expect(calls.ownerAnswer).toEqual([]);
      expect(calls.paymentLink).toEqual([]);
      expect(coordinator.ownerRequest('b1')).toBeUndefined();
    });

    it('aLateYesSendsNoPaymentLink', async () => {
      const { coordinator, calls } = setup();
      void coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      coordinator.cancel('b1');
      expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'moved_on' });
      expect(calls.paymentLink).toEqual([]);
    });

    it('aBookedCallBackIsDropped', async () => {
      const { coordinator, calls } = setup({ renterDialler: true });
      void coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      coordinator.scheduleCallback('b1', '+233244123456', new Date(Date.now() + 60_000).toISOString());
      coordinator.cancel('b1');
      expect(await coordinator.onLinkAnswer('b1', 'yes')).toBe('no_callback');
      await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
      expect(calls.renterCalls).toEqual([]);
      expect(calls.paymentLink).toEqual([]);
    });

    it('takesNoCallBackAfterwards', async () => {
      const { coordinator } = setup();
      void coordinator.requestOwnerAnswer(request());
      coordinator.cancel('b1');
      expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe('unknown');
    });

    it('anUnknownBookingIsIgnored', () => {
      expect(() => setup().coordinator.cancel('nope')).not.toThrow();
    });
  });

  describe('phone numbers in logs', () => {
    it('masksNumbersInAFailedOwnerDial', async () => {
      const { coordinator, events } = setup({
        placeCall: async () => {
          throw new Error('Twilio: the number +233244123456 is not a valid phone number');
        },
      });
      void coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(0);
      const failed = events.find((e) => e.event === 'owner_call_failed');
      expect(failed?.message).toBe('Twilio: the number +*********456 is not a valid phone number');
    });

    it('masksNumbersInAFailedRenterCallBack', async () => {
      const { coordinator, events } = setup({ renterDialler: true, renterCallError: 'Unable to create record: +233244123456' });
      void coordinator.requestOwnerAnswer(request(), 30000);
      await vi.advanceTimersByTimeAsync(30000);
      coordinator.scheduleCallback('b1', '+233244123456');
      expect(await coordinator.onLinkAnswer('b1', 'no')).toBe('failed');
      const failed = events.find((e) => e.event === 'renter_callback_failed');
      expect(failed?.message).toBe('Unable to create record: +*********456');
    });
  });
});
