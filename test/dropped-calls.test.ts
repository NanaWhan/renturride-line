import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Coordinator, type WaitResult } from '../src/coordinator.js';
import { FallbackProvider } from '../src/llm/fallback.js';
import type { LlmProvider } from '../src/llm/types.js';
import { CallRegistry, handleRelaySocket, LINE_DROPPED, STILL_THERE, type RelayDeps } from '../src/relay.js';
import { OWNER_LINES, ownerKeyHandler, ownerSilence, ownerTools } from '../src/tools/owner.js';
import { renterDropped, renterTools } from '../src/tools/renter.js';
import { done, ReplayProvider, ScriptedProvider, SequenceProvider, type Step } from './llm/fakes.js';

class FakeSocket extends EventEmitter {
  sent: Record<string, unknown>[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.emit('close');
  }
  receive(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
  }
  text() {
    return this.sent.map((m) => (typeof m.token === 'string' ? m.token : '')).join('');
  }
  ended() {
    return this.sent.some((m) => m.type === 'end');
  }
}

const car = {
  vehicleId: 'v1',
  companyId: 'c1',
  name: 'Toyota Corolla 2019',
  transmission: 'automatic',
  dailyRate: 450,
  totalAmount: 900,
  totalToPay: 1102.5,
  location: 'Osu',
  ownerPhone: '',
  ownerAnswerRate: 1,
};
const calls = (...names: string[]): Step[] => [{ type: 'tool_calls', calls: names.map((name) => ({ id: name, name, args: {} })) }, done];
const says = (delta: string): Step[] => [{ type: 'text', delta }, done];
const prompt = (voicePrompt: string) => ({ type: 'prompt', voicePrompt, last: true });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function world() {
  const links: string[] = [];
  const cancelled: string[] = [];
  const ownerTexts: string[] = [];
  const recorded: string[] = [];
  const backend = {
    searchCars: async () => ({ ok: true as const, value: [car, { ...car, vehicleId: 'v2', name: 'Kia Rio 2020' }] }),
    createHold: async ({ vehicleId }: { vehicleId: string }) => ({
      ok: true as const,
      value: { bookingId: vehicleId === 'v1' ? 'b1' : 'b2', holdExpiresAt: '', totalAmount: 900, totalToPay: 1102.5 },
    }),
    paymentLink: async (id: string) => {
      links.push(id);
      return { ok: true as const, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } };
    },
    bookingsByPhone: async () => ({ ok: true as const, value: [] }),
    cancelHold: async (id: string) => {
      cancelled.push(id);
      return { ok: true as const, value: { holdStatus: 'cancelled' as const } };
    },
    ownerLink: async (id: string) => {
      ownerTexts.push(id);
      return { ok: true as const, value: { linkExpiresAt: '2027-01-01T00:00:00Z' } };
    },
    ownerAnswer: async (_id: string, body: { outcome: string }) => {
      recorded.push(body.outcome);
      return { ok: true as const, value: { holdStatus: 'waiting' as const } };
    },
  };
  const coordinator = new Coordinator({ backend, placeCall: async () => 'CA-owner', log: () => undefined });
  const renter = renterTools(backend, { coordinator, targetFor: () => 'client:owner-1' });
  const registry = new CallRegistry();

  const deps = (provider: LlmProvider): RelayDeps => ({
    provider,
    registry,
    toolsFor: (role) => (role === 'renter' ? renter : ownerTools(coordinator)),
    systemFor: () => 'SYSTEM',
    logTurn: () => undefined,
    logEvent: () => undefined,
    onDtmf: ownerKeyHandler(coordinator),
    ownerSilence: ownerSilence(coordinator),
    onDrop: (session) => renterDropped(session, coordinator, renter),
    onClose: (session) => coordinator.onRenterHangup(session.callSid),
  });

  function connect(callSid: string, role: 'renter' | 'owner', provider: LlmProvider, extra: Partial<RelayDeps> = {}) {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, { ...deps(provider), ...extra });
    socket.receive({ type: 'setup', callSid, from: '+233244000000', customParameters: { role, bookingId: 'b1' } });
    return { socket, session: () => relay.session()! };
  }

  async function waitingForOwner(...steps: Step[][]) {
    const provider = new SequenceProvider('groq', steps);
    const seen: string[] = [];
    const watched: LlmProvider = {
      name: 'groq',
      stream: (messages, tools, signal) => {
        seen.push(JSON.stringify(messages));
        return provider.stream(messages, tools, signal);
      },
    };
    const call = connect('CA1', 'renter', watched);
    await renter.search_cars!.run({ start: '2026-12-25T10:00:00Z', end: '2026-12-27T10:00:00Z' }, call.session());
    await renter.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, call.session());
    call.socket.receive(prompt('Yes'));
    await tick(8000);
    return { ...call, seen, watched };
  }

  async function ownerSays(outcome: 'yes' | 'no') {
    const saved = coordinator.resolve('b1', { outcome });
    await tick(500);
    return saved;
  }
  return { links, cancelled, ownerTexts, recorded, renter, backend, coordinator, registry, connect, waitingForOwner, ownerSays };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('when the owner answers after the wait', () => {
  it.each(['before', 'after'])('texts once when the owner taps yes %s the callback is booked', async (when) => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Call back?'), calls('schedule_callback'), says('Bye.'));
    await tick(62_000);
    expect(w.ownerTexts).toEqual(['b1']);
    if (when === 'before') await w.coordinator.onLinkAnswer('b1', 'yes');
    c.socket.receive(prompt('Call me back'));
    await tick(3000);
    if (when === 'before') expect(c.seen.at(-1)).toContain('payment link was texted');
    await w.coordinator.onLinkAnswer('b1', 'yes');
    expect(w.links).toEqual(['b1']);
  });

  it('asksForARetryWhenTheEarlyTextFailedAndLetsTheToolSendIt', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Call back?'));
    await tick(62_000);
    vi.spyOn(w.backend, 'paymentLink').mockRejectedValueOnce(new Error('offline'));
    await w.coordinator.onLinkAnswer('b1', 'yes');
    const reply = await w.renter.schedule_callback!.run({}, c.session());
    expect(reply).toContain('call send_payment_link');
    expect(reply).not.toContain('was texted');
    await w.renter.send_payment_link!.run({}, c.session());
    expect(w.links).toEqual(['b1']);
  });

  it('neverClaimsAnUnfinishedTextWasSentOrSendsItAgain', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Call back?'));
    await tick(62_000);
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof w.backend.paymentLink>>>();
    const send = vi.spyOn(w.backend, 'paymentLink').mockReturnValueOnce(delayed.promise);
    const answer = w.coordinator.onLinkAnswer('b1', 'yes');
    expect(await w.renter.schedule_callback!.run({}, c.session())).toContain('call send_payment_link');
    await w.renter.send_payment_link!.run({}, c.session());
    delayed.resolve({ ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } });
    await answer;
    expect(await w.renter.schedule_callback!.run({}, c.session())).toContain('was texted');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keepsTheFirstBookingWhenTheCoordinatorAlreadySentItsLink', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Another car?'));
    await tick(62_000);
    await w.coordinator.onLinkAnswer('b1', 'yes');
    await w.renter.create_hold!.run({ option: 2, carName: 'Kia Rio', customerName: 'Ama', pickupArea: 'Osu' }, c.session());
    expect(w.links).toEqual(['b1']);
    expect(w.cancelled).toEqual([]);
  });

  it.each([true, false])('suppressesTheOldOwnersYesAfterChangingCarsEvenIfReleaseFails: %s', async (fails) => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Another car?'));
    await tick(62_000);
    const cancel = vi.spyOn(w.backend, 'cancelHold');
    if (fails) cancel.mockRejectedValueOnce(new Error('offline'));
    const reply = await w.renter.create_hold!.run({ option: 2, carName: 'Kia Rio', customerName: 'Ama', pickupArea: 'Osu' }, c.session());
    expect(reply).toMatch(/^Held the Kia Rio/);
    expect(cancel.mock.calls).toEqual([['b1']]);
    await w.ownerSays('yes');
    expect(w.links).toEqual([]);
  });
});

