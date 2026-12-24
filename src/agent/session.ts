import type { ChatMessage } from '../llm/types.js';
import { toE164 } from '../phone.js';
import { phonesIn, spokenDigits } from '../speech.js';
import { Playback } from './playback.js';
import { FILLER, STILL_WORKING } from './runner.js';

export type CallRole = 'renter' | 'owner';

export interface AssistantText {
  role: 'assistant';
  content: string;
  phoneUnheard?: true;
}

const KEPT_USER_TURNS = 14;

export const HOLD_ON = "I'm still waiting for the owner, I'll be right with you. ";

const WANTS_OUT = /\b(?:cancel|never ?mind|forget (?:it|that|about)|stop)\b/i;

export function wantsOut(text: string): boolean {
  return WANTS_OUT.test(text);
}

export class CallSession {
  history: ChatMessage[] = [];
  facts: Record<string, string> = {};
  turn = 0;
  currentReply: { turn: number; message: AssistantText } | undefined;
  cutOff: { turn: number; heard: string } | undefined;
  endRequested = false;
  toolHoldingTurn = false;
  queuedPrompt: string | undefined;
  onQueuedPrompt: ((text: string) => void) | undefined;
  readonly playback = new Playback();
  private controller: AbortController | null = null;

  constructor(
    readonly callSid: string,
    readonly role: CallRole,
  ) {}

  startTurn(): AbortSignal {
    this.abort();
    this.controller = new AbortController();
    this.turn++;
    this.currentReply = undefined;
    return this.controller.signal;
  }

  abort(): void {
    this.controller?.abort();
    this.controller = null;
  }

  trimmedMessages(system: string): ChatMessage[] {
    const messages: ChatMessage[] = [{ role: 'system', content: system }];
    const facts = Object.entries(this.facts);
    if (facts.length > 0) {
      const known = facts.map(([k, v]) => `${k}: ${k === 'callerPhone' || k === 'customerPhone' ? describePhone(v) : v}`);
      messages.push({ role: 'system', content: `Known so far: ${known.join('; ')}.` });
    }
    const userIndexes = this.history.flatMap((m, i) => (m.role === 'user' ? [i] : []));
    const start = userIndexes.length > KEPT_USER_TURNS ? (userIndexes[userIndexes.length - KEPT_USER_TURNS] ?? 0) : 0;
    return messages.concat(withoutDanglingToolCalls(this.history.slice(start)));
  }
}

function describePhone(raw: string): string {
  if (raw.startsWith('client:')) return 'none, this is a web call';
  const phone = toE164(raw);
  return phone ? `number ending in ${spokenDigits(phone.slice(-3))}` : 'none';
}

function withoutDanglingToolCalls(history: ChatMessage[]): ChatMessage[] {
  const kept: ChatMessage[] = [];
  for (let i = 0; i < history.length; i++) {
    const message = history[i];
    if (message === undefined || message.role === 'tool') continue;
    if (message.role === 'assistant' && 'toolCalls' in message) {
      const results: ChatMessage[] = [];
      let j = i + 1;
      for (let next = history[j]; next?.role === 'tool'; next = history[j]) {
        results.push(next);
        j++;
      }
      const ids = new Set(message.toolCalls.map((c) => c.id));
      const own = results.filter((r) => r.role === 'tool' && ids.has(r.toolCallId));
      const answered = new Set(own.map((r) => (r.role === 'tool' ? r.toolCallId : '')));
      if (message.toolCalls.every((c) => answered.has(c.id))) kept.push(message, ...own);
      i = j - 1;
      continue;
    }
    kept.push(message);
  }
  return kept;
}

const SPOKEN_LEAD_INS = [FILLER, STILL_WORKING, HOLD_ON].map((line) => line.trim());

function withoutLeadIns(utterance: string): string {
  let rest = utterance.trim();
  for (let stripped = true; stripped;) {
    stripped = false;
    for (const lead of SPOKEN_LEAD_INS) {
      if (rest.startsWith(lead)) {
        rest = rest.slice(lead.length).trimStart();
        stripped = true;
      }
    }
  }
  return rest;
}

function heardPart(content: string, utterance: string): string {
  if (utterance.trim() === '') return '';
  if (content.includes(utterance)) return utterance;
  return withoutLeadIns(utterance);
}

function forgetUnheardPhone(message: AssistantText, heard: string): void {
  const phone = phonesIn(message.content).at(-1);
  if (phone !== undefined && !phonesIn(heard).includes(phone)) message.phoneUnheard = true;
}

export function dropDuringReply(session: CallSession): void {
  if (session.currentReply && !session.playback.isQuiet()) forgetUnheardPhone(session.currentReply.message, '');
}

export function applyInterrupt(session: CallSession, utteranceUntilInterrupt: string): void {
  session.cutOff = { turn: session.turn, heard: utteranceUntilInterrupt };
  const reply = session.currentReply?.turn === session.turn ? session.currentReply : undefined;
  const index = reply ? session.history.indexOf(reply.message) : -1;
  if (reply && index >= 0) {
    forgetUnheardPhone(reply.message, utteranceUntilInterrupt);
    const heard = heardPart(reply.message.content, utteranceUntilInterrupt);
    if (heard === '') {
      session.history.splice(index, 1);
    } else {
      const at = reply.message.content.indexOf(heard);
      if (at >= 0) reply.message.content = reply.message.content.slice(0, at + heard.length);
    }
  }
  session.abort();
}
