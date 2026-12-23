import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { providerFor, withFreeBackups } from '../../src/llm/provider.js';
import type { StreamEvent } from '../../src/llm/types.js';
import { testEnv } from '../helpers.js';
import { ScriptedProvider, SequenceProvider, collect, collectUntilError, done, httpError, type Step } from './fakes.js';

const says = (delta: string): Step[] => [{ type: 'text', delta }, done];
const fails = (status: number): Step[] => [{ type: 'throw', error: httpError(status) }];
const run = (p: { stream: ScriptedProvider['stream'] }) => p.stream([{ role: 'user', content: 'hi' }], [], new AbortController().signal);
const texts = (events: StreamEvent[]) => events.map((e) => (e.type === 'text' ? e.delta : e.type === 'switched' ? `>${e.to}` : e.type));

describe('providerFor', () => {
  it('startsWithOpenRouterWhenItsKeyIsSet', () => {
    expect(providerFor(loadConfig({ ...testEnv, OPENROUTER_API_KEY: 'k' })).name).toBe('openrouter');
  });

  it('staysOnTheFreeModelsWithoutAKeyOrWithABlankOne', () => {
    expect(providerFor(loadConfig(testEnv)).name).toBe('gemini');
    expect(providerFor(loadConfig({ ...testEnv, OPENROUTER_API_KEY: ' ' })).name).toBe('gemini');
  });

  it('usesHaikuByDefault', () => {
    expect(loadConfig(testEnv).OPENROUTER_MODEL).toBe('anthropic/claude-haiku-5.5');
    expect(loadConfig({ ...testEnv, OPENROUTER_MODEL: '' }).OPENROUTER_MODEL).toBe('anthropic/claude-haiku-5.5');
  });
});

describe('withFreeBackups', () => {
  function chain(paid: Step[][], gemini: Step[], groq: Step[]) {
    const logs: Record<string, unknown>[] = [];
    const p = new SequenceProvider('openrouter', paid);
    const g = new ScriptedProvider('gemini', gemini);
    const q = new ScriptedProvider('groq', groq);
    return { p, g, q, logs, provider: withFreeBackups(p, g, q, (e) => logs.push(e)) };
  }

  it('usesOnlyThePaidModelWhenItAnswers', async () => {
    const c = chain([says('from haiku')], says('from gemini'), says('from groq'));
    expect(texts(await collect(run(c.provider)))).toEqual(['from haiku', 'done']);
    expect(c.g.calls + c.q.calls).toBe(0);
  });

  it.each([401, 402, 403])('movesToTheFreeModelsWhenTheAccountIsRefused (%i)', async (status) => {
    const c = chain([fails(status)], says('from gemini'), says('from groq'));
    expect(texts(await collect(run(c.provider)))).toEqual(['>gemini', 'from gemini', 'done']);
    expect(c.logs[0]).toMatchObject({ from: 'openrouter', to: 'gemini', reason: 'account' });
  });

  it('movesToTheFreeModelsWhenTheReplyWasBlocked', async () => {
    const c = chain([[{ type: 'throw', error: new Error('OpenRouter blocked the reply') }]], says('from gemini'), says('from groq'));
    expect(texts(await collect(run(c.provider)))).toEqual(['>gemini', 'from gemini', 'done']);
  });

  it('reachesGroqWhenThePaidModelAndGeminiFail', async () => {
    const c = chain([fails(402)], fails(503), says('from groq'));
    expect(texts(await collect(run(c.provider)))).toEqual(['>gemini', '>groq', 'from groq', 'done']);
  });

  it('stopsAskingThePaidModelForAMinuteAfterThreeRefusals', async () => {
    const c = chain([fails(402)], says('from gemini'), says('from groq'));
    for (let i = 0; i < 5; i++) await collect(run(c.provider));
    expect(c.p.calls).toBe(3);
    expect(c.logs).toContainEqual({ event: 'llm_primary_paused', provider: 'openrouter', ms: 60_000, reason: 'account' });
  });

  it('goesBackToThePaidModelWhenBothFreeModelsAreRateLimitedDuringAPause', async () => {
    const c = chain([fails(503), fails(503), fails(503), says('from haiku')], fails(429), fails(429));
    for (let i = 0; i < 3; i++) await collectUntilError(run(c.provider));
    const last = await collectUntilError(run(c.provider));
    expect(last.error).toBeUndefined();
    expect(texts(last.events).slice(-2)).toEqual(['from haiku', 'done']);
  });

  it('doesNotCountAnInnerSwitchAsAnAnswerInTheRace', async () => {
    const c = chain([[{ type: 'wait', ms: 2300 }, ...says('from haiku')]], fails(503), [{ type: 'wait', ms: 1500 }, ...says('slow groq')]);
    expect(texts(await collect(run(c.provider)))).toEqual(['from haiku', 'done']);
    expect(c.g.calls).toBe(1);
    expect(c.q.calls).toBe(1);
  });
});
