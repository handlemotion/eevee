import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveInteractionTool } from '../live/interactions.js';
import { maskApiKey, type SecretCipher } from '../secrets.js';
import { buildQualifiedToolName, McpClient, sanitizeSchemaForGemini } from './client.js';
import type {
  McpDiscoveredTool,
  McpRawTool,
  McpServerConfig,
  McpServerSecret,
  McpServerStatus,
  McpServerUpsertInput,
  McpToolExecutionResult,
} from './types.js';

interface StoredSecretsEnvelope {
  version: 1;
  mode: 'safeStorage' | 'plain';
  payload: string;
}

interface RuntimeServerEntry {
  config: McpServerConfig;
  state: McpServerStatus['state'];
  error?: string;
  serverInfo?: { name?: string; version?: string };
  rawTools: McpRawTool[];
  discoveredTools: McpDiscoveredTool[];
  lastConnectedAt?: string;
  client?: McpClient;
}

interface ToolRoute {
  serverId: string;
  toolName: string;
  qualifiedName: string;
}

export interface McpGeminiToolset {
  declarations: LiveInteractionTool[];
  contextHint: string;
  connectedServerCount: number;
  enabledToolCount: number;
}

export interface McpManagerOptions {
  userDataDir: string;
  cipher: SecretCipher;
  fetchImpl?: typeof fetch;
  onChange?: (statuses: McpServerStatus[]) => void;
}

function generateServerId(name: string, existingIds: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'mcp-server';
  let id = base;
  let counter = 2;
  while (existingIds.has(id)) {
    id = `${base}-${counter}`;
    counter += 1;
  }
  return id;
}

/**
 * Manages user-configured MCP servers in the Electron main process:
 * - Persists server configs in `mcp-servers.json` (0600)
 * - Encrypts bearer tokens, API keys, and stdio env vars in `mcp-secrets.enc.json` (0600)
 * - Connects enabled servers, discovers tools, and routes Gemini Live function calls
 */
export class McpManager {
  private readonly serversPath: string;
  private readonly secretsPath: string;
  private readonly entries = new Map<string, RuntimeServerEntry>();
  private readonly secrets = new Map<string, McpServerSecret>();
  private readonly routeMap = new Map<string, ToolRoute>();

  constructor(private readonly options: McpManagerOptions) {
    mkdirSync(options.userDataDir, { recursive: true });
    this.serversPath = join(options.userDataDir, 'mcp-servers.json');
    this.secretsPath = join(options.userDataDir, 'mcp-secrets.enc.json');
    this.loadFromDisk();
    this.rebuildToolRoutes();
  }

