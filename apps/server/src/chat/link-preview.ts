/**
 * Server-side Open Graph / metadata fetcher for Eevee link attachments.
 *
 * Fetches bounded HTML `<head>` bytes with SSRF protection and manual redirect
 * validation (which also resolves Google grounding redirect URLs to canonical
 * destination URLs), then merges scraped OG/Twitter metadata with model-supplied
 * fallback title/description when a storefront blocks automated fetches.
 */

import {
  extractMapLinkTitle,
  isMapShortUrl,
  isMapUrl,
  isSafeHttpUrl,
  linkHostOf,
  mapProviderName,
  MAX_CHAT_LINKS,
  type ChatLinkAttachment,
} from '@eevee/shared';

const DEFAULT_TIMEOUT_MS = 2_800;
const MAX_REDIRECTS = 4;
const MAX_HTML_BYTES = 65_536;
const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 128;

const BOT_WALL_TITLE_RE =
  /^(?:robot check|just a moment\.{0,3}|access denied|attention required!?|403 forbidden|404 not found|page not found|are you a human\??|security check|captcha|verify you are human|pardon our interruption|blocked)$/i;

export interface LinkAttachmentInput {
  url: string;
  title?: string;
  description?: string;
}

export interface ParsedOpenGraph {
  title?: string;
  description?: string;
  siteName?: string;
  imageUrl?: string;
  faviconUrl?: string;
}

interface CacheEntry {
  finalUrl: string;
  og: ParsedOpenGraph;
  expiresAt: number;
}

const previewCache = new Map<string, CacheEntry>();

export function clearLinkPreviewCache(): void {
  previewCache.clear();
}

function isPrivateOrBlockedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return true;
  }

  // IPv4 literal checks (loopback, RFC1918, link-local/metadata, CGNAT, unspecified)
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }

  // IPv6 literal checks (unique local, link-local, IPv4-mapped)
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:')
    ) {
      return true;
    }
  }

  return false;
}

export function isSafePublicFetchUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return !isPrivateOrBlockedHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/gi, (entity) => {
      switch (entity.toLowerCase()) {
        case '&amp;':
          return '&';
        case '&lt;':
          return '<';
        case '&gt;':
          return '>';
        case '&quot;':
          return '"';
        case '&apos;':
        case '&#39;':
          return "'";
        case '&nbsp;':
          return ' ';
        default:
          return entity;
      }
    });
}

function cleanMetaText(raw: string | undefined, maxChars: number): string | undefined {
  if (!raw) return undefined;
  const decoded = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
  if (!decoded) return undefined;
  return decoded.length > maxChars ? `${decoded.slice(0, maxChars - 1).trimEnd()}…` : decoded;
}

