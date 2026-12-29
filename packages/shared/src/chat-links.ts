/**
 * Link preview attachments (`meta.links`) sent by Eevee so URLs render as rich OG cards
 * below the message bubble instead of cluttering inline chat text.
 */

export interface ChatLinkAttachment {
  id: string;
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  imageUrl?: string;
  faviconUrl?: string;
}

export const MAX_CHAT_LINKS = 6;

const MAX_URL_CHARS = 2048;
const MAX_TITLE_CHARS = 180;
const MAX_DESCRIPTION_CHARS = 280;
const MAX_SITE_NAME_CHARS = 80;

const HTTP_URL_RE = /^https?:\/\/([^/?#\s]+)(?:[/?#][^\s]*)?$/i;

export function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return false;
  const match = HTTP_URL_RE.exec(trimmed);
  if (!match) return false;
  const authority = match[1]!;
  // Reject embedded credentials (user:pass@host) and empty hostnames.
  if (authority.includes('@')) return false;
  const host = authority.replace(/:\d+$/, '');
  return host.length > 0 && !/[\s<>"]/.test(host);
}

export function linkHostOf(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const match = /^(?:https?:\/\/)?([^/?#\s]+)/i.exec(trimmed);
  if (!match) return trimmed;
  const host = match[1]!.replace(/^[^@]*@/, '').replace(/:\d+$/, '');
  return host.replace(/^www\./i, '') || trimmed;
}

/**
 * Visible words for an inline link inside a message bubble: keeps explicit markdown link labels
 * as written, and strips scheme, leading `www.`, and a trailing slash when the text is the URL.
 */
export function inlineLinkLabel(text: string, url: string): string {
  const words = text.trim();
  const bare = (s: string) =>
    s
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/$/, '');
  if (!words) return bare(url);
  return /^https?:\/\//i.test(words) && bare(words) === bare(url) ? bare(url) : words;
}

function cleanText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1).trimEnd()}…` : collapsed;
}

/** Validates and normalizes `meta.links` from SSE streams, API writes, or stored messages. */
export function parseChatLinks(raw: unknown): ChatLinkAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: ChatLinkAttachment[] = [];
  const seenUrls = new Set<string>();

  for (const item of raw) {
    if (out.length >= MAX_CHAT_LINKS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (!isSafeHttpUrl(obj.url)) continue;
    const url = obj.url.trim();
    const dedupeKey = url.toLowerCase();
    if (seenUrls.has(dedupeKey)) continue;
    seenUrls.add(dedupeKey);

    const host = linkHostOf(url);
    const id = cleanText(obj.id, 128) ?? `link-${out.length + 1}-${host.slice(0, 32)}`;
    const title = cleanText(obj.title, MAX_TITLE_CHARS) ?? host;
    const description = cleanText(obj.description, MAX_DESCRIPTION_CHARS);
    const siteName = cleanText(obj.siteName, MAX_SITE_NAME_CHARS);
    const imageUrl = isSafeHttpUrl(obj.imageUrl) ? obj.imageUrl.trim() : undefined;
    const faviconUrl = isSafeHttpUrl(obj.faviconUrl) ? obj.faviconUrl.trim() : undefined;

    out.push({
      id,
      url,
      title,
      ...(description ? { description } : {}),
      ...(siteName ? { siteName } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(faviconUrl ? { faviconUrl } : {}),
    });
  }

  return out;
}
