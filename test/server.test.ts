import twilio from 'twilio';
import { afterAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

describe('server', async () => {
  const cfg = testConfig();
  const app = await buildServer(cfg);
  afterAll(() => app.close());

  it('reports health', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.json()).toEqual({ ok: true });
  });

  it('answers a signed incoming call with Conversation Relay TwiML', async () => {
    const body = { CallSid: 'CA1', From: '+233244000000' };
    const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, 'https://voice.example.test/voice/incoming', body);
    const res = await app.inject({
      method: 'POST',
      url: '/voice/incoming',
      headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(body).toString(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/xml');
    expect(res.body).toContain('<ConversationRelay');
  });

  it('refuses an unsigned incoming call', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/voice/incoming',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'CallSid=CA1',
    });
    expect(res.statusCode).toBe(403);
  });
});
