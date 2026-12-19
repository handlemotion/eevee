import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BackendHealthStatus, SettingsTab, WakeWordEngineState } from './bridge.js';
import type { McpServerStatus, McpServerUpsertInput } from './mcp/types.js';
import type { ApiKeyStatus, UserSettings } from './secrets.js';

export interface NativeSettingsSnapshot {
  settings: UserSettings;
  apiKey: ApiKeyStatus;
  wakeWord: WakeWordEngineState;
  mcpServers: McpServerStatus[];
  shortcutLabel: string;
  appVersion: string;
}

export interface NativeSettingsHandlers {
  getSnapshot: () => NativeSettingsSnapshot;
  onUpdateSettings: (patch: Partial<UserSettings>) => UserSettings;
  onSaveApiKey: (apiKey: string) => Promise<{ ok: boolean; error?: string }>;
  onClearApiKey: () => void;
  onSaveMcpServer: (input: McpServerUpsertInput) => Promise<{ ok: boolean; error?: string }>;
  onToggleMcpServer: (id: string, enabled: boolean) => Promise<void>;
  onRefreshMcpServer: (id: string) => Promise<void>;
  onStartMcpOAuth: (id: string) => Promise<void>;
  onCancelMcpOAuth: (id: string) => void;
  onSignOutMcpOAuth: (id: string) => Promise<void>;
  onRemoveMcpServer: (id: string) => Promise<void>;
  onToggleMcpTool: (serverId: string, toolName: string, enabled: boolean) => void;
  onTestWake: () => void;
  onEnsureWakeModel: () => Promise<void>;
  onCheckBackendHealth: (url?: string) => Promise<BackendHealthStatus>;
  onQuit: () => void;
}

interface IncomingMessage {
  type: string;
  requestId?: string;
  patch?: Partial<UserSettings>;
  apiKey?: string;
  server?: McpServerUpsertInput;
  serverId?: string;
  toolName?: string;
  enabled?: boolean;
  backendUrl?: string;
}

/**
 * Resolves the bundled native SwiftUI Settings helper binary on macOS.
 */
