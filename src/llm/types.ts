export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  signature?: string;
}

export type ChatMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string; phoneUnheard?: true }
  | { role: 'assistant'; toolCalls: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: object;
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_calls'; calls: ToolCall[] }
  | { type: 'done'; usage: { inputTokens: number; outputTokens: number } }
  | { type: 'switched'; to: ProviderName };

export type ProviderName = 'groq' | 'gemini' | 'openrouter';

export interface LlmProvider {
  readonly name: ProviderName;
  stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent>;
}

export class QuotaExhaustedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QuotaExhaustedError';
  }
}

export function httpStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = error.status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

export function parseToolArgs(provider: string, name: string, raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${provider} returned invalid arguments for tool ${name}: not JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${provider} returned invalid arguments for tool ${name}: not an object`);
  }
  return parsed as Record<string, unknown>;
}
