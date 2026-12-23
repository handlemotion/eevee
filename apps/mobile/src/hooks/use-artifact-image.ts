import type { TaskArtifact } from '@eevee/shared';
import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { imageSource } from '@/utils/tasks';

const cache = new Map<string, string>();

/** An image a task made, ready for `<Image source>`. The last one stays up while the next one loads. */
export function useArtifactImage(taskId?: string, artifactId?: string) {
  const key = taskId && artifactId ? `${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}` : null;
  const [src, setSrc] = useState(() => (key ? (cache.get(key) ?? null) : null));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const load = async () => {
      let next = cache.get(key);
      if (!next) {
        const { artifact } = await api<{ artifact: TaskArtifact }>(`/v1/tasks/${key}`);
        next = imageSource(artifact.content, artifact.mimeType);
        cache.set(key, next);
      }
      if (cancelled) return;
      setSrc(next);
      setFailed(false);
    };
    load().catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [key]);

  return { src, failed };
}
