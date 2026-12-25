import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { systemPromptFor } from './agent/prompts.js';
import { BackendClient } from './backend/client.js';
import { BackendWaker } from './backend/wake.js';
import type { Config } from './config.js';
import { callbackGreeting, linkAnswer, validCallbackSignature } from './callbacks.js';
import { Coordinator } from './coordinator.js';
import { captionText, DemoLinkStore } from './demo-links.js';
import {
  accessCodeMatches,
  CallRateLimiter,
  CreditCheck,
  DAILY_LIMIT_REACHED,
  DailyCallLimit,
  OUT_OF_CREDIT,
  TOO_MANY_CALLS,
  type Balance,
  type CallsSince,
} from './guards.js';
import { providerFor } from './llm/provider.js';
import { logTurn } from './metrics.js';
import { safeToLog } from './phone.js';
import { CallRegistry, handleRelaySocket, OWNER_FINISH_MS, type RelayDeps } from './relay.js';
import { ownerGreeting, ownerKeyHandler, ownerSilence, ownerTools } from './tools/owner.js';
import { renterDirectReply, renterDropped, renterTools, type PaymentLinkNotice } from './tools/renter.js';
import { callCanceller, ownerCallPlacer, renterCallbackPlacer } from './twilio/calls.js';
import {
  demoConfigured,
  newPair,
  ownerTargetFor,
  PAIR_PATTERN,
  pairFromOwnerTarget,
  RENTER_CLIENT_PATTERN,
  voiceToken,
} from './twilio/token.js';
import { HANGUP_TWIML, ownerTwiml, RENTER_GREETING, renterTwiml, sayAndHangupTwiml } from './twilio/twiml.js';
import { isValidTwilioRequest } from './twilio/verify.js';

function publicUrl(cfg: Config, req: FastifyRequest, scheme: 'https' | 'wss' = 'https'): string {
  return `${scheme}://${cfg.PUBLIC_HOST}${req.url}`;
}

function signatureOf(req: FastifyRequest): string | undefined {
  const signature = req.headers['x-twilio-signature'];
  return Array.isArray(signature) ? signature[0] : signature;
}

function clientIp(cfg: Config, req: FastifyRequest): string {
  if (!cfg.CLIENT_IP_HEADER) return req.ip;
  const value = req.headers[cfg.CLIENT_IP_HEADER];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : req.ip;
}

function signedBody(cfg: Config, req: FastifyRequest): Record<string, string> | null {
  const params = (req.body ?? {}) as Record<string, string>;
  return isValidTwilioRequest(cfg, publicUrl(cfg, req), params, signatureOf(req)) ? params : null;
}

const demoOwnerAnswer = z.object({
  pair: z.string().regex(PAIR_PATTERN),
  bookingId: z.string().min(1).max(64),
  answer: z.enum(['yes', 'no']),
});

const OWNER_GONE_STATUSES = new Set(['no-answer', 'busy', 'failed', 'canceled', 'completed']);

function logEvent(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}

function recordDemoPaymentLink(demoLinks: DemoLinkStore, notice: PaymentLinkNotice): void {
  const pair = pairFromOwnerTarget(notice.ownerTarget);
  if (pair) {
    demoLinks.record(pair, {
      bookingId: notice.bookingId,
      car: notice.car,
      paymentLink: notice.paymentLink,
      expiresAt: notice.expiresAt,
      ...(notice.reference ? { reference: notice.reference } : {}),
    });
  }
}

function recordDemoEvent(
  demoLinks: DemoLinkStore,
  notice: { ownerTarget: string | undefined; step: string; detail: string; ms?: number },
): void {
  const pair = pairFromOwnerTarget(notice.ownerTarget);
  if (pair) {
    demoLinks.addEvent(pair, {
      step: notice.step,
      detail: notice.detail,
      ...(notice.ms !== undefined ? { ms: notice.ms } : {}),
    });
  }
}

function defaultCoordinator(cfg: Config, demoLinks: DemoLinkStore): Coordinator {
  return new Coordinator({
    backend: BackendClient.fromConfig(cfg),
    placeCall: ownerCallPlacer(cfg),
    placeRenterCall: renterCallbackPlacer(cfg),
    endCall: callCanceller(cfg),
    onCancel: (ownerTarget, bookingId) => {
      const pair = pairFromOwnerTarget(ownerTarget);
      if (pair) demoLinks.cancel(pair, bookingId);
    },
    onPaymentLink: (notice) => {
      recordDemoPaymentLink(demoLinks, notice);
      recordDemoEvent(demoLinks, {
        ownerTarget: notice.ownerTarget,
        step: 'payment_link',
        detail: `Paystack test checkout link ready for ${notice.car}`,
      });
    },
    log: logEvent,
  });
}

