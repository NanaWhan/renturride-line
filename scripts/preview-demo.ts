import { readFileSync } from 'node:fs';
import Fastify from 'fastify';

const upstream = process.env.PREVIEW_UPSTREAM ?? 'https://renturride-line.fly.dev';
const port = Number(process.env.PREVIEW_PORT ?? 4321);
const publicFile = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');

const app = Fastify();

app.get('/', async (_req, reply) => reply.redirect('/demo'));
app.get('/demo', async (_req, reply) => reply.type('text/html; charset=utf-8').send(publicFile('demo.html')));
app.get('/demo.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').send(publicFile('demo.js')));

for (const path of ['/token', '/demo/status']) {
  app.get(path, async (req, reply) => {
    const code = req.headers['x-access-code'];
    const headers: Record<string, string> = typeof code === 'string' ? { 'x-access-code': code } : {};
    const res = await fetch(new URL(req.url, upstream), { headers, signal: AbortSignal.timeout(20_000) });
    return reply
      .code(res.status)
      .type('application/json')
      .header('cache-control', 'no-store')
      .send(await res.text());
  });
}

app.post('/demo/owner-answer', async (req, reply) => {
  const res = await fetch(new URL(req.url, upstream), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req.body),
    signal: AbortSignal.timeout(20_000),
  });
  return reply
    .code(res.status)
    .type('application/json')
    .send(await res.text());
});

await app.listen({ port, host: '127.0.0.1' });
console.log(`Demo page on http://localhost:${port}/demo, live calls through ${upstream}`);
