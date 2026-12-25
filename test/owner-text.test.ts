import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import twilio from 'twilio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallSession } from '../src/agent/session.js';
import { Coordinator, type OwnerRequest } from '../src/coordinator.js';
import { DemoLinkStore, type DemoOwnerText } from '../src/demo-links.js';
import { handleRelaySocket, HOLD_ON, MAX_LENGTH_GOODBYE, type RelayDeps } from '../src/relay.js';
import { buildServer } from '../src/server.js';
import { renterTools } from '../src/tools/renter.js';
import { RENTER_GREETING } from '../src/twilio/twiml.js';
import { callCanceller } from '../src/twilio/calls.js';
import { testConfig } from './helpers.js';
import { done, SequenceProvider, type Step } from './llm/fakes.js';

const PAIR = 'abcdef12';
const OWNER = `client:owner-${PAIR}`;
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const request: OwnerRequest = {
  bookingId: 'b1',
  renterCallSid: 'CA1',
  ownerTarget: OWNER,
  car: 'Kia Rio 2018',
  start: '2027-01-18T10:00:00Z',
  end: '2027-01-20T10:00:00Z',
  area: 'Tema',
};
const ownerText = (overrides: Partial<DemoOwnerText> = {}): Omit<DemoOwnerText, 'status'> => ({
  bookingId: 'b1',
  car: 'Kia Rio 2018',
  start: request.start,
  end: request.end,
  area: 'Tema',
  expiresAt: '2027-01-01T00:00:00Z',
  ...overrides,
});

function world() {
  const answers: unknown[] = [];
  const paid: string[] = [];
  const called: string[] = [];
  const ended: string[] = [];
  const events: Record<string, unknown>[] = [];
  const backend = {
    ownerAnswer: vi.fn(async (bookingId: string, body: { outcome: string; channel: string }) => {
      answers.push({ bookingId, ...body });
      return { ok: true as const, value: { holdStatus: 'owner_confirmed' as const } };
    }),
    paymentLink: async (id: string) => {
      paid.push(id);
      return { ok: true as const, value: { paymentLink: 'https://checkout.paystack.com/x', expiresAt: '' } };
    },
  };
  const placeCall = vi.fn(async () => 'CA-owner');
  const demoLinks = new DemoLinkStore();
  const coordinator = new Coordinator({
    backend,
    placeCall,
    placeRenterCall: async (target) => {
      called.push(target);
      return 'CA-back';
    },
    endCall: async (sid) => void ended.push(sid),
    onCancel: (_target, id) => demoLinks.cancel(PAIR, id),
    log: (e) => events.push(e),
  });
  return { answers, paid, called, ended, events, backend, placeCall, demoLinks, coordinator };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the owner phone after a cancel', () => {
  it('stopsRingingStraightAway', async () => {
    const w = world();
    void w.coordinator.requestOwnerAnswer(request);
    await tick(0);
    w.coordinator.cancel('b1');
    expect(w.ended).toEqual(['CA-owner']);
  });

  it('isHungUpWhenTheCancelBeatsTheDialler', async () => {
    const w = world();
    let dialled: (sid: string) => void = () => undefined;
    w.placeCall.mockImplementation(() => new Promise((resolve) => (dialled = resolve)));
    void w.coordinator.requestOwnerAnswer(request);
    w.coordinator.cancel('b1');
    expect(w.ended).toEqual([]);
    dialled('CA-late');
    await tick(0);
    expect(w.ended).toEqual(['CA-late']);
  });

  it('isLeftAloneWhenTheOwnerCallIsAlreadyOver', async () => {
    const w = world();
    void w.coordinator.requestOwnerAnswer(request);
    await tick(0);
    await w.coordinator.resolve('b1', { outcome: 'no_answer' });
    w.coordinator.cancel('b1');
    expect(w.ended).toEqual([]);
  });

  it('logsAFailedHangUpWithoutBreakingTheCancel', async () => {
    const events: Record<string, unknown>[] = [];
    const w = world();
    const coordinator = new Coordinator({
      backend: w.backend,
      placeCall: async () => 'CA-owner',
      endCall: () => Promise.reject(new Error('gone')),
      log: (e) => events.push(e),
    });
    void coordinator.requestOwnerAnswer(request);
    await tick(0);
    coordinator.cancel('b1');
    await tick(0);
    expect(coordinator.ownerRequest('b1')).toBeUndefined();
    expect(events).toEqual([{ event: 'owner_call_not_ended', bookingId: 'b1', message: 'gone' }]);
  });

  it('onlyCancelsACallThatIsStillRinging', async () => {
    const updates: unknown[] = [];
    await callCanceller(testConfig(), async (sid, params) => void updates.push([sid, params]))('CA1');
    expect(updates).toEqual([['CA1', { status: 'canceled' }]]);
  });
});