function parseTagAttributes(tagBody: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const m of tagBody.matchAll(attrRe)) {
    const key = m[1]!.toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

function resolveAssetUrl(raw: string | undefined, baseUrl: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeHtmlEntities(raw).trim();
  if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('javascript:')) return undefined;
  try {
    const resolved = new URL(cleaned, baseUrl).toString();
    return isSafePublicFetchUrl(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function parseOpenGraphHtml(html: string, baseUrl: string): ParsedOpenGraph {
  const headEnd = html.search(/<\/head>/i);
  const slice = headEnd !== -1 ? html.slice(0, headEnd + 7) : html.slice(0, MAX_HTML_BYTES);

  const metaByKey = new Map<string, string>();
  for (const m of slice.matchAll(/<meta\b([^>]*?)>/gi)) {
    const attrs = parseTagAttributes(m[1] ?? '');
    const key = (attrs.property || attrs.name || '').trim().toLowerCase();
    const content = attrs.content?.trim();
    if (key && content && !metaByKey.has(key)) {
      metaByKey.set(key, content);
    }
  }

  let faviconHref: string | undefined;
  let appleTouchHref: string | undefined;
  for (const m of slice.matchAll(/<link\b([^>]*?)>/gi)) {
    const attrs = parseTagAttributes(m[1] ?? '');
    const rel = (attrs.rel ?? '').toLowerCase();
    const href = attrs.href?.trim();
    if (!href) continue;
    if (!appleTouchHref && /\bapple-touch-icon\b/.test(rel)) {
      appleTouchHref = href;
    } else if (!faviconHref && /\bicon\b/.test(rel)) {
      faviconHref = href;
    }
  }

  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(slice)?.[1];
  const rawTitle =
    cleanMetaText(metaByKey.get('og:title'), 180) ??
    cleanMetaText(metaByKey.get('twitter:title'), 180) ??
    cleanMetaText(titleTag, 180);

  if (rawTitle && BOT_WALL_TITLE_RE.test(rawTitle)) {
    return {};
  }

  const description =
    cleanMetaText(metaByKey.get('og:description'), 280) ??
    cleanMetaText(metaByKey.get('twitter:description'), 280) ??
    cleanMetaText(metaByKey.get('description'), 280);

  const siteName =
    cleanMetaText(metaByKey.get('og:site_name'), 80) ??
    cleanMetaText(metaByKey.get('application-name'), 80);

  const imageUrl =
    resolveAssetUrl(metaByKey.get('og:image:secure_url'), baseUrl) ??
    resolveAssetUrl(metaByKey.get('og:image'), baseUrl) ??
    resolveAssetUrl(metaByKey.get('og:image:url'), baseUrl) ??
    resolveAssetUrl(metaByKey.get('twitter:image'), baseUrl) ??
    resolveAssetUrl(metaByKey.get('twitter:image:src'), baseUrl);

  const faviconUrl =
    resolveAssetUrl(appleTouchHref, baseUrl) ??
    resolveAssetUrl(faviconHref, baseUrl);

  return {
    ...(rawTitle ? { title: rawTitle } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(faviconUrl ? { faviconUrl } : {}),
  };
}

async function readBoundedHtml(res: Response): Promise<string> {
  if (!res.body) {
    return (await res.text().catch(() => '')).slice(0, MAX_HTML_BYTES);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let html = '';
  let bytes = 0;
  try {
    while (bytes < MAX_HTML_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      html += decoder.decode(value, { stream: true });
      if (/<\/head>/i.test(html)) break;
    }
    html += decoder.decode();
  } catch {
    // Return whatever head bytes were already buffered.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed streams.
    }
    reader.releaseLock();
  }
  return html;
}

function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return fetchImpl && fetchImpl !== globalThis.fetch
    ? fetchImpl(input, init)
    : globalThis.fetch(input, init);
}

async function fetchOgMetadata(
  initialUrl: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; bypassCache?: boolean; now?: number },
): Promise<{ finalUrl: string; og: ParsedOpenGraph }> {
  const now = opts?.now ?? Date.now();
  const cacheKey = initialUrl.trim();
  if (!opts?.bypassCache) {
    const cached = previewCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { finalUrl: cached.finalUrl, og: cached.og };
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let currentUrl = cacheKey;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isSafePublicFetchUrl(currentUrl)) {
        return { finalUrl: cacheKey, og: {} };
      }
      const res = await invokeFetch(opts?.fetchImpl, currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9,es;q=0.8',
          'user-agent': 'Mozilla/5.0 (compatible; Eevee/1.0; +https://eevee.work)',
        },
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        try {
          await res.body?.cancel();
        } catch {}
        if (!location) break;
        try {
          const nextUrl = new URL(location, currentUrl).toString();
          if (!isSafePublicFetchUrl(nextUrl)) break;
          currentUrl = nextUrl;
          continue;
        } catch {
          break;
        }
      }

      if (!res.ok) {
        try {
          await res.body?.cancel();
        } catch {}
        return { finalUrl: currentUrl, og: {} };
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
        try {
          await res.body?.cancel();
        } catch {}
        return { finalUrl: currentUrl, og: {} };
      }

      const html = await readBoundedHtml(res);
      const og = parseOpenGraphHtml(html, currentUrl);
      if (!opts?.bypassCache) {
        if (previewCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = previewCache.keys().next().value;
          if (oldest !== undefined) previewCache.delete(oldest);
        }
        previewCache.set(cacheKey, { finalUrl: currentUrl, og, expiresAt: now + CACHE_TTL_MS });
      }
      return { finalUrl: currentUrl, og };
    }
  } catch {
    // Timeout or network failure: return graceful fallback with the original/last URL.
  } finally {
    clearTimeout(timer);
  }

  return { finalUrl: currentUrl, og: {} };
}

/** A page that asks for a login, such as login.aliexpress.com or /signin. */
function isSignInPage(rawUrl: string): boolean {
  const { hostname, pathname } = new URL(rawUrl);
  return /^(login|signin|passport|accounts?|auth|sso)\./i.test(hostname) || /\/(login|log-in|signin|sign-in)(\/|\.|$)/i.test(pathname);
}

function significantWords(text: string): Set<string> {
  const plain = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return new Set(plain.match(/[\p{L}\p{N}]{4,}/gu) ?? []);
}

/**
 * Words the user asked for that the model put in the link's title but the page itself never says,
 * such as "manacar" on the page of Cinemex Rosario. Empty when the page looks right.
 */
export function wordsMissingFromPage(claimedTitle: string, page: ChatLinkAttachment, userText: string): string[] {
  const asked = significantWords(userText);
  let address = page.url;
  try {
    address = decodeURIComponent(page.url);
  } catch {
    // Keep the raw address.
  }
  const onPage = significantWords(`${page.title} ${page.description ?? ''} ${address}`);
  return [...significantWords(claimedTitle)].filter((word) => asked.has(word) && !onPage.has(word));
}

