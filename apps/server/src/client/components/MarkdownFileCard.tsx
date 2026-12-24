import { artifactText, MARKDOWN_CARD, markdownPreview, type ChatFileAttachment } from '@eevee/shared';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.js';
import { renderChatMarkdown } from '../lib/chat-markdown.js';
import { CHAT_CARD_SURFACE_CLASS, CHAT_CARD_WIDTH_CLASS } from './SmoothHeight.js';

const contentCache = new Map<string, string>();

/** A markdown file Eevee sent: its title over the first lines, which fade out. `fallback` shows when it cannot be read. */
export function MarkdownFileCard({
  file,
  href,
  download,
  fallback,
}: {
  file: ChatFileAttachment;
  href: string;
  download: ReactNode;
  fallback: ReactNode;
}) {
  const path = `/v1/tasks/${encodeURIComponent(file.taskId)}/artifacts/${encodeURIComponent(file.artifactId)}`;
  const [content, setContent] = useState<string | null>(() => contentCache.get(path) ?? null);
  const [failed, setFailed] = useState(false);
  const [clipped, setClipped] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (content !== null) return;
    let cancelled = false;
    api<{ artifact: { content: string } }>(path)
      .then((res) => {
        const text = artifactText(res.artifact.content);
        contentCache.set(path, text);
        if (!cancelled) setContent(text);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [content, path]);

  const { title, body } = useMemo(() => markdownPreview(content ?? '', file.title), [content, file.title]);
  const html = useMemo(() => renderChatMarkdown(body), [body]);

  useLayoutEffect(() => {
    const el = previewRef.current;
    if (el) setClipped(el.scrollHeight > el.clientHeight + 1);
  }, [html]);

  if (failed) return fallback;

  const fade = `linear-gradient(to bottom, #000 calc(100% - ${MARKDOWN_CARD.fadeHeight}px), transparent calc(100% - 6px))`;

  return (
    <div
      data-testid="chat-markdown-attachment"
      className={`relative ${CHAT_CARD_WIDTH_CLASS} ${CHAT_CARD_SURFACE_CLASS} overflow-hidden`}
    >
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${title}`}
        className="block text-inherit no-underline transition-opacity hover:opacity-90"
        style={{ padding: MARKDOWN_CARD.inset }}
      >
        <span className="flex min-h-9 items-center pr-11 pl-2 text-[16px] font-medium leading-[1.3] text-[var(--ink)]">
          <span className="line-clamp-2 min-w-0 break-words">{title}</span>
        </span>
        {content === null || html ? (
          <div
            className="mt-2 bg-[var(--dork-bubble)] text-[var(--dork-bubble-fg)]"
            style={{ borderRadius: MARKDOWN_CARD.previewRadius }}
          >
            <div
              ref={previewRef}
              inert
              className="overflow-hidden"
              style={{
                maxHeight: MARKDOWN_CARD.previewMaxHeight,
                ...(content === null ? { height: MARKDOWN_CARD.previewMaxHeight } : {}),
                ...(clipped ? { maskImage: fade, WebkitMaskImage: fade } : {}),
              }}
            >
              <div
                className="eevee-md break-words text-[14px] leading-[20px] [&_.md-heading]:font-semibold [&_strong]:font-semibold"
                style={{ padding: `${MARKDOWN_CARD.previewPaddingY}px ${MARKDOWN_CARD.previewPaddingX}px` }}
                dangerouslySetInnerHTML={{ __html: html }}
              />
            </div>
          </div>
        ) : null}
      </a>
      <div className="absolute top-2.5 right-2.5">{download}</div>
    </div>
  );
}
