/**
 * How a background result is allowed to reach the user.
 *
 * This mirrors the scheduling modes gemini-live-duplex-1 accepts on a
 * function_result / tool return, and the same three modes are used between
 * the backend and the desktop client so a result keeps its intent end to end.
 */
export const SCHEDULING_MODES = ['INTERRUPT', 'WHEN_IDLE', 'SILENT'] as const;

export type SchedulingMode = (typeof SCHEDULING_MODES)[number];

/** Default for background work that is not urgent. */
export const DEFAULT_SCHEDULING_MODE: SchedulingMode = 'WHEN_IDLE';

/**
 * How content is fed into a live session.
 * `silent` seeds context (memory, active tasks) without the assistant
 * announcing it out loud at session start.
 */
export const SESSION_INPUT_MODES = ['text', 'silent'] as const;
export type SessionInputMode = (typeof SESSION_INPUT_MODES)[number];

export interface SchedulingPolicy {
  mode: SchedulingMode;
  /** Why this mode was chosen. Useful in logs and in the MCP result envelope. */
  reason?: string;
}

export function isSchedulingMode(value: unknown): value is SchedulingMode {
  return typeof value === 'string' && (SCHEDULING_MODES as readonly string[]).includes(value);
}

export type ResultUrgency = 'routine' | 'urgent' | 'context_only';

/**
 * Maps an outcome to a scheduling mode.
 *
 * - urgent failures and alerts speak immediately (INTERRUPT)
 * - ordinary background results wait for a natural pause (WHEN_IDLE)
 * - context that only needs to be absorbed stays quiet (SILENT)
 */
export function schedulingForUrgency(urgency: ResultUrgency): SchedulingMode {
  switch (urgency) {
    case 'urgent':
      return 'INTERRUPT';
    case 'context_only':
      return 'SILENT';
    case 'routine':
    default:
      return 'WHEN_IDLE';
  }
}
