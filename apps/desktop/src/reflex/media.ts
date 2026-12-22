/**
 * Instant local desktop media & audio reflex controller for Eevee Desktop.
 *
 * Controls Spotify, Apple Music, and system output volume directly via
 * `osascript` on macOS (or PowerShell / playerctl fallbacks on Windows/Linux)
 * in ~50-150ms with zero cloud round-trip and zero third-party dependencies.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MEDIA_CONTROL_TOOL, MEDIA_CONTROL_TOOL_NAME } from '@eevee/shared';

const execFileAsync = promisify(execFile);

export { MEDIA_CONTROL_TOOL, MEDIA_CONTROL_TOOL_NAME };

export type CommandRunner = (
  file: string,
  args: string[],
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface DesktopMediaControllerOptions {
  platform?: NodeJS.Platform;
  runCommand?: CommandRunner;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 3_000;

async function defaultRunCommand(
  file: string,
  args: string[],
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/** Escapes a string literal safely for embedding inside AppleScript double quotes. */
export function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ');
}

type MediaTargetApp = 'auto' | 'spotify' | 'apple_music' | 'system';

function normalizeTargetApp(raw: unknown): MediaTargetApp {
  if (typeof raw !== 'string') return 'auto';
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (cleaned === 'spotify') return 'spotify';
  if (cleaned === 'apple_music' || cleaned === 'music') return 'apple_music';
  if (cleaned === 'system') return 'system';
  return 'auto';
}

export class DesktopMediaController {
  private readonly platform: NodeJS.Platform;
  private readonly runCommand: CommandRunner;

  constructor(options: DesktopMediaControllerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.runCommand = options.runCommand ?? defaultRunCommand;
  }

