import { z } from 'zod';
import type { ToolRegistry } from '../agent/runner.js';
import { wantsOut, type CallSession } from '../agent/session.js';
import type { BackendClient, CarOption } from '../backend/client.js';
import type { Coordinator, WaitResult } from '../coordinator.js';
import { acceptedReadBack, numberWithCountry, spokenPhone } from '../country.js';
import { linkWayFor, type LinkWay } from '../link-way.js';
import { notAGhanaMobile, toE164 } from '../phone.js';
import { phonesIn, digitsIn, spokenCedis, spokenDateTime, spokenDigits, spokenReference } from '../speech.js';
import { pairFromOwnerTarget } from '../twilio/token.js';
import { phoneAgreement, turnsDown, type PhoneAgreement } from './agreed-phone.js';

export type RenterBackend = Pick<
  BackendClient,
  'searchCars' | 'createHold' | 'cancelHold' | 'paymentLink' | 'ownerLink' | 'bookingsByPhone'
>;

export interface PaymentLinkNotice {
  bookingId: string;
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
  coordinator: Pick<Coordinator, 'requestOwnerAnswer' | 'scheduleCallback' | 'cancel' | 'holdBackLink' | 'deliveryFor'>;
  targetFor(session: CallSession): string;
  onPaymentLink?(notice: PaymentLinkNotice): void;
  onOwnerText?(notice: {
    ownerTarget: string;
    bookingId: string;
    car: string;
    start: string;
    end: string;
    area: string;
    expiresAt: string;
  }): void;
  onDemoEvent?(notice: DemoEventNotice): void;
  onCallerKnown?(notice: CallerKnownNotice): void;
}

const STAY_ON_THE_LINE = 'Stay on the line, it takes about a minute. ';
export const LET_ME_CHECK = `Let me check with the owner. ${STAY_ON_THE_LINE}`;
export const STILL_WAITING = 'Still waiting for the owner. ';
const PROGRESS_EVERY_MS = 10000;

interface RenterState {
  lastSearch?: { start: string; end: string; options: CarOption[]; taken: Set<string> };
  hold?: { bookingId: string; vehicleId: string; car: string; start: string; end: string; area: string };
  pendingHold?: { save: ReturnType<RenterBackend['createHold']>; cancel?: boolean };
  cancelling?: { bookingId: string; request: Promise<string> };
  sending?: string;
  heldHere: Set<string>;
  ownerYes: Set<string>;
  ownerLinkExpiresAt: Map<string, string>;
  ownerSilent: Set<string>;
  linkSent: Set<string>;
  linkWays: Map<string, LinkWay>;
  cancelledCar?: string;
  cancelled?: { bookingId: string; car: string; linkSent: boolean; at: number; told: Set<'cancelled' | 'charged' | 'link'> };
  missingPhoneAtUserTurns?: number;
  unconfirmedPhone?: { phone: string; userTurns: number };
  phoneReadBack?: string;
}

const states = new WeakMap<CallSession, RenterState>();

