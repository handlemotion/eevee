// Cloud-side Gemini Live Interactions API client.
// Moves GEMINI_API_KEY out of macOS Keychain into Cloudflare Workers so users can
// sign in to Granola and start talking immediately without pasting a local API key.

import type { Env } from '../env.js';
import { getSecret } from '../secrets.js';
import { TokenNotConfiguredError } from '../token.js';

const LIVE_INTERACTIONS_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_TTL_SECONDS = 900;

export interface CloudLiveInteractionInput {
  model?: string;
  voice?: string;
  language?: string;
  thinkingLevel?: 'low' | 'medium' | 'high';
  systemInstruction?: string;
  memoryContext?: string;
  tools?: Array<Record<string, unknown>>;
  tokenTtlSeconds?: number;
}

export interface CloudLiveInteractionGrant {
  interactionId: string;
  authToken: string;
  expiresAt: string;
  model: string;
  voice: string;
  thinkingLevel: string;
}

async function resolveVoiceKey(env: Env, userId: string): Promise<string> {
  const userKey = await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined);
  const key = (userKey?.trim() || env.GEMINI_API_KEY?.trim() || '');
  if (!key) throw new TokenNotConfiguredError();
  return key;
}

export async function getCloudVoiceStatus(env: Env, userId: string): Promise<{ ready: boolean; source: 'cloud' | 'user-cloud' | 'none' }> {
  const userKey = await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined);
  if (userKey?.trim()) return { ready: true, source: 'user-cloud' };
  if (env.GEMINI_API_KEY?.trim()) return { ready: true, source: 'cloud' };
  return { ready: false, source: 'none' };
}

export async function createCloudLiveInteraction(
  env: Env,
  userId: string,
  input: CloudLiveInteractionInput,
): Promise<CloudLiveInteractionGrant> {
  const apiKey = await resolveVoiceKey(env, userId);
  const model = input.model?.trim() || env.LIVE_MODEL?.trim() || 'gemini-live-duplex-1';
  const voice = input.voice?.trim() || 'Fola';
  const thinkingLevel = input.thinkingLevel ?? 'medium';
  const ttlSeconds = Math.min(Math.max(input.tokenTtlSeconds ?? DEFAULT_TTL_SECONDS, 60), 1800);
  const expireTimeIso = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const createBody: Record<string, unknown> = {
    model,
    store: false,
    ...(input.systemInstruction ? { system_instruction: input.systemInstruction } : {}),
    ...(Array.isArray(input.tools) && input.tools.length > 0 ? { tools: input.tools } : {}),
    generation_config: {
      thinking_level: thinkingLevel,
      speech_config: [{ voice, language: input.language ?? 'en-US' }],
    },
  };

  if (input.memoryContext?.trim()) {
    createBody.input = input.memoryContext;
    createBody.input_mode = 'silent';
  }

  const createRes = await fetch(`${LIVE_INTERACTIONS_API_BASE}/interactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(createBody),
  });

  if (!createRes.ok) {
    const text = await createRes.text().catch(() => '');
    throw new Error(`Could not create Gemini Live session (${createRes.status}): ${text.slice(0, 220)}`);
  }

  const created = (await createRes.json()) as { id?: string };
  if (!created.id) throw new Error('Gemini Live interaction response missing id');

  const tokenRes = await fetch(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(created.id)}/auth_tokens`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ expire_time: expireTimeIso }),
    },
  );

  if (!tokenRes.ok) {
    const text = await tokenRes.text().catch(() => '');
    throw new Error(`Could not mint ephemeral voice token (${tokenRes.status}): ${text.slice(0, 220)}`);
  }

  const tokenData = (await tokenRes.json()) as { auth_token?: string; expires_at?: string };
  if (!tokenData.auth_token) throw new Error('Ephemeral token response missing auth_token');

  return {
    interactionId: created.id,
    authToken: tokenData.auth_token,
    expiresAt: tokenData.expires_at ?? expireTimeIso,
    model,
    voice,
    thinkingLevel,
  };
}

export async function revokeCloudLiveToken(
  env: Env,
  userId: string,
  interactionId: string,
  authToken: string,
): Promise<void> {
  const apiKey = await resolveVoiceKey(env, userId).catch(() => '');
  if (!apiKey) return;
  await fetch(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens:revoke`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ auth_token: authToken }),
    },
  ).catch(() => {});
}
