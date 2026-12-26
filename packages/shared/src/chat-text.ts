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

/** Longer than this, a paragraph is something to read, not a quick text. */
const BUBBLE_MAX_CHARS = 280;
const MAX_BUBBLES = 3;

/**
 * One reply as the bubbles it is shown in: each short paragraph gets its own, like a friend hitting
 * send twice. Lists, code, headings, tables and long answers stay whole in one bubble. It is still
 * one message: it is stored, copied, held and replied to as one.
 */
export function splitChatBubbles(text: string): string[] {
  const parts = text
    .replace(/\r\n/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  const plain = parts.every(
    (part) =>
      part.length <= BUBBLE_MAX_CHARS &&
      !/```|^#{1,6}\s|^\s*\|/m.test(part) &&
      splitChatLinesIntoBlocks(part.split('\n')).every((block) => block.kind === 'paragraph'),
  );
  return parts.length > 1 && parts.length <= MAX_BUBBLES && plain ? parts : [text];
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
