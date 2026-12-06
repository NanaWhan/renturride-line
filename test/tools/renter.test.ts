import { describe, expect, it } from 'vitest';
import type { RenterBackend } from '../../src/tools/renter.js';
import { markOwnerYes, renterTools } from '../../src/tools/renter.js';
import { CallSession } from '../../src/agent/session.js';

const corolla = {
  vehicleId: 'v-corolla', companyId: 'c1', name: 'Toyota Corolla 2019', transmission: 'automatic', dailyRate: 450,
  totalAmount: 900, location: 'East Legon', ownerPhone: '+233244000001', ownerAnswerRate: 0.8,
};
const fit = { ...corolla, vehicleId: 'v-fit', name: 'Honda Fit 2018', transmission: 'manual', dailyRate: 300, totalAmount: 600, location: null };

function fakeBackend(overrides: Partial<RenterBackend> = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const backend: RenterBackend = {
    searchCars: async (...args) => { calls.push({ method: 'searchCars', args }); return { ok: true, value: [corolla, fit] }; },
    createHold: async (...args) => { calls.push({ method: 'createHold', args }); return { ok: true, value: { bookingId: 'b1', holdExpiresAt: '2026-12-07T10:30:00Z', totalAmount: 900 } }; },
    paymentLink: async (...args) => { calls.push({ method: 'paymentLink', args }); return { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-07T11:00:00Z' } }; },
    bookingsByPhone: async (...args) => {
      calls.push({ method: 'bookingsByPhone', args });
      return { ok: true, value: [{ bookingId: 'b1', displayId: 'RR-1001', carName: 'Toyota Corolla 2019', start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z', status: 'pending', paid: false }] };
    },
    ...overrides,
  };
  return { backend, calls };
}

function session(callerPhone = '0244123456') {
  const s = new CallSession('CA1', 'renter');
  s.facts.callerPhone = callerPhone;
  return s;
}

const searchArgs = { start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z', area: 'East Legon' };

async function searched(backend: RenterBackend, s = session()) {
  const tools = renterTools(backend);
  await tools.search_cars!.run(searchArgs, s);
  return { tools, s };
}

describe('renter tools', () => {
  it('exposesTheFourRenterTools', () => {
    expect(Object.keys(renterTools(fakeBackend().backend)).sort()).toEqual(['create_hold', 'get_booking_status', 'search_cars', 'send_payment_link']);
  });

  it('searchResultIsSpeakable', async () => {
    const { backend } = fakeBackend();
    const text = await renterTools(backend).search_cars!.run(searchArgs, session());
    expect(text).not.toMatch(/[{}[\]]|v-corolla/);
    expect(text).toContain('Option 1: Toyota Corolla 2019, automatic, 450 cedis a day, 900 cedis in total, in East Legon.');
    expect(text).toContain('Option 2: Honda Fit 2018, manual, 300 cedis a day, 600 cedis in total.');
  });

  it('searchSaysWhenNothingIsFree', async () => {
    const { backend } = fakeBackend({ searchCars: async () => ({ ok: true, value: [] }) });
    expect(await renterTools(backend).search_cars!.run(searchArgs, session())).toBe('No free cars for those dates and filters.');
  });

  it('searchRejectsBadArgumentsWithoutCallingBackend', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).search_cars!.run({ start: 'Friday', end: 'Sunday' }, session());
    expect(text).toMatch(/^Error: start and end must be ISO 8601/);
    expect(calls).toEqual([]);
  });

  it('searchPassesBackendValidationMessage', async () => {
    const { backend } = fakeBackend({ searchCars: async () => ({ ok: false, code: 'bad_request', message: 'start is in the past' }) });
    expect(await renterTools(backend).search_cars!.run(searchArgs, session())).toBe('Error: start is in the past');
  });

  it('createHoldUsesCallSidIdempotencyKey', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    const text = await tools.create_hold!.run({ option: 2, customerName: 'Ama Mensah', pickupArea: 'Osu' }, s);
    expect(calls.at(-1)).toEqual({
      method: 'createHold',
      args: [{ vehicleId: 'v-fit', start: searchArgs.start, end: searchArgs.end, customerName: 'Ama Mensah', customerPhone: '+233244123456', pickupArea: 'Osu', idempotencyKey: 'CA1:v-fit' }],
    });
    expect(text).toContain('Held the Honda Fit 2018 for 30 minutes');
    expect(s.facts.heldCar).toBe('Honda Fit 2018');
  });

  it('createHoldNeedsASearchFirst', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, session());
    expect(text).toBe('Error: search for cars first, then hold one of the options.');
    expect(calls).toEqual([]);
  });

  it('createHoldRefusesUnknownOption', async () => {
    const { backend } = fakeBackend();
    const { tools, s } = await searched(backend);
    expect(await tools.create_hold!.run({ option: 3, customerName: 'Ama', pickupArea: 'Osu' }, s)).toBe('Error: there is no option 3. Choose 1 to 2.');
  });

  it('createHoldAsksForPhoneWhenCallerIdIsNotAPhone', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    const text = await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    expect(text).toMatch(/^Error: I need the caller's mobile number/);
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu', customerPhone: '024 412 3456' }, s);
    expect(calls.at(-1)?.args[0]).toMatchObject({ customerPhone: '+233244123456' });
  });

  it('holdConflictIsSpeakable', async () => {
    const { backend } = fakeBackend({ createHold: async () => ({ ok: false, code: 'unavailable' }) });
    const { tools, s } = await searched(backend);
    expect(await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s)).toBe(
      'That car was just taken by someone else. Offer the caller another option.',
    );
  });

  it('sendPaymentLinkRefusedWithoutOwnerYes', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    const text = await tools.send_payment_link!.run({}, s);
    expect(text).toBe('Not sent: the owner has not confirmed the car yet.');
    expect(calls.map((c) => c.method)).not.toContain('paymentLink');
  });

  it('sendPaymentLinkRefusedWithoutHold', async () => {
    const { backend, calls } = fakeBackend();
    expect(await renterTools(backend).send_payment_link!.run({}, session())).toBe('Not sent: there is no car on hold yet.');
    expect(calls).toEqual([]);
  });

  it('sendPaymentLinkAfterOwnerYes', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    markOwnerYes(s, 'b1');
    const text = await tools.send_payment_link!.run({}, s);
    expect(calls.at(-1)).toEqual({ method: 'paymentLink', args: ['b1'] });
    expect(text).toBe('Payment link sent by text message to the caller.');
  });

  it('bookingStatusUsesCallerPhone', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({}, session());
    expect(calls).toEqual([{ method: 'bookingsByPhone', args: ['+233244123456'] }]);
    expect(text).toBe('Booking RR-1001: Toyota Corolla 2019, Friday 11 December 10:00 to Sunday 13 December 18:00, pending, not paid.');
  });

  it('bookingStatusWithNoBookings', async () => {
    const { backend } = fakeBackend({ bookingsByPhone: async () => ({ ok: true, value: [] }) });
    expect(await renterTools(backend).get_booking_status!.run({}, session())).toBe('No bookings found for this phone number.');
  });
});
