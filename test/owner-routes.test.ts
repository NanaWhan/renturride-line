import { EventEmitter } from 'node:events';
import twilio from 'twilio';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OwnerAnswerBody } from '../src/backend/client.js';
import { Coordinator } from '../src/coordinator.js';
import { CallRegistry, handleRelaySocket, type RelayDeps } from '../src/relay.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';
import { ReplayProvider } from './llm/fakes.js';

const cfg = testConfig();

async function setup(overrides: Partial<RelayDeps> = {}) {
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
  const app = await buildServer(cfg, { provider: new ReplayProvider([]), coordinator, ...overrides });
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

function renterRelayCall(registry: CallRegistry, onClose?: RelayDeps['onClose']) {
  const socket = Object.assign(new EventEmitter(), { send: () => undefined, close: () => undefined });
  handleRelaySocket(socket, {
    provider: new ReplayProvider([]),
    toolsFor: () => ({}),
    systemFor: () => 'SYSTEM',
    logTurn: () => undefined,
    logEvent: () => undefined,
    registry,
    ...(onClose ? { onClose } : {}),
  });
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'setup', callSid: 'CA-renter', customParameters: { role: 'renter' } })));
  return socket;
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
      'welcomeGreeting="Hi, this is the RentUrRide assistant, an AI. This call is recorded. A customer wants your Toyota Corolla 2019 from Friday 11 December at ten AM to Sunday 13 December at six PM, pickup East Legon. Press 1 if it&apos;s free, 2 if not."',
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
    const { app, coordinator, answers, renterAnswer } = await setup({ ownerFinishMs: 20 });
    open = app;
    await coordinator.resolve('b1', { outcome: 'yes' });
    await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'completed' });
    await expect(renterAnswer).resolves.toEqual({ outcome: 'yes' });
    await new Promise((r) => setTimeout(r, 80));
    expect(answers.map((a) => a.outcome)).toEqual(['yes']);
  });

  it('ownerCompletedWaitsBeforeRecordingNoAnswerSoAFinishingTurnCanRecordFirst', async () => {
    const { app, coordinator, answers, renterAnswer } = await setup({ ownerFinishMs: 60 });
    open = app;
    const res = await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'completed' });
    expect(res.statusCode).toBe(204);
    expect(answers).toEqual([]);
    await coordinator.resolve('b1', { outcome: 'yes' });
    await expect(renterAnswer).resolves.toEqual({ outcome: 'yes' });
    await new Promise((r) => setTimeout(r, 120));
    expect(answers.map((a) => a.outcome)).toEqual(['yes']);
  });

  it('ownerCompletedWithNoAnswerRecordedGivesNoAnswerAfterTheWait', async () => {
    const { app, answers, renterAnswer } = await setup({ ownerFinishMs: 40 });
    open = app;
    await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'completed' });
    expect(answers).toEqual([]);
    await expect(renterAnswer).resolves.toEqual({ outcome: 'no_answer' });
    expect(answers).toEqual([{ outcome: 'no_answer', channel: 'call' }]);
  });

  it('ownerCompletedWaitDoesNotOutliveTheServer', async () => {
    const { app, answers } = await setup({ ownerFinishMs: 40 });
    await signedPost(app, '/call-status', { CallSid: 'CA-owner-1', CallStatus: 'completed' });
    await app.close();
    await new Promise((r) => setTimeout(r, 120));
    expect(answers).toEqual([]);
  });

  it('renterCompletedEndsTheRelayCallRightAway', async () => {
    const registry = new CallRegistry();
    const closed: string[] = [];
    const { app } = await setup({ registry });
    open = app;
    const socket = renterRelayCall(registry, (s) => void closed.push(s.callSid));
    expect(registry.size).toBe(1);
    await signedPost(app, '/call-status', { CallSid: 'CA-renter', CallStatus: 'completed' });
    expect(closed).toEqual(['CA-renter']);
    expect(registry.size).toBe(0);
    socket.emit('close');
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toEqual(['CA-renter']);
  });

  it('renterStatusOtherThanCompletedKeepsTheRelayCall', async () => {
    const registry = new CallRegistry();
    const { app } = await setup({ registry });
    open = app;
    renterRelayCall(registry);
    await signedPost(app, '/call-status', { CallSid: 'CA-renter', CallStatus: 'in-progress' });
    expect(registry.size).toBe(1);
    registry.end('CA-renter');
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
