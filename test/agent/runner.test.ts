import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallSession } from '../../src/agent/session.js';
import { runTurn, type ToolRegistry, type TurnLog } from '../../src/agent/runner.js';
import { ReplayProvider } from '../../src/llm/replay.js';
import { ScriptedProvider, done, httpError } from '../llm/fakes.js';
import { QuotaExhaustedError } from '../../src/llm/types.js';
import { QUOTA_EXHAUSTED } from '../../src/agent/runner.js';

const searchSpec = { name: 'search_cars', description: 'Find cars', parameters: { type: 'object' } };

function setup() {
  const session = new CallSession('CA1', 'renter');
  session.history.push({ role: 'user', content: 'Car in Osu?' });
  const sent: { type: string; token: string; last: boolean }[] = [];
  const logs: TurnLog[] = [];
  const toolArgs: unknown[] = [];
  const tools: ToolRegistry = {
    search_cars: {
      spec: searchSpec,
      run: async (args) => {
        toolArgs.push(args);
        return 'One car: Toyota Corolla 2019, 450 cedis a day.';
      },
    },
  };
  const send = (msg: object) => sent.push(msg as (typeof sent)[number]);
  const opts = { system: 'SYSTEM', log: (l: TurnLog) => logs.push(l) };
  const text = () => sent.map((m) => m.token).join('');
  return { session, sent, logs, toolArgs, tools, send, opts, text };
}

const toolTurn = (id = 'c1') => [{ type: 'tool_calls' as const, calls: [{ id, name: 'search_cars', args: { area: 'Osu' } }] }, done];

afterEach(() => vi.useRealTimers());

