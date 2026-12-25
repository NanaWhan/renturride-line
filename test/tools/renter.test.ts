import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerRequest, ScheduleCallbackResult, WaitResult } from '../../src/coordinator.js';
import type { DemoEventNotice, RenterBackend, RenterOwnerLink } from '../../src/tools/renter.js';
import { currentHold, LET_ME_CHECK, markOwnerYes, renterTools } from '../../src/tools/renter.js';
import { CallSession } from '../../src/agent/session.js';

const corolla = {
  vehicleId: 'v-corolla',
  companyId: 'c1',
  name: 'Toyota Corolla 2019',
  transmission: 'automatic',
  dailyRate: 450,
  totalAmount: 900,
  totalToPay: 1102.5,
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
  totalToPay: 735,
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
      return { ok: true, value: { bookingId: 'b1', holdExpiresAt: '2026-12-07T10:30:00Z', totalAmount: 900, totalToPay: 1102.5 } };
    },
    paymentLink: async (...args) => {
      calls.push({ method: 'paymentLink', args });
      return { ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '2026-12-07T11:00:00Z' } };
    },
    ownerLink: async (...args) => {
      calls.push({ method: 'ownerLink', args });
      return { ok: true, value: { linkExpiresAt: '2026-12-07T10:30:00Z' } };
    },
    cancelHold: async (...args) => {
      calls.push({ method: 'cancelHold', args });
      return { ok: true, value: { holdStatus: 'cancelled' } };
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

function readBack(s: CallSession, digits: string) {
  s.history.push(
    { role: 'user', content: `my number is ${digits}` },
    { role: 'assistant', content: `I have ${digits}. Is that right?` },
    { role: 'user', content: 'yes' },
  );
}

describe('words the tools hand to the model', () => {
  it('searchWorksOutPriceDifferencesPerDayAndInTotal', async () => {
    const { backend } = fakeBackend();
    const text = await renterTools(backend).search_cars!.run(searchArgs, session());
    expect(text).toContain(
      'Toyota Corolla 2019 costs one hundred and fifty cedis a day more than Honda Fit 2018, three hundred and sixty-seven cedis and fifty pesewas more in total.',
    );
  });

  it('searchGivesNoDifferenceForOneCarOrEqualPrices', async () => {
    for (const value of [[corolla], [corolla, { ...corolla, vehicleId: 'v2', name: 'Kia Rio 2020' }]]) {
      const { backend } = fakeBackend({ searchCars: async () => ({ ok: true, value }) });
      expect(await renterTools(backend).search_cars!.run(searchArgs, session())).not.toContain('more than');
    }
  });

  it('holdResultAndDemoStepGiveTheFullPriceNotTheRental', async () => {
    const { backend } = fakeBackend();
    const events: string[] = [];
    const s = session();
    const tools = renterTools(backend, { onDemoEvent: (e: { detail: string }) => events.push(e.detail) } as never);
    await tools.search_cars!.run(searchArgs, s);
    const text = await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    expect(text).toContain('one thousand one hundred and two cedis and fifty pesewas in total to pay, insurance and fees included.');
    expect(events.at(-1)).toBe('Held Toyota Corolla 2019 for 30 min (GHS 1102.50)');
  });

  it('paymentLinkResultSpellsTheReferenceAndTheNumberEnding', async () => {
    const { backend } = fakeBackend();
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    markOwnerYes(s, 'b1');
    const text = await tools.send_payment_link!.run({}, s);
    expect(text).toContain('number ending in four five six');
    expect(text).toContain('Booking reference is RR-1001, said as R R one zero zero one.');
    expect(text).not.toContain('244123456');
  });
});

describe('hold waits for a confirmed phone number', () => {
  const hold = { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone: '0200000417' };
  const heard = 'zero two zero, zero zero zero, zero four one seven';

  async function start() {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-1'));
    return { tools, s, holds: () => calls.filter((call) => call.method === 'createHold').length };
  }

  it('refusesInTheSameTurnTheNumberWasGiven', async () => {
    const t = await start();
    t.s.history.push({ role: 'user', content: heard }, { role: 'assistant', content: `I have ${heard}. Is that right?` });
    expect(await t.tools.create_hold!.run(hold, t.s)).toMatch(/^Not held yet: .*0 2 0 0 0 0 0 4 1 7.*wait/i);
    expect(t.holds()).toBe(0);
  });

  it('holdsAfterTheNumberWasReadBackAndTheCallerReplied', async () => {
    const t = await start();
    t.s.history.push(
      { role: 'user', content: heard },
      { role: 'assistant', content: `I have ${heard}. Is that right?` },
      { role: 'user', content: 'Yes' },
    );
    expect(await t.tools.create_hold!.run(hold, t.s)).toMatch(/^Held/);
  });

  it('refusesWhenADifferentNumberWasReadBack', async () => {
    const t = await start();
    t.s.history.push(
      { role: 'user', content: heard },
      { role: 'assistant', content: 'I have zero two zero, zero zero zero, zero four one eight. Is that right?' },
      { role: 'user', content: 'No, seven at the end' },
    );
    expect(await t.tools.create_hold!.run(hold, t.s)).toMatch(/^Not held yet: /);
    expect(t.holds()).toBe(0);
  });

  it('usesTheNumberTheCallerSaidWhenTheModelMistypesIt', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-1'));
    readBack(s, heard);
    expect(await tools.create_hold!.run({ ...hold, customerPhone: '0200004017' }, s)).toMatch(/^Held/);
    expect(calls.at(-1)?.args[0]).toMatchObject({ customerPhone: '+233200000417' });
  });

  it('usesACorrectedNumberOnceItWasReadBack', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-1'));
    readBack(s, heard);
    s.history.push(
      { role: 'user', content: 'Sorry, eight at the end' },
      { role: 'assistant', content: 'So zero two zero, zero zero zero, zero four one eight?' },
      { role: 'user', content: 'Yes' },
    );
    expect(await tools.create_hold!.run({ ...hold, customerPhone: '0200000418' }, s)).toMatch(/^Held/);
    expect(calls.at(-1)?.args[0]).toMatchObject({ customerPhone: '+233200000418' });
  });

  it('refusesOnlyOnceSoAnOddReadBackCannotTrapTheCaller', async () => {
    const t = await start();
    t.s.history.push({ role: 'user', content: heard });
    expect(await t.tools.create_hold!.run(hold, t.s)).toMatch(/^Not held yet: /);
    expect(await t.tools.create_hold!.run(hold, t.s)).toMatch(/^Not held yet: /);
    t.s.history.push({ role: 'assistant', content: 'The one ending four seventeen?' }, { role: 'user', content: 'Yes' });
    expect(await t.tools.create_hold!.run(hold, t.s)).toMatch(/^Held/);
  });
});

