import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { accessSync, constants as fsConstants, createWriteStream, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const GITHUB_REPO_OWNER = 'handlemotion';
export const GITHUB_REPO_NAME = 'eevee';
export const DEFAULT_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
export const INITIAL_CHECK_DELAY_MS = 12_000;
const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
  digest?: string | null;
  sha512?: string | null;
}

export interface StagedMacUpdate {
  version: string;
  stagingDir: string;
  newAppPath: string;
  targetAppPath: string;
}

export interface MacZipInstaller {
  canInstallInPlace(): boolean;
  /** Downloads, verifies, extracts, and signs the update in the background so install is instant (1 click). */
  stageUpdate?(params: {
    asset: GitHubReleaseAsset;
    version: string;
    onProgress: (percent: number) => void;
    onExtracting: () => void;
  }): Promise<StagedMacUpdate>;
  /** Spawns the detached swapper for a pre-staged update (and optionally relaunches). */
  applyStagedUpdate?(staged: StagedMacUpdate, options?: { relaunch?: boolean }): void;
  downloadAndInstall(params: {
    asset: GitHubReleaseAsset;
    version: string;
    onProgress: (percent: number) => void;
    onExtracting: () => void;
  }): Promise<void>;
}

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
      phase: 'installing';
      currentVersion: string;
      version: string;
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
  arch?: string;
  execPath?: string;
  autoUpdater?: AutoUpdaterLike;
  macZipInstaller?: MacZipInstaller;
  fetchImpl?: typeof fetch;
  onStatusChange: (status: UpdateStatus) => void;
  onNotify?: (title: string, body: string, onClick?: () => void) => void;
  onOpenExternal: (url: string) => Promise<void> | void;
  onBeforeQuitAndInstall?: () => void;
  onQuitForInstall?: () => void;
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

