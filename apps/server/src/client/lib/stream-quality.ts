/** JPEG quality steps, sharpest first. The machine resends still areas sharp, so only motion looks softer. */
const LEVELS = [6, 3, 1] as const;
export const QUALITY_WINDOW_MS = 500;
/** Below this many bytes a frame, the picture is not what holds the stream back. */
const HEAVY_FRAME_BYTES = 20_000;
/** Heavy motion under this rate looks choppy. */
const CHOPPY_FPS = 15;
/** This many choppy windows in a row, so one page load does not count. */
const CHOPPY_WINDOWS = 2;
/** Smooth moving windows before trying a sharper step, doubled each time that step turns out too heavy. */
const RAISE_AFTER = 16;
const RAISE_AFTER_MAX = 128;

/** Picks the live screen's quality from what arrives: sharp by default, lighter while heavy motion falls behind. */
export class StreamQuality {
  private step = 0;
  private choppy = 0;
  private smooth = 0;
  private raiseAfter = RAISE_AFTER;
  private raised = false;

  get level(): number {
    return LEVELS[this.step]!;
  }

  /** Takes one window's frames and bytes, and returns the quality to use next. */
  next(frames: number, bytes: number): number {
    // Still, or a single picture: says nothing about the connection.
    if (frames < 2) {
      this.choppy = 0;
      return this.level;
    }
    const fps = (frames * 1000) / QUALITY_WINDOW_MS;
    if (fps < CHOPPY_FPS) {
      this.smooth = 0;
      this.choppy = bytes / frames >= HEAVY_FRAME_BYTES ? this.choppy + 1 : 0;
      if (this.choppy >= CHOPPY_WINDOWS && this.step < LEVELS.length - 1) {
        if (this.raised) this.raiseAfter = Math.min(RAISE_AFTER_MAX, this.raiseAfter * 2);
        this.raised = false;
        this.choppy = 0;
        this.step += 1;
      }
      return this.level;
    }
    this.choppy = 0;
    this.smooth += 1;
    if (this.step > 0 && this.smooth >= this.raiseAfter) {
      this.step -= 1;
      this.smooth = 0;
      this.raised = true;
    }
    return this.level;
  }
}