  private loadFromDisk(): void {
    if (existsSync(this.serversPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.serversPath, 'utf8')) as unknown;
        if (Array.isArray(parsed)) {
          for (const raw of parsed) {
            const cfg = this.sanitizeConfig(raw as McpServerConfig);
            if (cfg === null) continue;
            this.entries.set(cfg.id, {
              config: cfg,
              state: 'disconnected',
              rawTools: [],
              discoveredTools: [],
            });
          }
        }
      } catch {
        // Ignore corrupt config file and start clean.
      }
    }

    if (existsSync(this.secretsPath)) {
      try {
        const envelope = JSON.parse(readFileSync(this.secretsPath, 'utf8')) as StoredSecretsEnvelope;
        const buf = Buffer.from(envelope.payload, 'base64');
        const json =
          envelope.mode === 'safeStorage'
            ? this.options.cipher.isEncryptionAvailable()
              ? this.options.cipher.decryptString(buf)
              : ''
            : buf.toString('utf8');
        if (json.trim() !== '') {
          const parsed = JSON.parse(json) as Record<string, McpServerSecret>;
          for (const [id, secret] of Object.entries(parsed)) {
            if (secret && typeof secret === 'object') {
              this.secrets.set(id, secret);
            }
          }
        }
      } catch {
        // Undecryptable or corrupt secrets file; user can re-enter credentials.
      }
    }
  }

  private persistConfigs(): void {
    const list = [...this.entries.values()].map((e) => e.config);
    writeFileSync(this.serversPath, `${JSON.stringify(list, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.serversPath, 0o600);
    } catch {
      // Best-effort.
    }
  }

  private persistSecrets(): void {
    const obj: Record<string, McpServerSecret> = {};
    for (const [id, secret] of this.secrets.entries()) {
      const hasToken = typeof secret.authToken === 'string' && secret.authToken.trim() !== '';
      const hasEnv = secret.env !== undefined && Object.keys(secret.env).length > 0;
      if (hasToken || hasEnv) {
        obj[id] = {
          ...(hasToken ? { authToken: secret.authToken!.trim() } : {}),
          ...(hasEnv ? { env: { ...secret.env } } : {}),
        };
      }
    }
    const plain = JSON.stringify(obj);
    const useSafeStorage = this.options.cipher.isEncryptionAvailable();
    const payload = useSafeStorage
      ? this.options.cipher.encryptString(plain).toString('base64')
      : Buffer.from(plain, 'utf8').toString('base64');

    const envelope: StoredSecretsEnvelope = {
      version: 1,
      mode: useSafeStorage ? 'safeStorage' : 'plain',
      payload,
    };

    writeFileSync(this.secretsPath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.secretsPath, 0o600);
    } catch {
      // Best-effort.
    }
  }

  private sanitizeConfig(raw: Partial<McpServerConfig>): McpServerConfig | null {
    if (!raw || typeof raw.id !== 'string' || raw.id.trim() === '') return null;
    const name = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : raw.id.trim();
    const transport = raw.transport === 'stdio' ? 'stdio' : 'http';
    const disabledTools = Array.isArray(raw.disabledTools)
      ? [...new Set(raw.disabledTools.filter((t): t is string => typeof t === 'string' && t.trim() !== ''))]
      : [];

    if (transport === 'http') {
      const url = typeof raw.url === 'string' ? raw.url.trim() : '';
      return {
        id: raw.id.trim(),
        name,
        transport,
        enabled: raw.enabled !== false,
        url,
        ...(typeof raw.authHeaderName === 'string' && raw.authHeaderName.trim() !== ''
          ? { authHeaderName: raw.authHeaderName.trim() }
          : {}),
        ...(disabledTools.length > 0 ? { disabledTools } : {}),
      };
    }

    const command = typeof raw.command === 'string' ? raw.command.trim() : '';
    const args = Array.isArray(raw.args)
      ? raw.args.filter((a): a is string => typeof a === 'string')
      : [];
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : undefined;
    return {
      id: raw.id.trim(),
      name,
      transport,
      enabled: raw.enabled !== false,
      command,
      args,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(disabledTools.length > 0 ? { disabledTools } : {}),
    };
  }

  private rebuildToolRoutes(): void {
    this.routeMap.clear();
    const usedNames = new Set<string>(['end_call']);

    for (const entry of this.entries.values()) {
      const disabled = new Set(entry.config.disabledTools ?? []);
      const discovered: McpDiscoveredTool[] = [];

      for (const rawTool of entry.rawTools) {
        const qualifiedName = buildQualifiedToolName(entry.config.name, rawTool.name, usedNames);
        const enabled = entry.config.enabled && !disabled.has(rawTool.name);
        const readOnlyHint = rawTool.annotations?.readOnlyHint === true;
        const destructiveHint = rawTool.annotations?.destructiveHint === true;
        const schema = sanitizeSchemaForGemini(rawTool.inputSchema);

        discovered.push({
          name: rawTool.name,
          qualifiedName,
          description: (rawTool.description ?? '').trim() || `Tool "${rawTool.name}" from ${entry.config.name}`,
          inputSchema: schema,
          readOnlyHint,
          destructiveHint,
          enabled,
        });

        if (entry.state === 'connected' && enabled) {
          this.routeMap.set(qualifiedName, {
            serverId: entry.config.id,
            toolName: rawTool.name,
            qualifiedName,
          });
        }
      }

      entry.discoveredTools = discovered;
    }
  }

  private toStatus(entry: RuntimeServerEntry): McpServerStatus {
    const secret = this.secrets.get(entry.config.id);
    const hasToken = typeof secret?.authToken === 'string' && secret.authToken.trim() !== '';
    const envKeys = secret?.env ? Object.keys(secret.env).sort() : [];
    const secretConfigured = hasToken || envKeys.length > 0;
    return {
      config: { ...entry.config, ...(entry.config.args ? { args: [...entry.config.args] } : {}) },
      state: entry.state,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.serverInfo !== undefined ? { serverInfo: { ...entry.serverInfo } } : {}),
      tools: entry.discoveredTools.map((t) => ({ ...t })),
      ...(entry.lastConnectedAt !== undefined ? { lastConnectedAt: entry.lastConnectedAt } : {}),
      secretConfigured,
      maskedSecret: hasToken ? maskApiKey(secret!.authToken!) : envKeys.length > 0 ? `${envKeys.length} env var${envKeys.length === 1 ? '' : 's'}` : null,
      envKeys,
    };
  }

  private emitChange(): void {
    this.options.onChange?.(this.listStatuses());
  }

  listStatuses(): McpServerStatus[] {
    return [...this.entries.values()].map((entry) => this.toStatus(entry));
  }

  getSummaryCounts(): { serverCount: number; connectedCount: number; enabledToolCount: number } {
    let connectedCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.config.enabled && entry.state === 'connected') {
        connectedCount += 1;
      }
    }
    return {
      serverCount: this.entries.size,
      connectedCount,
      enabledToolCount: this.routeMap.size,
    };
  }

  async connectEnabled(): Promise<void> {
    const tasks: Promise<McpServerStatus | undefined>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.config.enabled) {
        tasks.push(this.connectServer(entry.config.id));
      }
    }
    await Promise.allSettled(tasks);
  }

  async upsertServer(input: McpServerUpsertInput): Promise<McpServerStatus> {
    const existingIds = new Set(this.entries.keys());
    const name = input.name.trim();
    if (name === '') {
      throw new Error('Give this MCP connection a name (for example "My Email").');
    }

    const id = input.id && input.id.trim() !== '' ? input.id.trim() : generateServerId(name, existingIds);
    const previous = this.entries.get(id);

    if (input.transport === 'http') {
      const url = input.url?.trim() ?? '';
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('Server URL must start with http:// or https://');
      }
    } else if ((input.command?.trim() ?? '') === '') {
      throw new Error('Enter a command to launch the local MCP server (for example npx or node).');
    }

    const config: McpServerConfig =
      input.transport === 'http'
        ? {
            id,
            name,
            transport: 'http',
            enabled: input.enabled ?? previous?.config.enabled ?? true,
            url: input.url!.trim(),
            ...(input.authHeaderName?.trim()
              ? { authHeaderName: input.authHeaderName.trim() }
              : {}),
            ...(input.disabledTools !== undefined
              ? { disabledTools: [...new Set(input.disabledTools)] }
              : previous?.config.disabledTools !== undefined
                ? { disabledTools: [...previous.config.disabledTools] }
                : {}),
          }
        : {
            id,
            name,
            transport: 'stdio',
            enabled: input.enabled ?? previous?.config.enabled ?? true,
            command: input.command!.trim(),
            args: Array.isArray(input.args) ? input.args.map((a) => String(a)) : [],
            ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
            ...(input.disabledTools !== undefined
              ? { disabledTools: [...new Set(input.disabledTools)] }
              : previous?.config.disabledTools !== undefined
                ? { disabledTools: [...previous.config.disabledTools] }
                : {}),
          };

    // Merge secrets cleanly: undefined keeps existing value, empty string clears token.
    const existingSecret = this.secrets.get(id) ?? {};
    const nextSecret: McpServerSecret = { ...existingSecret };
    if (input.authToken !== undefined) {
      if (input.authToken.trim() === '') {
        delete nextSecret.authToken;
      } else {
        nextSecret.authToken = input.authToken.trim();
      }
    }
    if (input.clearEnv) {
      delete nextSecret.env;
    } else if (input.env !== undefined) {
      const cleanedEnv: Record<string, string> = {};
      for (const [key, val] of Object.entries(input.env)) {
        const cleanKey = key.trim();
        if (cleanKey !== '') cleanedEnv[cleanKey] = val;
      }
      if (Object.keys(cleanedEnv).length > 0) {
        nextSecret.env = cleanedEnv;
      }
    }
    this.secrets.set(id, nextSecret);
    this.persistSecrets();

    if (previous?.client !== undefined) {
      await previous.client.close();
    }

    const entry: RuntimeServerEntry = {
      config,
      state: 'disconnected',
      rawTools: [],
      discoveredTools: [],
    };
    this.entries.set(id, entry);
    this.persistConfigs();
    this.rebuildToolRoutes();
    this.emitChange();

    if (config.enabled) {
      return (await this.connectServer(id)) ?? this.toStatus(entry);
    }
    return this.toStatus(entry);
  }

  async removeServer(id: string): Promise<McpServerStatus[]> {
    const entry = this.entries.get(id);
    if (entry?.client !== undefined) {
      await entry.client.close();
    }
    this.entries.delete(id);
    this.secrets.delete(id);
    this.persistConfigs();
    this.persistSecrets();
    this.rebuildToolRoutes();
    this.emitChange();
    return this.listStatuses();
  }

  async setServerEnabled(id: string, enabled: boolean): Promise<McpServerStatus[]> {
    const entry = this.entries.get(id);
    if (entry === undefined) return this.listStatuses();

    entry.config.enabled = enabled;
    this.persistConfigs();

    if (!enabled) {
      if (entry.client !== undefined) {
        await entry.client.close();
        entry.client = undefined;
      }
      entry.state = 'disconnected';
      delete entry.error;
      this.rebuildToolRoutes();
      this.emitChange();
      return this.listStatuses();
    }

    await this.connectServer(id);
    return this.listStatuses();
  }

  toggleTool(serverId: string, toolName: string, enabled: boolean): McpServerStatus[] {
    const entry = this.entries.get(serverId);
    if (entry === undefined) return this.listStatuses();

    const disabled = new Set(entry.config.disabledTools ?? []);
    if (enabled) {
      disabled.delete(toolName);
    } else {
      disabled.add(toolName);
    }
    if (disabled.size > 0) {
      entry.config.disabledTools = [...disabled];
    } else {
      delete entry.config.disabledTools;
    }

    this.persistConfigs();
    this.rebuildToolRoutes();
    this.emitChange();
    return this.listStatuses();
  }

  async connectServer(id: string): Promise<McpServerStatus | undefined> {
    const entry = this.entries.get(id);
    if (entry === undefined) return undefined;

    if (entry.client !== undefined) {
      await entry.client.close();
      entry.client = undefined;
    }

    entry.state = 'connecting';
    delete entry.error;
    this.rebuildToolRoutes();
    this.emitChange();

    const secret = this.secrets.get(id);
    const client = new McpClient({
      config: entry.config,
      ...(secret !== undefined ? { secret } : {}),
      ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
    });

    try {
      const handshake = await client.connectAndListTools();
      entry.client = client;
      entry.state = 'connected';
      entry.serverInfo = handshake.serverInfo;
      entry.rawTools = handshake.tools;
      entry.lastConnectedAt = new Date().toISOString();
      delete entry.error;
    } catch (error) {
      await client.close().catch(() => undefined);
      entry.state = 'error';
      entry.error = error instanceof Error ? error.message : String(error);
    }

    this.rebuildToolRoutes();
    this.emitChange();
    return this.toStatus(entry);
  }

  /** Returns Gemini Live function tool declarations and a concise capability hint. */
  getGeminiFunctionTools(): McpGeminiToolset {
    const declarations: LiveInteractionTool[] = [];
    const serverLines: string[] = [];
    let connectedServerCount = 0;

    for (const entry of this.entries.values()) {
      if (!entry.config.enabled || entry.state !== 'connected') continue;
      const enabledTools = entry.discoveredTools.filter((t) => t.enabled);
      if (enabledTools.length === 0) continue;

      connectedServerCount += 1;
      const toolNames: string[] = [];
      for (const tool of enabledTools) {
        declarations.push({
          type: 'function',
          name: tool.qualifiedName,
          description: `[${entry.config.name}] ${tool.description}`.slice(0, 1000),
          parameters: tool.inputSchema,
        });
        toolNames.push(`${tool.qualifiedName} (${tool.readOnlyHint ? 'read-only' : 'action'})`);
      }
      serverLines.push(`${entry.config.name}: ${toolNames.join(', ')}`);
    }

    const contextHint =
      serverLines.length === 0
        ? ''
        : `You have live connected MCP tools: ${serverLines.join('; ')}. ` +
          'Call these tools directly when the user asks about their data or wants an action done. ' +
          'Summarize tool results naturally in 1 to 2 short spoken sentences (never read raw IDs or JSON). ' +
          'For irreversible actions (such as sending, deleting, or purchasing), briefly confirm the target and action with the user aloud before calling the tool.';

    return {
      declarations,
      contextHint,
      connectedServerCount,
      enabledToolCount: declarations.length,
    };
  }

  hasQualifiedTool(qualifiedName: string): boolean {
    return this.routeMap.has(qualifiedName);
  }

  async callQualifiedTool(
    qualifiedName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolExecutionResult> {
    const route = this.routeMap.get(qualifiedName);
    if (route === undefined) {
      return {
        isError: true,
        result: { error: `Connected MCP tool "${qualifiedName}" is not available.` },
      };
    }
    const entry = this.entries.get(route.serverId);
    if (entry === undefined || entry.client === undefined || entry.state !== 'connected') {
      return {
        isError: true,
        result: { error: `MCP server "${entry?.config.name ?? route.serverId}" is not connected.` },
      };
    }

    try {
      return await entry.client.callTool(route.toolName, args);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { isError: true, result: { error: msg } };
    }
  }

  async dispose(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.client !== undefined) {
        tasks.push(entry.client.close());
        entry.client = undefined;
      }
    }
    await Promise.allSettled(tasks);
  }
}
