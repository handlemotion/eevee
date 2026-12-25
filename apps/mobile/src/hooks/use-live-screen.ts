import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { api } from '@/api/client';

/** From one request to the next, so a slow answer does not add to the wait. */
const FRAME_EVERY_MS = 400;
const MIN_PAUSE_MS = 50;
const RETRY_MS = 1_500;

/** The last frame seen of each task, so an opened preview starts from it. */
const lastFrames = new Map<string, { version: string; frame: string }>();
const MAX_FRAMES = 6;

/** Eevee's Machine at work on a task, one frame after another while `live`. The last one stays. */
export function useLiveScreen(taskId: string, live: boolean): string | null {
  const [, setVersion] = useState('');

  useEffect(() => {
    if (!live) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = async () => {
      const askedAt = Date.now();
      let wait = RETRY_MS;
      if (AppState.currentState === 'active') {
        try {
          const seen = lastFrames.get(taskId)?.version ?? '';
          const res = await api<{ version: string | null; frame?: string }>(
            `/v1/tasks/${encodeURIComponent(taskId)}/screen?seen=${encodeURIComponent(seen)}`,
            { signal: abort.signal },
          );
          if (abort.signal.aborted) return;
          if (res.version) wait = Math.max(MIN_PAUSE_MS, FRAME_EVERY_MS - (Date.now() - askedAt));
          if (res.version && res.frame) {
            lastFrames.delete(taskId);
            lastFrames.set(taskId, { version: res.version, frame: res.frame });
            for (const id of lastFrames.keys()) {
              if (lastFrames.size <= MAX_FRAMES) break;
              lastFrames.delete(id);
            }
            setVersion(res.version);
          }
        } catch {
          // Offline, or the task just stopped. Keep the frame and try again.
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(() => void next(), wait);
    };
    void next();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [taskId, live]);

  return lastFrames.get(taskId)?.frame ?? null;
}

export function hasLastFrame(taskId: string): boolean {
  return lastFrames.has(taskId);
}
