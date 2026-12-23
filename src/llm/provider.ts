import type { Config } from '../config.js';
import { FallbackProvider } from './fallback.js';
import { GeminiProvider } from './gemini.js';
import { GroqProvider } from './groq.js';
import { OpenRouterProvider } from './openrouter.js';
import type { LlmProvider } from './types.js';

export function withFreeBackups(
  paid: LlmProvider,
  gemini: LlmProvider,
  groq: LlmProvider,
  log?: (entry: Record<string, unknown>) => void,
): LlmProvider {
  const logging = log ? { log } : {};
  const free = new FallbackProvider(gemini, groq, logging);
  return new FallbackProvider(paid, free, { pauseAfterFailures: 3, pauseMs: 60_000, ...logging });
}

type ModelConfig = Pick<
  Config,
  'GEMINI_API_KEY' | 'GEMINI_MODEL' | 'GROQ_API_KEY' | 'GROQ_MODEL' | 'OPENROUTER_API_KEY' | 'OPENROUTER_MODEL'
>;

export function providerFor(cfg: ModelConfig): LlmProvider {
  const gemini = GeminiProvider.fromConfig(cfg);
  const groq = GroqProvider.fromConfig(cfg);
  const { OPENROUTER_API_KEY, OPENROUTER_MODEL } = cfg;
  if (!OPENROUTER_API_KEY) return new FallbackProvider(gemini, groq);
  return withFreeBackups(OpenRouterProvider.fromConfig({ OPENROUTER_API_KEY, OPENROUTER_MODEL }), gemini, groq);
}
