import { IconMicrophone } from '@central-icons-react/round-filled-radius-2-stroke-2/IconMicrophone';
import { IconMicrophoneOff } from '@central-icons-react/round-filled-radius-2-stroke-2/IconMicrophoneOff';
import { useEffect, useRef, useState } from 'react';
import type { ChatAttachment } from '../api.js';

export interface ComposerCardProps {
  value: string;
  onChange: (next: string) => void;
  attachments: ChatAttachment[];
  onRemoveAttachment: (id: string) => void;
  onPickImages: () => void;
  onPasteImage: (att: ChatAttachment) => void;
  onSubmit: () => void;
  onStop?: () => void;
  onEscape?: () => void;
  voiceActive?: boolean;
  voiceMuted?: boolean;
  onToggleCall?: () => void;
  onToggleMute?: () => void;
  isStreaming?: boolean;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

/**
 * Single-row concentric pill composer:
 *   Idle:    [ + ]  Ask Eevee                     [ ||| ]  (waveform starts call mode)
 *   Typing:  [ + ]  Hello…                        [  ↑  ]  (sends message, works mid-call too)
 *   In call: [ + ]  Ask Eevee                [ mic ] [ × ]  (mute + end call; typing switches × → ↑)
 */
export function ComposerCard({
  value,
  onChange,
  attachments,
  onRemoveAttachment,
  onPickImages,
  onPasteImage,
  onSubmit,
  onStop,
  onEscape,
  voiceActive = false,
  voiceMuted = false,
  onToggleCall,
  onToggleMute,
  isStreaming = false,
  autoFocus = true,
  inputRef: externalRef,
}: ComposerCardProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;

  const [focused, setFocused] = useState(false);

  const hasPayload = value.trim().length > 0 || attachments.length > 0;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 28), 112)}px`;
  }, [value, textareaRef]);

  const handlePrimary = () => {
    if (isStreaming && !hasPayload) {
      onStop?.();
      return;
    }
    if (hasPayload) {
      onSubmit();
      return;
    }
    onToggleCall?.();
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
        className="relative flex cursor-text flex-col gap-1.5 rounded-[16px] border border-[var(--composer-border)] bg-[var(--composer-bg)] p-1.5 transition-colors duration-150"
      >
        {attachments.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 px-1.5 pt-1">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="relative inline-flex h-10 max-w-[160px] items-center gap-1.5 rounded-[10px] border border-[var(--card-border)] bg-[var(--row-hover)] py-0.5 pr-2 pl-0.5 text-[11.5px] text-[var(--text)]"
              >
                <img
                  src={`data:${att.mimeType};base64,${att.dataBase64}`}
                  alt={att.name}
                  className="h-8 w-8 shrink-0 rounded-[7px] object-cover"
                />
                <span className="truncate">{att.name}</span>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(att.id)}
                  aria-label={`Remove ${att.name}`}
                  className="absolute -top-1.5 -right-1.5 inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full border border-[var(--card-border)] bg-[var(--surface-elevated)] p-0 text-[11px] leading-none text-[var(--muted)] hover:text-[var(--text)]"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <div className="flex items-end gap-1">
            <button
              type="button"
              onClick={onPickImages}
              title="Attach image"
              aria-label="Attach image"
              className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)] active:scale-[0.96] sm:h-7 sm:w-7"
            >
              <svg
                width="15"
                height="15"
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
              placeholder="Ask Eevee"
              aria-label="Ask Eevee"
              className="min-h-[32px] max-h-[112px] flex-1 cursor-text resize-none overflow-y-auto border-0 bg-transparent px-1 py-[5px] text-[14px] leading-[22px] tracking-normal text-[var(--ink)] placeholder:text-[var(--muted)] outline-none sm:min-h-[28px] sm:py-[4px] sm:leading-[20px]"
            />

            {voiceActive ? (
              <button
                type="button"
                onClick={onToggleMute}
                title={voiceMuted ? 'Unmute' : 'Mute'}
                aria-label={voiceMuted ? 'Unmute' : 'Mute'}
                aria-pressed={voiceMuted}
                className={`inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 transition-[background-color,color,transform] duration-150 active:scale-[0.96] sm:h-7 sm:w-7 ${
                  voiceMuted
                    ? 'bg-[var(--btn-prominent-bg)] text-[var(--ink)] hover:bg-[var(--btn-prominent-hover)]'
                    : 'bg-[var(--send-disabled-bg)] text-[var(--send-disabled-fg)] hover:bg-[color-mix(in_srgb,var(--send-disabled-bg),var(--ink)_6%)] hover:text-[var(--ink)]'
                }`}
              >
                {voiceMuted ? (
                  <IconMicrophoneOff size={15} aria-hidden="true" />
                ) : (
                  <IconMicrophone size={15} aria-hidden="true" />
                )}
              </button>
            ) : null}

            <button
              type="button"
              onClick={handlePrimary}
              title={
                isStreaming && !hasPayload
                  ? 'Stop'
                  : hasPayload
                    ? 'Send'
                    : voiceActive
                      ? 'End call'
                      : 'Call Eevee'
              }
              aria-label={
                isStreaming && !hasPayload
                  ? 'Stop'
                  : hasPayload
                    ? 'Send'
                    : voiceActive
                      ? 'End call'
                      : 'Call Eevee'
              }
              className="ml-0.5 inline-flex h-8 min-w-[38px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--send-bg)] px-2.5 text-[var(--send-fg)] transition-[background-color,transform] duration-150 hover:bg-[var(--send-hover)] active:scale-[0.96] sm:h-7 sm:min-w-[36px]"
            >
              {isStreaming && !hasPayload ? (
                <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="4" />
                </svg>
              ) : hasPayload ? (
                <svg
                  width="15"
                  height="15"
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
              ) : voiceActive ? (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              ) : (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <line x1="5" y1="10" x2="5" y2="14" />
                  <line x1="9.5" y1="6" x2="9.5" y2="18" />
                  <line x1="14.5" y1="8.5" x2="14.5" y2="15.5" />
                  <line x1="19" y1="10.5" x2="19" y2="13.5" />
                </svg>
              )}
            </button>
          </div>
      </div>
    </div>
  );
}
