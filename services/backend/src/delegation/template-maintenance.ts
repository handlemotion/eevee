import type { Logger } from '../log.js';

/**
 * The one maintenance task: keep the base sandbox's automatic snapshot alive.
 *
 * A stopped base sandbox keeps its disk "for at least 14 days", and after that
 * retention cleanup can delete it; a fork then fails with
 * `409 snapshot_data_expired` (docs.boat.dev/snapshots/resume-and-fork). A
 * resume followed by a stop takes a fresh snapshot, so this refreshes monthly,
 * which is far inside the window and costs a couple of seconds of sandbox time
 * once a month.
 *
 * Nothing else here needs a cron: forks are created and stopped per task, and a
 * stopped sandbox costs nothing.
 */

export interface TemplateRefresher {
  refresh(): Promise<void>;
}

export interface TemplateMaintenanceOptions {
  template: TemplateRefresher;
  /** How often to refresh. Monthly by default, against a 14-day window. */
  intervalDays?: number;
  now?: () => number;
  log: Logger;
  /** Where the last refresh is remembered, so a restart does not refresh again. */
  statePath?: string;
  readState?: () => Promise<string | null>;
  writeState?: (value: string) => Promise<void>;
}

export class TemplateMaintenance {
  private lastRefreshAt: number | undefined;
  private running = false;
  private readonly now: () => number;
  private readonly intervalMs: number;

  constructor(private readonly options: TemplateMaintenanceOptions) {
    this.now = options.now ?? Date.now;
    this.intervalMs = (options.intervalDays ?? 30) * 24 * 60 * 60 * 1000;
  }

  /** Records a refresh that already happened, from persisted state. */
  seed(lastRefreshAt: number | undefined): void {
    this.lastRefreshAt = lastRefreshAt;
  }

  /** Refreshes when due. Safe to call on every sweep. */
  async maybeRefresh(): Promise<boolean> {
    if (this.running) return false;
    const nowMs = this.now();
    if (this.lastRefreshAt !== undefined && nowMs - this.lastRefreshAt < this.intervalMs) return false;

    this.running = true;
    try {
      await this.options.template.refresh();
      this.lastRefreshAt = nowMs;
      this.options.log.info('refreshed the template snapshot', {
        at: new Date(nowMs).toISOString(),
        intervalDays: this.options.intervalDays ?? 30,
      });
      if (this.options.writeState !== undefined) {
        await this.options.writeState(String(nowMs));
      }
      return true;
    } catch (error) {
      this.options.log.error('template refresh failed; the base disk is still inside its retention window', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      this.running = false;
    }
  }

  get lastRefresh(): number | undefined {
    return this.lastRefreshAt;
  }
}
