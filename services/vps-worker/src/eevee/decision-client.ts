/**
 * Lightweight VM-side client for the hosted `gemini-decision-2` proxy
 * (`/v1/task-runtime/:taskId/llm/decisions`, $0.10/1M input, $0 output, ~120ms).
 *
 * Enables multimodal step verification (text + screenshots) inside the Fly Machine without
 * exposing `GEMINI_API_KEY`: detects visual CAPTCHAs, login/2FA/3DS walls, and whether a
 * cheap model (`claude-haiku-5-5` / `gpt-6-luna`) is stuck and needs promotion.
 */

import type { TaskRuntimeCredentials } from './secrets.js';

export interface StepDecisionImage {
  data: string;
  mimeType: string;
}

export interface StepDecisionVerdict {
  hasActiveCaptcha: boolean;
  hasBlockingWall: boolean;
  makingProgress: boolean;
  needsStrongerModel: boolean;
  /** True when the agent already has all verified facts/outcomes and should synthesize immediately. */
  taskAlreadySolved: boolean;
  /** True when bumping reasoning effort on the current cached model should suffice before switching providers. */
  needsHigherEffort: boolean;
}

const DEFAULT_STEP_DECISION_TIMEOUT_MS = 2_000;

export async function evaluateStepWithDecision(input: {
  runtime: TaskRuntimeCredentials;
  taskDescription: string;
  stepNumber: number;
  currentModel: string;
  assistantText: string;
  toolOutputs: readonly string[];
  screenshot?: StepDecisionImage | null;
  consecutiveToolErrors: number;
  doomLoopCount: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<StepDecisionVerdict | null> {
  const url = `${input.runtime.serverUrl.replace(/\/+$/, '')}/v1/task-runtime/${encodeURIComponent(input.runtime.taskId)}/llm/decisions`;
  const fetchImpl = input.fetchImpl ?? fetch;

  const toolSnippet = input.toolOutputs
    .map((t) => t.slice(0, 1_000))
    .join('\n---\n')
    .slice(0, 3_000);
  const summaryText = [
    `Task: ${input.taskDescription.slice(0, 400)}`,
    `Step: ${input.stepNumber + 1} | Model: ${input.currentModel} | Consecutive errors: ${input.consecutiveToolErrors} | Repeated call count: ${input.doomLoopCount}`,
    input.assistantText ? `Assistant note: ${input.assistantText.slice(0, 600)}` : '',
    toolSnippet ? `Latest tool outputs:\n${toolSnippet}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const inputPayload = input.screenshot?.data
    ? [
        { type: 'text', text: summaryText },
        {
          type: 'image',
          data: input.screenshot.data,
          mime_type: input.screenshot.mimeType || 'image/jpeg',
        },
      ]
    : summaryText;

  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(input.signal?.reason);
  input.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(new Error('step decision timeout')), input.timeoutMs ?? DEFAULT_STEP_DECISION_TIMEOUT_MS);
  timer.unref?.();

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.runtime.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-decision-2',
        input: inputPayload,
        questions: {
          has_active_captcha: {
            type: 'noul',
            instructions:
              'Is there an active CAPTCHA, anti-bot verification, Cloudflare Turnstile, or human-check puzzle actively blocking progress right now (ignore passive footer badges)?',
          },
          has_blocking_wall: {
            type: 'noul',
            instructions:
              'Is the page blocked by a login wall, 2FA/OTP code prompt, or bank 3DS approval dialog requiring human credentials or approval?',
          },
          making_progress: {
            type: 'noul',
            instructions:
              'Based on the latest tool outputs and state, is the autonomous agent making real progress toward completing the task rather than looping or failing?',
          },
          needs_stronger_model: {
            type: 'noul',
            instructions:
              'Is the current model struggling with complex reasoning, broken selectors, or multi-constraint logic such that promoting to a stronger model is necessary to finish correctly?',
          },
          task_already_solved: {
            type: 'noul',
            instructions:
              'Has the agent already gathered every concrete verified fact or completed the user-requested action so it can stop calling tools and deliver the final answer immediately?',
          },
          needs_higher_effort: {
            type: 'noul',
            instructions:
              'Is this step mildly tricky (error recovery, subtle DOM selector, or multi-constraint check) where higher reasoning effort on the current model would help without switching models?',
          },
        },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as {
      answers?: Record<string, { noul?: number }>;
    } | null;
    if (!payload?.answers || typeof payload.answers !== 'object') return null;

    return {
      hasActiveCaptcha: (payload.answers.has_active_captcha?.noul ?? 0) >= 0.7,
      hasBlockingWall: (payload.answers.has_blocking_wall?.noul ?? 0) >= 0.75,
      makingProgress: (payload.answers.making_progress?.noul ?? 1) >= 0.4,
      needsStrongerModel: (payload.answers.needs_stronger_model?.noul ?? 0) >= 0.7,
      taskAlreadySolved: (payload.answers.task_already_solved?.noul ?? 0) >= 0.85,
      needsHigherEffort: (payload.answers.needs_higher_effort?.noul ?? 0) >= 0.65,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onParentAbort);
  }
}
