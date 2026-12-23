import { IconArrowCornerUpLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowCornerUpLeft';
import { IconSquareBehindSquare2 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconSquareBehindSquare2';
import { formatSessionDivider } from '@eevee/shared';
import { useEffect, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type TouchEvent } from 'react';
import { createPortal } from 'react-dom';

const HOLD_MS = 420;
/** A finger that moves this far is scrolling, not holding. */
const MOVE_TOLERANCE = 10;
const MENU_WIDTH = 220;
const MENU_HEIGHT = 124;
const GAP = 8;
const EDGE = 12;
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

/** Handlers for a bubble that opens its menu when held. Touch only: a mouse shows the time on hover. */
export function useHold(onHold: ((bubble: HTMLElement) => void) | undefined): HTMLAttributes<HTMLElement> {
  const timer = useRef<number | undefined>(undefined);
  const start = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!onHold) return {};

  const cancel = () => window.clearTimeout(timer.current);
  return {
    onTouchStart: (e) => {
      cancel();
      held.current = false;
      const touch = e.touches[0];
      if (!touch || e.touches.length > 1) return;
      start.current = { x: touch.clientX, y: touch.clientY };
      const bubble = e.currentTarget;
      timer.current = window.setTimeout(() => {
        held.current = true;
        navigator.vibrate?.(10);
        onHold(bubble);
      }, HOLD_MS);
    },
    onTouchMove: (e) => {
      const touch = e.touches[0];
      if (touch && Math.hypot(touch.clientX - start.current.x, touch.clientY - start.current.y) > MOVE_TOLERANCE) cancel();
    },
    onTouchEnd: (e: TouchEvent) => {
      cancel();
      // Otherwise lifting the finger also taps: it would follow a link, or close the menu.
      if (held.current) e.preventDefault();
    },
    onTouchCancel: cancel,
    // The browser's own long-press menu, on Android.
    onContextMenu: (e) => {
      if (window.matchMedia('(hover: none)').matches) e.preventDefault();
    },
  };
}

export interface HeldMessage {
  bubble: HTMLElement;
  side: 'left' | 'right';
  at: number;
}

/** The held bubble lifted over the dimmed chat, with when it was sent and what can be done with it. */
export function MessageMenu({
  held,
  onReply,
  onCopy,
  onClose,
}: {
  held: HeldMessage;
  onReply: () => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  const { bubble, side, at } = held;
  const layer = useRef<HTMLDivElement | null>(null);
  const lifted = useRef<HTMLDivElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const slot = lifted.current;
    if (!slot || !menu.current || !layer.current) return;
    const rect = bubble.getBoundingClientRect();
    // The visual viewport leaves out an open keyboard.
    const view = window.visualViewport;
    const top = (view?.offsetTop ?? 0) + EDGE;
    const bottom = (view?.offsetTop ?? 0) + (view?.height ?? window.innerHeight) - EDGE;
    // A message too long to fit is cut at the bottom, so the menu always shows.
    const height = Math.min(rect.height, bottom - top - GAP - MENU_HEIGHT);
    const y = Math.max(top, Math.min(rect.top, bottom - MENU_HEIGHT - GAP - height));

    slot.replaceChildren(bubble.cloneNode(true));
    Object.assign(slot.style, { top: `${y}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${height}px` });
    const x = side === 'left' ? rect.left : rect.right - MENU_WIDTH;
    menu.current.style.top = `${y + height + GAP}px`;
    menu.current.style.left = `${Math.max(EDGE, Math.min(x, window.innerWidth - MENU_WIDTH - EDGE))}px`;

    bubble.style.visibility = 'hidden';
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const timing = { duration: 220, easing: EASE_OUT };
      slot.animate([{ transform: `translateY(${rect.top - y}px)` }, { transform: 'none' }], timing);
      menu.current.animate([{ opacity: 0, transform: 'scale(0.9)' }, { opacity: 1, transform: 'none' }], timing);
    }
    layer.current.animate([{ backgroundColor: 'rgba(0,0,0,0)' }, {}], { duration: 180, easing: 'ease-out' });
    return () => {
      bubble.style.visibility = '';
    };
  }, [bubble, side]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div ref={layer} onClick={onClose} className="fixed inset-0 z-50 touch-none bg-black/45 select-none">
      <div ref={lifted} aria-hidden="true" className="pointer-events-none absolute overflow-hidden rounded-[24px]" />
      <div
        ref={menu}
        role="menu"
        aria-label="Message"
        style={{ width: MENU_WIDTH, height: MENU_HEIGHT, transformOrigin: side === 'left' ? 'top left' : 'top right' }}
        className="absolute overflow-hidden rounded-[16px] bg-[var(--surface-elevated)] text-[var(--text)] shadow-[0_6px_24px_rgba(0,0,0,0.2)]"
      >
        <div className="flex h-9 items-center px-4 text-[12.5px] text-[var(--muted)]">{formatSessionDivider(at)}</div>
        <MenuItem label="Reply" icon={<IconArrowCornerUpLeft size={18} aria-hidden="true" />} onClick={onReply} />
        <MenuItem label="Copy" icon={<IconSquareBehindSquare2 size={18} aria-hidden="true" />} onClick={onCopy} />
      </div>
    </div>,
    document.body,
  );
}

function MenuItem({ label, icon, onClick }: { label: string; icon: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex h-11 w-full cursor-pointer items-center justify-between border-0 border-t border-solid border-[var(--row-divider)] bg-transparent px-4 text-[16px] text-[var(--text)] active:bg-[var(--row-hover)]"
    >
      {label}
      {icon}
    </button>
  );
}
