import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  openOAuthUrl,
  type AccountSettings,
  type AntigravityStatus,
  type BoatStatus,
  type ChatGptStatus,
  type ClaudeStatus,
  type CodexStatus,
  type Computer,
  type DeviceSettings,
  type OnePasswordStatus,
  type ProactiveSettings,
  type ProactiveStatus,
  type SecretItem,
  type SessionUser,
} from '../api.js';
import { AddTvDialog } from '../components/AddTvDialog.js';
import { ConnectionsSection } from '../components/ConnectionsSection.js';
import {
  THEME_CHANGED_EVENT,
  applyThemeToDocument,
  getStoredTheme,
  type ThemeMode as AppThemeMode,
} from '../theme.js';
import { IMessageRow } from '../components/IMessageSection.js';
import { MemorySection } from '../components/MemorySection.js';
import { VaultSection } from '../components/VaultSection.js';
import { DormantOrb, EeveeOrb } from '../components/Orb.js';
import { notify } from '../components/Toast.js';
import { pairLocalTv, probeLocalBridge, syncLocalTvConfig } from '../local-tv.js';
import {
  Button,
  IconBadge,
  InlineSelect,
  Menu,
  RowDivider,
  ServiceFavicon,
  SettingsCard,
  SettingsDialog,
  SettingsSection,
  StatusDot,
  TextInput,
  ThemeSelect,
  ToggleSwitch,
  UserAvatar,
  type ThemeMode,
} from '../components/SettingsKit.js';
import {
  AppleIcon,
  BoatAppIcon,
  BrainIcon,
  CheckIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  GeminiIcon,
  GoogleIcon,
  MacbookIcon,
  OnePasswordIcon,
  PencilIcon,
  PlugIcon,
  SlidersIcon,
  TrashIcon,
  TvIcon,
  VaultIcon,
  WindowsIcon,
} from '../icons.js';

export type SettingsTab = 'general' | 'connections' | 'memory' | 'vault';

function getInitialTab(): SettingsTab {
  const params = new URLSearchParams(window.location.search);
  const explicit = params.get('tab');
  if (
    explicit === 'general' ||
    explicit === 'connections' ||
    explicit === 'memory' ||
    explicit === 'vault'
  ) {
    return explicit;
  }
  if (
    params.has('mcp_connected') ||
    params.has('mcp_error') ||
    params.has('onepassword_connected') ||
    params.has('onepassword_error')
  ) {
    return 'connections';
  }
  return 'general';
}

const SETTINGS_TABS: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
  { id: 'general', label: 'General', icon: <SlidersIcon /> },
  { id: 'connections', label: 'Connections', icon: <PlugIcon /> },
  { id: 'memory', label: 'Memory', icon: <BrainIcon /> },
  { id: 'vault', label: 'Vault', icon: <VaultIcon /> },
];

const DEFAULT_PROACTIVE_UI_SETTINGS: ProactiveSettings = {
  enabled: true,
  maxDailyAlerts: 3,
  quietHoursStart: 22,
  quietHoursEnd: 7,
  pollIntervalMinutes: 15,
  disabledConnectionIds: [],
};

const DEFAULT_ACCOUNT_SETTINGS: AccountSettings = {
  model: 'gemini-live-duplex-1',
  voice: 'Fola',
  thinkingLevel: 'low',
  idleTimeoutMs: 25_000,
  chatEngine: 'auto',
  taskEngine: 'auto',
  proactive: DEFAULT_PROACTIVE_UI_SETTINGS,
};

const CHAT_ENGINE_OPTIONS: Array<{ value: NonNullable<AccountSettings['chatEngine']>; label: string }> = [
  { value: 'auto', label: 'Auto (prefer OpenAI / ChatGPT)' },
  { value: 'chatgpt', label: 'OpenAI (ChatGPT sub or API key)' },
  { value: 'gemini', label: 'Gemini API' },
];

const TASK_ENGINE_OPTIONS: Array<{ value: NonNullable<AccountSettings['taskEngine']>; label: string }> = [
  { value: 'auto', label: 'Auto (prefer connected sub)' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'OpenAI Codex' },
  { value: 'agy', label: 'Google Antigravity' },
];

const PROACTIVE_INTERVAL_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '5', label: '5 minutes' },
  { value: '15', label: '15 minutes' },
  { value: '30', label: '30 minutes' },
  { value: '60', label: '1 hour' },
];

const PROACTIVE_DAILY_LIMIT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '1', label: '1 per day' },
  { value: '3', label: '3 per day' },
  { value: '5', label: '5 per day' },
  { value: '10', label: '10 per day' },
];

const PROACTIVE_QUIET_HOURS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '22-7', label: '10 PM – 7 AM' },
  { value: '23-7', label: '11 PM – 7 AM' },
  { value: '21-8', label: '9 PM – 8 AM' },
  { value: '-1--1', label: 'Off' },
];

const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  wakeWordEnabled: true,
  wakeSensitivity: 0.55,
  soundEffects: true,
};

const MODEL_OPTIONS: Array<{ value: AccountSettings['model']; label: string }> = [
  { value: 'gemini-live-duplex-1', label: 'Gemini Live Duplex 1' },
  { value: 'gemini-live-1', label: 'Gemini Live 1 (Turn-based)' },
  { value: 'gpt-live-1.2', label: 'GPT-Live 1.2 (OpenAI Duplex)' },
  { value: 'gpt-live-1', label: 'GPT-Live 1 (OpenAI Duplex)' },
  { value: 'gpt-realtime', label: 'GPT-Realtime (OpenAI)' },
];

const GEMINI_VOICE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'Fola', label: 'Fola (Default)' },
  { value: 'Aoede', label: 'Aoede' },
  { value: 'Charon', label: 'Charon' },
  { value: 'Cleo', label: 'Cleo' },
  { value: 'Fenrir', label: 'Fenrir' },
  { value: 'Kore', label: 'Kore' },
  { value: 'Puck', label: 'Puck' },
];

const OPENAI_VOICE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'marin', label: 'Marin (Default)' },
  { value: 'cedar', label: 'Cedar' },
  { value: 'coral', label: 'Coral' },
  { value: 'sage', label: 'Sage' },
  { value: 'alloy', label: 'Alloy' },
  { value: 'ash', label: 'Ash' },
  { value: 'ballad', label: 'Ballad' },
  { value: 'echo', label: 'Echo' },
  { value: 'shimmer', label: 'Shimmer' },
  { value: 'verse', label: 'Verse' },
];

const THINKING_OPTIONS: Array<{ value: AccountSettings['thinkingLevel']; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

const IDLE_TIMEOUT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '15000', label: '15 seconds' },
  { value: '25000', label: '25 seconds' },
  { value: '45000', label: '45 seconds' },
  { value: '60000', label: '60 seconds' },
];

const SENSITIVITY_OPTIONS: Array<{ value: '0.35' | '0.55' | '0.75'; label: string }> = [
  { value: '0.35', label: 'Strict' },
  { value: '0.55', label: 'Balanced' },
  { value: '0.75', label: 'Sensitive' },
];

function sensitivityPreset(val: number): '0.35' | '0.55' | '0.75' {
  if (val <= 0.45) return '0.35';
  if (val >= 0.65) return '0.75';
  return '0.55';
}

function getInitialTheme(): ThemeMode {
  return getStoredTheme() as ThemeMode;
}

function deviceProvider(platform?: string) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('webos') || p === 'tv' || p.startsWith('tv:')) {
    return { icon: <TvIcon />, label: 'LG webOS TV' };
  }
  if (p.includes('darwin') || p.includes('mac')) {
    const arch = p.includes('arm64') ? 'Apple Silicon' : p.includes('x64') ? 'Intel' : '';
    return { icon: <AppleIcon />, label: arch ? `macOS · ${arch}` : 'macOS' };
  }
  if (p.includes('win')) {
    return { icon: <WindowsIcon />, label: 'Windows' };
  }
  if (p.includes('linux')) {
    return { icon: <MacbookIcon />, label: 'Linux' };
  }
  return { icon: <MacbookIcon />, label: platform || 'Desktop' };
}

function formatLastSeen(ts?: number) {
  if (!ts) return 'Offline';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Active now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const AVATAR_SIZE_PX = 256;
const MAX_AVATAR_FILE_BYTES = 10 * 1024 * 1024;

function resizeAvatarFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('Choose an image file (PNG, JPEG, or WebP).'));
      return;
    }
    if (file.size > MAX_AVATAR_FILE_BYTES) {
      reject(new Error('Choose an image smaller than 10 MB.'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = AVATAR_SIZE_PX;
        canvas.height = AVATAR_SIZE_PX;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Could not process image.'));
          return;
        }
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_SIZE_PX, AVATAR_SIZE_PX);

        let dataUrl = canvas.toDataURL('image/webp', 0.86);
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.86);
        }
        resolve(dataUrl);
      } catch {
        reject(new Error('Could not process image.'));
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read that image file.'));
    };
    img.src = url;
  });
}

