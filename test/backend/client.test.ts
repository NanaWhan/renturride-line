import { describe, expect, it } from 'vitest';
import { BackendClient, BackendError } from '../../src/backend/client.js';

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
}

const car = {
  vehicleId: '11111111-1111-1111-1111-111111111111',
  companyId: '22222222-2222-2222-2222-222222222222',
  name: 'Toyota Corolla 2019',
  transmission: 'automatic',
  dailyRate: 450,
  totalAmount: 900,
  totalToPay: 1102.5,
  location: 'East Legon',
  ownerPhone: '+233244000001',
  ownerAnswerRate: 0.5,
};

const holdReq = {
  vehicleId: car.vehicleId,
  start: '2026-12-11T10:00:00Z',
  end: '2026-12-13T18:00:00Z',
  customerName: 'Ama',
  customerPhone: '+233244123456',
  pickupArea: 'Osu',
  idempotencyKey: 'CA1:car',
};

describe('BackendClient', () => {
  it('cancelsAHold', async () => {
    const { impl, calls } = fakeFetch(200, { holdStatus: 'cancelled' });
    const result = await new BackendClient('http://backend.test', 'tok', impl).cancelHold('b 1');
    expect(result).toEqual({ ok: true, value: { holdStatus: 'cancelled' } });
    expect(String(calls[0]?.url)).toBe('http://backend.test/api/voice/holds/b%201/cancel');
  });

  it('saysWhenACancelledHoldWasAlreadyPaid', async () => {
    const { impl } = fakeFetch(409, { code: 'already_paid', message: 'That booking is already paid' });
    expect(await new BackendClient('http://backend.test', 'tok', impl).cancelHold('b1')).toMatchObject({ ok: false, code: 'already_paid' });
  });

  it('sendsVoiceTokenAndSearchQuery', async () => {
    const { impl, calls } = fakeFetch(200, [car]);
    const client = new BackendClient('http://backend.test/', 'tok', impl);
    const result = await client.searchCars({
      start: '2026-12-11T10:00:00Z',
      end: '2026-12-13T18:00:00Z',
      area: 'East Legon',
      transmission: 'automatic',
    });
    expect(result).toEqual({ ok: true, value: [car] });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/api/voice/vehicles/search');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      start: '2026-12-11T10:00:00Z',
      end: '2026-12-13T18:00:00Z',
      area: 'East Legon',
      transmission: 'automatic',
    });
    expect(new Headers(calls[0]!.init.headers).get('x-voice-token')).toBe('tok');
  });

  it('postsHoldAsJson', async () => {
    const { impl, calls } = fakeFetch(201, {
      bookingId: 'b1',
      holdExpiresAt: '2026-12-07T10:30:00Z',
      totalAmount: 900,
      totalToPay: 1102.5,
    });
    const result = await new BackendClient('http://backend.test', 'tok', impl).createHold(holdReq);
    expect(result).toEqual({
      ok: true,
      value: { bookingId: 'b1', holdExpiresAt: '2026-12-07T10:30:00Z', totalAmount: 900, totalToPay: 1102.5 },
    });
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual(holdReq);
  });

  it('refusesASearchWithoutTheFullPrice', async () => {
    const { totalToPay: _, ...rentalOnly } = car;
    const { impl } = fakeFetch(200, [rentalOnly]);
    const query = { start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z' };
    await expect(new BackendClient('http://backend.test', 'tok', impl).searchCars(query)).rejects.toThrow(BackendError);
  });

  it('maps409UnavailableToFailure', async () => {
    const { impl } = fakeFetch(409, { code: 'unavailable' });
    expect(await new BackendClient('http://backend.test', 'tok', impl).createHold(holdReq)).toEqual({ ok: false, code: 'unavailable' });
  });

  it('maps400ToBadRequestWithMessage', async () => {
    const { impl } = fakeFetch(400, { message: 'end must be after start' });
    const result = await new BackendClient('http://backend.test', 'tok', impl).searchCars({ start: 'a', end: 'b' });
    expect(result).toEqual({ ok: false, code: 'bad_request', message: 'end must be after start' });
  });

  it('maps404ToNotFound', async () => {
    const { impl } = fakeFetch(404, {});
    expect(await new BackendClient('http://backend.test', 'tok', impl).paymentLink('b1')).toEqual({ ok: false, code: 'not_found' });
  });

  it('throwsOnServerAndAuthErrors', async () => {
    for (const status of [401, 500]) {
      const { impl } = fakeFetch(status, {});
      await expect(new BackendClient('http://backend.test', 'tok', impl).bookingsByPhone('+233244123456')).rejects.toThrow(BackendError);
    }
  });

  it('throwsOnUnexpectedResponseShape', async () => {
    const { impl } = fakeFetch(200, [{ name: 'no id' }]);
    await expect(new BackendClient('http://backend.test', 'tok', impl).searchCars({ start: 'a', end: 'b' })).rejects.toThrow(
      'unexpected response',
    );
  });

  it('timesOut', async () => {
    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)))) as typeof fetch;
    await expect(new BackendClient('http://backend.test', 'tok', hang, 20).bookingsByPhone('+233244123456')).rejects.toThrow(
      'did not answer within 20 ms',
    );
  });

  it('encodesPathAndQueryValues', async () => {
    const { impl, calls } = fakeFetch(200, []);
    await new BackendClient('http://backend.test', 'tok', impl).bookingsByPhone('+233244123456');
    expect(new URL(calls[0]!.url).searchParams.get('phone')).toBe('+233244123456');
  });
});
