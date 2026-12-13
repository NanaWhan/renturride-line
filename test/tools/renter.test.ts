import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerRequest, ScheduleCallbackResult, WaitResult } from '../../src/coordinator.js';
import type { RenterBackend } from '../../src/tools/renter.js';
import { markOwnerYes, renterTools } from '../../src/tools/renter.js';
import { CallSession } from '../../src/agent/session.js';

const corolla = {
  vehicleId: 'v-corolla',
  companyId: 'c1',
  name: 'Toyota Corolla 2019',
  transmission: 'automatic',
  dailyRate: 450,
  totalAmount: 900,
  location: 'East Legon',
  ownerPhone: '+233244000001',
  ownerAnswerRate: 0.8,
};
const fit = {
  ...corolla,
  vehicleId: 'v-fit',
  name: 'Honda Fit 2018',
  transmission: 'manual',
  dailyRate: 300,
  totalAmount: 600,
  location: null,
};

function fakeBackend(overrides: Partial<RenterBackend> = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const backend: RenterBackend = {
    searchCars: async (...args) => {
      calls.push({ method: 'searchCars', args });
      return { ok: true, value: [corolla, fit] };
    },
    createHold: async (...args) => {
      calls.push({ method: 'createHold', args });
      return { ok: true, value: { bookingId: 'b1', holdExpiresAt: '2026-12-07T10:30:00Z', totalAmount: 900 } };
    },
    paymentLink: async (...args) => {
      calls.push({ method: 'paymentLink', args });
      return { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-07T11:00:00Z' } };
    },
    ownerLink: async (...args) => {
      calls.push({ method: 'ownerLink', args });
      return { ok: true, value: { linkExpiresAt: '2026-12-07T10:30:00Z' } };
    },
    bookingsByPhone: async (...args) => {
      calls.push({ method: 'bookingsByPhone', args });
      return {
        ok: true,
        value: [
          {
            bookingId: 'b1',
            displayId: 'RR-1001',
            carName: 'Toyota Corolla 2019',
            start: '2026-12-11T10:00:00Z',
            end: '2026-12-13T18:00:00Z',
            status: 'pending',
            paid: false,
          },
        ],
      };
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
    expect(Object.keys(renterTools(fakeBackend().backend)).sort()).toEqual([
      'create_hold',
      'get_booking_status',
      'search_cars',
      'send_payment_link',
    ]);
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
      args: [
        {
          vehicleId: 'v-fit',
          start: searchArgs.start,
          end: searchArgs.end,
          customerName: 'Ama Mensah',
          customerPhone: '+233244123456',
          pickupArea: 'Osu',
          idempotencyKey: `CA1:v-fit:${searchArgs.start}:${searchArgs.end}`,
        },
      ],
    });
    expect(text).toContain('Held the Honda Fit 2018 for 30 minutes');
    expect(s.facts.heldCar).toBe('Honda Fit 2018');
  });

  it('holdForTheSameCarWithNewDatesGetsADifferentKey', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    await tools.search_cars!.run({ ...searchArgs, start: '2026-12-18T10:00:00Z', end: '2026-12-20T18:00:00Z' }, s);
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    const keys = calls.filter((c) => c.method === 'createHold').map((c) => (c.args[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe('CA1:v-corolla:2026-12-18T10:00:00Z:2026-12-20T18:00:00Z');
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
    expect(await tools.create_hold!.run({ option: 3, customerName: 'Ama', pickupArea: 'Osu' }, s)).toBe(
      'Error: there is no option 3. Choose 1 to 2.',
    );
  });

  it('createHoldAsksForPhoneWhenCallerIdIsNotAPhone', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    const text = await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    expect(text).toMatch(/^Error: I need the caller's mobile number/);
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
    s.history.push({ role: 'user', content: 'My number is 024 412 3456' });
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu', customerPhone: '024 412 3456' }, s);
    expect(calls.at(-1)?.args[0]).toMatchObject({ customerPhone: '+233244123456' });
  });

  it('createHoldRefusesSameTurnRetryAfterMissingPhone', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu' }, s);
    const retry = await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu', customerPhone: '0244998877' }, s);
    expect(retry).toMatch(/^Error: stop and ask the caller for their mobile number/);
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
  });

  it('createHoldRefusesPlaceholderPhoneNumbers', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    for (const fake of ['0241234567', '0240000000', '0201111111']) {
      s.history.push({ role: 'user', content: 'turn' });
      const text = await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu', customerPhone: fake }, s);
      expect(text).toMatch(/placeholder number/i);
    }
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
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
    expect(calls).toContainEqual({ method: 'paymentLink', args: ['b1'] });
    expect(text).toBe(
      'Payment link sent by text message to the caller. Booking reference is RR-1001. Tell the caller their booking reference.',
    );
  });

  it('bookingStatusUsesCallerPhone', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({}, session());
    expect(calls).toEqual([{ method: 'bookingsByPhone', args: ['+233244123456'] }]);
    expect(text).toBe('Booking RR-1001: Toyota Corolla 2019, Friday 11 December 10:00 to Sunday 13 December 18:00, pending, not paid.');
  });

  it('bookingStatusUsesThePhoneArgumentWhenGiven', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({ phone: '024 999 8877', reference: 'rr 1001' }, session());
    expect(calls).toEqual([{ method: 'bookingsByPhone', args: ['+233249998877'] }]);
    expect(text).toContain('Booking RR-1001');
  });

  it('bookingStatusForAnotherNumberNeedsTheBookingReference', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({ phone: '024 999 8877' }, session());
    expect(text).toBe('Error: for another phone number I also need the booking reference. Ask the caller for it.');
    expect(calls).toEqual([]);
  });

  it('bookingStatusForAnotherNumberWithAWrongReferenceRevealsNothing', async () => {
    const { backend } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({ phone: '024 999 8877', reference: 'RR-9999' }, session());
    expect(text).toBe('No booking with that reference for this phone number.');
  });

  it('bookingStatusForTheCallersOwnNumberNeedsNoReference', async () => {
    const { backend } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({ phone: '+233244123456' }, session());
    expect(text).toContain('Booking RR-1001');
  });

  it('bookingStatusWithAnInvalidPhoneArgumentDoesNotCallTheBackend', async () => {
    const { backend, calls } = fakeBackend();
    const run = renterTools(backend).get_booking_status!.run;
    for (const phone of ['12ab', '', 'client:renter-demo', 42]) {
      expect(await run({ phone }, session())).toBe('Error: that phone number is not valid. Ask the caller to say it again.');
    }
    expect(calls).toEqual([]);
  });

  it('bookingStatusWithNoArgumentAndAClientCallerAsksForTheNumber', async () => {
    const { backend, calls } = fakeBackend();
    const run = renterTools(backend).get_booking_status!.run;
    const expected = 'Error: I need the phone number used for the booking. Ask the caller for it.';
    expect(await run({}, session('client:renter-demo'))).toBe(expected);
    expect(await run({}, session(''))).toBe(expected);
    expect(calls).toEqual([]);
  });

  it('bookingStatusPhoneArgumentWorksForAClientCaller', async () => {
    const { backend, calls } = fakeBackend();
    await renterTools(backend).get_booking_status!.run({ phone: '+233244123456', reference: 'RR-1001' }, session('client:renter-demo'));
    expect(calls).toEqual([{ method: 'bookingsByPhone', args: ['+233244123456'] }]);
  });

  it('bookingStatusToolDeclaresAnOptionalPhoneArgument', () => {
    const spec = renterTools(fakeBackend().backend).get_booking_status!.spec;
    expect(spec.parameters).toMatchObject({ type: 'object', properties: { phone: { type: 'string' }, reference: { type: 'string' } } });
    expect(spec.parameters).not.toHaveProperty('required');
  });

  it('bookingStatusWithNoBookings', async () => {
    const { backend } = fakeBackend({ bookingsByPhone: async () => ({ ok: true, value: [] }) });
    expect(await renterTools(backend).get_booking_status!.run({}, session())).toBe('No bookings found for this phone number.');
  });
});

