import { IconGlobe } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconGlobe';
import { IconMapPin } from '@central-icons-react/round-outlined-radius-2-stroke-2/IconMapPin';
import {
  faviconPath,
  inlineLinkLabel,
  isMapUrl,
  linkHostOf,
  parseChatText,
  type ChatTextSpan,
} from '@eevee/shared';
import { Fragment, useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { getApiOrigin, resolveApiUrl, subscribeApiOrigin } from '../api.js';

const failedFaviconPaths = new Set<string>();

/**
 * An inline web link inside an Eevee message bubble: a small site favicon glued to the first
 * character, then lighter words on the text's baseline, wrapping naturally with the sentence
 * and underlined only on hover or focus.
 */
function InlineLink({ href, text }: { href: string; text: string }) {
  const apiOrigin = useSyncExternalStore(subscribeApiOrigin, getApiOrigin, () => '');
  const path = faviconPath(href);
  const src = path ? resolveApiUrl(path, apiOrigin) : null;
  const [failed, setFailed] = useState(() => !src || failedFaviconPaths.has(src));

  useEffect(() => {
    setFailed(!src || failedFaviconPaths.has(src));
  }, [src]);

  const label = inlineLinkLabel(text, href);
  const first = Array.from(label)[0] ?? '';
  const domain = linkHostOf(href);

  const icon =
    src && !failed ? (
      <img
        src={src}
        alt=""
        aria-hidden="true"
        decoding="async"
        draggable={false}
        referrerPolicy="no-referrer"
        data-testid="inline-link-icon"
        onError={() => {
          failedFaviconPaths.add(src);
          setFailed(true);
        }}
        className="eevee-inline-link-icon"
      />
    ) : isMapUrl(href) ? (
      <IconMapPin aria-hidden="true" data-testid="inline-link-map" className="eevee-inline-link-icon" />
    ) : (
      <IconGlobe aria-hidden="true" data-testid="inline-link-globe" className="eevee-inline-link-icon" />
    );

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-external-href={href}
      data-testid="inline-link"
      title={domain}
      className="eevee-inline-link"
    >
      <span className="whitespace-nowrap">
        {icon}
        {first}
      </span>
      {label.slice(first.length)}
    </a>
  );
}

function TextWithBreaks({ text }: { text: string }) {
  if (!text.includes('\n')) return <>{text}</>;
  const lines = text.split('\n');
  return (
    <>
      {lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 ? <br /> : null}
          {line}
        </Fragment>
      ))}
    </>
  );
}

function ChatSpans({ spans }: { spans: ChatTextSpan[] }) {
  return (
    <>
      {spans.map((span, i) => {
        const content = span.href ? (
          <InlineLink href={span.href} text={span.text} />
        ) : (
          <TextWithBreaks text={span.text} />
        );
        if (span.lead) {
          return (
            <span key={i} className="eevee-lead">
              {content}
            </span>
          );
        }
        return <Fragment key={i}>{content}</Fragment>;
      })}
    </>
  );
}

/**
 * Renders an Eevee chat message: paragraphs, line breaks, simple lists with lead-in labels,
 * and inline links styled with their site favicon and lighter text instead of blue underlines.
 */
export function ChatText({
  text,
  className = 'eevee-md mx-auto w-fit',
  onClick,
}: {
  text: string;
  className?: string;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const blocks = useMemo(() => parseChatText(text), [text]);
  if (blocks.length === 0) return null;

  return (
    <div className={className} onClick={onClick}>
      {blocks.map((block, i) => {
        if (block.kind === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={i}>
              {block.items.map((item, n) => (
                <li key={n}>
                  <ChatSpans spans={item} />
                </li>
              ))}
            </Tag>
          );
        }
        const isListIntro = blocks[i + 1]?.kind === 'list';
        return (
          <p key={i} className={isListIntro ? 'eevee-list-intro' : undefined}>
            <ChatSpans spans={block.spans} />
          </p>
        );
      })}
    </div>
  );
}
