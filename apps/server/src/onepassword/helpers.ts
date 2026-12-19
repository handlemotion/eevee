// Pure, runtime-agnostic 1Password helpers (no `cloudflare:workers` dependency so Node unit tests can import directly).

export const ONEPASSWORD_OAUTH = 'ONEPASSWORD_OAUTH';
export const ONEPASSWORD_INTEGRATION_KEY = 'ONEPASSWORD_INTEGRATION_KEY';
export const OP_SERVICE_ACCOUNT_TOKEN = 'OP_SERVICE_ACCOUNT_TOKEN';

export const ONEPASSWORD_DEFAULT_WEB_ORIGIN = 'https://my.1password.com';
export const ONEPASSWORD_DEFAULT_API_ORIGIN = 'https://api.1password.com';
export const ONEPASSWORD_CALLBACK_PATH = '/connections/1password/callback';

export const ONEPASSWORD_SCOPES = [
  'brokered-credentials:request-access',
  'brokered-credentials:read',
] as const;

export type OnePasswordMode = 'agentic_autofill' | 'service_account';

export type OnePasswordCredentials =
  | {
      mode: 'agentic_autofill';
      accessToken: string;
      integrationKey: string;
      apiOrigin: string;
    }
  | {
      mode: 'service_account';
      serviceAccountToken: string;
    };

export class OnePasswordAuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 429 | 502 | 503,
    readonly code: string,
    message: string,
    readonly unanswered = false,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export function normalizeApiOrigin(raw: string | undefined, fallback: string): string {
  if (!raw?.trim()) return fallback;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return fallback;
    if (
      parsed.hostname === 'api.1password.com' ||
      parsed.hostname.endsWith('.1password.com') ||
      parsed.hostname.endsWith('.1password.ca') ||
      parsed.hostname.endsWith('.1password.eu')
    ) {
      return parsed.origin;
    }
  } catch {
    // Ignore malformed override
  }
  return fallback;
}

/** Validates a 1Password Service Account token (`ops_...`). */
export function validateServiceAccountToken(raw: string): string {
  const token = raw.trim();
  if (!token) {
    throw new OnePasswordAuthError(400, 'invalid_token', 'Enter a 1Password Service Account token.');
  }
  if (!token.startsWith('ops_') || token.length < 32) {
    throw new OnePasswordAuthError(
      400,
      'invalid_token',
      'Invalid 1Password Service Account token. Tokens start with ops_ and are created under Developer > Service Accounts.',
    );
  }
  return token;
}

/** Builds the `agy -p` task prompt with 1Password runtime instructions when connected. */
export function buildOnePasswordTaskPrompt(
  description: string,
  opCreds: OnePasswordCredentials | undefined,
): string {
  if (!opCreds) return description;
  if (opCreds.mode === 'service_account') {
    return [
      description,
      '',
      '[1Password connected via OP_SERVICE_ACCOUNT_TOKEN]',
      "The official 1Password CLI (`op`) is installed and authenticated to the user's scoped vault.",
      'If this task requires signing in to a website or service, look up matching credentials with `op item list --format json` and `op item get <id> --format json` (or `op read "op://<vault>/<item>/<field>"`, and `op item get <id> --otp` for 2FA codes).',
      'Security rule: NEVER print, echo, or include raw passwords, OTP codes, credit card numbers, or OP_SERVICE_ACCOUNT_TOKEN in your final response or logs.',
    ].join('\n');
  }
  return [
    description,
    '',
    '[1Password for Agents connected]',
    'ONEPASSWORD_ACCESS_TOKEN and ONEPASSWORD_INTEGRATION_KEY are set in the environment for 1Password Agentic Autofill.',
    'When a site requires login, use the 1Password extension Agentic Autofill API over CDP (`api.agenticMode.v1.enable`, `api.agenticAutofill.v1.createAccessRequest`, `getAccessRequestStatus`, `fillCredential`) rather than asking for raw passwords.',
    'Security rule: NEVER print, echo, or log ONEPASSWORD_ACCESS_TOKEN or ONEPASSWORD_INTEGRATION_KEY.',
  ].join('\n');
}
