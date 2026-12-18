/**
 * Tears the live session down when the conversation goes quiet.
 *
 * Duplex 1 has no sleep state and bills for every second connected, so an
 * abandoned session is a silent subscription to nothing. 20 to 30 seconds of
 * silence is the documented default.
 */
export interface IdleWatchdogOptions {
  timeoutMs: number;
  onSilence: () => void;
  /** RMS below this counts as silence. */
  silenceThreshold?: number;
}

export class IdleWatchdog {
  private timer: number | undefined;
  private lastSoundAt = Date.now();
  private readonly threshold: number;

  constructor(private readonly options: IdleWatchdogOptions) {
    this.threshold = options.silenceThreshold ?? 0.025;
  }

  start(): void {
    this.stop();
    this.lastSoundAt = Date.now();
    this.timer = window.setInterval(() => {
      if (Date.now() - this.lastSoundAt >= this.options.timeoutMs) {
        this.stop();
        this.options.onSilence();
      }
    }, 500);
  }

  /** Call on every audio frame. Anything above the floor resets the clock. */
  noteLevel(level: number): void {
    if (level > this.threshold) this.lastSoundAt = Date.now();
  }

  /** Call when the assistant speaks or emits transcript/status activity. */
  noteActivity(): void {
    this.lastSoundAt = Date.now();
  }

  stop(): void {
    if (this.timer !== undefined) {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get idleMs(): number {
    return Date.now() - this.lastSoundAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.options.timeoutMs - this.idleMs);
  }
}
