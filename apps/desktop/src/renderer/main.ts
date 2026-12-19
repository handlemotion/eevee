import { playCloseChime, playTickChime, playWakeChime, preloadListeningChimes } from '../audio/chimes.js';
import { openMicrophone, type MicStream } from '../audio/mic.js';
import { RemoteAudioMonitor } from '../audio/remote-level.js';
import { createStartupAudioBuffer, type StartupAudioBuffer } from '../audio/startup-buffer.js';
import { WakeWordBridge } from '../audio/wakeword.js';
import type { DesktopBootstrap, GranolaBridge, WakeWordEngineState } from '../bridge.js';
import type { ApiKeyStatus, UserSettings } from '../secrets.js';
import { IdleWatchdog } from '../session/idle-watchdog.js';
import { LiveSession } from '../session/live-session.js';
import type { CaptionRow } from '../session/rolling-captions.js';

/**
 * Granola menu-bar popover renderer.
 *
 * Runs inside the frameless popover BrowserWindow (always alive in the
 * background even when hidden) so microphone capture, local "Hey Granola"
 * wake-word streaming, and active WebRTC duplex sessions stay uninterrupted.
 */

type ViewMode = 'setup' | 'main' | 'settings';
type AppPhase = 'setup' | 'idle' | 'listening' | 'connecting' | 'live' | 'error';

const AISTUDIO_API_KEY_URL = 'https://aistudio.google.com/apikey';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`Missing DOM element #${id}`);
  return node as T;
}

const dom = {
  app: el<HTMLDivElement>('app'),
  statusPill: el<HTMLSpanElement>('status-pill'),
  statusPillText: el<HTMLSpanElement>('status-pill-text'),
  btnSettings: el<HTMLButtonElement>('btn-settings'),
  btnBack: el<HTMLButtonElement>('btn-back'),

  viewSetup: el<HTMLElement>('view-setup'),
  setupKeychainLabel: el<HTMLSpanElement>('setup-keychain-label'),
  setupForm: el<HTMLFormElement>('setup-form'),
  setupApiKey: el<HTMLInputElement>('setup-api-key'),
  btnSetupPaste: el<HTMLButtonElement>('btn-setup-paste'),
  btnSetupReveal: el<HTMLButtonElement>('btn-setup-reveal'),
  setupError: el<HTMLDivElement>('setup-error'),
  btnSetupSave: el<HTMLButtonElement>('btn-setup-save'),
  btnOpenAiStudio: el<HTMLButtonElement>('btn-open-aistudio'),
  setupWakeMeta: el<HTMLDivElement>('setup-wake-meta'),
  setupWakeBadge: el<HTMLSpanElement>('setup-wake-badge'),

  viewMain: el<HTMLElement>('view-main'),
  stageCard: el<HTMLElement>('stage-card'),
  visualizer: el<HTMLDivElement>('visualizer'),
  stageTitle: el<HTMLHeadingElement>('stage-title'),
  stageSubtitle: el<HTMLParagraphElement>('stage-subtitle'),
  captionsBox: el<HTMLDivElement>('captions-box'),
  captionsList: el<HTMLDivElement>('captions-list'),
  mainError: el<HTMLDivElement>('main-error'),
  btnMute: el<HTMLButtonElement>('btn-mute'),
  btnTalk: el<HTMLButtonElement>('btn-talk'),
  wakePhraseLabel: el<HTMLSpanElement>('wake-phrase-label'),
  wakeStatusText: el<HTMLDivElement>('wake-status-text'),
  btnDownloadWake: el<HTMLButtonElement>('btn-download-wake'),
  toggleWake: el<HTMLInputElement>('toggle-wake'),
  btnToggleActivity: el<HTMLButtonElement>('btn-toggle-activity'),
  activityDrawer: el<HTMLDivElement>('activity-drawer'),
  modelMeta: el<HTMLSpanElement>('model-meta'),
  logList: el<HTMLDivElement>('log'),

  viewSettings: el<HTMLElement>('view-settings'),
  settingsKeySource: el<HTMLSpanElement>('settings-key-source'),
  settingsKeySummary: el<HTMLDivElement>('settings-key-summary'),
  settingsKeyMasked: el<HTMLSpanElement>('settings-key-masked'),
  btnChangeKey: el<HTMLButtonElement>('btn-change-key'),
  btnClearKey: el<HTMLButtonElement>('btn-clear-key'),
  settingsKeyForm: el<HTMLFormElement>('settings-key-form'),
  settingsApiKey: el<HTMLInputElement>('settings-api-key'),
  btnSettingsPaste: el<HTMLButtonElement>('btn-settings-paste'),
  settingsKeyError: el<HTMLDivElement>('settings-key-error'),
  btnCancelKey: el<HTMLButtonElement>('btn-cancel-key'),
  btnSaveKey: el<HTMLButtonElement>('btn-save-key'),
  selectModel: el<HTMLSelectElement>('select-model'),
  selectVoice: el<HTMLSelectElement>('select-voice'),
  segThinking: el<HTMLDivElement>('seg-thinking'),
  segSensitivity: el<HTMLDivElement>('seg-sensitivity'),
  selectIdle: el<HTMLSelectElement>('select-idle'),
  toggleChimes: el<HTMLInputElement>('toggle-chimes'),
  toggleLogin: el<HTMLInputElement>('toggle-login'),
  rowLoginItem: el<HTMLDivElement>('row-login-item'),
  btnTestWake: el<HTMLButtonElement>('btn-test-wake'),
  settingsShortcut: el<HTMLSpanElement>('settings-shortcut'),
  btnQuit: el<HTMLButtonElement>('btn-quit'),

  remoteAudio: el<HTMLAudioElement>('remote-audio'),
};

