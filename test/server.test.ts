import twilio from 'twilio';
import { afterAll, describe, expect, it } from 'vitest';
import { DemoLinkStore } from '../src/demo-links.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

describe('server', async () => {
  const cfg = testConfig();
  const demoLinks = new DemoLinkStore();
  const app = await buildServer(cfg, { demoLinks });
  afterAll(() => app.close());

  it('reports health', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.json()).toEqual({ ok: true });
  });

  it('answers a signed incoming call with Conversation Relay TwiML', async () => {
    const body = { CallSid: 'CA1', From: '+233244000000' };
    const sig = twilio.getExpectedTwilioSignature(cfg.TWILIO_AUTH_TOKEN, 'https://voice.example.test/voice/incoming', body);
    const res = await app.inject({
      method: 'POST',
      url: '/voice/incoming',
      headers: { 'x-twilio-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(body).toString(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/xml');
    expect(res.body).toContain('<ConversationRelay');
  });

  it('refuses an unsigned incoming call', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/voice/incoming',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'CallSid=CA1',
    });
    expect(res.statusCode).toBe(403);
  });

  it('serves demo payment link per pair and rejects bad pairs', async () => {
    const bad = await app.inject({ method: 'GET', url: '/demo/payment-link?pair=not-valid' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'bad_pair' });

    const waiting = await app.inject({ method: 'GET', url: '/demo/payment-link?pair=a1b2c3d4' });
    expect(waiting.statusCode).toBe(200);
    expect(waiting.headers['cache-control']).toBe('no-store');
    expect(waiting.json()).toEqual({ ready: false });

    demoLinks.record('a1b2c3d4', {
      bookingId: 'b1',
      car: 'Honda Civic 2021',
      paymentLink: 'https://checkout.paystack.com/demo-abc',
      expiresAt: '2026-12-13T15:00:00Z',
    });

    const ready = await app.inject({ method: 'GET', url: '/demo/payment-link?pair=a1b2c3d4' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({
      ready: true,
      car: 'Honda Civic 2021',
      paymentLink: 'https://checkout.paystack.com/demo-abc',
      expiresAt: '2026-12-13T15:00:00Z',
    });

    demoLinks.addEvent('a1b2c3d4', { step: 'search', detail: 'Searched fleet: 4 cars free', ms: 142 });
    const status = await app.inject({ method: 'GET', url: '/demo/status?pair=a1b2c3d4' });
    expect(status.statusCode).toBe(200);
    expect(status.headers['cache-control']).toBe('no-store');
    const body = status.json<{ paymentLink: { car: string }; events: { step: string; ms?: number }[] }>();
    expect(body.paymentLink.car).toBe('Honda Civic 2021');
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ step: 'search', ms: 142 });
  });

  it('withdrawsOnlyTheCancelledBookingAndIgnoresALateLink', async () => {
    const pair = 'abcde123';
    const link = { bookingId: 'b1', car: 'Corolla', paymentLink: 'https://checkout.paystack.com/a', expiresAt: '' };
    demoLinks.record(pair, link);
    demoLinks.cancel(pair, 'b1');
    demoLinks.record(pair, link);
    const status = await app.inject({ method: 'GET', url: '/demo/status?pair=' + pair });
    expect(status.json()).toMatchObject({ paymentLink: null, cancelledBookings: ['b1'] });
    const newer = { ...link, bookingId: 'b2', paymentLink: 'https://checkout.paystack.com/b' };
    demoLinks.record(pair, newer);
    demoLinks.cancel(pair, 'b1');
    demoLinks.record(pair, link);
    expect(demoLinks.get(pair)).toEqual(newer);
  });

  it('includes Accra demo areas, barge-in cue, telemetry and payment link panel on /demo', async () => {
    const res = await app.inject({ method: 'GET', url: '/demo' });
    expect(res.statusCode).toBe(200);
    expect(res.body.replace(/\s+/g, ' ')).toContain('East Legon, Airport Residential, Osu, and Tema');
    expect(res.body).toContain('Try saying:');
    expect(res.body).toContain('interrupt the assistant mid-sentence');
    expect(res.body).toContain('id="payment-panel"');
    expect(res.body).toContain('id="telemetry-panel"');
    expect(res.body).toContain('id="renter-phone"');
    expect(res.body).toContain('id="owner-phone"');
    expect(res.body).not.toContain('demo-3d');

    expect(res.body).toMatch(/\.thread > \* \{\s*flex-shrink: 0;/);

    const traversal = await app.inject({ method: 'GET', url: '/demo-3d/../demo.html' });
    expect(traversal.statusCode).toBe(404);
  });
});
