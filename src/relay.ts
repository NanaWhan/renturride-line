import { z } from 'zod';
import { runTurn, type ToolRegistry } from './agent/runner.js';
import { applyInterrupt, CallSession, type CallRole } from './agent/session.js';
import type { LlmProvider } from './llm/types.js';
import type { TurnLog } from './metrics.js';

export interface RelaySocket {
  send(data: string): void;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RelayDeps {
  provider: LlmProvider;
  toolsFor(role: CallRole): ToolRegistry;
  systemFor(role: CallRole): string;
  logTurn(entry: TurnLog): void;
  logEvent(entry: Record<string, unknown>): void;
  onSetup?(session: CallSession): void;
  onDtmf?(session: CallSession, digit: string, io: { say(text: string): void; end(): void }): boolean;
  onClose?(session: CallSession): void;
  endDelayMs?: number;
  maxCallMs?: number;
}

export const END_DELAY_MS = 6000;
export const HOLD_ON = "I'm still waiting for the owner, I'll be right with you. ";
export const MAX_CALL_MS = 10 * 60 * 1000;
export const MAX_LENGTH_GOODBYE = "We've reached the ten minute limit for this call. Thanks for calling RentUrRide. Goodbye.";

const CLIENT_TARGET = /^client:[A-Za-z0-9_-]+$/;

const relayMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('setup'),
    callSid: z.string().min(1),
    from: z.string().optional(),
    to: z.string().optional(),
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

export function handleRelaySocket(socket: RelaySocket, deps: RelayDeps): { session(): CallSession | undefined } {
  let session: CallSession | undefined;
  const send = (msg: object) => socket.send(JSON.stringify(msg));
  let endScheduled = false;
  let maxLengthTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleEnd = () => {
    if (endScheduled) return;
    endScheduled = true;
    setTimeout(() => send({ type: 'end' }), deps.endDelayMs ?? END_DELAY_MS);
  };

  let closed = false;

  const startTurn = (current: CallSession, userText: string) => {
    if (current.toolHoldingTurn) {
      if (current.queuedPrompt === undefined) {
        current.queuedPrompt = userText;
        send({ type: 'text', token: HOLD_ON, last: true });
      } else {
        current.queuedPrompt = `${current.queuedPrompt} ${userText}`;
      }
      return;
    }
    current.abort();
    current.history.push({ role: 'user', content: userText });
    const runQueued = () => {
      const queued = current.queuedPrompt;
      if (queued === undefined) return;
      current.queuedPrompt = undefined;
      if (!closed && !endScheduled) startTurn(current, queued);
    };
    runTurn(current, deps.provider, deps.toolsFor(current.role), send, {
      system: deps.systemFor(current.role),
      log: (entry) => deps.logTurn(entry),
    })
      .then(() => {
        if (current.endRequested) scheduleEnd();
        runQueued();
      })
      .catch((error: unknown) => {
        deps.logEvent({
          event: 'relay_turn_failed',
          callSid: current.callSid,
          message: error instanceof Error ? error.message : String(error),
        });
        runQueued();
      });
  };

  socket.on('message', (raw: unknown) => {
    const msg = parse(raw);
    if (!msg) {
      deps.logEvent({ event: 'relay_bad_message', callSid: session?.callSid });
      return;
    }
    if (msg.type === 'setup') {
      const role = msg.customParameters?.role ?? 'renter';
      if (role !== 'renter' && role !== 'owner') {
        deps.logEvent({ event: 'relay_bad_role', callSid: msg.callSid, role });
        socket.close();
        return;
      }
      session = new CallSession(msg.callSid, role);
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
      const current = session;
      clearTimeout(maxLengthTimer);
      maxLengthTimer = setTimeout(() => {
        current.abort();
        deps.logEvent({ event: 'call_max_length', callSid: current.callSid });
        send({ type: 'text', token: MAX_LENGTH_GOODBYE, last: true });
        scheduleEnd();
      }, deps.maxCallMs ?? MAX_CALL_MS);
      return;
    }
    if (msg.type === 'error') {
      deps.logEvent({ event: 'relay_error', description: msg.description });
      return;
    }
    if (!session) {
      deps.logEvent({ event: 'relay_no_session', type: msg.type });
      return;
    }
    if (msg.type === 'prompt') {
      if (msg.last === false) return;
      startTurn(session, msg.voicePrompt);
    } else if (msg.type === 'interrupt') {
      if (!session.toolHoldingTurn) applyInterrupt(session, msg.utteranceUntilInterrupt);
    } else {
      const io = { say: (text: string) => send({ type: 'text', token: text, last: true }), end: scheduleEnd };
      if (session.toolHoldingTurn) {
        startTurn(session, `The caller pressed ${msg.digit}.`);
        return;
      }
      if (deps.onDtmf) {
        session.abort();
        if (deps.onDtmf(session, msg.digit, io)) return;
      }
      startTurn(session, `The caller pressed ${msg.digit}.`);
    }
  });

  socket.on('close', () => {
    closed = true;
    clearTimeout(maxLengthTimer);
    session?.abort();
    if (session) deps.onClose?.(session);
  });

  return { session: () => session };
}
