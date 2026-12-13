import { z } from 'zod';
import type { ToolRegistry } from '../agent/runner.js';
import type { CallSession } from '../agent/session.js';
import type { BackendClient, CarOption } from '../backend/client.js';
import type { Coordinator, WaitResult } from '../coordinator.js';
import { toE164 } from '../phone.js';
import { spokenDateTime } from '../speech.js';

export type RenterBackend = Pick<BackendClient, 'searchCars' | 'createHold' | 'paymentLink' | 'ownerLink' | 'bookingsByPhone'>;

export interface PaymentLinkNotice {
  ownerTarget: string | undefined;
  car: string;
  paymentLink: string;
  expiresAt: string;
  reference?: string;
}

export interface CallerKnownNotice {
  ownerTarget: string | undefined;
  customerName?: string;
  customerPhone?: string;
  lastCar?: string;
  lastReference?: string;
}

export interface DemoEventNotice {
  ownerTarget: string | undefined;
  step: string;
  detail: string;
  ms?: number;
}

export interface RenterOwnerLink {
  coordinator: Pick<Coordinator, 'requestOwnerAnswer' | 'scheduleCallback'>;
  targetFor(session: CallSession): string;
  onPaymentLink?(notice: PaymentLinkNotice): void;
  onDemoEvent?(notice: DemoEventNotice): void;
  onCallerKnown?(notice: CallerKnownNotice): void;
}

export const LET_ME_CHECK = 'Let me check with the owner. Stay on the line, it takes about a minute. ';
export const STILL_WAITING = 'Still waiting for the owner. ';
const PROGRESS_EVERY_MS = 10000;

interface RenterState {
  lastSearch?: { start: string; end: string; options: CarOption[] };
  hold?: { bookingId: string; car: string; start: string; end: string; area: string };
  ownerYes: Set<string>;
  ownerLinkExpiresAt: Map<string, string>;
  missingPhoneAtUserTurns?: number;
}

const states = new WeakMap<CallSession, RenterState>();

function stateOf(session: CallSession): RenterState {
  let state = states.get(session);
  if (!state) {
    state = { ownerYes: new Set(), ownerLinkExpiresAt: new Map() };
    states.set(session, state);
  }
  return state;
}

export function markOwnerYes(session: CallSession, bookingId: string): void {
  stateOf(session).ownerYes.add(bookingId);
}

export function currentHold(session: CallSession): RenterState['hold'] {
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
  carName: z.string().trim().min(1).optional(),
  customerName: z.string().trim().min(1),
  pickupArea: z.string().trim().min(1),
  customerPhone: z.string().optional(),
});