describe('answering the owner text', () => {
  async function silentOwner() {
    const w = world();
    void w.coordinator.requestOwnerAnswer(request);
    await tick(0);
    await w.coordinator.resolve('b1', { outcome: 'no_answer' });
    w.answers.length = 0;
    return w;
  }

  it.each(['yes', 'no'] as const)('records%sAsATextAnswerAndCallsTheRenterBackOnce', async (outcome) => {
    const w = await silentOwner();
    w.coordinator.scheduleCallback('b1', 'client:renter-abcdef12', '2026-12-23T10:30:00Z');
    expect(await w.coordinator.answerByText('b1', OWNER, outcome)).toBe('recorded');
    expect(w.answers).toEqual([{ bookingId: 'b1', outcome, channel: 'sms_link' }]);
    expect(w.called).toEqual(['client:renter-abcdef12']);
    expect(w.paid).toEqual(outcome === 'yes' ? ['b1'] : []);
    expect(await w.coordinator.answerByText('b1', OWNER, outcome)).toBe('closed');
    expect(w.called).toHaveLength(1);
  });

  it('refusesAnotherPageAnUnknownBookingAndACancelledOne', async () => {
    const w = await silentOwner();
    expect(await w.coordinator.answerByText('b1', 'client:owner-99999999', 'yes')).toBe('closed');
    expect(await w.coordinator.answerByText('b9', OWNER, 'yes')).toBe('closed');
    w.coordinator.cancel('b1');
    expect(await w.coordinator.answerByText('b1', OWNER, 'yes')).toBe('closed');
    expect(w.answers).toEqual([]);
  });

  it('takesOnlyOneOfTwoQuickTaps', async () => {
    const w = await silentOwner();
    const taps = await Promise.all([w.coordinator.answerByText('b1', OWNER, 'yes'), w.coordinator.answerByText('b1', OWNER, 'no')]);
    expect(taps).toEqual(['recorded', 'busy']);
    expect(w.answers).toHaveLength(1);
  });

  it('canBeTriedAgainWhenTheBackendFails', async () => {
    const w = await silentOwner();
    w.backend.ownerAnswer.mockRejectedValueOnce(new Error('down'));
    expect(await w.coordinator.answerByText('b1', OWNER, 'yes')).toBe('failed');
    expect(w.paid).toEqual([]);
    expect(await w.coordinator.answerByText('b1', OWNER, 'yes')).toBe('recorded');
    expect(w.paid).toEqual(['b1']);
  });

  it('sendsNoLinkWhenTheHoldIsGoneOrCancelledMeanwhile', async () => {
    const gone = await silentOwner();
    gone.backend.ownerAnswer.mockResolvedValueOnce({ ok: false, code: 'hold_expired' } as never);
    expect(await gone.coordinator.answerByText('b1', OWNER, 'yes')).toBe('closed');
    expect(gone.paid).toEqual([]);

    const cancelled = await silentOwner();
    cancelled.backend.ownerAnswer.mockImplementationOnce(async () => {
      cancelled.coordinator.cancel('b1');
      return { ok: true, value: { holdStatus: 'owner_confirmed' } };
    });
    expect(await cancelled.coordinator.answerByText('b1', OWNER, 'yes')).toBe('closed');
    expect(cancelled.paid).toEqual([]);
  });
});

