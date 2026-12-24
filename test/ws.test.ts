import { EventEmitter } from 'node:events';
import twilio from 'twilio';
import { describe, expect, it, vi } from 'vitest';
import {
  CallRegistry,
  handleRelaySocket,
  HOLD_ON,
  MAX_LENGTH_GOODBYE,
  OWNER_FINISH_MS,
  RECONNECT_GRACE_MS,
  type RelayDeps,
} from '../src/relay.js';
import { Coordinator } from '../src/coordinator.js';
import { buildServer } from '../src/server.js';
import type { ChatMessage, LlmProvider, StreamEvent, ToolSpec } from '../src/llm/types.js';
import { done, ReplayProvider } from './llm/fakes.js';
import { testConfig } from './helpers.js';

const NEVER = { askMs: Infinity, endMs: Infinity };
const NEVER_SILENT = { renter: NEVER, owner: NEVER };

class FakeSocket extends EventEmitter {
  sent: Record<string, unknown>[] = [];
  closed = false;
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.closed = true;
  }
  receive(msg: unknown) {
    this.emit('message', Buffer.from(typeof msg === 'string' ? msg : JSON.stringify(msg)));
  }
  tokens() {
    return this.sent.map((m) => m.token).join('');
  }
}

function deps(provider: LlmProvider, events: unknown[] = []): RelayDeps {
  return {
    provider,
    toolsFor: () => ({}),
    systemFor: (role) => `SYSTEM ${role}`,
    logTurn: () => undefined,
    logEvent: (e) => events.push(e),
  };
}

const setupMsg = (role?: string) => ({
  type: 'setup',
  callSid: 'CA1',
  from: '+233244000000',
  to: '+15550000000',
  customParameters: role === undefined ? {} : { role },
});
const prompt = (text: string) => ({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true });

class TwoTurnProvider implements LlmProvider {
  readonly name = 'groq' as const;
  calls = 0;
  async *stream(_m: ChatMessage[], _t: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    const n = ++this.calls;
    if (n === 1) {
      await new Promise((r) => setTimeout(r, 100));
      if (signal.aborted) return;
      yield { type: 'text', delta: 'old answer' };
    } else {
      yield { type: 'text', delta: 'new answer' };
    }
    yield done;
  }
}

