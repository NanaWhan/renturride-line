import { describe, expect, it } from 'vitest';
import { ReplayProvider } from '../../src/llm/replay.js';
import { collect, collectUntilError, done } from './fakes.js';

const signal = new AbortController().signal;

describe('ReplayProvider', () => {
  it('returnsScriptedTurnsInOrder', async () => {
    const provider = new ReplayProvider([
      [{ type: 'text', delta: 'one' }, done],
      [{ type: 'text', delta: 'two' }, done],
    ]);
    expect(await collect(provider.stream([], [], signal))).toEqual([{ type: 'text', delta: 'one' }, done]);
    expect(await collect(provider.stream([], [], signal))).toEqual([{ type: 'text', delta: 'two' }, done]);
  });

  it('throwsWhenScriptRunsOut', async () => {
    const provider = new ReplayProvider([[done]]);
    await collect(provider.stream([], [], signal));
    const { error } = await collectUntilError(provider.stream([], [], signal));
    expect(String(error)).toContain('ReplayProvider script exhausted after 1 turn');
  });
});
