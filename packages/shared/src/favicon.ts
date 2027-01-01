import { mapProviderName } from './chat-links.js';

/** Suffixes where the next label is a different owner, so the parent's logo would be someone else's. */
const SHARED_SUFFIXES = new Set([
  'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'github.io', 'gitlab.io', 'web.app', 'firebaseapp.com',
  'herokuapp.com', 'onrender.com', 'fly.dev', 'myshopify.com', 'blogspot.com', 'wordpress.com', 'azurewebsites.net',
  'cloudfront.net', 'amazonaws.com',
]);
/** Second-level labels that are registries, not sites: gob.mx, co.uk, com.br. */
const REGISTRY_LABELS = new Set(['com', 'co', 'org', 'net', 'edu', 'ac', 'gob', 'gov', 'go', 'gouv', 'or', 'ne', 'mil']);

function isSharedSuffix(host: string): boolean {
  const labels = host.split('.');
  if (labels.length < 2) return true;
  return SHARED_SUFFIXES.has(host) || (labels.length === 2 && labels[1]!.length === 2 && REGISTRY_LABELS.has(labels[0]!));
}

/** The public host of a URL or bare domain, or null for local and malformed ones. */
export function faviconHost(url: string): string | null {
  const host = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#@]*@)?([^/?#:]+)/i.exec(url.trim())?.[1]?.toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253) return null;
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host) ? host : null;
}

/**
 * Hosts to look for a logo on, best first. The icon service indexes exact hosts, so
 * `www.segiagua.cdmx.gob.mx` misses while `segiagua.cdmx.gob.mx` has one.
 */
export function faviconCandidates(host: string): string[] {
  const out: string[] = [];
  for (let next = host; !isSharedSuffix(next); next = next.slice(next.indexOf('.') + 1)) out.push(next);
  return out.slice(0, 4);
}

/** Path on Eevee's server that answers with the site's logo, or 404 when it has none. */
export function faviconPath(url: string): string | null {
  const provider = mapProviderName(url);
  if (provider === 'Google Maps') return '/v1/favicon/maps.google.com';
  if (provider === 'Apple Maps') return '/v1/favicon/maps.apple.com';
  const host = faviconHost(url);
  return host ? `/v1/favicon/${host}` : null;
}
