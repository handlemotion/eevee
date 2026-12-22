import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';

const MORPH_MS = 280;
const MORPH_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * A chat bubble that animates its size when `morphKey` changes, e.g. from the small
 * typing-dots bubble to the first words of the reply. The content is pinned to its final
 * width during the morph so text never reflows while the bubble grows around it.
 */
export function MorphBubble({
  morphKey,
  className = '',
  children,
  ...rest
}: { morphKey: string; className?: string; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const lastSize = useRef<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;
    const next = outer.getBoundingClientRect();
    const prev = lastSize.current;
    lastSize.current = { width: next.width, height: next.height };
    if (!prev || typeof outer.animate !== 'function') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    if (Math.abs(prev.width - next.width) < 1 && Math.abs(prev.height - next.height) < 1) return;

    inner.style.width = `${inner.getBoundingClientRect().width}px`;
    const animation = outer.animate(
      [
        { width: `${prev.width}px`, height: `${prev.height}px` },
        { width: `${next.width}px`, height: `${next.height}px` },
      ],
      { duration: MORPH_MS, easing: MORPH_EASE },
    );
    const release = () => {
      inner.style.width = '';
    };
    animation.onfinish = release;
    animation.oncancel = release;
    return () => animation.cancel();
  }, [morphKey]);

  return (
    <div ref={outerRef} className={`overflow-hidden ${className}`} {...rest}>
      <div ref={innerRef}>{children}</div>
    </div>
  );
}
