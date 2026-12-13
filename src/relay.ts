import { z } from 'zod';
import { runTurn, type ToolRegistry } from './agent/runner.js';
import { applyInterrupt, CallSession, HOLD_ON, type CallRole } from './agent/session.js';
import type { LlmProvider } from './llm/types.js';
import type { TurnLog } from './metrics.js';

export { HOLD_ON };

export interface RelaySocket {
  send(data: string): void;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface CallEntry {
  session: CallSession;
  socket: RelaySocket;
  socketOpen: boolean;
  endScheduled: boolean;
  afterEndLogged: boolean;
  finished: boolean;
  maxLengthTimer: ReturnType<typeof setTimeout> | undefined;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  endTimer: ReturnType<typeof setTimeout> | undefined;
  ownerFinishTimer: ReturnType<typeof setTimeout> | undefined;
  finish(): void;
}

export class CallRegistry {
  private readonly entries = new Map<string, CallEntry>();

  get size(): number {
    return this.entries.size;
  }

  get(callSid: string): CallEntry | undefined {
    return this.entries.get(callSid);
  }

  add(entry: CallEntry): void {
    this.entries.set(entry.session.callSid, entry);
  }

  remove(entry: CallEntry): void {
    if (this.entries.get(entry.session.callSid) === entry) this.entries.delete(entry.session.callSid);
  }

  end(callSid: string): boolean {
    const entry = this.entries.get(callSid);
    if (!entry) return false;
    entry.finish();
    return true;
  }
}

export interface RelayDeps {
  provider: LlmProvider;
  toolsFor(role: CallRole): ToolRegistry;
  systemFor(role: CallRole): string;
  logTurn(entry: TurnLog): void;
  logEvent(entry: Record<string, unknown>): void;
  onSetup?(session: CallSession): void;
  onUserPrompt?(session: CallSession, text: string): void;
  onAssistantReply?(session: CallSession, text: string): void;
  onDtmf?(session: CallSession, digit: string, io: { say(text: string): void; end(): void }): boolean;
  onClose?(session: CallSession): void;
  registry?: CallRegistry;
  endDelayMs?: number;
  maxCallMs?: number;
  ownerFinishMs?: number;
}

export const END_DELAY_MS = 6000;
export const RECONNECT_GRACE_MS = 10_000;
export const OWNER_FINISH_MS = 5000;
export const MAX_CALL_MS = 10 * 60 * 1000;
export const MAX_LENGTH_GOODBYE = "We've reached the ten minute limit for this call. Thanks for calling RentUrRide. Goodbye.";

const CLIENT_TARGET = /^client:[A-Za-z0-9_-]+$/;

const relayMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('setup'),
    callSid: z.string().min(1),
    from: z.string().optional(),
    to: z.string().optional(),
    connectionType: z.string().optional(),
    customParameters: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ type: z.literal('prompt'), voicePrompt: z.string(), last: z.boolean().optional() }),
  z.object({
    type: z.literal('interrupt'),
    utteranceUntilInterrupt: z.string().default(''),
    durationUntilInterruptMs: z.number().optional(),
  }),
  z.object({ type: z.literal('dtmf'), digit: z.string().min(1) }),
  z.object({ type: z.literal('error'), description: z.string() }),
]);

