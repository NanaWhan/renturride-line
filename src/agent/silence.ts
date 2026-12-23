import type { Playback } from './playback.js';

export interface SilenceLimits {
  askMs: number;
  endMs: number;
}

const LONGEST_SPEECH_MS = 15_000;
const TRANSCRIPT_WAIT_MS = 3000;
const ASK_SOON_MS = 3000;

export class SilenceWatch {
  private heardAt = Date.now();
  private asked = false;
  private soon = false;
  private speakingSince: number | undefined;
  private stoppedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly playback: Playback,
    private readonly limits: SilenceLimits,
  ) {}

  heard(): void {
    this.heardAt = Date.now();
    this.asked = false;
    this.soon = false;
  }

  askSoon(): void {
    this.soon = true;
  }

  callerSpeaking(on: boolean): void {
    if (on) this.speakingSince ??= Date.now();
    else {
      if (this.speakingSince !== undefined) this.stoppedAt = Date.now();
      this.speakingSince = undefined;
    }
  }

  check(): 'ask' | 'end' | undefined {
    const now = Date.now();
    if (this.speakingSince !== undefined && now < this.speakingSince + LONGEST_SPEECH_MS) return undefined;
    if (now < this.stoppedAt + TRANSCRIPT_WAIT_MS) return undefined;
    const quietMs = now - Math.max(this.heardAt, this.playback.quietSince());
    if (this.asked) return quietMs >= this.limits.endMs ? 'end' : undefined;
    if (quietMs < (this.soon ? ASK_SOON_MS : this.limits.askMs)) return undefined;
    this.asked = true;
    this.soon = false;
    this.heardAt = now;
    return 'ask';
  }
}
