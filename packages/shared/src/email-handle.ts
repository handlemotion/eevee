/**
 * Shared Eevee email handle validation, normalization, and formatting used across
 * server, web, desktop, and iPhone.
 */

export const EEVEE_EMAIL_DOMAIN = 'eevee.work';

export const WORLD_INBOX_HANDLES: ReadonlySet<string> = new Set(['world', 'alerts', 'feeds']);

export const RESERVED_EMAIL_HANDLES: ReadonlySet<string> = new Set([
  'world',
  'alerts',
  'feeds',
  'sign-in',
  'signin',
  'login',
  'auth',
  'noreply',
  'no-reply',
  'admin',
  'administrator',
  'support',
  'postmaster',
  'abuse',
  'security',
  'eevee',
  'mail',
  'email',
  'hello',
  'help',
  'billing',
  'ops',
  'info',
  'notifications',
  'team',
  'root',
  'hostmaster',
  'webmaster',
  'privacy',
  'legal',
  'dmca',
  'status',
  'api',
  'www',
  'system',
  'bot',
  'assistant',
]);

export interface UserEmailHandleView {
  handle: string;
  address: string;
}

const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$/;

export function normalizeEmailHandleInput(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  const withoutAt = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  const localPart = withoutAt.includes('@') ? (withoutAt.split('@')[0] ?? '') : withoutAt;
  return localPart.trim();
}

export function formatEeveeEmailAddress(handle: string): string {
  const clean = normalizeEmailHandleInput(handle);
  return clean ? `${clean}@${EEVEE_EMAIL_DOMAIN}` : '';
}

export function validateEmailHandle(
  raw: string,
): { ok: true; handle: string; address: string } | { ok: false; message: string } {
  const handle = normalizeEmailHandleInput(raw);
  if (!handle) {
    return { ok: false, message: 'Enter a handle.' };
  }
  if (handle.length < 2) {
    return { ok: false, message: 'Handle must be at least 2 characters.' };
  }
  if (handle.length > 32) {
    return { ok: false, message: 'Handle must be 32 characters or fewer.' };
  }
  if (handle.includes('..')) {
    return { ok: false, message: 'Handle cannot contain consecutive dots.' };
  }
  if (!HANDLE_PATTERN.test(handle)) {
    return { ok: false, message: 'Use lowercase letters, numbers, dots, hyphens, or underscores.' };
  }
  if (RESERVED_EMAIL_HANDLES.has(handle)) {
    return { ok: false, message: 'That handle is reserved.' };
  }
  return {
    ok: true,
    handle,
    address: `${handle}@${EEVEE_EMAIL_DOMAIN}`,
  };
}

/**
 * Derives a clean default handle candidate from a user's email or display name
 * (e.g. `rodrigo@handlemotion.com` -> `rodrigo`).
 */
export function suggestHandleFromUser(email: string, name?: string | null): string {
  const candidates: string[] = [];
  const localPart = (email.trim().toLowerCase().split('@')[0] ?? '').split('+')[0] ?? '';
  if (localPart) candidates.push(localPart);
  if (name?.trim()) {
    const firstWord = name.trim().toLowerCase().split(/\s+/)[0] ?? '';
    if (firstWord) candidates.push(firstWord);
  }

  for (const raw of candidates) {
    const cleaned = raw
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9._-]+/g, '')
      .replace(/\.{2,}/g, '.')
      .replace(/^[._-]+|[._-]+$/g, '')
      .slice(0, 28);
    if (cleaned.length >= 2 && !RESERVED_EMAIL_HANDLES.has(cleaned) && HANDLE_PATTERN.test(cleaned)) {
      return cleaned;
    }
  }
  return 'user';
}
