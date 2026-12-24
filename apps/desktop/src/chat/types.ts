import type { ChatReceipt, ReplyTo } from '@eevee/shared';

export type ChatMode = 'chat' | 'task';
export type ChatThinkingMode = 'auto' | 'fast' | 'deep';

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  kind: 'image' | 'screen';
}

export interface ChatTrace {
  id: string;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
}

export interface UserChatEntry {
  id: string;
  kind: 'user';
  text: string;
  at: number;
  source: 'text' | 'voice';
  mode: ChatMode;
  attachments?: ChatAttachment[];
  /** The same images as stored on the server, when they were sent from another device. */
  images?: unknown[];
  replyTo?: ReplyTo;
}

export interface AssistantChatEntry {
  id: string;
  kind: 'assistant';
  text: string;
  at: number;
  source: 'text' | 'voice';
  streaming?: boolean;
  error?: string;
  meta?: Record<string, unknown>;
  replyTo?: ReplyTo;
  traces?: ChatTrace[];
}

export type TaskStatus = 'queued' | 'provisioning' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface TaskChatEntry {
  id: string;
  kind: 'task';
  taskId: string;
  title?: string;
  description: string;
  target: 'cloud' | 'computer' | 'boat';
  status: TaskStatus;
  output?: string;
  stderr?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface CallTranscriptTurn {
  source: 'user' | 'model';
  text: string;
  at: number;
}

export interface CallChatEntry {
  id: string;
  kind: 'call';
  startedAt: number;
  endedAt?: number;
  status: 'active' | 'ended';
  summary?: string;
  turns: CallTranscriptTurn[];
}

export interface DividerChatEntry {
  id: string;
  kind: 'divider';
  label: string;
  at: number;
}

export type ChatEntry =
  | UserChatEntry
  | AssistantChatEntry
  | TaskChatEntry
  | CallChatEntry
  | DividerChatEntry;

export type VoicePhase = 'setup' | 'idle' | 'connecting' | 'live' | 'error';

export interface ChatStateSnapshot {
  entries: ChatEntry[];
  streamingEntryId: string | null;
  /** Sent and Read for the newest message. */
  receipt?: ChatReceipt;
  activeTaskIds: string[];
  voicePhase: VoicePhase;
  voiceMuted: boolean;
  /** Why the last call failed; cleared when the next one starts. */
  voiceError?: { message: string; at: number };
}

export interface ComposerDraftTransfer {
  text: string;
  mode: ChatMode;
  thinking: ChatThinkingMode;
  shareScreen: boolean;
  attachments: ChatAttachment[];
}

export interface ChatStreamMessage {
  id?: string;
  role: 'user' | 'model';
  text: string;
  attachmentIds?: string[];
  attachments?: Array<{ mimeType: string; dataBase64: string }>;
}
