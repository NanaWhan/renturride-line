import twilio from 'twilio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAILY_LIMIT_REACHED, DailyCallLimit } from '../src/guards.js';
import { buildServer } from '../src/server.js';
import { inboundCallsSince, type ListCalls } from '../src/twilio/calls.js';
import { testConfig } from './helpers.js';

const NOON = Date.UTC(2027, 1, 5, 12);
const MIDNIGHT = Date.UTC(2027, 1, 6);

describe('DailyCallLimit', () => {
  afterEach(() => vi.useRealTimers());

  it('allowsCallsUpToTheLimitThenRefuses', async () => {
    const daily = new DailyCallLimit(2);
    expect(await daily.isFull(NOON)).toBe(false);
    expect(await daily.allow('CA1', NOON)).toBe(true);
    expect(await daily.allow('CA2', NOON)).toBe(true);
    expect(await daily.isFull(NOON)).toBe(true);
    expect(await daily.allow('CA3', NOON)).toBe(false);
  });

  it('countsACallOnceWhenTwilioAsksTwice', async () => {
    const daily = new DailyCallLimit(2);
    for (let i = 0; i < 3; i++) expect(await daily.allow('CA1', NOON)).toBe(true);
    expect(await daily.allow('CA2', NOON)).toBe(true);
    expect(await daily.allow('CA1', NOON)).toBe(true);
    expect(await daily.allow('CA3', NOON)).toBe(false);
  });

  it('startsAgainAtMidnightUtc', async () => {
    const callsSince = vi.fn(async (since: Date) => (since.getTime() === MIDNIGHT ? [] : ['CA1']));
    const daily = new DailyCallLimit(1, { callsSince });
    expect(await daily.allow('CA2', MIDNIGHT - 1)).toBe(false);
    expect(await daily.allow('CA2', MIDNIGHT)).toBe(true);
    expect(callsSince.mock.calls.map(([since]) => since.toISOString())).toEqual(['2027-02-05T00:00:00.000Z', '2027-02-06T00:00:00.000Z']);
  });

  it('remembersTodaysCallsAfterARestart', async () => {
    const callsSince = vi.fn(async () => ['CA1', 'CA2']);
    const daily = new DailyCallLimit(3, { callsSince });
    expect(await daily.allow('CA3', NOON)).toBe(true);
    expect(await daily.allow('CA4', NOON)).toBe(false);
    expect(callsSince).toHaveBeenCalledTimes(1);
  });

  it('doesNotCountTheCallBeingAnsweredTwice', async () => {
    const daily = new DailyCallLimit(2, { callsSince: async () => ['CA1', 'CA2'] });
    expect(await daily.allow('CA2', NOON)).toBe(true);
    expect(await daily.allow('CA3', NOON)).toBe(false);
  });

  it('answersWithoutTheOldCountWhenTwilioIsSlowThenAddsIt', async () => {
    vi.useFakeTimers({ now: NOON });
    const callsSince = () => new Promise<string[]>((resolve) => setTimeout(() => resolve(['CA1', 'CA2']), 5000));
    const daily = new DailyCallLimit(2, { callsSince });
    const answer = daily.allow('CA3');
    await vi.advanceTimersByTimeAsync(1500);
    expect(await answer).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await daily.allow('CA4')).toBe(false);
  });

  it('keepsCountingAndTriesAgainWhenTwilioCannotBeAsked', async () => {
    const callsSince = vi.fn(async (): Promise<string[]> => ['CA1']).mockRejectedValueOnce(new Error('down'));
    const onError = vi.fn();
    const daily = new DailyCallLimit(2, { callsSince, onError });
    expect(await daily.allow('CA2', NOON)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(await daily.allow('CA3', NOON)).toBe(false);
  });

  it('dropsACountThatArrivesAfterMidnight', async () => {
    let finish: (calls: string[]) => void = () => undefined;
    const callsSince = vi.fn(async (): Promise<string[]> => []).mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const daily = new DailyCallLimit(1, { callsSince, waitMs: 5 });
    expect(await daily.isFull(MIDNIGHT - 1)).toBe(false);
    expect(await daily.isFull(MIDNIGHT)).toBe(false);
    finish(['CA1']);
    await Promise.resolve();
    expect(await daily.allow('CA2', MIDNIGHT)).toBe(true);
  });
});