describe('handleRelaySocket', () => {
  it('setupThenPromptStreamsTokensThenLast', async () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(
      socket,
      deps(new ReplayProvider([[{ type: 'text', delta: 'Hi, ' }, { type: 'text', delta: 'which dates?' }, done]])),
    );
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('I need a car'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    expect(socket.tokens()).toBe('Hi, which dates?');
    expect(relay.session()?.role).toBe('renter');
    expect(relay.session()?.facts.callerPhone).toBe('+233244000000');
    expect(relay.session()?.history[0]).toEqual({ role: 'user', content: 'I need a car' });
  });

  it('tracksWhatTheAssistantIsSayingFromSpeakerEvents', async () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([[{ type: 'text', delta: 'Which dates?' }, done]]), events));
    socket.receive(setupMsg('renter'));
    const playback = relay.session()!.playback;
    const speaking = vi.spyOn(playback, 'agentSpeaking');
    const sent = vi.spyOn(playback, 'sent');
    socket.receive(prompt('I need a car'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    expect(sent.mock.calls.map(([text]) => text).join('')).toBe('Which dates?');
    socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
    socket.receive({ type: 'info', name: 'agentSpeaking', value: 'off' });
    socket.receive({ type: 'info', name: 'clientSpeaking', value: 'on' });
    expect(speaking.mock.calls).toEqual([[true], [false]]);
    const cutShort = vi.spyOn(playback, 'cutShort');
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: 'Which' });
    expect(cutShort).toHaveBeenCalledOnce();
    expect(events).not.toContainEqual(expect.objectContaining({ event: 'relay_bad_message' }));
    expect(events.filter((e) => (e as { event: string }).event === 'relay_info')).toEqual([
      { event: 'relay_info', callSid: 'CA1', name: 'agentSpeaking', value: 'on' },
      { event: 'relay_info', callSid: 'CA1', name: 'clientSpeaking', value: 'on' },
    ]);
  });

  it('forgetsEarlierSpeechOnceTheCallerReplies', async () => {
    const socket = new FakeSocket();
    const long = 'A very long answer about cars. '.repeat(20);
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([[{ type: 'text', delta: long }, done], [done]])));
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('Tell me everything'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    const cutShort = vi.spyOn(relay.session()!.playback, 'cutShort');
    socket.receive(prompt('The first one'));
    expect(cutShort).toHaveBeenCalledOnce();
  });

  it('tellsTheModelTheLettersACallerSpelled', async () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([[{ type: 'text', delta: 'Thanks.' }, done]])));
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('It is q u a n s a h.'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    expect(relay.session()?.history[0]).toEqual({ role: 'user', content: expect.stringContaining('Quansah') as string });
  });

  it('defaultsToRenterWhenRoleMissing', () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([])));
    socket.receive(setupMsg());
    expect(relay.session()?.role).toBe('renter');
  });

  it('closesOnUnknownRole', () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    handleRelaySocket(socket, deps(new ReplayProvider([]), events));
    socket.receive(setupMsg('admin'));
    expect(socket.closed).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ event: 'relay_bad_role' }));
  });

  it('newPromptAbortsRunningTurn', async () => {
    const socket = new FakeSocket();
    const provider = new TwoTurnProvider();
    handleRelaySocket(socket, deps(provider));
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('first'));
    socket.receive(prompt('actually, second'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    await new Promise((r) => setTimeout(r, 150));
    expect(socket.tokens()).toBe('new answer');
    expect(socket.sent.filter((m) => m.last === true)).toHaveLength(1);
  });

  it('interruptTruncatesHistory', async () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([[{ type: 'text', delta: 'Toyota Corolla and Honda Fit' }, done]])));
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('cars?'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ last: true }));
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: 'Toyota Corolla', durationUntilInterruptMs: 900 });
    expect(relay.session()?.history.at(-1)).toEqual({ role: 'assistant', content: 'Toyota Corolla' });
  });

  it('dtmfBecomesAPrompt', async () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([[{ type: 'text', delta: 'Thanks' }, done]])));
    socket.receive(setupMsg('owner'));
    socket.receive({ type: 'dtmf', digit: '1' });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ last: true }));
    expect(relay.session()?.history[0]).toEqual({ role: 'user', content: 'The caller pressed 1.' });
  });

  it('ignoresBadMessagesAndPromptsBeforeSetup', () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    handleRelaySocket(socket, deps(new ReplayProvider([]), events));
    socket.receive('not json');
    socket.receive({ type: 'prompt', voicePrompt: 42 });
    socket.receive(prompt('hello'));
    expect(socket.sent).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({ event: 'relay_bad_message' }),
      expect.objectContaining({ event: 'relay_bad_message' }),
      expect.objectContaining({ event: 'relay_no_session' }),
    ]);
  });

  it('logsTwilioErrors', () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    handleRelaySocket(socket, deps(new ReplayProvider([]), events));
    socket.receive({ type: 'error', description: 'TTS failed' });
    expect(events).toEqual([{ event: 'relay_error', description: 'TTS failed' }]);
  });

  it('closeAbortsTheRunningTurn', async () => {
    const socket = new FakeSocket();
    const provider = new TwoTurnProvider();
    handleRelaySocket(socket, deps(provider));
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('first'));
    socket.emit('close');
    await new Promise((r) => setTimeout(r, 150));
    expect(socket.sent).toEqual([]);
  });
});

