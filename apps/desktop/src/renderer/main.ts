import { detectReaddressEevee, type SpeakerConversationState } from '@eevee/shared';
import {
  playCloseChime,
  playTickChime,
  playTimerDoneChime,
  playWakeChime,
  preloadListeningChimes,
} from '../audio/chimes.js';
import { openMicrophone, selectPreferredMicDeviceId, type MicStream } from '../audio/mic.js';
import { RemoteAudioMonitor } from '../audio/remote-level.js';
import { createStartupAudioBuffer, type StartupAudioBuffer } from '../audio/startup-buffer.js';
import { WakeWordBridge, shouldReopenWakeMic } from '../audio/wakeword.js';
import type { DesktopBootstrap, GranolaBridge, SettingsTab, WakeWordEngineState } from '../bridge.js';
import type { McpAuthMode, McpServerStatus, McpTransportType } from '../mcp/types.js';
import type { ApiKeyStatus, UserSettings } from '../secrets.js';
import type { UpdateStatus } from '../updater.js';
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
  tabGeneral: el<HTMLButtonElement>('tab-general'),
  tabConnections: el<HTMLButtonElement>('tab-connections'),
  tabConnectionsBadge: el<HTMLSpanElement>('tab-connections-badge'),
  panelGeneral: el<HTMLDivElement>('panel-general'),
  panelConnections: el<HTMLDivElement>('panel-connections'),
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
  toggleWakeSettings: el<HTMLInputElement>('toggle-wake-settings'),
  segSensitivity: el<HTMLDivElement>('seg-sensitivity'),
  selectIdle: el<HTMLSelectElement>('select-idle'),
  toggleChimes: el<HTMLInputElement>('toggle-chimes'),
  toggleLogin: el<HTMLInputElement>('toggle-login'),
  rowLoginItem: el<HTMLDivElement>('row-login-item'),
  btnTestWake: el<HTMLButtonElement>('btn-test-wake'),
  mcpSummaryPill: el<HTMLSpanElement>('mcp-summary-pill'),
  btnMcpAdd: el<HTMLButtonElement>('btn-mcp-add'),
  mcpForm: el<HTMLFormElement>('mcp-form'),
  mcpFormTitle: el<HTMLSpanElement>('mcp-form-title'),
  segMcpTransport: el<HTMLDivElement>('seg-mcp-transport'),
  mcpInputName: el<HTMLInputElement>('mcp-input-name'),
  mcpFieldsHttp: el<HTMLDivElement>('mcp-fields-http'),
  mcpInputUrl: el<HTMLInputElement>('mcp-input-url'),
  mcpSelectAuthMode: el<HTMLSelectElement>('mcp-select-auth-mode'),
  mcpAuthTokenFields: el<HTMLDivElement>('mcp-auth-token-fields'),
  mcpAuthOauthFields: el<HTMLDivElement>('mcp-auth-oauth-fields'),
  mcpInputHeader: el<HTMLInputElement>('mcp-input-header'),
  mcpInputToken: el<HTMLInputElement>('mcp-input-token'),
  mcpInputOauthClientId: el<HTMLInputElement>('mcp-input-oauth-client-id'),
  mcpInputOauthClientSecret: el<HTMLInputElement>('mcp-input-oauth-client-secret'),
  mcpInputOauthScopes: el<HTMLInputElement>('mcp-input-oauth-scopes'),
  mcpInputOauthPort: el<HTMLInputElement>('mcp-input-oauth-port'),
  mcpSecretHint: el<HTMLDivElement>('mcp-secret-hint'),
  mcpFieldsStdio: el<HTMLDivElement>('mcp-fields-stdio'),
  mcpInputCommand: el<HTMLInputElement>('mcp-input-command'),
  mcpInputArgs: el<HTMLInputElement>('mcp-input-args'),
  mcpInputCwd: el<HTMLInputElement>('mcp-input-cwd'),
  mcpInputEnv: el<HTMLTextAreaElement>('mcp-input-env'),
  mcpFormError: el<HTMLDivElement>('mcp-form-error'),
  btnMcpCancel: el<HTMLButtonElement>('btn-mcp-cancel'),
  btnMcpSave: el<HTMLButtonElement>('btn-mcp-save'),
  mcpEmpty: el<HTMLDivElement>('mcp-empty'),
  mcpList: el<HTMLDivElement>('mcp-list'),
  btnToggleSidecar: el<HTMLButtonElement>('btn-toggle-sidecar'),
  sidecarStatusPill: el<HTMLSpanElement>('sidecar-status-pill'),
  sidecarDrawer: el<HTMLDivElement>('sidecar-drawer'),
  inputBackendUrl: el<HTMLInputElement>('input-backend-url'),
  btnTestSidecar: el<HTMLButtonElement>('btn-test-sidecar'),
  sidecarFeedback: el<HTMLDivElement>('sidecar-feedback'),
  settingsVersion: el<HTMLSpanElement>('settings-version'),
  settingsShortcut: el<HTMLSpanElement>('settings-shortcut'),
  btnCheckUpdates: el<HTMLButtonElement>('btn-check-updates'),
  btnQuit: el<HTMLButtonElement>('btn-quit'),

  remoteAudio: el<HTMLAudioElement>('remote-audio'),
};

const bars = Array.from(dom.visualizer.querySelectorAll<HTMLSpanElement>('.vbar'));
const BAR_WEIGHTS = [0.42, 0.72, 0.94, 1.0, 0.88, 0.65, 0.38];

const logs: string[] = [];

