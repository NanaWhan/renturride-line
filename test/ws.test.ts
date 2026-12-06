import { EventEmitter } from 'node:events';
import twilio from 'twilio';
import { describe, expect, it, vi } from 'vitest';
import { handleRelaySocket, type RelayDeps } from '../src/relay.js';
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
  type: 'setup', callSid: 'CA1', from: '+233244000000', to: '+15550000000',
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
    const relay = handleRelaySocket(socket, deps(new ReplayProvider([[{ type: 'text', delta: 'Hi, ' }, { type: 'text', delta: 'which dates?' }, done]])));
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