  async execute(args: Record<string, unknown>): Promise<{ isError: boolean; result: Record<string, unknown> }> {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const app = normalizeTargetApp(args.app);
    try {
      const result = await this.dispatch(action, app, args);
      return { isError: false, result };
    } catch (error) {
      return {
        isError: true,
        result: { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  private async dispatch(
    action: string,
    app: MediaTargetApp,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.platform === 'darwin') {
      return this.dispatchMac(action, app, args);
    }
    if (this.platform === 'win32') {
      return this.dispatchWindows(action, args);
    }
    return this.dispatchLinux(action, args);
  }

  private async runAppleScript(script: string): Promise<string> {
    const { stdout } = await this.runCommand('osascript', ['-e', script]);
    return stdout.trim();
  }

  private async detectMacActivePlayer(preferred: MediaTargetApp): Promise<'Spotify' | 'Music'> {
    if (preferred === 'spotify') return 'Spotify';
    if (preferred === 'apple_music') return 'Music';

    const probe = [
      'set spRun to application "Spotify" is running',
      'set amRun to application "Music" is running',
      'if spRun then',
      '  try',
      '    tell application "Spotify" to if player state is playing then return "Spotify"',
      '  end try',
      'end if',
      'if amRun then',
      '  try',
      '    tell application "Music" to if player state is playing then return "Music"',
      '  end try',
      'end if',
      'if spRun then return "Spotify"',
      'if amRun then return "Music"',
      'return "Music"',
    ].join('\n');

    const detected = await this.runAppleScript(probe).catch(() => 'Music');
    return detected === 'Spotify' ? 'Spotify' : 'Music';
  }

  private async dispatchMac(
    action: string,
    app: MediaTargetApp,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // System volume & mute controls
    if (action === 'set_volume') {
      if (typeof args.volume !== 'number' || !Number.isFinite(args.volume)) {
        throw new Error('Missing numeric "volume" (0-100).');
      }
      const volume = Math.max(0, Math.min(100, Math.round(args.volume)));
      await this.runAppleScript(`set volume output volume ${volume}`);
      return { ok: true, action, volume };
    }

    if (action === 'volume_up' || action === 'volume_down') {
      const step =
        typeof args.step === 'number' && Number.isFinite(args.step)
          ? Math.max(1, Math.min(50, Math.round(args.step)))
          : 10;
      const delta = action === 'volume_up' ? step : -step;
      const out = await this.runAppleScript(
        `set curVol to output volume of (get volume settings)\nset nextVol to curVol + (${delta})\nif nextVol > 100 then set nextVol to 100\nif nextVol < 0 then set nextVol to 0\nset volume output volume nextVol\nreturn nextVol`,
      );
      const volume = Number.parseInt(out, 10);
      return { ok: true, action, ...(Number.isFinite(volume) ? { volume } : {}) };
    }

    if (action === 'mute' || action === 'unmute') {
      const muted = action === 'mute';
      await this.runAppleScript(`set volume output muted ${muted ? 'true' : 'false'}`);
      return { ok: true, action, muted };
    }

    if (action === 'now_playing') {
      const player = await this.detectMacActivePlayer(app);
      const script =
        player === 'Spotify'
          ? [
              'if application "Spotify" is not running then return "stopped"',
              'tell application "Spotify"',
              '  set st to player state as string',
              '  if st is "stopped" then return "stopped"',
              '  return st & "||" & (name of current track) & "||" & (artist of current track) & "||" & (album of current track)',
              'end tell',
            ].join('\n')
          : [
              'if application "Music" is not running then return "stopped"',
              'tell application "Music"',
              '  set st to player state as string',
              '  if st is "stopped" then return "stopped"',
              '  return st & "||" & (name of current track) & "||" & (artist of current track) & "||" & (album of current track)',
              'end tell',
            ].join('\n');
      const raw = await this.runAppleScript(script);
      if (!raw || raw === 'stopped') {
        return { ok: true, action, app: player, state: 'stopped' };
      }
      const [state, track, artist, album] = raw.split('||');
      return {
        ok: true,
        action,
        app: player,
        state: state || 'playing',
        ...(track ? { track } : {}),
        ...(artist ? { artist } : {}),
        ...(album ? { album } : {}),
      };
    }

    if (action === 'play_query') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) throw new Error('Missing required parameter "query" for action="play_query".');
      const player = await this.detectMacActivePlayer(app);
      const escaped = escapeAppleScriptString(query);

      if (player === 'Spotify') {
        if (/^spotify:(track|album|playlist|artist):/i.test(query)) {
          await this.runAppleScript(`tell application "Spotify" to play track "${escaped}"`);
          return { ok: true, action, app: 'Spotify', query };
        }
        const uri = `spotify:search:${encodeURIComponent(query)}`;
        await this.runCommand('open', [uri]);
        return { ok: true, action, app: 'Spotify', query, openedSearch: true };
      }

      // Apple Music: try direct library match first, then fall back to Music search URL.
      const musicScript = [
        'tell application "Music"',
        `  set matches to (search library playlist 1 for "${escaped}")`,
        '  if (count of matches) > 0 then',
        '    play (item 1 of matches)',
        '    return "played:" & (name of item 1 of matches)',
        '  end if',
        '  return "not_found"',
        'end tell',
      ].join('\n');
      const res = await this.runAppleScript(musicScript).catch(() => 'not_found');
      if (res.startsWith('played:')) {
        return { ok: true, action, app: 'Music', query, track: res.slice('played:'.length) };
      }
      await this.runCommand('open', [`music://music.apple.com/search?term=${encodeURIComponent(query)}`]);
      return { ok: true, action, app: 'Music', query, openedSearch: true };
    }

    const player = await this.detectMacActivePlayer(app);
    switch (action) {
      case 'play_pause':
        await this.runAppleScript(`tell application "${player}" to playpause`);
        return { ok: true, action, app: player };
      case 'play':
        await this.runAppleScript(`tell application "${player}" to play`);
        return { ok: true, action, app: player };
      case 'pause':
        await this.runAppleScript(`tell application "${player}" to pause`);
        return { ok: true, action, app: player };
      case 'stop':
        await this.runAppleScript(`tell application "${player}" to pause`);
        return { ok: true, action, app: player };
      case 'next':
        await this.runAppleScript(`tell application "${player}" to next track`);
        return { ok: true, action, app: player };
      case 'previous':
        await this.runAppleScript(`tell application "${player}" to previous track`);
        return { ok: true, action, app: player };
      default:
        throw new Error(`Unsupported media_control action "${action}".`);
    }
  }

  private async dispatchWindows(action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const keyMap: Record<string, number> = {
      play_pause: 0xb3,
      play: 0xb3,
      pause: 0xb3,
      stop: 0xb2,
      next: 0xb0,
      previous: 0xb1,
      mute: 0xad,
      unmute: 0xad,
      volume_up: 0xaf,
      volume_down: 0xae,
    };
    const vk = keyMap[action];
    if (vk !== undefined) {
      const repeats =
        (action === 'volume_up' || action === 'volume_down') &&
        typeof args.step === 'number' &&
        Number.isFinite(args.step)
          ? Math.max(1, Math.min(10, Math.round(args.step / 2)))
          : 1;
      const ps = [
        '$w = New-Object -ComObject WScript.Shell',
        `for ($i=0; $i -lt ${repeats}; $i++) { $w.SendKeys([char]${vk}) }`,
      ].join('; ');
      await this.runCommand('powershell', ['-NoProfile', '-Command', ps]);
      return { ok: true, action, platform: 'win32' };
    }
    throw new Error(`Media action "${action}" is not supported on Windows yet.`);
  }

  private async dispatchLinux(action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const map: Record<string, string[]> = {
      play_pause: ['play-pause'],
      play: ['play'],
      pause: ['pause'],
      stop: ['stop'],
      next: ['next'],
      previous: ['previous'],
      now_playing: ['metadata', '--format', '{{status}}||{{title}}||{{artist}}||{{album}}'],
    };
    const cmd = map[action];
    if (cmd) {
      const { stdout } = await this.runCommand('playerctl', cmd);
      if (action === 'now_playing') {
        const [state, track, artist, album] = stdout.trim().split('||');
        return { ok: true, action, state: state || 'stopped', ...(track ? { track } : {}), ...(artist ? { artist } : {}), ...(album ? { album } : {}) };
      }
      return { ok: true, action };
    }
    if (action === 'set_volume' && typeof args.volume === 'number' && Number.isFinite(args.volume)) {
      const volume = Math.max(0, Math.min(100, Math.round(args.volume)));
      await this.runCommand('pactl', ['set-sink-volume', '@DEFAULT_SINK@', `${volume}%`]);
      return { ok: true, action, volume };
    }
    throw new Error(`Unsupported media_control action "${action}" on Linux.`);
  }
}
