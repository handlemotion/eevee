import type { HomeMcpConfig, MediaTarget } from './config.js';
import { LgTvClient } from './lgtv/client.js';
import { discoverLgTvs, type DiscoveredTv } from './lgtv/discover.js';
import { MusicController } from './music/index.js';
import type { SpeakerMediaAction } from './music/cider.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const SERVER_INFO = {
  name: 'eevee-home-mcp',
  version: '0.1.0',
};

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
}

const TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'home_status',
    description:
      'Check configured home devices (LG webOS TV IP/pairing status, Apple Music backend on speaker, and default target).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    annotations: {
      title: 'Home Device Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'play_music',
    description:
      'Play a song or album on Apple Music. Use target="speaker" (default) for the PC/Mac/Alexa Bluetooth speaker via Cider or macOS Music.app, or target="tv" to open Apple Music (or YouTube for music videos) on the LG webOS TV.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Song, artist, or album to play (e.g. "Daft Punk Instant Crush", "Bad Bunny").',
        },
        kind: {
          type: 'string',
          enum: ['song', 'album'],
          description: 'Whether to search for a song (default) or a full album.',
        },
        target: {
          type: 'string',
          enum: ['speaker', 'tv'],
          description:
            'Where to play the music: "speaker" (PC/Mac/Alexa Bluetooth speaker, default) or "tv" (LG webOS TV).',
        },
        youtube_on_tv: {
          type: 'boolean',
          description:
            'When target="tv", set true to open YouTube on the TV instead of Apple Music (better for music videos or specific tracks).',
        },
      },
      required: ['query'],
    },
    annotations: {
      title: 'Play Apple Music',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  {
    name: 'media_control',
    description:
      'Control playback (play, pause, toggle, next, previous, stop, volume, mute, now_playing) on either the speaker (Apple Music/Cider) or the LG TV.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['play', 'pause', 'toggle', 'next', 'previous', 'stop', 'volume', 'mute', 'unmute', 'now_playing'],
          description: 'Playback action to perform.',
        },
        target: {
          type: 'string',
          enum: ['speaker', 'tv'],
          description: 'Target device: "speaker" (default) or "tv".',
        },
        volume: {
          type: 'number',
          minimum: 0,
          maximum: 100,
          description: 'Volume level 0-100 when action="volume".',
        },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Media Playback Control',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: 'tv_control',
    description:
      'Control the LG webOS TV: discover TVs on local Wi-Fi, power on (Wake-on-LAN), power off, launch apps (netflix, youtube, apple_music, spotify, prime, disney, max, plex, twitch, etc.), list installed apps, switch HDMI inputs, adjust volume/mute, or show a toast notification on screen.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'discover',
            'power_on',
            'power_off',
            'launch_app',
            'list_apps',
            'switch_input',
            'list_inputs',
            'set_volume',
            'volume_up',
            'volume_down',
            'mute',
            'unmute',
            'toast',
          ],
          description: 'TV action to perform.',
        },
        app: {
          type: 'string',
          description:
            'App name or webOS app ID when action="launch_app" (e.g. "netflix", "youtube", "apple_music", "spotify", "prime", "disney", "max").',
        },
        content_id: {
          type: 'string',
          description:
            'Optional deep-link content ID or URL when launching an app (works best with YouTube video IDs/URLs).',
        },
        input: {
          type: 'string',
          description: 'External input ID when action="switch_input" (e.g. "HDMI_1", "HDMI_2").',
        },
        volume: {
          type: 'number',
          minimum: 0,
          maximum: 100,
          description: 'Volume level 0-100 when action="set_volume".',
        },
        message: {
          type: 'string',
          description: 'Message text when action="toast".',
        },
        wake_first: {
          type: 'boolean',
          description:
            'When action="launch_app", if true and the TV is asleep, automatically send Wake-on-LAN first before launching.',
        },
      },
      required: ['action'],
    },
    annotations: {
      title: 'LG webOS TV Control',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
];

function toolSuccess(data: unknown): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    isError: false,
  };
}

function toolError(message: string): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

export class HomeMcpServer {
  private readonly tv: LgTvClient;
  private readonly music: MusicController;
  private readonly discoverTvs: () => Promise<DiscoveredTv[]>;

