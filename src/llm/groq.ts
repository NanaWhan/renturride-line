import OpenAI from 'openai';
import type { Config } from '../config.js';
import { chatBody, streamChat, type ChatCompletionsClient, type CreateBody } from './openai-chat.js';
import type { ChatMessage, LlmProvider, StreamEvent, ToolSpec } from './types.js';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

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
      ...chatBody(this.model, messages, tools),
      ...(this.model.includes('gpt-oss') ? { reasoning_effort: 'low' as const } : {}),
    };
    yield* streamChat(this.client, 'Groq', body, signal);
  }
}
