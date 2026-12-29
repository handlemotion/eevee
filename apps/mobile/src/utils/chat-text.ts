import {
  parseChatText,
  parseInlineChatText as parseInline,
  splitChatLinesIntoBlocks,
  type ChatTextSpan,
} from '@eevee/shared';

export type TextSpan = ChatTextSpan;

export type TextBlock =
  | { kind: 'paragraph' | 'heading'; spans: TextSpan[] }
  | { kind: 'list'; ordered: boolean; items: TextSpan[][] }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'table'; header: TextSpan[][]; rows: TextSpan[][][] };

const HEADING = /^[ \t]*#{1,6}[ \t]+/;

export { parseChatText, parseInline };

function parseLines(lines: string[], styled: boolean): TextBlock[] {
  return splitChatLinesIntoBlocks(lines).map((block) =>
    block.kind === 'list'
      ? { kind: 'list', ordered: block.ordered, items: block.items.map((item) => parseInline(item, styled)) }
      : { kind: 'paragraph', spans: parseInline(block.lines.join('\n'), styled) },
  );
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
