import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, Tray, nativeImage, nativeTheme, type NativeImage, type Rectangle } from 'electron';
import type { ConfirmationRequest } from '@eevee/shared';
import type { SettingsTab } from './bridge.js';
import type { CuaDriverStatus } from './cua/driver.js';
import type { UserSettings } from './secrets.js';
import type { UpdateStatus } from './updater.js';

export interface TrayHandlers {
  onOpenComposer: () => void;
  onOpenChat: () => void;
  onToggleTalk: () => void;
  onToggleMute: () => void;
  onOpenSettings: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onCopyDebugInfo: () => void;
  onCheckForUpdates: () => void;
  onInstallOrOpenUpdate: () => void;
  onQuit: () => void;
  onDecide: (confirmationId: string, decision: 'approved' | 'denied') => void;
  onCuaAction?: () => void;
}

export interface TrayMcpSummary {
  serverCount: number;
  connectedCount: number;
  enabledToolCount: number;
}

export type TrayStatus = 'setup' | 'idle' | 'listening' | 'connecting' | 'live' | 'error';

/**
 * Cross-platform native menu-bar / system-tray controller (macOS & Windows).
 *
 * - On macOS: displays an 18pt Apple-native template 5-bar waveform icon that
 *   adapts automatically to Light/Dark menu bars and opens a native NSMenu.
 * - On Windows: selects dark or high-contrast light waveform icons to match
 *   the taskbar theme (`nativeTheme`), updates dynamically on theme change,
 *   and opens the context menu on left-click for macOS parity.
 * - Surfaces available / ready-to-install app updates prominently right in the
 *   menu bar so users can restart to install or download in one click.
 */
export class TrayController {
  private tray: Tray | undefined;
  private status: TrayStatus = 'idle';
  private muted = false;
  private detail = '';
  private signedIn = false;
  private accountEmail = '';
  private debugShortcut: string | undefined;
  private settings: UserSettings | undefined;
  private mcpSummary: TrayMcpSummary = { serverCount: 0, connectedCount: 0, enabledToolCount: 0 };
  private pending: ConfirmationRequest[] = [];
  private cuaStatus: CuaDriverStatus | undefined;
  private callShortcut = 'CommandOrControl+Shift+G';
  private updateStatus: UpdateStatus = { phase: 'idle', currentVersion: '' };
  private waveTimer: NodeJS.Timeout | undefined;
  private waveFrameIndex = 0;
  private userAudioLevel = 0;
  private lastUserSpeechAt = 0;
  private themeListener: (() => void) | undefined;
  private icons:
    | {
        default: NativeImage;
        muted: NativeImage;
        waveFrames: NativeImage[];
      }
    | undefined;

  constructor(
    private readonly trayAssetsDir: string,
    private readonly handlers: TrayHandlers,
  ) {}

  init(initialSettings?: UserSettings, initialUpdateStatus?: UpdateStatus): void {
    this.settings = initialSettings;
    if (initialUpdateStatus !== undefined) {
      this.updateStatus = initialUpdateStatus;
    }

    this.icons = this.loadIconSet();

    this.tray = new Tray(this.icons.default);
    this.tray.setToolTip('Eevee');

    if (process.platform === 'win32') {
      // Left-clicking the Windows system tray icon opens the Granola menu, matching macOS.
      this.tray.on('click', () => {
        this.tray?.popUpContextMenu();
      });

      this.themeListener = () => {
        this.icons = this.loadIconSet();
        this.render();
      };
      nativeTheme.on('updated', this.themeListener);
    }

    this.render();
  }

  getBounds(): Rectangle | undefined {
    return this.tray?.getBounds();
  }

  setSettings(settings: UserSettings): void {
    this.settings = settings;
    this.renderMenu();
  }

  setAuthState(signedIn: boolean, email = ''): void {
    this.signedIn = signedIn;
    this.accountEmail = email;
    this.render();
  }

  setMcpSummary(summary: TrayMcpSummary): void {
    this.mcpSummary = summary;
    this.renderMenu();
  }

