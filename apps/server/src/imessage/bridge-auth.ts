/**
 * Scoped HMAC-SHA256 bearer tokens for the in-box `eevee-bridge` and `eevee-mcp`.
 *
 * Format: `imsg_v1.<userId>.<epoch>.<hex>`
 * Scoped strictly to that user's iMessage TextSession, MemoryEngine, TaskCoordinator,
 * and ConfirmationStoreObject — never a Better Auth session token and never an OAuth token.
 */

import type { Env } from '../env.js';

const TOKEN_PREFIX = 'imsg_v1';

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function computeMac(secret: string, userId: string, epoch: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`eevee-imessage-bridge-v1|${userId}|${epoch}`));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function mintBridgeToken(secret: string, userId: string, epoch: number): Promise<string> {
  const mac = await computeMac(secret, userId, epoch);
  return `${TOKEN_PREFIX}.${userId}.${epoch}.${mac}`;
}

export interface VerifiedBridgeToken {
  userId: string;
  epoch: number;
}

export async function verifyBridgeTokenFormat(secret: string, rawToken: string): Promise<VerifiedBridgeToken | null> {
  const parts = rawToken.trim().split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return null;
  const [, userId, epochStr, providedMac] = parts;
  if (!userId || !epochStr || !providedMac || !/^[0-9a-f]{64}$/.test(providedMac)) return null;
  const epoch = Number.parseInt(epochStr, 10);
  if (!Number.isFinite(epoch) || epoch < 1) return null;
  const expectedMac = await computeMac(secret, userId, epoch);
  if (!constantTimeHexEqual(providedMac, expectedMac)) return null;
  return { userId, epoch };
}

/**
 * Verifies the `Authorization: Bearer <token>` header (or optional `?token=` query param
 * for WebSocket upgrades) against `SECRETS_KEK` and checks that the channel's `bridge_epoch`
 * in D1 has not been rotated/revoked.
 */
export async function authenticateBridgeRequest(
  env: Env,
  authHeader: string | null | undefined,
  queryToken?: string | null | undefined,
): Promise<VerifiedBridgeToken | null> {
  const secret = env.SECRETS_KEK?.trim() || env.BETTER_AUTH_SECRET?.trim();
  if (!secret) return null;

  let rawToken: string | null = null;
  if (authHeader) {
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (m?.[1]) rawToken = m[1];
  } else if (queryToken && queryToken.trim()) {
    rawToken = queryToken.trim();
  }
  if (!rawToken) return null;

  const verified = await verifyBridgeTokenFormat(secret, rawToken);
  if (!verified) return null;

  const row = await env.DB.prepare(
    'select enabled, bridge_epoch as bridgeEpoch from imessage_channels where user_id = ?',
  )
    .bind(verified.userId)
    .first<{ enabled: number; bridgeEpoch: number }>();
  if (!row || row.enabled !== 1 || row.bridgeEpoch !== verified.epoch) {
    return null;
  }
  return verified;
}
