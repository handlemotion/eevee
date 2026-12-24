import { clearCache, measureNaturalWidth, prepare } from '@chenglou/pretext';
import { useLayoutEffect, useRef, useState } from 'react';

/** Splits by what a person sees as one character, so an emoji is never cut in half. */
function graphemes(text: string): string[] {
  return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
}

function fitMiddle(text: string, font: string, width: number): string {
  const fits = (candidate: string) => measureNaturalWidth(prepare(candidate, font)) <= width;
  if (fits(text)) return text;
  const parts = graphemes(text);
  const cut = (keep: number) =>
    `${parts.slice(0, Math.ceil(keep / 2)).join('').trimEnd()}…${parts.slice(parts.length - Math.floor(keep / 2)).join('').trimStart()}`;
  let low = 0;
  let high = parts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(cut(mid))) low = mid;
    else high = mid - 1;
  }
  return cut(low);
}

/** One line that loses its middle, not its end: "Water payment…BBVA portal". Measured without touching layout. */
export function MiddleTruncate({ text, className = '' }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(text);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    const fit = () => {
      const width = el.clientWidth;
      if (!live || width === 0) return;
      const { fontWeight, fontSize, fontFamily } = getComputedStyle(el);
      setShown(fitMiddle(text, `${fontWeight} ${fontSize} ${fontFamily}`, width - 1));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    // Widths measured before the web font arrives belong to the fallback font.
    if (document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        clearCache();
        fit();
      });
    }
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [text]);

  return (
    <span ref={ref} className={`block w-full overflow-hidden whitespace-nowrap ${className}`}>
      {shown}
    </span>
  );
}
