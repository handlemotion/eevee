/**
 * Global high-signal feed registry, zero-dependency RSS/Atom/JSON parsers,
 * and deterministic entity canonicalization for Eevee's world awareness.
 *
 * Pure module (zero `cloudflare:workers` imports).
 */

import type {
  CanonicalWorldEntity,
  RawWorldFeedItem,
  WorldEntityType,
  WorldFeedDefinition,
} from './types.js';

const DEFAULT_FEED_TIMEOUT_MS = 4_500;
const MAX_ITEMS_PER_FEED = 20;
const MAX_FEED_BODY_CHARS = 512_000;

/** Builds a pre-clustered $0 Google News RSS search URL for high-consequence topics. */
export function buildGoogleNewsRssUrl(
  query: string,
  opts: { hl?: string; gl?: string } = {},
): string {
  const hl = opts.hl ?? 'en-US';
  const gl = opts.gl ?? 'US';
  const lang = hl.split('-')[0] ?? 'en';
  const ceid = `${gl}:${lang}`;
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${encodeURIComponent(hl)}&gl=${encodeURIComponent(gl)}&ceid=${encodeURIComponent(ceid)}`;
}

/**
 * Curated $0 high-signal global feed registry.
 *
 * Prioritizes zero-auth structured JSON primary sources (HIBP breaches, CISA KEV,
 * NWS extreme/severe weather alerts, GDACS, official statuspages) plus pre-clustered
 * Google News RSS topic queries and crowd-filtered HN Algolia velocity stories
 * (so we get broad coverage from ~18 lean endpoints instead of babysitting 50+ blogs).
 */
export const DEFAULT_WORLD_FEEDS: readonly WorldFeedDefinition[] = [
  // --- Tier A: Official primary statuspages (incident/outage Atom/JSON feeds) ---
  {
    id: 'status:anthropic',
    name: 'Anthropic Status',
    url: 'https://status.anthropic.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'anthropic', label: 'Anthropic' },
    pollIntervalMinutes: 15,
  },
  {
    id: 'status:openai',
    name: 'OpenAI Status',
    url: 'https://status.openai.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'openai', label: 'OpenAI' },
    pollIntervalMinutes: 15,
  },
  {
    id: 'status:github',
    name: 'GitHub Status',
    url: 'https://www.githubstatus.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'github', label: 'GitHub' },
    pollIntervalMinutes: 15,
  },
  {
    id: 'status:cloudflare',
    name: 'Cloudflare Status',
    url: 'https://www.cloudflarestatus.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'cloudflare', label: 'Cloudflare' },
    pollIntervalMinutes: 15,
  },
  {
    id: 'status:stripe',
    name: 'Stripe Status',
    url: 'https://status.stripe.com/current/full',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'stripe', label: 'Stripe' },
    pollIntervalMinutes: 15,
  },
  {
    id: 'status:vercel',
    name: 'Vercel Status',
    url: 'https://www.vercel-status.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'vercel', label: 'Vercel' },
    pollIntervalMinutes: 20,
  },
  {
    id: 'status:linear',
    name: 'Linear Status',
    url: 'https://linearstatus.com/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'linear', label: 'Linear' },
    pollIntervalMinutes: 20,
  },
  {
    id: 'status:slack',
    name: 'Slack Status',
    url: 'https://status.slack.com/feed/atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'slack', label: 'Slack' },
    pollIntervalMinutes: 20,
  },
  {
    id: 'status:notion',
    name: 'Notion Status',
    url: 'https://status.notion.so/history.atom',
    kind: 'statuspage',
    isPrimarySource: true,
    fixedEntity: { type: 'org', key: 'notion', label: 'Notion' },
    pollIntervalMinutes: 20,
  },

  // --- Tier B: Zero-auth structured primary JSON (breaches, CVEs, extreme weather/disasters) ---
  {
    id: 'security:hibp_breaches',
    name: 'Have I Been Pwned',
    url: 'https://haveibeenpwned.com/api/v3/breaches',
    kind: 'hibp_breaches',
    isPrimarySource: true,
    pollIntervalMinutes: 60,
  },
  {
    id: 'security:cisa_kev',
    name: 'CISA KEV',
    url: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
    kind: 'cisa_kev',
    isPrimarySource: true,
    pollIntervalMinutes: 60,
  },
  {
    id: 'disaster:nws_severe',
    name: 'NWS Severe Alerts',
    url: 'https://api.weather.gov/alerts/active?severity=Extreme,Severe&status=actual&limit=25',
    kind: 'nws_alerts',
    isPrimarySource: true,
    pollIntervalMinutes: 20,
  },
  {
    id: 'disaster:gdacs',
    name: 'GDACS Alerts',
    url: 'https://www.gdacs.org/xml/rss.xml',
    kind: 'disaster_alert',
    isPrimarySource: true,
    pollIntervalMinutes: 30,
  },

  // --- Tier C: Pre-clustered Google News RSS + crowd-filtered HN Algolia velocity ($0) ---
  {
    id: 'gnews:breaches',
    name: 'Google News Breaches',
    url: buildGoogleNewsRssUrl('("data breach" OR "shared user data" OR "users data exposed" OR "security incident") when:1d'),
    kind: 'google_news_rss',
    isPrimarySource: false,
    pollIntervalMinutes: 25,
  },
  {
    id: 'gnews:outages_shocks',
    name: 'Google News Outages & Shocks',
    url: buildGoogleNewsRssUrl('("major outage" OR "service outage" OR "shutting down" OR "pricing change" OR "recall") (tech OR cloud OR AI OR bank OR airline) when:1d'),
    kind: 'google_news_rss',
    isPrimarySource: false,
    pollIntervalMinutes: 30,
  },
  {
    id: 'hn:velocity',
    name: 'Hacker News Top Velocity',
    url: 'https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points>180&hitsPerPage=20',
    kind: 'hn_top',
    isPrimarySource: false,
    pollIntervalMinutes: 25,
  },
  {
    id: 'security:bleepingcomputer',
    name: 'BleepingComputer',
    url: 'https://www.bleepingcomputer.com/feed/',
    kind: 'security_advisory',
    isPrimarySource: false,
    pollIntervalMinutes: 30,
  },
  {
    id: 'rss:arstechnica',
    name: 'Ars Technica',
    url: 'https://feeds.arstechnica.com/arstechnica/index',
    kind: 'breaking_rss',
    isPrimarySource: false,
    pollIntervalMinutes: 30,
  },
];

/** Canonical alias map normalizing domains, products, and OAuth/MCP names to typed entities. */
interface KnownBrandEntry {
  key: string;
  label: string;
  type: WorldEntityType;
  aliases: string[];
  /** Optional related entities (e.g. Claude -> Anthropic). */
  related?: CanonicalWorldEntity[];
}

const KNOWN_BRANDS: readonly KnownBrandEntry[] = [
  {
    key: 'anthropic',
    label: 'Anthropic',
    type: 'org',
    aliases: ['anthropic', 'anthropic.com', 'claude.ai', 'claude', 'claude code', 'claude duet'],
    related: [{ type: 'product', key: 'claude', label: 'Claude' }],
  },
  {
    key: 'openai',
    label: 'OpenAI',
    type: 'org',
    aliases: ['openai', 'openai.com', 'chatgpt', 'chatgpt.com', 'codex'],
    related: [{ type: 'product', key: 'chatgpt', label: 'ChatGPT' }],
  },
  {
    key: 'google',
    label: 'Google',
    type: 'org',
    aliases: ['google', 'google.com', 'gmail', 'gmail.com', 'google workspace', 'google calendar', 'google drive', 'gemini', 'youtube'],
  },
  {
    key: 'github',
    label: 'GitHub',
    type: 'org',
    aliases: ['github', 'github.com', 'githubstatus.com'],
  },
  {
    key: 'cloudflare',
    label: 'Cloudflare',
    type: 'org',
    aliases: ['cloudflare', 'cloudflare.com', 'cloudflarestatus.com'],
  },
  {
    key: 'stripe',
    label: 'Stripe',
    type: 'org',
    aliases: ['stripe', 'stripe.com'],
  },
  {
    key: 'apple',
    label: 'Apple',
    type: 'org',
    aliases: ['apple.com', 'icloud', 'icloud.com', 'app store', 'testflight', 'iphone', 'macos'],
  },
  {
    key: 'vercel',
    label: 'Vercel',
    type: 'org',
    aliases: ['vercel', 'vercel.com'],
  },
  {
    key: 'linear',
    label: 'Linear',
    type: 'org',
    aliases: ['linear.app', 'linear'],
  },
  {
    key: 'slack',
    label: 'Slack',
    type: 'org',
    aliases: ['slack', 'slack.com'],
  },
  {
    key: 'notion',
    label: 'Notion',
    type: 'org',
    aliases: ['notion', 'notion.so', 'notion.site'],
  },
  {
    key: 'figma',
    label: 'Figma',
    type: 'org',
    aliases: ['figma', 'figma.com'],
  },
  {
    key: 'supabase',
    label: 'Supabase',
    type: 'org',
    aliases: ['supabase', 'supabase.com'],
  },
  {
    key: '1password',
    label: '1Password',
    type: 'org',
    aliases: ['1password', '1password.com', 'onepassword'],
  },
  {
    key: 'aws',
    label: 'AWS',
    type: 'org',
    aliases: ['aws', 'amazon web services', 'aws.amazon.com'],
  },
  {
    key: 'microsoft',
    label: 'Microsoft',
    type: 'org',
    aliases: ['microsoft', 'microsoft.com', 'azure', 'outlook', 'office 365'],
  },
  {
    key: 'meta',
    label: 'Meta',
    type: 'org',
    aliases: ['meta.com', 'whatsapp', 'instagram', 'facebook'],
  },
  {
    key: 'fly_io',
    label: 'Fly.io',
    type: 'org',
    aliases: ['fly.io', 'flyio'],
  },
  {
    key: 'planetscale',
    label: 'PlanetScale',
    type: 'org',
    aliases: ['planetscale', 'planetscale.com'],
  },
  {
    key: 'sentry',
    label: 'Sentry',
    type: 'org',
    aliases: ['sentry', 'sentry.io'],
  },
  {
    key: 'datadog',
    label: 'Datadog',
    type: 'org',
    aliases: ['datadog', 'datadoghq.com'],
  },
  {
    key: 'tailscale',
    label: 'Tailscale',
    type: 'org',
    aliases: ['tailscale', 'tailscale.com'],
  },
  {
    key: 'mercury',
    label: 'Mercury',
    type: 'org',
    aliases: ['mercury.com'],
  },
  {
    key: 'brex',
    label: 'Brex',
    type: 'org',
    aliases: ['brex', 'brex.com'],
  },
  {
    key: 'ramp',
    label: 'Ramp',
    type: 'org',
    aliases: ['ramp.com'],
  },
  {
    key: 'coinbase',
    label: 'Coinbase',
    type: 'org',
    aliases: ['coinbase', 'coinbase.com'],
  },
  {
    key: 'paypal',
    label: 'PayPal',
    type: 'org',
    aliases: ['paypal', 'paypal.com', 'venmo'],
  },
  {
    key: 'shopify',
    label: 'Shopify',
    type: 'org',
    aliases: ['shopify', 'shopify.com'],
  },
  {
    key: 'discord',
    label: 'Discord',
    type: 'org',
    aliases: ['discord', 'discord.com'],
  },
  {
    key: 'nvidia',
    label: 'Nvidia',
    type: 'org',
    aliases: ['nvidia', 'nvidia.com', 'nvda'],
  },
];

const BRAND_BY_ALIAS = new Map<string, KnownBrandEntry>();
for (const entry of KNOWN_BRANDS) {
  BRAND_BY_ALIAS.set(entry.key, entry);
  BRAND_BY_ALIAS.set(entry.label.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    BRAND_BY_ALIAS.set(alias.toLowerCase(), entry);
  }
}

/**
 * Common ambiguous English words that must NEVER be auto-matched from bare text
 * without domain/context disambiguation.
 */
const AMBIGUOUS_SINGLE_WORDS = new Set([
  'apple',
  'meta',
  'linear',
  'slack',
  'ramp',
  'mercury',
  'chase',
  'wise',
  'square',
  'block',
  'target',
  'shell',
  'delta',
  'united',
  'frontier',
  'spirit',
  'oracle',
  'zoom',
  'box',
  'spark',
  'craft',
  'loom',
  'arc',
  'ray',
  'fly',
  'render',
]);

export function normalizeEntityKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

/** Extracts a clean root domain (e.g. `app.stripe.com` -> `stripe.com`) from a URL or hostname. */
export function extractRootDomain(rawUrlOrHost: string): string | null {
  const trimmed = rawUrlOrHost.trim();
  if (!trimmed) return null;
  let host = trimmed.toLowerCase();
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    host = new URL(withScheme).hostname.toLowerCase();
  } catch {
    host = host.replace(/^https?:\/\//i, '').split(/[/?#]/)[0] ?? '';
  }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  if (!host || !host.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host === 'localhost') {
    return null;
  }
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  // Handle common two-part public suffixes like co.uk, com.mx, com.au
  const lastTwo = parts.slice(-2).join('.');
  const twoPartTlds = new Set(['co.uk', 'org.uk', 'com.mx', 'com.br', 'com.au', 'co.jp', 'co.in']);
  if (parts.length >= 3 && twoPartTlds.has(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * Resolves a service name, MCP server name, OAuth provider, or URL into canonical
 * typed world entities (e.g. `https://claude.ai` -> `[org:anthropic, product:claude]`).
 */
export function resolveEntitiesFromService(input: {
  name?: string | null;
  url?: string | null;
}): CanonicalWorldEntity[] {
  const out = new Map<string, CanonicalWorldEntity>();
  const add = (e: CanonicalWorldEntity) => {
    const key = normalizeEntityKey(e.key);
    if (!key || key.length < 2) return;
    const composite = `${e.type}:${key}`;
    if (!out.has(composite)) {
      out.set(composite, { type: e.type, key, label: e.label.trim() || key });
    }
  };

  const candidates: string[] = [];
  if (input.url) {
    const root = extractRootDomain(input.url);
    if (root) {
      candidates.push(root);
      const stem = root.split('.')[0];
      if (stem && stem.length >= 3) candidates.push(stem);
    }
  }
  if (input.name) {
    const cleaned = input.name.trim().toLowerCase();
    if (cleaned) {
      candidates.push(cleaned);
      // Also check individual words for names like "Google Calendar", "GitHub MCP", "Claude Code"
      const withoutSuffix = cleaned
        .replace(/\b(mcp|oauth|api|app|cloud|account|login|portal|dashboard|personal|work|prod|dev)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (withoutSuffix && withoutSuffix !== cleaned) candidates.push(withoutSuffix);
    }
  }

  let matchedKnown = false;
  for (const cand of candidates) {
    const hit = BRAND_BY_ALIAS.get(cand);
    if (hit) {
      matchedKnown = true;
      add({ type: hit.type, key: hit.key, label: hit.label });
      for (const rel of hit.related ?? []) add(rel);
    }
  }

  // Fallback: turn an unknown vault/service root domain into an `org` entity (e.g. `acme.com` -> `org:acme`)
  if (!matchedKnown && input.url) {
    const root = extractRootDomain(input.url);
    if (root) {
      const stem = root.split('.')[0] ?? '';
      const genericHosts = new Set([
        'localhost',
        'example',
        'test',
        'workers',
        'pages',
        'herokuapp',
        'appspot',
        'cloudfront',
        'amazonaws',
        'googleusercontent',
        'eevee',
      ]);
      if (stem.length >= 3 && !genericHosts.has(stem)) {
        const label = input.name?.trim() || stem.charAt(0).toUpperCase() + stem.slice(1);
        add({ type: 'org', key: stem, label });
      }
    }
  }

  return [...out.values()];
}

/** Resolves a user location (city/region/country) into normalized `place` entities. */
export function resolveEntitiesFromLocation(location: {
  city?: string | null;
  region?: string | null;
  country?: string | null;
}): CanonicalWorldEntity[] {
  const out: CanonicalWorldEntity[] = [];
  const city = location.city?.trim();
  const country = location.country?.trim();
  if (city && city.length >= 2) {
    out.push({
      type: 'place',
      key: normalizeEntityKey(city),
      label: country ? `${city}, ${country}` : city,
    });
  }
  return out;
}

/**
 * Deterministic brand/entity extractor for headlines and advisories.
 * Only matches unambiguous known brands (or multi-word/domain aliases) to avoid
 * false matches on words like "apple", "meta", "linear", or "slack" unless paired
 * with explicit context or a domain.
 */
export function extractUnambiguousEntitiesFromText(text: string): CanonicalWorldEntity[] {
  const lower = text.toLowerCase();
  const out = new Map<string, CanonicalWorldEntity>();
  const add = (e: CanonicalWorldEntity) => {
    const key = normalizeEntityKey(e.key);
    if (!key) return;
    out.set(`${e.type}:${key}`, { type: e.type, key, label: e.label });
  };

  for (const entry of KNOWN_BRANDS) {
    for (const alias of entry.aliases) {
      const a = alias.toLowerCase();
      if (a.length < 3) continue;
      if (!a.includes('.') && !a.includes(' ') && AMBIGUOUS_SINGLE_WORDS.has(a)) continue;
      const escaped = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
      if (re.test(lower)) {
        add({ type: entry.type, key: entry.key, label: entry.label });
        for (const rel of entry.related ?? []) add(rel);
        break;
      }
    }
  }

  return [...out.values()];
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'");
}

function stripHtml(raw: string): string {
  return decodeXmlEntities(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractXmlTag(block: string, tagNames: string[]): string {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = re.exec(block);
    if (m && m[1]) {
      const cleaned = stripHtml(m[1]);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function extractAtomLink(block: string): string {
  const altRe = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i;
  const altMatch = altRe.exec(block);
  if (altMatch?.[1]) return decodeXmlEntities(altMatch[1]).trim();
  const hrefRe = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i;
  const hrefMatch = hrefRe.exec(block);
  if (hrefMatch?.[1]) return decodeXmlEntities(hrefMatch[1]).trim();
  return extractXmlTag(block, ['link', 'guid']);
}

function parseTimestamp(raw: string, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/** Parses RSS 2.0 or Atom 1.0 XML into normalized `RawWorldFeedItem` records. */
export function parseRssOrAtomFeed(
  xml: string,
  feed: WorldFeedDefinition,
  nowMs = Date.now(),
): RawWorldFeedItem[] {
  const items: RawWorldFeedItem[] = [];
  const trimmed = xml.slice(0, MAX_FEED_BODY_CHARS);

  // Atom `<entry>` blocks
  const atomBlocks = trimmed.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  if (atomBlocks.length > 0) {
    for (const block of atomBlocks.slice(0, MAX_ITEMS_PER_FEED)) {
      const title = extractXmlTag(block, ['title']);
      if (!title) continue;
      const url = extractAtomLink(block);
      const guid = extractXmlTag(block, ['id']) || url || title;
      const summary = extractXmlTag(block, ['summary', 'content']).slice(0, 600);
      const publishedRaw = extractXmlTag(block, ['updated', 'published']);
      items.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: feed.kind,
        isPrimarySource: feed.isPrimarySource,
        guid: guid.slice(0, 240),
        title: title.slice(0, 240),
        summary,
        url: url.slice(0, 500),
        publishedAt: parseTimestamp(publishedRaw, nowMs),
        ...(feed.fixedEntity ? { fixedEntity: feed.fixedEntity } : {}),
      });
    }
    return items;
  }

  // RSS 2.0 `<item>` blocks
  const rssBlocks = trimmed.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const block of rssBlocks.slice(0, MAX_ITEMS_PER_FEED)) {
    const title = extractXmlTag(block, ['title']);
    if (!title) continue;
    const url = extractXmlTag(block, ['link']) || extractAtomLink(block);
    const guid = extractXmlTag(block, ['guid']) || url || title;
    const summary = extractXmlTag(block, ['description', 'content:encoded']).slice(0, 600);
    const publishedRaw = extractXmlTag(block, ['pubDate', 'dc:date', 'updated']);
    items.push({
      feedId: feed.id,
      feedName: feed.name,
      feedKind: feed.kind,
      isPrimarySource: feed.isPrimarySource,
      guid: guid.slice(0, 240),
      title: title.slice(0, 240),
      summary,
      url: url.slice(0, 500),
      publishedAt: parseTimestamp(publishedRaw, nowMs),
      ...(feed.fixedEntity ? { fixedEntity: feed.fixedEntity } : {}),
    });
  }
  return items;
}

/** Parses CISA Known Exploited Vulnerabilities JSON catalog into recent items (last 7 days). */
export function parseCisaKevJson(
  rawJson: string,
  feed: WorldFeedDefinition,
  nowMs = Date.now(),
): RawWorldFeedItem[] {
  try {
    const parsed = JSON.parse(rawJson) as {
      vulnerabilities?: Array<{
        cveID?: string;
        vendorProject?: string;
        product?: string;
        vulnerabilityName?: string;
        dateAdded?: string;
        shortDescription?: string;
        requiredAction?: string;
      }>;
    };
    const vulns = Array.isArray(parsed?.vulnerabilities) ? parsed.vulnerabilities : [];
    const recentCutoff = nowMs - 7 * 24 * 60 * 60_000;
    const out: RawWorldFeedItem[] = [];
    // Catalog is chronological or reverse-chronological; sort newest first.
    const sorted = vulns
      .map((v) => ({ v, ts: v.dateAdded ? Date.parse(v.dateAdded) : 0 }))
      .filter((x) => Number.isFinite(x.ts) && x.ts >= recentCutoff)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, MAX_ITEMS_PER_FEED);

    for (const { v, ts } of sorted) {
      const cve = (v.cveID ?? '').trim();
      const vendor = (v.vendorProject ?? '').trim();
      const product = (v.product ?? '').trim();
      if (!cve || (!vendor && !product)) continue;
      const title = `${vendor} ${product} actively exploited vulnerability (${cve})`.replace(/\s+/g, ' ').trim();
      const summary = [v.vulnerabilityName, v.shortDescription, v.requiredAction]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .join(' — ')
        .slice(0, 600);
      out.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: feed.kind,
        isPrimarySource: true,
        guid: cve,
        title,
        summary,
        url: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(cve)}`,
        publishedAt: ts,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parses Stripe's status JSON endpoint (`https://status.stripe.com/current/full`). */
export function parseStripeStatusJson(
  rawJson: string,
  feed: WorldFeedDefinition,
  nowMs = Date.now(),
): RawWorldFeedItem[] {
  try {
    const parsed = JSON.parse(rawJson) as {
      largestatus?: string;
      message?: string;
      time?: string;
      incidents?: Array<{ id?: string; title?: string; message?: string; status?: string; created?: string }>;
    };
    const items: RawWorldFeedItem[] = [];
    const incidents = Array.isArray(parsed?.incidents) ? parsed.incidents : [];
    for (const inc of incidents.slice(0, 5)) {
      if (!inc?.title) continue;
      items.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: feed.kind,
        isPrimarySource: true,
        guid: inc.id || inc.title,
        title: `Stripe incident: ${inc.title}`.slice(0, 240),
        summary: (inc.message ?? inc.status ?? '').slice(0, 600),
        url: 'https://status.stripe.com/',
        publishedAt: parseTimestamp(inc.created ?? parsed.time ?? '', nowMs),
        ...(feed.fixedEntity ? { fixedEntity: feed.fixedEntity } : {}),
      });
    }
    if (
      items.length === 0 &&
      typeof parsed?.largestatus === 'string' &&
      parsed.largestatus.toLowerCase() !== 'up' &&
      parsed.message
    ) {
      items.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: feed.kind,
        isPrimarySource: true,
        guid: `stripe:${parsed.largestatus}:${parsed.time ?? ''}`,
        title: `Stripe status: ${parsed.largestatus}`,
        summary: parsed.message.slice(0, 600),
        url: 'https://status.stripe.com/',
        publishedAt: parseTimestamp(parsed.time ?? '', nowMs),
        ...(feed.fixedEntity ? { fixedEntity: feed.fixedEntity } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Parses Have I Been Pwned public breach catalog (`GET /api/v3/breaches`, $0, zero auth).
 * Maps each recently added verified breach's `Domain` directly into canonical `org` entities
 * that match Vault/MCP domains 1:1 with zero LLM extraction.
 */
export function parseHibpBreachesJson(
  rawJson: string,
  feed: WorldFeedDefinition,
  nowMs = Date.now(),
): RawWorldFeedItem[] {
  try {
    const parsed = JSON.parse(rawJson) as Array<{
      Name?: string;
      Title?: string;
      Domain?: string;
      BreachDate?: string;
      AddedDate?: string;
      PwnCount?: number;
      Description?: string;
      DataClasses?: string[];
      IsVerified?: boolean;
      IsSpamList?: boolean;
      IsFabricated?: boolean;
    }>;
    if (!Array.isArray(parsed)) return [];
    const recentCutoff = nowMs - 7 * 24 * 60 * 60_000;
    const recent = parsed
      .filter((b) => b && b.IsVerified !== false && !b.IsSpamList && !b.IsFabricated)
      .map((b) => ({
        b,
        addedTs: b.AddedDate ? Date.parse(b.AddedDate) : b.BreachDate ? Date.parse(b.BreachDate) : 0,
      }))
      .filter((x) => Number.isFinite(x.addedTs) && x.addedTs >= recentCutoff)
      .sort((a, b) => b.addedTs - a.addedTs)
      .slice(0, MAX_ITEMS_PER_FEED);

    const out: RawWorldFeedItem[] = [];
    for (const { b, addedTs } of recent) {
      const title = (b.Title ?? b.Name ?? '').trim();
      if (!title) continue;
      const entities = resolveEntitiesFromService({
        name: title,
        url: b.Domain ? `https://${b.Domain}` : null,
      });
      const classes = Array.isArray(b.DataClasses) ? b.DataClasses.slice(0, 5).join(', ') : '';
      const countText =
        typeof b.PwnCount === 'number' && b.PwnCount > 0
          ? `${b.PwnCount.toLocaleString('en-US')} accounts`
          : 'user accounts';
      const summary = `${title} confirmed a data breach affecting ${countText}${classes ? ` (exposed: ${classes})` : ''}.`;
      out.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: 'hibp_breaches',
        isPrimarySource: true,
        guid: `hibp:${b.Name ?? title}:${b.AddedDate ?? b.BreachDate ?? ''}`,
        title: `${title} data breach disclosed`,
        summary: summary.slice(0, 500),
        url: 'https://haveibeenpwned.com/PwnedWebsites',
        publishedAt: addedTs,
        ...(entities.length > 0 ? { extraEntities: entities } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses Hacker News Algolia velocity API (`points>180`, $0, zero auth).
 * Crowd-filtered breaking tech/AI shifts without maintaining dozens of tech blogs.
 */
export function parseHnAlgoliaJson(
  rawJson: string,
  feed: WorldFeedDefinition,
  nowMs = Date.now(),
): RawWorldFeedItem[] {
  try {
    const parsed = JSON.parse(rawJson) as {
      hits?: Array<{
        objectID?: string;
        title?: string;
        url?: string;
        points?: number;
        num_comments?: number;
        created_at_i?: number;
      }>;
    };
    const hits = Array.isArray(parsed?.hits) ? parsed.hits : [];
    const cutoff = nowMs - 48 * 60 * 60_000;
    const out: RawWorldFeedItem[] = [];
    for (const hit of hits.slice(0, MAX_ITEMS_PER_FEED)) {
      const title = (hit.title ?? '').trim();
      if (!title) continue;
      const points = typeof hit.points === 'number' ? hit.points : 0;
      if (points < 180) continue;
      const ts = typeof hit.created_at_i === 'number' ? hit.created_at_i * 1000 : nowMs;
      if (ts < cutoff) continue;
      const url = (hit.url ?? '').trim() || `https://news.ycombinator.com/item?id=${hit.objectID ?? ''}`;
      out.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: 'hn_top',
        isPrimarySource: false,
        guid: `hn:${hit.objectID ?? title}`,
        title: title.slice(0, 240),
        summary: `Trending on Hacker News (${points} points, ${hit.num_comments ?? 0} comments).`,
        url: url.slice(0, 500),
        publishedAt: ts,
        velocityScore: points,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses NWS Active Severe/Extreme Weather & Emergency Alerts GeoJSON ($0, zero auth).
 * Extracts affected cities/areas directly into `place` entities for zero-LLM matching.
 */
export function parseNwsAlertsJson(
  rawJson: string,
  feed: WorldFeedDefinition,
  nowMs = Date.now(),
): RawWorldFeedItem[] {
  try {
    const parsed = JSON.parse(rawJson) as {
      features?: Array<{
        id?: string;
        properties?: {
          id?: string;
          event?: string;
          headline?: string;
          description?: string;
          severity?: string;
          areaDesc?: string;
          sent?: string;
          effective?: string;
          '@id'?: string;
        };
      }>;
    };
    const features = Array.isArray(parsed?.features) ? parsed.features : [];
    const out: RawWorldFeedItem[] = [];
    for (const f of features.slice(0, MAX_ITEMS_PER_FEED)) {
      const p = f?.properties;
      if (!p?.event) continue;
      const sev = (p.severity ?? '').toLowerCase();
      if (sev !== 'extreme' && sev !== 'severe') continue;
      const areaParts = (p.areaDesc ?? '')
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 3 && s.length <= 40)
        .slice(0, 8);
      const placeEntities: CanonicalWorldEntity[] = [];
      const seen = new Set<string>();
      for (const area of areaParts) {
        const key = normalizeEntityKey(area);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        placeEntities.push({ type: 'place', key, label: area });
      }
      const ts = parseTimestamp(p.sent ?? p.effective ?? '', nowMs);
      out.push({
        feedId: feed.id,
        feedName: feed.name,
        feedKind: 'nws_alerts',
        isPrimarySource: true,
        guid: (p.id ?? f.id ?? p.headline ?? p.event).slice(0, 240),
        title: (p.headline ?? `${p.event} (${p.areaDesc ?? 'US'})`).slice(0, 240),
        summary: (p.description ?? p.headline ?? p.event).replace(/\s+/g, ' ').trim().slice(0, 420),
        url: 'https://alerts.weather.gov/',
        publishedAt: ts,
        ...(placeEntities.length > 0 ? { extraEntities: placeEntities } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export interface FetchFeedResult {
  ok: boolean;
  notModified: boolean;
  etag: string | null;
  lastModified: string | null;
  items: RawWorldFeedItem[];
  error?: string;
}

/** Fetches and parses a single feed using conditional HTTP caching headers and a strict timeout. */
export async function fetchWorldFeed(
  feed: WorldFeedDefinition,
  opts: {
    etag?: string | null;
    lastModified?: string | null;
    nowMs?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<FetchFeedResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    'user-agent': 'EeveeWorldPulse/1.0 (+https://eevee.work)',
    accept: 'application/atom+xml, application/rss+xml, application/xml, application/json, text/xml',
  };
  if (opts.etag) headers['if-none-match'] = opts.etag;
  if (opts.lastModified) headers['if-modified-since'] = opts.lastModified;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_FEED_TIMEOUT_MS);
  try {
    const res = await doFetch(feed.url, { headers, signal: controller.signal });
    if (res.status === 304) {
      return {
        ok: true,
        notModified: true,
        etag: res.headers.get('etag') ?? opts.etag ?? null,
        lastModified: res.headers.get('last-modified') ?? opts.lastModified ?? null,
        items: [],
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        notModified: false,
        etag: opts.etag ?? null,
        lastModified: opts.lastModified ?? null,
        items: [],
        error: `HTTP ${res.status}`,
      };
    }
    const body = await res.text();
    const etag = res.headers.get('etag') ?? null;
    const lastModified = res.headers.get('last-modified') ?? null;
    let items: RawWorldFeedItem[];
    if (feed.kind === 'cisa_kev') {
      items = parseCisaKevJson(body, feed, nowMs);
    } else if (feed.kind === 'hibp_breaches') {
      items = parseHibpBreachesJson(body, feed, nowMs);
    } else if (feed.kind === 'hn_top') {
      items = parseHnAlgoliaJson(body, feed, nowMs);
    } else if (feed.kind === 'nws_alerts') {
      items = parseNwsAlertsJson(body, feed, nowMs);
    } else if (feed.id === 'status:stripe' || body.trimStart().startsWith('{')) {
      items = parseStripeStatusJson(body, feed, nowMs);
    } else {
      items = parseRssOrAtomFeed(body, feed, nowMs);
    }
    return { ok: true, notModified: false, etag, lastModified, items };
  } catch (err) {
    return {
      ok: false,
      notModified: false,
      etag: opts.etag ?? null,
      lastModified: opts.lastModified ?? null,
      items: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
