import { QuotaExhaustedError, type LlmProvider, type ProviderName, type ToolCall, type ToolSpec } from '../llm/types.js';
import { logTurn, type TurnLog } from '../metrics.js';
import { forSpeech } from '../speech.js';
import type { CallSession } from './session.js';

export type { TurnLog } from '../metrics.js';

export interface ToolContext {
  say(text: string): void;
  signal: AbortSignal;
}

export type ToolRegistry = Record<
  string,
  {
    spec: ToolSpec;
    holdsTurn?: boolean;
    run(args: Record<string, unknown>, session: CallSession, ctx?: ToolContext): Promise<string>;
  }
>;

export interface RelayText {
  type: 'text';
  token: string;
  last: boolean;
}

export interface RunTurnOptions {
  system: string;
  log?: (entry: TurnLog) => void;
  fillerMs?: number;
  progressMs?: number;
  maxToolRounds?: number;
}

export const FILLER = 'One moment. ';
export const STILL_WORKING = 'Just a moment more. ';
export const TOO_MANY_TOOLS = "Sorry, I couldn't finish that. Could you say it again?";
export const PROVIDER_FAILED = "Sorry, I'm having trouble right now. Could you say that again?";
export const QUOTA_EXHAUSTED = 'Sorry, our assistant is very busy right now. Please call back in a minute.';

async function runTool(tools: ToolRegistry, call: ToolCall, session: CallSession, ctx: ToolContext): Promise<string> {
  const tool = tools[call.name];
  if (!tool) return `Error: no tool named ${call.name}.`;
  try {
    return await tool.run(call.args, session, ctx);
  } catch (error) {
    return `Error: ${call.name} failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function runTurn(
  session: CallSession,
  provider: LlmProvider,
  tools: ToolRegistry,
  send: (msg: RelayText) => void,
  options: RunTurnOptions,
): Promise<void> {
  const signal = session.startTurn();
  const maxToolRounds = options.maxToolRounds ?? 4;
  const log = options.log ?? ((entry) => void logTurn(entry).catch(() => undefined));
  const specs = Object.values(tools).map((t) => t.spec);
  const startedAt = Date.now();
  let firstTokenAt: number | null = null;
  let sentAny = false;
  let lastSpokeAt: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolRounds = 0;
  let error: string | undefined;

  const isAborted = (): boolean => signal.aborted;
  const speak = (token: string) => {
    sentAny = true;
    lastSpokeAt = Date.now();
    send({ type: 'text', token, last: false });
  };
  const toolContext: ToolContext = {
    say: (text) => {
      if (!signal.aborted) speak(text);
    },
    signal,
  };
  let answeredBy: ProviderName = provider.name;
  const filler = setTimeout(() => {
    if (!sentAny && !signal.aborted) speak(FILLER);
  }, options.fillerMs ?? 1500);

  const progressMs = options.progressMs ?? 2500;
  let progress: NodeJS.Timeout | undefined;
  let roundHasText = false;
  const armProgress = (delay: number) => {
    progress = setTimeout(() => {
      if (roundHasText || signal.aborted) return;
      const sinceSpeech = lastSpokeAt === null ? progressMs : Date.now() - lastSpokeAt;
      if (sinceSpeech < progressMs) armProgress(progressMs - sinceSpeech);
      else speak(STILL_WORKING);
    }, delay);
  };

  try {
    for (;;) {
      const assistant = { role: 'assistant' as const, content: '' };
      let calls: ToolCall[] | null = null;
      roundHasText = false;
      if (toolRounds > 0) armProgress(progressMs);
      for await (const event of provider.stream(session.trimmedMessages(options.system), specs, signal)) {
        if (signal.aborted) return;
        if (event.type === 'text') {
          if (assistant.content === '') {
            session.history.push(assistant);
            session.currentReply = { turn: session.turn, message: assistant };
          }
          assistant.content += event.delta;
          firstTokenAt ??= Date.now();
          const spoken = forSpeech(event.delta);
          if (spoken !== '') {
            roundHasText = true;
            clearTimeout(progress);
            speak(spoken);
          }
        } else if (event.type === 'tool_calls') {
          calls = event.calls;
        } else if (event.type === 'switched') {
          answeredBy = event.to;
        } else {
          inputTokens += event.usage.inputTokens;
          outputTokens += event.usage.outputTokens;
        }
      }
      clearTimeout(progress);
      if (signal.aborted) return;
      if (!calls) break;
      if (toolRounds >= maxToolRounds) {
        speak(TOO_MANY_TOOLS);
        break;
      }
      toolRounds++;
      session.history.push({ role: 'assistant', toolCalls: calls });
      for (const call of calls) {
        const holdsTurn = tools[call.name]?.holdsTurn === true;
        if (holdsTurn) session.toolHoldingTurn = true;
        let content: string;
        try {
          content = await runTool(tools, call, session, toolContext);
        } finally {
          if (holdsTurn) session.toolHoldingTurn = false;
        }
        if (isAborted()) return;
        session.history.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
      }
    }
    send({ type: 'text', token: '', last: true });
  } catch (caught) {
    if (signal.aborted) return;
    error = caught instanceof Error ? caught.message : String(caught);
    if (caught instanceof QuotaExhaustedError) {
      speak(QUOTA_EXHAUSTED);
      session.endRequested = true;
    } else {
      speak(PROVIDER_FAILED);
    }
    send({ type: 'text', token: '', last: true });
  } finally {
    clearTimeout(filler);
    clearTimeout(progress);
    log({
      callSid: session.callSid,
      role: session.role,
      turn: session.turn,
      provider: answeredBy,
      msToFirstToken: firstTokenAt === null ? null : firstTokenAt - startedAt,
      inputTokens,
      outputTokens,
      toolRounds,
      interrupted: signal.aborted,
      ...(error !== undefined ? { error } : {}),
    });
  }
}