describe('the owner text on the demo page', () => {
  async function page() {
    const w = world();
    const app = await buildServer(testConfig(), { coordinator: w.coordinator, demoLinks: w.demoLinks, logEvent: () => undefined });
    const status = async () =>
      (await app.inject({ method: 'GET', url: `/demo/status?pair=${PAIR}` })).json<{ ownerText: DemoOwnerText | null }>();
    const answer = (payload: object) => app.inject({ method: 'POST', url: '/demo/owner-answer', payload });
    void w.coordinator.requestOwnerAnswer(request);
    await tick(0);
    await w.coordinator.resolve('b1', { outcome: 'no_answer' });
    return { ...w, app, status, answer };
  }

  it('isShownThenAnswered', async () => {
    const p = await page();
    expect((await p.status()).ownerText).toBeNull();
    p.demoLinks.recordOwnerText(PAIR, ownerText());
    expect((await p.status()).ownerText).toEqual({ ...ownerText(), status: 'open' });
    const res = await p.answer({ pair: PAIR, bookingId: 'b1', answer: 'yes' });
    expect([res.statusCode, res.json()]).toEqual([200, { status: 'yes' }]);
    expect((await p.status()).ownerText?.status).toBe('yes');
    expect((await p.answer({ pair: PAIR, bookingId: 'b1', answer: 'no' })).statusCode).toBe(410);
    await p.app.close();
  });

  it.each([
    {},
    { pair: 'nope', bookingId: 'b1', answer: 'yes' },
    { pair: PAIR, bookingId: 'b1', answer: 'maybe' },
    { pair: PAIR, answer: 'yes' },
  ])('refusesABadRequest %j', async (payload) => {
    const p = await page();
    p.demoLinks.recordOwnerText(PAIR, ownerText());
    expect((await p.answer(payload)).statusCode).toBe(400);
    await p.app.close();
  });

  it('cannotBeAnsweredBeforeItIsSentOrFromAnotherPage', async () => {
    const p = await page();
    expect((await p.answer({ pair: PAIR, bookingId: 'b1', answer: 'yes' })).statusCode).toBe(410);
    p.demoLinks.recordOwnerText(PAIR, ownerText());
    expect((await p.answer({ pair: '99999999', bookingId: 'b1', answer: 'yes' })).statusCode).toBe(410);
    expect((await p.status()).ownerText?.status).toBe('open');
    await p.app.close();
  });

  it('closesWhenCancelledOrExpiredAndNeverComesBack', async () => {
    const p = await page();
    p.demoLinks.recordOwnerText(PAIR, ownerText());
    p.coordinator.cancel('b1');
    expect((await p.status()).ownerText?.status).toBe('closed');
    p.demoLinks.recordOwnerText(PAIR, ownerText());
    expect((await p.status()).ownerText?.status).toBe('closed');
    p.demoLinks.recordOwnerText(PAIR, ownerText({ bookingId: 'b2', expiresAt: '2026-12-23T09:59:00Z' }));
    expect((await p.status()).ownerText).toMatchObject({ bookingId: 'b2', status: 'closed' });
    await p.app.close();
  });

  it('saysSoWhenTheAnswerDidNotSaveAndStaysOpen', async () => {
    const p = await page();
    p.demoLinks.recordOwnerText(PAIR, ownerText());
    p.backend.ownerAnswer.mockRejectedValueOnce(new Error('down'));
    expect((await p.answer({ pair: PAIR, bookingId: 'b1', answer: 'yes' })).statusCode).toBe(502);
    expect((await p.status()).ownerText?.status).toBe('open');
    await p.app.close();
  });

  it('isAnnouncedWhenTheAssistantTextsTheOwner', async () => {
    const texts: unknown[] = [];
    const w = world();
    const session = {
      callSid: 'CA1',
      facts: { ownerTarget: OWNER, callerPhone: 'client:renter-abcdef12' },
      history: [],
      playback: { finished: async () => undefined },
    } as unknown as CallSession;
    const tools = renterTools(
      {
        searchCars: async () => ({
          ok: true,
          value: [
            {
              vehicleId: 'v1',
              companyId: 'c',
              name: 'Kia Rio 2018',
              transmission: 'manual',
              dailyRate: 300,
              totalAmount: 600,
              totalToPay: 735,
              location: 'Tema',
              ownerPhone: '',
              ownerAnswerRate: 1,
            },
          ],
        }),
        createHold: async () => ({ ok: true, value: { bookingId: 'b1', holdExpiresAt: '', totalAmount: 600, totalToPay: 735 } }),
        paymentLink: w.backend.paymentLink,
        bookingsByPhone: async () => ({ ok: true, value: [] }),
        cancelHold: async () => ({ ok: true, value: { holdStatus: 'cancelled' } }),
        ownerLink: async () => ({ ok: true, value: { linkExpiresAt: '2026-12-23T10:30:00Z' } }),
      },
      { coordinator: w.coordinator, targetFor: () => OWNER, onOwnerText: (notice) => void texts.push(notice) },
    );
    await tools.search_cars!.run({ start: request.start, end: request.end }, session);
    session.facts.customerPhone = '+233244000000';
    await tools.create_hold!.run({ option: 1, carName: 'Kia Rio', customerName: 'Ama', pickupArea: 'Tema' }, session);
    const waiting = tools.confirm_with_owner!.run({}, session);
    await tick(61_000);
    expect(await waiting).toContain('texted them a link');
    expect(texts).toEqual([{ ownerTarget: OWNER, ...ownerText({ expiresAt: '2026-12-23T10:30:00Z' }) }]);
  });
});

