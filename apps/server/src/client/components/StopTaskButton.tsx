import { useState } from 'react';

/** Stops a task from its preview, at once: she may be in the middle of a purchase. */
export function StopTaskButton({ size, onStop }: { size: number; onStop: () => Promise<void> | void }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      aria-label="Stop this task"
      title="Stop"
      data-testid="task-stop"
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        setBusy(true);
        void Promise.resolve(onStop()).finally(() => setBusy(false));
      }}
      style={{ width: size, height: size }}
      className="pointer-events-auto inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/[0.1] bg-[#161618]/95 text-white/85 backdrop-blur-md transition-[transform,background-color,color] duration-200 hover:bg-[#222226] hover:text-[#ff6961] active:scale-[0.94] disabled:opacity-50"
    >
      <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="currentColor">
        <rect x="3" y="3" width="10" height="10" rx="2.5" />
      </svg>
    </button>
  );
}
