import { faviconCandidates, faviconHost } from '@eevee/shared';

const DAY = 86_400;

/** The site's logo, from the first of its hosts the icon service knows. The service answers misses with a globe and a 404. */
export async function faviconResponse(rawHost: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const host = faviconHost(rawHost);
  for (const candidate of host ? faviconCandidates(host) : []) {
    const res = await fetchImpl(`https://www.google.com/s2/favicons?domain=${candidate}&sz=64`, {
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    const type = res?.headers.get('content-type') ?? '';
    if (!res?.ok || !type.startsWith('image/')) continue;
    return new Response(res.body, {
      headers: { 'content-type': type, 'cache-control': `public, max-age=${7 * DAY}`, 'x-content-type-options': 'nosniff' },
    });
  }
  return new Response(null, { status: 404, headers: { 'cache-control': 'public, max-age=3600' } });
}