describe('renter tools', () => {
  it('exposesTheFiveRenterTools', () => {
    expect(Object.keys(renterTools(fakeBackend().backend)).sort()).toEqual([
      'cancel_hold',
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
    expect(text).toContain(
      'Option 1: Toyota Corolla 2019, automatic, in East Legon, four hundred and fifty cedis a day, one thousand one hundred and two cedis and fifty pesewas in total to pay.',
    );
    expect(text).toContain(
      'Option 2: Honda Fit 2018, manual, three hundred cedis a day, seven hundred and thirty-five cedis in total to pay.',
    );
    expect(text).toContain('Totals to pay include insurance and fees.');
    expect(text).toContain('Offer the caller only the best match for now, without repeating the dates.');
  });

  it.each([
    ['East Legon', 'Only 1 is in East Legon: Toyota Corolla 2019. The other 1 is elsewhere in Accra.'],
    ['Osu', 'None of them is in Osu; they are all elsewhere in Accra.'],
  ])('searchSaysHowManyAreInTheAreaAskedFor: %s', async (area, words) => {
    const { backend } = fakeBackend();
    const text = await renterTools(backend).search_cars!.run({ ...searchArgs, area }, session());
    expect(text).toContain(words);
  });

  it('searchSaysNothingAboutTheAreaWhenItMakesNoDifference', async () => {
    const all = fakeBackend({ searchCars: async () => ({ ok: true, value: [corolla] }) }).backend;
    expect(await renterTools(all).search_cars!.run(searchArgs, session())).not.toContain('elsewhere');
    const { area: _area, ...anywhere } = searchArgs;
    expect(await renterTools(fakeBackend().backend).search_cars!.run(anywhere, session())).not.toContain('elsewhere');
  });

  it('searchWarnsAboutCarNamesThatAreOftenMisheard', async () => {
    const text = await renterTools(fakeBackend().backend).search_cars!.run(searchArgs, session());
    expect(text).toMatch(/taxi for Tucson/);
    expect(text).toMatch(/are four for RAV4/);
  });

  it('searchResultStatesTheSearchedDatesWithTheirWeekdays', async () => {
    const { backend } = fakeBackend();
    const text = await renterTools(backend).search_cars!.run({ start: '2026-12-25T10:00:00Z', end: '2026-12-27T18:00:00Z' }, session());
    expect(text).toMatch(/^Friday 25 December at ten AM to Sunday 27 December at six PM: /);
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
    const text = await tools.create_hold!.run({ option: 2, carName: 'Honda Fit', customerName: 'Ama Mensah', pickupArea: 'Osu' }, s);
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
    expect(text).toContain('Say only that it is held, then call confirm_with_owner, which tells the caller the owner is being asked.');
    expect(s.facts.heldCar).toBe('Honda Fit 2018');
  });

  it('holdForTheSameCarWithNewDatesGetsADifferentKey', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    await tools.search_cars!.run({ ...searchArgs, start: '2026-12-18T10:00:00Z', end: '2026-12-20T18:00:00Z' }, s);
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    const keys = calls.filter((c) => c.method === 'createHold').map((c) => (c.args[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe('CA1:v-corolla:2026-12-18T10:00:00Z:2026-12-20T18:00:00Z');
  });

  it('createHoldNeedsASearchFirst', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).create_hold!.run(
      { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' },
      session(),
    );
    expect(text).toBe('Error: search for cars first, then hold one of the options.');
    expect(calls).toEqual([]);
  });

  it('createHoldRefusesUnknownOption', async () => {
    const { backend } = fakeBackend();
    const { tools, s } = await searched(backend);
    expect(await tools.create_hold!.run({ option: 3, carName: 'Kia Rio', customerName: 'Ama', pickupArea: 'Osu' }, s)).toBe(
      'Error: Kia Rio does not match option 3. Current search options are 1: Toyota Corolla 2019, 2: Honda Fit 2018. Pick the matching option.',
    );
  });

  it('createHoldAsksForPhoneWhenCallerIdIsNotAPhone', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    const text = await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    expect(text).toMatch(/^Error: I need the caller's mobile number/);
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
    readBack(s, '024 412 3456');
    await tools.create_hold!.run(
      { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone: '024 412 3456' },
      s,
    );
    expect(calls.at(-1)?.args[0]).toMatchObject({ customerPhone: '+233244123456' });
  });

  it('createHoldRefusesSameTurnRetryAfterMissingPhone', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    const retry = await tools.create_hold!.run(
      { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone: '0244998877' },
      s,
    );
    expect(retry).toMatch(/^Error: stop and ask the caller for their mobile number/);
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
  });

  it('createHoldRefusesPlaceholderPhoneNumbers', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-demo'));
    for (const fake of ['0241234567', '0240000000', '0201111111']) {
      s.history.push({ role: 'user', content: 'turn' });
      const text = await tools.create_hold!.run(
        { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone: fake },
        s,
      );
      expect(text).toMatch(/placeholder number/i);
    }
    expect(calls.map((c) => c.method)).toEqual(['searchCars']);
  });

  it('holdConflictIsSpeakable', async () => {
    const { backend } = fakeBackend({ createHold: async () => ({ ok: false, code: 'unavailable' }) });
    const { tools, s } = await searched(backend);
    expect(await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s)).toBe(
      'That car was just taken by someone else. Offer the caller another option.',
    );
  });

  it('sendPaymentLinkRefusedWithoutOwnerYes', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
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
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    markOwnerYes(s, 'b1');
    const text = await tools.send_payment_link!.run({}, s);
    expect(calls).toContainEqual({ method: 'paymentLink', args: ['b1'] });
    expect(text).toBe(
      'Payment link sent by text message to the caller, to the number ending in four five six. Booking reference is RR-1001, said as R R one zero zero one. Tell the caller their booking reference.',
    );
  });

  it('bookingStatusUsesCallerPhone', async () => {
    const { backend, calls } = fakeBackend();
    const text = await renterTools(backend).get_booking_status!.run({}, session());
    expect(calls).toEqual([{ method: 'bookingsByPhone', args: ['+233244123456'] }]);
    expect(text).toBe(
      'Booking RR-1001: Toyota Corolla 2019, Friday 11 December at ten AM to Sunday 13 December at six PM, pending, not paid.',
    );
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
  const cancelled: string[] = [];
  return {
    cancelled,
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
        cancel: (bookingId: string) => void cancelled.push(bookingId),
        deliveryFor: () => (scheduled === 'answered_yes' ? { status: 'sent' as const } : undefined),
        holdBackLink: () => undefined,
        requestOwnerAnswer: (req: OwnerRequest, timeoutMs?: number) => {
          requests.push({ req, timeoutMs });
          return typeof result === 'function' ? result() : Promise.resolve(result);
        },
      },
      targetFor: (s: CallSession) => s.facts.ownerTarget ?? 'simulated',
    },
  };
}

