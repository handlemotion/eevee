import type { EphemeralTokenResponse } from '@granola/shared';
import { intVar, type Env } from './env.js';

/**
 * POST /token: mints a short-lived token for the desktop client.
 *
 * The long-lived GEMINI_API_KEY is a Worker secret. It travels in a header,
 * never a query string, and never appears in a response body or header. The
 * client holds only the token, which expires.
 *
 * The request shape follows a working implementation of the same endpoint
 * (dorks' dictation grant, apps/cloud/src/runtime/dictation.ts): v1beta,
 * x-goog-api-key, and the session setup locked into the token.
 *
 * TODO(verify): confirm the duplex 1 setup block. dorks locks its token to
 * text-out transcription; this one asks for audio out, which is what a voice
 * conversation needs.
 */

export const TOKEN_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/auth_tokens';

/** The token has a minute to start a session before it is spent. */
export const START_WINDOW_MS = 60_000;

export class TokenNotConfiguredError extends Error {
  readonly code = 'token_not_configured';

  constructor() {
    super(
      'GEMINI_API_KEY is not set on this Worker. Run `wrangler secret put GEMINI_API_KEY`. ' +
        'Until then the desktop client stays in wake-word-only mode.',
    );
    this.name = 'TokenNotConfiguredError';
  }
}

export interface TokenDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

export async function mintEphemeralToken(env: Env, deps: TokenDeps = {}): Promise<EphemeralTokenResponse> {
  const apiKey = env.GEMINI_API_KEY;
  if (apiKey === undefined || apiKey.trim() === '') throw new TokenNotConfiguredError();

  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const ttlSeconds = intVar(env.GRANOLA_TOKEN_TTL_SECONDS, 300);
  const at = now();
  const expiresAt = new Date(at + ttlSeconds * 1000);
  const startBy = new Date(at + START_WINDOW_MS);
  const model = env.GRANOLA_LIVE_MODEL ?? 'gemini-live-duplex-1';

  const response = await fetchImpl(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      uses: 1,
      expireTime: expiresAt.toISOString(),
      // A slow start must not burn the token before the session begins.
      newSessionExpireTime: startBy.toISOString(),
      bidiGenerateContentSetup: {
        model: `models/${model}`,
        generationConfig: { responseModalities: ['AUDIO'] },
        inputAudioTranscription: {},
      },
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ephemeral token request failed (${response.status}): ${body.slice(0, 300)}`);
  }

  const payload = (await response.json()) as { name?: unknown };
  const token = payload.name;
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('Ephemeral token response did not contain a token name');
  }

  return {
    token,
    startBy: startBy.toISOString(),
    expiresAt: expiresAt.toISOString(),
    model,
    sessionIdleTimeoutSeconds: intVar(env.GRANOLA_SESSION_IDLE_TIMEOUT_SECONDS, 60),
  };
}
