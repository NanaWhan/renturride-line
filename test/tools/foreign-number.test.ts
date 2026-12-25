import { describe, expect, it } from 'vitest';
import type { OwnerRequest, WaitResult } from '../../src/coordinator.js';
import { CallSession } from '../../src/agent/session.js';
import { renterTools, type RenterBackend, type RenterOwnerLink } from '../../src/tools/renter.js';

const PAGE = 'client:owner-0a1b2c3d';
const US = '+12025550147';
const GHANA = '+233244123456';

const backend: RenterBackend = {
  searchCars: async () => ({
    ok: true,
    value: [
      {
        vehicleId: 'v1',
        companyId: 'c1',
        name: 'Kia Rio 2018',
        transmission: 'automatic',
        dailyRate: 300,
        totalAmount: 600,
        totalToPay: 735,
        location: 'Osu',
        ownerPhone: '+233244000001',
        ownerAnswerRate: 0.8,
      },
    ],
  }),
  createHold: async () => ({ ok: true, value: { bookingId: 'b1', holdExpiresAt: '', totalAmount: 600, totalToPay: 735 } }),
  cancelHold: async () => ({ ok: true, value: { holdStatus: 'cancelled' } }),
  paymentLink: async () => ({ ok: true, value: { paymentLink: 'https://pay.test/x', expiresAt: '' } }),
  ownerLink: async () => ({ ok: true, value: { linkExpiresAt: '2026-12-07T10:30:00Z' } }),
  bookingsByPhone: async () => ({ ok: true, value: [] }),
};

