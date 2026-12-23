import OpenAI from 'openai';
import type { Config } from '../config.js';
import { chatBody, streamChat, type ChatCompletionsClient, type CreateBody } from './openai-chat.js';
import { httpStatusOf, type ChatMessage, type LlmProvider, type StreamEvent, type ToolSpec } from './types.js';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const MAX_TOKENS = 1500;

type OpenRouterBody = Omit<CreateBody, 'max_tokens'> & {
  max_tokens: number;
  reasoning: { enabled: false };
  provider: { order: string[]; data_collection: 'deny' };
};

function withStatus(error: unknown): unknown {
  if (!(error instanceof Error) || httpStatusOf(error) !== undefined || !('code' in error)) return error;
  const code = Number(error.code);
  return code >= 400 && code < 600 ? Object.assign(new Error(error.message, { cause: error }), { status: code }) : error;
}

export class OpenRouterProvider implements LlmProvider {
  readonly name = 'openrouter' as const;

  constructor(
    private readonly client: ChatCompletionsClient,
    private readonly model: string,
  ) {}

  static fromConfig(cfg: { OPENROUTER_API_KEY: string } & Pick<Config, 'OPENROUTER_MODEL'>): OpenRouterProvider {
    const openai = new OpenAI({ apiKey: cfg.OPENROUTER_API_KEY, baseURL: OPENROUTER_BASE_URL, maxRetries: 0 });
    return new OpenRouterProvider(openai, cfg.OPENROUTER_MODEL);
  }

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    const body: OpenRouterBody = {
      ...chatBody(this.model, messages, tools),
      max_tokens: MAX_TOKENS,
      reasoning: { enabled: false },
      provider: { order: ['anthropic'], data_collection: 'deny' },
    };
    try {
      yield* streamChat(this.client, 'OpenRouter', body, signal);
    } catch (error) {
      throw withStatus(error);
    }
  }
}
