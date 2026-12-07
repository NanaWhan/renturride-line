import twilio from 'twilio';
import { describe, expect, it } from 'vitest';
import { CallRateLimiter, TOO_MANY_CALLS } from '../src/guards.js';
import { ReplayProvider } from '../src/llm/replay.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

const HOUR = 60 * 60 * 1000;

describe('CallRateLimiter', () => {
  it('allowsFiveCallsAnHourPerCaller', () => {
    const limiter = new CallRateLimiter();
    for (let i = 0; i < 5; i++) expect(limiter.allow('+233244000000', i * 1000)).toBe(true);
    expect(limiter.allow('+233244000000', 6000)).toBe(false);
    expect(limiter.allow('+233244999999', 6000)).toBe(true);
  });

  it('refusedCallsDoNotCountAndTheWindowRolls', () => {
    const limiter = new CallRateLimiter();
    for (let i = 0; i < 5; i++) limiter.allow('c', i * 1000);
    for (let i = 0; i < 10; i++) expect(limiter.allow('c', 10000 + i)).toBe(false);
    expect(limiter.allow('c', HOUR - 1)).toBe(false);
    expect(limiter.allow('c', HOUR)).toBe(true);
    expect(limiter.allow('c', HOUR + 1)).toBe(false);
    expect(limiter.allow('c', HOUR + 1000)).toBe(true);
  });
});

describe('/voice/incoming rate limit', () => {
  it('sixthCallInHourRefused', async () => {
    const cfg = testConfig();
    const app = await buildServer(cfg, { provider: new ReplayProvider([]) });
    const call = (from: string) => {
      const body = { CallSid: 'CA1', From: from };
      const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, 'https://voice.example.test/voice/incoming', body);
      return app.inject({
        method: 'POST',
        url: '/voice/incoming',
        headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(body).toString(),
      });
    };
    for (let i = 0; i < 5; i++) expect((await call('+233244000000')).body).toContain('<ConversationRelay');
    const sixth = await call('+233244000000');
    expect(sixth.statusCode).toBe(200);
    expect(sixth.body).toContain(`<Say>${TOO_MANY_CALLS}</Say><Hangup/>`);
    expect(sixth.body).not.toContain('ConversationRelay');
    expect((await call('+233244111111')).body).toContain('<ConversationRelay');
    await app.close();
  });
});

describe('/ws signature', () => {
  it('wsUpgradeSignedForAnotherUrlRefused', async () => {
    const cfg = testConfig();
    const app = await buildServer(cfg, { provider: new ReplayProvider([]) });
    await app.ready();
    const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, 'wss://evil.example.test/ws', {});
    await expect(app.injectWS('/ws', { headers: { 'x-twilio-signature': sig } })).rejects.toThrow();
    await app.close();
  });
});
