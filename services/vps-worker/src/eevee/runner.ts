/**
 * Durable hosted machine-using task engine (`runner: 'eevee'`) built on Vercel AI SDK (`ai`)
 * + `@ai-sdk/mcp` + per-step persistent state checkpoints (`/data/worker-state/sessions/<taskId>`).
 *
 * Key performance & cost optimizations:
 * - Zero API keys on the VM: all LLM requests go through `apps/server`'s authenticated,
 *   credit-metered task proxy (`/v1/task-runtime/:taskId/llm/{openai,google}`).
 * - High KV-cache hit rate (85–95%): deterministic tool ordering (`toolOrder`), explicit
 *   OpenAI prompt cache breakpoints on the system prompt + rolling history boundary,
 *   sticky `promptCacheKey` per task session, `promptCacheOptions: { mode: 'explicit' }`,
 *   and append-only `EpochContextCompactor` (never mutates earlier messages every step!).
 * - Lean token payloads & fast steps: deterministic Playwright accessibility snapshot pruning,
 *   OpenAI `tool_search` + `deferLoading: true` for secondary/MCP tools, `reasoningEffort: 'low'`
 *   + `textVerbosity: 'low'`, `parallelToolCalls: true` + `toolCallConcurrency: 6`, warm local
 *   MCP connection pooling, and zero-reasoning `extract_with_luna` (supports `filePath`).
 * - Guardrails against waste: `DoomLoopDetector` catches repeated identical calls early, and
 *   soft step/USD budget tracking synthesizes a clean final answer before hitting hard limits.
 * - UI-compatible on day 1: emits Claude-compatible JSONL progress events so `parseTaskStream`
 *   in `@eevee/shared` renders live steps, tool chips, todos, pauses, and artifacts across
 *   web, desktop, and iPhone with zero UI breakage.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anthropic, createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai';
import {
  generateText,
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type SystemModelMessage,
  type ToolSet,
} from 'ai';
import type { VpsWorkerConfig } from '../config.js';
import type { ClaimedCloudTask, ExecuteTaskCallbacks, TaskExecutionResult } from '../executor.js';
import {
  chooseAnthropicEffort,
  chooseOpenAiReasoningEffort,
  detectActiveCaptchaChallenge,
  DoomLoopDetector,
  EpochContextCompactor,
  isAgenticCheapModel,
  shouldEscalateStep,
  shouldStartOnCheapModel,
  withAnthropicHistoryCacheBreakpoint,
  withOpenAiHistoryCacheBreakpoint,
} from './compaction.js';
import { evaluateStepWithDecision, type StepDecisionImage } from './decision-client.js';
import { EeveeSecretGuard } from './secrets.js';
import {
  buildEeveeStaticSystemPrompt,
  buildEeveeTaskContextBlock,
  selectInitialSkills,
  type BuiltinSkillName,
} from './skills.js';
import {
  applyOpenAiDeferredToolOptions,
  buildEeveeNativeTools,
  connectEeveeMcpTools,
  type EeveePauseSignal,
  type EeveeTodoItem,
} from './tools.js';

export interface EeveePersistedState {
  version: 1;
  sessionId: string;
  messages: ModelMessage[];
  loadedSkills: BuiltinSkillName[];
  inputNames?: string[];
  todos: EeveeTodoItem[];
  totalSteps: number;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  };
  updatedAt: number;
}

export interface EeveeRunnerDeps {
  fetchImpl?: typeof fetch;
  /** Optional model override for unit/integration tests without hitting network. */
  modelFactory?: (modelId: string) => LanguageModel;
  /** Skip spawning real MCP servers (useful in unit tests). */
  extraTools?: ToolSet;
  skipMcp?: boolean;
  /** Enable/disable SSE streaming over the hosted proxy (default true when using proxy). */
  streaming?: boolean;
  /** Enable/disable OpenAI Programmatic Tool Calling ("Code Mode", default true on gpt-6.1-terra). */
  enableProgrammaticToolCalling?: boolean;
}

const MAX_OUTPUT_CHARS = 120_000;
const TOOL_SEARCH_MIN_TOOLS = 16;
const TOOL_CALL_CONCURRENCY = 6;
const BUDGET_WARN_RATIO = 0.8;
const BUDGET_WRAPUP_RATIO = 0.9;
const LUNA_CASCADE_MAX_STEPS = 3;

function isGoogleModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith('gemini-');
}

function isOpenAiModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith('gpt-');
}

function isAnthropicModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith('claude-');
}

function extractLatestScreenshotFromToolResults(
  toolResults?: ReadonlyArray<{ output?: unknown }>,
): StepDecisionImage | null {
  if (!toolResults) return null;
  for (let i = toolResults.length - 1; i >= 0; i--) {
    const out = toolResults[i]?.output;
    if (!out || typeof out !== 'object') continue;
    const rec = out as Record<string, unknown>;
    const content = Array.isArray(rec.content)
      ? rec.content
      : rec.type === 'content' && Array.isArray(rec.value)
        ? rec.value
        : null;
    if (!content) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j];
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (
        (p.type === 'image' || p.type === 'image-data') &&
        typeof p.data === 'string' &&
        p.data.length > 0
      ) {
        const mime =
          typeof p.mimeType === 'string'
            ? p.mimeType
            : typeof p.mediaType === 'string'
              ? p.mediaType
              : 'image/jpeg';
        return { data: p.data, mimeType: mime };
      }
    }
  }
  return null;
}

function supportsOpenAiToolSearch(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  return lower.startsWith('gpt-') && !lower.includes('luna');
}

