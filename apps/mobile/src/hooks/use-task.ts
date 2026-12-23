import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage } from '@/api/client';
import type { CloudTask } from '@/api/types';
import { useAccount } from '@/providers/eevee';
import { isTaskActive } from '@/utils/tasks';

const POLL_MS = 3_000;

/** One task with its steps and files, kept fresh while it runs. */
export function useTask(id: string) {
  const { tasks } = useAccount();
  const summary = tasks.find((t) => t.id === id);
  const [detail, setDetail] = useState<CloudTask | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api<{ task: CloudTask }>(`/v1/tasks/${encodeURIComponent(id)}`);
      setDetail(res.task);
      setError('');
    } catch (err) {
      setError(errorMessage(err, 'Could not load this task.'));
    }
  }, [id]);

  const active = !detail || isTaskActive(detail);
  // The summary moves when the server pushes a change, which may be a finished task starting again.
  const changedAt = summary?.updatedAt;
  useEffect(() => {
    void load();
    if (!active) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load, active, changedAt]);

  return { task: detail ?? summary ?? null, loaded: detail !== null, error, load };
}
