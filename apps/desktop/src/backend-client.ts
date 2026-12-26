
// TODO(auth): once the Worker enforces sessions, every call here carries
// `Authorization: Bearer <token>`. The token comes from the device flow in the
// README (section 2.5): system browser sign-in, loopback or granola:// callback,
// then POST /v1/auth/desktop/exchange. Keep it in the OS keychain, not a file.

import {
  withTransientRetry,
  type ActiveChatTurn,
  type ChatLinkAttachment,
  type ConfirmationRequest,
  type DeferredToolResult,
  type DesktopClientAction,
  type DesktopContext,
  type DiscoveredTv,
  type EphemeralTokenResponse,
  type ReplyTo,
  type SpeakerRole,
  type SyncedTvConfig,
  type ToolResult,
  type VoiceProfile,
} from '@eevee/shared';
import type { LiveInteractionGrant, LiveInteractionTool } from './live/interactions.js';
import type { ChatStreamMessage, ChatThinkingMode } from './chat/types.js';
import type { LiveModelId, ThinkingLevel } from './secrets.js';

export interface CloudTaskRecord {
  id: string;
  title?: string | null;
  sessionId: string;
  description: string;
  status: string;
  target: 'cloud' | 'computer' | 'boat';
  computerId?: string | null;
  sandboxId?: string | null;
  commandId?: string | null;
  runner?: string | null;
  model?: string | null;
  urgency?: string | null;
  stdout?: string | null;
  stderr?: string | null;
  exitCode?: number | null;
  error?: string | null;
  createdAt: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  updatedAt: number;
}

export interface SyncedChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'call';
  text: string;
  source?: 'text' | 'voice' | 'proactive';
  error?: string | null;
  meta?: Record<string, unknown>;
  at: number;
}

export interface CloudAccountSettings {
  model: LiveModelId;
  voice: string;
  thinkingLevel: ThinkingLevel;
  idleTimeoutMs: number;
}

export interface CloudAudioOutputOption {
  id: string;
  label: string;
}

export interface CloudDeviceSettings {
  soundEffects: boolean;
  audioOutputId?: string;
  audioOutputLabel?: string;
  availableOutputs?: CloudAudioOutputOption[];
  audioAlias?: string;
  discoveredTvs?: DiscoveredTv[];
  localBridgePort?: number;
}

export interface CloudComputerConfig {
  computer: {
    id: string;
    name: string;
    platform: string;
    lastSeenAt: number;
    settings: CloudDeviceSettings;
  };
  account: CloudAccountSettings;
  tvs?: SyncedTvConfig[];
}

export class BackendHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(`Backend ${path} failed (${status}): ${message}`);
  }
}

/**
 * Thin HTTP client for the Granola cloud server. Main-process only: sends the
 * user's Better Auth bearer token; long-lived API keys live in the cloud.
 */
