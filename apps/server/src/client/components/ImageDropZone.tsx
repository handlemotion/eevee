import { IconArrowDown } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconArrowDown';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Makes the whole window a drop target for the composer on screen. Render one at a time.
 * While `enabled` is false a stray drop is swallowed, so the browser never opens the file
 * in place of the app.
 */
export function ImageDropZone({ enabled = true, onDrop }: { enabled?: boolean; onDrop: (files: File[]) => void }) {
  const [over, setOver] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    // An image dragged out of the chat itself also carries a file; it is not an attachment.
    let fromPage = false;
    let leaving: number | undefined;

    const hide = () => {
      window.clearTimeout(leaving);
      setOver(false);
    };
    const onDragStart = () => {
      fromPage = true;
    };
    const onDragEnd = () => {
      fromPage = false;
      hide();
    };
    // defaultPrevented: a smaller drop target, such as the profile photo, already took it.
    const takes = (event: DragEvent) =>
      !event.defaultPrevented && !fromPage && Boolean(event.dataTransfer?.types.includes('Files'));
    const onDragOver = (event: DragEvent) => {
      if (!takes(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
      if (!enabled) return;
      window.clearTimeout(leaving);
      setOver(true);
    };
    // Also fires between elements, where the next dragover cancels the hide.
    const onDragLeave = () => {
      window.clearTimeout(leaving);
      leaving = window.setTimeout(() => setOver(false), 100);
    };
    const onWindowDrop = (event: DragEvent) => {
      hide();
      if (!takes(event)) return;
      event.preventDefault();
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (enabled && files.length > 0) onDropRef.current(files);
    };

    window.addEventListener('dragstart', onDragStart);
    window.addEventListener('dragend', onDragEnd);
    window.addEventListener('dragenter', onDragOver);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onWindowDrop);
    return () => {
      hide();
      window.removeEventListener('dragstart', onDragStart);
      window.removeEventListener('dragend', onDragEnd);
      window.removeEventListener('dragenter', onDragOver);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onWindowDrop);
    };
  }, [enabled]);

  return createPortal(
    <div
      aria-hidden={!over}
      data-testid="image-drop-overlay"
      style={{ backgroundColor: 'var(--thread-backdrop)' }}
      className={`pointer-events-none fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 backdrop-blur-xl transition-[opacity,visibility] duration-150 ease-[var(--ease-out)] select-none ${
        over ? 'visible opacity-100' : 'invisible opacity-0'
      }`}
    >
      <div className="flex size-12 items-center justify-center rounded-full bg-[var(--send-bg)] text-[var(--send-fg)]">
        <IconArrowDown size={22} aria-hidden="true" />
      </div>
      <div className="text-[15px] font-medium text-[var(--ink)]">Drop images to attach</div>
    </div>,
    document.body,
  );
}
