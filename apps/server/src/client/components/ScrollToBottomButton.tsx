/**
 * Floating round scroll-to-bottom button ported from handlemotion/dorks's
 * MessageScrollerButton (made circular with `rounded-full`).
 */
export function ScrollToBottomButton({
  active,
  bottomOffset,
  onClick,
}: {
  active: boolean;
  /** Distance from the bottom edge of the chat container in pixels (typically composer height + 16). */
  bottomOffset: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-slot="message-scroller-button"
      data-direction="end"
      data-active={active ? 'true' : 'false'}
      aria-hidden={!active}
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      style={{ bottom: bottomOffset }}
      className="absolute left-1/2 z-20 inline-flex size-8 -translate-x-1/2 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--composer-border)] bg-[var(--surface-elevated)] text-[var(--ink)] outline-none select-none transition-[translate,scale,opacity,background-color] duration-200 hover:bg-[color-mix(in_srgb,var(--surface-elevated),var(--ink)_5%)] active:translate-y-px data-[active=false]:pointer-events-none data-[active=false]:translate-y-full data-[active=false]:scale-95 data-[active=false]:opacity-0 data-[active=false]:duration-400 data-[active=false]:ease-[cubic-bezier(0.7,0,0.84,0)] data-[active=true]:translate-y-0 data-[active=true]:scale-100 data-[active=true]:opacity-100 data-[active=true]:ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="pointer-events-none size-4 shrink-0"
      >
        <path d="M12 5v14" />
        <path d="m19 12-7 7-7-7" />
      </svg>
      <span className="sr-only">Scroll to end</span>
    </button>
  );
}
