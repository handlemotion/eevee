import type { SessionInputMode, SchedulingMode } from './scheduling.js';

/** gemini-live-duplex-1 reasoning depth. `minimal` is not supported. */
export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type LiveSessionState = 'idle' | 'connecting' | 'live' | 'closing' | 'closed';

export type LiveTeardownReason =
  | 'sign_off'
  | 'silence'
  | 'idle_timeout'
  | 'error'
  | 'user_request';

/** function_call pushed by the model over the WebRTC data channel. */
export interface LiveFunctionCall {
  type: 'function_call';
  callId: string;
  name: string;
  /** Raw JSON string as delivered by the transport. Parse before use. */
  argumentsJson: string;
}

/** What we send back once the tool (or the confirmation gate) has an answer. */
export interface LiveFunctionResult {
  type: 'function_result';
  callId: string;
  name: string;
  output: unknown;
  scheduling: SchedulingMode;
}

/** Backend -> client payload for a result that arrives after the turn ended. */
export interface DeferredToolResult {
  callId: string;
  /** Session the result belongs to. Results never cross sessions. */
  sessionId: string;
  name: string;
  output: unknown;
  scheduling: SchedulingMode;
  confirmationId?: string;
}

export interface LiveSessionOptions {
  model: string;
  /** Ephemeral token minted by the backend. Never a long-lived API key. */
  token: string;
  inputMode?: SessionInputMode;
  thinkingLevel?: ThinkingLevel;
  /** Optional 1 FPS video track when visual context was requested. */
  withVideo?: boolean;
}

export interface EphemeralTokenResponse {
  token: string;
  /** Latest time the token may be used to start a session. */
  startBy: string;
  expiresAt: string;
  model: string;
  /** Server-side cap; the client enforces its own shorter silence timeout. */
  sessionIdleTimeoutSeconds: number;
}
