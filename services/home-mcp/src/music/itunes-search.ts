export interface CatalogMatch {
  id: string;
  kind: 'song' | 'album';
  title: string;
  artist: string;
  album?: string;
  url: string;
}

interface ItunesSearchResultItem {
  trackId?: number;
  collectionId?: number;
  trackName?: string;
  collectionName?: string;
  artistName?: string;
  trackViewUrl?: string;
  collectionViewUrl?: string;
}

interface ItunesSearchResponse {
  resultCount?: number;
  results?: ItunesSearchResultItem[];
}

/**
 * Searches the public Apple iTunes/Apple Music catalog API (free, no key required)
 * to resolve a natural-language query into an Apple Music catalog ID and URL.
 */
export async function searchAppleMusicCatalog(
  query: string,
  options: {
    kind?: 'song' | 'album';
    storefront?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<CatalogMatch | null> {
  const fetchFn = options.fetchImpl ?? fetch;
  const kind = options.kind ?? 'song';
  const entity = kind === 'album' ? 'album' : 'song';
  const country = (options.storefront || 'us').toLowerCase();

  const url = new URL('https://itunes.apple.com/search');
  url.searchParams.set('term', query);
  url.searchParams.set('media', 'music');
  url.searchParams.set('entity', entity);
  url.searchParams.set('country', country);
  url.searchParams.set('limit', '5');

  const res = await fetchFn(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  });

  if (!res.ok) {
    throw new Error(`Apple Music catalog search failed with HTTP ${res.status}`);
  }

  const data = (await res.json()) as ItunesSearchResponse;
  const first = data.results?.[0];
  if (!first) return null;

  if (kind === 'album') {
    if (!first.collectionId) return null;
    return {
      id: String(first.collectionId),
      kind: 'album',
      title: first.collectionName || query,
      artist: first.artistName || 'Unknown Artist',
      url: first.collectionViewUrl || `https://music.apple.com/${country}/album/${first.collectionId}`,
    };
  }

  if (!first.trackId) return null;
  return {
    id: String(first.trackId),
    kind: 'song',
    title: first.trackName || query,
    artist: first.artistName || 'Unknown Artist',
    album: first.collectionName,
    url: first.trackViewUrl || `https://music.apple.com/${country}/song/${first.trackId}`,
  };
}
