import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { CarOption } from '../src/backend/client.js';
import { CallRegistry, handleRelaySocket, HOLD_ON, type RelayDeps } from '../src/relay.js';
import { renterDirectReply, renterTools, type RenterBackend } from '../src/tools/renter.js';
import { done, SequenceProvider, type Step } from './llm/fakes.js';

const PAGE = 'client:owner-0a1b2c3d';
const says = (delta: string): Step[] => [{ type: 'text', delta }, done];
const car: CarOption = {
  vehicleId: 'v1',
  companyId: 'c1',
  name: 'Honda Civic 2019',
  transmission: 'automatic',
  dailyRate: 300,
  totalAmount: 600,
  totalToPay: 735,
  location: 'Osu',
  ownerPhone: '',
  ownerAnswerRate: 1,
};

class FakeSocket extends EventEmitter {
  sent: Record<string, unknown>[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  receive(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
  }
}

const use = (name: string, args = {}): Step[] => [{ type: 'tool_calls', calls: [{ id: name, name, args }] }, done];
const bookWith = (customerPhone: string) =>
  use('create_hold', { option: 1, carName: 'Honda Civic', customerName: 'Trish', pickupArea: 'Osu', customerPhone });

function world(...steps: Step[][]) {
  let held = 0;
  const createHold = vi.fn<RenterBackend['createHold']>(async () => ({
    ok: true,
    value: { bookingId: `b${++held}`, holdExpiresAt: '', totalAmount: 600, totalToPay: 735 },
  }));
  const backend: RenterBackend = {
    searchCars: async () => ({ ok: true, value: [car] }),
    createHold,
    cancelHold: vi.fn(async () => ({ ok: true as const, value: { holdStatus: 'cancelled' as const } })),
    paymentLink: async () => ({ ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } }),
    ownerLink: async () => ({ ok: true, value: { linkExpiresAt: '2027-01-01T00:00:00Z' } }),
    bookingsByPhone: async () => ({ ok: true, value: [] }),
  };
  const requestOwnerAnswer = vi.fn(async () => ({ outcome: 'yes' as const }));
  const script = new SequenceProvider('groq', steps);
  const stream = vi.fn(script.stream.bind(script));
  const tools = renterTools(backend, {
    coordinator: {
      requestOwnerAnswer,
      scheduleCallback: () => 'scheduled',
      cancel: () => undefined,
      holdBackLink: () => undefined,
      deliveryFor: () => undefined,
    },
    targetFor: () => PAGE,
  });
  const captions: string[] = [];
  const socket = new FakeSocket();
  const deps: RelayDeps = {
    provider: { name: 'groq', stream },
    toolsFor: () => tools,
    systemFor: () => 'SYSTEM',
    logTurn: () => undefined,
    logEvent: () => undefined,
    directReply: renterDirectReply,
    onAssistantReply: (_session, text) => captions.push(text),
    registry: new CallRegistry(),
  };
  const relay = handleRelaySocket(socket as never, deps);
  const setup = { type: 'setup', callSid: 'CA1', from: 'client:renter-0a1b2c3d', customParameters: { role: 'renter', ownerTarget: PAGE } };
  socket.receive(setup);
  const reconnect = () => {
    const back = new FakeSocket();
    handleRelaySocket(back as never, deps);
    back.receive(setup);
    return back;
  };
  const session = relay.session()!;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
  const say = async (voicePrompt: string) => {
    const from = socket.sent.length;
    socket.receive({ type: 'prompt', voicePrompt, last: true });
    await settle();
    return socket.sent
      .slice(from)
      .map((m) => (typeof m.token === 'string' ? m.token : ''))
      .join('')
      .trim();
  };
  const interruptedAfter = (heard: string) =>
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: heard, durationUntilInterruptMs: 900 });
  const search = () => tools.search_cars!.run({ start: '2027-01-11T10:00:00Z', end: '2027-01-13T18:00:00Z' }, session);
  const hold = (customerPhone: string) =>
    tools.create_hold!.run({ option: 1, carName: 'Honda Civic', customerName: 'Trish', pickupArea: 'Osu', customerPhone }, session);
  const seen = () => JSON.stringify(stream.mock.calls.at(-1)?.[0]);
  return {
    requestOwnerAnswer,
    socket,
    reconnect,
    backend,
    seen,
    session,
    tools,
    stream,
    captions,
    createHold,
    say,
    interruptedAfter,
    search,
    hold,
  };
}