export class BackendClient {
  constructor(
    private readonly baseUrl: string,
    private readonly getBearerToken?: () => string | undefined,
  ) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = this.getBearerToken?.();
    const response = await fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const text = await response.text();
    const body: unknown = text.trim() === '' ? {} : JSON.parse(text);
    if (!response.ok) {
      const message =
        typeof body === 'object' && body !== null && 'message' in body
          ? String((body as { message: unknown }).message)
          : text.slice(0, 300);
      throw new BackendHttpError(response.status, path, message);
    }
    return body as T;
  }

  health(): Promise<{ status: string; model: string; geminiKeyConfigured: boolean }> {
    return this.request('/health');
  }

  mintToken(): Promise<EphemeralTokenResponse> {
    return this.request('/v1/live/token', { method: 'POST', body: '{}' });
  }

  createLiveInteraction(input: {
    model: string;
    voice: string;
    language?: string;
    timeZone?: string;
    thinkingLevel: string;
    systemInstruction: string;
    memoryContext?: string;
    tools?: LiveInteractionTool[];
    sdpOffer?: string;
    desktopContext?: DesktopContext;
    speakerRecognition?: {
      enabled: boolean;
      ownerName?: string;
      enrolled?: boolean;
      protectSensitiveTools?: boolean;
    };
  }): Promise<LiveInteractionGrant> {
    return withTransientRetry(
      () =>
        this.request<LiveInteractionGrant>('/v1/live/interactions', {
          method: 'POST',
          body: JSON.stringify(input),
        }),
      { maxAttempts: 3, baseDelayMs: 400 },
    );
  }

  revokeLiveToken(interactionId: string, authToken: string): Promise<{ ok: boolean }> {
    return withTransientRetry(
      () =>
        this.request<{ ok: boolean }>(`/v1/live/interactions/${encodeURIComponent(interactionId)}/revoke`, {
          method: 'POST',
          body: JSON.stringify({ authToken }),
        }),
      { maxAttempts: 2, baseDelayMs: 400 },
    );
  }

  exchangeDesktopCode(
    code: string,
    codeVerifier: string,
  ): Promise<{ token: string; expiresAt: string; user: { id: string; email: string; name: string } }> {
    return this.request('/v1/auth/desktop/exchange', {
      method: 'POST',
      body: JSON.stringify({ code, codeVerifier }),
    });
  }

  saveCloudSecret(name: string, value: string): Promise<{ ok: boolean; name: string }> {
    return this.request('/v1/secrets', {
      method: 'PUT',
      body: JSON.stringify({ name, value }),
    });
  }

  registerComputer(input: {
    id: string;
    name: string;
    platform: string;
    capabilities?: string[];
    settings?: Partial<CloudDeviceSettings>;
  }): Promise<CloudComputerConfig> {
    return this.request('/v1/computers/register', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getComputerConfig(id: string): Promise<CloudComputerConfig> {
    return this.request(`/v1/computers/${encodeURIComponent(id)}/config`);
  }

  updateComputer(
    id: string,
    patch: { name?: string; settings?: Partial<CloudDeviceSettings> },
  ): Promise<{ computer: CloudComputerConfig['computer'] }> {
    return this.request(`/v1/computers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  saveTvPairKey(input: {
    tvId?: string;
    ip: string;
    name?: string;
    mac?: string;
    clientKey: string;
  }): Promise<{ ok: boolean; saved: boolean; matchedIds: string[] }> {
    return this.request('/v1/tvs/pair-key', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  registerSession(seedQuery: string): Promise<{ sessionId: string; context: string }> {
    return this.request('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ seedQuery }),
    });
  }

  ingestSessionMemory(input: {
    sessionId?: string;
    deviceId?: string;
    turns: Array<{ source: 'user' | 'model'; text: string; at?: number }>;
  }): Promise<{ accepted: boolean }> {
    return this.request('/v1/memory/ingest', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  listChatMessages(limit = 200): Promise<{ messages: SyncedChatMessage[]; activeTurn?: ActiveChatTurn | null }> {
    return this.request(`/v1/chat/messages?limit=${encodeURIComponent(String(limit))}`);
  }

  sendDurableChatMessage(
    input: {
      id: string;
      text: string;
      at: number;
      replyTo?: ReplyTo;
      images?: Array<{ id: string; title: string; mimeType?: string; attachmentId: string; sizeBytes?: number }>;
      attachments?: Array<{ name?: string; mimeType: string; dataBase64: string }>;
      mode?: ChatThinkingMode;
      timeZone?: string;
      desktopContext?: DesktopContext;
    },
    deviceId?: string,
  ): Promise<{
    ok: true;
    status: 'accepted';
    message: SyncedChatMessage;
    turn: { id: string; userMessageId: string; replyId: string; status: 'queued' | 'running' | 'completed' };
  }> {
    return this.request('/v1/chat/send', {
      method: 'POST',
      ...(deviceId ? { headers: { 'x-eevee-device-id': deviceId } } : {}),
      body: JSON.stringify(input),
    });
  }

  async uploadChatAttachment(input: {
    id?: string;
    messageId?: string;
    name?: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<{
    attachment: {
      id: string;
      title: string;
      mimeType: string;
      attachmentId: string;
      sizeBytes?: number;
    };
  }> {
    const token = this.getBearerToken?.();
    const params = new URLSearchParams();
    if (input.id) params.set('id', input.id);
    if (input.messageId) params.set('messageId', input.messageId);
    if (input.name) params.set('name', input.name);
    const path = `/v1/chat/attachments?${params.toString()}`;
    const response = await fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      headers: {
        'content-type': input.mimeType || 'image/jpeg',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: input.bytes.buffer.slice(
        input.bytes.byteOffset,
        input.bytes.byteOffset + input.bytes.byteLength,
      ) as ArrayBuffer,
    });
    const text = await response.text();
    const body: unknown = text.trim() === '' ? {} : JSON.parse(text);
    if (!response.ok) {
      const message =
        typeof body === 'object' && body !== null && 'message' in body
          ? String((body as { message: unknown }).message)
          : text.slice(0, 300);
      throw new BackendHttpError(response.status, path, message);
    }
    return body as {
      attachment: {
        id: string;
        title: string;
        mimeType: string;
        attachmentId: string;
        sizeBytes?: number;
      };
    };
  }

  saveChatMessages(
    messages: Array<{
      id: string;
      role: 'user' | 'assistant' | 'call';
      text: string;
      source?: 'text' | 'voice';
      error?: string | null;
      meta?: Record<string, unknown>;
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
      at?: number;
    }>,
    deviceId?: string,
  ): Promise<{ ok: boolean; count: number }> {
    return this.request('/v1/chat/messages', {
      method: 'POST',
      headers: deviceId ? { 'x-eevee-device-id': deviceId } : undefined,
      body: JSON.stringify({ messages }),
    });
  }

  deleteChatMessage(id: string, deviceId?: string): Promise<{ ok: boolean }> {
    return this.request(`/v1/chat/messages/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: deviceId ? { 'x-eevee-device-id': deviceId } : undefined,
    });
  }

  clearChatMessages(deviceId?: string): Promise<{ ok: boolean }> {
    return this.request('/v1/chat/messages', {
      method: 'DELETE',
      headers: deviceId ? { 'x-eevee-device-id': deviceId } : undefined,
    });
  }

  getChatWebSocketConfig(deviceId?: string): { url: string; token?: string } {
    const base = this.baseUrl.replace(/\/+$/, '').replace(/^http/i, 'ws');
    const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : '';
    const token = this.getBearerToken?.();
    return {
      url: `${base}/v1/chat/ws${qs}`,
      ...(token ? { token } : {}),
    };
  }

  callTool(input: {
    callId: string;
    toolName: string;
    toolInput: unknown;
    sessionId: string;
    confirmationId?: string;
    voiceAuth?: {
      verified: boolean;
      speakerRole: SpeakerRole;
      speakerLabel: string;
      confidence: number;
      voicedMs: number;
    };
  }): Promise<ToolResult> {
    return withTransientRetry(
      () =>
        this.request<ToolResult>('/v1/tools/call', {
          method: 'POST',
          body: JSON.stringify({
            callId: input.callId,
            toolName: input.toolName,
            input: input.toolInput,
            sessionId: input.sessionId,
            ...(input.confirmationId !== undefined ? { confirmationId: input.confirmationId } : {}),
            ...(input.voiceAuth !== undefined ? { voiceAuth: input.voiceAuth } : {}),
          }),
        }),
      { maxAttempts: 3, baseDelayMs: 350 },
    );
  }

  getVoiceProfile(): Promise<{ profile: VoiceProfile | null }> {
    return this.request('/v1/voice-profile');
  }

  saveVoiceProfile(profile: {
    label: string;
    modelId: string;
    dim: number;
    embeddings: number[][];
    requireVoiceAuth?: boolean;
    knownSpeakers?: VoiceProfile['knownSpeakers'];
  }): Promise<{ profile: VoiceProfile }> {
    return this.request('/v1/voice-profile', {
      method: 'PUT',
      body: JSON.stringify(profile),
    });
  }

  updateVoiceProfileSettings(patch: { requireVoiceAuth: boolean }): Promise<{ profile: VoiceProfile | null }> {
    return this.request('/v1/voice-profile/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  deleteKnownSpeaker(speakerId: string): Promise<{ profile: VoiceProfile | null }> {
    return this.request(`/v1/voice-profile/speakers/${encodeURIComponent(speakerId)}`, {
      method: 'DELETE',
    });
  }

  deleteVoiceProfile(): Promise<{ ok: boolean }> {
    return this.request('/v1/voice-profile', {
      method: 'DELETE',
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

  createTask(input: {
    description: string;
    target?: 'cloud' | 'computer';
    computerId?: string;
    model?: string;
    sessionId?: string;
    timeoutSeconds?: number;
    urgency?: 'routine' | 'urgent' | 'context_only';
  }): Promise<{ taskId: string; status: string; target: 'cloud' | 'computer' }> {
    return this.request('/v1/tasks', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getTask(id: string): Promise<{ task: CloudTaskRecord }> {
    return this.request(`/v1/tasks/${encodeURIComponent(id)}`);
  }

  listTasks(limit = 30): Promise<{ tasks: CloudTaskRecord[] }> {
    return this.request(`/v1/tasks?limit=${Math.min(Math.max(limit, 1), 100)}`);
  }

  cancelTask(id: string): Promise<{ ok?: boolean; status?: string }> {
    return this.request(`/v1/tasks/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: '{}',
    });
  }

  pollComputerTask(computerId: string): Promise<{
    task: {
      id: string;
      description: string;
      model: string | null;
      sessionId: string;
      urgency: string;
      runner?: string | null;
    } | null;
    prompt?: string;
    mcpConfig?: unknown;
    claudeMcpConfigJson?: string;
    resumeSessionId?: string;
    env?: Record<string, string>;
  }> {
    return this.request(`/v1/computers/${encodeURIComponent(computerId)}/poll`);
  }

  async reportComputerTaskProgress(
    computerId: string,
    taskId: string,
    body: {
      stdoutDelta?: string;
      stderrDelta?: string;
      stdout?: string;
      stderr?: string;
      step?: number;
      tool?: string;
      detail?: string;
      sessionId?: string;
    },
  ): Promise<{ ok: boolean; cancelled?: boolean }> {
    try {
      return await this.request<{ ok: boolean; cancelled?: boolean }>(
        `/v1/computers/${encodeURIComponent(computerId)}/tasks/${encodeURIComponent(taskId)}/progress`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      );
    } catch (err) {
      if (err instanceof BackendHttpError && err.status === 404) {
        return { ok: false };
      }
      throw err;
    }
  }

  completeComputerTask(
    computerId: string,
    taskId: string,
    body: {
      status: 'completed' | 'failed';
      stdout: string;
      stderr: string;
      exitCode: number;
      error?: string | null;
      paused?: boolean;
      pauseMessage?: string;
      sessionId?: string;
    },
  ): Promise<{ ok: boolean; taskId: string; status: string }> {
    return this.request(
      `/v1/computers/${encodeURIComponent(computerId)}/tasks/${encodeURIComponent(taskId)}/complete`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  }

  async generateAgentTurn(
    input: {
      model?: string;
      contents: unknown[];
      systemInstruction?: unknown;
      tools?: unknown[];
      generationConfig?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const token = this.getBearerToken?.();
    const response = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/v1/agent/generate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text().catch(() => '');
    const body: unknown = text.trim() === '' ? {} : JSON.parse(text);
    if (!response.ok) {
      const message =
        typeof body === 'object' && body !== null && 'message' in body
          ? String((body as { message: unknown }).message)
          : text.slice(0, 300);
      throw new BackendHttpError(response.status, '/v1/agent/generate', message);
    }
    return body as Record<string, unknown>;
  }

  async streamChat(
    input: {
      messages: ChatStreamMessage[];
      mode: ChatThinkingMode;
      systemInstruction?: string;
      timeZone?: string;
      desktopContext?: DesktopContext;
    },
    onDelta: (
      delta: string,
      queries: string[],
      startedTasks?: Array<{ taskId: string; title?: string; description: string; target: 'cloud' | 'computer'; status: string }>,
      clientActions?: DesktopClientAction[],
      links?: ChatLinkAttachment[],
    ) => void,
    signal?: AbortSignal,
    fetchImpl: typeof fetch = fetch,
    /** Eevee has the message and started on the answer. */
    onOpen?: () => void,
  ): Promise<void> {
    const token = this.getBearerToken?.();
    const response = await fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/v1/chat/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(input),
      signal,
    });

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      throw new BackendHttpError(response.status, '/v1/chat/stream', text.slice(0, 300) || `HTTP ${response.status}`);
    }

    onOpen?.();
    const { readGeminiSseStream } = await import('./chat/service.js');
    await readGeminiSseStream(response.body, onDelta);
  }
}