function defaultDeps(cfg: Config, coordinator: Coordinator, demoLinks: DemoLinkStore): RelayDeps {
  const renter = renterTools(BackendClient.fromConfig(cfg), {
    coordinator,
    targetFor: (session) => session.facts.ownerTarget ?? cfg.OWNER_TARGET_FOR_PHONE_CALLERS,
    onPaymentLink: (notice) => recordDemoPaymentLink(demoLinks, notice),
    onOwnerText: ({ ownerTarget, ...text }) => {
      const pair = pairFromOwnerTarget(ownerTarget);
      if (pair) demoLinks.recordOwnerText(pair, text);
    },
    onDemoEvent: (notice) => recordDemoEvent(demoLinks, notice),
    onCallerKnown: (notice) => {
      const pair = pairFromOwnerTarget(notice.ownerTarget);
      if (pair) {
        demoLinks.rememberCaller(pair, {
          ...(notice.customerName ? { customerName: notice.customerName } : {}),
          ...(notice.customerPhone ? { customerPhone: notice.customerPhone } : {}),
          ...(notice.lastCar ? { lastCar: notice.lastCar } : {}),
          ...(notice.lastReference ? { lastReference: notice.lastReference } : {}),
        });
      }
    },
  });
  const owner = ownerTools(coordinator);
  return {
    provider: providerFor(cfg),
    toolsFor: (role) => (role === 'renter' ? renter : owner),
    systemFor: (role) => systemPromptFor(role),
    logTurn: (entry) => {
      logEvent({ event: 'turn', ...entry });
      const pair = demoLinks.pairForCall(entry.callSid);
      if (pair && entry.msToFirstToken !== null) {
        demoLinks.addEvent(pair, {
          step: 'llm',
          detail: entry.interrupted ? `Interrupted reply (${entry.provider})` : `Voice reply (${entry.provider})`,
          ms: entry.msToFirstToken,
        });
      }
      void logTurn(entry).catch(() => undefined);
    },
    logEvent,
    onSetup: (session) => {
      if (session.role === 'renter') {
        const pair = pairFromOwnerTarget(session.facts.ownerTarget);
        if (pair) {
          demoLinks.bindCall(session.callSid, pair);
          const remembered = demoLinks.getCaller(pair);
          if (remembered?.customerName) session.facts.customerName = remembered.customerName;
          if (remembered?.customerPhone) session.facts.customerPhone = remembered.customerPhone;
          if (remembered?.lastCar) session.facts.lastCar = remembered.lastCar;
          if (remembered?.lastReference) session.facts.bookingReference = remembered.lastReference;
        }
        return;
      }
      const request = session.facts.bookingId ? coordinator.ownerRequest(session.facts.bookingId) : undefined;
      if (request) session.facts.request = ownerGreeting(request);
    },
    onUserPrompt: (session, text) => {
      if (session.role !== 'renter') return;
      const pair = demoLinks.pairForCall(session.callSid);
      if (pair && text.trim()) {
        demoLinks.addEvent(pair, { step: 'caller', detail: captionText(text) });
      }
    },
    onAssistantReply: (session, text) => {
      if (session.role !== 'renter') return;
      const pair = demoLinks.pairForCall(session.callSid);
      if (pair && text.trim()) {
        demoLinks.addEvent(pair, { step: 'assistant', detail: captionText(text) });
      }
    },
    directReply: renterDirectReply,
    onDtmf: ownerKeyHandler(coordinator),
    ownerSilence: ownerSilence(coordinator),
    onDrop: (session) => renterDropped(session, coordinator, renter),
    onClose: (session) => {
      if (session.role === 'renter') {
        coordinator.onRenterHangup(session.callSid);
        demoLinks.unbindCall(session.callSid);
      }
    },
  };
}

const TOKENS_PER_HOUR = 60;
const DEMO_CALLS_PER_HOUR = 20;
const PUBLIC_DIR = new URL('../public/', import.meta.url);
const DEMO_3D_DIR = resolve(fileURLToPath(new URL('../public/demo-3d', import.meta.url)));
const ASSET_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

