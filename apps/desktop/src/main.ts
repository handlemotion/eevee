import { BrowserWindow, Notification, app, ipcMain, session as electronSession } from 'electron';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BackendClient } from './backend-client.js';
import { loadDesktopConfig } from './config.js';
import { TrayController } from './tray.js';

/**
 * Electron main process.
 *
 * Owns the tray, the microphone permission, and the confirmation surfaces.
 * The mic, the wake word and the WebRTC session live in the renderer, where
 * the browser media APIs are.
 */

const here = dirname(fileURLToPath(import.meta.url));
const config = loadDesktopConfig();
const backend = new BackendClient(config.backendUrl);

let window: BrowserWindow | undefined;
let confirmationPoll: NodeJS.Timeout | undefined;

const tray = new TrayController({
  onToggleListening: () => window?.webContents.send('granola:toggle-listening'),
  onShowLogs: () => {
    if (window === undefined) return;
    window.show();
    window.focus();
  },
  onQuit: () => app.quit(),
  onDecide: (confirmationId, decision) => {
    void backend
      .decide(confirmationId, decision)
      .then((result) => {
        tray.setPending(pendingCache.filter((request) => request.id !== confirmationId));
        void refreshConfirmations();
        if (result.executed) new Notification({ title: 'Done', body: 'The action was approved and ran.' }).show();
      })
      .catch((error: unknown) => {
        new Notification({
          title: 'Could not record your decision',
          body: error instanceof Error ? error.message : String(error),
        }).show();
      });
  },
});

let pendingCache: Awaited<ReturnType<BackendClient['pendingConfirmations']>>['confirmations'] = [];

async function refreshConfirmations(): Promise<void> {
  try {
    const { confirmations } = await backend.pendingConfirmations();
    const fresh = confirmations.filter((request) => !pendingCache.some((known) => known.id === request.id));
    pendingCache = confirmations;
    tray.setPending(confirmations);
    for (const request of fresh) {
      // Native notification now, spoken confirmation over the live session too.
      // A BLOCKING action is never approved by silence.
      new Notification({
        title: 'Granola needs a yes',
        body: `${request.summary}\n${request.details}`.slice(0, 300),
      }).show();
      window?.webContents.send('granola:confirmation', request);
    }
  } catch {
    // Backend not up yet: keep the tray quiet rather than nagging.
  }
}

function startConfirmationPolling(): void {
  if (confirmationPoll !== undefined) return;
  confirmationPoll = setInterval(() => void refreshConfirmations(), 3000);
  confirmationPoll.unref();
}

async function createWindow(): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    show: false,
    width: 720,
    height: 520,
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  await win.loadFile(join(here, 'renderer', 'index.html'));
  return win;
}

app.whenReady().then(async () => {
  // The mic is the whole point of the app, so grant media for our own origin
  // and nothing else.
  electronSession.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(permission === 'media');
  });

  tray.init();
  tray.setStatus('listening');

  window = await createWindow();
  startConfirmationPolling();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

// A tray app stays alive with no windows, including on macOS, so this handler
// deliberately does not quit.
app.on('window-all-closed', () => {
  // no-op
});

app.on('before-quit', () => {
  if (confirmationPoll !== undefined) clearInterval(confirmationPoll);
  tray.setStatus('idle');
});

ipcMain.handle('granola:config', () => ({
  backendUrl: config.backendUrl,
  wakeModelPath: config.wakeModelPath,
  wakeThreshold: config.wakeThreshold,
  idleTimeoutMs: config.idleTimeoutMs,
  thinkingLevel: config.thinkingLevel,
}));

ipcMain.on('granola:state', (_event, state: { phase: 'idle' | 'listening' | 'live' | 'error'; detail?: string }) => {
  tray.setStatus(state.phase, state.detail ?? '');
  if (state.phase === 'live') startConfirmationPolling();
});

ipcMain.handle(
  'granola:decide',
  async (_event, payload: { confirmationId: string; decision: 'approved' | 'denied' }) => {
    const result = await backend.decide(payload.confirmationId, payload.decision);
    await refreshConfirmations();
    return result;
  },
);