async function held(owner: RenterOwnerLink, backend = fakeBackend().backend) {
  const tools = renterTools(backend, owner);
  const s = session();
  await tools.search_cars!.run(searchArgs, s);
  await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama Mensah', pickupArea: 'Osu' }, s);
  return { tools, s };
}

function ctx() {
  const said: string[] = [];
  const controller = new AbortController();
  return { said, controller, ctx: { say: (t: string) => void said.push(t), signal: controller.signal } };
}

describe('cars already taken on this call are not offered again', () => {
  const camry = { ...corolla, vehicleId: 'v-camry', name: 'Toyota Camry 2021' };

  async function heldCorolla(overrides: Partial<RenterBackend> = {}) {
    const { backend } = fakeBackend({ searchCars: async () => ({ ok: true, value: [corolla, fit, camry] }), ...overrides });
    const { tools, s } = await searched(backend);
    const result = await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'East Legon' }, s);
    return { tools, s, result };
  }

  it('afterAHoldTheModelIsToldOnlyTheCarsThatAreLeft', async () => {
    const { s } = await heldCorolla();
    const known = JSON.stringify(s.trimmedMessages('SYSTEM')[1]);
    expect(s.facts.onlyCarsLeftToOffer).toMatch(/Honda Fit 2018.*three hundred cedis a day.*Toyota Camry 2021/);
    expect(s.facts.onlyCarsLeftToOffer).not.toContain('Corolla');
    expect(known).toContain('onlyCarsLeftToOffer');
  });

  it('aPaidCarStaysOffTheListWhenAnotherIsBooked', async () => {
    const { tools, s } = await heldCorolla();
    await tools.create_hold!.run({ option: 2, carName: 'Honda Fit', customerName: 'Ama', pickupArea: 'East Legon' }, s);
    expect(s.facts.onlyCarsLeftToOffer).toContain('Toyota Camry 2021');
    expect(s.facts.onlyCarsLeftToOffer).not.toMatch(/Corolla|Fit/);
    await tools.create_hold!.run({ option: 3, carName: 'Toyota Camry', customerName: 'Ama', pickupArea: 'East Legon' }, s);
    expect(s.facts.onlyCarsLeftToOffer).toMatch(/^none/);
  });

  it('aCarSomeoneElseTookIsRemovedToo', async () => {
    const { s, result } = await heldCorolla({ createHold: async () => ({ ok: false, code: 'unavailable' }) });
    expect(result).toContain('just taken');
    expect(s.facts.onlyCarsLeftToOffer).not.toContain('Corolla');
  });

  it('aFailedHoldRemovesNothing', async () => {
    const { s } = await heldCorolla({ createHold: async () => ({ ok: false, code: 'timeout' }) });
    expect(s.facts.onlyCarsLeftToOffer).toBeUndefined();
  });

  it('aNewSearchStartsAFreshList', async () => {
    const { tools, s } = await heldCorolla();
    await tools.search_cars!.run({ ...searchArgs, start: '2026-12-20T10:00:00Z', end: '2026-12-21T10:00:00Z' }, s);
    expect(s.facts.onlyCarsLeftToOffer).toBeUndefined();
  });
});

