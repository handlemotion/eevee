import type { EphemeralTokenResponse } from '@granola/shared';
import type { BackendConfig } from '../config.js';

/**
 * Mints a short-lived token for the desktop client.
 *
 * The long-lived GEMINI_API_KEY stays on the server and travels in a header,
 * never a query string. The client only ever holds the ephemeral token.
 *
 * The request shape follows a working implementation of the same endpoint
 * (dorks' dictation grant, apps/cloud/src/runtime/dictation.ts): v1beta,
 * x-goog-api-key, and the session setup locked into the token.
 *
 * TODO(verify): confirm the duplex 1 setup block. dorks locks its token to
 * text-out transcription; this one asks for audio out, which is what a voice
 * conversation needs.
 */

export class TokenNotConfiguredError extends Error {
  readonly code = 'token_not_configured';

  constructor() {
    super(
      'GEMINI_API_KEY is not set. Add it to .env to enable live voice sessions. ' +
        'See .env.example. The desktop client stays in wake-word-only mode without it.',
    );
    this.name = 'TokenNotConfiguredError';
  }
}

export const TOKEN_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/auth_tokens';

/** The token has a minute to start a session before it is spent. */
export const START_WINDOW_MS = 60_000;

export interface TokenRequestOptions {
  fetchImpl?: typeof fetch;
  now?: number;
}

export async function mintEphemeralToken(
  config: BackendConfig,
  options: TokenRequestOptions = {},
): Promise<EphemeralTokenResponse> {
  const apiKey = config.gemini.apiKey;
  if (apiKey === undefined || apiKey.trim() === '') throw new TokenNotConfiguredError();

  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now();
  const expiresAt = new Date(now + config.gemini.tokenTtlSeconds * 1000);
  const startBy = new Date(now + START_WINDOW_MS);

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
        model: `models/${config.gemini.model}`,
        generationConfig: { responseModalities: ['AUDIO'] },
        inputAudioTranscription: {},
      },
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ephemeral token request failed (${response.status}): ${body.slice(0, 400)}`);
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
    model: config.gemini.model,
    sessionIdleTimeoutSeconds: config.gemini.sessionIdleTimeoutSeconds,
  };
}
