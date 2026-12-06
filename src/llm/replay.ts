import type { ChatMessage, LlmProvider, StreamEvent, ToolSpec } from './types.js';

export class ReplayProvider implements LlmProvider {
  readonly name = 'replay' as const;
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
