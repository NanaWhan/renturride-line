import type { ChatMessage, LlmProvider, StreamEvent, ToolSpec } from '../../src/llm/types.js';

export type Step = StreamEvent | { type: 'throw'; error: unknown } | { type: 'wait'; ms: number };

export function httpError(status: number): Error & { status: number } {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

export class ScriptedProvider implements LlmProvider {
  calls = 0;
  lastSignal: AbortSignal | undefined;
  constructor(
    readonly name: 'groq' | 'gemini' | 'replay',
    private readonly steps: Step[],
  ) {}

  async *stream(_messages: ChatMessage[], _tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    this.calls++;
    this.lastSignal = signal;
    for (const step of this.steps) {
      if (step.type === 'throw') throw step.error;
      if (step.type === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, step.ms));
        continue;
      }
      yield step;
    }
  }
}

export async function collect(iterable: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

export async function collectUntilError(
  iterable: AsyncIterable<StreamEvent>,
): Promise<{ events: StreamEvent[]; error: unknown }> {
  const events: StreamEvent[] = [];
  try {
    for await (const event of iterable) events.push(event);
  } catch (error) {
    return { events, error };
  }
  return { events, error: undefined };
}

export const done: StreamEvent = { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } };
