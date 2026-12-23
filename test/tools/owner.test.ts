import { describe, expect, it } from 'vitest';
import { CallSession } from '../../src/agent/session.js';
import type { OwnerResult, ResolveResult } from '../../src/coordinator.js';
import { OWNER_LINES, ownerGreeting, ownerKeyHandler, ownerTools, type OwnerCoordinator } from '../../src/tools/owner.js';

function fakeCoordinator(status: ResolveResult['status'] = 'recorded') {
  const resolved: { bookingId: string; result: OwnerResult }[] = [];
  const coordinator: OwnerCoordinator = {
    resolve: async (bookingId, result) => {
      resolved.push({ bookingId, result });
      return { status };
    },
    ownerSaidNo: () => undefined,
  };
  return { coordinator, resolved };
}

function ownerSession(bookingId: string | null = 'b1') {
  const s = new CallSession('CA-owner', 'owner');
  if (bookingId) s.facts.bookingId = bookingId;
  return s;
}

function io() {
  const said: string[] = [];
  let ended = 0;
  return {
    said,
    ended: () => ended,
    io: {
      say: (t: string) => said.push(t),
      end: () => {
        ended++;
      },
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('owner greeting', () => {
  it('saysItIsAnAiAndListsTheRequest', () => {
    expect(
      ownerGreeting({ car: 'Toyota Corolla 2019', start: '2026-12-11T10:00:00Z', end: '2026-12-13T18:00:00Z', area: 'East Legon' }),
    ).toBe(
      "Hi, this is the RentUrRide assistant, an AI. This call is recorded. A customer wants your Toyota Corolla 2019 from Friday 11 December at ten AM to Sunday 13 December at six PM, pickup East Legon. Press 1 if it's free, 2 if not.",
    );
  });
});

describe('owner keys', () => {
  it('oneMeansYes', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const out = io();
    const s = ownerSession();
    expect(ownerKeyHandler(coordinator)(s, '1', out.io)).toBe(true);
    await settle();
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'yes' } }]);
    expect(out.said).toEqual([OWNER_LINES.thanksYes]);
    expect(out.ended()).toBe(1);
  });

  it('twoAsksWhenFreeThenTwoAgainMeansNo', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const out = io();
    const s = ownerSession();
    const handle = ownerKeyHandler(coordinator);
    handle(s, '2', out.io);
    await settle();
    expect(resolved).toEqual([]);
    expect(out.said).toEqual([OWNER_LINES.askWhenFree]);
    expect(s.facts.ownerSaid).toContain('not free');
    expect(out.ended()).toBe(0);
    handle(s, '2', out.io);
    await settle();
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'no' } }]);
    expect(out.said.at(-1)).toBe(OWNER_LINES.thanksNo);
    expect(out.ended()).toBe(1);
  });

  it('unexpectedKeyRepeatsThenNoAnswer', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const out = io();
    const s = ownerSession();
    const handle = ownerKeyHandler(coordinator);
    handle(s, '3', out.io);
    await settle();
    expect(out.said).toEqual([OWNER_LINES.repeat]);
    expect(resolved).toEqual([]);
    handle(s, '*', out.io);
    await settle();
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'no_answer' } }]);
    expect(out.said.at(-1)).toBe(OWNER_LINES.thanksNoAnswer);
    expect(out.ended()).toBe(1);
  });

  it('ownerYesAfterExpiryHearsNoActionNeeded', async () => {
    const { coordinator } = fakeCoordinator('moved_on');
    const out = io();
    ownerKeyHandler(coordinator)(ownerSession(), '1', out.io);
    await settle();
    expect(out.said).toEqual(['Thanks, the customer has already moved on. No action needed. Goodbye.']);
    expect(out.ended()).toBe(1);
  });

  it('keysAfterTheAnswerAreIgnored', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const out = io();
    const s = ownerSession();
    const handle = ownerKeyHandler(coordinator);
    handle(s, '1', out.io);
    await settle();
    handle(s, '2', out.io);
    await settle();
    expect(resolved).toHaveLength(1);
    expect(out.said).toHaveLength(1);
  });

  it('notHandledForRenters', () => {
    const { coordinator } = fakeCoordinator();
    expect(ownerKeyHandler(coordinator)(new CallSession('CA1', 'renter'), '1', io().io)).toBe(false);
  });

  it('missingBookingEndsPolitely', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const out = io();
    ownerKeyHandler(coordinator)(ownerSession(null), '1', out.io);
    await settle();
    expect(resolved).toEqual([]);
    expect(out.said).toEqual([OWNER_LINES.failed]);
    expect(out.ended()).toBe(1);
  });
});

describe('record_owner_answer tool', () => {
  it('recordsNoWithBusyUntilAndEndsAfterTurn', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const s = ownerSession();
    const text = await ownerTools(coordinator).record_owner_answer!.run({ outcome: 'no', busyUntil: '2026-12-20T00:00:00Z' }, s);
    expect(resolved).toEqual([{ bookingId: 'b1', result: { outcome: 'no', busyUntil: '2026-12-20T00:00:00Z' } }]);
    expect(text).toContain(OWNER_LINES.thanksNo);
    expect(s.endRequested).toBe(true);
  });

  it('recordsYes', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const text = await ownerTools(coordinator).record_owner_answer!.run({ outcome: 'yes' }, ownerSession());
    expect(resolved[0]?.result).toEqual({ outcome: 'yes' });
    expect(text).toContain(OWNER_LINES.thanksYes);
  });

  it('movedOnTellsTheModelTheExactLine', async () => {
    const { coordinator } = fakeCoordinator('moved_on');
    expect(await ownerTools(coordinator).record_owner_answer!.run({ outcome: 'yes' }, ownerSession())).toContain(OWNER_LINES.movedOn);
  });

  it('rejectsBadArgsWithoutResolving', async () => {
    const { coordinator, resolved } = fakeCoordinator();
    const tool = ownerTools(coordinator).record_owner_answer!;
    expect(await tool.run({ outcome: 'maybe' }, ownerSession())).toMatch(/^Error:/);
    expect(await tool.run({ outcome: 'no', busyUntil: 'next week' }, ownerSession())).toMatch(/^Error:/);
    expect(await tool.run({ outcome: 'yes', busyUntil: '2026-12-20T00:00:00Z' }, ownerSession())).toMatch(/^Error:/);
    expect(resolved).toEqual([]);
  });
});
