import type { MusicConfig } from '../config.js';
import { CiderClient, type SpeakerMediaAction } from './cider.js';
import { MacOsMusicClient } from './macos-music.js';

export type ActiveMusicBackend = 'cider' | 'macos-music' | 'none';

export class MusicController {
  private readonly cider: CiderClient;
  private readonly macos: MacOsMusicClient;

  constructor(private readonly config: MusicConfig, fetchImpl?: typeof fetch) {
    this.cider = new CiderClient({
      baseUrl: config.ciderUrl,
      token: config.ciderToken,
      storefront: config.storefront,
      fetchImpl,
    });
    this.macos = new MacOsMusicClient(config.storefront);
  }

  async resolveBackend(): Promise<ActiveMusicBackend> {
    if (this.config.backend === 'disabled') return 'none';
    if (this.config.backend === 'cider') return 'cider';
    if (this.config.backend === 'macos-music') {
      return this.macos.isSupported() ? 'macos-music' : 'none';
    }

    // 'auto': prefer Cider (works on Windows, Linux, and LAN-targeted PCs), else macOS Music.app.
    if (await this.cider.isReachable()) return 'cider';
    if (this.macos.isSupported()) return 'macos-music';
    return 'none';
  }

  async getStatusSummary(): Promise<Record<string, unknown>> {
    const ciderReachable = this.config.backend !== 'disabled' && (await this.cider.isReachable());
    const active = await this.resolveBackend();
    return {
      configuredMode: this.config.backend,
      activeBackend: active,
      defaultTarget: this.config.defaultTarget,
      ciderUrl: this.config.ciderUrl,
      ciderReachable,
      macosMusicAvailable: this.macos.isSupported(),
    };
  }

  async playQuery(query: string, kind: 'song' | 'album' = 'song'): Promise<Record<string, unknown>> {
    const backend = await this.resolveBackend();
    if (backend === 'cider') {
      const { match } = await this.cider.playQuery(query, kind);
      return {
        backend: 'cider',
        target: 'speaker',
        playing: true,
        title: match.title,
        artist: match.artist,
        album: match.album,
        id: match.id,
      };
    }
    if (backend === 'macos-music') {
      const res = await this.macos.playQuery(query, kind);
      return {
        backend: 'macos-music',
        target: 'speaker',
        ...res,
      };
    }
    throw new Error(
      `No speaker music backend is reachable. Start Cider (RPC enabled on ${this.config.ciderUrl}) on your Windows/Linux PC, or run on macOS with Apple Music.`,
    );
  }

  async control(action: SpeakerMediaAction): Promise<Record<string, unknown>> {
    const backend = await this.resolveBackend();
    if (backend === 'cider') {
      await this.cider.control(action);
      return { backend: 'cider', target: 'speaker', action, ok: true };
    }
    if (backend === 'macos-music') {
      await this.macos.control(action);
      return { backend: 'macos-music', target: 'speaker', action, ok: true };
    }
    throw new Error(`No speaker music backend is reachable at ${this.config.ciderUrl}.`);
  }

  async setVolume(volumePercent: number): Promise<Record<string, unknown>> {
    const backend = await this.resolveBackend();
    const clamped = Math.max(0, Math.min(100, Math.round(volumePercent)));
    if (backend === 'cider') {
      await this.cider.setVolume(clamped);
      return { backend: 'cider', target: 'speaker', volume: clamped, ok: true };
    }
    if (backend === 'macos-music') {
      await this.macos.setVolume(clamped);
      return { backend: 'macos-music', target: 'speaker', volume: clamped, ok: true };
    }
    throw new Error(`No speaker music backend is reachable at ${this.config.ciderUrl}.`);
  }

  async nowPlaying(): Promise<Record<string, unknown>> {
    const backend = await this.resolveBackend();
    if (backend === 'cider') {
      return { backend: 'cider', target: 'speaker', ...(await this.cider.nowPlaying()) };
    }
    if (backend === 'macos-music') {
      return { backend: 'macos-music', target: 'speaker', ...(await this.macos.nowPlaying()) };
    }
    return { backend: 'none', message: 'No music player currently reachable.' };
  }
}
