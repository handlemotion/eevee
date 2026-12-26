import { CHAT_MOTION } from '@eevee/shared';

const EASE = `cubic-bezier(${CHAT_MOTION.ease.join(', ')})`;
/** More rows than this at once is the chat catching up, not messages arriving. */
const MAX_NEW_ROWS = 4;

/** Runs on the chat's shared curve, so everything started together stays together. */
export function animateChat(el: HTMLElement, frames: Keyframe[]): Animation | null {
  if (typeof el.animate !== 'function') return null;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return null;
  // No start time: animations made in one commit all start on the first frame painted after it, however long it took.
  return el.animate(frames, { duration: CHAT_MOTION.slideMs, easing: EASE });
}

interface Layout {
  scrollTop: number;
  listHeight: number;
  composerHeight: number;
}

/**
 * Slides the chat to its new resting place after rows were added or grew. The layout is already final;
 * the whole list only starts where it was and moves as one, so no row can drift from another.
 */
export class ChatSlide {
  private last: Layout | null = null;
  private seen = new WeakSet<Element>();
  private animation: Animation | null = null;

  /** Remember where things are after a scroll or a resize that already happened on screen. */
  settle(viewport: HTMLElement, list: HTMLElement | null, composerHeight = this.last?.composerHeight ?? 0): void {
    this.last = { scrollTop: viewport.scrollTop, listHeight: list?.offsetHeight ?? 0, composerHeight };
  }

  /** Rows changed while the reader is further up: nothing moves, and they are not new later. */
  skip(viewport: HTMLElement, list: HTMLElement | null, composerHeight: number): void {
    this.settle(viewport, list, composerHeight);
    for (const row of Array.from(list?.children ?? [])) this.seen.add(row);
  }

  /** Call before paint, with the chat already scrolled to its end. */
  play(viewport: HTMLElement, list: HTMLElement | null, composerHeight: number): void {
    const last = this.last;
    this.settle(viewport, list, composerHeight);
    if (!list) return;
    const rows = Array.from(list.children) as HTMLElement[];
    let firstNew = rows.length;
    while (firstNew > 0 && !this.seen.has(rows[firstNew - 1]!)) firstNew -= 1;
    // Older history loads in above; it must not move the chat.
    const known = firstNew > 0 && this.seen.has(rows[0]!);
    for (const row of rows) this.seen.add(row);
    const added = rows.slice(firstNew);
    if (!last || !known || added.length > MAX_NEW_ROWS) return;

    const running = this.animation?.playState === 'running';
    const bottom = (row: HTMLElement) => row.offsetTop + row.offsetHeight;
    // Rows far above can take their real height in the same pass; only what came in at the end counts.
    const grew = Math.min(
      list.offsetHeight - last.listHeight,
      added.length > 0 ? bottom(rows.at(-1)!) - bottom(rows[firstNew - 1]!) : Infinity,
    );
    if (grew === 0 && !running) return;
    const scrolled = viewport.scrollTop - last.scrollTop;
    // Sending from further up jumps to the end first; only the new part slides.
    const moved = Math.min(scrolled, Math.max(0, grew) + composerHeight - last.composerHeight);
    const offset = moved + (running ? new DOMMatrixReadOnly(getComputedStyle(list).transform).m42 : 0);
    if (Math.abs(offset) >= 1) {
      this.animation?.cancel();
      this.animation = animateChat(list, [{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }]);
    }
    // A chat too short to scroll stays where it is, so the new rows cover the distance themselves.
    const lift = grew - Math.max(0, moved);
    if (lift >= 1) {
      for (const row of added) {
        animateChat(row, [
          { transform: `translateY(${lift}px)`, opacity: 0 },
          { transform: 'translateY(0)', opacity: 1 },
        ]);
      }
    }
  }
}
