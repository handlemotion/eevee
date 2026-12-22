export type MemoryItemKind = 'fact' | 'habit' | 'episode' | 'preference' | 'thread';

export type MemoryItemStatus = 'active' | 'superseded' | 'archived';

export type MemoryItemSource = 'auto' | 'explicit' | 'user_edit';

export const MEMORY_ITEM_KINDS: readonly MemoryItemKind[] = [
  'fact',
  'habit',
  'episode',
  'preference',
  'thread',
] as const;

export interface MemoryProfile {
  userId: string;
  enabled: boolean;
  summary: string;
  revision: number;
  lastConsolidatedAt: number | null;
  updatedAt: number;
}

export interface MemoryItem {
  id: string;
  userId: string;
  kind: MemoryItemKind;
  text: string;
  salience: number;
  mentionCount: number;
  status: MemoryItemStatus;
  supersededBy: string | null;
  source: MemoryItemSource;
  sourceDeviceId: string | null;
  lastReinforcedAt: number;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryItemHit {
  item: MemoryItem;
  score: number;
}

export interface SaveMemoryItemInput {
  kind: MemoryItemKind;
  text: string;
  salience?: number;
  ttlDays?: number | null;
  source?: MemoryItemSource;
  sourceDeviceId?: string | null;
}

export interface SessionTranscriptTurn {
  source: 'user' | 'model';
  text: string;
  at?: number;
}

export type MemoryMutationOp =
  | {
      op: 'ADD';
      kind: MemoryItemKind;
      text: string;
      salience?: number;
      ttlDays?: number | null;
    }
  | {
      op: 'REINFORCE';
      id: string;
      salienceDelta?: number;
      text?: string;
    }
  | {
      op: 'UPDATE';
      id: string;
      text: string;
      kind?: MemoryItemKind;
      salience?: number;
    }
  | {
      op: 'ARCHIVE';
      id: string;
      reason?: string;
    };

export interface ConsolidationPlan {
  operations: MemoryMutationOp[];
  profileSummary: string | null;
}

export interface IngestSessionResult {
  skipped: boolean;
  reason?: string;
  applied: number;
  profileUpdated: boolean;
}

export interface IngestTaskOutcomeInput {
  taskId: string;
  description: string;
  result: string;
  toolsUsed?: string[];
  deviceId?: string;
  apiKey?: string;
  openaiApiKey?: string;
  chatgptAccessToken?: string;
  chatgptModel?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}