const bars = Array.from(dom.visualizer.querySelectorAll<HTMLSpanElement>('.vbar'));
const BAR_WEIGHTS = [0.42, 0.72, 0.94, 1.0, 0.88, 0.65, 0.38];

const logs: string[] = [];

function addLog(message: string): void {
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  logs.unshift(`${time}  ${message}`);
  if (logs.length > 40) logs.length = 40;
  dom.logList.textContent = '';
  for (const entry of logs) {
    const item = document.createElement('div');
    item.className = 'log-item';
    item.textContent = entry;
    dom.logList.appendChild(item);
  }
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function renderCaptions(rows: CaptionRow[]): void {
  dom.captionsList.textContent = '';
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'caption-empty';
    empty.textContent = 'Listening — speak naturally or interrupt anytime';
    dom.captionsList.appendChild(empty);
    return;
  }
  for (const row of rows) {
    const line = document.createElement('div');
    line.className = `caption-row speaker-${row.source}`;
    const tag = document.createElement('span');
    tag.className = 'caption-tag';
    tag.textContent = row.source === 'user' ? 'You' : 'Granola';
    const text = document.createElement('span');
    text.className = 'caption-text';
    text.textContent = row.text;
    line.append(tag, text);
    dom.captionsList.appendChild(line);
  }
}

function renderVisualizer(level: number, phase: AppPhase, muted: boolean): void {
  if (muted) {
    for (const bar of bars) bar.style.height = '6px';
    return;
  }
  const active = phase === 'live' || phase === 'listening' || phase === 'connecting';
  const base = phase === 'live' ? 12 : phase === 'connecting' ? 10 : 9;
  const maxAdd = phase === 'live' ? 34 : phase === 'connecting' ? 28 : 20;
  const clamped = active ? Math.max(0, Math.min(1, level)) : 0;

  bars.forEach((bar, index) => {
    const weight = BAR_WEIGHTS[index] ?? 0.6;
    const jitter = active && clamped > 0.04 ? 0.88 + ((index * 17) % 10) * 0.025 : 1;
    const px = Math.round(base + clamped * maxAdd * weight * jitter);
    bar.style.height = `${px}px`;
  });
}

function setSegmentedValue(container: HTMLElement, value: string): void {
  const buttons = container.querySelectorAll<HTMLButtonElement>('.seg-btn');
  for (const btn of buttons) {
    btn.classList.toggle('active', btn.dataset.value === value);
  }
}