function parse(raw: unknown): z.infer<typeof relayMessage> | null {
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const result = relayMessage.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function sendTo(entry: CallEntry, msg: object): void {
  if (entry.socketOpen) entry.socket.send(JSON.stringify(msg));
}

function scheduleEnd(entry: CallEntry, delayMs: number): void {
  if (entry.endScheduled) return;
  entry.endScheduled = true;
  entry.endTimer = setTimeout(() => sendTo(entry, { type: 'end' }), delayMs);
}

export function handleRelaySocket(socket: RelaySocket, deps: RelayDeps): { session(): CallSession | undefined } {
  const registry = deps.registry ?? new CallRegistry();
  let entry: CallEntry | undefined;

  const startTurn = (current: CallEntry, userText: string) => {
    const session = current.session;
    const send = (msg: object) => sendTo(current, msg);
    if (session.toolHoldingTurn) {
      if (session.queuedPrompt === undefined) {
        session.queuedPrompt = userText;
        send({ type: 'text', token: HOLD_ON, last: true });
      } else {
        session.queuedPrompt = `${session.queuedPrompt} ${userText}`;
      }
      return;
    }
    session.abort();
    deps.onUserPrompt?.(session, userText);
    session.history.push({ role: 'user', content: userText });
    const runQueued = () => {
      const queued = session.queuedPrompt;
      if (queued === undefined) return;
      session.queuedPrompt = undefined;
      if (current.socketOpen && !current.endScheduled && !current.finished) startTurn(current, queued);
    };
    runTurn(session, deps.provider, deps.toolsFor(session.role), send, {
      system: deps.systemFor(session.role),
      log: (log) => deps.logTurn(log),
    })
      .then(() => {
        const spoken = session.currentReply?.message.content.trim();
        if (spoken) deps.onAssistantReply?.(session, spoken);
        if (session.endRequested) scheduleEnd(current, deps.endDelayMs ?? END_DELAY_MS);
        runQueued();
      })
      .catch((error: unknown) => {
        deps.logEvent({
          event: 'relay_turn_failed',
          callSid: session.callSid,
          message: error instanceof Error ? error.message : String(error),
        });
        runQueued();
      });
  };

  const createEntry = (session: CallSession): CallEntry => {
    const created: CallEntry = {
      session,
      socket,
      socketOpen: true,
      endScheduled: false,
      afterEndLogged: false,
      finished: false,
      maxLengthTimer: undefined,
      graceTimer: undefined,
      endTimer: undefined,
      ownerFinishTimer: undefined,
      finish: () => {
        if (created.finished) return;
        created.finished = true;
        clearTimeout(created.maxLengthTimer);
        clearTimeout(created.graceTimer);
        clearTimeout(created.endTimer);
        clearTimeout(created.ownerFinishTimer);
        registry.remove(created);
        session.abort();
        deps.onClose?.(session);
      },
    };
    created.maxLengthTimer = setTimeout(() => {
      session.abort();
      deps.logEvent({ event: 'call_max_length', callSid: session.callSid });
      sendTo(created, { type: 'text', token: MAX_LENGTH_GOODBYE, last: true });
      scheduleEnd(created, deps.endDelayMs ?? END_DELAY_MS);
    }, deps.maxCallMs ?? MAX_CALL_MS);
    registry.add(created);
    return created;
  };

  socket.on('message', (raw: unknown) => {
    const msg = parse(raw);
    if (!msg) {
      deps.logEvent({ event: 'relay_bad_message', callSid: entry?.session.callSid });
      return;
    }
    if (msg.type === 'setup') {
      const role = msg.customParameters?.role ?? 'renter';
      if (role !== 'renter' && role !== 'owner') {
        deps.logEvent({ event: 'relay_bad_role', callSid: msg.callSid, role });
        socket.close();
        return;
      }
      const known = registry.get(msg.callSid);
      if (known) {
        clearTimeout(known.graceTimer);
        clearTimeout(known.ownerFinishTimer);
        known.graceTimer = undefined;
        known.ownerFinishTimer = undefined;
        known.socket = socket;
        known.socketOpen = true;
        entry = known;
        deps.logEvent({ event: 'relay_reconnected', callSid: msg.callSid });
        return;
      }
      const session = new CallSession(msg.callSid, role);
      if (msg.from) session.facts.callerPhone = msg.from;
      const bookingId = msg.customParameters?.bookingId;
      if (role === 'owner' && bookingId) session.facts.bookingId = bookingId;
      const callerPhone = msg.customParameters?.callerPhone;
      if (role === 'renter' && callerPhone) session.facts.callerPhone = callerPhone;
      if (role === 'renter') {
        const ownerTarget = msg.customParameters?.ownerTarget;
        if (ownerTarget !== undefined) {
          if (CLIENT_TARGET.test(ownerTarget)) session.facts.ownerTarget = ownerTarget;
          else deps.logEvent({ event: 'relay_bad_owner_target', callSid: msg.callSid });
        }
        const callerName = msg.customParameters?.callerName;
        if (callerName && callerName.length <= 40) session.facts.callerName = callerName;
      }
      deps.onSetup?.(session);
      entry = createEntry(session);
      return;
    }
    if (msg.type === 'error') {
      deps.logEvent({ event: 'relay_error', description: msg.description });
      return;
    }
    if (!entry) {
      deps.logEvent({ event: 'relay_no_session', type: msg.type });
      return;
    }
    if (entry.finished) return;
    const current = entry;
    const session = current.session;
    if (msg.type === 'interrupt') {
      if (!session.toolHoldingTurn) applyInterrupt(session, msg.utteranceUntilInterrupt);
      return;
    }
    if (current.endScheduled) {
      if (!current.afterEndLogged) {
        current.afterEndLogged = true;
        deps.logEvent({ event: 'relay_after_end', callSid: session.callSid, type: msg.type });
      }
      return;
    }
    if (msg.type === 'prompt') {
      if (msg.last === false) return;
      startTurn(current, msg.voicePrompt);
    } else {
      const io = {
        say: (text: string) => sendTo(current, { type: 'text', token: text, last: true }),
        end: () => scheduleEnd(current, deps.endDelayMs ?? END_DELAY_MS),
      };
      if (session.toolHoldingTurn) {
        startTurn(current, `The caller pressed ${msg.digit}.`);
        return;
      }
      if (deps.onDtmf) {
        session.abort();
        if (deps.onDtmf(session, msg.digit, io)) return;
      }
      startTurn(current, `The caller pressed ${msg.digit}.`);
    }
  });

  socket.on('close', () => {
    const current = entry;
    if (current?.socket !== socket || current.finished) return;
    current.socketOpen = false;
    if (current.session.role === 'owner') {
      clearTimeout(current.ownerFinishTimer);
      current.ownerFinishTimer = setTimeout(() => current.session.abort(), deps.ownerFinishMs ?? OWNER_FINISH_MS);
    } else {
      current.session.abort();
    }
    clearTimeout(current.graceTimer);
    current.graceTimer = setTimeout(() => current.finish(), RECONNECT_GRACE_MS);
  });

  return { session: () => entry?.session };
}
