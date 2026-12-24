import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { CarOption } from '../src/backend/client.js';
import { handleRelaySocket } from '../src/relay.js';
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

function world(...steps: Step[][]) {
  const createHold = vi.fn<RenterBackend['createHold']>(async () => ({
    ok: true,
    value: { bookingId: 'b1', holdExpiresAt: '', totalAmount: 600, totalToPay: 735 },
  }));
  const backend: RenterBackend = {
    searchCars: async () => ({ ok: true, value: [car] }),
    createHold,
    cancelHold: async () => ({ ok: true, value: { holdStatus: 'cancelled' } }),
    paymentLink: async () => ({ ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } }),
    ownerLink: async () => ({ ok: true, value: { linkExpiresAt: '2027-01-01T00:00:00Z' } }),
    bookingsByPhone: async () => ({ ok: true, value: [] }),
  };
  const script = new SequenceProvider('groq', steps);
  const stream = vi.fn(script.stream.bind(script));
  const tools = renterTools(backend, {
    coordinator: {
      requestOwnerAnswer: async () => ({ outcome: 'yes' }),
      scheduleCallback: () => 'scheduled',
      cancel: () => undefined,
      holdBackLink: () => undefined,
      deliveryFor: () => undefined,
    },
    targetFor: () => PAGE,
  });
  const captions: string[] = [];
  const socket = new FakeSocket();
  const relay = handleRelaySocket(socket as never, {
    provider: { name: 'groq', stream },
    toolsFor: () => tools,
    systemFor: () => 'SYSTEM',
    logTurn: () => undefined,
    logEvent: () => undefined,
    directReply: renterDirectReply,
    onAssistantReply: (_session, text) => captions.push(text),
  });
  socket.receive({
    type: 'setup',
    callSid: 'CA1',
    from: 'client:renter-0a1b2c3d',
    customParameters: { role: 'renter', ownerTarget: PAGE },
  });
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
    tools.create_hold!.run({ option: 1, customerName: 'Trish', pickupArea: 'Osu', customerPhone }, session);
  return { session, tools, stream, captions, createHold, say, interruptedAfter, search, hold };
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

    w.session.history.push({ role: 'user', content: "Yes, that's correct" });
    expect(await w.hold('+12025550147')).toMatch(/^Held the Honda Civic 2019/);
    expect(w.createHold.mock.calls[0]?.[0].customerPhone).toBe('+12025550147');
  });

  async function readBackWithCode() {
    const w = world(says('Model reply.'));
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
  async function cancelled(sendLink = false, ...steps: Step[][]) {
    const w = world(
      [{ type: 'tool_calls', calls: [{ id: 't1', name: 'cancel_hold', args: {} }] }, done],
      says("Your hold on the Honda Civic is cancelled. Nothing was charged. Please don't pay the link. Anything else?"),
      ...steps,
    );
    await w.search();
    w.session.facts.customerPhone = '+12025550147';
    await w.hold('+12025550147');
    if (sendLink) {
      await w.tools.confirm_with_owner!.run({}, w.session);
      await w.tools.send_payment_link!.run({}, w.session);
    }
    await w.say('Cancel.');
    expect(w.stream).toHaveBeenCalledTimes(2);
    w.stream.mockClear();
    return w;
  }

  it('finishesTheMessageInsteadOfAnnouncingTheCancellationTwice', async () => {
    const w = await cancelled();
    w.interruptedAfter('Your hold on the Honda Civic is cancelled.');
    expect(await w.say('Cancel.')).toBe('Nothing was charged. Do you need anything else?');
    expect(w.stream).not.toHaveBeenCalled();
  });

  it('stillWarnsAboutALinkThatWasSentWhenThatPartWasCutOff', async () => {
    const w = await cancelled(true);
    w.interruptedAfter('Your hold on the Honda Civic is cancelled.');
    expect(await w.say('Cancel it.')).toBe("Nothing was charged. Please don't pay the link you were sent. Do you need anything else?");
  });

  it('saysTheWholeMessageWhenNoneOfItWasHeard', async () => {
    const w = await cancelled(true);
    w.interruptedAfter('');
    expect(await w.say('Cancel. Cancel it, please.')).toBe(
      "Your hold on the Honda Civic 2019 is cancelled. Nothing was charged. Please don't pay the link you were sent. Do you need anything else?",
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
      const w = await cancelled(false, says('Model reply.'));
      expect(await w.say(text)).toBe('Model reply.');
    },
  );

  it('letsTheAssistantCancelANewHold', async () => {
    const w = await cancelled(false, says('Model reply.'));
    await w.search();
    await w.hold('+12025550147');
    w.session.history.push({ role: 'assistant', content: 'It is held. You can cancel any time.' });
    expect(await w.say('Cancel')).toBe('Model reply.');
  });
});