function parsePersistedStateRaw(raw: string): EeveePersistedState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<EeveePersistedState>;
    if (parsed.version === 1 && Array.isArray(parsed.messages)) {
      return {
        version: 1,
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : `eevee-${randomUUID()}`,
        messages: parsed.messages as ModelMessage[],
        loadedSkills: Array.isArray(parsed.loadedSkills) ? (parsed.loadedSkills as BuiltinSkillName[]) : [],
        inputNames: Array.isArray(parsed.inputNames) ? (parsed.inputNames as string[]) : [],
        todos: Array.isArray(parsed.todos) ? (parsed.todos as EeveeTodoItem[]) : [],
        totalSteps: typeof parsed.totalSteps === 'number' ? parsed.totalSteps : 0,
        usage: {
          inputTokens: parsed.usage?.inputTokens ?? 0,
          cachedInputTokens: parsed.usage?.cachedInputTokens ?? 0,
          outputTokens: parsed.usage?.outputTokens ?? 0,
        },
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      };
    }
  } catch {
    // Corrupted state; start fresh cleanly.
  }
  return null;
}

function loadPersistedState(statePath: string): EeveePersistedState | null {
  if (!existsSync(statePath)) return null;
  try {
    return parsePersistedStateRaw(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

async function loadRemotePersistedState(
  runtime: ClaimedCloudTask['taskRuntime'] | undefined,
  fetchImpl: typeof fetch,
): Promise<EeveePersistedState | null> {
  if (!runtime?.serverUrl || !runtime?.token) return null;
  const url = `${runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(runtime.taskId)}/state`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${runtime.token}` },
    });
    if (!res.ok) return null;
    return parsePersistedStateRaw(await res.text());
  } catch {
    return null;
  }
}

async function syncRemotePersistedState(
  runtime: ClaimedCloudTask['taskRuntime'] | undefined,
  serializedState: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (!runtime?.serverUrl || !runtime?.token) return;
  const url = `${runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(runtime.taskId)}/state`;
  try {
    await fetchImpl(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        'content-type': 'application/json',
      },
      body: serializedState,
    });
  } catch {
    // Best-effort remote mirror; local volume checkpoint is already durable.
  }
}

function savePersistedStateAtomic(statePath: string, state: EeveePersistedState): string {
  const serialized = JSON.stringify(state);
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, serialized, { mode: 0o600 });
  renameSync(tmp, statePath);
  return serialized;
}

function buildUserTurnMessage(
  claimed: ClaimedCloudTask,
  isResume: boolean,
  opts: { taskContextBlock?: string; newInputNames?: string[] } = {},
): string {
  if (!isResume) {
    const desc = claimed.task.description.trim();
    return opts.taskContextBlock ? `${opts.taskContextBlock}\n\n---\nTask:\n${desc}` : desc;
  }
  const newInputsLine =
    opts.newInputNames && opts.newInputNames.length > 0
      ? `Newly provided secure inputs: ${opts.newInputNames.map((n) => `{{secret:${n}}}`).join(', ')}`
      : '';
  const r = claimed.eeveeResume;
  if (r?.wasPaused) {
    return [
      '[Resuming paused task on Eevee’s Machine]',
      `Previous pause reason: ${r.pauseMessage || 'paused'}`,
      r.checkpoint ? `Saved checkpoint: ${r.checkpoint}` : '',
      newInputsLine,
      `User update: ${r.userMessage || 'Done — please continue from where you paused.'}`,
      'Continue directly from where you stopped without repeating finished work (Chrome on DISPLAY=:99 may still be open on the same page).',
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    '[Continuing this task on Eevee’s Machine — same session & browser]',
    r?.checkpoint ? `Previous state: ${r.checkpoint}` : '',
    newInputsLine,
    `User follow-up: ${r?.userMessage || claimed.task.description.trim()}`,
    'Check the open Chrome window on DISPLAY=:99 first and continue directly without starting over.',
  ]
    .filter(Boolean)
    .join('\n');
}

interface ProxyModelBundle {
  getModel: (modelId: string) => LanguageModel;
  openaiProvider: OpenAIProvider | null;
}

function createProxyModelBundle(
  runtime: NonNullable<ClaimedCloudTask['taskRuntime']>,
  fetchImpl: typeof fetch,
  onSpendHeaders: (spentUsd: number, capUsd: number) => void,
): ProxyModelBundle {
  const base = `${runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(runtime.taskId)}/llm`;

  const authedFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${runtime.token}`);
    headers.set('x-eevee-call-id', randomUUID());
    const res = await fetchImpl(input, { ...init, headers });
    const spentRaw = res.headers.get('x-eevee-task-spent-usd');
    const capRaw = res.headers.get('x-eevee-task-cap-usd');
    if (spentRaw && capRaw) {
      const spent = Number.parseFloat(spentRaw);
      const cap = Number.parseFloat(capRaw);
      if (Number.isFinite(spent) && Number.isFinite(cap) && cap > 0) {
        onSpendHeaders(spent, cap);
      }
    }
    return res;
  };

  const openaiProvider = createOpenAI({
    baseURL: `${base}/openai`,
    apiKey: 'eevee-proxied',
    fetch: authedFetch,
  });

  const anthropicProvider = createAnthropic({
    baseURL: `${base}/anthropic`,
    apiKey: 'eevee-proxied',
    fetch: authedFetch,
  });

  const googleProvider = createGoogleGenerativeAI({
    baseURL: `${base}/google`,
    apiKey: 'eevee-proxied',
    fetch: authedFetch,
  });

  return {
    openaiProvider,
    getModel: (modelId: string): LanguageModel => {
      if (isGoogleModel(modelId)) {
        return googleProvider(modelId);
      }
      if (isAnthropicModel(modelId)) {
        return anthropicProvider(modelId);
      }
      return openaiProvider.responses(modelId);
    },
  };
}

function mapToolNameForStream(name: string): string {
  if (name === 'bash') return 'Bash';
  if (name === 'read_file') return 'Read';
  if (name === 'write_file') return 'Write';
  if (name === 'edit_file') return 'Edit';
  if (name === 'http_fetch') return 'read_url_content';
  if (name === 'agent_browser') return 'open_browser_url';
  if (name === 'request_payment' || name === 'wait_bank' || name === 'confirm_payment' || name === 'fail_payment') {
    return 'eevee-pay';
  }
  if (name === 'request_input') return 'eevee-input';
  if (name.startsWith('browser_')) return `mcp__browser__${name}`;
  if (name.startsWith('computer_')) return `mcp__computer__${name}`;
  return name;
}

export async function runEeveeTask(
  config: VpsWorkerConfig,
  claimed: ClaimedCloudTask,
  safeBaseEnv: NodeJS.ProcessEnv,
  callbacks: ExecuteTaskCallbacks = {},
  deps: EeveeRunnerDeps = {},
): Promise<TaskExecutionResult> {
  const startedAt = Date.now();
  const fetchImpl = deps.fetchImpl ?? fetch;

  if (!deps.modelFactory && (!claimed.taskRuntime?.serverUrl || !claimed.taskRuntime?.token)) {
    return {
      status: 'failed',
      stdout: '',
      stderr: 'Eevee hosted task runtime token is missing; cannot reach hosted model proxy.',
      exitCode: 1,
      error: 'Eevee hosted task runtime token is missing.',
      cancelled: false,
      timedOut: false,
    };
  }

  const safeTaskKey = claimed.task.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'task';
  const sessionDir = join(config.sessionsDir, safeTaskKey);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  mkdirSync(config.workspaceDir, { recursive: true });
  const statePath = join(sessionDir, 'eevee-state.json');

  let priorState = loadPersistedState(statePath);
  const wantsResume = Boolean(claimed.resumeSessionId || claimed.eeveeResume);
  if (!priorState && wantsResume && claimed.taskRuntime) {
    // Cross-machine durability: if this Fly Machine is fresh or replaced, hydrate checkpoint from R2.
    priorState = await loadRemotePersistedState(claimed.taskRuntime, fetchImpl);
    if (priorState) {
      try {
        savePersistedStateAtomic(statePath, priorState);
      } catch {
        // Ignore local disk write error; in-memory priorState is still hydrated.
      }
    }
  }
  const isResume = Boolean(priorState && wantsResume);
  const sessionId = priorState?.sessionId ?? `eevee-${safeTaskKey}`;

  const defaultModelId = claimed.eeveeConfig?.defaultModel || claimed.task.model?.trim() || 'gpt-6.1-terra';
  const cheapModelId = claimed.eeveeConfig?.cheapModel ?? null;
  const advisorModelId = claimed.eeveeConfig?.advisorModel?.trim() || null;
  const extractModelId = claimed.eeveeConfig?.extractModel ?? cheapModelId;
  const escalationModelId = claimed.eeveeConfig?.escalationModel ?? null;
  const decisionProxyEnabled = Boolean(claimed.eeveeConfig?.decisionProxyEnabled && claimed.taskRuntime);
  const taskRoute = claimed.eeveeConfig?.taskRoute;
  const maxSteps = Math.max(4, Math.min(80, claimed.eeveeConfig?.maxSteps ?? taskRoute?.maxSteps ?? 40));

  let latestSpentUsd = 0;
  let latestCapUsd = claimed.eeveeConfig?.maxUsd ?? 0;

  const proxyBundle = deps.modelFactory
    ? { getModel: deps.modelFactory, openaiProvider: null }
    : createProxyModelBundle(claimed.taskRuntime!, fetchImpl, (spent, cap) => {
        latestSpentUsd = spent;
        latestCapUsd = cap;
      });
  const getModel = proxyBundle.getModel;
  const defaultModel = getModel(defaultModelId);
  const cheapModel = cheapModelId ? getModel(cheapModelId) : null;
  const extractModel = extractModelId
    ? extractModelId === cheapModelId
      ? cheapModel
      : getModel(extractModelId)
    : cheapModel;
  const escalationModel =
    escalationModelId && escalationModelId !== defaultModelId ? getModel(escalationModelId) : null;

  const secretGuard = new EeveeSecretGuard(claimed.taskRuntime, fetchImpl);

  const preRoutedSkills =
    Array.isArray(taskRoute?.skills) && taskRoute.skills.length > 0
      ? (taskRoute.skills as BuiltinSkillName[])
      : null;
  const loadedSkills = new Set<BuiltinSkillName>(
    priorState?.loadedSkills?.length
      ? priorState.loadedSkills
      : preRoutedSkills ?? selectInitialSkills(claimed.task.description),
  );
  const todos: EeveeTodoItem[] = [...(priorState?.todos ?? [])];

  let stdout = '';
  let stderr = '';
  let pendingStdout = '';
  let pendingStderr = '';
  let pausedSignal: EeveePauseSignal | null = null;
  let cancelled = false;
  let timedOut = false;

  const appendJsonl = (eventObj: Record<string, unknown>) => {
    const line = `${secretGuard.scrubText(JSON.stringify(eventObj))}\n`;
    stdout = (stdout + line).slice(-MAX_OUTPUT_CHARS);
    pendingStdout = (pendingStdout + line).slice(-MAX_OUTPUT_CHARS);
  };

  const appendStderr = (text: string) => {
    const clean = `${secretGuard.scrubText(text)}\n`;
    stderr = (stderr + clean).slice(-MAX_OUTPUT_CHARS);
    pendingStderr = (pendingStderr + clean).slice(-MAX_OUTPUT_CHARS);
  };

  const abortCtrl = new AbortController();
  const onExternalAbort = () => {
    cancelled = true;
    abortCtrl.abort(new Error('Task cancelled'));
  };
  callbacks.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    abortCtrl.abort(new Error('Task timed out'));
  }, config.defaultTimeoutSeconds * 1000);
  timeoutTimer.unref?.();

  let flushInFlight = false;
  const flushProgress = async () => {
    if (!callbacks.onProgress || flushInFlight || (!pendingStdout && !pendingStderr)) return;
    const outDelta = pendingStdout;
    const errDelta = pendingStderr;
    pendingStdout = '';
    pendingStderr = '';
    flushInFlight = true;
    try {
      const res = await callbacks.onProgress({ stdoutDelta: outDelta, stderrDelta: errDelta });
      if (res?.cancelled) {
        cancelled = true;
        abortCtrl.abort(new Error('Task cancelled by user'));
      }
    } catch {
      pendingStdout = (outDelta + pendingStdout).slice(-MAX_OUTPUT_CHARS);
      pendingStderr = (errDelta + pendingStderr).slice(-MAX_OUTPUT_CHARS);
    } finally {
      flushInFlight = false;
    }
  };

  const progressTimer = setInterval(() => {
    void flushProgress();
  }, config.progressIntervalMs);
  progressTimer.unref?.();

  appendJsonl({ type: 'system', subtype: 'init', session_id: sessionId, engine: 'eevee', model: defaultModelId });

  const needsLocalComputerMcp =
    loadedSkills.has('browser') ||
    loadedSkills.has('visual') ||
    loadedSkills.has('checkout') ||
    loadedSkills.has('shopping');

  const mcpConn = deps.skipMcp
    ? { tools: {} as ToolSet, closeAll: async () => {}, warnings: [] as string[] }
    : await connectEeveeMcpTools({
        mcpServers: claimed.mcpConfig?.mcpServers,
        cuaDriverBin: config.cuaDriverBin,
        baseEnv: { ...safeBaseEnv, DISPLAY: config.display },
        secretGuard,
        includeLocalComputerMcp: needsLocalComputerMcp,
      });

  for (const w of mcpConn.warnings) appendStderr(`[mcp] ${w}`);

  const markerBuffer: string[] = [];
  const nativeTools = buildEeveeNativeTools({
    workspaceDir: config.workspaceDir,
    stateDir: config.stateDir,
    holdAliveFile: join(config.stateDir, 'hold-alive.json'),
    safeEnv: { ...safeBaseEnv, DISPLAY: config.display, ...(claimed.env ?? {}) },
    runtime: claimed.taskRuntime ?? null,
    secretGuard,
    loadedSkills,
    todos,
    onMarker: (line) => {
      markerBuffer.push(line);
      appendJsonl({
        type: 'user',
        session_id: sessionId,
        message: { content: [{ type: 'tool_result', content: line }] },
      });
    },
    onPause: (sig) => {
      pausedSignal = sig;
    },
    cheapModel: extractModel,
    fetchImpl,
    signal: abortCtrl.signal,
  });

  const mergedTools: ToolSet = {
    ...mcpConn.tools,
    ...nativeTools,
    ...(deps.extraTools ?? {}),
  };

  // Enable provider-native `tool_search` + `defer_loading: true` for secondary/MCP tools:
  // - OpenAI (`gpt-6.1-terra`): server-side `tool_search` + Programmatic Tool Calling ("Code Mode")
  // - Anthropic (`claude-haiku-5-5`): `tool_search_tool_bm25_20251119` + `advisor_20260301` (`claude-sonnet-5-6`)
  const openAiToolSearchProvider =
    proxyBundle.openaiProvider ??
    (supportsOpenAiToolSearch(defaultModelId) ? createOpenAI({ apiKey: 'eevee-tool-def' }) : null);
  const enableOpenAiToolSearch =
    Boolean(openAiToolSearchProvider) &&
    supportsOpenAiToolSearch(defaultModelId) &&
    Object.keys(mergedTools).length >= TOOL_SEARCH_MIN_TOOLS;
  const enableProgrammatic =
    deps.enableProgrammaticToolCalling !== false &&
    Boolean(openAiToolSearchProvider) &&
    supportsOpenAiToolSearch(defaultModelId);
  const hasAnthropicStepModel =
    isAnthropicModel(defaultModelId) || (Boolean(cheapModelId) && isAnthropicModel(cheapModelId!));
  const enableAnthropicToolSearch =
    hasAnthropicStepModel && Object.keys(mergedTools).length >= TOOL_SEARCH_MIN_TOOLS;
  const enableAnthropicAdvisor = Boolean(hasAnthropicStepModel && advisorModelId);

  let allTools: ToolSet = mergedTools;
  let hasOpenAiToolSearch = false;
  let hasProgrammatic = false;
  let hasAnthropicToolSearch = false;
  let hasAnthropicAdvisor = false;
  if (enableOpenAiToolSearch || enableProgrammatic || enableAnthropicToolSearch || enableAnthropicAdvisor) {
    const decorated = applyOpenAiDeferredToolOptions(mergedTools, loadedSkills, {
      enableProgrammatic,
      enableOpenAiDefer: enableOpenAiToolSearch,
      enableAnthropicDefer: enableAnthropicToolSearch,
    });
    const useDecorated =
      (enableOpenAiToolSearch && decorated.deferredCount > 0) ||
      (enableAnthropicToolSearch && decorated.deferredCount > 0) ||
      (enableProgrammatic && decorated.programmaticCount > 0);
    const nextTools: ToolSet = { ...(useDecorated ? decorated.tools : mergedTools) };
    if (openAiToolSearchProvider && enableOpenAiToolSearch && decorated.deferredCount > 0) {
      nextTools.tool_search = openAiToolSearchProvider.tools.toolSearch({ execution: 'server' });
      hasOpenAiToolSearch = true;
    }
    if (openAiToolSearchProvider && enableProgrammatic && decorated.programmaticCount > 0) {
      nextTools.programmatic_tool_calling = openAiToolSearchProvider.tools.programmaticToolCalling() as unknown as ToolSet[string];
      hasProgrammatic = true;
    }
    if (enableAnthropicToolSearch && decorated.deferredCount > 0) {
      nextTools.anthropic_tool_search = anthropic.tools.toolSearchBm25_20251119() as unknown as ToolSet[string];
      hasAnthropicToolSearch = true;
    }
    if (enableAnthropicAdvisor && advisorModelId) {
      nextTools.advisor = anthropic.tools.advisor_20260301({
        model: advisorModelId,
        maxUses: 2,
        maxTokens: 2048,
      }) as unknown as ToolSet[string];
      hasAnthropicAdvisor = true;
    }
    allTools = nextTools;
  }

  // Deterministic sorted tool order preserves OpenAI/Anthropic/Gemini KV prompt caches across steps & resumes.
  const allToolNames = Object.keys(allTools).sort();
  const openAiOnlyToolNames = new Set(['tool_search', 'programmatic_tool_calling']);
  const anthropicOnlyToolNames = new Set(['anthropic_tool_search', 'advisor']);
  const hasProviderSpecificTools =
    hasOpenAiToolSearch || hasProgrammatic || hasAnthropicToolSearch || hasAnthropicAdvisor;
  const openAiToolNames = allToolNames.filter((n) => !anthropicOnlyToolNames.has(n));
  const anthropicToolNames = allToolNames.filter((n) => !openAiOnlyToolNames.has(n));
  const portableToolNames = allToolNames.filter(
    (n) => !openAiOnlyToolNames.has(n) && !anthropicOnlyToolNames.has(n),
  );

  // 100% static system prompt stays byte-identical across tasks & resumes so OpenAI/Gemini KV caches never break.
  const systemPromptText = buildEeveeStaticSystemPrompt();

  // Explicit cache breakpoints on the static system prompt cache instructions + tools at 90–95% off
  // across both OpenAI (`gpt-6.1-terra` / `gpt-6-luna`) and Anthropic (`claude-haiku-5-5`).
  const systemMessage: SystemModelMessage = {
    role: 'system',
    content: systemPromptText,
    providerOptions: {
      openai: {
        promptCacheBreakpoint: { mode: 'explicit' },
      },
      anthropic: {
        cacheControl: { type: 'ephemeral' },
      },
    },
  };

  const currentInputNames = claimed.inputNames ?? [];
  const priorInputNameSet = new Set(priorState?.inputNames ?? []);
  const newInputNames = currentInputNames.filter((n) => !priorInputNameSet.has(n));
  const taskContextBlock = isResume
    ? ''
    : buildEeveeTaskContextBlock({
        accountEmail: claimed.accountEmail ?? null,
        vaultItems: Array.isArray(claimed.vaultItems) ? (claimed.vaultItems as Array<Record<string, unknown>>) : [],
        inputNames: currentInputNames,
        initialSkills: [...loadedSkills],
      });

  const initialMessages: ModelMessage[] = [
    ...(isResume && priorState ? priorState.messages : []),
    { role: 'user', content: buildUserTurnMessage(claimed, isResume, { taskContextBlock, newInputNames }) },
  ];

  const epochCompactor = new EpochContextCompactor({ keepRecentToolMessages: 2 });
  const doomLoopDetector = new DoomLoopDetector();
  const promptCacheKey = `eevee:task:${sessionId}`;

  let totalInputTokens = priorState?.usage.inputTokens ?? 0;
  let totalCachedInputTokens = priorState?.usage.cachedInputTokens ?? 0;
  let totalOutputTokens = priorState?.usage.outputTokens ?? 0;
  let totalSteps = priorState?.totalSteps ?? 0;
  let consecutiveToolErrors = 0;
  let lastStepUsedComputerVision = false;
  let lastStepMentionedCaptcha = false;
  let lastDecisionRequestedPromotion = false;
  let lastDecisionRequestedHigherEffort = false;
  let lastDecisionSawBlockingWall = false;
  let lastDecisionSolvedTask = false;
  let lastStepModelId = defaultModelId;
  let lastLoopCheck = { stuck: false, count: 0 as number, repeatedCall: undefined as string | undefined };
  const cheapModelIsAgentic = isAgenticCheapModel(cheapModelId);
  let cheapCascadeActive = shouldStartOnCheapModel({
    description: claimed.task.description,
    initialSkills: [...loadedSkills],
    isResume,
    cheapModelAvailable: Boolean(cheapModel && cheapModelId),
    cheapModelId,
    advisorEnabled: hasAnthropicAdvisor && Boolean(cheapModelId && isAnthropicModel(cheapModelId)),
    ...(taskRoute?.lane ? { taskRouteLane: taskRoute.lane } : {}),
  });
  let lastEpochMessages: ModelMessage[] = [...initialMessages];
  let latestMessages: ModelMessage[] = [...initialMessages];
  let latestSerializedState: string | null = null;
  let remoteSyncInFlight: Promise<void> | null = null;

  const scheduleRemoteStateSync = (serialized: string) => {
    latestSerializedState = serialized;
    if (!claimed.taskRuntime || remoteSyncInFlight) return;
    const toSend = latestSerializedState;
    latestSerializedState = null;
    remoteSyncInFlight = syncRemotePersistedState(claimed.taskRuntime, toSend, fetchImpl).finally(() => {
      remoteSyncInFlight = null;
      if (latestSerializedState) {
        scheduleRemoteStateSync(latestSerializedState);
      }
    });
  };

  const flushRemoteStateSync = async () => {
    if (remoteSyncInFlight) await remoteSyncInFlight;
    if (latestSerializedState && claimed.taskRuntime) {
      const toSend = latestSerializedState;
      latestSerializedState = null;
      await syncRemotePersistedState(claimed.taskRuntime, toSend, fetchImpl);
    }
  };

  const useStreaming = !deps.modelFactory && deps.streaming !== false;

  try {
    const sharedRunConfig = {
      model: defaultModel,
      instructions: systemMessage,
      messages: initialMessages,
      tools: allTools,
      toolOrder: allToolNames,
      toolCallConcurrency: TOOL_CALL_CONCURRENCY,
      abortSignal: abortCtrl.signal,
      stopWhen: [
        stepCountIs(maxSteps),
        () => pausedSignal !== null || abortCtrl.signal.aborted,
      ],
      prepareStep: ({ stepNumber, messages }: { stepNumber: number; messages: ModelMessage[] }) => {
        const { messages: epochMessages, compactedThisStep } = epochCompactor.prepare(messages);
        lastEpochMessages = epochMessages;
        if (compactedThisStep) {
          appendStderr(`[eevee] step ${stepNumber + 1}: epoch compaction #${epochCompactor.compactions}`);
        }

        // Cheap-first cascade:
        // - Agentic cheap models (`claude-haiku-5-5` / `gemini-3.5-flash-lite`) stay on their hot
        //   KV cache across multi-step browser/shopping flows and only promote on repeated errors,
        //   doom loops, CAPTCHAs, or a `gemini-decision-2` promotion verdict.
        // - Ultra-light `gpt-6-luna` promotes on error, loop, vision/CAPTCHA, or step >= 3.
        const shouldPromoteCheap = cheapModelIsAgentic
          ? consecutiveToolErrors >= 2 ||
            lastLoopCheck.stuck ||
            lastStepMentionedCaptcha ||
            lastDecisionRequestedPromotion
          : stepNumber >= LUNA_CASCADE_MAX_STEPS ||
            consecutiveToolErrors > 0 ||
            lastLoopCheck.stuck ||
            lastStepUsedComputerVision ||
            lastStepMentionedCaptcha ||
            lastDecisionRequestedPromotion;
        if (cheapCascadeActive && shouldPromoteCheap) {
          cheapCascadeActive = false;
          lastDecisionRequestedPromotion = false;
          appendStderr(`[eevee] step ${stepNumber + 1}: promoting ${cheapModelId ?? 'cheap'} -> ${defaultModelId}`);
        }

        const esc = shouldEscalateStep({
          stepNumber,
          consecutiveToolErrors,
          lastStepUsedComputerVision,
          lastStepMentionedCaptcha,
          doomLoopCount: lastLoopCheck.count,
          escalationAvailable: Boolean(escalationModel),
        });
        const useEscalation = Boolean(esc.escalate && escalationModel);
        const useCheapCascade = !useEscalation && cheapCascadeActive && Boolean(cheapModel && cheapModelId);
        const stepModel = useEscalation
          ? escalationModel!
          : useCheapCascade
            ? cheapModel!
            : defaultModel;
        const stepModelId = useEscalation && escalationModelId
          ? escalationModelId
          : useCheapCascade && cheapModelId
            ? cheapModelId
            : defaultModelId;
        lastStepModelId = stepModelId;
        if (useEscalation) {
          appendStderr(`[eevee] step ${stepNumber + 1}: escalating to ${stepModelId} (${esc.reason})`);
        } else if (useCheapCascade && stepNumber === 0) {
          appendStderr(`[eevee] step 1: starting on fast/cheap tier (${stepModelId})`);
        }

        const stepIsOpenAi = isOpenAiModel(stepModelId);
        const stepIsAnthropic = isAnthropicModel(stepModelId);
        const stepIsGoogle = isGoogleModel(stepModelId);
        const stepSupportsOpenAiSpecialTools = supportsOpenAiToolSearch(stepModelId);

        let preparedMessages = stepIsOpenAi
          ? withOpenAiHistoryCacheBreakpoint(epochMessages)
          : stepIsAnthropic
            ? withAnthropicHistoryCacheBreakpoint(epochMessages)
            : epochMessages;

        // Soft budget, step-limit, and Decision 2 fast-exit wrap-up so the task finishes cleanly without wasted steps.
        const budgetRatio = latestCapUsd > 0 ? latestSpentUsd / latestCapUsd : 0;
        const isFinalStep =
          lastDecisionSolvedTask ||
          stepNumber >= maxSteps - 1 ||
          (stepNumber >= 2 && budgetRatio >= BUDGET_WRAPUP_RATIO);
        const isNearLimit =
          !isFinalStep &&
          (stepNumber === maxSteps - 2 || (stepNumber >= 2 && budgetRatio >= BUDGET_WARN_RATIO));

        if (isFinalStep) {
          lastDecisionSolvedTask = false;
          preparedMessages = [
            ...preparedMessages,
            {
              role: 'user',
              content:
                '[System: Final step reached. Do NOT call any more tools. Synthesize your clear, concise final Markdown answer now from what you have already verified.]',
            },
          ];
        } else if (lastDecisionSawBlockingWall) {
          lastDecisionSawBlockingWall = false;
          preparedMessages = [
            ...preparedMessages,
            {
              role: 'user',
              content:
                '[System: A login wall, 2FA/OTP prompt, or bank 3DS approval modal is blocking progress. Do NOT keep clicking around it—immediately call request_input (for passwords/OTP), wait_bank (for 3DS bank approval), or task_pause if human action is required.]',
            },
          ];
        } else if (lastLoopCheck.stuck && lastLoopCheck.repeatedCall) {
          preparedMessages = [
            ...preparedMessages,
            {
              role: 'user',
              content: `[System: You already called ${lastLoopCheck.repeatedCall} with identical arguments (${lastLoopCheck.count}x) without advancing. Try a different approach (e.g. browser_evaluate, different selector, computer_* fallback) or summarize what you found.]`,
            },
          ];
        } else if (isNearLimit) {
          preparedMessages = [
            ...preparedMessages,
            {
              role: 'user',
              content:
                '[System: Approaching step/budget limit—finish your last verification and deliver your final Markdown answer on the next step.]',
            },
          ];
        }

        let stepProviderOptions: Parameters<typeof generateText>[0]['providerOptions'];
        if (stepIsOpenAi) {
          const reasoningEffort = chooseOpenAiReasoningEffort({
            isFinalStep,
            consecutiveToolErrors,
            doomLoopCount: lastLoopCheck.count,
            isCheapModel: useCheapCascade,
            decisionRequestedHigherEffort: lastDecisionRequestedHigherEffort,
          });
          stepProviderOptions = {
            openai: {
              promptCacheKey,
              promptCacheOptions: { mode: 'explicit' },
              reasoningEffort,
              reasoningSummary: null,
              textVerbosity: 'low',
              parallelToolCalls: true,
              store: false,
            },
          };
        } else if (stepIsAnthropic) {
          const effort = chooseAnthropicEffort({
            isFinalStep,
            consecutiveToolErrors,
            doomLoopCount: lastLoopCheck.count,
            decisionRequestedHigherEffort: lastDecisionRequestedHigherEffort,
          });
          stepProviderOptions = {
            anthropic: {
              thinking: { type: 'adaptive' },
              effort,
              cacheControl: { type: 'ephemeral' },
              contextManagement: {
                edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 2 } }],
              },
            },
          };
        } else if (stepIsGoogle) {
          const isSingleStepEscalation = useEscalation && stepModelId.toLowerCase().includes('helium');
          const googleThinkingLevel =
            esc.reason === 'doom_loop_recovery' || esc.reason === 'repeated_tool_errors'
              ? 'high'
              : useCheapCascade
                ? 'low'
                : 'medium';
          stepProviderOptions = {
            google: {
              thinkingConfig: {
                thinkingLevel: googleThinkingLevel,
              },
              // Single-step Gemini 4 escalations never reuse their prefix: opt out of Jan 12, 2027 1.25x cache write tax.
              ...(isSingleStepEscalation ? { cacheControl: { mode: 'OFF' } } : {}),
            },
          };
        }

        const stepActiveTools = hasProviderSpecificTools
          ? stepSupportsOpenAiSpecialTools
            ? openAiToolNames
            : stepIsAnthropic
              ? anthropicToolNames
              : portableToolNames
          : undefined;

        return {
          model: stepModel,
          messages: preparedMessages,
          ...(stepActiveTools ? { activeTools: stepActiveTools } : {}),
          ...(isFinalStep ? { toolChoice: 'none' as const } : {}),
          ...(stepProviderOptions ? { providerOptions: stepProviderOptions } : {}),
        };
      },
      onStepFinish: async (step: {
        usage?: { inputTokens?: number; outputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number }; cachedInputTokens?: number };
        text?: string;
        toolCalls?: ReadonlyArray<{ toolName: string; input: unknown }>;
        toolResults?: ReadonlyArray<{ output?: unknown }>;
        response?: { messages?: unknown[] };
      }) => {
        totalSteps += 1;
        const stepInput = step.usage?.inputTokens ?? 0;
        const stepOutput = step.usage?.outputTokens ?? 0;
        const stepCached =
          step.usage?.inputTokenDetails?.cacheReadTokens ??
          step.usage?.cachedInputTokens ??
          0;
        totalInputTokens += stepInput;
        totalCachedInputTokens += stepCached;
        totalOutputTokens += stepOutput;

        const assistantBlocks: Array<Record<string, unknown>> = [];
        if (step.text?.trim()) {
          assistantBlocks.push({ type: 'text', text: step.text });
        }
        let stepHadError = false;
        let stepUsedComputer = false;
        const stepToolOutputTexts: string[] = [];

        const stepToolCallsForLoop: Array<{ toolName: string; input: unknown }> = [];
        for (const tc of step.toolCalls ?? []) {
          const rawName = tc.toolName;
          if (
            rawName === 'tool_search' ||
            rawName === 'programmatic_tool_calling' ||
            rawName === 'anthropic_tool_search' ||
            rawName === 'advisor'
          ) {
            continue;
          }
          stepToolCallsForLoop.push({ toolName: rawName, input: tc.input });
          if (rawName.startsWith('computer_')) stepUsedComputer = true;
          assistantBlocks.push({
            type: 'tool_use',
            name: mapToolNameForStream(rawName),
            input: tc.input && typeof tc.input === 'object' ? tc.input : {},
          });
        }
        if (assistantBlocks.length > 0) {
          appendJsonl({
            type: 'assistant',
            session_id: sessionId,
            message: { content: assistantBlocks },
          });
        }

        for (const tr of step.toolResults ?? []) {
          const outObj = tr.output && typeof tr.output === 'object' ? (tr.output as Record<string, unknown>) : null;
          if (outObj?.ok === false || outObj?.isError === true) {
            stepHadError = true;
          }
          const outText = typeof tr.output === 'string' ? tr.output : JSON.stringify(tr.output ?? '');
          stepToolOutputTexts.push(outText);
        }

        let stepCaptchaHint = detectActiveCaptchaChallenge(step.text || '', stepToolOutputTexts);
        const stepScreenshot = extractLatestScreenshotFromToolResults(step.toolResults);

        const loopRes = doomLoopDetector.recordStep(stepToolCallsForLoop);
        lastLoopCheck = {
          stuck: loopRes.stuck,
          count: loopRes.count,
          repeatedCall: loopRes.repeatedCall,
        };

        consecutiveToolErrors = stepHadError ? consecutiveToolErrors + 1 : 0;
        lastStepUsedComputerVision = stepUsedComputer;

        // Multimodal VM Decision 2 check (~120ms, $0.10/1M input, $0 output):
        // runs only on errors, doom loops, screenshots, or longer cheap-model runs to accurately
        // confirm visual CAPTCHAs and whether promoting to a stronger model is actually needed.
        const shouldConsultDecision =
          decisionProxyEnabled &&
          Boolean(claimed.taskRuntime) &&
          !pausedSignal &&
          !abortCtrl.signal.aborted &&
          (stepHadError ||
            loopRes.stuck ||
            stepCaptchaHint ||
            Boolean(stepScreenshot) ||
            (cheapCascadeActive && totalSteps >= 4 && (totalSteps - 4) % 3 === 0));
        if (shouldConsultDecision && claimed.taskRuntime) {
          const verdict = await evaluateStepWithDecision({
            runtime: claimed.taskRuntime,
            taskDescription: claimed.task.description,
            stepNumber: Math.max(0, totalSteps - 1),
            currentModel: lastStepModelId,
            assistantText: step.text || '',
            toolOutputs: stepToolOutputTexts,
            screenshot: stepScreenshot,
            consecutiveToolErrors,
            doomLoopCount: loopRes.count,
            fetchImpl,
            signal: abortCtrl.signal,
          });
          if (verdict) {
            stepCaptchaHint = verdict.hasActiveCaptcha;
            lastDecisionSawBlockingWall = verdict.hasBlockingWall;
            lastDecisionSolvedTask = verdict.taskAlreadySolved && !stepHadError && !verdict.hasBlockingWall;
            const prevHigherEffort = lastDecisionRequestedHigherEffort;
            if (verdict.needsStrongerModel) {
              lastDecisionRequestedPromotion = true;
              lastDecisionRequestedHigherEffort = false;
            } else if (!verdict.makingProgress) {
              // On agentic cheap models (Haiku 5.5), try bumping effort on the hot $0.01/1M cache once
              // before permanently switching providers and paying a cold cache write.
              if (cheapCascadeActive && cheapModelIsAgentic && !prevHigherEffort) {
                lastDecisionRequestedHigherEffort = true;
                lastDecisionRequestedPromotion = false;
                appendStderr(`[eevee] step ${totalSteps}: Decision 2 bumped ${lastStepModelId} effort -> high on warm cache`);
              } else {
                lastDecisionRequestedPromotion = true;
              }
            } else {
              lastDecisionRequestedHigherEffort = verdict.needsHigherEffort;
              lastDecisionRequestedPromotion = false;
            }
            if (verdict.hasActiveCaptcha) {
              appendStderr(`[eevee] step ${totalSteps}: Decision 2 confirmed active CAPTCHA`);
            } else if (verdict.hasBlockingWall) {
              appendStderr(`[eevee] step ${totalSteps}: Decision 2 detected login/2FA/3DS wall`);
            } else if (lastDecisionSolvedTask) {
              appendStderr(`[eevee] step ${totalSteps}: Decision 2 confirmed task solved — wrapping up`);
            } else if (lastDecisionRequestedPromotion && cheapCascadeActive) {
              appendStderr(`[eevee] step ${totalSteps}: Decision 2 requested promotion to ${defaultModelId}`);
            }
          }
        }
        lastStepMentionedCaptcha = stepCaptchaHint;

        if (Array.isArray(step.response?.messages) && step.response.messages.length > 0) {
          latestMessages = [...lastEpochMessages, ...(step.response.messages as ModelMessage[])];
          lastEpochMessages = latestMessages;
        }

        // Durable step checkpoint on persistent Fly volume + async R2 mirror for cross-machine durability.
        try {
          const serialized = savePersistedStateAtomic(statePath, {
            version: 1,
            sessionId,
            messages: latestMessages,
            loadedSkills: [...loadedSkills],
            inputNames: [...new Set([...(priorState?.inputNames ?? []), ...currentInputNames])],
            todos: [...todos],
            totalSteps,
            usage: {
              inputTokens: totalInputTokens,
              cachedInputTokens: totalCachedInputTokens,
              outputTokens: totalOutputTokens,
            },
            updatedAt: Date.now(),
          });
          scheduleRemoteStateSync(secretGuard.scrubText(serialized));
        } catch (err) {
          appendStderr(`[state] checkpoint write failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        void flushProgress();
      },
    };

    let resultText = '';
    if (useStreaming) {
      const streamRes = streamText(sharedRunConfig as Parameters<typeof streamText>[0]);
      await streamRes.consumeStream();
      resultText = await streamRes.text;
    } else {
      const genRes = await generateText(sharedRunConfig as Parameters<typeof generateText>[0]);
      resultText = genRes.text;
    }

    await flushRemoteStateSync();
    const paused = pausedSignal as EeveePauseSignal | null;
    const finalText = secretGuard.scrubText(resultText?.trim() || (paused ? paused.message : ''));
    appendJsonl({
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      result: finalText,
      duration_ms: Date.now() - startedAt,
      usage: {
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        cache_read_input_tokens: totalCachedInputTokens,
      },
    });
    await flushProgress();

    return {
      status: cancelled || timedOut ? 'failed' : 'completed',
      stdout,
      stderr,
      exitCode: cancelled || timedOut ? 1 : 0,
      error: cancelled ? 'Task cancelled.' : timedOut ? `Timed out after ${config.defaultTimeoutSeconds}s.` : null,
      cancelled,
      timedOut,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanErr = secretGuard.scrubText(rawMsg);
    if (!cancelled && !timedOut) {
      appendStderr(`[eevee] error: ${cleanErr}`);
      appendJsonl({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: sessionId,
        result: cleanErr,
        duration_ms: Date.now() - startedAt,
        usage: {
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
          cache_read_input_tokens: totalCachedInputTokens,
        },
      });
    }
    await flushRemoteStateSync().catch(() => {});
    await flushProgress();
    return {
      status: 'failed',
      stdout,
      stderr,
      exitCode: 1,
      error: cancelled ? 'Task cancelled.' : timedOut ? `Timed out after ${config.defaultTimeoutSeconds}s.` : cleanErr,
      cancelled,
      timedOut,
    };
  } finally {
    clearTimeout(timeoutTimer);
    clearInterval(progressTimer);
    callbacks.signal?.removeEventListener('abort', onExternalAbort);
    await mcpConn.closeAll();
  }
}