describe('words said while the owner is being called', () => {
  it('areReadBeforeThePaymentLinkIsSent', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Okay, nothing was sent.'));
    c.socket.receive(prompt('Make it a day later'));
    await w.ownerSays('yes');
    expect(w.links).toEqual([]);
    expect(c.seen).toHaveLength(2);
    expect(c.seen[1]).toContain('Make it a day later');
    expect(c.seen[1]).toContain('The owner confirmed the Toyota Corolla 2019 is free.');
    expect(c.seen[1]).toContain('do not send the payment link');
    expect(c.socket.text()).toContain('Okay, nothing was sent.');
  });

  it('stopALinkAskedForInTheSameModelReply', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner', 'send_payment_link'), says('Okay.'));
    c.socket.receive(prompt('Make it a day later'));
    await w.ownerSays('yes');
    expect(w.links).toEqual([]);
    expect(c.seen[1]).toContain('The owner confirmed');
  });

  it('cancelAtOnceWithNoTextToAnyone', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), calls('cancel_hold'), says('It is cancelled.'));
    c.socket.receive(prompt("Cancel that. Don't say anything."));
    await tick(200);
    expect(w.cancelled).toEqual(['b1']);
    expect(c.socket.text()).toContain('It is cancelled.');
    expect(await w.ownerSays('yes')).toEqual({ status: 'moved_on' });
    await tick(120_000);
    expect(w.links).toEqual([]);
    expect(w.ownerTexts).toEqual([]);
    expect(w.recorded).toEqual([]);
  });

  it('sendNoLinkWhenTheCallerSaysCancelAndHangsUp', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), []);
    c.socket.receive(prompt('Cancel that'));
    c.socket.emit('close');
    await tick(12_000);
    await w.ownerSays('yes');
    await tick(1000);
    expect(w.links).toEqual([]);
  });

  it('sayingNoToTheCancelKeepsWaitingForTheSameOwnerCall', async () => {
    const w = world();
    const c = await w.waitingForOwner(
      calls('confirm_with_owner'),
      says('Do you want me to cancel?'),
      calls('confirm_with_owner'),
      calls('send_payment_link'),
      says('Sent.'),
    );
    c.socket.receive(prompt('Can I cancel later?'));
    await tick(200);
    c.socket.receive(prompt('No, keep it'));
    await tick(9000);
    await w.ownerSays('yes');
    await tick(200);
    expect(w.links).toEqual(['b1']);
  });

  it('stillLeadToTheLinkWhenTheCallerOnlySaidHello', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), calls('send_payment_link'), says('Sent.'));
    c.socket.receive(prompt('Hello?'));
    await w.ownerSays('yes');
    expect(w.links).toEqual(['b1']);
    expect(c.socket.text()).toContain('Sent.');
  });
});

