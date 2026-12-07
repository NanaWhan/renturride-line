import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShutdownHandler, SHUTDOWN_TIMEOUT_MS } from '../src/shutdown.js';

afterEach(() => vi.useRealTimers());

function setup(close: () => Promise<unknown>) {
  const exits: number[] = [];
  const logs: Record<string, unknown>[] = [];
  const app = { close: vi.fn(close) };
  const shutdown = createShutdownHandler(
    app,
    (code) => void exits.push(code),
    (entry) => void logs.push(entry),
  );
  return { app, exits, logs, shutdown };
}

describe('createShutdownHandler', () => {
  it('oneSignalClosesTheAppAndExitsZero', async () => {
    const t = setup(() => Promise.resolve());
    t.shutdown('SIGTERM');
    expect(t.app.close).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(t.exits).toEqual([0]));
    expect(t.logs).toEqual([{ event: 'shutdown_started', signal: 'SIGTERM' }]);
  });

  it('exitsAfterTenSecondsWhenCloseHangs', async () => {
    vi.useFakeTimers();
    const t = setup(() => new Promise(() => undefined));
    t.shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
    expect(t.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.exits).toEqual([0]);
    expect(SHUTDOWN_TIMEOUT_MS).toBe(10_000);
    expect(t.logs).toContainEqual({ event: 'shutdown_timeout', ms: 10_000 });
  });

  it('aSecondSignalExitsAtOnce', () => {
    const t = setup(() => new Promise(() => undefined));
    t.shutdown('SIGTERM');
    expect(t.exits).toEqual([]);
    t.shutdown('SIGINT');
    expect(t.exits).toEqual([1]);
    expect(t.app.close).toHaveBeenCalledTimes(1);
  });

  it('exitsOneWhenCloseFails', async () => {
    const t = setup(() => Promise.reject(new Error('close blew up')));
    t.shutdown('SIGTERM');
    await vi.waitFor(() => expect(t.exits).toEqual([1]));
    expect(t.logs).toContainEqual({ event: 'shutdown_failed', message: 'close blew up' });
  });
});
