
// TODO(auth): once the Worker enforces sessions, every call here carries
// `Authorization: Bearer <token>`. The token comes from the device flow in the
// README (section 2.5): system browser sign-in, loopback or granola:// callback,
// then POST /v1/auth/desktop/exchange. Keep it in the OS keychain, not a file.

import type { ConfirmationRequest, DeferredToolResult, EphemeralTokenResponse, ToolResult } from '@granola/shared';

/**
 * Thin HTTP client for the backend. Main-process only: it holds the session
 * id and never a long-lived credential.
 */
export class BackendClient {
  constructor(private readonly baseUrl: string) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    });
    const text = await response.text();
    const body: unknown = text.trim() === '' ? {} : JSON.parse(text);
    if (!response.ok) {
      const message =
        typeof body === 'object' && body !== null && 'message' in body
          ? String((body as { message: unknown }).message)
          : text.slice(0, 300);
      throw new Error(`Backend ${path} failed (${response.status}): ${message}`);
    }
    return body as T;
  }

  health(): Promise<{ status: string; model: string; geminiKeyConfigured: boolean }> {
    return this.request('/health');
  }

  mintToken(): Promise<EphemeralTokenResponse> {
    return this.request('/v1/live/token', { method: 'POST', body: '{}' });
  }

  registerSession(seedQuery: string): Promise<{ sessionId: string; context: string }> {
    return this.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ seedQuery }),
    });
  }

  callTool(input: {
    callId: string;
    toolName: string;
    toolInput: unknown;
    sessionId: string;
    confirmationId?: string;
  }): Promise<ToolResult> {
    return this.request('/v1/tools/call', {
      method: 'POST',
      body: JSON.stringify({
        callId: input.callId,
        toolName: input.toolName,
        input: input.toolInput,
        sessionId: input.sessionId,
        ...(input.confirmationId !== undefined ? { confirmationId: input.confirmationId } : {}),
      }),
    });
  }

  drainResults(sessionId: string): Promise<{ results: DeferredToolResult[] }> {
    return this.request(`/v1/sessions/${sessionId}/results`);
  }

  markIdle(sessionId: string): Promise<unknown> {
    return this.request(`/v1/sessions/${sessionId}/idle`, { method: 'POST', body: '{}' });
  }

  closeSession(sessionId: string): Promise<unknown> {
    return this.request(`/v1/sessions/${sessionId}/close`, { method: 'POST', body: '{}' });
  }

  pendingConfirmations(): Promise<{ confirmations: ConfirmationRequest[] }> {
    return this.request('/v1/confirmations?status=pending');
  }

  decide(
    confirmationId: string,
    decision: 'approved' | 'denied',
    channel: 'spoken' | 'notification' = 'notification',
  ): Promise<{ executed: boolean }> {
    return this.request(`/v1/confirmations/${confirmationId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision, channel }),
    });
  }
}
