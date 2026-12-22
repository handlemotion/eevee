import { execFile } from 'node:child_process';

/**
 * Reads which app and window the user has in front, as plain text. No screenshots.
 *
 * macOS: the frontmost app comes from `lsappinfo` (no permission prompt) and is sampled on a
 * slow timer while Eevee is in the background, so we still know what the user was looking at
 * after they switch to Eevee. Window title and browser URL are read only at intent moments
 * (sending a message, starting a call, a tool call) through AppleScript against that app.
 * Windows and Linux read the foreground window directly when Eevee is summoned.
 */

export interface ActiveWindowInfo {
  app: string;
  windowTitle?: string;
  url?: string;
  bundleId?: string;
  pid?: number;
  sampledAt: number;
}

export type ExecText = (file: string, args: string[], timeoutMs: number) => Promise<string>;

export const execText: ExecText = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });

/** Bundle ids whose AppleScript dictionary exposes the active tab's URL and title. */
const CHROMIUM_BUNDLE_IDS = new Set([
  'com.google.Chrome',
  'com.google.Chrome.beta',
  'com.google.Chrome.canary',
  'com.brave.Browser',
  'com.microsoft.edgemac',
  'company.thebrowser.Browser',
  'com.vivaldi.Vivaldi',
  'org.chromium.Chromium',
  'com.operasoftware.Opera',
]);
const SAFARI_BUNDLE_IDS = new Set(['com.apple.Safari', 'com.apple.SafariTechnologyPreview']);

export function isScriptableBrowser(bundleId: string | undefined): boolean {
  return bundleId !== undefined && (CHROMIUM_BUNDLE_IDS.has(bundleId) || SAFARI_BUNDLE_IDS.has(bundleId));
}

/**
 * Parses `lsappinfo info <ASN>` output, e.g.
 *   "Google Chrome" ASN:0x0-0x1d01d:
 *       bundleID="com.google.Chrome"
 *       pid = 715 type="Foreground" ...
 */
export function parseLsappinfo(output: string): { app: string; bundleId?: string; pid?: number } | null {
  const nameMatch = /^\s*"([^"]+)"\s+ASN:/m.exec(output) ?? /"LSDisplayName"\s*=\s*"([^"]+)"/.exec(output);
  const app = nameMatch?.[1]?.trim();
  if (!app) return null;
  const bundleId = /bundleID\s*=\s*"([^"]+)"/.exec(output)?.[1];
  const pidRaw = /\bpid\s*=\s*(\d+)/.exec(output)?.[1];
  const pid = pidRaw ? Number(pidRaw) : undefined;
  return {
    app,
    ...(bundleId && bundleId !== '[ NULL ]' ? { bundleId } : {}),
    ...(pid !== undefined && Number.isFinite(pid) ? { pid } : {}),
  };
}

/** AppleScript returning "title<newline>url" for a scriptable browser, or the front window title via System Events. */
export function buildMacDetailScript(info: { bundleId?: string; pid?: number }): string | null {
  if (info.bundleId && CHROMIUM_BUNDLE_IDS.has(info.bundleId)) {
    return [
      `tell application id "${info.bundleId}"`,
      '  if (count of windows) is 0 then return ""',
      '  set t to active tab of front window',
      '  return (title of t) & linefeed & (URL of t)',
      'end tell',
    ].join('\n');
  }
  if (info.bundleId && SAFARI_BUNDLE_IDS.has(info.bundleId)) {
    return [
      `tell application id "${info.bundleId}"`,
      '  if (count of documents) is 0 then return ""',
      '  return (name of front document) & linefeed & (URL of front document)',
      'end tell',
    ].join('\n');
  }
  if (info.pid !== undefined) {
    return [
      'tell application "System Events"',
      `  set p to first application process whose unix id is ${Math.floor(info.pid)}`,
      '  if (count of windows of p) is 0 then return ""',
      '  return name of front window of p',
      'end tell',
    ].join('\n');
  }
  return null;
}

