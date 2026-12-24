import { createHmac } from 'node:crypto';
import twilio from 'twilio';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Result } from '../src/backend/client.js';
import { Coordinator } from '../src/coordinator.js';
import type { LinkWay } from '../src/link-way.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';
import { ReplayProvider } from './llm/fakes.js';

const cfg = testConfig();

type Link = Result<{ paymentLink: string; expiresAt: string }>;

async function setup(options: { schedule?: boolean; link?: Link | 'throw'; linkWay?: LinkWay } = {}) {
  const order: string[] = [];
  const coordinator = new Coordinator({
    backend: {
      ownerAnswer: async (_id, body) => ({ ok: true, value: { holdStatus: body.outcome === 'no_answer' ? 'waiting' : 'owner_confirmed' } }),
      paymentLink: async (id) => {
        order.push(`link:${id}`);
        if (options.link === 'throw') throw new Error('Backend returned 502');
        return options.link ?? { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-11T10:30:00Z' } };
      },
    },
    placeCall: async () => 'CA-owner-1',
    placeRenterCall: async (target, bookingId) => {
      order.push(`call:${target}:${bookingId}`);
      return 'CA-callback-1';
    },
    log: () => undefined,
  });
  const answer = coordinator.requestOwnerAnswer(
    {
      bookingId: 'b1',
      renterCallSid: 'CA-renter',
      ownerTarget: '+233244000001',
      car: 'Toyota Corolla 2019',
      start: '2026-12-11T10:00:00Z',
      end: '2026-12-13T18:00:00Z',
      area: 'East Legon',
      ...(options.linkWay ? { linkWay: options.linkWay } : {}),
    },
    60000,
  );
  await new Promise((r) => setTimeout(r, 0));
  await coordinator.resolve('b1', { outcome: 'no_answer' });
  await answer;
  if (options.schedule !== false) coordinator.scheduleCallback('b1', '+233244123456');
  const app = await buildServer(cfg, { provider: new ReplayProvider([]), coordinator });
  return { app, coordinator, order };
}

function sign(body: string, secret = cfg.VOICE_CALLBACK_SECRET): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

function postAnswer(app: FastifyInstance, body: string, signature: string | null = sign(body)) {
  return app.inject({
    method: 'POST',
    url: '/backend/owner-answer',
    headers: { 'content-type': 'application/json', ...(signature !== null ? { 'x-signature': signature } : {}) },
    payload: body,
  });
}

function callbackTwiml(app: FastifyInstance, bookingId: string) {
  const params = { CallSid: 'CA-callback-1' };
  const path = `/voice/callback?bookingId=${bookingId}`;
  const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${path}`, params);
  return app.inject({
    method: 'POST',
    url: path,
    headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(params).toString(),
  });
}

const yes = JSON.stringify({ bookingId: 'b1', outcome: 'yes' });
const no = JSON.stringify({ bookingId: 'b1', outcome: 'no' });

let open: FastifyInstance | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe('POST /backend/owner-answer', () => {
  it('rejectsBadSignature', async () => {
    const { app, order } = await setup();
    open = app;
    expect((await postAnswer(app, yes, sign(yes, 'wrong-secret'))).statusCode).toBe(401);
    expect((await postAnswer(app, yes, sign(no))).statusCode).toBe(401);
    expect((await postAnswer(app, yes, 'zz')).statusCode).toBe(401);
    expect((await postAnswer(app, yes, null)).statusCode).toBe(401);
    expect(order).toEqual([]);
  });

  it('rejectsSignedBadBody', async () => {
    const { app, order } = await setup();
    open = app;
    const body = JSON.stringify({ bookingId: 'b1', outcome: 'maybe' });
    expect((await postAnswer(app, body)).statusCode).toBe(400);
    expect((await postAnswer(app, 'not json')).statusCode).toBe(400);
    expect(order).toEqual([]);
  });

  it('yesTriggersLinkThenCallback', async () => {
    const { app, order } = await setup();
    open = app;
    expect((await postAnswer(app, yes)).statusCode).toBe(204);
    expect(order).toEqual(['link:b1', 'call:+233244123456:b1']);
    const twiml = await callbackTwiml(app, 'b1');
    expect(twiml.body).toContain(
      'welcomeGreeting="Hi, it&apos;s the RentUrRide AI assistant. This call is recorded. Good news, the owner confirmed your Toyota Corolla 2019. I&apos;ve texted you the payment link.',
    );
    expect(twiml.body).toContain('<Parameter name="role" value="renter"/>');
    expect(twiml.body).toContain('<Parameter name="callerPhone" value="+233244123456"/>');
  });

  it.each([
    ['page', 'Your payment link is in the messages on your phone screen.'],
    ['none', 'I can&apos;t text the payment link to a number outside Ghana, sorry.'],
  ] as const)('neverClaimsATextWhenTheLinkGoesBy: %s', async (linkWay, expected) => {
    const { app } = await setup({ linkWay });
    open = app;
    expect((await postAnswer(app, yes)).statusCode).toBe(204);
    const twiml = await callbackTwiml(app, 'b1');
    expect(twiml.body).toContain(`Good news, the owner confirmed your Toyota Corolla 2019. ${expected} Anything else I can help with?`);
    expect(twiml.body).not.toContain('texted you');
  });

  it('noTriggersSorryCallback', async () => {
    const { app, order } = await setup();
    open = app;
    expect((await postAnswer(app, no)).statusCode).toBe(204);
    expect(order).toEqual(['call:+233244123456:b1']);
    const twiml = await callbackTwiml(app, 'b1');
    expect(twiml.body).toContain(
      'Sorry, the owner said the Toyota Corolla 2019 isn&apos;t free. Would you like me to look for another car?',
    );
  });

  it('expiredHoldGivesSorryCallback', async () => {
    const { app, order } = await setup({ link: { ok: false, code: 'hold_expired' } });
    open = app;
    await postAnswer(app, yes);
    expect(order).toEqual(['link:b1', 'call:+233244123456:b1']);
    const body = (await callbackTwiml(app, 'b1')).body;
    expect(body).toContain('your hold on the Toyota Corolla 2019 ran out before the owner answered');
    expect(body).not.toContain('couldn&apos;t send the payment link');
  });

  it('linkThatThrowsGivesCallThisNumberAgainCallback', async () => {
    const { app, order } = await setup({ link: 'throw' });
    open = app;
    expect((await postAnswer(app, yes)).statusCode).toBe(204);
    expect(order).toEqual(['link:b1', 'call:+233244123456:b1']);
    const body = (await callbackTwiml(app, 'b1')).body;
    expect(body).toContain(
      'Good news, the owner confirmed your Toyota Corolla 2019, but I couldn&apos;t send the payment link just now. Please call this number again and I&apos;ll send it.',
    );
    expect(body).not.toContain('ran out before the owner answered');
  });

  it('yesWithoutACallbackTextsOnceWithoutCalling', async () => {
    const { app, order } = await setup({ schedule: false });
    open = app;
    expect((await postAnswer(app, yes)).statusCode).toBe(204);
    expect((await postAnswer(app, yes)).statusCode).toBe(204);
    expect(order).toEqual(['link:b1']);
    expect((await callbackTwiml(app, 'b1')).body).toContain('<Hangup/>');
  });

  it('unknownBookingDoesNothing', async () => {
    const { app, order } = await setup();
    open = app;
    const body = JSON.stringify({ bookingId: 'other', outcome: 'yes' });
    expect((await postAnswer(app, body)).statusCode).toBe(204);
    expect(order).toEqual([]);
  });

  it('secondAnswerDoesNotCallTwice', async () => {
    const { app, order } = await setup();
    open = app;
    await postAnswer(app, yes);
    await postAnswer(app, yes);
    expect(order.filter((o) => o.startsWith('call:'))).toHaveLength(1);
  });

  it('callbackTwimlRefusesUnsigned', async () => {
    const { app } = await setup();
    open = app;
    const res = await app.inject({
      method: 'POST',
      url: '/voice/callback?bookingId=b1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'CallSid=x',
    });
    expect(res.statusCode).toBe(403);
  });
});
