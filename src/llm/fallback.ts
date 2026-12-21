import {
  httpStatusOf,
  QuotaExhaustedError,
  type ChatMessage,
  type LlmProvider,
  type ProviderName,
  type StreamEvent,
  type ToolSpec,
} from './types.js';

export type FallbackReason = 'rate_limited' | 'server_error' | 'timeout' | 'network' | 'bad_tool_call' | 'bad_output';

export interface FallbackOptions {
  firstEventTimeoutMs?: number;
  secondaryFirstEventTimeoutMs?: number;
  pauseAfterFailures?: number;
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

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (NETWORK_ERROR_NAMES.has(error.name)) return true;
  const code = errorCodeOf(error);
  if (code !== undefined && NETWORK_ERROR_CODES.test(code)) return true;
  if (error instanceof TypeError && /fetch failed|terminated|network/i.test(error.message)) return true;
  return error.cause !== undefined && error.cause !== error && isNetworkError(error.cause);
}

const CUT_OFF_NOTE =
  'Your last reply was cut off after the words above. Continue it from where it stopped, without repeating what you already said.';
const MID_STREAM_REASONS = new Set<FallbackReason>(['rate_limited', 'server_error', 'network']);
const STRUGGLING_REASONS = new Set<FallbackReason>(['timeout', 'rate_limited', 'server_error', 'network']);

function statusInMessage(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const match = /"code"\s*:\s*(\d{3})/.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

export function fallbackReason(error: unknown): FallbackReason | null {
  if (error instanceof FirstEventTimeoutError) return 'timeout';
  const status = httpStatusOf(error) ?? statusInMessage(error);
  if (status === 429) return 'rate_limited';
  if (status === 400 && errorCodeOf(error) === 'tool_use_failed') return 'bad_tool_call';
  if (status !== undefined) return status >= 500 ? 'server_error' : null;
  if (error instanceof Error && error.name === 'AbortError') return null;
  return isNetworkError(error) ? 'network' : 'bad_output';
}

export class FallbackProvider implements LlmProvider {
  readonly name: ProviderName;
  private readonly firstEventTimeoutMs: number;
  private readonly secondaryFirstEventTimeoutMs: number;
  private readonly pauseAfterFailures: number;
  private readonly pauseMs: number;
  private readonly now: () => number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private failuresInARow = 0;
  private pausedUntil = 0;

  constructor(
    private readonly primary: LlmProvider,
    private readonly secondary: LlmProvider,
    options: FallbackOptions = {},
  ) {
    this.name = primary.name;
    this.firstEventTimeoutMs = options.firstEventTimeoutMs ?? 4000;
    this.secondaryFirstEventTimeoutMs = options.secondaryFirstEventTimeoutMs ?? 8000;
    this.pauseAfterFailures = options.pauseAfterFailures ?? 2;
    this.pauseMs = options.pauseMs ?? 300_000;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  }

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    signal.throwIfAborted();
    if (this.now() < this.pausedUntil) {
      yield* this.whilePaused(messages, tools, signal);
      return;
    }
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', forwardAbort, { once: true });

    try {
      const iterator = this.primary.stream(messages, tools, controller.signal)[Symbol.asyncIterator]();
      let first: IteratorResult<StreamEvent>;
      try {
        first = await this.firstEvent(iterator, controller, this.firstEventTimeoutMs);
      } catch (error) {
        signal.throwIfAborted();
        const reason = fallbackReason(error);
        if (reason === null) throw error;
        this.log({ event: 'llm_fallback', from: this.primary.name, to: this.secondary.name, reason });
        this.notePrimaryFailure(reason);
        yield { type: 'switched', to: this.secondary.name };
        yield* this.fromSecondary(messages, tools, signal, reason);
        return;
      }

      this.failuresInARow = 0;
      if (first.done) return;
      let said = '';
      let event: StreamEvent = first.value;
      for (;;) {
        if (event.type === 'text') said += event.delta;
        yield event;
        let next: IteratorResult<StreamEvent>;
        try {
          next = await iterator.next();
        } catch (error) {
          signal.throwIfAborted();
          const reason = fallbackReason(error);
          if (reason === null || !MID_STREAM_REASONS.has(reason)) throw error;
          this.log({ event: 'llm_fallback', from: this.primary.name, to: this.secondary.name, reason, midStream: true });
          yield { type: 'switched', to: this.secondary.name };
          const resumed: ChatMessage[] =
            said === '' ? messages : [...messages, { role: 'assistant', content: said }, { role: 'user', content: CUT_OFF_NOTE }];
          yield* this.fromSecondary(resumed, tools, signal, reason);
          return;
        }
        if (next.done) return;
        event = next.value;
      }
    } finally {
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  private async *whilePaused(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    yield { type: 'switched', to: this.secondary.name };
    let started = false;
    try {
      for await (const event of this.fromSecondary(messages, tools, signal, 'timeout')) {
        started = true;
        yield event;
      }
      return;
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof BackupTimeoutError ? 'timeout' : fallbackReason(error);
      if (started || reason === null || !STRUGGLING_REASONS.has(reason)) throw error;
      this.log({ event: 'llm_fallback', from: this.secondary.name, to: this.primary.name, reason, paused: true });
    }
    this.pausedUntil = 0;
    yield { type: 'switched', to: this.primary.name };
    yield* this.primary.stream(messages, tools, signal);
  }

  private notePrimaryFailure(reason: FallbackReason): void {
    if (!STRUGGLING_REASONS.has(reason)) return;
    this.failuresInARow++;
    if (this.failuresInARow < this.pauseAfterFailures) return;
    this.failuresInARow = 0;
    this.pausedUntil = this.now() + this.pauseMs;
    this.log({ event: 'llm_primary_paused', provider: this.primary.name, ms: this.pauseMs, reason });
  }

  private async firstEvent(
    iterator: AsyncIterator<StreamEvent>,
    controller: AbortController,
    ms: number,
  ): Promise<IteratorResult<StreamEvent>> {
    const next = iterator.next();
    next.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new FirstEventTimeoutError(ms));
        controller.abort();
      }, ms);
      onAbort = () => reject(controller.signal.reason as Error);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([next, timeout]);
    } finally {
      clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    }
  }

  private async *fromSecondary(
    messages: ChatMessage[],
    tools: ToolSpec[],
    signal: AbortSignal,
    primaryReason: FallbackReason,
  ): AsyncIterable<StreamEvent> {
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', forwardAbort, { once: true });

    try {
      const iterator = this.secondary.stream(messages, tools, controller.signal)[Symbol.asyncIterator]();
      let first: IteratorResult<StreamEvent>;
      try {
        first = await this.firstEvent(iterator, controller, this.secondaryFirstEventTimeoutMs);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof FirstEventTimeoutError)) throw error;
        const ms = this.secondaryFirstEventTimeoutMs;
        this.log({ event: 'llm_secondary_timeout', provider: this.secondary.name, ms });
        throw new BackupTimeoutError(this.secondary.name, ms);
      }

      if (first.done) return;
      yield first.value;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } catch (error) {
      if (primaryReason === 'rate_limited' && httpStatusOf(error) === 429) {
        throw new QuotaExhaustedError(`${this.primary.name} and ${this.secondary.name} are both rate limited`, { cause: error });
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', forwardAbort);
    }
  }
}
