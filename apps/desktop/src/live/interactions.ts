import type { LiveModelId, ThinkingLevel } from '../secrets.js';

/**
 * Google Live Interactions API (`v1beta`) client for `gemini-live-duplex-1`.
 *
 * Runs strictly in the trusted Electron main process so the long-lived
 * `GEMINI_API_KEY` never leaves Keychain / main-process memory.
 *
 * Flow:
 *   1. POST /v1beta/interactions             -> { id }
 *   2. POST /v1beta/interactions/{id}/auth_tokens -> { auth_token, expires_at }
 *   3. Return ONLY { interactionId, authToken, ... } to the renderer so it can
 *      negotiate WebRTC directly with Google via InteractionWebRTCTransport.
 */

export const LIVE_INTERACTIONS_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_AUTH_TOKEN_TTL_SECONDS = 900; // 15 minutes
export const END_CALL_TOOL_NAME = 'end_call';

export interface LiveInteractionTool {
  type: 'google_search' | 'function';
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export const END_CALL_TOOL: LiveInteractionTool = {
  type: 'function',
  name: END_CALL_TOOL_NAME,
  description:
    'REQUIRED to actually hang up and close the live voice call. Saying goodbye alone does NOT close the call. Call this immediately whenever the conversation is finished, you say a goodbye (such as "Bye", "Talk later", "Talk soon", "See ya"), or the user says goodbye/thanks/that is all/never mind or asks to hang up or stop listening.',
  parameters: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description: 'Short reason for ending the call (for example "user_goodbye", "task_complete", or "user_requested").',
      },
    },
  },
};

export const DEFAULT_LIVE_TOOLS: LiveInteractionTool[] = [{ type: 'google_search' }, END_CALL_TOOL];

const BREVITY_INSTRUCTION_ADDENDUM =
  'Be brief: default to 1 to 2 short spoken sentences, lead directly with the answer, skip filler openers or closing offers, and only elaborate if asked.';

const END_CALL_INSTRUCTION_ADDENDUM =
  'If the user is already speaking or asking a question as the session opens, answer directly without a filler greeting. ' +
  'Saying goodbye alone does not close the call — the mic stays open until you call end_call. ' +
  'Whenever the conversation is over, the user wraps up (goodbye, thanks/that is all, hang up), or you say a farewell like "Bye" or "Talk later", you MUST call the end_call tool immediately in the same turn.';

export function buildEffectiveSystemInstruction(
  baseInstruction: string,
  tools: LiveInteractionTool[],
  toolContextHint?: string,
): string {
  const parts: string[] = [];
  const trimmed = baseInstruction.trim();
  if (trimmed !== '') {
    parts.push(trimmed);
  }
  if (!trimmed.includes('1 to 2 short spoken sentences')) {
    parts.push(BREVITY_INSTRUCTION_ADDENDUM);
  }
  const hasEndCallTool = tools.some((tool) => tool.type === 'function' && tool.name === END_CALL_TOOL_NAME);
  if (hasEndCallTool && !trimmed.includes('does not close the call')) {
    parts.push(END_CALL_INSTRUCTION_ADDENDUM);
  }
  const trimmedHint = toolContextHint?.trim() ?? '';
  if (trimmedHint !== '') {
    parts.push(trimmedHint);
  }
  return parts.join(' ');
}

export interface CreateLiveInteractionParams {
  apiKey: string;
  model: LiveModelId;
  voice: string;
  language?: string;
  thinkingLevel: ThinkingLevel;
  systemInstruction: string;
  /** Optional silent memory context seeded at create time (`input_mode: "silent"`). */
  memoryContext?: string;
  tools?: LiveInteractionTool[];
  /** Optional instruction addendum describing connected MCP tools. */
  toolContextHint?: string;
  tokenTtlSeconds?: number;
  fetchImpl?: typeof fetch;
  now?: number;
}

export interface LiveInteractionGrant {
  interactionId: string;
  authToken: string;
  expiresAt: string;
  model: LiveModelId;
  voice: string;
  thinkingLevel: ThinkingLevel;
}

export interface ApiKeyValidationResult {
  valid: boolean;
  error?: string;
}

function parseGoogleErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: unknown; status?: unknown } };
    if (typeof parsed.error?.message === 'string' && parsed.error.message.trim() !== '') {
      return parsed.error.message.trim();
    }
  } catch {
    // Non-JSON response body
  }
  const clean = bodyText.trim().slice(0, 220);
  return clean === '' ? `HTTP ${status}` : clean;
}

