import type { ChatFileAttachment } from './tasks.js';

// Every runtime that uses this package has these, but its build targets no platform's types.
declare function atob(data: string): string;
declare class TextDecoder {
  decode(bytes: Uint8Array): string;
}

/** Enough lines to fill the card's preview; the rest is only seen by opening the file. */
const PREVIEW_LINES = 24;

const HEADING = /^\s{0,3}#{1,6}\s+/;
const RULE = /^\s*([-*_])\s*(?:\1\s*){2,}$/;

export function isMarkdownFile(file: Pick<ChatFileAttachment, 'mimeType' | 'title'>): boolean {
  return /^text\/(x-)?markdown\b/i.test(file.mimeType) || /\.(md|markdown)$/i.test(file.title);
}

/** An artifact's text: stored as is, or as a base64 data URL when it was uploaded as a file. */
export function artifactText(content: string): string {
  const match = /^data:[^,]*;base64,([\s\S]+)$/i.exec(content);
  if (!match) return content;
  const binary = atob(match[1]!.replace(/\s+/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

function lineKind(line: string): 'heading' | 'bullet' | 'number' | 'table' | 'text' {
  if (HEADING.test(line)) return 'heading';
  if (/^\s*[-*]\s+/.test(line)) return 'bullet';
  if (/^\s*\d+\.\s+/.test(line)) return 'number';
  if (/^\s*\|/.test(line)) return 'table';
  return 'text';
}

/**
 * What a markdown file's chat card shows: its opening heading as the title (else the file name),
 * and the first lines under it. Lists that follow a line of text directly get the blank line the
 * chat's renderers need to see them as lists.
 */
export function markdownPreview(source: string, fileName: string): { title: string; body: string } {
  const lines = source
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '')
    .trim()
    .split('\n');
  let title = fileName.replace(/\.(md|markdown)$/i, '');
  if (HEADING.test(lines[0]!)) {
    title = lines.shift()!.replace(HEADING, '').replace(/\s+#+\s*$/, '').replace(/\*\*|__|`/g, '').trim() || title;
  }

  const out: string[] = [];
  let inFence = false;
  let previous: ReturnType<typeof lineKind> | null = null;
  for (const raw of lines.join('\n').trim().split('\n').slice(0, PREVIEW_LINES)) {
    if (/^\s*```/.test(raw)) {
      if (!inFence && previous) out.push('');
      out.push(raw.trim());
      if (inFence) out.push('');
      inFence = !inFence;
      previous = null;
      continue;
    }
    if (inFence) {
      out.push(raw);
      continue;
    }
    const line = RULE.test(raw) ? '' : raw.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    if (!line.trim()) {
      out.push('');
      previous = null;
      continue;
    }
    const kind = lineKind(line);
    if (previous && (kind !== previous || kind === 'heading')) out.push('');
    out.push(line);
    previous = kind;
  }
  if (inFence) out.push('```');
  return { title, body: out.join('\n').trim() };
}