describe('the words on the demo page', () => {
  class FakeSocket extends EventEmitter {
    sent: Record<string, unknown>[] = [];
    send(data: string) {
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }
    close() {
      this.emit('close');
    }
    receive(msg: unknown) {
      this.emit('message', Buffer.from(JSON.stringify(msg)));
    }
    spoken() {
      return this.sent.map((m) => (typeof m.token === 'string' ? m.token : '')).join(' ');
    }
  }
  const says = (delta: string): Step[] => [{ type: 'text', delta }, done];
  const saysThenCalls = (delta: string): Step[] => [
    { type: 'text', delta },
    { type: 'tool_calls', calls: [{ id: 't', name: 'check', args: {} }] },
    done,
  ];
  const words = (text: string) => text.replace(/\s+/g, ' ').trim();

  function call(steps: Step[][], run: (say: (text: string) => void) => Promise<string>, extra: Partial<RelayDeps> = {}, holdsTurn = false) {
    const lines: string[] = [];
    const socket = new FakeSocket();
    handleRelaySocket(socket, {
      provider: new SequenceProvider('groq', steps),
      toolsFor: () => ({
        check: {
          holdsTurn,
          spec: { name: 'check', description: '', parameters: { type: 'object', properties: {} } },
          run: (_args, _session, ctx) => run(ctx!.say),
        },
      }),
      systemFor: () => 'SYSTEM',
      logTurn: () => undefined,
      logEvent: () => undefined,
      onUserPrompt: (_s, text) => void lines.push(`caller: ${text}`),
      onAssistantReply: (_s, text) => void lines.push(words(text)),
      ...extra,
    });
    socket.receive({ type: 'setup', callSid: 'CA1', customParameters: { role: 'renter' } });
    const say = (voicePrompt: string) => socket.receive({ type: 'prompt', voicePrompt, last: true });
    return { lines, socket, say };
  }

  it('showEverythingSaidBeforeDuringAndAfterATool', async () => {
    const c = call([saysThenCalls('The Rio is held for you.'), says('The owner did not answer.')], async (say) => {
      say('Let me check with the owner.');
      await new Promise((wake) => setTimeout(wake, 3000));
      say('Still waiting.');
      return 'ok';
    });
    c.say('Yes');
    await tick(1000);
    expect(c.lines).toEqual(['caller: Yes', 'The Rio is held for you.', 'Let me check with the owner.']);
    await tick(5000);
    expect(c.lines.slice(3)).toEqual(['Still waiting.', 'The owner did not answer.']);
    expect(words(c.socket.spoken())).toBe(words(c.lines.slice(1).join(' ')));
  });

  it('keepTheOrderWhenTheCallerCutsInDuringAReply', async () => {
    const stuck = new SequenceProvider('groq', [says('Second reply.')]);
    let first = true;
    const c = call([], async () => 'ok', {
      provider: {
        name: 'groq',
        async *stream(messages, tools, signal) {
          if (!first) return yield* stuck.stream(messages, tools, signal);
          first = false;
          yield { type: 'text', delta: 'I found ten cars. ' };
          await new Promise((wake) => setTimeout(wake, 5000));
          yield { type: 'text', delta: 'Never sent.' };
        },
      },
    });
    c.say('Any car');
    await tick(1000);
    c.say('Wait');
    await tick(9000);
    expect(c.lines).toEqual(['caller: Any car', 'I found ten cars.', 'caller: Wait', 'Second reply.']);
  });

  it('showWhatTheCallerSaysDuringTheOwnerWaitOnceAndInOrder', async () => {
    const c = call(
      [saysThenCalls('Held.'), says('Sure.')],
      async () => {
        await new Promise((wake) => setTimeout(wake, 5000));
        return 'ok';
      },
      {},
      true,
    );
    c.say('Yes');
    await tick(500);
    c.say('What colour is it?');
    await tick(8000);
    expect(c.lines).toEqual(['caller: Yes', 'Held.', 'caller: What colour is it?', words(HOLD_ON), 'Sure.']);
  });

  it('showTheTimeLimitGoodbye', async () => {
    const c = call([], async () => 'ok', { maxCallMs: 5000 });
    await tick(6000);
    expect(c.lines).toEqual([MAX_LENGTH_GOODBYE]);
  });

  async function signed(url: string, body: Record<string, string>) {
    const w = world();
    const cfg = testConfig();
    const waker = { wake: () => undefined } as never;
    const app = await buildServer(cfg, { coordinator: w.coordinator, demoLinks: w.demoLinks, waker, logEvent: () => undefined });
    if (url.includes('callback')) {
      void w.coordinator.requestOwnerAnswer(request);
      await tick(0);
      await w.coordinator.resolve('b1', { outcome: 'no_answer' });
      w.coordinator.scheduleCallback('b1', `client:renter-${PAIR}`, '2026-12-23T10:30:00Z');
      await w.coordinator.answerByText('b1', OWNER, 'yes');
    }
    const signature = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${url}`, body);
    const res = await app.inject({
      method: 'POST',
      url,
      headers: { 'x-twilio-signature': signature, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(body).toString(),
    });
    const lines = w.demoLinks.getEvents(PAIR).filter((e) => e.step === 'assistant');
    await app.close();
    return { body: res.body, lines: lines.map((e) => e.detail) };
  }

  it('startWithTheGreeting', async () => {
    expect((await signed('/voice/client', { CallSid: 'CA1', From: `client:renter-${PAIR}` })).lines).toEqual([RENTER_GREETING]);
  });

  it('alsoAppearOnACallBackWhichStaysTiedToThePage', async () => {
    const back = await signed('/voice/callback?bookingId=b1', { CallSid: 'CA2' });
    expect(back.lines).toEqual([expect.stringContaining('the owner confirmed your Kia Rio 2018')]);
    expect(back.body).toContain(`<Parameter name="ownerTarget" value="${OWNER}"/>`);
  });
});

it('hasTheOwnerTextOnTheOwnersPhone', () => {
  const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
  const phone = html.slice(html.indexOf('id="owner-phone"'));
  for (const id of ['owner-text', 'owner-text-body', 'owner-text-actions', 'owner-text-yes', 'owner-text-no'])
    expect(phone).toContain(`id="${id}"`);
});