export function parseMacDetailOutput(output: string): { windowTitle?: string; url?: string } {
  const [titleLine, urlLine] = output.replace(/\r/g, '').split('\n');
  const windowTitle = titleLine?.trim();
  const url = urlLine?.trim();
  return {
    ...(windowTitle ? { windowTitle } : {}),
    ...(url && /^(https?|file):\/\//i.test(url) ? { url } : {}),
  };
}

/** PowerShell one-liner printing "processName<TAB>pid<TAB>windowTitle" for the foreground window. */
export const WINDOWS_FOREGROUND_SCRIPT = [
  'Add-Type -Namespace EeveeFg -Name W -MemberDefinition \'',
  '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);',
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);',
  "';",
  '$h = [EeveeFg.W]::GetForegroundWindow();',
  '$sb = New-Object System.Text.StringBuilder 512;',
  '[void][EeveeFg.W]::GetWindowText($h, $sb, 512);',
  '[uint32]$fpid = 0; [void][EeveeFg.W]::GetWindowThreadProcessId($h, [ref]$fpid);',
  '$p = Get-Process -Id $fpid -ErrorAction SilentlyContinue;',
  '$name = ""; if ($p) { $name = $p.ProcessName; try { $d = $p.MainModule.FileVersionInfo.FileDescription; if ($d) { $name = $d } } catch {} };',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
  'Write-Output ("{0}`t{1}`t{2}" -f $name, $fpid, $sb.ToString())',
].join(' ');

export function parseWindowsForegroundOutput(output: string): { app: string; pid?: number; windowTitle?: string } | null {
  const line = output.replace(/\r/g, '').split('\n').find((l) => l.includes('\t'));
  if (!line) return null;
  const [name, pidRaw, ...titleParts] = line.split('\t');
  const app = name?.trim();
  if (!app) return null;
  const pid = Number(pidRaw);
  const windowTitle = titleParts.join('\t').trim();
  return {
    app,
    ...(Number.isFinite(pid) && pid > 0 ? { pid } : {}),
    ...(windowTitle ? { windowTitle } : {}),
  };
}

export interface ActiveWindowReaderDeps {
  platform: NodeJS.Platform;
  exec?: ExecText;
  now?: () => number;
}

/** Cheap read of the frontmost app. On Windows and Linux this includes the window title. */
export async function readFrontmostApp(deps: ActiveWindowReaderDeps): Promise<ActiveWindowInfo | null> {
  const exec = deps.exec ?? execText;
  const now = deps.now ?? Date.now;
  try {
    if (deps.platform === 'darwin') {
      const asn = (await exec('/usr/bin/lsappinfo', ['front'], 1_000)).trim();
      if (!asn) return null;
      const parsed = parseLsappinfo(await exec('/usr/bin/lsappinfo', ['info', asn], 1_000));
      return parsed ? { ...parsed, sampledAt: now() } : null;
    }
    if (deps.platform === 'win32') {
      const out = await exec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_FOREGROUND_SCRIPT],
        4_000,
      );
      const parsed = parseWindowsForegroundOutput(out);
      return parsed ? { ...parsed, sampledAt: now() } : null;
    }
    if (deps.platform === 'linux') {
      const out = await exec('xdotool', ['getactivewindow', 'getwindowpid', 'getwindowname'], 1_000);
      const [pidRaw, ...titleLines] = out.replace(/\r/g, '').split('\n');
      const pid = Number(pidRaw);
      const windowTitle = titleLines.join(' ').trim();
      let app = '';
      if (Number.isFinite(pid) && pid > 0) {
        app = (await exec('cat', [`/proc/${pid}/comm`], 500).catch(() => '')).trim();
      }
      if (!app && !windowTitle) return null;
      return {
        app: app || windowTitle,
        ...(Number.isFinite(pid) && pid > 0 ? { pid } : {}),
        ...(windowTitle ? { windowTitle } : {}),
        sampledAt: now(),
      };
    }
  } catch {
    return null;
  }
  return null;
}

