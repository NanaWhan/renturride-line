import { z } from 'zod';
import { runTurn, type ToolRegistry } from './agent/runner.js';
import { applyInterrupt, dropDuringReply, CallSession, HOLD_ON, wantsOut, type CallRole } from './agent/session.js';
import { SilenceWatch, type SilenceLimits } from './agent/silence.js';
import type { LlmProvider } from './llm/types.js';
import type { TurnLog } from './metrics.js';
import { safeToLog } from './phone.js';
import { withSpelling } from './speech.js';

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
  endMissed: boolean;
  replyingTurn: number | undefined;
  directTurn: number | undefined;
  replyLost: boolean;
  afterEndLogged: boolean;
  finished: boolean;
  maxLengthTimer: ReturnType<typeof setTimeout> | undefined;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  endTimer: ReturnType<typeof setTimeout> | undefined;
  ownerFinishTimer: ReturnType<typeof setTimeout> | undefined;
  silenceTimer: ReturnType<typeof setInterval> | undefined;
  silence: SilenceWatch;
  greeting: boolean;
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
  directReply?(session: CallSession): string | undefined;
  onDtmf?(session: CallSession, digit: string, io: { say(text: string): void; end(): void }): boolean;
  onDrop?(session: CallSession): void;
  onClose?(session: CallSession): void;
  registry?: CallRegistry;
  endDelayMs?: number;
  maxCallMs?: number;
  ownerFinishMs?: number;
  ownerSilence?: OwnerSilence;
  silenceLimits?: Record<CallRole, SilenceLimits>;
}

export interface OwnerSilence {
  ask(session: CallSession): string;
  end(session: CallSession, io: { say(text: string): void; end(): void }): void;
}

export const END_DELAY_MS = 6000;
export const RECONNECT_GRACE_MS = 10_000;
export const OWNER_FINISH_MS = 5000;
export const RENTER_SILENCE: SilenceLimits = { askMs: 30_000, endMs: 30_000 };
export const OWNER_SILENCE: SilenceLimits = { askMs: 15_000, endMs: 15_000 };
export const STILL_THERE = 'Are you still there?';
export const LINE_DROPPED = 'Sorry, the line dropped for a moment. Are you still there?';
export const SILENT_GOODBYE = "I can't hear anyone, so I'll hang up now. Call back any time. Goodbye.";
const SILENCE_CHECK_MS = 1000;
export const GOODBYE_QUIET_MS = 4000;
const GOODBYE = /\b(?:good[- ]?bye|bye)\b[^?]*$/i;
export const MAX_CALL_MS = 5 * 60 * 1000;
export const MAX_LENGTH_GOODBYE = "We've reached the five minute limit for this call. Thanks for calling RentUrRide. Goodbye.";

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
  z.object({ type: z.literal('info'), name: z.string().min(1), value: z.unknown() }),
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
  if (!entry.socketOpen) return;
  const isSpeech = 'token' in msg && typeof msg.token === 'string';
  if (isSpeech) entry.session.playback.sent(msg.token as string);
  const mustBeHeard = isSpeech && entry.session.queuedPrompt !== undefined;
  entry.socket.send(JSON.stringify(mustBeHeard ? { ...msg, preemptible: false } : msg));
}

function scheduleEnd(entry: CallEntry, delayMs: number): void {
  if (entry.endScheduled) return;
  entry.endScheduled = true;
  entry.endTimer = setTimeout(() => {
    if (entry.socketOpen) sendTo(entry, { type: 'end' });
    else entry.endMissed = true;
  }, delayMs);
}

function noteLostReply(entry: CallEntry): void {
  const directCutOff = entry.directTurn === entry.session.turn && !entry.session.playback.isQuiet();
  entry.replyLost ||= directCutOff || (!entry.socketOpen && entry.replyingTurn !== undefined);
  dropDuringReply(entry.session);
}

function rememberStillThere(session: CallSession): void {
  const last = session.history.at(-1);
  if (last?.role === 'assistant' && 'content' in last) last.content = `${last.content.trimEnd()} ${STILL_THERE}`;
}

function saidGoodbye(session: CallSession): boolean {
  const last = session.history.at(-1);
  return session.role === 'renter' && last?.role === 'assistant' && 'content' in last && GOODBYE.test(last.content);
}

