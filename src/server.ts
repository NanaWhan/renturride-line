import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { systemPromptFor } from './agent/prompts.js';
import { BackendClient } from './backend/client.js';
import type { Config } from './config.js';
import { callbackGreeting, linkAnswer, validCallbackSignature } from './callbacks.js';
import { Coordinator } from './coordinator.js';
import { CallRateLimiter, TOO_MANY_CALLS } from './guards.js';
import { FallbackProvider } from './llm/fallback.js';
import { GeminiProvider } from './llm/gemini.js';
import { GroqProvider } from './llm/groq.js';
import { logTurn } from './metrics.js';
import { handleRelaySocket, type RelayDeps } from './relay.js';
import { ownerGreeting, ownerKeyHandler, ownerTools } from './tools/owner.js';
import { renterTools } from './tools/renter.js';
import { ownerCallPlacer, renterCallbackPlacer } from './twilio/calls.js';
import { HANGUP_TWIML, ownerTwiml, renterTwiml, sayAndHangupTwiml } from './twilio/twiml.js';
import { isValidTwilioRequest } from './twilio/verify.js';

function publicUrl(cfg: Config, req: FastifyRequest, scheme: 'https' | 'wss' = 'https'): string {
  return `${scheme}://${cfg.PUBLIC_HOST}${req.url}`;
}

function signatureOf(req: FastifyRequest): string | undefined {
  const signature = req.headers['x-twilio-signature'];
  return Array.isArray(signature) ? signature[0] : signature;
}

function signedBody(cfg: Config, req: FastifyRequest): Record<string, string> | null {
  const params = (req.body ?? {}) as Record<string, string>;
  return isValidTwilioRequest(cfg, publicUrl(cfg, req), params, signatureOf(req)) ? params : null;
}

const OWNER_GONE_STATUSES = new Set(['no-answer', 'busy', 'failed', 'canceled', 'completed']);

function logEvent(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}

function defaultCoordinator(cfg: Config): Coordinator {
  return new Coordinator({
    backend: BackendClient.fromConfig(cfg),
    placeCall: ownerCallPlacer(cfg),
    placeRenterCall: renterCallbackPlacer(cfg),
    log: logEvent,
  });
}

function defaultDeps(cfg: Config, coordinator: Coordinator): RelayDeps {
  const renter = renterTools(BackendClient.fromConfig(cfg), {
    coordinator,
    targetFor: (session) => session.facts.ownerTarget ?? cfg.OWNER_TARGET_FOR_PHONE_CALLERS,
  });
  const owner = ownerTools(coordinator);
  return {
    provider: new FallbackProvider(GroqProvider.fromConfig(cfg), GeminiProvider.fromConfig(cfg)),
    toolsFor: (role) => (role === 'renter' ? renter : owner),
    systemFor: (role) => systemPromptFor(role),
    logTurn: (entry) => void logTurn(entry).catch(() => undefined),
    logEvent,
    onSetup: (session) => {
      if (session.role !== 'owner') return;
      const request = session.facts.bookingId ? coordinator.ownerRequest(session.facts.bookingId) : undefined;
      if (request) session.facts.request = ownerGreeting(request);
    },
    onDtmf: ownerKeyHandler(coordinator),
    onClose: (session) => {
      if (session.role === 'renter') coordinator.onRenterHangup(session.callSid);
    },
  };
}

export async function buildServer(
  cfg: Config,
  overrides: Partial<RelayDeps> & { coordinator?: Coordinator; limiter?: CallRateLimiter } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(formbody);
  await app.register(websocket);
  const { coordinator = defaultCoordinator(cfg), limiter = new CallRateLimiter(), ...relayOverrides } = overrides;
  const deps: RelayDeps = { ...defaultDeps(cfg, coordinator), ...relayOverrides };

  app.get('/health', async () => ({ ok: true }));

  app.post('/voice/incoming', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    const from = params.From ?? '';
    if (from && !limiter.allow(from)) {
      deps.logEvent({ event: 'call_rate_limited', callSid: params.CallSid });
      return reply.type('text/xml').send(sayAndHangupTwiml(TOO_MANY_CALLS));
    }
    return reply.type('text/xml').send(renterTwiml(cfg, {}));
  });

  app.post('/voice/owner', async (req, reply) => {
    if (!signedBody(cfg, req)) return reply.code(403).send('Forbidden');
    const bookingId = (req.query as Record<string, string | undefined>).bookingId ?? '';
    const request = coordinator.ownerRequest(bookingId);
    const twiml = request ? ownerTwiml(cfg, ownerGreeting(request), bookingId) : sayAndHangupTwiml('Sorry, this request is no longer open. Goodbye.');
    return reply.type('text/xml').send(twiml);
  });

  app.post('/call-status', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    const callSid = params.CallSid ?? '';
    const status = params.CallStatus ?? '';
    const bookingId = coordinator.bookingForOwnerCall(callSid);
    if (bookingId) {
      if (OWNER_GONE_STATUSES.has(status)) await coordinator.resolve(bookingId, { outcome: 'no_answer' });
    } else if (status === 'completed') {
      coordinator.onRenterHangup(callSid);
    }
    deps.logEvent({ event: 'call_status', callSid, status, owner: bookingId !== undefined });
    return reply.code(204).send();
  });

  app.post('/voice/callback', async (req, reply) => {
    if (!signedBody(cfg, req)) return reply.code(403).send('Forbidden');
    const bookingId = (req.query as Record<string, string | undefined>).bookingId ?? '';
    const callback = coordinator.callbackFor(bookingId);
    const twiml = callback?.kind
      ? renterTwiml(cfg, { callerPhone: callback.target }, callbackGreeting(callback.kind, callback.car))
      : sayAndHangupTwiml('Sorry, this call is no longer needed. Goodbye.');
    return reply.type('text/xml').send(twiml);
  });

  await app.register(async (scope) => {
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
      const status = await coordinator.onLinkAnswer(parsed.data.bookingId, parsed.data.outcome);
      deps.logEvent({ event: 'owner_link_answer', bookingId: parsed.data.bookingId, outcome: parsed.data.outcome, status });
      return reply.code(204).send();
    });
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
