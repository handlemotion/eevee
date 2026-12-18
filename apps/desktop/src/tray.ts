import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, Tray, nativeImage, type NativeImage, type Rectangle } from 'electron';
import type { ConfirmationRequest } from '@granola/shared';

export interface TrayHandlers {
  onTogglePopover: () => void;
  onToggleTalk: () => void;
  onToggleMute: () => void;
  onOpenSettings: () => void;
  onQuit: () => void;
  onDecide: (confirmationId: string, decision: 'approved' | 'denied') => void;
}

export type TrayStatus = 'setup' | 'idle' | 'listening' | 'connecting' | 'live' | 'error';

/**
 * Native macOS menu-bar controller.
 *
 * - Left-click toggles the compact Granola popover anchored below the icon.
 * - Right-click opens the quick native context menu (Start/End, Mute,
 *   Settings, Pending Confirmations, Quit).
 * - Uses macOS template images for idle/listening/muted so the icon adapts
 *   automatically to Light & Dark menu bars, and a crisp green icon while live.
 */
export class TrayController {
  private tray: Tray | undefined;
  private status: TrayStatus = 'idle';
  private muted = false;
  private detail = '';
  private pending: ConfirmationRequest[] = [];
  private icons: {
    default: NativeImage;
    live: NativeImage;
    muted: NativeImage;
  } | undefined;

  constructor(
    private readonly trayAssetsDir: string,
    private readonly handlers: TrayHandlers,
  ) {}

  init(): void {
    this.icons = {
      default: this.loadIcon('trayTemplate.png', true),
      live: this.loadIcon('trayLive.png', false),
      muted: this.loadIcon('trayMutedTemplate.png', true),
    };

    this.tray = new Tray(this.icons.default);
    this.tray.setToolTip('Granola');

    this.tray.on('click', () => {
      this.handlers.onTogglePopover();
    });

    this.tray.on('right-click', () => {
      this.tray?.popUpContextMenu(this.buildMenu());
    });

    this.render();
  }

  getBounds(): Rectangle | undefined {
    return this.tray?.getBounds();
  }

  setStatus(status: TrayStatus, detail = '', muted = false): void {
    this.status = status;
    this.detail = detail;
    this.muted = muted;
    this.render();
  }

  setPending(requests: ConfirmationRequest[]): void {
    this.pending = requests;
    this.render();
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

  private render(): void {
    if (this.tray === undefined || this.icons === undefined) return;

    const icon =
      this.status === 'live'
        ? this.muted
          ? this.icons.muted
          : this.icons.live
        : this.muted
          ? this.icons.muted
          : this.icons.default;

    this.tray.setImage(icon);

    const tooltipStatus = {
      setup: 'Granola — Add Gemini API key to start',
      idle: 'Granola — Ready',
      listening: 'Granola — Listening for "Hey Granola"',
      connecting: 'Granola — Connecting…',
      live: this.muted ? 'Granola — Live (Muted)' : 'Granola — Live conversation',
      error: `Granola — ${this.detail || 'Error'}`,
    }[this.status];
    this.tray.setToolTip(tooltipStatus);

    // On non-macOS platforms where left-click may not show a popover easily,
    // keep the context menu accessible via right-click; on macOS, leaving
    // contextMenu unset lets left-click fire 'click' cleanly for the popover.
    if (process.platform !== 'darwin') {
      this.tray.setContextMenu(this.buildMenu());
    }
  }

  private buildMenu(): Menu {
    const statusLabel = {
      setup: 'Setup required',
      idle: 'Ready',
      listening: 'Listening for "Hey Granola"',
      connecting: 'Connecting…',
      live: this.muted ? 'Live (Muted)' : 'Live conversation',
      error: this.detail ? `Error: ${this.detail}` : 'Error',
    }[this.status];

    const isLive = this.status === 'live' || this.status === 'connecting';

    const items: Electron.MenuItemConstructorOptions[] = [
      { label: `Granola · ${statusLabel}`, enabled: false },
      { type: 'separator' },
      {
        label: isLive ? 'End conversation' : 'Start talking',
        accelerator: 'CommandOrControl+Shift+G',
        click: () => this.handlers.onToggleTalk(),
      },
    ];

    if (this.status === 'live') {
      items.push({
        label: this.muted ? 'Unmute microphone' : 'Mute microphone',
        click: () => this.handlers.onToggleMute(),
      });
    }

    if (this.pending.length > 0) {
      items.push({ type: 'separator' }, { label: 'Waiting for your confirmation', enabled: false });
      for (const request of this.pending) {
        items.push({
          label: request.summary,
          submenu: [
            { label: 'Approve', click: () => this.handlers.onDecide(request.id, 'approved') },
            { label: 'Deny', click: () => this.handlers.onDecide(request.id, 'denied') },
          ],
        });
      }
    }

    items.push(
      { type: 'separator' },
      { label: 'Open Granola', click: () => this.handlers.onTogglePopover() },
      { label: 'Settings & API Key…', click: () => this.handlers.onOpenSettings() },
      { type: 'separator' },
      { label: 'Quit Granola', accelerator: 'CommandOrControl+Q', click: () => this.handlers.onQuit() },
    );

    return Menu.buildFromTemplate(items);
  }
}
