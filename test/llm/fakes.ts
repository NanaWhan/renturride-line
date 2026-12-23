import type { ChatMessage, LlmProvider, ProviderName, StreamEvent, ToolSpec } from '../../src/llm/types.js';

export type Step = StreamEvent | { type: 'throw'; error: unknown } | { type: 'wait'; ms: number };

export function httpError(status: number): Error & { status: number } {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

export class ReplayProvider implements LlmProvider {
  readonly name = 'groq' as const;
  private turn = 0;

  constructor(private readonly script: StreamEvent[][]) {}

  async *stream(_messages: ChatMessage[], _tools: ToolSpec[], _signal: AbortSignal): AsyncIterable<StreamEvent> {
    const events = this.script[this.turn];
    if (!events) {
      const n = this.script.length;
      throw new Error(`ReplayProvider script exhausted after ${n} turn${n === 1 ? '' : 's'}`);
    }
    this.turn++;
    yield* events;
  }
}

export class ScriptedProvider implements LlmProvider {
  calls = 0;
  lastSignal: AbortSignal | undefined;
  lastMessages: ChatMessage[] | undefined;
  constructor(
    readonly name: ProviderName,
    private readonly steps: Step[],
  ) {}

  async *stream(messages: ChatMessage[], _tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    this.calls++;
    this.lastSignal = signal;
    this.lastMessages = messages;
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

export async function collectUntilError(iterable: AsyncIterable<StreamEvent>): Promise<{ events: StreamEvent[]; error: unknown }> {
  const events: StreamEvent[] = [];
  try {
    for await (const event of iterable) events.push(event);
  } catch (error) {
    return { events, error };
  }
  return { events, error: undefined };
}

export const done: StreamEvent = { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } };

export class SequenceProvider implements LlmProvider {
  calls = 0;
  constructor(
    readonly name: ProviderName,
    private readonly perCall: Step[][],
  ) {}

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    const steps = this.perCall[Math.min(this.calls, this.perCall.length - 1)] ?? [];
    this.calls++;
    yield* new ScriptedProvider(this.name, steps).stream(messages, tools, signal);
  }
}
