import { IconCrossSmall } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconCrossSmall';
import { COMPOSER_MAX_HEIGHT, COMPOSER_PLACEHOLDER, type ReplyTo } from '@eevee/shared';
import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { ChatAttachment } from '../api.js';
import { readChatImages } from '../lib/chat-images.js';
import { ImageLightbox, ImageTrigger, type LightboxImage } from './ImageLightbox.js';
import { ReplyQuote } from './ReplyQuote.js';

export interface ComposerCardProps {
  value: string;
  onChange: (next: string) => void;
  attachments: ChatAttachment[];
  onRemoveAttachment: (id: string) => void;
  onPickImages: () => void;
  onAddImages: (images: ChatAttachment[]) => void;
  /** The message being answered, quoted above the text until it is sent or removed. */
  replyTo?: ReplyTo | null;
  onCancelReply?: () => void;
  placeholder?: string;
  onSubmit: () => void;
  onEscape?: () => void;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** Extra round action button sitting beside Send (e.g. red hang-up during a call). */
  trailing?: ReactNode;
}

/**
 * Split pill composer:
 *   ( + )  [ Message Eevee                       ]  ( ↑ )  [optional trailing]
 */
export function ComposerCard({
  value,
  onChange,
  attachments,
  onRemoveAttachment,
  onPickImages,
  onAddImages,
  replyTo,
  onCancelReply,
  placeholder = COMPOSER_PLACEHOLDER,
  onSubmit,
  onEscape,
  autoFocus = true,
  inputRef: externalRef,
  trailing,
}: ComposerCardProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;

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

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(el.scrollHeight, 44)}px`;
  }, [value, textareaRef]);

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.items ?? [])
      .filter((item) => item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file) => file !== null);
    if (files.length === 0) return;
    event.preventDefault();
    void readChatImages(files, attachments.length).then(onAddImages);
  };

  return (
    <div data-floating-hit="true" className="flex items-end gap-2">
      <button
        type="button"
        onClick={onPickImages}
        title="Attach image"
        aria-label="Attach image"
        className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--composer-bg)] text-[var(--ink)] transition-[background-color,transform] duration-150 hover:bg-[color-mix(in_srgb,var(--composer-bg),var(--ink)_6%)] active:scale-[0.96]"
      >
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>

      <div
        onMouseDown={(event) => {
          if ((event.target as HTMLElement).closest('button, textarea') === null) {
            event.preventDefault();
            textareaRef.current?.focus();
          }
        }}
        className="relative flex min-h-11 min-w-0 flex-1 cursor-text flex-col justify-center rounded-[22px] bg-[var(--composer-bg)] transition-colors duration-150"
      >
        {replyTo ? (
          <div className="mx-1.5 mt-1.5 flex items-start gap-1 rounded-[16px] bg-[var(--input-bg)] pl-3">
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
            <div className="flex flex-wrap gap-2 px-3 pt-2.5 pb-0.5" data-testid="composer-attachments">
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

        <textarea
          ref={textareaRef}
          autoFocus={autoFocus}
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (hasPayload) onSubmit();
              return;
            }
            if (event.key === 'Escape' && onEscape) {
              event.preventDefault();
              onEscape();
            }
          }}
          placeholder={placeholder}
          aria-label={placeholder}
          style={{
            maxHeight: `min(${COMPOSER_MAX_HEIGHT.desktop}px, ${COMPOSER_MAX_HEIGHT.desktopViewportFraction * 100}dvh)`,
          }}
          className="block min-h-[44px] w-full cursor-text resize-none overflow-y-auto border-0 bg-transparent px-4 py-[11px] text-[15px] leading-[22px] tracking-normal text-[var(--ink)] placeholder:text-[var(--muted)] outline-none"
        />
      </div>

      <button
        type="button"
        onClick={onSubmit}
        disabled={!hasPayload}
        title="Send"
        aria-label="Send"
        className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--send-bg)] text-[var(--send-fg)] transition-[background-color,color,transform] duration-150 hover:enabled:bg-[var(--send-hover)] active:enabled:scale-[0.96] disabled:cursor-default disabled:bg-[var(--composer-send-disabled-bg)] disabled:text-[var(--composer-send-disabled-fg)]"
      >
        <svg
          width="19"
          height="19"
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
      </button>

      {trailing}
    </div>
  );
}
