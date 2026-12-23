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
  /**
   * Hard cap (ms) without semantic conversation activity (`noteActivity` /
   * transcripts / model speech / tool calls), even if raw mic levels stay above
   * `silenceThreshold` due to room noise, music, or TV.
   * Defaults to `Math.max(timeoutMs * 2, 45_000)`.
   */
  maxNoActivityMs?: number;
  /**
   * Normalized visualizer level (0..1) below which audio counts as silence.
   * Default 0.045 ignores steady room/fan noise while still detecting speech.
   */
  silenceThreshold?: number;
  /** Polling interval in ms (defaults to 500ms). */
  pollIntervalMs?: number;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
}

export class IdleWatchdog {
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastSoundAt: number;
  private lastActivityAt: number;
  private busyCount = 0;
  private timeoutMs: number;
  private readonly explicitMaxNoActivityMs: number | undefined;
  private readonly threshold: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: IdleWatchdogOptions) {
    this.timeoutMs = options.timeoutMs;
    this.explicitMaxNoActivityMs = options.maxNoActivityMs;
    this.threshold = options.silenceThreshold ?? 0.045;
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 500);
    this.now = options.now ?? (() => Date.now());
    const startNow = this.now();
    this.lastSoundAt = startNow;
    this.lastActivityAt = startNow;
  }

  private get effectiveMaxNoActivityMs(): number {
    return this.explicitMaxNoActivityMs ?? Math.max(this.timeoutMs * 2, 45_000);
  }

  start(): void {
    this.stop();
    const now = this.now();
    this.lastSoundAt = now;
    this.lastActivityAt = now;
    this.timer = globalThis.setInterval(() => {
      if (this.busyCount > 0) return;
      const current = this.now();
      const soundIdle = current - this.lastSoundAt >= this.timeoutMs;
      const activityIdle = current - this.lastActivityAt >= this.effectiveMaxNoActivityMs;
      if (soundIdle || activityIdle) {
        this.stop();
        this.options.onSilence();
      }
    }, this.pollIntervalMs);
  }

  /** Update the silence timeout dynamically (e.g. if user changes Settings mid-call). */
  setTimeoutMs(timeoutMs: number): void {
    this.timeoutMs = timeoutMs;
  }

  /**
   * Suspend silence expiration while Eevee is actively doing work (e.g. running
   * a tool call). Ref-counted so concurrent tool calls don't prematurely resume
   * the countdown.
   */
  beginBusy(): void {
    this.busyCount += 1;
    const now = this.now();
    this.lastSoundAt = now;
    this.lastActivityAt = now;
  }

  /** Resume silence tracking when a unit of work finishes, giving a fresh window. */
  endBusy(): void {
    if (this.busyCount > 0) {
      this.busyCount -= 1;
    }
    const now = this.now();
    this.lastSoundAt = now;
    this.lastActivityAt = now;
  }

  get isBusy(): boolean {
    return this.busyCount > 0;
  }

  /** Call on every audio frame. Anything above the noise floor resets the sound clock (not the semantic activity cap). */
  noteLevel(level: number): void {
    if (level > this.threshold) this.lastSoundAt = this.now();
  }

  /** Call when the assistant speaks or emits transcript/status activity. */
  noteActivity(): void {
    const now = this.now();
    this.lastSoundAt = now;
    this.lastActivityAt = now;
  }

  stop(): void {
    this.busyCount = 0;
    if (this.timer !== undefined) {
      globalThis.clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get idleMs(): number {
    if (this.busyCount > 0) return 0;
    return this.now() - this.lastSoundAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.timeoutMs - this.idleMs);
  }
}