function fakeOwner(result: WaitResult | (() => Promise<WaitResult>), scheduled: ScheduleCallbackResult = 'scheduled') {
  const requests: { req: OwnerRequest; timeoutMs: number | undefined }[] = [];
  const callbacks: { bookingId: string; target: string }[] = [];
  const expiries: (string | undefined)[] = [];
  return {
    requests,
    callbacks,
    expiries,
    owner: {
      coordinator: {
        scheduleCallback: (bookingId: string, target: string, linkExpiresAt?: string) => {
          callbacks.push({ bookingId, target });
          expiries.push(linkExpiresAt);
          return scheduled;
        },
        requestOwnerAnswer: (req: OwnerRequest, timeoutMs?: number) => {
          requests.push({ req, timeoutMs });
          return typeof result === 'function' ? result() : Promise.resolve(result);
        },
      },
      targetFor: (s: CallSession) => s.facts.ownerTarget ?? 'simulated',
    },
  };
}

async function held(owner: ReturnType<typeof fakeOwner>['owner'], backend = fakeBackend().backend) {
  const tools = renterTools(backend, owner);
  const s = session();
  await tools.search_cars!.run(searchArgs, s);
  await tools.create_hold!.run({ option: 1, customerName: 'Ama Mensah', pickupArea: 'Osu' }, s);
  return { tools, s };
}

