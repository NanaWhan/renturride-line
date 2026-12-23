import { z } from 'zod';
import type { ToolRegistry } from '../agent/runner.js';
import type { CallSession } from '../agent/session.js';
import type { Coordinator, OwnerRequest, OwnerResult, ResolveResult } from '../coordinator.js';
import type { OwnerSilence } from '../relay.js';
import { spokenDateTime } from '../speech.js';

export type OwnerCoordinator = Pick<Coordinator, 'resolve' | 'ownerSaidNo'>;

export interface CallIo {
  say(text: string): void;
  end(): void;
}

export const OWNER_LINES = {
  askWhenFree: "Okay. When will it be free again? You can say a date, or press 2 again if you're not sure.",
  repeat: "Sorry, I didn't get that. Press 1 if the car is free, or 2 if it's not.",
  thanksYes: "Thank you. I'll text the customer the payment link. Goodbye.",
  thanksNo: 'Thanks for letting me know. Goodbye.',
  thanksNoAnswer: "No problem, I'll let the customer know. Goodbye.",
  movedOn: 'Thanks, the customer has already moved on. No action needed. Goodbye.',
  stillThere: "Are you still there? Press 1 if the car is free, or 2 if it's not.",
  silent: "I can't hear anyone, so I'll hang up now. Goodbye.",
  failed: 'Sorry, something went wrong on my side. Goodbye.',
} as const;

export function ownerGreeting(request: Pick<OwnerRequest, 'car' | 'start' | 'end' | 'area'>): string {
  return (
    `Hi, this is the RentUrRide assistant, an AI. This call is recorded. A customer wants your ${request.car} ` +
    `from ${spokenDateTime(request.start)} to ${spokenDateTime(request.end)}, pickup ${request.area}. ` +
    "Press 1 if it's free, 2 if not."
  );
}

export function lineFor(outcome: OwnerResult['outcome'], status: ResolveResult['status']): string {
  if (status === 'moved_on') return OWNER_LINES.movedOn;
  if (status === 'failed' || status === 'unknown') return OWNER_LINES.failed;
  if (outcome === 'yes') return OWNER_LINES.thanksYes;
  if (outcome === 'no') return OWNER_LINES.thanksNo;
  return OWNER_LINES.thanksNoAnswer;
}

interface KeyState {
  awaitingBusyUntil: boolean;
  misses: number;
  done: boolean;
}
const keyStates = new WeakMap<CallSession, KeyState>();

function keyStateOf(session: CallSession): KeyState {
  let state = keyStates.get(session);
  if (!state) {
    state = { awaitingBusyUntil: false, misses: 0, done: false };
    keyStates.set(session, state);
  }
  return state;
}

async function finish(coordinator: OwnerCoordinator, session: CallSession, result: OwnerResult, io: CallIo): Promise<void> {
  const bookingId = session.facts.bookingId;
  const status = bookingId ? (await coordinator.resolve(bookingId, result)).status : 'unknown';
  io.say(lineFor(result.outcome, status));
  io.end();
}

export function ownerKeyHandler(coordinator: OwnerCoordinator): (session: CallSession, digit: string, io: CallIo) => boolean {
  return (session, digit, io) => {
    if (session.role !== 'owner') return false;
    const state = keyStateOf(session);
    if (state.done) return true;

    let result: OwnerResult | undefined;
    if (digit === '1') {
      result = { outcome: 'yes' };
    } else if (digit === '2' && state.awaitingBusyUntil) {
      result = { outcome: 'no' };
    } else if (digit === '2') {
      state.awaitingBusyUntil = true;
      if (session.facts.bookingId) coordinator.ownerSaidNo(session.facts.bookingId);
      session.facts.ownerSaid = 'the car is not free; you asked when it will be free again';
      io.say(OWNER_LINES.askWhenFree);
      return true;
    } else if (++state.misses < 2) {
      io.say(OWNER_LINES.repeat);
      return true;
    } else {
      result = { outcome: 'no_answer' };
    }

    state.done = true;
    void finish(coordinator, session, result, io).catch(() => {
      io.say(OWNER_LINES.failed);
      io.end();
    });
    return true;
  };
}

export function ownerSilence(coordinator: OwnerCoordinator): OwnerSilence {
  return {
    ask: (session) => (keyStateOf(session).awaitingBusyUntil ? OWNER_LINES.askWhenFree : OWNER_LINES.stillThere),
    end: (session, io) => {
      const state = keyStateOf(session);
      const saidNo = state.awaitingBusyUntil;
      state.done = true;
      io.say(saidNo ? OWNER_LINES.thanksNo : OWNER_LINES.silent);
      io.end();
      const bookingId = session.facts.bookingId;
      if (bookingId) void coordinator.resolve(bookingId, { outcome: saidNo ? 'no' : 'no_answer' });
    },
  };
}

const isoDate = z.string().refine((v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)));

const answerArgs = z
  .object({ outcome: z.enum(['yes', 'no', 'no_answer']), busyUntil: isoDate.optional() })
  .refine((a) => a.busyUntil === undefined || a.outcome === 'no');

export function ownerTools(coordinator: OwnerCoordinator): ToolRegistry {
  return {
    record_owner_answer: {
      spec: {
        name: 'record_owner_answer',
        description:
          "Record the owner's answer: yes (car is free), no (not free, with busyUntil if they said when), or no_answer (still unclear after asking twice).",
        parameters: {
          type: 'object',
          properties: {
            outcome: { type: 'string', enum: ['yes', 'no', 'no_answer'] },
            busyUntil: { type: 'string', description: 'Only with no. When the car is free again, ISO 8601 UTC, e.g. 2026-12-20T00:00:00Z' },
          },
          required: ['outcome'],
        },
      },
      run: async (args, session) => {
        const parsed = answerArgs.safeParse(args);
        if (!parsed.success) return 'Error: outcome must be yes, no or no_answer; busyUntil is an ISO 8601 time and only goes with no.';
        const keys = keyStateOf(session);
        if (keys.done) return 'Already recorded. Say goodbye.';
        const bookingId = session.facts.bookingId;
        const a = parsed.data;
        const result: OwnerResult =
          a.outcome === 'no' ? { outcome: 'no', ...(a.busyUntil ? { busyUntil: a.busyUntil } : {}) } : { outcome: a.outcome };
        const status = bookingId ? (await coordinator.resolve(bookingId, result)).status : 'unknown';
        keys.done = true;
        session.endRequested = true;
        return `Say exactly: ${lineFor(result.outcome, status)}`;
      },
    },
  };
}
