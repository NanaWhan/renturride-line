import type OpenAI from 'openai';
import { parseToolArgs, type ChatMessage, type StreamEvent, type ToolCall, type ToolSpec } from './types.js';

export type CreateBody = OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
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

export function chatBody(model: string, messages: ChatMessage[], tools: ToolSpec[]): CreateBody {
  return {
    model,
    messages: toOpenAiMessages(messages),
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function' as const,
            function: { name: t.name, description: t.description, parameters: t.parameters as Record<string, unknown> },
          })),
        }
      : {}),
  };
}

function streamError(label: string, detail: unknown): Error {
  const code = typeof detail === 'object' && detail !== null && 'code' in detail ? Number(detail.code) : NaN;
  const error = new Error(`${label} failed while answering`);
  return code >= 400 && code < 600 ? Object.assign(error, { status: code }) : error;
}

export async function* streamChat(
  client: ChatCompletionsClient,
  label: string,
  body: CreateBody,
  signal: AbortSignal,
): AsyncIterable<StreamEvent> {
  const chunks = await client.chat.completions.create(body, { signal });

  const pending: ({ id: string; name: string; args: string } | undefined)[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  let cutOff = false;
  for await (const chunk of chunks) {
    if ('error' in chunk) throw streamError(label, chunk.error);
    if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
    if (chunk.choices[0]?.finish_reason === 'content_filter') throw new Error(`${label} blocked the reply`);
    if (chunk.choices[0]?.finish_reason === 'length') cutOff = true;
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

  if (cutOff && pending.length > 0) throw new Error(`${label} was cut off before it finished a tool call`);
  const calls: ToolCall[] = pending
    .filter((p) => p !== undefined)
    .map((p) => ({ id: p.id, name: p.name, args: parseToolArgs(label, p.name, p.args) }));
  if (calls.length > 0) yield { type: 'tool_calls', calls };
  yield { type: 'done', usage };
}
