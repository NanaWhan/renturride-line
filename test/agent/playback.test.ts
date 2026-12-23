import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Playback } from '../../src/agent/playback.js';

const LINE = 'Let me check with the owner. Stay on the line, it takes about a minute.';

describe('Playback', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function waitOn(playback: Playback, signal = new AbortController().signal) {
    const state = { done: false };
    void playback.finished(signal).then(() => (state.done = true));
    return state;
  }

  it('isFinishedAtOnceWhenNothingWasSaid', async () => {
    const wait = waitOn(new Playback());
    await vi.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });

  it('waitsForTheEstimatedLengthWhenTwilioReportsNothing', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(4000);
    expect(wait.done).toBe(false);
    await vi.advanceTimersByTimeAsync(2500);
    expect(wait.done).toBe(true);
  });

  it('waitsOutAPauseBetweenSentencesEvenAfterTheEstimatedEnd', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    await vi.advanceTimersByTimeAsync(300);
    playback.agentSpeaking(true);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(5000);
    playback.agentSpeaking(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(wait.done).toBe(false);
    playback.agentSpeaking(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(wait.done).toBe(false);
    playback.agentSpeaking(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(wait.done).toBe(true);
  });

  it('addsUpLinesThatQueueBehindEachOther', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    playback.sent(LINE);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(8000);
    expect(wait.done).toBe(false);
    await vi.advanceTimersByTimeAsync(3500);
    expect(wait.done).toBe(true);
  });

  it('keepsWaitingWhileTwilioSaysTheAssistantIsSpeaking', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    playback.agentSpeaking(true);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(7500);
    expect(wait.done).toBe(false);
    playback.agentSpeaking(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(wait.done).toBe(true);
  });

  it('finishesEarlyWhenTwilioSaysTheAssistantStopped', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    playback.agentSpeaking(true);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(3200);
    playback.agentSpeaking(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(wait.done).toBe(true);
  });

  it('ignoresAShortGapBetweenTwoSentences', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    playback.agentSpeaking(true);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(3500);
    playback.agentSpeaking(false);
    await vi.advanceTimersByTimeAsync(300);
    playback.agentSpeaking(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(wait.done).toBe(false);
  });

  it('doesNotTrustAStopFromBeforeTheLatestLine', async () => {
    const playback = new Playback();
    playback.agentSpeaking(true);
    playback.agentSpeaking(false);
    await vi.advanceTimersByTimeAsync(2000);
    playback.sent(LINE);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(3800);
    expect(wait.done).toBe(false);
  });

  it('givesUpWhenTheStopNeverArrives', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    playback.agentSpeaking(true);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(wait.done).toBe(true);
  });

  it('finishesWhenTheCallerCutsTheSpeechShort', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    playback.agentSpeaking(true);
    const wait = waitOn(playback);
    playback.cutShort();
    await vi.advanceTimersByTimeAsync(700);
    expect(wait.done).toBe(true);
  });

  it('neverHoldsThingsUpForMoreThanTwentySeconds', async () => {
    const playback = new Playback();
    for (let i = 0; i < 10; i++) playback.sent(LINE);
    const wait = waitOn(playback);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(wait.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1200);
    expect(wait.done).toBe(true);
  });

  it('finishesWhenTheCallEnds', async () => {
    const playback = new Playback();
    playback.sent(LINE);
    const call = new AbortController();
    const wait = waitOn(playback, call.signal);
    call.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(wait.done).toBe(true);
  });
});
