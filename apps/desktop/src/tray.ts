import { Menu, Tray, nativeImage, type NativeImage } from 'electron';
import type { ConfirmationRequest } from '@granola/shared';

export interface TrayHandlers {
  onToggleListening: () => void;
  onShowLogs: () => void;
  onQuit: () => void;
  onDecide: (confirmationId: string, decision: 'approved' | 'denied') => void;
}

export type TrayStatus = 'idle' | 'listening' | 'live' | 'error';

/**
 * The tray is the whole UI. No dock icon, no window in the way.
 * Pending confirmations live here too, so an irreversible action always has a
 * visible, clickable place to be approved or denied on every platform.
 */
export class TrayController {
  private tray: Tray | undefined;
  private status: TrayStatus = 'idle';
  private detail = '';
  private pending: ConfirmationRequest[] = [];

  constructor(private readonly handlers: TrayHandlers) {}

  init(): void {
    // A 16x16 transparent placeholder keeps the scaffold dependency-free.
    // TODO: ship a real template icon in apps/desktop/assets.
    const icon: NativeImage = nativeImage.createEmpty();
    this.tray = new Tray(icon);
    this.tray.setToolTip('Granola');
    this.render();
  }

  setStatus(status: TrayStatus, detail = ''): void {
    this.status = status;
    this.detail = detail;
    this.render();
  }

  setPending(requests: ConfirmationRequest[]): void {
    this.pending = requests;
    this.render();
  }

  popup(): void {
    this.tray?.popUpContextMenu();
  }

  private render(): void {
    if (this.tray === undefined) return;
    const statusLabel = {
      idle: 'Idle, say the wake word',
      listening: 'Listening for the wake word',
      live: 'In conversation',
      error: 'Error',
    }[this.status];

    const items: Array<Electron.MenuItemConstructorOptions> = [
      { label: `Granola: ${statusLabel}${this.detail === '' ? '' : ` (${this.detail})`}`, enabled: false },
      { type: 'separator' },
      { label: 'Toggle listening', click: () => this.handlers.onToggleListening() },
    ];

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
      { label: 'Open logs', click: () => this.handlers.onShowLogs() },
      { label: 'Quit Granola', click: () => this.handlers.onQuit() },
    );

    this.tray.setContextMenu(Menu.buildFromTemplate(items));
  }
}
