import { Hono } from 'hono';
import type { Env } from '../env.js';

/**
 * Encryption and session-signing keys that must never change accidentally during
 * a Doppler -> Cloudflare Workers secret sync. The CI workflow checks these HMAC
 * fingerprints against production before running `wrangler secret bulk`.
 */
export const PINNED_SECRETS = ['SECRETS_KEK', 'BETTER_AUTH_SECRET'] as const;
export const FINGERPRINT_MESSAGE = 'eevee secret fingerprint v1';

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

export async function secretFingerprint(value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(value),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(FINGERPRINT_MESSAGE))).slice(0, 32);
}

const secretOf = (env: Env, name: string) => (env as unknown as Record<string, unknown>)[name];

export const opsRoutes = new Hono<{ Bindings: Env }>();

opsRoutes.get('/v1/ops/secret-fingerprints', async (c) => {
  const fingerprints: Record<string, string | null> = {};
  for (const name of PINNED_SECRETS) {
    const v = secretOf(c.env, name);
    fingerprints[name] = typeof v === 'string' && v.trim() ? await secretFingerprint(v.trim()) : null;
  }
  return c.json({ message: FINGERPRINT_MESSAGE, fingerprints }, 200, { 'cache-control': 'no-store' });
});
