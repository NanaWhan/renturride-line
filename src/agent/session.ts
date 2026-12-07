import type { ChatMessage } from '../llm/types.js';

export type CallRole = 'renter' | 'owner';

const KEPT_USER_TURNS = 6;

export class CallSession {
  history: ChatMessage[] = [];
  facts: Record<string, string> = {};
  turn = 0;
  endRequested = false;
  toolHoldingTurn = false;
  queuedPrompt: string | undefined;
  private controller: AbortController | null = null;

  constructor(
    readonly callSid: string,
    readonly role: CallRole,
  ) {}

  startTurn(): AbortSignal {
    this.abort();
    this.controller = new AbortController();
    this.turn++;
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
      messages.push({ role: 'system', content: `Known so far: ${facts.map(([k, v]) => `${k}: ${v}`).join('; ')}.` });
    }
    const userIndexes = this.history.flatMap((m, i) => (m.role === 'user' ? [i] : []));
    const start = userIndexes.length > KEPT_USER_TURNS ? (userIndexes[userIndexes.length - KEPT_USER_TURNS] ?? 0) : 0;
    return messages.concat(withoutDanglingToolCalls(this.history.slice(start)));
  }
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

export function applyInterrupt(session: CallSession, utteranceUntilInterrupt: string): void {
  for (let i = session.history.length - 1; i >= 0; i--) {
    const message = session.history[i];
    if (message?.role !== 'assistant' || !('content' in message)) continue;
    if (utteranceUntilInterrupt.trim() === '') {
      session.history.splice(i, 1);
    } else {
      const at = message.content.indexOf(utteranceUntilInterrupt);
      if (at >= 0) message.content = message.content.slice(0, at + utteranceUntilInterrupt.length);
    }
    break;
  }
  session.abort();
}