export function resolveNativeSettingsBinary(appRootDir: string, resourcesPath: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const candidates = [
    join(resourcesPath, 'native', 'GranolaSettings.app', 'Contents', 'MacOS', 'GranolaSettings'),
    join(resourcesPath, 'native', 'GranolaSettings'),
    join(appRootDir, '..', 'assets', 'native', 'GranolaSettings.app', 'Contents', 'MacOS', 'GranolaSettings'),
    join(appRootDir, '..', 'assets', 'native', 'GranolaSettings'),
    join(appRootDir, '..', 'native', 'GranolaSettings', '.build', 'release', 'GranolaSettings'),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Controls the native SwiftUI macOS System Settings window helper over
 * newline-delimited JSON on stdin/stdout so it shares the Electron main
 * process's Keychain secrets, MCP connections, and live wake-word state.
 */
export class NativeSettingsController {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = '';
  private ready = false;
  private pendingNavigate: { pane?: SettingsTab; show: boolean } | undefined;

  constructor(
    private readonly binaryPath: string,
    private readonly handlers: NativeSettingsHandlers,
  ) {}

  show(pane: SettingsTab = 'general'): void {
    this.pendingNavigate = { pane, show: true };
    if (this.proc === undefined) {
      this.spawnHelper(pane);
      return;
    }
    if (this.ready) {
      this.send({
        type: 'navigate',
        pane,
        show: true,
        snapshot: this.handlers.getSnapshot(),
      });
      this.pendingNavigate = undefined;
    }
  }

  pushSnapshot(): void {
    if (this.proc === undefined || !this.ready) return;
    this.send({
      type: 'snapshot',
      snapshot: this.handlers.getSnapshot(),
    });
  }

  dispose(): void {
    if (this.proc === undefined) return;
    const proc = this.proc;
    this.proc = undefined;
    this.ready = false;
    try {
      this.sendTo(proc, { type: 'quit' });
      proc.stdin.end();
    } catch {
      // Already exited.
    }
    const timer = setTimeout(() => {
      if (!proc.killed) proc.kill('SIGTERM');
    }, 600);
    timer.unref();
  }

  private spawnHelper(initialPane: SettingsTab): void {
    const proc = spawn(this.binaryPath, ['--pane', initialPane], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    this.proc = proc;
    this.ready = false;
    this.stdoutBuffer = '';

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      let idx = this.stdoutBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        idx = this.stdoutBuffer.indexOf('\n');
        if (line === '' || !line.startsWith('{')) continue;
        try {
          const msg = JSON.parse(line) as IncomingMessage;
          void this.handleMessage(msg);
        } catch {
          // Ignore non-JSON log lines.
        }
      }
    });

    proc.on('close', () => {
      this.proc = undefined;
      this.ready = false;
    });

    proc.on('error', () => {
      this.proc = undefined;
      this.ready = false;
    });
  }

  private send(payload: Record<string, unknown>): void {
    if (this.proc === undefined) return;
    this.sendTo(this.proc, payload);
  }

  private sendTo(proc: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
    if (proc.killed || !proc.stdin.writable) return;
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private async handleMessage(msg: IncomingMessage): Promise<void> {
    switch (msg.type) {
      case 'ready': {
        this.ready = true;
        const nav = this.pendingNavigate;
        this.pendingNavigate = undefined;
        this.send({
          type: 'navigate',
          pane: nav?.pane ?? 'general',
          show: nav?.show ?? true,
          snapshot: this.handlers.getSnapshot(),
        });
        break;
      }
      case 'updateSettings': {
        if (msg.patch) {
          this.handlers.onUpdateSettings(msg.patch);
          this.pushSnapshot();
        }
        break;
      }
      case 'saveApiKey': {
        const result = await this.handlers.onSaveApiKey(msg.apiKey ?? '');
        this.send({
          type: 'saveApiKeyResult',
          requestId: msg.requestId,
          ok: result.ok,
          error: result.error,
          snapshot: this.handlers.getSnapshot(),
        });
        break;
      }
      case 'clearApiKey': {
        this.handlers.onClearApiKey();
        this.pushSnapshot();
        break;
      }
      case 'saveMcpServer': {
        if (!msg.server) break;
        const result = await this.handlers.onSaveMcpServer(msg.server);
        this.send({
          type: 'saveMcpServerResult',
          requestId: msg.requestId,
          ok: result.ok,
          error: result.error,
          snapshot: this.handlers.getSnapshot(),
        });
        break;
      }
      case 'toggleMcpServer': {
        if (msg.serverId !== undefined && typeof msg.enabled === 'boolean') {
          await this.handlers.onToggleMcpServer(msg.serverId, msg.enabled);
          this.pushSnapshot();
        }
        break;
      }
      case 'refreshMcpServer': {
        if (msg.serverId !== undefined) {
          await this.handlers.onRefreshMcpServer(msg.serverId);
          this.pushSnapshot();
        }
        break;
      }
      case 'startMcpOAuth': {
        if (msg.serverId !== undefined) {
          void this.handlers.onStartMcpOAuth(msg.serverId).then(() => {
            this.pushSnapshot();
          });
        }
        break;
      }
      case 'cancelMcpOAuth': {
        if (msg.serverId !== undefined) {
          this.handlers.onCancelMcpOAuth(msg.serverId);
          this.pushSnapshot();
        }
        break;
      }
      case 'signOutMcpOAuth': {
        if (msg.serverId !== undefined) {
          await this.handlers.onSignOutMcpOAuth(msg.serverId);
          this.pushSnapshot();
        }
        break;
      }
      case 'removeMcpServer': {
        if (msg.serverId !== undefined) {
          await this.handlers.onRemoveMcpServer(msg.serverId);
          this.pushSnapshot();
        }
        break;
      }
      case 'toggleMcpTool': {
        if (msg.serverId !== undefined && msg.toolName !== undefined && typeof msg.enabled === 'boolean') {
          this.handlers.onToggleMcpTool(msg.serverId, msg.toolName, msg.enabled);
          this.pushSnapshot();
        }
        break;
      }
      case 'testWake': {
        this.handlers.onTestWake();
        break;
      }
      case 'ensureWakeModel': {
        await this.handlers.onEnsureWakeModel();
        this.pushSnapshot();
        break;
      }
      case 'checkBackendHealth': {
        const backendHealth = await this.handlers.onCheckBackendHealth(msg.backendUrl);
        this.send({
          type: 'backendHealthResult',
          backendHealth,
          snapshot: this.handlers.getSnapshot(),
        });
        break;
      }
      case 'quit': {
        this.handlers.onQuit();
        break;
      }
      default:
        break;
    }
  }
}