/** `private` lines hold what the user said or wrote: shown here, kept out of the copyable debug log. */
function addLog(message: string, opts?: { private: boolean }): void {
  if (!opts?.private) window.granola?.reportLog(message);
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

function parseArgsInput(raw: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

function parseEnvInput(raw: string): Record<string, string> | undefined {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  if (lines.length === 0) return undefined;
  const env: Record<string, string> = {};
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1);
    if (key !== '') env[key] = val;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function createPreviewBridge(mode: string): GranolaBridge {
  let settings: UserSettings = {
    model: 'gemini-live-duplex-1',
    voice: 'Fola',
    thinkingLevel: 'low',
    wakeWordEnabled: true,
    wakePhrase: 'Hey Eevee',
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

  let mcpServers: McpServerStatus[] =
    mode === 'connections' || mode === 'settings'
      ? [
          {
            config: {
              id: 'my-email',
              name: 'My Email',
              transport: 'http',
              enabled: true,
              url: 'http://127.0.0.1:3100/mcp',
            },
            state: 'connected',
            authMode: 'token',
            serverInfo: { name: 'email-mcp', version: '1.2.0' },
            tools: [
              {
                name: 'list_emails',
                qualifiedName: 'mcp_my_email_list_emails',
                description: 'List recent emails from your inbox with sender, subject, and preview.',
                inputSchema: { type: 'object', properties: {} },
                readOnlyHint: true,
                destructiveHint: false,
                enabled: true,
              },
              {
                name: 'read_email',
                qualifiedName: 'mcp_my_email_read_email',
                description: 'Read the full body and thread of a specific email message.',
                inputSchema: { type: 'object', properties: {} },
                readOnlyHint: true,
                destructiveHint: false,
                enabled: true,
              },
              {
                name: 'send_email',
                qualifiedName: 'mcp_my_email_send_email',
                description: 'Send a reply or new email from your connected account.',
                inputSchema: { type: 'object', properties: {} },
                readOnlyHint: false,
                destructiveHint: true,
                enabled: false,
              },
            ],
            lastConnectedAt: new Date().toISOString(),
            secretConfigured: true,
            maskedSecret: 'mail••••••91ab',
            envKeys: [],
          },
        ]
      : [];

  return {
    bootstrap: async () => ({
      settings,
      apiKey,
      wakeWord: { status: 'ready', phrase: settings.wakePhrase },
      mcpServers,
      platform: 'darwin',
      shortcutLabel: '⌘⇧G',
      appVersion: '0.1.0',
      updateStatus: { phase: 'idle', currentVersion: '0.1.0' },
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
    ingestSessionMemory: async () => undefined,
    callBackendTool: async () => ({ isError: false, result: { ok: true } }),
    listMcpServers: async () => mcpServers,
    saveMcpServer: async (input) => {
      const id = input.id ?? input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const next: McpServerStatus = {
        config: {
          id,
          name: input.name,
          transport: input.transport,
          enabled: input.enabled ?? true,
          url: input.url,
          command: input.command,
          args: input.args,
        },
        state: input.authMode === 'oauth' ? 'auth_required' : 'connected',
        tools: [],
        authMode: input.authMode ?? 'auto',
        secretConfigured: Boolean(input.authToken),
        maskedSecret: input.authToken ? 'tokn••••••prev' : null,
        envKeys: input.env ? Object.keys(input.env) : [],
      };
      mcpServers = [...mcpServers.filter((s) => s.config.id !== id), next];
      return { ok: true, status: next, servers: mcpServers };
    },
    removeMcpServer: async (id) => {
      mcpServers = mcpServers.filter((s) => s.config.id !== id);
      return mcpServers;
    },
    toggleMcpServer: async (id, enabled) => {
      mcpServers = mcpServers.map((s) =>
        s.config.id === id ? { ...s, config: { ...s.config, enabled }, state: enabled ? 'connected' : 'disconnected' } : s,
      );
      return mcpServers;
    },
    refreshMcpServer: async () => mcpServers,
    startMcpOAuth: async (id) => {
      mcpServers = mcpServers.map((s) =>
        s.config.id === id ? { ...s, state: 'connected', error: undefined, maskedSecret: 'OAuth · 59m left', secretConfigured: true } : s,
      );
      return mcpServers;
    },
    cancelMcpOAuth: async () => mcpServers,
    signOutMcpOAuth: async (id) => {
      mcpServers = mcpServers.map((s) =>
        s.config.id === id ? { ...s, state: 'auth_required', error: 'Signed out.', maskedSecret: null, secretConfigured: false } : s,
      );
      return mcpServers;
    },
    toggleMcpTool: async (serverId, toolName, enabled) => {
      mcpServers = mcpServers.map((s) => {
        if (s.config.id !== serverId) return s;
        return {
          ...s,
          tools: s.tools.map((t) => (t.name === toolName ? { ...t, enabled } : t)),
        };
      });
      return mcpServers;
    },
    checkBackendHealth: async (url) => ({
      reachable: false,
      url: url ?? settings.backendUrl,
      error: 'Preview mode (no local backend running).',
    }),
    sendWakeAudio: () => undefined,
    resetWakeStream: () => undefined,
    setWakePaused: () => undefined,
    ensureWakeModel: async () => ({ status: 'ready', phrase: settings.wakePhrase }),
    sendCallAudio: () => undefined,
    setCallSessionActive: () => undefined,
    setModelSpeaking: () => undefined,
    reportUserTranscript: () => undefined,
    reportSignOffState: () => undefined,
    onSpeakerContextHint: () => () => undefined,
    onSpeakerStateChanged: () => () => undefined,
    onSpeakerEngineStatus: () => () => undefined,
    getVoiceProfileStatus: async () => ({
      engine: { status: 'ready' },
      profile: {
        enrolled: false,
        label: '',
        modelId: '3dspeaker-campplus-en-voxceleb-16k',
        sampleCount: 0,
        requireVoiceAuth: true,
        knownSpeakers: [],
        updatedAt: null,
      },
    }),
    ensureSpeakerModels: async () => ({ status: 'ready' }),
    extractSpeakerEmbedding: async () => ({ ok: false, voicedMs: 0, error: 'Preview mode' }),
    saveVoiceProfile: async () => ({ ok: false, error: 'Preview mode' }),
    setVoiceAuthRequired: async () => ({ ok: false }),
    removeKnownSpeaker: async () => ({ ok: false }),
    clearVoiceProfile: async () => ({ ok: true }),
    testVoiceProfile: async () => ({
      ok: false,
      matched: false,
      similarity: 0,
      voicedMs: 0,
      label: '',
      error: 'Preview mode',
    }),
    triggerTestWake: () => undefined,
    reportState: () => undefined,
    reportVoiceError: () => undefined,
    reportLog: () => undefined,
    reportAudioLevel: () => undefined,
    reportMicLevel: () => undefined,
    openExternal: async () => undefined,
    readClipboardText: async () => 'AIzaSyDemoPreviewKey928374',
    hideWindow: () => undefined,
    quit: () => undefined,
    onWakeDetected: () => () => undefined,
    onWakeStatus: () => () => undefined,
    onToggleTalk: () => () => undefined,
    onEndCall: () => () => undefined,
    onToggleMute: () => () => undefined,
    onOpenSettings: () => () => undefined,
    onSettingsChanged: () => () => undefined,
    onApiKeyChanged: () => () => undefined,
    onMcpChanged: () => () => undefined,
    onOrbUpdate: () => () => undefined,
    onConfirmation: () => () => undefined,
    decide: async () => ({ executed: false }),
    checkForUpdates: async () => ({ phase: 'up-to-date', currentVersion: '0.1.0', checkedAt: Date.now() }),
    installOrOpenUpdate: async () => undefined,
    onUpdateStatus: () => () => undefined,
    getChatState: async () => ({
      entries: [],
      streamingEntryId: null,
      activeTaskIds: [],
      voicePhase: 'idle',
      voiceMuted: false,
    }),
    sendChatPrompt: async () => undefined,
    stopChatStream: async () => undefined,
    cancelChatTask: async () => undefined,
    deleteChatEntry: async () => undefined,
    insertContextDivider: async () => undefined,
    captureScreenAttachment: async () => null,
    pickImageAttachments: async () => [],
    openChatWindow: () => undefined,
    hideChatWindow: () => undefined,
    hideComposerWindow: () => undefined,
    resizeComposerWindow: () => undefined,
    setOverlayMousePassthrough: () => undefined,
    appendVoiceTurn: () => undefined,
    toggleTalk: () => undefined,
    endCall: () => undefined,
    toggleMute: () => undefined,
    openSettings: () => undefined,
    apiFetch: async () => ({ ok: false, status: 503, bodyText: '{}' }),
    signInCloud: async () => ({ ok: false }),
    signOutCloud: async () => undefined,
    onChatUpdated: () => () => undefined,
    onComposerFocus: () => () => undefined,
    onChatDraft: () => () => undefined,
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
  let mcpServers: McpServerStatus[] = initial.mcpServers ?? [];
  let activeSettingsTab: SettingsTab = 'general';
  let editingMcpId: string | undefined;
  let mcpFormTransport: McpTransportType = 'http';
  const expandedMcpIds = new Set<string>(mcpServers.length === 1 ? [mcpServers[0]!.config.id] : []);
  let pendingDeleteMcpId: string | undefined;
  let currentView: ViewMode = apiKey.configured ? 'main' : 'setup';
  let phase: AppPhase = apiKey.configured ? 'listening' : 'setup';
  let muted = false;
  let liveStartedAt = 0;
  let liveTimer: number | undefined;
  let mic: MicStream | undefined;
  let micMode: 'wake' | 'call' | undefined;
  let micOpenInFlight: Promise<MicStream | undefined> | undefined;
  let unsubscribeMicEnded: (() => void) | undefined;
  let wakeMicStartedAt = 0;
  let lastMicRecoveryAt = 0;
  let deviceChangeTimer: number | undefined;
  let wakeMicHealthTimer: number | undefined;
  let wakeBridge: WakeWordBridge | undefined;
  let session: LiveSession | undefined;
  let startupBuffer: StartupAudioBuffer | undefined;
  let capturedPreConnectSpeech = false;
  let connectingDetailText: string | undefined;
  let startingSession = false;
  let callErrorShown = false;
  let watchdog: IdleWatchdog | undefined;
  let remoteAudioMonitor: RemoteAudioMonitor | undefined;
  let unsubscribeMicLevel: (() => void) | undefined;
  let unsubscribeCallSpeakerPcm: (() => void) | undefined;
  let latestSpeakerState: SpeakerConversationState | undefined;
  let pendingSpeakerHint: string | undefined;
  let modelAudioSpeaking = false;
  let modelAudioQuietTimer: number | undefined;

  bridge.onSpeakerContextHint(({ hint, state }) => {
    latestSpeakerState = state;
    if (session !== undefined && phase === 'live') {
      pendingSpeakerHint = undefined;
      void session.sendContext(hint);
    } else if (session !== undefined || startingSession) {
      // Queue pre-connect wake-word speaker hint so it flushes the instant WebRTC connects!
      pendingSpeakerHint = hint;
    }
  });
  bridge.onSpeakerStateChanged((state) => {
    latestSpeakerState = state;
  });

  dom.settingsVersion.textContent = `Granola v${initial.appVersion}`;
  dom.settingsShortcut.textContent = initial.shortcutLabel;
  if (initial.platform === 'darwin' && !isPreview) {
    document.body.classList.add('platform-darwin');
  }
  if (initial.platform !== 'darwin' && initial.platform !== 'win32') {
    dom.rowLoginItem.classList.add('hidden');
  }

  let updateStatus: UpdateStatus = initial.updateStatus;
  function renderUpdateButton(): void {
    switch (updateStatus.phase) {
      case 'checking':
        dom.btnCheckUpdates.textContent = 'Checking…';
        dom.btnCheckUpdates.disabled = true;
        break;
      case 'downloading':
        dom.btnCheckUpdates.textContent = `Downloading v${updateStatus.version} (${updateStatus.percent}%)…`;
        dom.btnCheckUpdates.disabled = true;
        break;
      case 'installing':
        dom.btnCheckUpdates.textContent = `Installing v${updateStatus.version}…`;
        dom.btnCheckUpdates.disabled = true;
        break;
      case 'downloaded':
        dom.btnCheckUpdates.textContent = `Install v${updateStatus.version} & Restart`;
        dom.btnCheckUpdates.disabled = false;
        break;
      case 'available':
        dom.btnCheckUpdates.textContent = `Update to v${updateStatus.version}`;
        dom.btnCheckUpdates.disabled = false;
        break;
      case 'up-to-date':
        dom.btnCheckUpdates.textContent = 'Up to date';
        dom.btnCheckUpdates.disabled = false;
        break;
      default:
        dom.btnCheckUpdates.textContent = 'Check for updates';
        dom.btnCheckUpdates.disabled = false;
        break;
    }
  }
  renderUpdateButton();
  dom.btnCheckUpdates.addEventListener('click', () => {
    if (updateStatus.phase === 'downloaded' || updateStatus.phase === 'available') {
      void bridge.installOrOpenUpdate();
    } else {
      void bridge.checkForUpdates();
    }
  });
  bridge.onUpdateStatus((next) => {
    updateStatus = next;
    renderUpdateButton();
  });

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

  /** Shows a call failure here and in the chat window, which is the one the user sees. */
  function showCallError(message: string): void {
    callErrorShown = true;
    showMainError(message);
    bridge.reportVoiceError(message);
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
    dom.toggleWakeSettings.checked = settings.wakeWordEnabled;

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
    const vaultShortLabel =
      initial.platform === 'darwin' ? 'Keychain' : initial.platform === 'win32' ? 'Windows DPAPI' : 'Keyring';
    const vaultLongLabel =
      initial.platform === 'darwin'
        ? 'Encrypted in macOS Keychain · Never leaves your Mac'
        : initial.platform === 'win32'
          ? 'Encrypted with Windows DPAPI · Never leaves your PC'
          : 'Encrypted in system keyring · Never sent to third-party servers';

    dom.settingsKeySource.textContent =
      apiKey.source === 'keychain'
        ? vaultShortLabel
        : apiKey.source === 'env'
          ? 'Environment'
          : apiKey.source === 'local-file'
            ? 'Encrypted file'
            : 'Missing';

    dom.setupKeychainLabel.textContent = apiKey.keychainAvailable
      ? vaultLongLabel
      : 'Stored locally with 0600 permissions · Never sent to third-party servers';

    dom.selectModel.value = settings.model;
    dom.selectVoice.value = settings.voice;
    dom.selectIdle.value = String(settings.idleTimeoutMs);
    dom.toggleWakeSettings.checked = settings.wakeWordEnabled;
    dom.toggleChimes.checked = settings.soundEffects;
    dom.toggleLogin.checked = settings.openAtLogin;
    dom.inputBackendUrl.value = settings.backendUrl;

    setSegmentedValue(dom.segThinking, settings.thinkingLevel);
    const closestSens =
      settings.wakeSensitivity <= 0.45 ? '0.35' : settings.wakeSensitivity >= 0.65 ? '0.75' : '0.55';
    setSegmentedValue(dom.segSensitivity, closestSens);

    const shortModel = settings.model === 'gemini-live-duplex-1' ? 'duplex-1' : 'live-1';
    dom.modelMeta.textContent = `${shortModel} · ${settings.voice}`;
  }

  function setSettingsTab(tab: SettingsTab): void {
    activeSettingsTab = tab;
    const isConnections = tab === 'connections';
    dom.tabGeneral.classList.toggle('active', !isConnections);
    dom.tabGeneral.setAttribute('aria-selected', String(!isConnections));
    dom.tabConnections.classList.toggle('active', isConnections);
    dom.tabConnections.setAttribute('aria-selected', String(isConnections));
    dom.panelGeneral.classList.toggle('hidden', isConnections);
    dom.panelConnections.classList.toggle('hidden', !isConnections);
  }

  function syncMcpAuthFields(): void {
    const mode = dom.mcpSelectAuthMode.value as McpAuthMode;
    dom.mcpAuthTokenFields.classList.toggle('hidden', mode !== 'token');
    dom.mcpAuthOauthFields.classList.toggle('hidden', mode !== 'auto' && mode !== 'oauth');
  }

  function setMcpFormTransport(transport: McpTransportType): void {
    mcpFormTransport = transport;
    const isRemote = transport !== 'stdio';
    setSegmentedValue(dom.segMcpTransport, isRemote ? 'http' : 'stdio');
    dom.mcpFieldsHttp.classList.toggle('hidden', !isRemote);
    dom.mcpFieldsStdio.classList.toggle('hidden', isRemote);
    syncMcpAuthFields();
  }

  dom.mcpSelectAuthMode.addEventListener('change', () => {
    syncMcpAuthFields();
  });

  function closeMcpForm(): void {
    editingMcpId = undefined;
    dom.mcpForm.classList.add('hidden');
    dom.mcpFormError.classList.add('hidden');
    dom.mcpSecretHint.classList.add('hidden');
    dom.btnMcpAdd.classList.remove('hidden');
  }

  function openMcpForm(existing?: McpServerStatus): void {
    dom.mcpFormError.classList.add('hidden');
    dom.btnMcpAdd.classList.add('hidden');
    if (existing !== undefined) {
      editingMcpId = existing.config.id;
      dom.mcpFormTitle.textContent = `Edit ${existing.config.name}`;
      setMcpFormTransport(existing.config.transport);
      dom.mcpInputName.value = existing.config.name;
      dom.mcpInputUrl.value = existing.config.url ?? '';
      dom.mcpSelectAuthMode.value = existing.config.authMode ?? existing.authMode ?? 'auto';
      dom.mcpInputHeader.value = existing.config.authHeaderName ?? '';
      dom.mcpInputToken.value = '';
      dom.mcpInputOauthClientId.value = existing.config.oauthClientId ?? '';
      dom.mcpInputOauthClientSecret.value = '';
      dom.mcpInputOauthScopes.value = existing.config.oauthScopes ?? '';
      dom.mcpInputOauthPort.value = existing.config.oauthCallbackPort ? String(existing.config.oauthCallbackPort) : '';
      dom.mcpInputCommand.value = existing.config.command ?? '';
      dom.mcpInputArgs.value = (existing.config.args ?? []).join(' ');
      dom.mcpInputCwd.value = existing.config.cwd ?? '';
      dom.mcpInputEnv.value = '';
      syncMcpAuthFields();
      if (existing.config.transport !== 'stdio' && existing.secretConfigured) {
        dom.mcpSecretHint.textContent = `Credentials saved in Keychain (${existing.maskedSecret}). Leave blank to keep.`;
        dom.mcpSecretHint.classList.remove('hidden');
      } else {
        dom.mcpSecretHint.classList.add('hidden');
      }
    } else {
      editingMcpId = undefined;
      dom.mcpFormTitle.textContent = 'Add MCP server';
      dom.mcpSelectAuthMode.value = 'auto';
      setMcpFormTransport('http');
      dom.mcpInputName.value = '';
      dom.mcpInputUrl.value = '';
      dom.mcpInputHeader.value = '';
      dom.mcpInputToken.value = '';
      dom.mcpInputOauthClientId.value = '';
      dom.mcpInputOauthClientSecret.value = '';
      dom.mcpInputOauthScopes.value = '';
      dom.mcpInputOauthPort.value = '';
      dom.mcpInputCommand.value = '';
      dom.mcpInputArgs.value = '';
      dom.mcpInputCwd.value = '';
      dom.mcpInputEnv.value = '';
      dom.mcpSecretHint.classList.add('hidden');
    }
    dom.mcpForm.classList.remove('hidden');
    window.setTimeout(() => dom.mcpInputName.focus(), 30);
  }

  function renderMcpServers(): void {
    let connectedCount = 0;
    let enabledToolsCount = 0;
    for (const server of mcpServers) {
      if (server.config.enabled && server.state === 'connected') {
        connectedCount += 1;
        enabledToolsCount += server.tools.filter((t) => t.enabled).length;
      }
    }

    if (connectedCount > 0) {
      dom.mcpSummaryPill.className = 'pill pill-green';
      dom.mcpSummaryPill.textContent = `${connectedCount} live · ${enabledToolsCount} tool${enabledToolsCount === 1 ? '' : 's'}`;
      dom.tabConnectionsBadge.textContent = String(connectedCount);
      dom.tabConnectionsBadge.classList.remove('hidden');
    } else if (mcpServers.some((s) => s.state === 'error' && s.config.enabled)) {
      dom.mcpSummaryPill.className = 'pill pill-red';
      dom.mcpSummaryPill.textContent = 'Error';
      dom.tabConnectionsBadge.classList.add('hidden');
    } else if (mcpServers.length > 0) {
      dom.mcpSummaryPill.className = 'pill pill-neutral';
      dom.mcpSummaryPill.textContent = `${mcpServers.length} saved`;
      dom.tabConnectionsBadge.classList.add('hidden');
    } else {
      dom.mcpSummaryPill.className = 'pill pill-neutral';
      dom.mcpSummaryPill.textContent = '0 tools';
      dom.tabConnectionsBadge.classList.add('hidden');
    }

    dom.mcpEmpty.classList.toggle('hidden', mcpServers.length > 0);
    dom.mcpList.textContent = '';

    for (const server of mcpServers) {
      const id = server.config.id;
      const expanded = expandedMcpIds.has(id);
      const card = document.createElement('div');
      card.className = 'mcp-item';

      const header = document.createElement('div');
      header.className = 'mcp-item-header';

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'mcp-item-main';
      mainBtn.addEventListener('click', () => {
        if (expandedMcpIds.has(id)) {
          expandedMcpIds.delete(id);
        } else {
          expandedMcpIds.add(id);
        }
        pendingDeleteMcpId = undefined;
        renderMcpServers();
      });

      const dot = document.createElement('span');
      dot.className = `mcp-dot state-${server.state}`;
      dot.setAttribute('aria-hidden', 'true');

      const textWrap = document.createElement('div');
      textWrap.className = 'mcp-item-text';

      const titleRow = document.createElement('div');
      titleRow.className = 'mcp-item-title-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'mcp-item-name';
      nameEl.textContent = server.config.name;

      const transportTag = document.createElement('span');
      transportTag.className = 'mcp-tag';
      transportTag.textContent =
        server.config.transport === 'stdio' ? 'Local' : server.config.transport === 'sse' ? 'SSE' : 'Remote';

      titleRow.append(nameEl, transportTag);

      const meta = document.createElement('div');
      meta.className = 'mcp-item-meta';
      if (!server.config.enabled) {
        meta.textContent = 'Disabled';
      } else if (server.state === 'connecting') {
        meta.textContent = 'Connecting…';
      } else if (server.state === 'authorizing') {
        meta.textContent = 'Waiting for browser sign-in…';
      } else if (server.state === 'auth_required') {
        meta.classList.add('is-warning');
        meta.textContent = server.error ?? 'Sign in required';
      } else if (server.state === 'error') {
        meta.classList.add('is-error');
        meta.textContent = server.error ?? 'Connection failed';
      } else if (server.state === 'connected') {
        const activeTools = server.tools.filter((t) => t.enabled).length;
        meta.textContent =
          server.tools.length === 0
            ? 'Connected · no tools reported'
            : `Connected · ${activeTools}/${server.tools.length} tools active`;
      } else {
        meta.textContent = 'Disconnected';
      }

      textWrap.append(titleRow, meta);
      mainBtn.append(dot, textWrap);

      const actions = document.createElement('div');
      actions.className = 'mcp-item-actions';

      if (server.config.enabled && server.state === 'auth_required') {
        const signInBtn = document.createElement('button');
        signInBtn.type = 'button';
        signInBtn.className = 'utility-pill utility-accent';
        signInBtn.textContent = 'Sign In';
        signInBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          mcpServers = await bridge.startMcpOAuth(id);
          renderMcpServers();
        });
        actions.append(signInBtn);
      } else if (server.config.enabled && server.state === 'authorizing') {
        const cancelAuthBtn = document.createElement('button');
        cancelAuthBtn.type = 'button';
        cancelAuthBtn.className = 'utility-pill';
        cancelAuthBtn.textContent = 'Cancel';
        cancelAuthBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          mcpServers = await bridge.cancelMcpOAuth(id);
          renderMcpServers();
        });
        actions.append(cancelAuthBtn);
      }

      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'mini-icon-btn';
      refreshBtn.title = 'Reconnect & refresh tools';
      refreshBtn.setAttribute('aria-label', `Refresh ${server.config.name}`);
      refreshBtn.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';
      refreshBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        refreshBtn.disabled = true;
        try {
          mcpServers = await bridge.refreshMcpServer(id);
          renderMcpServers();
        } finally {
          refreshBtn.disabled = false;
        }
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'mini-icon-btn';
      editBtn.title = 'Edit connection';
      editBtn.setAttribute('aria-label', `Edit ${server.config.name}`);
      editBtn.innerHTML =
        '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
      editBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openMcpForm(server);
      });

      const toggleLabel = document.createElement('label');
      toggleLabel.className = 'switch switch-sm';
      toggleLabel.title = server.config.enabled ? 'Disable server' : 'Enable server';
      const toggleInput = document.createElement('input');
      toggleInput.type = 'checkbox';
      toggleInput.checked = server.config.enabled;
      toggleInput.addEventListener('click', (event) => event.stopPropagation());
      toggleInput.addEventListener('change', async () => {
        mcpServers = await bridge.toggleMcpServer(id, toggleInput.checked);
        renderMcpServers();
      });
      const toggleTrack = document.createElement('span');
      toggleTrack.className = 'switch-track';
      const toggleKnob = document.createElement('span');
      toggleKnob.className = 'switch-knob';
      toggleTrack.appendChild(toggleKnob);
      toggleLabel.append(toggleInput, toggleTrack);

      const chevronBtn = document.createElement('button');
      chevronBtn.type = 'button';
      chevronBtn.className = 'mini-icon-btn';
      chevronBtn.setAttribute('aria-expanded', String(expanded));
      chevronBtn.setAttribute('aria-label', expanded ? `Collapse ${server.config.name}` : `Expand ${server.config.name}`);
      chevronBtn.innerHTML =
        '<svg class="chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
      chevronBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (expandedMcpIds.has(id)) {
          expandedMcpIds.delete(id);
        } else {
          expandedMcpIds.add(id);
        }
        pendingDeleteMcpId = undefined;
        renderMcpServers();
      });

      actions.append(refreshBtn, editBtn, toggleLabel, chevronBtn);
      header.append(mainBtn, actions);
      card.appendChild(header);

      if (expanded) {
        const drawer = document.createElement('div');
        drawer.className = 'mcp-drawer';

        const endpoint = document.createElement('div');
        endpoint.className = 'mcp-endpoint mono';
        endpoint.textContent =
          server.config.transport !== 'stdio'
            ? server.config.url ?? ''
            : [server.config.command ?? '', ...(server.config.args ?? [])].join(' ').trim();
        drawer.appendChild(endpoint);

        if ((server.state === 'error' || server.state === 'auth_required') && server.error) {
          const errBox = document.createElement('div');
          errBox.className = server.state === 'auth_required' ? 'row-meta' : 'inline-error';
          errBox.textContent = server.error;
          drawer.appendChild(errBox);
        }

        if (server.tools.length > 0) {
          const toolsList = document.createElement('div');
          toolsList.className = 'mcp-tools-list';

          for (const tool of server.tools) {
            const row = document.createElement('div');
            row.className = 'mcp-tool-row';

            const info = document.createElement('div');
            info.className = 'mcp-tool-info';

            const head = document.createElement('div');
            head.className = 'mcp-tool-head';

            const tName = document.createElement('span');
            tName.className = 'mcp-tool-name mono';
            tName.textContent = tool.name;

            const hint = document.createElement('span');
            hint.className = `mcp-tag ${tool.readOnlyHint ? 'mcp-tag-read' : 'mcp-tag-action'}`;
            hint.textContent = tool.readOnlyHint ? 'Read-only' : 'Action';

            head.append(tName, hint);

            const tDesc = document.createElement('div');
            tDesc.className = 'mcp-tool-desc';
            tDesc.textContent = tool.description;

            info.append(head, tDesc);

            const tSwitch = document.createElement('label');
            tSwitch.className = 'switch switch-sm';
            const tInput = document.createElement('input');
            tInput.type = 'checkbox';
            tInput.checked = tool.enabled;
            tInput.disabled = !server.config.enabled;
            tInput.setAttribute('aria-label', `Enable tool ${tool.name}`);
            tInput.addEventListener('change', async () => {
              mcpServers = await bridge.toggleMcpTool(id, tool.name, tInput.checked);
              renderMcpServers();
            });
            const tTrack = document.createElement('span');
            tTrack.className = 'switch-track';
            const tKnob = document.createElement('span');
            tKnob.className = 'switch-knob';
            tTrack.appendChild(tKnob);
            tSwitch.append(tInput, tTrack);

            row.append(info, tSwitch);
            toolsList.appendChild(row);
          }

          drawer.appendChild(toolsList);
        }

        const footer = document.createElement('div');
        footer.className = 'mcp-drawer-footer';

        const secretNote = document.createElement('span');
        secretNote.className = 'row-meta';
        secretNote.textContent = server.secretConfigured
          ? `Credentials: ${server.maskedSecret ?? 'Keychain'}`
          : 'No auth credentials saved';

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'link-btn link-danger';
        removeBtn.textContent = pendingDeleteMcpId === id ? 'Confirm remove?' : 'Remove';
        removeBtn.addEventListener('click', async () => {
          if (pendingDeleteMcpId !== id) {
            pendingDeleteMcpId = id;
            renderMcpServers();
            return;
          }
          pendingDeleteMcpId = undefined;
          expandedMcpIds.delete(id);
          mcpServers = await bridge.removeMcpServer(id);
          renderMcpServers();
        });

        footer.append(secretNote);
        if (server.oauthStatus?.authenticated) {
          const signOutBtn = document.createElement('button');
          signOutBtn.type = 'button';
          signOutBtn.className = 'link-btn';
          signOutBtn.textContent = 'Sign Out';
          signOutBtn.addEventListener('click', async () => {
            mcpServers = await bridge.signOutMcpOAuth(id);
            renderMcpServers();
          });
          footer.append(signOutBtn);
        }
        footer.append(removeBtn);
        drawer.appendChild(footer);
        card.appendChild(drawer);
      }

      dom.mcpList.appendChild(card);
    }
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
    syncMicLevelMeter();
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

  let lastMicLevelSentAt = 0;

  /**
   * Only run the 15 Hz AnalyserNode + DOM bar meter when the window is visible
   * or a live/connecting call is active (needs idle watchdog & tray waveform).
   * Keeps hidden idle renderer CPU near 0%.
   */
  function syncMicLevelMeter(): void {
    const needsMeter = mic !== undefined && (phase === 'connecting' || phase === 'live' || !document.hidden);
    if (needsMeter && unsubscribeMicLevel === undefined && mic !== undefined) {
      unsubscribeMicLevel = mic.onLevel((level) => {
        if (!document.hidden) {
          renderVisualizer(level, phase, muted);
        }
        if (phase === 'live' && !muted) {
          watchdog?.noteLevel(level);
        }
        if (phase === 'connecting' || phase === 'live') {
          const now = performance.now();
          if (now - lastMicLevelSentAt >= 32) {
            lastMicLevelSentAt = now;
            bridge.reportMicLevel(muted ? 0 : level);
          }
        }
      });
    } else if (!needsMeter && unsubscribeMicLevel !== undefined) {
      unsubscribeMicLevel();
      unsubscribeMicLevel = undefined;
    }
  }

  document.addEventListener('visibilitychange', () => {
    syncMicLevelMeter();
  });

  async function ensureMicrophone(mode: 'wake' | 'call' = 'wake'): Promise<MicStream | undefined> {
    if (mic !== undefined && mic.isAlive() && micMode === mode) return mic;
    if (micOpenInFlight !== undefined) {
      await micOpenInFlight;
      if (mic !== undefined && mic.isAlive() && micMode === mode) return mic;
    }
    if (mic !== undefined) {
      wakeBridge?.pauseStreaming();
      releaseMicrophone();
    }

    micOpenInFlight = (async (): Promise<MicStream | undefined> => {
      try {
        // Keep idle wake-word capture free of WebRTC AEC/NS/AGC so macOS does
        // not activate VoiceProcessingIO (which touches the default output
        // device and steals AirPods from iPhone) and does not mangle quiet or
        // accented wake-word speech. Enable full WebRTC AEC only during live calls.
        const isCall = mode === 'call';
        const opened = await openMicrophone({
          echoCancellation: isCall,
          noiseSuppression: isCall,
          autoGainControl: isCall,
          preferBuiltInOverBluetooth: true,
        });
        mic = opened;
        micMode = mode;
        unsubscribeMicEnded?.();
        unsubscribeMicEnded = opened.onEnded(() => {
          addLog('Microphone track ended — recovering default audio input…');
          void recoverWakeMicrophone('track_ended');
        });
        syncMicLevelMeter();
        addLog(
          `Microphone ready (${opened.inputLabel || 'default input'}, ${isCall ? 'WebRTC AEC enabled' : 'raw wake capture'}).`,
        );
        return opened;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        phase = 'error';
        const settingsPath =
          initial.platform === 'win32'
            ? 'Settings → Privacy & security → Microphone'
            : 'System Settings → Privacy & Security → Microphone';
        const micMessage = `Could not open the microphone: ${msg}. Check that Eevee is allowed in ${settingsPath}.`;
        if (mode === 'call') showCallError(micMessage);
        else showMainError(micMessage);
        updateStageUi();
        addLog(`Microphone error: ${msg}`);
        return undefined;
      } finally {
        micOpenInFlight = undefined;
      }
    })();

    return micOpenInFlight;
  }

  function releaseMicrophone(): void {
    unsubscribeMicEnded?.();
    unsubscribeMicEnded = undefined;
    unsubscribeMicLevel?.();
    unsubscribeMicLevel = undefined;
    mic?.stop();
    mic = undefined;
    micMode = undefined;
    wakeMicStartedAt = 0;
    renderVisualizer(0, phase, false);
  }

  async function getDefaultAudioInputInfo(): Promise<{ label?: string; groupId?: string }> {
    if (!navigator.mediaDevices?.enumerateDevices) return {};
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const preferredId = selectPreferredMicDeviceId(devices);
      const target =
        (preferredId !== undefined
          ? devices.find((d) => d.kind === 'audioinput' && d.deviceId === preferredId)
          : undefined) ?? devices.find((d) => d.kind === 'audioinput' && d.deviceId === 'default');
      if (!target) return {};
      return {
        ...(target.label ? { label: target.label } : {}),
        ...(target.groupId ? { groupId: target.groupId } : {}),
      };
    } catch {
      return {};
    }
  }

  async function recoverWakeMicrophone(reason: string): Promise<void> {
    if (isPreview) return;
    if (!apiKey.configured || !settings.wakeWordEnabled || session !== undefined || startingSession) return;
    const now = Date.now();
    // Cooldown prevents thrashing during Bluetooth HFP/A2DP profile switches.
    if (now - lastMicRecoveryAt < 2_500) return;

    if (mic !== undefined) {
      const defaultInput = await getDefaultAudioInputInfo();
      const check = shouldReopenWakeMic({
        isAlive: mic.isAlive(),
        lastPcmAt: mic.lastPcmAt(),
        startedAt: wakeMicStartedAt,
        now,
        openedLabel: mic.inputLabel,
        openedGroupId: mic.inputGroupId,
        defaultDeviceLabel: defaultInput.label,
        defaultDeviceGroupId: defaultInput.groupId,
      });
      if (check === null && reason !== 'track_ended') return;
      addLog(`Reopening wake-word microphone (${check ?? reason})…`);
    }

    lastMicRecoveryAt = now;
    wakeBridge?.pauseStreaming();
    releaseMicrophone();
    await syncWakeWordStreaming();
  }

  function syncWakeMicHealthWatchdog(): void {
    const shouldWatch =
      !isPreview && apiKey.configured && settings.wakeWordEnabled && session === undefined && !startingSession;
    if (shouldWatch && wakeMicHealthTimer === undefined) {
      wakeMicHealthTimer = window.setInterval(() => {
        void recoverWakeMicrophone('health_check');
      }, 8_000);
    } else if (!shouldWatch && wakeMicHealthTimer !== undefined) {
      window.clearInterval(wakeMicHealthTimer);
      wakeMicHealthTimer = undefined;
    }
  }

  async function syncWakeWordStreaming(): Promise<void> {
    if (isPreview) return;
    if (!apiKey.configured || !settings.wakeWordEnabled || session !== undefined) {
      wakeBridge?.pauseStreaming();
      syncWakeMicHealthWatchdog();
      // Release the mic when wake word is disabled and no call is active so
      // macOS clears the orange microphone indicator.
      if ((!apiKey.configured || !settings.wakeWordEnabled) && session === undefined && !startingSession) {
        releaseMicrophone();
      }
      return;
    }
    const opened = await ensureMicrophone('wake');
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
    wakeMicStartedAt = Date.now();
    wakeBridge.startStreaming(opened);
    syncWakeMicHealthWatchdog();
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

    callErrorShown = false;
    showMainError(null);
    if (currentView !== 'main') setView('main');

    const opened = await ensureMicrophone('call');
    if (opened === undefined) {
      startingSession = false;
      return;
    }

    // Pause wake-word spotting immediately so Granola's own voice never triggers it.
    wakeBridge?.pauseStreaming();

    // Start parallel local speaker recognition off the 16 kHz PCM tap (0 ms WebRTC impact).
    latestSpeakerState = undefined;
    pendingSpeakerHint = undefined;
    modelAudioSpeaking = false;
    if (modelAudioQuietTimer !== undefined) {
      window.clearTimeout(modelAudioQuietTimer);
      modelAudioQuietTimer = undefined;
    }
    bridge.setCallSessionActive(true, { trigger });
    unsubscribeCallSpeakerPcm?.();
    unsubscribeCallSpeakerPcm = opened.onPcm16k((samples) => {
      if (!muted && session !== undefined) {
        bridge.sendCallAudio(samples);
      }
    });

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

    const sessionTurns: Array<{ source: 'user' | 'model'; text: string; at: number }> = [];
    let sessionIdForMemory: string | undefined;
    let memoryIngested = false;

    const next: LiveSession = new LiveSession({
      model: settings.model,
      createGrant: async (opts) => {
        const grant = await bridge.createLiveSession(opts);
        sessionIdForMemory = grant.interactionId;
        return grant;
      },
      revokeGrant: ({ interactionId, authToken }) => bridge.revokeLiveToken(interactionId, authToken),
      onToolCall: (call) =>
        bridge.callBackendTool({
          callId: call.callId,
          name: call.name,
          arguments: call.arguments,
          sessionId: next.id ?? '',
        }),
      shouldCancelAutoCloseOnSpeech: (transcriptText) => {
        // In a multi-speaker room (or when a side conversation is underway),
        // only cancel post-"thanks" hang-up if someone explicitly calls Eevee back.
        if (latestSpeakerState?.multiSpeakerRoom || latestSpeakerState?.sideConversationLikely) {
          return Boolean(transcriptText && detectReaddressEevee(transcriptText));
        }
        // Solo room: wait for transcript text if empty, or allow normal re-addressing / barge-in.
        return transcriptText !== undefined && transcriptText.trim().length > 0;
      },
      audioElement: dom.remoteAudio,
      callbacks: {
        onConnected: () => {
          void applyAudioOutputSink(settings.audioOutputId);
          startupBuffer?.startDrain();
          if (remoteAudioMonitor === undefined) {
            remoteAudioMonitor = new RemoteAudioMonitor({
              audioElement: dom.remoteAudio,
              onLevel: (aiLevel) => {
                bridge.reportAudioLevel(aiLevel);
                if (phase === 'live' && aiLevel > 0.045) {
                  watchdog?.noteActivity();
                  if (!modelAudioSpeaking) {
                    modelAudioSpeaking = true;
                    bridge.setModelSpeaking(true);
                  }
                  if (modelAudioQuietTimer !== undefined) {
                    window.clearTimeout(modelAudioQuietTimer);
                    modelAudioQuietTimer = undefined;
                  }
                } else if (modelAudioSpeaking && modelAudioQuietTimer === undefined) {
                  modelAudioQuietTimer = window.setTimeout(() => {
                    modelAudioQuietTimer = undefined;
                    modelAudioSpeaking = false;
                    bridge.setModelSpeaking(false);
                  }, 260);
                }
              },
            });
          }
          remoteAudioMonitor.start();
        },
        onModelSpeakingChange: (speaking) => {
          bridge.setModelSpeaking(speaking);
        },
        onSignOffScheduled: () => {
          bridge.reportSignOffState(true);
        },
        onSignOffCleared: () => {
          bridge.reportSignOffState(false);
        },
        onState: (state, detail) => {
          if (state === 'connecting') {
            phase = 'connecting';
            updateStageUi(detail);
          } else if (state === 'live') {
            phase = 'live';
            liveStartedAt = Date.now();
            if (pendingSpeakerHint !== undefined) {
              const queued = pendingSpeakerHint;
              pendingSpeakerHint = undefined;
              void next.sendContext(queued);
            }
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
            unsubscribeCallSpeakerPcm?.();
            unsubscribeCallSpeakerPcm = undefined;
            if (modelAudioQuietTimer !== undefined) {
              window.clearTimeout(modelAudioQuietTimer);
              modelAudioQuietTimer = undefined;
            }
            modelAudioSpeaking = false;
            pendingSpeakerHint = undefined;
            bridge.setModelSpeaking(false);
            bridge.setCallSessionActive(false);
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
              // A bare 'error' is only the teardown reason; keep the specific message already shown.
              if (detail !== 'error') showCallError(detail);
              else if (!callErrorShown) showCallError('The voice call ended unexpectedly.');
            }
            if (!memoryIngested && sessionTurns.length >= 2) {
              memoryIngested = true;
              void bridge.ingestSessionMemory({
                ...(sessionIdForMemory ? { sessionId: sessionIdForMemory } : {}),
                turns: sessionTurns.slice(),
              });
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
          const trimmed = text.trim();
          if (trimmed !== '') {
            if (source === 'user') {
              bridge.reportUserTranscript(trimmed);
            }
            sessionTurns.push({ source, text: trimmed, at: Date.now() });
            bridge?.appendVoiceTurn(source, trimmed);
          }
          addLog(`${source === 'user' ? 'You' : 'Granola'}: ${text}`, { private: true });
        },
        onActivity: () => watchdog?.noteActivity(),
        onToolStart: () => watchdog?.beginBusy(),
        onToolEnd: () => watchdog?.endBusy(),
        onLog: (msg) => addLog(msg),
      },
    });

    session = next;
    startingSession = false;

    try {
      await next.start(buffer.stream);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showCallError(message);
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
    setSettingsTab('general');
    setView('settings');
  });

  dom.tabGeneral.addEventListener('click', () => setSettingsTab('general'));
  dom.tabConnections.addEventListener('click', () => setSettingsTab('connections'));

  dom.toggleWakeSettings.addEventListener('change', async () => {
    settings = await bridge.updateSettings({ wakeWordEnabled: dom.toggleWakeSettings.checked });
    if (session === undefined) {
      phase = settings.wakeWordEnabled && wakeState.status === 'ready' ? 'listening' : 'idle';
    }
    updateWakeUi();
    updateStageUi();
    void syncWakeWordStreaming();
  });

  dom.btnMcpAdd.addEventListener('click', () => openMcpForm());
  dom.btnMcpCancel.addEventListener('click', () => closeMcpForm());

  dom.segMcpTransport.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>('.seg-btn');
    const val = target?.dataset.value;
    if (val === 'http' || val === 'stdio') {
      setMcpFormTransport(val);
    }
  });

  dom.mcpForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    dom.mcpFormError.classList.add('hidden');
    dom.btnMcpSave.disabled = true;
    dom.btnMcpSave.textContent = 'Connecting…';

    try {
      const name = dom.mcpInputName.value.trim();
      const rawToken = dom.mcpInputToken.value.trim();
      const authMode = dom.mcpSelectAuthMode.value as McpAuthMode;
      const clientId = dom.mcpInputOauthClientId.value.trim();
      const clientSecret = dom.mcpInputOauthClientSecret.value.trim();
      const scopes = dom.mcpInputOauthScopes.value.trim();
      const parsedPort = Number.parseInt(dom.mcpInputOauthPort.value.trim(), 10);
      const envMap = parseEnvInput(dom.mcpInputEnv.value);

      const res = await bridge.saveMcpServer(
        mcpFormTransport !== 'stdio'
          ? {
              ...(editingMcpId !== undefined ? { id: editingMcpId } : {}),
              name,
              transport: mcpFormTransport,
              url: dom.mcpInputUrl.value.trim(),
              authMode,
              ...(authMode === 'token' && dom.mcpInputHeader.value.trim() !== ''
                ? { authHeaderName: dom.mcpInputHeader.value.trim() }
                : {}),
              ...(authMode === 'token' && rawToken !== '' ? { authToken: rawToken } : {}),
              ...((authMode === 'auto' || authMode === 'oauth') && clientId !== ''
                ? { oauthClientId: clientId }
                : {}),
              ...((authMode === 'auto' || authMode === 'oauth') && clientSecret !== ''
                ? { oauthClientSecret: clientSecret }
                : {}),
              ...((authMode === 'auto' || authMode === 'oauth') && scopes !== ''
                ? { oauthScopes: scopes }
                : {}),
              ...((authMode === 'auto' || authMode === 'oauth') && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
                ? { oauthCallbackPort: parsedPort }
                : {}),
            }
          : {
              ...(editingMcpId !== undefined ? { id: editingMcpId } : {}),
              name,
              transport: 'stdio',
              command: dom.mcpInputCommand.value.trim(),
              args: parseArgsInput(dom.mcpInputArgs.value),
              ...(dom.mcpInputCwd.value.trim() !== '' ? { cwd: dom.mcpInputCwd.value.trim() } : {}),
              ...(envMap !== undefined ? { env: envMap } : {}),
            },
      );

      if (!res.ok) {
        dom.mcpFormError.textContent = res.error ?? 'Could not save MCP server.';
        dom.mcpFormError.classList.remove('hidden');
        return;
      }

      mcpServers = res.servers;
      if (res.status !== undefined) {
        expandedMcpIds.add(res.status.config.id);
      }
      closeMcpForm();
      renderMcpServers();
      addLog(
        res.status?.state === 'connected'
          ? `Connected MCP server "${res.status.config.name}" (${res.status.tools.length} tools).`
          : `Saved MCP server "${name}".`,
      );
    } finally {
      dom.btnMcpSave.disabled = false;
      dom.btnMcpSave.textContent = 'Save & Connect';
    }
  });

  dom.btnToggleSidecar.addEventListener('click', () => {
    const expanded = dom.btnToggleSidecar.getAttribute('aria-expanded') === 'true';
    dom.btnToggleSidecar.setAttribute('aria-expanded', String(!expanded));
    dom.sidecarDrawer.classList.toggle('hidden', expanded);
  });

  dom.btnTestSidecar.addEventListener('click', async () => {
    const nextUrl = dom.inputBackendUrl.value.trim() || settings.backendUrl;
    dom.btnTestSidecar.disabled = true;
    dom.btnTestSidecar.textContent = '…';
    dom.sidecarFeedback.classList.remove('hidden');
    dom.sidecarFeedback.textContent = 'Checking…';
    try {
      settings = await bridge.updateSettings({ backendUrl: nextUrl });
      const health = await bridge.checkBackendHealth(nextUrl);
      if (health.reachable) {
        dom.sidecarStatusPill.className = 'pill pill-green';
        dom.sidecarStatusPill.textContent = 'Online';
        dom.sidecarFeedback.textContent = `Connected${health.model ? ` · ${health.model}` : ''}`;
      } else {
        dom.sidecarStatusPill.className = 'pill pill-neutral';
        dom.sidecarStatusPill.textContent = 'Offline';
        dom.sidecarFeedback.textContent = health.error ?? 'Not reachable';
      }
    } finally {
      dom.btnTestSidecar.disabled = false;
      dom.btnTestSidecar.textContent = 'Test';
    }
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

  bridge.onEndCall(() => {
    if (session !== undefined) {
      void stopLiveSession();
    }
  });

  bridge.onToggleMute(() => toggleMute());

  bridge.onOpenSettings((tab) => {
    dom.settingsKeyForm.classList.add('hidden');
    dom.settingsKeySummary.classList.remove('hidden');
    dom.settingsKeyError.classList.add('hidden');
    if (tab === 'connections' || tab === 'general') {
      setSettingsTab(tab);
    }
    setView(apiKey.configured ? 'settings' : 'setup');
  });

  bridge.onApiKeyChanged((nextKey) => {
    apiKey = nextKey;
    if (session === undefined) {
      phase = apiKey.configured
        ? settings.wakeWordEnabled && wakeState.status === 'ready'
          ? 'listening'
          : 'idle'
        : 'setup';
    }
    updateSettingsUi();
    updateStageUi();
    if (apiKey.configured) {
      void syncWakeWordStreaming();
    } else {
      wakeBridge?.pauseStreaming();
    }
  });

  bridge.onMcpChanged((servers) => {
    mcpServers = servers;
    renderMcpServers();
  });

  async function applyAudioOutputSink(sinkId: string | undefined): Promise<void> {
    const el = dom.remoteAudio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
    if (typeof el.setSinkId !== 'function') return;
    try {
      await el.setSinkId(sinkId || '');
    } catch {
      // Fall back to system default if the chosen Bluetooth/external device is disconnected.
      if (sinkId) {
        try {
          await el.setSinkId('');
        } catch {
          // Ignore best-effort fallback failure.
        }
      }
    }
  }

  async function syncAvailableAudioOutputs(): Promise<void> {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices
        .filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
        .map((d) => ({
          id: d.deviceId,
          label: d.label.trim() || `Audio output (${d.deviceId.slice(0, 6)})`,
        }));
      if (outputs.length === 0) return;
      const current = settings.availableOutputs ?? [];
      if (JSON.stringify(outputs) !== JSON.stringify(current)) {
        settings = await bridge.updateSettings({ availableOutputs: outputs });
      }
    } catch {
      // Best-effort enumeration.
    }
  }

  bridge.onSettingsChanged((updated) => {
    settings = updated;
    watchdog?.setTimeoutMs(settings.idleTimeoutMs);
    if (session === undefined && apiKey.configured && phase !== 'error') {
      phase = settings.wakeWordEnabled && wakeState.status === 'ready' ? 'listening' : 'idle';
    }
    void applyAudioOutputSink(settings.audioOutputId);
    updateSettingsUi();
    updateWakeUi();
    updateStageUi();
    void syncWakeWordStreaming();
  });

  bridge.onConfirmation((request) => {
    addLog(`Waiting for confirmation: ${request.summary}`, { private: true });
  });

  bridge.onTimerDone?.((timer) => {
    if (settings.soundEffects) playTimerDoneChime();
    addLog(`Timer done: ${timer.label || `${timer.durationSeconds}s`}`, { private: true });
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
    if (deviceChangeTimer !== undefined) window.clearTimeout(deviceChangeTimer);
    if (wakeMicHealthTimer !== undefined) window.clearInterval(wakeMicHealthTimer);
    unsubscribeMicEnded?.();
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
  renderMcpServers();

  if (isPreview) {
    addLog('Offline sherpa-onnx KWS ready ("Hey Eevee" / "Oye Eevee").');
    addLog('Microphone ready (WebRTC AEC enabled).');
    if (previewMode === 'setup') {
      setView('setup');
      updateStatusPill();
    } else if (previewMode === 'settings') {
      setSettingsTab('general');
      setView('settings');
      updateStatusPill();
    } else if (previewMode === 'connections') {
      setSettingsTab('connections');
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
  void applyAudioOutputSink(settings.audioOutputId);
  void syncAvailableAudioOutputs();
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    void syncAvailableAudioOutputs();
    if (deviceChangeTimer !== undefined) window.clearTimeout(deviceChangeTimer);
    deviceChangeTimer = window.setTimeout(() => {
      deviceChangeTimer = undefined;
      void recoverWakeMicrophone('devicechange');
    }, 500);
  });

  if (apiKey.configured) {
    void syncWakeWordStreaming();
  }
}

void boot();
