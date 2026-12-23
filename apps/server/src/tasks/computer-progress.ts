import { deriveTaskTitle, parseTaskStream, type TaskPauseKind } from '@eevee/shared';
import type { Env } from '../env.js';
import { upsertTaskArtifacts } from './artifacts.js';
import { appendTaskUpdate, upsertTaskRuntimeState } from './runtime-state.js';

export interface RecoverableBlocker {
  kind: 'auth' | 'input' | 'user';
  message: string;
}

const BANK_3DS_PATTERNS: RegExp[] = [
  /\b3d[- ]?secure\b/i,
  /\bapprove in your .{0,30} app\b/i,
  /\bauthorize this purchase\b/i,
  /\bverificaci[oó]n bancaria\b/i,
  /\bapp de (?:nu|bbva|santander|banamex|citibanamex|hsbc|banorte|amex)\b/i,
  /\bsafekey\b/i,
  /\bvisa secure\b/i,
  /\bmastercard (?:id check|identity check|securecode)\b/i,
];

const TWO_FA_PATTERNS: RegExp[] = [
  /\b(?:2fa|two[- ]factor|multi[- ]factor|mfa)\b/i,
  /\b(?:otp|one[- ]time (?:passcode|password|code)|verification code|security code)\b/i,
  /\b(?:tap yes on your phone|approve (?:the )?(?:sign[- ]?in|login|notification|prompt)|check your phone|authenticator app|google prompt)\b/i,
  /\benter (?:the )?(?:6[- ]digit |six[- ]digit )?code\b/i,
];

const CAPTCHA_PATTERNS: RegExp[] = [
  /\b(?:captcha|recaptcha|hcaptcha|funcaptcha|arkose)\b/i,
  /\bcloudflare turnstile\b/i,
  /\b(?:verify you are human|verify that you are human|prove you(?:'re| are) human|human verification|are you a robot|i(?:'m| am) not a robot|bot check|anti[- ]bot challenge)\b/i,
];

const LOGIN_WALL_PATTERNS: RegExp[] = [
  /\b(?:please sign in|please log in|sign in to continue|log in to continue|login required|sign[- ]in required|authentication required|password required|enter your password|session expired|your session has expired|re-?authenticate to continue|login wall)\b/i,
];

/**
 * Conservatively detects clear human-in-the-loop walls (2FA, CAPTCHA, login walls)
 * in task output/errors so a resumable task can pause instead of failing.
 *
 * Returns `null` for ordinary code, network, or runtime errors.
 */
export function classifyRecoverableBlocker(text: string): RecoverableBlocker | null {
  if (typeof text !== 'string' || !text.trim()) return null;

  if (BANK_3DS_PATTERNS.some((re) => re.test(text))) {
    return { kind: 'auth', message: 'Needs bank app approval (3DS) to finish payment.' };
  }
  if (TWO_FA_PATTERNS.some((re) => re.test(text))) {
    return { kind: 'auth', message: 'Needs your 2FA / verification step to continue.' };
  }
  if (CAPTCHA_PATTERNS.some((re) => re.test(text))) {
    return {
      kind: 'user',
      message: 'Hit a human verification check, complete it and let me know to continue.',
    };
  }
  if (LOGIN_WALL_PATTERNS.some((re) => re.test(text))) {
    return { kind: 'input', message: 'Needs sign-in credentials to continue.' };
  }
  return null;
}

export function blockerKindToPauseKind(kind: RecoverableBlocker['kind']): TaskPauseKind {
  if (kind === 'auth') return 'action';
  return kind;
}

export interface AutoPauseInput {
  status: 'completed' | 'failed';
  paused?: boolean;
  pauseMessage?: string;
  sessionId?: string | null;
  stdout?: string;
  stderr?: string;
  error?: string | null;
  existingSessionId?: string | null;
}

export interface AutoPauseDecision {
  shouldPause: boolean;
  autoPaused: boolean;
  pauseKind?: TaskPauseKind;
  blockerKind?: RecoverableBlocker['kind'];
  pauseMessage?: string;
  checkpoint?: string;
  inputRequestId?: string;
  runnerSessionId: string | null;
}

/**
 * Evaluates whether a finishing cloud or computer task should transition to `paused`
 * instead of completing or failing.
 */
export function resolveAutoPauseDecision(input: AutoPauseInput): AutoPauseDecision {
  const parsed = parseTaskStream(input.stdout ?? '');
  const runnerSessionId =
    (typeof input.sessionId === 'string' && input.sessionId.trim()) ||
    parsed.sessionId ||
    input.existingSessionId ||
    null;

  if (input.paused === true) {
    return {
      shouldPause: true,
      autoPaused: false,
      pauseKind: 'action',
      pauseMessage: input.pauseMessage?.trim() || 'Task paused and waiting for you to continue.',
      runnerSessionId,
    };
  }

  if (parsed.pauseRequest) {
    return {
      shouldPause: true,
      autoPaused: false,
      pauseKind: parsed.pauseRequest.kind ?? 'action',
      pauseMessage: parsed.pauseRequest.message,
      ...(parsed.pauseRequest.checkpoint ? { checkpoint: parsed.pauseRequest.checkpoint } : {}),
      ...(parsed.pauseRequest.inputRequestId ? { inputRequestId: parsed.pauseRequest.inputRequestId } : {}),
      runnerSessionId,
    };
  }

  if (input.status === 'failed' && runnerSessionId) {
    const combined = [input.error, input.stderr, parsed.result, input.stdout]
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .join('\n');
    const blocker = classifyRecoverableBlocker(combined);
    if (blocker) {
      return {
        shouldPause: true,
        autoPaused: true,
        pauseKind: blockerKindToPauseKind(blocker.kind),
        blockerKind: blocker.kind,
        pauseMessage: input.pauseMessage?.trim() || blocker.message,
        checkpoint: blocker.message,
        runnerSessionId,
      };
    }
  }

  return {
    shouldPause: false,
    autoPaused: false,
    runnerSessionId,
  };
}

