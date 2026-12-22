/**
 * Safe, lightweight markdown renderer for Eevee's chat stream.
 *
 * Escapes all raw HTML first, then renders fenced code blocks (with language
 * label + Copy button), inline code, headings, bold, italics, links
 * (`data-external-href`), bullet/numbered lists, and paragraphs.
 */

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function renderInline(raw: string): string {
  const codeSpans: string[] = [];
  let text = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  text = escapeHtml(text);

  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
    const safe = sanitizeHref(url.replace(/&amp;/g, '&'));
    if (!safe) return `${label} (${url})`;
    return `<a href="#" data-external-href="${escapeHtml(safe)}">${label}</a>`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');

  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
  text = text.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, '<em>$1</em>');

  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_match, idxStr: string) => codeSpans[Number(idxStr)] ?? '');
  return text;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableBlock(lines: string[]): boolean {
  if (lines.length < 2) return false;
  if (!lines[0]!.includes('|')) return false;
  const sep = lines[1]!.trim();
  return /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(sep);
}

function renderTableBlock(lines: string[]): string {
  const headers = splitTableRow(lines[0]!);
  const bodyLines = lines.slice(2).filter((l) => l.trim().includes('|'));
  const th = headers.map((h) => `<th>${renderInline(h)}</th>`).join('');
  const rows = bodyLines
    .map((line) => {
      const cells = splitTableRow(line);
      return `<tr>${headers.map((_h, idx) => `<td>${renderInline(cells[idx] ?? '')}</td>`).join('')}</tr>`;
    })
    .join('');
  return `<div class="md-table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function renderChatMarkdown(source: string): string {
  if (!source) return '';

  const normalized = source.replace(/\r\n/g, '\n');
  const codeBlocks: string[] = [];

  const withoutFences = normalized.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, (_match, lang: string, body: string) => {
    const idx = codeBlocks.length;
    const cleanLang = (lang || 'code').trim();
    const cleanBody = body.replace(/\n$/, '');
    codeBlocks.push(
      `<div class="md-code-block">` +
        `<div class="md-code-header">` +
          `<span>${escapeHtml(cleanLang)}</span>` +
          `<button type="button" class="md-code-copy" data-copy-code="${idx}">Copy</button>` +
        `</div>` +
        `<pre><code>${escapeHtml(cleanBody)}</code></pre>` +
      `</div>`,
    );
    return `\n\u0000BLOCK${idx}\u0000\n`;
  });

  const blocks = withoutFences.split(/\n{2,}/);
  const out: string[] = [];

  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;

    const fenceOnly = /^\u0000BLOCK(\d+)\u0000$/.exec(block);
    if (fenceOnly) {
      out.push(codeBlocks[Number(fenceOnly[1])] ?? '');
      continue;
    }

    const lines = block.split('\n');

    if (isTableBlock(lines)) {
      out.push(renderTableBlock(lines));
      continue;
    }

    if (/^#{1,6}\s+/.test(lines[0]!)) {
      const content = lines[0]!.replace(/^#{1,6}\s+/, '');
      out.push(`<p class="md-heading">${renderInline(content)}</p>`);
      const rest = lines.slice(1).filter((l) => l.trim().length > 0);
      if (rest.length > 0) {
        if (rest.every((l) => /^\s*[-*]\s+/.test(l))) {
          const items = rest
            .map((l) => `<li>${renderInline(l.replace(/^\s*[-*]\s+/, ''))}</li>`)
            .join('');
          out.push(`<ul>${items}</ul>`);
        } else if (rest.every((l) => /^\s*\d+\.\s+/.test(l))) {
          const items = rest
            .map((l) => `<li>${renderInline(l.replace(/^\s*\d+\.\s+/, ''))}</li>`)
            .join('');
          out.push(`<ol>${items}</ol>`);
        } else {
          out.push(`<p>${rest.map((l) => renderInline(l)).join('<br>')}</p>`);
        }
      }
      continue;
    }

    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      const items = lines
        .map((l) => `<li>${renderInline(l.replace(/^\s*[-*]\s+/, ''))}</li>`)
        .join('');
      out.push(`<ul>${items}</ul>`);
      continue;
    }

    if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
      const items = lines
        .map((l) => `<li>${renderInline(l.replace(/^\s*\d+\.\s+/, ''))}</li>`)
        .join('');
      out.push(`<ol>${items}</ol>`);
      continue;
    }

    const renderedLines = lines.map((line) => {
      const inlineFence = /^\u0000BLOCK(\d+)\u0000$/.exec(line.trim());
      if (inlineFence) return codeBlocks[Number(inlineFence[1])] ?? '';
      return renderInline(line);
    });
    if (renderedLines.some((l) => l.startsWith('<div class="md-code-block">'))) {
      out.push(renderedLines.join(''));
    } else {
      out.push(`<p>${renderedLines.join('<br>')}</p>`);
    }
  }

  return out.join('');
}

function renderPlainInline(raw: string): string {
  // Strip inline code backticks, bold, and italic markers so chat bubbles never
  // show heavy markdown styling even for older messages in history.
  let cleaned = raw
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, '$1')
    .replace(/(?<!\w)_(?!\s)([^_\n]+?)(?<!\s)_(?!\w)/g, '$1');

  const links: string[] = [];
  // Convert markdown links [label](https://...) to placeholders first
  cleaned = cleaned.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
    const safe = sanitizeHref(url);
    if (!safe) return `${label} (${url})`;
    const idx = links.length;
    links.push(`<a href="#" data-external-href="${escapeHtml(safe)}">${escapeHtml(label)}</a>`);
    return `\u0000LINK${idx}\u0000`;
  });

  // Auto-link bare https:// URLs
  cleaned = cleaned.replace(/https?:\/\/[^\s<>()]+/g, (url) => {
    const trimmed = url.replace(/[.,;:!?]+$/, '');
    const trailing = url.slice(trimmed.length);
    const safe = sanitizeHref(trimmed);
    if (!safe) return url;
    const idx = links.length;
    links.push(`<a href="#" data-external-href="${escapeHtml(safe)}">${escapeHtml(trimmed)}</a>`);
    return `\u0000LINK${idx}\u0000${trailing}`;
  });

  let html = escapeHtml(cleaned);
  html = html.replace(/\u0000LINK(\d+)\u0000/g, (_match, idxStr: string) => links[Number(idxStr)] ?? '');
  return html;
}

const CHAT_TEXT_CACHE_MAX = 500;
const chatTextCache = new Map<string, string>();

/**
 * Plain-text chat bubble renderer: supports paragraphs, line breaks, simple
 * bullet/numbered lists, and clickable links, while stripping bold/italic/
 * heading/inline-code markdown styling so chat replies read like real texts.
 */
export function renderChatText(source: string): string {
  if (!source) return '';

  const cached = chatTextCache.get(source);
  if (cached !== undefined) return cached;

  const normalized = source.replace(/\r\n/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const out: string[] = [];

  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;

    const lines = block.split('\n').map((l) => l.replace(/^[ \t]*#{1,6}[ \t]+/, ''));

    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      const items = lines
        .map((l) => `<li>${renderPlainInline(l.replace(/^\s*[-*]\s+/, ''))}</li>`)
        .join('');
      out.push(`<ul>${items}</ul>`);
      continue;
    }

    if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
      const items = lines
        .map((l) => `<li>${renderPlainInline(l.replace(/^\s*\d+\.\s+/, ''))}</li>`)
        .join('');
      out.push(`<ol>${items}</ol>`);
      continue;
    }

    out.push(`<p>${lines.map((l) => renderPlainInline(l)).join('<br>')}</p>`);
  }

  const html = out.join('');
  if (chatTextCache.size >= CHAT_TEXT_CACHE_MAX) {
    const firstKey = chatTextCache.keys().next().value;
    if (firstKey !== undefined) chatTextCache.delete(firstKey);
  }
  chatTextCache.set(source, html);
  return html;
}
