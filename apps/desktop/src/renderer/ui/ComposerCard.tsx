import { IconMicrophone } from '@central-icons-react/round-filled-radius-2-stroke-2/IconMicrophone';
import { useEffect, useRef, useState } from 'react';
import type { ChatAttachment } from '../../chat/types';

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { results: ArrayLike<{ isFinal?: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface ComposerCardProps {
  value: string;
  onChange: (next: string) => void;
  attachments: ChatAttachment[];
  onRemoveAttachment: (id: string) => void;
  onPickImages: () => void;
  onPasteImage: (att: ChatAttachment) => void;
  onSubmit: () => void;
  onStop?: () => void;
  onFallbackVoice?: () => void;
  onEscape?: () => void;
  isStreaming?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

/**
 * Single-row concentric pill composer:
 *   [ + ]  Ask Eevee                               [ mic ]  [  ↑  ]
 *
 * Tight, even 6px inner padding (`p-1.5`) with a 22px outer radius concentric
 * around the 32px controls. Black pill send button (wider than tall).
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
  onFallbackVoice,
  onEscape,
  isStreaming = false,
  inputRef: externalRef,
}: ComposerCardProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const dictationBaseRef = useRef('');

  const [focused, setFocused] = useState(false);
  const [dictating, setDictating] = useState(false);

  const hasPayload = value.trim().length > 0 || attachments.length > 0;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 28), 112)}px`;
  }, [value, textareaRef]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore teardown errors
      }
    };
  }, []);

  const toggleDictation = () => {
    if (dictating) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore
      }
      setDictating(false);
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      onFallbackVoice?.();
      return;
    }

    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = navigator.language || 'en-US';
      dictationBaseRef.current = value.trim();

      rec.onresult = (event) => {
        let spoken = '';
        for (let i = 0; i < event.results.length; i++) {
          spoken += event.results[i]?.[0]?.transcript ?? '';
        }
        const prefix = dictationBaseRef.current;
        const combined = prefix ? `${prefix} ${spoken.trim()}` : spoken.trim();
        onChange(combined);
      };
      rec.onerror = () => {
        setDictating(false);
      };
      rec.onend = () => {
        setDictating(false);
      };

      recognitionRef.current = rec;
      setDictating(true);
      rec.start();
      textareaRef.current?.focus();
    } catch {
      setDictating(false);
      onFallbackVoice?.();
    }
  };

  const handlePrimary = () => {
    if (isStreaming && !hasPayload) {
      onStop?.();
      return;
    }
    if (hasPayload) {
      if (dictating) {
        try {
          recognitionRef.current?.stop();
        } catch {
          // Ignore
        }
        setDictating(false);
      }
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
    <div
      data-floating-hit="true"
      onMouseDown={(event) => {
        if ((event.target as HTMLElement).closest('button, textarea') === null) {
          event.preventDefault();
          textareaRef.current?.focus();
        }
      }}
      style={focused ? { boxShadow: 'var(--floating-shadow-focus)' } : undefined}
      className="relative flex cursor-text flex-col gap-1.5 rounded-[20px] border-0 bg-[var(--floating-surface-solid)] [background-image:var(--floating-surface)] p-1 transition-shadow duration-150 [box-shadow:var(--floating-shadow)]"
    >
      {/* Attachments preview strip (only shown when images are attached) */}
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

      {/* Single-row concentric bar: [ + ] [ Ask Eevee ] [ mic ] [ ↑ ] */}
      <div className="flex items-end gap-0.5">
        <button
          type="button"
          onClick={onPickImages}
          title="Attach image"
          aria-label="Attach image"
          className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-[var(--muted)] transition-colors hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>

        <textarea
          ref={textareaRef}
          autoFocus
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
          placeholder={dictating ? 'Listening…' : 'Ask Eevee'}
          aria-label="Ask Eevee"
          className="min-h-[28px] max-h-[112px] flex-1 cursor-text resize-none overflow-y-auto border-0 bg-transparent px-1 py-[4px] text-[13.5px] leading-[20px] tracking-normal text-[var(--ink)] placeholder:text-[var(--muted)] outline-none"
        />

        <button
          type="button"
          onClick={toggleDictation}
          aria-pressed={dictating}
          title={dictating ? 'Stop dictation' : 'Dictate'}
          aria-label={dictating ? 'Stop dictation' : 'Dictate'}
          className={`inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 transition-colors ${
            dictating
              ? 'bg-[color-mix(in_srgb,var(--err)_16%,transparent)] text-[var(--err)]'
              : 'bg-transparent text-[var(--tab-icon)] hover:bg-[var(--row-hover)] hover:text-[var(--tab-icon-active)]'
          }`}
        >
          <IconMicrophone size={16} aria-hidden="true" />
        </button>

        {/* Black pill send button (wider than tall) */}
        <button
          type="button"
          onClick={handlePrimary}
          disabled={!hasPayload && !isStreaming}
          title={isStreaming && !hasPayload ? 'Stop' : 'Send'}
          aria-label={isStreaming && !hasPayload ? 'Stop' : 'Send'}
          className="ml-0.5 inline-flex h-7 min-w-[38px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--send-bg)] px-2.5 text-[var(--send-fg)] transition-[background-color,transform] duration-150 hover:enabled:bg-[var(--send-hover)] active:enabled:scale-[0.96] disabled:cursor-default disabled:opacity-85"
        >
          {isStreaming && !hasPayload ? (
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="4" />
            </svg>
          ) : (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="19" x2="12" y2="5" />
              <polyline points="6 11 12 5 18 11" />
            </svg>
          )}
        </button>
      </div>
    </div>
  );
}
