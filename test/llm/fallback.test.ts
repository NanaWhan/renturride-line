import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackupTimeoutError, FallbackProvider } from '../../src/llm/fallback.js';
import { QuotaExhaustedError } from '../../src/llm/types.js';
import { ScriptedProvider, SequenceProvider, collect, collectUntilError, done, httpError, type Step } from './fakes.js';

function setup(
  primarySteps: Step[],
  secondarySteps: Step[] = [{ type: 'text', delta: 'from gemini' } as const, done],
  secondaryFirstEventTimeoutMs = 8000,
) {
  const primary = new ScriptedProvider('groq', primarySteps);
  const secondary = new ScriptedProvider('gemini', secondarySteps);
  const logs: unknown[] = [];
  const provider = new FallbackProvider(primary, secondary, {
    firstEventTimeoutMs: 40,
    secondaryFirstEventTimeoutMs,
    log: (entry) => logs.push(entry),
  });
  return { primary, secondary, logs, provider };
}

const run = (p: FallbackProvider) => p.stream([{ role: 'user', content: 'hi' }], [], new AbortController().signal);

describe('FallbackProvider', () => {
  it('fallsBackOn429', async () => {
    const { provider, secondary, logs } = setup([{ type: 'throw', error: httpError(429) }]);
    const events = await collect(run(provider));
    expect(events[0]).toEqual({ type: 'switched', to: 'gemini' });
    expect(events[1]).toEqual({ type: 'text', delta: 'from gemini' });
    expect(secondary.calls).toBe(1);
    expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'rate_limited' }]);
  });

  it('fallsBackOn5xx', async () => {
    const { provider, logs } = setup([{ type: 'throw', error: httpError(503) }]);
    const events = await collect(run(provider));
    expect(events[1]).toEqual({ type: 'text', delta: 'from gemini' });
    expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'server_error' }]);
  });

  it('fallsBackOnNetworkError', async () => {
    const { provider, logs } = setup([{ type: 'throw', error: new TypeError('fetch failed') }]);
    await collect(run(provider));
    expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'network' }]);
  });

  it('fallsBackOnSlowFirstToken', async () => {
    const { provider, primary, logs } = setup([{ type: 'wait', ms: 300 }, { type: 'text', delta: 'late groq' }, done]);
    const events = await collect(run(provider));
    expect(events.map((e) => (e.type === 'text' ? e.delta : e.type))).toEqual(['switched', 'from gemini', 'done']);
    expect(primary.lastSignal?.aborted).toBe(true);
    expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'timeout' }]);
  });

  it('usesPrimaryWhenHealthy', async () => {
    const { provider, secondary, logs } = setup([{ type: 'text', delta: 'from groq' }, done]);
    const events = await collect(run(provider));
    expect(events).toEqual([{ type: 'text', delta: 'from groq' }, done]);
    expect(secondary.calls).toBe(0);
    expect(logs).toEqual([]);
  });

  describe('when the primary fails after it started talking', () => {
    const geminiUnavailable = () =>
      new Error('got status: UNAVAILABLE. {"error":{"code":503,"message":"This model is currently experiencing high demand"}}');

    it('continuesOnTheSecondaryAfterAMidStreamServerError', async () => {
      const { provider, secondary, logs } = setup([
        { type: 'text', delta: 'Hel' },
        { type: 'throw', error: httpError(500) },
      ]);
      const events = await collect(run(provider));
      expect(events).toEqual([
        { type: 'text', delta: 'Hel' },
        { type: 'switched', to: 'gemini' },
        { type: 'text', delta: 'from gemini' },
        done,
      ]);
      expect(secondary.calls).toBe(1);
      expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'server_error', midStream: true }]);
    });

    it('tellsTheSecondaryWhatWasAlreadySaid', async () => {
      const { provider, secondary } = setup([
        { type: 'text', delta: 'The Corolla is ' },
        { type: 'text', delta: 'free' },
        { type: 'throw', error: httpError(503) },
      ]);
      await collect(run(provider));
      const sent = secondary.lastMessages ?? [];
      expect(sent.slice(0, 1)).toEqual([{ role: 'user', content: 'hi' }]);
      expect(sent[1]).toEqual({ role: 'assistant', content: 'The Corolla is free' });
      expect(sent[2]).toMatchObject({ role: 'user' });
      expect((sent[2] as { content: string }).content).toMatch(/cut off/i);
      expect(sent).toHaveLength(3);
    });

    it('fallsBackOnGeminisUnavailableErrorWithNoNumericStatus', async () => {
      const { provider, logs } = setup([
        { type: 'text', delta: 'Hel' },
        { type: 'throw', error: geminiUnavailable() },
      ]);
      const events = await collect(run(provider));
      expect(events.at(-2)).toEqual({ type: 'text', delta: 'from gemini' });
      expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'server_error', midStream: true }]);
    });

    it('stillThrowsOnAMidStreamBadRequest', async () => {
      const { provider, secondary } = setup([
        { type: 'text', delta: 'Hel' },
        { type: 'throw', error: httpError(400) },
      ]);
      const { events, error } = await collectUntilError(run(provider));
      expect(events).toEqual([{ type: 'text', delta: 'Hel' }]);
      expect(error).toMatchObject({ status: 400 });
      expect(secondary.calls).toBe(0);
    });

    it('stillThrowsOnAMidStreamBadOutput', async () => {
      const { provider, secondary } = setup([
        { type: 'text', delta: 'Hel' },
        { type: 'throw', error: new Error('Gemini returned a function call with no name') },
      ]);
      const { error } = await collectUntilError(run(provider));
      expect(error).toBeInstanceOf(Error);
      expect(secondary.calls).toBe(0);
    });

    it('doesNotFallBackWhenTheCallerAbortsMidStream', async () => {
      const controller = new AbortController();
      const abortError = new DOMException('caller spoke', 'AbortError');
      const { provider, secondary } = setup([
        { type: 'text', delta: 'Hel' },
        { type: 'throw', error: abortError },
      ]);
      const iterator = provider.stream([{ role: 'user', content: 'hi' }], [], controller.signal)[Symbol.asyncIterator]();
      await iterator.next();
      controller.abort(abortError);
      await expect(iterator.next()).rejects.toBeDefined();
      expect(secondary.calls).toBe(0);
    });
  });

  it('labelsGeminisUnavailableErrorAsAServerErrorBeforeTheFirstEvent', async () => {
    const { provider, logs } = setup([
      { type: 'throw', error: new Error('got status: UNAVAILABLE. {"error":{"code":503,"message":"busy"}}') },
    ]);
    await collect(run(provider));
    expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'server_error' }]);
  });

  it('doesNotFallBackOnBadRequest', async () => {
    const { provider, secondary } = setup([{ type: 'throw', error: httpError(400) }]);
    const { error } = await collectUntilError(run(provider));
    expect(error).toMatchObject({ status: 400 });
    expect(secondary.calls).toBe(0);
  });

  describe('recoverable model errors', () => {
    const openAiToolError = (shape: 'body' | 'code') =>
      Object.assign(new Error('400 Failed to call a function'), {
        status: 400,
        ...(shape === 'body'
          ? { error: { message: 'Failed to call a function', type: 'invalid_request_error', code: 'tool_use_failed' } }
          : { code: 'tool_use_failed' }),
      });

    it.each(['body', 'code'] as const)('fallsBackOnA400ToolUseFailed (code on the %s)', async (shape) => {
      const { provider, secondary, logs } = setup([{ type: 'throw', error: openAiToolError(shape) }]);
      const events = await collect(run(provider));
      expect(events[0]).toEqual({ type: 'switched', to: 'gemini' });
      expect(secondary.calls).toBe(1);
      expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'bad_tool_call' }]);
    });

    it('doesNotFallBackOnAnotherCodedBadRequest', async () => {
      const error = Object.assign(new Error('400 bad'), { status: 400, error: { code: 'invalid_api_key' } });
      const { provider, secondary } = setup([{ type: 'throw', error }]);
      const { error: thrown } = await collectUntilError(run(provider));
      expect(thrown).toBe(error);
      expect(secondary.calls).toBe(0);
    });

    it('doesNotFallBackOnAToolUseFailedCodeWithAnotherStatus', async () => {
      const error = Object.assign(new Error('404'), { status: 404, error: { code: 'tool_use_failed' } });
      const { provider, secondary } = setup([{ type: 'throw', error }]);
      await collectUntilError(run(provider));
      expect(secondary.calls).toBe(0);
    });

    it('fallsBackOnAToolArgumentParseErrorWithReasonBadOutput', async () => {
      const { provider, logs } = setup([
        { type: 'throw', error: new Error('Groq returned invalid arguments for tool search_cars: not JSON') },
      ]);
      const events = await collect(run(provider));
      expect(events[1]).toEqual({ type: 'text', delta: 'from gemini' });
      expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'bad_output' }]);
    });

    it('keepsReasonNetworkForConnectionErrors', async () => {
      const connection = Object.assign(new Error('Connection error.'), { name: 'APIConnectionError' });
      const timeout = Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' });
      const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      const wrapped = new Error('request failed', { cause: new TypeError('fetch failed') });
      for (const error of [connection, timeout, reset, wrapped]) {
        const { provider, logs } = setup([{ type: 'throw', error }]);
        await collect(run(provider));
        expect(logs).toEqual([{ event: 'llm_fallback', from: 'groq', to: 'gemini', reason: 'network' }]);
      }
    });

    it('stillDoesNotFallBackOnAnAbort', async () => {
      const { provider, secondary } = setup([{ type: 'throw', error: Object.assign(new Error('aborted'), { name: 'AbortError' }) }]);
      await collectUntilError(run(provider));
      expect(secondary.calls).toBe(0);
    });
  });

  describe('pausing a struggling primary', () => {
    const ok: Step[] = [{ type: 'text', delta: 'from groq' }, done];
    const slow: Step[] = [{ type: 'wait', ms: 300 }, ...ok];
    const unavailable: Step[] = [{ type: 'throw', error: httpError(503) }];
    const badOutput: Step[] = [{ type: 'throw', error: new Error('unparseable reply') }];

    function paused(perCall: Step[][], secondaryPerCall: Step[][] = [[{ type: 'text', delta: 'from gemini' }, done]], start = 1_000_000) {
      let clock = start;
      const primary = new SequenceProvider('groq', perCall);
      const secondary = new SequenceProvider('gemini', secondaryPerCall);
      const logs: unknown[] = [];
      const provider = new FallbackProvider(primary, secondary, {
        firstEventTimeoutMs: 40,
        now: () => clock,
        log: (entry) => logs.push(entry),
      });
      const advance = (ms: number) => {
        clock += ms;
      };
      return { primary, secondary, logs, provider, advance };
    }

    const texts = (events: { type: string; delta?: string }[]) => events.map((e) => (e.type === 'text' ? e.delta : e.type));

    it('goesStraightToTheSecondaryAfterTwoFailures', async () => {
      const { provider, primary, secondary, logs } = paused([slow, unavailable, ok]);
      await collect(run(provider));
      await collect(run(provider));
      const third = await collect(run(provider));
      expect(primary.calls).toBe(2);
      expect(secondary.calls).toBe(3);
      expect(texts(third)).toEqual(['switched', 'from gemini', 'done']);
      expect(logs).toContainEqual({ event: 'llm_primary_paused', provider: 'groq', ms: 300_000, reason: 'server_error' });
    });

    it('logsThePauseOnceNotOnEveryTurn', async () => {
      const { provider, logs } = paused([unavailable]);
      for (let i = 0; i < 4; i++) await collect(run(provider));
      expect(logs.filter((l) => (l as { event: string }).event === 'llm_primary_paused')).toHaveLength(1);
    });

    it('keepsUsingThePrimaryAfterASingleFailure', async () => {
      const { provider, primary } = paused([unavailable, ok, ok]);
      await collect(run(provider));
      const second = await collect(run(provider));
      expect(primary.calls).toBe(2);
      expect(texts(second)).toEqual(['from groq', 'done']);
    });

    it('pausesWhenThePrimaryAnswersBetweenTwoFailures', async () => {
      const { provider, primary, logs, advance } = paused([slow, ok, slow, ok]);
      await collect(run(provider));
      advance(15_000);
      await collect(run(provider));
      advance(13_000);
      await collect(run(provider));
      const fourth = await collect(run(provider));
      expect(primary.calls).toBe(3);
      expect(texts(fourth)).toEqual(['switched', 'from gemini', 'done']);
      expect(logs).toContainEqual({ event: 'llm_primary_paused', provider: 'groq', ms: 300_000, reason: 'timeout' });
    });

    it('pausesWhenTheSecondFailureComesJustInsideTwoMinutes', async () => {
      const { provider, primary, advance } = paused([unavailable, unavailable, ok]);
      await collect(run(provider));
      advance(119_999);
      await collect(run(provider));
      await collect(run(provider));
      expect(primary.calls).toBe(2);
    });

    it('doesNotPauseWhenTheFailuresAreTwoMinutesApart', async () => {
      const { provider, primary, logs, advance } = paused([unavailable, unavailable, ok]);
      await collect(run(provider));
      advance(120_000);
      await collect(run(provider));
      await collect(run(provider));
      expect(primary.calls).toBe(3);
      expect(logs.some((l) => (l as { event: string }).event === 'llm_primary_paused')).toBe(false);
    });

    it('doesNotCountBadOutputAsStruggling', async () => {
      const { provider, primary } = paused([badOutput, badOutput, ok]);
      for (let i = 0; i < 3; i++) await collect(run(provider));
      expect(primary.calls).toBe(3);
    });

    it('triesThePrimaryAgainAfterFiveMinutes', async () => {
      const { provider, primary, advance } = paused([unavailable, unavailable, ok]);
      await collect(run(provider));
      await collect(run(provider));
      advance(299_999);
      await collect(run(provider));
      expect(primary.calls).toBe(2);
      advance(1);
      const back = await collect(run(provider));
      expect(primary.calls).toBe(3);
      expect(texts(back)).toEqual(['from groq', 'done']);
    });

    it('triesThePrimaryWhenTheSecondaryIsRateLimitedDuringThePause', async () => {
      const fromGemini: Step[] = [{ type: 'text', delta: 'from gemini' }, done];
      const { provider, primary, logs } = paused(
        [unavailable, unavailable, ok],
        [fromGemini, fromGemini, [{ type: 'throw', error: httpError(429) }]],
      );
      await collect(run(provider));
      await collect(run(provider));
      const third = await collectUntilError(run(provider));
      expect(third.error).toBeUndefined();
      expect(texts(third.events)).toEqual(['switched', 'switched', 'from groq', 'done']);
      expect(primary.calls).toBe(3);
      expect(logs).toContainEqual({ event: 'llm_fallback', from: 'gemini', to: 'groq', reason: 'rate_limited', paused: true });
    });

    it('endsThePauseWhenTheSecondaryFailsDuringIt', async () => {
      const fromGemini: Step[] = [{ type: 'text', delta: 'from gemini' }, done];
      const { provider, primary } = paused(
        [unavailable, unavailable, ok],
        [fromGemini, fromGemini, [{ type: 'throw', error: httpError(503) }], fromGemini],
      );
      for (let i = 0; i < 4; i++) await collect(run(provider));
      expect(primary.calls).toBe(4);
    });

    it('doesNotRetryThePrimaryWhenTheSecondaryFailsAfterItStartedTalking', async () => {
      const fromGemini: Step[] = [{ type: 'text', delta: 'from gemini' }, done];
      const { provider, primary } = paused(
        [unavailable, unavailable, ok],
        [
          fromGemini,
          fromGemini,
          [
            { type: 'text', delta: 'half' },
            { type: 'throw', error: httpError(503) },
          ],
        ],
      );
      await collect(run(provider));
      await collect(run(provider));
      const third = await collectUntilError(run(provider));
      expect(third.error).toBeDefined();
      expect(primary.calls).toBe(2);
    });

    it('pausesAgainOnlyAfterTwoMoreFailures', async () => {
      const { provider, primary, advance } = paused([unavailable, unavailable, unavailable, ok]);
      await collect(run(provider));
      await collect(run(provider));
      advance(300_000);
      await collect(run(provider));
      await collect(run(provider));
      expect(primary.calls).toBe(4);
    });
  });

  it('throwsQuotaExhaustedWhenBothLimited', async () => {
    const { provider } = setup([{ type: 'throw', error: httpError(429) }], [{ type: 'throw', error: httpError(429) }]);
    const { error } = await collectUntilError(run(provider));
    expect(error).toBeInstanceOf(QuotaExhaustedError);
  });

  it('surfacesSecondaryErrorWhenItIsNotQuota', async () => {
    const { provider } = setup([{ type: 'throw', error: httpError(429) }], [{ type: 'throw', error: httpError(500) }]);
    const { error } = await collectUntilError(run(provider));
    expect(error).not.toBeInstanceOf(QuotaExhaustedError);
    expect(error).toMatchObject({ status: 500 });
  });

  it('doesNotFallBackWhenCallerAborted', async () => {
    const { provider, secondary } = setup([{ type: 'wait', ms: 300 }, done]);
    const controller = new AbortController();
    const iterable = provider.stream([{ role: 'user', content: 'hi' }], [], controller.signal);
    controller.abort();
    const { error } = await collectUntilError(iterable);
    expect(error).toBeDefined();
    expect(secondary.calls).toBe(0);
  });

  describe('racing a slow primary against the backup', () => {
    afterEach(() => vi.useRealTimers());

    const texts = (events: { type: string; delta?: string }[]) => events.map((e) => (e.type === 'text' ? e.delta : e.type));
    const after = (ms: number, delta: string): Step[] => [{ type: 'wait', ms }, { type: 'text', delta }, done];

    async function race(primarySteps: Step[], secondarySteps: Step[], ms = 20_000) {
      vi.useFakeTimers();
      const primary = new ScriptedProvider('gemini', primarySteps);
      const secondary = new ScriptedProvider('groq', secondarySteps);
      const logs: Record<string, unknown>[] = [];
      const provider = new FallbackProvider(primary, secondary, { log: (entry) => logs.push(entry) });
      const result = collectUntilError(run(provider));
      await vi.advanceTimersByTimeAsync(ms);
      return { primary, secondary, logs, ...(await result) };
    }

    it('startsTheBackupAfterTwoSecondsByDefault', async () => {
      vi.useFakeTimers();
      const secondary = new ScriptedProvider('groq', after(0, 'from groq'));
      const provider = new FallbackProvider(new ScriptedProvider('gemini', after(9000, 'late')), secondary, { log: () => undefined });
      const result = collectUntilError(run(provider));
      await vi.advanceTimersByTimeAsync(1999);
      expect(secondary.calls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(secondary.calls).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(texts((await result).events)).toEqual(['switched', 'from groq', 'done']);
    });

    it('keepsThePrimaryWhenItAnswersBeforeTheBackup', async () => {
      const r = await race(after(2500, 'from gemini'), after(3000, 'from groq'));
      expect(texts(r.events)).toEqual(['from gemini', 'done']);
      expect(r.secondary.lastSignal?.aborted).toBe(true);
      expect(r.logs).toEqual([]);
    });

    it('stopsThePrimaryWhenTheBackupAnswersFirst', async () => {
      const r = await race(after(9000, 'from gemini'), after(500, 'from groq'));
      expect(texts(r.events)).toEqual(['switched', 'from groq', 'done']);
      expect(r.primary.lastSignal?.aborted).toBe(true);
      expect(r.logs).toEqual([{ event: 'llm_fallback', from: 'gemini', to: 'groq', reason: 'timeout' }]);
    });

    it('waitsForTheSlowPrimaryWhenTheBackupIsRateLimited', async () => {
      const r = await race(after(6000, 'from gemini'), [{ type: 'throw', error: httpError(429) }]);
      expect(r.error).toBeUndefined();
      expect(texts(r.events)).toEqual(['from gemini', 'done']);
      expect(r.logs).toEqual([{ event: 'llm_backup_failed', provider: 'groq', reason: 'rate_limited' }]);
    });

    it('waitsForTheBackupWhenTheSlowPrimaryFails', async () => {
      const r = await race(
        [
          { type: 'wait', ms: 3000 },
          { type: 'throw', error: httpError(503) },
        ],
        after(4000, 'from groq'),
      );
      expect(texts(r.events)).toEqual(['switched', 'from groq', 'done']);
      expect(r.logs).toEqual([{ event: 'llm_fallback', from: 'gemini', to: 'groq', reason: 'server_error' }]);
    });

    it('throwsTheBadRequestOfASlowPrimaryAndStopsTheBackup', async () => {
      const r = await race(
        [
          { type: 'wait', ms: 3000 },
          { type: 'throw', error: httpError(400) },
        ],
        after(4000, 'from groq'),
      );
      expect(r.error).toMatchObject({ status: 400 });
      expect(r.secondary.lastSignal?.aborted).toBe(true);
    });

    it('throwsQuotaExhaustedWhenBothAreRateLimitedInTheRace', async () => {
      const r = await race(
        [
          { type: 'wait', ms: 3000 },
          { type: 'throw', error: httpError(429) },
        ],
        [{ type: 'throw', error: httpError(429) }],
      );
      expect(r.error).toBeInstanceOf(QuotaExhaustedError);
    });

    it('givesUpWhenNeitherAnswersWithinTenSeconds', async () => {
      const r = await race(after(60_000, 'x'), after(60_000, 'y'), 10_000);
      expect(r.error).toBeInstanceOf(BackupTimeoutError);
      expect(r.primary.lastSignal?.aborted).toBe(true);
      expect(r.secondary.lastSignal?.aborted).toBe(true);
    });

    it('givesUpAtTenSecondsWhenTheBackupFailedAndThePrimaryHangs', async () => {
      const r = await race(after(60_000, 'x'), [{ type: 'throw', error: httpError(429) }], 10_000);
      expect(r.error).toBeInstanceOf(BackupTimeoutError);
    });

    it('stopsBothWhenTheCallerInterruptsTheRace', async () => {
      vi.useFakeTimers();
      const primary = new ScriptedProvider('gemini', after(60_000, 'x'));
      const secondary = new ScriptedProvider('groq', after(60_000, 'y'));
      const provider = new FallbackProvider(primary, secondary, { log: () => undefined });
      const controller = new AbortController();
      const result = collectUntilError(provider.stream([{ role: 'user', content: 'hi' }], [], controller.signal));
      await vi.advanceTimersByTimeAsync(3000);
      controller.abort();
      const { events, error } = await result;
      expect(events).toEqual([]);
      expect(error).toBeDefined();
      expect(primary.lastSignal?.aborted).toBe(true);
      expect(secondary.lastSignal?.aborted).toBe(true);
    });

    const stalls = (ms: number, start = 'The Corolla'): Step[] => [
      { type: 'text', delta: start },
      { type: 'wait', ms },
      { type: 'text', delta: ' is free.' },
      done,
    ];

    it('continuesOnTheBackupWhenThePrimaryStallsMidSentence', async () => {
      const r = await race(stalls(9000), after(300, ' is free'));
      expect(texts(r.events)).toEqual(['The Corolla', 'switched', ' is free', 'done']);
      expect(r.secondary.lastMessages?.[1]).toEqual({ role: 'assistant', content: 'The Corolla' });
      expect(r.primary.lastSignal?.aborted).toBe(true);
      expect(r.logs).toEqual([{ event: 'llm_fallback', from: 'gemini', to: 'groq', reason: 'timeout', midStream: true }]);
    });

    it('keepsAStalledPrimaryWhenItResumesBeforeTheBackupSpeaks', async () => {
      const r = await race(stalls(2500), after(3000, 'from groq'));
      expect(texts(r.events)).toEqual(['The Corolla', ' is free.', 'done']);
      expect(r.secondary.lastSignal?.aborted).toBe(true);
    });

    it('waitsForAStalledPrimaryWhenTheBackupIsRateLimited', async () => {
      const r = await race(stalls(5000), [{ type: 'throw', error: httpError(429) }]);
      expect(r.error).toBeUndefined();
      expect(texts(r.events)).toEqual(['The Corolla', ' is free.', 'done']);
    });

    it('doesNotCallTheBackupWhenThePauseComesAfterAFullSentence', async () => {
      const r = await race(stalls(4000, 'It is free.'), after(0, 'from groq'));
      expect(r.secondary.calls).toBe(0);
      expect(texts(r.events)).toEqual(['It is free.', ' is free.', 'done']);
    });

    it('doesNotRepeatThePriceWhenTheBackupFailsAfterStartingIt', async () => {
      const r = await race(stalls(9000, 'The rate is '), [
        { type: 'text', delta: '450' },
        { type: 'throw', error: httpError(502) },
      ]);
      expect(texts(r.events)).toEqual(['The rate is ', 'switched', '450']);
      expect(r.error).toMatchObject({ status: 502 });
      expect(r.secondary.calls).toBe(1);
    });

    it('waitsForTheSlowPrimaryWhenTheBackupAnswersWithNothing', async () => {
      const r = await race(after(2500, 'Real answer.'), [done]);
      expect(r.error).toBeUndefined();
      expect(texts(r.events)).toEqual(['Real answer.', 'done']);
    });

    it('asksTheBackupWhenThePrimaryAnswersWithNothing', async () => {
      const r = await race([{ type: 'text', delta: ' ' }, done], after(0, 'from groq'));
      expect(texts(r.events)).toEqual(['switched', 'from groq', 'done']);
    });

    it('failsInsteadOfStayingSilentWhenBothAnswerWithNothing', async () => {
      const r = await race([done], [done]);
      expect(String(r.error)).toContain('groq answered with nothing');
    });

    it.each(['primary', 'backup'])('stopsTheLosingModelAtOnceNotWhenTheReplyEnds: %s wins', async (winner) => {
      vi.useFakeTimers();
      const slowEnd: Step[] = [{ type: 'text', delta: 'Winner.' }, { type: 'wait', ms: 3000 }, done];
      const primary = new ScriptedProvider('gemini', [{ type: 'wait', ms: winner === 'primary' ? 2500 : 9000 }, ...slowEnd]);
      const secondary = new ScriptedProvider('groq', [{ type: 'wait', ms: winner === 'primary' ? 5000 : 500 }, ...slowEnd]);
      const provider = new FallbackProvider(primary, secondary, { log: () => undefined });
      let ended = false;
      const result = collect(run(provider)).then(() => (ended = true));
      await vi.advanceTimersByTimeAsync(3000);
      expect(ended).toBe(false);
      expect(primary.lastSignal?.aborted).toBe(winner === 'backup');
      expect(secondary.lastSignal?.aborted).toBe(winner === 'primary');
      await vi.advanceTimersByTimeAsync(5000);
      await result;
    });

    it('asksTheBackupWhenThePrimaryStallsAfterAFullSentence', async () => {
      const r = await race(stalls(60_000, 'Let me check. '), after(300, 'One car is free.'));
      expect(r.error).toBeUndefined();
      expect(texts(r.events)).toEqual(['Let me check. ', 'switched', 'One car is free.', 'done']);
      expect(r.primary.lastSignal?.aborted).toBe(true);
    });

    it('leavesNoAbortListenerBehindWhenTheBackupTakesOver', async () => {
      vi.useFakeTimers();
      const { signal } = new AbortController();
      const added = vi.spyOn(signal, 'addEventListener');
      const removed = vi.spyOn(signal, 'removeEventListener');
      const lead = new ScriptedProvider('gemini', [{ type: 'text', delta: 'The Corolla' }, { type: 'wait', ms: 9000 }, done]);
      const backup = new ScriptedProvider('groq', [{ type: 'text', delta: ' is free.' }, done]);
      const provider = new FallbackProvider(lead, backup, { log: () => undefined });
      const result = collect(provider.stream([{ role: 'user', content: 'hi' }], [], signal));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(texts(await result)).toEqual(['The Corolla', 'switched', ' is free.', 'done']);
      expect(added).toHaveBeenCalled();
      expect(removed).toHaveBeenCalledTimes(added.mock.calls.length);
    });

    it('givesUpWhenTheBackupStallsAfterItTookOver', async () => {
      const r = await race([{ type: 'throw', error: httpError(503) }], stalls(60_000), 14_000);
      expect(r.error).toBeInstanceOf(BackupTimeoutError);
      expect(r.secondary.lastSignal?.aborted).toBe(true);
    });

    it('keepsTheRunningBackupWhenThePrimaryDiesDuringTheRace', async () => {
      const r = await race(
        [
          { type: 'text', delta: 'The Corolla' },
          { type: 'wait', ms: 2900 },
          { type: 'throw', error: httpError(502) },
        ],
        after(1500, ' is free.'),
      );
      expect(texts(r.events)).toEqual(['The Corolla', 'switched', ' is free.', 'done']);
      expect(r.secondary.calls).toBe(1);
    });

    it('givesUpOnAStalledPrimaryWhenNeitherSpeaksAgain', async () => {
      const r = await race(stalls(60_000), after(60_000, 'y'), 10_000);
      expect(r.error).toBeInstanceOf(BackupTimeoutError);
    });

    it('racesThePrimaryAgainstASlowBackupDuringAPauseAndEndsThePause', async () => {
      vi.useFakeTimers();
      const bad: Step[] = [{ type: 'throw', error: httpError(503) }];
      const quick: Step[] = [{ type: 'text', delta: 'from groq' }, done];
      const primary = new SequenceProvider('gemini', [bad, bad, [{ type: 'text', delta: 'from gemini' }, done]]);
      const secondary = new SequenceProvider('groq', [quick, quick, after(7000, 'slow groq')]);
      const provider = new FallbackProvider(primary, secondary, { log: () => undefined });
      await collect(run(provider));
      await collect(run(provider));
      const third = collect(run(provider));
      await vi.advanceTimersByTimeAsync(2000);
      expect(texts(await third)).toEqual(['switched', 'switched', 'from gemini', 'done']);
      expect(texts(await collect(run(provider)))).toEqual(['from gemini', 'done']);
    });
  });

  describe('backup time limit', () => {
    afterEach(() => vi.useRealTimers());

    const limited = (primary: Step[], secondary: Step[], ms = 100) => setup(primary, secondary, ms);
    const rateLimited = [{ type: 'throw', error: httpError(429) }] satisfies Step[];

    it('throwsBackupTimeoutWhenSecondaryNeverYields', async () => {
      vi.useFakeTimers();
      const { provider, secondary, logs } = limited(rateLimited, [{ type: 'wait', ms: 60_000 }, done]);
      const result = collectUntilError(run(provider));
      await vi.advanceTimersByTimeAsync(100);
      const { events, error } = await result;
      expect(events).toEqual([{ type: 'switched', to: 'gemini' }]);
      expect(error).toBeInstanceOf(BackupTimeoutError);
      expect((error as Error).name).toBe('BackupTimeoutError');
      expect((error as Error).message).toBe('gemini gave no first event within 100 ms');
      expect(secondary.lastSignal?.aborted).toBe(true);
      expect(logs.filter((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toEqual([
        { event: 'llm_secondary_timeout', provider: 'gemini', ms: 100 },
      ]);
    });

    it('doesNotTimeOutBeforeTheLimit', async () => {
      vi.useFakeTimers();
      const { provider, logs } = setup(rateLimited, [{ type: 'wait', ms: 7000 }, { type: 'text', delta: 'slow gemini' }, done]);
      const result = collectUntilError(run(provider));
      await vi.advanceTimersByTimeAsync(40 + 8000);
      const { events, error } = await result;
      expect(error).toBeUndefined();
      expect(events.map((e) => (e.type === 'text' ? e.delta : e.type))).toEqual(['switched', 'slow gemini', 'done']);
      expect(logs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
    });

    it('limitsEachPauseNotTheWholeReply', async () => {
      const steady: Step[] = [
        { type: 'text', delta: 'fast start' },
        { type: 'wait', ms: 180 },
        { type: 'text', delta: ' slow end' },
        { type: 'wait', ms: 180 },
        done,
      ];
      const { provider, logs } = limited(rateLimited, steady, 300);
      const { events, error } = await collectUntilError(run(provider));
      expect(error).toBeUndefined();
      expect(events.map((e) => (e.type === 'text' ? e.delta : e.type))).toEqual(['switched', 'fast start', ' slow end', 'done']);
      expect(logs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
    });

    it('usesEightSecondsByDefault', async () => {
      vi.useFakeTimers();
      const primary = new ScriptedProvider('groq', rateLimited);
      const secondary = new ScriptedProvider('gemini', [{ type: 'wait', ms: 60_000 }, done]);
      const logs: unknown[] = [];
      const provider = new FallbackProvider(primary, secondary, { log: (entry) => logs.push(entry) });
      const result = collectUntilError(run(provider));
      await vi.advanceTimersByTimeAsync(7999);
      expect(logs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const { error } = await result;
      expect(error).toBeInstanceOf(BackupTimeoutError);
      expect(logs).toContainEqual({ event: 'llm_secondary_timeout', provider: 'gemini', ms: 8000 });
    });

    it('passesThroughSecondaryServerErrorBeforeTheLimit', async () => {
      const { provider, logs } = limited(rateLimited, [{ type: 'throw', error: httpError(503) }]);
      const { error } = await collectUntilError(run(provider));
      expect(error).not.toBeInstanceOf(BackupTimeoutError);
      expect(error).toMatchObject({ status: 503 });
      expect(logs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
    });

    it('stillThrowsQuotaExhaustedWhenSecondaryIsRateLimitedToo', async () => {
      const { provider, logs } = limited(rateLimited, [{ type: 'throw', error: httpError(429) }]);
      const { error } = await collectUntilError(run(provider));
      expect(error).toBeInstanceOf(QuotaExhaustedError);
      expect(logs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
    });

    it('rethrowsTheAbortWithoutTimeoutLogWhenCallerAbortsDuringBackup', async () => {
      vi.useFakeTimers();
      const { provider, secondary, logs } = setup(rateLimited, [{ type: 'wait', ms: 60_000 }, done]);
      const controller = new AbortController();
      const result = collectUntilError(provider.stream([{ role: 'user', content: 'hi' }], [], controller.signal));
      await vi.advanceTimersByTimeAsync(40);
      expect(secondary.calls).toBe(1);
      const before = vi.getTimerCount();
      controller.abort();
      const { error } = await result;
      expect(error).toBeDefined();
      expect(error).not.toBeInstanceOf(BackupTimeoutError);
      expect(secondary.lastSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(before - 1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(logs.some((l) => (l as { event: string }).event === 'llm_secondary_timeout')).toBe(false);
    });
  });
});