export async function buildServer(
  cfg: Config,
  overrides: Partial<RelayDeps> & {
    coordinator?: Coordinator;
    demoLinks?: DemoLinkStore;
    limiter?: CallRateLimiter;
    tokenLimiter?: CallRateLimiter;
    demoLimiter?: CallRateLimiter;
    callsSince?: CallsSince;
    balance?: () => Promise<Balance>;
    waker?: BackendWaker;
  } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(formbody);
  await app.register(websocket);
  const {
    demoLinks = new DemoLinkStore(),
    coordinator = defaultCoordinator(cfg, demoLinks),
    limiter = new CallRateLimiter(),
    tokenLimiter = new CallRateLimiter(TOKENS_PER_HOUR),
    demoLimiter = new CallRateLimiter(DEMO_CALLS_PER_HOUR),
    callsSince,
    balance,
    waker,
    ...relayOverrides
  } = overrides;
  const registry = relayOverrides.registry ?? new CallRegistry();
  const deps: RelayDeps = { ...defaultDeps(cfg, coordinator, demoLinks), ...relayOverrides, registry };
  const dailyCalls = new DailyCallLimit(cfg.DAILY_CALL_LIMIT, {
    callsSince,
    onError: (error) => deps.logEvent({ event: 'daily_count_failed', message: safeToLog(error) }),
  });
  const credit = new CreditCheck({
    balance,
    onError: (error) => deps.logEvent({ event: 'balance_failed', message: safeToLog(error) }),
  });
  const refusal = async (callSid: string | undefined): Promise<string | undefined> => {
    if (await credit.isOut()) {
      deps.logEvent({ event: 'out_of_credit', callSid });
      return sayAndHangupTwiml(OUT_OF_CREDIT);
    }
    if (await dailyCalls.allow(callSid ?? '')) return undefined;
    deps.logEvent({ event: 'daily_limit_reached', callSid });
    return sayAndHangupTwiml(DAILY_LIMIT_REACHED);
  };
  const pendingOwnerResolves = new Set<NodeJS.Timeout>();
  app.addHook('onClose', () => {
    for (const timer of pendingOwnerResolves) clearTimeout(timer);
    pendingOwnerResolves.clear();
    demoLinks.clear();
  });
  const backendWaker = waker ?? BackendWaker.fromConfig(cfg, (entry) => deps.logEvent(entry));
  const demoHtml = readFileSync(new URL('demo.html', PUBLIC_DIR), 'utf8');
  const demoScript = readFileSync(new URL('demo.js', PUBLIC_DIR), 'utf8');

  app.get('/health', () => Promise.resolve({ ok: true }));

  app.get('/demo', async (_req, reply) => {
    backendWaker.wake('demo');
    void dailyCalls.isFull();
    void credit.isOut();
    return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(demoHtml);
  });

  app.get('/demo.js', async (_req, reply) =>
    reply.header('cache-control', 'no-cache').type('text/javascript; charset=utf-8').send(demoScript),
  );

  app.get('/demo-3d/*', async (req, reply) => {
    const raw = (req.params as { '*': string | undefined })['*'] ?? '';
    const filePath = resolve(DEMO_3D_DIR, raw);
    if (!filePath.startsWith(DEMO_3D_DIR + sep) || !existsSync(filePath)) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const contentType = ASSET_TYPES[extname(filePath)];
    if (!contentType) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.header('cache-control', 'public, max-age=300').type(contentType).send(readFileSync(filePath));
  });

  app.get('/demo/payment-link', async (req, reply) => {
    const pair = (req.query as Record<string, unknown>).pair;
    if (typeof pair !== 'string' || !PAIR_PATTERN.test(pair)) {
      return reply.code(400).send({ error: 'bad_pair' });
    }
    const found = demoLinks.get(pair);
    if (!found) return reply.header('cache-control', 'no-store').send({ ready: false });
    const { bookingId: _bookingId, ...link } = found;
    return reply.header('cache-control', 'no-store').send({ ready: true, ...link });
  });

  app.get('/demo/status', async (req, reply) => {
    const pair = (req.query as Record<string, unknown>).pair;
    if (typeof pair !== 'string' || !PAIR_PATTERN.test(pair)) {
      return reply.code(400).send({ error: 'bad_pair' });
    }
    return reply.header('cache-control', 'no-store').send({
      paymentLink: demoLinks.get(pair) ?? null,
      ownerText: demoLinks.ownerText(pair) ?? null,
      cancelledBookings: demoLinks.cancelledBookings(pair),
      events: demoLinks.getEvents(pair),
    });
  });

  app.post('/demo/owner-answer', async (req, reply) => {
    const parsed = demoOwnerAnswer.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'bad_request' });
    const { pair, bookingId, answer } = parsed.data;
    const text = demoLinks.ownerText(pair);
    if (text?.bookingId !== bookingId) return reply.code(410).send({ status: 'closed' });
    if (text.status !== 'open') return reply.code(410).send({ status: text.status });
    const result = await coordinator.answerByText(bookingId, ownerTargetFor(pair), answer);
    deps.logEvent({ event: 'demo_owner_answer', bookingId, outcome: answer, status: result });
    if (result === 'busy') return reply.code(409).send({ error: 'busy' });
    if (result === 'failed') return reply.code(502).send({ error: 'not_saved' });
    demoLinks.settleOwnerText(pair, bookingId, result === 'recorded' ? answer : 'closed');
    return result === 'recorded'
      ? reply.send({ status: answer })
      : reply.code(410).send({ status: demoLinks.ownerText(pair)?.status ?? 'closed' });
  });

  app.get('/token', async (req, reply) => {
    if (!demoConfigured(cfg)) return reply.code(503).send({ error: 'demo_not_configured' });
    const query = req.query as Record<string, unknown>;
    const role = query.role as string | undefined;
    if (role !== 'renter' && role !== 'owner') return reply.code(400).send({ error: 'bad_role' });
    const given = query.pair;
    if (given === undefined ? role === 'owner' : typeof given !== 'string' || !PAIR_PATTERN.test(given)) {
      return reply.code(400).send({ error: 'bad_pair' });
    }
    const placing = role === 'renter' && query.placing === '1';
    const code = String(req.headers['x-access-code'] ?? '').trim();
    const visitor = clientIp(cfg, req);
    if (!tokenLimiter.allow(placing || code !== '' ? `call ${visitor}` : visitor)) {
      deps.logEvent({ event: 'token_rate_limited', role });
      return reply.code(429).send({ error: 'rate_limited' });
    }
    const codeNeeded = role === 'renter' && cfg.DEMO_ACCESS_CODE !== '' && !accessCodeMatches(cfg.DEMO_ACCESS_CODE, code);
    if (codeNeeded && (placing || code !== '')) {
      deps.logEvent({ event: 'access_code_refused', role });
      return reply.code(401).send({ error: 'access_code' });
    }
    if (placing && (await credit.isOut())) {
      deps.logEvent({ event: 'out_of_credit', role });
      return reply.code(503).send({ error: 'out_of_credit' });
    }
    if (placing && (await dailyCalls.isFull())) {
      deps.logEvent({ event: 'daily_limit_reached', role });
      return reply.code(429).send({ error: 'daily_limit' });
    }
    const pair = typeof given === 'string' ? given : newPair();
    const token = voiceToken(cfg, role, pair, role === 'renter' && !codeNeeded);
    return reply.header('cache-control', 'no-store').send({ ...token, pair, ...(codeNeeded ? { codeNeeded } : {}) });
  });

  app.post('/voice/client', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    const from = params.From ?? '';
    const pair = RENTER_CLIENT_PATTERN.exec(from)?.[1];
    if (!pair) {
      deps.logEvent({ event: 'voice_client_refused', callSid: params.CallSid });
      return reply.type('text/xml').send(sayAndHangupTwiml('Sorry, this demo line only takes calls from the demo page. Goodbye.'));
    }
    if (!demoLimiter.allow(from)) {
      deps.logEvent({ event: 'call_rate_limited', callSid: params.CallSid });
      return reply.type('text/xml').send(sayAndHangupTwiml(TOO_MANY_CALLS));
    }
    const refused = await refusal(params.CallSid);
    if (refused) return reply.type('text/xml').send(refused);
    backendWaker.wake('call');
    demoLinks.addEvent(pair, { step: 'assistant', detail: RENTER_GREETING });
    return reply.type('text/xml').send(renterTwiml(cfg, { ownerTarget: ownerTargetFor(pair) }));
  });

  app.post('/voice/incoming', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    const from = params.From ?? '';
    if (from && !limiter.allow(from)) {
      deps.logEvent({ event: 'call_rate_limited', callSid: params.CallSid });
      return reply.type('text/xml').send(sayAndHangupTwiml(TOO_MANY_CALLS));
    }
    const refused = await refusal(params.CallSid);
    if (refused) return reply.type('text/xml').send(refused);
    backendWaker.wake('call');
    return reply.type('text/xml').send(renterTwiml(cfg, {}));
  });

  app.post('/voice/owner', async (req, reply) => {
    if (!signedBody(cfg, req)) return reply.code(403).send('Forbidden');
    const bookingId = (req.query as Record<string, string | undefined>).bookingId ?? '';
    const request = coordinator.ownerRequest(bookingId);
    const twiml = request
      ? ownerTwiml(cfg, ownerGreeting(request), bookingId)
      : sayAndHangupTwiml('Sorry, this request is no longer open. Goodbye.');
    return reply.type('text/xml').send(twiml);
  });

  app.post('/call-status', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    const callSid = params.CallSid ?? '';
    const status = params.CallStatus ?? '';
    const bookingId = coordinator.bookingForOwnerCall(callSid);
    if (bookingId) {
      if (status === 'completed') {
        const timer = setTimeout(() => {
          pendingOwnerResolves.delete(timer);
          void coordinator.resolve(bookingId, { outcome: 'no_answer' });
        }, deps.ownerFinishMs ?? OWNER_FINISH_MS);
        pendingOwnerResolves.add(timer);
      } else if (OWNER_GONE_STATUSES.has(status)) {
        await coordinator.resolve(bookingId, { outcome: 'no_answer' });
      }
    } else if (status === 'completed') {
      coordinator.onRenterHangup(callSid);
      registry.end(callSid);
    }
    deps.logEvent({ event: 'call_status', callSid, status, owner: bookingId !== undefined });
    return reply.code(204).send();
  });

  app.post('/voice/callback', async (req, reply) => {
    if (!signedBody(cfg, req)) return reply.code(403).send('Forbidden');
    const bookingId = (req.query as Record<string, string | undefined>).bookingId ?? '';
    const callback = coordinator.callbackFor(bookingId);
    if (!callback?.kind) return reply.type('text/xml').send(sayAndHangupTwiml('Sorry, this call is no longer needed. Goodbye.'));
    const greeting = callbackGreeting(callback.kind, callback.car, callback.linkWay);
    const pair = RENTER_CLIENT_PATTERN.exec(callback.target)?.[1];
    if (pair) demoLinks.addEvent(pair, { step: 'assistant', detail: greeting });
    const params = { callerPhone: callback.target, ...(pair ? { ownerTarget: ownerTargetFor(pair) } : {}) };
    return reply.type('text/xml').send(renterTwiml(cfg, params, greeting));
  });

  await app.register((scope, _options, done) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.post('/backend/owner-answer', async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const signature = req.headers['x-signature'];
      if (!validCallbackSignature(cfg.VOICE_CALLBACK_SECRET, raw, Array.isArray(signature) ? signature[0] : signature)) {
        return reply.code(401).send({ code: 'bad_signature' });
      }
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.code(400).send({ code: 'bad_body' });
      }
      const parsed = linkAnswer.safeParse(json);
      if (!parsed.success) return reply.code(400).send({ code: 'bad_body' });
      const pair = pairFromOwnerTarget(coordinator.ownerRequest(parsed.data.bookingId)?.ownerTarget);
      if (pair) demoLinks.settleOwnerText(pair, parsed.data.bookingId, parsed.data.outcome);
      const status = await coordinator.onLinkAnswer(parsed.data.bookingId, parsed.data.outcome);
      deps.logEvent({ event: 'owner_link_answer', bookingId: parsed.data.bookingId, outcome: parsed.data.outcome, status });
      return reply.code(204).send();
    });
    done();
  });

  app.post('/connect-action', async (req, reply) => {
    if (!signedBody(cfg, req)) return reply.code(403).send('Forbidden');
    return reply.type('text/xml').send(HANGUP_TWIML);
  });

  app.get(
    '/ws',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (!isValidTwilioRequest(cfg, publicUrl(cfg, req, 'wss'), {}, signatureOf(req))) {
          await reply.code(403).send('Forbidden');
        }
      },
    },
    (socket) => {
      handleRelaySocket(socket, deps);
    },
  );

  return app;
}