/**
 * Resolves the enclosing `.app` bundle path from a packaged macOS `execPath`.
 * Returns `null` if not running inside a writable, non-translocated `.app` bundle.
 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  const match = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath);
  if (!match) return null;
  const appPath = match[1]!;
  if (appPath.startsWith('/Volumes/') || appPath.includes('/AppTranslocation/')) {
    return null;
  }
  return appPath;
}

/** Picks the best matching macOS `.zip` release asset for the given CPU architecture. */
export function selectMacZipAsset(
  assets: readonly GitHubReleaseAsset[],
  arch: string = process.arch,
): GitHubReleaseAsset | null {
  const allowedPrefix = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/download/`;
  const zips = assets.filter(
    (asset) =>
      typeof asset.name === 'string' &&
      asset.name.toLowerCase().endsWith('.zip') &&
      typeof asset.browser_download_url === 'string' &&
      asset.browser_download_url.startsWith(allowedPrefix),
  );
  if (zips.length === 0) return null;

  const lowerArch = arch.toLowerCase();
  const exactArch = zips.find((a) => {
    const n = a.name.toLowerCase();
    return n.includes(`-${lowerArch}-mac.zip`) || n.includes(`-${lowerArch}.zip`);
  });
  if (exactArch) return exactArch;

  const universal = zips.find((a) => {
    const n = a.name.toLowerCase();
    return n.includes('-universal-mac.zip') || n.includes('-universal.zip');
  });
  if (universal) return universal;

  if (lowerArch === 'x64') {
    const genericMac = zips.find((a) => {
      const n = a.name.toLowerCase();
      return n.endsWith('-mac.zip') && !n.includes('arm64');
    });
    if (genericMac) return genericMac;
  }

  return null;
}

/** Verifies a computed SHA-256 hex digest against an optional GitHub asset digest (`sha256:<hex>`). */
export function verifySha256Digest(actualHex: string, expectedDigest?: string | null): boolean {
  if (!expectedDigest || expectedDigest.trim() === '') return true;
  const match = /^sha256:([0-9a-f]{64})$/i.exec(expectedDigest.trim());
  if (!match) return false;
  return actualHex.toLowerCase() === match[1]!.toLowerCase();
}

/** Verifies a computed SHA-512 base64 digest against an optional `latest-mac.yml` `sha512` field. */
export function verifySha512Base64(actualBase64: string, expectedBase64?: string | null): boolean {
  if (!expectedBase64 || expectedBase64.trim() === '') return true;
  return actualBase64.trim() === expectedBase64.trim();
}

/**
 * Parses `electron-builder`'s `latest-mac.yml` manifest into a version and downloadable
 * GitHub Release assets. Returns `null` if the payload is not a valid manifest.
 */
export function parseLatestMacYml(
  yaml: string,
): { version: string; assets: GitHubReleaseAsset[] } | null {
  const versionMatch = /^version:\s*['"]?([^'"\r\n#]+?)['"]?\s*$/m.exec(yaml);
  const version = versionMatch?.[1]?.trim() ?? '';
  if (!version || parseSemver(version) === null) return null;

  const downloadBase = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/download/desktop-v${version}`;
  const assets: GitHubReleaseAsset[] = [];

  const lines = yaml.split(/\r?\n/);
  let inFiles = false;
  let current: { url?: string; sha512?: string; size?: number } | null = null;

  const flushCurrent = (): void => {
    if (current?.url) {
      const cleanName = current.url.replace(/^['"]|['"]$/g, '').trim();
      if (cleanName && !cleanName.includes('/') && !cleanName.includes('..')) {
        assets.push({
          name: cleanName,
          browser_download_url: `${downloadBase}/${encodeURIComponent(cleanName)}`,
          size: current.size,
          sha512: current.sha512 ?? null,
        });
      }
    }
    current = null;
  };

  for (const line of lines) {
    if (/^files:\s*$/.test(line)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^\S/.test(line) && line.trim() !== '') {
      flushCurrent();
      inFiles = false;
    }
    if (!inFiles) continue;

    const itemUrl = /^\s*-\s+url:\s*(.+)$/.exec(line);
    if (itemUrl) {
      flushCurrent();
      current = { url: itemUrl[1]!.trim() };
      continue;
    }
    if (current === null) continue;

    const shaMatch = /^\s+sha512:\s*(.+)$/.exec(line);
    if (shaMatch) {
      current.sha512 = shaMatch[1]!.replace(/^['"]|['"]$/g, '').trim();
      continue;
    }
    const sizeMatch = /^\s+size:\s*(\d+)\s*$/.exec(line);
    if (sizeMatch) {
      current.size = Number.parseInt(sizeMatch[1]!, 10);
    }
  }
  flushCurrent();

  if (assets.length === 0) {
    const pathMatch = /^path:\s*['"]?([^'"\r\n#]+?)['"]?\s*$/m.exec(yaml);
    const shaMatch = /^sha512:\s*['"]?([^'"\r\n#]+?)['"]?\s*$/m.exec(yaml);
    const fallbackName = pathMatch?.[1]?.trim() ?? '';
    if (fallbackName && !fallbackName.includes('/') && !fallbackName.includes('..')) {
      assets.push({
        name: fallbackName,
        browser_download_url: `${downloadBase}/${encodeURIComponent(fallbackName)}`,
        sha512: shaMatch?.[1]?.trim() ?? null,
      });
    }
  }

  return { version, assets };
}

function isWritableDir(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a stable local macOS code-signing identity so TCC preserves Microphone,
 * Accessibility, and Screen Recording permissions across updates (ad-hoc signatures
 * bind TCC to the binary's CDHash, which changes on every release).
 */
async function resolveStableMacSigningIdentity(targetAppPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('security', ['find-identity', '-v', '-p', 'codesigning']);
    const identities: Array<{ sha1: string; name: string }> = [];
    for (const line of stdout.split('\n')) {
      const m = /^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/i.exec(line);
      if (m) identities.push({ sha1: m[1]!, name: m[2]! });
    }
    if (identities.length === 0) {
      return '-';
    }

    // 1. Prefer the exact Authority currently signing the installed app bundle.
    const currentInfo = await execFileAsync('codesign', ['-dvv', targetAppPath])
      .then((res) => `${res.stdout}\n${res.stderr}`)
      .catch(() => '');
    const authorityMatch = /^Authority=(.+)$/m.exec(currentInfo);
    if (authorityMatch) {
      const currentAuth = authorityMatch[1]!.trim();
      const matching = identities.find((id) => id.name === currentAuth);
      if (matching) {
        return matching.sha1;
      }
    }

    // 2. Next prefer any Developer ID Application cert, then Apple Development cert.
    const devId = identities.find((id) => id.name.startsWith('Developer ID Application:'));
    if (devId) return devId.sha1;

    const appleDev = identities.find((id) => id.name.startsWith('Apple Development:'));
    if (appleDev) return appleDev.sha1;

    return identities[0]!.sha1;
  } catch {
    return '-';
  }
}

/**
 * Signs an Electron `.app` bundle inside-out (nested `.dylib`/`.so`/`.node` ->
 * frameworks & helper `.app`s -> main `.app`) so Team IDs match across all loaded
 * libraries and macOS TCC preserves Microphone/Accessibility permissions across updates.
 */
async function signMacAppInsideOut(appPath: string, identity: string): Promise<boolean> {
  const script = [
    'set -eu',
    'find "$APP" -type f \\( -name "*.dylib" -o -name "*.so" -o -name "*.node" \\) -print0 | xargs -0 -I{} codesign --force --sign "$ID" "{}"',
    'if [ -d "$APP/Contents/Frameworks" ]; then',
    '  find "$APP/Contents/Frameworks" -maxdepth 2 \\( -name "*.framework" -o -name "*.app" \\) -print0 | xargs -0 -I{} codesign --force --sign "$ID" "{}"',
    'fi',
    'codesign --force --sign "$ID" "$APP"',
    'codesign --verify "$APP"',
  ].join('\n');

  try {
    await execFileAsync('/bin/sh', ['-c', script], {
      env: { ...process.env, APP: appPath, ID: identity },
    });
    return true;
  } catch {
    return false;
  }
}

async function hasNonAdhocMacSignature(appPath: string): Promise<boolean> {
  try {
    const res = await execFileAsync('codesign', ['-dvv', appPath]);
    const info = `${res.stdout}\n${res.stderr}`;
    if (info.includes('Signature=adhoc')) return false;
    return /^Authority=Developer ID Application:/m.test(info);
  } catch {
    return false;
  }
}

function spawnMacSwapper(staged: StagedMacUpdate, relaunch: boolean): void {
  const backupAppPath = `${staged.targetAppPath}.backup-${process.pid}`;
  const swapScript = [
    'set -eu',
    'i=0',
    'while kill -0 "$OLD_PID" 2>/dev/null && [ "$i" -lt 150 ]; do sleep 0.2; i=$((i + 1)); done',
    'rm -rf "$BACKUP_APP"',
    'mv "$TARGET_APP" "$BACKUP_APP"',
    'if mv "$NEW_APP" "$TARGET_APP"; then',
    '  rm -rf "$BACKUP_APP"',
    'else',
    '  mv "$BACKUP_APP" "$TARGET_APP" || true',
    '  rm -rf "$STAGING_DIR"',
    '  exit 1',
    'fi',
    'xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true',
    ...(relaunch ? ['sleep 0.3', '/usr/bin/open "$TARGET_APP"'] : []),
    'rm -rf "$STAGING_DIR"',
  ].join('\n');

  const child = spawn('/bin/sh', ['-c', swapScript], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      OLD_PID: String(process.pid),
      TARGET_APP: staged.targetAppPath,
      NEW_APP: staged.newAppPath,
      BACKUP_APP: backupAppPath,
      STAGING_DIR: staged.stagingDir,
    },
  });
  child.unref();
}

/**
 * Default in-place macOS `.zip` updater used when Squirrel.Mac refuses an unsigned build.
 * Pre-downloads, verifies SHA-256, extracts via `ditto`, preserves a stable code-signing
 * identity so macOS keeps Microphone permissions, and swaps in <1s on 1-click restart (or quit).
 */
export function createMacZipInstaller(options: {
  execPath: string;
  isPackaged: boolean;
  fetchImpl: typeof fetch;
  currentVersion: string;
}): MacZipInstaller {
  const stageUpdate: NonNullable<MacZipInstaller['stageUpdate']> = async ({
    asset,
    version,
    onProgress,
    onExtracting,
  }) => {
    const targetAppPath = resolveMacAppBundlePath(options.execPath);
    if (targetAppPath === null || !isWritableDir(dirname(targetAppPath))) {
      throw new Error('Cannot replace app bundle in place from this location.');
    }

    const stagingDir = mkdtempSync(join(tmpdir(), 'eevee-update-'));
    const zipPath = join(stagingDir, 'update.zip');
    const extractDir = join(stagingDir, 'extracted');

    try {
      const response = await options.fetchImpl(asset.browser_download_url, {
        headers: {
          'User-Agent': `Eevee/${options.currentVersion} (darwin)`,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Download failed with HTTP ${response.status}`);
      }

      const totalBytes =
        Number.parseInt(response.headers.get('content-length') ?? '', 10) || asset.size || 0;
      const sha256Hash = createHash('sha256');
      const sha512Hash = createHash('sha512');
      const out = createWriteStream(zipPath);

      let downloaded = 0;
      let lastPercent = -1;

      try {
        if (response.body) {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              sha256Hash.update(value);
              sha512Hash.update(value);
              if (!out.write(value)) {
                await new Promise<void>((resolve) => out.once('drain', resolve));
              }
              downloaded += value.byteLength;
              if (totalBytes > 0) {
                const percent = Math.max(0, Math.min(100, Math.round((downloaded / totalBytes) * 100)));
                if (percent !== lastPercent) {
                  lastPercent = percent;
                  onProgress(percent);
                }
              }
            }
          }
        } else {
          const buf = Buffer.from(await response.arrayBuffer());
          sha256Hash.update(buf);
          sha512Hash.update(buf);
          out.write(buf);
          onProgress(100);
        }
        await new Promise<void>((resolve, reject) => {
          out.end(() => resolve());
          out.on('error', reject);
        });
      } catch (err) {
        out.destroy();
        throw err;
      }

      const actualSha256 = sha256Hash.digest('hex');
      if (!verifySha256Digest(actualSha256, asset.digest)) {
        throw new Error('Downloaded update failed SHA-256 checksum verification.');
      }
      const actualSha512 = sha512Hash.digest('base64');
      if (!verifySha512Base64(actualSha512, asset.sha512)) {
        throw new Error('Downloaded update failed SHA-512 checksum verification.');
      }

      onExtracting();
      await execFileAsync('ditto', ['-xk', zipPath, extractDir]);
      rmSync(zipPath, { force: true });

      const entries = readdirSync(extractDir);
      const appName = entries.find((entry) => entry.endsWith('.app'));
      if (!appName) {
        throw new Error('Downloaded archive did not contain a macOS .app bundle.');
      }
      const newAppPath = join(extractDir, appName);

      // Strip quarantine attribute if present.
      await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', newAppPath]).catch(() => undefined);

      // Keep official Developer ID signatures untouched; otherwise re-sign inside-out with a stable
      // local keychain identity so Team IDs match across all dylibs and macOS TCC preserves permissions.
      const alreadySigned = await hasNonAdhocMacSignature(newAppPath);
      if (!alreadySigned) {
        const identity = await resolveStableMacSigningIdentity(targetAppPath);
        const signed = await signMacAppInsideOut(newAppPath, identity);
        if (!signed && identity !== '-') {
          await signMacAppInsideOut(newAppPath, '-');
        }
      }

      return { version, stagingDir, newAppPath, targetAppPath };
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }
  };

  return {
    canInstallInPlace(): boolean {
      if (!options.isPackaged) return false;
      const appPath = resolveMacAppBundlePath(options.execPath);
      if (appPath === null) return false;
      return isWritableDir(dirname(appPath));
    },

    stageUpdate,

    applyStagedUpdate(staged, opts) {
      spawnMacSwapper(staged, opts?.relaunch !== false);
    },

    async downloadAndInstall(params): Promise<void> {
      const staged = await stageUpdate(params);
      spawnMacSwapper(staged, true);
    },
  };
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
 * install-on-quit, and menu-bar update recommendations for Eevee Desktop.
 *
 * - On macOS, checks `latest-mac.yml` on GitHub Releases (falling back to the
 *   GitHub Releases API), pre-downloads and verifies the `.zip` in the background,
 *   preserves official Developer ID signatures (or signs inside-out if unsigned),
 *   and atomically swaps + relaunches the `.app` in place on click (or on quit).
 *   Squirrel.Mac is bypassed on macOS so signature transitions or ShipIt hiccups
 *   never regress the updater to opening GitHub in a browser.
 * - On Windows, `electron-updater` downloads the NSIS update in the background
 *   and offers one-click "Restart to Install" (and auto-installs on quit).
 */
export class UpdateController {
  private status: UpdateStatus;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private autoUpdater: AutoUpdaterLike | undefined;
  private readonly macZipInstaller: MacZipInstaller | undefined;
  private pendingMacAsset: { version: string; releaseUrl: string; asset: GitHubReleaseAsset } | undefined;
  private stagedMacUpdate: StagedMacUpdate | undefined;
  private stagedMacApplied = false;
  private installAfterAutoDownload = false;
  private initialTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private checking = false;
  private installingMac = false;
  private lastManualCheck = false;
  private notifiedVersion: string | undefined;
  private disposed = false;

  constructor(private readonly options: UpdateControllerOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.status = { phase: 'idle', currentVersion: options.currentVersion };
    this.autoUpdater = options.autoUpdater;
    this.macZipInstaller =
      options.macZipInstaller ??
      (this.platform === 'darwin'
        ? createMacZipInstaller({
            execPath: options.execPath ?? process.execPath,
            isPackaged: options.isPackaged,
            fetchImpl: this.fetchImpl,
            currentVersion: options.currentVersion,
          })
        : undefined);
  }

  private shouldUseMacZipUpdater(): boolean {
    return this.platform === 'darwin' && this.macZipInstaller !== undefined;
  }

  getStatus(): UpdateStatus {
    return this.status;
  }

  start(): void {
    if (this.disposed) return;

    if (this.options.isPackaged && !this.shouldUseMacZipUpdater() && this.autoUpdater !== undefined) {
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
    if (
      this.status.phase === 'downloaded' ||
      this.status.phase === 'downloading' ||
      this.status.phase === 'installing'
    ) {
      return this.status;
    }

    this.checking = true;
    this.lastManualCheck = manual;
    this.setStatus({ phase: 'checking', currentVersion: this.options.currentVersion });

    try {
      if (this.shouldUseMacZipUpdater()) {
        return await this.checkMacUpdates(manual);
      }
      if (this.options.isPackaged && this.autoUpdater !== undefined) {
        await this.autoUpdater.checkForUpdates();
        return this.status;
      }
      return await this.checkGitHubReleasesFallback(manual);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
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
    if (this.status.phase === 'downloaded') {
      if (this.stagedMacUpdate !== undefined && this.macZipInstaller?.applyStagedUpdate) {
        this.stagedMacApplied = true;
        this.macZipInstaller.applyStagedUpdate(this.stagedMacUpdate, { relaunch: true });
        this.options.onBeforeQuitAndInstall?.();
        this.options.onQuitForInstall?.();
        return;
      }
      if (this.autoUpdater !== undefined) {
        this.options.onBeforeQuitAndInstall?.();
        this.autoUpdater.quitAndInstall(true, true);
        return;
      }
    }
    if (this.status.phase === 'available') {
      if (this.pendingMacAsset !== undefined && this.macZipInstaller?.canInstallInPlace()) {
        await this.runMacSelfUpdate(this.pendingMacAsset);
        return;
      }
      if (this.shouldUseMacZipUpdater() && this.macZipInstaller?.canInstallInPlace()) {
        const refreshed = await this.checkForUpdates(true);
        if (refreshed.phase === 'available' && this.pendingMacAsset !== undefined) {
          await this.runMacSelfUpdate(this.pendingMacAsset);
        }
        return;
      }
      if (this.status.canAutoInstall && this.autoUpdater !== undefined) {
        this.installAfterAutoDownload = true;
        try {
          await this.autoUpdater.downloadUpdate();
        } catch (error) {
          this.installAfterAutoDownload = false;
          const message = error instanceof Error ? error.message : String(error);
          this.setStatus({
            phase: 'error',
            currentVersion: this.options.currentVersion,
            message,
            releaseUrl: this.status.releaseUrl,
          });
        }
        return;
      }
      await this.options.onOpenExternal(this.status.releaseUrl);
      return;
    }
    if (this.status.phase === 'error') {
      if (this.pendingMacAsset !== undefined && this.macZipInstaller?.canInstallInPlace()) {
        await this.runMacSelfUpdate(this.pendingMacAsset);
        return;
      }
      const refreshed = await this.checkForUpdates(true);
      if (
        refreshed.phase === 'available' &&
        this.pendingMacAsset !== undefined &&
        this.macZipInstaller?.canInstallInPlace()
      ) {
        await this.runMacSelfUpdate(this.pendingMacAsset);
      }
    }
  }

  /** Applies any pre-downloaded macOS update silently when the user quits Eevee. */
  applyPendingUpdateOnQuit(): void {
    if (
      !this.stagedMacApplied &&
      this.stagedMacUpdate !== undefined &&
      this.macZipInstaller?.applyStagedUpdate
    ) {
      this.stagedMacApplied = true;
      this.macZipInstaller.applyStagedUpdate(this.stagedMacUpdate, { relaunch: false });
    }
  }

  private async stageMacUpdateInBackground(target: {
    version: string;
    releaseUrl: string;
    asset: GitHubReleaseAsset;
  }): Promise<void> {
    if (this.installingMac || !this.macZipInstaller?.stageUpdate) return;
    this.installingMac = true;
    this.setStatus({
      phase: 'downloading',
      currentVersion: this.options.currentVersion,
      version: target.version,
      percent: 0,
      releaseUrl: target.releaseUrl,
    });

    try {
      const staged = await this.macZipInstaller.stageUpdate({
        asset: target.asset,
        version: target.version,
        onProgress: (percent) => {
          if (this.disposed) return;
          this.setStatus({
            phase: 'downloading',
            currentVersion: this.options.currentVersion,
            version: target.version,
            percent,
            releaseUrl: target.releaseUrl,
          });
        },
        onExtracting: () => {
          if (this.disposed) return;
          this.setStatus({
            phase: 'installing',
            currentVersion: this.options.currentVersion,
            version: target.version,
            releaseUrl: target.releaseUrl,
          });
        },
      });
      if (this.disposed) return;
      this.stagedMacUpdate = staged;
      this.stagedMacApplied = false;
      this.setStatus({
        phase: 'downloaded',
        currentVersion: this.options.currentVersion,
        version: target.version,
        releaseUrl: target.releaseUrl,
      });
      if (this.notifiedVersion !== target.version) {
        this.notifiedVersion = target.version;
        this.options.onNotify?.(
          `Eevee v${target.version} is ready`,
          'Click to restart & update now (or it installs automatically on quit).',
          () => {
            void this.installOrOpenUpdate();
          },
        );
      }
    } catch {
      if (this.disposed) return;
      // Fall back cleanly to manual 1-click retry if background staging fails.
      this.setStatus({
        phase: 'available',
        currentVersion: this.options.currentVersion,
        version: target.version,
        releaseUrl: target.releaseUrl,
        canAutoInstall: true,
      });
    } finally {
      this.installingMac = false;
    }
  }

  private async runMacSelfUpdate(target: {
    version: string;
    releaseUrl: string;
    asset: GitHubReleaseAsset;
  }): Promise<void> {
    if (this.installingMac || this.macZipInstaller === undefined) return;
    this.installingMac = true;
    this.setStatus({
      phase: 'downloading',
      currentVersion: this.options.currentVersion,
      version: target.version,
      percent: 0,
      releaseUrl: target.releaseUrl,
    });

    try {
      await this.macZipInstaller.downloadAndInstall({
        asset: target.asset,
        version: target.version,
        onProgress: (percent) => {
          if (this.disposed) return;
          this.setStatus({
            phase: 'downloading',
            currentVersion: this.options.currentVersion,
            version: target.version,
            percent,
            releaseUrl: target.releaseUrl,
          });
        },
        onExtracting: () => {
          if (this.disposed) return;
          this.setStatus({
            phase: 'installing',
            currentVersion: this.options.currentVersion,
            version: target.version,
            releaseUrl: target.releaseUrl,
          });
        },
      });
      this.options.onBeforeQuitAndInstall?.();
      this.options.onQuitForInstall?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus({
        phase: 'error',
        currentVersion: this.options.currentVersion,
        message,
        releaseUrl: target.releaseUrl,
      });
      this.options.onNotify?.(
        `Could not install Eevee v${target.version}`,
        `${message} Click to try again.`,
        () => {
          void this.installOrOpenUpdate();
        },
      );
    } finally {
      this.installingMac = false;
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
      if (this.installAfterAutoDownload) {
        this.installAfterAutoDownload = false;
        this.options.onBeforeQuitAndInstall?.();
        updater.quitAndInstall(true, true);
        return;
      }
      if (this.notifiedVersion !== version) {
        this.notifiedVersion = version;
        this.options.onNotify?.(
          `Eevee ${version} is ready`,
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
          'Eevee is up to date',
          `You’re running Eevee v${this.options.currentVersion}.`,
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

  private async fetchLatestMacManifest(): Promise<{
    version: string;
    releaseUrl: string;
    assets: GitHubReleaseAsset[];
  } | null> {
    const manifestUrl = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest/download/latest-mac.yml`;
    try {
      const response = await this.fetchImpl(manifestUrl, {
        headers: {
          'User-Agent': `Eevee/${this.options.currentVersion} (${this.platform})`,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const text = await response.text();
      const parsed = parseLatestMacYml(text);
      if (parsed === null) return null;
      return {
        version: parsed.version,
        releaseUrl: buildReleaseUrl(parsed.version),
        assets: parsed.assets,
      };
    } catch {
      return null;
    }
  }

  private async checkMacUpdates(manual: boolean): Promise<UpdateStatus> {
    const manifest = await this.fetchLatestMacManifest();
    if (manifest !== null) {
      return this.applyMacReleaseCandidate(manifest, manual);
    }
    return this.checkGitHubReleasesFallback(manual);
  }

  private applyMacReleaseCandidate(
    candidate: { version: string; releaseUrl: string; assets: GitHubReleaseAsset[] },
    manual: boolean,
  ): UpdateStatus {
    const { version: latestVersion, releaseUrl, assets } = candidate;

    if (latestVersion !== '' && compareSemver(latestVersion, this.options.currentVersion) > 0) {
      const macZipAsset = selectMacZipAsset(assets, this.arch);
      if (macZipAsset === null) {
        // Release tag exists, but CI has not finished uploading the macOS `.zip` asset yet.
        // Do not offer a broken update that would open GitHub in the browser; wait for the next poll.
        this.pendingMacAsset = undefined;
        this.setStatus({
          phase: 'up-to-date',
          currentVersion: this.options.currentVersion,
          checkedAt: Date.now(),
        });
        if (manual) {
          this.options.onNotify?.(
            'Eevee is up to date',
            `You’re running Eevee v${this.options.currentVersion}.`,
          );
        }
        return this.status;
      }

      const canAutoInstall = this.macZipInstaller?.canInstallInPlace() ?? false;
      this.pendingMacAsset = canAutoInstall
        ? { version: latestVersion, releaseUrl, asset: macZipAsset }
        : undefined;

      if (canAutoInstall && this.stagedMacUpdate?.version === latestVersion) {
        this.setStatus({
          phase: 'downloaded',
          currentVersion: this.options.currentVersion,
          version: latestVersion,
          releaseUrl,
        });
        return this.status;
      }

      if (canAutoInstall && this.macZipInstaller?.stageUpdate && this.pendingMacAsset) {
        // Pre-download & stage in the background so updating is 1 click (or 0 clicks on quit).
        void this.stageMacUpdateInBackground(this.pendingMacAsset);
        return this.status;
      }

      this.setStatus({
        phase: 'available',
        currentVersion: this.options.currentVersion,
        version: latestVersion,
        releaseUrl,
        canAutoInstall,
      });
      if (this.notifiedVersion !== latestVersion) {
        this.notifiedVersion = latestVersion;
        this.options.onNotify?.(
          `Eevee v${latestVersion} is available`,
          canAutoInstall
            ? `Click here or choose "Update to v${latestVersion}" in the menu bar.`
            : 'Open the menu bar or click here to download the update.',
          () => {
            if (canAutoInstall) {
              void this.installOrOpenUpdate();
            } else {
              void this.options.onOpenExternal(releaseUrl);
            }
          },
        );
      }
      return this.status;
    }

    this.pendingMacAsset = undefined;
    this.setStatus({
      phase: 'up-to-date',
      currentVersion: this.options.currentVersion,
      checkedAt: Date.now(),
    });
    if (manual) {
      this.options.onNotify?.(
        'Eevee is up to date',
        `You’re running Eevee v${this.options.currentVersion}.`,
      );
    }
    return this.status;
  }

  private async checkGitHubReleasesFallback(manual: boolean): Promise<UpdateStatus> {
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest`;
    try {
      const response = await this.fetchImpl(apiUrl, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `Eevee/${this.options.currentVersion} (${this.platform})`,
        },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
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
            'Eevee is up to date',
            `You’re running Eevee v${this.options.currentVersion}.`,
          );
        }
        return this.status;
      }
      if (!response.ok) {
        throw new Error(`GitHub Releases returned HTTP ${response.status}`);
      }
      const data = (await response.json()) as {
        tag_name?: string;
        html_url?: string;
        assets?: GitHubReleaseAsset[];
      };
      const tagName = data.tag_name?.trim() ?? '';
      const latestVersion = tagName.replace(/^(?:desktop-)?v/i, '');
      const releaseUrl = data.html_url?.trim() || buildReleaseUrl(latestVersion);
      const assets = Array.isArray(data.assets) ? data.assets : [];

      if (this.platform === 'darwin') {
        return this.applyMacReleaseCandidate({ version: latestVersion, releaseUrl, assets }, manual);
      }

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
            `Eevee v${latestVersion} is available`,
            'Open the menu bar or click here to download the update.',
            () => {
              void this.options.onOpenExternal(releaseUrl);
            },
          );
        }
      } else {
        this.pendingMacAsset = undefined;
        this.setStatus({
          phase: 'up-to-date',
          currentVersion: this.options.currentVersion,
          checkedAt: Date.now(),
        });
        if (manual) {
          this.options.onNotify?.(
            'Eevee is up to date',
            `You’re running Eevee v${this.options.currentVersion}.`,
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
