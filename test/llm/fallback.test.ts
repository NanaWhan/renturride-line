import { describe, expect, it } from 'vitest';
import { FallbackProvider } from '../../src/llm/fallback.js';
import { QuotaExhaustedError } from '../../src/llm/types.js';
import { ScriptedProvider, collect, collectUntilError, done, httpError, type Step } from './fakes.js';

function setup(primarySteps: Step[], secondarySteps: Step[] = [
  { type: 'text', delta: 'from gemini' } as const,
  done,
]) {
  const primary = new ScriptedProvider('groq', primarySteps);
  const secondary = new ScriptedProvider('gemini', secondarySteps);
  const logs: unknown[] = [];
  const provider = new FallbackProvider(primary, secondary, {
    firstEventTimeoutMs: 40,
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

  it('doesNotSwitchAfterTextStarted', async () => {
    const { provider, secondary } = setup([{ type: 'text', delta: 'Hel' }, { type: 'throw', error: httpError(500) }]);
    const { events, error } = await collectUntilError(run(provider));
    expect(events).toEqual([{ type: 'text', delta: 'Hel' }]);
    expect(error).toMatchObject({ status: 500 });
    expect(secondary.calls).toBe(0);
  });

  it('doesNotFallBackOnBadRequest', async () => {
    const { provider, secondary } = setup([{ type: 'throw', error: httpError(400) }]);
    const { error } = await collectUntilError(run(provider));
    expect(error).toMatchObject({ status: 400 });
    expect(secondary.calls).toBe(0);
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
});