function normalizeCar(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function carMatches(optionName: string, requested: string): boolean {
  const a = normalizeCar(optionName);
  const b = normalizeCar(requested);
  return a !== '' && b !== '' && (a.includes(b) || b.includes(a));
}

const statusArgs = z.object({ phone: z.string().optional(), reference: z.string().optional() });

const referenceKey = (ref: string) => ref.replace(/[^a-z0-9]/gi, '').toUpperCase();

const PLACEHOLDER_PHONE = /(?:1234567|0000000|1111111|2222222|9999999)$/;

function userTurnCount(session: CallSession): number {
  return session.history.filter((m) => m.role === 'user').length;
}

const INVALID_STATUS_PHONE = 'Error: that phone number is not valid. Ask the caller to say it again.';

function describeOption(option: CarOption, index: number): string {
  const place = option.location ? `, in ${option.location}` : '';
  return `Option ${index + 1}: ${option.name}, ${option.transmission}, ${option.dailyRate} cedis a day, ${option.totalAmount} cedis in total${place}.`;
}

export function renterTools(backend: RenterBackend, owner?: RenterOwnerLink): ToolRegistry {
  const tools: ToolRegistry = {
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
        const startedAt = Date.now();
        const result = await backend.searchCars({
          start: q.start,
          end: q.end,
          ...(q.area ? { area: q.area } : {}),
          ...(q.transmission ? { transmission: q.transmission } : {}),
          ...(q.maxDailyRate !== undefined ? { maxDailyRate: q.maxDailyRate } : {}),
        });
        if (!result.ok) return `Error: ${result.message ?? `the search failed (${result.code}).`}`;
        owner?.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: 'search',
          detail: `Searched fleet${q.area ? ` (${q.area})` : ' (all Accra)'}: ${result.value.length} car${result.value.length === 1 ? '' : 's'} free`,
          ms: Date.now() - startedAt,
        });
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
            carName: { type: 'string', description: 'Exact car name the caller chose, e.g. Toyota Corolla' },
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
        let car = search.options[parsed.data.option - 1];
        if (parsed.data.carName !== undefined) {
          if (!car || !carMatches(car.name, parsed.data.carName)) {
            const matched = search.options.filter((opt) => carMatches(opt.name, parsed.data.carName ?? ''));
            if (matched.length === 1) {
              car = matched[0];
            } else {
              const available = search.options.map((opt, idx) => `${idx + 1}: ${opt.name}`).join(', ');
              return `Error: ${parsed.data.carName} does not match option ${parsed.data.option}. Current search options are ${available}. Pick the matching option.`;
            }
          }
        }
        if (!car) return `Error: there is no option ${parsed.data.option}. Choose 1 to ${search.options.length}.`;
        const userTurns = userTurnCount(session);
        if (state.missingPhoneAtUserTurns !== undefined && state.missingPhoneAtUserTurns === userTurns) {
          return 'Error: stop and ask the caller for their mobile number first. Wait for their reply before calling create_hold again.';
        }
        const phone = toE164(parsed.data.customerPhone ?? session.facts.customerPhone ?? session.facts.callerPhone ?? '');
        if (!phone) {
          state.missingPhoneAtUserTurns = userTurns;
          return "Error: I need the caller's mobile number to text the payment link. Ask for it and wait for their reply.";
        }
        if (parsed.data.customerPhone !== undefined && PLACEHOLDER_PHONE.test(phone)) {
          state.missingPhoneAtUserTurns = userTurns;
          return 'Error: that looks like a placeholder number. Stop and ask the caller for their real mobile number before trying again.';
        }
        delete state.missingPhoneAtUserTurns;

        const result = await backend.createHold({
          vehicleId: car.vehicleId,
          start: search.start,
          end: search.end,
          customerName: parsed.data.customerName,
          customerPhone: phone,
          pickupArea: parsed.data.pickupArea,
          idempotencyKey: `${session.callSid}:${car.vehicleId}:${search.start}:${search.end}`,
        });
        if (!result.ok) {
          if (result.code === 'unavailable') return 'That car was just taken by someone else. Offer the caller another option.';
          return `Error: ${result.message ?? `the hold failed (${result.code}).`}`;
        }
        state.hold = {
          bookingId: result.value.bookingId,
          car: car.name,
          start: search.start,
          end: search.end,
          area: parsed.data.pickupArea.trim(),
        };
        session.facts.heldCar = car.name;
        session.facts.customerName = parsed.data.customerName;
        session.facts.customerPhone = phone;
        owner?.onCallerKnown?.({
          ownerTarget: session.facts.ownerTarget,
          customerName: parsed.data.customerName,
          customerPhone: phone,
          lastCar: car.name,
        });
        owner?.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: 'hold',
          detail: `Held ${car.name} for 30 min (GHS ${result.value.totalAmount})`,
        });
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
        if (result.ok) {
          let reference: string | undefined;
          const lookupPhone = toE164(session.facts.customerPhone ?? session.facts.callerPhone ?? '');
          if (lookupPhone) {
            const list = await backend.bookingsByPhone(lookupPhone).catch(() => null);
            if (list?.ok) {
              const found = list.value.find((b) => b.bookingId === state.hold?.bookingId);
              if (found?.displayId) reference = found.displayId;
            }
          }
          if (reference) {
            session.facts.bookingReference = reference;
            owner?.onCallerKnown?.({
              ownerTarget: session.facts.ownerTarget,
              lastReference: reference,
            });
          }
          owner?.onPaymentLink?.({
            ownerTarget: session.facts.ownerTarget,
            car: state.hold.car,
            paymentLink: result.value.paymentLink,
            expiresAt: result.value.expiresAt,
            ...(reference ? { reference } : {}),
          });
          owner?.onDemoEvent?.({
            ownerTarget: session.facts.ownerTarget,
            step: 'payment_link',
            detail: `Paystack test checkout link ready for ${state.hold.car}${reference ? ` (${reference})` : ''}`,
          });
          return reference
            ? `Payment link sent by text message to the caller. Booking reference is ${reference}. Tell the caller their booking reference.`
            : 'Payment link sent by text message to the caller.';
        }
        if (result.code === 'owner_not_confirmed') return 'Not sent: the owner has not confirmed the car yet.';
        return `Error: ${result.message ?? `the payment link failed (${result.code}).`}`;
      },
    },

    get_booking_status: {
      spec: {
        name: 'get_booking_status',
        description:
          'Look up the latest bookings for a phone number. Leave phone out to use the number the caller is calling from; pass it when the caller booked with another number or the call has no number.',
        parameters: {
          type: 'object',
          properties: {
            phone: { type: 'string', description: 'The mobile number used for the booking' },
            reference: {
              type: 'string',
              description: 'The booking reference, such as RR-1001. Needed when phone is not the number the caller is calling from',
            },
          },
        },
      },
      run: async (args, session) => {
        const parsed = statusArgs.safeParse(args);
        if (!parsed.success) return INVALID_STATUS_PHONE;
        const own = toE164(session.facts.callerPhone ?? '');
        const verified = toE164(session.facts.customerPhone ?? '');
        let phone: string | null;
        let reference: string | undefined;
        if (parsed.data.phone !== undefined) {
          phone = toE164(parsed.data.phone);
          if (!phone) return INVALID_STATUS_PHONE;
          if (phone !== own && phone !== verified) {
            reference = referenceKey(parsed.data.reference ?? '');
            if (!reference) return 'Error: for another phone number I also need the booking reference. Ask the caller for it.';
          }
        } else {
          phone = own ?? verified;
          if (!phone) return 'Error: I need the phone number used for the booking. Ask the caller for it.';
        }
        const result = await backend.bookingsByPhone(phone);
        if (!result.ok) return `Error: ${result.message ?? `the lookup failed (${result.code}).`}`;
        const bookings = reference === undefined ? result.value : result.value.filter((b) => referenceKey(b.displayId) === reference);
        if (bookings.length === 0) {
          return reference === undefined
            ? 'No bookings found for this phone number.'
            : 'No booking with that reference for this phone number.';
        }
        return bookings
          .slice(0, 3)
          .map(
            (b) =>
              `Booking ${b.displayId}: ${b.carName}, ${spokenDateTime(b.start)} to ${spokenDateTime(b.end)}, ${b.status}, ${b.paid ? 'paid' : 'not paid'}.`,
          )
          .join(' ');
      },
    },
  };
  if (owner) {
    tools.confirm_with_owner = confirmWithOwner(owner, backend);
    tools.schedule_callback = scheduleCallback(owner);
  }
  return tools;
}

