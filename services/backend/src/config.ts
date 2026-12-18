/**
 * Environment-only configuration.
 *
 * No secret is ever read from a file in the repo, hard-coded, or logged.
 * `.env.example` lists every variable this module understands.
 */

export type MemoryDriver = 'sqlite' | 'supabase';

export interface BackendConfig {
  host: string;
  port: number;
  desktopOrigin: string;
  gemini: {
    /** TODO(credentials): set GEMINI_API_KEY. Absent means token minting is disabled. */
    apiKey: string | undefined;
    model: string;
    tokenTtlSeconds: number;
    sessionIdleTimeoutSeconds: number;
  };
  memory: {
    driver: MemoryDriver;
    sqlitePath: string;
    supabaseUrl: string | undefined;
    supabaseKey: string | undefined;
    embeddingModel: string;
    embeddingDimensions: number;
  };
  /** Delegated tasks: where they run, and how many may run at once. */
  tasks: {
    agyBin: string;
    timeoutSeconds: number;
    cwd: string;
    /** Cap on live task sandboxes at once, matching dorks' crew limit. */
    maxLiveTasks: number;
    /** Cap on task sandbox starts in a rolling hour. */
    startsPerHour: number;
    /** Identical descriptions within this window reuse the existing task. */
    dedupeWindowSeconds: number;
    /**
     * Where a task's inference is billed.
     *
     * `subscription` (default): agy on its own sign-in, spending AI Pro quota.
     * `api-key`: follow the configured provider key instead. Duplex and the
     * fast tool calls always use the API key; this only decides tasks.
     */
    runnerMode: 'subscription' | 'api-key';
    /**
     * Provider keys, used by a pinned command and by `api-key` mode. Never
     * injected into a task environment in subscription mode.
     */
    agentKeys: {
      geminiApiKey: string | undefined;
      anthropicApiKey: string | undefined;
      openaiApiKey: string | undefined;
    };
  };
  /** The template sandbox: prepared once, forked per task. */
  template: {
    /** A template id prepared by hand; absent means create one. */
    sandboxId: string | undefined;
    /** ttl of a fork, raised when a task's own timeout is longer. */
    ttlSeconds: number;
    /** `template` (default) or `ephemeral`. */
    provider: 'template' | 'ephemeral';
    /** How often the base snapshot is refreshed, well inside the 14 day window. */
    refreshIntervalDays: number;
  };
  boat: {
    /** TODO(credentials): set BOAT_API_KEY to run tasks on Boat. */
    apiKey: string | undefined;
    baseUrl: string;
    /**
     * An explicit command override for a sandbox task. `{task}` is replaced,
     * shell-quoted. Undefined means pick by the configured key.
     */
    taskCommand: string | undefined;
    sandboxType: string | undefined;
    /** Backstop ttl for a task's sandbox, in seconds. */
    ttlSeconds: number;
    pollIntervalMs: number;
  };
  tools: {
    /** TODO(credentials): set GOOGLE_PLACES_API_KEY for find_places. */
    placesApiKey: string | undefined;
    placesRegion: string;
  };
  safety: {
    confirmationTtlSeconds: number;
    stateDir: string;
  };
}

