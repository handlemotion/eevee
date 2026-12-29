/**
 * Shared chat message block splitting and scannable lead-in label extraction.
 * Used by both web (`apps/server/src/client/lib/chat-markdown.ts`) and iPhone
 * (`apps/mobile/src/utils/chat-text.ts`) so messages format identically everywhere.
 */

export type RawChatTextBlock =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: string[] };

const UNORDERED_BULLET_RE = /^\s*[-*•]\s+(.*)$/;
const ORDERED_ITEM_RE = /^\s*\d+[.)]\s+(.*)$/;
const LEAD_IN_RE = /^([^:\n]{2,56}):[ \t]+(.+)$/s;

/**
 * Splits a single newline-separated block into contiguous paragraph and list runs.
 * Handles mixed blocks like an intro line followed directly by `- item` bullets
 * on a single newline so bullets always render as a real list with hanging indents.
 */
export function splitChatLinesIntoBlocks(lines: string[]): RawChatTextBlock[] {
  const blocks: RawChatTextBlock[] = [];
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ kind: 'paragraph', lines: para });
      para = [];
    }
  };
  const flushList = () => {
    if (list && list.items.length > 0) {
      blocks.push({ kind: 'list', ordered: list.ordered, items: list.items });
    }
    list = null;
  };

  for (const rawLine of lines) {
    const unordered = UNORDERED_BULLET_RE.exec(rawLine);
    if (unordered) {
      const content = unordered[1]!.trim();
      if (content) {
        flushPara();
        if (!list || list.ordered) {
          flushList();
          list = { ordered: false, items: [] };
        }
        list.items.push(content);
        continue;
      }
    }

    const ordered = ORDERED_ITEM_RE.exec(rawLine);
    if (ordered) {
      const content = ordered[1]!.trim();
      if (content) {
        flushPara();
        if (!list || !list.ordered) {
          flushList();
          list = { ordered: true, items: [] };
        }
        list.items.push(content);
        continue;
      }
    }

    flushList();
    para.push(rawLine);
  }

  flushList();
  flushPara();
  return blocks;
}

const CANNED_OPENER_RE =
  /^(?:(?:great|good|excellent) question|sure(?: thing)?|of course|certainly|absolutely|¡?claro(?: que sí)?|¡?por supuesto)[!.]+\s+/i;