function describeOwnerResult(car: string, result: WaitResult): string {
  if (result.outcome === 'hold_gone') {
    return `The hold on the ${car} is no longer active, so it can't be booked now. Apologise and offer another option from the search.`;
  }
  if (result.outcome === 'not_recorded') {
    return 'The owner answered, but I could not save the answer because of a system problem. Apologise, and offer another option from the search or to try again later.';
  }
  if (result.outcome === 'yes') return `The owner confirmed the ${car} is free. Now call send_payment_link.`;
  if (result.outcome === 'no') {
    const until = result.busyUntil ? ` It is busy until ${spokenDateTime(result.busyUntil)}.` : '';
    return `The owner said the ${car} is not free.${until} Offer another option from the search.`;
  }
  return 'The owner did not answer in time. Offer the caller another option from the search.';
}

function confirmWithOwner(owner: RenterOwnerLink, backend: RenterBackend): ToolRegistry[string] {
  return {
    holdsTurn: true,
    spec: {
      name: 'confirm_with_owner',
      description: 'Call the owner of the held car to confirm it is really free. Takes up to a minute; the caller hears progress.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_args, session, ctx) => {
      const state = stateOf(session);
      const hold = state.hold;
      if (!hold) return 'Error: hold a car first, then confirm with the owner.';
      const say = (text: string) => {
        if (!ctx?.signal.aborted) ctx?.say(text);
      };
      say(LET_ME_CHECK);
      const progress = setInterval(() => {
        if (ctx?.signal.aborted) clearInterval(progress);
        else say(STILL_WAITING);
      }, PROGRESS_EVERY_MS);
      try {
        owner.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: 'owner_call',
          detail: `Calling car owner to confirm ${hold.car}`,
        });
        const startedAt = Date.now();
        const result = await owner.coordinator.requestOwnerAnswer({
          bookingId: hold.bookingId,
          renterCallSid: session.callSid,
          ownerTarget: owner.targetFor(session),
          car: hold.car,
          start: hold.start,
          end: hold.end,
          area: hold.area,
        });
        owner.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: `owner_${result.outcome}`,
          detail:
            result.outcome === 'yes'
              ? `Owner confirmed ${hold.car} is free`
              : result.outcome === 'no'
                ? `Owner said ${hold.car} is not free — pivoting to alternatives`
                : `Owner did not answer in time (${result.outcome})`,
          ms: Date.now() - startedAt,
        });
        if (result.outcome === 'yes') state.ownerYes.add(hold.bookingId);
        if (result.outcome === 'no_answer') {
          const linkExpiresAt = await textOwnerLink(backend, hold.bookingId);
          if (linkExpiresAt !== undefined) {
            state.ownerLinkExpiresAt.set(hold.bookingId, linkExpiresAt);
            return OWNER_LINK_SENT;
          }
        }
        return describeOwnerResult(hold.car, result);
      } finally {
        clearInterval(progress);
      }
    },
  };
}

