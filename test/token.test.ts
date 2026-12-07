import twilio from 'twilio';
import { afterAll, describe, expect, it } from 'vitest';
import { CallRateLimiter } from '../src/guards.js';
import { buildServer } from '../src/server.js';
import { demoConfigured, voiceToken } from '../src/twilio/token.js';
import { testConfig } from './helpers.js';

const demoEnv = {
  TWILIO_API_KEY: 'SK00000000000000000000000000000000',
  TWILIO_API_SECRET: 'test-api-secret',
  TWILIO_TWIML_APP_SID: 'AP00000000000000000000000000000000',
};

function decode(token: string): Record<string, any> {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
}

function signedForm(cfg: ReturnType<typeof testConfig>, path: string, body: Record<string, string>) {
  const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${path}`, body);
  return {
    method: 'POST' as const,
    url: path,
    headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(body).toString(),
  };
}

describe('voiceToken', () => {
  const cfg = testConfig(demoEnv);

  it('tokenHasVoiceGrantAndOwnerIdentity', () => {
    const { token, identity } = voiceToken(cfg, 'owner', '0123abcd');
    const payload = decode(token);
    expect(identity).toBe('owner-0123abcd');
    expect(payload.grants.identity).toBe('owner-0123abcd');
    expect(payload.grants.voice.incoming.allow).toBe(true);
    expect(payload.grants.voice.outgoing).toBeUndefined();
    expect(payload.exp - payload.iat).toBe(3600);
    expect(payload.sub).toBe(cfg.TWILIO_ACCOUNT_SID);
    expect(payload.iss).toBe(demoEnv.TWILIO_API_KEY);
  });

  it('renterTokenAllowsIncomingSoTheCallBackCanRing', () => {
    const payload = decode(voiceToken(cfg, 'renter', '0123abcd').token);
    expect(payload.grants.voice.incoming.allow).toBe(true);
    expect(payload.grants.voice.outgoing.application_sid).toBe(demoEnv.TWILIO_TWIML_APP_SID);
  });

  it('renterTokenHasOutgoingAppAndRandomIdentity', () => {
    const first = voiceToken(cfg, 'renter', '0123abcd');
    const second = voiceToken(cfg, 'renter', '89abcdef');
    const payload = decode(first.token);
    expect(first.identity).toBe('renter-0123abcd');
    expect(payload.grants.identity).toBe(first.identity);
    expect(payload.grants.voice.outgoing.application_sid).toBe(demoEnv.TWILIO_TWIML_APP_SID);
    expect(second.identity).not.toBe(first.identity);
  });

  it('demoConfiguredNeedsAllThreeValues', () => {
    expect(demoConfigured(cfg)).toBe(true);
    expect(demoConfigured(testConfig())).toBe(false);
    expect(demoConfigured(testConfig({ ...demoEnv, TWILIO_API_KEY: undefined }))).toBe(false);
    expect(demoConfigured(testConfig({ ...demoEnv, TWILIO_API_SECRET: undefined }))).toBe(false);
    expect(demoConfigured(testConfig({ ...demoEnv, TWILIO_TWIML_APP_SID: undefined }))).toBe(false);
  });
});

describe('GET /token', () => {
  it('tokenNotConfiguredIs503', async () => {
    const app = await buildServer(testConfig());
    const res = await app.inject({ method: 'GET', url: '/token?role=renter' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'demo_not_configured' });
    await app.close();
  });

  it('returnsATokenWithNoStore', async () => {
    const app = await buildServer(testConfig(demoEnv));
    const res = await app.inject({ method: 'GET', url: '/token?role=owner&pair=0123abcd' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().identity).toBe('owner-0123abcd');
    expect(res.json().pair).toBe('0123abcd');
    expect(decode(res.json().token).grants.identity).toBe('owner-0123abcd');
    await app.close();
  });

  it('ownerTokenIdentityFollowsPair', async () => {
    const app = await buildServer(testConfig(demoEnv));
    for (const pair of ['0123abcd', '89abcdef']) {
      const res = await app.inject({ method: 'GET', url: `/token?role=owner&pair=${pair}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().identity).toBe(`owner-${pair}`);
      expect(res.json().pair).toBe(pair);
      expect(decode(res.json().token).grants.identity).toBe(`owner-${pair}`);
    }
    await app.close();
  });

  it('ownerTokenWithoutPairIs400', async () => {
    const app = await buildServer(testConfig(demoEnv));
    for (const url of ['/token?role=owner', '/token?role=owner&pair=']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'bad_pair' });
    }
    await app.close();
  });

  it('malformedPairIs400', async () => {
    const app = await buildServer(testConfig(demoEnv));
    for (const role of ['owner', 'renter']) {
      for (const pair of ['ABCDEF12', 'abc', '../x', '0123abcd9', '0123abcg']) {
        const res = await app.inject({ method: 'GET', url: `/token?role=${role}&pair=${encodeURIComponent(pair)}` });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: 'bad_pair' });
      }
    }
    await app.close();
  });

  it('renterTokenKeepsGivenPair', async () => {
    const app = await buildServer(testConfig(demoEnv));
    const res = await app.inject({ method: 'GET', url: '/token?role=renter&pair=0123abcd' });
    expect(res.statusCode).toBe(200);
    expect(res.json().pair).toBe('0123abcd');
    expect(res.json().identity).toBe('renter-0123abcd');
    expect(decode(res.json().token).grants.identity).toBe('renter-0123abcd');
    await app.close();
  });

  it('renterTokenWithoutPairGetsNewPair', async () => {
    const app = await buildServer(testConfig(demoEnv));
    const first = (await app.inject({ method: 'GET', url: '/token?role=renter' })).json();
    const second = (await app.inject({ method: 'GET', url: '/token?role=renter' })).json();
    expect(first.pair).toMatch(/^[0-9a-f]{8}$/);
    expect(first.identity).toBe(`renter-${first.pair}`);
    expect(second.pair).not.toBe(first.pair);
    await app.close();
  });

  it('notConfiguredIsCheckedBeforePair', async () => {
    const app = await buildServer(testConfig());
    const res = await app.inject({ method: 'GET', url: '/token?role=owner&pair=bad' });
    expect(res.statusCode).toBe(503);
    await app.close();
  });

  it('badRoleIs400', async () => {
    const app = await buildServer(testConfig(demoEnv));
    for (const url of ['/token', '/token?role=admin', '/token?role=']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'bad_role' });
    }
    await app.close();
  });

  it('twentyFirstTokenFromSameIpIs429', async () => {
    const app = await buildServer(testConfig(demoEnv), { tokenLimiter: new CallRateLimiter(20) });
    const get = (remoteAddress: string) => app.inject({ method: 'GET', url: '/token?role=renter', remoteAddress });
    for (let i = 0; i < 20; i++) expect((await get('10.0.0.1')).statusCode).toBe(200);
    const blocked = await get('10.0.0.1');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: 'rate_limited' });
    expect((await get('10.0.0.2')).statusCode).toBe(200);
    await app.close();
  });

  it('defaultLimiterAllowsTwentyPerHour', async () => {
    const app = await buildServer(testConfig(demoEnv));
    for (let i = 0; i < 20; i++) expect((await app.inject({ method: 'GET', url: '/token?role=renter' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/token?role=renter' })).statusCode).toBe(429);
    await app.close();
  });
});

describe('POST /voice/client', () => {
  const cfg = testConfig(demoEnv);

  it('voiceClientUnsignedIs403', async () => {
    const app = await buildServer(cfg);
    const res = await app.inject({
      method: 'POST',
      url: '/voice/client',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'CallSid=CA1&From=client%3Arenter-0123abcd',
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('voiceClientFromRenterGetsOwnerDemoTarget', async () => {
    const app = await buildServer(cfg);
    const res = await app.inject(signedForm(cfg, '/voice/client', { CallSid: 'CA1', From: 'client:renter-0123abcd' }));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/xml');
    expect(res.body).toContain('<ConversationRelay');
    expect(res.body).toContain('<Parameter name="ownerTarget" value="client:owner-0123abcd"/>');
    expect(res.body).toContain('<Parameter name="callerName" value="Judge"/>');
    expect(res.body).toContain('<Parameter name="role" value="renter"/>');
    await app.close();
  });

  it('voiceClientRoutesOwnerToSamePair', async () => {
    const app = await buildServer(cfg);
    const first = await app.inject(signedForm(cfg, '/voice/client', { CallSid: 'CA1', From: 'client:renter-0123abcd' }));
    const second = await app.inject(signedForm(cfg, '/voice/client', { CallSid: 'CA2', From: 'client:renter-89abcdef' }));
    expect(first.body).toContain('value="client:owner-0123abcd"');
    expect(first.body).not.toContain('owner-89abcdef');
    expect(second.body).toContain('value="client:owner-89abcdef"');
    expect(second.body).not.toContain('owner-0123abcd');
    await app.close();
  });

  it('voiceClientFromPhoneNumberHangsUp', async () => {
    const app = await buildServer(cfg);
    for (const from of ['+233244000000', 'client:owner-0123abcd', 'client:renter-xyz', 'client:renter-0123abcd9', '']) {
      const res = await app.inject(signedForm(cfg, '/voice/client', { CallSid: 'CA1', From: from }));
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('this demo line only takes calls from the demo page');
      expect(res.body).toContain('<Hangup/>');
      expect(res.body).not.toContain('<ConversationRelay');
    }
    await app.close();
  });

  it('voiceClientSixthCallFromSameIdentityRefused', async () => {
    const app = await buildServer(cfg);
    const call = (from: string) => app.inject(signedForm(cfg, '/voice/client', { CallSid: 'CA1', From: from }));
    for (let i = 0; i < 5; i++) expect((await call('client:renter-0123abcd')).body).toContain('<ConversationRelay');
    const sixth = await call('client:renter-0123abcd');
    expect(sixth.body).toContain('too many calls');
    expect(sixth.body).toContain('<Hangup/>');
    expect((await call('client:renter-89abcdef')).body).toContain('<ConversationRelay');
    await app.close();
  });
});

describe('demo page', () => {
  const app$ = buildServer(testConfig());
  afterAll(async () => (await app$).close());

  it('demoPageServed', async () => {
    const app = await app$;
    const page = await app.inject({ method: 'GET', url: '/demo' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.body).toContain('AI assistant');
    const script = await app.inject({ method: 'GET', url: '/demo.js' });
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(script.body).toContain('Twilio.Device');
  });

  it('demoPageHasARenterAnswerButtonAndTheScriptListensForTheCallBack', async () => {
    const app = await app$;
    const page = await app.inject({ method: 'GET', url: '/demo' });
    expect(page.body).toMatch(/id="renter-incoming"[^>]*hidden/);
    expect(page.body).toContain('id="renter-answer"');
    const script = await app.inject({ method: 'GET', url: '/demo.js' });
    expect(script.body).toContain("renter.device.on('incoming'");
    expect(script.body).toContain('renter.device.unregister()');
  });

  it('demoPageHasNoInlineHandlers', async () => {
    const page = await (await app$).inject({ method: 'GET', url: '/demo' });
    expect(page.body).not.toMatch(/\son[a-z]+\s*=/i);
    expect(page.body).toContain('@twilio/voice-sdk@2.19.1');
  });
});
