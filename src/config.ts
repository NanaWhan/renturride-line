import { z } from 'zod';

const required = z.string().min(1);
const ownerTarget = z
  .string()
  .regex(/^(simulated|\+[1-9]\d{7,14}|client:[A-Za-z0-9_-]+)$/, 'must be simulated, an E.164 number or client:<id>');

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  PUBLIC_HOST: required,
  TWILIO_ACCOUNT_SID: required,
  TWILIO_AUTH_TOKEN: required,
  TWILIO_API_KEY: z.string().optional(),
  TWILIO_API_SECRET: z.string().optional(),
  TWILIO_TWIML_APP_SID: z.string().optional(),
  TWILIO_NUMBER: required,
  GROQ_API_KEY: required,
  GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
  GEMINI_API_KEY: required,
  GEMINI_MODEL: required,
  OPENROUTER_API_KEY: z.string().trim().optional(),
  OPENROUTER_MODEL: z
    .string()
    .default('')
    .transform((model) => model || 'anthropic/claude-haiku-5.5'),
  BACKEND_BASE_URL: z.url(),
  VOICE_SERVICE_TOKEN: required,
  VOICE_CALLBACK_SECRET: required,
  OWNER_TARGET_FOR_PHONE_CALLERS: ownerTarget.default('simulated'),
  TTS_PROVIDER: z.enum(['ElevenLabs', 'Google', 'Amazon']).default('ElevenLabs'),
  TTS_VOICE: z.string().min(1).default('21m00Tcm4TlvDq8ikWAM-flash_v2_5-0.88_0.75_0.85'),
  DAILY_CALL_LIMIT: z.coerce.number().int().positive().default(8),
  DEMO_ACCESS_CODE: z
    .string()
    .trim()
    .regex(/^([\x20-\x7e]{8,64})?$/, 'must be 8 to 64 plain letters, digits or symbols, or empty to allow calls without a code')
    .default(''),
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z0-9-]+$/, 'must be a lower-case header name')
    .optional(),
});

export type Config = z.infer<typeof schema>;

const chatSchema = schema.pick({
  GROQ_API_KEY: true,
  GROQ_MODEL: true,
  GEMINI_API_KEY: true,
  GEMINI_MODEL: true,
  OPENROUTER_API_KEY: true,
  OPENROUTER_MODEL: true,
  BACKEND_BASE_URL: true,
  VOICE_SERVICE_TOKEN: true,
});

export type ChatConfig = z.infer<typeof chatSchema>;

function parseOrThrow<T>(parser: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const result = parser.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return parseOrThrow(schema, env);
}

export function loadChatConfig(env: NodeJS.ProcessEnv): ChatConfig {
  return parseOrThrow(chatSchema, env);
}