export type ComputerTaskProgressBody = {
  stdoutDelta?: string;
  stderrDelta?: string;
  stdout?: string;
  stderr?: string;
  step?: number;
  tool?: string;
  detail?: string;
  message?: string;
  sessionId?: string;
};

export interface ComputerTaskProgressResult {
  ok: boolean;
  cancelled: boolean;
  notFound?: boolean;
}

const MAX_OUTPUT_CHARS = 120_000;

export async function handleComputerTaskProgress(
  env: Env,
  userId: string,
  computerId: string,
  taskId: string,
  body: ComputerTaskProgressBody = {},
): Promise<ComputerTaskProgressResult> {
  const now = Date.now();

  await env.DB.prepare('update computers set last_seen_at = ? where id = ? and user_id = ?')
    .bind(now, computerId, userId)
    .run()
    .catch(() => {});

  const existing = await env.DB.prepare(
    'select status, computer_id as computerId, stdout, stderr, started_at as startedAt from tasks where id = ? and user_id = ?',
  )
    .bind(taskId, userId)
    .first<{
      status: string;
      computerId: string | null;
      stdout: string | null;
      stderr: string | null;
      startedAt: number | null;
    }>();

  if (!existing) {
    return { ok: false, cancelled: true, notFound: true };
  }
  if (existing.computerId && existing.computerId !== computerId) {
    return { ok: false, cancelled: true, notFound: true };
  }
  if (existing.status === 'cancelled') {
    return { ok: true, cancelled: true };
  }

  const hasOutputUpdate =
    body.stdout !== undefined ||
    body.stderr !== undefined ||
    Boolean(body.stdoutDelta) ||
    Boolean(body.stderrDelta);

  let sessionIdFromOutput: string | null = null;

  if (hasOutputUpdate) {
    const nextStdout =
      typeof body.stdout === 'string'
        ? body.stdout.slice(-MAX_OUTPUT_CHARS)
        : ((existing.stdout ?? '') + (typeof body.stdoutDelta === 'string' ? body.stdoutDelta : '')).slice(
            -MAX_OUTPUT_CHARS,
          );
    const nextStderr =
      typeof body.stderr === 'string'
        ? body.stderr.slice(-MAX_OUTPUT_CHARS)
        : ((existing.stderr ?? '') + (typeof body.stderrDelta === 'string' ? body.stderrDelta : '')).slice(
            -MAX_OUTPUT_CHARS,
          );

    const parsed = parseTaskStream(nextStdout);
    sessionIdFromOutput = parsed.sessionId ?? null;
    const nextTitle = parsed.title ? deriveTaskTitle(parsed.title, parsed.title) : null;
    const durationMs =
      parsed.durationMs ?? (existing.startedAt ? Math.max(0, now - existing.startedAt) : null);

    try {
      await env.DB.prepare(
        'update tasks set title = coalesce(?, title), stdout = ?, stderr = ?, result = ?, steps_json = ?, tools_used_json = ?, duration_ms = ?, usage_json = ?, updated_at = ? where id = ? and user_id = ?',
      )
        .bind(
          nextTitle,
          nextStdout,
          nextStderr,
          parsed.result,
          JSON.stringify(parsed.steps),
          JSON.stringify(parsed.toolsUsed),
          durationMs,
          parsed.usage ? JSON.stringify(parsed.usage) : null,
          now,
          taskId,
          userId,
        )
        .run();
    } catch {
      await env.DB.prepare(
        'update tasks set stdout = ?, stderr = ?, updated_at = ? where id = ? and user_id = ?',
      )
        .bind(nextStdout, nextStderr, now, taskId, userId)
        .run();
    }

    if (parsed.artifacts.length > 0) {
      await upsertTaskArtifacts(env, userId, taskId, parsed.artifacts).catch(() => {});
    }
  } else {
    // Heartbeat with no new output: bump updated_at so the DO watchdog knows the worker is alive.
    await env.DB.prepare('update tasks set updated_at = ? where id = ? and user_id = ?')
      .bind(now, taskId, userId)
      .run()
      .catch(() => {});
  }

  const effectiveSessionId =
    (typeof body.sessionId === 'string' && body.sessionId.trim()) || sessionIdFromOutput || null;
  if (effectiveSessionId) {
    await upsertTaskRuntimeState(env, userId, taskId, {
      runnerSessionId: effectiveSessionId,
    }).catch(() => {});
  }

  const progressMessage =
    (typeof body.message === 'string' && body.message.trim()) ||
    (typeof body.detail === 'string' && body.detail.trim()) ||
    (typeof body.tool === 'string' && body.tool.trim()
      ? typeof body.step === 'number'
        ? `Step ${body.step}: ${body.tool.trim()}`
        : `Running ${body.tool.trim()}`
      : '');

  if (progressMessage) {
    await appendTaskUpdate(env, userId, taskId, {
      kind: 'progress',
      message: progressMessage,
      metadata: {
        computerId,
        ...(typeof body.step === 'number' ? { step: body.step } : {}),
        ...(typeof body.tool === 'string' && body.tool.trim() ? { tool: body.tool.trim() } : {}),
      },
    }).catch(() => {});
  }

  return { ok: true, cancelled: false };
}
