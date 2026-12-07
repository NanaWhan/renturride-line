import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { logTurn } from '../src/metrics.js';

describe('logTurn', () => {
  it('appendsOneJsonLinePerTurnToADatedFile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'turns-'));
    const at = new Date('2026-12-07T10:00:00Z');
    const entry = {
      callSid: 'CA1',
      role: 'renter' as const,
      turn: 1,
      provider: 'groq',
      msToFirstToken: 420,
      inputTokens: 10,
      outputTokens: 5,
      toolRounds: 0,
      interrupted: false,
    };
    await logTurn(entry, { dir, now: at });
    await logTurn({ ...entry, turn: 2 }, { dir, now: at });
    const lines = (await readFile(join(dir, 'turns-2026-12-07.jsonl'), 'utf8')).trim().split('\n');
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { at: '2026-12-07T10:00:00.000Z', ...entry },
      { at: '2026-12-07T10:00:00.000Z', ...entry, turn: 2 },
    ]);
  });
});
