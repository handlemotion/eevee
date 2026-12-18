import type { ConfirmationRequest } from '@granola/shared';

/** What the preload script exposes to the renderer as `window.granola`. */
export interface GranolaBridge {
  config(): Promise<{
    backendUrl: string;
    wakeModelPath: string;
    wakeThreshold: number;
    idleTimeoutMs: number;
    thinkingLevel: 'low' | 'medium' | 'high';
  }>;
  reportState(state: {
    phase: 'idle' | 'listening' | 'live' | 'error';
    detail?: string;
  }): void;
  onConfirmation(handler: (request: ConfirmationRequest) => void): () => void;
  decide(confirmationId: string, decision: 'approved' | 'denied'): Promise<{ executed: boolean }>;
}

declare global {
  interface Window {
    granola: GranolaBridge;
  }
}