export function handleRelaySocket(socket: RelaySocket, deps: RelayDeps): { session(): CallSession | undefined } {
  const registry = deps.registry ?? new CallRegistry();
  let entry: CallEntry | undefined;
  const infoSeen = new Set<string>();

  const startTurn = (current: CallEntry, userText: string) => {
    const session = current.session;
    const send = (msg: object) => sendTo(current, msg);
    if (session.toolHoldingTurn) {
      const first = session.queuedPrompt === undefined;
      session.queuedPrompt = first ? userText : `${session.queuedPrompt} ${userText}`;
      deps.onUserPrompt?.(session, userText);
      if (first && !(session.onQueuedPrompt && wantsOut(userText))) {
        send({ type: 'text', token: HOLD_ON, last: true });
        deps.onAssistantReply?.(session, HOLD_ON);
      }
      session.onQueuedPrompt?.(userText);
      return;
    }
    session.abort();
    session.playback.cutShort();
    deps.onUserPrompt?.(session, userText);
    session.history.push({ role: 'user', content: withSpelling(userText) });
    const direct = deps.directReply?.(session);
    if (direct !== undefined) {
      session.startTurn();
      current.replyingTurn = undefined;
      current.directTurn = session.turn;
      session.queuedPrompt = undefined;
      const message = { role: 'assistant' as const, content: direct };
      session.history.push(message);
      session.currentReply = { turn: session.turn, message };
      send({ type: 'text', token: direct, last: true });
      deps.onAssistantReply?.(session, direct);
      deps.logEvent({ event: 'direct_reply', callSid: session.callSid, turn: session.turn });
      return;
    }
    const running = runTurn(session, deps.provider, deps.toolsFor(session.role), send, {
      system: deps.systemFor(session.role),
      log: (log) => deps.logTurn(log),
      onSpoken: (text) => deps.onAssistantReply?.(session, text),
    });
    const turn = session.turn;
    current.replyingTurn = turn;
    running
      .finally(() => {
        if (current.replyingTurn !== turn) return;
        current.replyingTurn = undefined;
        session.queuedPrompt = undefined;
      })
      .then(() => {
        if (session.endRequested) scheduleEnd(current, deps.endDelayMs ?? END_DELAY_MS);
      })
      .catch((error: unknown) => {
        deps.logEvent({
          event: 'relay_turn_failed',
          callSid: session.callSid,
          message: safeToLog(error),
        });
      });
  };

  const checkSilence = (current: CallEntry) => {
    const session = current.session;
    if (session.toolHoldingTurn || current.replyingTurn !== undefined) {
      current.silence.heard();
      return;
    }
    if (!current.socketOpen || current.endScheduled) return;
    if (saidGoodbye(session) && current.silence.quietFor(GOODBYE_QUIET_MS)) {
      deps.logEvent({ event: 'call_goodbye_end', callSid: session.callSid });
      scheduleEnd(current, 0);
      return;
    }
    const step = current.silence.check();
    if (!step) return;
    const io = {
      say: (text: string) => sendTo(current, { type: 'text', token: text, last: true }),
      end: () => scheduleEnd(current, deps.endDelayMs ?? END_DELAY_MS),
    };
    const owner = session.role === 'owner' ? deps.ownerSilence : undefined;
    if (step === 'ask') {
      current.greeting = false;
      io.say(owner?.ask(session) ?? STILL_THERE);
      if (!owner) {
        rememberStillThere(session);
        deps.onAssistantReply?.(session, STILL_THERE);
      }
      return;
    }
    session.abort();
    deps.logEvent({ event: 'call_silent_end', callSid: session.callSid, role: session.role });
    if (owner) {
      owner.end(session, io);
      return;
    }
    io.say(SILENT_GOODBYE);
    deps.onAssistantReply?.(session, SILENT_GOODBYE);
    io.end();
  };

  const resume = (current: CallEntry) => {
    if (current.endMissed) {
      current.endMissed = false;
      sendTo(current, { type: 'end' });
    }
    const lost = current.replyLost;
    current.replyLost = false;
    if (!lost || current.endScheduled) return;
    const session = current.session;
    const message = { role: 'assistant' as const, content: LINE_DROPPED };
    session.history.push(message);
    session.currentReply = { turn: session.turn, message };
    sendTo(current, { type: 'text', token: LINE_DROPPED, last: true });
    deps.onAssistantReply?.(session, LINE_DROPPED);
  };

  const createEntry = (session: CallSession): CallEntry => {
    const created: CallEntry = {
      session,
      socket,
      socketOpen: true,
      endScheduled: false,
      endMissed: false,
      replyingTurn: undefined,
      directTurn: undefined,
      replyLost: false,
      afterEndLogged: false,
      finished: false,
      maxLengthTimer: undefined,
      graceTimer: undefined,
      endTimer: undefined,
      ownerFinishTimer: undefined,
      silenceTimer: undefined,
      silence: new SilenceWatch(
        session.playback,
        deps.silenceLimits?.[session.role] ?? (session.role === 'owner' ? OWNER_SILENCE : RENTER_SILENCE),
      ),
      greeting: session.role === 'owner' && Boolean(session.facts.request),
      finish: () => {
        if (created.finished) return;
        created.finished = true;
        clearTimeout(created.maxLengthTimer);
        clearTimeout(created.graceTimer);
        clearTimeout(created.endTimer);
        clearTimeout(created.ownerFinishTimer);
        clearInterval(created.silenceTimer);
        registry.remove(created);
        session.abort();
        deps.onClose?.(session);
      },
    };
    created.maxLengthTimer = setTimeout(() => {
      session.abort();
      deps.logEvent({ event: 'call_max_length', callSid: session.callSid });
      sendTo(created, { type: 'text', token: MAX_LENGTH_GOODBYE, last: true });
      deps.onAssistantReply?.(session, MAX_LENGTH_GOODBYE);
      scheduleEnd(created, deps.endDelayMs ?? END_DELAY_MS);
    }, deps.maxCallMs ?? MAX_CALL_MS);
    created.silenceTimer = setInterval(() => checkSilence(created), SILENCE_CHECK_MS);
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
        if (known.socketOpen && known.session.role === 'renter') noteLostReply(known);
        known.socket = socket;
        known.socketOpen = true;
        entry = known;
        deps.logEvent({ event: 'relay_reconnected', callSid: msg.callSid });
        resume(known);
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
      }
      deps.onSetup?.(session);
      if (role === 'owner' && session.facts.request) session.playback.sent(session.facts.request);
      entry = createEntry(session);
      return;
    }
    if (msg.type === 'error') {
      deps.logEvent({ event: 'relay_error', description: safeToLog(msg.description) });
      return;
    }
    if (!entry) {
      deps.logEvent({ event: 'relay_no_session', type: msg.type });
      return;
    }
    if (entry.finished) return;
    const current = entry;
    const session = current.session;
    if (msg.type === 'info') {
      const value = typeof msg.value === 'string' || typeof msg.value === 'boolean' ? msg.value : typeof msg.value;
      if (!infoSeen.has(msg.name)) {
        infoSeen.add(msg.name);
        deps.logEvent({
          event: 'relay_info',
          callSid: session.callSid,
          name: msg.name,
          value: typeof value === 'string' ? safeToLog(value) : value,
        });
      }
      if (msg.name === 'agentSpeaking') session.playback.agentSpeaking(value === true || value === 'on' || value === 'true');
      if (msg.name === 'clientSpeaking') current.silence.callerSpeaking(value === true || value === 'on' || value === 'true');
      return;
    }
    current.silence.heard();
    if (msg.type === 'interrupt') {
      deps.logEvent({
        event: 'interrupt',
        callSid: session.callSid,
        ms: msg.durationUntilInterruptMs,
        ownerWait: session.toolHoldingTurn,
      });
      current.greeting = false;
      session.playback.cutShort();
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
      if (current.greeting && !session.playback.isQuiet(0)) {
        deps.logEvent({ event: 'owner_spoke_over_greeting', callSid: session.callSid });
        current.silence.askSoon();
        return;
      }
      current.greeting = false;
      if (session.playback.isSpeaking()) deps.logEvent({ event: 'prompt_over_speech', callSid: session.callSid });
      startTurn(current, msg.voicePrompt);
    } else {
      current.greeting = false;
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
      noteLostReply(current);
      current.session.abort();
      deps.onDrop?.(current.session);
    }
    clearTimeout(current.graceTimer);
    current.graceTimer = setTimeout(() => current.finish(), RECONNECT_GRACE_MS);
  });

  return { session: () => entry?.session };
}
