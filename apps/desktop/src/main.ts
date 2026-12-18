import { existsSync } from 'node:fs';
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
import type { DesktopBootstrap, RendererStateReport, WakeWordEngineState } from './bridge.js';
import { loadDesktopConfig } from './config.js';
import { createLiveInteraction, revokeInteractionToken, validateGeminiApiKey } from './live/interactions.js';
import { DesktopStore, type UserSettings } from './secrets.js';
import { TrayController } from './tray.js';
import { HeyGranolaWakeWordEngine } from './wakeword/kws-engine.js';
import { downloadKwsModel, findExistingKwsModel } from './wakeword/model-manager.js';

/**
 * Electron main process for Granola v1 (macOS menu-bar duplex voice app).
 *
 * Responsibilities:
 * - Owns the macOS menu-bar tray icon & frameless popover window (no Dock icon).
 * - Stores the Gemini API key encrypted via macOS Keychain (`safeStorage`); the
 *   renderer never sees the long-lived key.
 * - Mints short-lived interaction-scoped `auth_tokens/...` via Google's Live
 *   Interactions API (`gemini-live-duplex-1`).
 * - Runs the local offline "Hey Granola" wake-word engine (`sherpa-onnx-node`)
 *   against 16 kHz PCM frames streamed from the renderer.
 * - Registers the global push-to-talk shortcut (`⌘⇧G` / `Ctrl+Shift+G`).
 */

const here = dirname(fileURLToPath(import.meta.url));
const desktopConfig = loadDesktopConfig();

const POPOVER_WIDTH = 368;
const POPOVER_HEIGHT = 540;
const GLOBAL_SHORTCUT = 'CommandOrControl+Shift+G';
const SHORTCUT_LABEL = process.platform === 'darwin' ? '⌘⇧G' : 'Ctrl+Shift+G';

let store: DesktopStore;
let backend: BackendClient;
let tray: TrayController;
let popover: BrowserWindow | undefined;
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

function sendToRenderer(channel: string, ...args: unknown[]): void {
  if (popover !== undefined && !popover.isDestroyed()) {
    popover.webContents.send(channel, ...args);
  }
}

function setWakeStatus(next: WakeWordEngineState): void {
  wakeStatus = next;
  sendToRenderer('granola:wake-status', next);
}

function positionPopover(win: BrowserWindow): void {
  const trayBounds = tray.getBounds();
  const display =
    trayBounds !== undefined && trayBounds.width > 0
      ? screen.getDisplayMatching(trayBounds)
      : screen.getPrimaryDisplay();
  const workArea = display.workArea;

  let x: number;
  let y: number;

  if (trayBounds !== undefined && trayBounds.width > 0) {
    x = Math.round(trayBounds.x + trayBounds.width / 2 - POPOVER_WIDTH / 2);
    // Anchor directly beneath the macOS menu bar, or above taskbar on bottom docks.
    const isTopBar = trayBounds.y < workArea.y + workArea.height / 2;
    y = isTopBar ? Math.round(trayBounds.y + trayBounds.height + 6) : Math.round(trayBounds.y - POPOVER_HEIGHT - 6);
  } else {
    x = Math.round(workArea.x + workArea.width - POPOVER_WIDTH - 16);
    y = Math.round(workArea.y + 12);
  }

  x = Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - POPOVER_WIDTH - 8));
  y = Math.max(workArea.y + 8, Math.min(y, workArea.y + workArea.height - POPOVER_HEIGHT - 8));
  win.setPosition(x, y, false);
}

function showPopover(focus = true): void {
  if (popover === undefined || popover.isDestroyed()) return;
  positionPopover(popover);
  if (focus) {
    popover.show();
    popover.focus();
  } else {
    popover.showInactive();
  }
}

