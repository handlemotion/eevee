import { IconArrowCornerUpLeft } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowCornerUpLeft';
import { IconSquareBehindSquare2 } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconSquareBehindSquare2';
import { formatSessionDivider, MESSAGE_MENU, menuPosition } from '@eevee/shared';
import { useCallback, useEffect, useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type TouchEvent } from 'react';
import { createPortal } from 'react-dom';

const HOLD_MS = 420;
/** A finger that moves this far is scrolling, not holding. */
const MOVE_TOLERANCE = 10;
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

/** The held bubble lifted over the blurred chat, with when it was sent and what can be done with it. */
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
  const layout = useRef({ deltaY: 0, scale: 1 });
  const closing = useRef(false);

  const dismiss = useCallback(
    (after?: () => void) => {
      if (closing.current) return;
      closing.current = true;
      const finish = () => {
        if (after) after();
        else onClose();
      };
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !lifted.current || !menu.current || !layer.current) {
        finish();
        return;
      }
      const timing = { duration: 180, easing: EASE_OUT, fill: 'forwards' as const };
      const { deltaY, scale } = layout.current;
      const anim = lifted.current.animate(
        [{ transform: `scale(${scale})` }, { transform: `translateY(${deltaY}px) scale(1)` }],
        timing,
      );
      menu.current.animate(
        [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: 'translateY(-6px) scale(0.9)' },
        ],
        timing,
      );
      layer.current.animate([{}, { backgroundColor: 'rgba(0,0,0,0)', backdropFilter: 'blur(0px)' }], timing);
      anim.onfinish = finish;
    },
    [onClose],
  );

  useLayoutEffect(() => {
    const slot = lifted.current;
    if (!slot || !menu.current || !layer.current) return;
    const rect = bubble.getBoundingClientRect();
    // The visual viewport leaves out an open keyboard.
    const view = window.visualViewport;
    const top = (view?.offsetTop ?? 0) + EDGE;
    const bottom = (view?.offsetTop ?? 0) + (view?.height ?? window.innerHeight) - EDGE;
    const { y, height, scale } = menuPosition({
      y: rect.top,
      height: rect.height,
      menuHeight: MESSAGE_MENU.height,
      top,
      bottom,
    });
    const deltaY = rect.top - y;
    layout.current = { deltaY, scale };

    slot.replaceChildren(bubble.cloneNode(true));
    Object.assign(slot.style, {
      top: `${y}px`,
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      height: `${height}px`,
      transformOrigin: side === 'left' ? 'center left' : 'center right',
      transform: `scale(${scale})`,
    });
    const x = side === 'left' ? rect.left : rect.right - MESSAGE_MENU.width;
    menu.current.style.top = `${y + height + MESSAGE_MENU.menuGap}px`;
    menu.current.style.left = `${Math.max(EDGE, Math.min(x, window.innerWidth - MESSAGE_MENU.width - EDGE))}px`;

    bubble.style.visibility = 'hidden';
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const timing = { duration: 220, easing: EASE_OUT };
      slot.animate([{ transform: `translateY(${deltaY}px) scale(1)` }, { transform: `scale(${scale})` }], timing);
      menu.current.animate(
        [
          { opacity: 0, transform: 'translateY(-6px) scale(0.9)' },
          { opacity: 1, transform: 'none' },
        ],
        timing,
      );
    }
    layer.current.animate([{ backgroundColor: 'rgba(0,0,0,0)', backdropFilter: 'blur(0px)' }, {}], { duration: 200, easing: 'ease-out' });
    return () => {
      bubble.style.visibility = '';
    };
  }, [bubble, side]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onClose);
    };
  }, [dismiss, onClose]);

  return createPortal(
    <div ref={layer} onClick={() => dismiss()} className="fixed inset-0 z-50 touch-none bg-[var(--backdrop-bg)] backdrop-blur-md select-none">
      <div ref={lifted} aria-hidden="true" className="pointer-events-none absolute overflow-hidden rounded-[24px]" />
      <div
        ref={menu}
        role="menu"
        aria-label="Message"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: MESSAGE_MENU.width,
          height: MESSAGE_MENU.height,
          padding: MESSAGE_MENU.padding,
          gap: MESSAGE_MENU.gap,
          borderRadius: MESSAGE_MENU.borderRadius,
          transformOrigin: side === 'left' ? 'top left' : 'top right',
        }}
        className="absolute flex flex-col bg-[var(--surface-elevated)] text-[var(--text)] [box-shadow:var(--popup-shadow)]"
      >
        <MenuItem label="Reply" icon={<IconArrowCornerUpLeft size={MESSAGE_MENU.row.icon} aria-hidden="true" />} onClick={onReply} />
        <MenuItem
          label="Copy"
          icon={<IconSquareBehindSquare2 size={MESSAGE_MENU.row.icon} aria-hidden="true" />}
          onClick={() => dismiss(onCopy)}
        />
        <div
          style={{ height: MESSAGE_MENU.time.height, paddingInline: MESSAGE_MENU.row.paddingX, fontSize: MESSAGE_MENU.time.fontSize }}
          className="flex items-center whitespace-nowrap text-[var(--muted)] tabular-nums"
        >
          {formatSessionDivider(at)}
        </div>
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
      style={{
        height: MESSAGE_MENU.row.height,
        paddingInline: MESSAGE_MENU.row.paddingX,
        gap: MESSAGE_MENU.row.gap,
        borderRadius: MESSAGE_MENU.row.borderRadius,
        fontSize: MESSAGE_MENU.row.fontSize,
      }}
      className="flex w-full shrink-0 cursor-pointer items-center border-0 bg-transparent text-left text-[var(--text)] transition-colors duration-100 hover:bg-[var(--row-hover)] active:bg-[var(--row-hover)]"
    >
      <span className="inline-flex shrink-0 text-[var(--muted)]">{icon}</span>
      {label}
    </button>
  );
}
