/**
 * Durable hosted machine-using task engine (`runner: 'eevee'`) built on Vercel AI SDK (`ai`)
 * + `@ai-sdk/mcp` + per-step persistent state checkpoints (`/data/worker-state/sessions/<taskId>`).
 *
 * Key properties:
 * - Zero API keys on the VM: all LLM requests go through `apps/server`'s authenticated,
 *   credit-metered task proxy (`/v1/task-runtime/:taskId/llm/{openai,google}`).
 * - Durable across pauses, crashes, and Fly sleep/wake: atomically persists message history,
 *   loaded skills, todos, and step count after every step (`eevee-state.json`).
 * - Cheap & resilient: defaults to `gpt-6.1-terra`, compacts old Playwright DOM snapshots &
 *   screenshots in `prepareStep`, exposes `extract_with_luna`, and escalates single steps
 *   to `gemini-helium` only when stuck or handling visual/CAPTCHA snags.
 * - UI-compatible on day 1: emits Claude-compatible JSONL progress events so `parseTaskStream`
 *   in `@eevee/shared` renders live steps, tool chips, todos, pauses, and artifacts across
 *   web, desktop, and iPhone with zero UI breakage.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, stepCountIs, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
import type { VpsWorkerConfig } from '../config.js';
import type { ClaimedCloudTask, ExecuteTaskCallbacks, TaskExecutionResult } from '../executor.js';
import { compactMessagesForStep, shouldEscalateStep } from './compaction.js';
import { EeveeSecretGuard } from './secrets.js';
import {
  buildEeveeSystemPrompt,
  selectInitialSkills,
  type BuiltinSkillName,
} from './skills.js';
import {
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
}

const MAX_OUTPUT_CHARS = 120_000;

function isGoogleModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith('gemini-');
}

function loadPersistedState(statePath: string): EeveePersistedState | null {
  if (!existsSync(statePath)) return null;
  try {
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<EeveePersistedState>;
    if (parsed.version === 1 && Array.isArray(parsed.messages)) {
      return {
        version: 1,
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : `eevee-${randomUUID()}`,
        messages: parsed.messages as ModelMessage[],
        loadedSkills: Array.isArray(parsed.loadedSkills) ? (parsed.loadedSkills as BuiltinSkillName[]) : [],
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
    // Corrupted state file; start fresh cleanly.
  }
  return null;
}

function savePersistedStateAtomic(statePath: string, state: EeveePersistedState): void {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, statePath);
}

function buildUserTurnMessage(claimed: ClaimedCloudTask, isResume: boolean): string {
  if (!isResume) {
    return claimed.task.description.trim();
  }
  const r = claimed.eeveeResume;
  if (r?.wasPaused) {
    return [
      '[Resuming paused task on Eevee’s Machine]',
      `Previous pause reason: ${r.pauseMessage || 'paused'}`,
      r.checkpoint ? `Saved checkpoint: ${r.checkpoint}` : '',
      `User update: ${r.userMessage || 'Done — please continue from where you paused.'}`,
      'Continue directly from where you stopped without repeating finished work (Chrome on DISPLAY=:99 may still be open on the same page).',
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    '[Continuing this task on Eevee’s Machine — same session & browser]',
    r?.checkpoint ? `Previous state: ${r.checkpoint}` : '',
    `User follow-up: ${r?.userMessage || claimed.task.description.trim()}`,
    'Check the open Chrome window on DISPLAY=:99 first and continue directly without starting over.',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatProxyModelFactory(
  runtime: NonNullable<ClaimedCloudTask['taskRuntime']>,
  fetchImpl: typeof fetch,
): (modelId: string) => LanguageModel {
  const base = `${runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(runtime.taskId)}/llm`;

  const authedFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${runtime.token}`);
    headers.set('x-eevee-call-id', randomUUID());
    return fetchImpl(input, { ...init, headers });
  };

  const openaiProvider = createOpenAI({
    baseURL: `${base}/openai`,
    apiKey: 'eevee-proxied',
    fetch: authedFetch,
  });

  const googleProvider = createGoogleGenerativeAI({
    baseURL: `${base}/google`,
    apiKey: 'eevee-proxied',
    fetch: authedFetch,
  });

  return (modelId: string): LanguageModel => {
    if (isGoogleModel(modelId)) {
      return googleProvider(modelId);
    }
    return openaiProvider.responses(modelId);
  };
}

function mapToolNameForStream(name: string): string {
  if (name === 'bash') return 'Bash';
  if (name === 'read_file') return 'Read';
  if (name === 'write_file') return 'Write';
  if (name === 'edit_file') return 'Edit';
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

  const priorState = loadPersistedState(statePath);
  const isResume = Boolean(priorState && (claimed.resumeSessionId || claimed.eeveeResume));
  const sessionId = priorState?.sessionId ?? `eevee-${safeTaskKey}`;

  const defaultModelId = claimed.eeveeConfig?.defaultModel || claimed.task.model?.trim() || 'gpt-6.1-terra';
  const cheapModelId = claimed.eeveeConfig?.cheapModel ?? null;
  const escalationModelId = claimed.eeveeConfig?.escalationModel ?? null;
  const maxSteps = Math.max(4, Math.min(80, claimed.eeveeConfig?.maxSteps ?? 40));

  const getModel = deps.modelFactory ?? formatProxyModelFactory(claimed.taskRuntime!, fetchImpl);
  const defaultModel = getModel(defaultModelId);
  const cheapModel = cheapModelId ? getModel(cheapModelId) : null;
  const escalationModel =
    escalationModelId && escalationModelId !== defaultModelId ? getModel(escalationModelId) : null;

  const secretGuard = new EeveeSecretGuard(claimed.taskRuntime, fetchImpl);

  const loadedSkills = new Set<BuiltinSkillName>(
    priorState?.loadedSkills?.length ? priorState.loadedSkills : selectInitialSkills(claimed.task.description),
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

  const mcpConn = deps.skipMcp
    ? { tools: {} as ToolSet, closeAll: async () => {}, warnings: [] as string[] }
    : await connectEeveeMcpTools({
        mcpServers: claimed.mcpConfig?.mcpServers,
        cuaDriverBin: config.cuaDriverBin,
        baseEnv: { ...safeBaseEnv, DISPLAY: config.display },
        secretGuard,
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
    cheapModel,
    fetchImpl,
    signal: abortCtrl.signal,
  });

  const allTools: ToolSet = {
    ...mcpConn.tools,
    ...nativeTools,
    ...(deps.extraTools ?? {}),
  };

  const systemPrompt = buildEeveeSystemPrompt({
    accountEmail: claimed.accountEmail ?? null,
    vaultItems: Array.isArray(claimed.vaultItems) ? (claimed.vaultItems as Array<Record<string, unknown>>) : [],
    inputNames: claimed.inputNames ?? [],
    initialSkills: [...loadedSkills],
  });

  const initialMessages: ModelMessage[] = [
    ...(isResume && priorState ? priorState.messages : []),
    { role: 'user', content: buildUserTurnMessage(claimed, isResume) },
  ];

  let totalInputTokens = priorState?.usage.inputTokens ?? 0;
  let totalCachedInputTokens = priorState?.usage.cachedInputTokens ?? 0;
  let totalOutputTokens = priorState?.usage.outputTokens ?? 0;
  let totalSteps = priorState?.totalSteps ?? 0;
  let consecutiveToolErrors = 0;
  let lastStepUsedComputerVision = false;
  let lastStepMentionedCaptcha = false;
  let latestMessages: ModelMessage[] = [...initialMessages];

  try {
    const result = await generateText({
      model: defaultModel,
      system: systemPrompt,
      messages: initialMessages,
      tools: allTools,
      abortSignal: abortCtrl.signal,
      stopWhen: [
        stepCountIs(maxSteps),
        () => pausedSignal !== null || abortCtrl.signal.aborted,
      ],
      prepareStep: ({ stepNumber, messages }) => {
        const compacted = compactMessagesForStep(messages, { keepRecentToolMessages: 2 });
        const esc = shouldEscalateStep({
          stepNumber,
          consecutiveToolErrors,
          lastStepUsedComputerVision,
          lastStepMentionedCaptcha,
          escalationAvailable: Boolean(escalationModel),
        });
        if (esc.escalate && escalationModel) {
          appendStderr(`[eevee] step ${stepNumber + 1}: escalating to ${escalationModelId} (${esc.reason})`);
          return { model: escalationModel, messages: compacted };
        }
        return { model: defaultModel, messages: compacted };
      },
      onStepFinish: (step) => {
        totalSteps += 1;
        const stepInput = step.usage?.inputTokens ?? 0;
        const stepOutput = step.usage?.outputTokens ?? 0;
        const stepCached =
          (step.usage as { inputTokenDetails?: { cacheReadTokens?: number }; cachedInputTokens?: number } | undefined)
            ?.inputTokenDetails?.cacheReadTokens ??
          (step.usage as { cachedInputTokens?: number } | undefined)?.cachedInputTokens ??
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
        let stepCaptchaHint = /captcha|recaptcha|turnstile|hcaptcha|verify you are human/i.test(step.text || '');

        for (const tc of step.toolCalls ?? []) {
          const rawName = tc.toolName;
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
          if (/captcha|recaptcha|turnstile|hcaptcha/i.test(outText)) {
            stepCaptchaHint = true;
          }
        }

        consecutiveToolErrors = stepHadError ? consecutiveToolErrors + 1 : 0;
        lastStepUsedComputerVision = stepUsedComputer;
        lastStepMentionedCaptcha = stepCaptchaHint;

        if (Array.isArray(step.response?.messages) && step.response.messages.length > 0) {
          latestMessages = [...latestMessages, ...(step.response.messages as ModelMessage[])];
        }

        // Durable step checkpoint on persistent Fly volume.
        try {
          savePersistedStateAtomic(statePath, {
            version: 1,
            sessionId,
            messages: compactMessagesForStep(latestMessages, { keepRecentToolMessages: 4 }),
            loadedSkills: [...loadedSkills],
            todos: [...todos],
            totalSteps,
            usage: {
              inputTokens: totalInputTokens,
              cachedInputTokens: totalCachedInputTokens,
              outputTokens: totalOutputTokens,
            },
            updatedAt: Date.now(),
          });
        } catch (err) {
          appendStderr(`[state] checkpoint write failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        void flushProgress();
      },
    });

    const paused = pausedSignal as EeveePauseSignal | null;
    const finalText = secretGuard.scrubText(result.text?.trim() || (paused ? paused.message : ''));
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
