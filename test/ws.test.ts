import { EventEmitter } from 'node:events';
import twilio from 'twilio';
import { describe, expect, it, vi } from 'vitest';
import { handleRelaySocket, HOLD_ON, MAX_LENGTH_GOODBYE, type RelayDeps } from '../src/relay.js';
import { buildServer } from '../src/server.js';
import type { ChatMessage, LlmProvider, StreamEvent, ToolSpec } from '../src/llm/types.js';
import { ReplayProvider } from '../src/llm/replay.js';
import { done } from './llm/fakes.js';
import { testConfig } from './helpers.js';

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
  readonly name = 'replay' as const;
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

  it('relayTakesCallerNameOfOneToFortyCharacters', () => {
    const name = (value: string) => {
      const socket = new FakeSocket();
      const relay = handleRelaySocket(socket, deps(new ReplayProvider([])));
      socket.receive({ ...setupMsg('renter'), customParameters: { role: 'renter', callerName: value } });
      return relay.session()!.facts.callerName;
    };
    expect(name('Judge')).toBe('Judge');
    expect(name('x'.repeat(40))).toBe('x'.repeat(40));
    expect(name('x'.repeat(41))).toBeUndefined();
    expect(name('')).toBeUndefined();
  });

  it('ownerSetupIgnoresOwnerTargetAndCallerName', () => {
    const socket = new FakeSocket();
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([])));
    socket.receive({
      ...ownerSetup,
      customParameters: { role: 'owner', bookingId: 'b1', ownerTarget: 'client:owner-demo', callerName: 'Judge' },
    });
    expect(relay.session()?.facts.ownerTarget).toBeUndefined();
    expect(relay.session()?.facts.callerName).toBeUndefined();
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

  it('endsAtTenMinutes', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      handleRelaySocket(socket, { ...deps(new ReplayProvider([])), endDelayMs: 5000 });
      socket.receive(setupMsg('renter'));
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
      expect(socket.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.sent).toEqual([{ type: 'text', token: MAX_LENGTH_GOODBYE, last: true }]);
      expect(MAX_LENGTH_GOODBYE).toBe("We've reached the ten minute limit for this call. Thanks for calling RentUrRide. Goodbye.");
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

  it('closeRunsOnClose', () => {
    const socket = new FakeSocket();
    const closed: string[] = [];
    handleRelaySocket(socket, { ...deps(new ReplayProvider([])), onClose: (s) => void closed.push(`${s.role}:${s.callSid}`) });
    socket.receive(setupMsg('renter'));
    socket.emit('close');
    expect(closed).toEqual(['renter:CA1']);
  });
});

class CallLog implements LlmProvider {
  readonly name = 'replay' as const;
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
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Great, the owner said yes.'), say('Yes, I am here.')]);
    const wait = waitingFor('confirm_with_owner', true);
    const relay = handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('hello?'));
    expect(socket.sent).toEqual([{ type: 'text', token: HOLD_ON, last: true }]);
    expect(provider.seen).toHaveLength(1);
    expect(relay.session()?.history).toEqual([{ role: 'user', content: 'book it' }, expect.objectContaining({ role: 'assistant' })]);
    wait.release('The owner confirmed the car is free.');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(3));
    await vi.waitFor(() => expect(socket.sent.at(-1)).toEqual({ type: 'text', token: '', last: true }));
    expect(provider.seen[1]?.at(-1)).toEqual({
      role: 'tool',
      toolCallId: 'c1',
      name: 'confirm_with_owner',
      content: 'The owner confirmed the car is free.',
    });
    expect(lastMessage(provider, 2)).toEqual({ role: 'user', content: 'hello?' });
    expect(socket.tokens()).toBe(`${HOLD_ON}Great, the owner said yes.Yes, I am here.`);
    expect(socket.sent.filter((m) => m.token === HOLD_ON)).toHaveLength(1);
    expect(relay.session()?.queuedPrompt).toBeUndefined();
    expect(relay.session()?.toolHoldingTurn).toBe(false);
  });

  it('joinsTwoPromptsIntoOneTurnWithOneHoldOn', async () => {
    const socket = new FakeSocket();
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Done.'), say('Here.')]);
    const wait = waitingFor('confirm_with_owner', true);
    handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive(prompt('hello?'));
    socket.receive(prompt('are you there?'));
    expect(socket.sent.filter((m) => m.token === HOLD_ON)).toHaveLength(1);
    wait.release('ok');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(3));
    expect(lastMessage(provider, 2)).toEqual({ role: 'user', content: 'hello? are you there?' });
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
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Done.'), say('Noted.')]);
    const wait = waitingFor('confirm_with_owner', true);
    const relay = handleRelaySocket(socket, { ...deps(provider), toolsFor: () => wait.tools });
    socket.receive(setupMsg('renter'));
    socket.receive(prompt('book it'));
    await vi.waitFor(() => expect(wait.started()).toBe(1));
    socket.receive({ type: 'dtmf', digit: '5' });
    expect(socket.sent).toEqual([{ type: 'text', token: HOLD_ON, last: true }]);
    expect(relay.session()?.queuedPrompt).toBe('The caller pressed 5.');
    wait.release('ok');
    await vi.waitFor(() => expect(provider.seen).toHaveLength(3));
    expect(provider.seen[1]?.at(-1)).toMatchObject({ role: 'tool', content: 'ok' });
    expect(lastMessage(provider, 2)).toEqual({ role: 'user', content: 'The caller pressed 5.' });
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
    expect(socket.sent).toEqual([{ type: 'text', token: HOLD_ON, last: true }]);
  });

  it('aQueuedPromptStillRunsWhenTheHeldTurnFails', async () => {
    const socket = new FakeSocket();
    const events: unknown[] = [];
    const provider = new CallLog([toolCall('confirm_with_owner'), say('Done.'), say('Here.')]);
    const wait = waitingFor('confirm_with_owner', true);
    let logged = 0;
    handleRelaySocket(socket, {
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
    await vi.waitFor(() => expect(provider.seen).toHaveLength(3));
    expect(events).toContainEqual(expect.objectContaining({ event: 'relay_turn_failed', message: 'log sink down' }));
    expect(lastMessage(provider, 2)).toEqual({ role: 'user', content: 'hello?' });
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
});