function stableLinkId(url: string, index: number): string {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i += 1) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `link-${index + 1}-${(hash >>> 0).toString(36)}`;
}

async function resolveMapShortRedirect(
  initialUrl: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let currentUrl = initialUrl.trim();
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isSafePublicFetchUrl(currentUrl)) return initialUrl;
      const res = await invokeFetch(opts?.fetchImpl, currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; Eevee/1.0; +https://eevee.work)',
        },
        signal: controller.signal,
      });
      try {
        await res.body?.cancel();
      } catch {}
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) break;
        try {
          const nextUrl = new URL(location, currentUrl).toString();
          if (!isSafePublicFetchUrl(nextUrl)) break;
          currentUrl = nextUrl;
          continue;
        } catch {
          break;
        }
      }
      break;
    }
  } catch {
    // Keep the last valid URL on timeout/network failure.
  } finally {
    clearTimeout(timer);
  }
  return currentUrl;
}

function buildMapLinkAttachment(
  url: string,
  index: number,
  fallbackTitle: string | undefined,
  fallbackDescription: string | undefined,
): ChatLinkAttachment {
  const provider = mapProviderName(url) ?? linkHostOf(url);
  const title = fallbackTitle || extractMapLinkTitle(url) || provider;
  const description =
    fallbackDescription &&
    fallbackDescription.toLowerCase() !== title.toLowerCase() &&
    fallbackDescription.toLowerCase() !== provider.toLowerCase()
      ? fallbackDescription
      : undefined;
  return {
    id: stableLinkId(url, index),
    url,
    title,
    ...(description ? { description } : {}),
    siteName: provider,
  };
}

/**
 * Resolves 1..6 candidate links into rich `ChatLinkAttachment` cards with Open Graph metadata.
 * Always falls back gracefully to model-supplied title/description + hostname when a page
 * blocks bots or times out.
 *
 * Map links (Google Maps / Apple Maps) skip generic OG scraping so place titles and street
 * addresses are never overwritten by generic "Google Maps" boilerplate or datacenter-IP thumbnails.
 */
export async function resolveChatLinkAttachments(
  inputs: readonly LinkAttachmentInput[],
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; bypassCache?: boolean; now?: number },
): Promise<ChatLinkAttachment[]> {
  const deduped: LinkAttachmentInput[] = [];
  const seen = new Set<string>();
  for (const item of inputs) {
    if (deduped.length >= MAX_CHAT_LINKS) break;
    if (!item || typeof item.url !== 'string') continue;
    const url = item.url.trim();
    if (!isSafePublicFetchUrl(url)) continue;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      url,
      ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
      ...(typeof item.description === 'string' && item.description.trim() ? { description: item.description.trim() } : {}),
    });
  }
  if (deduped.length === 0) return [];

  const resolved = await Promise.all(
    deduped.map(async (item, index): Promise<ChatLinkAttachment> => {
      const fallbackTitle = cleanMetaText(item.title, 180);
      const fallbackDescription = cleanMetaText(item.description, 280);
      if (isMapUrl(item.url)) {
        const resolvedMapUrl = isMapShortUrl(item.url)
          ? await resolveMapShortRedirect(item.url, opts)
          : item.url;
        const finalMapUrl = isSafePublicFetchUrl(resolvedMapUrl) ? resolvedMapUrl : item.url;
        return buildMapLinkAttachment(finalMapUrl, index, fallbackTitle, fallbackDescription);
      }

      const page = await fetchOgMetadata(item.url, opts);
      // A shop that sends our fetch to its login still shows the product to the user: keep the link we were given.
      const walled = isSafePublicFetchUrl(page.finalUrl) && isSignInPage(page.finalUrl) && !isSignInPage(item.url);
      const og: ParsedOpenGraph = walled ? {} : page.og;
      const url = !walled && isSafePublicFetchUrl(page.finalUrl) ? page.finalUrl : item.url;
      if (isMapUrl(url)) {
        return buildMapLinkAttachment(url, index, fallbackTitle, fallbackDescription);
      }
      const host = linkHostOf(url);
      const title = og.title || fallbackTitle || host;
      const description = og.description || fallbackDescription;
      const siteName = og.siteName || host;

      return {
        id: stableLinkId(url, index),
        url,
        title,
        ...(description && description !== title ? { description } : {}),
        ...(siteName ? { siteName } : {}),
        ...(og.imageUrl ? { imageUrl: og.imageUrl } : {}),
        ...(og.faviconUrl ? { faviconUrl: og.faviconUrl } : {}),
      };
    }),
  );

  // Deduplicate again in case two redirect URLs resolved to the same canonical destination.
  const finalSeen = new Set<string>();
  return resolved.filter((link) => {
    const key = link.url.toLowerCase();
    if (finalSeen.has(key)) return false;
    finalSeen.add(key);
    return true;
  });
}