  constructor(
    private readonly config: HomeMcpConfig,
    deps?: { tv?: LgTvClient; music?: MusicController; discoverTvs?: () => Promise<DiscoveredTv[]> },
  ) {
    this.tv = deps?.tv ?? new LgTvClient(config.tv);
    this.music = deps?.music ?? new MusicController(config.music);
    this.discoverTvs = deps?.discoverTvs ?? (() => discoverLgTvs());
  }

  getToolDefinitions(): McpToolDefinition[] {
    return TOOL_DEFINITIONS;
  }

  /**
   * Handles a single MCP JSON-RPC 2.0 request.
   * Returns `null` for notifications (requests with no `id`).
   */
  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const isNotification = req.id === undefined;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
      return null;
    }

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (req.method === 'ping') {
      return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOL_DEFINITIONS,
        },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        const result = await this.executeTool(toolName, args);
        return {
          jsonrpc: '2.0',
          id,
          result: toolSuccess(result),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: '2.0',
          id,
          result: toolError(message),
        };
      }
    }

    if (isNotification) return null;

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${req.method}`,
      },
    };
  }

  async executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (name) {
      case 'home_status':
        return {
          tv: this.tv.getStatusSummary(),
          music: await this.music.getStatusSummary(),
          platform: process.platform,
        };

      case 'play_music':
        return this.handlePlayMusic(args);

      case 'media_control':
        return this.handleMediaControl(args);

      case 'tv_control':
        return this.handleTvControl(args);

      default:
        throw new Error(`Unknown tool "${name}".`);
    }
  }

  private resolveTarget(raw: unknown): MediaTarget {
    if (raw === 'tv' || raw === 'speaker') return raw;
    return this.config.music.defaultTarget;
  }

  private async handlePlayMusic(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      throw new Error('Missing required parameter "query".');
    }

    const kind = args.kind === 'album' ? 'album' : 'song';
    const target = this.resolveTarget(args.target);

    if (target === 'tv') {
      const useYoutube = args.youtube_on_tv === true;
      const app = useYoutube ? 'youtube' : 'apple_music';
      const params = useYoutube
        ? { contentTarget: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}` }
        : undefined;

      const launched = await this.launchTvAppWithOptionalWake(app, params, true);
      return {
        target: 'tv',
        app: launched.appId,
        query,
        wokeTv: launched.wokeTv,
        note: useYoutube
          ? `Opened YouTube on ${this.config.tv.name} searching for "${query}".`
          : `Opened Apple Music on ${this.config.tv.name}. Note: webOS Apple Music does not support direct track deep-links, so use target="speaker" for instant song playback.`,
      };
    }

    return this.music.playQuery(query, kind);
  }

  private async handleMediaControl(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = typeof args.action === 'string' ? args.action : '';
    const target = this.resolveTarget(args.target);

    if (target === 'tv') {
      switch (action) {
        case 'play':
        case 'pause':
        case 'stop':
          await this.tv.mediaControl(action);
          return { target: 'tv', action, ok: true };
        case 'toggle':
          await this.tv.mediaControl('pause');
          return { target: 'tv', action: 'pause', ok: true };
        case 'volume': {
          if (typeof args.volume !== 'number') {
            throw new Error('Missing numeric "volume" (0-100) for action="volume".');
          }
          await this.tv.setVolume(args.volume);
          return { target: 'tv', action: 'volume', volume: Math.round(args.volume), ok: true };
        }
        case 'mute':
          await this.tv.setMute(true);
          return { target: 'tv', action: 'mute', ok: true };
        case 'unmute':
          await this.tv.setMute(false);
          return { target: 'tv', action: 'unmute', ok: true };
        case 'next':
        case 'previous':
          await this.tv.mediaControl(action === 'next' ? 'fastForward' : 'rewind');
          return { target: 'tv', action, ok: true };
        case 'now_playing':
          return {
            target: 'tv',
            tv: this.tv.getStatusSummary(),
          };
        default:
          throw new Error(`Unsupported TV media action "${action}".`);
      }
    }

    // Speaker target (Cider / macOS Music.app)
    switch (action) {
      case 'play':
      case 'pause':
      case 'toggle':
      case 'next':
      case 'previous':
      case 'stop':
        return this.music.control(action as SpeakerMediaAction);
      case 'volume': {
        if (typeof args.volume !== 'number') {
          throw new Error('Missing numeric "volume" (0-100) for action="volume".');
        }
        return this.music.setVolume(args.volume);
      }
      case 'mute':
        return this.music.setVolume(0);
      case 'unmute':
        return this.music.setVolume(60);
      case 'now_playing':
        return this.music.nowPlaying();
      default:
        throw new Error(`Unsupported speaker media action "${action}".`);
    }
  }

  private async handleTvControl(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = typeof args.action === 'string' ? args.action : '';

    switch (action) {
      case 'discover': {
        const tvs = await this.discoverTvs();
        return { count: tvs.length, tvs };
      }

      case 'power_on':
        return this.tv.powerOn(true);

      case 'power_off':
        await this.tv.powerOff();
        return { ok: true, action: 'power_off', tv: this.tv.getTvName() };

      case 'launch_app': {
        const app = typeof args.app === 'string' ? args.app.trim() : '';
        if (!app) {
          throw new Error('Missing required parameter "app" for action="launch_app".');
        }
        const contentId = typeof args.content_id === 'string' ? args.content_id.trim() : '';
        const params = contentId ? { contentTarget: contentId, contentId } : undefined;
        const wakeFirst = args.wake_first !== false;
        const launched = await this.launchTvAppWithOptionalWake(app, params, wakeFirst);
        return {
          ok: true,
          action: 'launch_app',
          appId: launched.appId,
          wokeTv: launched.wokeTv,
          tv: this.tv.getTvName(),
        };
      }

      case 'list_apps': {
        const apps = await this.tv.listApps();
        return { tv: this.tv.getTvName(), count: apps.length, apps };
      }

      case 'list_inputs': {
        const inputs = await this.tv.listInputs();
        return { tv: this.tv.getTvName(), count: inputs.length, inputs };
      }

      case 'switch_input': {
        const input = typeof args.input === 'string' ? args.input.trim() : '';
        if (!input) {
          throw new Error('Missing required parameter "input" (e.g. "HDMI_1") for action="switch_input".');
        }
        await this.tv.switchInput(input);
        return { ok: true, action: 'switch_input', input };
      }

      case 'set_volume': {
        if (typeof args.volume !== 'number') {
          throw new Error('Missing numeric "volume" (0-100) for action="set_volume".');
        }
        await this.tv.setVolume(args.volume);
        return { ok: true, action: 'set_volume', volume: Math.round(args.volume) };
      }

      case 'volume_up':
        await this.tv.volumeUp();
        return { ok: true, action: 'volume_up' };

      case 'volume_down':
        await this.tv.volumeDown();
        return { ok: true, action: 'volume_down' };

      case 'mute':
        await this.tv.setMute(true);
        return { ok: true, action: 'mute' };

      case 'unmute':
        await this.tv.setMute(false);
        return { ok: true, action: 'unmute' };

      case 'toast': {
        const message = typeof args.message === 'string' ? args.message.trim() : '';
        if (!message) {
          throw new Error('Missing required parameter "message" for action="toast".');
        }
        await this.tv.showToast(message);
        return { ok: true, action: 'toast', message };
      }

      default:
        throw new Error(`Unknown tv_control action "${action}".`);
    }
  }

  private async launchTvAppWithOptionalWake(
    app: string,
    params: Record<string, unknown> | undefined,
    wakeIfAsleep: boolean,
  ): Promise<{ appId: string; wokeTv: boolean }> {
    const canWake = wakeIfAsleep && this.tv.hasMacConfigured();
    try {
      // When Wake-on-LAN is available, probe quickly (1.5s) instead of waiting 10s
      // so a sleeping TV wakes up and launches almost immediately.
      const res = await this.tv.launchApp(
        app,
        params,
        canWake ? { connectTimeoutMs: 1_500 } : undefined,
      );
      return { appId: res.appId, wokeTv: false };
    } catch (firstErr) {
      if (!canWake) {
        throw firstErr;
      }
      // TV may be asleep — send Wake-on-LAN, wait until reachable, then launch the app.
      const wakeResult = await this.tv.powerOn(true);
      if (!wakeResult.ready) {
        throw new Error(
          `${wakeResult.message} Retry launching "${app}" once the TV finishes waking up.`,
        );
      }
      const res = await this.tv.launchApp(app, params);
      return { appId: res.appId, wokeTv: true };
    }
  }
}