function ctx() {
  const said: string[] = [];
  const controller = new AbortController();
  return { said, controller, ctx: { say: (t: string) => void said.push(t), signal: controller.signal } };
}

describe('confirm_with_owner', () => {
  afterEach(() => vi.useRealTimers());

  it('offeredOnlyWithACoordinator', () => {
    expect(Object.keys(renterTools(fakeBackend().backend, fakeOwner({ outcome: 'yes' }).owner))).toContain('confirm_with_owner');
    expect(Object.keys(renterTools(fakeBackend().backend))).not.toContain('confirm_with_owner');
    expect(Object.keys(renterTools(fakeBackend().backend, fakeOwner({ outcome: 'yes' }).owner))).toContain('schedule_callback');
  });

  it('asksTheCoordinatorAboutTheHeldCar', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const { tools, s } = await held(f.owner);
    s.facts.ownerTarget = 'client:owner-demo';
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(f.requests).toEqual([
      {
        req: {
          bookingId: 'b1',
          renterCallSid: 'CA1',
          ownerTarget: 'client:owner-demo',
          car: 'Toyota Corolla 2019',
          start: searchArgs.start,
          end: searchArgs.end,
          area: 'Osu',
        },
        timeoutMs: undefined,
      },
    ]);
  });

  it('yesMarksOwnerYesSoTheLinkCanBeSent', async () => {
    const backendFake = fakeBackend();
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner, backendFake.backend);
    const text = await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(text).toBe('The owner confirmed the Toyota Corolla 2019 is free. Now call send_payment_link.');
    expect(await tools.send_payment_link!.run({}, s)).toBe(
      'Payment link sent by text message to the caller. Booking reference is RR-1001. Tell the caller their booking reference.',
    );
  });

  it('noSaysWhenFreeAgain', async () => {
    const { tools, s } = await held(fakeOwner({ outcome: 'no', busyUntil: '2026-12-20T00:00:00Z' }).owner);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      'The owner said the Toyota Corolla 2019 is not free. It is busy until Sunday 20 December 00:00. Offer another option from the search.',
    );
    expect(await tools.send_payment_link!.run({}, s)).toBe('Not sent: the owner has not confirmed the car yet.');
  });

  it('noAnswerTextsTheOwnerALinkAndOffersACallback', async () => {
    const b = fakeBackend();
    const { tools, s } = await held(fakeOwner({ outcome: 'no_answer' }).owner, b.backend);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      'The owner did not answer, so I texted them a link to confirm. Offer the caller two choices: pick another car now, or hang up and get a call back as soon as the owner answers (call schedule_callback).',
    );
    expect(b.calls.at(-1)).toEqual({ method: 'ownerLink', args: ['b1'] });
  });

  it('noAnswerWithoutOwnerLinkOffersAnotherCar', async () => {
    const b = fakeBackend({ ownerLink: async () => ({ ok: false, code: 'hold_expired' }) });
    const { tools, s } = await held(fakeOwner({ outcome: 'no_answer' }).owner, b.backend);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      'The owner did not answer in time. Offer the caller another option from the search.',
    );
    expect(await tools.schedule_callback!.run({}, s)).toBe('Error: a call back is only possible after the owner was texted a link.');
  });

  it('noAnswerWhenOwnerLinkThrowsOffersAnotherCar', async () => {
    const b = fakeBackend({
      ownerLink: async () => {
        throw new Error('Backend returned 502');
      },
    });
    const { tools, s } = await held(fakeOwner({ outcome: 'no_answer' }).owner, b.backend);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      'The owner did not answer in time. Offer the caller another option from the search.',
    );
  });

  it('scheduleCallbackStoresTheCallerAndEndsTheCall', async () => {
    const f = fakeOwner({ outcome: 'no_answer' });
    const { tools, s } = await held(f.owner);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    const text = await tools.schedule_callback!.run({}, s);
    expect(f.callbacks).toEqual([{ bookingId: 'b1', target: '+233244123456' }]);
    expect(text).toBe("Call back booked. Say: I'll call you back as soon as the owner answers. Goodbye.");
    expect(s.endRequested).toBe(true);
  });

  it('scheduleCallbackPassesTheLinkExpiryFromTheOwnerLink', async () => {
    const f = fakeOwner({ outcome: 'no_answer' });
    const b = fakeBackend({ ownerLink: async () => ({ ok: true, value: { linkExpiresAt: '2026-12-07T11:45:00Z' } }) });
    const { tools, s } = await held(f.owner, b.backend);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    await tools.schedule_callback!.run({}, s);
    expect(f.expiries).toEqual(['2026-12-07T11:45:00Z']);
  });

  it('scheduleCallbackAfterAThrownOwnerLinkStillNeedsTheLink', async () => {
    const f = fakeOwner({ outcome: 'no_answer' });
    const b = fakeBackend({
      ownerLink: async () => {
        throw new Error('Backend returned 502');
      },
    });
    const { tools, s } = await held(f.owner, b.backend);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(await tools.schedule_callback!.run({}, s)).toBe('Error: a call back is only possible after the owner was texted a link.');
    expect(f.callbacks).toEqual([]);
    expect(f.expiries).toEqual([]);
  });

  it('holdGoneTellsTheModelTheHoldIsNoLongerActive', async () => {
    const { tools, s } = await held(fakeOwner({ outcome: 'hold_gone' }).owner);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      "The hold on the Toyota Corolla 2019 is no longer active, so it can't be booked now. Apologise and offer another option from the search.",
    );
    expect(await tools.send_payment_link!.run({}, s)).toBe('Not sent: the owner has not confirmed the car yet.');
  });

  it('notRecordedTellsTheModelTheAnswerWasNotSaved', async () => {
    const b = fakeBackend();
    const { tools, s } = await held(fakeOwner({ outcome: 'not_recorded' }).owner, b.backend);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      'The owner answered, but I could not save the answer because of a system problem. Apologise, and offer another option from the search or to try again later.',
    );
    expect(b.calls.some((c) => c.method === 'ownerLink')).toBe(false);
    expect(await tools.send_payment_link!.run({}, s)).toBe('Not sent: the owner has not confirmed the car yet.');
  });

  it('confirmWithOwnerHoldsTheTurnButOtherToolsDoNot', () => {
    const tools = renterTools(fakeBackend().backend, fakeOwner({ outcome: 'yes' }).owner);
    expect(tools.confirm_with_owner!.holdsTurn).toBe(true);
    for (const [name, tool] of Object.entries(tools)) {
      if (name !== 'confirm_with_owner') expect(tool.holdsTurn, name).toBeUndefined();
    }
  });

  it('scheduleCallbackAfterAnOwnerYesTellsTheModelAndKeepsTheCallOpen', async () => {
    const f = fakeOwner({ outcome: 'no_answer' }, 'answered_yes');
    const { tools, s } = await held(f.owner);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(await tools.schedule_callback!.run({}, s)).toBe(
      'The owner already confirmed the Toyota Corolla 2019, and the payment link was texted to the caller. Tell the caller.',
    );
    expect(s.endRequested).toBe(false);
  });

  it('scheduleCallbackAfterAnOwnerNoOffersAnotherCar', async () => {
    const f = fakeOwner({ outcome: 'no_answer' }, 'answered_no');
    const { tools, s } = await held(f.owner);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(await tools.schedule_callback!.run({}, s)).toBe(
      'The owner said the Toyota Corolla 2019 is not free. Offer another option from the search.',
    );
    expect(s.endRequested).toBe(false);
  });

  it('scheduleCallbackForAnUnknownBookingKeepsTheOldError', async () => {
    const f = fakeOwner({ outcome: 'no_answer' }, 'unknown');
    const { tools, s } = await held(f.owner);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(await tools.schedule_callback!.run({}, s)).toBe('Error: that request is no longer open. Offer another car.');
    expect(s.endRequested).toBe(false);
  });

  it('scheduleCallbackWorksForTheBrowserCaller', async () => {
    const f = fakeOwner({ outcome: 'no_answer' });
    const tools = renterTools(fakeBackend().backend, f.owner);
    const s = session('client:renter-demo');
    await tools.search_cars!.run(searchArgs, s);
    await tools.create_hold!.run({ option: 1, customerName: 'Ama', pickupArea: 'Osu', customerPhone: '0244123456' }, s);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    await tools.schedule_callback!.run({}, s);
    expect(f.callbacks).toEqual([{ bookingId: 'b1', target: 'client:renter-demo' }]);
  });

  it('scheduleCallbackNeedsTheOwnerLinkFirst', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const { tools, s } = await held(f.owner);
    expect(await tools.schedule_callback!.run({}, s)).toBe('Error: a call back is only possible after the owner was texted a link.');
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(await tools.schedule_callback!.run({}, s)).toBe('Error: a call back is only possible after the owner was texted a link.');
    expect(f.callbacks).toEqual([]);
    expect(s.endRequested).toBe(false);
  });

  it('needsAHoldFirst', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const tools = renterTools(fakeBackend().backend, f.owner);
    expect(await tools.confirm_with_owner!.run({}, session(), ctx().ctx)).toBe('Error: hold a car first, then confirm with the owner.');
    expect(f.requests).toEqual([]);
  });

  it('saysLetMeCheckThenProgressEvery10s', async () => {
    vi.useFakeTimers();
    let finish: (r: WaitResult) => void = () => undefined;
    const f = fakeOwner(() => new Promise<WaitResult>((r) => (finish = r)));
    const { tools, s } = await held(f.owner);
    const c = ctx();
    const pending = tools.confirm_with_owner!.run({}, s, c.ctx);
    expect(c.said).toEqual(['Let me check with the owner. Stay on the line, it takes about a minute. ']);
    await vi.advanceTimersByTimeAsync(25000);
    expect(c.said.slice(1)).toEqual(['Still waiting for the owner. ', 'Still waiting for the owner. ']);
    finish({ outcome: 'yes' });
    await pending;
    await vi.advanceTimersByTimeAsync(20000);
    expect(c.said).toHaveLength(3);
  });

  it('progressStopsWhenTheTurnIsInterruptedButYesStillCounts', async () => {
    vi.useFakeTimers();
    let finish: (r: WaitResult) => void = () => undefined;
    const f = fakeOwner(() => new Promise<WaitResult>((r) => (finish = r)));
    const { tools, s } = await held(f.owner);
    const c = ctx();
    const pending = tools.confirm_with_owner!.run({}, s, c.ctx);
    c.controller.abort();
    await vi.advanceTimersByTimeAsync(25000);
    expect(c.said).toHaveLength(1);
    finish({ outcome: 'yes' });
    await pending;
    expect(await tools.send_payment_link!.run({}, s)).toBe(
      'Payment link sent by text message to the caller. Booking reference is RR-1001. Tell the caller their booking reference.',
    );
  });

  it('createHoldUsesCarNameToPreventOptionIndexMixups', async () => {
    const twoCars = [
      { ...corolla, vehicleId: 'v-rav4', name: 'Toyota RAV4 2021' },
      { ...corolla, vehicleId: 'v-corolla', name: 'Toyota Corolla 2019' },
    ];
    const b = fakeBackend({ searchCars: async () => ({ ok: true, value: twoCars }) });
    const tools = renterTools(b.backend);
    const s = session();
    await tools.search_cars!.run(searchArgs, s);
    const text = await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Trish', pickupArea: 'Osu' }, s);
    expect(text).toContain('Held the Toyota Corolla 2019');
    expect(s.facts.customerName).toBe('Trish');
    expect(s.facts.customerPhone).toBe('+233244123456');
  });

  it('createHoldRejectsUnknownCarName', async () => {
    const b = fakeBackend();
    const tools = renterTools(b.backend);
    const s = session();
    await tools.search_cars!.run(searchArgs, s);
    const text = await tools.create_hold!.run({ option: 1, carName: 'Honda Civic', customerName: 'Trish', pickupArea: 'Osu' }, s);
    expect(text).toContain('Honda Civic does not match option 1');
  });

  it('browserDemoCallerCanCheckStatusWithoutReferenceUsingRememberedPhone', async () => {
    const b = fakeBackend({
      bookingsByPhone: async () => ({
        ok: true,
        value: [
          {
            bookingId: 'b1',
            displayId: 'RR-2045',
            carName: 'Toyota Corolla 2019',
            start: '2026-12-11T10:00:00Z',
            end: '2026-12-13T18:00:00Z',
            status: 'Confirmed',
            paid: true,
          },
        ],
      }),
    });
    const f = fakeOwner({ outcome: 'yes' });
    const tools = renterTools(b.backend, f.owner);
    const s = session('client:renter-demo');
    await tools.search_cars!.run(searchArgs, s);
    await tools.create_hold!.run({ option: 1, customerName: 'Trish', pickupArea: 'Osu', customerPhone: '0209998512' }, s);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    const linkMsg = await tools.send_payment_link!.run({}, s);
    expect(linkMsg).toContain('Booking reference is RR-2045');
    const statusMsg = await tools.get_booking_status!.run({}, s);
    expect(statusMsg).toContain('Booking RR-2045');
    expect(statusMsg).toContain('paid');
    const otherMsg = await tools.get_booking_status!.run({ phone: '0244999999' }, s);
    expect(otherMsg).toContain('also need the booking reference');
  });
});
