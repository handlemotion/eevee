import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { searchAppleMusicCatalog, type CatalogMatch } from './itunes-search.js';
import type { SpeakerMediaAction } from './cider.js';

const execFileAsync = promisify(execFile);

/** Escapes a string literal safely for AppleScript double-quoted strings. */
function escapeAppleScript(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function runAppleScript(script: string): Promise<string> {
  const { stdout } = await execFileAsync('osascript', ['-e', script], {
    timeout: 8_000,
  });
  return stdout.trim();
}

/**
 * Native macOS Apple Music (`Music.app`) controller using `osascript` + `open`.
 * Gives zero-setup Apple Music control on macOS even when Cider is not running.
 */
export class MacOsMusicClient {
  constructor(private readonly storefront = 'us') {}

  isSupported(): boolean {
    return process.platform === 'darwin';
  }

  async nowPlaying(): Promise<Record<string, unknown>> {
    const script = [
      'tell application "Music"',
      '  if not running then return "not_running"',
      '  set st to player state as string',
      '  if st is "stopped" then return "stopped"',
      '  set tName to name of current track',
      '  set tArtist to artist of current track',
      '  set tAlbum to album of current track',
      '  set vol to sound volume',
      '  return st & "||" & tName & "||" & tArtist & "||" & tAlbum & "||" & vol',
      'end tell',
    ].join('\n');

    const raw = await runAppleScript(script);
    if (raw === 'not_running' || raw === 'stopped') {
      return { state: raw };
    }
    const [state, title, artist, album, volume] = raw.split('||');
    return {
      state,
      title,
      artist,
      album,
      volume: volume ? Number.parseInt(volume, 10) : undefined,
    };
  }

  async playQuery(
    query: string,
    kind: 'song' | 'album' = 'song',
  ): Promise<{ source: 'library' | 'catalog'; match?: CatalogMatch; message: string }> {
    const escaped = escapeAppleScript(query);
    // 1. Try playing a matching track directly from the user's Music.app library.
    const libraryScript = [
      'tell application "Music"',
      '  activate',
      `  set matches to (search library playlist 1 for "${escaped}")`,
      '  if (count of matches) > 0 then',
      '    set firstTrack to item 1 of matches',
      '    play firstTrack',
      '    return (name of firstTrack) & " — " & (artist of firstTrack)',
      '  end if',
      '  return ""',
      'end tell',
    ].join('\n');

    try {
      const played = await runAppleScript(libraryScript);
      if (played) {
        return {
          source: 'library',
          message: `Playing "${played}" in macOS Apple Music.`,
        };
      }
    } catch {
      // Fall through to catalog deep-link.
    }

    // 2. Fallback: look up in the Apple Music catalog and open via `music://` deep-link.
    const match = await searchAppleMusicCatalog(query, {
      kind,
      storefront: this.storefront,
    });
    if (!match) {
      throw new Error(`No Apple Music ${kind} found for "${query}".`);
    }

    const musicUrl = match.url.replace(/^https?:\/\//i, 'music://');
    await execFileAsync('open', [musicUrl], { timeout: 6_000 });
    return {
      source: 'catalog',
      match,
      message: `Opened "${match.title}" by ${match.artist} in macOS Apple Music.`,
    };
  }

  async control(action: SpeakerMediaAction): Promise<{ ok: boolean; action: SpeakerMediaAction }> {
    const cmdMap: Record<SpeakerMediaAction, string> = {
      play: 'play',
      pause: 'pause',
      toggle: 'playpause',
      next: 'next track',
      previous: 'previous track',
      stop: 'stop',
    };
    await runAppleScript(`tell application "Music" to ${cmdMap[action]}`);
    return { ok: true, action };
  }

  async setVolume(volumePercent: number): Promise<{ ok: boolean; volume: number }> {
    const clamped = Math.max(0, Math.min(100, Math.round(volumePercent)));
    await runAppleScript(`tell application "Music" to set sound volume to ${clamped}`);
    return { ok: true, volume: clamped };
  }
}