describe('naming the country of a number', () => {
  it('readsTheFullNumberBackAtOnceWithoutAskingForTheCountryAgain', async () => {
    const w = world();
    await w.search();
    w.session.history.push(
      { role: 'assistant', content: 'What is your mobile number?' },
      { role: 'user', content: '202-555-0147' },
      { role: 'assistant', content: 'I have two zero two, five five five, zero one four seven. Is that right?' },
    );
    const reply = await w.say("It's a US number.");
    expect(reply).toBe("Thanks. So that's plus one, two zero two, five five five, zero one four seven. Is that right?");
    expect(w.stream).not.toHaveBeenCalled();
    expect(w.captions).toEqual([reply]);
    expect(w.session.history.at(-1)).toEqual({ role: 'assistant', content: reply });
  });

  async function readBackWithCode(...steps: Step[][]) {
    const w = world(...(steps.length > 0 ? steps : [says('Model reply.')]));
    await w.search();
    w.session.history.push(
      { role: 'assistant', content: 'What is your mobile number?' },
      { role: 'user', content: '202-555-0147' },
      { role: 'assistant', content: 'Is that number right?' },
    );
    await w.say("It's a US number.");
    return w;
  }

  it.each(['Yes', "It's a US number."])('tellsTheAssistantTheNumberIsAgreedAfter "%s"', async (answer) => {
    const w = await readBackWithCode();
    expect(await w.say(answer)).toBe('Model reply.');
    expect(JSON.stringify(w.stream.mock.calls[0]?.[0])).toContain('numberCallerAgreedTo: +12025550147');
  });

  it('booksTheNumberTheCallerAcceptedAndThenDropsTheNote', async () => {
    const w = await readBackWithCode(bookWith('+12025550147'), says('Held.'), says('Sure.'));
    expect(await w.say('Yes')).toContain('Held.');
    expect(w.createHold.mock.calls.map(([hold]) => hold.customerPhone)).toEqual(['+12025550147']);
    expect(w.seen()).not.toContain('numberCallerAgreedTo');
    await w.say('Okay');
    expect(w.seen()).not.toContain('numberCallerAgreedTo');
  });

  it.each([
    'Yes, use 212 555 0198 instead.',
    'Yes, the last digit is eight.',
    'Cancel.',
    'How much is it?',
    'Yes, but call me on another one',
    'Um.',
    'Oh, my phone',
  ])('doesNotCallTheNumberAgreedAfter "%s"', async (answer) => {
    const w = await readBackWithCode();
    await w.say(answer);
    expect(w.seen()).not.toContain('numberCallerAgreedTo');
  });

  it.each(['Yes, 202 555 0147.', 'Yes, ending in zero one four seven.', 'Yes, on January 11 2027'])(
    'stillBooksAfter "%s"',
    async (answer) => {
      const w = await readBackWithCode(bookWith('+12025550147'), says('Held.'));
      await w.say(answer);
      expect(w.createHold).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['Yes, use 212 555 0198 instead.', 'Yes, the last digit is eight.'])('doesNotBookTheOldNumberAfter "%s"', async (answer) => {
    const w = await readBackWithCode(bookWith('+12025550147'), says('Let me read it back.'));
    await w.say(answer);
    expect(w.createHold).not.toHaveBeenCalled();
  });

  it('neverBooksAHalfHeardNumber', async () => {
    const w = world(bookWith('+254712345678'), says('Let me read it back.'));
    await w.search();
    w.session.history.push(
      { role: 'assistant', content: 'What is your mobile number?' },
      { role: 'user', content: '0712 345 678' },
      { role: 'assistant', content: 'Which country is that number from?' },
    );
    expect(await w.say('Kenya')).toContain('plus two five four, seven one two, three four five, six seven eight');
    w.interruptedAfter("Thanks. So that's plus two five four, seven one two, three four five");
    await w.say('Yes');
    expect(w.createHold).not.toHaveBeenCalled();
    expect(JSON.stringify(w.stream.mock.calls[0]?.[0])).not.toContain('numberCallerAgreedTo');
  });

  it('neverBooksAHalfHeardNumberTheToolAskedAboutEarlier', async () => {
    const w = world(bookWith('+254712345678'), says('Let me read it back.'), bookWith('+254712345678'), says('Held.'));
    await w.search();
    w.session.history.push({ role: 'assistant', content: 'What is your mobile number?' }, { role: 'user', content: '0712 345 678' });
    expect(await w.hold('+254712345678')).toContain('needs a yes first');
    w.session.history.push({ role: 'assistant', content: 'Which country is that number from?' });
    await w.say('Kenya');
    w.interruptedAfter("Thanks. So that's plus two five four");
    await w.say('Yes');
    expect(w.createHold).not.toHaveBeenCalled();
    w.session.history.push({ role: 'assistant', content: 'It is +254712345678. Is that right?' });
    await w.say('Yes');
    expect(w.createHold.mock.calls.map(([hold]) => hold.customerPhone)).toEqual(['+254712345678']);
  });

  it('dropsTheAgreementWhenTheFirstDigitIsCorrected', async () => {
    const w = await readBackWithCode(says('Anything else?'), bookWith('+12025550147'), says('Let me read it back.'));
    await w.say('Yes');
    await w.say('The first digit is seven');
    expect(w.createHold).not.toHaveBeenCalled();
  });

  it('asksAgainWhenANewLineReplacesTheOldOneDuringTheReadBack', async () => {
    const w = await readBackWithCode(bookWith('+12025550147'), says('Let me read it back.'));
    const back = w.reconnect();
    w.socket.emit('close');
    expect(back.sent.map((m) => m.token).join('')).toContain('line dropped');
    back.receive({ type: 'prompt', voicePrompt: 'Yes', last: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(w.stream).toHaveBeenCalled();
    expect(w.createHold).not.toHaveBeenCalled();
  });

  it('takesAYesWhenOnlyTheClosingQuestionWasCutOff', async () => {
    const w = await readBackWithCode();
    w.interruptedAfter("Thanks. So that's plus one, two zero two, five five five, zero one four seven. Is that");
    await w.say('Yes');
    expect(w.seen()).toContain('numberCallerAgreedTo: +12025550147');
  });

  it('asksAgainWhenTheLineDropsDuringTheReadBack', async () => {
    const w = await readBackWithCode(bookWith('+12025550147'), says('Let me read it back.'));
    w.socket.emit('close');
    const back = w.reconnect();
    expect(back.sent.map((m) => m.token).join('')).toContain('line dropped');
    back.receive({ type: 'prompt', voicePrompt: 'Yes', last: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(w.stream).toHaveBeenCalled();
    expect(JSON.stringify(w.stream.mock.calls[0]?.[0])).not.toContain('numberCallerAgreedTo');
    expect(w.createHold).not.toHaveBeenCalled();
  });

  it('doesNotCallTheNumberAgreedWhenTheCallerTurnsItDown', async () => {
    const w = await readBackWithCode();
    await w.say('No, the last digit is eight');
    expect(JSON.stringify(w.stream.mock.calls[0]?.[0])).not.toContain('numberCallerAgreedTo');
  });

  it('leavesTheReplyToTheAssistantOnceACarIsHeld', async () => {
    const w = world(says('Sure.'));
    await w.search();
    w.session.facts.customerPhone = '+12025550147';
    await w.hold('+12025550147');
    w.session.history.push(
      { role: 'assistant', content: 'What is your mobile number?' },
      { role: 'user', content: '202-555-0147' },
      { role: 'assistant', content: 'Is that number right?' },
    );
    expect(await w.say("It's a US number.")).toBe('Sure.');
  });
});

describe('saying cancel again after the hold is cancelled', () => {
  async function cancelled(sendLink = false, { page = true, late = false, reply = '', then = [] as Step[][] } = {}) {
    const w = world(
      [{ type: 'tool_calls', calls: [{ id: 't1', name: 'cancel_hold', args: {} }] }, done],
      says("Your hold on the Honda Civic is cancelled. Nothing was charged. Please don't pay the link. Anything else?"),
      ...(reply ? [says(reply)] : then),
    );
    if (!page) delete w.session.facts.ownerTarget;
    let deliver: () => void = () => undefined;
    if (late) {
      const link = { ok: true as const, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } };
      w.backend.paymentLink = () => new Promise((resolve) => (deliver = () => resolve(link)));
    }
    await w.search();
    w.session.facts.customerPhone = '+12025550147';
    await w.hold('+12025550147');
    if (sendLink) {
      await w.tools.confirm_with_owner!.run({}, w.session);
      const sending = w.tools.send_payment_link!.run({}, w.session);
      if (!late) await sending;
    }
    await w.say('Cancel.');
    deliver();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(w.stream).toHaveBeenCalledTimes(2);
    w.stream.mockClear();
    return w;
  }

  it('cancelsAtOnceWhenTheCallerSpeaksUpBeforeTheOwnerIsRung', async () => {
    const w = world(use('confirm_with_owner'), use('cancel_hold'), says('It is cancelled.'));
    await w.search();
    w.session.facts.customerPhone = '+12025550147';
    expect(await w.hold('+12025550147')).toContain('Held');
    await w.say('Okay');
    expect(w.session.toolHoldingTurn).toBe(true);
    await w.say('Cancel');
    expect(w.session.history.at(-1)).toMatchObject({ role: 'assistant', content: 'It is cancelled.' });
    expect(w.backend.cancelHold).toHaveBeenCalledTimes(1);
    expect(w.requestOwnerAnswer).not.toHaveBeenCalled();
    expect(w.socket.sent.map((m) => m.token)).not.toContain(HOLD_ON);
    expect(w.session.onQueuedPrompt).toBeUndefined();
  });

  it('finishesTheMessageInsteadOfAnnouncingTheCancellationTwice', async () => {
    const w = await cancelled();
    w.interruptedAfter('Your hold on the Honda Civic is cancelled.');
    expect(await w.say('Cancel.')).toBe('Nothing was charged. Do you need anything else?');
    expect(w.stream).not.toHaveBeenCalled();
  });

  it('stillWarnsAboutALinkThatWasSentWhenThatPartWasCutOff', async () => {
    const w = await cancelled(true);
    w.interruptedAfter('Your hold on the Honda Civic is cancelled.');
    expect(await w.say('Cancel it.')).toBe("Nothing was charged. Please don't use the payment link. Do you need anything else?");
  });

  it('saysTheWholeMessageWhenNoneOfItWasHeard', async () => {
    const w = await cancelled(true);
    w.interruptedAfter('');
    expect(await w.say('Cancel. Cancel it, please.')).toBe(
      "Your hold on the Honda Civic 2019 is cancelled. Nothing was charged. Please don't use the payment link. Do you need anything else?",
    );
  });

  it('saysTheWholeMessageWhenOnlyTheWordsBeforeItWereHeard', async () => {
    const w = await cancelled();
    w.interruptedAfter('Let me check.');
    expect(await w.say('Cancel.')).toBe('Your hold on the Honda Civic 2019 is cancelled. Nothing was charged. Do you need anything else?');
  });

  it('onlyAsksWhatElseWhenTheWholeMessageWasHeardOrOnAThirdCancel', async () => {
    const w = await cancelled(true);
    expect(await w.say('I said cancel.')).toBe('Do you need anything else?');
    expect(await w.say('Cancel')).toBe('Do you need anything else?');
    expect(w.stream).not.toHaveBeenCalled();
  });

  it.each(['Cancel my other booking', 'Can you cancel it?', "Don't cancel", 'Actually I want the Kia'])(
    'lets the assistant answer "%s"',
    async (text) => {
      const w = await cancelled(false, { reply: 'Model reply.' });
      expect(await w.say(text)).toBe('Model reply.');
    },
  );

  it('cancelsANewHoldInsteadOfRepeatingTheOldMessage', async () => {
    const w = await cancelled(false, { then: [use('cancel_hold'), says('The new one is cancelled.')] });
    await w.search();
    await w.hold('+12025550147');
    w.session.history.push({ role: 'assistant', content: 'It is held. You can cancel any time.' });
    expect(await w.say('Cancel')).toContain('The new one is cancelled.');
    expect(vi.mocked(w.backend.cancelHold).mock.calls).toEqual([['b1'], ['b2']]);
  });

  it('doesNotSayCancelledAgainWhenTheCallerCutInRightAfterTheWord', async () => {
    const w = await cancelled();
    w.interruptedAfter('Let me check. Your hold on the Honda Civic is cancelled');
    expect(await w.say('Cancel')).toBe('Nothing was charged. Do you need anything else?');
  });

  it('warnsAgainWhenOnlyTheWordsPaymentLinkWereHeard', async () => {
    const w = await cancelled(true);
    w.interruptedAfter('Your hold on the Honda Civic is cancelled. Nothing was charged. The payment link');
    expect(await w.say('Cancel')).toBe("Please don't use the payment link. Do you need anything else?");
  });

  it('keepsWhatWasMissedThroughAThirdCancel', async () => {
    const w = await cancelled(true);
    w.interruptedAfter('Let me check. Your hold on the Honda Civic is cancelled.');
    await w.say('Cancel');
    w.interruptedAfter('');
    expect(await w.say('Cancel')).toBe("Nothing was charged. Please don't use the payment link. Do you need anything else?");
  });

  it('saysNothingOfALinkThatNeverReachedAForeignPhoneCaller', async () => {
    const w = await cancelled(true, { page: false });
    w.interruptedAfter('Your hold on the Honda Civic is cancelled.');
    expect(await w.say('Cancel')).toBe('Nothing was charged. Do you need anything else?');
  });

  it('warnsAboutALinkThatFinishedSendingAfterTheCancel', async () => {
    const w = await cancelled(true, { late: true });
    w.interruptedAfter('Your hold on the Honda Civic is cancelled.');
    expect(await w.say('Cancel')).toBe("Nothing was charged. Please don't use the payment link. Do you need anything else?");
  });

  it('leavesCancelItToTheAssistantWhenAnotherBookingCameUpWhileTheHoldWasSaving', async () => {
    const w = world(says('Which booking do you mean?'), says('Model reply.'));
    await w.search();
    w.session.facts.customerPhone = '+12025550147';
    let save: () => void = () => undefined;
    w.createHold.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          save = () => resolve({ ok: true, value: { bookingId: 'b1', holdExpiresAt: '', totalAmount: 600, totalToPay: 735 } });
        }),
    );
    const holding = w.hold('+12025550147');
    w.session.history.push({ role: 'user', content: 'Cancel the Civic.' });
    const cancelling = w.tools.cancel_hold!.run({}, w.session);
    await w.say('I also need to cancel my other booking, RR-1002.');
    save();
    await Promise.all([holding, cancelling]);
    expect(await w.say('Cancel it.')).toBe('Model reply.');
  });

  it('leavesCancelItToTheAssistantWhenAnotherBookingCameUpWhileCancelling', async () => {
    const w = world(says('Which booking do you mean?'), says('Model reply.'));
    await w.search();
    w.session.facts.customerPhone = '+12025550147';
    await w.hold('+12025550147');
    let finish: () => void = () => undefined;
    w.backend.cancelHold = () => new Promise((resolve) => (finish = () => resolve({ ok: true, value: { holdStatus: 'cancelled' } })));
    w.session.history.push({ role: 'user', content: 'Cancel the Civic.' });
    const cancelling = w.tools.cancel_hold!.run({}, w.session);
    await w.say('I also need to cancel my other booking, RR-1002.');
    finish();
    await cancelling;
    expect(await w.say('Cancel it.')).toBe('Model reply.');
  });
});