async function booked(phone: string, onPage: boolean, outcome: WaitResult['outcome'] = 'yes') {
  const requests: OwnerRequest[] = [];
  const delivery: { status?: 'sending' | 'sent' } = {};
  const owner: RenterOwnerLink = {
    coordinator: {
      requestOwnerAnswer: async (request) => {
        requests.push(request);
        return { outcome };
      },
      scheduleCallback: () => 'answered_yes',
      cancel: () => undefined,
      holdBackLink: () => undefined,
      deliveryFor: () => delivery,
    },
    targetFor: (s) => s.facts.ownerTarget ?? 'simulated',
  };
  const tools = renterTools(backend, owner);
  const s = new CallSession('CA1', 'renter');
  s.facts.callerPhone = phone;
  if (onPage) s.facts.ownerTarget = PAGE;
  await tools.search_cars!.run({ start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z' }, s);
  const hold = await tools.create_hold!.run({ option: 1, carName: 'Kia Rio', customerName: 'Trish', pickupArea: 'Osu' }, s);
  await tools.confirm_with_owner!.run({}, s, { say: () => undefined, signal: new AbortController().signal });
  return { tools, s, hold, requests, delivery };
}

describe('how the payment link reaches each caller', () => {
  it('aForeignNumberIsHeldLikeAnyOther', async () => {
    const { hold } = await booked(US, true);
    expect(hold).toMatch(/^Held the Kia Rio 2018/);
  });

  it('aForeignNumberOnTheDemoPageIsPointedToThePageAndNotToldItWasTexted', async () => {
    const { tools, s } = await booked(US, true);
    const text = await tools.send_payment_link!.run({}, s);
    expect(text).toMatch(/on the page they are calling from/);
    expect(text).toMatch(/not sent by text/);
    expect(text).toMatch(/nothing goes to their phone number, so do not mention it/i);
    expect(await tools.send_payment_link!.run({}, s)).toBe(
      'The payment link is already on the page they are calling from, in the messages on their phone screen. Tell the caller.',
    );
  });

  it('aForeignPhoneCallerIsToldPlainlyThatNoTextIsComing', async () => {
    const { tools, s } = await booked(US, false);
    const text = await tools.send_payment_link!.run({}, s);
    expect(text).toMatch(/cannot be texted to a number outside Ghana/);
    expect(text).toMatch(/has not received it/);
    expect(text).not.toMatch(/page/);
    expect(await tools.send_payment_link!.run({}, s)).toMatch(/cannot be texted to a number outside Ghana/);
  });

  it('aGhanaNumberOnTheDemoPageStillGetsAText', async () => {
    const { tools, s } = await booked(GHANA, true);
    expect(await tools.send_payment_link!.run({}, s)).toMatch(/^Payment link sent by text message to the caller/);
    expect(await tools.send_payment_link!.run({}, s)).toBe('The payment link was already texted to the caller.');
  });

  it.each([
    [US, true, 'page'],
    [US, false, 'none'],
    [GHANA, true, 'text'],
  ])('theOwnerRequestRemembersTheWayForTheCallBack: %s, page %s', async (phone, onPage, linkWay) => {
    const { requests } = await booked(phone, onPage);
    expect(requests[0]?.linkWay).toBe(linkWay);
  });

  it.each([
    [US, true, /already on the page they are calling from/],
    [US, false, /cannot be texted to a number outside Ghana/],
    [GHANA, true, /was texted to the caller/],
  ])('askingForACallBackAfterTheOwnerSaidYesIsHonestToo: %s, page %s', async (phone, onPage, expected) => {
    const { tools, s, delivery } = await booked(phone, onPage, 'no_answer');
    delivery.status = 'sent';
    expect(await tools.schedule_callback!.run({}, s)).toMatch(expected);
  });

  it.each([
    [true, /already on the page they are calling from/],
    [false, /cannot be texted to a number outside Ghana/],
  ])('aGhanaNumberGivenAfterTheLinkWentOutIsNeverCalledTexted: page %s', async (onPage, expected) => {
    const { tools, s } = await booked(US, onPage);
    await tools.send_payment_link!.run({}, s);
    s.history.push(
      { role: 'user', content: 'use 0244123456 instead' },
      { role: 'assistant', content: 'I have 0244123456. Is that right?' },
      { role: 'user', content: 'yes' },
    );
    const again = await tools.create_hold!.run(
      { option: 1, carName: 'Kia Rio', customerName: 'Trish', pickupArea: 'Osu', customerPhone: '0244123456' },
      s,
    );
    expect(again).toMatch(/^Held the Kia Rio 2018/);
    expect(await tools.send_payment_link!.run({}, s)).toMatch(expected);
  });

  it('aForeignPhoneCallerIsNotOfferedAnotherNumber', async () => {
    const { tools, s } = await booked(US, false);
    expect(await tools.send_payment_link!.run({}, s)).toMatch(/Do not offer to send it to another number/);
  });

  it.each(['07700 900123', '202 555 0147', '(202) 555-0147', '024412345', '06 12 34 56 78'])(
    'aNumberWithoutItsCountryCodeAsksForTheCountryInsteadOfTheSameNumberAgain: %s',
    async (customerPhone) => {
      const tools = renterTools(backend);
      const s = new CallSession('CA1', 'renter');
      s.facts.ownerTarget = PAGE;
      await tools.search_cars!.run({ start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z' }, s);
      s.history.push({ role: 'user', content: customerPhone });
      const text = await tools.create_hold!.run(
        { option: 1, carName: 'Kia Rio', customerName: 'Emma', pickupArea: 'Osu', customerPhone },
        s,
      );
      expect(text).toMatch(/which country the number is from/);
      expect(text).toMatch(/plus sign and the country code/);
    },
  );

  it('aNumberGivenLocallyIsHeldOnceTheCountryIsKnownAndTheFullNumberIsAgreed', async () => {
    const tools = renterTools(backend);
    const s = new CallSession('CA1', 'renter');
    s.facts.ownerTarget = PAGE;
    await tools.search_cars!.run({ start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z' }, s);
    s.history.push(
      { role: 'user', content: '07700 900123' },
      { role: 'assistant', content: 'Which country is that number from?' },
      { role: 'user', content: 'The UK' },
      { role: 'assistant', content: 'So plus four four, seven seven zero zero, nine zero zero, one two three. Is that right?' },
      { role: 'user', content: 'Yes' },
    );
    const text = await tools.create_hold!.run(
      { option: 1, carName: 'Kia Rio', customerName: 'Emma', pickupArea: 'Osu', customerPhone: '+447700900123' },
      s,
    );
    expect(text).toMatch(/^Held the Kia Rio 2018/);
    expect(s.facts.customerPhone).toBe('+447700900123');
  });

  it('aTenDigitForeignNumberIsNotMistakenForAGhanaOneAfterTheCallerConfirmsIt', async () => {
    const tools = renterTools(backend);
    const s = new CallSession('CA1', 'renter');
    s.facts.ownerTarget = PAGE;
    await tools.search_cars!.run({ start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z' }, s);
    const hold = () =>
      tools.create_hold!.run(
        { option: 1, carName: 'Kia Rio', customerName: 'Camille', pickupArea: 'Osu', customerPhone: '+33612345678' },
        s,
      );
    s.history.push(
      { role: 'user', content: '06 12 34 56 78' },
      { role: 'assistant', content: 'zero six, one two, three four, five six, seven eight. Is that correct?' },
      { role: 'user', content: 'Yes' },
      { role: 'assistant', content: 'Which country is the number from?' },
      { role: 'user', content: 'France' },
    );
    expect(await hold()).toMatch(/^Not held yet: nothing went wrong.*Read \+33612345678 back/);
    s.history.push(
      { role: 'assistant', content: 'plus three three, six one two, three four five, six seven eight. Is that right?' },
      { role: 'user', content: 'Yes' },
    );
    expect(await hold()).toMatch(/^Held the Kia Rio 2018/);
    expect(s.facts.customerPhone).toBe('+33612345678');
  });
});