  setUpdateStatus(status: UpdateStatus): void {
    this.updateStatus = status;
    this.render();
  }

  setStatus(status: TrayStatus, detail = '', muted = false): void {
    this.status = status;
    this.detail = detail;
    this.muted = muted;
    if (status !== 'live' && status !== 'connecting') {
      this.userAudioLevel = 0;
      this.lastUserSpeechAt = 0;
    }
    this.render();
  }

  /** Updates the menu-bar waveform motion from the user's live microphone level (0..1). */
  setUserAudioLevel(level: number): void {
    const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    this.userAudioLevel = clamped;
    if (clamped >= 0.05) {
      this.lastUserSpeechAt = Date.now();
    }
  }

  setPending(requests: ConfirmationRequest[]): void {
    this.pending = requests;
    this.renderMenu();
  }

  setCuaStatus(status: CuaDriverStatus): void {
    this.cuaStatus = status;
    this.renderMenu();
  }

  setDebugShortcut(accelerator: string): void {
    this.debugShortcut = accelerator;
    this.renderMenu();
  }

  setCallShortcut(accelerator: string): void {
    this.callShortcut = accelerator;
    this.renderMenu();
  }

  dispose(): void {
    this.stopWaveAnimation();
    if (this.themeListener !== undefined) {
      nativeTheme.removeListener('updated', this.themeListener);
      this.themeListener = undefined;
    }
    this.tray?.destroy();
    this.tray = undefined;
  }

  private loadIconSet(): { default: NativeImage; muted: NativeImage; waveFrames: NativeImage[] } {
    const isMac = process.platform === 'darwin';
    const useLightVariant = !isMac && nativeTheme.shouldUseDarkColors;
    const suffix = useLightVariant ? 'Light' : 'Template';

    const defaultIcon = this.loadIcon(`tray${suffix}.png`, isMac);
    const waveFrames = [1, 2, 3, 4]
      .map((n) => this.loadIcon(`trayWave${n}${suffix}.png`, isMac))
      .filter((img) => !img.isEmpty());

    return {
      default: defaultIcon,
      muted: this.loadIcon(`trayMuted${suffix}.png`, isMac),
      waveFrames: waveFrames.length > 0 ? waveFrames : [defaultIcon],
    };
  }

  private loadIcon(filename: string, isTemplate: boolean): NativeImage {
    const filePath = join(this.trayAssetsDir, filename);
    if (!existsSync(filePath)) {
      return nativeImage.createEmpty();
    }
    const img = nativeImage.createFromPath(filePath);
    if (isTemplate) {
      img.setTemplateImage(true);
    }
    return img;
  }

  private startWaveAnimation(): void {
    if (this.waveTimer !== undefined || this.icons === undefined || this.icons.waveFrames.length <= 1) {
      return;
    }
    this.waveFrameIndex = 0;
    let tickCount = 0;
    this.tray?.setImage(this.icons.waveFrames[0]!);
    this.waveTimer = setInterval(() => {
      if (this.tray === undefined || this.icons === undefined) return;
      tickCount += 1;
      const now = Date.now();
      const userSpeaking = this.userAudioLevel >= 0.05 || now - this.lastUserSpeechAt < 340;

      if (userSpeaking) {
        // Fast, lively waveform movement while the user is speaking
        const step = this.userAudioLevel >= 0.35 ? 1 : tickCount % 2 === 0 ? 1 : 0;
        if (step > 0) {
          this.waveFrameIndex = (this.waveFrameIndex + 1) % this.icons.waveFrames.length;
          const frame = this.icons.waveFrames[this.waveFrameIndex];
          if (frame !== undefined) {
            this.tray.setImage(frame);
          }
        }
      } else if (this.status === 'connecting') {
        // Gentle pulse while actively listening/connecting before first speech
        if (tickCount % 2 === 0) {
          this.waveFrameIndex = (this.waveFrameIndex + 1) % this.icons.waveFrames.length;
          const frame = this.icons.waveFrames[this.waveFrameIndex];
          if (frame !== undefined) {
            this.tray.setImage(frame);
          }
        }
      } else {
        // Calm subtle listening ripple every ~360ms when mic is open and quiet
        if (tickCount % 3 === 0) {
          this.waveFrameIndex = (this.waveFrameIndex + 1) % 2;
          const frame = this.waveFrameIndex === 0 ? this.icons.default : this.icons.waveFrames[0];
          if (frame !== undefined) {
            this.tray.setImage(frame);
          }
        }
      }
    }, 115);
    this.waveTimer.unref();
  }

