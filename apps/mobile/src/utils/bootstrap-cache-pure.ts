import type { Bootstrap } from '@/api/types';

export const MAX_CACHED_MESSAGES = 40;
export const MAX_CACHED_TASKS = 30;

/** Fast non-cryptographic FNV-1a fingerprint so the raw bearer token is never written to cache files. */
export function fingerprintToken(token: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Trims a bootstrap payload to a small, fast-to-parse snapshot for instant cold-start hydration. */
export function compactBootstrapForCache(boot: Bootstrap): Bootstrap {
  return {
    ...boot,
    // Keep only the latest window and drop transient activeTurn so cold launches never show stale typing dots.
    messages: boot.messages.slice(-MAX_CACHED_MESSAGES),
    tasks: boot.tasks.slice(0, MAX_CACHED_TASKS),
    activeTurn: null,
  };
}
