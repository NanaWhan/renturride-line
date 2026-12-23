import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Playback } from '../../src/agent/playback.js';
import { SilenceWatch } from '../../src/agent/silence.js';

const LIMITS = { askMs: 30_000, endMs: 30_000 };

describe('SilenceWatch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function start() {
    const playback = new Playback();
    return { playback, watch: new SilenceWatch(playback, LIMITS) };
  }

  it('asksOnceThenEnds', () => {
    const { watch } = start();
    vi.advanceTimersByTime(29_999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('ask');
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(29_999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('end');
  });

  it('startsCountingOnlyWhenTheAssistantStopsTalking', () => {
    const { playback, watch } = start();
    playback.sent('Two cars are free for those dates.');
    playback.agentSpeaking(true);
    vi.advanceTimersByTime(8000);
    playback.agentSpeaking(false);
    vi.advanceTimersByTime(29_999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('ask');
  });

  it('usesTheEstimateWhenTwilioNeverSaysTheSpeechEnded', () => {
    const { playback, watch } = start();
    playback.agentSpeaking(true);
    vi.advanceTimersByTime(59_999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('ask');
  });

  it('startsOverWhenTheCallerAnswers', () => {
    const { watch } = start();
    vi.advanceTimersByTime(30_000);
    expect(watch.check()).toBe('ask');
    vi.advanceTimersByTime(20_000);
    watch.heard();
    vi.advanceTimersByTime(29_999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('ask');
  });

  it('waitsForACallerWhoIsInTheMiddleOfASentence', () => {
    const { watch } = start();
    vi.advanceTimersByTime(29_000);
    watch.callerSpeaking(true);
    vi.advanceTimersByTime(5000);
    expect(watch.check()).toBeUndefined();
    watch.callerSpeaking(false);
    vi.advanceTimersByTime(2999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('ask');
  });

  it('doesNotLetEndlessNoiseKeepTheCallOpen', () => {
    const { watch } = start();
    vi.advanceTimersByTime(29_000);
    watch.callerSpeaking(true);
    vi.advanceTimersByTime(14_999);
    expect(watch.check()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(watch.check()).toBe('ask');
  });
});
