import { describe, expect, it } from 'vitest';
import { CallRateLimiter } from '../src/guards.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

const demoEnv = {
  TWILIO_API_KEY: 'SK00000000000000000000000000000000',
  TWILIO_API_SECRET: 'test-api-secret',
  TWILIO_TWIML_APP_SID: 'AP00000000000000000000000000000000',
};

async function tokenStatuses(env: NodeJS.ProcessEnv, requests: { remoteAddress: string; header?: string }[]) {
  const app = await buildServer(testConfig({ ...demoEnv, ...env }), { tokenLimiter: new CallRateLimiter(1) });
  const codes: number[] = [];
  for (const r of requests) {
    const res = await app.inject({
      method: 'GET',
      url: '/token?role=renter',
      remoteAddress: r.remoteAddress,
      headers: r.header === undefined ? {} : { 'fly-client-ip': r.header },
    });
    codes.push(res.statusCode);
  }
  await app.close();
  return codes;
}

describe('client IP for the token limit', () => {
  it('usesConfiguredHeaderBehindProxy', async () => {
    const codes = await tokenStatuses({ CLIENT_IP_HEADER: 'fly-client-ip' }, [
      { remoteAddress: '10.0.0.1', header: '41.66.1.1' },
      { remoteAddress: '10.0.0.1', header: '41.66.2.2' },
      { remoteAddress: '10.0.0.1', header: '41.66.1.1' },
    ]);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('ignoresTheHeaderWhenNotConfigured', async () => {
    const codes = await tokenStatuses({}, [
      { remoteAddress: '41.66.1.1', header: '1.1.1.1' },
      { remoteAddress: '41.66.1.1', header: '2.2.2.2' },
    ]);
    expect(codes).toEqual([200, 429]);
  });

  it('fallsBackToSocketAddressWhenHeaderMissing', async () => {
    const codes = await tokenStatuses({ CLIENT_IP_HEADER: 'fly-client-ip' }, [
      { remoteAddress: '41.66.1.1' },
      { remoteAddress: '41.66.3.3' },
      { remoteAddress: '41.66.1.1' },
    ]);
    expect(codes).toEqual([200, 200, 429]);
  });
});
