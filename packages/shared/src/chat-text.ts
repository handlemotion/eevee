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
