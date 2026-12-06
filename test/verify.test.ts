import twilio from 'twilio';
import { describe, expect, it } from 'vitest';
import { isValidTwilioRequest } from '../src/twilio/verify.js';
import { testConfig } from './helpers.js';

describe('isValidTwilioRequest', () => {
  const cfg = testConfig();
  const url = 'https://voice.example.test/voice/incoming';
  const params = { CallSid: 'CA123', From: '+233244000000' };
  const signature = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, url, params);

  it('accepts a correctly signed request', () => {
    expect(isValidTwilioRequest(cfg, url, params, signature)).toBe(true);
  });

  it('rejects tampered params', () => {
    expect(isValidTwilioRequest(cfg, url, { ...params, From: '+233200000000' }, signature)).toBe(false);
  });

  it('rejects a missing signature', () => {
    expect(isValidTwilioRequest(cfg, url, params, undefined)).toBe(false);
  });
});
