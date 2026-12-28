/**
 * Persistent per-user TaskCoordinator Durable Object (SQLite-backed).
 *
 * Acts as Eevee's stateful task coordinator:
 * - Enforces concurrency & hourly rate caps (3 live cloud tasks, 60/hour).
 * - Delegates `target: 'cloud'` tasks to the user's persistent Fly.io / VPS
 *   cloud worker (waking a sleeping Fly Machine on demand via Machines API).
 * - Delegates `target: 'computer'` tasks to a registered local Mac/Windows machine.
 * - Coordinates pausable/resumable tasks and secure input requests across runs.
 */

import { DurableObject } from 'cloudflare:workers';
import {
  cleanTaskTitle,
  deriveTaskTitle,
  parseTaskStream,
  type TaskPauseKind,
} from '@eevee/shared';
import type { Env } from '../env.js';
import {
  attachChatInputsToTask,
  deleteTaskInputValues,
  getTaskPaymentGrantState,
  listAvailableInputNames,
} from '../inputs/store.js';
import { resolveProactiveModelAdapter } from '../proactive/model.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import { sendPush } from '../push/apns.js';
import { encodeBytesToBase64 } from '../tasks/artifacts.js';
import { resolveHostedTaskDefaultModel } from '../tasks/llm-proxy.js';
import {
  CLOUD_WORKER_CAPABILITY,
  parseCapabilitiesList,
  getCloudTaskSetup,
  resolveCloudWorkerForUser,
  wakeFlyMachineIfConfigured,
} from '../tasks/cloud-worker.js';
import { resolveAutoPauseDecision } from '../tasks/computer-progress.js';
import { reportTaskCompletionToChat } from '../tasks/completion-reply.js';
import {
  broadcastTaskUpdated,
  postEeveeChatMessage,
} from '../tasks/notify.js';
import {
  appendTaskUpdate,
  getTaskRuntimeState,
  resolveEffectiveTaskStatus,
  trySetTaskPausedStatus,
  upsertTaskRuntimeState,
} from '../tasks/runtime-state.js';
import { generateTaskTitle } from '../tasks/title.js';

const MAX_LIVE_TASKS = 3;
const MAX_STARTS_PER_HOUR = 60;
const WATCHDOG_FIRST_TICK_MS = 8_000;
const WATCHDOG_INTERVAL_MS = 30_000;
const WATCHDOG_QUEUED_INTERVAL_MS = 10_000;
const QUEUED_RETRY_WAKE_MS = 5_000;
const QUEUED_TIMEOUT_MS = 180_000;
const FRAME_TIMEOUT_MS = 5_000;
const RUNNING_STALE_HEARTBEAT_MS = 120_000;
const BANK_APPROVAL_STALE_HEARTBEAT_MS = 360_000;

export interface CreateTaskInput {
  userId: string;
  description: string;
  title?: string;
  target: 'cloud' | 'computer' | 'boat';
  computerId?: string;
  model?: string;
  sessionId?: string;
  timeoutSeconds?: number;
  urgency?: 'routine' | 'urgent' | 'context_only';
  inputNames?: string[];
  serverOrigin?: string;
}

export interface PauseTaskInput {
  userId: string;
  taskId: string;
  kind?: TaskPauseKind;
  message?: string;
  checkpoint?: string;
  nextStep?: string;
  inputRequestId?: string;
  sessionId?: string;
  notify?: boolean;
}

export interface CompleteTaskInput {
  userId: string;
  taskId: string;
  status: 'completed' | 'failed';
  stdout?: string;
  stderr?: string;
  error?: string | null;
  paused?: boolean;
  pauseMessage?: string;
  sessionId?: string;
}

export interface ResumeTaskInput {
  userId: string;
  taskId: string;
  message?: string;
  inputNames?: string[];
  serverOrigin?: string;
  timeoutSeconds?: number;
}

