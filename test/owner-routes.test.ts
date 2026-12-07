import twilio from 'twilio';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OwnerAnswerBody } from '../src/backend/client.js';
import { Coordinator } from '../src/coordinator.js';
import { ReplayProvider } from '../src/llm/replay.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

const cfg = testConfig();

async function setup() {
  const answers: OwnerAnswerBody[] = [];
  const links: string[] = [];
  const coordinator = new Coordinator({
    backend: {
      ownerAnswer: async (_id, body) => {
        answers.push(body);
        return {
          ok: true,
          value: { holdStatus: body.outcome === 'yes' ? 'owner_confirmed' : body.outcome === 'no' ? 'released' : 'waiting' },
        };
      },
      paymentLink: async (id) => {
        links.push(id);
        return { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-11T10:30:00Z' } };
      },
    },
    placeCall: async () => 'CA-owner-1',
    log: () => undefined,
  });
  const renterAnswer = coordinator.requestOwnerAnswer(
    {
      bookingId: 'b1',
      renterCallSid: 'CA-renter',
      ownerTarget: '+233244000001',
      car: 'Toyota Corolla 2019',
      start: '2026-12-11T10:00:00Z',
      end: '2026-12-13T18:00:00Z',
      area: 'East Legon',
    },
    60000,
  );
  await new Promise((r) => setTimeout(r, 0));
  const app = await buildServer(cfg, { provider: new ReplayProvider([]), coordinator });
  return { app, coordinator, answers, links, renterAnswer };
}

function signedPost(app: FastifyInstance, path: string, body: Record<string, string>, sign = true) {
  const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${path}`, body);
  return app.inject({
    method: 'POST',
    url: path,
    headers: { ...(sign ? { 'x-twilio-signature': sig } : {}), 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(body).toString(),
  });
}

let open: FastifyInstance | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe('owner routes', () => {
  it('ownerTwimlGreetsWithTheRequestAndMarksTheRole', async () => {
    const { app } = await setup();
    open = app;
    const res = await signedPost(app, '/voice/owner?bookingId=b1', { CallSid: 'CA-owner-1' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/xml');
    expect(res.body).toContain(
      'welcomeGreeting="Hi, this is the RentUrRide assistant, an AI. A customer wants your Toyota Corolla 2019 from Friday 11 December 10:00 to Sunday 13 December 18:00, pickup East Legon. Press 1 if it&apos;s free, 2 if not."',
    );
    expect(res.body).toContain('<Parameter name="role" value="owner"/>');
    expect(res.body).toContain('<Parameter name="bookingId" value="b1"/>');
    expect(res.body).toContain('url="wss://voice.example.test/ws"');
  });

  it('ownerTwimlForUnknownBookingHangsUp', async () => {
    const { app } = await setup();
    open = app;
    const res = await signedPost(app, '/voice/owner?bookingId=zzz', { CallSid: 'CA-x' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Say>Sorry, this request is no longer open. Goodbye.</Say><Hangup/>');
    expect(res.body).not.toContain('ConversationRelay');
  });

  it('ownerTwimlRefusesUnsigned', async () => {
    const { app } = await setup();
    open = app;
    expect((await signedPost(app, '/voice/owner?bookingId=b1', { CallSid: 'CA-owner-1' }, false)).statusCode).toBe(403);
  });

  it('ownerNoAnswerStatusGivesRenterNoAnswer', async () => {
    const { app, answers, renterAnswer } = await setup();
    open = app;
    const res = await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'no-answer' });
    expect(res.statusCode).toBe(204);
    await expect(renterAnswer).resolves.toEqual({ outcome: 'no_answer' });
    expect(answers).toEqual([{ outcome: 'no_answer', channel: 'call' }]);
  });

  it('ownerCompletedAfterYesChangesNothing', async () => {
    const { app, coordinator, answers, renterAnswer } = await setup();
    open = app;
    await coordinator.resolve('b1', { outcome: 'yes' });
    await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'completed' });
    await expect(renterAnswer).resolves.toEqual({ outcome: 'yes' });
    expect(answers.map((a) => a.outcome)).toEqual(['yes']);
  });

  it('renterCompletedMarksHangupSoAYesStillTexts', async () => {
    const { app, coordinator, links } = await setup();
    open = app;
    await signedPost(app, '/call-status', { CallSid: 'CA-renter', CallStatus: 'completed' });
    await coordinator.resolve('b1', { outcome: 'yes' });
    expect(links).toEqual(['b1']);
  });

  it('callStatusRefusesUnsigned', async () => {
    const { app, answers } = await setup();
    open = app;
    expect((await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'no-answer' }, false)).statusCode).toBe(403);
    expect(answers).toEqual([]);
  });

  it('connectActionHangsUp', async () => {
    const { app } = await setup();
    open = app;
    const res = await signedPost(app, '/connect-action', { CallSid: 'CA-owner-1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Hangup/>');
  });
});
