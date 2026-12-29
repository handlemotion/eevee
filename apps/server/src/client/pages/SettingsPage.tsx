import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { formatUsdPrice, isCloudWorkerDevice, sortDevicesCloudFirst, type BillingSummary, type VoiceProfileSummary } from '@eevee/shared';
import {
  api,
  openOAuthUrl,
  type AccountSettings,
  type AntigravityStatus,
  type ClaudeStatus,
  type CodexStatus,
  type Computer,
  type DeviceSettings,
  type OnePasswordStatus,
  type SessionUser,
} from '../api.js';
import { AddTvDialog } from '../components/AddTvDialog.js';
import { ConnectionsSection } from '../components/ConnectionsSection.js';
import {
  OPENAI_VOICE_OPTIONS,
  TaskEngineDialog,
} from '../components/EngineDialogs.js';
import {
  THEME_CHANGED_EVENT,
  applyThemeToDocument,
  getStoredTheme,
  type ThemeMode as AppThemeMode,
} from '../theme.js';
import { VaultSection } from '../components/VaultSection.js';
import { VoiceRecognitionDialog } from '../components/VoiceRecognitionDialog.js';
import { DormantOrb, EeveeOrb } from '../components/Orb.js';
import { PullRefreshIndicator, usePullToRefresh } from '../components/PullToRefresh.js';
import { notify } from '../components/Toast.js';
import {
  getLocalBridgeStatus,
  pairLocalTv,
  probeLocalBridge,
  syncLocalTvConfig,
  type LocalBridgeStatus,
} from '../local-tv.js';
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
  CheckIcon,
  CopyIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  GeminiIcon,
  GoogleIcon,
  MacbookIcon,
  OnePasswordIcon,
  PencilIcon,
  PhoneIcon,
  PlugIcon,
  SlidersIcon,
  TabletIcon,
  TrashIcon,
  TvIcon,
  VaultIcon,
  VoiceScanIcon,
  WindowsIcon,
} from '../icons.js';

export type SettingsTab = 'general' | 'connections' | 'vault';

function getInitialTab(): SettingsTab {
  const params = new URLSearchParams(window.location.search);
  const explicit = params.get('tab');
  if (
    explicit === 'general' ||
    explicit === 'connections' ||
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
  { id: 'vault', label: 'Vault', icon: <VaultIcon /> },
];

const DEFAULT_ACCOUNT_SETTINGS: AccountSettings = {
  model: 'gpt-live-1.2',
  voice: 'marin',
  thinkingLevel: 'low',
  idleTimeoutMs: 25_000,
  chatEngine: 'gemini',
  taskEngine: 'auto',
};

const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  soundEffects: true,
};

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

function getInitialTheme(): ThemeMode {
  return getStoredTheme() as ThemeMode;
}