export class TaskCoordinator extends DurableObject<Env> {
  private initialized = false;
  private readonly frameWaiters = new Map<string, Set<(frame: ArrayBuffer | null) => void>>();

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      create table if not exists start_timestamps (
        ts integer not null
      );
      create table if not exists coordinator_meta (
        k text primary key,
        v text not null
      );
    `);
    this.initialized = true;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && url.pathname === '/tasks') {
        const input = (await request.json()) as CreateTaskInput;
        const result = await this.createTask(input);
        return Response.json(result.body, { status: result.status });
      }
      if (request.method === 'POST' && url.pathname === '/pause') {
        const input = (await request.json()) as PauseTaskInput;
        const result = await this.pauseTask(input);
        return Response.json(result.body, { status: result.status });
      }
      if (request.method === 'POST' && url.pathname === '/resume') {
        const input = (await request.json()) as ResumeTaskInput;
        const result = await this.resumeTask(input);
        return Response.json(result.body, { status: result.status });
      }
      if (request.method === 'POST' && url.pathname === '/cancel') {
        const body = (await request.json()) as { userId: string; taskId: string };
        const result = await this.cancelTask(body.userId, body.taskId);
        return Response.json(result.body, { status: result.status });
      }
      if (request.method === 'POST' && url.pathname === '/complete') {
        const input = (await request.json()) as CompleteTaskInput;
        const result = await this.completeTask(input);
        return Response.json(result.body, { status: result.status });
      }
      if (request.method === 'GET' && url.pathname === '/vnc/viewer') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const userId = url.searchParams.get('userId') ?? '';
        return this.handleVncViewerWebSocket(request, taskId, userId);
      }
      if (request.method === 'GET' && url.pathname === '/rtc/viewer') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const userId = url.searchParams.get('userId') ?? '';
        return this.handleRtcViewerWebSocket(request, taskId, userId);
      }
      if (request.method === 'GET' && url.pathname === '/vnc/worker') {
        const taskId = url.searchParams.get('taskId') ?? '';
        const viewerId = url.searchParams.get('viewerId') ?? '';
        const computerId = url.searchParams.get('computerId') ?? '';
        return this.handleVncWorkerWebSocket(request, taskId, viewerId, computerId);
      }
      if (request.method === 'GET' && url.pathname === '/vnc/pending') {
        const taskId = url.searchParams.get('taskId') ?? '';
        return Response.json(this.getPendingVncViewers(taskId));
      }
      if (request.method === 'GET' && url.pathname === '/screen/machine') {
        return this.handleMachineWebSocket(request, url.searchParams.get('taskId') ?? '');
      }
      if (request.method === 'GET' && url.pathname === '/screen/frame') {
        return Response.json(
          await this.requestFrame(url.searchParams.get('taskId') ?? '', url.searchParams.get('seen') ?? ''),
        );
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (error) {
      return Response.json(
        { error: 'coordinator_error', message: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      );
    }
  }

  private async liveCloudTaskCount(userId: string): Promise<number> {
    const row = await this.env.DB.prepare(
      "select count(*) as c from tasks where user_id = ? and target in ('cloud', 'boat') and status in ('queued', 'running')",
    )
      .bind(userId)
      .first<{ c: number }>()
      .catch(() => ({ c: 0 }));
    return row?.c ?? 0;
  }

  private async createTask(input: CreateTaskInput): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = Date.now();
    const oneHourAgo = now - 3_600_000;

    this.ctx.storage.sql.exec('delete from start_timestamps where ts < ?', oneHourAgo);
    const startsLastHour =
      this.ctx.storage.sql.exec<{ c: number }>('select count(*) as c from start_timestamps').one().c ?? 0;
    const liveCount = await this.liveCloudTaskCount(input.userId);

    const target: 'cloud' | 'computer' = input.target === 'computer' ? 'computer' : 'cloud';

    if (target === 'cloud' && liveCount >= MAX_LIVE_TASKS) {
      return {
        status: 429,
        body: {
          error: 'busy_max_live',
          message: `Already running ${liveCount} live cloud tasks (max ${MAX_LIVE_TASKS}). Wait for one to finish or cancel it.`,
        },
      };
    }
    if (startsLastHour >= MAX_STARTS_PER_HOUR) {
      return {
        status: 429,
        body: {
          error: 'busy_rate_limit',
          message: `Hourly task start limit reached (${MAX_STARTS_PER_HOUR}/hour).`,
        },
      };
    }

    // Checked before anything is saved, so the chat never gets a task that could not start.
    const setup = target === 'cloud' ? await getCloudTaskSetup(this.env, input.userId) : null;
    if (setup?.missing) {
      return { status: 400, body: { error: setup.missing.error, message: setup.missing.message } };
    }

    // Check whether a cloud worker already exists. Only await Fly wake synchronously on
    // first-time setup (no worker row yet); once registered, queue immediately and wake
    // in the background so slow Fly API responses never delay task-start confirmation.
    const cloudWorker =
      target === 'cloud'
        ? await resolveCloudWorkerForUser(this.env.DB, input.userId, now).catch(() => null)
        : null;
    const flyWakeRes =
      target === 'cloud' && !cloudWorker
        ? await wakeFlyMachineIfConfigured(this.env, input.userId)
        : null;
    const flyWake = flyWakeRes ?? { configured: false, woke: false };
    if (target === 'cloud' && !cloudWorker && !flyWake.woke) {
      return {
        status: 400,
        body: {
          error: 'cloud_worker_not_configured',
          message: "Eevee's Machine is not ready yet. Open Settings → Plan to provision your cloud machine.",
        },
      };
    }

    const taskId = crypto.randomUUID();
    const sessionId = input.sessionId?.trim() || 'browser';
    const urgency = input.urgency ?? 'routine';
    const model = input.model?.trim() || null;
    const description = input.description.trim();
    const explicitTitle = cleanTaskTitle(input.title, description);
    const title = deriveTaskTitle(description, explicitTitle);

    const insertTaskRow = async (dbTarget: 'cloud' | 'boat' | 'computer'): Promise<void> => {
      try {
        await this.env.DB.prepare(
          'insert into tasks (id, user_id, session_id, title, description, status, target, computer_id, runner, model, urgency, created_at, updated_at) ' +
            'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
          .bind(
            taskId,
            input.userId,
            sessionId,
            title,
            description,
            'queued',
            dbTarget,
            input.computerId ?? null,
            'claude',
            model,
            urgency,
            now,
            now,
          )
          .run();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/check constraint/i.test(msg)) throw err;
        await this.env.DB.prepare(
          'insert into tasks (id, user_id, session_id, description, status, target, computer_id, runner, model, urgency, created_at, updated_at) ' +
            'values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
          .bind(
            taskId,
            input.userId,
            sessionId,
            description,
            'queued',
            dbTarget,
            input.computerId ?? null,
            'claude',
            model,
            urgency,
            now,
            now,
          )
          .run();
      }
    };

    try {
      await insertTaskRow(target);
    } catch (err) {
      // Legacy D1 schema (`0003_tasks_and_secrets.sql`) constrains target to ('boat', 'computer').
      if (target === 'cloud') {
        await insertTaskRow('boat');
      } else {
        throw err;
      }
    }

    this.ctx.storage.sql.exec('insert into start_timestamps (ts) values (?)', now);
    if (!explicitTitle) {
      this.ctx.waitUntil(this.nameTask(input.userId, taskId, description, title).catch(() => {}));
    }

    // Attach any recent chat-scoped secure inputs to this task.
    const attachedInputNames = await attachChatInputsToTask(
      this.env,
      input.userId,
      taskId,
      input.inputNames,
    ).catch(() => [] as string[]);

    if (target === 'computer') {
      await broadcastTaskUpdated(this.env, input.userId, { taskId, status: 'queued' }).catch(() => {});
      return {
        status: 202,
        body: {
          taskId,
          status: 'queued',
          target: 'computer',
          inputNames: attachedInputNames,
          scheduling: urgency === 'urgent' ? 'INTERRUPT' : 'WHEN_IDLE',
        },
      };
    }

    // Target === 'cloud': route to the user's persistent Fly.io cloud worker (or wake their SaaS Fly Machine).
    const { runner, accountSettings } = setup!;

    const effectiveModel =
      model ||
      (runner === 'eevee'
        ? resolveHostedTaskDefaultModel(this.env, accountSettings.eeveeModel)
        : runner === 'claude'
          ? accountSettings.claudeModel || this.env.CLAUDE_MODEL?.trim() || null
          : runner === 'codex'
            ? accountSettings.codexModel || this.env.CODEX_MODEL?.trim() || null
            : accountSettings.agyModel || this.env.AGY_MODEL?.trim() || null);

    await this.env.DB.prepare(
      "update tasks set status = 'queued', computer_id = ?, runner = ?, model = ?, updated_at = ? where id = ?",
    )
      .bind(cloudWorker?.id ?? null, runner, effectiveModel, Date.now(), taskId)
      .run();

    this.ctx.storage.sql.exec(
      "insert or replace into coordinator_meta (k, v) values ('user_id', ?)",
      input.userId,
    );
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_FIRST_TICK_MS);
    if (cloudWorker) {
      // Sent even when it looks online: `last_seen_at` stays fresh for two minutes after sleep,
      // and starting an already-running machine is a no-op.
      this.ctx.waitUntil(wakeFlyMachineIfConfigured(this.env, input.userId).catch(() => {}));
    }
    await broadcastTaskUpdated(this.env, input.userId, { taskId, status: 'queued' }).catch(() => {});

    return {
      status: 202,
      body: {
        taskId,
        status: 'queued',
        target: 'cloud',
        workerMode: 'vps',
        computerId: cloudWorker?.id ?? null,
        computerName: cloudWorker?.name ?? "Eevee's Machine",
        workerOnline: cloudWorker?.online ?? false,
        ...(flyWake.configured && !cloudWorker?.online ? { flyWoke: flyWake.woke } : {}),
        runner,
        inputNames: attachedInputNames,
        scheduling: urgency === 'urgent' ? 'INTERRUPT' : 'WHEN_IDLE',
      },
    };
  }

  /** Replaces the prompt-derived placeholder title, unless the runner has already set its own. */
  private async nameTask(userId: string, taskId: string, description: string, placeholder: string): Promise<void> {
    const row = await this.env.DB.prepare('select settings_json from user_settings where user_id = ?')
      .bind(userId)
      .first<{ settings_json: string }>()
      .catch(() => null);
    const settings = normalizeAccountSettings(parseSettingsJson(row?.settings_json));
    const adapter = await resolveProactiveModelAdapter(this.env, userId, { settings });
    const title = adapter ? await generateTaskTitle(adapter, description) : undefined;
    if (!title) return;
    const updated = await this.env.DB.prepare(
      'update tasks set title = ? where id = ? and user_id = ? and title = ? returning status',
    )
      .bind(title, taskId, userId, placeholder)
      .first<{ status: string }>();
    if (updated) await broadcastTaskUpdated(this.env, userId, { taskId, status: updated.status });
  }

  private async pauseTask(input: PauseTaskInput): Promise<{ status: number; body: Record<string, unknown> }> {
    const taskRow = await this.env.DB.prepare(
      'select id, user_id as userId, session_id as sessionId, status, stdout from tasks where id = ? and user_id = ?',
    )
      .bind(input.taskId, input.userId)
      .first<{
        id: string;
        userId: string;
        sessionId: string;
        status: string;
        stdout: string | null;
      }>();

    if (!taskRow) {
      return { status: 404, body: { error: 'not_found', message: 'Task not found.' } };
    }

    const now = Date.now();
    const existingRuntime = await getTaskRuntimeState(this.env, input.userId, input.taskId).catch(() => null);
    let capturedSessionId: string | null = input.sessionId?.trim() || existingRuntime?.runnerSessionId || null;
    if (!input.sessionId?.trim() && taskRow.stdout) {
      const parsed = parseTaskStream(taskRow.stdout);
      if (parsed.sessionId) capturedSessionId = parsed.sessionId;
    }

    const pauseKind: TaskPauseKind = input.kind ?? 'user';
    const pauseMessage =
      input.message?.trim() ||
      (pauseKind === 'input'
        ? 'Waiting for your secure input to continue.'
        : pauseKind === 'user'
          ? 'Paused by you. Resume whenever you are ready.'
          : 'Waiting on your confirmation to continue.');

    const checkpointSummary = input.checkpoint?.trim() || existingRuntime?.checkpoint?.summary || pauseMessage;

    await upsertTaskRuntimeState(this.env, input.userId, input.taskId, {
      state: 'paused',
      pauseKind,
      pauseMessage,
      pauseInputRequestId: input.inputRequestId ?? existingRuntime?.pauseInputRequestId ?? null,
      checkpoint: {
        summary: checkpointSummary,
        ...(input.nextStep?.trim() ? { nextStep: input.nextStep.trim() } : {}),
        savedAt: now,
      },
      runnerSessionId: capturedSessionId,
      pausedAt: now,
    });

    await trySetTaskPausedStatus(this.env, input.taskId, now);

    await appendTaskUpdate(this.env, input.userId, input.taskId, {
      kind: pauseKind === 'input' ? 'input_request' : 'pause',
      message: pauseMessage,
      metadata: {
        pauseKind,
        ...(input.inputRequestId ? { inputRequestId: input.inputRequestId } : {}),
      },
    }).catch(() => {});

    await broadcastTaskUpdated(this.env, input.userId, {
      taskId: input.taskId,
      status: 'paused',
      pauseMessage,
      pauseKind,
      pauseInputRequestId: input.inputRequestId ?? null,
    });

    const shouldNotify = input.notify === true || (input.notify !== false && pauseKind !== 'user');
    if (shouldNotify) {
      // A card already says what it needs, so it gets a phone notification and no message repeating it.
      if (input.inputRequestId) await sendPush(this.env, input.userId, { text: pauseMessage, urgency: 'timely' });
      else await postEeveeChatMessage(this.env, input.userId, pauseMessage);
    }

    return {
      status: 200,
      body: {
        taskId: input.taskId,
        status: 'paused',
        pauseKind,
        pauseMessage,
        runnerSessionId: capturedSessionId,
      },
    };
  }

  private async resumeTask(input: ResumeTaskInput): Promise<{ status: number; body: Record<string, unknown> }> {
    const taskRow = await this.env.DB.prepare(
      'select id, user_id as userId, session_id as sessionId, status, target, computer_id as computerId, runner, model from tasks where id = ? and user_id = ?',
    )
      .bind(input.taskId, input.userId)
      .first<{
        id: string;
        userId: string;
        sessionId: string;
        status: string;
        target: string;
        computerId: string | null;
        runner: string;
        model: string | null;
      }>();

    if (!taskRow) {
      return { status: 404, body: { error: 'not_found', message: 'Task not found.' } };
    }

    const runtimeState = await getTaskRuntimeState(this.env, input.userId, input.taskId).catch(() => null);
    const effectiveStatus = resolveEffectiveTaskStatus(taskRow.status, runtimeState);

    if (effectiveStatus === 'running' || effectiveStatus === 'provisioning' || effectiveStatus === 'queued') {
      return { status: 200, body: { taskId: input.taskId, status: effectiveStatus, alreadyRunning: true } };
    }
    if (effectiveStatus !== 'paused' && effectiveStatus !== 'completed' && effectiveStatus !== 'failed') {
      return {
        status: 409,
        body: { error: 'task_not_resumable', message: `Cannot resume a task in state "${effectiveStatus}".` },
      };
    }

    // Work on the user's own computer resumes there, never on Eevee's Machine.
    const onUserComputer = taskRow.target === 'computer';
    const liveCount = onUserComputer ? 0 : await this.liveCloudTaskCount(input.userId);
    if (liveCount >= MAX_LIVE_TASKS) {
      return {
        status: 429,
        body: {
          error: 'busy_max_live',
          message: `Already running ${liveCount} live cloud tasks (max ${MAX_LIVE_TASKS}). Wait for one to finish or cancel it.`,
        },
      };
    }

    await attachChatInputsToTask(this.env, input.userId, input.taskId, input.inputNames).catch(() => []);
    const availableInputs = await listAvailableInputNames(this.env, input.userId, input.taskId).catch(() => []);
    const now = Date.now();
    const cloudWorker = onUserComputer
      ? null
      : await resolveCloudWorkerForUser(this.env.DB, input.userId, now).catch(() => null);
    if (!onUserComputer && !cloudWorker) {
      return {
        status: 400,
        body: {
          error: 'cloud_worker_not_configured',
          message: 'Connect your persistent Fly.io / VPS cloud worker before resuming this task.',
        },
      };
    }

    // Unpinned computer tasks are claimed by whichever desktop polls first. A session only exists where it ran.
    const desktopId = onUserComputer ? await this.desktopComputerId(input.userId, taskRow.computerId) : null;
    const resumeComputerId = cloudWorker?.id ?? desktopId;

    const wasPaused = effectiveStatus === 'paused';
    const userReply =
      input.message?.trim() ||
      (wasPaused
        ? 'Done — please continue from where you paused.'
        : 'Continue this task from the current page and context.');

    await upsertTaskRuntimeState(this.env, input.userId, input.taskId, {
      state: 'active',
      pauseKind: null,
      pauseInputRequestId: null,
      ...(wasPaused ? {} : { pauseMessage: null }),
      ...(onUserComputer && !desktopId ? { runnerSessionId: null } : {}),
      resumeCount: (runtimeState?.resumeCount ?? 0) + 1,
      lastResumeMessage: userReply,
      resumedAt: now,
    });

    await this.env.DB.prepare(
      "update tasks set status = 'queued', computer_id = ?, error = null, finished_at = null, updated_at = ? where id = ? and user_id = ?",
    )
      .bind(resumeComputerId, now, input.taskId, input.userId)
      .run();

    this.ctx.storage.sql.exec(
      "insert or replace into coordinator_meta (k, v) values ('user_id', ?)",
      input.userId,
    );
    if (cloudWorker) {
      await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_FIRST_TICK_MS);
      this.ctx.waitUntil(wakeFlyMachineIfConfigured(this.env, input.userId).catch(() => {}));
    }

    await appendTaskUpdate(this.env, input.userId, input.taskId, {
      kind: 'resumed',
      message: userReply,
      metadata: {
        workerMode: cloudWorker ? 'vps' : 'computer',
        inputCount: availableInputs.length,
      },
    }).catch(() => {});

    await broadcastTaskUpdated(this.env, input.userId, {
      taskId: input.taskId,
      status: 'queued',
      pauseMessage: null,
      pauseKind: null,
      pauseInputRequestId: null,
    });

    return {
      status: 202,
      body: {
        taskId: input.taskId,
        status: 'queued',
        workerMode: cloudWorker ? 'vps' : 'computer',
        ...(resumeComputerId ? { computerId: resumeComputerId } : {}),
      },
    };
  }

  /** The task's own computer, or null when it is gone or is really a cloud worker. */
  private async desktopComputerId(userId: string, computerId: string | null): Promise<string | null> {
    if (!computerId) return null;
    const row = await this.env.DB.prepare('select capabilities from computers where id = ? and user_id = ?')
      .bind(computerId, userId)
      .first<{ capabilities: string | null }>();
    if (!row || parseCapabilitiesList(row.capabilities).includes(CLOUD_WORKER_CAPABILITY)) return null;
    return computerId;
  }

  private async completeTask(input: CompleteTaskInput): Promise<{ status: number; body: Record<string, unknown> }> {
    const existingRuntime = await getTaskRuntimeState(this.env, input.userId, input.taskId).catch(() => null);
    const decision = resolveAutoPauseDecision({
      status: input.status,
      paused: input.paused,
      pauseMessage: input.pauseMessage,
      sessionId: input.sessionId,
      stdout: input.stdout,
      stderr: input.stderr,
      error: input.error,
      existingSessionId: existingRuntime?.runnerSessionId ?? null,
    });

    if (decision.shouldPause) {
      const pauseResult = await this.pauseTask({
        userId: input.userId,
        taskId: input.taskId,
        kind: decision.pauseKind ?? 'action',
        message: decision.pauseMessage,
        checkpoint: decision.checkpoint,
        inputRequestId: decision.inputRequestId,
        sessionId: decision.runnerSessionId ?? undefined,
        notify: true,
      });
      return {
        status: pauseResult.status,
        body: {
          ...pauseResult.body,
          paused: pauseResult.status === 200,
          autoPaused: decision.autoPaused,
          ...(decision.blockerKind ? { blockerKind: decision.blockerKind } : {}),
        },
      };
    }

    return {
      status: 200,
      body: {
        taskId: input.taskId,
        status: input.status,
        paused: false,
        runnerSessionId: decision.runnerSessionId,
      },
    };
  }

  private async cancelTask(userId: string, taskId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const now = Date.now();
    await this.env.DB.prepare(
      "update tasks set status = 'cancelled', finished_at = ?, updated_at = ? where id = ? and user_id = ? and status in ('queued', 'provisioning', 'running', 'paused')",
    )
      .bind(now, now, taskId, userId)
      .run();

    await upsertTaskRuntimeState(this.env, userId, taskId, {
      state: 'completed',
      pauseKind: null,
      pauseMessage: null,
      pauseInputRequestId: null,
    }).catch(() => {});

    await deleteTaskInputValues(this.env, userId, taskId).catch(() => {});
    await broadcastTaskUpdated(this.env, userId, { taskId, status: 'cancelled' });

    return { status: 200, body: { taskId, status: 'cancelled' } };
  }

  private async failTask(taskId: string, message: string): Promise<void> {
    const now = Date.now();
    await this.env.DB.prepare(
      "update tasks set status = 'failed', error = ?, finished_at = ?, updated_at = ? where id = ?",
    )
      .bind(message, now, now, taskId)
      .run();
  }

  /**
   * Durable watchdog alarm for cloud tasks:
   * - Retries waking a sleeping Fly.io Machine if a task sits queued >5s.
   * - Fails stuck queued tasks (>3m) or stale running tasks (no heartbeat >2m, e.g. OOM/crash)
   *   so tasks never hang forever.
   * - Stops scheduling once no active cloud tasks remain (zero idle DO cost).
   */
  async alarm(): Promise<void> {
    this.ensureSchema();
    const meta = this.ctx.storage.sql
      .exec<{ v: string }>("select v from coordinator_meta where k = 'user_id'")
      .toArray()[0];
    const userId = meta?.v?.trim();
    if (!userId) return;

    const { results } = await this.env.DB.prepare(
      "select id, status, description, updated_at as updatedAt, created_at as createdAt from tasks where user_id = ? and target in ('cloud', 'boat') and status in ('queued', 'running')",
    )
      .bind(userId)
      .all<{ id: string; status: string; description: string; updatedAt: number; createdAt: number }>()
      .catch(() => ({ results: [] }));

    const active = results ?? [];
    if (active.length === 0) return;

    const now = Date.now();
    let needsWakeRetry = false;
    let queued = 0;
    let remaining = 0;

    for (const row of active) {
      const ageMs = now - (row.updatedAt || row.createdAt || now);
      if (row.status === 'queued') {
        if (ageMs >= QUEUED_TIMEOUT_MS) {
          const timeoutMsg = "Eevee's Machine did not wake in time to claim this task.";
          await this.failTask(row.id, timeoutMsg);
          await deleteTaskInputValues(this.env, userId, row.id).catch(() => {});
          await broadcastTaskUpdated(this.env, userId, { taskId: row.id, status: 'failed' });
          await reportTaskCompletionToChat({
            env: this.env,
            userId,
            taskId: row.id,
            status: 'failed',
            previousStatus: row.status,
            description: row.description ?? '',
            error: timeoutMsg,
          }).catch(() => {});
        } else {
          if (ageMs >= QUEUED_RETRY_WAKE_MS) needsWakeRetry = true;
          queued++;
          remaining++;
        }
      } else if (row.status === 'running') {
        const paymentGrant = await getTaskPaymentGrantState(this.env, userId, row.id, now).catch(() => null);
        const staleLimitMs =
          paymentGrant?.paymentStatus === 'awaiting_bank'
            ? BANK_APPROVAL_STALE_HEARTBEAT_MS
            : RUNNING_STALE_HEARTBEAT_MS;
        if (ageMs >= staleLimitMs) {
          const runtimeState = await getTaskRuntimeState(this.env, userId, row.id).catch(() => null);
          const alreadyRecovered = (runtimeState?.resumeCount ?? 0) >= 1;
          if (!alreadyRecovered) {
            // Auto-recover once from a mid-task VM crash/OOM by re-queuing and resuming from /data/task-sessions.
            await upsertTaskRuntimeState(this.env, userId, row.id, {
              state: 'active',
              resumeCount: (runtimeState?.resumeCount ?? 0) + 1,
              lastResumeMessage:
                "Eevee's Machine restarted mid-task. Resume from where you left off without repeating completed work.",
              resumedAt: now,
            }).catch(() => {});
            await this.env.DB.prepare(
              "update tasks set status = 'queued', updated_at = ? where id = ? and status = 'running'",
            )
              .bind(now, row.id)
              .run();
            await broadcastTaskUpdated(this.env, userId, { taskId: row.id, status: 'queued' });
            needsWakeRetry = true;
            queued++;
            remaining++;
          } else {
            const staleMsg = "Eevee's Machine stopped responding mid-task (crash or timeout).";
            await this.failTask(row.id, staleMsg);
            await deleteTaskInputValues(this.env, userId, row.id).catch(() => {});
            await broadcastTaskUpdated(this.env, userId, { taskId: row.id, status: 'failed' });
            await reportTaskCompletionToChat({
              env: this.env,
              userId,
              taskId: row.id,
              status: 'failed',
              previousStatus: row.status,
              description: row.description ?? '',
              error: staleMsg,
            }).catch(() => {});
          }
        } else {
          remaining++;
        }
      }
    }

    if (needsWakeRetry) {
      await wakeFlyMachineIfConfigured(this.env, userId).catch(() => {});
    }

    if (remaining > 0) {
      await this.ctx.storage.setAlarm(Date.now() + (queued > 0 ? WATCHDOG_QUEUED_INTERVAL_MS : WATCHDOG_INTERVAL_MS));
    }
  }

  // --- Live Cloud VNC WebSocket Relay (1:1 viewer <-> cloud worker TCP RFB pipe) ---

  private handleVncViewerWebSocket(request: Request, taskId: string, userId: string): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!taskId || !userId) {
      return Response.json({ error: 'missing_params' }, { status: 400 });
    }

    const viewerId = crypto.randomUUID();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['vnc-viewer', `vnc-task:${taskId}`, `vnc-pair:${viewerId}`]);
    server.serializeAttachment({
      kind: 'vnc-viewer',
      taskId,
      viewerId,
      userId,
      connectedAt: Date.now(),
    });
    this.tellMachine(taskId, { type: 'viewer', viewerId });

    const requestedProtocols = (request.headers.get('sec-websocket-protocol') ?? '')
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    const headers = new Headers();
    if (requestedProtocols.includes('binary')) {
      headers.set('sec-websocket-protocol', 'binary');
    }

    return new Response(null, { status: 101, webSocket: client, headers });
  }

  private handleVncWorkerWebSocket(
    request: Request,
    taskId: string,
    viewerId: string,
    computerId: string,
  ): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!taskId || !viewerId) {
      return Response.json({ error: 'missing_params' }, { status: 400 });
    }

    const pairSockets = this.ctx.getWebSockets(`vnc-pair:${viewerId}`);
    const hasViewer = pairSockets.some((ws) => {
      try {
        const att = ws.deserializeAttachment() as { kind?: string; taskId?: string } | null;
        return att?.kind === 'vnc-viewer' && att.taskId === taskId;
      } catch {
        return false;
      }
    });
    if (!hasViewer) {
      return Response.json({ error: 'viewer_gone' }, { status: 410 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['vnc-worker', `vnc-task:${taskId}`, `vnc-pair:${viewerId}`]);
    server.serializeAttachment({
      kind: 'vnc-worker',
      taskId,
      viewerId,
      computerId,
      connectedAt: Date.now(),
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  /** The machine running a task keeps this open, so viewers and frame requests reach it without polling. */
  private handleMachineWebSocket(request: Request, taskId: string): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!taskId) return Response.json({ error: 'missing_params' }, { status: 400 });
    const tag = `screen-machine:${taskId}`;
    for (const old of this.ctx.getWebSockets(tag)) old.close(1000, 'replaced');
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({ kind: 'screen-machine', taskId });
    for (const viewerId of this.getPendingVncViewers(taskId).viewerIds) {
      server.send(JSON.stringify({ type: 'viewer', viewerId }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private handleRtcViewerWebSocket(request: Request, taskId: string, userId: string): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!taskId || !userId) {
      return Response.json({ error: 'missing_params' }, { status: 400 });
    }

    const viewerId = crypto.randomUUID();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['rtc-viewer', `rtc-task:${taskId}`, `rtc-pair:${viewerId}`]);
    server.serializeAttachment({
      kind: 'rtc-viewer',
      taskId,
      viewerId,
      userId,
      connectedAt: Date.now(),
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  private tellMachine(taskId: string, message: Record<string, unknown>): boolean {
    let sent = false;
    for (const ws of this.ctx.getWebSockets(`screen-machine:${taskId}`)) {
      try {
        ws.send(JSON.stringify(message));
        sent = true;
      } catch {
        // Closing: the machine reconnects by itself.
      }
    }
    return sent;
  }

  /** Asks the machine for one frame. Requests that arrive together share it. */
  private async requestFrame(taskId: string, seen: string): Promise<{ version: string | null; frame?: string }> {
    const waiters = this.frameWaiters.get(taskId) ?? new Set();
    if (waiters.size === 0 && !this.tellMachine(taskId, { type: 'frame' })) return { version: null };
    this.frameWaiters.set(taskId, waiters);
    const bytes = await new Promise<ArrayBuffer | null>((resolve) => {
      const done = (frame: ArrayBuffer | null) => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve(frame);
      };
      const timer = setTimeout(() => done(null), FRAME_TIMEOUT_MS);
      waiters.add(done);
    });
    if (!bytes || bytes.byteLength === 0) return { version: null };
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const version = encodeBytesToBase64(digest).slice(0, 16);
    if (version === seen) return { version };
    return { version, frame: `data:image/jpeg;base64,${encodeBytesToBase64(new Uint8Array(bytes))}` };
  }

  private getPendingVncViewers(taskId: string): { viewerIds: string[]; activeViewerCount: number } {
    if (!taskId) return { viewerIds: [], activeViewerCount: 0 };
    const sockets = this.ctx.getWebSockets(`vnc-task:${taskId}`);
    const viewerIds = new Set<string>();
    const pairedWorkerIds = new Set<string>();
    for (const ws of sockets) {
      try {
        const att = ws.deserializeAttachment() as { kind?: string; viewerId?: string } | null;
        if (!att?.viewerId) continue;
        if (att.kind === 'vnc-viewer') viewerIds.add(att.viewerId);
        else if (att.kind === 'vnc-worker') pairedWorkerIds.add(att.viewerId);
      } catch {}
    }
    const pending = Array.from(viewerIds).filter((id) => !pairedWorkerIds.has(id));
    return { viewerIds: pending, activeViewerCount: viewerIds.size };
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let viewerId: string | undefined;
    try {
      const att = ws.deserializeAttachment() as { kind?: string; taskId?: string; viewerId?: string } | null;
      if (att?.kind === 'screen-machine') {
        if (typeof message === 'string') {
          try {
            const parsed = JSON.parse(message) as { type?: unknown; viewerId?: unknown };
            if (
              (parsed.type === 'rtc-answer' || parsed.type === 'rtc-ice' || parsed.type === 'rtc-unavailable') &&
              typeof parsed.viewerId === 'string'
            ) {
              for (const viewer of this.ctx.getWebSockets(`rtc-pair:${parsed.viewerId}`)) {
                try {
                  viewer.send(message);
                } catch {}
              }
            }
          } catch {}
          return;
        }
        for (const done of [...(this.frameWaiters.get(att.taskId ?? '') ?? [])]) done(message);
        return;
      }
      if (att?.kind === 'rtc-viewer') {
        if (typeof message !== 'string' || !att.taskId || !att.viewerId) return;
        try {
          const parsed = JSON.parse(message) as Record<string, unknown>;
          if (parsed.type === 'rtc-offer' || parsed.type === 'rtc-ice') {
            const delivered = this.tellMachine(att.taskId, { ...parsed, viewerId: att.viewerId });
            if (!delivered && parsed.type === 'rtc-offer') {
              ws.send(JSON.stringify({ type: 'rtc-unavailable' }));
            }
          }
        } catch {}
        return;
      }
      viewerId = att?.viewerId;
    } catch {
      return;
    }
    if (!viewerId) return;

    const peers = this.ctx.getWebSockets(`vnc-pair:${viewerId}`);
    for (const peer of peers) {
      if (peer === ws) continue;
      try {
        peer.send(message);
      } catch {
        try {
          peer.close(1011, 'relay_send_failed');
        } catch {}
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    this.closeVncPeer(ws, code === 1000 ? 1000 : 1001, 'peer_closed');
    try {
      ws.close(code, 'closed');
    } catch {}
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.closeVncPeer(ws, 1011, 'peer_error');
    try {
      ws.close(1011, 'error');
    } catch {}
  }

  private closeVncPeer(ws: WebSocket, code: number, reason: string): void {
    try {
      const att = ws.deserializeAttachment() as { kind?: string; taskId?: string; viewerId?: string } | null;
      if (!att?.viewerId) return;
      if (att.kind === 'rtc-viewer' && att.taskId) {
        this.tellMachine(att.taskId, { type: 'rtc-close', viewerId: att.viewerId });
        return;
      }
      for (const peer of this.ctx.getWebSockets(`vnc-pair:${att.viewerId}`)) {
        if (peer === ws) continue;
        try {
          peer.close(code, reason);
        } catch {}
      }
    } catch {}
  }
}
