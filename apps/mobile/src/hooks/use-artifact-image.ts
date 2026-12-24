import type { TaskArtifact } from '@eevee/shared';
import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { imageSource } from '@/utils/tasks';

const cache = new Map<string, string>();

/** An image a task made, ready for `<Image source>`. The last one stays up while the next one loads. */
export function useArtifactImage(taskId?: string, artifactId?: string) {
  return useStoredImage(
    taskId && artifactId ? `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}` : null,
  );
}

async function loadStoredImage(key: string): Promise<string> {
  const known = cache.get(key);
  if (known) return known;
  const res = await api<{ artifact: TaskArtifact } | { content: string }>(key);
  const src = 'artifact' in res ? imageSource(res.artifact.content, res.artifact.mimeType) : res.content;
  cache.set(key, src);
  return src;
}

/** Several images stored on the server, by API path. A path is missing while it loads and false once it failed. */
export function useStoredImages(keys: string[]): Record<string, string | false> {
  const [loaded, setLoaded] = useState<Record<string, string | false>>(() =>
    Object.fromEntries(keys.flatMap((key) => (cache.has(key) ? [[key, cache.get(key)!]] : []))),
  );
  const joined = keys.join('\n');

  useEffect(() => {
    let cancelled = false;
    for (const key of joined ? joined.split('\n') : []) {
      loadStoredImage(key)
        .catch(() => false as const)
        .then((src) => {
          if (!cancelled) setLoaded((prev) => (prev[key] === src ? prev : { ...prev, [key]: src }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [joined]);

  return loaded;
}

/** An image stored on the server, by its API path. */
export function useStoredImage(key: string | null) {
  const [src, setSrc] = useState(() => (key ? (cache.get(key) ?? null) : null));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const load = async () => {
      const next = await loadStoredImage(key);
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
