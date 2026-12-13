import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { testEnv } from './helpers.js';

describe('loadConfig', () => {
  it('applies defaults for optional settings', () => {
    const cfg = loadConfig(testEnv);
    expect(cfg.PORT).toBe(8080);
    expect(cfg.GROQ_MODEL).toBe('openai/gpt-oss-120b');
    expect(cfg.OWNER_TARGET_FOR_PHONE_CALLERS).toBe('simulated');
    expect(cfg.TTS_PROVIDER).toBe('ElevenLabs');
    expect(cfg.TTS_VOICE).toBe('21m00Tcm4TlvDq8ikWAM-flash_v2_5-0.88_0.75_0.85');
  });

  it('rejects an unsupported TTS provider', () => {
    expect(() => loadConfig({ ...testEnv, TTS_PROVIDER: 'Other' })).toThrow(/TTS_PROVIDER/);
  });

  it('throws naming every missing required key', () => {
    const { GROQ_API_KEY: _g, VOICE_SERVICE_TOKEN: _v, ...rest } = testEnv;
    expect(() => loadConfig(rest)).toThrow(/GROQ_API_KEY.*VOICE_SERVICE_TOKEN|VOICE_SERVICE_TOKEN.*GROQ_API_KEY/s);
  });

  it('rejects an owner target that is not simulated, E.164 or a client id', () => {
    expect(() => loadConfig({ ...testEnv, OWNER_TARGET_FOR_PHONE_CALLERS: '0244123456' })).toThrow(/OWNER_TARGET_FOR_PHONE_CALLERS/);
  });
});

describe('loadChatConfig', async () => {
  const { loadChatConfig } = await import('../src/config.js');

  it('needsOnlyModelAndBackendKeys', () => {
    const cfg = loadChatConfig({
      GROQ_API_KEY: 'g',
      GEMINI_API_KEY: 'm',
      GEMINI_MODEL: 'flash',
      BACKEND_BASE_URL: 'http://localhost:5000',
      VOICE_SERVICE_TOKEN: 't',
    });
    expect(cfg.GROQ_MODEL).toBe('openai/gpt-oss-120b');
  });

  it('listsMissingChatKeys', () => {
    expect(() => loadChatConfig({})).toThrow(/BACKEND_BASE_URL/);
  });
});