describe('when the renter connection drops while the owner is being called', () => {
  it.each([
    ['Cancel', true, false],
    ['Cancel that', true, false],
    ['Please cancel the booking.', true, false],
    ['I want to cancel', true, false],
    ['Can you cancel it?', true, false],
    ['Can you cancel it please', true, false],
    ['Can I cancel later?', false, true],
    ["Don't cancel", false, true],
    ['Do not cancel', false, true],
    ['What if I cancel?', false, true],
    ['Stop', false, false],
    ['Never mind', false, false],
    ['Hello?', false, true],
    ['Make it a day later', false, false],
  ])('handlesTheLastQueuedWordsOnDrop: %s', async (words, cancel, send) => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), []);
    c.socket.receive(prompt(words));
    c.socket.emit('close');
    await tick(12_000);
    await w.ownerSays('yes');
    expect(w.cancelled).toEqual(cancel ? ['b1'] : []);
    expect(w.links).toEqual(send ? ['b1'] : []);
  });

  it('actsOnTheLastUserMessageWhenTheOwnerAlreadySaidYes', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Confirmed.'));
    await w.ownerSays('yes');
    c.socket.receive(prompt('Cancel that'));
    c.socket.emit('close');
    await tick(12_000);
    expect(w.cancelled).toEqual(['b1']);
    expect(w.links).toEqual([]);
  });

  it('keepsTheLinkBackEvenIfDropCancellationFails', async () => {
    const w = world();
    vi.spyOn(w.backend, 'cancelHold').mockRejectedValue(new Error('offline'));
    const c = await w.waitingForOwner(calls('confirm_with_owner'), []);
    c.socket.receive(prompt('Cancel that'));
    c.socket.emit('close');
    await tick(12_000);
    expect(w.backend.cancelHold).toHaveBeenCalledTimes(2);
    await w.ownerSays('yes');
    expect(w.links).toEqual([]);
  });

  it('remembersAChangeAfterTheQueuedWordsHaveBeenRead', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('Okay.'));
    c.socket.receive(prompt('Make it a day later'));
    await w.ownerSays('yes');
    c.socket.emit('close');
    await tick(12_000);
    expect(w.links).toEqual([]);
  });

  it.each([true, false])('sendsOnceAfterYesWhetherTheRenterDropsOrStays: %s', async (drop) => {
    const w = world();
    const c = await w.waitingForOwner(
      calls('confirm_with_owner'),
      [{ type: 'wait', ms: 700 }, ...calls('send_payment_link')],
      says('Sent.'),
    );
    await w.ownerSays('yes');
    if (drop) c.socket.emit('close');
    await tick(20_000);
    expect(w.links).toEqual(['b1']);
  });

  it('retriesOnDropAfterTheToolFailedToSend', async () => {
    const w = world();
    const send = vi.spyOn(w.backend, 'paymentLink').mockRejectedValueOnce(new Error('offline'));
    const c = await w.waitingForOwner(calls('confirm_with_owner'), calls('send_payment_link'), says('Trying again.'));
    await w.ownerSays('yes');
    expect(send).toHaveBeenCalledTimes(1);
    c.socket.emit('close');
    await tick(12_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(w.links).toEqual(['b1']);
  });

  it('doesNotSendAgainWhenTheToolIsAlreadySending', async () => {
    const w = world();
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof w.backend.paymentLink>>>();
    const send = vi.spyOn(w.backend, 'paymentLink').mockReturnValueOnce(delayed.promise);
    const c = await w.waitingForOwner(calls('confirm_with_owner'), calls('send_payment_link'), says('Sent.'));
    await w.ownerSays('yes');
    c.socket.emit('close');
    delayed.resolve({ ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } });
    await tick(12_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stillSendsTheLinkOnceAfterTheOwnerSaysYes', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), calls('send_payment_link'), says('Sent.'));
    c.socket.emit('close');
    await tick(3000);
    await w.ownerSays('yes');
    await tick(20_000);
    expect(w.links).toEqual(['b1']);
  });

  it('tellsTheRenterTheLineDroppedWhenTheyAreBack', async () => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), calls('confirm_with_owner'), calls('send_payment_link'), says('Sent.'));
    c.socket.emit('close');
    await tick(2000);
    const back = w.connect('CA1', 'renter', c.watched);
    expect(back.socket.text()).toBe(LINE_DROPPED);
    back.socket.receive(prompt('Yes I am here'));
    await tick(9000);
    await w.ownerSays('yes');
    await tick(500);
    expect(w.links).toEqual(['b1']);
    expect(back.socket.text()).toContain('Sent.');
  });

  it('saysNothingExtraWhenNoReplyWasLost', async () => {
    const w = world();
    const first = w.connect('CA2', 'renter', new ReplayProvider([]));
    first.socket.emit('close');
    await tick(1000);
    expect(w.connect('CA2', 'renter', new ReplayProvider([])).socket.sent).toEqual([]);
  });
});

