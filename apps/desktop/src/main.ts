import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BrowserWindow,
  Notification,
  app,
  clipboard,
  globalShortcut,
  ipcMain,
  safeStorage,
  screen,
  session as electronSession,
  shell,
  systemPreferences,
} from 'electron';
import { BackendClient } from './backend-client.js';
import type {
  BackendHealthStatus,
  DesktopBootstrap,
  OrbUpdatePayload,
  RendererStateReport,
  SettingsTab,
  WakeWordEngineState,
} from './bridge.js';
import { loadDesktopConfig } from './config.js';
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
import {
  NativeSettingsController,
  resolveNativeSettingsBinary,
  type NativeSettingsSnapshot,
} from './settings-window.js';
import { TrayController } from './tray.js';
import { UpdateController, type AutoUpdaterLike, type UpdateStatus } from './updater.js';
import { HeyGranolaWakeWordEngine } from './wakeword/kws-engine.js';
import { downloadKwsModel, findExistingKwsModel } from './wakeword/model-manager.js';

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
const desktopConfig = loadDesktopConfig();

const SETTINGS_WIDTH = 448;
const SETTINGS_HEIGHT = 610;
const ORB_SIZE = 116;
const ORB_BOTTOM_MARGIN = 22;
const GLOBAL_SHORTCUT = 'CommandOrControl+Shift+G';
const SHORTCUT_LABEL = process.platform === 'darwin' ? '⌘⇧G' : 'Ctrl+Shift+G';

let store: DesktopStore;
let mcpManager: McpManager;
let backend: BackendClient;
let tray: TrayController;
let updater: UpdateController | undefined;
let settingsWindow: BrowserWindow | undefined;
let nativeSettings: NativeSettingsController | undefined;
let orbWindow: BrowserWindow | undefined;
let orbVisible = false;
let orbPhase: OrbUpdatePayload['phase'] = 'hidden';
let orbHideTimer: NodeJS.Timeout | undefined;
let wakeEngine: HeyGranolaWakeWordEngine | undefined;
let wakeStatus: WakeWordEngineState = { status: 'loading', detail: 'Initializing wake word…' };
let wakeDownloadInFlight: Promise<WakeWordEngineState> | undefined;
let confirmationPoll: NodeJS.Timeout | undefined;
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

function sendToRenderer(channel: string, ...args: unknown[]): void {
  if (settingsWindow !== undefined && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send(channel, ...args);
  }
}

function sendToOrb(payload: OrbUpdatePayload): void {
  if (orbWindow !== undefined && !orbWindow.isDestroyed()) {
    orbWindow.webContents.send('granola:orb-update', payload);
  }
}

function setWakeStatus(next: WakeWordEngineState): void {
  wakeStatus = next;
  sendToRenderer('granola:wake-status', next);
  nativeSettings?.pushSnapshot();
}

function positionSettingsWindow(win: BrowserWindow): void {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const workArea = display.workArea;
  const x = Math.round(workArea.x + (workArea.width - SETTINGS_WIDTH) / 2);
  const y = Math.round(workArea.y + Math.max(40, (workArea.height - SETTINGS_HEIGHT) / 3));
  win.setPosition(x, y, false);
}

