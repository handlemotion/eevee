// Copied verbatim from handlemotion/dorks apps/cloud/src/runtime/antigravityAgy.ts
// Parses `agy models` output and validates the pasted Google OAuth callback URL or bare authorization code.

/** A model slug as `agy models` lists it (`gemini-4-neon-high`); the effort is part of the slug. */
export const AGY_SLUG = /^[a-zA-Z0-9._:-]{1,64}$/;

export class AntigravityError extends Error {
  readonly status: 400 | 403 | 409 | 502 | 503;
  readonly code: string;
  constructor(status: 400 | 403 | 409 | 502 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** `agy models`: `<slug>\t<label>` per line when piped. */
export function parseAgyModels(out: string): { model: string; name: string }[] {
  const models: { model: string; name: string }[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\S+)(?:\t+|\s{2,})(\S.*?)\s*$/.exec(line);
    if (m && AGY_SLUG.test(m[1]!) && !models.some((x) => x.model === m[1])) {
      models.push({ model: m[1]!, name: m[2]!.slice(0, 80) });
    }
  }
  return models.slice(0, 100);
}

/**
 * Validates the pasted callback URL (or bare authorization code for headless `agy acp --login`) against the consent link.
 * - For a localhost redirect (`http://localhost:<port>/...`), rebuilds the callback on `localhost:<port>`.
 * - For an HTTPS redirect (`https://antigravity.google/oauth-callback`), accepts either the matching callback URL or a bare code.
 */
export function checkCallback(signInUrl: string, pasted: string): string {
  const text = pasted.trim();
  if (!text) throw new AntigravityError(400, 'invalid', 'Paste the whole address from the browser’s address bar.');
  const consent = new URL(signInUrl);
  const redirect = new URL(consent.searchParams.get('redirect_uri') ?? 'http://invalid');
  const state = consent.searchParams.get('state');

  if (redirect.protocol === 'https:') {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !text.startsWith(`${redirect.host}/`)) {
      if (/\s/.test(text) || text.length < 8 || text.length > 2048) {
        throw new AntigravityError(
          400,
          'invalid',
          'Paste the authorization code or the whole address from the browser’s address bar.',
        );
      }
      return text;
    }
    let at: URL;
    try {
      at = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      throw new AntigravityError(400, 'invalid', 'Paste the whole address from the browser’s address bar.');
    }
    if (at.searchParams.get('error')) {
      throw new AntigravityError(400, 'invalid', 'Google did not approve the sign-in. Press Try again.');
    }
    if (
      at.protocol !== 'https:' ||
      at.host !== redirect.host ||
      at.pathname !== redirect.pathname ||
      !at.searchParams.get('code') ||
      (state !== null && at.searchParams.get('state') !== state)
    ) {
      throw new AntigravityError(400, 'invalid', 'That isn’t the address the Google sign-in ended on.');
    }
    return at.toString();
  }

  let at: URL;
  try {
    at = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new AntigravityError(400, 'invalid', 'Paste the whole address from the browser’s address bar.');
  }
  if (
    at.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(at.hostname) ||
    at.port !== redirect.port ||
    at.pathname !== redirect.pathname ||
    !at.searchParams.get('code') ||
    (state !== null && at.searchParams.get('state') !== state)
  ) {
    throw new AntigravityError(400, 'invalid', 'That isn’t the address the Google sign-in ended on.');
  }
  if (at.searchParams.get('error')) {
    throw new AntigravityError(400, 'invalid', 'Google did not approve the sign-in. Press Try again.');
  }
  return `http://localhost:${redirect.port}${at.pathname}${at.search}`;
}
