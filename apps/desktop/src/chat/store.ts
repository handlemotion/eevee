import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withReplyContext, type OutboxItem } from '@eevee/shared';
import type { ChatEntry, ChatStreamMessage, DividerChatEntry } from './types.js';

const MAX_ENTRIES = 500;
const STORE_FILENAME = 'chat-history.json';
const OUTBOX_FILENAME = 'chat-outbox.json';

interface PersistedChatHistory {
  version: 1;
  entries: ChatEntry[];
}

/**
 * Persistent single-thread chat history stored in `<userData>/chat-history.json`.
 *
 * Uses atomic write (temp file + rename) and caps history at 500 entries so the
 * continuous iMessage-style thread stays snappy across restarts.
 */
function entryTimestamp(entry: ChatEntry): number {
  switch (entry.kind) {
    case 'call':
      return entry.startedAt;
    case 'task':
      return entry.createdAt;
    default:
      return entry.at;
  }
}

export class ChatStore {
  private readonly filePath: string;
  private readonly outboxPath: string;
  private entries: ChatEntry[];
  private outbox: OutboxItem[];

  constructor(userDataDir: string) {
    mkdirSync(userDataDir, { recursive: true });
    this.filePath = join(userDataDir, STORE_FILENAME);
    this.outboxPath = join(userDataDir, OUTBOX_FILENAME);
    this.entries = this.load();
    this.outbox = this.loadOutbox();
  }

  private loadOutbox(): OutboxItem[] {
    if (!existsSync(this.outboxPath)) return [];
    try {
      const raw = readFileSync(this.outboxPath, 'utf8');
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

  private persistOutbox(): void {
    const dir = dirname(this.outboxPath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.outboxPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.outbox), 'utf8');
    renameSync(tmp, this.outboxPath);
  }

  listOutbox(): OutboxItem[] {
    return this.outbox.map((item) => ({ ...item }));
  }

  saveOutbox(items: OutboxItem[]): void {
    this.outbox = items.map((item) => ({ ...item }));
    this.persistOutbox();
  }

  private load(): ChatEntry[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedChatHistory>;
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries
        .filter((item): item is ChatEntry => typeof item === 'object' && item !== null && typeof (item as ChatEntry).id === 'string')
        .map((entry) => {
          if (entry.kind === 'assistant' && entry.streaming) {
            return { ...entry, streaming: false };
          }
          if (entry.kind === 'call' && entry.status === 'active') {
            return { ...entry, status: 'ended' as const, endedAt: entry.endedAt ?? entry.startedAt };
          }
          return entry;
        })
        .slice(-MAX_ENTRIES);
    } catch {
      return [];
    }
  }

  private persist(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload: PersistedChatHistory = { version: 1, entries: this.entries };
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, this.filePath);
  }

  list(): ChatEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  getById(id: string): ChatEntry | undefined {
    const found = this.entries.find((entry) => entry.id === id);
    return found ? { ...found } : undefined;
  }

  append<T extends ChatEntry>(entry: T): T {
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    this.persist();
    return { ...entry };
  }

  update(id: string, updater: (current: ChatEntry) => ChatEntry): ChatEntry | undefined {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index === -1) return undefined;
    const next = updater(this.entries[index]!);
    this.entries[index] = next;
    this.persist();
    return { ...next };
  }

  upsertMany(incoming: ChatEntry[]): boolean {
    if (incoming.length === 0) return false;
    let changed = false;
    const byId = new Map<string, number>();
    for (let i = 0; i < this.entries.length; i++) {
      byId.set(this.entries[i]!.id, i);
    }

    for (const item of incoming) {
      const idx = byId.get(item.id);
      if (idx === undefined) {
        this.entries.push(item);
        byId.set(item.id, this.entries.length - 1);
        changed = true;
      } else {
        const existing = this.entries[idx]!;
        if (JSON.stringify(existing) !== JSON.stringify(item)) {
          // Preserve local attachments on user entries if remote didn't include them.
          const merged =
            existing.kind === 'user' && item.kind === 'user' && existing.attachments && !item.attachments
              ? { ...item, attachments: existing.attachments }
              : item;
          this.entries[idx] = merged;
          changed = true;
        }
      }
    }

    if (!changed) return false;
    this.entries.sort((a, b) => entryTimestamp(a) - entryTimestamp(b));
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    this.persist();
    return true;
  }

  remove(id: string): boolean {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    this.entries.splice(index, 1);
    this.persist();
    return true;
  }

  insertContextDivider(label = 'Fresh context'): DividerChatEntry {
    const divider: DividerChatEntry = {
      id: randomUUID(),
      kind: 'divider',
      label,
      at: Date.now(),
    };
    return this.append(divider);
  }

  /**
   * Returns up to `maxTurns` recent user/assistant turns after the most recent
   * context divider so the model sees a clean sliding window.
   */
  getRecentContextTurns(maxTurns = 20): ChatStreamMessage[] {
    let startIdx = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.kind === 'divider') {
        startIdx = i + 1;
        break;
      }
    }

    const slice = this.entries.slice(startIdx);
    const messages: ChatStreamMessage[] = [];
    for (const entry of slice) {
      if (entry.kind === 'user') {
        const storedIds = Array.isArray(entry.images)
          ? entry.images.flatMap((img) => {
              const id = (img as { attachmentId?: unknown } | null)?.attachmentId;
              return typeof id === 'string' && id ? [id] : [];
            })
          : [];
        if (!entry.text.trim() && (!entry.attachments || entry.attachments.length === 0) && storedIds.length === 0) {
          continue;
        }
        messages.push({
          id: entry.id,
          role: 'user',
          text: withReplyContext(entry.text, entry.replyTo),
          ...(storedIds.length > 0
            ? { attachmentIds: storedIds }
            : entry.attachments && entry.attachments.length > 0
              ? {
                  attachments: entry.attachments.map((att) => ({
                    mimeType: att.mimeType,
                    dataBase64: att.dataBase64,
                  })),
                }
              : {}),
        });
      } else if (entry.kind === 'assistant' && !entry.streaming && !entry.error && entry.text.trim()) {
        messages.push({
          role: 'model',
          text: entry.text,
        });
      }
    }

    return messages.slice(-Math.max(1, maxTurns));
  }

  clearHistory(): void {
    this.entries = [];
    this.persist();
  }
}
