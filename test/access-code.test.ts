import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallRateLimiter } from '../src/guards.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

const CODE = 'TEST-CODE-1';
const demoEnv = {
  TWILIO_API_KEY: 'SK00000000000000000000000000000000',
  TWILIO_API_SECRET: 'test-api-secret',
  TWILIO_TWIML_APP_SID: 'AP00000000000000000000000000000000',
};

function voiceGrant(token: string) {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
  return payload.grants.voice as { incoming?: { allow: boolean }; outgoing?: { application_sid: string } };
}

describe('the access code for live calls', () => {
  let close: () => Promise<unknown> = () => Promise.resolve();
  afterEach(() => close());

  async function line(env: NodeJS.ProcessEnv = { DEMO_ACCESS_CODE: CODE }, tokenLimiter = new CallRateLimiter(60)) {
    const logEvent = vi.fn();
    const app = await buildServer(testConfig({ ...demoEnv, ...env }), { logEvent, tokenLimiter });
    close = () => app.close();
    const token = (query: string, code?: string) =>
      app.inject({ method: 'GET', url: `/token?${query}`, headers: code === undefined ? {} : { 'x-access-code': code } });
    return { token, logEvent };
  }

  it('opensThePageWithATokenThatCannotPlaceCalls', async () => {
    const { token } = await line();
    const res = await token('role=renter');
    expect(res.statusCode).toBe(200);
    expect(res.json().codeNeeded).toBe(true);
    expect(voiceGrant(res.json().token)).toEqual({ incoming: { allow: true } });
  });

  it('refusesToPlaceACallWithoutTheCode', async () => {
    const { token, logEvent } = await line();
    for (const code of [undefined, '', '   ']) {
      const res = await token('role=renter&pair=0123abcd&placing=1', code);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'access_code' });
    }
    expect(logEvent).toHaveBeenCalledWith({ event: 'access_code_refused', role: 'renter' });
  });

  it('refusesAWrongCodeWhetherOrNotACallIsPlaced', async () => {
    const { token, logEvent } = await line();
    for (const query of ['role=renter', 'role=renter&placing=1']) {
      for (const code of ['TEST-CODE-2', 'TEST-CODE', `${CODE}1`]) {
        const res = await token(query, code);
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ error: 'access_code' });
      }
    }
    expect(JSON.stringify(logEvent.mock.calls)).not.toContain('TEST-CODE');
  });

  it('allowsCallsWithTheRightCodeHoweverItIsTyped', async () => {
    const { token } = await line();
    for (const code of [CODE, 'test-code-1', '  Test-Code-1 ']) {
      const res = await token('role=renter&placing=1', code);
      expect(res.statusCode).toBe(200);
      expect(res.json().codeNeeded).toBeUndefined();
      expect(voiceGrant(res.json().token).outgoing?.application_sid).toBe(demoEnv.TWILIO_TWIML_APP_SID);
    }
  });

  it('neverServesAnOldPageWithANewScript', async () => {
    const app = await buildServer(testConfig(demoEnv));
    close = () => app.close();
    for (const url of ['/demo', '/demo.js']) expect((await app.inject({ method: 'GET', url })).headers['cache-control']).toBe('no-cache');
  });

  it('letsTheOwnerPhoneRingWithoutACode', async () => {
    const { token } = await line();
    const res = await token('role=owner&pair=0123abcd');
    expect(res.statusCode).toBe(200);
    expect(voiceGrant(res.json().token)).toEqual({ incoming: { allow: true } });
  });

  it('countsGuessesInTheHourlyLimit', async () => {
    const { token } = await line({ DEMO_ACCESS_CODE: CODE }, new CallRateLimiter(3));
    for (let i = 0; i < 3; i++) expect((await token('role=renter&placing=1', `guess-${i}`)).statusCode).toBe(401);
    const blocked = await token('role=renter&placing=1', CODE);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: 'rate_limited' });
  });

  it('stillLetsAJudgeCallWhenOthersOnTheNetworkOpenedThePageManyTimes', async () => {
    const { token } = await line({ DEMO_ACCESS_CODE: CODE }, new CallRateLimiter(3));
    for (let i = 0; i < 3; i++) expect((await token('role=renter')).statusCode).toBe(200);
    expect((await token('role=renter')).statusCode).toBe(429);
    expect((await token('role=renter&placing=1', CODE)).statusCode).toBe(200);
  });

  it('countsGuessesMadeWithoutPlacingACallToo', async () => {
    const { token } = await line({ DEMO_ACCESS_CODE: CODE }, new CallRateLimiter(3));
    for (const query of ['role=renter', 'role=renter&placing=1', 'role=renter'])
      expect((await token(query, 'guess-00')).statusCode).toBe(401);
    expect((await token('role=renter&placing=1', CODE)).statusCode).toBe(429);
  });

  it('asksForNoCodeWhenNoneIsSet', async () => {
    for (const env of [{}, { DEMO_ACCESS_CODE: '' }, { DEMO_ACCESS_CODE: '  ' }]) {
      const { token } = await line(env);
      const res = await token('role=renter&placing=1');
      expect(res.statusCode).toBe(200);
      expect(res.json().codeNeeded).toBeUndefined();
      expect(voiceGrant(res.json().token).outgoing?.application_sid).toBe(demoEnv.TWILIO_TWIML_APP_SID);
      await close();
    }
  });

  it('refusesToStartWithACodeThePageCannotSend', () => {
    for (const bad of ['short12', 'x'.repeat(65), 'judges\u{1F511}12', 'code\n12345']) {
      expect(() => testConfig({ DEMO_ACCESS_CODE: bad })).toThrow('DEMO_ACCESS_CODE');
    }
    expect(testConfig({ DEMO_ACCESS_CODE: 'x'.repeat(64) }).DEMO_ACCESS_CODE).toHaveLength(64);
    expect(testConfig({ DEMO_ACCESS_CODE: ' 12345678 ' }).DEMO_ACCESS_CODE).toBe('12345678');
  });
});