  private stopWaveAnimation(): void {
    if (this.waveTimer !== undefined) {
      clearInterval(this.waveTimer);
      this.waveTimer = undefined;
    }
  }

  private render(): void {
    if (this.tray === undefined || this.icons === undefined) return;

    const isActivelyListening = (this.status === 'live' || this.status === 'connecting') && !this.muted;

    if (isActivelyListening) {
      this.startWaveAnimation();
    } else {
      this.stopWaveAnimation();
      this.tray.setImage(this.muted ? this.icons.muted : this.icons.default);
    }

    const baseTooltip = {
      setup: 'Eevee — Sign in to start',
      idle: 'Eevee — Ready',
      listening: `Eevee — Listening for "${this.settings?.wakePhrase ?? 'Hey Eevee'}"`,
      connecting: 'Eevee — Connecting…',
      live: this.muted ? 'Eevee — Live (Muted)' : 'Eevee — Listening',
      error: `Eevee — ${this.detail || 'Error'}`,
    }[this.status];

    const updateSuffix =
      this.updateStatus.phase === 'downloaded'
        ? ` (Update v${this.updateStatus.version} ready to install)`
        : this.updateStatus.phase === 'available'
          ? ` (Update v${this.updateStatus.version} available)`
          : '';

    this.tray.setToolTip(`${baseTooltip}${updateSuffix}`);
    this.renderMenu();
  }

  private renderMenu(): void {
    if (this.tray === undefined) return;
    this.tray.setContextMenu(this.buildMenu());
  }

  private buildUpdateMenuItems(): Electron.MenuItemConstructorOptions[] {
    const u = this.updateStatus;
    switch (u.phase) {
      case 'downloaded':
        return [
          {
            label: `Update to v${u.version} & Restart`,
            click: () => this.handlers.onInstallOrOpenUpdate(),
          },
        ];
      case 'installing':
        return [
          {
            label: `Installing Update v${u.version}…`,
            enabled: false,
          },
        ];
      case 'downloading':
        return [
          {
            label: `Downloading Update v${u.version} (${u.percent}%)…`,
            enabled: false,
          },
        ];
      case 'available':
        return [
          {
            label: u.canAutoInstall
              ? `Update to v${u.version}`
              : `Update Available (v${u.version}) — Download Release…`,
            click: () => this.handlers.onInstallOrOpenUpdate(),
          },
        ];
      case 'checking':
        return [{ label: 'Checking for Updates…', enabled: false }];
      default:
        return [
          {
            label: 'Check for Updates…',
            click: () => this.handlers.onCheckForUpdates(),
          },
        ];
    }
  }

