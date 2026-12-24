import type { TaskArtifactSummary, TaskStep, TaskUpdateItem } from '@eevee/shared';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import type { TaskBubbleEntry } from '../components/ChatBubbles.js';

export function isTaskActive(status: TaskBubbleEntry['status']): boolean {
  return status === 'queued' || status === 'provisioning' || status === 'running' || status === 'paused';
}

/** A task with its steps, updates and files, kept fresh while it runs. Loads only while `enabled`. */
export function useTaskProgress(
  task: TaskBubbleEntry,
  enabled = true,
): { task: TaskBubbleEntry; artifacts: TaskArtifactSummary[] } {
  const [loaded, setLoaded] = useState<{
    taskId: string;
    patch: Partial<TaskBubbleEntry>;
    artifacts: TaskArtifactSummary[];
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let pollTimer: number | null = null;

    const load = async () => {
      try {
        const res = await api<{
          task?: {
            title?: string | null;
            status?: TaskBubbleEntry['status'];
            result?: string | null;
            error?: string | null;
            steps?: TaskStep[];
            updates?: TaskUpdateItem[];
            artifacts?: TaskArtifactSummary[];
            pauseMessage?: string | null;
          };
        }>(`/v1/tasks/${encodeURIComponent(task.taskId)}`);
        if (cancelled || !res.task) return;
        const full = res.task;
        setLoaded({
          taskId: task.taskId,
          artifacts: full.artifacts ?? [],
          patch: {
            ...(full.title ? { title: full.title } : {}),
            ...(full.status ? { status: full.status } : {}),
            ...(full.result ? { result: full.result } : {}),
            ...(full.error !== undefined ? { error: full.error ?? undefined } : {}),
            ...(Array.isArray(full.steps) ? { steps: full.steps } : {}),
            ...(Array.isArray(full.updates) ? { updates: full.updates } : {}),
            ...(full.pauseMessage !== undefined ? { pauseMessage: full.pauseMessage } : {}),
          },
        });
        if (isTaskActive(full.status ?? task.status)) pollTimer = window.setTimeout(() => void load(), 2_500);
      } catch {
        if (!cancelled && isTaskActive(task.status)) pollTimer = window.setTimeout(() => void load(), 4_000);
      }
    };

    // A status change makes the last answer stale; keep its steps on screen until the next one lands.
    setLoaded((prev) =>
      prev?.taskId === task.taskId ? { ...prev, patch: { ...prev.patch, status: task.status } } : null,
    );
    void load();
    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
    };
  }, [enabled, task.taskId, task.status]);

  return useMemo(
    () =>
      loaded?.taskId === task.taskId
        ? { task: { ...task, ...loaded.patch }, artifacts: loaded.artifacts }
        : { task, artifacts: [] },
    [task, loaded],
  );
}
