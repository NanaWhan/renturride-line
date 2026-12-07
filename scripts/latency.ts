import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { systemPromptFor } from '../src/agent/prompts.js';
import { runTurn, type ToolRegistry } from '../src/agent/runner.js';
import { CallSession } from '../src/agent/session.js';
import { BackendClient } from '../src/backend/client.js';
import { loadChatConfig } from '../src/config.js';
import { Coordinator, SIMULATED_OWNER_TARGET } from '../src/coordinator.js';
import { FallbackProvider } from '../src/llm/fallback.js';
import { GeminiProvider } from '../src/llm/gemini.js';
import { GroqProvider } from '../src/llm/groq.js';
import type { TurnLog } from '../src/metrics.js';
import { renterTools } from '../src/tools/renter.js';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '3' },
    phone: { type: 'string', default: '+15550000123' },
    out: { type: 'string', default: 'logs/latency' },
  },
});

interface Sample {
  run: number;
  turn: number;
  kind: 'turn' | 'backend';
  name: string;
  ms: number;
  firstTokenMs?: number | null;
  provider?: string;
  toolRounds?: number;
  error?: string;
}

const cfg = loadChatConfig(process.env);
const samples: Sample[] = [];
const real = BackendClient.fromConfig(cfg);
let current = { run: 0, turn: 0 };

async function timed<T>(name: string, call: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await call();
  } finally {
    samples.push({ ...current, kind: 'backend', name, ms: Math.round(performance.now() - started) });
  }
}

const inTenMinutes = () => new Date(Date.now() + 10 * 60_000).toISOString();
const backend = {
  searchCars: (q: Parameters<BackendClient['searchCars']>[0]) => timed('searchCars', () => real.searchCars(q)),
  createHold: (r: Parameters<BackendClient['createHold']>[0]) => timed('createHold', () => real.createHold(r)),
  bookingsByPhone: (p: string) => timed('bookingsByPhone', () => real.bookingsByPhone(p)),
  ownerAnswer: (...a: Parameters<BackendClient['ownerAnswer']>) => timed('ownerAnswer', () => real.ownerAnswer(...a)),
  paymentLink: () =>
    Promise.resolve({ ok: true, value: { paymentLink: 'https://example.test/pay/latency-run', expiresAt: inTenMinutes() } }),
  ownerLink: () => Promise.resolve({ ok: true, value: { linkExpiresAt: inTenMinutes() } }),
} as unknown as BackendClient;

function day(offset: number): string {
  const d = new Date(Date.now() + offset * 86_400_000);
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

const script = [
  `Hi, I need an automatic car from ${day(10)} at 10am to ${day(12)} at 6pm, pick up in East Legon.`,
  'The Corolla sounds good. My name is Kofi Mensah.',
  'Yes, please go ahead and hold it.',
  'What is the status of my booking?',
];

const runs = Number(values.runs);
for (let run = 1; run <= runs; run++) {
  const coordinator = new Coordinator({
    backend,
    placeCall: () => Promise.reject(new Error('latency run only uses the simulated owner')),
    log: () => undefined,
  });
  const tools: ToolRegistry = renterTools(backend, { coordinator, targetFor: () => SIMULATED_OWNER_TARGET });
  const provider = new FallbackProvider(GroqProvider.fromConfig(cfg), GeminiProvider.fromConfig(cfg));
  const session = new CallSession(`LAT-${Date.now()}-${run}`, 'renter');
  session.facts.callerPhone = values.phone;
  console.log(`\n=== run ${run} of ${runs}`);
  for (let i = 0; i < script.length; i++) {
    current = { run, turn: i + 1 };
    const line = script[i] ?? '';
    console.log(`You: ${line}`);
    session.history.push({ role: 'user', content: line });
    let reply = '';
    let log: TurnLog | undefined;
    const started = performance.now();
    await runTurn(session, provider, tools, (msg) => (reply += msg.token), { system: systemPromptFor('renter'), log: (e) => (log = e) });
    const ms = Math.round(performance.now() - started);
    samples.push({
      run,
      turn: i + 1,
      kind: 'turn',
      name: 'turn',
      ms,
      firstTokenMs: log?.msToFirstToken ?? null,
      provider: log?.provider,
      toolRounds: log?.toolRounds,
      error: log?.error,
    });
    console.log(`Agent: ${reply.trim()}`);
    console.log(
      `  [${log?.provider}] first token ${log?.msToFirstToken} ms, whole turn ${ms} ms, tool rounds ${log?.toolRounds}${log?.error ? `, error ${log.error}` : ''}`,
    );
  }
}

function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
  return { n: s.length, p50: at(0.5), p90: at(0.9), max: s.at(-1) ?? 0 };
}

const turns = samples.filter((s) => s.kind === 'turn');
const summary = {
  firstTokenMs: stats(turns.map((t) => t.firstTokenMs).filter((x): x is number => typeof x === 'number')),
  wholeTurnMs: stats(turns.map((t) => t.ms)),
  backend: Object.fromEntries(
    [...new Set(samples.filter((s) => s.kind === 'backend').map((s) => s.name))].map((n) => [
      n,
      stats(samples.filter((s) => s.kind === 'backend' && s.name === n).map((s) => s.ms)),
    ]),
  ),
  providers: Object.fromEntries(
    [...new Set(turns.map((t) => t.provider ?? 'unknown'))].map((p) => [p, turns.filter((t) => t.provider === p).length]),
  ),
};
mkdirSync(values.out, { recursive: true });
const file = `${values.out}/latency-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), runs, samples, summary }, null, 2));
console.log('\nSummary', JSON.stringify(summary, null, 2));
console.log(`Saved ${file}`);
process.exit(0);
