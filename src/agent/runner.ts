import { QuotaExhaustedError, type LlmProvider, type ProviderName, type StreamEvent, type ToolCall, type ToolSpec } from '../llm/types.js';
import { isNetworkError } from '../llm/fallback.js';
import { logTurn, type TurnLog } from '../metrics.js';
import { safeToLog } from '../phone.js';
import { forSpeech, SpokenNumbers, withSpelling } from '../speech.js';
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
  onSpoken?: (text: string) => void;
}

export const FILLER = 'One moment. ';
export const STILL_WORKING = 'Just a moment more. ';
export const TOO_MANY_TOOLS = "Sorry, I couldn't finish that. Could you say it again?";
export const PROVIDER_FAILED = "Sorry, I'm having trouble right now. Could you say that again?";
export const QUOTA_EXHAUSTED = 'Sorry, our assistant is very busy right now. Please call back in a minute.';

const RETRY_DELAYS_MS = [500, 1000, 2000];

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function* streamThroughDrops(open: () => AsyncIterable<StreamEvent>, signal: AbortSignal): AsyncIterable<StreamEvent> {
  for (let attempt = 0; ; attempt++) {
    let answering = false;
    try {
      for await (const event of open()) {
        if (event.type !== 'switched') answering = true;
        yield event;
      }
      return;
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (answering || signal.aborted || delay === undefined || !isNetworkError(error)) throw error;
      await pause(delay, signal);
      signal.throwIfAborted();
    }
  }
}

