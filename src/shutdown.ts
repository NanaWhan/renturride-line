export const SHUTDOWN_TIMEOUT_MS = 10_000;

export interface Closable {
  close(): Promise<unknown>;
}

export function createShutdownHandler(
  app: Closable,
  exit: (code: number) => void,
  log: (entry: Record<string, unknown>) => void,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
): (signal: string) => void {
  let started = false;
  return (signal) => {
    if (started) {
      log({ event: 'shutdown_forced', signal });
      exit(1);
      return;
    }
    started = true;
    log({ event: 'shutdown_started', signal });
    const timer = setTimeout(() => {
      log({ event: 'shutdown_timeout', ms: timeoutMs });
      exit(0);
    }, timeoutMs);
    app.close().then(
      () => {
        clearTimeout(timer);
        exit(0);
      },
      (error: unknown) => {
        clearTimeout(timer);
        log({ event: 'shutdown_failed', message: error instanceof Error ? error.message : String(error) });
        exit(1);
      },
    );
  };
}
