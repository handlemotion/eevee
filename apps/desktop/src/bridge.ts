import type {
  ConfirmationRequest,
  SpeakerConversationState,
  VoiceProfileSummary,
} from '@eevee/shared';
import type {
  ChatAttachment,
  ChatMode,
  ChatStateSnapshot,
  ChatThinkingMode,
  ComposerDraftTransfer,
} from './chat/types.js';
import type { LiveInteractionGrant } from './live/interactions.js';
import type { McpServerStatus, McpServerUpsertInput } from './mcp/types.js';
import type { ApiKeyStatus, UserSettings } from './secrets.js';
import type { UpdateStatus } from './updater.js';

export type SettingsTab = 'general' | 'connections' | 'vault' | 'memory';

export interface BackendHealthStatus {
  reachable: boolean;
  url: string;
  model?: string;
  error?: string;
}

export type WakeWordEngineState =
  | { status: 'loading'; detail?: string }
  | { status: 'downloading'; percent: number | null; detail?: string }
  | { status: 'ready'; phrase: string }
  | { status: 'paused'; phrase: string }
  | { status: 'unavailable'; detail: string };

export type SpeakerEngineState =
  | { status: 'loading'; detail?: string }
  | { status: 'downloading'; percent: number | null; detail?: string }
  | { status: 'ready' }
  | { status: 'unavailable'; detail: string };

export interface ExtractSpeakerEmbeddingResult {
  ok: boolean;
  embedding?: number[];
  dim?: number;
  voicedMs: number;
  modelId?: string;
  error?: string;
}

export interface TestVoiceProfileResult {
  ok: boolean;
  matched: boolean;
  similarity: number;
  voicedMs: number;
  label: string;
  error?: string;
}

export interface DesktopBootstrap {
  settings: UserSettings;
  apiKey: ApiKeyStatus;
  user?: { name: string; email: string } | null;
  deviceId?: string;
  wakeWord: WakeWordEngineState;
  mcpServers: McpServerStatus[];
  platform: string;
  shortcutLabel: string;
  appVersion: string;
  updateStatus: UpdateStatus;
}

export interface SaveApiKeyResult {
  ok: boolean;
  status: ApiKeyStatus;
  error?: string;
}

export interface RendererStateReport {
  phase: 'setup' | 'idle' | 'listening' | 'connecting' | 'live' | 'error';
  muted?: boolean;
  detail?: string;
}

export interface OrbUpdatePayload {
  visible: boolean;
  phase: 'hidden' | 'connecting' | 'live' | 'muted';
  level?: number;
  userLevel?: number;
}