describe('runTurn', () => {
  it('runTurnExecutesToolThenSpeaks', async () => {
    const t = setup();
    const provider = new ReplayProvider([toolTurn(), [{ type: 'text', delta: 'I found ' }, { type: 'text', delta: 'a Corolla.' }, done]]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.toolArgs).toEqual([{ area: 'Osu' }]);
    expect(t.sent).toEqual([
      { type: 'text', token: 'I found ', last: false },
      { type: 'text', token: 'a Corolla.', last: false },
      { type: 'text', token: '', last: true },
    ]);
    expect(t.session.history.slice(1)).toEqual([
      { role: 'assistant', toolCalls: [{ id: 'c1', name: 'search_cars', args: { area: 'Osu' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'search_cars', content: 'One car: Toyota Corolla 2019, 450 cedis a day.' },
      { role: 'assistant', content: 'I found a Corolla.' },
    ]);
  });

  it('stopsAfterFourToolRounds', async () => {
    const t = setup();
    const provider = new ReplayProvider([toolTurn('a'), toolTurn('b'), toolTurn('c'), toolTurn('d'), toolTurn('e')]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.toolArgs).toHaveLength(4);
    expect(t.text()).toContain('Sorry');
    expect(t.sent.at(-1)).toEqual({ type: 'text', token: '', last: true });
  });

  it('unknownToolGetsErrorResult', async () => {
    const t = setup();
    const provider = new ReplayProvider([
      [{ type: 'tool_calls', calls: [{ id: 'x', name: 'launch_rocket', args: {} }] }, done],
      [{ type: 'text', delta: 'ok' }, done],
    ]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.session.history).toContainEqual({ role: 'tool', toolCallId: 'x', name: 'launch_rocket', content: 'Error: no tool named launch_rocket.' });
  });

  it('toolErrorBecomesResultText', async () => {
    const t = setup();
    t.tools.search_cars = { spec: searchSpec, run: async () => { throw new Error('backend down'); } };
    const provider = new ReplayProvider([toolTurn(), [{ type: 'text', delta: 'ok' }, done]]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.session.history).toContainEqual({ role: 'tool', toolCallId: 'c1', name: 'search_cars', content: 'Error: search_cars failed: backend down' });
  });

  it('apologisesWhenProviderFails', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'throw', error: httpError(500) }]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toContain('Sorry');
    expect(t.sent.at(-1)).toEqual({ type: 'text', token: '', last: true });
    expect(t.logs[0]).toMatchObject({ error: 'HTTP 500' });
  });

  it('quotaExhaustedSpeaksAndEnds', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'throw', error: new QuotaExhaustedError('groq and gemini are both rate limited') }]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toBe(QUOTA_EXHAUSTED);
    expect(QUOTA_EXHAUSTED).toBe('Sorry, our assistant is very busy right now. Please call back in a minute.');
    expect(t.session.endRequested).toBe(true);
  });

  it('otherProviderErrorsDoNotEndTheCall', async () => {
    const t = setup();
    await runTurn(t.session, new ScriptedProvider('groq', [{ type: 'throw', error: httpError(500) }]), t.tools, t.send, t.opts);
    expect(t.session.endRequested).toBe(false);
  });

  it('sendsOneMomentFillerAfter1500ms', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'wait', ms: 2000 }, { type: 'text', delta: 'Here.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(1499);
    expect(t.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sent).toEqual([{ type: 'text', token: 'One moment. ', last: false }]);
    await vi.advanceTimersByTimeAsync(600);
    await turn;
    expect(t.text()).toBe('One moment. Here.');
  });

  it('noFillerWhenTokensArriveFast', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'wait', ms: 300 }, { type: 'text', delta: 'Here.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(3000);
    await turn;
    expect(t.text()).toBe('Here.');
  });

  it('logsMsToFirstToken', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'wait', ms: 700 }, { type: 'text', delta: 'Hi' }, { type: 'done', usage: { inputTokens: 50, outputTokens: 3 } }]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(700);
    await turn;
    expect(t.logs).toEqual([
      { callSid: 'CA1', role: 'renter', turn: 1, provider: 'groq', msToFirstToken: 700, inputTokens: 50, outputTokens: 3, toolRounds: 0, interrupted: false },
    ]);
  });

  it('stripsMarkdownSymbolsBeforeSpeaking', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'text', delta: '**Option one:** ' }, { type: 'text', delta: 'Corolla `450` #1 • Kofi_Mensah' }, done]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toBe('Option one: Corolla 450 1  Kofi Mensah');
  });

  it('logsTheProviderThatActuallyAnswered', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'switched', to: 'gemini' }, { type: 'text', delta: 'Hi' }, { type: 'done', usage: { inputTokens: 5, outputTokens: 1 } }]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toBe('Hi');
    expect(t.logs[0]).toMatchObject({ provider: 'gemini', inputTokens: 5 });
  });

  it('logsTheFallbackProviderWhenItFails', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'switched', to: 'gemini' }, { type: 'throw', error: new Error('gemini 400') }]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.logs[0]).toMatchObject({ provider: 'gemini', error: 'gemini 400' });
  });

  it('abortedTurnStopsSending', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = new ScriptedProvider('groq', [{ type: 'text', delta: 'Hel' }, { type: 'wait', ms: 500 }, { type: 'text', delta: 'lo' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(100);
    t.session.abort();
    await vi.advanceTimersByTimeAsync(1000);
    await turn;
    expect(t.sent).toEqual([{ type: 'text', token: 'Hel', last: false }]);
    expect(t.logs[0]).toMatchObject({ interrupted: true });
  });

  it('toolCanSpeakThroughItsContext', async () => {
    const t = setup();
    t.tools.search_cars!.run = async (_args, _s, ctx) => {
      ctx?.say('Checking. ');
      return 'One car.';
    };
    await runTurn(t.session, new ReplayProvider([toolTurn(), [{ type: 'text', delta: 'Done.' }, done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('Checking. Done.');
  });

  it('toolContextIsSilentAfterAbort', async () => {
    const t = setup();
    let say: ((text: string) => void) | undefined;
    t.tools.search_cars!.run = async (_args, s, ctx) => {
      say = ctx?.say;
      s.abort();
      return 'One car.';
    };
    await runTurn(t.session, new ReplayProvider([toolTurn()]), t.tools, t.send, t.opts);
    say?.('late words');
    expect(t.text()).not.toContain('late words');
  });
});
