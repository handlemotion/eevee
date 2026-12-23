import { IconCrossSmall } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCrossSmall';
import type { ReplyTo } from '@eevee/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatAttachment } from '../api.js';
import { ImageLightbox, ImageTrigger, type LightboxImage } from './ImageLightbox.js';
import { ReplyQuote } from './ReplyQuote.js';

export interface ComposerCardProps {
  value: string;
  onChange: (next: string) => void;
  attachments: ChatAttachment[];
  onRemoveAttachment: (id: string) => void;
  onPickImages: () => void;
  onPasteImage: (att: ChatAttachment) => void;
  /** The message being answered, quoted above the text until it is sent or removed. */
  replyTo?: ReplyTo | null;
  onCancelReply?: () => void;
  placeholder?: string;
  onSubmit: () => void;
  onStop?: () => void;
  onEscape?: () => void;
  isStreaming?: boolean;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

/**
 * Single-row concentric pill composer:
 *   [ + ]  Ask Eevee                               [  ↑  ]
 */
export function ComposerCard({
  value,
  onChange,
  attachments,
  onRemoveAttachment,
  onPickImages,
  onPasteImage,
  replyTo,
  onCancelReply,
  placeholder = 'Ask Eevee',
  onSubmit,
  onStop,
  onEscape,
  isStreaming = false,
  autoFocus = true,
  inputRef: externalRef,
}: ComposerCardProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;

  const [focused, setFocused] = useState(false);

  const hasPayload = value.trim().length > 0 || attachments.length > 0;
  const lightboxImages = useMemo<LightboxImage[]>(
    () =>
      attachments.map((att) => ({
        id: att.id,
        src: `data:${att.mimeType};base64,${att.dataBase64}`,
        alt: att.name || 'Attached image',
      })),
    [attachments],
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 32), 128)}px`;
  }, [value, textareaRef]);

  const handlePrimary = () => {
    if (isStreaming && !hasPayload) {
      onStop?.();
      return;
    }
    if (hasPayload) {
      onSubmit();
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (!file) continue;
      event.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const comma = result.indexOf(',');
        if (comma === -1) return;
        onPasteImage({
          id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: file.name || 'Image',
          mimeType: item.type,
          dataBase64: result.slice(comma + 1),
          kind: 'image',
        });
      };
      reader.readAsDataURL(file);
    }
  };

  return (
    <div className="flex flex-col">
      <div
        data-floating-hit="true"
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest('button, textarea') === null) {
            event.preventDefault();
            textareaRef.current?.focus();
          }
        }}
        style={focused ? { borderColor: 'var(--composer-border-focus)' } : undefined}
        className="relative flex cursor-text flex-col gap-1.5 rounded-[18px] border border-[var(--composer-border)] bg-[var(--composer-bg)] p-[7px] transition-colors duration-150"
      >
        {replyTo ? (
          <div className="flex items-start gap-1 rounded-[11px] bg-[var(--input-bg)] pl-3">
            <ReplyQuote replyTo={replyTo} className="flex-1 py-2" />
            <button
              type="button"
              onClick={onCancelReply}
              aria-label="Cancel reply"
              className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-[var(--muted)] hover:text-[var(--text)]"
            >
              <IconCrossSmall size={18} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {attachments.length > 0 ? (
          <ImageLightbox images={lightboxImages} label="Attached images">
            <div className="flex flex-wrap gap-2 px-1.5 pt-1.5 pb-0.5" data-testid="composer-attachments">
              {attachments.map((att, index) => (
                <div key={att.id} className="group/att relative size-16 shrink-0">
                  <ImageTrigger
                    index={index}
                    aria-label={`Open ${att.name}`}
                    className="block size-full cursor-zoom-in overflow-hidden rounded-[14px] border-0 bg-[var(--row-hover)] p-0 outline outline-1 -outline-offset-1 outline-black/10 transition-opacity hover:opacity-95 dark:outline-white/10"
                  >
                    {({ imageRef }) => (
                      <img
                        ref={imageRef}
                        src={`data:${att.mimeType};base64,${att.dataBase64}`}
                        alt={att.name}
                        draggable={false}
                        className="block size-full object-cover"
                      />
                    )}
                  </ImageTrigger>
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(att.id)}
                    aria-label={`Remove ${att.name}`}
                    className="absolute -top-1.5 -right-1.5 inline-flex size-5 cursor-pointer items-center justify-center rounded-full border border-[var(--card-border)] bg-[var(--surface-elevated)] p-0 text-[var(--muted)] opacity-90 shadow-xs transition-[opacity,color,transform] hover:scale-105 hover:text-[var(--ink)] sm:opacity-0 sm:group-hover/att:opacity-100 focus-visible:opacity-100"
                  >
                    <IconCrossSmall size={12} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          </ImageLightbox>
        ) : null}

        <div className="flex items-end gap-1">
            <button
              type="button"
              onClick={onPickImages}
              title="Attach image"
              aria-label="Attach image"
              className="inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)] active:scale-[0.96] sm:h-8 sm:w-8"
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>

            <textarea
              ref={textareaRef}
              autoFocus={autoFocus}
              rows={1}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onPaste={handlePaste}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  if (hasPayload) handlePrimary();
                  return;
                }
                if (event.key === 'Escape' && onEscape) {
                  event.preventDefault();
                  onEscape();
                }
              }}
              placeholder={placeholder}
              aria-label={placeholder}
              className="min-h-[36px] max-h-[128px] flex-1 cursor-text resize-none overflow-y-auto border-0 bg-transparent px-1 py-[7px] text-[15px] leading-[22px] tracking-normal text-[var(--ink)] placeholder:text-[var(--muted)] outline-none sm:min-h-[32px] sm:py-[6px] sm:leading-[20px]"
            />

            <button
              type="button"
              onClick={handlePrimary}
              disabled={!hasPayload && !isStreaming}
              title={isStreaming && !hasPayload ? 'Stop' : 'Send'}
              aria-label={isStreaming && !hasPayload ? 'Stop' : 'Send'}
              className="ml-0.5 inline-flex h-9 min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--send-bg)] px-2.5 text-[var(--send-fg)] transition-[background-color,color,transform] duration-150 hover:enabled:bg-[var(--send-hover)] active:enabled:scale-[0.96] disabled:cursor-default disabled:bg-[var(--send-disabled-bg)] disabled:text-[var(--send-disabled-fg)] sm:h-8 sm:min-w-[41px]"
            >
              {isStreaming && !hasPayload ? (
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="4" />
                </svg>
              ) : (
                <svg
                  width="17"
                  height="17"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="12" y1="19" x2="12" y2="5" />
                  <polyline points="6 11 12 5 18 11" />
                </svg>
              )}
            </button>
          </div>
      </div>
    </div>
  );
}