/** What the preload script exposes to the renderer as `window.granola`. */
export interface GranolaBridge {
  bootstrap(): Promise<DesktopBootstrap>;
  saveApiKey(apiKey: string, options?: { verify?: boolean }): Promise<SaveApiKeyResult>;
  clearApiKey(): Promise<ApiKeyStatus>;
  updateSettings(patch: Partial<UserSettings>): Promise<UserSettings>;
  createLiveSession(opts?: { sdpOffer?: string }): Promise<LiveInteractionGrant>;
  revokeLiveToken(interactionId: string, authToken: string): Promise<void>;
  ingestSessionMemory(input: {
    sessionId?: string;
    turns: Array<{ source: 'user' | 'model'; text: string; at?: number }>;
  }): Promise<void>;
  callBackendTool(input: {
    callId: string;
    name: string;
    arguments: Record<string, unknown>;
    sessionId: string;
  }): Promise<{ isError?: boolean; result: unknown }>;
  listMcpServers(): Promise<McpServerStatus[]>;
  saveMcpServer(input: McpServerUpsertInput): Promise<{ ok: boolean; status?: McpServerStatus; servers: McpServerStatus[]; error?: string }>;
  removeMcpServer(id: string): Promise<McpServerStatus[]>;
  toggleMcpServer(id: string, enabled: boolean): Promise<McpServerStatus[]>;
  refreshMcpServer(id: string): Promise<McpServerStatus[]>;
  startMcpOAuth(id: string): Promise<McpServerStatus[]>;
  cancelMcpOAuth(id: string): Promise<McpServerStatus[]>;
  signOutMcpOAuth(id: string): Promise<McpServerStatus[]>;
  toggleMcpTool(serverId: string, toolName: string, enabled: boolean): Promise<McpServerStatus[]>;
  checkBackendHealth(url?: string): Promise<BackendHealthStatus>;
  sendWakeAudio(samples: Float32Array): void;
  resetWakeStream?(): void;
  setWakePaused(paused: boolean): void;
  ensureWakeModel(): Promise<WakeWordEngineState>;
  sendCallAudio(samples: Float32Array): void;
  setCallSessionActive(active: boolean, opts?: { trigger?: string }): void;
  setModelSpeaking(speaking: boolean): void;
  reportUserTranscript(text: string): void;
  reportSignOffState(pending: boolean): void;
  onSpeakerContextHint(handler: (payload: { hint: string; state: SpeakerConversationState }) => void): () => void;
  onSpeakerStateChanged(handler: (state: SpeakerConversationState) => void): () => void;
  onSpeakerEngineStatus(handler: (status: SpeakerEngineState) => void): () => void;
  getVoiceProfileStatus(): Promise<{ engine: SpeakerEngineState; profile: VoiceProfileSummary }>;
  ensureSpeakerModels(): Promise<SpeakerEngineState>;
  extractSpeakerEmbedding(samples: Float32Array): Promise<ExtractSpeakerEmbeddingResult>;
  saveVoiceProfile(input: {
    label: string;
    embeddings: number[][];
    dim: number;
    modelId?: string;
    requireVoiceAuth?: boolean;
    append?: boolean;
  }): Promise<{ ok: boolean; profile?: VoiceProfileSummary; error?: string }>;
  setVoiceAuthRequired(required: boolean): Promise<{ ok: boolean; profile?: VoiceProfileSummary }>;
  removeKnownSpeaker(speakerId: string): Promise<{ ok: boolean; profile?: VoiceProfileSummary }>;
  clearVoiceProfile(): Promise<{ ok: boolean }>;
  testVoiceProfile(samples: Float32Array): Promise<TestVoiceProfileResult>;
  triggerTestWake(): void;
  reportState(state: RendererStateReport): void;
  reportVoiceError(message: string): void;
  /** Adds a line to the copyable debug log. Never pass transcripts or other user content. */
  reportLog(message: string): void;
  reportAudioLevel(level: number): void;
  reportMicLevel(level: number): void;
  openExternal(url: string): Promise<void>;
  readClipboardText(): Promise<string>;
  hideWindow(): void;
  quit(): void;
  onWakeDetected(handler: (keyword: string) => void): () => void;
  onWakeStatus(handler: (status: WakeWordEngineState) => void): () => void;
  onToggleTalk(handler: () => void): () => void;
  onEndCall(handler: () => void): () => void;
  onToggleMute(handler: () => void): () => void;
  onOpenSettings(handler: (tab?: SettingsTab) => void): () => void;
  onSettingsChanged(handler: (settings: UserSettings) => void): () => void;
  onApiKeyChanged(handler: (status: ApiKeyStatus) => void): () => void;
  onMcpChanged(handler: (servers: McpServerStatus[]) => void): () => void;
  onOrbUpdate(handler: (payload: OrbUpdatePayload) => void): () => void;
  onConfirmation(handler: (request: ConfirmationRequest) => void): () => void;
  onTimerDone?(handler: (payload: { id: string; label: string; durationSeconds: number }) => void): () => void;
  decide(confirmationId: string, decision: 'approved' | 'denied'): Promise<{ executed: boolean }>;
  checkForUpdates(): Promise<UpdateStatus>;
  installOrOpenUpdate(): Promise<void>;
  onUpdateStatus(handler: (status: UpdateStatus) => void): () => void;
  getChatState(): Promise<ChatStateSnapshot>;
  sendChatPrompt(input: {
    text: string;
    mode: ChatMode;
    thinking: ChatThinkingMode;
    shareScreen?: boolean;
    attachments?: ChatAttachment[];
    fromComposer?: boolean;
  }): Promise<void>;
  stopChatStream(): Promise<void>;
  cancelChatTask(entryId: string): Promise<void>;
  deleteChatEntry(entryId: string): Promise<void>;
  insertContextDivider(): Promise<void>;
  captureScreenAttachment(): Promise<ChatAttachment | null>;
  pickImageAttachments(): Promise<ChatAttachment[]>;
  openChatWindow(draft?: ComposerDraftTransfer): void;
  hideChatWindow(): void;
  hideComposerWindow(): void;
  resizeComposerWindow(height: number, hasMessages?: boolean): void;
  setOverlayMousePassthrough(ignore: boolean): void;
  appendVoiceTurn(source: 'user' | 'model', text: string): void;
  toggleTalk(): void;
  endCall(): void;
  toggleMute(): void;
  openSettings(tab?: SettingsTab): void;
  apiFetch(
    path: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ): Promise<{ ok: boolean; status: number; bodyText: string }>;
  signInCloud(provider?: 'apple' | 'google' | 'github'): Promise<{ ok: boolean; error?: string }>;
  signOutCloud(): Promise<void>;
  onChatUpdated(handler: (state: ChatStateSnapshot) => void): () => void;
  onComposerFocus(handler: (opts?: { expandHistory?: boolean }) => void): () => void;
  onChatDraft(handler: (draft: ComposerDraftTransfer) => void): () => void;
}

declare global {
  interface Window {
    granola?: GranolaBridge;
  }
}