describe('an owner who says no and then goes quiet', () => {
  function ask(w: ReturnType<typeof world>) {
    const got: { result?: WaitResult } = {};
    const request = { bookingId: 'b1', renterCallSid: 'CA1', ownerTarget: 'client:o', car: car.name, start: '', end: '', area: 'Osu' };
    void w.coordinator.requestOwnerAnswer(request).then((result) => (got.result = result));
    return got;
  }

  it('isReportedAsANoEvenWhenTheWaitRunsOut', async () => {
    const w = world();
    const got = ask(w);
    await tick(10_000);
    const owner = w.connect('CA-owner', 'owner', new ReplayProvider([]));
    owner.session().playback.sent('x'.repeat(220));
    await tick(16_000);
    owner.socket.receive({ type: 'dtmf', digit: '2' });
    await tick(34_500);
    expect(got.result).toEqual({ outcome: 'no' });
    await tick(60_000);
    expect(w.recorded).toEqual(['no']);
    expect(owner.socket.text()).toContain(OWNER_LINES.thanksNo);
  });

  it('isReportedAsANoWhenTheyHangUp', async () => {
    const w = world();
    const got = ask(w);
    const owner = w.connect('CA-owner', 'owner', new ReplayProvider([]));
    owner.socket.receive({ type: 'dtmf', digit: '2' });
    await tick(1000);
    await w.coordinator.resolve('b1', { outcome: 'no_answer' });
    expect(got.result).toEqual({ outcome: 'no' });
    expect(w.recorded).toEqual(['no']);
  });

  it('cannotBookACarTheRenterWasToldIsTaken', async () => {
    const w = world();
    ask(w);
    w.connect('CA-owner', 'owner', new ReplayProvider([])).socket.receive({ type: 'dtmf', digit: '2' });
    await tick(60_500);
    expect(await w.ownerSays('yes')).toEqual({ status: 'moved_on' });
    expect(w.links).toEqual([]);
  });

  it('isStillNoAnswerWhenNothingWasPressed', async () => {
    const w = world();
    const got = ask(w);
    await tick(60_500);
    expect(got.result).toEqual({ outcome: 'no_answer' });
  });
});

