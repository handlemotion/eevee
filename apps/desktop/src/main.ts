import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { hostname, release, totalmem, userInfo, version as osVersion } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  Notification,
  app,
  clipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  powerMonitor,
  safeStorage,
  screen,
  session as electronSession,
  shell,
  systemPreferences,
} from 'electron';
import {
  formatTimerDuration,
  isTimerReflexToolName,
  PLACES_REFLEX_TOOLS,
  TIMER_REFLEX_TOOLS,
  DESKTOP_LOCAL_TOOLS,
  DESKTOP_LOCAL_TOOLS_HINT,
  DESKTOP_LOCAL_TOOL_NAMES,
  LIVE_INTERACTIONS_API_BASE,
  MAX_VOICE_PROFILE_EMBEDDINGS,
  REMEMBER_SPEAKER_VOICE_TOOL,
  REMEMBER_SPEAKER_VOICE_TOOL_NAME,
  SPEAKER_EMBEDDING_MODEL_ID,
  formatDesktopContextHint,
  summarizeVoiceProfile,
  validateVoiceEmbeddings,
  type DesktopClientAction,
  type DesktopContext,
  type DiscoveredTv,
  type SpeakerConversationState,
  type SyncedTvConfig,
  type VoiceProfile,
} from '@eevee/shared';
import { BackendClient, BackendHttpError, type CloudComputerConfig } from './backend-client.js';
import { ChatService } from './chat/service.js';
import { ChatStore } from './chat/store.js';
import type {
  ChatAttachment,
  ChatMode,
  ChatStateSnapshot,
  ChatThinkingMode,
  ComposerDraftTransfer,
} from './chat/types.js';
import type {
  BackendHealthStatus,
  DesktopBootstrap,
  OrbUpdatePayload,
  RendererStateReport,
  SettingsTab,
  SpeakerEngineState,
  WakeWordEngineState,
} from './bridge.js';
import { loadDesktopConfig } from './config.js';
import { ActiveWindowTracker, type ActiveWindowInfo } from './context/active-window.js';
import { shouldSuppressFloatingCallActivation, type RectLike } from './floating-call-guard.js';
import {
  buildDesktopContext,
  buildScreenDescriptionRequest,
  detectDesktopIntent,
  executeDesktopLocalTool,
  extractGeminiText,
  readClipboardSnapshot,
  writeClipboardText,
} from './context/desktop-context.js';
import {
  CUA_QUICKSTART_URL,
  launchCuaPermissionsGrant,
  probeCuaDriverStatus,
  type CuaDriverStatus,
} from './cua/driver.js';
import { ComputerTaskRunner } from './cua/task-runner.js';
import { DebugLog, formatDebugInfo } from './diagnostics.js';
import {
  DESKTOP_TV_CONTROL_TOOL,
  DESKTOP_TV_CONTROL_TOOL_NAME,
  DesktopLgTvController,
} from './lgtv/control.js';
import { discoverLgTvs } from './lgtv/discover.js';
import { readLocalTvState, saveLocalTvClientKey, syncHomeMcpTvConfig } from './lgtv/pair.js';
import { LocalBridgeServer } from './local-bridge.js';
import {
  DesktopHomeController,
  HOME_CONTROL_TOOL,
  HOME_CONTROL_TOOL_NAME,
} from './reflex/home.js';
import {
  DesktopMediaController,
  MEDIA_CONTROL_TOOL,
  MEDIA_CONTROL_TOOL_NAME,
} from './reflex/media.js';
import { DesktopTimerManager } from './reflex/timers.js';
import {
  DEFAULT_LIVE_TOOLS,
  buildEffectiveSystemInstruction,
  createLiveInteraction,
  revokeInteractionToken,
  validateGeminiApiKey,
} from './live/interactions.js';
import { McpManager } from './mcp/manager.js';
import type { McpServerUpsertInput } from './mcp/types.js';
import { isAllowedOAuthUrl } from './mcp/oauth.js';
import { DesktopStore, type SecretCipher, type UserSettings } from './secrets.js';
import { TrayController } from './tray.js';
import { UpdateController, type AutoUpdaterLike, type UpdateStatus } from './updater.js';
import { HeyGranolaWakeWordEngine } from './wakeword/kws-engine.js';
import { downloadKwsModel, findExistingKwsModel } from './wakeword/model-manager.js';
import { downloadSpeakerModels, findExistingSpeakerModels } from './speaker/model-manager.js';
import {
  LiveSpeakerPipeline,
  OnnxSpeakerEngine,
  WakeAudioRingBuffer,
} from './speaker/onnx-engine.js';
import { VoiceProfileStore } from './speaker/profile-store.js';
import { SpeakerWorkerClient } from './speaker/worker-client.js';

/**
 * Electron main process for Granola (macOS native menu-bar duplex voice app).
 *
 * Responsibilities:
 * - Owns the Apple-native macOS menu-bar waveform icon & native NSMenu (no Dock icon).
 * - Runs a hidden background renderer window for microphone capture, offline
 *   "Hey Granola" wake-word streaming, and WebRTC duplex voice — also shown as
 *   a centered Settings / API Key window when requested or on first run.
 * - Shows a frameless, transparent, click-through shader speech orb centered at
 *   the bottom of the active display whenever Granola is listening (`connecting`
 *   or `live`).
 * - Stores the Gemini API key encrypted via macOS Keychain (`safeStorage`); the
 *   renderer never sees the long-lived key.
 */

const here = dirname(fileURLToPath(import.meta.url));
const debugLog = new DebugLog();
debugLog.captureConsole();
const desktopConfig = loadDesktopConfig();

const SETTINGS_WIDTH = 448;
const SETTINGS_HEIGHT = 610;
const ORB_SIZE = 116;
const CALL_BTN_SIZE = 44;
const CALL_BTN_OFFSET_X = 86;
const ORB_BOTTOM_MARGIN = 22;
const CHAT_APP_WIDTH = 1200;
const CHAT_APP_HEIGHT = 800;
const CHAT_APP_MIN_WIDTH = 900;
const CHAT_APP_MIN_HEIGHT = 600;
const GLOBAL_SHORTCUT = process.env.EEVEE_CALL_SHORTCUT?.trim() || 'CommandOrControl+Shift+G';
const SHORTCUT_LABEL =
  GLOBAL_SHORTCUT === 'CommandOrControl+Shift+G'
    ? process.platform === 'darwin'
      ? '⌘⇧G'
      : 'Ctrl+Shift+G'
    : GLOBAL_SHORTCUT;

const DEBUG_INFO_SHORTCUT = 'CommandOrControl+Alt+Shift+D';

const CLOUD_SYNC_INTERVAL_MS = 30_000;
const TV_DISCOVERY_INITIAL_DELAY_MS = 5_000;
const TV_DISCOVERY_INTERVAL_MS = 5 * 60_000;

let store: DesktopStore;
let chatStore: ChatStore;
let chatService: ChatService;
let mcpManager: McpManager;
let backend: BackendClient;
let tray: TrayController;
let updater: UpdateController | undefined;
let activeWindowTracker: ActiveWindowTracker | undefined;
let localBridge: LocalBridgeServer | undefined;
let desktopTvController: DesktopLgTvController | undefined;
let desktopTimerManager: DesktopTimerManager | undefined;
let desktopMediaController: DesktopMediaController | undefined;
let desktopHomeController: DesktopHomeController | undefined;
let computerTaskRunner: ComputerTaskRunner | undefined;
let cuaStatus: CuaDriverStatus = {
  installed: false,
  permissions: process.platform === 'darwin' ? 'unknown' : 'not_applicable',
};
let settingsWindow: BrowserWindow | undefined;
let orbWindow: BrowserWindow | undefined;
let callMuteWindow: BrowserWindow | undefined;
let callEndWindow: BrowserWindow | undefined;
let chatWindow: BrowserWindow | undefined;
let chatWindowPositioned = false;
let composerDialogOpen = false;
let orbVisible = false;
let orbPhase: OrbUpdatePayload['phase'] = 'hidden';
let orbHideTimer: NodeJS.Timeout | undefined;
let wakeEngine: HeyGranolaWakeWordEngine | undefined;
let wakeStatus: WakeWordEngineState = { status: 'loading', detail: 'Initializing wake word…' };
let wakeDownloadInFlight: Promise<WakeWordEngineState> | undefined;
let voiceProfileStore: VoiceProfileStore | undefined;
let speakerEngine: OnnxSpeakerEngine | undefined;
let speakerWorker: SpeakerWorkerClient | undefined;
let speakerStatus: SpeakerEngineState = { status: 'loading', detail: 'Initializing voice recognition…' };
let speakerDownloadInFlight: Promise<SpeakerEngineState> | undefined;
const wakeAudioRing = new WakeAudioRingBuffer(2_600);
const speakerPipeline = new LiveSpeakerPipeline({
  onContextHint: (hint, state) => {
    sendToRenderer('granola:speaker-context-hint', { hint, state });
  },
  onStateChange: (state) => {
    sendToRenderer('granola:speaker-state-changed', state);
  },
  onAdaptiveOwnerEmbedding: (vec) => {
    const updated = voiceProfileStore?.addAdaptiveOwnerEmbedding(vec);
    if (updated) {
      speakerPipeline.setOwnerProfile(updated);
      debugLog.record('info', 'app', `Refined owner voiceprint passively (${updated.embeddings.length} samples).`);
      if (store.getCloudSession() !== undefined) {
        void backend.saveVoiceProfile(updated).catch(() => undefined);
      }
    }
  },
  onLog: (msg) => {
    debugLog.record('info', 'app', msg);
  },
});
let confirmationPoll: NodeJS.Timeout | undefined;
let cloudSyncTimer: NodeJS.Timeout | undefined;
let tvDiscoveryTimer: NodeJS.Timeout | undefined;
let tvDiscoveryInitialTimer: NodeJS.Timeout | undefined;
let cachedDiscoveredTvs: DiscoveredTv[] = [];
let lastSyncedTvsKey = '';
let signInInFlight: Promise<{ ok: boolean; status: ReturnType<DesktopStore['getApiKeyStatus']>; error?: string }> | undefined;
let cancelSignInInFlight: (() => void) | undefined;
let isQuitting = false;
let pendingCache: Awaited<ReturnType<BackendClient['pendingConfirmations']>>['confirmations'] = [];

function resolveTrayAssetsDir(): string {
  const packaged = join(process.resourcesPath, 'tray');
  if (existsSync(packaged)) return packaged;
  return join(here, '..', 'assets', 'tray');
}

function resolveAppIconPath(): string | undefined {
  const filename = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidates = [
    join(process.resourcesPath, filename),
    join(here, '..', 'assets', filename),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function loadElectronAutoUpdater(): AutoUpdaterLike | undefined {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('electron-updater') as { autoUpdater?: AutoUpdaterLike };
    return mod.autoUpdater;
  } catch {
    return undefined;
  }
}

interface LiquidGlassModule {
  isGlassSupported(): boolean;
  addView(handle: Buffer, options?: { cornerRadius?: number; tintColor?: string; opaque?: boolean }): number;
}

let cachedLiquidGlass: LiquidGlassModule | null | undefined;

function loadLiquidGlass(): LiquidGlassModule | undefined {
  if (cachedLiquidGlass !== undefined) return cachedLiquidGlass ?? undefined;
  if (process.platform !== 'darwin') {
    cachedLiquidGlass = null;
    return undefined;
  }
  try {
    const req = createRequire(import.meta.url);
    const mod = req('electron-liquid-glass') as { default?: LiquidGlassModule } & Partial<LiquidGlassModule>;
    const resolved = mod.default ?? (typeof mod.addView === 'function' ? (mod as LiquidGlassModule) : undefined);
    cachedLiquidGlass = resolved ?? null;
    return resolved;
  } catch {
    cachedLiquidGlass = null;
    return undefined;
  }
}

function sendToRenderer(channel: string, ...args: unknown[]): void {
  if (settingsWindow !== undefined && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send(channel, ...args);
  }
  if (
    (channel === 'granola:update-status' ||
      channel === 'granola:api-key-changed' ||
      channel === 'granola:speaker-engine-status') &&
    chatWindow !== undefined &&
    !chatWindow.isDestroyed()
  ) {
    chatWindow.webContents.send(channel, ...args);
  }
}

function sendToOrb(payload: OrbUpdatePayload): void {
  if (orbWindow !== undefined && !orbWindow.isDestroyed()) {
    orbWindow.webContents.send('granola:orb-update', payload);
  }
}

function sendToCallButtons(payload: OrbUpdatePayload): void {
  if (callMuteWindow !== undefined && !callMuteWindow.isDestroyed()) {
    callMuteWindow.webContents.send('granola:orb-update', payload);
  }
  if (callEndWindow !== undefined && !callEndWindow.isDestroyed()) {
    callEndWindow.webContents.send('granola:orb-update', payload);
  }
}

function broadcastChatState(snapshot: ChatStateSnapshot): void {
  if (chatWindow !== undefined && !chatWindow.isDestroyed()) {
    chatWindow.webContents.send('granola:chat-updated', snapshot);
  }
}

function positionChatAppWindow(win: BrowserWindow): void {
  if (chatWindowPositioned) return;
  chatWindowPositioned = true;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const workArea = display.workArea;
  const width = Math.min(CHAT_APP_WIDTH, Math.max(CHAT_APP_MIN_WIDTH, workArea.width - 80));
  const height = Math.min(CHAT_APP_HEIGHT, Math.max(CHAT_APP_MIN_HEIGHT, workArea.height - 80));
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(workArea.y + (workArea.height - height) / 2);
  win.setBounds({ x, y, width, height }, false);
}

function showComposerWindow(): void {
  if (chatWindow === undefined || chatWindow.isDestroyed()) return;
  lastExplicitChatShowAt = Date.now();
  lastFloatingCallActionAt = 0;
  noteSummon();
  if (chatWindow.isMinimized()) {
    chatWindow.restore();
  }
  positionChatAppWindow(chatWindow);
  if (process.platform === 'darwin') app.focus({ steal: true });
  chatWindow.show();
  chatWindow.focus();
  chatWindow.webContents.focus();
  chatWindow.webContents.send('granola:composer-focus', { expandHistory: false });
  void chatService?.syncFromCloud();
}

function showChatWindow(draft?: ComposerDraftTransfer): void {
  if (chatWindow === undefined || chatWindow.isDestroyed()) return;
  lastExplicitChatShowAt = Date.now();
  lastFloatingCallActionAt = 0;
  noteSummon();
  if (chatWindow.isMinimized()) {
    chatWindow.restore();
  }
  positionChatAppWindow(chatWindow);
  if (process.platform === 'darwin') app.focus({ steal: true });
  chatWindow.show();
  chatWindow.focus();
  chatWindow.webContents.focus();
  chatWindow.webContents.send('granola:composer-focus', { expandHistory: true });
  if (draft !== undefined) {
    chatWindow.webContents.send('granola:chat-draft', draft);
  }
  void chatService?.syncFromCloud();
}

/** Background poll for the frontmost app name: cheap text metadata only, never screenshots. */
const ACTIVE_WINDOW_POLL_MS: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 3_000,
  linux: 3_000,
  // One-shot PowerShell is heavier, so Windows samples less often (plus on every summon).
  win32: 8_000,
};
const DESKTOP_CONTEXT_WAIT_MS = 500;