const SKIPPED_FOR_CALLER = 'Not done: the caller said something while waiting. Read it first, then decide.';
const WORKING_NOTE = new RegExp(
  [
    String.raw`\bISO\b|\d{2}:\d{2}Z|\bthe (?:caller|user)\b`,
    String.raw`\b(?:the|my) (?:rules?|instructions?) (?:says?|tells?)\b|\bper (?:(?:the|my) )?(?:rules?|instructions?)\b|\bthe search needs\b`,
    String.raw`^\s*I need to\b.*(?:\bsearch(?:_cars)?\b|\d{4}-\d\d-\d\d)`,
  ].join('|'),
  'i',
);
const THEY_NOTE =
  /\bthey(?:['’]ve| have| haven['’]t| have not| didn['’]t| did not)? (?:given|gave|give|specified|provided|mentioned)\b(?! me\b)/i;
const NOTE_OPENINGS = [
  'i need to',
  'per the',
  'per my',
  'per rule',
  'per instruction',
  'actually',
  'the search',
  'the caller',
  'the user',
  'the rule',
  'the instruction',
  'my rule',
  'my instruction',
  'they',
];
const MAYBE_WORKING_NOTE = /\bUTC\b/i;
const SENTENCE_END = /[.!?](?=\s)/;
const CHECKING = /^\s*let me check[^.!?]*[.!?]/i;

function mayBeWorkingNote(text: string): boolean {
  const start = text.trimStart().toLowerCase();
  return NOTE_OPENINGS.some((opening) => opening.startsWith(start) || start.startsWith(opening));
}

async function runTool(tools: ToolRegistry, call: ToolCall, session: CallSession, ctx: ToolContext): Promise<string> {
  const tool = tools[call.name];
  if (!tool) return `Error: no tool named ${call.name}.`;
  try {
    return await tool.run(call.args, session, ctx);
  } catch (error) {
    return `Error: ${call.name} failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const stop = () => resolve(undefined);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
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
  let lastToken = '';
  let line = '';
  const endLine = () => {
    const spoken = line.trim();
    line = '';
    if (spoken) options.onSpoken?.(spoken);
  };
  signal.addEventListener('abort', endLine, { once: true });
  const speak = (token: string, readable = token) => {
    line += readable;
    lastToken = token;
    sentAny = true;
    lastSpokeAt = Date.now();
    send({ type: 'text', token, last: false });
  };
  const speakNext = (text: string, readable = text) => {
    const gap = lastToken === '' || /\s$/.test(lastToken) || /^\s/.test(text) ? '' : ' ';
    speak(gap + text, gap + readable);
  };
  const speakLine = (text: string) => {
    endLine();
    speakNext(text);
    endLine();
  };
  const toolContext: ToolContext = {
    say: (text) => {
      if (!signal.aborted) speakLine(text);
    },
    signal,
  };
  let answeredBy: ProviderName = provider.name;
  const filler = setTimeout(() => {
    if (!sentAny && !signal.aborted) speakLine(FILLER);
  }, options.fillerMs ?? 1500);

  const progressMs = options.progressMs ?? 2500;
  let progress: NodeJS.Timeout | undefined;
  let roundHasText = false;
  const armProgress = (delay: number) => {
    progress = setTimeout(() => {
      if (roundHasText || signal.aborted) return;
      const sinceSpeech = lastSpokeAt === null ? progressMs : Date.now() - lastSpokeAt;
      if (sinceSpeech < progressMs) armProgress(progressMs - sinceSpeech);
      else speakLine(STILL_WORKING);
    }, delay);
  };

  try {
    for (;;) {
      const assistant = { role: 'assistant' as const, content: '' };
      let calls: ToolCall[] | null = null;
      let held = null as string | null;
      const sayReply = (delta: string) => {
        if (assistant.content === '') {
          session.history.push(assistant);
          session.currentReply = { turn: session.turn, message: assistant };
        }
        assistant.content += delta;
        const spoken = forSpeech(delta);
        if (spoken === '') return;
        clearTimeout(progress);
        if (roundHasText) speak(spoken, delta);
        else speakNext(spoken, delta);
        roundHasText = true;
      };
      const takeReply = (delta: string) => {
        if (held !== null) {
          held += delta;
          return;
        }
        const said = assistant.content;
        const lead = CHECKING.exec(said + delta)?.[0];
        if (lead === undefined) {
          sayReply(delta);
        } else {
          sayReply(lead.slice(said.length));
          held = (said + delta).slice(lead.length);
        }
      };
      const toolHasRun = session.history.some((m) => m.role === 'tool');
      const previous = session.history.at(-1);
      const afterOwner = previous?.role === 'tool' && previous.name === 'confirm_with_owner';
      const numbers = new SpokenNumbers();
      let unfinished = '';
      let droppedNotes = 0;
      const takeSentence = (sentence: string) => {
        if (WORKING_NOTE.test(sentence) || (!afterOwner && THEY_NOTE.test(sentence))) droppedNotes++;
        else if (MAYBE_WORKING_NOTE.test(sentence)) held = (held ?? '') + sentence;
        else takeReply(sentence);
      };
      let midSentence = false;
      const takeWordsAfterTool = () => {
        while (unfinished !== '') {
          if (!midSentence && mayBeWorkingNote(unfinished)) {
            const end = unfinished.search(SENTENCE_END);
            if (end < 0) return;
            takeSentence(unfinished.slice(0, end + 1));
            unfinished = unfinished.slice(end + 1);
            continue;
          }
          const ends = [...unfinished.matchAll(/[.!?](?=\s)/g)].map((match) => match.index + 1);
          const ready = unfinished.slice(
            0,
            ends.find((end) => mayBeWorkingNote(unfinished.slice(end))),
          );
          unfinished = unfinished.slice(ready.length);
          midSentence = !/[.!?]\s*$/.test(ready);
          takeReply(ready);
        }
      };
      const takeWords = (words: string) => {
        if (words === '') return;
        unfinished += words;
        if (toolHasRun) {
          takeWordsAfterTool();
          return;
        }
        for (let end = unfinished.search(SENTENCE_END); end >= 0; end = unfinished.search(SENTENCE_END)) {
          takeSentence(unfinished.slice(0, end + 1));
          unfinished = unfinished.slice(end + 1);
        }
      };
      roundHasText = false;
      armProgress(progressMs);
      for await (const event of streamThroughDrops(() => provider.stream(session.trimmedMessages(options.system), specs, signal), signal)) {
        if (signal.aborted) return;
        if (event.type === 'text') {
          firstTokenAt ??= Date.now();
          takeWords(numbers.push(event.delta));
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
      takeWords(numbers.flush());
      if (unfinished !== '') takeSentence(unfinished);
      if (!calls && held) sayReply(held);
      if (!calls && droppedNotes > 0 && assistant.content.trim() === '') sayReply('Could you say that again?');
      if (!calls) break;
      if (toolRounds >= maxToolRounds) {
        speakNext(TOO_MANY_TOOLS);
        break;
      }
      toolRounds++;
      endLine();
      session.history.push({ role: 'assistant', toolCalls: calls });
      for (const call of calls) {
        const holdsTurn = tools[call.name]?.holdsTurn === true;
        let content: string | undefined;
        if (session.queuedPrompt !== undefined) {
          content = SKIPPED_FOR_CALLER;
        } else if (holdsTurn) {
          session.toolHoldingTurn = true;
          try {
            content = await untilAborted(runTool(tools, call, session, toolContext), signal);
          } finally {
            session.toolHoldingTurn = false;
          }
        } else {
          content = await runTool(tools, call, session, toolContext);
        }
        if (isAborted() || content === undefined) return;
        session.history.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
      }
      const queued = session.queuedPrompt;
      if (queued !== undefined) {
        session.queuedPrompt = undefined;
        session.history.push({ role: 'user', content: withSpelling(queued) });
      }
    }
    send({ type: 'text', token: '', last: true });
  } catch (caught) {
    if (signal.aborted) return;
    error = safeToLog(caught);
    if (caught instanceof QuotaExhaustedError) {
      speakNext(QUOTA_EXHAUSTED);
      session.endRequested = true;
    } else {
      speakNext(PROVIDER_FAILED);
    }
    send({ type: 'text', token: '', last: true });
  } finally {
    endLine();
    signal.removeEventListener('abort', endLine);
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