function stateOf(session: CallSession): RenterState {
  let state = states.get(session);
  if (!state) {
    state = {
      heldHere: new Set(),
      ownerYes: new Set(),
      ownerLinkExpiresAt: new Map(),
      ownerSilent: new Set(),
      linkSent: new Set(),
      linkWays: new Map(),
    };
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

function markTaken(session: CallSession, vehicleId: string): void {
  const search = stateOf(session).lastSearch;
  if (!search) return;
  search.taken.add(vehicleId);
  offerWhatIsLeft(session);
}

function putBackOnOffer(session: CallSession, vehicleId: string): void {
  if (stateOf(session).lastSearch?.taken.delete(vehicleId)) offerWhatIsLeft(session);
}

function offerWhatIsLeft(session: CallSession): void {
  const search = stateOf(session).lastSearch;
  if (!search) return;
  const left = search.options
    .filter((car) => !search.taken.has(car.vehicleId))
    .map((car) => `${car.name}, ${spokenCedis(car.dailyRate)} a day, ${spokenCedis(car.totalToPay)} in total`);
  session.facts.onlyCarsLeftToOffer = `${left.length > 0 ? left.join(', or ') : 'none'}, for ${spokenDateTime(search.start)} to ${spokenDateTime(search.end)}`;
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
  carName: z.string().trim().min(1),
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

function saidPhones(content: string): string[] {
  const phones = phonesIn(content);
  if (phones.length > 0) return phones;
  const whole = toE164(digitsIn(content));
  return whole && !notAGhanaMobile(whole) ? [whole] : [];
}

function intendedPhone(session: CallSession, fromModel: string | undefined, agreement: PhoneAgreement): string | null {
  const phone = toE164(fromModel ?? session.facts.customerPhone ?? session.facts.callerPhone ?? '');
  const known = [session.facts.customerPhone, session.facts.callerPhone].some((value) => phone !== null && toE164(value ?? '') === phone);
  const { asked, agreed, rejected } = agreement;
  if (known || (phone && (phone === agreed || phone === asked))) return phone;
  const said = session.history.flatMap((m) => (m.role === 'user' ? saidPhones(m.content) : []));
  if (phone && said.includes(phone) && !rejected.has(phone)) return phone;
  if (agreed) return agreed;
  const last = said.at(-1);
  return last !== undefined && !rejected.has(last) ? last : phone;
}

function userReplies(session: CallSession): string[] {
  return session.history.flatMap((m) => (m.role === 'user' ? [m.content] : []));
}

const NEEDS_FULL_NUMBER =
  "Error: I need the caller's mobile number in full. If they already gave one, it is missing its country code or some digits: do not ask for the same number again, ask which country the number is from, then read it back with the plus sign and the country code. Wait for their reply.";
const NEEDS_REFERENCE = 'Error: for another phone number I also need the booking reference. Ask the caller for it.';
const INVALID_STATUS_PHONE = 'Error: that phone number is not valid. Ask the caller to say it again.';

function describeOption(option: CarOption, index: number): string {
  const place = option.location ? `, in ${option.location}` : '';
  return `Option ${index + 1}: ${option.name}, ${option.transmission}${place}, ${spokenCedis(option.dailyRate)} a day, ${spokenCedis(option.totalToPay)} in total to pay.`;
}

function whereTheyAre(options: CarOption[], area: string | undefined): string[] {
  const asked = area?.trim();
  if (!asked) return [];
  const inArea = options.filter((car) => car.location?.toLowerCase().includes(asked.toLowerCase()));
  const elsewhere = options.length - inArea.length;
  if (elsewhere === 0) return [];
  if (inArea.length === 0) return [`None of them is in ${asked}; they are all elsewhere in Accra.`];
  const names = inArea.map((car) => car.name).join(', ');
  return [
    `Only ${inArea.length} ${inArea.length === 1 ? 'is' : 'are'} in ${asked}: ${names}. The other ${elsewhere} ${elsewhere === 1 ? 'is' : 'are'} elsewhere in Accra.`,
  ];
}

function priceDifferences(options: CarOption[]): string[] {
  const offered = options.slice(0, 3);
  const cheapest = offered.reduce((best, car) => (car.dailyRate < best.dailyRate ? car : best));
  return offered
    .filter((car) => car.dailyRate > cheapest.dailyRate && car.totalToPay > cheapest.totalToPay)
    .map(
      (car) =>
        `${car.name} costs ${spokenCedis(car.dailyRate - cheapest.dailyRate)} a day more than ${cheapest.name}, ${spokenCedis(car.totalToPay - cheapest.totalToPay)} more in total.`,
    );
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
      run: async (args, session, ctx) => {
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
        if (ctx?.signal.aborted) return 'Not used: the caller spoke before this search finished.';
        if (!result.ok) return `Error: ${result.message ?? `the search failed (${result.code}).`}`;
        owner?.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: 'search',
          detail: `Searched fleet${q.area ? ` (${q.area})` : ' (all Accra)'}: ${result.value.length} car${result.value.length === 1 ? '' : 's'} free`,
          ms: Date.now() - startedAt,
        });
        stateOf(session).lastSearch = { start: q.start, end: q.end, options: result.value, taken: new Set() };
        delete session.facts.onlyCarsLeftToOffer;
        if (result.value.length === 0) return 'No free cars for those dates and filters.';
        const count = result.value.length === 1 ? '1 free car.' : `${result.value.length} free cars.`;
        return [
          `${spokenDateTime(q.start)} to ${spokenDateTime(q.end)}: ${count}`,
          ...whereTheyAre(result.value, q.area),
          ...result.value.map(describeOption),
          'Totals to pay include insurance and fees.',
          'Offer the caller only the best match for now, without repeating the dates.',
          ...priceDifferences(result.value),
          'Speech to text can mishear car names: if the caller asked for something that sounds like one of these, such as real for Rio, taxi for Tucson or are four for RAV4, they mean that car.',
        ].join(' ');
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
          required: ['option', 'carName', 'customerName', 'pickupArea'],
        },
      },
      run: async (args, session, ctx) => {
        const parsed = holdArgs.safeParse(args);
        if (!parsed.success) return 'Error: create_hold needs option, carName, customerName and pickupArea.';
        const state = stateOf(session);
        const search = state.lastSearch;
        if (!search || search.options.length === 0) return 'Error: search for cars first, then hold one of the options.';
        let car = search.options[parsed.data.option - 1];
        const matched = search.options.filter((opt) => carMatches(opt.name, parsed.data.carName));
        if (!matched.length || matched.some((opt) => opt.name !== car?.name)) car = matched.length === 1 ? matched[0] : undefined;
        if (!car) {
          const available = search.options.map((opt, idx) => `${idx + 1}: ${opt.name}`).join(', ');
          if (new Set(matched.map((opt) => opt.name)).size > 1) {
            return `Error: ${parsed.data.carName} fits more than one car. Current search options are ${available}. Ask the caller which one, then use its full name.`;
          }
          return `Error: ${parsed.data.carName} does not match option ${parsed.data.option}. Current search options are ${available}. Pick the matching option.`;
        }
        const replies = userReplies(session);
        const userTurns = replies.length;
        if (state.missingPhoneAtUserTurns !== undefined && state.missingPhoneAtUserTurns === userTurns) {
          return 'Error: stop and ask the caller for their mobile number first. Wait for their reply before calling create_hold again.';
        }
        const agreement = phoneAgreement(session.history);
        const phone = intendedPhone(session, parsed.data.customerPhone, agreement);
        if (!phone || notAGhanaMobile(phone)) {
          state.missingPhoneAtUserTurns = userTurns;
          return NEEDS_FULL_NUMBER;
        }
        if (parsed.data.customerPhone !== undefined && PLACEHOLDER_PHONE.test(phone)) {
          state.missingPhoneAtUserTurns = userTurns;
          return 'Error: that looks like a placeholder number. Stop and ask the caller for their real mobile number before trying again.';
        }
        delete state.missingPhoneAtUserTurns;
        const known = [session.facts.customerPhone, session.facts.callerPhone].some((value) => toE164(value ?? '') === phone);
        const asked = state.unconfirmedPhone;
        const repliesSince = asked?.phone === phone ? replies.slice(asked.userTurns) : [];
        const turnedDown = agreement.rejected.has(phone) || repliesSince.some((reply) => turnsDown(reply, phone));
        const readAnother = [agreement.asked, agreement.agreed].some((other) => other !== undefined && other !== phone);
        const unheard = asked !== undefined && (agreement.unheardAtUserTurns ?? -1) >= asked.userTurns;
        const askedEarlier = repliesSince.length > 0 && !turnedDown && !readAnother && !unheard;
        if (!known && !askedEarlier && agreement.agreed !== phone) {
          if (asked?.phone !== phone || turnedDown || unheard) state.unconfirmedPhone = { phone, userTurns };
          const digits = phone.startsWith('+233') ? Array.from(`0${phone.slice(-9)}`).join(' ') : phone;
          if (turnedDown) {
            return `Not held yet: the caller did not agree to ${digits}. Ask for the right number, read it back and wait for their yes before calling create_hold again.`;
          }
          return `Not held yet: nothing went wrong, the number just needs a yes first. Read ${digits} back to the caller, ask if it is right and wait for their yes before calling create_hold again.`;
        }
        delete state.unconfirmedPhone;

        const save = backend.createHold({
          vehicleId: car.vehicleId,
          start: search.start,
          end: search.end,
          customerName: parsed.data.customerName,
          customerPhone: phone,
          pickupArea: parsed.data.pickupArea,
          idempotencyKey: `${session.callSid}:${car.vehicleId}:${search.start}:${search.end}`,
        });
        const pending: NonNullable<RenterState['pendingHold']> = { save };
        state.pendingHold = pending;
        let result;
        let superseded;
        try {
          result = await save;
        } finally {
          const latest = stateOf(session).pendingHold;
          superseded = latest !== pending;
          if (!superseded) delete state.pendingHold;
          else if (latest) await latest.save.catch(() => undefined);
        }
        if (!result.ok) {
          if (result.code === 'unavailable') {
            markTaken(session, car.vehicleId);
            return 'That car was just taken by someone else. Offer the caller another option.';
          }
          return `Error: ${result.message ?? `the hold failed (${result.code}).`}`;
        }
        const previous = state.hold;
        const { bookingId } = result.value;
        if (superseded || (ctx?.signal.aborted && !pending.cancel)) {
          if (previous?.bookingId !== bookingId) retireHold(bookingId, state, backend, owner);
          return 'Not used: the caller moved on before the hold finished.';
        }
        if (previous && previous.bookingId !== bookingId) retireHold(previous.bookingId, state, backend, owner);
        state.hold = {
          bookingId,
          vehicleId: car.vehicleId,
          car: car.name,
          start: search.start,
          end: search.end,
          area: parsed.data.pickupArea.trim(),
        };
        state.heldHere.add(result.value.bookingId);
        session.facts.heldCar = car.name;
        markTaken(session, car.vehicleId);
        session.facts.customerName = parsed.data.customerName;
        session.facts.customerPhone = phone;
        delete state.phoneReadBack;
        delete session.facts.numberCallerAgreedTo;
        if (!state.linkWays.has(bookingId)) state.linkWays.set(bookingId, linkWayFor(phone, onDemoPage(session)));
        owner?.onCallerKnown?.({
          ownerTarget: session.facts.ownerTarget,
          customerName: parsed.data.customerName,
          customerPhone: phone,
          lastCar: car.name,
        });
        owner?.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: 'hold',
          detail: `Held ${car.name} for 30 min (GHS ${result.value.totalToPay.toFixed(2)})`,
        });
        return `Held the ${car.name} for 30 minutes, ${spokenCedis(result.value.totalToPay)} in total to pay, insurance and fees included. Say only that it is held, then call confirm_with_owner, which tells the caller the owner is being asked.`;
      },
    },

    send_payment_link: {
      spec: {
        name: 'send_payment_link',
        description: 'Get the payment link for the held car to the caller. Only after the owner said yes.',
        parameters: { type: 'object', properties: {} },
      },
      run: async (_args, session) => {
        const state = stateOf(session);
        if (!state.hold) return 'Not sent: there is no car on hold yet.';
        if (!state.ownerYes.has(state.hold.bookingId)) return 'Not sent: the owner has not confirmed the car yet.';
        const { bookingId, car } = state.hold;
        const delivery = owner?.coordinator.deliveryFor(bookingId);
        if (state.cancelling?.bookingId === bookingId) return 'Not sent: the hold is being cancelled.';
        if (state.linkSent.has(bookingId) || delivery?.status === 'sent') return LINK_ALREADY_SENT[linkWayOf(session, bookingId)];
        if (state.sending === bookingId || delivery?.status === 'sending')
          return 'The payment link is still being sent. Check again shortly.';
        state.sending = bookingId;
        if (delivery) delivery.status = 'sending';
        let result;
        try {
          result = await backend.paymentLink(bookingId);
          if (result.ok && delivery) delivery.status = 'sent';
        } finally {
          if (state.sending === bookingId) delete state.sending;
          if (delivery?.status === 'sending') delete delivery.status;
        }
        if (result.ok) {
          state.linkSent.add(bookingId);
          let reference: string | undefined;
          const lookupPhone = toE164(session.facts.customerPhone ?? session.facts.callerPhone ?? '');
          if (lookupPhone) {
            const list = await backend.bookingsByPhone(lookupPhone).catch(() => null);
            if (list?.ok) {
              const found = list.value.find((b) => b.bookingId === bookingId);
              if (found?.displayId) reference = found.displayId;
            }
          }
          if (currentHold(session)?.bookingId !== bookingId) return 'The hold has changed. Do not offer the old link.';
          if (reference) {
            session.facts.bookingReference = reference;
            owner?.onCallerKnown?.({
              ownerTarget: session.facts.ownerTarget,
              lastReference: reference,
            });
          }
          owner?.onPaymentLink?.({
            bookingId,
            ownerTarget: session.facts.ownerTarget,
            car,
            paymentLink: result.value.paymentLink,
            expiresAt: result.value.expiresAt,
            ...(reference ? { reference } : {}),
          });
          owner?.onDemoEvent?.({
            ownerTarget: session.facts.ownerTarget,
            step: 'payment_link',
            detail: `Paystack test checkout link ready for ${car}${reference ? ` (${reference})` : ''}`,
          });
          const linkWay = linkWayOf(session, bookingId);
          const sentTo =
            linkWay === 'text'
              ? `Payment link sent by text message to the caller${lookupPhone ? `, to the number ending in ${spokenDigits(lookupPhone.slice(-3))}` : ''}.`
              : LINK_READY[linkWay];
          return reference
            ? `${sentTo} Booking reference is ${reference}, said as ${spokenReference(reference)}. Tell the caller their booking reference.`
            : sentTo;
        }
        if (result.code === 'owner_not_confirmed') return 'Not sent: the owner has not confirmed the car yet.';
        return `Error: ${result.message ?? `the payment link failed (${result.code}).`}`;
      },
    },

    cancel_hold: {
      spec: {
        name: 'cancel_hold',
        description: 'Cancel the car held on this call when the caller no longer wants it. Stops the owner request and the payment link.',
        parameters: { type: 'object', properties: {} },
      },
      run: (_args, session) => cancelHold(backend, owner, session),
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
        const reference = referenceKey(parsed.data.reference ?? '');
        if (parsed.data.phone !== undefined) {
          phone = toE164(parsed.data.phone);
          if (!phone) return INVALID_STATUS_PHONE;
          if (phone !== own && phone !== verified && !reference) return NEEDS_REFERENCE;
        } else {
          phone = own ?? verified;
          if (!phone) return 'Error: I need the phone number used for the booking. Ask the caller for it.';
        }
        const result = await backend.bookingsByPhone(phone);
        if (!result.ok) return `Error: ${result.message ?? `the lookup failed (${result.code}).`}`;
        const { heldHere } = stateOf(session);
        const remembered = referenceKey(session.facts.bookingReference ?? '');
        const bookings = result.value.filter((b) => {
          if (phone === own) return true;
          const key = referenceKey(b.displayId);
          return reference ? key === reference : heldHere.has(b.bookingId) || (remembered !== '' && key === remembered);
        });
        if (bookings.length === 0) {
          if (phone === own) return 'No bookings found for this phone number.';
          return reference ? 'No booking with that reference for this phone number.' : NEEDS_REFERENCE;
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
    tools.schedule_callback = scheduleCallback(owner, backend);
  }
  return tools;
}

