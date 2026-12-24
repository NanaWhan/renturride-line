import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallSession } from '../../src/agent/session.js';
import { runTurn, type ToolRegistry, type TurnLog } from '../../src/agent/runner.js';
import { ReplayProvider, ScriptedProvider, SequenceProvider, done, httpError, type Step } from '../llm/fakes.js';
import { FallbackProvider } from '../../src/llm/fallback.js';
import { QuotaExhaustedError, type LlmProvider } from '../../src/llm/types.js';
import { FILLER, PROVIDER_FAILED, QUOTA_EXHAUSTED, STILL_WORKING } from '../../src/agent/runner.js';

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

  it('remembersTheReplyOfTheRunningTurnAsTheCurrentReply', async () => {
    const t = setup();
    const provider = new ReplayProvider([[{ type: 'text', delta: 'I found ' }, { type: 'text', delta: 'a Corolla.' }, done]]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    const reply = t.session.history.at(-1);
    expect(reply).toEqual({ role: 'assistant', content: 'I found a Corolla.' });
    expect(t.session.currentReply).toEqual({ turn: 1, message: reply });
    expect(t.session.currentReply?.message).toBe(reply);
  });

  it('theCurrentReplyIsTheLatestTextMessageOfTheTurn', async () => {
    const t = setup();
    const provider = new ReplayProvider([
      [{ type: 'text', delta: 'Checking. ' }, ...toolTurn()],
      [{ type: 'text', delta: 'Done.' }, done],
    ]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.session.currentReply?.message.content).toBe('Done.');
  });

  it('aNewTurnStartsWithNoCurrentReply', async () => {
    const t = setup();
    await runTurn(t.session, new ReplayProvider([[{ type: 'text', delta: 'One.' }, done]]), t.tools, t.send, t.opts);
    expect(t.session.currentReply?.turn).toBe(1);
    const second = runTurn(t.session, new ReplayProvider([[{ type: 'text', delta: 'Two.' }, done]]), t.tools, t.send, t.opts);
    expect(t.session.currentReply).toBeUndefined();
    await second;
    expect(t.session.currentReply?.turn).toBe(2);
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
    expect(t.session.history).toContainEqual({
      role: 'tool',
      toolCallId: 'x',
      name: 'launch_rocket',
      content: 'Error: no tool named launch_rocket.',
    });
  });

  it('toolErrorBecomesResultText', async () => {
    const t = setup();
    t.tools.search_cars = {
      spec: searchSpec,
      run: async () => {
        throw new Error('backend down');
      },
    };
    const provider = new ReplayProvider([toolTurn(), [{ type: 'text', delta: 'ok' }, done]]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.session.history).toContainEqual({
      role: 'tool',
      toolCallId: 'c1',
      name: 'search_cars',
      content: 'Error: search_cars failed: backend down',
    });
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
    const provider = new ScriptedProvider('groq', [
      { type: 'throw', error: new QuotaExhaustedError('groq and gemini are both rate limited') },
    ]);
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
    const provider = new ScriptedProvider('groq', [
      { type: 'wait', ms: 700 },
      { type: 'text', delta: 'Hi' },
      { type: 'done', usage: { inputTokens: 50, outputTokens: 3 } },
    ]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(700);
    await turn;
    expect(t.logs).toEqual([
      {
        callSid: 'CA1',
        role: 'renter',
        turn: 1,
        provider: 'groq',
        msToFirstToken: 700,
        inputTokens: 50,
        outputTokens: 3,
        toolRounds: 0,
        interrupted: false,
      },
    ]);
  });

  it('stripsMarkdownSymbolsBeforeSpeaking', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [
      { type: 'text', delta: '**Option one:** ' },
      { type: 'text', delta: 'Corolla `450` #1 • Kofi_Mensah' },
      done,
    ]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toBe('Option one: Corolla 450 1  Kofi Mensah');
  });

  it('logsTheProviderThatActuallyAnswered', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [
      { type: 'switched', to: 'gemini' },
      { type: 'text', delta: 'Hi' },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 1 } },
    ]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toBe('Hi');
    expect(t.logs[0]).toMatchObject({ provider: 'gemini', inputTokens: 5 });
  });

  it('logsTheFallbackProviderWhenItFails', async () => {
    const t = setup();
    const provider = new ScriptedProvider('groq', [
      { type: 'switched', to: 'gemini' },
      { type: 'throw', error: new Error('gemini 400') },
    ]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.logs[0]).toMatchObject({ provider: 'gemini', error: 'gemini 400' });
  });

  it('abortedTurnStopsSending', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = new ScriptedProvider('groq', [
      { type: 'text', delta: 'Hello. ' },
      { type: 'wait', ms: 500 },
      { type: 'text', delta: 'lo' },
      done,
    ]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(100);
    t.session.abort();
    await vi.advanceTimersByTimeAsync(1000);
    await turn;
    expect(t.sent).toEqual([{ type: 'text', token: 'Hello.', last: false }]);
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

describe('runTurn with a tool that holds the turn', () => {
  function holding(t: ReturnType<typeof setup>, behave: (session: CallSession) => Promise<string>) {
    const seen: boolean[] = [];
    t.tools.search_cars = {
      spec: searchSpec,
      holdsTurn: true,
      run: async (_args, session) => {
        seen.push(session.toolHoldingTurn);
        return behave(session);
      },
    };
    return seen;
  }
  const secondRound = [{ type: 'text' as const, delta: 'Done.' }, done];

  it('marksTheSessionBusyOnlyWhileTheToolRuns', async () => {
    const t = setup();
    let release: () => void = () => undefined;
    const seen = holding(t, () => new Promise<string>((resolve) => (release = () => resolve('The owner said yes.'))));
    const turn = runTurn(t.session, new ReplayProvider([toolTurn(), secondRound]), t.tools, t.send, t.opts);
    await vi.waitFor(() => expect(seen).toEqual([true]));
    expect(t.session.toolHoldingTurn).toBe(true);
    release();
    await turn;
    expect(t.session.toolHoldingTurn).toBe(false);
    expect(t.text()).toBe('Done.');
  });

  it('clearsTheFlagWhenTheToolThrows', async () => {
    const t = setup();
    const seen = holding(t, () => Promise.reject(new Error('owner line down')));
    await runTurn(t.session, new ReplayProvider([toolTurn(), secondRound]), t.tools, t.send, t.opts);
    expect(seen).toEqual([true]);
    expect(t.session.toolHoldingTurn).toBe(false);
    expect(t.session.history).toContainEqual(
      expect.objectContaining({ role: 'tool', content: 'Error: search_cars failed: owner line down' }),
    );
  });

  it('clearsTheFlagWhenTheTurnIsAbortedDuringTheTool', async () => {
    const t = setup();
    const seen = holding(t, (session) => {
      session.abort();
      return Promise.resolve('late result');
    });
    await runTurn(t.session, new ReplayProvider([toolTurn()]), t.tools, t.send, t.opts);
    expect(seen).toEqual([true]);
    expect(t.session.toolHoldingTurn).toBe(false);
    expect(t.logs[0]).toMatchObject({ interrupted: true });
  });

  it('leavesTheFlagOffForAnOrdinaryTool', async () => {
    const t = setup();
    const seen: boolean[] = [];
    t.tools.search_cars!.run = async (_args, session) => {
      seen.push(session.toolHoldingTurn);
      return 'One car.';
    };
    await runTurn(t.session, new ReplayProvider([toolTurn(), secondRound]), t.tools, t.send, t.opts);
    expect(seen).toEqual([false]);
  });
});

function rounds(...steps: Step[][]): LlmProvider & { readonly calls: number } {
  const providers = steps.map((s) => new ScriptedProvider('groq', s));
  let next = 0;
  return {
    name: 'groq',
    get calls() {
      return next;
    },
    stream: (messages, tools, signal) => providers[next++]!.stream(messages, tools, signal),
  };
}

describe('runTurn progress line', () => {
  const quietFiller = 1_000_000;

  it('speaksStillWorkingOnceWhenTheRoundAfterAToolIsSlow', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 6000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(2499);
    expect(t.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sent).toEqual([{ type: 'text', token: STILL_WORKING, last: false }]);
    await vi.advanceTimersByTimeAsync(6000);
    await turn;
    expect(t.text()).toBe(`${STILL_WORKING}Done.`);
  });

  it('honoursProgressMs', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 1000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller, progressMs: 400 });
    await vi.advanceTimersByTimeAsync(399);
    expect(t.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sent).toEqual([{ type: 'text', token: STILL_WORKING, last: false }]);
    await vi.advanceTimersByTimeAsync(1000);
    await turn;
  });

  it('staysSilentWhenTheRoundSpeaksBeforeProgressMs', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(toolTurn(), [
      { type: 'wait', ms: 1000 },
      { type: 'text', delta: 'Done.' },
      { type: 'wait', ms: 5000 },
      { type: 'text', delta: ' More.' },
      done,
    ]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe('Done. More.');
  });

  it('fillsTheSilenceAfterTheFillerInTheFirstRoundToo', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds([{ type: 'wait', ms: 6000 }, { type: 'text', delta: 'Hi.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(7000);
    await turn;
    expect(t.text()).toBe(`${FILLER}${STILL_WORKING}Hi.`);
  });

  it('speaksItAtMostOncePerRound', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(
      toolTurn('a'),
      [{ type: 'wait', ms: 6000 }, ...toolTurn('b')],
      [{ type: 'wait', ms: 3000 }, { type: 'text', delta: 'Done.' }, done],
    );
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe(`${STILL_WORKING}${STILL_WORKING}Done.`);
  });

  it('countsOnlyModelTextNotToolSpeech', async () => {
    vi.useFakeTimers();
    const t = setup();
    t.tools.search_cars!.run = async (_args, _s, ctx) => {
      ctx?.say('Checking. ');
      return 'One car.';
    };
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 4000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(5000);
    await turn;
    expect(t.text()).toBe(`Checking. ${STILL_WORKING}Done.`);
  });

  const slowToolTurn = (id = 'c1') => [
    { type: 'wait' as const, ms: 500 },
    { type: 'tool_calls' as const, calls: [{ id, name: 'search_cars', args: { area: 'Osu' } }] },
    done,
  ];

  const sayLater = (t: ReturnType<typeof setup>, ms: number, line: string) => {
    t.tools.search_cars!.run = async (_args, _s, ctx) => {
      setTimeout(() => ctx?.say(line), ms);
      return 'One car.';
    };
  };

  it('waitsTheFullProgressGapAfterTheFiller', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(slowToolTurn(), [{ type: 'wait', ms: 8000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.text()).toBe(FILLER);
    await vi.advanceTimersByTimeAsync(2499);
    expect(t.text()).toBe(FILLER);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.text()).toBe(`${FILLER}${STILL_WORKING}`);
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe(`${FILLER}${STILL_WORKING}Done.`);
  });

  it('pushesTheProgressLineBackAfterToolSpeech', async () => {
    vi.useFakeTimers();
    const t = setup();
    sayLater(t, 1500, 'Checking. ');
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 8000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(3999);
    expect(t.text()).toBe('Checking. ');
    await vi.advanceTimersByTimeAsync(1);
    expect(t.text()).toBe(`Checking. ${STILL_WORKING}`);
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe(`Checking. ${STILL_WORKING}Done.`);
  });

  it('staysSilentAfterAbortWhileTheProgressTimerIsRearmed', async () => {
    vi.useFakeTimers();
    const t = setup();
    sayLater(t, 1500, 'Checking. ');
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 8000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(3000);
    t.session.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe('Checking. ');
    expect(t.logs[0]).toMatchObject({ interrupted: true });
  });

  it('keepsTheRearmedGapWhenProgressMsIsSet', async () => {
    vi.useFakeTimers();
    const t = setup();
    sayLater(t, 300, 'Checking. ');
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 5000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller, progressMs: 400 });
    await vi.advanceTimersByTimeAsync(699);
    expect(t.text()).toBe('Checking. ');
    await vi.advanceTimersByTimeAsync(1);
    expect(t.text()).toBe(`Checking. ${STILL_WORKING}`);
    await vi.advanceTimersByTimeAsync(5000);
    await turn;
  });

  it('textThatForSpeechStripsDoesNotCancelTheProgressLine', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(toolTurn(), [
      { type: 'wait', ms: 1000 },
      { type: 'text', delta: '**' },
      { type: 'wait', ms: 6000 },
      { type: 'text', delta: 'Done.' },
      done,
    ]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(2500);
    expect(t.sent).toEqual([{ type: 'text', token: STILL_WORKING, last: false }]);
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe(`${STILL_WORKING}Done.`);
    expect(t.session.history).toContainEqual({ role: 'assistant', content: '**Done.' });
  });

  it('aRealWordCancelsTheProgressLine', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(toolTurn(), [
      { type: 'wait', ms: 1000 },
      { type: 'text', delta: '**' },
      { type: 'text', delta: 'Hi.' },
      { type: 'wait', ms: 6000 },
      { type: 'text', delta: ' Done.' },
      done,
    ]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toBe('Hi. Done.');
  });

  it('staysSilentWhenTheTurnIsAbortedWhileWaiting', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(toolTurn(), [{ type: 'wait', ms: 6000 }, { type: 'text', delta: 'Done.' }, done]);
    const turn = runTurn(t.session, provider, t.tools, t.send, { ...t.opts, fillerMs: quietFiller });
    await vi.advanceTimersByTimeAsync(1000);
    t.session.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.sent).toEqual([]);
    expect(t.logs[0]).toMatchObject({ interrupted: true });
    expect(t.logs[0]).not.toHaveProperty('error');
  });
});

