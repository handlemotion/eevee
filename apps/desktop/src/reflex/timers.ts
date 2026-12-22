/**
 * Fast local countdown timer manager for Eevee Desktop.
 *
 * Handles `set_timer`, `list_timers`, and `cancel_timer` in <1ms directly in
 * the Electron main process, persists active timers across app restarts, and
 * fires a native sound + OS notification when a timer finishes.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  formatTimerDuration,
  parseTimerDurationSeconds,
  TIMER_REFLEX_TOOLS,
} from '@eevee/shared';

export { TIMER_REFLEX_TOOLS };

export interface ActiveTimerRecord {
  id: string;
  label: string;
  durationSeconds: number;
  createdAt: number;
  endsAt: number;
}

export interface ActiveTimerView extends ActiveTimerRecord {
  remainingSeconds: number;
  remainingHuman: string;
  endsAtIso: string;
}

export interface TimerScheduler {
  setTimeout(fn: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DesktopTimerManagerOptions {
  /** Optional directory where `timers.json` is persisted across restarts. */
  stateDir?: string;
  /** Clock function (injectable for deterministic tests). */
  now?: () => number;
  /** Timer scheduler (injectable for deterministic tests). */
  scheduler?: TimerScheduler;
  /** Called when a countdown reaches zero. */
  onTimerDone?: (timer: ActiveTimerRecord) => void;
}

