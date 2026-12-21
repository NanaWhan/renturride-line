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
      const error = Object.assign(new Error('401'), { status: 401, error: { code: 'tool_use_failed' } });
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

    it('goesStraightToTheSecondaryAfterTwoFailuresInARow', async () => {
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

    it('resetsTheCountWhenThePrimaryAnswers', async () => {
      const { provider, primary } = paused([unavailable, ok, unavailable, ok]);
      for (let i = 0; i < 4; i++) await collect(run(provider));
      expect(primary.calls).toBe(4);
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

    it('timesOutOnlyTheFirstEventNotTheRestOfTheStream', async () => {
      const { provider, logs } = limited(rateLimited, [
        { type: 'text', delta: 'fast start' },
        { type: 'wait', ms: 300 },
        { type: 'text', delta: ' slow end' },
        done,
      ]);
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
