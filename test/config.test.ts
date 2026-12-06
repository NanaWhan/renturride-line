import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { testEnv } from './helpers.js';

describe('loadConfig', () => {
  it('applies defaults for optional settings', () => {
    const cfg = loadConfig(testEnv);
    expect(cfg.PORT).toBe(8080);
    expect(cfg.GROQ_MODEL).toBe('gpt-oss-120b');
    expect(cfg.OWNER_TARGET_FOR_PHONE_CALLERS).toBe('simulated');
  });

  it('throws naming every missing required key', () => {
    const { GROQ_API_KEY: _g, VOICE_SERVICE_TOKEN: _v, ...rest } = testEnv;
    expect(() => loadConfig(rest)).toThrowError(/GROQ_API_KEY.*VOICE_SERVICE_TOKEN|VOICE_SERVICE_TOKEN.*GROQ_API_KEY/s);
  });

  it('rejects an owner target that is not simulated, E.164 or a client id', () => {
    expect(() => loadConfig({ ...testEnv, OWNER_TARGET_FOR_PHONE_CALLERS: '0244123456' })).toThrowError(/OWNER_TARGET_FOR_PHONE_CALLERS/);
  });
});
