const MS_PER_CHARACTER = 68;
const SETTLE_MS = 800;
const ESTIMATE_MARGIN_MS = 500;
const LONGEST_OVERRUN_MS = 6000;
const LONGEST_WAIT_MS = 20_000;
const EARLIEST_SHARE = 0.6;
const CHECK_EVERY_MS = 100;
const LONGEST_UNSEEN_MS = 30_000;

export class Playback {
  private startedAt = 0;
  private endsAt = 0;
  private lastSentAt = 0;
  private speaking: boolean | undefined;
  private stoppedAt = 0;
  private speakingSince = 0;

  sent(text: string): void {
    if (text.trim() === '') return;
    const now = Date.now();
    if (now >= this.endsAt) this.startedAt = now;
    this.endsAt = Math.max(this.endsAt, now) + text.length * MS_PER_CHARACTER;
    this.lastSentAt = now;
  }

  agentSpeaking(on: boolean): void {
    if (this.speaking && !on) this.stoppedAt = Date.now();
    if (!this.speaking && on) this.speakingSince = Date.now();
    this.speaking = on;
  }

  isSpeaking(): boolean {
    return this.speaking === true;
  }

  cutShort(): void {
    this.endsAt = Math.min(this.endsAt, Date.now());
    if (this.speaking) this.agentSpeaking(false);
  }

  quietSince(): number {
    if (this.speaking) return Math.max(this.endsAt + LONGEST_OVERRUN_MS, this.speakingSince + LONGEST_UNSEEN_MS);
    return this.stoppedAt > this.lastSentAt ? this.stoppedAt : this.endsAt;
  }

  finished(signal: AbortSignal): Promise<void> {
    if (this.isQuiet() || signal.aborted) return Promise.resolve();
    const giveUpAt = Date.now() + LONGEST_WAIT_MS;
    return new Promise((resolve) => {
      const finish = () => {
        clearInterval(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setInterval(() => {
        if (this.isQuiet() || Date.now() >= giveUpAt) finish();
      }, CHECK_EVERY_MS);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  isQuiet(settleMs = SETTLE_MS): boolean {
    if (this.lastSentAt === 0) return true;
    const now = Date.now();
    if (this.speaking) return now >= this.endsAt + LONGEST_OVERRUN_MS;
    const stopSeen = this.stoppedAt > this.lastSentAt;
    if (stopSeen && now < this.stoppedAt + settleMs) return false;
    if (now >= this.endsAt + ESTIMATE_MARGIN_MS) return true;
    return stopSeen && now >= this.startedAt + (this.endsAt - this.startedAt) * EARLIEST_SHARE;
  }
}