const DEFAULT_SCHEDULER: TimerScheduler = {
  setTimeout: (fn, delayMs) => {
    const t = setTimeout(fn, delayMs);
    if (typeof t === 'object' && t !== null && 'unref' in t && typeof t.unref === 'function') {
      t.unref();
    }
    return t;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

export class DesktopTimerManager {
  private readonly persistPath?: string;
  private readonly nowFn: () => number;
  private readonly scheduler: TimerScheduler;
  private readonly onTimerDone?: (timer: ActiveTimerRecord) => void;

  private readonly timers = new Map<string, ActiveTimerRecord>();
  private readonly handles = new Map<string, unknown>();

  constructor(options: DesktopTimerManagerOptions = {}) {
    this.persistPath = options.stateDir ? join(options.stateDir, 'timers.json') : undefined;
    this.nowFn = options.now ?? (() => Date.now());
    this.scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
    this.onTimerDone = options.onTimerDone;
    this.restorePersistedTimers();
  }

  /** Creates and arms a new countdown timer. */
  setTimer(input: { durationSeconds: number; label?: string }): ActiveTimerView {
    const durationSeconds = Math.max(1, Math.round(input.durationSeconds));
    const now = this.nowFn();
    const label = (input.label ?? '').trim().slice(0, 80);
    const record: ActiveTimerRecord = {
      id: `tmr_${randomUUID().slice(0, 8)}`,
      label,
      durationSeconds,
      createdAt: now,
      endsAt: now + durationSeconds * 1000,
    };
    this.timers.set(record.id, record);
    this.armTimer(record, now);
    this.persist();
    return this.toView(record, now);
  }

  /** Lists all active timers sorted by soonest completion first. */
  listTimers(): ActiveTimerView[] {
    const now = this.nowFn();
    const views: ActiveTimerView[] = [];
    for (const record of this.timers.values()) {
      views.push(this.toView(record, now));
    }
    views.sort((a, b) => a.endsAt - b.endsAt);
    return views;
  }

  /** Cancels timers by ID, fuzzy label match, `all: true`, or sole active timer. */
  cancelTimer(opts: { timerId?: string; label?: string; all?: boolean } = {}): {
    cancelled: ActiveTimerRecord[];
    remainingCount: number;
  } {
    const cancelled: ActiveTimerRecord[] = [];

    if (opts.all === true) {
      for (const record of this.timers.values()) {
        this.disarm(record.id);
        cancelled.push(record);
      }
      this.timers.clear();
      this.persist();
      return { cancelled, remainingCount: 0 };
    }

    const timerId = opts.timerId?.trim() ?? '';
    if (timerId) {
      const found = this.timers.get(timerId);
      if (found) {
        this.disarm(found.id);
        this.timers.delete(found.id);
        cancelled.push(found);
        this.persist();
      }
      return { cancelled, remainingCount: this.timers.size };
    }

    const labelQuery = opts.label?.trim().toLowerCase() ?? '';
    if (labelQuery) {
      for (const record of this.timers.values()) {
        if (record.label.toLowerCase().includes(labelQuery)) {
          this.disarm(record.id);
          this.timers.delete(record.id);
          cancelled.push(record);
        }
      }
      if (cancelled.length > 0) this.persist();
      return { cancelled, remainingCount: this.timers.size };
    }

    // If no filter was provided and exactly one timer is active, cancel it cleanly.
    if (this.timers.size === 1) {
      const only = this.timers.values().next().value as ActiveTimerRecord;
      this.disarm(only.id);
      this.timers.delete(only.id);
      cancelled.push(only);
      this.persist();
    }

    return { cancelled, remainingCount: this.timers.size };
  }

  /** Dispatches `set_timer`, `list_timers`, or `cancel_timer` tool calls. */
  execute(
    name: string,
    args: Record<string, unknown>,
  ): { isError: boolean; result: Record<string, unknown> } {
    if (name === 'set_timer') {
      const durationSeconds = parseTimerDurationSeconds(args);
      if (durationSeconds === null) {
        return {
          isError: true,
          result: { error: 'Provide a positive duration (durationSeconds, durationMinutes, or duration string).' },
        };
      }
      const label = typeof args.label === 'string' ? args.label.trim() : '';
      const timer = this.setTimer({ durationSeconds, ...(label ? { label } : {}) });
      return {
        isError: false,
        result: {
          ok: true,
          timer,
          formattedDuration: formatTimerDuration(durationSeconds),
        },
      };
    }

    if (name === 'list_timers') {
      const timers = this.listTimers();
      return {
        isError: false,
        result: {
          ok: true,
          count: timers.length,
          timers,
        },
      };
    }

    if (name === 'cancel_timer') {
      const timerId = typeof args.timerId === 'string' ? args.timerId.trim() : undefined;
      const label = typeof args.label === 'string' ? args.label.trim() : undefined;
      const all = args.all === true;

      if (!timerId && !label && !all && this.timers.size > 1) {
        return {
          isError: false,
          result: {
            ok: false,
            error: 'Multiple timers are active. Specify timerId, label, or all: true.',
            activeTimers: this.listTimers(),
          },
        };
      }

      const outcome = this.cancelTimer({ timerId, label, all });
      if (outcome.cancelled.length === 0) {
        return {
          isError: false,
          result: {
            ok: false,
            error: 'No matching active timer found.',
            activeTimers: this.listTimers(),
          },
        };
      }
      return {
        isError: false,
        result: {
          ok: true,
          cancelled: outcome.cancelled,
          remainingCount: outcome.remainingCount,
        },
      };
    }

    return {
      isError: true,
      result: { error: `Unknown timer tool "${name}".` },
    };
  }

  dispose(): void {
    for (const id of this.handles.keys()) {
      this.disarm(id);
    }
    this.handles.clear();
  }

  private armTimer(record: ActiveTimerRecord, now: number): void {
    this.disarm(record.id);
    const delayMs = Math.max(0, record.endsAt - now);
    const handle = this.scheduler.setTimeout(() => {
      this.handles.delete(record.id);
      const active = this.timers.get(record.id);
      if (!active) return;
      this.timers.delete(record.id);
      this.persist();
      try {
        this.onTimerDone?.(active);
      } catch {
        // Never crash main process on notification error.
      }
    }, delayMs);
    this.handles.set(record.id, handle);
  }

  private disarm(id: string): void {
    const handle = this.handles.get(id);
    if (handle !== undefined) {
      this.scheduler.clearTimeout(handle);
      this.handles.delete(id);
    }
  }

  private toView(record: ActiveTimerRecord, now: number): ActiveTimerView {
    const remainingSeconds = Math.max(0, Math.ceil((record.endsAt - now) / 1000));
    return {
      ...record,
      remainingSeconds,
      remainingHuman: formatTimerDuration(remainingSeconds),
      endsAtIso: new Date(record.endsAt).toISOString(),
    };
  }

  private restorePersistedTimers(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.persistPath, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = this.nowFn();
      let changed = false;
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        if (
          typeof r.id !== 'string' ||
          typeof r.durationSeconds !== 'number' ||
          typeof r.createdAt !== 'number' ||
          typeof r.endsAt !== 'number'
        ) {
          continue;
        }
        if (r.endsAt <= now) {
          changed = true;
          continue;
        }
        const record: ActiveTimerRecord = {
          id: r.id,
          label: typeof r.label === 'string' ? r.label : '',
          durationSeconds: r.durationSeconds,
          createdAt: r.createdAt,
          endsAt: r.endsAt,
        };
        this.timers.set(record.id, record);
        this.armTimer(record, now);
      }
      if (changed) this.persist();
    } catch {
      // Ignore corrupt timers file.
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true });
      writeFileSync(this.persistPath, JSON.stringify([...this.timers.values()], null, 2), 'utf8');
    } catch {
      // Best-effort persistence.
    }
  }
}
