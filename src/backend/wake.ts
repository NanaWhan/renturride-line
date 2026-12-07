import type { Config } from '../config.js';

export const WAKE_INTERVAL_MS = 30_000;
export const WAKE_TIMEOUT_MS = 15_000;

type WakeLog = (entry: Record<string, unknown>) => void;

export interface WakerOptions {
  fetchImpl?: typeof fetch;
  log: WakeLog;
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
}

export class BackendWaker {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly log: WakeLog;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private last = Number.NEGATIVE_INFINITY;

  constructor(baseUrl: string, opts: WakerOptions) {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    this.url = new URL('health/ready', base).toString();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
    this.intervalMs = opts.intervalMs ?? WAKE_INTERVAL_MS;
    this.timeoutMs = opts.timeoutMs ?? WAKE_TIMEOUT_MS;
  }

  static fromConfig(cfg: Pick<Config, 'BACKEND_BASE_URL'>, log: WakeLog): BackendWaker {
    return new BackendWaker(cfg.BACKEND_BASE_URL, { log });
  }

  wake(reason: string): boolean {
    const started = this.now();
    if (started - this.last < this.intervalMs) return false;
    this.last = started;
    const failed = (err: unknown) => this.log({ event: 'backend_wake_failed', reason, error: err instanceof Error ? err.name : 'unknown' });
    try {
      this.fetchImpl(this.url, { signal: AbortSignal.timeout(this.timeoutMs) }).then((res) => {
        void res.body?.cancel().catch(() => undefined);
        this.log({ event: 'backend_wake', reason, status: res.status, ms: this.now() - started });
      }, failed);
    } catch (err) {
      failed(err);
    }
    return true;
  }
}
