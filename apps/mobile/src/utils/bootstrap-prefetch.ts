import { api, setAuthToken } from '@/api/client';
import type { Bootstrap } from '@/api/types';

const PREFETCH_TTL_MS = 15_000;

let pending: { token: string; startedAt: number; promise: Promise<Bootstrap> } | null = null;

/**
 * Starts `/v1/bootstrap` as soon as the JS bundle boots — in parallel with `useFonts()` — so the
 * network round-trip is already underway before `EeveeProvider` even mounts.
 */
export function prefetchMobileBootstrap(token: string | null, pageLimit = 40): void {
  if (!token) return;
  if (pending && pending.token === token && Date.now() - pending.startedAt < PREFETCH_TTL_MS) return;
  setAuthToken(token);
  const promise = api<Bootstrap>(`/v1/bootstrap?limit=${pageLimit}`);
  // Suppress unhandled rejection if the user signs out before EeveeProvider consumes the promise.
  promise.catch(() => undefined);
  pending = { token, startedAt: Date.now(), promise };
}

/** Returns and clears the prefetched bootstrap promise if it belongs to the active session token. */
export function consumePrefetchedBootstrap(token: string | null): Promise<Bootstrap> | null {
  if (!pending || !token || pending.token !== token) return null;
  const current = pending;
  pending = null;
  if (Date.now() - current.startedAt > PREFETCH_TTL_MS) return null;
  return current.promise;
}

export function clearPrefetchedBootstrap(): void {
  pending = null;
}
