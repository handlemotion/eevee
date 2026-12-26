// Adapted from handlemotion/dorks apps/cloud/src/runtime/secrets.ts
// Per-user encrypted secrets in D1 using HKDF(SECRETS_KEK, userId) + AES-GCM with AAD.
import { decrypt, encrypt, keyringFromKey, type Keyring } from './crypto.js';
import type { Env } from './env.js';

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_SECRET_BYTES = 16 * 1024;

export const ALLOWED_USER_SECRETS = [
  'ANTIGRAVITY_OAUTH_TOKEN',
  'CODEX_AUTH_JSON',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ONEPASSWORD_OAUTH',
  'ONEPASSWORD_INTEGRATION_KEY',
  'OP_SERVICE_ACCOUNT_TOKEN',
  'LGTV_CLIENT_KEYS',
] as const;

export const DISALLOWED_HOSTED_USER_SECRETS = new Set<string>([
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'CHATGPT_OAUTH',
  'BOAT_OAUTH',
  'BOAT_SNAPSHOT',
  'FLY_API_TOKEN',
  'FLY_APP_NAME',
  'FLY_MACHINE_ID',
]);

export type UserSecretName = (typeof ALLOWED_USER_SECRETS)[number];

/** Returns an explanation when a client attempts to save a hosted-only API key or Fly credential. */
export function hostedSecretRejectedMessage(name: string): string | undefined {
  if (name === 'GEMINI_API_KEY' || name === 'OPENAI_API_KEY' || name === 'ANTHROPIC_API_KEY') {
    return 'Chat and voice are hosted by Eevee — API keys are no longer used. Connect Claude Code, Codex, or Antigravity via subscription for tasks.';
  }
  if (name === 'FLY_API_TOKEN' || name === 'FLY_APP_NAME' || name === 'FLY_MACHINE_ID') {
    return "Eevee's Cloud Machine is managed automatically by your Eevee plan.";
  }
  if (name === 'CHATGPT_OAUTH') {
    return 'Chat is hosted by Eevee. Connect OpenAI Codex in Settings → Tasks for cloud tasks.';
  }
  return undefined;
}

/**
 * Explains a key saved under the wrong provider, or returns undefined.
 * Rejects only prefixes known to belong to another provider, so new key formats still save.
 */
export function wrongProviderKeyMessage(name: string, value: string): string | undefined {
  const expected = name === 'OPENAI_API_KEY' ? 'an OpenAI' : name === 'GEMINI_API_KEY' ? 'a Gemini' : undefined;
  if (!expected) return undefined;
  const actual = value.startsWith('sk-ant-oat')
    ? 'a Claude token'
    : value.startsWith('sk-ant-')
      ? 'an Anthropic API key'
      : value.startsWith('AIza') && name !== 'GEMINI_API_KEY'
        ? 'a Gemini API key'
        : value.startsWith('sk-') && name !== 'OPENAI_API_KEY'
          ? 'an OpenAI API key'
          : undefined;
  return actual && `That's ${actual}, not ${expected} API key.`;
}

export class SecretsUnavailable extends Error {}

const rings = new Map<string, { kek: string; ring: Promise<Keyring> }>();

function ringFor(env: Env, userId: string): Promise<Keyring> {
  const kek = env.SECRETS_KEK?.trim();
  if (!kek) return Promise.reject(new SecretsUnavailable('SECRETS_KEK is not set'));
  const cached = rings.get(userId);
  let ring = cached?.kek === kek ? cached.ring : undefined;
  if (!ring) {
    ring = (async () => {
      const base = await crypto.subtle.importKey(
        'raw',
        Uint8Array.from(atob(kek), (c) => c.charCodeAt(0)),
        'HKDF',
        false,
        ['deriveBits'],
      );
      const bits = await crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new TextEncoder().encode('user-secrets-v1'),
          info: new TextEncoder().encode(userId),
        },
        base,
        256,
      );
      return keyringFromKey(btoa(String.fromCharCode(...new Uint8Array(bits))));
    })();
    rings.set(userId, { kek, ring });
    ring.catch(() => {
      if (rings.get(userId)?.ring === ring) rings.delete(userId);
    });
  }
  return ring;
}

export async function sealUserData(env: Env, userId: string, purpose: string, plaintext: string): Promise<string> {
  const { value } = await encrypt(await ringFor(env, userId), plaintext, purpose);
  return value;
}