describe('runTurn with a backup model that never answers', () => {
  function hangingFallback(logs: unknown[]) {
    const primary = new ScriptedProvider('groq', [{ type: 'wait', ms: 600_000 }, done]);
    const secondary = new ScriptedProvider('gemini', [{ type: 'wait', ms: 600_000 }, done]);
    return new FallbackProvider(primary, secondary, { log: (entry) => logs.push(entry) });
  }

  it('speaksFillerThenApologisesAndEndsTheTurn', async () => {
    vi.useFakeTimers();
    const t = setup();
    const fallbackLogs: unknown[] = [];
    const turn = runTurn(t.session, hangingFallback(fallbackLogs), t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(12_000);
    await turn;
    expect(t.sent).toEqual([
      { type: 'text', token: FILLER, last: false },
      { type: 'text', token: STILL_WORKING, last: false },
      { type: 'text', token: PROVIDER_FAILED, last: false },
      { type: 'text', token: '', last: true },
    ]);
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toMatchObject({ provider: 'gemini', error: 'gemini gave no first event within 8000 ms', interrupted: false });
    expect(fallbackLogs).toContainEqual({ event: 'llm_secondary_timeout', provider: 'gemini', ms: 8000 });
  });

  it('staysSilentWhenTheCallerInterruptsDuringTheBackupWait', async () => {
    vi.useFakeTimers();
    const t = setup();
    const fallbackLogs: unknown[] = [];
    const turn = runTurn(t.session, hangingFallback(fallbackLogs), t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(5000);
    t.session.abort();
    await vi.advanceTimersByTimeAsync(20_000);
    await turn;
    expect(t.text()).toBe(`${FILLER}${STILL_WORKING}`);
    expect(t.text()).not.toContain(PROVIDER_FAILED);
    expect(t.logs[0]).toMatchObject({ interrupted: true });
    expect(t.logs[0]).not.toHaveProperty('error');
    expect(fallbackLogs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
  });
});

describe('spacing between spoken parts', () => {
  it('putsASpaceBetweenTextBeforeAndAfterATool', async () => {
    const t = setup();
    const provider = new ReplayProvider([
      [{ type: 'text', delta: 'I will check now.' }, { type: 'tool_calls', calls: [{ id: 'c1', name: 'nope', args: {} }] }, done],
      [{ type: 'text', delta: 'The ' }, { type: 'text', delta: 'Corolla is free.' }, done],
    ]);
    await runTurn(t.session, provider, t.tools, t.send, t.opts);
    expect(t.text()).toBe('I will check now. The Corolla is free.');
  });
});

describe('words after let me check', () => {
  const parts = (...deltas: string[]) => deltas.map((delta) => ({ type: 'text' as const, delta }));

  it('areNotSpokenOrRememberedWhenAToolFollows', async () => {
    const t = setup();
    const first = [...parts('Let me ', 'check. Friday is', ' 25 December, 10:00 UTC.'), ...toolTurn()];
    await runTurn(t.session, new ReplayProvider([first, [...parts('Two cars are free.'), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('Let me check. Two cars are free.');
    expect(JSON.stringify(t.session.history)).not.toContain('UTC');
  });

  it('dropsWorkingNotesBeforeTheFirstSearchEvenWithoutLetMeCheck', async () => {
    const t = setup();
    const first = [...parts('Thursday is 24 December. Pickup 8 AM', ' is 08:00 UTC. The caller gave dates.'), ...toolTurn()];
    await runTurn(t.session, new ReplayProvider([first, [...parts('Two cars are free.'), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('Thursday is 24 December. Two cars are free.');
    expect(JSON.stringify(t.session.history)).not.toContain('UTC');
  });

  it.each([
    "They haven't given a pickup area, but the rules say to search with the dates provided. ",
    'They gave the dates but no area. ',
    'The rules say to search first. ',
    "Per the rules, I need the pickup area before searching, so I'll ask for it. ",
    'Actually, the search needs the area. ',
    'The user wants a Rio. ',
    'Per instructions, search tomorrow at ten AM with no area filter. ',
    'My instructions say to search straight away. ',
  ])('neverSaysItsOwnThinkingBeforeATool: %s', async (note) => {
    const t = setup();
    const first = [...parts(note, 'Let me check.'), ...toolTurn()];
    await runTurn(t.session, new ReplayProvider([first, [...parts('Two cars are free.'), done]]), t.tools, t.send, t.opts);
    expect(t.text().trim()).toBe('Let me check. Two cars are free.');
    expect(JSON.stringify(t.session.history)).not.toContain(note.trim());
  });

  it('asksForARepeatWhenOnlyAWorkingNoteIsLeft', async () => {
    const t = setup();
    const note = "The caller hasn't given a pickup area.";
    await runTurn(t.session, new ReplayProvider([[...parts(note), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('Could you say that again?');
    expect(JSON.stringify(t.session.history)).not.toContain(note);
  });

  it.each(["convert the caller's dates to ISO", 'run the search', 'convert 2026-12-25'])('dropsTheNoteAfterATool: %s', async (note) => {
    const t = setup();
    const reply = [...parts('I ', 'need to ', note, '. What time?'), done];
    await runTurn(t.session, new ReplayProvider([toolTurn(), reply]), t.tools, t.send, t.opts);
    expect(t.text().trim()).toBe('What time?');
    expect(JSON.stringify(t.session.history)).not.toContain(note);
  });

  it('dropsTheRulesItReadsOutAfterATool', async () => {
    const t = setup();
    const reply = [...parts('Per ', 'instructions, ', 'name one car. ', 'The Rio is free.'), done];
    await runTurn(t.session, new ReplayProvider([toolTurn(), reply]), t.tools, t.send, t.opts);
    expect(t.text().trim()).toBe('The Rio is free.');
  });

  it.each([
    ['confirm_with_owner', "They haven't given a date yet."],
    ['nothing', "They haven't given me a date yet."],
  ])('keepsTheOwnersSpokenAnswerAfter %s', async (name, sentence) => {
    const t = setup();
    const reply = sentence + ' Would you like another car?';
    const first = [{ type: 'tool_calls' as const, calls: [{ id: 'c1', name, args: {} }] }, done];
    await runTurn(t.session, new ReplayProvider([first, [...parts(reply), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe(reply);
  });

  it('dropsItsOwnThinkingLaterInTheCallToo', async () => {
    const t = setup();
    const replies = [
      toolTurn(),
      [
        ...parts('The cal', "ler didn't give a budget. They haven't given", ' an area. The Corolla ', 'is free. Let me check.'),
        ...toolTurn('c2'),
      ],
      [...parts('Two cars are free.'), done],
    ];
    await runTurn(t.session, new ReplayProvider(replies), t.tools, t.send, t.opts);
    expect(t.text().trim()).toBe('The Corolla is free. Let me check. Two cars are free.');
  });

  it.each([
    'They are both automatic. The owner said yes. ',
    'The owner confirmed it. They said it is free. ',
    'The Corolla is free. The total is ten cedis. ',
    'They',
  ])('stillSaysOrdinarySentencesAfterATool: %s', async (reply) => {
    const t = setup();
    await runTurn(t.session, new ReplayProvider([toolTurn(), [...parts(...reply.split(/(?<= )/)), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe(reply);
  });

  it('speaksEachWordAtOnceAfterATool', async () => {
    const t = setup();
    await runTurn(t.session, new ReplayProvider([toolTurn(), [...parts('Two ', 'cars ', 'are free.'), done]]), t.tools, t.send, t.opts);
    expect(t.sent.map((m) => m.token)).toEqual(['Two ', 'cars ', 'are free.', '']);
  });

  it('speaksAndRemembersPricesInFullWords', async () => {
    const t = setup();
    await runTurn(t.session, new ReplayProvider([[...parts('It is 1', '500 ced', 'is in total.'), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('It is one thousand five hundred cedis in total.');
    expect(t.session.history.at(-1)).toEqual({ role: 'assistant', content: 'It is one thousand five hundred cedis in total.' });
  });

  it('answersAQuestionAboutUtcInsteadOfGoingSilent', async () => {
    const t = setup();
    await runTurn(t.session, new ReplayProvider([[...parts('Ghana time ', 'is UTC.'), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('Ghana time is UTC.');
  });

  it.each([
    ['Yes. Ghana time is UTC.', 'Yes. Ghana time is UTC.'],
    ['It is the same as UTC. ', 'It is the same as UTC. '],
    ['Yes. Ghana time is UTC. Which days?', 'Yes. Ghana time is UTC. Which days?'],
    ['Yes. The caller wants 10:00Z. Which days?', 'Yes. Which days?'],
  ])('saysTheWholeAnswerWhenNoToolFollows: %s', async (reply, heard) => {
    const t = setup();
    await runTurn(t.session, new ReplayProvider([[...parts(reply), done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe(heard);
  });

  it('hidesPhoneNumbersAndKeysInTheErrorItLogs', async () => {
    const t = setup();
    const logged: { error?: string }[] = [];
    const error = Object.assign(new Error('Bad args +233200000001 or 0200000001, key sk-or-v1-abcdef123456'), { status: 400 });
    await runTurn(t.session, new SequenceProvider('groq', [[{ type: 'throw', error }]]), t.tools, t.send, {
      ...t.opts,
      log: (entry) => logged.push(entry),
    });
    expect(logged[0]?.error).toBe('Bad args +*********001 or *******001, key [hidden]');
  });

  it('areSpokenInFullWhenNoToolFollows', async () => {
    const t = setup();
    const reply = parts('Let me check that. ', 'You said zero two zero. ', 'Is that right?');
    await runTurn(t.session, new ReplayProvider([[...reply, done]]), t.tools, t.send, t.opts);
    expect(t.text()).toBe('Let me check that. You said zero two zero. Is that right?');
    expect(t.session.history.at(-1)).toMatchObject({ content: 'Let me check that. You said zero two zero. Is that right?' });
  });
});

describe('short connection drops', () => {
  const dropped = Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' });
  const drop: Step[] = [{ type: 'throw', error: dropped }];
  const reply: Step[] = [{ type: 'text', delta: 'Here is a Corolla.' }, done];

  it('retriesQuietlyAndThenAnswers', async () => {
    vi.useFakeTimers();
    const t = setup();
    const turn = runTurn(t.session, rounds(drop, drop, reply), t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(10_000);
    await turn;
    expect(t.text()).toContain('Here is a Corolla.');
    expect(t.text()).not.toContain('Sorry');
  });

  it('givesUpAfterThreeRetries', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(drop, drop, drop, drop, reply);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(20_000);
    await turn;
    expect(provider.calls).toBe(4);
    expect(t.text()).toContain(PROVIDER_FAILED);
  });

  it('doesNotRepeatWordsAlreadySpoken', async () => {
    const t = setup();
    const cut: Step[] = [
      { type: 'text', delta: 'One car. ' },
      { type: 'throw', error: dropped },
    ];
    await runTurn(t.session, rounds(cut, reply), t.tools, t.send, t.opts);
    expect(t.text()).toBe(`One car. ${PROVIDER_FAILED}`);
  });

  it('stopsRetryingWhenTheCallerInterrupts', async () => {
    vi.useFakeTimers();
    const t = setup();
    const provider = rounds(drop, reply);
    const turn = runTurn(t.session, provider, t.tools, t.send, t.opts);
    await vi.advanceTimersByTimeAsync(100);
    t.session.abort();
    await vi.advanceTimersByTimeAsync(5000);
    await turn;
    expect(provider.calls).toBe(1);
    expect(t.text()).toBe('');
  });
});