describe('relay hooks for owner calls', () => {
  const ownerSetup = {
    type: 'setup',
    callSid: 'CA-owner',
    from: '+15550000000',
    to: '+233244000001',
    customParameters: { role: 'owner', bookingId: 'b1' },
  };

  it('copiesBookingIdAndRunsOnSetup', () => {
    const socket = new FakeSocket();
    const seen: string[] = [];
    const relay = handleRelaySocket(socket, { ...deps(new ReplayProvider([])), onSetup: (s) => void seen.push(s.callSid) });
    socket.receive(ownerSetup);
    expect(relay.session()?.facts.bookingId).toBe('b1');
    expect(seen).toEqual(['CA-owner']);
  });

  it('renterCallbackTakesCallerPhoneFromParameters', () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([])));
    socket.receive({
      type: 'setup',
      callSid: 'CA-cb',
      from: '+15550000000',
      to: '+233244123456',
      customParameters: { role: 'renter', callerPhone: '+233244123456' },
    });
    expect(relay.session()?.facts.callerPhone).toBe('+233244123456');
  });

  it('renterSetupDoesNotTakeABookingId', () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([])));
    socket.receive({ ...setupMsg('renter'), customParameters: { role: 'renter', bookingId: 'b9' } });
    expect(relay.session()?.facts.bookingId).toBeUndefined();
  });

  it('handledDtmfSkipsTheModelAndCanEndTheCall', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const provider = new ReplayProvider([]);
      handleRelaySocket(socket, {
        ...deps(provider),
        endDelayMs: 4000,
        onDtmf: (_s, digit, io) => {
          io.say(`got ${digit}`);
          io.end();
          return true;
        },
      });
      socket.receive(ownerSetup);
      socket.receive({ type: 'dtmf', digit: '1' });
      expect(socket.sent).toEqual([{ type: 'text', token: 'got 1', last: true }]);
      await vi.advanceTimersByTimeAsync(3999);
      expect(socket.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.sent.at(-1)).toEqual({ type: 'end' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('unhandledDtmfStillBecomesAPrompt', async () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, { ...deps(new ReplayProvider([[{ type: 'text', delta: 'ok' }, done]])), onDtmf: () => false });
    socket.receive(setupMsg('renter'));
    socket.receive({ type: 'dtmf', digit: '5' });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ last: true }));
    expect(relay.session()?.history[0]).toEqual({ role: 'user', content: 'The caller pressed 5.' });
  });

  it('relayTakesClientOwnerTargetOnly', () => {
    const setup = (customParameters: Record<string, string>) => {
      const socket = new FakeSocket();
      const events: unknown[] = [];
      const relay = handleRelaySocket(socket, deps(new ReplayProvider([]), events));
      socket.receive({ ...setupMsg('renter'), customParameters: { role: 'renter', ...customParameters } });
      return { session: relay.session()!, events };
    };
    expect(setup({ ownerTarget: 'client:owner-demo' }).session.facts.ownerTarget).toBe('client:owner-demo');
    for (const bad of ['+233244000001', 'simulated', 'client:', 'client:a b']) {
      const { session, events } = setup({ ownerTarget: bad });
      expect(session.facts.ownerTarget).toBeUndefined();
      expect(events).toContainEqual(expect.objectContaining({ event: 'relay_bad_owner_target' }));
    }
    expect(setup({}).session.facts.ownerTarget).toBeUndefined();
  });

  it('ownerSetupIgnoresOwnerTarget', () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([])));
    socket.receive({
      ...ownerSetup,
      customParameters: { role: 'owner', bookingId: 'b1', ownerTarget: 'client:owner-demo' },
    });
    expect(relay.session()?.facts.ownerTarget).toBeUndefined();
  });

  it('endRequestedDuringATurnEndsAfterIt', async () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, {
      ...deps(new ReplayProvider([[{ type: 'text', delta: 'Goodbye.' }, done]])),
      endDelayMs: 10,
    });
    socket.receive(ownerSetup);
    relay.session()!.endRequested = true;
    socket.receive(prompt('yes it is free'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'end' }));
    expect(socket.tokens()).toBe('Goodbye.');
  });

  it('endsAtFiveMinutes', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      handleRelaySocket(socket, { ...deps(new ReplayProvider([])), endDelayMs: 5000, silenceLimits: NEVER_SILENT });
      socket.receive(setupMsg('renter'));
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
      expect(socket.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.sent).toEqual([{ type: 'text', token: MAX_LENGTH_GOODBYE, last: true }]);
      expect(MAX_LENGTH_GOODBYE).toBe("We've reached the five minute limit for this call. Thanks for calling RentUrRide. Goodbye.");
      await vi.advanceTimersByTimeAsync(5000);
      expect(socket.sent.at(-1)).toEqual({ type: 'end' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('maxLengthAbortsARunningTurn', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const relay = handleRelaySocket(socket, { ...deps(new ReplayProvider([])), maxCallMs: 1000 });
      socket.receive(setupMsg('renter'));
      const signal = relay.session()!.startTurn();
      await vi.advanceTimersByTimeAsync(1000);
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('noLengthGoodbyeAfterTheCallClosed', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      handleRelaySocket(socket, { ...deps(new ReplayProvider([])), maxCallMs: 1000 });
      socket.receive(setupMsg('renter'));
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(60000);
      expect(socket.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closeRunsOnCloseOnceTheReconnectGraceIsOver', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const closed: string[] = [];
      handleRelaySocket(socket, { ...deps(new ReplayProvider([])), onClose: (s) => void closed.push(`${s.role}:${s.callSid}`) });
      socket.receive(setupMsg('renter'));
      socket.emit('close');
      expect(closed).toEqual([]);
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS);
      expect(closed).toEqual(['renter:CA1']);
    } finally {
      vi.useRealTimers();
    }
  });
});

