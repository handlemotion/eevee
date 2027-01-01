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

const GOOGLE_MAPS_HOST_RE = /^maps\.google\.[a-z.]{2,}$/i;
const GOOGLE_MAIN_HOST_RE = /^(?:www\.)?google\.[a-z.]{2,}$/i;
const APPLE_MAPS_HOST_RE = /^(?:beta\.)?maps\.apple\.com$/i;

function parseHttpUrlParts(rawUrl: string): { host: string; pathname: string; search: string } | null {
  const trimmed = rawUrl.trim();
  const match = /^https?:\/\/([^/?#\s]+)([^?#\s]*)(\?[^#\s]*)?/i.exec(trimmed);
  if (!match) return null;
  const authority = match[1]!;
  if (authority.includes('@')) return null;
  const host = authority.replace(/:\d+$/, '').toLowerCase();
  return { host, pathname: match[2] ?? '', search: match[3] ?? '' };
}

/** True for Google Maps and Apple Maps links (place, search, directions, or shortlinks). */
export function isMapUrl(rawUrl: string): boolean {
  return mapProviderName(rawUrl) !== null;
}

/** True for Google Maps short redirect links (`maps.app.goo.gl/...`, `goo.gl/maps/...`). */
export function isMapShortUrl(rawUrl: string): boolean {
  const parts = parseHttpUrlParts(rawUrl);
  if (!parts) return false;
  return (
    parts.host === 'maps.app.goo.gl' ||
    (parts.host === 'goo.gl' && /^\/maps(?:\/|$)/i.test(parts.pathname))
  );
}

/** Human-readable provider label for supported map URLs, or `null` for non-map links. */
export function mapProviderName(rawUrl: string): 'Google Maps' | 'Apple Maps' | null {
  const parts = parseHttpUrlParts(rawUrl);
  if (!parts) return null;
  if (APPLE_MAPS_HOST_RE.test(parts.host)) return 'Apple Maps';
  if (
    GOOGLE_MAPS_HOST_RE.test(parts.host) ||
    parts.host === 'maps.app.goo.gl' ||
    (parts.host === 'goo.gl' && /^\/maps(?:\/|$)/i.test(parts.pathname)) ||
    (GOOGLE_MAIN_HOST_RE.test(parts.host) && /^\/maps(?:\/|$)/i.test(parts.pathname))
  ) {
    return 'Google Maps';
  }
  return null;
}

function decodeQueryValue(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' ')).replace(/\s+/g, ' ').trim();
  } catch {
    return raw.replace(/\+/g, ' ').replace(/\s+/g, ' ').trim();
  }
}

function readQueryParam(search: string, keys: readonly string[]): string | undefined {
  if (!search || search.length <= 1) return undefined;
  const pairs = search.slice(1).split('&');
  for (const key of keys) {
    const prefix = `${key.toLowerCase()}=`;
    for (const pair of pairs) {
      if (pair.toLowerCase().startsWith(prefix)) {
        const value = decodeQueryValue(pair.slice(prefix.length));
        if (value) return value;
      }
    }
  }
  return undefined;
}

/** Best-effort readable place/destination label parsed from a Google/Apple Maps URL. */
export function extractMapLinkTitle(rawUrl: string): string | undefined {
  const parts = parseHttpUrlParts(rawUrl);
  if (!parts || !mapProviderName(rawUrl)) return undefined;

  const fromParam = readQueryParam(parts.search, ['query', 'q', 'destination', 'daddr', 'address']);
  if (fromParam && !/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(fromParam)) {
    return cleanText(fromParam, MAX_TITLE_CHARS);
  }

  const placeMatch = /^\/maps\/place\/([^/]+)/i.exec(parts.pathname);
  if (placeMatch?.[1]) {
    return cleanText(decodeQueryValue(placeMatch[1]), MAX_TITLE_CHARS);
  }

  const dirMatch = /^\/maps\/dir\/[^/]*\/([^/@]+)/i.exec(parts.pathname);
  if (dirMatch?.[1]) {
    return cleanText(decodeQueryValue(dirMatch[1]), MAX_TITLE_CHARS);
  }

  return undefined;
}

/** Builds a universal Google Maps place or directions URL that opens natively on iOS, Android, desktop, and web. */
export function buildGoogleMapsUrl(opts: {
  query?: string;
  placeId?: string;
  latitude?: number;
  longitude?: number;
  destination?: string;
  origin?: string;
  travelMode?: 'driving' | 'walking' | 'transit' | 'bicycling';
}): string | undefined {
  const destination = opts.destination?.trim();
  if (destination) {
    const params: string[] = ['api=1', `destination=${encodeURIComponent(destination)}`];
    const origin = opts.origin?.trim();
    if (origin) params.push(`origin=${encodeURIComponent(origin)}`);
    if (opts.travelMode) params.push(`travelmode=${encodeURIComponent(opts.travelMode)}`);
    return `https://www.google.com/maps/dir/?${params.join('&')}`;
  }

  const query = opts.query?.trim();
  const hasCoords =
    typeof opts.latitude === 'number' &&
    Number.isFinite(opts.latitude) &&
    typeof opts.longitude === 'number' &&
    Number.isFinite(opts.longitude);
  const queryValue = query || (hasCoords ? `${opts.latitude},${opts.longitude}` : '');
  if (!queryValue) return undefined;

  const params: string[] = ['api=1', `query=${encodeURIComponent(queryValue)}`];
  const rawPlaceId = opts.placeId?.trim().replace(/^places\//i, '');
  if (rawPlaceId) params.push(`query_place_id=${encodeURIComponent(rawPlaceId)}`);
  return `https://www.google.com/maps/search/?${params.join('&')}`;
}

/** Subtitle shown under a link card's title on Web, Desktop, and iPhone. */
export function linkCardSubtitle(link: Pick<ChatLinkAttachment, 'url' | 'siteName' | 'description'>): string {
  const provider = mapProviderName(link.url);
  if (provider) {
    const address = link.description?.trim();
    if (!address || address.toLowerCase() === provider.toLowerCase()) return provider;
    return address.toLowerCase().includes(provider.toLowerCase()) ? address : `${address} · ${provider}`;
  }
  const domain = linkHostOf(link.url);
  const rawSite = link.siteName?.trim();
  const site = rawSite && rawSite.toLowerCase() !== domain.toLowerCase() ? rawSite : undefined;
  return site ? `${site} · ${domain}` : domain;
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