function deviceProvider(platform?: string) {
  const p = String(platform || '').toLowerCase();
  if (p.includes('webos') || p === 'tv' || p.startsWith('tv:')) {
    return { icon: <TvIcon />, label: 'LG webOS TV' };
  }
  if (p === 'ios' || p.startsWith('ios-') || p.startsWith('ios:') || p === 'iphone') {
    return { icon: <PhoneIcon />, label: 'iOS' };
  }
  if (p === 'ipados' || p.startsWith('ipados-') || p === 'ipad') {
    return { icon: <TabletIcon />, label: 'iPadOS' };
  }
  if (p === 'android' || p.startsWith('android-') || p.startsWith('android:')) {
    return { icon: <PhoneIcon />, label: 'Android' };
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
  scrollRef,
  onScrollTopChange,
}: {
  user: SessionUser;
  onUserUpdated: (user: SessionUser) => void;
  onSignedOut: () => void;
  /** When set, renders inside the unified EeveeShell canvas without the standalone pill-tab header. */
  embeddedSection?: SettingsTab;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onScrollTopChange?: (scrollTop: number) => void;
}) {
  const isEmbedded = embeddedSection !== undefined;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const settingsMainRef = useRef<HTMLElement | null>(null);
  const connectionsRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const vaultRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const setScrollContainerNode = useCallback(
    (node: HTMLDivElement | null) => {
      scrollContainerRef.current = node;
      if (scrollRef) {
        scrollRef.current = node;
      }
    },
    [scrollRef],
  );
  const trimmedUserName = user.name?.trim() ?? '';
  const hasCustomName =
    trimmedUserName.length > 0 &&
    trimmedUserName.toLowerCase() !== user.email.trim().toLowerCase();
  const accountName = hasCustomName ? trimmedUserName : '';

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => embeddedSection ?? getInitialTab());
  const [visitedTabs, setVisitedTabs] = useState<Set<SettingsTab>>(
    () => new Set([embeddedSection ?? getInitialTab()]),
  );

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
      setVisitedTabs((prev) => (prev.has(embeddedSection) ? prev : new Set(prev).add(embeddedSection)));
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
      onScrollTopChange?.(0);
    }
  }, [embeddedSection, onScrollTopChange]);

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
    setVisitedTabs((prev) => (prev.has(next) ? prev : new Set(prev).add(next)));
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

  // Engine configuration dialogs
  const [voiceRecognitionDialogOpen, setVoiceRecognitionDialogOpen] = useState(false);
  const [taskEngineDialogOpen, setTaskEngineDialogOpen] = useState(false);
  const [voiceProfile, setVoiceProfile] = useState<VoiceProfileSummary | null>(null);

  // SaaS Plan & Billing state
  const [billing, setBilling] = useState<BillingSummary | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);
  const [machineProvisionBusy, setMachineProvisionBusy] = useState(false);

  // Connected task engine provider statuses (subscriptions only)
  const [agy, setAgy] = useState<AntigravityStatus | null>(null);
  const [codex, setCodex] = useState<CodexStatus | null>(null);
  const [claude, setClaude] = useState<ClaudeStatus | null>(null);

  // 1Password state
  const [onePassword, setOnePassword] = useState<OnePasswordStatus | null>(null);
  const [opBusy, setOpBusy] = useState(false);
  const [opDialogOpen, setOpDialogOpen] = useState(false);
  const [opTokenVal, setOpTokenVal] = useState('');
  const [opError, setOpError] = useState(
    () => new URLSearchParams(window.location.search).get('onepassword_error') ?? '',
  );

  // Devices
  const [computers, setComputers] = useState<Computer[] | null>(null);
  const [autoWakeConfigured, setAutoWakeConfigured] = useState(false);
  const [computersError, setComputersError] = useState('');
  const [copiedDeviceId, setCopiedDeviceId] = useState<string | null>(null);

  // Per-device edit dialog state
  const [editingDevice, setEditingDevice] = useState<Computer | null>(null);
  const [editName, setEditName] = useState('');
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
  const [pairingTvId, setPairingTvId] = useState<string | null>(null);
  const [localBridge, setLocalBridge] = useState<LocalBridgeStatus>({ reachable: false, port: null });

  const refreshLocalBridge = useCallback(async (list: Computer[] | null) => {
    const preferredPorts = (list ?? [])
      .map((c) => c.settings?.localBridgePort)
      .filter((p): p is number => typeof p === 'number' && Number.isInteger(p));
    const status = await getLocalBridgeStatus(preferredPorts, 900).catch(
      (): LocalBridgeStatus => ({ reachable: false, port: null }),
    );
    setLocalBridge(status);
    return status;
  }, []);

  useEffect(() => {
    document.title = 'Eevee';
  }, []);

  const openDeviceEditor = useCallback((device: Computer) => {
    const s = device.settings ?? DEFAULT_DEVICE_SETTINGS;
    setEditingDevice(device);
    setEditName(device.name);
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
    } catch {
      // Keep previous status on transient error
    }
  }, []);

  const loadCodex = useCallback(async () => {
    try {
      const st = await api<CodexStatus>('/v1/codex/status');
      setCodex(st);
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
    const params = new URLSearchParams(window.location.search);
    const chatgptErrParam = params.get('chatgpt_error');
    if (chatgptErrParam) {
      notify.error('ChatGPT sign-in failed', { description: chatgptErrParam, id: 'chatgpt-oauth-err' });
    }
    const opErrParam = params.get('onepassword_error');
    if (opErrParam) {
      notify.error('1Password sign-in failed', { description: opErrParam, id: 'op-oauth-err' });
    }
  }, []);

  const loadBilling = useCallback(async () => {
    try {
      const res = await api<{ billing: BillingSummary | null }>('/v1/billing/summary');
      setBilling(res.billing ?? null);
    } catch {
      // Ignore transient errors
    }
  }, []);

  const handleSubscribe = useCallback(async () => {
    setBillingBusy(true);
    try {
      const res = await api<{ url: string }>('/v1/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({
          successUrl: `${window.location.origin}/settings?billing=success`,
          cancelUrl: `${window.location.origin}/settings?billing=canceled`,
        }),
      });
      if (res.url) {
        openOAuthUrl(res.url);
      }
    } catch (e) {
      notify.error('Could not start checkout', {
        description: e instanceof Error ? e.message : 'Try again in a moment.',
      });
    } finally {
      setBillingBusy(false);
    }
  }, []);

  const handleManageBilling = useCallback(async () => {
    setBillingBusy(true);
    try {
      const res = await api<{ url: string }>('/v1/billing/portal', {
        method: 'POST',
        body: JSON.stringify({ returnUrl: `${window.location.origin}/settings` }),
      });
      if (res.url) {
        openOAuthUrl(res.url);
      }
    } catch (e) {
      notify.error('Could not open billing portal', {
        description: e instanceof Error ? e.message : 'Try again in a moment.',
      });
    } finally {
      setBillingBusy(false);
    }
  }, []);

  const handleProvisionMachine = useCallback(async () => {
    setMachineProvisionBusy(true);
    try {
      await api('/v1/billing/machine/provision', { method: 'POST', body: '{}' });
      await loadBilling();
      notify.success("Eevee's Machine ready");
    } catch (e) {
      notify.error("Could not provision Eevee's Machine", {
        description: e instanceof Error ? e.message : 'Try again in a moment.',
      });
    } finally {
      setMachineProvisionBusy(false);
    }
  }, [loadBilling]);

  const loadComputers = useCallback(async () => {
    try {
      const { computers: list, autoWakeConfigured: wake } = await api<{
        computers: Computer[];
        autoWakeConfigured?: boolean;
      }>('/v1/computers');
      setComputers(sortDevicesCloudFirst(list));
      setAutoWakeConfigured(Boolean(wake));
      setComputersError('');
    } catch (e) {
      setComputers([]);
      setComputersError(e instanceof Error ? e.message : 'Failed to load devices');
    }
  }, []);

  const loadOverview = useCallback(async () => {
    try {
      const res = await api<{
        settings: AccountSettings;
        antigravity: AntigravityStatus;
        codex: CodexStatus;
        claude: ClaudeStatus;
        onePassword: OnePasswordStatus;
        computers: Computer[];
        autoWakeConfigured?: boolean;
        voiceProfile?: VoiceProfileSummary | null;
        billing?: BillingSummary | null;
      }>('/v1/settings/overview');
      if (res.settings) setAccountSettings(res.settings);
      setSettingsLoaded(true);
      if (res.antigravity) setAgy(res.antigravity);
      if (res.codex) setCodex(res.codex);
      if (res.claude) setClaude(res.claude);
      if (res.onePassword) {
        setOnePassword(res.onePassword);
        if (res.onePassword.lastFailure?.reason) {
          const msg = `Last refresh warning: ${res.onePassword.lastFailure.reason}`;
          setOpError(msg);
          notify.error('1Password refresh failed', {
            description: res.onePassword.lastFailure.reason,
            id: 'op-error',
          });
        } else if (!res.onePassword.connected && res.onePassword.revoked?.reason) {
          setOpError(res.onePassword.revoked.reason);
          notify.error('1Password disconnected', {
            description: res.onePassword.revoked.reason,
            id: 'op-error',
          });
        }
      }
      if (Array.isArray(res.computers)) {
        setComputers(sortDevicesCloudFirst(res.computers));
        setAutoWakeConfigured(Boolean(res.autoWakeConfigured));
        setComputersError('');
      }
      if (res.voiceProfile !== undefined) {
        setVoiceProfile(res.voiceProfile);
      }
      if (res.billing !== undefined) {
        setBilling(res.billing);
      }
    } catch {
      // Fallback to individual endpoints if overview fails.
      await Promise.all([
        loadAccountSettings(),
        loadAgy(),
        loadCodex(),
        loadClaude(),
        loadOnePassword(),
        loadBilling(),
        loadComputers(),
      ]);
    }
  }, [loadAccountSettings, loadAgy, loadCodex, loadClaude, loadOnePassword, loadBilling, loadComputers]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const handleSettingsPullRefresh = useCallback(async () => {
    if (activeTab === 'connections') {
      await Promise.all([
        connectionsRefreshRef.current ? connectionsRefreshRef.current() : Promise.resolve(),
        loadOnePassword(),
      ]);
      return;
    }
    if (activeTab === 'vault') {
      if (vaultRefreshRef.current) await vaultRefreshRef.current();
      return;
    }
    await loadOverview();
  }, [activeTab, loadOnePassword, loadOverview]);

  const settingsPull = usePullToRefresh({
    scrollRef: scrollContainerRef,
    contentRef: settingsMainRef,
    onRefresh: handleSettingsPullRefresh,
    enabled: isEmbedded,
  });

  useEffect(() => {
    if (!computers) return;
    void refreshLocalBridge(computers);
  }, [computers, refreshLocalBridge]);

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
      const isMobile = editingDevice.kind === 'mobile';
      const selectedOutput = editingDevice.settings?.availableOutputs?.find(
        (o) => o.id === editAudioOutputId,
      );
      const settingsPatch: Partial<DeviceSettings> | undefined = isTv
        ? {
            tvIp: editTvIp.trim(),
            tvMac: editTvMac.trim(),
          }
        : isMobile
          ? undefined
          : {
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
            ...(settingsPatch ? { settings: settingsPatch } : {}),
          }),
        },
      );
      setComputers((prev) =>
        prev ? sortDevicesCloudFirst(prev.map((c) => (c.id === computer.id ? computer : c))) : prev,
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
      const { computer: updated } = await api<{ computer: Computer }>(
        `/v1/computers/${encodeURIComponent(editingDevice.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            name: editName.trim() || editingDevice.name,
            settings: {
              tvIp: paired.ip || ip,
              ...(paired.mac || editTvMac.trim() ? { tvMac: paired.mac || editTvMac.trim() } : {}),
              tvPaired: true,
            },
            ...(paired.clientKey ? { tvClientKey: paired.clientKey } : {}),
          }),
        },
      );
      setComputers((prev) =>
        prev ? prev.map((c) => (c.id === updated.id ? updated : c)) : prev,
      );
      setEditingDevice(updated);
      void refreshLocalBridge(computers);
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

  async function handleQuickPairTv(tv: Computer) {
    const ip = tv.settings?.tvIp?.trim() ?? '';
    if (!ip) {
      openDeviceEditor(tv);
      return;
    }
    setPairingTvId(tv.id);
    try {
      const preferredPorts = (computers ?? [])
        .map((c) => c.settings?.localBridgePort)
        .filter((p): p is number => typeof p === 'number' && Number.isInteger(p));
      const port = localBridge.port ?? (await probeLocalBridge(preferredPorts));
      if (port === null) {
        notify.error('Open Eevee Desktop to pair', {
          description: 'Run Eevee Desktop on a computer on the same Wi-Fi, then click Pair again.',
        });
        return;
      }
      const paired = await pairLocalTv(port, {
        ip,
        name: tv.name,
        mac: tv.settings?.tvMac,
        udn: tv.settings?.tvUdn,
      });
      const { computer: updated } = await api<{ computer: Computer }>(
        `/v1/computers/${encodeURIComponent(tv.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            name: tv.name,
            settings: {
              tvIp: paired.ip || ip,
              ...(paired.mac || tv.settings?.tvMac ? { tvMac: paired.mac || tv.settings?.tvMac } : {}),
              tvPaired: true,
            },
            ...(paired.clientKey ? { tvClientKey: paired.clientKey } : {}),
          }),
        },
      );
      setComputers((prev) =>
        prev ? prev.map((c) => (c.id === updated.id ? updated : c)) : prev,
      );
      void refreshLocalBridge(computers);
      notify.success('TV paired', {
        description: `${updated.name} is now ready in chat and voice.`,
      });
    } catch (err) {
      notify.error('Could not pair TV', {
        description: err instanceof Error ? err.message : 'Accept the prompt on your TV and try again.',
      });
    } finally {
      setPairingTvId(null);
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

  const planActive = Boolean(billing?.active);
  const isLegacyGrace = Boolean(billing?.legacyGrace);
  const graceDaysLeft = billing?.graceEndsAt
    ? Math.max(1, Math.ceil((billing.graceEndsAt - Date.now()) / (24 * 60 * 60 * 1000)))
    : 14;
  const planPriceLabel = billing ? `${formatUsdPrice(billing.priceUsdCents)}/mo` : '$29/mo';
  const planDateLabel = billing?.currentPeriodEnd
    ? new Date(billing.currentPeriodEnd).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      })
    : '';
  const planTone: 'connected' | 'signing_in' | 'idle' = isLegacyGrace
    ? 'signing_in'
    : billing?.active
      ? billing.cancelAtPeriodEnd || billing.noticeLevel === 'usage_high' || billing.noticeLevel === 'usage_critical'
        ? 'signing_in'
        : 'connected'
      : billing?.status === 'past_due'
        ? 'signing_in'
        : 'idle';
  const planSubtitle = !billing
    ? 'Hosted chat, voice, and cloud machine'
    : isLegacyGrace
      ? `Migrating from API keys · ${graceDaysLeft}d left${planDateLabel ? ` (ends ${planDateLabel})` : ''}`
      : billing.status === 'past_due'
        ? `${planPriceLabel} · Payment issue — update billing`
        : billing.active
          ? billing.cancelAtPeriodEnd
            ? `${planPriceLabel} · Ends ${planDateLabel || 'at period end'}`
            : `${planPriceLabel} · Renews ${planDateLabel || 'monthly'}`
          : `${planPriceLabel} · Subscription required`;

  const hostedStatusLabel = planActive
    ? isLegacyGrace
      ? 'Hosted by Eevee · Migration period'
      : 'Hosted by Eevee · Included in your plan'
    : 'Hosted by Eevee · Subscription required';
  const chatEngineSubtitle = hostedStatusLabel;
  const voiceEngineSubtitle = hostedStatusLabel;

  const taskEngine = accountSettings.taskEngine ?? 'auto';
  const agyConnected = Boolean(agy?.connected);
  const agySigningIn = !agyConnected && agy?.state === 'signing_in' && Boolean(agy?.url);
  const taskResolvedProvider: 'eevee' | 'claude' | 'codex' | 'agy' =
    taskEngine !== 'auto'
      ? taskEngine
      : claude?.connected
        ? 'claude'
        : codex?.connected
          ? 'codex'
          : agyConnected
            ? 'agy'
            : 'eevee';
  const taskEngineTone: 'connected' | 'signing_in' | 'idle' =
    taskEngine === 'eevee'
      ? planActive
        ? 'connected'
        : 'idle'
      : taskEngine === 'claude'
        ? claude?.connected
          ? 'connected'
          : 'idle'
        : taskEngine === 'codex'
          ? codex?.connected
            ? 'connected'
            : codex?.state === 'signing_in'
              ? 'signing_in'
              : 'idle'
          : taskEngine === 'agy'
            ? agyConnected
              ? 'connected'
              : agySigningIn
                ? 'signing_in'
                : 'idle'
            : claude?.connected || codex?.connected || agyConnected || planActive
              ? 'connected'
              : codex?.state === 'signing_in' || agySigningIn
                ? 'signing_in'
                : 'idle';
  const taskEngineSubtitle =
    taskEngine === 'eevee'
      ? planActive
        ? 'Hosted by Eevee · Included in your plan'
        : 'Hosted by Eevee · Subscription required'
      : taskEngine === 'claude'
        ? claude?.connected
          ? 'Claude Code · Subscription'
          : 'Claude Code · Not connected'
        : taskEngine === 'codex'
          ? codex?.connected
            ? 'OpenAI Codex · Subscription'
            : codex?.state === 'signing_in'
              ? 'OpenAI Codex · Signing in'
              : 'OpenAI Codex · Not connected'
          : taskEngine === 'agy'
            ? agyConnected
              ? 'Google Antigravity · Subscription'
              : agySigningIn
                ? 'Google Antigravity · Signing in'
                : 'Google Antigravity · Not connected'
            : claude?.connected
              ? 'Auto · Claude Code'
              : codex?.connected
                ? 'Auto · OpenAI Codex'
                : agyConnected
                  ? 'Auto · Google Antigravity'
                  : planActive
                    ? 'Auto · Hosted by Eevee'
                    : 'Auto · Subscription required';

  const editingProvider = editingDevice ? deviceProvider(editingDevice.platform) : null;
  const editingSubtitle = editingDevice
    ? [editingProvider?.label, formatLastSeen(editingDevice.lastSeenAt)].filter(Boolean).join(' · ')
    : '';

  const pageBody = (
    <div
      ref={isEmbedded ? setScrollContainerNode : undefined}
      onScroll={isEmbedded ? (e) => onScrollTopChange?.(e.currentTarget.scrollTop) : undefined}
      className={
        isEmbedded
          ? 'flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pt-[76px] pb-8 sm:px-6 sm:pt-[84px] sm:pb-12'
          : 'min-h-dvh px-4 pb-[72px] flex justify-center'
      }
    >
      <main
        ref={settingsMainRef}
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
          {visitedTabs.has('connections') ? (
          <ConnectionsSection
            active={activeTab === 'connections'}
            refreshRef={connectionsRefreshRef}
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
          ) : null}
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

          {/* Plan & Usage (Single $29/mo USD plan, no free tier) */}
          <SettingsSection
            title="Plan"
            footer={
              isLegacyGrace
                ? 'Your saved API keys keep working during migration and are removed automatically once you subscribe.'
                : undefined
            }
          >
            <SettingsCard>
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <EeveeOrb size="sm" />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Eevee
                      </span>
                      <StatusDot
                        tone={planTone}
                        title={
                          isLegacyGrace
                            ? 'Migrating from API keys'
                            : planActive
                              ? 'Active'
                              : billing?.status === 'past_due'
                                ? 'Past due'
                                : 'Inactive'
                        }
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {planSubtitle}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {!isLegacyGrace && (billing?.active || billing?.hasCustomer) ? (
                    <Button disabled={billingBusy} onClick={() => void handleManageBilling()}>
                      {billingBusy ? 'Opening…' : 'Manage'}
                    </Button>
                  ) : (
                    <Button variant="primary" disabled={billingBusy} onClick={() => void handleSubscribe()}>
                      {billingBusy
                        ? 'Loading…'
                        : isLegacyGrace
                          ? `Switch to Eevee · ${planPriceLabel}`
                          : `Subscribe · ${planPriceLabel}`}
                    </Button>
                  )}
                </div>
              </div>

              {billing?.active ? (
                <>
                  <RowDivider />
                  <div className="flex flex-col gap-1.5 py-2.5 px-3">
                    <div className="flex items-center justify-between gap-2 text-[12.5px]">
                      <span className="text-[var(--text)]">
                        {isLegacyGrace ? 'Migration allowance' : 'Monthly allowance'}
                      </span>
                      <span className="text-[var(--muted)]">
                        {billing.usagePercent}% used
                        {planDateLabel ? ` · ${isLegacyGrace ? 'Ends' : 'Resets'} ${planDateLabel}` : ''}
                      </span>
                    </div>
                    <div className="h-[5px] w-full rounded-full bg-[var(--row-divider)] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-[width] duration-300"
                        style={{
                          width: `${Math.min(100, Math.max(0, billing.usagePercent))}%`,
                          backgroundColor:
                            billing.usagePercent >= 95
                              ? 'var(--err)'
                              : billing.usagePercent >= 80
                                ? '#d97706'
                                : 'var(--text)',
                        }}
                      />
                    </div>
                  </div>
                  {!billing.machine?.provisioned ? (
                    <>
                      <RowDivider />
                      <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                        <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                          <div className="flex items-center gap-[7px] min-w-0">
                            <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                              Eevee&apos;s Machine
                            </span>
                            <StatusDot tone="idle" title="Ready to provision" />
                          </div>
                          <span className="text-[12px] text-[var(--muted)] truncate">
                            Dedicated cloud machine · Included in your plan
                          </span>
                        </div>
                        <Button
                          disabled={machineProvisionBusy}
                          onClick={() => void handleProvisionMachine()}
                        >
                          {machineProvisionBusy ? 'Provisioning…' : 'Provision'}
                        </Button>
                      </div>
                    </>
                  ) : null}
                </>
              ) : null}
            </SettingsCard>
          </SettingsSection>

          {/* Assistant (Hosted Chat, Hosted Voice, Subscription-only Tasks & Voice preferences) */}
          <SettingsSection title="Assistant">
            <SettingsCard>
              {/* Chat */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <GeminiIcon />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Chat
                      </span>
                      <StatusDot
                        tone={planActive ? 'connected' : 'idle'}
                        title={planActive ? 'Hosted by Eevee' : 'Subscription required'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {chatEngineSubtitle}
                    </span>
                  </div>
                </div>
              </div>
              <RowDivider />

              {/* Voice */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <ServiceFavicon
                      url="https://platform.openai.com"
                      fallback={<span className="text-[12px] font-semibold">OA</span>}
                    />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Voice
                      </span>
                      <StatusDot
                        tone={planActive ? 'connected' : 'idle'}
                        title={planActive ? 'Hosted by Eevee' : 'Subscription required'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {voiceEngineSubtitle}
                    </span>
                  </div>
                </div>
              </div>
              <RowDivider />

              {/* Voice recognition */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    <VoiceScanIcon />
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Voice recognition
                      </span>
                      <StatusDot
                        tone={voiceProfile?.enrolled ? 'connected' : 'idle'}
                        title={voiceProfile?.enrolled ? 'Voiceprint enrolled' : 'Not enrolled'}
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {voiceProfile?.enrolled
                        ? `${voiceProfile.label || 'Enrolled'} · ${voiceProfile.sampleCount} sample${voiceProfile.sampleCount === 1 ? '' : 's'}${voiceProfile.requireVoiceAuth ? ' · Purchases protected' : ''}`
                        : 'Recognize speakers & protect purchases'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button onClick={() => setVoiceRecognitionDialogOpen(true)}>
                    {voiceProfile?.enrolled ? 'Manage' : 'Set up'}
                  </Button>
                </div>
              </div>
              <RowDivider />

              {/* Tasks */}
              <div className="flex items-center justify-between gap-3 h-[56px] px-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <IconBadge>
                    {taskResolvedProvider === 'eevee' ? (
                      <span
                        aria-hidden="true"
                        className="w-4 h-4 rounded-full"
                        style={{
                          background: 'radial-gradient(circle at 35% 30%, #7dd3fc 0%, #60a5fa 45%, #fb923c 100%)',
                        }}
                      />
                    ) : taskResolvedProvider === 'claude' ? (
                      <ServiceFavicon
                        url="https://claude.ai"
                        fallback={<span className="text-[12px] font-semibold">CL</span>}
                      />
                    ) : taskResolvedProvider === 'codex' ? (
                      <ServiceFavicon
                        url="https://openai.com"
                        fallback={<span className="text-[12px] font-semibold">CX</span>}
                      />
                    ) : (
                      <GoogleIcon />
                    )}
                  </IconBadge>
                  <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                    <div className="flex items-center gap-[7px] min-w-0">
                      <span className="text-[13.5px] font-normal text-[var(--text)] truncate">
                        Tasks
                      </span>
                      <StatusDot
                        tone={taskEngineTone}
                        title={
                          taskEngineTone === 'connected'
                            ? 'Connected'
                            : taskEngineTone === 'signing_in'
                              ? 'Signing in'
                              : 'Not connected'
                        }
                      />
                    </div>
                    <span className="text-[12px] text-[var(--muted)] truncate">
                      {taskEngineSubtitle}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button onClick={() => setTaskEngineDialogOpen(true)}>Configure</Button>
                </div>
              </div>
              <RowDivider />

              {/* Voice preferences */}
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Spoken voice</span>
                <InlineSelect
                  ariaLabel="Spoken voice"
                  value={
                    OPENAI_VOICE_OPTIONS.some((o) => o.value === accountSettings.voice)
                      ? accountSettings.voice
                      : 'marin'
                  }
                  options={OPENAI_VOICE_OPTIONS}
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

          {/* Devices */}
        <SettingsSection
          title="Devices"
          action={
            <button
              type="button"
              onClick={() => setAddTvOpen(true)}
              className="inline-flex items-center gap-1 h-6 px-2.5 rounded-full border-0 bg-transparent text-[12px] text-[var(--muted)] cursor-pointer select-none transition-[background-color,color] duration-150 ease-out hover:bg-[var(--row-hover)] hover:text-[var(--text)]"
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
                const isMobile = c.kind === 'mobile';
                const isCloudWorker = isCloudWorkerDevice(c);
                const hasOnlineDesktop = computers.some(
                  (d) =>
                    d.kind !== 'tv' &&
                    d.kind !== 'mobile' &&
                    !isCloudWorkerDevice(d) &&
                    Date.now() - d.lastSeenAt < 60_000,
                );
                const tvIp = c.settings?.tvIp?.trim();
                const tvPairedLocally = Boolean(
                  isTv && tvIp && localBridge.reachable && localBridge.tv?.paired && localBridge.tv.ip === tvIp,
                );
                const tvPaired = Boolean(isTv && tvIp && (tvPairedLocally || c.settings?.tvPaired));
                const tvReachable = Boolean(isTv && tvPaired && (localBridge.reachable || hasOnlineDesktop));
                const online = isTv
                  ? tvReachable
                  : Date.now() - c.lastSeenAt < (isCloudWorker ? 120_000 : 60_000);
                const statusTone: 'online' | 'signing_in' | 'idle' = isTv
                  ? !tvIp
                    ? 'idle'
                    : !tvPaired
                      ? 'signing_in'
                      : tvReachable
                        ? 'online'
                        : 'idle'
                  : online
                    ? 'online'
                    : 'idle';
                const statusLabel = isTv
                  ? !tvIp
                    ? 'Unconfigured'
                    : !tvPaired
                      ? 'Needs pairing'
                      : tvReachable
                        ? 'Ready'
                        : 'Open Eevee Desktop on this Wi-Fi'
                  : online
                    ? 'Online'
                    : 'Offline';
                const provider = deviceProvider(c.platform);
                const outputLabel = !isTv && !isMobile && !isCloudWorker
                  ? c.settings?.audioAlias || c.settings?.audioOutputLabel
                  : undefined;
                const sub = isTv
                  ? !tvIp
                    ? `${provider.label} · Unconfigured`
                    : !tvPaired
                      ? `${provider.label} · ${tvIp} · Needs pairing`
                      : tvReachable
                        ? `${provider.label} · ${tvIp} · Ready`
                        : `${provider.label} · ${tvIp} · Paired · Desktop offline`
                  : isCloudWorker
                    ? online
                      ? 'Cloud Machine · Awake'
                      : autoWakeConfigured
                        ? 'Cloud Machine · Sleeping (auto-wakes)'
                        : `Cloud Machine · ${formatLastSeen(c.lastSeenAt)}`
                    : [provider.label, outputLabel, formatLastSeen(c.lastSeenAt)]
                        .filter(Boolean)
                        .join(' · ');
                const copied = copiedDeviceId === c.id;
                const isPairingThisTv = pairingTvId === c.id;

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
                              tone={statusTone}
                              title={statusLabel}
                            />
                          </div>
                          <span className="text-[12px] text-[var(--muted)] truncate">{sub}</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {isTv && tvIp && !tvPaired ? (
                          <Button
                            disabled={isPairingThisTv}
                            onClick={() => void handleQuickPairTv(c)}
                          >
                            {isPairingThisTv ? 'Accept on TV…' : 'Pair'}
                          </Button>
                        ) : null}
                        <Menu.Root>
                        <Menu.Trigger
                          aria-label={`Options for ${c.name}`}
                          className="inline-flex items-center justify-center w-7 h-7 p-0 border-0 rounded-full bg-transparent text-[var(--muted)] cursor-pointer shrink-0 transition-[background-color,color] duration-150 ease-out hover:bg-[var(--btn-bg)] hover:text-[var(--text)] data-[popup-open]:bg-[var(--btn-bg)] data-[popup-open]:text-[var(--text)]"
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
                  </div>
                );
              })
            )}
          </SettingsCard>
        </SettingsSection>

          {/* Account (Photo, Name, Email, Theme) */}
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
              <div className="flex items-center justify-between gap-3 h-[52px] px-3">
                <span className="text-[13.5px] font-normal text-[var(--text)]">Theme</span>
                <ThemeSelect value={theme} onChange={handleThemeChange} />
              </div>
            </SettingsCard>
          </SettingsSection>
        </div>


        <div className={activeTab === 'vault' ? 'flex flex-col gap-5' : 'hidden'}>
          {visitedTabs.has('vault') ? <VaultSection refreshRef={vaultRefreshRef} /> : null}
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
          ) : editingDevice?.kind === 'mobile' ? null : (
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
                    Call &amp; hangup chimes
                  </span>
                  <ToggleSwitch
                    ariaLabel="Call and hangup chimes"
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

      {/* Engine Configuration Dialogs */}
      <VoiceRecognitionDialog
        open={voiceRecognitionDialogOpen}
        onOpenChange={setVoiceRecognitionDialogOpen}
        profile={voiceProfile}
        userName={user.name || user.email}
        onProfileChange={setVoiceProfile}
      />

      <TaskEngineDialog
        open={taskEngineDialogOpen}
        onOpenChange={setTaskEngineDialogOpen}
        taskEngine={taskEngine}
        planActive={planActive}
        settingsLoaded={settingsLoaded}
        onChangeEngine={(next) => void updateAccountSetting({ taskEngine: next })}
        claude={claude}
        codex={codex}
        agy={agy}
        onSetClaude={setClaude}
        onSetCodex={setCodex}
        onRefreshClaude={loadClaude}
        onRefreshCodex={loadCodex}
        onRefreshAgy={loadAgy}
      />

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
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-full bg-[var(--btn-prominent-bg)] text-[var(--text)] text-[13px] no-underline select-none transition-[background-color,transform] duration-150 ease-out hover:bg-[var(--btn-prominent-hover)] active:scale-[0.98]"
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
            prev
              ? sortDevicesCloudFirst([computer, ...prev.filter((c) => c.id !== computer.id)])
              : [computer],
          );
        }}
      />
    </div>
  );

  if (!isEmbedded) return pageBody;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <PullRefreshIndicator handlesRef={settingsPull.indicatorRef} topOffset={50} />
      {pageBody}
    </div>
  );
}
