import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendError, type OwnerAnswerBody, type Result } from '../src/backend/client.js';
import { Coordinator, type CoordinatorBackend, type OwnerRequest } from '../src/coordinator.js';

interface Calls {
  ownerAnswer: { bookingId: string; body: OwnerAnswerBody }[];
  paymentLink: string[];
  placed: { target: string; bookingId: string }[];
}

function setup(
  options: {
    ownerAnswer?: (body: OwnerAnswerBody) => Promise<Result<{ holdStatus: 'owner_confirmed' | 'released' | 'waiting' }>>;
    placeCall?: () => Promise<string>;
  } = {},
) {
  const calls: Calls = { ownerAnswer: [], paymentLink: [], placed: [] };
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
      return { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-11T10:30:00Z' } };
    },
  };
  const coordinator = new Coordinator({
    backend,
    placeCall: async (target, bookingId) => {
      calls.placed.push({ target, bookingId });
      return options.placeCall ? options.placeCall() : `CA-owner-${calls.placed.length}`;
    },
    log: (e) => events.push(e),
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
    expect(settled).toBeUndefined();
    expect(calls.paymentLink).toEqual([]);
  });

  it('backendErrorOnAnswerIsFailedAndRenterKeepsWaiting', async () => {
    const { coordinator, events } = setup({
      ownerAnswer: async () => {
        throw new BackendError('Backend returned 500', 500);
      },
    });
    let settled: unknown;
    void coordinator.requestOwnerAnswer(request(), 30000).then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(0);
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'failed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ event: 'owner_answer_failed', bookingId: 'b1' }));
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
    expect(coordinator.scheduleCallback('nope', '+233244123456')).toBe(false);
  });

  it('linkAnswerAfterCallbackMarksTheAnswerFinal', async () => {
    const { coordinator, calls } = setup();
    void coordinator.requestOwnerAnswer(request(), 30000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(coordinator.scheduleCallback('b1', '+233244123456')).toBe(true);
    expect(await coordinator.onLinkAnswer('b1', 'no')).toBe('failed');
    expect(await coordinator.resolve('b1', { outcome: 'yes' })).toEqual({ status: 'duplicate' });
    expect(calls.ownerAnswer.map((c) => c.body.outcome)).toEqual(['no_answer']);
  });
});
