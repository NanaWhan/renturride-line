import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { systemPromptFor } from '../src/agent/prompts.js';
import { runTurn, type ToolRegistry } from '../src/agent/runner.js';
import { CallSession } from '../src/agent/session.js';
import { BackendClient } from '../src/backend/client.js';
import { loadChatConfig } from '../src/config.js';
import { FallbackProvider } from '../src/llm/fallback.js';
import { GeminiProvider } from '../src/llm/gemini.js';
import { GroqProvider } from '../src/llm/groq.js';
import { ReplayProvider } from '../src/llm/replay.js';
import type { LlmProvider, StreamEvent } from '../src/llm/types.js';
import { currentHold, markOwnerYes, renterTools } from '../src/tools/renter.js';
import { RENTER_GREETING } from '../src/twilio/twiml.js';

const { values } = parseArgs({
  options: {
    replay: { type: 'string' },
    phone: { type: 'string', default: '+233200000000' },
  },
});

const cfg = loadChatConfig(process.env);
const provider: LlmProvider = values.replay
  ? new ReplayProvider(JSON.parse(readFileSync(values.replay, 'utf8')) as StreamEvent[][])
  : new FallbackProvider(GroqProvider.fromConfig(cfg), GeminiProvider.fromConfig(cfg));

const session = new CallSession(`CHAT-${Date.now()}`, 'renter');
session.facts.callerPhone = values.phone;

const tools: ToolRegistry = Object.fromEntries(
  Object.entries(renterTools(BackendClient.fromConfig(cfg))).map(([name, tool]) => [
    name,
    {
      spec: tool.spec,
      run: async (args: Record<string, unknown>, s: CallSession) => {
        const result = await tool.run(args, s);
        console.log(`\n  [tool] ${name} ${JSON.stringify(args)}\n  [result] ${result}`);
        return result;
      },
    },
  ]),
);

const rl = createInterface({ input: process.stdin, output: process.stdout });
const prompt = () => process.stdout.write('\nYou: ');
console.log(`Text chat with the renter agent (${provider.name}). Caller phone ${values.phone}.`);
console.log('Commands: /owner yes (simulate the owner saying yes), /quit\n');
console.log(`Agent: ${RENTER_GREETING}`);
prompt();

for await (const raw of rl) {
  const line = raw.trim();
  if (line === '/quit') break;
  if (line === '/owner yes') {
    const hold = currentHold(session);
    if (hold) {
      markOwnerYes(session, hold.bookingId);
      session.history.push({ role: 'user', content: `(System note: the owner just confirmed the ${hold.car} is free.)` });
      console.log(`  [sim] Owner said yes for ${hold.car}.`);
    } else {
      console.log('  [sim] No car on hold yet.');
    }
  } else if (line !== '') {
    session.history.push({ role: 'user', content: line });
    process.stdout.write('Agent: ');
    await runTurn(
      session,
      provider,
      tools,
      (msg) => process.stdout.write(msg.last ? '\n' : msg.token),
      {
        system: systemPromptFor('renter'),
        log: (entry) =>
          console.log(`  [turn] ${entry.provider}, first token ${entry.msToFirstToken} ms, ${entry.inputTokens} in / ${entry.outputTokens} out`),
      },
    );
  }
  prompt();
}
rl.close();
