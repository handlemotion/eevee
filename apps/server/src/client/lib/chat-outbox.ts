import type { OutboxItem } from '@eevee/shared';

const STORAGE_PREFIX = 'eevee:chat-outbox:v1:';

function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

export function loadWebOutbox(userId: string): OutboxItem[] {
  if (!userId || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is OutboxItem =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof (item as OutboxItem).id === 'string' &&
            ((item as OutboxItem).kind === 'message' || (item as OutboxItem).kind === 'call'),
        ),
    );
  } catch {
    return [];
  }
}

export function saveWebOutbox(userId: string, items: OutboxItem[]): void {
  if (!userId || typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(storageKey(userId));
      return;
    }
    window.localStorage.setItem(storageKey(userId), JSON.stringify(items));
  } catch {
    // Storage full (e.g., huge inline image): keep retrying without inline base64 persistence or in memory.
    try {
      const compact = items.map((item) =>
        item.kind === 'message' && item.attachments?.length ? { ...item, attachments: undefined } : item,
      );
      window.localStorage.setItem(storageKey(userId), JSON.stringify(compact));
    } catch {
      // Ignore storage quota errors in private browsing.
    }
  }
}