/** macOS only: window title (and URL for scriptable browsers) of an app, even while Eevee is in front. */
export async function readMacWindowDetails(
  info: { bundleId?: string; pid?: number },
  opts: { exec?: ExecText; timeoutMs?: number } = {},
): Promise<{ windowTitle?: string; url?: string }> {
  const script = buildMacDetailScript(info);
  if (!script) return {};
  const exec = opts.exec ?? execText;
  try {
    const out = await exec('/usr/bin/osascript', ['-e', script], opts.timeoutMs ?? 1_500);
    return parseMacDetailOutput(out);
  } catch {
    return {};
  }
}

export interface ActiveWindowTrackerOptions extends ActiveWindowReaderDeps {
  /** True when one of Eevee's own windows has focus; samples taken then are ignored. */
  isOwnAppFocused: () => boolean;
  /** Matches Eevee itself (by pid, bundle id or name) so it never becomes "what the user is looking at". */
  isOwnApp: (info: ActiveWindowInfo) => boolean;
  /** Background poll interval. 0 disables polling (sample only on demand). */
  pollIntervalMs: number;
  /** Skips polling while the user has been idle this long (ms). */
  idleSkipMs?: number;
  getIdleMs?: () => number;
  readFrontmost?: (deps: ActiveWindowReaderDeps) => Promise<ActiveWindowInfo | null>;
  readDetails?: (info: { bundleId?: string; pid?: number }) => Promise<{ windowTitle?: string; url?: string }>;
}

/** Context older than this is not shared as "what the user has open right now". */
export const ACTIVE_WINDOW_STALE_MS = 10 * 60_000;

/**
 * Remembers the last app the user had in front other than Eevee. Polls only cheap text metadata
 * (never screenshots) and only while Eevee is in the background.
 */
export class ActiveWindowTracker {
  private last: ActiveWindowInfo | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private sampling: Promise<ActiveWindowInfo | null> | null = null;

  constructor(private readonly opts: ActiveWindowTrackerOptions) {}

  start(): void {
    if (this.timer || this.opts.pollIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      if (this.opts.isOwnAppFocused()) return;
      const idleSkip = this.opts.idleSkipMs ?? 0;
      if (idleSkip > 0 && (this.opts.getIdleMs?.() ?? 0) > idleSkip) return;
      void this.sample();
    }, this.opts.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Reads the frontmost app now and keeps it if it is not Eevee. Coalesces concurrent calls. */
  sample(): Promise<ActiveWindowInfo | null> {
    if (this.sampling) return this.sampling;
    const read = this.opts.readFrontmost ?? readFrontmostApp;
    this.sampling = read(this.opts)
      .then((info) => {
        if (info && !this.opts.isOwnApp(info)) {
          this.last = info;
        }
        return this.last;
      })
      .catch(() => this.last)
      .finally(() => {
        this.sampling = null;
      });
    return this.sampling;
  }

  peek(): ActiveWindowInfo | null {
    return this.last;
  }

  /**
   * What the user is looking at right now, with window title and browser URL filled in where cheap.
   * Waits at most `timeoutMs` so a chat send or call start never stalls on it.
   */
  async current(timeoutMs = 600): Promise<ActiveWindowInfo | null> {
    const work = (async () => {
      if (!this.opts.isOwnAppFocused()) {
        await this.sample();
      }
      const base = this.last;
      if (!base) return null;
      if ((this.opts.now ?? Date.now)() - base.sampledAt > ACTIVE_WINDOW_STALE_MS) return null;
      if (base.windowTitle && (base.url || !isScriptableBrowser(base.bundleId))) return base;
      const exec = this.opts.exec ?? execText;
      const readDetails =
        this.opts.readDetails ??
        (this.opts.platform === 'darwin'
          ? (i: { bundleId?: string; pid?: number }) => readMacWindowDetails(i, { exec })
          : undefined);
      if (!readDetails) return base;
      const details = await readDetails(base);
      return { ...base, ...details };
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ActiveWindowInfo | null>((resolve) => {
      timer = setTimeout(() => resolve(this.last), timeoutMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