describe('inboundCallsSince', () => {
  it('listsOnlyCallsPeopleMadeToUs', async () => {
    const list = vi.fn<ListCalls>(async () => [
      { sid: 'CA1', direction: 'inbound' },
      { sid: 'CA2', direction: 'outbound-api' },
      { sid: 'CA3', direction: 'inbound' },
    ]);
    const since = new Date(MIDNIGHT);
    expect(await inboundCallsSince(testConfig(), list)(since)).toEqual(['CA1', 'CA3']);
    expect(list).toHaveBeenCalledWith({ startTimeAfter: since, limit: 200 });
  });
});

describe('the daily limit on the line', () => {
  const cfg = testConfig({
    DAILY_CALL_LIMIT: '2',
    TWILIO_API_KEY: 'SK00000000000000000000000000000000',
    TWILIO_API_SECRET: 'test-api-secret',
    TWILIO_TWIML_APP_SID: 'AP00000000000000000000000000000000',
  });

  async function line(callsSince?: (since: Date) => Promise<string[]>) {
    const logEvent = vi.fn();
    const app = await buildServer(cfg, { logEvent, waker: { wake: () => undefined } as never, ...(callsSince ? { callsSince } : {}) });
    const post = async (path: string, CallSid: string, From: string) => {
      const body = { CallSid, From };
      const signature = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${path}`, body);
      const res = await app.inject({
        method: 'POST',
        url: path,
        headers: { 'x-twilio-signature': signature, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(body).toString(),
      });
      expect(res.statusCode).toBe(200);
      return res.body;
    };
    const token = (query: string) => app.inject({ method: 'GET', url: `/token?${query}` });
    return { app, logEvent, post, token };
  }

  it('countsPhoneAndPageCallsTogether', async () => {
    const { app, post, logEvent } = await line();
    expect(await post('/voice/incoming', 'CA1', '+233244000000')).toContain('<ConversationRelay');
    expect(await post('/voice/client', 'CA2', 'client:renter-0123abcd')).toContain('<ConversationRelay');
    for (const [path, from] of [
      ['/voice/incoming', '+233244111111'],
      ['/voice/client', 'client:renter-89abcdef'],
    ] as const) {
      const refused = await post(path, `CA${from}`, from);
      expect(refused).toContain(`<Say>${DAILY_LIMIT_REACHED}</Say><Hangup/>`);
      expect(refused).not.toContain('<ConversationRelay');
      expect(refused).not.toContain('<Recording');
    }
    expect(logEvent).toHaveBeenCalledWith({ event: 'daily_limit_reached', callSid: 'CA+233244111111' });
    await app.close();
  });

  it('refusesThePageBeforeACallIsPlaced', async () => {
    const { app, token } = await line(async () => ['CA1', 'CA2']);
    const refused = await token('role=renter&pair=0123abcd&placing=1');
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ error: 'daily_limit' });
    await app.close();
  });

  it('stillGivesTokensForCallsAlreadyRunningAndForTheOwner', async () => {
    const { app, token } = await line(async () => ['CA1', 'CA2']);
    expect((await token('role=renter&pair=0123abcd')).statusCode).toBe(200);
    expect((await token('role=owner&pair=0123abcd')).statusCode).toBe(200);
    await app.close();
  });

  it('letsThePageCallWhileThereIsRoom', async () => {
    const { app, token } = await line(async () => ['CA1']);
    expect((await token('role=renter&placing=1')).statusCode).toBe(200);
    await app.close();
  });

  it('logsWhenTodaysCallsCannotBeCounted', async () => {
    const { app, post, logEvent } = await line(async () => Promise.reject(new Error('down')));
    expect(await post('/voice/incoming', 'CA1', '+233244000000')).toContain('<ConversationRelay');
    expect(logEvent).toHaveBeenCalledWith({ event: 'daily_count_failed', message: expect.stringContaining('down') });
    await app.close();
  });

  it('allowsEightCallsADayUnlessToldOtherwise', () => {
    expect(testConfig().DAILY_CALL_LIMIT).toBe(8);
    expect(cfg.DAILY_CALL_LIMIT).toBe(2);
    for (const bad of ['0', '-1', '2.5', 'many', '']) expect(() => testConfig({ DAILY_CALL_LIMIT: bad })).toThrow('DAILY_CALL_LIMIT');
  });
});
