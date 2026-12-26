import type { OutboxItem } from '@eevee/shared';
import { File, Paths } from 'expo-file-system';

const OUTBOX_FILENAME = 'eevee-chat-outbox-v1.json';

interface PersistedMobileOutbox {
  version: 1;
  userId?: string;
  items: OutboxItem[];
}

function outboxFile(): File {
  return new File(Paths.document, OUTBOX_FILENAME);
}

/** Loads unsent messages and call records persisted on disk so they survive force-quits and offline flights. */
export function loadMobileOutbox(userId?: string): OutboxItem[] {
  try {
    const file = outboxFile();
    if (!file.exists) return [];
    const raw = file.textSync();
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw) as Partial<PersistedMobileOutbox>;
    if (userId && parsed.userId && parsed.userId !== userId) return [];
    if (!Array.isArray(parsed.items)) return [];
    return parsed.items.filter(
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

export function saveMobileOutbox(items: OutboxItem[], userId?: string): void {
  try {
    const file = outboxFile();
    if (items.length === 0) {
      if (file.exists) file.delete();
      return;
    }
    const payload: PersistedMobileOutbox = {
      version: 1,
      ...(userId ? { userId } : {}),
      items,
    };
    file.writeSync(JSON.stringify(payload));
  } catch {
    // Ignore transient disk write errors; items remain in memory for this session.
  }
}
