import { searchAppleMusicCatalog, type CatalogMatch } from './itunes-search.js';

export type SpeakerMediaAction =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'next'
  | 'previous'
  | 'stop';

export interface CiderClientOptions {
  baseUrl: string;
  token?: string;
  storefront?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Client for Cider's local RPC API (default http://127.0.0.1:10767).
 * Works on Windows, macOS, and Linux — or across your LAN to a Windows PC running Cider.
 */
export class CiderClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: CiderClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.options.token) {
      out.apptoken = this.options.token;
    }
    return out;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs = 5_000,
  ): Promise<unknown> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Cider API ${path} failed (${res.status}): ${text.slice(0, 200)}`);
    }
    if (!text.trim()) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.request('GET', '/api/v1/playback/active', undefined, 1_500);
      return true;
    } catch {
      return false;
    }
  }

  async nowPlaying(): Promise<Record<string, unknown>> {
    const data = await this.request('GET', '/api/v1/playback/now-playing');
    if (typeof data === 'object' && data !== null) {
      return data as Record<string, unknown>;
    }
    return { nowPlaying: data };
  }

  async playQuery(
    query: string,
    kind: 'song' | 'album' = 'song',
  ): Promise<{ match: CatalogMatch; response: unknown }> {
    const match = await searchAppleMusicCatalog(query, {
      kind,
      storefront: this.options.storefront,
      fetchImpl: this.fetchFn,
    });

    if (!match) {
      throw new Error(`No Apple Music ${kind} found for "${query}".`);
    }

    const ciderType = match.kind === 'album' ? 'albums' : 'songs';
    const response = await this.request('POST', '/api/v1/playback/play-item', {
      type: ciderType,
      id: match.id,
    });

    return { match, response };
  }

  async control(action: SpeakerMediaAction): Promise<unknown> {
    const pathMap: Record<SpeakerMediaAction, string> = {
      play: '/api/v1/playback/play',
      pause: '/api/v1/playback/pause',
      toggle: '/api/v1/playback/playpause',
      next: '/api/v1/playback/next',
      previous: '/api/v1/playback/previous',
      stop: '/api/v1/playback/stop',
    };
    return this.request('POST', pathMap[action]);
  }

  async setVolume(volumePercent: number): Promise<unknown> {
    const normalized = Math.max(0, Math.min(100, volumePercent)) / 100;
    return this.request('POST', '/api/v1/playback/volume', { volume: normalized });
  }
}