describe('saving and replacing a hold', () => {
  const first = { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' };
  const second = { ...first, option: 2, carName: 'Honda Fit' };
  const saved = (bookingId: string) => ({
    ok: true as const,
    value: { bookingId, holdExpiresAt: '', totalAmount: 900, totalToPay: 1102.5 },
  });

  it('waitsForTheSaveBeforeCancellingEvenIfTheTurnWasInterrupted', async () => {
    const save = Promise.withResolvers<ReturnType<typeof saved>>();
    const { backend, calls } = fakeBackend({ createHold: () => save.promise });
    const { tools, s } = await searched(backend);
    const c = ctx();
    const hold = tools.create_hold!.run(first, s, c.ctx);
    c.controller.abort();
    const cancel = tools.cancel_hold!.run({}, s);
    expect(calls.map((call) => call.method)).not.toContain('cancelHold');
    save.resolve(saved('b1'));
    await hold;
    expect(await cancel).toMatch(/^Cancelled/);
    expect(calls.filter((call) => call.method === 'cancelHold')).toEqual([{ method: 'cancelHold', args: ['b1'] }]);
    expect(currentHold(s)).toBeUndefined();
  });

  it('releasesAnAbortedSaveWithoutAnnouncingAHold', async () => {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend);
    const c = ctx();
    const hold = tools.create_hold!.run(first, s, c.ctx);
    c.controller.abort();
    await hold;
    expect(calls.at(-1)).toEqual({ method: 'cancelHold', args: ['b1'] });
    expect(currentHold(s)).toBeUndefined();
    expect(s.facts.heldCar).toBeUndefined();
  });

  it('releasesAnOlderSaveThatFinishesLastWithoutReplacingTheNewCar', async () => {
    const save = Promise.withResolvers<ReturnType<typeof saved>>();
    const { backend, calls } = fakeBackend({
      createHold: async ({ vehicleId }) => (vehicleId === fit.vehicleId ? saved('b2') : save.promise),
    });
    const { tools, s } = await searched(backend);
    const older = tools.create_hold!.run(first, s);
    await tools.create_hold!.run(second, s);
    save.resolve(saved('b1'));
    await older;
    expect(currentHold(s)?.bookingId).toBe('b2');
    expect(s.facts.heldCar).toBe(fit.name);
    expect(calls.at(-1)).toEqual({ method: 'cancelHold', args: ['b1'] });
  });

  it('keepsTheOriginalOnARepeatOrFailedReplacementAndAfterSendingTheLink', async () => {
    const { backend, calls } = fakeBackend();
    const f = fakeOwner({ outcome: 'yes' });
    const { tools, s } = await held(f.owner, backend);
    await tools.create_hold!.run(first, s);
    const create = vi.spyOn(backend, 'createHold').mockResolvedValueOnce({ ok: false, code: 'unavailable' });
    await tools.create_hold!.run(second, s);
    expect(currentHold(s)?.bookingId).toBe('b1');
    await tools.confirm_with_owner!.run({}, s);
    await tools.send_payment_link!.run({}, s);
    create.mockResolvedValueOnce(saved('b2'));
    await tools.create_hold!.run(second, s);
    expect(currentHold(s)?.bookingId).toBe('b2');
    expect(f.cancelled).toEqual([]);
    expect(calls.map((call) => call.method)).not.toContain('cancelHold');
  });

  it('sharesOverlappingCancelsAndLeavesANewerHoldAlone', async () => {
    const release = Promise.withResolvers<{ ok: true; value: { holdStatus: 'cancelled' } }>();
    const { backend } = fakeBackend({ createHold: async ({ vehicleId }) => saved(vehicleId === fit.vehicleId ? 'b2' : 'b1') });
    const cancel = vi.spyOn(backend, 'cancelHold').mockReturnValueOnce(release.promise);
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run(first, s);
    const one = tools.cancel_hold!.run({}, s);
    const two = tools.cancel_hold!.run({}, s);
    await tools.create_hold!.run(second, s);
    release.resolve({ ok: true, value: { holdStatus: 'cancelled' } });
    expect(await one).toBe(await two);
    expect(currentHold(s)?.bookingId).toBe('b2');
    expect(s.facts.heldCar).toBe(fit.name);
    await tools.cancel_hold!.run({}, s);
    expect(cancel.mock.calls).toEqual([['b1'], ['b2']]);
  });
});