  private buildMenu(): Menu {
    const wakePhrase = this.settings?.wakePhrase ?? 'Hey Eevee';
    const wakeEnabled = this.settings?.wakeWordEnabled ?? true;
    const versionSuffix = this.updateStatus.currentVersion ? ` v${this.updateStatus.currentVersion}` : '';
    const statusLabel = {
      setup: 'Setup required',
      idle: 'Ready',
      listening: `Listening for "${wakePhrase}"`,
      connecting: 'Connecting…',
      live: this.muted ? 'Muted' : 'Listening',
      error: this.detail ? `Error: ${this.detail}` : 'Error',
    }[this.status];

    const isLive = this.status === 'live' || this.status === 'connecting';

    const items: Electron.MenuItemConstructorOptions[] = [
      { label: `Eevee${versionSuffix} · ${statusLabel}`, enabled: false },
    ];

    if (this.accountEmail) {
      items.push({ label: this.accountEmail, enabled: false });
    }

    // Surface ready / available updates prominently at the top of the menu bar!
    const hasProminentUpdate =
      this.updateStatus.phase === 'downloaded' ||
      this.updateStatus.phase === 'available' ||
      this.updateStatus.phase === 'downloading' ||
      this.updateStatus.phase === 'installing';

    if (hasProminentUpdate) {
      items.push(...this.buildUpdateMenuItems());
    }

    items.push({ type: 'separator' });

    items.push({
      label: 'Ask Eevee…',
      click: () => this.handlers.onOpenComposer(),
    });
    items.push({
      label: 'Open Chat',
      click: () => this.handlers.onOpenChat(),
    });

    items.push({ type: 'separator' });

    if (this.status === 'setup') {
      items.push({
        label: 'Sign in to Eevee…',
        click: () => this.handlers.onSignIn(),
      });
    } else {
      items.push({
        label: isLive ? 'End Call Mode' : 'Start Call Mode',
        accelerator: this.callShortcut,
        click: () => this.handlers.onToggleTalk(),
      });

      if (this.status === 'live') {
        items.push({
          label: this.muted ? 'Unmute Microphone' : 'Mute Microphone',
          click: () => this.handlers.onToggleMute(),
        });
      } else if (this.settings !== undefined) {
        items.push({
          label: wakeEnabled ? 'Pause Wake Word' : 'Resume Wake Word',
          click: () => this.handlers.onUpdateSettings({ wakeWordEnabled: !wakeEnabled }),
        });
      }
    }

    if (this.pending.length > 0) {
      items.push({
        label: `Pending Approvals (${this.pending.length})`,
        submenu: this.pending.map((request) => ({
          label: request.summary,
          submenu: [
            { label: 'Approve', click: () => this.handlers.onDecide(request.id, 'approved') },
            { label: 'Deny', click: () => this.handlers.onDecide(request.id, 'denied') },
          ],
        })),
      });
    }

    items.push({ type: 'separator' });

    if (this.settings !== undefined && (process.platform === 'darwin' || process.platform === 'win32')) {
      const openAtLogin = this.settings.openAtLogin;
      items.push({
        label: 'Launch at Login',
        type: 'checkbox',
        checked: openAtLogin,
        click: () => this.handlers.onUpdateSettings({ openAtLogin: !openAtLogin }),
      });
    }

    if (!hasProminentUpdate) {
      items.push(...this.buildUpdateMenuItems());
    }

    if (this.cuaStatus !== undefined) {
      let cuaLabel = 'Install Cua Driver…';
      let cuaEnabled = true;
      if (this.cuaStatus.installed) {
        if (this.cuaStatus.permissions === 'granted' || this.cuaStatus.permissions === 'not_applicable') {
          cuaLabel = `Computer Use (Cua): Ready${this.cuaStatus.version ? ` (${this.cuaStatus.version})` : ''}`;
          cuaEnabled = false;
        } else if (this.cuaStatus.permissions === 'missing') {
          cuaLabel = 'Computer Use (Cua): Grant Permissions…';
        } else {
          cuaLabel = 'Computer Use (Cua): Check Permissions…';
        }
      }
      items.push({
        label: cuaLabel,
        enabled: cuaEnabled,
        ...(cuaEnabled && this.handlers.onCuaAction ? { click: () => this.handlers.onCuaAction?.() } : {}),
      });
    }

    items.push({
      label: 'Settings…',
      accelerator: 'CommandOrControl+,',
      click: () => this.handlers.onOpenSettings(),
    });

    items.push({
      label: 'Copy Debug Info',
      ...(this.debugShortcut ? { accelerator: this.debugShortcut } : {}),
      click: () => this.handlers.onCopyDebugInfo(),
    });

    if (this.signedIn) {
      items.push({
        label: 'Sign Out',
        click: () => this.handlers.onSignOut(),
      });
    }

    items.push({
      label: 'Quit Eevee',
      accelerator: 'CommandOrControl+Q',
      click: () => this.handlers.onQuit(),
    });

    return Menu.buildFromTemplate(items);
  }
}