export async function validateGeminiApiKey(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ApiKeyValidationResult> {
  const trimmed = apiKey.trim();
  if (trimmed === '') {
    return { valid: false, error: 'Enter a Gemini API key.' };
  }

  try {
    const response = await fetchImpl(`${LIVE_INTERACTIONS_API_BASE}/models?pageSize=1`, {
      method: 'GET',
      headers: {
        'x-goog-api-key': trimmed,
      },
    });
    if (response.ok) {
      return { valid: true };
    }
    const text = await response.text();
    const message = parseGoogleErrorMessage(response.status, text);
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      return { valid: false, error: `Invalid API key: ${message}` };
    }
    return { valid: false, error: `Could not verify key (${response.status}): ${message}` };
  } catch (error) {
    return {
      valid: false,
      error: `Network error verifying key: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function createLiveInteraction(params: CreateLiveInteractionParams): Promise<LiveInteractionGrant> {
  const apiKey = params.apiKey.trim();
  if (apiKey === '') {
    throw new Error('Gemini API key is not configured. Open Granola Settings to add your key.');
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const now = params.now ?? Date.now();
  const ttlSeconds = params.tokenTtlSeconds ?? DEFAULT_AUTH_TOKEN_TTL_SECONDS;
  const expireTimeIso = new Date(now + ttlSeconds * 1000).toISOString();

  const tools = params.tools ?? DEFAULT_LIVE_TOOLS;
  const createBody: Record<string, unknown> = {
    model: params.model,
    store: false,
    system_instruction: buildEffectiveSystemInstruction(
      params.systemInstruction,
      tools,
      params.toolContextHint,
    ),
    tools,
    generation_config: {
      thinking_level: params.thinkingLevel,
      speech_config: [
        {
          voice: params.voice,
          language: params.language ?? 'en-US',
        },
      ],
    },
  };

  if (params.memoryContext !== undefined && params.memoryContext.trim() !== '') {
    createBody.input = params.memoryContext;
    createBody.input_mode = 'silent';
  }

  const createRes = await fetchImpl(`${LIVE_INTERACTIONS_API_BASE}/interactions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(createBody),
  });

  if (!createRes.ok) {
    const detail = parseGoogleErrorMessage(createRes.status, await createRes.text());
    throw new Error(`Could not create Gemini Live session (${createRes.status}): ${detail}`);
  }

  const interactionPayload = (await createRes.json()) as { id?: unknown };
  const interactionId = interactionPayload.id;
  if (typeof interactionId !== 'string' || interactionId.trim() === '') {
    throw new Error('Gemini Live interaction response did not include an interaction id.');
  }

  const tokenRes = await fetchImpl(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({ expire_time: expireTimeIso }),
    },
  );

  if (!tokenRes.ok) {
    const detail = parseGoogleErrorMessage(tokenRes.status, await tokenRes.text());
    throw new Error(`Could not mint ephemeral voice token (${tokenRes.status}): ${detail}`);
  }

  const tokenPayload = (await tokenRes.json()) as { auth_token?: unknown; expires_at?: unknown };
  const authToken = tokenPayload.auth_token;
  if (typeof authToken !== 'string' || authToken.trim() === '') {
    throw new Error('Ephemeral token response did not contain auth_token.');
  }

  const expiresAt = typeof tokenPayload.expires_at === 'string' ? tokenPayload.expires_at : expireTimeIso;

  return {
    interactionId,
    authToken,
    expiresAt,
    model: params.model,
    voice: params.voice,
    thinkingLevel: params.thinkingLevel,
  };
}

export async function revokeInteractionToken(
  apiKey: string,
  interactionId: string,
  authToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const trimmedKey = apiKey.trim();
  if (trimmedKey === '' || interactionId.trim() === '' || authToken.trim() === '') return;

  const tokenSuffix = authToken.startsWith('auth_tokens/')
    ? authToken.slice('auth_tokens/'.length)
    : authToken;

  await fetchImpl(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens/${encodeURIComponent(tokenSuffix)}`,
    {
      method: 'DELETE',
      headers: {
        'x-goog-api-key': trimmedKey,
      },
    },
  ).catch(() => undefined);
}
