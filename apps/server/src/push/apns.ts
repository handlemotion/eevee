/**
 * iPhone notifications, sent straight to Apple (APNs) with the team's signing key.
 *
 * Eevee notifies for every message it starts itself; its urgency decides how loudly.
 * Does nothing until APNS_KEY_P8, APNS_KEY_ID and APPLE_TEAM_ID are set.
 */

import type { Env } from '../env.js';
import type { ProactiveUrgency } from '../proactive/types.js';

const TOPIC = 'com.handlemotion.eevee';
const HOSTS = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' };
/** Apple rejects tokens older than an hour, and throttles anyone who signs a new one per request. */
const JWT_TTL_MS = 45 * 60_000;
const DAY_S = 24 * 60 * 60;

export type PushEnvironment = keyof typeof HOSTS;

export interface PushMessage {
  text: string;
  urgency: ProactiveUrgency;
  /** The watch kind, e.g. `timer` or `reminder`. */
  category?: string;
}

export async function registerPushDevice(db: D1Database, userId: string, token: string, environment: PushEnvironment): Promise<void> {
  // A phone belongs to whoever signed in on it last.
  await db
    .prepare(
      `insert into push_devices (token, user_id, environment, updated_at) values (?, ?, ?, ?)
       on conflict(token) do update set
         user_id = excluded.user_id, environment = excluded.environment, updated_at = excluded.updated_at`,
    )
    .bind(token, userId, environment, Date.now())
    .run();
}

export async function removePushDevice(db: D1Database, userId: string, token: string): Promise<void> {
  await db.prepare('delete from push_devices where token = ? and user_id = ?').bind(token, userId).run();
}

export function buildApnsPayload({ text, urgency, category }: PushMessage): Record<string, unknown> {
  const body = text.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1').trim();
  const breaksThroughFocus = urgency === 'critical' || category === 'timer' || category === 'reminder';
  return {
    aps: {
      alert: { body: body.length > 500 ? `${body.slice(0, 499)}…` : body },
      'thread-id': 'chat',
      'interruption-level': breaksThroughFocus ? 'time-sensitive' : urgency === 'fyi' ? 'passive' : 'active',
      ...(urgency === 'fyi' ? {} : { sound: 'default' }),
    },
  };
}

let cachedJwt: { keyId: string; value: string; signedAt: number } | null = null;

async function providerJwt(p8: string, keyId: string, teamId: string): Promise<string> {
  const now = Date.now();
  if (cachedJwt?.keyId === keyId && now - cachedJwt.signedAt < JWT_TTL_MS) return cachedJwt.value;
  const der = Buffer.from(p8.replace(/-----[^-]+-----|\\n|\s/g, ''), 'base64');
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${part({ alg: 'ES256', kid: keyId })}.${part({ iss: teamId, iat: Math.floor(now / 1000) })}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  const value = `${unsigned}.${Buffer.from(signature).toString('base64url')}`;
  cachedJwt = { keyId, value, signedAt: now };
  return value;
}

/** Never throws: the message is already in the chat, so a failed notification must not undo it. */
export async function sendPush(env: Env, userId: string, message: PushMessage): Promise<void> {
  const { APNS_KEY_P8, APNS_KEY_ID, APPLE_TEAM_ID } = env;
  if (!APNS_KEY_P8 || !APNS_KEY_ID || !APPLE_TEAM_ID) return;
  try {
    const { results } = await env.DB.prepare('select token, environment from push_devices where user_id = ?')
      .bind(userId)
      .all<{ token: string; environment: PushEnvironment }>();
    if (results.length === 0) return;

    const jwt = await providerJwt(APNS_KEY_P8, APNS_KEY_ID, APPLE_TEAM_ID);
    const body = JSON.stringify(buildApnsPayload(message));
    await Promise.all(
      results.map(async ({ token, environment }) => {
        const res = await fetch(`${HOSTS[environment]}/3/device/${token}`, {
          method: 'POST',
          headers: {
            authorization: `bearer ${jwt}`,
            'apns-topic': TOPIC,
            'apns-push-type': 'alert',
            'apns-priority': message.urgency === 'fyi' ? '5' : '10',
            'apns-expiration': String(Math.floor(Date.now() / 1000) + DAY_S),
          },
          body,
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) return;
        const { reason } = (await res.json().catch(() => ({}))) as { reason?: string };
        // The app was deleted, or the token belongs to another build of it.
        if (res.status === 410 || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic') {
          await removePushDevice(env.DB, userId, token);
        } else {
          console.error('push_failed', res.status, reason);
        }
      }),
    );
  } catch (err) {
    console.error('push_failed', err instanceof Error ? err.message : String(err));
  }
}
