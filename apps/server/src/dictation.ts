import {
  DICTATION_GOOGLE_API_VERSION,
  DICTATION_MODEL,
  DICTATION_SESSION_MINUTES,
  dictationLanguages,
  type DictationFailureCode,
  type DictationGrant,
} from '@eevee/shared';
import { isUserInLegacyGrace } from './billing/store.js';
import type { Env } from './env.js';
import { getSecret } from './secrets.js';

const GOOGLE_ORIGIN = 'https://generativelanguage.googleapis.com';
/** One minute for the client to open the WebSocket stream (single-use token). */
const START_MS = 60_000;
/** Model's 10-minute session plus 1 minute buffer so the model ends the session cleanly. */
const SESSION_MS = (DICTATION_SESSION_MINUTES + 1) * 60_000;

export class DictationError extends Error {
  constructor(
    readonly code: DictationFailureCode,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'DictationError';
  }
}

async function googleRefused(res: Response): Promise<boolean> {
  if (res.status === 401 || res.status === 403) return true;
  if (res.status !== 400) return false;
  const text = await res.text().catch(() => '');
  return /API_KEY_INVALID|API key not valid/i.test(text);
}

/**
 * Mints a single-use ephemeral token locked to `gemini-transcribe-live-1` on Google's
 * Gemini Live API (`POST /v1beta/auth_tokens`) using Eevee's hosted `GEMINI_API_KEY`.
 */
export async function mintDictationGrant(
  env: Env,
  opts: {
    userId?: string;
    languages?: readonly unknown[];
    now?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<DictationGrant> {
  let apiKey = env.GEMINI_API_KEY?.trim() || '';
  if (!apiKey && opts.userId && env.DB && (await isUserInLegacyGrace(env.DB, opts.userId).catch(() => false))) {
    apiKey = (await getSecret(env, opts.userId, 'GEMINI_API_KEY').catch(() => undefined))?.trim() || '';
  }
  if (!apiKey) {
    throw new DictationError(
      'no_key',
      'Hosted dictation is not available right now. Try again in a moment.',
      503,
    );
  }

  const now = opts.now ?? Date.now();
  const startBy = now + START_MS;
  const expiresAt = now + SESSION_MS;
  const languages = dictationLanguages(opts.languages ?? []);
  const fetchImpl = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await fetchImpl(`${GOOGLE_ORIGIN}/${DICTATION_GOOGLE_API_VERSION}/auth_tokens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(expiresAt).toISOString(),
        newSessionExpireTime: new Date(startBy).toISOString(),
        bidiGenerateContentSetup: {
          model: `models/${DICTATION_MODEL}`,
          generationConfig: { responseModalities: ['TEXT'] },
          inputAudioTranscription: languages.length > 0 ? { languageCodes: languages } : {},
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new DictationError('provider', 'Google did not answer. Try again in a moment.', 502);
  }

  if (await googleRefused(res.clone())) {
    throw new DictationError(
      'key_refused',
      'Hosted dictation is not available right now. Try again later.',
      503,
    );
  }
  if (res.status === 429) {
    throw new DictationError(
      'limit',
      'Dictation is busy right now. Try again in a minute.',
      429,
    );
  }

  const data = res.ok ? ((await res.json().catch(() => null)) as { name?: unknown } | null) : null;
  const token = typeof data?.name === 'string' && data.name ? data.name : undefined;
  if (!token) {
    console.error('dictation: Google made no token', res.status);
    throw new DictationError('provider', 'Google could not start dictation. Try again in a moment.', 502);
  }

  return {
    provider: 'google',
    model: DICTATION_MODEL,
    token,
    apiVersion: DICTATION_GOOGLE_API_VERSION,
    startBy,
    expiresAt,
    languages,
  };
}