function str(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

function optionalStr(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  return raw === undefined || raw.trim() === '' ? undefined : raw.trim();
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = optionalStr(env, key);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Environment variable ${key} must be an integer, got "${raw}"`);
  }
  return parsed;
}

function taskProvider(env: NodeJS.ProcessEnv): 'template' | 'ephemeral' {
  const raw = str(env, 'GRANOLA_TASK_PROVIDER', 'template').toLowerCase();
  if (raw === 'template' || raw === 'ephemeral') return raw;
  throw new Error(`GRANOLA_TASK_PROVIDER must be "template" or "ephemeral", got "${raw}"`);
}

function runnerMode(env: NodeJS.ProcessEnv): 'subscription' | 'api-key' {
  const raw = str(env, 'GRANOLA_TASK_RUNNER_MODE', 'subscription').toLowerCase();
  if (raw === 'subscription' || raw === 'api-key') return raw;
  throw new Error(`GRANOLA_TASK_RUNNER_MODE must be "subscription" or "api-key", got "${raw}"`);
}

function memoryDriver(env: NodeJS.ProcessEnv): MemoryDriver {
  const raw = str(env, 'GRANOLA_MEMORY_DRIVER', 'sqlite').toLowerCase();
  if (raw === 'sqlite' || raw === 'supabase') return raw;
  throw new Error(`GRANOLA_MEMORY_DRIVER must be "sqlite" or "supabase", got "${raw}"`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
  return {
    host: str(env, 'GRANOLA_BACKEND_HOST', '127.0.0.1'),
    port: int(env, 'GRANOLA_BACKEND_PORT', 8787),
    desktopOrigin: str(env, 'GRANOLA_DESKTOP_ORIGIN', 'http://127.0.0.1:5173'),
    gemini: {
      apiKey: optionalStr(env, 'GEMINI_API_KEY'),
      model: str(env, 'GRANOLA_LIVE_MODEL', 'gemini-live-duplex-1'),
      tokenTtlSeconds: int(env, 'GRANOLA_TOKEN_TTL_SECONDS', 300),
      sessionIdleTimeoutSeconds: int(env, 'GRANOLA_SESSION_IDLE_TIMEOUT_SECONDS', 60),
    },
    memory: {
      driver: memoryDriver(env),
      sqlitePath: str(env, 'GRANOLA_SQLITE_PATH', './data/granola.sqlite'),
      supabaseUrl: optionalStr(env, 'SUPABASE_URL'),
      supabaseKey: optionalStr(env, 'SUPABASE_SERVICE_ROLE_KEY'),
      embeddingModel: str(env, 'GRANOLA_EMBEDDING_MODEL', 'text-embedding-004'),
      embeddingDimensions: int(env, 'GRANOLA_EMBEDDING_DIMENSIONS', 768),
    },
    tasks: {
      agyBin: str(env, 'GRANOLA_AGY_BIN', 'agy'),
      timeoutSeconds: int(env, 'GRANOLA_AGY_TIMEOUT_SECONDS', 900),
      cwd: str(env, 'GRANOLA_AGY_CWD', './data/tasks'),
      maxLiveTasks: int(env, 'GRANOLA_TASK_MAX_LIVE', 3),
      startsPerHour: int(env, 'GRANOLA_TASK_STARTS_PER_HOUR', 60),
      dedupeWindowSeconds: int(env, 'GRANOLA_TASK_DEDUPE_SECONDS', 60),
      runnerMode: runnerMode(env),
      agentKeys: {
        // GEMINI_API_KEY is shared with the Live token endpoint: agy -p with a
        // Gemini key is the documented headless path, and it bills the API.
        geminiApiKey: optionalStr(env, 'GEMINI_API_KEY'),
        anthropicApiKey: optionalStr(env, 'ANTHROPIC_API_KEY'),
        openaiApiKey: optionalStr(env, 'OPENAI_API_KEY'),
      },
    },
    template: {
      sandboxId: optionalStr(env, 'GRANOLA_TEMPLATE_SANDBOX_ID'),
      // Boat's own default fork ttl is an hour; keep it, and raise per task.
      ttlSeconds: int(env, 'GRANOLA_TEMPLATE_TTL_SECONDS', 3600),
      provider: taskProvider(env),
      refreshIntervalDays: int(env, 'GRANOLA_TEMPLATE_REFRESH_DAYS', 30),
    },
    boat: {
      apiKey: optionalStr(env, 'BOAT_API_KEY'),
      baseUrl: str(env, 'GRANOLA_BOAT_BASE_URL', 'https://boat.dev/api/v1'),
      // Empty means the runner mode decides: agy on the template's sign-in by
      // default. Set it to pin a command.
      taskCommand: optionalStr(env, 'GRANOLA_BOAT_TASK_COMMAND'),
      sandboxType: optionalStr(env, 'GRANOLA_BOAT_SANDBOX_TYPE'),
      ttlSeconds: int(env, 'GRANOLA_BOAT_TTL_SECONDS', 1800),
      pollIntervalMs: int(env, 'GRANOLA_BOAT_POLL_MS', 2_000),
    },
    tools: {
      placesApiKey: optionalStr(env, 'GOOGLE_PLACES_API_KEY'),
      placesRegion: str(env, 'GRANOLA_PLACES_REGION', 'BE'),
    },
    safety: {
      confirmationTtlSeconds: int(env, 'GRANOLA_CONFIRMATION_TTL_SECONDS', 120),
      stateDir: str(env, 'GRANOLA_STATE_DIR', './data/state'),
    },
  };
}

/** Safe to log: names which capabilities are wired, never the secret values. */
export function describeConfig(config: BackendConfig): Record<string, unknown> {
  return {
    host: config.host,
    port: config.port,
    model: config.gemini.model,
    geminiKeyConfigured: config.gemini.apiKey !== undefined,
    memoryDriver: config.memory.driver,
    supabaseConfigured:
      config.memory.supabaseUrl !== undefined && config.memory.supabaseKey !== undefined,
    placesKeyConfigured: config.tools.placesApiKey !== undefined,
    agyBin: config.tasks.agyBin,
    taskRunnerMode: config.tasks.runnerMode,
    taskProvider: config.template.provider,
    templateSandbox: { configured: config.template.sandboxId !== undefined },
    agentKeysConfigured: {
      gemini: config.tasks.agentKeys.geminiApiKey !== undefined,
      anthropic: config.tasks.agentKeys.anthropicApiKey !== undefined,
      openai: config.tasks.agentKeys.openaiApiKey !== undefined,
    },
    boatConfigured: config.boat.apiKey !== undefined,
    taskCaps: {
      maxLiveTasks: config.tasks.maxLiveTasks,
      startsPerHour: config.tasks.startsPerHour,
      dedupeSeconds: config.tasks.dedupeWindowSeconds,
    },
    confirmationTtlSeconds: config.safety.confirmationTtlSeconds,
  };
}
