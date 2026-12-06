import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { renterTwiml } from './twilio/twiml.js';
import { isValidTwilioRequest } from './twilio/verify.js';

function publicUrl(cfg: Config, req: FastifyRequest): string {
  return `https://${cfg.PUBLIC_HOST}${req.url}`;
}

function signedBody(cfg: Config, req: FastifyRequest): Record<string, string> | null {
  const params = (req.body ?? {}) as Record<string, string>;
  const signature = req.headers['x-twilio-signature'];
  const sig = Array.isArray(signature) ? signature[0] : signature;
  return isValidTwilioRequest(cfg, publicUrl(cfg, req), params, sig) ? params : null;
}

export async function buildServer(cfg: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(formbody);
  await app.register(websocket);

  app.get('/health', async () => ({ ok: true }));

  app.post('/voice/incoming', async (req, reply) => {
    const params = signedBody(cfg, req);
    if (!params) return reply.code(403).send('Forbidden');
    return reply.type('text/xml').send(renterTwiml(cfg, {}));
  });

  return app;
}
