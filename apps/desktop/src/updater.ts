import { EventEmitter } from 'node:events';

export const GITHUB_REPO_OWNER = 'handlemotion';
export const GITHUB_REPO_NAME = 'granola';
export const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
export const INITIAL_CHECK_DELAY_MS = 12_000;

export type UpdateStatus =
  | { phase: 'idle'; currentVersion: string }
  | { phase: 'checking'; currentVersion: string }
  | { phase: 'up-to-date'; currentVersion: string; checkedAt: number }
  | {
      phase: 'available';
      currentVersion: string;
      version: string;
      releaseUrl: string;
      canAutoInstall: boolean;
    }
  | {
      phase: 'downloading';
      currentVersion: string;
      version: string;
      percent: number;
      releaseUrl: string;
    }
  | {
      phase: 'downloaded';
      currentVersion: string;
      version: string;
      releaseUrl: string;
    }
  | {
      phase: 'error';
      currentVersion: string;
      message: string;
      releaseUrl: string;
    };

export interface AutoUpdaterLike extends EventEmitter {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdateControllerOptions {
  currentVersion: string;
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  autoUpdater?: AutoUpdaterLike;
  fetchImpl?: typeof fetch;
  onStatusChange: (status: UpdateStatus) => void;
  onNotify?: (title: string, body: string, onClick?: () => void) => void;
  onOpenExternal: (url: string) => Promise<void> | void;
  onBeforeQuitAndInstall?: () => void;
  checkIntervalMs?: number;
  initialDelayMs?: number;
}

/** Builds the GitHub Release URL for a Granola Desktop version tag. */
export function buildReleaseUrl(version?: string): string {
  const base = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases`;
  if (!version || version.trim() === '') {
    return `${base}/latest`;
  }
  const clean = version.trim().replace(/^(?:desktop-)?v/i, '');
  return `${base}/tag/desktop-v${clean}`;
}

/** Parses a semver tag like `desktop-v0.2.1` or `0.2.1-beta.1` into comparable parts. */
export function parseSemver(raw: string): { major: number; minor: number; patch: number; pre: string } | null {
  const cleaned = raw.trim().replace(/^(?:desktop-)?v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    pre: match[4] ?? '',
  };
}

/** Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === '') return 1;
  if (pb.pre === '') return -1;
  return pa.pre.localeCompare(pb.pre);
}

/**
 * Manages automatic background update checks, background downloads,
 * install-on-quit, and menu-bar update recommendations for Granola Desktop.
 *
 * - On signed macOS builds and all Windows builds, `electron-updater` downloads
 *   the update in the background from GitHub Releases and offers one-click
 *   "Restart to Install" in the menu bar (and auto-installs on quit).
 * - On unsigned macOS builds (where Squirrel.Mac refuses in-place replacement)
 *   or unpacked dev runs, falls back to checking the GitHub Releases API so the
 *   menu bar still recommends the new version with a one-click download link.
 */
export class UpdateController {
  private status: UpdateStatus;
  private readonly platform: NodeJS.Platform;
  private readonly fetchImpl: typeof fetch;
  private autoUpdater: AutoUpdaterLike | undefined;
  private initialTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private checking = false;
  private lastManualCheck = false;
  private notifiedVersion: string | undefined;
  private disposed = false;

  constructor(private readonly options: UpdateControllerOptions) {
    this.platform = options.platform ?? process.platform;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.status = { phase: 'idle', currentVersion: options.currentVersion };
    this.autoUpdater = options.autoUpdater;
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  start(): void {
    if (this.disposed) return;

    if (this.options.isPackaged && this.autoUpdater !== undefined) {
      this.wireAutoUpdater(this.autoUpdater);
    }

    if (!this.options.isPackaged) {
      return;
    }

    const initialDelay = this.options.initialDelayMs ?? INITIAL_CHECK_DELAY_MS;
    const intervalMs = this.options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;

    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.checkForUpdates(false);
    }, initialDelay);
    this.initialTimer.unref();

    this.pollTimer = setInterval(() => {
      void this.checkForUpdates(false);
    }, intervalMs);
    this.pollTimer.unref();
  }

  async checkForUpdates(manual = false): Promise<UpdateStatus> {
    if (this.disposed) return this.status;
    if (this.checking) return this.status;
    if (this.status.phase === 'downloaded' || this.status.phase === 'downloading') {
      return this.status;
    }

    this.checking = true;
    this.lastManualCheck = manual;
    this.setStatus({ phase: 'checking', currentVersion: this.options.currentVersion });

    try {
      if (this.options.isPackaged && this.autoUpdater !== undefined) {
        await this.autoUpdater.checkForUpdates();
        return this.status;
      }
      return await this.checkGitHubReleasesFallback(manual);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Unsigned macOS builds cannot use Squirrel.Mac in-place replacement;
      // fall back to GitHub Releases check so the user still gets a menu-bar prompt.
      if (this.isSignatureOrFeedFallbackError(message)) {
        return await this.checkGitHubReleasesFallback(manual);
      }
      this.setStatus({
        phase: 'error',
        currentVersion: this.options.currentVersion,
        message,
        releaseUrl: buildReleaseUrl(),
      });
      if (manual) {
        this.options.onNotify?.('Could not check for updates', message);
      }
      return this.status;
    } finally {
      this.checking = false;
    }
  }

  async installOrOpenUpdate(): Promise<void> {
    if (this.status.phase === 'downloaded' && this.autoUpdater !== undefined) {
      this.options.onBeforeQuitAndInstall?.();
      this.autoUpdater.quitAndInstall(false, true);
      return;
    }
    if (this.status.phase === 'available') {
      if (this.status.canAutoInstall && this.autoUpdater !== undefined) {
        try {
          await this.autoUpdater.downloadUpdate();
          return;
        } catch {
          // Fall through to opening the release page directly.
        }
      }
      await this.options.onOpenExternal(this.status.releaseUrl);
      return;
    }
    if (this.status.phase === 'error') {
      await this.options.onOpenExternal(this.status.releaseUrl);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.initialTimer !== undefined) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private setStatus(next: UpdateStatus): void {
    this.status = next;
    this.options.onStatusChange(next);
  }

  private isSignatureOrFeedFallbackError(message: string): boolean {
    const lower = message.toLowerCase();
    return (
      lower.includes('code signature') ||
      lower.includes('could not get code signature') ||
      lower.includes('app-update.yml') ||
      lower.includes('enoent') ||
      lower.includes('404')
    );
  }

  private wireAutoUpdater(updater: AutoUpdaterLike): void {
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.allowPrerelease = false;

    updater.on('checking-for-update', () => {
      if (this.disposed) return;
      this.setStatus({ phase: 'checking', currentVersion: this.options.currentVersion });
    });

    updater.on('update-available', (info: { version?: string }) => {
      if (this.disposed) return;
      const version = info?.version?.trim() || 'latest';
      const releaseUrl = buildReleaseUrl(version);
      this.setStatus({
        phase: 'available',
        currentVersion: this.options.currentVersion,
        version,
        releaseUrl,
        canAutoInstall: true,
      });
    });

    updater.on('download-progress', (progress: { percent?: number }) => {
      if (this.disposed) return;
      const version =
        this.status.phase === 'available' || this.status.phase === 'downloading'
          ? this.status.version
          : 'latest';
      const percent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)));
      this.setStatus({
        phase: 'downloading',
        currentVersion: this.options.currentVersion,
        version,
        percent,
        releaseUrl: buildReleaseUrl(version),
      });
    });

    updater.on('update-downloaded', (info: { version?: string }) => {
      if (this.disposed) return;
      const version = info?.version?.trim() || 'latest';
      const releaseUrl = buildReleaseUrl(version);
      this.setStatus({
        phase: 'downloaded',
        currentVersion: this.options.currentVersion,
        version,
        releaseUrl,
      });
      if (this.notifiedVersion !== version) {
        this.notifiedVersion = version;
        this.options.onNotify?.(
          `Granola ${version} is ready`,
          'Click here or choose "Install Update & Restart" in the menu bar.',
          () => {
            void this.installOrOpenUpdate();
          },
        );
      }
    });

    updater.on('update-not-available', () => {
      if (this.disposed) return;
      this.setStatus({
        phase: 'up-to-date',
        currentVersion: this.options.currentVersion,
        checkedAt: Date.now(),
      });
      if (this.lastManualCheck) {
        this.options.onNotify?.(
          'Granola is up to date',
          `You’re running Granola v${this.options.currentVersion}.`,
        );
      }
    });

    updater.on('error', (error: unknown) => {
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      if (this.isSignatureOrFeedFallbackError(message)) {
        void this.checkGitHubReleasesFallback(this.lastManualCheck);
        return;
      }
      this.setStatus({
        phase: 'error',
        currentVersion: this.options.currentVersion,
        message,
        releaseUrl: buildReleaseUrl(),
      });
    });
  }

  private async checkGitHubReleasesFallback(manual: boolean): Promise<UpdateStatus> {
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest`;
    try {
      const response = await this.fetchImpl(apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Granola/${this.options.currentVersion} (${this.platform})`,
        },
      });
      if (response.status === 404) {
        // No published GitHub releases yet.
        this.setStatus({
          phase: 'up-to-date',
          currentVersion: this.options.currentVersion,
          checkedAt: Date.now(),
        });
        if (manual) {
          this.options.onNotify?.(
            'Granola is up to date',
            `You’re running Granola v${this.options.currentVersion}.`,
          );
        }
        return this.status;
      }
      if (!response.ok) {
        throw new Error(`GitHub Releases returned HTTP ${response.status}`);
      }
      const data = (await response.json()) as { tag_name?: string; html_url?: string };
      const tagName = data.tag_name?.trim() ?? '';
      const latestVersion = tagName.replace(/^(?:desktop-)?v/i, '');
      const releaseUrl = data.html_url?.trim() || buildReleaseUrl(latestVersion);

      if (latestVersion !== '' && compareSemver(latestVersion, this.options.currentVersion) > 0) {
        this.setStatus({
          phase: 'available',
          currentVersion: this.options.currentVersion,
          version: latestVersion,
          releaseUrl,
          canAutoInstall: false,
        });
        if (this.notifiedVersion !== latestVersion) {
          this.notifiedVersion = latestVersion;
          this.options.onNotify?.(
            `Granola v${latestVersion} is available`,
            'Open the menu bar or click here to download the update.',
            () => {
              void this.options.onOpenExternal(releaseUrl);
            },
          );
        }
      } else {
        this.setStatus({
          phase: 'up-to-date',
          currentVersion: this.options.currentVersion,
          checkedAt: Date.now(),
        });
        if (manual) {
          this.options.onNotify?.(
            'Granola is up to date',
            `You’re running Granola v${this.options.currentVersion}.`,
          );
        }
      }
      return this.status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus({
        phase: 'error',
        currentVersion: this.options.currentVersion,
        message,
        releaseUrl: buildReleaseUrl(),
      });
      if (manual) {
        this.options.onNotify?.('Could not check for updates', message);
      }
      return this.status;
    }
  }
}
