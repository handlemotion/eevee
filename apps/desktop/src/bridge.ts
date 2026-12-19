import type { ConfirmationRequest } from '@granola/shared';
import type { LiveInteractionGrant } from './live/interactions.js';
import type { ApiKeyStatus, UserSettings } from './secrets.js';

export type WakeWordEngineState =
  | { status: 'loading'; detail?: string }
  | { status: 'downloading'; percent: number | null; detail?: string }
  | { status: 'ready'; phrase: string }
  | { status: 'paused'; phrase: string }
  | { status: 'unavailable'; detail: string };

export interface DesktopBootstrap {
  settings: UserSettings;
  apiKey: ApiKeyStatus;
  wakeWord: WakeWordEngineState;
  platform: string;
  shortcutLabel: string;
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
}

/** What the preload script exposes to the renderer as `window.granola`. */
export interface GranolaBridge {
  bootstrap(): Promise<DesktopBootstrap>;
  saveApiKey(apiKey: string, options?: { verify?: boolean }): Promise<SaveApiKeyResult>;
  clearApiKey(): Promise<ApiKeyStatus>;
  updateSettings(patch: Partial<UserSettings>): Promise<UserSettings>;
  createLiveSession(): Promise<LiveInteractionGrant>;
  revokeLiveToken(interactionId: string, authToken: string): Promise<void>;
  callBackendTool(input: {
    callId: string;
    name: string;
    arguments: Record<string, unknown>;
    sessionId: string;
  }): Promise<{ isError?: boolean; result: unknown }>;
  sendWakeAudio(samples: Float32Array): void;
  setWakePaused(paused: boolean): void;
  ensureWakeModel(): Promise<WakeWordEngineState>;
  triggerTestWake(): void;
  reportState(state: RendererStateReport): void;
  reportAudioLevel(level: number): void;
  reportMicLevel(level: number): void;
  openExternal(url: string): Promise<void>;
  readClipboardText(): Promise<string>;
  hideWindow(): void;
  quit(): void;
  onWakeDetected(handler: (keyword: string) => void): () => void;
  onWakeStatus(handler: (status: WakeWordEngineState) => void): () => void;
  onToggleTalk(handler: () => void): () => void;
  onToggleMute(handler: () => void): () => void;
  onOpenSettings(handler: () => void): () => void;
  onSettingsChanged(handler: (settings: UserSettings) => void): () => void;
  onOrbUpdate(handler: (payload: OrbUpdatePayload) => void): () => void;
  onConfirmation(handler: (request: ConfirmationRequest) => void): () => void;
  decide(confirmationId: string, decision: 'approved' | 'denied'): Promise<{ executed: boolean }>;
}

declare global {
  interface Window {
    granola?: GranolaBridge;
  }
}
