import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { systemPromptFor } from './agent/prompts.js';
import { BackendClient } from './backend/client.js';
import type { Config } from './config.js';
import { FallbackProvider } from './llm/fallback.js';
import { GeminiProvider } from './llm/gemini.js';
import { GroqProvider } from './llm/groq.js';
import { logTurn } from './metrics.js';
import { handleRelaySocket, type RelayDeps } from './relay.js';
import { renterTools } from './tools/renter.js';
import { renterTwiml } from './twilio/twiml.js';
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

function defaultDeps(cfg: Config): RelayDeps {
  const renter = renterTools(BackendClient.fromConfig(cfg));
  return {
    provider: new FallbackProvider(GroqProvider.fromConfig(cfg), GeminiProvider.fromConfig(cfg)),
    toolsFor: (role) => (role === 'renter' ? renter : {}),
    systemFor: (role) => systemPromptFor(role),
    logTurn: (entry) => void logTurn(entry).catch(() => undefined),
    logEvent: (entry) => console.log(JSON.stringify(entry)),
  };
}

export async function buildServer(cfg: Config, overrides: Partial<RelayDeps> = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(formbody);
  await app.register(websocket);
  const deps: RelayDeps = { ...defaultDeps(cfg), ...overrides };

  app.get('/health', async () => ({ ok: true }));

  app.post('/voice/incoming', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    return reply.type('text/xml').send(renterTwiml(cfg, {}));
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