function getNativeSettingsSnapshot(): NativeSettingsSnapshot {
  return {
    settings: store.getSettings(),
    apiKey: store.getApiKeyStatus(),
    wakeWord: wakeStatus,
    mcpServers: mcpManager.listStatuses(),
    shortcutLabel: SHORTCUT_LABEL,
    appVersion: app.getVersion(),
  };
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

function showSettingsWindow(openSettingsView = true, tab?: SettingsTab): void {
  if (nativeSettings !== undefined) {
    const targetPane: SettingsTab =
      tab ?? (!store.getApiKeyStatus().configured ? 'connections' : 'general');
    nativeSettings.show(targetPane);
    return;
  }
  if (settingsWindow === undefined || settingsWindow.isDestroyed()) return;
  if (openSettingsView) {
    sendToRenderer('granola:open-settings', tab);
  }
  if (!settingsWindow.isVisible()) {
    positionSettingsWindow(settingsWindow);
  }
  settingsWindow.show();
  settingsWindow.focus();
}

function positionOrbWindow(win: BrowserWindow): void {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const workArea = display.workArea;
  const x = Math.round(workArea.x + (workArea.width - ORB_SIZE) / 2);
  const y = Math.round(workArea.y + workArea.height - ORB_SIZE - ORB_BOTTOM_MARGIN);
  win.setPosition(x, y, false);
}

function syncOrbForState(state: RendererStateReport): void {
  if (orbWindow === undefined || orbWindow.isDestroyed()) return;

  const shouldShow = state.phase === 'connecting' || state.phase === 'live';

  if (shouldShow) {
    if (orbHideTimer !== undefined) {
      clearTimeout(orbHideTimer);
      orbHideTimer = undefined;
    }

    const nextPhase: OrbUpdatePayload['phase'] =
      state.phase === 'live' ? (state.muted === true ? 'muted' : 'live') : 'connecting';
    orbPhase = nextPhase;

    if (!orbVisible) {
      positionOrbWindow(orbWindow);
      orbWindow.showInactive();
      orbVisible = true;
    }
    sendToOrb({ visible: true, phase: nextPhase });
  } else if (orbVisible) {
    orbVisible = false;
    orbPhase = 'hidden';
    sendToOrb({ visible: false, phase: 'hidden', level: 0 });
    if (orbHideTimer !== undefined) {
      clearTimeout(orbHideTimer);
    }
    orbHideTimer = setTimeout(() => {
      orbHideTimer = undefined;
      if (!orbVisible && orbWindow !== undefined && !orbWindow.isDestroyed()) {
        orbWindow.hide();
      }
    }, 280);
    orbHideTimer.unref();
  }
}

function applySettingsPatch(patch: Partial<UserSettings>): UserSettings {
  const previous = store.getSettings();
  const updated = store.updateSettings(patch);

  if (updated.backendUrl !== previous.backendUrl) {
    backend = new BackendClient(updated.backendUrl, () => store.getCloudSession()?.token);
  }

  if ((process.platform === 'darwin' || process.platform === 'win32') && updated.openAtLogin !== previous.openAtLogin) {
    try {
      app.setLoginItemSettings({ openAtLogin: updated.openAtLogin });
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

  tray.setSettings(updated);
  sendToRenderer('granola:settings-changed', updated);
  nativeSettings?.pushSnapshot();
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

async function createSettingsWindow(): Promise<BrowserWindow> {
  const iconPath = resolveAppIconPath();
  const win = new BrowserWindow({
    width: SETTINGS_WIDTH,
    height: SETTINGS_HEIGHT,
    show: false,
    title: 'Granola Settings',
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

  win.setIgnoreMouseEvents(true, { forward: true });
  win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  await win.loadFile(join(here, 'renderer', 'orb.html'));
  return win;
}

async function refreshConfirmations(): Promise<void> {
  try {
    const { confirmations } = await backend.pendingConfirmations();
    const fresh = confirmations.filter((request) => !pendingCache.some((known) => known.id === request.id));
    pendingCache = confirmations;
    tray.setPending(confirmations);
    for (const request of fresh) {
      new Notification({
        title: 'Granola needs a yes',
        body: `${request.summary}\n${request.details}`.slice(0, 300),
      }).show();
      sendToRenderer('granola:confirmation', request);
    }
  } catch {
    // Optional local backend sidecar not running; stay silent.
  }
}

function startConfirmationPolling(): void {
  if (confirmationPoll !== undefined) return;
  confirmationPoll = setInterval(() => void refreshConfirmations(), 5000);
  confirmationPoll.unref();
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
  ipcMain.handle('granola:bootstrap', (): DesktopBootstrap => ({
    settings: store.getSettings(),
    apiKey: store.getApiKeyStatus(),
    wakeWord: wakeStatus,
    mcpServers: mcpManager.listStatuses(),
    platform: process.platform,
    shortcutLabel: SHORTCUT_LABEL,
    appVersion: app.getVersion(),
    updateStatus: updater?.getStatus() ?? { phase: 'idle', currentVersion: app.getVersion() },
  }));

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
      nativeSettings?.pushSnapshot();
      return { ok: true, status };
    }
    const status = store.saveApiKey(rawKey);
    sendToRenderer('granola:api-key-changed', status);
    nativeSettings?.pushSnapshot();
    return { ok: true, status };
  });

  ipcMain.handle('granola:sign-in-cloud', async () => {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const state = randomBytes(16).toString('base64url');
    const baseUrl = store.getSettings().backendUrl.replace(/\/+$/, '');

    return new Promise<{ ok: boolean; status: ReturnType<DesktopStore['getApiKeyStatus']>; error?: string }>((resolve) => {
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
            res.writeHead(400, { 'content-type': 'text/html' });
            res.end('<h3>Sign-in failed</h3><p>Invalid state or missing code.</p>');
            server.close();
            resolve({ ok: false, status: store.getApiKeyStatus(), error: 'Invalid sign-in callback.' });
            return;
          }
          const exchanged = await backend.exchangeDesktopCode(code, verifier);
          const status = store.saveCloudSession({
            token: exchanged.token,
            email: exchanged.user.email,
            name: exchanged.user.name,
          });
          sendToRenderer('granola:api-key-changed', status);
          nativeSettings?.pushSnapshot();
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<h3>Signed in to Granola</h3><p>You can close this tab and return to the app.</p>');
          server.close();
          resolve({ ok: true, status });
        } catch (error) {
          res.writeHead(500, { 'content-type': 'text/html' });
          res.end('<h3>Sign-in error</h3>');
          server.close();
          resolve({
            ok: false,
            status: store.getApiKeyStatus(),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });

      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const redirectUri = `http://127.0.0.1:${port}/callback`;
        const startUrl = new URL(`${baseUrl}/v1/auth/desktop/start`);
        startUrl.searchParams.set('redirect_uri', redirectUri);
        startUrl.searchParams.set('state', state);
        startUrl.searchParams.set('code_challenge', challenge);
        void shell.openExternal(startUrl.toString());
      });

      setTimeout(() => {
        server.close();
        resolve({ ok: false, status: store.getApiKeyStatus(), error: 'Cloud sign-in timed out.' });
      }, 5 * 60_000).unref();
    });
  });

  ipcMain.handle('granola:sign-out-cloud', () => {
    const status = store.clearCloudSession();
    sendToRenderer('granola:api-key-changed', status);
    nativeSettings?.pushSnapshot();
    return status;
  });

  ipcMain.handle('granola:clear-api-key', () => {
    store.clearCloudSession();
    const status = store.clearApiKey();
    sendToRenderer('granola:api-key-changed', status);
    nativeSettings?.pushSnapshot();
    return status;
  });

  ipcMain.handle('granola:update-settings', (_event, patch: Partial<UserSettings>) => applySettingsPatch(patch));

  ipcMain.handle('granola:create-live-session', async () => {
    const settings = store.getSettings();
    const memoryContext = await fetchOptionalMemoryContext();
    const mcpToolset = mcpManager.getGeminiFunctionTools();
    const tools = [...DEFAULT_LIVE_TOOLS, ...mcpToolset.declarations];

    // Primary path: mint the ephemeral voice grant from the cloud server so no Gemini API key is needed locally.
    if (store.getCloudSession() !== undefined) {
      return backend.createLiveInteraction({
        model: settings.model,
        voice: settings.voice,
        thinkingLevel: settings.thinkingLevel,
        systemInstruction: buildEffectiveSystemInstruction(
          settings.systemInstruction,
          tools,
          mcpToolset.contextHint,
        ),
        tools,
        ...(memoryContext !== undefined ? { memoryContext } : {}),
      });
    }

    const { key } = store.getApiKey();
    if (key === undefined) {
      throw new Error('Sign in to Granola Cloud (or add a Gemini API key in Settings) before starting a conversation.');
    }

    return createLiveInteraction({
      apiKey: key,
      model: settings.model,
      voice: settings.voice,
      thinkingLevel: settings.thinkingLevel,
      systemInstruction: settings.systemInstruction,
      tools,
      ...(mcpToolset.contextHint !== '' ? { toolContextHint: mcpToolset.contextHint } : {}),
      ...(memoryContext !== undefined ? { memoryContext } : {}),
    });
  });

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
        if (mcpManager.hasQualifiedTool(input.name)) {
          return await mcpManager.callQualifiedTool(input.name, input.arguments);
        }
        const result = await backend.callTool({
          callId: input.callId,
          toolName: input.name,
          toolInput: input.arguments,
          sessionId: input.sessionId,
        });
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
    wakeEngine.processFrame(aligned, 16_000);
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
  });

  ipcMain.on('granola:audio-level', (_event, level: number) => {
    if (!orbVisible) return;
    if (typeof level !== 'number' || !Number.isFinite(level)) return;
    sendToOrb({ visible: true, phase: orbPhase, level: Math.max(0, Math.min(1, level)) });
  });

  ipcMain.on('granola:mic-level', (_event, level: number) => {
    if (typeof level !== 'number' || !Number.isFinite(level)) return;
    tray.setUserAudioLevel(Math.max(0, Math.min(1, level)));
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
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showSettingsWindow(true);
  });

  app.whenReady().then(async () => {
    // Menu-bar app on macOS: hide the Dock icon. On Windows: set AppUserModelId for notifications.
    if (process.platform === 'darwin') {
      app.dock?.hide();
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
        nativeSettings?.pushSnapshot();
      },
    });

    const nativeBinary = resolveNativeSettingsBinary(here, process.resourcesPath);
    if (nativeBinary !== undefined) {
      nativeSettings = new NativeSettingsController(nativeBinary, {
        getSnapshot: () => getNativeSettingsSnapshot(),
        onUpdateSettings: (patch) => applySettingsPatch(patch),
        onSaveApiKey: async (rawKey) => {
          const trimmed = rawKey.trim();
          if (trimmed === '') {
            return { ok: false, error: 'Paste your Gemini API key first.' };
          }
          const check = await validateGeminiApiKey(trimmed);
          if (!check.valid) {
            return { ok: false, error: check.error ?? 'Could not verify API key.' };
          }
          const savedStatus = store.saveApiKey(trimmed);
          sendToRenderer('granola:api-key-changed', savedStatus);
          tray.setStatus('listening');
          return { ok: true };
        },
        onClearApiKey: () => {
          const clearedStatus = store.clearApiKey();
          sendToRenderer('granola:api-key-changed', clearedStatus);
          tray.setStatus('setup');
        },
        onSaveMcpServer: async (input) => {
          try {
            const status = await mcpManager.upsertServer(input);
            if (
              status.state === 'auth_required' &&
              (input.authMode === 'oauth' || (input.id === undefined && (input.authMode ?? 'auto') === 'auto'))
            ) {
              void mcpManager.startOAuth(status.config.id);
            }
            return { ok: true };
          } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        },
        onToggleMcpServer: async (id, enabled) => {
          await mcpManager.setServerEnabled(id, enabled);
        },
        onRefreshMcpServer: async (id) => {
          await mcpManager.connectServer(id);
        },
        onStartMcpOAuth: async (id) => {
          await mcpManager.startOAuth(id);
        },
        onCancelMcpOAuth: (id) => {
          mcpManager.cancelOAuth(id);
        },
        onSignOutMcpOAuth: async (id) => {
          await mcpManager.signOutOAuth(id);
        },
        onRemoveMcpServer: async (id) => {
          await mcpManager.removeServer(id);
        },
        onToggleMcpTool: (serverId, toolName, enabled) => {
          mcpManager.toggleTool(serverId, toolName, enabled);
        },
        onTestWake: () => {
          sendToRenderer('granola:wake-detected', store.getSettings().wakePhrase);
        },
        onEnsureWakeModel: async () => {
          await initWakeWordEngine(true);
        },
        onCheckBackendHealth: (url) => checkBackendHealthStatus(url),
        onQuit: () => {
          isQuitting = true;
          app.quit();
        },
      });
    }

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
    });

    tray = new TrayController(resolveTrayAssetsDir(), {
      onToggleTalk: () => {
        if (!store.getApiKeyStatus().configured) {
          showSettingsWindow(false);
          return;
        }
        sendToRenderer('granola:toggle-talk');
      },
      onToggleMute: () => sendToRenderer('granola:toggle-mute'),
      onOpenSettings: (tab) => {
        showSettingsWindow(store.getApiKeyStatus().configured, tab);
      },
      onUpdateSettings: (patch) => {
        applySettingsPatch(patch);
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

    tray.init(store.getSettings(), updater.getStatus());
    tray.setMcpSummary(mcpManager.getSummaryCounts());
    tray.setStatus(store.getApiKeyStatus().configured ? 'listening' : 'setup');

    settingsWindow = await createSettingsWindow();
    orbWindow = await createOrbWindow();
    startConfirmationPolling();
    updater.start();

    // Connect enabled MCP servers in the background so startup stays instant.
    void mcpManager.connectEnabled();

    // Global shortcut for instant hands-free trigger or stop.
    globalShortcut.register(GLOBAL_SHORTCUT, () => {
      if (!store.getApiKeyStatus().configured) {
        showSettingsWindow(false);
        return;
      }
      sendToRenderer('granola:toggle-talk');
    });

    // Boot offline wake-word engine in the background (downloads once if missing).
    void initWakeWordEngine(true);

    // Show the Setup window immediately on first launch when API key setup is needed
    // so the user can paste their Gemini API key right away.
    if (!store.getApiKeyStatus().configured) {
      showSettingsWindow(false);
    }
  });

  app.on('window-all-closed', () => {
    // Menu-bar app stays alive with no visible windows.
  });

  app.on('before-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    if (confirmationPoll !== undefined) clearInterval(confirmationPoll);
    if (orbHideTimer !== undefined) clearTimeout(orbHideTimer);
    wakeEngine?.dispose();
    nativeSettings?.dispose();
    updater?.dispose();
    void mcpManager?.dispose();
    tray?.dispose();
  });
}