describe('cancel_hold', () => {
  it('cancelsInTheBackendAndWithTheOwnerAndPutsTheCarBackOnOffer', async () => {
    const b = fakeBackend();
    const f = fakeOwner({ outcome: 'yes' });
    const { tools, s } = await held(f.owner, b.backend);
    expect(s.facts.onlyCarsLeftToOffer).not.toContain('Corolla');
    const text = await tools.cancel_hold!.run({}, s);
    expect(text).toMatch(/^Cancelled the hold on the Toyota Corolla 2019\. Nothing was charged/);
    expect(b.calls.at(-1)).toEqual({ method: 'cancelHold', args: ['b1'] });
    expect(f.cancelled).toEqual(['b1']);
    expect(s.facts.heldCar).toBeUndefined();
    expect(s.facts.onlyCarsLeftToOffer).toContain('Corolla');
    expect(await tools.send_payment_link!.run({}, s)).toBe('Not sent: there is no car on hold yet.');
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe('Error: hold a car first, then confirm with the owner.');
    expect(f.requests).toEqual([]);
  });

  it('tellsTheCallerToLeaveALinkThatWasAlreadySent', async () => {
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner);
    await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    await tools.send_payment_link!.run({}, s);
    expect(await tools.cancel_hold!.run({}, s)).toMatch(/not to pay the link/);
    expect(s.facts.bookingReference).toBeUndefined();
  });

  it('repeatingItIsHarmless', async () => {
    const b = fakeBackend();
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner, b.backend);
    await tools.cancel_hold!.run({}, s);
    expect(await tools.cancel_hold!.run({}, s)).toBe('The hold on the Toyota Corolla 2019 is already cancelled. Tell the caller.');
    expect(b.calls.filter((c) => c.method === 'cancelHold')).toHaveLength(1);
  });

  it('withNothingHeldItSaysSo', async () => {
    expect(await renterTools(fakeBackend().backend).cancel_hold!.run({}, session())).toMatch(/^Nothing is held on this call/);
  });

  it('neverClaimsAPaidBookingWasCancelled', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const b = fakeBackend({ cancelHold: async () => ({ ok: false, code: 'already_paid' }) });
    const { tools, s } = await held(f.owner, b.backend);
    expect(await tools.cancel_hold!.run({}, s)).toMatch(/^Not cancelled: that booking is already paid/);
    expect(f.cancelled).toEqual([]);
    expect(s.facts.heldCar).toBe('Toyota Corolla 2019');
  });

  it('triesTwiceWhenTheBackendFails', async () => {
    let tries = 0;
    const b = fakeBackend({
      cancelHold: async () => {
        if (++tries === 1) throw new Error('Backend returned 502');
        return { ok: true, value: { holdStatus: 'cancelled' } };
      },
    });
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner, b.backend);
    expect(await tools.cancel_hold!.run({}, s)).toMatch(/^Cancelled/);
  });

  it('whenItCannotBeSavedItSaysSoAndStillNothingIsSent', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const b = fakeBackend({
      cancelHold: async () => {
        throw new Error('Backend returned 502');
      },
    });
    const { tools, s } = await held(f.owner, b.backend);
    expect(await tools.cancel_hold!.run({}, s)).toMatch(/^Not confirmed: .*thirty minutes/);
    expect(f.cancelled).toEqual(['b1']);
  });
});