class CallLog implements LlmProvider {
  readonly name = 'groq' as const;
  seen: ChatMessage[][] = [];
  constructor(private readonly script: StreamEvent[][]) {}
  async *stream(messages: ChatMessage[], _t: ToolSpec[], _s: AbortSignal): AsyncIterable<StreamEvent> {
    this.seen.push(messages);
    yield* this.script[this.seen.length - 1] ?? [];
  }
}

function gate<T>() {
  let open: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => (open = resolve));
  return { promise, open };
}

const toolCall = (name: string): StreamEvent[] => [{ type: 'tool_calls', calls: [{ id: 'c1', name, args: {} }] }, done];
const say = (text: string): StreamEvent[] => [{ type: 'text', delta: text }, done];

function waitingFor(name: string, holdsTurn: boolean) {
  const result = gate<string>();
  let started = 0;
  const tools = {
    [name]: {
      spec: { name, description: 'waits', parameters: { type: 'object' } },
      ...(holdsTurn ? { holdsTurn: true } : {}),
      run: async () => {
        started++;
        return result.promise;
      },
    },
  };
  return { tools, release: result.open, started: () => started };
}

describe('caller speech while confirm_with_owner waits', () => {
  const lastMessage = (provider: CallLog, call: number) => provider.seen[call]?.at(-1);

  it('queuesThePromptSaysHoldOnOnceAndStillDeliversTheOwnerAnswer', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Yes, I am here, and the owner said yes.')]);
    const wait = waitingFor('confirm_with_owner', true);
    const relay = handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('hello?'));
    expect(socket.sent).toEqual([{ type: 'text', token: HOLD_ON, last: true, preemptible: false }]);
    expect(provider.seen).toHaveLength(1);
    expect(relay.session()?.history).toEqual([{ role: 'user', content: 'book it' }, expect.objectContaining({ role: 'assistant' })]);
    wait.release('The owner confirmed the car is free.');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    expect(provider.seen[1]?.at(-2)).toEqual({
      role: 'tool',
      toolCallId: 'c1',
      name: 'confirm_with_owner',
      content: 'The owner confirmed the car is free.',
    });
    expect(lastMessage(provider, 1)).toEqual({ role: 'user', content: 'hello?' });
    expect(socket.tokens()).toBe(`${HOLD_ON}Yes, I am here, and the owner said yes.`);
    expect(socket.sent.filter((m) => m.token === HOLD_ON)).toHaveLength(1);
    expect(relay.session()?.queuedPrompt).toBeUndefined();
    expect(relay.session()?.toolHoldingTurn).toBe(false);
  });

  it('joinsTwoPromptsIntoOneTurnWithOneHoldOn', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Here.')]);
    const wait = waitingFor('confirm_with_owner', true);
    handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('hello?'));
    socket.receive(prompt('are you there?'));
    expect(socket.sent.filter((m) => m.token === HOLD_ON)).toHaveLength(1);
    wait.release('ok');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
    expect(lastMessage(provider, 1)).toEqual({ role: 'user', content: 'hello? are you there?' });
  });

  it('anInterruptDuringTheWaitDoesNotAbortTheTurn', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([say('Which dates?'), toolCall('confirm_with_owner'), say('Great, the owner said yes.')]);
    const wait = waitingFor('confirm_with_owner', true);
    const relay = handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('hi'));
    await vi.waitFor(() => expect(relay.session()?.history).toContainEqual({ role: 'assistant', content: 'Which dates?' }));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: '' });
    wait.release('The owner confirmed the car is free.');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(3));
    expect(provider.seen[2]?.at(-1)).toMatchObject({ role: 'tool', content: 'The owner confirmed the car is free.' });
    expect(relay.session()?.history).toContainEqual({ role: 'assistant', content: 'Which dates?' });
  });

  it('dtmfDuringTheWaitIsQueuedWithoutAbortingTheTurn', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Noted.')]);
    const wait = waitingFor('confirm_with_owner', true);
    const relay = handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive({ type: 'dtmf', digit: '5' });
    expect(socket.sent).toEqual([{ type: 'text', token: HOLD_ON, last: true, preemptible: false }]);
    expect(relay.session()?.queuedPrompt).toBe('The caller pressed 5.');
    wait.release('ok');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
    expect(provider.seen[1]?.at(-2)).toMatchObject({ role: 'tool', content: 'ok' });
    expect(lastMessage(provider, 1)).toEqual({ role: 'user', content: 'The caller pressed 5.' });
  });

  it('aPromptDuringAnOrdinaryToolStillAbortsTheTurn', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([toolCall('search_cars'), say('new answer')]);
    const wait = waitingFor('search_cars', false);
    handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('find a car'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('actually, something else'));
    await vi.waitFor(() => expect(provider.seen).toHaveLength(2));
    wait.release('late result');
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    expect(socket.tokens()).toBe('new answer');
    expect(socket.sent.some((m) => m.token === HOLD_ON)).toBe(false);
  });

  it('aQueuedPromptDoesNotRunAfterTheCallClosed', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Done.'), say('Too late.')]);
    const wait = waitingFor('confirm_with_owner', true);
    handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('hello?'));
    socket.emit('close');
    wait.release('ok');
    await new Promise((r) => setTimeout(r, 50));
    expect(provider.seen).toHaveLength(1);
    expect(socket.sent).toEqual([{ type: 'text', token: HOLD_ON, last: true, preemptible: false }]);
  });

  it('aQueuedPromptIsAnsweredEvenWhenTheTurnLogFails', async () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Here.')]);
    const wait = waitingFor('confirm_with_owner', true);
    let logged = 0;
    const relay = handleRelaySocket(socket, {
      ...deps(provider, events),
      toolsFor: () => wait.tools,
      logTurn: () => {
        if (++logged === 1) throw new Error('log sink down');
      },
    });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('hello?'));
    wait.release('ok');
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ event: 'relay_turn_failed', message: 'log sink down' })),
    );
    expect(provider.seen).toHaveLength(2);
    expect(lastMessage(provider, 1)).toEqual({ role: 'user', content: 'hello?' });
    expect(relay.session()?.queuedPrompt).toBeUndefined();
  });
});