describe('the goodbye and the silence check', () => {
  it('endsTheCallAfterAReconnectDuringTheGoodbye', async () => {
    const w = world();
    const first = w.connect('CA3', 'renter', new ReplayProvider([]), { maxCallMs: 5000 });
    await tick(7000);
    first.socket.emit('close');
    await tick(6000);
    expect(first.socket.ended()).toBe(false);
    const back = w.connect('CA3', 'renter', new ReplayProvider([]));
    await tick(100);
    expect(back.socket.ended()).toBe(true);
  });

  it('waitsForTheEndTimerWhenTheReconnectIsQuick', async () => {
    const w = world();
    const first = w.connect('CA3', 'renter', new ReplayProvider([]), { maxCallMs: 5000 });
    await tick(6000);
    first.socket.emit('close');
    await tick(1000);
    const back = w.connect('CA3', 'renter', new ReplayProvider([]));
    expect(back.socket.ended()).toBe(false);
    await tick(5000);
    expect(back.socket.sent.filter((m) => m.type === 'end')).toHaveLength(1);
  });

  it('doesNotAskIfTheCallerIsThereWhileTheModelIsStillWorking', async () => {
    const w = world();
    const c = w.connect('CA4', 'renter', new ScriptedProvider('groq', [{ type: 'wait', ms: 45_000 }, ...says('Two cars.')]));
    c.socket.receive(prompt('Which cars?'));
    await tick(46_000);
    expect(c.socket.text()).not.toContain(STILL_THERE);
    expect(c.socket.text()).toContain('Two cars.');
    await tick(33_000);
    expect(c.socket.text()).toContain(STILL_THERE);
  });

  it('answersFromTheBackupWhenTheModelStallsAfterLetMeCheck', async () => {
    const w = world();
    const stalled = new ScriptedProvider('gemini', [{ type: 'text', delta: 'Let me check. ' }, { type: 'wait', ms: 300_000 }, done]);
    const provider = new FallbackProvider(stalled, new ScriptedProvider('groq', says('Two cars are free.')), { log: () => undefined });
    const c = w.connect('CA5', 'renter', provider);
    c.socket.receive(prompt('Which cars?'));
    await tick(8000);
    expect(c.socket.text()).toContain('Two cars are free.');
  });
});

describe('what the call logs', () => {
  it('hidesPhoneNumbers', () => {
    const w = world();
    const events: Record<string, unknown>[] = [];
    const c = w.connect('CA6', 'renter', new ReplayProvider([]), { logEvent: (e) => events.push(e) });
    c.socket.receive({ type: 'info', name: 'something', value: 'call +233200000001' });
    c.socket.receive({ type: 'error', description: 'No route to 0200000001' });
    expect(events).toContainEqual({ event: 'relay_info', callSid: 'CA6', name: 'something', value: 'call +*********001' });
    expect(events).toContainEqual({ event: 'relay_error', description: 'No route to *******001' });
  });
});

describe('what the caller said before hanging up', () => {
  const dropsAfter = async (words: string) => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), []);
    c.socket.receive(prompt(words));
    c.socket.emit('close');
    await tick(12_000);
    await w.ownerSays('yes');
    await tick(1000);
    return { cancelled: w.cancelled, links: w.links };
  };

  it.each(['Okay', 'Okay, thank you.', 'How long will it take?', 'Can I cancel later?', "Don't cancel it", 'What if I cancel?'])(
    'stillGetsTheLinkAfter: %s',
    async (words) => {
      expect(await dropsAfter(words)).toEqual({ cancelled: [], links: ['b1'] });
    },
  );

  it.each(['Cancel', "Cancel that. Don't say anything.", 'No, cancel the Corolla', "I'd like to cancel please", 'Can you cancel it?'])(
    'releasesTheCarAfter: %s',
    async (words) => {
      expect(await dropsAfter(words)).toEqual({ cancelled: ['b1'], links: [] });
    },
  );

  it.each(['Stop', 'Never mind', 'Make it a day later', 'I want a different car'])(
    'sendsNothingButKeepsTheHoldAfter: %s',
    async (words) => {
      expect(await dropsAfter(words)).toEqual({ cancelled: [], links: [] });
    },
  );

  it.each(['Never mind, just call me back', 'Cancel the wait and call me back'])('keepsABookedCallBackAfter: %s', async (words) => {
    const w = world();
    const c = await w.waitingForOwner(calls('confirm_with_owner'), says('No answer. Call back?'), calls('schedule_callback'), says('Bye.'));
    await tick(62_000);
    c.socket.receive(prompt(words));
    await tick(200);
    c.socket.emit('close');
    await tick(12_000);
    await w.coordinator.onLinkAnswer('b1', 'yes');
    expect(w.cancelled).toEqual([]);
    expect(w.links).toEqual(['b1']);
  });
});
