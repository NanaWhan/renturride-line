import twilio from 'twilio';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreditCheck, OUT_OF_CREDIT, type Balance } from '../src/guards.js';
import { buildServer } from '../src/server.js';
import { accountBalance } from '../src/twilio/calls.js';
import { testConfig } from './helpers.js';

const usd = (amount: number, currency = 'USD'): Balance => ({ amount, currency });

describe('CreditCheck', () => {
  afterEach(() => vi.useRealTimers());

  it('refusesWhenTheCreditCannotCoverOneBooking', async () => {
    for (const [amount, out] of [
      [3.9, false],
      [0.35, false],
      [0.34, true],
      [0, true],
      [-0.2, true],
    ] as const) {
      expect(await new CreditCheck({ balance: async () => usd(amount) }).isOut(0)).toBe(out);
    }
  });

  it('letsCallsThroughWhenTheBalanceIsUnknown', async () => {
    const onError = vi.fn();
    expect(await new CreditCheck({}).isOut(0)).toBe(false);
    expect(await new CreditCheck({ balance: async () => usd(Number.NaN) }).isOut(0)).toBe(false);
    expect(await new CreditCheck({ balance: async () => usd(0, 'EUR') }).isOut(0)).toBe(false);
    expect(await new CreditCheck({ balance: async () => Promise.reject(new Error('down')), onError }).isOut(0)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('readsTheBalanceAtMostOnceAMinute', async () => {
    const balance = vi.fn(async () => usd(5));
    const credit = new CreditCheck({ balance });
    await Promise.all([credit.isOut(0), credit.isOut(0)]);
    await credit.isOut(59_999);
    expect(balance).toHaveBeenCalledTimes(1);
    balance.mockResolvedValue(usd(0));
    expect(await credit.isOut(60_000)).toBe(true);
    expect(balance).toHaveBeenCalledTimes(2);
  });

  it('waitsAMinuteBeforeAskingAgainAfterAFailedRead', async () => {
    const balance = vi.fn(async () => usd(0)).mockRejectedValueOnce(new Error('down'));
    const credit = new CreditCheck({ balance });
    expect(await credit.isOut(0)).toBe(false);
    expect(await credit.isOut(59_999)).toBe(false);
    expect(balance).toHaveBeenCalledTimes(1);
    expect(await credit.isOut(60_000)).toBe(true);
  });

  it('doesNotKeepACallerWaitingForASlowAnswer', async () => {
    let answer: (value: Balance) => void = () => undefined;
    const balance = vi.fn(() => new Promise<Balance>((resolve) => (answer = resolve)));
    const credit = new CreditCheck({ balance, waitMs: 5 });
    expect(await credit.isOut(0)).toBe(false);
    answer(usd(0));
    expect(await credit.isOut(1)).toBe(false);
    expect(balance).toHaveBeenCalledTimes(1);
  });
});

describe('accountBalance', () => {
  it('readsTheAmountAsANumber', async () => {
    expect(await accountBalance(testConfig(), async () => ({ balance: '3.8995', currency: 'USD' }))()).toEqual(usd(3.8995));
  });
});

describe('a line with no phone credit left', () => {
  const cfg = testConfig({
    TWILIO_API_KEY: 'SK00000000000000000000000000000000',
    TWILIO_API_SECRET: 'test-api-secret',
    TWILIO_TWIML_APP_SID: 'AP00000000000000000000000000000000',
  });

  async function line(amount: number) {
    const logEvent = vi.fn();
    const app = await buildServer(cfg, { logEvent, waker: { wake: () => undefined } as never, balance: async () => usd(amount) });
    const post = async (path: string, From: string) => {
      const body = { CallSid: 'CA1', From };
      const signature = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${path}`, body);
      const res = await app.inject({
        method: 'POST',
        url: path,
        headers: { 'x-twilio-signature': signature, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(body).toString(),
      });
      return res.body;
    };
    const token = (query: string) => app.inject({ method: 'GET', url: `/token?${query}` });
    return { app, logEvent, post, token };
  }

  it('tellsThePageBeforeACallIsPlaced', async () => {
    const { app, token, logEvent } = await line(0.1);
    const refused = await token('role=renter&placing=1');
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual({ error: 'out_of_credit' });
    expect(logEvent).toHaveBeenCalledWith({ event: 'out_of_credit', role: 'renter' });
    expect((await token('role=renter')).statusCode).toBe(200);
    await app.close();
  });

  it('tellsPhoneAndPageCallersPlainly', async () => {
    const { app, post } = await line(0.1);
    for (const [path, from] of [
      ['/voice/incoming', '+233244000000'],
      ['/voice/client', 'client:renter-0123abcd'],
    ] as const) {
      const said = await post(path, from);
      expect(said).toContain(`<Say>${OUT_OF_CREDIT}</Say><Hangup/>`);
      expect(said).not.toContain('<ConversationRelay');
    }
    await app.close();
  });

  it('answersAsUsualWithEnoughCredit', async () => {
    const { app, post, token } = await line(1);
    expect(await post('/voice/incoming', '+233244000000')).toContain('<ConversationRelay');
    expect((await token('role=renter&placing=1')).statusCode).toBe(200);
    await app.close();
  });
});