const OWNER_LINK_SENT =
  'The owner did not answer, so I texted them a link to confirm. Offer the caller two choices: pick another car now, or hang up and get a call back as soon as the owner answers (call schedule_callback).';
const CALLBACK_NEEDS_LINK = 'Error: a call back is only possible after the owner was texted a link.';

async function textOwnerLink(backend: RenterBackend, bookingId: string): Promise<string | undefined> {
  try {
    const result = await backend.ownerLink(bookingId);
    return result.ok ? result.value.linkExpiresAt : undefined;
  } catch {
    return undefined;
  }
}

function callbackTarget(session: CallSession): string | null {
  const raw = session.facts.callerPhone ?? '';
  if (/^client:[A-Za-z0-9_-]+$/.test(raw)) return raw;
  return toE164(raw);
}

function scheduleCallback(owner: RenterOwnerLink): ToolRegistry[string] {
  return {
    spec: {
      name: 'schedule_callback',
      description: 'After the owner was texted a link, book a call back to this caller for when the owner answers, then end the call.',
      parameters: { type: 'object', properties: {} },
    },
    run: (_args, session) => Promise.resolve(bookCallback(owner, session)),
  };
}

function bookCallback(owner: RenterOwnerLink, session: CallSession): string {
  const state = stateOf(session);
  const hold = state.hold;
  const linkExpiresAt = hold ? state.ownerLinkExpiresAt.get(hold.bookingId) : undefined;
  if (!hold || linkExpiresAt === undefined) return CALLBACK_NEEDS_LINK;
  const target = callbackTarget(session);
  if (!target) return "Error: I can't call this caller back; their number is unknown.";
  const scheduled = owner.coordinator.scheduleCallback(hold.bookingId, target, linkExpiresAt);
  if (scheduled === 'unknown') return 'Error: that request is no longer open. Offer another car.';
  if (scheduled === 'answered_yes') {
    return `The owner already confirmed the ${hold.car}, and the payment link was texted to the caller. Tell the caller.`;
  }
  if (scheduled === 'answered_no') return `The owner said the ${hold.car} is not free. Offer another option from the search.`;
  session.endRequested = true;
  return "Call back booked. Say: I'll call you back as soon as the owner answers. Goodbye.";
}