describe('call lifecycle', () => {
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const hello = () =>
    new ReplayProvider([
      [{ type: 'text', delta: 'Hello.' }, done],
      [{ type: 'text', delta: 'Again.' }, done],
    ]);

  function lifecycle(overrides: Partial<RelayDeps> = {}, provider: LlmProvider = hello()) {
    const registry = new CallRegistry();
    const events: unknown[] = [];
    const closed: string[] = [];
    const base: RelayDeps = { ...deps(provider, events), registry, onClose: (s) => void closed.push(s.callSid), ...overrides };
    return { registry, events, closed, base };
  }

  it('aReconnectWithTheSameCallSidKeepsTheSessionAndTheOriginalTimer', async () => {
    vi.useFakeTimers();
    try {
      const { registry, events, closed, base } = lifecycle({ maxCallMs: 60_000 });
      const first = new FakeSocket();
      const firstRelay = handleRelaySocket(first, base);
      first.receive(setupMsg('renter'));
      first.receive(prompt('hi'));
      await flush();
      const session = firstRelay.session()!;
      const history = [...session.history];
      expect(history).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(50_000);
      first.emit('close');
      await vi.advanceTimersByTimeAsync(5000);
      const second = new FakeSocket();
      const secondRelay = handleRelaySocket(second, base);
      second.receive({ ...setupMsg('renter'), connectionType: 'reconnect' });
      expect(secondRelay.session()).toBe(session);
      expect(session.history).toEqual(history);
      expect(events).toContainEqual({ event: 'relay_reconnected', callSid: 'CA1' });
      await vi.advanceTimersByTimeAsync(4999);
      expect(second.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(second.sent).toEqual([{ type: 'text', token: MAX_LENGTH_GOODBYE, last: true }]);
      expect(first.sent.some((m) => m.token === MAX_LENGTH_GOODBYE)).toBe(false);
      expect(closed).toEqual([]);
      expect(registry.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('theReconnectedSocketGetsTheNextReplyAndTheOldOneDoesNot', async () => {
    vi.useFakeTimers();
    try {
      const { base } = lifecycle();
      const first = new FakeSocket();
      handleRelaySocket(first, base);
      first.receive(setupMsg('renter'));
      first.receive(prompt('hi'));
      await flush();
      first.emit('close');
      const second = new FakeSocket();
      const relay = handleRelaySocket(second, base);
      second.receive(setupMsg('renter'));
      second.receive(prompt('and again'));
      await flush();
      expect(first.tokens()).toBe('Hello.');
      expect(second.tokens()).toBe('Again.');
      expect(relay.session()?.history.map((m) => ('content' in m ? m.content : ''))).toEqual(['hi', 'Hello.', 'and again', 'Again.']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closeWithoutAReconnectRunsOnCloseOnceAfterTheGrace', async () => {
    vi.useFakeTimers();
    try {
      const { registry, closed, base } = lifecycle();
      const socket = new FakeSocket();
      handleRelaySocket(socket, base);
      socket.receive(setupMsg('renter'));
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS - 1);
      expect(closed).toEqual([]);
      expect(registry.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(closed).toEqual(['CA1']);
      expect(registry.size).toBe(0);
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS * 3);
      expect(closed).toEqual(['CA1']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aCallStatusEndDuringTheGraceRunsOnCloseOnceAndNotAgainAtExpiry', async () => {
    vi.useFakeTimers();
    try {
      const { registry, closed, base } = lifecycle();
      const socket = new FakeSocket();
      handleRelaySocket(socket, base);
      socket.receive(setupMsg('renter'));
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(3000);
      expect(registry.end('CA1')).toBe(true);
      expect(closed).toEqual(['CA1']);
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS * 3);
      expect(closed).toEqual(['CA1']);
      expect(registry.end('CA1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('endingAnOpenCallStopsItsTimersAndIgnoresLaterMessagesAndTheSocketClose', async () => {
    vi.useFakeTimers();
    try {
      const provider = new CallLog([say('Never.')]);
      const { registry, events, closed, base } = lifecycle({ maxCallMs: 5000, endDelayMs: 5000 }, provider);
      const socket = new FakeSocket();
      const relay = handleRelaySocket(socket, base);
      socket.receive(setupMsg('renter'));
      expect(registry.end('CA1')).toBe(true);
      socket.receive(prompt('hello?'));
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS * 3);
      expect(closed).toEqual(['CA1']);
      expect(provider.seen).toHaveLength(0);
      expect(socket.sent).toEqual([]);
      expect(events.some((e) => (e as { event: string }).event === 'call_max_length')).toBe(false);
      expect(relay.session()?.history).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aLateCloseFromTheReplacedSocketDoesNotStartTheGrace', async () => {
    vi.useFakeTimers();
    try {
      const { registry, closed, base } = lifecycle({ silenceLimits: NEVER_SILENT });
      const first = new FakeSocket();
      handleRelaySocket(first, base);
      first.receive(setupMsg('renter'));
      const second = new FakeSocket();
      handleRelaySocket(second, base);
      second.receive(setupMsg('renter'));
      first.emit('close');
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS * 3);
      expect(closed).toEqual([]);
      expect(registry.size).toBe(1);
      second.receive(prompt('still here'));
      await flush();
      expect(second.tokens()).toBe('Hello.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('aSetupAfterTheCallEndedStartsANewSession', async () => {
    vi.useFakeTimers();
    try {
      const { base } = lifecycle();
      const first = new FakeSocket();
      const firstRelay = handleRelaySocket(first, base);
      first.receive(setupMsg('renter'));
      first.receive(prompt('hi'));
      await flush();
      first.emit('close');
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS);
      const second = new FakeSocket();
      const secondRelay = handleRelaySocket(second, base);
      second.receive(setupMsg('renter'));
      expect(secondRelay.session()).not.toBe(firstRelay.session());
      expect(secondRelay.session()?.history).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aRenterClosingStillAbortsTheRunningTurnAtOnce', async () => {
    vi.useFakeTimers();
    try {
      const wait = waitingFor('search_cars', false);
      const provider = new CallLog([toolCall('search_cars'), say('Late.')]);
      const { base } = lifecycle({ toolsFor: () => wait.tools }, provider);
      const socket = new FakeSocket();
      handleRelaySocket(socket, base);
      socket.receive(setupMsg('renter'));
      socket.receive(prompt('find a car'));
      await flush();
      expect(wait.started()).toBe(1);
      socket.emit('close');
      wait.release('result');
      await flush();
      expect(provider.seen).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an interrupt only edits the reply of the turn that is running', () => {
  class SecondTurnWaits implements LlmProvider {
    readonly name = 'groq' as const;
    calls = 0;
    async *stream(_m: ChatMessage[], _t: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
      if (++this.calls === 1) {
        yield { type: 'text', delta: 'Hello there' };
        yield done;
        return;
      }
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
    }
  }

  it('anEmptyInterruptDuringTheNextTurnsWaitKeepsTheEarlierReply', async () => {
    const socket = new FakeSocket();
    const provider = new SecondTurnWaits();
    const relay = handleRelaySocket(socket, deps(provider));
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('hi'));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ last: true }));
    socket.receive(prompt('cars in Osu?'));
    await vi.waitFor(() => expect(provider.calls).toBe(2));
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: '' });
    expect(relay.session()?.history).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello there' },
      { role: 'user', content: 'cars in Osu?' },
    ]);
  });
});

describe('an owner call that hangs up while its answer is being recorded', () => {
  const ownerSetupMsg = {
    type: 'setup',
    callSid: 'CA-own',
    from: '+15550000000',
    to: '+233244000001',
    customParameters: { role: 'owner', bookingId: 'b1' },
  };
  const flush = () => vi.advanceTimersByTimeAsync(0);

  function recording() {
    const result = gate<string>();
    const seen: { signal: AbortSignal | undefined; started: number } = { signal: undefined, started: 0 };
    const tools = {
      record_answer: {
        spec: { name: 'record_answer', description: 'records', parameters: { type: 'object' } },
        run: async (_args: Record<string, unknown>, _session: unknown, ctx?: { signal: AbortSignal }) => {
          seen.started++;
          seen.signal = ctx?.signal;
          return result.promise;
        },
      },
    };
    return { tools, seen, release: result.open };
  }

  it('letsTheToolFinishAndRecordBeforeTheTurnIsAbortedAndDropsWhatItSaysAfterClose', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const provider = new CallLog([toolCall('record_answer'), say('Thanks.')]);
      const answer = recording();
      const relay = handleRelaySocket(socket, { ...deps(provider), toolsFor: () => answer.tools });
      socket.receive(ownerSetupMsg);
      socket.receive(prompt('yes it is free'));
      await flush();
      expect(answer.seen.started).toBe(1);
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(OWNER_FINISH_MS - 1);
      expect(answer.seen.signal?.aborted).toBe(false);
      answer.release('Recorded yes.');
      await flush();
      await flush();
      expect(relay.session()?.history).toContainEqual(
        expect.objectContaining({ role: 'tool', name: 'record_answer', content: 'Recorded yes.' }),
      );
      expect(provider.seen).toHaveLength(2);
      expect(socket.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('abortsTheTurnAfterOwnerFinishMs', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const provider = new CallLog([toolCall('record_answer'), say('Thanks.')]);
      const answer = recording();
      handleRelaySocket(socket, { ...deps(provider), toolsFor: () => answer.tools });
      socket.receive(ownerSetupMsg);
      socket.receive(prompt('yes it is free'));
      await flush();
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(OWNER_FINISH_MS - 1);
      expect(answer.seen.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(answer.seen.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honoursOwnerFinishMsFromTheDeps', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const answer = recording();
      handleRelaySocket(socket, {
        ...deps(new CallLog([toolCall('record_answer')])),
        toolsFor: () => answer.tools,
        ownerFinishMs: 200,
      });
      socket.receive(ownerSetupMsg);
      socket.receive(prompt('yes it is free'));
      await flush();
      socket.emit('close');
      await vi.advanceTimersByTimeAsync(199);
      expect(answer.seen.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(answer.seen.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('after the call is ending', () => {
  it('ignoresPromptsAndKeysAfterTheGoodbyeAndLogsItOnce', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const events: unknown[] = [];
      const provider = new CallLog([say('Never.')]);
      handleRelaySocket(socket, {
        ...deps(provider, events),
        endDelayMs: 4000,
        onDtmf: (_s, _digit, io) => {
          io.say('Thanks, goodbye.');
          io.end();
          return true;
        },
      });
      socket.receive(setupMsg('owner'));
      socket.receive({ type: 'dtmf', digit: '1' });
      socket.receive(prompt('hello?'));
      socket.receive(prompt('are you there?'));
      socket.receive({ type: 'dtmf', digit: '2' });
      await vi.advanceTimersByTimeAsync(10);
      expect(provider.seen).toHaveLength(0);
      expect(socket.sent).toEqual([{ type: 'text', token: 'Thanks, goodbye.', last: true }]);
      expect(events.filter((e) => (e as { event: string }).event === 'relay_after_end')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(4000);
      expect(socket.sent.at(-1)).toEqual({ type: 'end' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearsTheEndTimerWhenTheCallIsCleanedUp', async () => {
    vi.useFakeTimers();
    try {
      const registry = new CallRegistry();
      const socket = new FakeSocket();
      handleRelaySocket(socket, {
        ...deps(new ReplayProvider([])),
        registry,
        endDelayMs: 5000,
        onDtmf: (_s, _digit, io) => {
          io.end();
          return true;
        },
      });
      socket.receive(setupMsg('owner'));
      socket.receive({ type: 'dtmf', digit: '1' });
      expect(registry.end('CA1')).toBe(true);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(socket.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('/ws route', () => {
  it('refusesUnsignedUpgrade', async () => {
    const app = await buildServer(testConfig(), { provider: new ReplayProvider([]) });
    await app.ready();
    await expect(app.injectWS('/ws')).rejects.toThrow();
    await app.close();
  });

  it('acceptsSignedUpgrade', async () => {
    const cfg = testConfig();
    const app = await buildServer(cfg, { provider: new ReplayProvider([]) });
    await app.ready();
    const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, 'wss://voice.example.test/ws', {});
    const ws = await app.injectWS('/ws', { headers: { 'x-twilio-signature': sig } });
    ws.terminate();
    await app.close();
  });

  it('tellsTheCoordinatorAsSoonAsTheRenterConnectionDrops', async () => {
    const cfg = testConfig();
    const unused = () => Promise.reject(new Error('not used here'));
    const coordinator = new Coordinator({
      backend: { ownerAnswer: unused, paymentLink: unused },
      placeCall: unused,
      log: () => undefined,
    });
    const gone = vi.spyOn(coordinator, 'onRenterHangup');
    const app = await buildServer(cfg, { provider: new ReplayProvider([]), coordinator });
    await app.ready();
    const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, 'wss://voice.example.test/ws', {});
    const ws = await app.injectWS('/ws', { headers: { 'x-twilio-signature': sig } });
    ws.send(JSON.stringify(setupMsg('renter')));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gone).not.toHaveBeenCalled();
    ws.terminate();
    await vi.waitFor(() => expect(gone).toHaveBeenCalledWith('CA1'));
    await app.close();
  });
});
