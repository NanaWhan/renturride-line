import {
  httpStatusOf,
  QuotaExhaustedError,
  type ChatMessage,
  type LlmProvider,
  type ProviderName,
  type StreamEvent,
  type ToolSpec,
} from './types.js';

export type FallbackReason = 'rate_limited' | 'server_error' | 'timeout' | 'network' | 'account' | 'bad_tool_call' | 'bad_output';

export interface FallbackOptions {
  firstEventTimeoutMs?: number;
  secondaryFirstEventTimeoutMs?: number;
  pauseAfterFailures?: number;
  failureWindowMs?: number;
  pauseMs?: number;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

class FirstEventTimeoutError extends Error {
  constructor(ms: number) {
    super(`No first event within ${ms} ms`);
    this.name = 'FirstEventTimeoutError';
  }
}

export class BackupTimeoutError extends Error {
  constructor(provider: string, ms: number) {
    super(`${provider} gave no first event within ${ms} ms`);
    this.name = 'BackupTimeoutError';
  }
}

const NETWORK_ERROR_NAMES = new Set(['APIConnectionError', 'APIConnectionTimeoutError']);
const NETWORK_ERROR_CODES = /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_\w+)$/;

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && typeof error.code === 'string') return error.code;
  if ('error' in error && typeof error.error === 'object' && error.error !== null) {
    const body = error.error;
    if ('code' in body && typeof body.code === 'string') return body.code;
  }
  return undefined;
}

export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (NETWORK_ERROR_NAMES.has(error.name)) return true;
  const code = errorCodeOf(error);
  if (code !== undefined && NETWORK_ERROR_CODES.test(code)) return true;
  if (error instanceof TypeError && /fetch failed|terminated|network/i.test(error.message)) return true;
  return error.cause !== undefined && error.cause !== error && isNetworkError(error.cause);
}

const CUT_OFF_NOTE =
  'Your last reply was cut off after the words above. Continue it from where it stopped, without repeating what you already said.';
const MID_STREAM_REASONS = new Set<FallbackReason>(['rate_limited', 'server_error', 'network', 'account']);
const STRUGGLING_REASONS = new Set<FallbackReason>(['timeout', 'rate_limited', 'server_error', 'network', 'account']);

function statusInMessage(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = /"code"\s*:\s*(\d{3})/.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

export function fallbackReason(error: unknown): FallbackReason | null {
  if (error instanceof FirstEventTimeoutError || error instanceof BackupTimeoutError) return 'timeout';
  if (error instanceof QuotaExhaustedError) return 'rate_limited';
  const status = httpStatusOf(error) ?? statusInMessage(error);
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 402 || status === 403) return 'account';
  if (status === 408) return 'timeout';
  if (status === 400 && errorCodeOf(error) === 'tool_use_failed') return 'bad_tool_call';
  if (status !== undefined) return status >= 500 ? 'server_error' : null;
  if (error instanceof Error && error.name === 'AbortError') return null;
  return isNetworkError(error) ? 'network' : 'bad_output';
}

interface RaceRules {
  accepts(reason: FallbackReason): boolean;
  onLost(reason: FallbackReason): void;
}

interface Attempt {
  provider: LlmProvider;
  controller: AbortController;
  iterator: AsyncIterator<StreamEvent>;
  outcome: Promise<Outcome>;
  release?: () => void;
}

interface Answered {
  ok: true;
  attempt: Attempt;
  result: IteratorResult<StreamEvent>;
  switches: StreamEvent[];
}

interface BothFailed {
  failed: unknown;
}

type Outcome = Answered | { ok: false; attempt: Attempt; error: unknown };

interface FirstAnswer {
  result: IteratorResult<StreamEvent>;
  switches: StreamEvent[];
}

async function nextAnswer(iterator: AsyncIterator<StreamEvent>): Promise<FirstAnswer> {
  const switches: StreamEvent[] = [];
  for (;;) {
    const result = await iterator.next();
    if (result.done || result.value.type !== 'switched') return { result, switches };
    switches.push(result.value);
  }
}

