import { splitChatLinesIntoBlocks, splitListItemLeadIn } from '@eevee/shared';

export interface TextSpan {
  text: string;
  href?: string;
  bold?: boolean;
  lead?: boolean;
  italic?: boolean;
  code?: boolean;
}

export type TextBlock =
  | { kind: 'paragraph' | 'heading'; spans: TextSpan[] }
  | { kind: 'list'; ordered: boolean; items: TextSpan[][] }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'table'; header: TextSpan[][]; rows: TextSpan[][][] };

const HEADING = /^[ \t]*#{1,6}[ \t]+/;

const TOKEN = new RegExp(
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

/** `styled: false` drops the markers and the styling, which is how chat bubbles read. */
export function parseInline(raw: string, styled: boolean): TextSpan[] {
  const spans: TextSpan[] = [];
  const push = (span: TextSpan) => {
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
  const pushNested = (inner: string, mark: Partial<TextSpan>) => {
    for (const span of parseInline(inner, styled)) push(styled ? { ...span, ...mark } : span);
  };

  let index = 0;
  for (const m of raw.matchAll(TOKEN)) {
    push({ text: raw.slice(index, m.index) });
    index = m.index + m[0].length;
    const [, code, label, url, bare, bold1, bold2, italic1, italic2] = m;
    if (code !== undefined) {
      push(styled ? { text: code, code: true } : { text: code });
    } else if (label !== undefined && url !== undefined) {
      if (/^https?:\/\//i.test(url)) push({ text: label, href: url });
      else push({ text: `${label} (${url})` });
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

function parseListItem(item: string, styled: boolean): TextSpan[] {
  if (!styled) {
    const lead = splitListItemLeadIn(item);
    if (lead) {
      const labelSpans = parseInline(`${lead.label}:`, false).map((s) => ({ ...s, lead: true }));
      const restSpans = parseInline(` ${lead.rest}`, false);
      return [...labelSpans, ...restSpans];
    }
  }
  return parseInline(item, styled);
}

function parseLines(lines: string[], styled: boolean): TextBlock[] {
  return splitChatLinesIntoBlocks(lines).map((block) =>
    block.kind === 'list'
      ? { kind: 'list', ordered: block.ordered, items: block.items.map((item) => parseListItem(item, styled)) }
      : { kind: 'paragraph', spans: parseInline(block.lines.join('\n'), styled) },
  );
}

/** Chat bubbles: paragraphs, simple lists and links. Other markdown is stripped so replies read like texts. */
export function parseChatText(source: string): TextBlock[] {
  return source
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) => parseLines(block.split('\n').map((l) => l.replace(HEADING, '')), false));
}

const tableCells = (line: string) =>
  line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());

/** Task results and documents: adds headings, inline styles, code blocks and tables. */
export function parseMarkdown(source: string): TextBlock[] {
  const out: TextBlock[] = [];
  // Odd-indexed pieces are the fence captures: language, then body.
  const parts = source.replace(/\r\n/g, '\n').split(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g);
  for (let i = 0; i < parts.length; i += 3) {
    for (const rawBlock of (parts[i] ?? '').split(/\n{2,}/)) {
      if (!rawBlock.trim()) continue;
      const lines = rawBlock.replace(/^\n+|\n+$/g, '').split('\n');
      if (lines.length > 1 && lines[0]!.includes('|') && /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(lines[1]!.trim())) {
        const header = tableCells(lines[0]!);
        out.push({
          kind: 'table',
          header: header.map((cell) => parseInline(cell, true)),
          rows: lines
            .slice(2)
            .filter((l) => l.includes('|'))
            .map((l) => {
              const cells = tableCells(l);
              return header.map((_, col) => parseInline(cells[col] ?? '', true));
            }),
        });
        continue;
      }
      if (HEADING.test(lines[0]!)) {
        out.push({ kind: 'heading', spans: parseInline(lines[0]!.replace(HEADING, ''), true) });
        const rest = lines.slice(1).filter((l) => l.trim());
        if (rest.length) out.push(...parseLines(rest, true));
        continue;
      }
      out.push(...parseLines(lines, true));
    }
    const code = parts[i + 2];
    if (code !== undefined) {
      out.push({ kind: 'code', language: parts[i + 1] || 'code', code: code.replace(/\n$/, '') });
    }
  }
  return out;
}

/** Markdown as one run of unformatted text, for a short preview. */
export function plainText(source: string): string {
  return parseChatText(source)
    .flatMap((block) => (block.kind === 'paragraph' ? [block.spans.map((span) => span.text).join('')] : []))
    .join(' ');
}