export async function openUserData(env: Env, userId: string, purpose: string, ciphertext: string): Promise<string> {
  return decrypt(await ringFor(env, userId), ciphertext, purpose);
}

const aad = (userId: string, name: string) => `user-secret|${userId}|${name}`;

export async function encryptForUser(env: Env, userId: string, contextAad: string, value: string): Promise<string> {
  const { value: enc } = await encrypt(await ringFor(env, userId), value, contextAad);
  return enc;
}

export async function decryptForUser(env: Env, userId: string, contextAad: string, enc: string): Promise<string> {
  return decrypt(await ringFor(env, userId), enc, contextAad);
}

export async function setSecret(env: Env, userId: string, name: string, value: string): Promise<void> {
  if (!SECRET_NAME.test(name)) throw new Error(`Invalid secret name: ${name}`);
  if (new TextEncoder().encode(value).byteLength > MAX_SECRET_BYTES) {
    throw new Error('Secret value exceeds 16 KiB limit');
  }
  const { value: enc } = await encrypt(await ringFor(env, userId), value, aad(userId, name));
  await env.DB.prepare(
    'insert into user_secrets (user_id, name, value_enc, updated_at) values (?, ?, ?, ?) ' +
      'on conflict (user_id, name) do update set value_enc = excluded.value_enc, updated_at = excluded.updated_at',
  )
    .bind(userId, name, enc, Date.now())
    .run();
}

export async function deleteSecret(env: Env, userId: string, name: string): Promise<boolean> {
  const { meta } = await env.DB.prepare('delete from user_secrets where user_id = ? and name = ?')
    .bind(userId, name)
    .run();
  return (meta.changes ?? 0) > 0;
}

/** Names and timestamps only; never raw secret values. */
export async function listSecretNames(env: Env, userId: string): Promise<Array<{ name: string; updatedAt: number }>> {
  const { results } = await env.DB.prepare('select name, updated_at from user_secrets where user_id = ? order by name')
    .bind(userId)
    .all<{ name: string; updated_at: number }>();
  return results.map((r) => ({ name: r.name, updatedAt: r.updated_at }));
}

export async function getSecret(env: Env, userId: string, name: string): Promise<string | undefined> {
  const row = await env.DB.prepare('select value_enc from user_secrets where user_id = ? and name = ?')
    .bind(userId, name)
    .first<{ value_enc: string }>();
  return row ? decrypt(await ringFor(env, userId), row.value_enc, aad(userId, name)) : undefined;
}

/**
 * Reads a saved sign-in that may have been sealed with an encryption key we no longer have. That one comes back
 * as `unreadable` so it cannot take the others down with it; a missing key or a database error still throws.
 */
export async function readSecret(
  env: Env,
  userId: string,
  name: string,
): Promise<{ value?: string; unreadable: boolean }> {
  const row = await env.DB.prepare('select value_enc from user_secrets where user_id = ? and name = ?')
    .bind(userId, name)
    .first<{ value_enc: string }>();
  if (!row) return { unreadable: false };
  const ring = await ringFor(env, userId);
  try {
    return { value: await decrypt(ring, row.value_enc, aad(userId, name)), unreadable: false };
  } catch {
    console.error('[secrets] saved secret cannot be decrypted', { name });
    return { unreadable: true };
  }
}

export async function getSecretRow(
  env: Env,
  userId: string,
  name: string,
): Promise<{ value: string; enc: string } | undefined> {
  const row = await env.DB.prepare('select value_enc from user_secrets where user_id = ? and name = ?')
    .bind(userId, name)
    .first<{ value_enc: string }>();
  return row ? { value: await decrypt(await ringFor(env, userId), row.value_enc, aad(userId, name)), enc: row.value_enc } : undefined;
}

export async function replaceSecret(
  env: Env,
  userId: string,
  name: string,
  value: string,
  prevEnc: string,
): Promise<boolean> {
  const { value: enc } = await encrypt(await ringFor(env, userId), value, aad(userId, name));
  const { meta } = await env.DB.prepare(
    'update user_secrets set value_enc = ?, updated_at = ? where user_id = ? and name = ? and value_enc = ?',
  )
    .bind(enc, Date.now(), userId, name, prevEnc)
    .run();
  return (meta.changes ?? 0) > 0;
}