const CANNED_CLOSER_RE =
  /(^|[.!?…\n])\s*(?:(?:just )?let me know if (?:you (?:need|have|want)|there(?:'|’)?s) (?:anything|any)\b[^.!?\n]*|(?:i )?hope (?:this|that) helps|(?:please )?feel free to (?:ask|reach out)\b[^.!?\n]*)[.!]*\s*$/i;

/** Drops the stock lines assistants open and close with, unless they are all there is. */
export function dropCannedLines(text: string): string {
  const out = text.replace(CANNED_CLOSER_RE, '$1').replace(CANNED_OPENER_RE, '').trim();
  return out || text;
}

/**
 * Detects a concise lead-in label on a list item (e.g. "budget build (~$20-25): ESP32-S3...")
 * so surfaces can visually anchor the label without requiring markdown bold syntax.
 */
export function splitListItemLeadIn(raw: string): { label: string; rest: string } | null {
  const trimmed = raw.trim();
  const match = LEAD_IN_RE.exec(trimmed);
  if (!match) return null;
  const label = match[1]!.trim();
  const rest = match[2]!.trim();
  if (!label || !rest) return null;
  // Never split URLs, markdown links, pure numbers, or multi-sentence prose.
  if (label.includes('://') || label.includes('[') || /[.!?]\s/.test(label)) return null;
  if (/^\d+$/.test(label)) return null;
  return { label, rest };
}

export interface ChatTextSpan {
  text: string;
  href?: string;
  bold?: boolean;
  lead?: boolean;
  italic?: boolean;
  code?: boolean;
}

export type ChatTextBlock =
  | { kind: 'paragraph'; spans: ChatTextSpan[] }
  | { kind: 'list'; ordered: boolean; items: ChatTextSpan[][] };

const HEADING_PREFIX_RE = /^[ \t]*#{1,6}[ \t]+/;

const INLINE_TOKEN_RE = new RegExp(
  [
    '`([^`\\n]+)`',
    '\\[([^\\]]+)\\]\\(([^)\\s]+)\\)',
    '(https?://[^\\s<>()]+)',
    '\\*\\*([^*]+?)\\*\\*',
    '(?<!\\w)__([^_]+?)__(?!\\w)',
    '(?<!\\*)\\*(?!\\s)([^*\\n]+?)(?<!\\s)\\*(?!\\*)',
    '(?<!\\w)_(?!\\s)([^_\\n]+?)(?<!\\s)_(?!\\w)',
  ].join('|'),
  'g',
);

/** Parses inline markdown into spans. `styled: false` strips markers and formatting, which is how chat bubbles read. */
export function parseInlineChatText(raw: string, styled: boolean): ChatTextSpan[] {
  const spans: ChatTextSpan[] = [];
  const push = (span: ChatTextSpan) => {
    const last = spans[spans.length - 1];
    if (
      last &&
      !last.href &&
      !span.href &&
      last.bold === span.bold &&
      last.lead === span.lead &&
      last.italic === span.italic &&
      last.code === span.code
    ) {
      last.text += span.text;
    } else if (span.text) {
      spans.push({ ...span });
    }
  };
  const pushNested = (inner: string, mark: Partial<ChatTextSpan>) => {
    for (const span of parseInlineChatText(inner, styled)) push(styled ? { ...span, ...mark } : span);
  };

  let index = 0;
  for (const m of raw.matchAll(INLINE_TOKEN_RE)) {
    push({ text: raw.slice(index, m.index) });
    index = m.index + m[0].length;
    const [, code, label, url, bare, bold1, bold2, italic1, italic2] = m;
    if (code !== undefined) {
      push(styled ? { text: code, code: true } : { text: code });
    } else if (label !== undefined && url !== undefined) {
      const cleanLabel = styled ? label : parseInlineChatText(label, false).map((s) => s.text).join('');
      if (/^https?:\/\//i.test(url)) push({ text: cleanLabel, href: url });
      else push({ text: `${cleanLabel} (${url})` });
    } else if (bare !== undefined) {
      const href = bare.replace(/[.,;:!?]+$/, '');
      push({ text: href, href });
      push({ text: bare.slice(href.length) });
    } else if (bold1 !== undefined || bold2 !== undefined) {
      pushNested((bold1 ?? bold2)!, { bold: true });
    } else {
      pushNested((italic1 ?? italic2)!, { italic: true });
    }
  }
  push({ text: raw.slice(index) });
  return spans;
}

function parseChatListItem(item: string, styled: boolean): ChatTextSpan[] {
  if (!styled) {
    const lead = splitListItemLeadIn(item);
    if (lead) {
      const labelSpans = parseInlineChatText(`${lead.label}:`, false).map((s) => ({ ...s, lead: true }));
      const restSpans = parseInlineChatText(` ${lead.rest}`, false);
      return [...labelSpans, ...restSpans];
    }
  }
  return parseInlineChatText(item, styled);
}

/** Chat bubbles: paragraphs, simple lists, lead-in labels, and links. Other markdown is stripped so replies read like texts. */
export function parseChatText(source: string): ChatTextBlock[] {
  if (!source) return [];
  return source
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) =>
      splitChatLinesIntoBlocks(block.split('\n').map((l) => l.replace(HEADING_PREFIX_RE, ''))).map((run): ChatTextBlock =>
        run.kind === 'list'
          ? { kind: 'list', ordered: run.ordered, items: run.items.map((item) => parseChatListItem(item, false)) }
          : { kind: 'paragraph', spans: parseInlineChatText(run.lines.join('\n'), false) },
      ),
    );
}