async function firstAnswer(iterator: AsyncIterator<StreamEvent>, provider: ProviderName): Promise<FirstAnswer> {
  const before: StreamEvent[] = [];
  for (;;) {
    const { result, switches } = await nextAnswer(iterator);
    before.push(...switches);
    if (result.done || result.value.type === 'done') throw new Error(`${provider} answered with nothing`);
    if (result.value.type !== 'text' || result.value.delta.trim() !== '') return { result, switches: before };
    before.push(result.value);
  }
}

function withOutcome(base: Omit<Attempt, 'outcome'>, next: Promise<FirstAnswer>): Attempt {
  const { provider, controller, iterator } = base;
  const attempt: Attempt = {
    provider,
    controller,
    iterator,
    outcome: next.then(
      ({ result, switches }): Outcome => ({ ok: true, attempt, result, switches }),
      (error: unknown): Outcome => ({ ok: false, attempt, error }),
    ),
  };
  return attempt;
}

function answered(outcome: Outcome): Answered {
  if (!outcome.ok) throw outcome.error;
  return outcome;
}

function resumeAfter(messages: ChatMessage[], said: string): ChatMessage[] {
  if (said === '') return messages;
  return [...messages, { role: 'assistant', content: said }, { role: 'user', content: CUT_OFF_NOTE }];
}

function startAttempt(provider: LlmProvider, messages: ChatMessage[], tools: ToolSpec[]): Attempt {
  const controller = new AbortController();
  const iterator = provider.stream(messages, tools, controller.signal)[Symbol.asyncIterator]();
  return withOutcome({ provider, controller, iterator }, firstAnswer(iterator, provider.name));
}