const NOT_A_CLEAR_CANCEL =
  /(?:n['’]t|\bdont|\bnot|\bnever)\b[^.!?]*\bcancel|\b(?:can|could|may|should|do|would|will) (?:i|we)\b[^.!?]*\bcancel|\b(?:if|how|what|when|later)\b/i;
const CHANGES_THE_REQUEST =
  /\b(?:change|different|instead|another|other|actually|wait|wrong|make it|(?:a )?days?|later|earlier|dates?|never ?mind|forget (?:it|that|about)|stop)\b/i;

function clearCancel(text: string): boolean {
  return /\bcancel\b/i.test(text) && !NOT_A_CLEAR_CANCEL.test(text);
}

function holdsBackLink(text: string): boolean {
  return /\bcancel\b/i.test(text) ? clearCancel(text) : CHANGES_THE_REQUEST.test(text);
}

const CANCEL_AGAIN =
  /^\W*(?:(?:yes|yeah|no|ok|okay|please|just|hello|i said|i want to|i['’]d like to)\W+)*cancel(?:\W+(?:it|that|this|now|please|cancel|the (?:hold|booking|car)))*\W*$/i;

function saidThisTurn(session: CallSession): string {
  const { currentReply, turn } = session;
  if (!currentReply) return '';
  return currentReply.turn === turn ? currentReply.message.content : '';
}

function noteWhatWasHeard(session: CallSession): void {
  const { cancelled } = stateOf(session);
  if (!cancelled) return;
  const reply = saidThisTurn(session);
  const heard = session.cutOff?.turn === session.turn ? session.cutOff.heard : reply;
  for (const sentence of heard.match(/[^.!?]+/g) ?? []) {
    if (/\bcancell?ed\b/i.test(sentence)) cancelled.told.add('cancelled');
    if (/\bcharged?\b/i.test(sentence)) cancelled.told.add('charged');
    if (/\blink\b/i.test(sentence) && /n['’]t\b|\bnot\b|\bignore\b/i.test(sentence)) cancelled.told.add('link');
  }
}

function cancelledAlready(session: CallSession): string | undefined {
  const { cancelled, hold, pendingHold, cancelling, linkSent, sending } = stateOf(session);
  if (!cancelled || hold || pendingHold || cancelling) return undefined;
  const since = session.history.slice(cancelled.at).flatMap((m) => (m.role === 'user' ? [m.content] : []));
  if (since.length === 0 || !since.every((text) => CANCEL_AGAIN.test(text))) return undefined;
  const { bookingId, told } = cancelled;
  const linkOut = cancelled.linkSent || linkSent.has(bookingId) || sending === bookingId;
  return [
    told.has('cancelled') ? '' : `Your hold on the ${cancelled.car} is cancelled.`,
    told.has('charged') ? '' : 'Nothing was charged.',
    !linkOut || linkWayOf(session, bookingId) === 'none' || told.has('link') ? '' : "Please don't use the payment link.",
    'Do you need anything else?',
  ]
    .filter((part) => part !== '')
    .join(' ');
}

const NUMBER_AGREED =
  'the caller just gave this number and accepted it, so do not read it back or ask about its country, call create_hold with it';

export function renterDirectReply(session: CallSession): string | undefined {
  if (session.role !== 'renter' || session.endRequested) return undefined;
  noteWhatWasHeard(session);
  const again = cancelledAlready(session);
  if (again !== undefined) return again;
  const state = stateOf(session);
  const readBack = state.phoneReadBack;
  delete state.phoneReadBack;
  delete session.facts.numberCallerAgreedTo;
  if (state.hold || state.pendingHold) return undefined;
  if (readBack !== undefined && acceptedReadBack(session.history, readBack)) {
    session.facts.numberCallerAgreedTo = `${readBack} (${NUMBER_AGREED})`;
    return undefined;
  }
  const phone = numberWithCountry(session.history);
  if (phone === undefined) return undefined;
  state.phoneReadBack = phone;
  return `Thanks. So that's ${spokenPhone(phone)}. Is that right?`;
}

export function renterDropped(session: CallSession, coordinator: Coordinator, tools: ToolRegistry): void {
  const state = stateOf(session);
  const queued = session.queuedPrompt;
  const cancels = !session.endRequested && clearCancel(queued ?? userReplies(session).at(-1) ?? '');
  if (state.hold && (cancels || (queued !== undefined && holdsBackLink(queued)))) coordinator.holdBackLink(state.hold.bookingId);
  if ((state.hold || state.pendingHold) && cancels) {
    void tools.cancel_hold?.run({}, session).catch(() => undefined);
  }
  coordinator.onRenterHangup(session.callSid);
}

function retireHold(bookingId: string, state: RenterState, backend: RenterBackend, owner?: RenterOwnerLink): void {
  if (
    state.cancelling?.bookingId === bookingId ||
    state.sending === bookingId ||
    state.linkSent.has(bookingId) ||
    owner?.coordinator.deliveryFor(bookingId)?.status
  ) {
    return;
  }
  owner?.coordinator.cancel(bookingId);
  void backend.cancelHold(bookingId).catch(() => undefined);
}

async function cancelHold(backend: RenterBackend, owner: RenterOwnerLink | undefined, session: CallSession): Promise<string> {
  const state = stateOf(session);
  const at = session.history.length;
  const pending = state.pendingHold;
  if (pending) {
    const previous = state.hold?.bookingId;
    if (previous) owner?.coordinator.holdBackLink(previous);
    pending.cancel = true;
    const saved = await pending.save.catch(() => null);
    const target = saved?.ok ? saved.value.bookingId : previous;
    if (state.hold && state.hold.bookingId !== target) return 'The hold has changed. Check with the caller.';
  }
  const hold = state.hold;
  if (!hold) {
    return state.cancelledCar === undefined
      ? 'Nothing is held on this call. An unpaid hold ends by itself after thirty minutes, and this line cannot cancel a paid booking.'
      : `The hold on the ${state.cancelledCar} is already cancelled. Tell the caller.`;
  }
  if (state.cancelling?.bookingId === hold.bookingId) return state.cancelling.request;
  owner?.coordinator.holdBackLink(hold.bookingId);
  const request = cancelSavedHold(backend, owner, session, hold, at);
  state.cancelling = { bookingId: hold.bookingId, request };
  try {
    return await request;
  } finally {
    if (stateOf(session).cancelling?.request === request) delete state.cancelling;
  }
}

async function cancelSavedHold(
  backend: RenterBackend,
  owner: RenterOwnerLink | undefined,
  session: CallSession,
  hold: NonNullable<RenterState['hold']>,
  at: number,
): Promise<string> {
  const state = stateOf(session);
  let result = await backend.cancelHold(hold.bookingId).catch(() => null);
  result ??= await backend.cancelHold(hold.bookingId).catch(() => null);
  if (result && !result.ok && result.code === 'already_paid') {
    return 'Not cancelled: that booking is already paid, and this line cannot cancel a paid booking. Tell the caller plainly.';
  }
  owner?.coordinator.cancel(hold.bookingId);
  const sent = state.linkSent.has(hold.bookingId) || owner?.coordinator.deliveryFor(hold.bookingId)?.status === 'sent';
  const leaveLink = sent ? ' Tell them not to pay the link they were sent.' : '';
  if (!result?.ok) {
    return `Not confirmed: a system problem stopped the cancellation being saved. Say the hold on the ${hold.car} ends by itself within thirty minutes and nothing is charged.${leaveLink}`;
  }
  owner?.onDemoEvent?.({ ownerTarget: session.facts.ownerTarget, step: 'cancelled', detail: `Cancelled the hold on ${hold.car}` });
  if (state.hold?.bookingId === hold.bookingId) {
    state.cancelledCar = hold.car;
    state.cancelled = { bookingId: hold.bookingId, car: hold.car, linkSent: sent, at, told: new Set() };
    delete state.hold;
    delete session.facts.heldCar;
    if (sent) delete session.facts.bookingReference;
    putBackOnOffer(session, hold.vehicleId);
  }
  return `Cancelled the hold on the ${hold.car}. Nothing was charged.${leaveLink} Tell the caller it is cancelled, then ask if they need anything else.`;
}

function describeOwnerResult(car: string, result: WaitResult): string {
  if (result.outcome === 'hold_gone') {
    return `The hold on the ${car} is no longer active, so it can't be booked now. Apologise and offer another option from the search.`;
  }
  if (result.outcome === 'not_recorded') {
    return 'The owner answered, but I could not save the answer because of a system problem. Apologise, and offer another option from the search or to try again later.';
  }
  if (result.outcome === 'yes')
    return `The owner confirmed the ${car} is free. Say that in a few words and call send_payment_link in the same reply, without asking the caller again. After that, do not say again that the owner confirmed.`;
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
      say(/\bowner\b/i.test(saidThisTurn(session)) ? STAY_ON_THE_LINE : LET_ME_CHECK);
      let progress: NodeJS.Timeout | undefined;
      const askedToStop = new Promise<'stop'>((resolve) => {
        session.onQueuedPrompt = (text) => {
          if (holdsBackLink(text)) owner.coordinator.holdBackLink(hold.bookingId);
          if (wantsOut(text)) resolve('stop');
        };
      });
      try {
        if (ctx) await Promise.race([session.playback.finished(ctx.signal), askedToStop]);
        if (ctx?.signal.aborted) return 'Not called: the call dropped before the owner was called.';
        if (session.queuedPrompt !== undefined && wantsOut(session.queuedPrompt)) return NOT_CALLED_CALLER_SPOKE;
        progress = setInterval(() => {
          if (ctx?.signal.aborted) clearInterval(progress);
          else say(STILL_WAITING);
        }, PROGRESS_EVERY_MS);
        owner.onDemoEvent?.({
          ownerTarget: session.facts.ownerTarget,
          step: 'owner_call',
          detail: `Calling car owner to confirm ${hold.car}`,
        });
        const startedAt = Date.now();
        const answer = owner.coordinator.requestOwnerAnswer({
          bookingId: hold.bookingId,
          renterCallSid: session.callSid,
          ownerTarget: owner.targetFor(session),
          car: hold.car,
          start: hold.start,
          end: hold.end,
          area: hold.area,
          linkWay: linkWayOf(session, hold.bookingId),
        });
        if (session.queuedPrompt !== undefined) session.onQueuedPrompt?.(session.queuedPrompt);
        const result = await Promise.race([answer, askedToStop]);
        if (result === 'stop') return STOPPED_WAITING;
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
          if (session.queuedPrompt !== undefined) {
            state.ownerSilent.add(hold.bookingId);
            return OWNER_SILENT_CALLER_SPOKE;
          }
          const linkExpiresAt = await textOwnerLink(owner, backend, session, hold);
          if (linkExpiresAt !== undefined) {
            state.ownerLinkExpiresAt.set(hold.bookingId, linkExpiresAt);
            return OWNER_LINK_SENT;
          }
        }
        const described = describeOwnerResult(hold.car, result);
        return session.queuedPrompt === undefined ? described : `${described} ${CALLER_SPOKE}`;
      } finally {
        session.onQueuedPrompt = undefined;
        clearInterval(progress);
      }
    },
  };
}

const CALLER_SPOKE =
  'The caller spoke while you waited; answer that first. If they want to cancel, call cancel_hold. If they want to change something, do not send the payment link.';
const NOT_CALLED_CALLER_SPOKE =
  'The owner was not called. The caller spoke: deal with that first. If they want to cancel, call cancel_hold. If they want to go on, call confirm_with_owner again.';
const STOPPED_WAITING =
  'The owner has not answered yet and is still being called. The caller spoke: deal with that first. If they want to cancel, call cancel_hold. If they want to keep waiting, call confirm_with_owner again.';
const OWNER_SILENT_CALLER_SPOKE =
  'The owner did not answer. The caller spoke while you waited: deal with that first. If they want to cancel, call cancel_hold. Otherwise offer two choices: pick another car now, or hang up and get a call back as soon as the owner answers (call schedule_callback).';
const OWNER_LINK_SENT =
  'The owner did not answer, so I texted them a link to confirm. Offer the caller two choices: pick another car now, or hang up and get a call back as soon as the owner answers (call schedule_callback).';
const OWNER_NOT_TEXTED = 'Error: I could not text the owner, so a call back is not possible. Offer another car.';
const CALLBACK_NEEDS_LINK = 'Error: a call back is only possible after the owner was texted a link.';

async function textOwnerLink(
  owner: RenterOwnerLink,
  backend: RenterBackend,
  session: CallSession,
  hold: NonNullable<RenterState['hold']>,
): Promise<string | undefined> {
  try {
    const result = await backend.ownerLink(hold.bookingId);
    if (!result.ok) return undefined;
    const expiresAt = result.value.linkExpiresAt;
    const { bookingId, car, start, end, area } = hold;
    owner.onOwnerText?.({ ownerTarget: owner.targetFor(session), bookingId, car, start, end, area, expiresAt });
    return expiresAt;
  } catch {
    return undefined;
  }
}

const LINK_NOT_TEXTED =
  'The payment link cannot be texted to a number outside Ghana, so the caller has not received it. Say so plainly, and that the unpaid hold ends by itself after thirty minutes. Do not offer to send it to another number.';
const LINK_READY: Record<Exclude<LinkWay, 'text'>, string> = {
  page: 'Payment link ready on the page they are calling from, in the messages on their phone screen, not sent by text. Tell the caller to open it there. Nothing goes to their phone number, so do not mention it.',
  none: LINK_NOT_TEXTED,
};
const LINK_ALREADY_SENT: Record<LinkWay, string> = {
  text: 'The payment link was already texted to the caller.',
  page: 'The payment link is already on the page they are calling from, in the messages on their phone screen. Tell the caller.',
  none: LINK_NOT_TEXTED,
};

function onDemoPage(session: CallSession): boolean {
  return pairFromOwnerTarget(session.facts.ownerTarget) !== null;
}

function linkWayOf(session: CallSession, bookingId: string): LinkWay {
  return stateOf(session).linkWays.get(bookingId) ?? linkWayFor(session.facts.customerPhone, onDemoPage(session));
}

function callbackTarget(session: CallSession): string | null {
  const raw = session.facts.callerPhone ?? '';
  if (/^client:[A-Za-z0-9_-]+$/.test(raw)) return raw;
  return toE164(raw);
}

function scheduleCallback(owner: RenterOwnerLink, backend: RenterBackend): ToolRegistry[string] {
  return {
    spec: {
      name: 'schedule_callback',
      description: 'After the owner was texted a link, book a call back to this caller for when the owner answers, then end the call.',
      parameters: { type: 'object', properties: {} },
    },
    run: (_args, session) => bookCallback(owner, backend, session),
  };
}

async function bookCallback(owner: RenterOwnerLink, backend: RenterBackend, session: CallSession): Promise<string> {
  const state = stateOf(session);
  const hold = state.hold;
  if (!hold) return CALLBACK_NEEDS_LINK;
  const alreadySent = state.ownerLinkExpiresAt.get(hold.bookingId);
  if (alreadySent === undefined && !state.ownerSilent.has(hold.bookingId)) return CALLBACK_NEEDS_LINK;
  const target = callbackTarget(session);
  if (!target) return "Error: I can't call this caller back; their number is unknown.";
  const linkExpiresAt = alreadySent ?? (await textOwnerLink(owner, backend, session, hold));
  if (linkExpiresAt === undefined) return OWNER_NOT_TEXTED;
  state.ownerLinkExpiresAt.set(hold.bookingId, linkExpiresAt);
  const scheduled = owner.coordinator.scheduleCallback(hold.bookingId, target, linkExpiresAt);
  if (scheduled === 'unknown') return 'Error: that request is no longer open. Offer another car.';
  if (scheduled === 'answered_yes') {
    state.ownerYes.add(hold.bookingId);
    if (!state.linkSent.has(hold.bookingId) && owner.coordinator.deliveryFor(hold.bookingId)?.status !== 'sent') {
      return describeOwnerResult(hold.car, { outcome: 'yes' });
    }
    const linkWay = linkWayOf(session, hold.bookingId);
    return linkWay === 'text'
      ? `The owner already confirmed the ${hold.car}, and the payment link was texted to the caller. Tell the caller.`
      : `The owner already confirmed the ${hold.car}. ${LINK_ALREADY_SENT[linkWay]}`;
  }
  if (scheduled === 'answered_no') return `The owner said the ${hold.car} is not free. Offer another option from the search.`;
  session.endRequested = true;
  return "Call back booked. Say: I'll call you back as soon as the owner answers. Goodbye.";
}
