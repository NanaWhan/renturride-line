import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallSession } from '../src/agent/session.js';
import type { LlmProvider } from '../src/llm/types.js';
import {
  GOODBYE_QUIET_MS,
  handleRelaySocket,
  OWNER_SILENCE,
  RENTER_SILENCE,
  SILENT_GOODBYE,
  STILL_THERE,
  type RelayDeps,
} from '../src/relay.js';
import { OWNER_LINES, ownerKeyHandler, ownerSilence, type OwnerCoordinator } from '../src/tools/owner.js';
import { done, ReplayProvider } from './llm/fakes.js';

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
  lines() {
    return this.sent.map((m) => m.token).filter(Boolean);
  }
}

const REPLY = 'The Corolla is free. Shall I hold it?';

describe('silent calls', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function call(role: 'renter' | 'owner', overrides: Partial<RelayDeps> = {}, provider: LlmProvider = new ReplayProvider([])) {
    const socket = new FakeSocket();
    const events: Record<string, unknown>[] = [];
    const captions: string[] = [];
    const relay = handleRelaySocket(socket, {
      provider,
      toolsFor: () => ({}),
      systemFor: () => 'SYSTEM',
      logTurn: () => undefined,
      logEvent: (e) => void events.push(e),
      onAssistantReply: (_s, text) => void captions.push(text),
      ...overrides,
    });
    socket.receive({ type: 'setup', callSid: 'CA1', customParameters: { role, bookingId: 'b1' } });
    return { socket, events, captions, session: relay.session()! };
  }

  const ownerCall = () => {
    const resolved: unknown[] = [];
    const coordinator: OwnerCoordinator = {
      resolve: (bookingId, result) => {
        resolved.push({ bookingId, result });
        return Promise.resolve({ status: 'recorded' });
      },
      ownerSaidNo: () => undefined,
    };
    const made = call('owner', { onDtmf: ownerKeyHandler(coordinator), ownerSilence: ownerSilence(coordinator) });
    return { ...made, resolved };
  };

  it('asksASilentRenterThenSaysGoodbyeAndEnds', async () => {
    const { socket, events } = call('renter');
    await vi.advanceTimersByTimeAsync(RENTER_SILENCE.askMs + 1000);
    expect(socket.lines()).toEqual([STILL_THERE]);
    await vi.advanceTimersByTimeAsync(RENTER_SILENCE.endMs + 5000);
    expect(socket.lines()).toEqual([STILL_THERE, SILENT_GOODBYE]);
    expect(events).toContainEqual({ event: 'call_silent_end', callSid: 'CA1', role: 'renter' });
    await vi.advanceTimersByTimeAsync(7000);
    expect(socket.sent.at(-1)).toEqual({ type: 'end' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.sent.filter((m) => m.type === 'end')).toHaveLength(1);
  });

  it('tellsTheModelItAskedSoAYesIsNotTakenAsAnAnswerToTheLastQuestion', async () => {
    const provider = new ReplayProvider([[{ type: 'text', delta: REPLY }, done]]);
    const { socket, session, captions } = call('renter', {}, provider);
    socket.receive({ type: 'prompt', voicePrompt: 'Is the Corolla free?', last: true });
    await vi.advanceTimersByTimeAsync(RENTER_SILENCE.askMs + 5000);
    expect(socket.lines().at(-1)).toBe(STILL_THERE);
    expect(session.history.at(-1)).toEqual({ role: 'assistant', content: `${REPLY} ${STILL_THERE}` });
    expect(captions.at(-1)).toBe(STILL_THERE);
  });

  describe('after the assistant says goodbye', () => {
    async function told(reply: string, next: string[] = []) {
      const provider = new ReplayProvider([reply, ...next].map((delta) => [{ type: 'text' as const, delta }, done]));
      const made = call('renter', {}, provider);
      made.socket.receive({ type: 'prompt', voicePrompt: 'Thanks, have a good day.', last: true });
      await vi.advanceTimersByTimeAsync(10);
      made.socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
      await vi.advanceTimersByTimeAsync(3000);
      made.socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
      return made;
    }
    const ended = (made: { socket: FakeSocket }) => made.socket.sent.some((m) => m.type === 'end');

    it.each(['You too, Trish. Goodbye.', 'Goodbye, and enjoy your trip!', "I'll call you back. Good bye!", 'Safe travels. Bye for now.'])(
      'hangsUpWhenTheCallerStaysQuiet: %s',
      async (reply) => {
        const made = await told(reply);
        await vi.advanceTimersByTimeAsync(GOODBYE_QUIET_MS - 1000);
        expect(ended(made)).toBe(false);
        await vi.advanceTimersByTimeAsync(2100);
        expect(ended(made)).toBe(true);
        expect(made.socket.lines().join('')).toBe(reply);
        expect(made.events).toContainEqual({ event: 'call_goodbye_end', callSid: 'CA1' });
      },
    );

    it('letsTheGoodbyeFinishPlayingFirst', async () => {
      const made = call('renter', {}, new ReplayProvider([[{ type: 'text', delta: 'You too. Goodbye.' }, done]]));
      made.socket.receive({ type: 'prompt', voicePrompt: 'Bye', last: true });
      made.socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
      await vi.advanceTimersByTimeAsync(GOODBYE_QUIET_MS + 2000);
      expect(ended(made)).toBe(false);
    });

    it('staysOnTheLineWhenTheCallerSpeaksAgain', async () => {
      const made = await told('You too, Trish. Goodbye.', ['Which booking would you like to cancel?']);
      await vi.advanceTimersByTimeAsync(2000);
      made.socket.receive({ type: 'prompt', voicePrompt: 'Wait, cancel it', last: true });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ended(made)).toBe(false);
      expect(made.socket.lines().join('')).toBe('You too, Trish. Goodbye.Which booking would you like to cancel?');
    });

    it('waitsWhileTheCallerIsStillTalking', async () => {
      const made = await told('You too, Trish. Goodbye.');
      made.socket.receive({ type: 'info', name: 'clientSpeaking', value: 'on' });
      await vi.advanceTimersByTimeAsync(GOODBYE_QUIET_MS + 4000);
      expect(ended(made)).toBe(false);
    });

    it('staysWhenTheCallerCutTheGoodbyeOff', async () => {
      const made = await told('You too, Trish. Goodbye.');
      made.socket.receive({ type: 'interrupt', utteranceUntilInterrupt: 'You too, Trish.', durationUntilInterruptMs: 900 });
      await vi.advanceTimersByTimeAsync(GOODBYE_QUIET_MS + 4000);
      expect(ended(made)).toBe(false);
    });

    it.each(['Before you say goodbye, what is your number?', 'Goodbye? Or shall I look for another car?', 'Your car is booked.', REPLY])(
      'staysOnTheLineAfter: %s',
      async (reply) => {
        const made = await told(reply);
        await vi.advanceTimersByTimeAsync(GOODBYE_QUIET_MS + 8000);
        expect(ended(made)).toBe(false);
      },
    );
  });

  it('keepsQuietWhileTheRenterWaitsForTheOwner', async () => {
    const { socket, session } = call('renter');
    session.toolHoldingTurn = true;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.sent).toEqual([]);
    session.toolHoldingTurn = false;
    await vi.advanceTimersByTimeAsync(RENTER_SILENCE.askMs - 1000);
    expect(socket.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(socket.lines()).toEqual([STILL_THERE]);
  });

  it('stopsWatchingOnceTheCallIsClosed', async () => {
    const { socket } = call('renter');
    socket.emit('close');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('freesTheLineOfAnOwnerWhoPicksUpAndSaysNothingWithinAMinute', async () => {
    const { socket, resolved } = ownerCall();
    socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
    await vi.advanceTimersByTimeAsync(15_000);
    socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
    await vi.advanceTimersByTimeAsync(OWNER_SILENCE.askMs + 1000);
    expect(socket.lines()).toEqual([OWNER_LINES.stillThere]);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(socket.lines()).toEqual([OWNER_LINES.stillThere, OWNER_LINES.silent]);
    expect(socket.sent.at(-1)).toEqual({ type: 'end' });
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'no_answer' } }]);
  });

  it('waitsForTheGreetingWhenTwilioSendsNoSpeakerEvents', async () => {
    const greeting = 'x'.repeat(200);
    const { socket } = call('owner', { onSetup: (s: CallSession) => void (s.facts.request = greeting) });
    await vi.advanceTimersByTimeAsync(OWNER_SILENCE.askMs + 10_000);
    expect(socket.sent).toEqual([]);
  });

  describe('while the owner greeting is still playing', () => {
    const greeting = 'x'.repeat(200);
    const reply = () => new ReplayProvider([[{ type: 'text', delta: 'Is it free?' }, done]]);
    const greeted = () => {
      const made = call(
        'owner',
        { onSetup: (s: CallSession) => void (s.facts.request = greeting), ownerSilence: ownerSilence(quietCoordinator) },
        reply(),
      );
      made.socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
      return made;
    };
    const quietCoordinator: OwnerCoordinator = { resolve: () => Promise.resolve({ status: 'recorded' }), ownerSaidNo: () => undefined };

    it('aHelloOrAnEchoStartsNoReply', async () => {
      const { socket, session, events } = greeted();
      await vi.advanceTimersByTimeAsync(2000);
      socket.receive({ type: 'prompt', voicePrompt: 'Hello?', last: true });
      await vi.advanceTimersByTimeAsync(5000);
      expect(socket.sent).toEqual([]);
      expect(session.history).toEqual([]);
      expect(events).toContainEqual({ event: 'owner_spoke_over_greeting', callSid: 'CA1' });
    });

    it('asksSoonAfterTheGreetingInsteadOfWaitingInSilence', async () => {
      const { socket } = greeted();
      await vi.advanceTimersByTimeAsync(2000);
      socket.receive({ type: 'prompt', voicePrompt: 'Yes yes', last: true });
      await vi.advanceTimersByTimeAsync(12_000);
      socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(socket.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(socket.lines()).toEqual([OWNER_LINES.stillThere]);
    });

    it('ignoresAPauseTooEarlyInTheGreeting', async () => {
      const { socket, session } = greeted();
      await vi.advanceTimersByTimeAsync(2000);
      socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
      await vi.advanceTimersByTimeAsync(1000);
      socket.receive({ type: 'prompt', voicePrompt: 'Hello?', last: true });
      expect(session.history).toEqual([]);
    });

    it.each([0, 500, 2000])('acceptsAnAnswerWithin%sMsOfTheGreetingStopping', async (delay) => {
      const { socket } = greeted();
      await vi.advanceTimersByTimeAsync(10_000);
      socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
      await vi.advanceTimersByTimeAsync(delay);
      socket.receive({ type: 'prompt', voicePrompt: "Yes, it's free", last: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(socket.lines()).toEqual(['Is it free?']);
    });

    it('acceptsAnAnswerToTheSilenceQuestionWhileItIsPlaying', async () => {
      const { socket } = greeted();
      await vi.advanceTimersByTimeAsync(12_000);
      socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
      await vi.advanceTimersByTimeAsync(OWNER_SILENCE.askMs);
      socket.receive({ type: 'prompt', voicePrompt: 'Yes', last: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(socket.lines()).toEqual([OWNER_LINES.stillThere, 'Is it free?']);
    });

    it('aSpokenAnswerAfterItIsTakenAsUsual', async () => {
      const { socket } = greeted();
      await vi.advanceTimersByTimeAsync(12_000);
      socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
      await vi.advanceTimersByTimeAsync(1000);
      socket.receive({ type: 'prompt', voicePrompt: 'Yes, it is free', last: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(socket.lines()).toEqual(['Is it free?']);
    });

    it('aKeyStillWorksAtOnce', async () => {
      const pressed: string[] = [];
      const { socket } = call('owner', {
        onSetup: (s: CallSession) => void (s.facts.request = greeting),
        onDtmf: (_s, digit) => pressed.push(digit) > 0,
      });
      socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
      socket.receive({ type: 'dtmf', digit: '1' });
      expect(pressed).toEqual(['1']);
    });
  });

  it('recordsNoWhenTheOwnerPressedTwoAndThenWentQuiet', async () => {
    const { socket, resolved } = ownerCall();
    socket.receive({ type: 'dtmf', digit: '2' });
    await vi.advanceTimersByTimeAsync(OWNER_SILENCE.askMs + 8000);
    expect(socket.lines()).toEqual([OWNER_LINES.askWhenFree, OWNER_LINES.askWhenFree]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'no' } }]);
    expect(socket.sent.at(-1)).toEqual({ type: 'end' });
  });

  it('leavesAnOwnerWhoAnsweredAlone', async () => {
    const { socket, resolved } = ownerCall();
    socket.receive({ type: 'dtmf', digit: '1' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.lines()).toEqual([OWNER_LINES.thanksYes]);
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'yes' } }]);
  });
});