describe('a caller who speaks while the owner is being called', () => {
  const pending = () => new Promise<WaitResult>(() => undefined);

  it('askingToCancelEndsTheWaitAtOnce', async () => {
    const f = fakeOwner(pending);
    const b = fakeBackend();
    const { tools, s } = await held(f.owner, b.backend);
    const answer = tools.confirm_with_owner!.run({}, s, ctx().ctx);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    s.queuedPrompt = "Cancel that. Don't say anything.";
    s.onQueuedPrompt!(s.queuedPrompt);
    const text = await answer;
    expect(text).toContain('call cancel_hold');
    expect(text).toContain('call confirm_with_owner again');
    expect(b.calls.map((c) => c.method)).not.toContain('ownerLink');
    expect(s.onQueuedPrompt).toBeUndefined();
  });

  it('askingToCancelBeforeTheOwnerIsRungMeansNoCall', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const { tools, s } = await held(f.owner);
    s.queuedPrompt = 'Cancel that';
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toMatch(/^The owner was not called/);
    expect(f.requests).toEqual([]);
  });

  it('otherWordsDoNotEndTheWait', async () => {
    let settle: (r: WaitResult) => void = () => undefined;
    const f = fakeOwner(() => new Promise<WaitResult>((resolve) => (settle = resolve)));
    const { tools, s } = await held(f.owner);
    let done = false;
    const answer = tools.confirm_with_owner!.run({}, s, ctx().ctx).finally(() => (done = true));
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    s.queuedPrompt = 'Hello?';
    s.onQueuedPrompt!('Hello?');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    settle({ outcome: 'yes' });
    expect(await answer).toContain('The owner confirmed');
  });

  it('theOwnerIsNotTextedUntilTheirWordsAreDealtWith', async () => {
    const f = fakeOwner({ outcome: 'no_answer' });
    const b = fakeBackend();
    const { tools, s } = await held(f.owner, b.backend);
    s.queuedPrompt = 'Hello?';
    const text = await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(text).toContain('The owner did not answer');
    expect(text).toContain('call cancel_hold');
    expect(b.calls.map((c) => c.method)).not.toContain('ownerLink');
    s.queuedPrompt = undefined;
    expect(await tools.schedule_callback!.run({}, s)).toMatch(/^Call back booked/);
    expect(b.calls.at(-1)).toEqual({ method: 'ownerLink', args: ['b1'] });
    expect(f.expiries).toEqual(['2026-12-07T10:30:00Z']);
  });
});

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
          linkWay: 'text',
        },
        timeoutMs: undefined,
      },
    ]);
  });

  it('ringsTheOwnerOnlyAfterTheCallerHeardTheWholeLine', async () => {
    const f = fakeOwner({ outcome: 'yes' });
    const steps: string[] = [];
    const { tools, s } = await held({ ...f.owner, onDemoEvent: (e: DemoEventNotice) => steps.push(e.step) });
    steps.length = 0;
    vi.useFakeTimers();
    const said: string[] = [];
    const answer = tools.confirm_with_owner!.run({}, s, {
      say: (text) => {
        said.push(text);
        s.playback.sent(text);
      },
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(3500);
    expect(said).toEqual([LET_ME_CHECK]);
    expect(f.requests).toEqual([]);
    expect(steps).toEqual([]);
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.requests).toHaveLength(1);
    expect(steps[0]).toBe('owner_call');
    await answer;
  });

  it('yesMarksOwnerYesSoTheLinkCanBeSent', async () => {
    const backendFake = fakeBackend();
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner, backendFake.backend);
    const text = await tools.confirm_with_owner!.run({}, s, ctx().ctx);
    expect(text).toBe(
      'The owner confirmed the Toyota Corolla 2019 is free. Say that in a few words and call send_payment_link in the same reply, without asking the caller again. After that, do not say again that the owner confirmed.',
    );
    expect(await tools.send_payment_link!.run({}, s)).toBe(
      'Payment link sent by text message to the caller, to the number ending in four five six. Booking reference is RR-1001, said as R R one zero zero one. Tell the caller their booking reference.',
    );
  });

  it('noSaysWhenFreeAgain', async () => {
    const { tools, s } = await held(fakeOwner({ outcome: 'no', busyUntil: '2026-12-20T00:00:00Z' }).owner);
    expect(await tools.confirm_with_owner!.run({}, s, ctx().ctx)).toBe(
      'The owner said the Toyota Corolla 2019 is not free. It is busy until Sunday 20 December at midnight. Offer another option from the search.',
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
    readBack(s, '0244123456');
    await tools.create_hold!.run(
      { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone: '0244123456' },
      s,
    );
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

  it.each([
    ["The Corolla is held for you. I'll check with the owner now.", 'Stay on the line, it takes about a minute. '],
    ['The Corolla is held for you.', LET_ME_CHECK],
  ])('announcesTheOwnerCheckOnlyOnce: %s', async (content, line) => {
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner);
    s.currentReply = { turn: s.turn, message: { role: 'assistant', content } };
    const c = ctx();
    await tools.confirm_with_owner!.run({}, s, c.ctx);
    expect(c.said).toEqual([line]);
  });

  it('saysTheFullOwnerLineWhenOnlyAnEarlierTurnMentionedTheOwner', async () => {
    const { tools, s } = await held(fakeOwner({ outcome: 'yes' }).owner);
    s.currentReply = { turn: s.turn - 1, message: { role: 'assistant', content: 'The owner said no.' } };
    const c = ctx();
    await tools.confirm_with_owner!.run({}, s, c.ctx);
    expect(c.said).toEqual([LET_ME_CHECK]);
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
    await vi.advanceTimersByTimeAsync(0);
    c.controller.abort();
    await vi.advanceTimersByTimeAsync(25000);
    expect(c.said).toHaveLength(1);
    finish({ outcome: 'yes' });
    await pending;
    expect(await tools.send_payment_link!.run({}, s)).toBe(
      'Payment link sent by text message to the caller, to the number ending in four five six. Booking reference is RR-1001, said as R R one zero zero one. Tell the caller their booking reference.',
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

  it('holdsNothingWhenTheNameFitsTwoDifferentCars', async () => {
    const createHold = vi.fn(async () => ({
      ok: true as const,
      value: { bookingId: 'b1', holdExpiresAt: '', totalAmount: 1, totalToPay: 1 },
    }));
    const camry = { ...corolla, vehicleId: 'v-camry', name: 'Toyota Camry 2021' };
    const { backend } = fakeBackend({ createHold, searchCars: async () => ({ ok: true, value: [corolla, camry] }) });
    const { tools, s } = await searched(backend);
    const hold = (carName: string) => tools.create_hold!.run({ option: 1, carName, customerName: 'Trish', pickupArea: 'Osu' }, s);
    expect(await hold('Toyota')).toBe(
      'Error: Toyota fits more than one car. Current search options are 1: Toyota Corolla 2019, 2: Toyota Camry 2021. Ask the caller which one, then use its full name.',
    );
    expect(createHold).not.toHaveBeenCalled();
    expect(await hold('Toyota Corolla')).toMatch(/^Held the Toyota Corolla 2019/);
  });

  it('usesTheOptionNumberWhenTwoCarsShareTheSameName', async () => {
    const twin = { ...corolla, vehicleId: 'v-twin' };
    const { backend, calls } = fakeBackend({ searchCars: async () => ({ ok: true, value: [corolla, twin] }) });
    const { tools, s } = await searched(backend);
    await tools.create_hold!.run({ option: 2, carName: 'Toyota Corolla 2019', customerName: 'Trish', pickupArea: 'Osu' }, s);
    expect(calls.at(-1)).toMatchObject({ method: 'createHold', args: [{ vehicleId: 'v-twin' }] });
  });

  it('holdsNothingWithoutTheCarName', async () => {
    const createHold = vi.fn();
    const b = fakeBackend({ createHold });
    const tools = renterTools(b.backend);
    const s = session();
    await tools.search_cars!.run(searchArgs, s);
    for (const carName of [undefined, '', '   ']) {
      const text = await tools.create_hold!.run(
        { option: 1, ...(carName === undefined ? {} : { carName }), customerName: 'Trish', pickupArea: 'Osu' },
        s,
      );
      expect(text).toBe('Error: create_hold needs option, carName, customerName and pickupArea.');
    }
    expect(createHold).not.toHaveBeenCalled();
    expect(tools.create_hold!.spec.parameters).toMatchObject({ required: ['option', 'carName', 'customerName', 'pickupArea'] });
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
    readBack(s, '0209998512');
    await tools.create_hold!.run(
      { option: 1, carName: 'Toyota Corolla', customerName: 'Trish', pickupArea: 'Osu', customerPhone: '0209998512' },
      s,
    );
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

describe('a phone number the caller did not agree to is never used', () => {
  const first = 'zero two zero, zero zero zero, zero four one seven';
  const fixed = 'zero two zero, zero zero zero, zero four one eight';
  const right = '0200000418';
  type Line = [who: 'user' | 'assistant', content: string];

  async function hold(lines: Line[], customerPhone: string, before?: (run: () => Promise<string>, s: CallSession) => Promise<void>) {
    const { backend, calls } = fakeBackend();
    const { tools, s } = await searched(backend, session('client:renter-1'));
    const run = () =>
      tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone }, s);
    await before?.(run, s);
    for (const [role, content] of lines) s.history.push({ role, content });
    const text = await run();
    const args = calls.find((call) => call.method === 'createHold')?.args[0] as { customerPhone: string } | undefined;
    return { text, heldFor: args?.customerPhone };
  }

  const start: Line[] = [
    ['user', first],
    ['assistant', `I have ${first}. Is that right?`],
  ];

  it.each(['No, eight at the end.', 'No', 'Sorry, eight at the end', 'The last one is eight', 'Yes, but it ends in eight'])(
    'holdsForNobodyAfter: %s',
    async (reply) => {
      const corrected = await hold([...start, ['user', reply]], right);
      expect(corrected.heldFor).toBeUndefined();
      expect(corrected.text).toMatch(/^Not held yet: .*0 2 0 0 0 0 0 4 1 8/);
      const stale = await hold([...start, ['user', reply]], '0200000417');
      expect(stale.heldFor).toBeUndefined();
      expect(stale.text).toMatch(/^Not held yet: .*did not agree/);
    },
  );

  it.each(['Yes', "Yes, that's the one", 'Correct. I need it for two days', "No problem, that's right", 'Mm-hmm', first])(
    'holdsAfter: %s',
    async (reply) => {
      expect((await hold([...start, ['user', reply]], '0200000417')).heldFor).toBe('+233200000417');
    },
  );

  it('holdsForTheCorrectedNumberOnceItWasAgreed', async () => {
    const lines: Line[] = [...start, ['user', 'No, eight at the end'], ['assistant', `So ${fixed}?`], ['user', 'Yes']];
    expect((await hold(lines, right)).heldFor).toBe('+233200000418');
    expect((await hold(lines, '0200000417')).heldFor).not.toBe('+233200000417');
  });

  it('doesNotSwapALateCorrectionBackToTheAgreedNumber', async () => {
    const lines: Line[] = [
      ...start,
      ['user', 'Yes'],
      ['assistant', 'Which area?'],
      ['user', 'Osu. Actually the number ends in eight, sorry'],
    ];
    const result = await hold(lines, right);
    expect(result.heldFor).toBeUndefined();
    expect(result.text).toMatch(/^Not held yet: .*0 2 0 0 0 0 0 4 1 8/);
  });

  it('doesNotTakeANoAsTheYesItAskedFor', async () => {
    const result = await hold([['user', 'No, that is wrong']], '0200000417', async (run, s) => {
      s.history.push({ role: 'user', content: first });
      expect(await run()).toMatch(/^Not held yet: /);
      s.history.push({ role: 'assistant', content: 'The one ending four seventeen?' });
    });
    expect(result.heldFor).toBeUndefined();
  });

  it('doesNotBuildANumberFromOtherDigitsInTheSameMessage', async () => {
    const lines: Line[] = [
      ['user', '0254 123 456'],
      ['assistant', 'I have 0254 123 456. One last question, is that right?'],
      ['user', 'Yes'],
    ];
    expect((await hold(lines, '0541234561')).heldFor).not.toBe('+233541234561');
    expect((await hold(lines, '0254123456')).heldFor).toBe('+233254123456');
  });
});

describe('a search the caller talked over', () => {
  it('doesNotReplaceTheDatesOfTheNewerSearch', async () => {
    const waiting: (() => void)[] = [];
    const { backend, calls } = fakeBackend({
      searchCars: () => new Promise((resolve) => waiting.push(() => resolve({ ok: true, value: [corolla, fit] }))),
    });
    const tools = renterTools(backend);
    const s = session();
    const old = ctx();
    const slow = tools.search_cars!.run(searchArgs, s, old.ctx);
    old.controller.abort();
    const next = tools.search_cars!.run({ start: '2026-12-28T10:00:00Z', end: '2026-12-30T10:00:00Z' }, s, ctx().ctx);
    waiting[1]!();
    await next;
    waiting[0]!();
    await slow;
    await tools.create_hold!.run({ option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu' }, s);
    expect(calls.at(-1)?.args[0]).toMatchObject({ start: '2026-12-28T10:00:00Z', end: '2026-12-30T10:00:00Z' });
  });
});

describe('other bookings on a number the caller only typed in', () => {
  const booking = { start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z', status: 'confirmed', paid: true };
  const mine = { ...booking, bookingId: 'b1', displayId: 'RR-1001', carName: 'Toyota Corolla 2019' };
  const theirs = { ...booking, bookingId: 'b9', displayId: 'RR-9999', carName: 'Kia Rio 2020' };

  async function heldOnAnotherNumber(value: (typeof mine)[]) {
    const { backend } = fakeBackend({ bookingsByPhone: async () => ({ ok: true, value }) });
    const { tools, s } = await searched(backend, session('client:renter-1'));
    readBack(s, '0209998512');
    await tools.create_hold!.run(
      { option: 1, carName: 'Toyota Corolla', customerName: 'Ama', pickupArea: 'Osu', customerPhone: '0209998512' },
      s,
    );
    return { tools, s };
  }

  it('showsOnlyTheBookingMadeOnThisCall', async () => {
    const { tools, s } = await heldOnAnotherNumber([theirs, mine]);
    for (const args of [{}, { phone: '0209998512' }]) {
      const text = await tools.get_booking_status!.run(args, s);
      expect(text).toContain('RR-1001');
      expect(text).not.toContain('RR-9999');
      expect(text).not.toContain('Kia Rio');
    }
  });

  it('asksForTheReferenceWithoutSayingOthersExist', async () => {
    const { tools, s } = await heldOnAnotherNumber([theirs]);
    const text = await tools.get_booking_status!.run({}, s);
    expect(text).toBe('Error: for another phone number I also need the booking reference. Ask the caller for it.');
  });

  it('showsAnotherBookingWithItsReference', async () => {
    const { tools, s } = await heldOnAnotherNumber([theirs, mine]);
    const text = await tools.get_booking_status!.run({ phone: '0209998512', reference: 'RR-9999' }, s);
    expect(text).toContain('Kia Rio 2020');
    expect(text).not.toContain('RR-1001');
  });

  it('remembersTheReferenceFromAnEarlierCallOnTheSameDemoPage', async () => {
    const { backend } = fakeBackend({ bookingsByPhone: async () => ({ ok: true, value: [theirs, mine] }) });
    const s = session('client:renter-1');
    s.facts.customerPhone = '+233209998512';
    s.facts.bookingReference = 'RR-1001';
    const text = await renterTools(backend).get_booking_status!.run({}, s);
    expect(text).toContain('RR-1001');
    expect(text).not.toContain('RR-9999');
  });
});

describe('when the renter hangs up before the owner is called', () => {
  it('doesNotCallTheOwner', async () => {
    vi.useFakeTimers();
    try {
      let ownerCalls = 0;
      const f = fakeOwner(async () => {
        ownerCalls++;
        return { outcome: 'yes' };
      });
      const { tools, s } = await held(f.owner);
      const c = ctx();
      s.playback.sent(LET_ME_CHECK);
      const pending = tools.confirm_with_owner!.run({}, s, c.ctx);
      await vi.advanceTimersByTimeAsync(300);
      c.controller.abort();
      await vi.advanceTimersByTimeAsync(20_000);
      await pending;
      expect(ownerCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
