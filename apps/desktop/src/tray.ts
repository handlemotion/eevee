import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, Tray, nativeImage, type NativeImage, type Rectangle } from 'electron';
import type { ConfirmationRequest } from '@granola/shared';
import type { UserSettings } from './secrets.js';

export interface TrayHandlers {
  onToggleTalk: () => void;
  onToggleMute: () => void;
  onOpenSettings: () => void;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onQuit: () => void;
  onDecide: (confirmationId: string, decision: 'approved' | 'denied') => void;
}

export type TrayStatus = 'setup' | 'idle' | 'listening' | 'connecting' | 'live' | 'error';

export const AVAILABLE_VOICES = ['Fola', 'Aoede', 'Charon', 'Fenrir', 'Kore', 'Puck'] as const;

export const SENSITIVITY_PRESETS = [
  { label: 'Strict', value: 0.35 },
  { label: 'Balanced', value: 0.55 },
  { label: 'Sensitive', value: 0.75 },
] as const;

/**
 * Pure macOS native menu-bar controller.
 *
 * - Clicking the menu-bar waveform opens a native macOS NSMenu (no custom HTML
 *   popover).
 * - Displays an 18pt Apple-native template 5-bar waveform icon that adapts
 *   automatically to Light and Dark menu bars, and subtly animates through
 *   4 waveform frames while Granola is actively connecting or live.
 */
export class TrayController {
  private tray: Tray | undefined;
  private status: TrayStatus = 'idle';
  private muted = false;
  private detail = '';
  private settings: UserSettings | undefined;
  private pending: ConfirmationRequest[] = [];
  private waveTimer: NodeJS.Timeout | undefined;
  private waveFrameIndex = 0;
  private userAudioLevel = 0;
  private lastUserSpeechAt = 0;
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

  init(initialSettings?: UserSettings): void {
    this.settings = initialSettings;

    const defaultIcon = this.loadIcon('trayTemplate.png', true);
    const waveFrames = [1, 2, 3, 4]
      .map((n) => this.loadIcon(`trayWave${n}Template.png`, true))
      .filter((img) => !img.isEmpty());

    this.icons = {
      default: defaultIcon,
      muted: this.loadIcon('trayMutedTemplate.png', true),
      waveFrames: waveFrames.length > 0 ? waveFrames : [defaultIcon],
    };

    this.tray = new Tray(this.icons.default);
    this.tray.setToolTip('Granola');
    this.render();
  }

  getBounds(): Rectangle | undefined {
    return this.tray?.getBounds();
  }

  setSettings(settings: UserSettings): void {
    this.settings = settings;
    this.renderMenu();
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

  dispose(): void {
    this.stopWaveAnimation();
    this.tray?.destroy();
    this.tray = undefined;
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

    const tooltipStatus = {
      setup: 'Granola — Add Gemini API key to start',
      idle: 'Granola — Ready',
      listening: `Granola — Listening for "${this.settings?.wakePhrase ?? 'Hey Granola'}"`,
      connecting: 'Granola — Connecting…',
      live: this.muted ? 'Granola — Live (Muted)' : 'Granola — Listening',
      error: `Granola — ${this.detail || 'Error'}`,
    }[this.status];
    this.tray.setToolTip(tooltipStatus);

    this.renderMenu();
  }

  private renderMenu(): void {
    if (this.tray === undefined) return;
    this.tray.setContextMenu(this.buildMenu());
  }

  private buildMenu(): Menu {
    const wakePhrase = this.settings?.wakePhrase ?? 'Hey Granola';
    const statusLabel = {
      setup: 'Setup required',
      idle: 'Ready',
      listening: `Listening for "${wakePhrase}"`,
      connecting: 'Connecting…',
      live: this.muted ? 'Live (Muted)' : 'Listening',
      error: this.detail ? `Error: ${this.detail}` : 'Error',
    }[this.status];

    const isLive = this.status === 'live' || this.status === 'connecting';

    const items: Electron.MenuItemConstructorOptions[] = [
      { label: `Granola · ${statusLabel}`, enabled: false },
      { type: 'separator' },
      {
        label: isLive ? 'End Conversation' : 'Start Listening',
        accelerator: 'CommandOrControl+Shift+G',
        enabled: this.status !== 'setup',
        click: () => this.handlers.onToggleTalk(),
      },
    ];

    if (this.status === 'live') {
      items.push({
        label: this.muted ? 'Unmute Microphone' : 'Mute Microphone',
        click: () => this.handlers.onToggleMute(),
      });
    }

    if (this.settings !== undefined) {
      const currentSettings = this.settings;
      const closestSensitivity =
        currentSettings.wakeSensitivity <= 0.45
          ? 0.35
          : currentSettings.wakeSensitivity >= 0.65
            ? 0.75
            : 0.55;

      items.push(
        { type: 'separator' },
        {
          label: `“${wakePhrase}” Wake Word`,
          type: 'checkbox',
          checked: currentSettings.wakeWordEnabled,
          click: (menuItem) => {
            this.handlers.onUpdateSettings({ wakeWordEnabled: menuItem.checked });
          },
        },
        {
          label: 'Voice',
          submenu: AVAILABLE_VOICES.map((voice) => ({
            label: voice === 'Fola' ? 'Fola (Default)' : voice,
            type: 'radio' as const,
            checked: currentSettings.voice === voice,
            click: () => this.handlers.onUpdateSettings({ voice }),
          })),
        },
        {
          label: 'Model',
          submenu: [
            {
              label: 'Gemini Live Duplex 1',
              type: 'radio',
              checked: currentSettings.model === 'gemini-live-duplex-1',
              click: () => this.handlers.onUpdateSettings({ model: 'gemini-live-duplex-1' }),
            },
            {
              label: 'Gemini Live 1 (Turn-based)',
              type: 'radio',
              checked: currentSettings.model === 'gemini-live-1',
              click: () => this.handlers.onUpdateSettings({ model: 'gemini-live-1' }),
            },
          ],
        },
        {
          label: 'Wake Sensitivity',
          submenu: SENSITIVITY_PRESETS.map((preset) => ({
            label: preset.label,
            type: 'radio' as const,
            checked: closestSensitivity === preset.value,
            click: () => this.handlers.onUpdateSettings({ wakeSensitivity: preset.value }),
          })),
        },
        {
          label: 'Listening Chimes',
          type: 'checkbox',
          checked: currentSettings.soundEffects,
          click: (menuItem) => {
            this.handlers.onUpdateSettings({ soundEffects: menuItem.checked });
          },
        },
      );
    }

    if (this.pending.length > 0) {
      items.push(
        { type: 'separator' },
        {
          label: `Pending Confirmations (${this.pending.length})`,
          submenu: this.pending.map((request) => ({
            label: request.summary,
            submenu: [
              { label: 'Approve', click: () => this.handlers.onDecide(request.id, 'approved') },
              { label: 'Deny', click: () => this.handlers.onDecide(request.id, 'denied') },
            ],
          })),
        },
      );
    }

    items.push(
      { type: 'separator' },
      {
        label: this.status === 'setup' ? 'Connect Gemini API Key…' : 'Settings…',
        accelerator: 'CommandOrControl+,',
        click: () => this.handlers.onOpenSettings(),
      },
      { type: 'separator' },
      {
        label: 'Quit Granola',
        accelerator: 'CommandOrControl+Q',
        click: () => this.handlers.onQuit(),
      },
    );

    return Menu.buildFromTemplate(items);
  }
}