async function firstOutcome(attempts: Attempt[], ms: number, signal: AbortSignal): Promise<Outcome | undefined> {
  signal.throwIfAborted();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const outcome = await Promise.race([...attempts.map((a) => a.outcome), stopped]);
    signal.throwIfAborted();
    return outcome;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function isRateLimit(error: unknown): boolean {
  return fallbackReason(error) === 'rate_limited';
}

export class FallbackProvider implements LlmProvider {
  readonly name: ProviderName;
  private readonly firstEventTimeoutMs: number;
  private readonly secondaryFirstEventTimeoutMs: number;
  private readonly pauseAfterFailures: number;
  private readonly failureWindowMs: number;
  private readonly pauseMs: number;
  private readonly now: () => number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private recentFailures: number[] = [];
  private pausedUntil = 0;

  constructor(
    private readonly primary: LlmProvider,
    private readonly secondary: LlmProvider,
    options: FallbackOptions = {},
  ) {
    this.name = primary.name;
    this.firstEventTimeoutMs = options.firstEventTimeoutMs ?? 2000;
    this.secondaryFirstEventTimeoutMs = options.secondaryFirstEventTimeoutMs ?? 8000;
    this.pauseAfterFailures = options.pauseAfterFailures ?? 2;
    this.failureWindowMs = options.failureWindowMs ?? 120_000;
    this.pauseMs = options.pauseMs ?? 300_000;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  }

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    signal.throwIfAborted();
    if (this.now() >= this.pausedUntil) {
      yield* this.race(this.primary, this.secondary, messages, tools, signal, {
        accepts: () => true,
        onLost: (reason) => {
          this.log({ event: 'llm_fallback', from: this.primary.name, to: this.secondary.name, reason });
          this.notePrimaryFailure(reason);
        },
      });
      return;
    }
    yield { type: 'switched', to: this.secondary.name };
    yield* this.race(this.secondary, this.primary, messages, tools, signal, {
      accepts: (reason) => STRUGGLING_REASONS.has(reason),
      onLost: (reason) => {
        this.log({ event: 'llm_fallback', from: this.secondary.name, to: this.primary.name, reason, paused: true });
        this.pausedUntil = 0;
      },
    });
  }

  private async *race(
    lead: LlmProvider,
    backup: LlmProvider,
    messages: ChatMessage[],
    tools: ToolSpec[],
    signal: AbortSignal,
    rules: RaceRules,
  ): AsyncIterable<StreamEvent> {
    const attempts: Attempt[] = [];
    const start = (provider: LlmProvider): Attempt => {
      const attempt = startAttempt(provider, messages, tools);
      attempts.push(attempt);
      return attempt;
    };
    const stopAll = () => attempts.forEach((a) => a.controller.abort(signal.reason));
    signal.addEventListener('abort', stopAll, { once: true });
    const giveUpOnLead = (error: unknown): void => {
      const reason = fallbackReason(error);
      if (reason === null || !rules.accepts(reason)) throw error;
      rules.onLost(reason);
    };

    try {
      const first = start(lead);
      let outcome = await firstOutcome([first], this.firstEventTimeoutMs, signal);
      if (outcome?.ok) {
        yield* this.relay(outcome, messages, tools, signal);
        return;
      }
      let leadError: unknown;
      if (outcome) {
        leadError = outcome.error;
        giveUpOnLead(leadError);
        yield { type: 'switched', to: backup.name };
      }

      const second = start(backup);
      const deadline = performance.now() + this.secondaryFirstEventTimeoutMs;
      let waiting = outcome ? [second] : [first, second];
      let backupError: unknown;
      while (waiting.length > 0) {
        outcome = await firstOutcome(waiting, Math.max(0, deadline - performance.now()), signal);
        if (!outcome) break;
        const { attempt } = outcome;
        if (outcome.ok) {
          if (attempt === second && leadError === undefined) {
            first.controller.abort();
            giveUpOnLead(new FirstEventTimeoutError(this.firstEventTimeoutMs));
            yield { type: 'switched', to: backup.name };
          }
          if (attempt === first) second.controller.abort();
          yield* this.relay(outcome, messages, tools, signal);
          return;
        }
        waiting = waiting.filter((a) => a !== attempt);
        if (attempt === first) {
          leadError = outcome.error;
          giveUpOnLead(leadError);
          yield { type: 'switched', to: backup.name };
        } else {
          backupError = outcome.error;
          if (waiting.length > 0) {
            this.log({ event: 'llm_backup_failed', provider: backup.name, reason: fallbackReason(backupError) ?? 'rejected' });
          }
        }
      }

      if (waiting.length > 0) {
        if (leadError === undefined) {
          giveUpOnLead(new FirstEventTimeoutError(this.firstEventTimeoutMs));
          yield { type: 'switched', to: backup.name };
        }
        const ms = this.secondaryFirstEventTimeoutMs;
        const silent = waiting.at(-1)?.provider.name ?? backup.name;
        this.log({ event: 'llm_secondary_timeout', provider: silent, ms });
        throw new BackupTimeoutError(silent, ms);
      }
      if (isRateLimit(leadError) && isRateLimit(backupError)) {
        throw new QuotaExhaustedError(`${lead.name} and ${backup.name} are both rate limited`, { cause: backupError });
      }
      throw backupError;
    } finally {
      signal.removeEventListener('abort', stopAll);
      attempts.forEach((a) => a.controller.abort());
    }
  }

  private async *relay(
    { attempt, result, switches }: Answered,
    messages: ChatMessage[],
    tools: ToolSpec[],
    signal: AbortSignal,
  ): AsyncIterable<StreamEvent> {
    yield* switches;
    let next = result;
    let said = '';
    while (!next.done) {
      if (next.value.type === 'text') said += next.value.delta;
      yield next.value;
      let step: Answered | BothFailed;
      try {
        step = await this.nextStep(attempt, said, messages, tools, signal);
      } catch (error) {
        signal.throwIfAborted();
        const reason = fallbackReason(error);
        if (attempt.provider !== this.primary || reason === null || !MID_STREAM_REASONS.has(reason)) throw error;
        this.log({ event: 'llm_fallback', from: this.primary.name, to: this.secondary.name, reason, midStream: true });
        yield { type: 'switched', to: this.secondary.name };
        yield* this.fromSecondary(resumeAfter(messages, said), tools, signal, reason);
        return;
      }
      if ('failed' in step) throw step.failed;
      if (step.attempt.iterator !== attempt.iterator) {
        attempt.controller.abort();
        this.log({ event: 'llm_fallback', from: this.primary.name, to: this.secondary.name, reason: 'timeout', midStream: true });
        yield { type: 'switched', to: this.secondary.name };
        try {
          yield* this.relay(step, messages, tools, signal);
        } finally {
          step.attempt.release?.();
          step.attempt.controller.abort();
        }
        return;
      }
      yield* step.switches;
      next = step.result;
    }
  }

  private async nextStep(
    attempt: Attempt,
    said: string,
    messages: ChatMessage[],
    tools: ToolSpec[],
    signal: AbortSignal,
  ): Promise<Answered | BothFailed> {
    const current = withOutcome(attempt, nextAnswer(attempt.iterator));
    if (attempt.provider !== this.primary) {
      const ms = this.secondaryFirstEventTimeoutMs;
      const outcome = await firstOutcome([current], ms, signal);
      if (outcome) return answered(outcome);
      this.log({ event: 'llm_secondary_timeout', provider: attempt.provider.name, ms, midStream: true });
      throw new BackupTimeoutError(attempt.provider.name, ms);
    }

    const midSentence = said.trim() !== '' && !/[.?!]["')]*\s*$/.test(said);
    const quick = await firstOutcome([current], this.firstEventTimeoutMs * (midSentence ? 1 : 2), signal);
    if (quick) return answered(quick);

    const backup = startAttempt(this.secondary, resumeAfter(messages, said), tools);
    const stop = () => backup.controller.abort(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    backup.release = () => signal.removeEventListener('abort', stop);
    let handedOver = false;
    try {
      const deadline = performance.now() + this.secondaryFirstEventTimeoutMs;
      let outcome = await firstOutcome([current, backup], this.secondaryFirstEventTimeoutMs, signal);
      if (outcome && !outcome.ok) {
        const lost = outcome;
        const reason = fallbackReason(lost.error);
        if (lost.attempt === backup) {
          this.log({ event: 'llm_backup_failed', provider: this.secondary.name, reason: reason ?? 'rejected' });
        } else if (reason === null || !MID_STREAM_REASONS.has(reason)) {
          throw lost.error;
        }
        const left = lost.attempt === backup ? current : backup;
        outcome = await firstOutcome([left], Math.max(0, deadline - performance.now()), signal);
        if (outcome && !outcome.ok) {
          if (!isRateLimit(lost.error) || !isRateLimit(outcome.error)) return { failed: outcome.error };
          const message = `${this.primary.name} and ${this.secondary.name} are both rate limited`;
          return { failed: new QuotaExhaustedError(message, { cause: outcome.error }) };
        }
      }
      if (!outcome) throw new BackupTimeoutError(this.secondary.name, this.secondaryFirstEventTimeoutMs);
      handedOver = outcome.attempt === backup;
      return outcome;
    } finally {
      if (!handedOver) {
        backup.release();
        backup.controller.abort();
      }
    }
  }

  private notePrimaryFailure(reason: FallbackReason): void {
    if (!STRUGGLING_REASONS.has(reason)) return;
    const now = this.now();
    this.recentFailures = [...this.recentFailures.filter((at) => now - at < this.failureWindowMs), now];
    if (this.recentFailures.length < this.pauseAfterFailures) return;
    this.recentFailures = [];
    this.pausedUntil = now + this.pauseMs;
    this.log({ event: 'llm_primary_paused', provider: this.primary.name, ms: this.pauseMs, reason });
  }

  private async *fromSecondary(
    messages: ChatMessage[],
    tools: ToolSpec[],
    signal: AbortSignal,
    primaryReason: FallbackReason,
  ): AsyncIterable<StreamEvent> {
    signal.throwIfAborted();
    const attempt = startAttempt(this.secondary, messages, tools);
    const forwardAbort = () => attempt.controller.abort(signal.reason);
    signal.addEventListener('abort', forwardAbort, { once: true });
    try {
      const outcome = await firstOutcome([attempt], this.secondaryFirstEventTimeoutMs, signal);
      if (!outcome) {
        const ms = this.secondaryFirstEventTimeoutMs;
        this.log({ event: 'llm_secondary_timeout', provider: this.secondary.name, ms });
        throw new BackupTimeoutError(this.secondary.name, ms);
      }
      if (!outcome.ok) {
        if (primaryReason === 'rate_limited' && isRateLimit(outcome.error)) {
          throw new QuotaExhaustedError(`${this.primary.name} and ${this.secondary.name} are both rate limited`, {
            cause: outcome.error,
          });
        }
        throw outcome.error;
      }
      yield* this.relay(outcome, messages, tools, signal);
    } finally {
      signal.removeEventListener('abort', forwardAbort);
      attempt.controller.abort();
    }
  }
}