export function SettingsPage({
  user,
  onUserUpdated,
  onSignedOut,
  embeddedSection,
}: {
  user: SessionUser;
  onUserUpdated: (user: SessionUser) => void;
  onSignedOut: () => void;
  /** When set, renders inside the unified EeveeShell canvas without the standalone pill-tab header. */
  embeddedSection?: SettingsTab;
}) {
  const isEmbedded = embeddedSection !== undefined;
  const trimmedUserName = user.name?.trim() ?? '';
  const hasCustomName =
    trimmedUserName.length > 0 &&
    trimmedUserName.toLowerCase() !== user.email.trim().toLowerCase();
  const accountName = hasCustomName ? trimmedUserName : '';

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => embeddedSection ?? getInitialTab());

  useEffect(() => {
    const onThemeChanged = (event: Event) => {
      const next = (event as CustomEvent<AppThemeMode>).detail;
      if (next === 'system' || next === 'light' || next === 'dark') {
        setTheme(next);
      }
    };
    window.addEventListener(THEME_CHANGED_EVENT, onThemeChanged);
    return () => window.removeEventListener(THEME_CHANGED_EVENT, onThemeChanged);
  }, []);

  useEffect(() => {
    if (embeddedSection !== undefined) {
      setActiveTab(embeddedSection);
    }
  }, [embeddedSection]);

  // Account photo edit dialog state
  const [avatarDialogOpen, setAvatarDialogOpen] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState<string | null>(null);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const [avatarDragging, setAvatarDragging] = useState(false);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);

  // Account profile edit dialog state
  const [profileDialogOpen, setProfileDialogOpen] = useState(false);
  const [profileName, setProfileName] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileError, setProfileError] = useState('');

  // Account email edit dialog state
  const [emailDialogOpen, setEmailDialogOpen] = useState(false);
  const [profileEmail, setProfileEmail] = useState('');
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailError, setEmailError] = useState('');

  function handleTabChange(next: SettingsTab) {
    setActiveTab(next);
    const url = new URL(window.location.href);
    if (next === 'general') {
      url.searchParams.delete('tab');
    } else {
      url.searchParams.set('tab', next);
    }
    window.history.replaceState(null, '', url.pathname + url.search);
    if (window.scrollY > 0) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: reduced ? 'instant' : 'smooth' });
    }
  }

  // Account-level voice & assistant settings
  const [accountSettings, setAccountSettings] = useState<AccountSettings>(DEFAULT_ACCOUNT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [proactiveStatus, setProactiveStatus] = useState<ProactiveStatus | null>(null);
  const [proactiveChecking, setProactiveChecking] = useState(false);

  // Google Antigravity state
  const [agy, setAgy] = useState<AntigravityStatus | null>(null);
  const [agyStarting, setAgyStarting] = useState(false);
  const [agyDisconnecting, setAgyDisconnecting] = useState(false);
  const [agyDialogOpen, setAgyDialogOpen] = useState(false);
  const [agyCallback, setAgyCallback] = useState('');
  const [agyFinishing, setAgyFinishing] = useState(false);
  const [agyError, setAgyError] = useState('');

  // ChatGPT (Sign in with ChatGPT) state
  const [chatgpt, setChatgpt] = useState<ChatGptStatus | null>(null);
  const [chatgptStarting, setChatgptStarting] = useState(false);
  const [chatgptDisconnecting, setChatgptDisconnecting] = useState(false);
  const [chatgptDialogOpen, setChatgptDialogOpen] = useState(false);
  const [chatgptAuthUrl, setChatgptAuthUrl] = useState('');
  const [chatgptCallback, setChatgptCallback] = useState('');
  const [chatgptFinishing, setChatgptFinishing] = useState(false);
  const [chatgptError, setChatgptError] = useState(
    () => new URLSearchParams(window.location.search).get('chatgpt_error') ?? '',
  );

  // OpenAI Codex CLI state
  const [codex, setCodex] = useState<CodexStatus | null>(null);
  const [codexStarting, setCodexStarting] = useState(false);
  const [codexDisconnecting, setCodexDisconnecting] = useState(false);
  const [codexDialogOpen, setCodexDialogOpen] = useState(false);
  const [codexPolling, setCodexPolling] = useState(false);
  const [codexAuthPaste, setCodexAuthPaste] = useState('');
  const [codexShowPaste, setCodexShowPaste] = useState(false);
  const [codexError, setCodexError] = useState('');

  // Claude Code CLI state
  const [claude, setClaude] = useState<ClaudeStatus | null>(null);
  const [claudeDialogOpen, setClaudeDialogOpen] = useState(false);
  const [claudeTokenVal, setClaudeTokenVal] = useState('');
  const [claudeBusy, setClaudeBusy] = useState(false);
  const [claudeError, setClaudeError] = useState('');

  // Boat.dev state
  const [boat, setBoat] = useState<BoatStatus | null>(null);
  const [boatBusy, setBoatBusy] = useState(false);
  const [boatError, setBoatError] = useState(
    () => new URLSearchParams(window.location.search).get('boat_error') ?? '',
  );

  // 1Password state
  const [onePassword, setOnePassword] = useState<OnePasswordStatus | null>(null);
  const [opBusy, setOpBusy] = useState(false);
  const [opDialogOpen, setOpDialogOpen] = useState(false);
  const [opTokenVal, setOpTokenVal] = useState('');
  const [opError, setOpError] = useState(
    () => new URLSearchParams(window.location.search).get('onepassword_error') ?? '',
  );

  // OpenAI API Key state
  const [hasOpenAiKey, setHasOpenAiKey] = useState(false);
  const [openAiDialogOpen, setOpenAiDialogOpen] = useState(false);
  const [openAiKeyVal, setOpenAiKeyVal] = useState('');
  const [openAiBusy, setOpenAiBusy] = useState(false);
  const [openAiError, setOpenAiError] = useState('');

  // Gemini API Key state
  const [hasGeminiKey, setHasGeminiKey] = useState(false);
  const [geminiDialogOpen, setGeminiDialogOpen] = useState(false);
  const [geminiKeyVal, setGeminiKeyVal] = useState('');
  const [geminiBusy, setGeminiBusy] = useState(false);
  const [geminiError, setGeminiError] = useState('');

  // Devices
  const [computers, setComputers] = useState<Computer[] | null>(null);
  const [computersError, setComputersError] = useState('');
  const [copiedDeviceId, setCopiedDeviceId] = useState<string | null>(null);

  // Per-device edit dialog state
  const [editingDevice, setEditingDevice] = useState<Computer | null>(null);
  const [editName, setEditName] = useState('');
  const [editWakeWord, setEditWakeWord] = useState(true);
  const [editSensitivity, setEditSensitivity] = useState<'0.35' | '0.55' | '0.75'>('0.55');
  const [editSoundEffects, setEditSoundEffects] = useState(true);
  const [editAudioOutputId, setEditAudioOutputId] = useState('');
  const [editAudioAlias, setEditAudioAlias] = useState('');
  const [editTvIp, setEditTvIp] = useState('');
  const [editTvMac, setEditTvMac] = useState('');
  const [deviceSaving, setDeviceSaving] = useState(false);
  const [deviceError, setDeviceError] = useState('');
  const handledDeviceQueryRef = useRef(false);

  // Add TV dialog state
  const [addTvOpen, setAddTvOpen] = useState(false);

  // Edit TV pairing state
  const [editTvPairing, setEditTvPairing] = useState(false);

  useEffect(() => {
    document.title = 'Eevee';
  }, []);

  const openDeviceEditor = useCallback((device: Computer) => {
    const s = device.settings ?? DEFAULT_DEVICE_SETTINGS;
    setEditingDevice(device);
    setEditName(device.name);
    setEditWakeWord(s.wakeWordEnabled);
    setEditSensitivity(sensitivityPreset(s.wakeSensitivity));
    setEditSoundEffects(s.soundEffects);
    setEditAudioOutputId(s.audioOutputId ?? '');
    setEditAudioAlias(s.audioAlias ?? '');
    setEditTvIp(s.tvIp ?? '');
    setEditTvMac(s.tvMac ?? '');
    setEditTvPairing(false);
    setDeviceError('');
  }, []);

  const loadAccountSettings = useCallback(async () => {
    try {
      const { settings } = await api<{ settings: AccountSettings }>('/v1/settings');
      setAccountSettings(settings);
    } catch {
      // Keep defaults on transient load error.
    } finally {
      setSettingsLoaded(true);
    }
  }, []);

  const loadAgy = useCallback(async () => {
    try {
      const st = await api<AntigravityStatus>('/v1/antigravity/status');
      setAgy(st);
      if (st.error) {
        setAgyError(st.error);
        notify.error('Google Antigravity error', { description: st.error, id: 'agy-error' });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load status';
      setAgyError(msg);
      notify.error('Google Antigravity error', { description: msg, id: 'agy-error' });
    }
  }, []);

  const loadChatGpt = useCallback(async () => {
    try {
      const st = await api<ChatGptStatus>('/v1/chatgpt/status');
      setChatgpt(st);
    } catch {
      // Keep previous status on transient error
    }
  }, []);

  const loadCodex = useCallback(async () => {
    try {
      const st = await api<CodexStatus>('/v1/codex/status');
      setCodex(st);
      if (st.error) {
        setCodexError(st.error);
      }
    } catch {
      // Keep previous status on transient error
    }
  }, []);

  const loadClaude = useCallback(async () => {
    try {
      const st = await api<ClaudeStatus>('/v1/claude/status');
      setClaude(st);
    } catch {
      // Keep previous status on transient error
    }
  }, []);

  const loadBoat = useCallback(async () => {
    try {
      const st = await api<BoatStatus>('/v1/boat/status');
      setBoat(st);
      if (st.lastFailure?.reason) {
        const msg = `Last refresh warning: ${st.lastFailure.reason}`;
        setBoatError(msg);
        notify.error('Boat.dev refresh failed', { description: st.lastFailure.reason, id: 'boat-error' });
      } else if (!st.connected && st.revoked?.reason) {
        setBoatError(st.revoked.reason);
        notify.error('Boat.dev disconnected', { description: st.revoked.reason, id: 'boat-error' });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load Boat.dev status';
      setBoatError(msg);
      notify.error('Boat.dev error', { description: msg, id: 'boat-error' });
    }
  }, []);

  const loadOnePassword = useCallback(async () => {
    try {
      const st = await api<OnePasswordStatus>('/v1/onepassword/status');
      setOnePassword(st);
      if (st.lastFailure?.reason) {
        const msg = `Last refresh warning: ${st.lastFailure.reason}`;
        setOpError(msg);
        notify.error('1Password refresh failed', { description: st.lastFailure.reason, id: 'op-error' });
      } else if (!st.connected && st.revoked?.reason) {
        setOpError(st.revoked.reason);
        notify.error('1Password disconnected', { description: st.revoked.reason, id: 'op-error' });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Failed to load 1Password status';
      setOpError(msg);
      notify.error('1Password error', { description: msg, id: 'op-error' });
    }
  }, []);

  useEffect(() => {
    const boatErrParam = new URLSearchParams(window.location.search).get('boat_error');
    if (boatErrParam) {
      notify.error('Boat.dev sign-in failed', { description: boatErrParam, id: 'boat-oauth-err' });
    }
    const opErrParam = new URLSearchParams(window.location.search).get('onepassword_error');
    if (opErrParam) {
      notify.error('1Password sign-in failed', { description: opErrParam, id: 'op-oauth-err' });
    }
  }, []);

  const loadGeminiKey = useCallback(async () => {
    try {
      const { secrets } = await api<{ secrets: SecretItem[] }>('/v1/secrets');
      setHasGeminiKey(secrets.some((s) => s.name === 'GEMINI_API_KEY'));
      setHasOpenAiKey(secrets.some((s) => s.name === 'OPENAI_API_KEY'));
    } catch {
      // Ignore transient errors
    }
  }, []);

  const loadComputers = useCallback(async () => {
    try {
      const { computers: list } = await api<{ computers: Computer[] }>('/v1/computers');
      setComputers(list);
      setComputersError('');
    } catch (e) {
      setComputers([]);
      setComputersError(e instanceof Error ? e.message : 'Failed to load devices');
    }
  }, []);

  const loadProactiveStatus = useCallback(async () => {
    try {
      const st = await api<ProactiveStatus>('/v1/proactive/status');
      setProactiveStatus(st);
    } catch {
      // Ignore transient errors
    }
  }, []);

  useEffect(() => {
    void loadAccountSettings();
    void loadProactiveStatus();
    void loadAgy();
    void loadChatGpt();
    void loadCodex();
    void loadClaude();
    void loadBoat();
    void loadOnePassword();
    void loadGeminiKey();
    void loadComputers();
  }, [loadAccountSettings, loadProactiveStatus, loadAgy, loadBoat, loadOnePassword, loadGeminiKey, loadComputers]);

  // If opened via `/?device=<id>` from the desktop menu bar, open that device's edit dialog automatically.
  useEffect(() => {
    if (handledDeviceQueryRef.current || !computers) return;
    const deviceId = new URLSearchParams(window.location.search).get('device');
    if (!deviceId) return;
    const match = computers.find((c) => c.id === deviceId);
    if (match) {
      handledDeviceQueryRef.current = true;
      openDeviceEditor(match);
    }
  }, [computers, openDeviceEditor]);

  function handleThemeChange(next: ThemeMode) {
    setTheme(next);
    applyThemeToDocument(next);
  }

  async function updateAccountSetting(patch: Partial<AccountSettings>) {
    const previous = accountSettings;
    const optimistic = { ...previous, ...patch };
    setAccountSettings(optimistic);
    try {
      const { settings } = await api<{ settings: AccountSettings }>('/v1/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setAccountSettings(settings);
    } catch (e) {
      setAccountSettings(previous);
      notify.error('Could not save setting', {
        description: e instanceof Error ? e.message : 'Try again in a moment.',
      });
    }
  }

  async function handleDeviceSave(e: React.FormEvent) {
    e.preventDefault();
    if (!editingDevice) return;
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setDeviceError('Enter a device name.');
      return;
    }
    setDeviceSaving(true);
    setDeviceError('');
    try {
      const isTv = editingDevice.kind === 'tv';
      const selectedOutput = editingDevice.settings?.availableOutputs?.find(
        (o) => o.id === editAudioOutputId,
      );
      const settingsPatch: Partial<DeviceSettings> = isTv
        ? {
            tvIp: editTvIp.trim(),
            tvMac: editTvMac.trim(),
          }
        : {
            wakeWordEnabled: editWakeWord,
            wakeSensitivity: Number(editSensitivity),
            soundEffects: editSoundEffects,
            audioOutputId: editAudioOutputId,
            audioOutputLabel: editAudioOutputId
              ? selectedOutput?.label ?? editingDevice.settings?.audioOutputLabel ?? ''
              : '',
            audioAlias: editAudioAlias.trim(),
          };
      const { computer } = await api<{ computer: Computer }>(
        `/v1/computers/${encodeURIComponent(editingDevice.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            name: trimmedName,
            settings: settingsPatch,
          }),
        },
      );
      setComputers((prev) =>
        prev ? prev.map((c) => (c.id === computer.id ? computer : c)) : prev,
      );
      if (isTv && editTvIp.trim()) {
        const preferredPorts = (computers ?? [])
          .map((c) => c.settings?.localBridgePort)
          .filter((p): p is number => typeof p === 'number' && Number.isInteger(p));
        void syncLocalTvConfig(preferredPorts, {
          name: trimmedName,
          ip: editTvIp.trim(),
          ...(editTvMac.trim() ? { mac: editTvMac.trim() } : {}),
        });
      }
      setEditingDevice(null);
      notify.success('Device settings saved', {
        description: `${computer.name} will sync automatically.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not update device';
      setDeviceError(msg);
      notify.error('Could not update device', { description: msg });
    } finally {
      setDeviceSaving(false);
    }
  }

  async function handlePairEditingTv() {
    if (!editingDevice || editingDevice.kind !== 'tv') return;
    const ip = editTvIp.trim();
    if (!ip) {
      setDeviceError('Enter the TV IP address first.');
      return;
    }
    setEditTvPairing(true);
    setDeviceError('');
    try {
      const preferredPorts = (computers ?? [])
        .map((c) => c.settings?.localBridgePort)
        .filter((p): p is number => typeof p === 'number' && Number.isInteger(p));
      const port = await probeLocalBridge(preferredPorts);
      if (port === null) {
        setDeviceError(
          'Open Eevee Desktop on this computer and allow local network access to pair this TV.',
        );
        return;
      }
      const paired = await pairLocalTv(port, {
        ip,
        name: editName.trim() || editingDevice.name,
        mac: editTvMac.trim() || undefined,
        udn: editingDevice.settings?.tvUdn,
      });
      if (paired.mac && !editTvMac.trim()) {
        setEditTvMac(paired.mac);
      }
      notify.success('TV paired', {
        description: `${paired.name} (${paired.ip}) is ready to control.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not pair TV';
      setDeviceError(msg);
      notify.error('Could not pair TV', { description: msg });
    } finally {
      setEditTvPairing(false);
    }
  }

  async function handleRemoveDevice(device: Computer) {
    setDeviceSaving(true);
    setDeviceError('');
    try {
      await api(`/v1/computers/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
      setComputers((prev) => (prev ? prev.filter((c) => c.id !== device.id) : prev));
      if (editingDevice?.id === device.id) {
        setEditingDevice(null);
      }
      notify.success('Device removed', {
        description: device.name,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove device';
      setDeviceError(msg);
      notify.error('Could not remove device', { description: msg });
    } finally {
      setDeviceSaving(false);
    }
  }

  async function handleAgyStart() {
    setAgyStarting(true);
    setAgyError('');
    try {
      await api('/v1/antigravity/sign-in', { method: 'POST', body: '{}' });
      await loadAgy();
      setAgyCallback('');
      setAgyDialogOpen(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start sign-in';
      setAgyError(msg);
      notify.error('Could not start sign-in', { description: msg });
    } finally {
      setAgyStarting(false);
    }
  }

  async function handleAgyFinish(e: React.FormEvent) {
    e.preventDefault();
    setAgyFinishing(true);
    setAgyError('');
    try {
      await api('/v1/antigravity/sign-in/finish', {
        method: 'POST',
        body: JSON.stringify({ url: agyCallback.trim() }),
      });
      setAgyCallback('');
      setAgyDialogOpen(false);
      await loadAgy();
      notify.success('Google Antigravity connected', {
        description: 'Your Google AI subscription is ready to use.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not complete sign-in';
      setAgyError(msg);
      notify.error('Sign-in failed', { description: msg });
    } finally {
      setAgyFinishing(false);
    }
  }

  async function handleAgyDisconnect() {
    setAgyDisconnecting(true);
    setAgyError('');
    try {
      await api('/v1/antigravity', { method: 'DELETE' });
      await loadAgy();
      notify.success('Google Antigravity disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect';
      setAgyError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setAgyDisconnecting(false);
    }
  }

  async function handleChatGptStart() {
    setChatgptStarting(true);
    setChatgptError('');
    try {
      const started = await api<{ url: string; mode: 'paste' | 'redirect' }>('/v1/chatgpt/sign-in', {
        method: 'POST',
        body: '{}',
      });
      if (started.mode === 'redirect') {
        openOAuthUrl(started.url);
        return;
      }
      setChatgptAuthUrl(started.url);
      setChatgptCallback('');
      setChatgptDialogOpen(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start ChatGPT sign-in';
      setChatgptError(msg);
      notify.error('Could not start ChatGPT sign-in', { description: msg });
    } finally {
      setChatgptStarting(false);
    }
  }

  async function handleChatGptFinish(e: React.FormEvent) {
    e.preventDefault();
    setChatgptFinishing(true);
    setChatgptError('');
    try {
      await api('/v1/chatgpt/sign-in/finish', {
        method: 'POST',
        body: JSON.stringify({ url: chatgptCallback.trim() }),
      });
      setChatgptCallback('');
      setChatgptDialogOpen(false);
      await loadChatGpt();
      notify.success('ChatGPT connected', {
        description: 'Chat, iMessage, and memory now run on your ChatGPT subscription.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not complete ChatGPT sign-in';
      setChatgptError(msg);
      notify.error('ChatGPT sign-in failed', { description: msg });
    } finally {
      setChatgptFinishing(false);
    }
  }

  async function handleChatGptDisconnect() {
    setChatgptDisconnecting(true);
    setChatgptError('');
    try {
      await api('/v1/chatgpt', { method: 'DELETE' });
      await loadChatGpt();
      notify.success('ChatGPT disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect ChatGPT';
      setChatgptError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setChatgptDisconnecting(false);
    }
  }

  async function handleCodexStart() {
    setCodexStarting(true);
    setCodexError('');
    setCodexShowPaste(false);
    try {
      const st = await api<CodexStatus>('/v1/codex/sign-in', { method: 'POST', body: '{}' });
      setCodex(st);
      setCodexDialogOpen(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not start Codex sign-in';
      setCodexError(msg);
      setCodexDialogOpen(true);
      setCodexShowPaste(true);
      notify.error('Could not start Codex device sign-in', { description: msg });
    } finally {
      setCodexStarting(false);
    }
  }

  async function handleCodexPoll() {
    setCodexPolling(true);
    setCodexError('');
    try {
      const st = await api<CodexStatus>('/v1/codex/sign-in/poll', { method: 'POST', body: '{}' });
      setCodex(st);
      if (st.connected) {
        setCodexDialogOpen(false);
        notify.success('OpenAI Codex connected', {
          description: 'Background tasks now run on Codex with your ChatGPT subscription.',
        });
      } else if (st.error) {
        setCodexError(st.error);
      } else {
        setCodexError('Waiting for approval in your browser. Click Check again once approved.');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not verify Codex sign-in';
      setCodexError(msg);
    } finally {
      setCodexPolling(false);
    }
  }

  async function handleCodexImport(e: React.FormEvent) {
    e.preventDefault();
    setCodexPolling(true);
    setCodexError('');
    try {
      const st = await api<CodexStatus>('/v1/codex/import', {
        method: 'POST',
        body: JSON.stringify({ authJson: codexAuthPaste.trim() }),
      });
      setCodex(st);
      setCodexAuthPaste('');
      setCodexDialogOpen(false);
      notify.success('OpenAI Codex connected', {
        description: 'Imported ~/.codex/auth.json for background tasks.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid Codex auth.json';
      setCodexError(msg);
    } finally {
      setCodexPolling(false);
    }
  }

  async function handleCodexDisconnect() {
    setCodexDisconnecting(true);
    setCodexError('');
    try {
      await api('/v1/codex', { method: 'DELETE' });
      await loadCodex();
      notify.success('OpenAI Codex disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect Codex';
      setCodexError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setCodexDisconnecting(false);
    }
  }

  async function handleClaudeConnect(e: React.FormEvent) {
    e.preventDefault();
    setClaudeBusy(true);
    setClaudeError('');
    try {
      const st = await api<ClaudeStatus>('/v1/claude/connect', {
        method: 'POST',
        body: JSON.stringify({ token: claudeTokenVal.trim() }),
      });
      setClaude(st);
      setClaudeTokenVal('');
      setClaudeDialogOpen(false);
      notify.success('Claude Code connected', {
        description: 'Background tasks can now run on Claude Code using your subscription.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not connect Claude Code';
      setClaudeError(msg);
    } finally {
      setClaudeBusy(false);
    }
  }

  async function handleClaudeDisconnect() {
    setClaudeBusy(true);
    setClaudeError('');
    try {
      await api('/v1/claude', { method: 'DELETE' });
      await loadClaude();
      notify.success('Claude Code disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect Claude Code';
      setClaudeError(msg);
      notify.error('Could not disconnect', { description: msg });
    } finally {
      setClaudeBusy(false);
    }
  }

  async function handleBoatConnect() {
    setBoatBusy(true);
    setBoatError('');
    try {
      const { url } = await api<{ url: string }>('/v1/boat/connect', {
        method: 'POST',
        body: JSON.stringify({ returnTo: '/' }),
      });
      openOAuthUrl(url);
      setBoatBusy(false);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not connect Boat.dev';
      setBoatError(msg);
      notify.error('Boat.dev connection failed', { description: msg });
      setBoatBusy(false);
    }
  }

  async function handleBoatDisconnect() {
    setBoatBusy(true);
    setBoatError('');
    try {
      await api('/v1/boat', { method: 'DELETE' });
      await loadBoat();
      notify.success('Boat.dev disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect Boat.dev';
      setBoatError(msg);
      notify.error('Could not disconnect Boat.dev', { description: msg });
    } finally {
      setBoatBusy(false);
    }
  }

  async function handleOnePasswordOAuthConnect() {
    setOpBusy(true);
    setOpError('');
    try {
      const { url } = await api<{ url: string }>('/v1/onepassword/connect', {
        method: 'POST',
        body: JSON.stringify({ returnTo: '/?tab=connections' }),
      });
      openOAuthUrl(url);
      setOpBusy(false);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not connect 1Password';
      setOpError(msg);
      notify.error('1Password connection failed', { description: msg });
      setOpBusy(false);
    }
  }

  async function handleOnePasswordTokenSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = opTokenVal.trim();
    if (!trimmed) return;
    setOpBusy(true);
    setOpError('');
    try {
      const res = await api<{ ok: boolean; status: OnePasswordStatus }>(
        '/v1/onepassword/service-account',
        {
          method: 'PUT',
          body: JSON.stringify({ token: trimmed }),
        },
      );
      setOnePassword(res.status);
      setOpTokenVal('');
      setOpDialogOpen(false);
      notify.success('1Password connected', {
        description: 'Tasks can now sign in using your scoped 1Password vault.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save 1Password token';
      setOpError(msg);
      notify.error('Could not connect 1Password', { description: msg });
    } finally {
      setOpBusy(false);
    }
  }

  async function handleOnePasswordDisconnect() {
    setOpBusy(true);
    setOpError('');
    try {
      await api('/v1/onepassword', { method: 'DELETE' });
      await loadOnePassword();
      notify.success('1Password disconnected');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not disconnect 1Password';
      setOpError(msg);
      notify.error('Could not disconnect 1Password', { description: msg });
    } finally {
      setOpBusy(false);
    }
  }

  async function handleOpenAiSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = openAiKeyVal.trim();
    if (!trimmed) return;
    setOpenAiBusy(true);
    setOpenAiError('');
    try {
      await api('/v1/secrets', {
        method: 'PUT',
        body: JSON.stringify({ name: 'OPENAI_API_KEY', value: trimmed }),
      });
      setOpenAiKeyVal('');
      setOpenAiDialogOpen(false);
      await loadGeminiKey();
      notify.success('OpenAI API key saved', {
        description: 'Encrypted and ready for GPT-Live voice and Eevee chat.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save OpenAI API key';
      setOpenAiError(msg);
      notify.error('Could not save OpenAI API key', { description: msg });
    } finally {
      setOpenAiBusy(false);
    }
  }

  async function handleOpenAiRemove() {
    setOpenAiBusy(true);
    setOpenAiError('');
    try {
      await api('/v1/secrets/OPENAI_API_KEY', { method: 'DELETE' });
      setOpenAiKeyVal('');
      setOpenAiDialogOpen(false);
      await loadGeminiKey();
      notify.success('OpenAI API key removed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove OpenAI API key';
      setOpenAiError(msg);
      notify.error('Could not remove OpenAI API key', { description: msg });
    } finally {
      setOpenAiBusy(false);
    }
  }

  async function handleGeminiSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = geminiKeyVal.trim();
    if (!trimmed) return;
    setGeminiBusy(true);
    setGeminiError('');
    try {
      await api('/v1/secrets', {
        method: 'PUT',
        body: JSON.stringify({ name: 'GEMINI_API_KEY', value: trimmed }),
      });
      setGeminiKeyVal('');
      setGeminiDialogOpen(false);
      await loadGeminiKey();
      notify.success('Gemini API key saved', {
        description: 'Encrypted and ready for voice and fallback tasks.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not save API key';
      setGeminiError(msg);
      notify.error('Could not save API key', { description: msg });
    } finally {
      setGeminiBusy(false);
    }
  }

  async function handleGeminiRemove() {
    setGeminiBusy(true);
    setGeminiError('');
    try {
      await api('/v1/secrets/GEMINI_API_KEY', { method: 'DELETE' });
      setGeminiKeyVal('');
      setGeminiDialogOpen(false);
      await loadGeminiKey();
      notify.success('Gemini API key removed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove API key';
      setGeminiError(msg);
      notify.error('Could not remove API key', { description: msg });
    } finally {
      setGeminiBusy(false);
    }
  }

  function openProfileEditor() {
    setProfileName(accountName);
    setProfileError('');
    setProfileDialogOpen(true);
  }

  function openAvatarEditor() {
    setAvatarDraft(user.image ?? null);
    setAvatarError('');
    setAvatarDragging(false);
    setAvatarDialogOpen(true);
  }

  async function handleAvatarFile(file: File | null | undefined) {
    if (!file) return;
    setAvatarError('');
    try {
      const processed = await resizeAvatarFile(file);
      setAvatarDraft(processed);
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : 'Could not load image.');
    }
  }

  async function handleAvatarSave(e: React.FormEvent) {
    e.preventDefault();
    setAvatarSaving(true);
    setAvatarError('');
    try {
      const { user: updated } = await api<{ user: SessionUser }>('/v1/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ image: avatarDraft }),
      });
      onUserUpdated(updated);
      setAvatarDialogOpen(false);
      notify.success(avatarDraft ? 'Photo updated' : 'Photo removed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not update photo';
      setAvatarError(msg);
      notify.error('Could not update photo', { description: msg });
    } finally {
      setAvatarSaving(false);
    }
  }

  async function handleAvatarRemove() {
    if (!user.image) {
      setAvatarDraft(null);
      setAvatarError('');
      return;
    }
    setAvatarSaving(true);
    setAvatarError('');
    try {
      const { user: updated } = await api<{ user: SessionUser }>('/v1/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ image: null }),
      });
      onUserUpdated(updated);
      setAvatarDraft(null);
      setAvatarDialogOpen(false);
      notify.success('Photo removed');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not remove photo';
      setAvatarError(msg);
      notify.error('Could not remove photo', { description: msg });
    } finally {
      setAvatarSaving(false);
    }
  }

  function openEmailEditor() {
    setProfileEmail(user.email);
    setEmailError('');
    setEmailDialogOpen(true);
  }

  async function handleEmailSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = profileEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setEmailError('Enter a valid email address.');
      return;
    }
    setEmailSaving(true);
    setEmailError('');
    try {
      const { user: updated } = await api<{ user: SessionUser }>('/v1/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ email: trimmed }),
      });
      onUserUpdated(updated);
      setEmailDialogOpen(false);
      notify.success('Email updated');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not update email';
      setEmailError(msg);
      notify.error('Could not update email', { description: msg });
    } finally {
      setEmailSaving(false);
    }
  }

  async function handleProfileSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = profileName.trim();
    if (!trimmed) {
      setProfileError('Enter your name.');
      return;
    }
    setProfileSaving(true);
    setProfileError('');
    try {
      const { user: updated } = await api<{ user: SessionUser }>('/v1/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ name: trimmed }),
      });
      onUserUpdated(updated);
      setProfileDialogOpen(false);
      notify.success('Name updated');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not update name';
      setProfileError(msg);
      notify.error('Could not update name', { description: msg });
    } finally {
      setProfileSaving(false);
    }
  }

  async function handleSignOut() {
    const desktopBridge = (window as unknown as { granola?: { signOutCloud?: () => Promise<void> } }).granola;
    if (desktopBridge?.signOutCloud) {
      await desktopBridge.signOutCloud();
      onSignedOut();
      return;
    }
    await fetch('/api/auth/sign-out', { method: 'POST', credentials: 'include' });
    onSignedOut();
  }

  function handleCopyDeviceId(id: string) {
    if (navigator.clipboard && id) {
      navigator.clipboard.writeText(id).catch(() => {});
    }
    setCopiedDeviceId(id);
    notify.success('Device ID copied', { description: id, id: 'copy-device-id', duration: 2500 });
    window.setTimeout(() => {
      setCopiedDeviceId((cur) => (cur === id ? null : cur));
    }, 1500);
  }

  const agyConnected = Boolean(agy?.connected);
  const agySigningIn = !agyConnected && agy?.state === 'signing_in' && Boolean(agy?.url);
  const agyTone = agyConnected ? 'connected' : agySigningIn ? 'signing_in' : 'idle';
  const agySubtitle = agyConnected
    ? `${agy?.models?.length ?? 0} models · Runs background tasks`
    : agySigningIn
      ? 'Complete Google sign-in'
      : 'Run tasks with your Google AI subscription';

  const editingProvider = editingDevice ? deviceProvider(editingDevice.platform) : null;
  const editingSubtitle = editingDevice
    ? [editingProvider?.label, formatLastSeen(editingDevice.lastSeenAt)].filter(Boolean).join(' · ')
    : '';

  return (
    <div
      className={
        isEmbedded
          ? 'flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pt-6 pb-8 sm:px-6 sm:pt-10 sm:pb-12'
          : 'min-h-dvh px-4 pb-[72px] flex justify-center'
      }
    >
      <main
        className={
          isEmbedded
            ? 'mx-auto w-full max-w-[520px] flex flex-col gap-5'
            : 'w-full max-w-[450px] flex flex-col gap-5'
        }
      >
        {!isEmbedded ? (
          /* Sticky Pill Tabs (standalone mode) */
          <div className="sticky top-0 z-20 -mx-4 px-4 pt-8 pb-3 flex justify-center">
            <div
              aria-hidden="true"
              className="sticky-tabs-backdrop pointer-events-none absolute inset-x-0 top-0 -bottom-5 -z-10"
            />
            <nav
              aria-label="Settings sections"
              className="flex flex-wrap items-center justify-center gap-1"
            >
              {SETTINGS_TABS.map((tab) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-current={selected ? 'page' : undefined}
                    onClick={() => handleTabChange(tab.id)}
                    className={`group inline-flex items-center gap-1.5 h-[30px] px-3 rounded-full border-0 text-[13px] font-normal leading-none cursor-pointer select-none transition-[background-color,color,transform] duration-150 ease-out active:scale-[0.98] ${
                      selected
                        ? 'bg-[var(--btn-bg)] text-[var(--text)]'
                        : 'bg-transparent text-[var(--muted)] hover:bg-[var(--row-hover)] hover:text-[var(--text)]'
                    }`}
                  >
                    <span
                      className={`inline-flex items-center justify-center shrink-0 transition-colors duration-150 ease-out ${
                        selected
                          ? 'text-[var(--tab-icon-active)]'
                          : 'text-[var(--tab-icon)] group-hover:text-[var(--tab-icon-active)]'
                      }`}
                    >
                      {tab.icon}
                    </span>
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>
        ) : null}

        <div className={activeTab === 'connections' ? 'flex flex-col gap-5' : 'hidden'}>
          {/* Remote MCP Connections (1Password grouped inside Productivity) */}
          <ConnectionsSection
            active={activeTab === 'connections'}
            productivityExtraConnected={Boolean(onePassword?.connected)}
            productivityExtraRow={
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <OnePasswordIcon />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        1Password
                      </span>
                      <StatusDot
                        tone={onePassword?.connected ? 'connected' : 'idle'}
                        title={onePassword?.connected ? 'Connected' : 'Not connected'}
                      />
                    </div>
                    <span
                      title={opError || undefined}
                      className={`text-[12px] truncate ${
                        opError ? 'text-[var(--err)]' : 'text-[var(--muted)]'
                      }`}
                    >
                      {opError ||
                        (onePassword?.connected
                          ? onePassword.mode === 'agentic_autofill'
                            ? '1Password for Agents · Sign in to accounts in tasks'
                            : 'Service Account · Sign in to accounts in tasks'
                          : 'Sign in to accounts in tasks')}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {onePassword?.connected ? (
                    <Button
                      variant="danger"
                      disabled={opBusy}
                      onClick={() => void handleOnePasswordDisconnect()}
                    >
                      Disconnect
                    </Button>
                  ) : (
                    <Button
                      disabled={opBusy}
                      onClick={() => {
                        setOpError('');
                        setOpTokenVal('');
                        setOpDialogOpen(true);
                      }}
                    >
                      Connect
                    </Button>
                  )}
                </div>
              </div>
            }
          />
        </div>

        <div className={activeTab === 'general' ? 'flex flex-col gap-5' : 'hidden'}>
          {/* Signed-in User Header (Sign out only) */}
          <SettingsCard>
            <div className="flex items-center justify-between gap-3 h-[60px] px-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                <EeveeOrb size="sm" />
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                    {accountName || user.email}
                  </span>
                  {accountName ? (
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {user.email}
                    </span>
                  ) : null}
                </div>
              </div>
              <Button variant="danger" onClick={() => void handleSignOut()}>
                Sign out
              </Button>
            </div>
          </SettingsCard>

          {/* Core Setup (ChatGPT, Codex, Google Antigravity, Boat.dev, Gemini API Key) */}
          <SettingsSection title="Setup">
            <SettingsCard>
              {/* Sign in with ChatGPT */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <ServiceFavicon url="https://chatgpt.com" fallback={<span className="text-[12px] font-semibold">AI</span>} />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Sign in with ChatGPT
                      </span>
                      <StatusDot
                        tone={chatgpt?.connected ? 'connected' : 'idle'}
                        title={chatgpt?.connected ? 'Connected' : 'Signed out'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {chatgpt?.connected
                        ? chatgpt.email
                          ? `${chatgpt.email} · Chat, iMessage & memory (no API key)`
                          : 'Chat, iMessage & memory on your ChatGPT subscription'
                        : 'Powers chat, iMessage & memory on your ChatGPT sub'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {chatgpt?.connected ? (
                    <Button
                      variant="danger"
                      disabled={chatgptDisconnecting}
                      onClick={() => void handleChatGptDisconnect()}
                    >
                      {chatgptDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                    </Button>
                  ) : (
                    <Button disabled={chatgptStarting} onClick={() => void handleChatGptStart()}>
                      {chatgptStarting ? 'Starting…' : 'Sign in'}
                    </Button>
                  )}
                </div>
              </div>

              <RowDivider />

              {/* OpenAI Codex CLI */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <ServiceFavicon url="https://openai.com" fallback={<span className="text-[12px] font-semibold">CX</span>} />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        OpenAI Codex
                      </span>
                      <StatusDot
                        tone={codex?.connected ? 'connected' : codex?.state === 'signing_in' ? 'signing_in' : 'idle'}
                        title={codex?.connected ? 'Connected' : codex?.state === 'signing_in' ? 'Signing in' : 'Signed out'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {codex?.connected
                        ? 'Cloud tasks run on Codex via your ChatGPT sub'
                        : codex?.state === 'signing_in' && codex.userCode
                          ? `Waiting for device code ${codex.userCode}`
                          : 'Background task engine on your ChatGPT sub'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {codex?.connected ? (
                    <Button
                      variant="danger"
                      disabled={codexDisconnecting}
                      onClick={() => void handleCodexDisconnect()}
                    >
                      {codexDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                    </Button>
                  ) : codex?.state === 'signing_in' ? (
                    <Button variant="primary" onClick={() => setCodexDialogOpen(true)}>
                      Continue
                    </Button>
                  ) : (
                    <Button disabled={codexStarting} onClick={() => void handleCodexStart()}>
                      {codexStarting ? 'Starting…' : 'Sign in'}
                    </Button>
                  )}
                </div>
              </div>

              <RowDivider />

              {/* Claude Code CLI */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <ServiceFavicon url="https://claude.ai" fallback={<span className="text-[12px] font-semibold">CL</span>} />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Claude Code
                      </span>
                      <StatusDot
                        tone={claude?.connected ? 'connected' : 'idle'}
                        title={claude?.connected ? 'Connected' : 'Not connected'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {claude?.connected
                        ? 'Cloud tasks run on Claude Code via your Claude sub'
                        : 'Background task engine on your Claude Pro/Max sub'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {claude?.connected ? (
                    <Button
                      variant="danger"
                      disabled={claudeBusy}
                      onClick={() => void handleClaudeDisconnect()}
                    >
                      {claudeBusy ? 'Disconnecting…' : 'Disconnect'}
                    </Button>
                  ) : (
                    <Button
                      onClick={() => {
                        setClaudeError('');
                        setClaudeTokenVal('');
                        setClaudeDialogOpen(true);
                      }}
                    >
                      Connect
                    </Button>
                  )}
                </div>
              </div>

              <RowDivider />

              {/* Google Antigravity */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <GoogleIcon />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Google Antigravity
                      </span>
                      <StatusDot
                        tone={agyTone}
                        title={agyConnected ? 'Connected' : agySigningIn ? 'Signing in' : 'Signed out'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">{agySubtitle}</span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {agyConnected ? (
                    <Button
                      variant="danger"
                      disabled={agyDisconnecting}
                      onClick={() => void handleAgyDisconnect()}
                    >
                      {agyDisconnecting ? 'Disconnecting…' : 'Disconnect'}
                    </Button>
                  ) : agySigningIn ? (
                    <Button variant="primary" onClick={() => setAgyDialogOpen(true)}>
                      Continue
                    </Button>
                  ) : (
                    <Button disabled={agyStarting} onClick={() => void handleAgyStart()}>
                      {agyStarting ? 'Starting…' : 'Sign in'}
                    </Button>
                  )}
                </div>
              </div>

              <RowDivider />

              {/* Boat.dev */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <ServiceFavicon url="https://boat.dev" fallback={<BoatAppIcon />} />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Boat.dev
                      </span>
                      <StatusDot
                        tone={boat?.connected ? 'connected' : 'idle'}
                        title={
                          boat?.connected
                            ? 'Connected'
                            : boat?.oauthConfigured === false
                              ? 'Setup required'
                              : 'Not connected'
                        }
                      />
                    </div>
                    <span
                      title={boatError || undefined}
                      className={`text-[12px] truncate ${
                        boatError ? 'text-[var(--err)]' : 'text-[var(--muted)]'
                      }`}
                    >
                      {boatError || 'Cloud machines for agent tasks'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {boat?.connected ? (
                    <Button
                      variant="danger"
                      disabled={boatBusy}
                      onClick={() => void handleBoatDisconnect()}
                    >
                      Disconnect
                    </Button>
                  ) : (
                    <Button
                      disabled={boatBusy || boat?.oauthConfigured === false}
                      onClick={() => void handleBoatConnect()}
                    >
                      Connect
                    </Button>
                  )}
                </div>
              </div>

              <RowDivider />

              {/* OpenAI API Key */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <ServiceFavicon url="https://platform.openai.com" fallback={<span className="text-[12px] font-semibold">OA</span>} />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        OpenAI API Key
                      </span>
                      <StatusDot
                        tone={hasOpenAiKey ? 'connected' : 'idle'}
                        title={hasOpenAiKey ? 'Saved' : 'Not set'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      Powers GPT-Live voice and Eevee chat fallback
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    onClick={() => {
                      setOpenAiError('');
                      setOpenAiKeyVal('');
                      setOpenAiDialogOpen(true);
                    }}
                  >
                    Manage
                  </Button>
                </div>
              </div>

              <RowDivider />

              {/* Gemini API Key */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <GeminiIcon />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Gemini API Key
                      </span>
                      <StatusDot
                        tone={hasGeminiKey ? 'connected' : 'idle'}
                        title={hasGeminiKey ? 'Saved' : 'Not set'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      Optional · only needed for live duplex voice or Gemini chat
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    onClick={() => {
                      setGeminiError('');
                      setGeminiKeyVal('');
                      setGeminiDialogOpen(true);
                    }}
                  >
                    Manage
                  </Button>
                </div>
              </div>
            </SettingsCard>
          </SettingsSection>

          {/* Engine routing */}
          <SettingsSection title="Engines">
            <SettingsCard>
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)]">Chat &amp; memory engine</span>
                  <span className="text-[12px] text-[var(--muted)] truncate">
                    Used for web chat, iMessage, and memory consolidation
                  </span>
                </div>
                <InlineSelect
                  ariaLabel="Chat and memory engine"
                  value={accountSettings.chatEngine ?? 'auto'}
                  options={CHAT_ENGINE_OPTIONS}
                  onChange={(chatEngine) => void updateAccountSetting({ chatEngine })}
                  disabled={!settingsLoaded}
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)]">Background task engine</span>
                  <span className="text-[12px] text-[var(--muted)] truncate">
                    Runs delegated work in Boat.dev cloud sandboxes
                  </span>
                </div>
                <InlineSelect
                  ariaLabel="Background task engine"
                  value={accountSettings.taskEngine ?? 'auto'}
                  options={TASK_ENGINE_OPTIONS}
                  onChange={(taskEngine) => void updateAccountSetting({ taskEngine })}
                  disabled={!settingsLoaded}
                />
              </div>
            </SettingsCard>
          </SettingsSection>

          {/* Devices */}
        <SettingsSection
          title="Devices"
          action={
            <button
              type="button"
              onClick={() => setAddTvOpen(true)}
              className="inline-flex items-center gap-1 h-6 px-2 rounded-[6px] border-0 bg-transparent text-[12px] text-[var(--muted)] cursor-pointer select-none transition-[background-color,color] duration-150 ease-out hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
            >
              <span>+ Add TV</span>
            </button>
          }
        >
          <SettingsCard>
            {computers === null ? (
              <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--muted)]">
                Loading…
              </div>
            ) : computersError ? (
              <div className="min-h-[52px] flex items-center px-3 py-3 text-[12.5px] text-[var(--err)]">
                {computersError}
              </div>
            ) : computers.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 py-[38px] px-5 text-center">
                <DormantOrb />
                <p className="m-0 text-[13px] font-normal text-[var(--muted)]">
                  No devices signed in
                </p>
              </div>
            ) : (
              computers.map((c, idx) => {
                const isTv = c.kind === 'tv';
                const online = isTv
                  ? Boolean(c.settings?.tvIp)
                  : Date.now() - c.lastSeenAt < 60_000;
                const provider = deviceProvider(c.platform);
                const outputLabel = !isTv
                  ? c.settings?.audioAlias || c.settings?.audioOutputLabel
                  : undefined;
                const sub = isTv
                  ? [provider.label, c.settings?.tvIp || 'Unconfigured'].filter(Boolean).join(' · ')
                  : [provider.label, outputLabel, formatLastSeen(c.lastSeenAt)]
                      .filter(Boolean)
                      .join(' · ');
                const copied = copiedDeviceId === c.id;

                return (
                  <div key={c.id}>
                    {idx > 0 ? <RowDivider /> : null}
                    <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <IconBadge>{provider.icon}</IconBadge>
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <div className="flex items-center gap-[7px] min-w-0">
                            <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                              {c.name}
                            </span>
                            <StatusDot
                              tone={online ? 'online' : 'idle'}
                              title={online ? 'Online' : 'Offline'}
                            />
                          </div>
                          <span className="text-[12px] text-[var(--muted)] truncate">{sub}</span>
                        </div>
                      </div>

                      <Menu.Root>
                        <Menu.Trigger
                          aria-label={`Options for ${c.name}`}
                          className="inline-flex items-center justify-center w-7 h-7 p-0 border-0 rounded-[7px] bg-transparent text-[var(--muted)] cursor-pointer shrink-0 transition-[background-color,color] duration-150 ease-out hover:bg-[var(--btn-bg)] hover:text-[var(--text)] data-[popup-open]:bg-[var(--btn-bg)] data-[popup-open]:text-[var(--text)]"
                        >
                          <EllipsisIcon />
                        </Menu.Trigger>
                        <Menu.Portal>
                          <Menu.Positioner sideOffset={6} align="end" className="z-50">
                            <Menu.Popup className="ui-popup min-w-[176px] rounded-[10px] p-1 outline-none">
                              <Menu.Item
                                onClick={() => openDeviceEditor(c)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <span className="text-[var(--muted)]">
                                    <PencilIcon />
                                  </span>
                                  <span>Edit</span>
                                </span>
                              </Menu.Item>
                              <Menu.Item
                                onClick={() => handleCopyDeviceId(c.id)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--text)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <span className="text-[var(--muted)]">
                                    {copied ? <CheckIcon /> : <CopyIcon />}
                                  </span>
                                  <span>{copied ? 'Copied ID' : 'Copy device ID'}</span>
                                </span>
                              </Menu.Item>
                              <div className="my-1 h-px bg-[var(--row-divider)]" />
                              <Menu.Item
                                onClick={() => void handleRemoveDevice(c)}
                                className="flex items-center justify-between gap-2.5 h-7 px-2 rounded-[6px] text-[13px] text-[var(--err)] cursor-pointer select-none outline-none data-[highlighted]:bg-[var(--row-hover)]"
                              >
                                <span className="inline-flex items-center gap-2">
                                  <TrashIcon />
                                  <span>Remove device</span>
                                </span>
                              </Menu.Item>
                            </Menu.Popup>
                          </Menu.Positioner>
                        </Menu.Portal>
                      </Menu.Root>
                    </div>
                  </div>
                );
              })
            )}
          </SettingsCard>
        </SettingsSection>

          {/* Voice (All-device account settings) */}
          <SettingsSection title="Voice">
            <SettingsCard>
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Model</span>
                <InlineSelect
                  ariaLabel="Model"
                  value={accountSettings.model}
                  options={MODEL_OPTIONS}
                  disabled={!settingsLoaded}
                  onChange={(model) => {
                    const isOpenAi = model.startsWith('gpt-');
                    const voiceOptions = isOpenAi ? OPENAI_VOICE_OPTIONS : GEMINI_VOICE_OPTIONS;
                    const voiceValid = voiceOptions.some((o) => o.value === accountSettings.voice);
                    void updateAccountSetting({
                      model,
                      ...(voiceValid ? {} : { voice: isOpenAi ? 'marin' : 'Fola' }),
                    });
                  }}
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Voice</span>
                <InlineSelect
                  ariaLabel="Voice"
                  value={
                    (accountSettings.model.startsWith('gpt-') ? OPENAI_VOICE_OPTIONS : GEMINI_VOICE_OPTIONS).some(
                      (o) => o.value === accountSettings.voice,
                    )
                      ? accountSettings.voice
                      : accountSettings.model.startsWith('gpt-')
                        ? 'marin'
                        : 'Fola'
                  }
                  options={accountSettings.model.startsWith('gpt-') ? OPENAI_VOICE_OPTIONS : GEMINI_VOICE_OPTIONS}
                  disabled={!settingsLoaded}
                  onChange={(voice) => void updateAccountSetting({ voice })}
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Thinking depth</span>
                <InlineSelect
                  ariaLabel="Thinking depth"
                  value={accountSettings.thinkingLevel}
                  options={THINKING_OPTIONS}
                  disabled={!settingsLoaded}
                  onChange={(thinkingLevel) => void updateAccountSetting({ thinkingLevel })}
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Silence timeout</span>
                <InlineSelect
                  ariaLabel="Silence timeout"
                  value={String(accountSettings.idleTimeoutMs)}
                  options={IDLE_TIMEOUT_OPTIONS}
                  disabled={!settingsLoaded}
                  onChange={(val) => void updateAccountSetting({ idleTimeoutMs: Number(val) })}
                />
              </div>
            </SettingsCard>
          </SettingsSection>

          {/* Proactive Alerts (Any Connected MCP -> Web Chat) */}
          <SettingsSection title="Proactive Alerts">
            <SettingsCard>
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)]">Watch connected apps</span>
                  <span className="text-[12px] text-[var(--muted)] truncate">
                    {proactiveStatus
                      ? `${proactiveStatus.watchedSources} ${proactiveStatus.watchedSources === 1 ? 'source' : 'sources'} · ${proactiveStatus.sentToday}/${proactiveStatus.maxDailyAlerts} sent today`
                      : 'Sends short warnings in web chat when something matters'}
                  </span>
                </div>
                <ToggleSwitch
                  ariaLabel="Watch connected apps"
                  checked={(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).enabled}
                  disabled={!settingsLoaded}
                  onChange={(enabled) =>
                    void updateAccountSetting({
                      proactive: {
                        ...(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS),
                        enabled,
                      },
                    })
                  }
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Check every</span>
                <InlineSelect
                  ariaLabel="Check interval"
                  value={String((accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).pollIntervalMinutes)}
                  options={PROACTIVE_INTERVAL_OPTIONS}
                  disabled={!settingsLoaded || !(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).enabled}
                  onChange={(val) =>
                    void updateAccountSetting({
                      proactive: {
                        ...(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS),
                        pollIntervalMinutes: Number(val),
                      },
                    })
                  }
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Daily limit</span>
                <InlineSelect
                  ariaLabel="Daily alert limit"
                  value={String((accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).maxDailyAlerts)}
                  options={PROACTIVE_DAILY_LIMIT_OPTIONS}
                  disabled={!settingsLoaded || !(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).enabled}
                  onChange={(val) =>
                    void updateAccountSetting({
                      proactive: {
                        ...(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS),
                        maxDailyAlerts: Number(val),
                      },
                    })
                  }
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Quiet hours</span>
                <InlineSelect
                  ariaLabel="Quiet hours"
                  value={`${(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).quietHoursStart}-${(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).quietHoursEnd}`}
                  options={PROACTIVE_QUIET_HOURS_OPTIONS}
                  disabled={!settingsLoaded || !(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS).enabled}
                  onChange={(val) => {
                    const [s, e] = val.split('-').map((n) => Number(n));
                    void updateAccountSetting({
                      proactive: {
                        ...(accountSettings.proactive ?? DEFAULT_PROACTIVE_UI_SETTINGS),
                        quietHoursStart: Number.isFinite(s) ? s : 22,
                        quietHoursEnd: Number.isFinite(e) ? e : 7,
                      },
                    });
                  }}
                />
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[12px] text-[var(--muted)] truncate">
                  {proactiveStatus?.lastCheckAt
                    ? `Last checked ${formatLastSeen(proactiveStatus.lastCheckAt)}`
                    : 'Not checked yet'}
                </span>
                <Button
                  disabled={proactiveChecking}
                  onClick={() => {
                    setProactiveChecking(true);
                    void api<{ sent?: number; newDeltas?: number; skippedReason?: string }>('/v1/proactive/check', {
                      method: 'POST',
                      body: JSON.stringify({ force: true }),
                    })
                      .then((res) => {
                        void loadProactiveStatus();
                        if ((res.sent ?? 0) > 0) {
                          notify.success(`Sent ${res.sent} heads up to chat`);
                        } else if (res.skippedReason === 'no_sources') {
                          notify.success('Connect an app in Connections first');
                        } else {
                          notify.success('Nothing urgent right now');
                        }
                      })
                      .catch((err) => {
                        notify.error('Could not check right now', {
                          description: err instanceof Error ? err.message : 'Try again in a moment.',
                        });
                      })
                      .finally(() => setProactiveChecking(false));
                  }}
                >
                  {proactiveChecking ? 'Checking…' : 'Check now'}
                </Button>
              </div>
              {proactiveStatus?.activeWatches && proactiveStatus.activeWatches.length > 0 ? (
                <>
                  <RowDivider />
                  {proactiveStatus.activeWatches.map((w, idx) => (
                    <div key={w.id}>
                      {idx > 0 ? <RowDivider /> : null}
                      <div className="flex items-center justify-between gap-3 py-2.5 px-3">
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <span className="text-[13px] font-normal text-[var(--text)] truncate">
                            {w.title}
                          </span>
                          <span className="text-[11.5px] text-[var(--muted)] truncate">
                            {new Intl.DateTimeFormat(undefined, {
                              month: 'short',
                              day: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            }).format(new Date(w.dueAt))}
                            {w.repeatEveryHours ? ` · Every ${w.repeatEveryHours}h` : ''}
                          </span>
                        </div>
                        <Button
                          onClick={() => {
                            void api(`/v1/proactive/watches/${encodeURIComponent(w.id)}`, {
                              method: 'DELETE',
                            })
                              .then(() => {
                                void loadProactiveStatus();
                                notify.success('Check-in cancelled');
                              })
                              .catch((err) => {
                                notify.error('Could not cancel check-in', {
                                  description: err instanceof Error ? err.message : 'Try again in a moment.',
                                });
                              });
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ))}
                </>
              ) : null}
            </SettingsCard>
          </SettingsSection>

          {/* Account (Photo, Name, Email, iMessage, Theme) */}
          <SettingsSection title="Account">
            <SettingsCard>
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <div className="flex items-center justify-between gap-3 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)] shrink-0">Photo</span>
                  <UserAvatar src={user.image} name={user.name} email={user.email} size="sm" />
                </div>
                <Button aria-label="Edit profile photo" onClick={openAvatarEditor}>
                  Edit
                </Button>
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <div className="flex items-center justify-between gap-3 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)] shrink-0">Name</span>
                  <span
                    className={`text-[13px] truncate ${
                      accountName ? 'text-[var(--muted)]' : 'text-[var(--muted)] opacity-70'
                    }`}
                  >
                    {accountName || 'Not set'}
                  </span>
                </div>
                <Button aria-label="Edit account name" onClick={openProfileEditor}>
                  Edit
                </Button>
              </div>
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <div className="flex items-center justify-between gap-3 min-w-0 flex-1">
                  <span className="text-[13.5px] font-normal text-[var(--text)] shrink-0">Email</span>
                  <span className="text-[13px] text-[var(--muted)] truncate">{user.email}</span>
                </div>
                <Button aria-label="Edit account email" onClick={openEmailEditor}>
                  Edit
                </Button>
              </div>
              <RowDivider />
              <IMessageRow />
              <RowDivider />
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Theme</span>
                <ThemeSelect value={theme} onChange={handleThemeChange} />
              </div>
            </SettingsCard>
          </SettingsSection>
        </div>

        <div className={activeTab === 'memory' ? 'flex flex-col gap-5' : 'hidden'}>
          <MemorySection />
        </div>

        <div className={activeTab === 'vault' ? 'flex flex-col gap-5' : 'hidden'}>
          <VaultSection />
        </div>
      </main>

      {/* Edit Profile Photo Dialog */}
      <SettingsDialog
        open={avatarDialogOpen}
        onOpenChange={setAvatarDialogOpen}
        title="Edit photo"
        description="Choose a photo for your account avatar."
      >
        <form onSubmit={(e) => void handleAvatarSave(e)} className="flex flex-col gap-3">
          <input
            ref={avatarFileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              void handleAvatarFile(file);
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!avatarSaving) setAvatarDragging(true);
            }}
            onDragLeave={() => setAvatarDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setAvatarDragging(false);
              if (avatarSaving) return;
              const file = e.dataTransfer.files?.[0];
              void handleAvatarFile(file);
            }}
            className={`flex flex-col items-center gap-3 rounded-[10px] border border-dashed py-5 px-4 transition-colors duration-150 ${
              avatarDragging
                ? 'border-[var(--accent-ring)] bg-[var(--row-hover)]'
                : 'border-[var(--card-border)] bg-[var(--input-bg)]'
            }`}
          >
            <button
              type="button"
              disabled={avatarSaving}
              onClick={() => avatarFileInputRef.current?.click()}
              aria-label="Choose profile photo"
              className="rounded-full border-0 bg-transparent p-0 cursor-pointer transition-transform duration-150 ease-out hover:opacity-90 active:enabled:scale-[0.97] disabled:cursor-not-allowed"
            >
              <UserAvatar
                src={avatarDraft}
                name={user.name}
                email={user.email}
                size="lg"
                className="ring-1 ring-[var(--card-border)]"
              />
            </button>
            <div className="flex flex-col items-center gap-1.5">
              <Button
                type="button"
                disabled={avatarSaving}
                onClick={() => avatarFileInputRef.current?.click()}
              >
                {avatarDraft ? 'Change photo' : 'Choose photo'}
              </Button>
              <span className="text-[11.5px] text-[var(--muted)]">PNG, JPEG, or WebP · Drop or browse</span>
            </div>
          </div>

          {avatarError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {avatarError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {avatarDraft || user.image ? (
                <Button
                  type="button"
                  variant="danger"
                  disabled={avatarSaving}
                  onClick={() => void handleAvatarRemove()}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={avatarSaving} onClick={() => setAvatarDialogOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={avatarSaving || avatarDraft === (user.image ?? null)}
              >
                {avatarSaving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>

      {/* Edit Account Name Dialog */}
      <SettingsDialog
        open={profileDialogOpen}
        onOpenChange={setProfileDialogOpen}
        title="Edit name"
        description="Update the name shown on your account."
      >
        <form onSubmit={(e) => void handleProfileSave(e)} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Name</span>
            <TextInput
              value={profileName}
              onChange={(e) => {
                setProfileName(e.target.value);
                setProfileError('');
              }}
              placeholder="Your name"
              autoComplete="name"
              maxLength={80}
              autoFocus
              disabled={profileSaving}
              required
            />
          </label>

          {profileError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {profileError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={profileSaving} onClick={() => setProfileDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={profileSaving}>
              {profileSaving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      </SettingsDialog>

      {/* Edit Account Email Dialog */}
      <SettingsDialog
        open={emailDialogOpen}
        onOpenChange={setEmailDialogOpen}
        title="Edit email"
        description="Update the email address associated with your account."
      >
        <form onSubmit={(e) => void handleEmailSave(e)} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Email</span>
            <TextInput
              type="email"
              value={profileEmail}
              onChange={(e) => {
                setProfileEmail(e.target.value);
                setEmailError('');
              }}
              placeholder="you@example.com"
              autoComplete="email"
              maxLength={160}
              autoFocus
              disabled={emailSaving}
              required
            />
          </label>

          {emailError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {emailError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button disabled={emailSaving} onClick={() => setEmailDialogOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={emailSaving}>
              {emailSaving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form>
      </SettingsDialog>

      {/* Edit Device Dialog */}
      <SettingsDialog
        open={editingDevice !== null}
        onOpenChange={(open) => {
          if (!open) setEditingDevice(null);
        }}
        title={editingDevice?.name || 'Edit device'}
        description={editingSubtitle}
      >
        <form onSubmit={handleDeviceSave} className="flex flex-col gap-3.5">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-[var(--muted)] px-0.5">Name</span>
            <TextInput
              value={editName}
              onChange={(e) => {
                setEditName(e.target.value);
                setDeviceError('');
              }}
              placeholder="Device name…"
              maxLength={80}
              disabled={deviceSaving}
              required
            />
          </label>

          {editingDevice?.kind === 'tv' ? (
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] text-[var(--muted)] px-0.5">TV IP address</span>
                <TextInput
                  value={editTvIp}
                  onChange={(e) => {
                    setEditTvIp(e.target.value);
                    setDeviceError('');
                  }}
                  placeholder="192.168.1.245"
                  disabled={deviceSaving}
                  required
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] text-[var(--muted)] px-0.5">
                  MAC address (for Wake-on-LAN)
                </span>
                <TextInput
                  value={editTvMac}
                  onChange={(e) => {
                    setEditTvMac(e.target.value);
                    setDeviceError('');
                  }}
                  placeholder="34:E6:E6:0B:75:32"
                  disabled={deviceSaving || editTvPairing}
                />
              </label>
              {editTvIp.trim() ? (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-[12px] text-[var(--muted)] px-0.5">
                    {editTvPairing
                      ? 'Press Accept on your LG TV screen.'
                      : 'Re-pair or auto-fill MAC via Eevee Desktop.'}
                  </span>
                  <Button
                    disabled={deviceSaving || editTvPairing}
                    onClick={() => void handlePairEditingTv()}
                  >
                    {editTvPairing ? 'Accept on TV…' : 'Pair TV'}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <SettingsCard>
                <div className="flex items-center justify-between gap-3 h-[48px] px-3">
                  <span className="text-[13px] font-normal text-[var(--text)]">Audio output</span>
                  <InlineSelect
                    ariaLabel="Audio output"
                    value={editAudioOutputId}
                    options={[
                      { value: '', label: 'System default' },
                      ...(editingDevice?.settings?.availableOutputs ?? []).map((o) => ({
                        value: o.id,
                        label: o.label,
                      })),
                      ...(editAudioOutputId &&
                      !(editingDevice?.settings?.availableOutputs ?? []).some(
                        (o) => o.id === editAudioOutputId,
                      )
                        ? [
                            {
                              value: editAudioOutputId,
                              label: editingDevice?.settings?.audioOutputLabel || 'Saved output',
                            },
                          ]
                        : []),
                    ]}
                    disabled={deviceSaving}
                    onChange={setEditAudioOutputId}
                  />
                </div>
                <RowDivider />
                <div className="flex items-center justify-between gap-3 h-[48px] px-3">
                  <span className="text-[13px] font-normal text-[var(--text)]">
                    “Hey Eevee” wake word
                  </span>
                  <ToggleSwitch
                    ariaLabel="Hey Eevee wake word"
                    checked={editWakeWord}
                    onChange={setEditWakeWord}
                    disabled={deviceSaving}
                  />
                </div>
                <RowDivider />
                <div className="flex items-center justify-between gap-3 h-[48px] px-3">
                  <span
                    className={`text-[13px] font-normal ${
                      editWakeWord ? 'text-[var(--text)]' : 'text-[var(--muted)]'
                    }`}
                  >
                    Sensitivity
                  </span>
                  <InlineSelect
                    ariaLabel="Wake word sensitivity"
                    value={editSensitivity}
                    options={SENSITIVITY_OPTIONS}
                    disabled={deviceSaving || !editWakeWord}
                    onChange={setEditSensitivity}
                  />
                </div>
                <RowDivider />
                <div className="flex items-center justify-between gap-3 h-[48px] px-3">
                  <span className="text-[13px] font-normal text-[var(--text)]">
                    Listening & hangup chimes
                  </span>
                  <ToggleSwitch
                    ariaLabel="Listening and hangup chimes"
                    checked={editSoundEffects}
                    onChange={setEditSoundEffects}
                    disabled={deviceSaving}
                  />
                </div>
              </SettingsCard>

              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] text-[var(--muted)] px-0.5">
                  Speaker nickname (optional)
                </span>
                <TextInput
                  value={editAudioAlias}
                  onChange={(e) => setEditAudioAlias(e.target.value)}
                  placeholder="e.g. Alexa Echo, Desk speaker…"
                  maxLength={60}
                  disabled={deviceSaving}
                />
              </label>
            </>
          )}

          {deviceError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {deviceError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {editingDevice ? (
                <Button
                  variant="danger"
                  disabled={deviceSaving}
                  onClick={() => void handleRemoveDevice(editingDevice)}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={deviceSaving} onClick={() => setEditingDevice(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={deviceSaving}>
                {deviceSaving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>

      {/* Sign in with ChatGPT Dialog */}
      <SettingsDialog
        open={chatgptDialogOpen}
        onOpenChange={setChatgptDialogOpen}
        title="Sign in with ChatGPT"
        description="Open OpenAI to authorize your ChatGPT subscription, then paste the redirected callback URL below."
      >
        <form onSubmit={handleChatGptFinish} className="flex flex-col gap-3">
          {chatgptAuthUrl ? (
            <a
              href={chatgptAuthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-[7px] bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Open ChatGPT</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>
          ) : null}

          <TextInput
            value={chatgptCallback}
            onChange={(e) => {
              setChatgptCallback(e.target.value);
              setChatgptError('');
            }}
            placeholder="Paste http://127.0.0.1:1455/callback?code=… URL"
            autoFocus
            disabled={chatgptFinishing}
            required
          />

          {chatgptError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {chatgptError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button onClick={() => setChatgptDialogOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={chatgptFinishing}>
              {chatgptFinishing ? 'Connecting…' : 'Finish'}
            </Button>
          </div>
        </form>
      </SettingsDialog>

      {/* OpenAI Codex Sign-in Dialog */}
      <SettingsDialog
        open={codexDialogOpen}
        onOpenChange={setCodexDialogOpen}
        title="Sign in to OpenAI Codex"
        description={
          codex?.verificationUrl && codex?.userCode && !codexShowPaste
            ? 'Open the OpenAI device link, enter the code below, then click Check status.'
            : 'Paste your ~/.codex/auth.json from `codex login --device-auth`, or connect Boat.dev for automatic device sign-in.'
        }
      >
        {codex?.verificationUrl && codex?.userCode && !codexShowPaste ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-[7px] bg-[var(--surface-2)] border border-[var(--border)]">
              <span className="font-mono text-[15px] tracking-wider text-[var(--text)]">{codex.userCode}</span>
              <Button
                onClick={() => {
                  void navigator.clipboard.writeText(codex.userCode ?? '');
                  notify.success('Code copied');
                }}
              >
                Copy
              </Button>
            </div>

            <a
              href={codex.verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-[7px] bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Open OpenAI device login</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>

            {codexError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {codexError}
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button onClick={() => setCodexShowPaste(true)}>Paste auth.json</Button>
              <div className="flex items-center gap-2">
                <Button onClick={() => setCodexDialogOpen(false)}>Close</Button>
                <Button variant="primary" disabled={codexPolling} onClick={() => void handleCodexPoll()}>
                  {codexPolling ? 'Checking…' : 'Check status'}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCodexImport} className="flex flex-col gap-3">
            <TextInput
              value={codexAuthPaste}
              onChange={(e) => {
                setCodexAuthPaste(e.target.value);
                setCodexError('');
              }}
              placeholder='Paste ~/.codex/auth.json contents…'
              autoFocus
              disabled={codexPolling}
              required
            />

            {codexError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {codexError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button onClick={() => setCodexDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={codexPolling}>
                {codexPolling ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </form>
        )}
      </SettingsDialog>

      {/* Claude Code Connect Dialog */}
      <SettingsDialog
        open={claudeDialogOpen}
        onOpenChange={setClaudeDialogOpen}
        title="Connect Claude Code"
        description="Run `claude setup-token` in your terminal and paste the OAuth token below to run tasks on your Claude Pro/Max subscription."
      >
        <form onSubmit={handleClaudeConnect} className="flex flex-col gap-3">
          <TextInput
            value={claudeTokenVal}
            onChange={(e) => {
              setClaudeTokenVal(e.target.value);
              setClaudeError('');
            }}
            placeholder="sk-ant-oat01-…"
            autoFocus
            disabled={claudeBusy}
            required
          />

          {claudeError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {claudeError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button onClick={() => setClaudeDialogOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={claudeBusy}>
              {claudeBusy ? 'Saving…' : 'Connect'}
            </Button>
          </div>
        </form>
      </SettingsDialog>

      {/* Google Antigravity Sign-in Dialog */}
      <SettingsDialog
        open={agyDialogOpen}
        onOpenChange={setAgyDialogOpen}
        title="Sign in to Google Antigravity"
        description={
          agy?.url
            ? 'Open Google to authorize, then paste the authorization code or callback URL below.'
            : 'Unable to start Google Antigravity sign-in.'
        }
      >
        {agy?.url ? (
          <form onSubmit={handleAgyFinish} className="flex flex-col gap-3">
            <a
              href={agy.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-[7px] bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Open Google</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>

            <TextInput
              value={agyCallback}
              onChange={(e) => {
                setAgyCallback(e.target.value);
                setAgyError('');
              }}
              placeholder="Paste authorization code or callback URL…"
              autoFocus
              disabled={agyFinishing}
              required
            />

            {agyError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {agyError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button onClick={() => setAgyDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={agyFinishing}>
                {agyFinishing ? 'Finishing…' : 'Finish'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-3">
            {agyError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {agyError}
              </div>
            ) : null}
            <div className="flex items-center justify-end">
              <Button onClick={() => setAgyDialogOpen(false)}>Close</Button>
            </div>
          </div>
        )}
      </SettingsDialog>

      {/* 1Password Connection Dialog */}
      <SettingsDialog
        open={opDialogOpen}
        onOpenChange={setOpDialogOpen}
        title="Connect 1Password"
        description={
          onePassword?.oauthConfigured
            ? 'Connect with 1Password for Agents, or paste a vault-scoped Service Account token.'
            : 'Create a read-only Service Account scoped to a dedicated vault in 1Password so tasks can log in to services.'
        }
      >
        <div className="flex flex-col gap-3">
          {onePassword?.oauthConfigured ? (
            <>
              <Button
                variant="primary"
                className="w-full h-8"
                disabled={opBusy}
                onClick={() => void handleOnePasswordOAuthConnect()}
              >
                Continue with 1Password
              </Button>
              <div className="flex items-center gap-2 text-[11.5px] text-[var(--muted)]">
                <div className="h-px flex-1 bg-[var(--row-divider)]" />
                <span>or use a service account</span>
                <div className="h-px flex-1 bg-[var(--row-divider)]" />
              </div>
            </>
          ) : (
            <a
              href="https://start.1password.com/developer-tools/directory"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-[7px] bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
            >
              <span>Create Service Account in 1Password</span>
              <ExternalLinkIcon className="text-[var(--muted)]" />
            </a>
          )}

          <form onSubmit={handleOnePasswordTokenSave} className="flex flex-col gap-3">
            <TextInput
              type="password"
              value={opTokenVal}
              onChange={(e) => {
                setOpTokenVal(e.target.value);
                setOpError('');
              }}
              placeholder="Paste Service Account token (ops_…)…"
              autoComplete="off"
              autoFocus={!onePassword?.oauthConfigured}
              disabled={opBusy}
              required
            />

            {opError ? (
              <div role="alert" className="text-[12.5px] text-[var(--err)]">
                {opError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button disabled={opBusy} onClick={() => setOpDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={opBusy}>
                {opBusy ? 'Saving…' : 'Connect'}
              </Button>
            </div>
          </form>
        </div>
      </SettingsDialog>

      {/* Add LG webOS TV Dialog */}
      <AddTvDialog
        open={addTvOpen}
        onOpenChange={setAddTvOpen}
        computers={computers ?? []}
        onTvAdded={(computer) => {
          setComputers((prev) =>
            prev ? [computer, ...prev.filter((c) => c.id !== computer.id)] : [computer],
          );
        }}
      />

      {/* OpenAI API Key Dialog */}
      <SettingsDialog
        open={openAiDialogOpen}
        onOpenChange={setOpenAiDialogOpen}
        title="OpenAI API Key"
        description={
          hasOpenAiKey
            ? 'Replace or remove your saved OpenAI API key.'
            : 'Add an OpenAI API key for GPT-Live duplex voice and Eevee chat.'
        }
      >
        <form onSubmit={handleOpenAiSave} className="flex flex-col gap-3">
          <TextInput
            type="password"
            value={openAiKeyVal}
            onChange={(e) => {
              setOpenAiKeyVal(e.target.value);
              setOpenAiError('');
            }}
            placeholder="sk-…"
            autoComplete="off"
            autoFocus
            disabled={openAiBusy}
            required
          />

          {openAiError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {openAiError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {hasOpenAiKey ? (
                <Button
                  variant="danger"
                  disabled={openAiBusy}
                  onClick={() => void handleOpenAiRemove()}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={openAiBusy} onClick={() => setOpenAiDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={openAiBusy}>
                {openAiBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>

      {/* Gemini API Key Dialog */}
      <SettingsDialog
        open={geminiDialogOpen}
        onOpenChange={setGeminiDialogOpen}
        title="Gemini API Key"
        description={
          hasGeminiKey
            ? 'Replace or remove your saved Gemini API key.'
            : 'Add a Gemini API key for voice and fallback tasks.'
        }
      >
        <form onSubmit={handleGeminiSave} className="flex flex-col gap-3">
          <TextInput
            type="password"
            value={geminiKeyVal}
            onChange={(e) => {
              setGeminiKeyVal(e.target.value);
              setGeminiError('');
            }}
            placeholder="Paste Gemini API key…"
            autoComplete="off"
            autoFocus
            disabled={geminiBusy}
            required
          />

          {geminiError ? (
            <div role="alert" className="text-[12.5px] text-[var(--err)]">
              {geminiError}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              {hasGeminiKey ? (
                <Button
                  variant="danger"
                  disabled={geminiBusy}
                  onClick={() => void handleGeminiRemove()}
                >
                  Remove
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={geminiBusy} onClick={() => setGeminiDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={geminiBusy}>
                {geminiBusy ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </form>
      </SettingsDialog>
    </div>
  );
}
