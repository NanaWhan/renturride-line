import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CallRole } from './agent/session.js';

export interface TurnLog {
  callSid: string;
  role: CallRole;
  turn: number;
  provider: string;
  msToFirstToken: number | null;
  inputTokens: number;
  outputTokens: number;
  toolRounds: number;
  interrupted: boolean;
  error?: string;
}

export async function logTurn(entry: TurnLog, options: { dir?: string; now?: Date } = {}): Promise<void> {
  const dir = options.dir ?? 'logs';
  const now = options.now ?? new Date();
  await mkdir(dir, { recursive: true });
  const file = join(dir, `turns-${now.toISOString().slice(0, 10)}.jsonl`);
  await appendFile(file, `${JSON.stringify({ at: now.toISOString(), ...entry })}\n`, 'utf8');
}
