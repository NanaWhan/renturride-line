import twilio from 'twilio';
import { afterAll, describe, expect, it } from 'vitest';
import { BackendWaker, WAKE_INTERVAL_MS } from '../src/backend/wake.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

type Logged = Record<string, unknown>;

function fakeFetch(respond: () => Promise<Response>) {
  const calls: { url: string; signal?: AbortSignal }[] = [];
  const impl = ((input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), signal: init?.signal ?? undefined });
    return respond();
  }) as typeof fetch;
  return { calls, impl };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('BackendWaker', () => {
  it('pings the backend ready endpoint once', async () => {
    const logs: Logged[] = [];
    const fetch = fakeFetch(async () => new Response('{}', { status: 200 }));
    const waker = new BackendWaker('http://backend.test', { fetchImpl: fetch.impl, log: (e) => logs.push(e), now: () => 0 });

    expect(waker.wake('demo')).toBe(true);
    await settle();

    expect(fetch.calls.map((c) => c.url)).toEqual(['http://backend.test/health/ready']);
    expect(fetch.calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(logs).toEqual([{ event: 'backend_wake', reason: 'demo', status: 200, ms: 0 }]);
  });

  it('cancels the response body so the connection is released', async () => {
    let cancelled = 0;
    const body = new ReadableStream({
      cancel() {
        cancelled++;
      },
    });
    const fetch = fakeFetch(async () => new Response(body, { status: 200 }));
    new BackendWaker('http://backend.test', { fetchImpl: fetch.impl, log: () => {}, now: () => 0 }).wake('demo');
    await settle();

    expect(cancelled).toBe(1);
  });

  it('logs the wake even when the body cannot be cancelled', async () => {
    const logs: Logged[] = [];
    const res = { status: 200, body: { cancel: () => Promise.reject(new Error('locked')) } } as unknown as Response;
    const fetch = fakeFetch(async () => res);
    new BackendWaker('http://backend.test', { fetchImpl: fetch.impl, log: (e) => logs.push(e), now: () => 0 }).wake('demo');
    await settle();

    expect(logs).toEqual([{ event: 'backend_wake', reason: 'demo', status: 200, ms: 0 }]);
  });

  it('keeps a path in the base url', async () => {
    const fetch = fakeFetch(async () => new Response('{}'));
    new BackendWaker('http://backend.test/api-root/', { fetchImpl: fetch.impl, log: () => {} }).wake('demo');

    expect(fetch.calls[0]?.url).toBe('http://backend.test/api-root/health/ready');
  });

  it('skips a second wake inside the interval and pings again after it', () => {
    let now = 1_000;
    const fetch = fakeFetch(async () => new Response('{}'));
    const waker = new BackendWaker('http://backend.test', { fetchImpl: fetch.impl, log: () => {}, now: () => now });

    expect(waker.wake('demo')).toBe(true);
    now += WAKE_INTERVAL_MS - 1;
    expect(waker.wake('call')).toBe(false);
    now += 1;
    expect(waker.wake('call')).toBe(true);
    expect(fetch.calls).toHaveLength(2);
  });

  it('never throws or rejects when the backend is down', async () => {
    const logs: Logged[] = [];
    const fetch = fakeFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const waker = new BackendWaker('http://backend.test', { fetchImpl: fetch.impl, log: (e) => logs.push(e) });

    expect(() => waker.wake('call')).not.toThrow();
    await settle();

    expect(logs).toEqual([{ event: 'backend_wake_failed', reason: 'call', error: 'TypeError' }]);
  });

  it('survives a fetch that throws synchronously', () => {
    const logs: Logged[] = [];
    const impl = (() => {
      throw new Error('boom');
    }) as unknown as typeof fetch;
    const waker = new BackendWaker('http://backend.test', { fetchImpl: impl, log: (e) => logs.push(e) });

    expect(() => waker.wake('call')).not.toThrow();
    expect(logs).toEqual([{ event: 'backend_wake_failed', reason: 'call', error: 'Error' }]);
  });

  it('logs a 503 from a backend whose database is down', async () => {
    const logs: Logged[] = [];
    const fetch = fakeFetch(async () => new Response('{}', { status: 503 }));
    new BackendWaker('http://backend.test', { fetchImpl: fetch.impl, log: (e) => logs.push(e), now: () => 0 }).wake('demo');
    await settle();

    expect(logs).toEqual([{ event: 'backend_wake', reason: 'demo', status: 503, ms: 0 }]);
  });
});

describe('server wakes the backend', async () => {
  const cfg = testConfig();
  const reasons: string[] = [];
  const waker = { wake: (reason: string) => (reasons.push(reason), true) } as unknown as BackendWaker;
  const neverAnswers = { wake: () => new Promise(() => {}) } as unknown as BackendWaker;
  const app = await buildServer(cfg, { waker });
  const slowApp = await buildServer(cfg, { waker: neverAnswers });
  afterAll(async () => {
    await app.close();
    await slowApp.close();
  });

  function signedForm(path: string, body: Record<string, string>) {
    const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, `https://voice.example.test${path}`, body);
    return {
      method: 'POST' as const,
      url: path,
      headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(body).toString(),
    };
  }

  it('on opening the demo page', async () => {
    reasons.length = 0;
    const res = await app.inject({ method: 'GET', url: '/demo' });
    expect(res.statusCode).toBe(200);
    expect(reasons).toEqual(['demo']);
  });

  it('on a signed incoming phone call', async () => {
    reasons.length = 0;
    const res = await app.inject(signedForm('/voice/incoming', { CallSid: 'CA1', From: '+233244000001' }));
    expect(res.statusCode).toBe(200);
    expect(reasons).toEqual(['call']);
  });

  it('on a signed browser call from the demo page', async () => {
    reasons.length = 0;
    const res = await app.inject(signedForm('/voice/client', { CallSid: 'CA2', From: 'client:renter-0123abcd' }));
    expect(res.body).toContain('<ConversationRelay');
    expect(reasons).toEqual(['call']);
  });

  it('not on an unsigned call', async () => {
    reasons.length = 0;
    const res = await app.inject({
      method: 'POST',
      url: '/voice/incoming',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'CallSid=CA3',
    });
    expect(res.statusCode).toBe(403);
    expect(reasons).toEqual([]);
  });

  it('without waiting for the backend to answer', async () => {
    const res = await slowApp.inject(signedForm('/voice/incoming', { CallSid: 'CA4', From: '+233244000002' }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<ConversationRelay');
  });
});