function togglePopover(): void {
  if (popover === undefined || popover.isDestroyed()) return;
  if (popover.isVisible()) {
    popover.hide();
  } else {
    showPopover(true);
  }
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

async function createPopoverWindow(): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: POPOVER_WIDTH,
    height: POPOVER_HEIGHT,
    show: false,
    frame: false,
    resizable: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: false,
    hasShadow: true,
    backgroundColor: '#f7f6f3',
    vibrancy: process.platform === 'darwin' ? 'popover' : undefined,
    visualEffectState: process.platform === 'darwin' ? 'active' : undefined,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false, // Keep wake-word AudioWorklet running while popover is hidden!
    },
  });

  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  win.on('blur', () => {
    if (!win.webContents.isDevToolsOpened()) {
      win.hide();
    }
  });

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  await win.loadFile(join(here, 'renderer', 'index.html'));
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
    platform: process.platform,
    shortcutLabel: SHORTCUT_LABEL,
  }));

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
    const status = store.saveApiKey(rawKey);
    return { ok: true, status };
  });

  ipcMain.handle('granola:clear-api-key', () => store.clearApiKey());

  ipcMain.handle('granola:update-settings', (_event, patch: Partial<UserSettings>) => {
    const previous = store.getSettings();
    const updated = store.updateSettings(patch);

    if (updated.backendUrl !== previous.backendUrl) {
      backend = new BackendClient(updated.backendUrl);
    }

    if (process.platform === 'darwin' && updated.openAtLogin !== previous.openAtLogin) {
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

    return updated;
  });

  ipcMain.handle('granola:create-live-session', async () => {
    const { key } = store.getApiKey();
    if (key === undefined) {
      throw new Error('Add your Gemini API key in Granola Settings before starting a conversation.');
    }
    const settings = store.getSettings();
    const memoryContext = await fetchOptionalMemoryContext();

    return createLiveInteraction({
      apiKey: key,
      model: settings.model,
      voice: settings.voice,
      thinkingLevel: settings.thinkingLevel,
      systemInstruction: settings.systemInstruction,
      ...(memoryContext !== undefined ? { memoryContext } : {}),
    });
  });

  ipcMain.handle('granola:revoke-live-token', async (_event, payload: { interactionId: string; authToken: string }) => {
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

  ipcMain.on('granola:wake-audio', (_event, rawBytes: Uint8Array) => {
    if (wakeEngine === undefined || !wakeEngine.isReady || wakeEngine.isPaused) return;
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 4) return;
    // Align buffer copy before viewing as Float32Array.
    const aligned = rawBytes.byteOffset % 4 === 0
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
  });

  ipcMain.handle('granola:open-external', async (_event, url: string) => {
    if (typeof url === 'string' && url.startsWith('https://')) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('granola:read-clipboard', () => clipboard.readText());

  ipcMain.on('granola:hide-window', () => {
    popover?.hide();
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
    showPopover(true);
  });

  app.whenReady().then(async () => {
    // Menu-bar app on macOS: hide the Dock icon.
    if (process.platform === 'darwin') {
      app.dock?.hide();
      const micAccess = systemPreferences.getMediaAccessStatus('microphone');
      if (micAccess === 'not-determined') {
        void systemPreferences.askForMediaAccess('microphone').catch(() => undefined);
      }
    }

    // Grant microphone access for our own local renderer only.
    electronSession.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
      callback(permission === 'media');
    });

    store = new DesktopStore({
      userDataDir: app.getPath('userData'),
      cipher: {
        isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
        encryptString: (text) => safeStorage.encryptString(text),
        decryptString: (buf) => safeStorage.decryptString(buf),
      },
      defaults: desktopConfig,
    });

    backend = new BackendClient(store.getSettings().backendUrl);

    tray = new TrayController(resolveTrayAssetsDir(), {
      onTogglePopover: () => togglePopover(),
      onToggleTalk: () => {
        showPopover(false);
        sendToRenderer('granola:toggle-talk');
      },
      onToggleMute: () => sendToRenderer('granola:toggle-mute'),
      onOpenSettings: () => {
        showPopover(true);
        sendToRenderer('granola:open-settings');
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

    tray.init();
    tray.setStatus(store.getApiKeyStatus().configured ? 'listening' : 'setup');

    popover = await createPopoverWindow();
    startConfirmationPolling();

    // Global shortcut for instant hands-free trigger or stop.
    globalShortcut.register(GLOBAL_SHORTCUT, () => {
      sendToRenderer('granola:toggle-talk');
    });

    // Boot offline wake-word engine in the background (downloads once if missing).
    void initWakeWordEngine(true);

    // Show the popover immediately on first launch when API key setup is needed
    // so the user can paste their Gemini API key right away.
    if (!store.getApiKeyStatus().configured) {
      showPopover(true);
    }
  });

  app.on('window-all-closed', () => {
    // Menu-bar app stays alive with no visible windows.
  });

  app.on('before-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    if (confirmationPoll !== undefined) clearInterval(confirmationPoll);
    wakeEngine?.dispose();
    tray?.setStatus('idle');
  });
}