function currentDesktopChatCapabilities(): string[] {
  return [
    'set_clipboard',
    ...(desktopTvController?.isPaired() ? ['tv_control'] : []),
  ];
}

function isEeveeWindowFocused(): boolean {
  return BrowserWindow.getFocusedWindow() !== null;
}

function isOwnAppInfo(info: ActiveWindowInfo): boolean {
  if (info.pid !== undefined && info.pid === process.pid) return true;
  if (info.bundleId === 'com.handlemotion.eevee' || info.bundleId === 'com.github.Electron') return true;
  return /^(eevee|electron)(\.exe)?$/i.test(info.app.trim());
}

/** Remember what the user was looking at right before Eevee takes focus. */
function noteSummon(): void {
  if (!isEeveeWindowFocused()) void activeWindowTracker?.sample();
}

async function currentActiveWindow(): Promise<ActiveWindowInfo | null> {
  return (await activeWindowTracker?.current(DESKTOP_CONTEXT_WAIT_MS)) ?? null;
}

/** One-shot vision read of a screenshot the user asked Eevee to look at (voice capture_screen). */
async function describeScreenshot(image: ChatAttachment, question?: string): Promise<string> {
  const request = buildScreenDescriptionRequest(image, question);
  const generationConfig = { thinkingConfig: { thinkingLevel: 'low' } };
  if (store.getCloudSession() !== undefined) {
    const response = await backend.generateAgentTurn({ ...request, generationConfig });
    return extractGeminiText(response);
  }
  const { key } = store.getApiKey();
  if (key === undefined) throw new Error('Sign in to Eevee to let her look at your screen.');
  const res = await fetch(`${LIVE_INTERACTIONS_API_BASE}/models/gemini-3.5-flash-lite:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(request),
  });
  if (!res.ok) throw new Error(`Screen read failed (${res.status})`);
  return extractGeminiText(await res.json());
}

function applyDesktopClientActions(actions: DesktopClientAction[]): void {
  void (async () => {
    for (const action of actions) {
      if (action.type === 'set_clipboard') {
        await writeClipboardText(clipboard, action.text);
      } else if (action.type === 'tv_control' && desktopTvController?.hasConfiguredTv()) {
        const { type: _type, ...args } = action;
        try {
          const res = await desktopTvController.execute(args);
          if (res.isError) {
            console.error('[eevee] desktop tv_control client action failed:', res.result);
          }
        } catch (err) {
          console.error('[eevee] desktop tv_control client action failed:', err);
        }
      }
    }
  })();
}

async function capturePrimaryScreenAttachment(): Promise<ChatAttachment | null> {
  try {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 800 },
    });
    if (sources.length === 0) return null;
    const match =
      sources.find((s) => s.display_id === String(display.id)) ?? sources[0]!;
    const png = match.thumbnail.toPNG();
    if (!png || png.length === 0) return null;
    return {
      id: `screen-${Date.now()}`,
      name: 'Screen',
      mimeType: 'image/png',
      dataBase64: png.toString('base64'),
      kind: 'screen',
    };
  } catch {
    return null;
  }
}

function mimeTypeForImagePath(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    default:
      return 'image/png';
  }
}

function setWakeStatus(next: WakeWordEngineState): void {
  wakeStatus = next;
  sendToRenderer('granola:wake-status', next);
}

function defaultDeviceName(): string {
  const raw = hostname().replace(/\.local$/i, '').trim();
  return raw || (process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'Windows PC' : 'Computer');
}

function openWebSettings(tab: SettingsTab = 'general'): void {
  if (chatWindow !== undefined && !chatWindow.isDestroyed()) {
    showChatWindow();
    chatWindow.webContents.send('granola:open-settings', tab);
    return;
  }
  const baseUrl = store.getSettings().backendUrl.replace(/\/+$/, '');
  const deviceId = store.getOrCreateDeviceId();
  const target = store.getCloudSession()
    ? `${baseUrl}/?device=${encodeURIComponent(deviceId)}&tab=${encodeURIComponent(tab)}`
    : baseUrl;
  void shell.openExternal(target);
}

async function checkBackendHealthStatus(urlOverride?: string): Promise<BackendHealthStatus> {
  const targetUrl =
    typeof urlOverride === 'string' && urlOverride.trim() !== ''
      ? urlOverride.trim()
      : store.getSettings().backendUrl;
  try {
    const probe = new BackendClient(targetUrl, () => store.getCloudSession()?.token);
    const result = await probe.health();
    return { reachable: true, url: targetUrl, model: result.model };
  } catch (error) {
    return {
      reachable: false,
      url: targetUrl,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function microphoneAccess(): string {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return 'unknown';
  return systemPreferences.getMediaAccessStatus('microphone');
}

/** Copies redacted device details, app state and recent logs, ready to paste to whoever is helping. */
async function copyDebugInfo(): Promise<void> {
  try {
    const settings = store.getSettings();
    const health = await Promise.race([
      checkBackendHealthStatus(),
      new Promise<undefined>((resolve) => setTimeout(resolve, 3_000)),
    ]);
    const chat = chatService.getSnapshot();
    const servers = mcpManager.listStatuses();
    const mcp = mcpManager.getSummaryCounts();
    const update = updater?.getStatus();
    const text = formatDebugInfo(
      [
        [
          'Device',
          {
            App: `${app.getVersion()}${app.isPackaged ? '' : ' (dev)'}`,
            OS: `${osVersion()} ${release()} ${process.arch}`,
            Memory: `${Math.round(totalmem() / 1024 ** 3)} GB`,
            Electron: `${process.versions.electron} (Chrome ${process.versions.chrome})`,
            Locale: app.getLocale(),
            'Time zone': Intl.DateTimeFormat().resolvedOptions().timeZone,
            Displays: screen
              .getAllDisplays()
              .map((d) => `${d.size.width}x${d.size.height}@${d.scaleFactor}`)
              .join(', '),
            Uptime: `${Math.round(process.uptime() / 60)} min`,
          },
        ],
        [
          'App',
          {
            'Signed in': store.getCloudSession() !== undefined ? 'yes' : 'no',
            Server: settings.backendUrl,
            'Server reachable': health === undefined ? 'timed out' : health.reachable ? 'yes' : `no: ${health.error}`,
            Update: update?.phase,
            'MCP servers': `${mcp.connectedCount}/${mcp.serverCount} connected, ${mcp.enabledToolCount} tools`,
            'MCP errors': servers
              .filter((s) => s.error)
              .map((s) => `${s.config.name}: ${s.error}`)
              .join('; '),
            'Computer use': cuaStatus.installed ? `${cuaStatus.version ?? 'installed'}, ${cuaStatus.permissions}` : 'not installed',
          },
        ],
        [
          'Voice',
          {
            Model: settings.model,
            Voice: settings.voice,
            Microphone: microphoneAccess(),
            Output: settings.audioOutputLabel ?? 'system default',
            'Wake word': settings.wakeWordEnabled
              ? `${wakeStatus.status}${'detail' in wakeStatus && wakeStatus.detail ? `: ${wakeStatus.detail}` : ''}`
              : 'off',
            Call: chat.voicePhase,
            'Last error': chat.voiceError
              ? `${new Date(chat.voiceError.at).toISOString()} ${chat.voiceError.message}`
              : undefined,
          },
        ],
      ],
      debugLog.list(),
    );
    await clipboard.writeText(text);
    new Notification({ title: 'Debug info copied', body: 'Paste it to whoever is helping you.' }).show();
  } catch (error) {
    console.error('[eevee] could not copy debug info:', error);
    new Notification({
      title: 'Could not copy debug info',
      body: error instanceof Error ? error.message : String(error),
    }).show();
  }
}

let lastUploadedTvKeySig = '';
let lastRegisteredTvCap = false;

function syncCloudTvsToLocal(tvs: SyncedTvConfig[] | undefined): void {
  if (!Array.isArray(tvs) || tvs.length === 0) return;

  const localBefore = readLocalTvState();
  // Persist all synced keys first so multi-TV setups never lose keys.
  for (const tv of tvs) {
    if (tv.ip && tv.clientKey) {
      try {
        saveLocalTvClientKey(tv.ip, tv.clientKey);
      } catch {
        // Best-effort disk write.
      }
    }
  }

  // Pick the best primary TV for `~/.eevee-home/config.json`:
  // prefer the TV matching the current local IP if still registered, otherwise the first paired TV, else the first TV.
  const primary =
    (localBefore.ip ? tvs.find((t) => t.ip === localBefore.ip) : undefined) ??
    tvs.find((t) => t.paired) ??
    tvs[0];
  if (primary) {
    try {
      syncHomeMcpTvConfig({
        ip: primary.ip,
        name: primary.name,
        ...(primary.mac ? { mac: primary.mac } : {}),
        ...(primary.clientKey ? { clientKey: primary.clientKey } : {}),
      });
    } catch {
      // Best-effort disk write.
    }
  }

  // If this machine already has a local clientKey for a cloud TV that isn't marked paired in cloud yet, upload it.
  if (store.getCloudSession() !== undefined) {
    for (const tv of tvs) {
      if (tv.clientKey) continue;
      const localKey = localBefore.keys[tv.ip] || (localBefore.ip === tv.ip ? localBefore.clientKey : undefined);
      if (!localKey) continue;
      const sig = `${tv.id}|${tv.ip}|${localKey}`;
      if (sig === lastUploadedTvKeySig) continue;
      lastUploadedTvKeySig = sig;
      void backend
        .saveTvPairKey({
          tvId: tv.id,
          ip: tv.ip,
          name: tv.name,
          ...(tv.mac ? { mac: tv.mac } : {}),
          clientKey: localKey,
        })
        .catch(() => {
          lastUploadedTvKeySig = '';
        });
    }
  }

  const wasPaired = desktopTvController?.isPaired() ?? false;
  desktopTvController?.refreshConfig();
  const isNowPaired = desktopTvController?.isPaired() ?? false;
  if (isNowPaired !== wasPaired || isNowPaired !== lastRegisteredTvCap) {
    void registerAndSyncCloudConfig();
  }
}

function uploadTvPairKeyToCloud(info: { ip: string; name?: string; mac?: string; clientKey?: string }): void {
  if (!info.clientKey || store.getCloudSession() === undefined) return;
  const sig = `${info.ip}|${info.clientKey}`;
  if (sig === lastUploadedTvKeySig) return;
  lastUploadedTvKeySig = sig;
  void backend
    .saveTvPairKey({
      ip: info.ip,
      ...(info.name ? { name: info.name } : {}),
      ...(info.mac ? { mac: info.mac } : {}),
      clientKey: info.clientKey,
    })
    .catch(() => {
      lastUploadedTvKeySig = '';
    });
}

function applyRemoteConfig(config: CloudComputerConfig): void {
  const current = store.getSettings();
  const patch: Partial<UserSettings> = {};
  if (config.account.model !== current.model) patch.model = config.account.model;
  if (config.account.voice !== current.voice) patch.voice = config.account.voice;
  if (config.account.thinkingLevel !== current.thinkingLevel) patch.thinkingLevel = config.account.thinkingLevel;
  if (config.account.idleTimeoutMs !== current.idleTimeoutMs) patch.idleTimeoutMs = config.account.idleTimeoutMs;
  if (config.computer.settings.wakeWordEnabled !== current.wakeWordEnabled) {
    patch.wakeWordEnabled = config.computer.settings.wakeWordEnabled;
  }
  if (Math.abs(config.computer.settings.wakeSensitivity - current.wakeSensitivity) > 0.001) {
    patch.wakeSensitivity = config.computer.settings.wakeSensitivity;
  }
  if (config.computer.settings.soundEffects !== current.soundEffects) {
    patch.soundEffects = config.computer.settings.soundEffects;
  }
  const remoteOutputId = config.computer.settings.audioOutputId ?? '';
  if (remoteOutputId !== (current.audioOutputId ?? '')) {
    patch.audioOutputId = remoteOutputId || undefined;
    patch.audioOutputLabel = config.computer.settings.audioOutputLabel || undefined;
  }
  const remoteAlias = config.computer.settings.audioAlias ?? '';
  if (remoteAlias !== (current.audioAlias ?? '')) {
    patch.audioAlias = remoteAlias || undefined;
  }
  if (Object.keys(patch).length > 0) {
    applySettingsPatch(patch, { pushRemote: false });
  }
  if (config.tvs) {
    syncCloudTvsToLocal(config.tvs);
  }
}

function buildAllowedBridgeOrigins(): Set<string> {
  const origins = new Set<string>([
    'http://localhost:8787',
    'http://127.0.0.1:8787',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ]);
  try {
    origins.add(new URL(store.getSettings().backendUrl).origin);
  } catch {
    // Ignore malformed backendUrl.
  }
  return origins;
}

function discoveredTvsKey(tvs: DiscoveredTv[], bridgePort?: number): string {
  const sorted = [...tvs]
    .sort((a, b) => a.ip.localeCompare(b.ip))
    .map((tv) => `${tv.ip}|${tv.name}|${tv.mac ?? ''}|${tv.udn ?? ''}`)
    .join(';');
  return `${bridgePort ?? ''}::${sorted}`;
}

async function pushDiscoveredTvsToCloud(tvs: DiscoveredTv[]): Promise<void> {
  cachedDiscoveredTvs = tvs;
  const bridgePort = localBridge?.getPort();
  const key = discoveredTvsKey(tvs, bridgePort);
  if (key === lastSyncedTvsKey) return;
  if (store.getCloudSession() === undefined) return;
  try {
    await backend.updateComputer(store.getOrCreateDeviceId(), {
      settings: {
        discoveredTvs: tvs,
        ...(bridgePort ? { localBridgePort: bridgePort } : {}),
      },
    });
    lastSyncedTvsKey = key;
  } catch {
    // Best effort; next scan or sync will retry.
  }
}

async function registerAndSyncCloudConfig(): Promise<void> {
  if (store.getCloudSession() === undefined) return;
  void syncVoiceProfileFromCloud();
  const settings = store.getSettings();
  const bridgePort = localBridge?.getPort();
  const tvPaired = desktopTvController?.isPaired() ?? false;
  lastRegisteredTvCap = tvPaired;
  try {
    const config = await backend.registerComputer({
      id: store.getOrCreateDeviceId(),
      name: defaultDeviceName(),
      platform: `${process.platform}-${process.arch}`,
      capabilities: [
        'voice',
        'computer-tasks',
        ...(cuaStatus.installed ? ['cua'] : []),
        ...(tvPaired ? ['tv_control'] : []),
      ],
      settings: {
        wakeWordEnabled: settings.wakeWordEnabled,
        wakeSensitivity: settings.wakeSensitivity,
        soundEffects: settings.soundEffects,
        ...(settings.audioOutputId ? { audioOutputId: settings.audioOutputId } : {}),
        ...(settings.audioOutputLabel ? { audioOutputLabel: settings.audioOutputLabel } : {}),
        ...(settings.availableOutputs && settings.availableOutputs.length > 0
          ? { availableOutputs: settings.availableOutputs }
          : {}),
        ...(settings.audioAlias ? { audioAlias: settings.audioAlias } : {}),
        ...(cachedDiscoveredTvs.length > 0 ? { discoveredTvs: cachedDiscoveredTvs } : {}),
        ...(bridgePort ? { localBridgePort: bridgePort } : {}),
      },
    });
    applyRemoteConfig(config);
    lastSyncedTvsKey = discoveredTvsKey(cachedDiscoveredTvs, bridgePort);
  } catch {
    // Best effort; periodic sync will retry.
  }
}

async function pollCloudConfig(): Promise<void> {
  if (store.getCloudSession() === undefined) return;
  void chatService?.syncFromCloud();
  try {
    const config = await backend.getComputerConfig(store.getOrCreateDeviceId());
    applyRemoteConfig(config);
  } catch (error) {
    if (error instanceof BackendHttpError && (error.status === 401 || error.status === 404)) {
      // Device was removed or session was revoked in web settings.
      handleCloudSignOut();
    }
  }
}

function startCloudSyncPolling(): void {
  if (cloudSyncTimer !== undefined) return;
  cloudSyncTimer = setInterval(() => void pollCloudConfig(), CLOUD_SYNC_INTERVAL_MS);
  cloudSyncTimer.unref();
}

function handleCloudSignOut(): void {
  computerTaskRunner?.stop();
  chatService?.stopCloudSync();
  const status = store.clearCloudSession();
  tray?.setAuthState(false, '');
  tray?.setStatus(status.configured ? 'listening' : 'setup');
  sendToRenderer('granola:api-key-changed', status);
}

function startCloudSignIn(
  provider?: 'apple' | 'google' | 'github',
): Promise<{ ok: boolean; status: ReturnType<DesktopStore['getApiKeyStatus']>; error?: string }> {
  if (cancelSignInInFlight !== undefined) {
    cancelSignInInFlight();
  }

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  const baseUrl = store.getSettings().backendUrl.replace(/\/+$/, '');

  const promise = new Promise<{ ok: boolean; status: ReturnType<DesktopStore['getApiKeyStatus']>; error?: string }>((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; status: ReturnType<DesktopStore['getApiKeyStatus']>; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        server.close();
      } catch {
        // Ignore close errors
      }
      resolve(result);
    };

    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname !== '/callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const code = url.searchParams.get('code') ?? '';
        const gotState = url.searchParams.get('state') ?? '';
        if (!code || gotState !== state) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<h3>Sign-in failed</h3><p>Invalid state or missing code.</p>');
          finish({ ok: false, status: store.getApiKeyStatus(), error: 'Invalid sign-in callback.' });
          return;
        }
        const exchanged = await backend.exchangeDesktopCode(code, verifier);
        const status = store.saveCloudSession({
          token: exchanged.token,
          email: exchanged.user.email,
          name: exchanged.user.name,
        });
        tray?.setAuthState(true, exchanged.user.email);
        tray?.setStatus('listening');
        sendToRenderer('granola:api-key-changed', status);
        computerTaskRunner?.start();
        chatService?.startCloudSync();
        void registerAndSyncCloudConfig();
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><meta charset="utf-8"><title>Signed in to Eevee</title>' +
            '<body style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#111;background:#fafafa">' +
            '<div style="text-align:center"><h3 style="margin:0 0 6px;font-weight:500">Signed in to Eevee</h3>' +
            '<p style="margin:0;color:#666;font-size:14px">You can close this tab and return to the app.</p></div></body>',
        );
        if (process.platform === 'darwin') {
          app.focus({ steal: true });
        }
        if (chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible()) {
          chatWindow.focus();
        }
        finish({ ok: true, status });
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<h3>Sign-in error</h3>');
        finish({
          ok: false,
          status: store.getApiKeyStatus(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    const timeout = setTimeout(() => {
      finish({ ok: false, status: store.getApiKeyStatus(), error: 'Cloud sign-in timed out.' });
    }, 5 * 60_000);
    timeout.unref();

    cancelSignInInFlight = () => {
      finish({ ok: false, status: store.getApiKeyStatus(), error: 'Sign-in restarted.' });
    };

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const startUrl = new URL(`${baseUrl}/v1/auth/desktop/start`);
      startUrl.searchParams.set('redirect_uri', redirectUri);
      startUrl.searchParams.set('state', state);
      startUrl.searchParams.set('code_challenge', challenge);
      if (provider === 'apple' || provider === 'google' || provider === 'github') {
        startUrl.searchParams.set('provider', provider);
      }
      void shell.openExternal(startUrl.toString());
    });
  });

  signInInFlight = promise;
  void promise.finally(() => {
    if (signInInFlight === promise) {
      signInInFlight = undefined;
      cancelSignInInFlight = undefined;
    }
  });
  return promise;
}

function positionCallModeWindows(): void {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const workArea = display.workArea;
  const centerX = workArea.x + workArea.width / 2;
  const centerY = workArea.y + workArea.height - ORB_BOTTOM_MARGIN - ORB_SIZE / 2;

  if (orbWindow !== undefined && !orbWindow.isDestroyed()) {
    orbWindow.setPosition(
      Math.round(centerX - ORB_SIZE / 2),
      Math.round(centerY - ORB_SIZE / 2),
      false,
    );
  }
  if (callMuteWindow !== undefined && !callMuteWindow.isDestroyed()) {
    callMuteWindow.setPosition(
      Math.round(centerX - CALL_BTN_OFFSET_X - CALL_BTN_SIZE / 2),
      Math.round(centerY - CALL_BTN_SIZE / 2),
      false,
    );
  }
  if (callEndWindow !== undefined && !callEndWindow.isDestroyed()) {
    callEndWindow.setPosition(
      Math.round(centerX + CALL_BTN_OFFSET_X - CALL_BTN_SIZE / 2),
      Math.round(centerY - CALL_BTN_SIZE / 2),
      false,
    );
  }
}

let lastOrbState: RendererStateReport | undefined;
let lastFloatingCallActionAt = 0;
let lastExplicitChatShowAt = 0;

function isFloatingCallActivationSuppressed(): boolean {
  let cursor: { x: number; y: number } | null = null;
  const buttonBounds: RectLike[] = [];
  if (orbVisible) {
    try {
      cursor = screen.getCursorScreenPoint();
      for (const win of [callMuteWindow, callEndWindow]) {
        if (win === undefined || win.isDestroyed() || !win.isVisible()) continue;
        buttonBounds.push(win.getBounds());
      }
    } catch {
      // ignore cursor lookup errors
    }
  }
  return shouldSuppressFloatingCallActivation({
    now: Date.now(),
    orbVisible,
    lastFloatingCallActionAt,
    lastExplicitChatShowAt,
    cursor,
    buttonBounds,
  });
}

function isChatWindowFocused(): boolean {
  if (chatWindow === undefined || chatWindow.isDestroyed()) return false;
  if (!chatWindow.isVisible() || chatWindow.isMinimized()) return false;
  return chatWindow.isFocused() || BrowserWindow.getFocusedWindow() === chatWindow;
}

function syncOrbForState(state: RendererStateReport): void {
  lastOrbState = state;
  if (orbWindow === undefined || orbWindow.isDestroyed()) return;

  // When the main Eevee window is focused, its in-app top-center orb + flanking buttons
  // take over so there are never two orbs on screen; hand back to the floating orb on blur/hide.
  const shouldShow = (state.phase === 'connecting' || state.phase === 'live') && !isChatWindowFocused();

  if (shouldShow) {
    if (orbHideTimer !== undefined) {
      clearTimeout(orbHideTimer);
      orbHideTimer = undefined;
    }

    const nextPhase: OrbUpdatePayload['phase'] =
      state.phase === 'live' ? (state.muted === true ? 'muted' : 'live') : 'connecting';
    orbPhase = nextPhase;

    if (!orbVisible) {
      positionCallModeWindows();
      orbWindow.showInactive();
      if (callMuteWindow !== undefined && !callMuteWindow.isDestroyed()) callMuteWindow.showInactive();
      if (callEndWindow !== undefined && !callEndWindow.isDestroyed()) callEndWindow.showInactive();
      orbVisible = true;
    }
    const payload: OrbUpdatePayload = { visible: true, phase: nextPhase };
    sendToOrb(payload);
    sendToCallButtons(payload);
  } else if (orbVisible) {
    orbVisible = false;
    orbPhase = 'hidden';
    const payload: OrbUpdatePayload = { visible: false, phase: 'hidden', level: 0, userLevel: 0 };
    sendToOrb(payload);
    sendToCallButtons(payload);
    if (orbHideTimer !== undefined) {
      clearTimeout(orbHideTimer);
    }
    orbHideTimer = setTimeout(() => {
      orbHideTimer = undefined;
      if (!orbVisible) {
        if (orbWindow !== undefined && !orbWindow.isDestroyed()) orbWindow.hide();
        if (callMuteWindow !== undefined && !callMuteWindow.isDestroyed()) callMuteWindow.hide();
        if (callEndWindow !== undefined && !callEndWindow.isDestroyed()) callEndWindow.hide();
      }
    }, 190);
    orbHideTimer.unref();
  }
}

function applySettingsPatch(
  patch: Partial<UserSettings>,
  options: { pushRemote?: boolean } = {},
): UserSettings {
  const previous = store.getSettings();
  const updated = store.updateSettings(patch);

  if (updated.backendUrl !== previous.backendUrl) {
    backend = new BackendClient(updated.backendUrl, () => store.getCloudSession()?.token);
  }

  if ((process.platform === 'darwin' || process.platform === 'win32') && updated.openAtLogin !== previous.openAtLogin) {
    try {
      app.setLoginItemSettings({
        openAtLogin: updated.openAtLogin,
        ...(process.platform === 'win32' ? { args: ['--hidden'] } : {}),
      });
    } catch {
      // Ignore in unsigned dev builds where login item API may refuse.
    }
  }

  if (wakeEngine !== undefined) {
    if (updated.wakePhrase !== previous.wakePhrase || updated.wakeSensitivity !== previous.wakeSensitivity) {
      try {
        wakeEngine.reconfigure({ phrase: updated.wakePhrase, sensitivity: updated.wakeSensitivity });
      } catch (error) {
        setWakeStatus({
          status: 'unavailable',
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    wakeEngine.setPaused(!updated.wakeWordEnabled);
    if (wakeEngine.isReady) {
      setWakeStatus(
        updated.wakeWordEnabled
          ? { status: 'ready', phrase: wakeEngine.activePhrase }
          : { status: 'paused', phrase: wakeEngine.activePhrase },
      );
    }
  }

  if (options.pushRemote !== false && store.getCloudSession() !== undefined) {
    const devicePatch: Partial<{
      wakeWordEnabled: boolean;
      wakeSensitivity: number;
      soundEffects: boolean;
      audioOutputId: string;
      audioOutputLabel: string;
      availableOutputs: Array<{ id: string; label: string }>;
      audioAlias: string;
    }> = {};
    if (updated.wakeWordEnabled !== previous.wakeWordEnabled) devicePatch.wakeWordEnabled = updated.wakeWordEnabled;
    if (updated.wakeSensitivity !== previous.wakeSensitivity) devicePatch.wakeSensitivity = updated.wakeSensitivity;
    if (updated.soundEffects !== previous.soundEffects) devicePatch.soundEffects = updated.soundEffects;
    if ((updated.audioOutputId ?? '') !== (previous.audioOutputId ?? '')) {
      devicePatch.audioOutputId = updated.audioOutputId ?? '';
      devicePatch.audioOutputLabel = updated.audioOutputLabel ?? '';
    }
    if ((updated.audioAlias ?? '') !== (previous.audioAlias ?? '')) {
      devicePatch.audioAlias = updated.audioAlias ?? '';
    }
    if (
      JSON.stringify(updated.availableOutputs ?? []) !== JSON.stringify(previous.availableOutputs ?? [])
    ) {
      devicePatch.availableOutputs = updated.availableOutputs ?? [];
    }
    if (Object.keys(devicePatch).length > 0) {
      void backend.updateComputer(store.getOrCreateDeviceId(), { settings: devicePatch }).catch(() => undefined);
    }
  }

  tray.setSettings(updated);
  sendToRenderer('granola:settings-changed', updated);
  return updated;
}

async function initWakeWordEngine(allowDownload: boolean): Promise<WakeWordEngineState> {
  if (wakeDownloadInFlight !== undefined) return wakeDownloadInFlight;

  const task = (async (): Promise<WakeWordEngineState> => {
    const settings = store.getSettings();
    const userDataDir = app.getPath('userData');
    const explicitDir = process.env.GRANOLA_KWS_MODEL_DIR?.trim();

    let modelPaths = findExistingKwsModel({
      resourcesPath: process.resourcesPath,
      userDataDir,
      ...(explicitDir !== undefined && explicitDir !== '' ? { explicitDir } : {}),
    });

    if (modelPaths === undefined) {
      if (!allowDownload) {
        const missing: WakeWordEngineState = {
          status: 'unavailable',
          detail: 'Wake-word model not downloaded yet.',
        };
        setWakeStatus(missing);
        return missing;
      }

      setWakeStatus({ status: 'downloading', percent: 0, detail: 'Downloading offline wake-word model (~5.5 MB)…' });
      try {
        modelPaths = await downloadKwsModel(join(userDataDir, 'models', 'kws'), (progress) => {
          setWakeStatus({
            status: 'downloading',
            percent: progress.percent,
            detail:
              progress.percent !== null
                ? `Downloading wake-word model (${progress.percent}%)…`
                : 'Downloading wake-word model…',
          });
        });
      } catch (error) {
        const failed: WakeWordEngineState = {
          status: 'unavailable',
          detail: error instanceof Error ? error.message : String(error),
        };
        setWakeStatus(failed);
        return failed;
      }
    }

    try {
      wakeEngine?.dispose();
      const engine = new HeyGranolaWakeWordEngine({
        modelPaths,
        runtimeDir: join(userDataDir, 'kws-runtime'),
        phrase: settings.wakePhrase,
        sensitivity: settings.wakeSensitivity,
        onDetected: (keyword) => {
          sendToRenderer('granola:wake-detected', keyword);
        },
      });
      engine.init();
      engine.setPaused(!settings.wakeWordEnabled);
      wakeEngine = engine;

      const readyState: WakeWordEngineState = settings.wakeWordEnabled
        ? { status: 'ready', phrase: engine.activePhrase }
        : { status: 'paused', phrase: engine.activePhrase };
      setWakeStatus(readyState);
      return readyState;
    } catch (error) {
      const failed: WakeWordEngineState = {
        status: 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
      setWakeStatus(failed);
      return failed;
    }
  })();

  wakeDownloadInFlight = task;
  try {
    return await task;
  } finally {
    wakeDownloadInFlight = undefined;
  }
}

function setSpeakerStatus(next: SpeakerEngineState): void {
  speakerStatus = next;
  sendToRenderer('granola:speaker-engine-status', next);
}

async function initSpeakerEngine(allowDownload: boolean): Promise<SpeakerEngineState> {
  if (speakerWorker?.isReady || speakerEngine?.isReady) {
    setSpeakerStatus({ status: 'ready' });
    return { status: 'ready' };
  }
  if (speakerDownloadInFlight !== undefined) return speakerDownloadInFlight;

  const task = (async (): Promise<SpeakerEngineState> => {
    const userDataDir = app.getPath('userData');
    const explicitDir = process.env.EEVEE_SPEAKER_MODEL_DIR?.trim();

    let modelPaths = findExistingSpeakerModels({
      resourcesPath: process.resourcesPath,
      userDataDir,
      ...(explicitDir !== undefined && explicitDir !== '' ? { explicitDir } : {}),
    });

    if (modelPaths === undefined) {
      if (!allowDownload) {
        const missing: SpeakerEngineState = {
          status: 'unavailable',
          detail: 'Voice recognition models not downloaded yet.',
        };
        setSpeakerStatus(missing);
        return missing;
      }

      setSpeakerStatus({
        status: 'downloading',
        percent: 0,
        detail: 'Downloading offline voice recognition models (~30 MB)…',
      });
      try {
        modelPaths = await downloadSpeakerModels(join(userDataDir, 'models', 'speaker'), (progress) => {
          const label = progress.stage === 'vad' ? 'voice detector' : 'speaker model';
          setSpeakerStatus({
            status: 'downloading',
            percent: progress.percent,
            detail:
              progress.percent !== null
                ? `Downloading ${label} (${progress.percent}%)…`
                : `Downloading ${label}…`,
          });
        });
      } catch (error) {
        const failed: SpeakerEngineState = {
          status: 'unavailable',
          detail: error instanceof Error ? error.message : String(error),
        };
        setSpeakerStatus(failed);
        return failed;
      }
    }

    try {
      speakerWorker?.dispose();
      speakerEngine?.dispose();
      // Prefer dedicated worker thread so ONNX inference adds 0 ms main-thread blocking.
      const worker = new SpeakerWorkerClient((payload) => {
        speakerPipeline.observeExternalEmbedding(payload);
      });
      try {
        await worker.init(modelPaths);
        speakerWorker = worker;
        speakerPipeline.attachWorker(worker);
      } catch {
        worker.dispose();
        const engine = new OnnxSpeakerEngine(modelPaths);
        engine.init();
        speakerEngine = engine;
        speakerPipeline.attachEngine(engine);
      }
      setSpeakerStatus({ status: 'ready' });
      return { status: 'ready' };
    } catch (error) {
      const failed: SpeakerEngineState = {
        status: 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
      setSpeakerStatus(failed);
      return failed;
    }
  })();

  speakerDownloadInFlight = task;
  try {
    return await task;
  } finally {
    speakerDownloadInFlight = undefined;
  }
}

async function syncVoiceProfileFromCloud(): Promise<void> {
  if (!voiceProfileStore) return;
  const local = voiceProfileStore.get();
  if (local) {
    speakerPipeline.setOwnerProfile(local);
  }
  if (store.getCloudSession() === undefined) return;
  try {
    const res = await backend.getVoiceProfile();
    if (res?.profile && res.profile.embeddings.length > 0) {
      if (!local || res.profile.updatedAt >= local.updatedAt) {
        const saved = voiceProfileStore.save(res.profile);
        speakerPipeline.setOwnerProfile(saved);
      } else {
        // Local profile is newer -> push up to cloud.
        await backend.saveVoiceProfile(local).catch(() => undefined);
      }
    } else if (local) {
      await backend.saveVoiceProfile(local).catch(() => undefined);
    }
  } catch {
    // Offline or older server without voice-profile route; keep local store.
  }
}

async function createSettingsWindow(): Promise<BrowserWindow> {
  const iconPath = resolveAppIconPath();
  const win = new BrowserWindow({
    width: SETTINGS_WIDTH,
    height: SETTINGS_HEIGHT,
    show: false,
    title: 'Eevee Settings',
    ...(iconPath !== undefined ? { icon: iconPath } : {}),
    autoHideMenuBar: process.platform !== 'darwin',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: process.platform === 'win32',
    skipTaskbar: process.platform === 'darwin',
    hasShadow: true,
    backgroundColor: '#f6f5f2',
    vibrancy: process.platform === 'darwin' ? 'sidebar' : undefined,
    visualEffectState: process.platform === 'darwin' ? 'active' : undefined,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false, // Keep wake-word AudioWorklet running while hidden!
    },
  });

  if (process.platform !== 'darwin') {
    win.setMenuBarVisibility(false);
  }

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  await win.loadFile(join(here, 'renderer', 'index.html'));
  return win;
}

async function createOrbWindow(): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: ORB_SIZE,
    height: ORB_SIZE,
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    focusable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setIgnoreMouseEvents(true);
  win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  await win.loadFile(join(here, 'renderer', 'orb.html'));
  return win;
}

async function createCallButtonWindow(action: 'mute' | 'end'): Promise<BrowserWindow> {
  const liquidGlass = loadLiquidGlass();
  const useNativeGlass = liquidGlass?.isGlassSupported() === true;

  const win = new BrowserWindow({
    width: CALL_BTN_SIZE,
    height: CALL_BTN_SIZE,
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    acceptFirstMouse: true,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    focusable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  await win.loadFile(join(here, 'renderer', 'call-button.html'), {
    query: {
      action,
      nativeGlass: useNativeGlass ? '1' : '0',
    },
  });

  if (useNativeGlass && liquidGlass !== undefined) {
    try {
      const glassId = liquidGlass.addView(win.getNativeWindowHandle(), {
        cornerRadius: CALL_BTN_SIZE / 2,
      });
      if (glassId >= 0) {
        console.log(`[eevee] native macOS Liquid Glass attached to call-${action} button (id=${glassId})`);
      }
    } catch (error) {
      console.warn(`[eevee] failed to attach native Liquid Glass to call-${action}:`, error);
    }
  }

  return win;
}

async function createChatWindow(): Promise<BrowserWindow> {
  const iconPath = resolveAppIconPath();
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const winTitleBarOverlay = () => ({
    color: '#00000000',
    symbolColor: nativeTheme.shouldUseDarkColors ? '#f5f5f7' : '#1d1d1f',
    height: 44,
  });
  const win = new BrowserWindow({
    width: CHAT_APP_WIDTH,
    height: CHAT_APP_HEIGHT,
    minWidth: CHAT_APP_MIN_WIDTH,
    minHeight: CHAT_APP_MIN_HEIGHT,
    show: false,
    title: 'Eevee',
    ...(iconPath !== undefined ? { icon: iconPath } : {}),
    autoHideMenuBar: !isMac,
    titleBarStyle: isMac ? 'hiddenInset' : isWin ? 'hidden' : 'default',
    ...(isMac ? { trafficLightPosition: { x: 14, y: 14 } } : {}),
    ...(isWin ? { titleBarOverlay: winTitleBarOverlay() } : {}),
    hasShadow: true,
    resizable: true,
    movable: true,
    fullscreenable: true,
    maximizable: true,
    minimizable: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1e' : '#f3f3f4',
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (!isMac) {
    win.setMenuBarVisibility(false);
  }

  if (isWin) {
    const syncTitleBarOverlay = () => {
      if (!win.isDestroyed()) {
        win.setTitleBarOverlay(winTitleBarOverlay());
      }
    };
    nativeTheme.on('updated', syncTitleBarOverlay);
    win.on('closed', () => {
      nativeTheme.removeListener('updated', syncTitleBarOverlay);
    });
  }

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  // Hand off the floating orb window <-> in-app orb takeover on focus changes.
  const syncOrbOnWindowChange = () => {
    if (lastOrbState !== undefined) {
      syncOrbForState(lastOrbState);
    }
  };
  win.on('focus', () => {
    // Clicking the floating macOS call buttons (mute / hang up) can activate the Electron
    // app and raise an unfocused background chat window. Keep it hidden instead of popping open.
    if (process.platform === 'darwin' && isFloatingCallActivationSuppressed()) {
      lastFloatingCallActionAt = Date.now();
      win.hide();
      return;
    }
    syncOrbOnWindowChange();
  });
  win.on('blur', syncOrbOnWindowChange);
  win.on('show', syncOrbOnWindowChange);
  win.on('hide', syncOrbOnWindowChange);
  win.on('minimize', syncOrbOnWindowChange);
  win.on('restore', syncOrbOnWindowChange);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const localChatPath = join(here, 'renderer', 'chat.html');
  const viteDevUrl = !app.isPackaged ? process.env.EEVEE_VITE_DEV_URL?.trim() : undefined;
  if (viteDevUrl) {
    await win.loadURL(`${viteDevUrl.replace(/\/+$/, '')}/chat.html`);
  } else if (
    app.isPackaged &&
    store.getCloudSession() !== undefined &&
    process.env.EEVEE_DISABLE_OTA_UI !== '1'
  ) {
    // Load the live hosted web UI for instant OTA updates, falling back to the
    // bundled local UI automatically when offline or unreachable.
    const remoteUrl = `${store.getSettings().backendUrl.replace(/\/+$/, '')}/`;
    let fellBack = false;
    win.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL, isMainFrame) => {
      if (!isMainFrame || fellBack || errorCode === -3) return;
      if (validatedURL.startsWith('http://') || validatedURL.startsWith('https://')) {
        fellBack = true;
        void win.loadFile(localChatPath);
      }
    });
    // If the remote OTA page finishes loading but React fails to mount (e.g. stale hashed
    // bundle right after a deploy), fall back to the bundled local UI instead of staying blank.
    win.webContents.on('did-finish-load', () => {
      if (fellBack) return;
      const url = win.webContents.getURL();
      if (!url.startsWith('http://') && !url.startsWith('https://')) return;
      const timer = setTimeout(() => {
        if (fellBack || win.isDestroyed()) return;
        void win.webContents
          .executeJavaScript(
            'Boolean(document.getElementById("root")?.firstElementChild && !document.getElementById("eevee-boot-loader"))',
          )
          .then((mounted) => {
            if (!mounted && !fellBack && !win.isDestroyed()) {
              fellBack = true;
              void win.loadFile(localChatPath);
            }
          })
          .catch(() => {});
      }, 4500);
      timer.unref();
    });
    try {
      await win.loadURL(remoteUrl);
    } catch {
      if (!fellBack) {
        fellBack = true;
        await win.loadFile(localChatPath);
      }
    }
  } else {
    await win.loadFile(localChatPath);
  }
  return win;
}

const CONFIRMATION_POLL_MIN_MS = 5_000;
const CONFIRMATION_POLL_MAX_MS = 60_000;
let confirmationPollDelayMs = CONFIRMATION_POLL_MIN_MS;

async function refreshConfirmations(): Promise<boolean> {
  try {
    const { confirmations } = await backend.pendingConfirmations();
    const fresh = confirmations.filter((request) => !pendingCache.some((known) => known.id === request.id));
    pendingCache = confirmations;
    tray.setPending(confirmations);
    for (const request of fresh) {
      new Notification({
        title: 'Eevee needs a yes',
        body: `${request.summary}\n${request.details}`.slice(0, 300),
      }).show();
      sendToRenderer('granola:confirmation', request);
      if (chatWindow !== undefined && !chatWindow.isDestroyed()) {
        chatWindow.webContents.send('granola:confirmation', request);
      }
    }
    return true;
  } catch {
    // Optional local backend sidecar not running; stay silent.
    return false;
  }
}

function scheduleConfirmationPoll(): void {
  if (isQuitting) return;
  confirmationPoll = setTimeout(async () => {
    confirmationPoll = undefined;
    const ok = await refreshConfirmations();
    confirmationPollDelayMs = ok
      ? CONFIRMATION_POLL_MIN_MS
      : Math.min(CONFIRMATION_POLL_MAX_MS, confirmationPollDelayMs * 2);
    scheduleConfirmationPoll();
  }, confirmationPollDelayMs);
  confirmationPoll.unref();
}

function startConfirmationPolling(): void {
  if (confirmationPoll !== undefined) return;
  confirmationPollDelayMs = CONFIRMATION_POLL_MIN_MS;
  scheduleConfirmationPoll();
}

async function fetchOptionalMemoryContext(): Promise<string | undefined> {
  try {
    const session = await Promise.race([
      backend.registerSession('recent preferences, active tasks and last conversation'),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 400)),
    ]);
    return session !== undefined && session.context.trim() !== '' ? session.context : undefined;
  } catch {
    return undefined;
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('granola:bootstrap', (): DesktopBootstrap => {
    const cloudSession = store.getCloudSession();
    let fallbackName = '';
    try {
      fallbackName = userInfo().username || '';
    } catch {
      fallbackName = '';
    }
    return {
      settings: store.getSettings(),
      apiKey: store.getApiKeyStatus(),
      user: cloudSession
        ? { name: cloudSession.name, email: cloudSession.email }
        : fallbackName
          ? { name: fallbackName, email: '' }
          : null,
      deviceId: store.getOrCreateDeviceId(),
      wakeWord: wakeStatus,
      mcpServers: mcpManager.listStatuses(),
      platform: process.platform,
      shortcutLabel: SHORTCUT_LABEL,
      appVersion: app.getVersion(),
      updateStatus: updater?.getStatus() ?? { phase: 'idle', currentVersion: app.getVersion() },
    };
  });

  ipcMain.handle('granola:check-for-updates', async (): Promise<UpdateStatus> => {
    if (updater === undefined) {
      return { phase: 'idle', currentVersion: app.getVersion() };
    }
    return updater.checkForUpdates(true);
  });

  ipcMain.handle('granola:install-or-open-update', async (): Promise<void> => {
    await updater?.installOrOpenUpdate();
  });

  ipcMain.handle('granola:save-api-key', async (_event, payload: { apiKey: string; verify?: boolean }) => {
    const rawKey = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : '';
    if (rawKey === '') {
      return { ok: false, status: store.getApiKeyStatus(), error: 'Paste your Gemini API key first.' };
    }
    if (payload.verify !== false) {
      const check = await validateGeminiApiKey(rawKey);
      if (!check.valid) {
        return { ok: false, status: store.getApiKeyStatus(), error: check.error ?? 'Could not verify API key.' };
      }
    }
    // Store in cloud when signed in so the key lives in Cloudflare D1 (encrypted), not macOS Keychain.
    if (store.getCloudSession() !== undefined) {
      await backend.saveCloudSecret('GEMINI_API_KEY', rawKey);
      const status = store.getApiKeyStatus();
      sendToRenderer('granola:api-key-changed', status);
      return { ok: true, status };
    }
    const status = store.saveApiKey(rawKey);
    sendToRenderer('granola:api-key-changed', status);
    return { ok: true, status };
  });

  ipcMain.handle('granola:sign-in-cloud', (_e, provider?: 'apple' | 'google' | 'github') =>
    startCloudSignIn(provider),
  );

  ipcMain.handle('granola:sign-out-cloud', () => {
    handleCloudSignOut();
    return store.getApiKeyStatus();
  });

  ipcMain.handle('granola:clear-api-key', () => {
    store.clearCloudSession();
    const status = store.clearApiKey();
    tray?.setAuthState(false, '');
    tray?.setStatus('setup');
    sendToRenderer('granola:api-key-changed', status);
    return status;
  });

  ipcMain.handle('granola:update-settings', (_event, patch: Partial<UserSettings>) => applySettingsPatch(patch));

  ipcMain.handle('granola:create-live-session', async (_event, opts?: { sdpOffer?: string }) => {
    const settings = store.getSettings();
    const mcpToolset = mcpManager.getGeminiFunctionTools();
    const hasMcpTvTool = mcpToolset.declarations.some(
      (t) => typeof t.name === 'string' && /(^|_)tv_control$/i.test(t.name),
    );
    const hasMcpMediaTool = mcpToolset.declarations.some(
      (t) => typeof t.name === 'string' && /(^|_)media_control$/i.test(t.name),
    );
    const hasMcpHomeTool = mcpToolset.declarations.some(
      (t) => typeof t.name === 'string' && /(^|_)home_control$/i.test(t.name),
    );
    const localTvReady = Boolean(desktopTvController?.hasConfiguredTv()) && !hasMcpTvTool;
    const localMediaReady = Boolean(desktopMediaController) && !hasMcpMediaTool;
    const localHomeReady = Boolean(desktopHomeController?.isConfigured()) && !hasMcpHomeTool;
    const mcpToolNames = new Set(mcpToolset.declarations.map((t) => t.name));
    const tools = [
      ...DEFAULT_LIVE_TOOLS,
      REMEMBER_SPEAKER_VOICE_TOOL,
      ...TIMER_REFLEX_TOOLS,
      ...PLACES_REFLEX_TOOLS,
      ...(localTvReady ? [DESKTOP_TV_CONTROL_TOOL] : []),
      ...(localMediaReady ? [MEDIA_CONTROL_TOOL] : []),
      ...(localHomeReady ? [HOME_CONTROL_TOOL] : []),
      ...DESKTOP_LOCAL_TOOLS.filter((t) => !mcpToolNames.has(t.name)),
      ...mcpToolset.declarations,
    ];
    const localReflexHints = [
      'You have instant local desktop countdown timers via set_timer/list_timers/cancel_timer — always call them directly for timers without using delegate_task.',
      'You have fast inline nearby places and live traffic travel time via find_places and get_travel_time — always call them directly without using delegate_task.',
      localTvReady
        ? 'You have direct local LAN LG TV control via tv_control — call it directly for TV power, apps, HDMI inputs, volume, mute, and playback without using delegate_task.'
        : '',
      localMediaReady
        ? 'You have direct local media and audio control via media_control (Spotify, Apple Music, play/pause/skip, now_playing, volume/mute) — call it directly without using delegate_task.'
        : '',
      localHomeReady
        ? 'You have direct local LAN smart-home control via home_control (Hue / Home Assistant lights, switches, brightness, scenes) — call it directly without using delegate_task.'
        : '',
      DESKTOP_LOCAL_TOOLS_HINT,
    ].filter(Boolean);
    const combinedContextHint = [mcpToolset.contextHint, ...localReflexHints].filter(Boolean).join(' ');
    const desktopContext = buildDesktopContext({ window: await currentActiveWindow() });
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const voiceProfile = voiceProfileStore?.get() ?? null;
    const cloudUser = store.getCloudSession();
    const ownerName = voiceProfile?.label || cloudUser?.name?.split(/\s+/)[0] || 'the account owner';
    const speakerRecognition = {
      enabled: true,
      ownerName,
      enrolled: voiceProfile !== null && voiceProfile.embeddings.length > 0,
      protectSensitiveTools: voiceProfile ? voiceProfile.requireVoiceAuth : false,
    };

    // Primary path: mint the ephemeral voice grant from the cloud server so no Gemini API key is needed locally.
    // The cloud server automatically loads cross-device memory and registers memory tools.
    if (cloudUser !== undefined) {
      return backend.createLiveInteraction({
        model: settings.model,
        voice: settings.voice,
        timeZone,
        thinkingLevel: settings.thinkingLevel,
        systemInstruction: buildEffectiveSystemInstruction(settings.systemInstruction, tools, {
          toolContextHint: combinedContextHint,
          speakerRecognition,
        }),
        tools,
        speakerRecognition,
        ...(opts?.sdpOffer ? { sdpOffer: opts.sdpOffer } : {}),
        ...(desktopContext ? { desktopContext } : {}),
      });
    }

    const memoryContext = await fetchOptionalMemoryContext();
    const { key } = store.getApiKey();
    if (key === undefined) {
      throw new Error('Sign in to Granola Cloud (or add a Gemini API key in Settings) before starting a conversation.');
    }

    return createLiveInteraction({
      apiKey: key,
      model: settings.model,
      voice: settings.voice,
      timeZone,
      thinkingLevel: settings.thinkingLevel,
      systemInstruction: buildEffectiveSystemInstruction(settings.systemInstruction, tools, {
        speakerRecognition,
      }),
      tools,
      toolContextHint: [combinedContextHint, formatDesktopContextHint(desktopContext)].filter(Boolean).join('\n\n'),
      ...(memoryContext !== undefined ? { memoryContext } : {}),
    });
  });

  ipcMain.handle(
    'granola:ingest-session-memory',
    async (
      _event,
      payload: { sessionId?: string; turns: Array<{ source: 'user' | 'model'; text: string; at?: number }> },
    ) => {
      if (store.getCloudSession() === undefined) return;
      if (!Array.isArray(payload?.turns) || payload.turns.length < 2) return;
      try {
        await backend.ingestSessionMemory({
          ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
          deviceId: store.getOrCreateDeviceId(),
          turns: payload.turns,
        });
      } catch {
        // Best-effort background memory reflection; never interrupt UX.
      }
    },
  );

  ipcMain.handle('granola:revoke-live-token', async (_event, payload: { interactionId: string; authToken: string }) => {
    if (store.getCloudSession() !== undefined) {
      await backend.revokeLiveToken(payload.interactionId, payload.authToken);
      return;
    }
    const { key } = store.getApiKey();
    if (key === undefined) return;
    await revokeInteractionToken(key, payload.interactionId, payload.authToken);
  });

  ipcMain.handle(
    'granola:call-backend-tool',
    async (
      _event,
      input: { callId: string; name: string; arguments: Record<string, unknown>; sessionId: string },
    ) => {
      try {
        // Hard deterministic voice authorization gate: blocks purchases, delegated tasks,
        // and private account/MCP tools whenever an owner voiceprint is enrolled and the
        // triggering utterance did not match the owner above the strict threshold.
        const voiceAuth = speakerPipeline.authorizeToolCall(input.name, input.arguments);
        if (!voiceAuth.allowed) {
          const ownerName = speakerPipeline.getState().ownerLabel || 'the account owner';
          debugLog.record(
            'warn',
            'app',
            `Voice auth blocked "${input.name}" (${voiceAuth.reason}, speaker=${voiceAuth.speakerLabel}, score=${voiceAuth.confidence}, voicedMs=${voiceAuth.voicedMs})`,
          );
          return {
            isError: true,
            result: {
              ok: false,
              error: 'voice_not_verified',
              reason: voiceAuth.reason,
              speakerRole: voiceAuth.speakerRole,
              speakerLabel: voiceAuth.speakerLabel,
              isFinancialOrIrreversible: voiceAuth.isFinancialOrIrreversible,
              message:
                voiceAuth.reason === 'guest_speaker'
                  ? `Blocked: the speaker (${voiceAuth.speakerLabel}) is not ${ownerName}. Only ${ownerName}'s verified voice can authorize purchases, tasks, or private account actions.`
                  : `Voice verification did not reach high confidence for ${ownerName} (${voiceAuth.reason}). Ask ${ownerName} to repeat the request clearly to authorize it.`,
            },
          };
        }

        if (input.name === REMEMBER_SPEAKER_VOICE_TOOL_NAME) {
          const rawName = typeof input.arguments?.name === 'string' ? input.arguments.name : '';
          const named = speakerPipeline.nameRecentGuest(rawName);
          if (!named.ok) {
            return { isError: true, result: { ok: false, error: named.error } };
          }
          const updatedProfile = voiceProfileStore?.upsertKnownSpeaker(named.speaker);
          if (updatedProfile) {
            speakerPipeline.setOwnerProfile(updatedProfile);
            if (store.getCloudSession() !== undefined) {
              void backend.saveVoiceProfile(updatedProfile).catch(() => undefined);
            }
          }
          debugLog.record('info', 'app', `Learned household voice "${named.speaker.label}" (${named.speaker.embeddings.length} samples).`);
          return {
            isError: false,
            result: {
              ok: true,
              savedName: named.speaker.label,
              isNew: named.isNew,
              note: `Remembered ${named.speaker.label}'s voice for future recognition (standard non-owner permissions).`,
            },
          };
        }

        if (DESKTOP_LOCAL_TOOL_NAMES.has(input.name) && !mcpManager.hasQualifiedTool(input.name)) {
          const local = await executeDesktopLocalTool(input.name, input.arguments ?? {}, {
            clipboard,
            getActiveWindow: currentActiveWindow,
            captureScreen: capturePrimaryScreenAttachment,
            describeScreen: describeScreenshot,
          });
          if (local) return local;
        }
        if (isTimerReflexToolName(input.name) && desktopTimerManager) {
          return desktopTimerManager.execute(input.name, input.arguments);
        }
        if (input.name === DESKTOP_TV_CONTROL_TOOL_NAME && desktopTvController?.hasConfiguredTv()) {
          return await desktopTvController.execute(input.arguments);
        }
        if (input.name === MEDIA_CONTROL_TOOL_NAME && desktopMediaController) {
          return await desktopMediaController.execute(input.arguments);
        }
        if (input.name === HOME_CONTROL_TOOL_NAME && desktopHomeController?.isConfigured()) {
          return await desktopHomeController.execute(input.arguments);
        }
        if (mcpManager.hasQualifiedTool(input.name)) {
          return await mcpManager.callQualifiedTool(input.name, input.arguments);
        }
        if (input.name === 'delegate_task' && store.getCloudSession() === undefined) {
          const desc =
            typeof input.arguments.task === 'string' && input.arguments.task.trim()
              ? input.arguments.task.trim()
              : typeof input.arguments.description === 'string' && input.arguments.description.trim()
                ? input.arguments.description.trim()
                : '';
          if (desc && cuaStatus.installed && computerTaskRunner && store.getApiKey().key) {
            void computerTaskRunner.runLocalTask(desc);
            return {
              isError: false,
              result: {
                status: 'running',
                target: 'computer',
                message: 'Started desktop task with Cua Driver.',
              },
            };
          }
        }
        const result = await backend.callTool({
          callId: input.callId,
          toolName: input.name,
          toolInput: input.arguments,
          sessionId: input.sessionId,
          voiceAuth: {
            verified: voiceAuth.allowed,
            speakerRole: voiceAuth.speakerRole,
            speakerLabel: voiceAuth.speakerLabel,
            confidence: voiceAuth.confidence,
            voicedMs: voiceAuth.voicedMs,
          },
        });
        if (
          input.name === 'delegate_task' &&
          result.status !== 'error' &&
          typeof result.output === 'object' &&
          result.output !== null &&
          (result.output as { target?: unknown }).target === 'computer'
        ) {
          computerTaskRunner?.triggerPollNow();
        }
        return {
          isError: result.status === 'error',
          result: result.error ?? result.output ?? { status: result.status },
        };
      } catch (error) {
        return {
          isError: true,
          result: { error: error instanceof Error ? error.message : String(error) },
        };
      }
    },
  );

  ipcMain.handle('granola:mcp-list', () => mcpManager.listStatuses());

  ipcMain.handle('granola:mcp-save', async (_event, input: McpServerUpsertInput) => {
    try {
      const status = await mcpManager.upsertServer(input);
      if (
        status.state === 'auth_required' &&
        (input.authMode === 'oauth' || (input.id === undefined && (input.authMode ?? 'auto') === 'auto'))
      ) {
        void mcpManager.startOAuth(status.config.id);
      }
      return { ok: true, status, servers: mcpManager.listStatuses() };
    } catch (error) {
      return {
        ok: false,
        servers: mcpManager.listStatuses(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle('granola:mcp-remove', (_event, id: string) => mcpManager.removeServer(id));

  ipcMain.handle('granola:mcp-toggle', (_event, payload: { id: string; enabled: boolean }) =>
    mcpManager.setServerEnabled(payload.id, payload.enabled),
  );

  ipcMain.handle('granola:mcp-refresh', async (_event, id: string) => {
    await mcpManager.connectServer(id);
    return mcpManager.listStatuses();
  });

  ipcMain.handle('granola:mcp-oauth-start', async (_event, id: string) => {
    void mcpManager.startOAuth(id);
    return mcpManager.listStatuses();
  });

  ipcMain.handle('granola:mcp-oauth-cancel', (_event, id: string) => {
    mcpManager.cancelOAuth(id);
    return mcpManager.listStatuses();
  });

  ipcMain.handle('granola:mcp-oauth-signout', (_event, id: string) =>
    mcpManager.signOutOAuth(id),
  );

  ipcMain.handle(
    'granola:mcp-toggle-tool',
    (_event, payload: { serverId: string; toolName: string; enabled: boolean }) =>
      mcpManager.toggleTool(payload.serverId, payload.toolName, payload.enabled),
  );

  ipcMain.handle('granola:backend-health', (_event, urlOverride?: string) =>
    checkBackendHealthStatus(urlOverride),
  );

  ipcMain.on('granola:wake-audio', (_event, rawBytes: Uint8Array) => {
    if (wakeEngine === undefined || !wakeEngine.isReady || wakeEngine.isPaused) return;
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 4) return;
    // Align buffer copy before viewing as Float32Array.
    const aligned =
      rawBytes.byteOffset % 4 === 0
        ? new Float32Array(rawBytes.buffer, rawBytes.byteOffset, Math.floor(rawBytes.byteLength / 4))
        : new Float32Array(rawBytes.slice().buffer);
    wakeAudioRing.push(aligned);
    wakeEngine.processFrame(aligned, 16_000);
  });

  ipcMain.on('granola:call-audio', (_event, rawBytes: Uint8Array) => {
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 4) return;
    const aligned =
      rawBytes.byteOffset % 4 === 0
        ? new Float32Array(rawBytes.buffer, rawBytes.byteOffset, Math.floor(rawBytes.byteLength / 4))
        : new Float32Array(rawBytes.slice().buffer);
    speakerPipeline.processFrame(aligned);
  });

  ipcMain.on('granola:call-session-active', (_event, payload: { active?: boolean; trigger?: string }) => {
    if (payload?.active) {
      if (!speakerWorker?.isReady && !speakerEngine?.isReady) {
        void initSpeakerEngine(true);
      }
      const preAudio = payload.trigger === 'wake word' ? wakeAudioRing.snapshot() : undefined;
      wakeAudioRing.clear();
      speakerPipeline.startSession(preAudio);
    } else {
      speakerPipeline.stopSession();
    }
  });

  ipcMain.on('granola:call-model-speaking', (_event, speaking: boolean) => {
    speakerPipeline.setModelSpeaking(speaking === true);
  });

  ipcMain.on('granola:call-user-transcript', (_event, text: string) => {
    if (typeof text === 'string' && text.trim()) {
      speakerPipeline.noteUserTranscript(text);
    }
  });

  ipcMain.on('granola:call-signoff-state', (_event, pending: boolean) => {
    if (pending) speakerPipeline.noteSignOffStarted();
    else speakerPipeline.clearSignOff();
  });

  ipcMain.handle('granola:voice-profile-status', async () => {
    const profile = voiceProfileStore?.get() ?? null;
    return {
      engine: speakerStatus,
      profile: summarizeVoiceProfile(profile),
    };
  });

  ipcMain.handle('granola:ensure-speaker-models', () => initSpeakerEngine(true));

  ipcMain.handle('granola:extract-speaker-embedding', async (_event, rawBytes: Uint8Array) => {
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 4) {
      return { ok: false, voicedMs: 0, error: 'Empty audio recording.' };
    }
    const status = await initSpeakerEngine(true);
    if (status.status !== 'ready' || (!speakerWorker?.isReady && !speakerEngine?.isReady)) {
      return {
        ok: false,
        voicedMs: 0,
        error: status.status === 'unavailable' ? status.detail : 'Voice recognition model is still loading.',
      };
    }
    const aligned =
      rawBytes.byteOffset % 4 === 0
        ? new Float32Array(rawBytes.buffer, rawBytes.byteOffset, Math.floor(rawBytes.byteLength / 4))
        : new Float32Array(rawBytes.slice().buffer);
    if (speakerWorker?.isReady) {
      return await speakerWorker.extractFromClip(aligned, { minVoicedMs: 750 });
    }
    return speakerEngine!.extractFromClip(aligned, { minVoicedMs: 750 });
  });

  ipcMain.handle(
    'granola:save-voice-profile',
    async (
      _event,
      input: {
        label?: string;
        embeddings?: number[][];
        dim?: number;
        modelId?: string;
        requireVoiceAuth?: boolean;
        append?: boolean;
      },
    ) => {
      if (!voiceProfileStore) {
        return { ok: false, error: 'Voice profile store is not initialized.' };
      }
      const existing = input.append ? voiceProfileStore.get() : null;
      const mergedEmbeddings = existing
        ? [...existing.embeddings, ...(Array.isArray(input.embeddings) ? input.embeddings : [])].slice(
            -MAX_VOICE_PROFILE_EMBEDDINGS,
          )
        : input.embeddings;
      const valid = validateVoiceEmbeddings(mergedEmbeddings, input.dim ?? existing?.dim);
      if (!valid.ok) {
        return { ok: false, error: valid.error };
      }
      const cloudName = store.getCloudSession()?.name?.split(/\s+/)[0];
      const profile: VoiceProfile = {
        label: input.label?.trim() || existing?.label || cloudName || 'Owner',
        modelId: input.modelId?.trim() || existing?.modelId || SPEAKER_EMBEDDING_MODEL_ID,
        dim: valid.dim,
        embeddings: valid.embeddings,
        requireVoiceAuth: input.requireVoiceAuth ?? existing?.requireVoiceAuth ?? true,
        knownSpeakers: existing?.knownSpeakers ?? voiceProfileStore.get()?.knownSpeakers ?? [],
        updatedAt: Date.now(),
      };
      const saved = voiceProfileStore.save(profile);
      speakerPipeline.setOwnerProfile(saved);
      if (store.getCloudSession() !== undefined) {
        await backend.saveVoiceProfile(saved).catch(() => undefined);
      }
      return { ok: true, profile: summarizeVoiceProfile(saved) };
    },
  );

  ipcMain.handle('granola:set-voice-auth-required', async (_event, required: boolean) => {
    if (!voiceProfileStore) return { ok: false };
    const updated = voiceProfileStore.setRequireVoiceAuth(required === true);
    speakerPipeline.setOwnerProfile(updated);
    if (updated && store.getCloudSession() !== undefined) {
      await backend.updateVoiceProfileSettings({ requireVoiceAuth: updated.requireVoiceAuth }).catch(() => undefined);
    }
    return { ok: Boolean(updated), profile: summarizeVoiceProfile(updated) };
  });

  ipcMain.handle('granola:remove-known-speaker', async (_event, speakerId: string) => {
    if (!voiceProfileStore || typeof speakerId !== 'string' || !speakerId.trim()) return { ok: false };
    const updated = voiceProfileStore.removeKnownSpeaker(speakerId.trim());
    speakerPipeline.setOwnerProfile(updated);
    if (updated && store.getCloudSession() !== undefined) {
      await backend.deleteKnownSpeaker(speakerId.trim()).catch(() => undefined);
    }
    return { ok: Boolean(updated), profile: summarizeVoiceProfile(updated) };
  });

  ipcMain.handle('granola:clear-voice-profile', async () => {
    voiceProfileStore?.clear();
    speakerPipeline.setOwnerProfile(null);
    if (store.getCloudSession() !== undefined) {
      await backend.deleteVoiceProfile().catch(() => undefined);
    }
    return { ok: true };
  });

  ipcMain.handle('granola:test-voice-profile', async (_event, rawBytes: Uint8Array) => {
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 4) {
      return { ok: false, matched: false, similarity: 0, voicedMs: 0, label: '', error: 'Empty audio recording.' };
    }
    const status = await initSpeakerEngine(true);
    if (status.status !== 'ready' || (!speakerWorker?.isReady && !speakerEngine?.isReady)) {
      return {
        ok: false,
        matched: false,
        similarity: 0,
        voicedMs: 0,
        label: '',
        error: status.status === 'unavailable' ? status.detail : 'Voice recognition model is still loading.',
      };
    }
    const aligned =
      rawBytes.byteOffset % 4 === 0
        ? new Float32Array(rawBytes.buffer, rawBytes.byteOffset, Math.floor(rawBytes.byteLength / 4))
        : new Float32Array(rawBytes.slice().buffer);
    return await speakerPipeline.testVoiceClip(aligned);
  });

  ipcMain.on('granola:wake-reset', () => {
    wakeEngine?.resetStream();
  });

  ipcMain.on('granola:wake-paused', (_event, paused: boolean) => {
    if (wakeEngine === undefined) return;
    const enabled = store.getSettings().wakeWordEnabled;
    wakeEngine.setPaused(paused || !enabled);
  });

  ipcMain.handle('granola:ensure-wake-model', () => initWakeWordEngine(true));

  ipcMain.on('granola:test-wake', () => {
    sendToRenderer('granola:wake-detected', store.getSettings().wakePhrase);
  });

  ipcMain.on('granola:state', (_event, state: RendererStateReport) => {
    tray.setStatus(state.phase, state.detail ?? '', state.muted === true);
    syncOrbForState(state);
    chatService?.setVoiceState(state.phase, state.muted === true);
  });

  ipcMain.on('granola:voice-error', (_event, message: string) => {
    if (typeof message !== 'string' || !message.trim()) return;
    console.error('[eevee] voice call failed:', message);
    chatService?.setVoiceError(message.slice(0, 500));
  });

  ipcMain.on('granola:log', (_event, message: unknown) => {
    if (typeof message === 'string') debugLog.record('info', 'app', message);
  });

  ipcMain.on('granola:audio-level', (_event, level: number) => {
    if (!orbVisible) return;
    if (typeof level !== 'number' || !Number.isFinite(level)) return;
    sendToOrb({ visible: true, phase: orbPhase, level: Math.max(0, Math.min(1, level)) });
  });

  ipcMain.on('granola:mic-level', (_event, level: number) => {
    if (typeof level !== 'number' || !Number.isFinite(level)) return;
    const clamped = Math.max(0, Math.min(1, level));
    tray.setUserAudioLevel(clamped);
    if (orbVisible) {
      sendToOrb({ visible: true, phase: orbPhase, userLevel: clamped });
    }
  });

  ipcMain.handle('granola:open-external', async (_event, url: string) => {
    if (typeof url === 'string' && url.startsWith('https://')) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('granola:read-clipboard', () => clipboard.readText());

  ipcMain.on('granola:hide-window', () => {
    settingsWindow?.hide();
  });

  ipcMain.on('granola:quit', () => {
    isQuitting = true;
    app.quit();
  });

  ipcMain.handle(
    'granola:decide',
    async (_event, payload: { confirmationId: string; decision: 'approved' | 'denied' }) => {
      const result = await backend.decide(payload.confirmationId, payload.decision);
      await refreshConfirmations();
      return result;
    },
  );

  ipcMain.handle('granola:chat-get-state', (): ChatStateSnapshot => chatService.getSnapshot());

  ipcMain.handle(
    'granola:send-chat-prompt',
    async (
      _event,
      input: {
        text: string;
        mode: ChatMode;
        thinking: ChatThinkingMode;
        shareScreen?: boolean;
        attachments?: ChatAttachment[];
        fromComposer?: boolean;
      },
    ) => {
      if (input.fromComposer && (chatWindow === undefined || chatWindow.isDestroyed() || !chatWindow.isVisible())) {
        showChatWindow();
      }
      const attachments: ChatAttachment[] = Array.isArray(input.attachments) ? [...input.attachments] : [];
      if (input.shareScreen && !attachments.some((att) => att.kind === 'screen')) {
        const shot = await capturePrimaryScreenAttachment();
        if (shot) attachments.push(shot);
      }
      if (input.mode === 'task') {
        void chatService.sendTask({ description: input.text, attachments });
      } else {
        // Situational awareness: always the app/window/URL as text; clipboard and a screenshot
        // only when the message asks for them ("summarize what I copied", "look at this").
        const intent = detectDesktopIntent(input.text ?? '');
        if (intent.screen && !attachments.some((att) => att.mimeType.startsWith('image/'))) {
          const shot = await capturePrimaryScreenAttachment();
          if (shot) attachments.push(shot);
        }
        const desktopContext: Promise<DesktopContext | undefined> = Promise.all([
          currentActiveWindow().catch(() => null),
          intent.clipboard ? readClipboardSnapshot(clipboard) : Promise.resolve(null),
        ]).then(([window, clip]) =>
          buildDesktopContext({ window, clipboard: clip, capabilities: currentDesktopChatCapabilities() }),
        );
        void chatService.sendChatMessage({
          text: input.text,
          thinking: input.thinking ?? 'auto',
          attachments,
          desktopContext,
        });
      }
    },
  );

  ipcMain.handle('granola:stop-chat-stream', () => {
    chatService.stopStreaming();
  });

  ipcMain.handle('granola:cancel-chat-task', async (_event, entryId: string) => {
    await chatService.cancelTask(entryId);
  });

  ipcMain.handle('granola:delete-chat-entry', (_event, entryId: string) => {
    if (typeof entryId === 'string' && entryId.trim()) {
      chatService.deleteEntry(entryId.trim());
    }
  });

  ipcMain.handle('granola:insert-context-divider', () => {
    chatService.insertContextDivider('Fresh context');
  });

  ipcMain.handle('granola:capture-screen', () => capturePrimaryScreenAttachment());

  ipcMain.handle('granola:pick-images', async (event): Promise<ChatAttachment[]> => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    composerDialogOpen = true;
    try {
      const opts: Electron.OpenDialogOptions = {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
      };
      const result = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
      if (result.canceled || result.filePaths.length === 0) return [];
      const out: ChatAttachment[] = [];
      for (const filePath of result.filePaths.slice(0, 6)) {
        try {
          const data = readFileSync(filePath);
          if (data.length > 8 * 1024 * 1024) continue;
          out.push({
            id: `img-${Date.now()}-${out.length}`,
            name: basename(filePath),
            mimeType: mimeTypeForImagePath(filePath),
            dataBase64: data.toString('base64'),
            kind: 'image',
          });
        } catch {
          // Skip unreadable files.
        }
      }
      return out;
    } finally {
      composerDialogOpen = false;
      if (parent === chatWindow && chatWindow && !chatWindow.isDestroyed()) {
        chatWindow.focus();
      }
    }
  });

  ipcMain.on('granola:open-chat-window', (_event, draft?: ComposerDraftTransfer) => {
    showChatWindow(draft);
  });

  ipcMain.on('granola:hide-chat-window', () => {
    chatWindow?.hide();
  });

  ipcMain.on('granola:hide-composer-window', () => {
    chatWindow?.hide();
  });

  ipcMain.on('granola:resize-composer-window', () => {
    // Desktop app window is user-resizable; no-op for legacy composer resize calls.
  });

  ipcMain.on('granola:set-overlay-mouse-passthrough', (_event, ignore: boolean) => {
    if (orbWindow === undefined || orbWindow.isDestroyed()) return;
    if (ignore) {
      orbWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      orbWindow.setIgnoreMouseEvents(false);
    }
  });

  ipcMain.on('granola:append-voice-turn', (_event, payload: { source: 'user' | 'model'; text: string }) => {
    if (payload && (payload.source === 'user' || payload.source === 'model') && typeof payload.text === 'string') {
      chatService.appendVoiceTurn(payload.source, payload.text);
    }
  });

  ipcMain.on('granola:toggle-talk-req', () => {
    if (!store.getApiKeyStatus().configured) {
      void startCloudSignIn();
      return;
    }
    sendToRenderer('granola:toggle-talk');
  });

  ipcMain.on('granola:end-call-req', () => {
    lastFloatingCallActionAt = Date.now();
    sendToRenderer('granola:end-call');
  });

  ipcMain.on('granola:toggle-mute-req', () => {
    lastFloatingCallActionAt = Date.now();
    sendToRenderer('granola:toggle-mute');
  });

  ipcMain.handle(
    'granola:api-fetch',
    async (
      _event,
      payload: {
        path: string;
        init?: { method?: string; body?: string; headers?: Record<string, string> };
      },
    ) => {
      const rawPath = typeof payload?.path === 'string' ? payload.path : '';
      if (!rawPath.startsWith('/')) {
        return {
          ok: false,
          status: 400,
          bodyText: JSON.stringify({ error: 'invalid_path', message: 'API path must start with /' }),
        };
      }
      const baseUrl = store.getSettings().backendUrl.replace(/\/+$/, '');
      const token = store.getCloudSession()?.token;
      // Local-only desktop fallback: if not signed in to cloud, mint a dictation grant directly using the local Gemini API key.
      if (rawPath === '/v1/dictation/session' && !token) {
        const localKey = store.getApiKey().key?.trim();
        if (!localKey) {
          return {
            ok: false,
            status: 503,
            bodyText: JSON.stringify({
              error: 'no_key',
              message: 'Add a Google Gemini API key in Settings to use dictation.',
            }),
          };
        }
        try {
          const parsed = payload.init?.body ? (JSON.parse(payload.init.body) as { languages?: unknown }) : {};
          const rawLangs = Array.isArray(parsed.languages) ? parsed.languages : [];
          const {
            DICTATION_GOOGLE_API_VERSION,
            DICTATION_MODEL,
            DICTATION_SESSION_MINUTES,
            dictationLanguages,
          } = await import('@eevee/shared');
          const now = Date.now();
          const startBy = now + 60_000;
          const expiresAt = now + (DICTATION_SESSION_MINUTES + 1) * 60_000;
          const languages = dictationLanguages(rawLangs);
          const googleRes = await fetch(
            `https://generativelanguage.googleapis.com/${DICTATION_GOOGLE_API_VERSION}/auth_tokens`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-goog-api-key': localKey },
              body: JSON.stringify({
                uses: 1,
                expireTime: new Date(expiresAt).toISOString(),
                newSessionExpireTime: new Date(startBy).toISOString(),
                bidiGenerateContentSetup: {
                  model: `models/${DICTATION_MODEL}`,
                  generationConfig: { responseModalities: ['TEXT'] },
                  inputAudioTranscription: languages.length > 0 ? { languageCodes: languages } : {},
                },
              }),
              signal: AbortSignal.timeout(10_000),
            },
          );
          if (!googleRes.ok) {
            const code = googleRes.status === 429 ? 'limit' : googleRes.status === 401 || googleRes.status === 403 || googleRes.status === 400 ? 'key_refused' : 'provider';
            const message =
              code === 'key_refused'
                ? 'Google did not accept your Gemini API key. Check it in Settings.'
                : code === 'limit'
                  ? 'Your Google API key is over its rate limit. Try again in a minute.'
                  : 'Google could not start dictation. Try again in a moment.';
            return { ok: false, status: googleRes.status, bodyText: JSON.stringify({ error: code, message }) };
          }
          const data = (await googleRes.json().catch(() => null)) as { name?: unknown } | null;
          if (typeof data?.name !== 'string' || !data.name) {
            return {
              ok: false,
              status: 502,
              bodyText: JSON.stringify({ error: 'provider', message: 'Google could not start dictation. Try again in a moment.' }),
            };
          }
          return {
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
              provider: 'google',
              model: DICTATION_MODEL,
              token: data.name,
              apiVersion: DICTATION_GOOGLE_API_VERSION,
              startBy,
              expiresAt,
              languages,
            }),
          };
        } catch {
          return {
            ok: false,
            status: 502,
            bodyText: JSON.stringify({ error: 'provider', message: 'Google did not answer. Try again in a moment.' }),
          };
        }
      }
      try {
        const res = await fetch(`${baseUrl}${rawPath}`, {
          method: payload.init?.method ?? 'GET',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(payload.init?.headers ?? {}),
          },
          ...(payload.init?.body !== undefined ? { body: payload.init.body } : {}),
        });
        const bodyText = await res.text().catch(() => '');
        return { ok: res.ok, status: res.status, bodyText };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, status: 0, bodyText: JSON.stringify({ error: 'network_error', message }) };
      }
    },
  );

  ipcMain.on('granola:open-settings-req', (_event, tab?: SettingsTab) => {
    openWebSettings(tab ?? 'general');
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  // Records crashes without changing how they are handled.
  process.on('uncaughtExceptionMonitor', (error) => debugLog.record('error', 'main', error));
  app.on('web-contents-created', (_created, contents) => {
    contents.on('console-message', ({ level, message }) => {
      if (level === 'error') debugLog.record('error', 'window', message);
    });
    contents.on('render-process-gone', (_gone, details) => {
      debugLog.record('error', 'window', `process gone: ${details.reason} (${details.exitCode})`);
    });
    contents.on('did-fail-load', (_failed, code, description, url) => {
      debugLog.record('error', 'window', `failed to load ${url}: ${description} (${code})`);
    });
  });

  app.on('second-instance', () => {
    if (chatWindow !== undefined && !chatWindow.isDestroyed()) {
      showChatWindow();
      return;
    }
    if (app.isReady() && store !== undefined) {
      void createChatWindow().then((win) => {
        chatWindow = win;
        showChatWindow();
      });
    }
  });

  app.whenReady().then(async () => {
    // Show in macOS Dock as a full desktop app; set AppUserModelId on Windows.
    if (process.platform === 'darwin') {
      app.setActivationPolicy('regular');
      await app.dock?.show();
      const dockIcon = resolveAppIconPath();
      if (dockIcon !== undefined) {
        try {
          app.dock?.setIcon(dockIcon);
        } catch {
          // Ignore if Dock icon cannot be overridden.
        }
      }
      const micAccess = systemPreferences.getMediaAccessStatus('microphone');
      if (micAccess === 'not-determined') {
        void systemPreferences.askForMediaAccess('microphone').catch(() => undefined);
      }
    } else if (process.platform === 'win32') {
      app.setAppUserModelId('com.handlemotion.granola');
    }

    // Grant microphone access for our own local renderer only.
    electronSession.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(permission === 'media');
    });

    const cipher: SecretCipher = {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (text) => safeStorage.encryptString(text),
      decryptString: (buf) => safeStorage.decryptString(buf),
    };

    store = new DesktopStore({
      userDataDir: app.getPath('userData'),
      cipher,
      defaults: desktopConfig,
    });

    backend = new BackendClient(store.getSettings().backendUrl, () => store.getCloudSession()?.token);

    chatStore = new ChatStore(app.getPath('userData'));
    chatService = new ChatService({
      chatStore,
      desktopStore: store,
      getBackend: () => backend,
      getComputerTaskRunner: () => computerTaskRunner,
      isCuaInstalled: () => cuaStatus.installed,
      onStateChange: (snapshot) => broadcastChatState(snapshot),
      onClientActions: applyDesktopClientActions,
    });

    activeWindowTracker = new ActiveWindowTracker({
      platform: process.platform,
      pollIntervalMs: ACTIVE_WINDOW_POLL_MS[process.platform] ?? 0,
      isOwnAppFocused: isEeveeWindowFocused,
      isOwnApp: isOwnAppInfo,
      idleSkipMs: 2 * 60_000,
      getIdleMs: () => powerMonitor.getSystemIdleTime() * 1000,
    });
    activeWindowTracker.start();

    computerTaskRunner = new ComputerTaskRunner({
      getBackend: () => backend,
      getComputerId: () => store.getOrCreateDeviceId(),
      isCloudSignedIn: () => store.getCloudSession() !== undefined,
      getLocalApiKey: () => store.getApiKey().key,
      onTaskComplete: ({ result }) => {
        const title = result.ok ? 'Eevee finished on your computer' : 'Desktop task failed';
        const body = (result.ok ? result.summary : (result.error ?? 'Unknown error')).slice(0, 220);
        new Notification({ title, body }).show();
      },
    });

    mcpManager = new McpManager({
      userDataDir: app.getPath('userData'),
      cipher,
      openExternal: async (url) => {
        if (!isAllowedOAuthUrl(url)) {
          throw new Error('Blocked unsafe OAuth authorization URL.');
        }
        await shell.openExternal(url);
      },
      onChange: (statuses) => {
        tray?.setMcpSummary(mcpManager.getSummaryCounts());
        sendToRenderer('granola:mcp-changed', statuses);
      },
    });

    updater = new UpdateController({
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      autoUpdater: loadElectronAutoUpdater(),
      onStatusChange: (status) => {
        tray?.setUpdateStatus(status);
        sendToRenderer('granola:update-status', status);
      },
      onNotify: (title, body, onClick) => {
        const notification = new Notification({ title, body });
        if (onClick !== undefined) {
          notification.on('click', onClick);
        }
        notification.show();
      },
      onOpenExternal: async (url) => {
        if (url.startsWith('https://')) {
          await shell.openExternal(url);
        }
      },
      onBeforeQuitAndInstall: () => {
        isQuitting = true;
      },
      onQuitForInstall: () => {
        isQuitting = true;
        app.quit();
      },
    });

    tray = new TrayController(resolveTrayAssetsDir(), {
      onOpenComposer: () => {
        showComposerWindow();
      },
      onOpenChat: () => {
        showChatWindow();
      },
      onToggleTalk: () => {
        if (!store.getApiKeyStatus().configured) {
          void startCloudSignIn();
          return;
        }
        sendToRenderer('granola:toggle-talk');
      },
      onToggleMute: () => sendToRenderer('granola:toggle-mute'),
      onOpenSettings: () => {
        openWebSettings();
      },
      onSignIn: () => {
        void startCloudSignIn();
      },
      onSignOut: () => {
        handleCloudSignOut();
      },
      onUpdateSettings: (patch) => {
        applySettingsPatch(patch);
      },
      onCopyDebugInfo: () => {
        void copyDebugInfo();
      },
      onCheckForUpdates: () => {
        void updater?.checkForUpdates(true);
      },
      onInstallOrOpenUpdate: () => {
        void updater?.installOrOpenUpdate();
      },
      onQuit: () => {
        isQuitting = true;
        app.quit();
      },
      onCuaAction: () => {
        if (!cuaStatus.installed) {
          void shell.openExternal(CUA_QUICKSTART_URL);
          return;
        }
        if (launchCuaPermissionsGrant(cuaStatus.binaryPath)) {
          setTimeout(() => {
            void probeCuaDriverStatus({ binaryPath: cuaStatus.binaryPath }).then((next) => {
              cuaStatus = next;
              tray.setCuaStatus(next);
            });
          }, 5_000).unref();
        } else {
          void shell.openExternal(CUA_QUICKSTART_URL);
        }
      },
      onDecide: (confirmationId, decision) => {
        void backend
          .decide(confirmationId, decision)
          .then((result) => {
            tray.setPending(pendingCache.filter((request) => request.id !== confirmationId));
            void refreshConfirmations();
            if (result.executed) {
              new Notification({ title: 'Done', body: 'The action was approved and ran.' }).show();
            }
          })
          .catch((error: unknown) => {
            new Notification({
              title: 'Could not record your decision',
              body: error instanceof Error ? error.message : String(error),
            }).show();
          });
      },
    });

    registerIpcHandlers();

    // End any active voice session immediately on system sleep or screen lock so per-second
    // voice billing never continues while the lid is closed or the computer is locked.
    const endActiveCallOnPowerEvent = (): void => {
      sendToRenderer('granola:end-call');
    };
    powerMonitor.on('suspend', endActiveCallOnPowerEvent);
    powerMonitor.on('lock-screen', endActiveCallOnPowerEvent);

    const initialSession = store.getCloudSession();
    tray.init(store.getSettings(), updater.getStatus());
    tray.setAuthState(initialSession !== undefined, initialSession?.email ?? '');
    tray.setStatus(store.getApiKeyStatus().configured ? 'listening' : 'setup');

    if (!app.isPackaged && process.env.EEVEE_SEED_PREVIEW === '1') {
      const existing = chatStore.list();
      const now = Date.now();
      if (!existing.some((e) => e.kind === 'user' || e.kind === 'assistant')) {
        chatStore.append({
          id: 'preview-u1',
          kind: 'user',
          text: 'Did my deploy finish?',
          at: now - 3 * 60_000,
          source: 'text',
          mode: 'chat',
        });
        chatStore.append({
          id: 'preview-a1',
          kind: 'assistant',
          text: 'Yes — production deploy **#418** succeeded in `42s` with zero warnings.',
          at: now - 2.9 * 60_000,
          source: 'text',
        });
        chatStore.append({
          id: 'preview-u2',
          kind: 'user',
          text: 'What port is the local bridge on?',
          at: now - 60_000,
          source: 'text',
          mode: 'chat',
        });
        chatStore.append({
          id: 'preview-a2',
          kind: 'assistant',
          text: 'It binds automatically on `127.0.0.1` and syncs the port to your account.',
          at: now - 55_000,
          source: 'text',
        });
      }
      if (!existing.some((e) => e.kind === 'task')) {
        chatStore.append({
          id: 'preview-t1',
          kind: 'task',
          taskId: 'task-preview-1',
          description: 'Sync Intercom MCP credentials',
          target: 'cloud',
          status: 'running',
          output: 'Connecting to workspace and verifying OAuth scopes…',
          createdAt: now - 2 * 60_000,
          updatedAt: now - 15_000,
        });
        chatStore.append({
          id: 'preview-t2',
          kind: 'task',
          taskId: 'task-preview-2',
          description: 'Check production deploy logs',
          target: 'cloud',
          status: 'completed',
          output: 'Deploy #418 healthy across all regions. Zero error spikes in the last 15m.',
          createdAt: now - 45 * 60_000,
          updatedAt: now - 44 * 60_000,
          finishedAt: now - 44 * 60_000,
        });
      }
    }

    settingsWindow = await createSettingsWindow();
    orbWindow = await createOrbWindow();
    callMuteWindow = await createCallButtonWindow('mute');
    callEndWindow = await createCallButtonWindow('end');
    chatWindow = await createChatWindow();
    startConfirmationPolling();
    startCloudSyncPolling();
    updater.start();

    desktopTvController = new DesktopLgTvController({
      onClientKeySaved: (info) => {
        uploadTvPairKeyToCloud(info);
        void registerAndSyncCloudConfig();
      },
    });
    desktopMediaController = new DesktopMediaController();
    desktopHomeController = new DesktopHomeController();
    desktopTimerManager = new DesktopTimerManager({
      stateDir: app.getPath('userData'),
      onTimerDone: (timer) => {
        const durationLabel = formatTimerDuration(timer.durationSeconds);
        const body = timer.label
          ? `${timer.label} (${durationLabel}) is done.`
          : `${durationLabel} timer is done.`;
        new Notification({
          title: timer.label ? `${timer.label} timer done` : 'Timer done',
          body,
          silent: false,
        }).show();
        sendToRenderer('granola:timer-done', {
          id: timer.id,
          label: timer.label,
          durationSeconds: timer.durationSeconds,
        });
      },
    });
    localBridge = new LocalBridgeServer({
      getAllowedOrigins: () => buildAllowedBridgeOrigins(),
      getDeviceId: () => store.getOrCreateDeviceId(),
      getTvStatus: () =>
        desktopTvController?.getBridgeStatus() ?? {
          configured: false,
          paired: false,
          ip: null,
          name: 'LG TV',
          macConfigured: false,
        },
      controlTv: async (args) => {
        if (!desktopTvController) {
          return { isError: true, result: { error: 'TV controller is not initialized.' } };
        }
        return desktopTvController.execute(args);
      },
      onTvsDiscovered: (tvs) => {
        void pushDiscoveredTvsToCloud(tvs);
      },
      onTvPaired: (result) => {
        desktopTvController?.refreshConfig();
        uploadTvPairKeyToCloud({
          ip: result.ip,
          name: result.name,
          ...(result.mac ? { mac: result.mac } : {}),
          ...(result.clientKey ? { clientKey: result.clientKey } : {}),
        });
        void registerAndSyncCloudConfig();
      },
      onTvConfigSynced: () => {
        desktopTvController?.refreshConfig();
      },
    });
    await localBridge.start().catch(() => undefined);

    tvDiscoveryInitialTimer = setTimeout(() => {
      void discoverLgTvs({ timeoutMs: 2_200 })
        .then((tvs) => pushDiscoveredTvsToCloud(tvs))
        .catch(() => undefined);
    }, TV_DISCOVERY_INITIAL_DELAY_MS);
    tvDiscoveryInitialTimer.unref();

    tvDiscoveryTimer = setInterval(() => {
      void discoverLgTvs({ timeoutMs: 2_200 })
        .then((tvs) => pushDiscoveredTvsToCloud(tvs))
        .catch(() => undefined);
    }, TV_DISCOVERY_INTERVAL_MS);
    tvDiscoveryTimer.unref();

    if (initialSession !== undefined) {
      computerTaskRunner.start();
      chatService.startCloudSync();
      void registerAndSyncCloudConfig();
    }

    // Probe Cua Driver in the background so startup never blocks on TCC checks.
    void probeCuaDriverStatus()
      .then((status) => {
        cuaStatus = status;
        tray.setCuaStatus(status);
        if (status.installed && store.getCloudSession() !== undefined) {
          void registerAndSyncCloudConfig();
        }
      })
      .catch(() => undefined);

    // Global shortcut for instant hands-free trigger or stop.
    tray.setCallShortcut(GLOBAL_SHORTCUT);
    const callShortcutRegistered = globalShortcut.register(GLOBAL_SHORTCUT, () => {
      noteSummon();
      if (!store.getApiKeyStatus().configured) {
        void startCloudSignIn();
        return;
      }
      sendToRenderer('granola:toggle-talk');
    });
    if (callShortcutRegistered) {
      console.log(`[eevee] call mode shortcut registered: ${GLOBAL_SHORTCUT}`);
    } else {
      console.warn(`[eevee] failed to register call mode shortcut: ${GLOBAL_SHORTCUT}`);
    }

    if (globalShortcut.register(DEBUG_INFO_SHORTCUT, () => void copyDebugInfo())) {
      tray.setDebugShortcut(DEBUG_INFO_SHORTCUT);
    } else {
      console.warn(`[eevee] failed to register debug info shortcut: ${DEBUG_INFO_SHORTCUT}`);
    }

    // Initialize local voiceprint store and sync with cloud when signed in.
    voiceProfileStore = new VoiceProfileStore(app.getPath('userData'));
    speakerPipeline.setOwnerProfile(voiceProfileStore.get());
    void syncVoiceProfileFromCloud();

    // Boot offline wake-word & speaker-recognition engines in the background (download once if missing).
    if (process.env.EEVEE_SKIP_WAKEWORD !== '1') {
      void initWakeWordEngine(true);
      void initSpeakerEngine(true);
    }

    const launchedHidden = process.argv.includes('--hidden');
    const showOnStart =
      (!app.isPackaged && process.env.EEVEE_SHOW_ON_START === '1') ||
      (process.platform === 'win32' && !launchedHidden);
    if (showOnStart) {
      showChatWindow();
    }

    // On first launch when not signed in, prompt via notification to sign in via browser.
    if (!store.getApiKeyStatus().configured && !showOnStart) {
      const n = new Notification({
        title: 'Sign in to Eevee',
        body: 'Click here or choose “Sign in to Eevee…” in the menu bar to connect your account.',
      });
      n.on('click', () => {
        void startCloudSignIn();
      });
      n.show();
    }
  });

  app.on('activate', () => {
    // Clicking the floating macOS call buttons (mute / hang up) fires activate on mousedown
    // before the renderer click IPC arrives, so guard both by cursor hit-test and timestamp.
    if (isFloatingCallActivationSuppressed()) return;
    showChatWindow();
  });

  app.on('window-all-closed', () => {
    // Stay alive in the menu bar / Dock with no visible windows.
  });

  app.on('before-quit', () => {
    activeWindowTracker?.stop();
    isQuitting = true;
    globalShortcut.unregisterAll();
    if (confirmationPoll !== undefined) clearTimeout(confirmationPoll);
    if (cloudSyncTimer !== undefined) clearInterval(cloudSyncTimer);
    if (tvDiscoveryInitialTimer !== undefined) clearTimeout(tvDiscoveryInitialTimer);
    if (tvDiscoveryTimer !== undefined) clearInterval(tvDiscoveryTimer);
    if (orbHideTimer !== undefined) clearTimeout(orbHideTimer);
    desktopTvController?.close();
    desktopTimerManager?.dispose();
    speakerPipeline.stopSession();
    speakerWorker?.dispose();
    speakerEngine?.dispose();
    void localBridge?.close();
    computerTaskRunner?.dispose();
    chatService?.dispose();
    wakeEngine?.dispose();
    updater?.applyPendingUpdateOnQuit();
    updater?.dispose();
    void mcpManager?.dispose();
    tray?.dispose();
  });
}
