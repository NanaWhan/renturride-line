import OpenAI from 'openai';
import type { Config } from '../config.js';
import { parseToolArgs, type ChatMessage, type LlmProvider, type StreamEvent, type ToolCall, type ToolSpec } from './types.js';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

type CreateBody = OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
type Chunk = OpenAI.Chat.Completions.ChatCompletionChunk;
type OpenAiMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export interface ChatCompletionsClient {
  chat: { completions: { create(body: CreateBody, options: { signal?: AbortSignal }): Promise<AsyncIterable<Chunk>> } };
}

export function toOpenAiMessages(messages: ChatMessage[]): OpenAiMessage[] {
  return messages.map((m): OpenAiMessage => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    if ('toolCalls' in m) {
      return {
        role: 'assistant',
        content: null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

export class GroqProvider implements LlmProvider {
  readonly name = 'groq' as const;

  constructor(
    private readonly client: ChatCompletionsClient,
    private readonly model: string,
  ) {}

  static fromConfig(cfg: Pick<Config, 'GROQ_API_KEY' | 'GROQ_MODEL'>): GroqProvider {
    const openai = new OpenAI({ apiKey: cfg.GROQ_API_KEY, baseURL: GROQ_BASE_URL, maxRetries: 0 });
    return new GroqProvider(openai, cfg.GROQ_MODEL);
  }

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    const body: CreateBody = {
      model: this.model,
      messages: toOpenAiMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(this.model.includes('gpt-oss') ? { reasoning_effort: 'low' as const } : {}),
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              type: 'function' as const,
              function: { name: t.name, description: t.description, parameters: t.parameters as Record<string, unknown> },
            })),
          }
        : {}),
    };
    const chunks = await this.client.chat.completions.create(body, { signal });

    const pending: ({ id: string; name: string; args: string } | undefined)[] = [];
    let usage = { inputTokens: 0, outputTokens: 0 };
    for await (const chunk of chunks) {
      if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
      const delta = chunk.choices[0]?.delta;
      if (!delta) continue;
      if (delta.content) yield { type: 'text', delta: delta.content };
      for (const part of delta.tool_calls ?? []) {
        const slot = (pending[part.index] ??= { id: '', name: '', args: '' });
        if (part.id) slot.id = part.id;
        if (part.function?.name) slot.name = part.function.name;
        slot.args += part.function?.arguments ?? '';
      }
    }

    const calls: ToolCall[] = pending
      .filter((p) => p !== undefined)
      .map((p) => ({ id: p.id, name: p.name, args: parseToolArgs('Groq', p.name, p.args) }));
    if (calls.length > 0) yield { type: 'tool_calls', calls };
    yield { type: 'done', usage };
  }
}
