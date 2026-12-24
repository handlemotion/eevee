import type { CloudTask } from '@/api/types';

export type TaskStatus =
  | 'queued'
  | 'provisioning'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export function taskStatus(task: Pick<CloudTask, 'status'>): TaskStatus {
  switch (task.status) {
    case 'queued':
    case 'provisioning':
    case 'running':
    case 'paused':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return task.status;
    case 'done':
    case 'succeeded':
      return 'completed';
    case 'error':
      return 'failed';
    default:
      return 'running';
  }
}

export function isTaskActive(task: Pick<CloudTask, 'status'>): boolean {
  return ['queued', 'provisioning', 'running', 'paused'].includes(taskStatus(task));
}

/** Image files arrive as a link, a data URL or bare base64. */
export function imageSource(content: string, mimeType?: string | null): string {
  return /^(data:|https?:)/.test(content) ? content : `data:${mimeType ?? 'image/png'};base64,${content}`;
}

export type Tone = 'ok' | 'warn' | 'err' | 'idle';
