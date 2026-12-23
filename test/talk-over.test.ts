import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ToolRegistry } from '../src/agent/runner.js';
import { handleRelaySocket, HOLD_ON } from '../src/relay.js';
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
}

function call(provider: ReplayProvider, tools: ToolRegistry = {}) {
  const socket = new FakeSocket();
  const events: Record<string, unknown>[] = [];
  handleRelaySocket(socket, {
    provider,
    toolsFor: () => tools,
    systemFor: () => 'SYSTEM',
    logTurn: () => undefined,
    logEvent: (e) => void events.push(e),
  });
  socket.receive({ type: 'setup', callSid: 'CA1', customParameters: { role: 'renter' } });
  return { socket, events };
}

describe('talking over the assistant', () => {
  it('logsHowLongTheAssistantHadSpokenWhenItWasCutOff', () => {
    const { socket, events } = call(new ReplayProvider([]));
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: 'Which', durationUntilInterruptMs: 900 });
    expect(events).toContainEqual({ event: 'interrupt', callSid: 'CA1', ms: 900, ownerWait: false });
  });

  it('answersWordsHeardOverItsOwnSpeechAndLogsThatTwilioDidNotCutIt', async () => {
    const { socket, events } = call(new ReplayProvider([[{ type: 'text', delta: 'Sure.' }, done]]));
    socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
    socket.receive({ type: 'prompt', voicePrompt: 'Stop, I want a Kia', last: true });
    await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ last: true }));
    expect(socket.sent.map((m) => m.token).join('')).toContain('Sure.');
    expect(events).toContainEqual({ event: 'prompt_over_speech', callSid: 'CA1' });
  });

  it('aNormalPromptIsNotLoggedAsTalkingOver', () => {
    const { socket, events } = call(new ReplayProvider([[{ type: 'text', delta: 'Sure.' }, done]]));
    socket.receive({ type: 'info', name: 'agentSpeaking', value: 'on' });
    socket.receive({ type: 'interrupt', utteranceUntilInterrupt: 'Hi' });
    socket.receive({ type: 'prompt', voicePrompt: 'A Kia', last: true });
    expect(events.map((e) => e.event)).not.toContain('prompt_over_speech');
  });

  it('askingToCancelWhileWaitingReachesTheToolAtOnceWithoutAskingToHoldOn', async () => {
    let heard = '';
    const tools: ToolRegistry = {
      confirm: {
        holdsTurn: true,
        spec: { name: 'confirm', description: 'd', parameters: { type: 'object', properties: {} } },
        run: (_args, session) =>
          new Promise((resolve) => {
            session.onQueuedPrompt = (text) => {
              heard = text;
              resolve('stopped');
            };
          }),
      },
    };
    const provider = new ReplayProvider([
      [{ type: 'tool_calls', calls: [{ id: 't1', name: 'confirm', args: {} }] }, done],
      [{ type: 'text', delta: 'Cancelled.' }, done],
    ]);
    const { socket } = call(provider, tools);
    socket.receive({ type: 'prompt', voicePrompt: 'Book it', last: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.receive({ type: 'prompt', voicePrompt: "Cancel that. Don't say anything.", last: true });
    await vi.waitFor(() => expect(socket.sent.some((m) => String(m.token).includes('Cancelled'))).toBe(true));
    expect(heard).toBe("Cancel that. Don't say anything.");
    expect(socket.sent.map((m) => m.token)).not.toContain(HOLD_ON);
  });

  it('theOwnersAnswerAndWordsSaidWhileWaitingShareOneReply', async () => {
    let ownerSays: (text: string) => void = () => undefined;
    const tools: ToolRegistry = {
      confirm: {
        holdsTurn: true,
        spec: { name: 'confirm', description: 'd', parameters: { type: 'object', properties: {} } },
        run: () => new Promise((resolve) => (ownerSays = resolve)),
      },
    };
    const provider = new ReplayProvider([
      [{ type: 'tool_calls', calls: [{ id: 't1', name: 'confirm', args: {} }] }, done],
      [{ type: 'text', delta: 'Yes, I am here. Your reference is nine.' }, done],
    ]);
    const { socket } = call(provider, tools);
    socket.receive({ type: 'prompt', voicePrompt: 'Book it', last: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    socket.receive({ type: 'prompt', voicePrompt: 'Hello?', last: true });
    expect(socket.sent.at(-1)).toMatchObject({ token: HOLD_ON, preemptible: false });
    ownerSays('yes');
    await vi.waitFor(() => expect(socket.sent.some((m) => String(m.token).includes('I am here'))).toBe(true));
    const reply = socket.sent.find((m) => String(m.token).includes('I am here'));
    expect(reply).toMatchObject({ token: 'Yes, I am here. Your reference is nine.' });
    expect(reply).not.toHaveProperty('preemptible');
  });
});
