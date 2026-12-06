import type { Config } from '../src/config.js';
import { loadConfig } from '../src/config.js';

export const testEnv: NodeJS.ProcessEnv = {
  PUBLIC_HOST: 'voice.example.test',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_AUTH_TOKEN: 'test-auth-token',
  TWILIO_NUMBER: '+15550000000',
  GROQ_API_KEY: 'test-groq',
  GEMINI_API_KEY: 'test-gemini',
  GEMINI_MODEL: 'test-flash-lite',
  BACKEND_BASE_URL: 'http://backend.test',
  VOICE_SERVICE_TOKEN: 'test-voice-token',
  VOICE_CALLBACK_SECRET: 'test-callback-secret',
};

export function testConfig(overrides: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ ...testEnv, ...overrides });
}
