import {
  DEFAULT_AUTH_TOKEN_TTL_SECONDS,
  DEFAULT_LIVE_TOOLS,
  END_CALL_TOOL,
  END_CALL_TOOL_NAME,
  LIVE_INTERACTIONS_API_BASE,
  buildEffectiveVoiceSystemInstruction,
  formatCurrentTimeContext,
  type LiveInteractionTool,
  type LiveModelId,
  type ThinkingLevel,
} from '@eevee/shared';

export {
  DEFAULT_AUTH_TOKEN_TTL_SECONDS,
  DEFAULT_LIVE_TOOLS,
  END_CALL_TOOL,
  END_CALL_TOOL_NAME,
  LIVE_INTERACTIONS_API_BASE,
  buildEffectiveVoiceSystemInstruction as buildEffectiveSystemInstruction,
  type LiveInteractionTool,
};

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
  /** Optional IANA timezone for local date/time awareness without searching. */
  timeZone?: string;
  tokenTtlSeconds?: number;
  fetchImpl?: typeof fetch;
  now?: number;
}

export interface LiveInteractionGrant {
  provider?: 'gemini' | 'openai';
  protocol?: 'gemini-live' | 'openai-realtime' | 'openai-live';
  interactionId: string;
  authToken: string;
  sdpAnswer?: string;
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
  const timeContext = formatCurrentTimeContext({
    now: new Date(now),
    ...(params.timeZone ? { timeZone: params.timeZone } : {}),
  });
  const createBody: Record<string, unknown> = {
    model: params.model,
    store: false,
    system_instruction: buildEffectiveVoiceSystemInstruction(params.systemInstruction, tools, {
      ...(params.toolContextHint ? { toolContextHint: params.toolContextHint } : {}),
      timeContext,
    }),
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
