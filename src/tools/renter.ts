import { z } from 'zod';
import type { ToolRegistry } from '../agent/runner.js';
import type { CallSession } from '../agent/session.js';
import type { BackendClient, CarOption } from '../backend/client.js';
import { toE164 } from '../phone.js';
import { spokenDateTime } from '../speech.js';

export type RenterBackend = Pick<BackendClient, 'searchCars' | 'createHold' | 'paymentLink' | 'bookingsByPhone'>;

type RenterState = {
  lastSearch?: { start: string; end: string; options: CarOption[] };
  hold?: { bookingId: string; car: string };
  ownerYes: Set<string>;
};

const states = new WeakMap<CallSession, RenterState>();

function stateOf(session: CallSession): RenterState {
  let state = states.get(session);
  if (!state) {
    state = { ownerYes: new Set() };
    states.set(session, state);
  }
  return state;
}

export function markOwnerYes(session: CallSession, bookingId: string): void {
  stateOf(session).ownerYes.add(bookingId);
}

export function currentHold(session: CallSession): { bookingId: string; car: string } | undefined {
  return stateOf(session).hold;
}

const isoDate = z.string().refine((v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)));

const searchArgs = z.object({
  start: isoDate,
  end: isoDate,
  area: z.string().optional(),
  transmission: z.enum(['automatic', 'manual']).optional(),
  maxDailyRate: z.number().positive().optional(),
});

const holdArgs = z.object({
  option: z.number().int().positive(),
  customerName: z.string().trim().min(1),
  pickupArea: z.string().trim().min(1),
  customerPhone: z.string().optional(),
});

function describeOption(option: CarOption, index: number): string {
  const place = option.location ? `, in ${option.location}` : '';
  return `Option ${index + 1}: ${option.name}, ${option.transmission}, ${option.dailyRate} cedis a day, ${option.totalAmount} cedis in total${place}.`;
}

export function renterTools(backend: RenterBackend): ToolRegistry {
  return {
    search_cars: {
      spec: {
        name: 'search_cars',
        description: 'Find free cars for the dates. Times in ISO 8601 UTC.',
        parameters: {
          type: 'object',
          properties: {
            start: { type: 'string', description: 'Pickup, e.g. 2026-12-11T10:00:00Z' },
            end: { type: 'string', description: 'Return, e.g. 2026-12-13T18:00:00Z' },
            area: { type: 'string' },
            transmission: { type: 'string', enum: ['automatic', 'manual'] },
            maxDailyRate: { type: 'number', description: 'Cedis per day' },
          },
          required: ['start', 'end'],
        },
      },
      run: async (args, session) => {
        const parsed = searchArgs.safeParse(args);
        if (!parsed.success) {
          return 'Error: start and end must be ISO 8601 times like 2026-12-11T10:00:00Z; transmission is automatic or manual.';
        }
        const q = parsed.data;
        const result = await backend.searchCars({
          start: q.start,
          end: q.end,
          ...(q.area ? { area: q.area } : {}),
          ...(q.transmission ? { transmission: q.transmission } : {}),
          ...(q.maxDailyRate !== undefined ? { maxDailyRate: q.maxDailyRate } : {}),
        });
        if (!result.ok) return `Error: ${result.message ?? `the search failed (${result.code}).`}`;
        stateOf(session).lastSearch = { start: q.start, end: q.end, options: result.value };
        if (result.value.length === 0) return 'No free cars for those dates and filters.';
        const count = result.value.length === 1 ? '1 free car.' : `${result.value.length} free cars.`;
        return [count, ...result.value.map(describeOption)].join(' ');
      },
    },

    create_hold: {
      spec: {
        name: 'create_hold',
        description: 'Hold one option from the last search for 30 minutes, after the caller confirmed the dates.',
        parameters: {
          type: 'object',
          properties: {
            option: { type: 'integer', description: 'Option number from the last search' },
            customerName: { type: 'string' },
            pickupArea: { type: 'string' },
            customerPhone: { type: 'string', description: 'Only if the caller gave a different mobile number' },
          },
          required: ['option', 'customerName', 'pickupArea'],
        },
      },
      run: async (args, session) => {
        const parsed = holdArgs.safeParse(args);
        if (!parsed.success) return 'Error: create_hold needs option, customerName and pickupArea.';
        const state = stateOf(session);
        const search = state.lastSearch;
        if (!search || search.options.length === 0) return 'Error: search for cars first, then hold one of the options.';
        const car = search.options[parsed.data.option - 1];
        if (!car) return `Error: there is no option ${parsed.data.option}. Choose 1 to ${search.options.length}.`;
        const phone = toE164(parsed.data.customerPhone ?? session.facts.callerPhone ?? '');
        if (!phone) return "Error: I need the caller's mobile number to text the payment link. Ask for it.";

        const result = await backend.createHold({
          vehicleId: car.vehicleId,
          start: search.start,
          end: search.end,
          customerName: parsed.data.customerName,
          customerPhone: phone,
          pickupArea: parsed.data.pickupArea,
          idempotencyKey: `${session.callSid}:${car.vehicleId}`,
        });
        if (!result.ok) {
          if (result.code === 'unavailable') return 'That car was just taken by someone else. Offer the caller another option.';
          return `Error: ${result.message ?? `the hold failed (${result.code}).`}`;
        }
        state.hold = { bookingId: result.value.bookingId, car: car.name };
        session.facts.heldCar = car.name;
        return `Held the ${car.name} for 30 minutes, ${result.value.totalAmount} cedis in total. Next, the owner must confirm the car is free.`;
      },
    },

    send_payment_link: {
      spec: {
        name: 'send_payment_link',
        description: 'Text the payment link for the held car. Only after the owner said yes.',
        parameters: { type: 'object', properties: {} },
      },
      run: async (_args, session) => {
        const state = stateOf(session);
        if (!state.hold) return 'Not sent: there is no car on hold yet.';
        if (!state.ownerYes.has(state.hold.bookingId)) return 'Not sent: the owner has not confirmed the car yet.';
        const result = await backend.paymentLink(state.hold.bookingId);
        if (result.ok) return 'Payment link sent by text message to the caller.';
        if (result.code === 'owner_not_confirmed') return 'Not sent: the owner has not confirmed the car yet.';
        return `Error: ${result.message ?? `the payment link failed (${result.code}).`}`;
      },
    },

    get_booking_status: {
      spec: {
        name: 'get_booking_status',
        description: "Look up the caller's latest bookings by their phone number.",
        parameters: { type: 'object', properties: {} },
      },
      run: async (_args, session) => {
        const phone = toE164(session.facts.callerPhone ?? '');
        if (!phone) return "Error: I need the caller's mobile number to look up bookings.";
        const result = await backend.bookingsByPhone(phone);
        if (!result.ok) return `Error: ${result.message ?? `the lookup failed (${result.code}).`}`;
        if (result.value.length === 0) return 'No bookings found for this phone number.';
        return result.value
          .slice(0, 3)
          .map((b) => `Booking ${b.displayId}: ${b.carName}, ${spokenDateTime(b.start)} to ${spokenDateTime(b.end)}, ${b.status}, ${b.paid ? 'paid' : 'not paid'}.`)
          .join(' ');
      },
    },
  };
}
