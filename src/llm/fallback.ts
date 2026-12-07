import { httpStatusOf, QuotaExhaustedError, type ChatMessage, type LlmProvider, type ProviderName, type StreamEvent, type ToolSpec } from './types.js';

export type FallbackReason = 'rate_limited' | 'server_error' | 'timeout' | 'network';

export interface FallbackOptions {
  firstEventTimeoutMs?: number;
  log?: (entry: Record<string, unknown>) => void;
}

class FirstEventTimeoutError extends Error {
  constructor(ms: number) {
    super(`No first event within ${ms} ms`);
    this.name = 'FirstEventTimeoutError';
  }
}

export function fallbackReason(error: unknown): FallbackReason | null {
  if (error instanceof FirstEventTimeoutError) return 'timeout';
  const status = httpStatusOf(error);
  if (status === 429) return 'rate_limited';
  if (status !== undefined) return status >= 500 ? 'server_error' : null;
  if (error instanceof Error && error.name === 'AbortError') return null;
  return 'network';
}

export class FallbackProvider implements LlmProvider {
  readonly name: ProviderName;
  private readonly firstEventTimeoutMs: number;
  private readonly log: (entry: Record<string, unknown>) => void;

  constructor(
    private readonly primary: LlmProvider,
    private readonly secondary: LlmProvider,
    options: FallbackOptions = {},
  ) {
    this.name = primary.name;
    this.firstEventTimeoutMs = options.firstEventTimeoutMs ?? 4000;
    this.log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  }

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', forwardAbort, { once: true });

    try {
      const iterator = this.primary.stream(messages, tools, controller.signal)[Symbol.asyncIterator]();
      let first: IteratorResult<StreamEvent>;
      try {
        first = await this.firstEvent(iterator, controller);
      } catch (error) {
        signal.throwIfAborted();
        const reason = fallbackReason(error);
        if (reason === null) throw error;
        this.log({ event: 'llm_fallback', from: this.primary.name, to: this.secondary.name, reason });
        yield { type: 'switched', to: this.secondary.name };
        yield* this.fromSecondary(messages, tools, signal, reason);
        return;
      }

      if (first.done) return;
      yield first.value;
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  private async firstEvent(
    iterator: AsyncIterator<StreamEvent>,
    controller: AbortController,
  ): Promise<IteratorResult<StreamEvent>> {
    const next = iterator.next();
    next.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new FirstEventTimeoutError(this.firstEventTimeoutMs));
      }, this.firstEventTimeoutMs);
    });
    try {
      return await Promise.race([next, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async *fromSecondary(
    messages: ChatMessage[],
    tools: ToolSpec[],
    signal: AbortSignal,
    primaryReason: FallbackReason,
  ): AsyncIterable<StreamEvent> {
    try {
      yield* this.secondary.stream(messages, tools, signal);
    } catch (error) {
      if (primaryReason === 'rate_limited' && httpStatusOf(error) === 429) {
        throw new QuotaExhaustedError(`${this.primary.name} and ${this.secondary.name} are both rate limited`, { cause: error });
      }
      throw error;
    }
  }
}