function createPreviewBridge(mode: string): GranolaBridge {
  let settings: UserSettings = {
    model: 'gemini-live-duplex-1',
    voice: 'Fola',
    thinkingLevel: 'medium',
    wakeWordEnabled: true,
    wakePhrase: 'Hey Granola',
    wakeSensitivity: 0.55,
    idleTimeoutMs: 25_000,
    soundEffects: true,
    openAtLogin: true,
    systemInstruction: '',
    backendUrl: 'http://127.0.0.1:8787',
  };
  let apiKey: ApiKeyStatus =
    mode === 'setup'
      ? { configured: false, maskedKey: null, source: 'none', keychainAvailable: true }
      : { configured: true, maskedKey: 'AIza••••••8kQ4', source: 'keychain', keychainAvailable: true };

  return {
    bootstrap: async () => ({
      settings,
      apiKey,
      wakeWord: { status: 'ready', phrase: settings.wakePhrase },
      platform: 'darwin',
      shortcutLabel: '⌘⇧G',
    }),
    saveApiKey: async (key) => {
      if (key.trim().length < 8) {
        return { ok: false, status: apiKey, error: 'Invalid API key: expected a Google AI Studio key.' };
      }
      apiKey = { configured: true, maskedKey: `${key.slice(0, 4)}••••••${key.slice(-4)}`, source: 'keychain', keychainAvailable: true };
      return { ok: true, status: apiKey };
    },
    clearApiKey: async () => {
      apiKey = { configured: false, maskedKey: null, source: 'none', keychainAvailable: true };
      return apiKey;
    },
    updateSettings: async (patch) => {
      settings = { ...settings, ...patch };
      return settings;
    },
    createLiveSession: async () => ({
      interactionId: 'int_preview_demo',
      authToken: 'auth_tokens/preview',
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      model: settings.model,
      voice: settings.voice,
      thinkingLevel: settings.thinkingLevel,
    }),
    revokeLiveToken: async () => undefined,
    callBackendTool: async () => ({ isError: false, result: { ok: true } }),
    sendWakeAudio: () => undefined,
    setWakePaused: () => undefined,
    ensureWakeModel: async () => ({ status: 'ready', phrase: settings.wakePhrase }),
    triggerTestWake: () => undefined,
    reportState: () => undefined,
    reportAudioLevel: () => undefined,
    reportMicLevel: () => undefined,
    openExternal: async () => undefined,
    readClipboardText: async () => 'AIzaSyDemoPreviewKey928374',
    hideWindow: () => undefined,
    quit: () => undefined,
    onWakeDetected: () => () => undefined,
    onWakeStatus: () => () => undefined,
    onToggleTalk: () => () => undefined,
    onToggleMute: () => () => undefined,
    onOpenSettings: () => () => undefined,
    onSettingsChanged: () => () => undefined,
    onOrbUpdate: () => () => undefined,
    onConfirmation: () => () => undefined,
    decide: async () => ({ executed: false }),
  };
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const previewMode = params.get('preview');
  const themeOverride = params.get('theme');
  if (themeOverride === 'dark' || themeOverride === 'light') {
    document.documentElement.dataset.theme = themeOverride;
  }

  const isPreview = previewMode !== null || window.granola === undefined;
  if (isPreview) {
    document.body.classList.add('preview-mode');
  }

  const bridge: GranolaBridge = window.granola ?? createPreviewBridge(previewMode ?? 'listening');
  const initial: DesktopBootstrap = await bridge.bootstrap();

  let settings: UserSettings = initial.settings;
  let apiKey: ApiKeyStatus = initial.apiKey;
  let wakeState: WakeWordEngineState = initial.wakeWord;
  let currentView: ViewMode = apiKey.configured ? 'main' : 'setup';
  let phase: AppPhase = apiKey.configured ? 'listening' : 'setup';
  let muted = false;
  let liveStartedAt = 0;
  let liveTimer: number | undefined;
  let mic: MicStream | undefined;
  let wakeBridge: WakeWordBridge | undefined;
  let session: LiveSession | undefined;
  let startupBuffer: StartupAudioBuffer | undefined;
  let capturedPreConnectSpeech = false;
  let connectingDetailText: string | undefined;
  let startingSession = false;
  let watchdog: IdleWatchdog | undefined;
  let remoteAudioMonitor: RemoteAudioMonitor | undefined;
  let unsubscribeMicLevel: (() => void) | undefined;

  dom.settingsShortcut.textContent = initial.shortcutLabel;
  if (initial.platform === 'darwin' && !isPreview) {
    document.body.classList.add('platform-darwin');
  }
  if (initial.platform !== 'darwin') {
    dom.rowLoginItem.classList.add('hidden');
  }

  preloadListeningChimes();

  function showMainError(message: string | null): void {
    if (message === null || message.trim() === '') {
      dom.mainError.textContent = '';
      dom.mainError.classList.add('hidden');
    } else {
      dom.mainError.textContent = message;
      dom.mainError.classList.remove('hidden');
    }
  }

  function updateStatusPill(): void {
    const pill = dom.statusPill;
    pill.className = 'pill';
    if (!apiKey.configured) {
      pill.classList.add('pill-amber');
      dom.statusPillText.textContent = 'Setup';
      return;
    }
    if (phase === 'live') {
      pill.classList.add(muted ? 'pill-amber' : 'pill-green');
      dom.statusPillText.textContent = muted ? 'Muted' : 'Live';
      return;
    }
    if (phase === 'connecting') {
      pill.classList.add('pill-amber');
      dom.statusPillText.textContent = 'Connecting';
      return;
    }
    if (phase === 'error') {
      pill.classList.add('pill-red');
      dom.statusPillText.textContent = 'Error';
      return;
    }
    if (settings.wakeWordEnabled && wakeState.status === 'ready') {
      pill.classList.add('pill-green');
      dom.statusPillText.textContent = 'Listening';
      return;
    }
    pill.classList.add('pill-neutral');
    dom.statusPillText.textContent = 'Ready';
  }

  function updateWakeUi(): void {
    dom.wakePhraseLabel.textContent = settings.wakePhrase;
    dom.toggleWake.checked = settings.wakeWordEnabled;

    if (wakeState.status === 'ready') {
      dom.wakeStatusText.textContent = settings.wakeWordEnabled
        ? 'Offline · Listening locally (~1% CPU)'
        : 'Paused · Use button or shortcut to talk';
      dom.setupWakeMeta.textContent = `Offline sherpa-onnx KWS ready for “${wakeState.phrase}”`;
      dom.setupWakeBadge.className = 'pill pill-green';
      dom.setupWakeBadge.textContent = 'Ready';
      dom.btnDownloadWake.classList.add('hidden');
    } else if (wakeState.status === 'downloading') {
      const pct = wakeState.percent !== null ? `${wakeState.percent}%` : '…';
      dom.wakeStatusText.textContent = wakeState.detail ?? `Downloading model (${pct})…`;
      dom.setupWakeMeta.textContent = dom.wakeStatusText.textContent;
      dom.setupWakeBadge.className = 'pill pill-amber';
      dom.setupWakeBadge.textContent = pct;
      dom.btnDownloadWake.classList.add('hidden');
    } else if (wakeState.status === 'paused') {
      dom.wakeStatusText.textContent = 'Paused · Toggle on for hands-free wake';
      dom.setupWakeMeta.textContent = 'Offline wake-word model installed (paused)';
      dom.setupWakeBadge.className = 'pill pill-neutral';
      dom.setupWakeBadge.textContent = 'Paused';
      dom.btnDownloadWake.classList.add('hidden');
    } else if (wakeState.status === 'loading') {
      dom.wakeStatusText.textContent = wakeState.detail ?? 'Loading offline model…';
      dom.setupWakeMeta.textContent = dom.wakeStatusText.textContent;
      dom.setupWakeBadge.className = 'pill pill-neutral';
      dom.setupWakeBadge.textContent = 'Loading';
      dom.btnDownloadWake.classList.add('hidden');
    } else {
      dom.wakeStatusText.textContent = wakeState.detail || 'Wake model unavailable';
      dom.setupWakeMeta.textContent = dom.wakeStatusText.textContent;
      dom.setupWakeBadge.className = 'pill pill-amber';
      dom.setupWakeBadge.textContent = 'Offline';
      dom.btnDownloadWake.classList.remove('hidden');
    }
  }

  function updateSettingsUi(): void {
    dom.settingsKeyMasked.textContent = apiKey.maskedKey ?? 'Not set';
    dom.settingsKeySource.className = apiKey.configured ? 'pill pill-green' : 'pill pill-amber';
    dom.settingsKeySource.textContent =
      apiKey.source === 'keychain'
        ? 'Keychain'
        : apiKey.source === 'env'
          ? 'Environment'
          : apiKey.source === 'local-file'
            ? 'Encrypted file'
            : 'Missing';

    dom.setupKeychainLabel.textContent = apiKey.keychainAvailable
      ? 'Encrypted in macOS Keychain · Never leaves your Mac'
      : 'Stored locally with 0600 permissions · Never sent to third-party servers';

    dom.selectModel.value = settings.model;
    dom.selectVoice.value = settings.voice;
    dom.selectIdle.value = String(settings.idleTimeoutMs);
    dom.toggleChimes.checked = settings.soundEffects;
    dom.toggleLogin.checked = settings.openAtLogin;

    setSegmentedValue(dom.segThinking, settings.thinkingLevel);
    const closestSens =
      settings.wakeSensitivity <= 0.45 ? '0.35' : settings.wakeSensitivity >= 0.65 ? '0.75' : '0.55';
    setSegmentedValue(dom.segSensitivity, closestSens);

    const shortModel = settings.model === 'gemini-live-duplex-1' ? 'duplex-1' : 'live-1';
    dom.modelMeta.textContent = `${shortModel} · ${settings.voice}`;
  }

  function updateStageUi(connectingDetail?: string): void {
    dom.stageCard.dataset.phase = phase === 'live' && muted ? 'muted' : phase;

    if (phase === 'live') {
      const elapsed = formatDuration(Date.now() - liveStartedAt);
      dom.stageTitle.textContent = muted ? 'Microphone muted' : 'Granola is listening';
      dom.stageSubtitle.textContent = `${elapsed} · Full-duplex · ${settings.voice}`;
      dom.captionsBox.classList.remove('hidden');
      dom.btnMute.classList.remove('hidden');
      dom.btnMute.textContent = muted ? 'Unmute' : 'Mute';
      dom.btnTalk.className = 'btn btn-end btn-grow';
      dom.btnTalk.textContent = 'End call';
      dom.btnTalk.disabled = false;
    } else if (phase === 'connecting') {
      if (connectingDetail !== undefined) {
        connectingDetailText = connectingDetail;
      }
      dom.stageTitle.textContent = capturedPreConnectSpeech ? 'Recording — connecting…' : 'Listening — connecting…';
      dom.stageSubtitle.textContent = capturedPreConnectSpeech
        ? 'Speech buffered · Sending as soon as connected'
        : connectingDetailText !== undefined
          ? `Speak now · ${connectingDetailText}`
          : 'Speak now — connecting WebRTC';
      dom.captionsBox.classList.add('hidden');
      dom.btnMute.classList.add('hidden');
      dom.btnTalk.className = 'btn btn-secondary btn-grow';
      dom.btnTalk.textContent = 'Cancel';
      dom.btnTalk.disabled = false;
    } else if (phase === 'error') {
      dom.stageTitle.textContent = 'Voice unavailable';
      dom.stageSubtitle.textContent = 'Check microphone permission or API key';
      dom.captionsBox.classList.add('hidden');
      dom.btnMute.classList.add('hidden');
      dom.btnTalk.className = 'btn btn-primary btn-grow';
      dom.btnTalk.textContent = 'Try again';
      dom.btnTalk.disabled = false;
    } else {
      const wakeReady = settings.wakeWordEnabled && wakeState.status === 'ready';
      dom.stageTitle.textContent = wakeReady ? `Say “${settings.wakePhrase}”` : 'Ready to talk';
      dom.stageSubtitle.textContent = wakeReady
        ? `Local wake word active · ${initial.shortcutLabel} to talk`
        : `Press ${initial.shortcutLabel} or click below to start`;
      dom.captionsBox.classList.add('hidden');
      dom.btnMute.classList.add('hidden');
      dom.btnTalk.className = 'btn btn-primary btn-grow';
      dom.btnTalk.textContent = 'Start talking';
      dom.btnTalk.disabled = false;
    }

    updateStatusPill();
    bridge.reportState({ phase, muted });
  }

  function setView(view: ViewMode): void {
    currentView = view;
    dom.app.dataset.view = view;
    dom.viewSetup.classList.toggle('hidden', view !== 'setup');
    dom.viewMain.classList.toggle('hidden', view !== 'main');
    dom.viewSettings.classList.toggle('hidden', view !== 'settings');
    dom.btnSettings.classList.toggle('hidden', view === 'settings' || view === 'setup');
    dom.btnBack.classList.toggle('hidden', view !== 'settings');
    if (view === 'setup') {
      window.setTimeout(() => dom.setupApiKey.focus(), 50);
    }
  }

  async function ensureMicrophone(): Promise<MicStream | undefined> {
    if (mic !== undefined) return mic;
    try {
      const opened = await openMicrophone({
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      });
      mic = opened;
      let lastMicLevelSentAt = 0;
      unsubscribeMicLevel = opened.onLevel((level) => {
        renderVisualizer(level, phase, muted);
        if (phase === 'live' && !muted) {
          watchdog?.noteLevel(level);
        }
        if (phase === 'connecting' || phase === 'live') {
          const now = performance.now();
          if (now - lastMicLevelSentAt >= 48) {
            lastMicLevelSentAt = now;
            bridge.reportMicLevel(muted ? 0 : level);
          }
        }
      });
      addLog('Microphone ready (WebRTC AEC enabled).');
      return opened;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      phase = 'error';
      showMainError(`Microphone access denied: ${msg}. Enable Granola in System Settings → Privacy & Security → Microphone.`);
      updateStageUi();
      addLog(`Microphone error: ${msg}`);
      return undefined;
    }
  }

  async function syncWakeWordStreaming(): Promise<void> {
    if (isPreview) return;
    if (!apiKey.configured || !settings.wakeWordEnabled || session !== undefined) {
      wakeBridge?.pauseStreaming();
      return;
    }
    const opened = await ensureMicrophone();
    if (opened === undefined) return;
    if (wakeBridge === undefined) {
      wakeBridge = new WakeWordBridge({
        bridge,
        onDetected: (keyword) => {
          addLog(`Wake word detected: "${keyword}"`);
          void startLiveSession('wake word');
        },
        onStatus: (next) => {
          wakeState = next;
          updateWakeUi();
          updateStageUi();
        },
      });
      wakeBridge.attach();
    }
    wakeBridge.startStreaming(opened);
  }

  function stopLiveTimer(): void {
    if (liveTimer !== undefined) {
      window.clearInterval(liveTimer);
      liveTimer = undefined;
    }
  }

  async function startLiveSession(trigger: string): Promise<void> {
    if (!apiKey.configured) {
      setView('setup');
      return;
    }
    if (session !== undefined || startingSession) return;
    startingSession = true;

    showMainError(null);
    if (currentView !== 'main') setView('main');

    const opened = await ensureMicrophone();
    if (opened === undefined) {
      startingSession = false;
      return;
    }

    // Pause wake-word spotting immediately so Granola's own voice never triggers it.
    wakeBridge?.pauseStreaming();

    if (settings.soundEffects) playWakeChime();

    muted = false;
    capturedPreConnectSpeech = false;
    connectingDetailText = 'Minting ephemeral token';
    phase = 'connecting';
    renderCaptions([]);
    updateStageUi('Minting ephemeral token');
    addLog(`Starting duplex session (${trigger})…`);

    // Start buffering speech immediately so the user can ask their question while
    // token minting and WebRTC negotiation are still in flight.
    startupBuffer?.dispose();
    const buffer = await createStartupAudioBuffer(opened.stream, {
      onSpeechDetected: () => {
        capturedPreConnectSpeech = true;
        addLog('Capturing speech while connecting…');
        if (phase === 'connecting') {
          updateStageUi();
        }
      },
      onDrainStart: (info) => {
        if (info.hadSpeech && info.bufferedMs > 0) {
          addLog(`Sending ${(info.bufferedMs / 1000).toFixed(1)}s of buffered speech…`);
        }
      },
      onDrained: () => {
        addLog('Buffered speech sent; live audio direct.');
      },
    });
    startupBuffer = buffer;

    const next: LiveSession = new LiveSession({
      createGrant: () => bridge.createLiveSession(),
      revokeGrant: ({ interactionId, authToken }) => bridge.revokeLiveToken(interactionId, authToken),
      onToolCall: (call) =>
        bridge.callBackendTool({
          callId: call.callId,
          name: call.name,
          arguments: call.arguments,
          sessionId: next.id ?? '',
        }),
      audioElement: dom.remoteAudio,
      callbacks: {
        onConnected: () => {
          startupBuffer?.startDrain();
          if (remoteAudioMonitor === undefined) {
            remoteAudioMonitor = new RemoteAudioMonitor({
              audioElement: dom.remoteAudio,
              onLevel: (aiLevel) => {
                bridge.reportAudioLevel(aiLevel);
              },
            });
          }
          remoteAudioMonitor.start();
        },
        onState: (state, detail) => {
          if (state === 'connecting') {
            phase = 'connecting';
            updateStageUi(detail);
          } else if (state === 'live') {
            phase = 'live';
            liveStartedAt = Date.now();
            stopLiveTimer();
            liveTimer = window.setInterval(() => {
              if (phase === 'live') updateStageUi();
            }, 1000);
            if (watchdog === undefined) {
              watchdog = new IdleWatchdog({
                timeoutMs: settings.idleTimeoutMs,
                onSilence: () => {
                  addLog(`Idle timeout (${Math.round(settings.idleTimeoutMs / 1000)}s silence). Closing to stop billing.`);
                  void next.complete('silence');
                },
              });
              watchdog.start();
            } else {
              watchdog.noteActivity();
            }
            updateStageUi();
            addLog('Connected (WebRTC full-duplex live).');
          } else if (state === 'closed' || state === 'idle') {
            stopLiveTimer();
            watchdog?.stop();
            watchdog = undefined;
            remoteAudioMonitor?.stop();
            bridge.reportMicLevel(0);
            startupBuffer?.dispose();
            startupBuffer = undefined;
            capturedPreConnectSpeech = false;
            connectingDetailText = undefined;
            session = undefined;
            startingSession = false;
            muted = false;
            if (settings.soundEffects) playCloseChime();

            if (detail !== undefined && detail !== 'sign_off' && detail !== 'silence' && detail !== 'user_request') {
              showMainError(detail);
            }
            phase = settings.wakeWordEnabled && wakeState.status === 'ready' ? 'listening' : 'idle';
            renderVisualizer(0, phase, false);
            updateStageUi();
            addLog(`Session ended (${detail ?? 'closed'}).`);
            void syncWakeWordStreaming();
          }
        },
        onCaptions: (rows) => {
          renderCaptions(rows);
          const last = rows[rows.length - 1];
          if (last?.source === 'model') {
            remoteAudioMonitor?.noteModelSpeech();
          }
        },
        onTranscript: (source, text) => {
          if (source === 'model') {
            remoteAudioMonitor?.noteModelSpeech();
          }
          addLog(`${source === 'user' ? 'You' : 'Granola'}: ${text}`);
        },
        onActivity: () => watchdog?.noteActivity(),
        onLog: (msg) => addLog(msg),
      },
    });

    session = next;
    startingSession = false;

    try {
      await next.start(buffer.stream);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showMainError(message);
      addLog(`Session start failed: ${message}`);
      await next.complete('error');
    }
  }

  async function stopLiveSession(): Promise<void> {
    if (session === undefined) return;
    await session.complete('user_request');
  }

  function toggleMute(): void {
    if (session === undefined || phase !== 'live') return;
    muted = session.setMuted(!muted);
    if (muted) {
      startupBuffer?.clear();
    }
    if (settings.soundEffects) playTickChime(muted);
    updateStageUi();
    addLog(muted ? 'Microphone muted.' : 'Microphone unmuted.');
  }

  // --- Wire UI Events ---

  dom.btnSettings.addEventListener('click', () => {
    dom.settingsKeyForm.classList.add('hidden');
    dom.settingsKeySummary.classList.remove('hidden');
    dom.settingsKeyError.classList.add('hidden');
    setView('settings');
  });

  dom.btnBack.addEventListener('click', () => {
    if (!isPreview && apiKey.configured) {
      bridge.hideWindow();
      return;
    }
    setView(apiKey.configured ? 'main' : 'setup');
  });

  dom.btnOpenAiStudio.addEventListener('click', () => {
    void bridge.openExternal(AISTUDIO_API_KEY_URL);
  });

  dom.btnSetupPaste.addEventListener('click', async () => {
    const text = (await bridge.readClipboardText()).trim();
    if (text !== '') {
      dom.setupApiKey.value = text;
      dom.setupError.classList.add('hidden');
    }
  });

  dom.btnSetupReveal.addEventListener('click', () => {
    const isHidden = dom.setupApiKey.type === 'password';
    dom.setupApiKey.type = isHidden ? 'text' : 'password';
    dom.btnSetupReveal.textContent = isHidden ? 'Hide' : 'Show';
  });

  dom.setupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const raw = dom.setupApiKey.value.trim();
    if (raw === '') {
      dom.setupError.textContent = 'Paste your Gemini API key to continue.';
      dom.setupError.classList.remove('hidden');
      return;
    }

    dom.setupError.classList.add('hidden');
    dom.btnSetupSave.disabled = true;
    dom.btnSetupSave.textContent = 'Verifying…';

    try {
      const result = await bridge.saveApiKey(raw, { verify: true });
      if (!result.ok) {
        dom.setupError.textContent = result.error ?? 'Could not verify API key.';
        dom.setupError.classList.remove('hidden');
        return;
      }
      apiKey = result.status;
      dom.setupApiKey.value = '';
      phase = settings.wakeWordEnabled && wakeState.status === 'ready' ? 'listening' : 'idle';
      updateSettingsUi();
      updateWakeUi();
      updateStageUi();
      setView('main');
      addLog('Gemini API key verified and stored securely.');
      void syncWakeWordStreaming();
    } finally {
      dom.btnSetupSave.disabled = false;
      dom.btnSetupSave.textContent = 'Save & Verify Key';
    }
  });

  dom.btnTalk.addEventListener('click', () => {
    if (isPreview) {
      if (phase === 'live') {
        phase = 'listening';
        muted = false;
        renderVisualizer(0.15, phase, false);
        updateStageUi();
      } else {
        phase = 'live';
        liveStartedAt = Date.now() - 14_000;
        renderCaptions([
          { id: 1, source: 'user', text: 'Hey Granola, what is the weather in Tokyo right now?' },
          { id: 2, source: 'model', text: 'It is 11 degrees and clear tonight in Tokyo.' },
        ]);
        renderVisualizer(0.68, phase, false);
        updateStageUi();
      }
      return;
    }

    if (session !== undefined) {
      void stopLiveSession();
    } else {
      void startLiveSession('button');
    }
  });

  dom.btnMute.addEventListener('click', () => {
    if (isPreview) {
      muted = !muted;
      renderVisualizer(muted ? 0 : 0.65, phase, muted);
      updateStageUi();
      return;
    }
    toggleMute();
  });

  dom.toggleWake.addEventListener('change', async () => {
    settings = await bridge.updateSettings({ wakeWordEnabled: dom.toggleWake.checked });
    if (session === undefined) {
      phase = settings.wakeWordEnabled && wakeState.status === 'ready' ? 'listening' : 'idle';
    }
    updateWakeUi();
    updateStageUi();
    void syncWakeWordStreaming();
  });

  dom.btnDownloadWake.addEventListener('click', async () => {
    dom.btnDownloadWake.disabled = true;
    try {
      wakeState = await bridge.ensureWakeModel();
      updateWakeUi();
      updateStageUi();
      void syncWakeWordStreaming();
    } finally {
      dom.btnDownloadWake.disabled = false;
    }
  });

  dom.btnToggleActivity.addEventListener('click', () => {
    const expanded = dom.btnToggleActivity.getAttribute('aria-expanded') === 'true';
    dom.btnToggleActivity.setAttribute('aria-expanded', String(!expanded));
    dom.activityDrawer.classList.toggle('hidden', expanded);
  });

  // Settings key editing
  dom.btnChangeKey.addEventListener('click', () => {
    dom.settingsKeySummary.classList.add('hidden');
    dom.settingsKeyForm.classList.remove('hidden');
    dom.settingsKeyError.classList.add('hidden');
    dom.settingsApiKey.value = '';
    dom.settingsApiKey.focus();
  });

  dom.btnCancelKey.addEventListener('click', () => {
    dom.settingsKeyForm.classList.add('hidden');
    dom.settingsKeySummary.classList.remove('hidden');
    dom.settingsKeyError.classList.add('hidden');
  });

  dom.btnSettingsPaste.addEventListener('click', async () => {
    const text = (await bridge.readClipboardText()).trim();
    if (text !== '') dom.settingsApiKey.value = text;
  });

  dom.settingsKeyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const raw = dom.settingsApiKey.value.trim();
    if (raw === '') {
      dom.settingsKeyError.textContent = 'Paste a Gemini API key.';
      dom.settingsKeyError.classList.remove('hidden');
      return;
    }
    dom.btnSaveKey.disabled = true;
    dom.btnSaveKey.textContent = 'Verifying…';
    dom.settingsKeyError.classList.add('hidden');
    try {
      const result = await bridge.saveApiKey(raw, { verify: true });
      if (!result.ok) {
        dom.settingsKeyError.textContent = result.error ?? 'Could not verify API key.';
        dom.settingsKeyError.classList.remove('hidden');
        return;
      }
      apiKey = result.status;
      dom.settingsKeyForm.classList.add('hidden');
      dom.settingsKeySummary.classList.remove('hidden');
      updateSettingsUi();
      addLog('Updated Gemini API key in Keychain.');
    } finally {
      dom.btnSaveKey.disabled = false;
      dom.btnSaveKey.textContent = 'Save & Verify';
    }
  });

  dom.btnClearKey.addEventListener('click', async () => {
    if (session !== undefined) await stopLiveSession();
    apiKey = await bridge.clearApiKey();
    updateSettingsUi();
    if (!apiKey.configured) {
      phase = 'setup';
      wakeBridge?.pauseStreaming();
      updateStageUi();
      setView('setup');
      addLog('Removed Gemini API key from Keychain.');
    }
  });

  dom.selectModel.addEventListener('change', async () => {
    const value = dom.selectModel.value === 'gemini-live-1' ? 'gemini-live-1' : 'gemini-live-duplex-1';
    settings = await bridge.updateSettings({ model: value });
    updateSettingsUi();
  });

  dom.selectVoice.addEventListener('change', async () => {
    settings = await bridge.updateSettings({ voice: dom.selectVoice.value });
    updateSettingsUi();
  });

  dom.selectIdle.addEventListener('change', async () => {
    settings = await bridge.updateSettings({ idleTimeoutMs: Number(dom.selectIdle.value) });
    updateSettingsUi();
  });

  dom.toggleChimes.addEventListener('change', async () => {
    settings = await bridge.updateSettings({ soundEffects: dom.toggleChimes.checked });
  });

  dom.toggleLogin.addEventListener('change', async () => {
    settings = await bridge.updateSettings({ openAtLogin: dom.toggleLogin.checked });
  });

  dom.segThinking.addEventListener('click', async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('.seg-btn');
    const val = target?.dataset.value;
    if (val === 'low' || val === 'medium' || val === 'high') {
      settings = await bridge.updateSettings({ thinkingLevel: val });
      updateSettingsUi();
    }
  });

  dom.segSensitivity.addEventListener('click', async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('.seg-btn');
    const num = Number(target?.dataset.value);
    if (Number.isFinite(num)) {
      settings = await bridge.updateSettings({ wakeSensitivity: num });
      updateSettingsUi();
    }
  });

  dom.btnTestWake.addEventListener('click', () => {
    if (isPreview) {
      setView('main');
      dom.btnTalk.click();
    } else {
      bridge.hideWindow();
      bridge.triggerTestWake();
    }
  });

  dom.btnQuit.addEventListener('click', () => bridge.quit());

  // Main-process IPC subscriptions
  bridge.onWakeStatus((next) => {
    wakeState = next;
    updateWakeUi();
    if (session === undefined && apiKey.configured && phase !== 'error') {
      phase = settings.wakeWordEnabled && next.status === 'ready' ? 'listening' : 'idle';
      updateStageUi();
    }
  });

  bridge.onToggleTalk(() => {
    if (session !== undefined) {
      void stopLiveSession();
    } else {
      void startLiveSession('shortcut');
    }
  });

  bridge.onToggleMute(() => toggleMute());

  bridge.onOpenSettings(() => {
    dom.settingsKeyForm.classList.add('hidden');
    dom.settingsKeySummary.classList.remove('hidden');
    dom.settingsKeyError.classList.add('hidden');
    setView(apiKey.configured ? 'settings' : 'setup');
  });

  bridge.onSettingsChanged((updated) => {
    settings = updated;
    if (session === undefined && apiKey.configured && phase !== 'error') {
      phase = settings.wakeWordEnabled && wakeState.status === 'ready' ? 'listening' : 'idle';
    }
    updateSettingsUi();
    updateWakeUi();
    updateStageUi();
    void syncWakeWordStreaming();
  });

  bridge.onConfirmation((request) => {
    addLog(`Waiting for confirmation: ${request.summary}`);
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (currentView === 'settings') {
        setView(apiKey.configured ? 'main' : 'setup');
      } else if (session !== undefined) {
        void stopLiveSession();
      } else {
        bridge.hideWindow();
      }
    }
  });

  window.addEventListener('beforeunload', () => {
    unsubscribeMicLevel?.();
    remoteAudioMonitor?.stop();
    wakeBridge?.dispose();
    startupBuffer?.dispose();
    void session?.complete('user_request');
    mic?.stop();
  });

  // Initial render
  updateSettingsUi();
  updateWakeUi();

  if (isPreview) {
    addLog('Offline sherpa-onnx KWS ready ("Hey Granola").');
    addLog('Microphone ready (WebRTC AEC enabled).');
    if (previewMode === 'setup') {
      setView('setup');
      updateStatusPill();
    } else if (previewMode === 'settings') {
      setView('settings');
      updateStatusPill();
    } else if (previewMode === 'connecting') {
      phase = 'connecting';
      capturedPreConnectSpeech = true;
      setView('main');
      renderVisualizer(0.62, 'connecting', false);
      updateStageUi('Connecting WebRTC');
    } else if (previewMode === 'live') {
      phase = 'live';
      liveStartedAt = Date.now() - 23_000;
      setView('main');
      renderCaptions([
        { id: 1, source: 'user', text: 'Hey Granola, find a late-night ramen spot near Shibuya' },
        { id: 2, source: 'model', text: 'Ichiran Shibuya is open 24 hours, six minutes away.' },
        { id: 3, source: 'user', text: 'Nice, how busy is it right now?' },
      ]);
      renderVisualizer(0.74, 'live', false);
      updateStageUi();
    } else {
      phase = 'listening';
      setView('main');
      renderVisualizer(0.24, 'listening', false);
      updateStageUi();
    }
    return;
  }

  updateStageUi();
  setView(apiKey.configured ? 'main' : 'setup');

  if (apiKey.configured) {
    void syncWakeWordStreaming();
  }
}

void boot();
