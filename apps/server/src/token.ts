import type { EphemeralTokenResponse } from '@eevee/shared';
import { intVar, type Env } from './env.js';

export class TokenNotConfiguredError extends Error {
  readonly code: string;
  constructor(message = 'GEMINI_API_KEY is not configured on this server.', code = 'gemini_key_not_configured') {
    super(message);
    this.code = code;
  }
}

export async function mintEphemeralToken(env: Env, overrideKey?: string): Promise<EphemeralTokenResponse> {
  const apiKey = (overrideKey ?? env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey) throw new TokenNotConfiguredError();

  const model = env.LIVE_MODEL?.trim() || 'gemini-live-duplex-1';
  const ttlSeconds = intVar(env.TOKEN_TTL_SECONDS, 300);
  const idleSeconds = intVar(env.SESSION_IDLE_TIMEOUT_SECONDS, 60);
  const now = Date.now();
  const expireTime = new Date(now + ttlSeconds * 1000).toISOString();
  const newSessionExpireTime = new Date(now + Math.min(ttlSeconds, 60) * 1000).toISOString();

  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      uses: 1,
      expireTime,
      newSessionExpireTime,
      bidiGenerateContentSetup: {
        model: `models/${model}`,
        generationConfig: {
          responseModalities: ['AUDIO'],
        },
      },
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Gemini auth_tokens failed (${response.status}): ${body.slice(0, 200)}`);
  }

  const data = (await response.json()) as { name?: string };
  if (!data.name) throw new Error('Gemini auth_tokens response missing token name');

  return {
    token: data.name,
    model,
    expiresAt: expireTime,
    startBy: newSessionExpireTime,
    sessionIdleTimeoutSeconds: idleSeconds,
  };
}
