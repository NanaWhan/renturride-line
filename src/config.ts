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
  GROQ_MODEL: z.string().min(1).default('gpt-oss-120b'),
  GEMINI_API_KEY: required,
  GEMINI_MODEL: required,
  BACKEND_BASE_URL: z.url(),
  VOICE_SERVICE_TOKEN: required,
  VOICE_CALLBACK_SECRET: required,
  OWNER_TARGET_FOR_PHONE_CALLERS: ownerTarget.default('simulated'),
  TTS_VOICE: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}
