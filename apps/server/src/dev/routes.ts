import { Hono } from 'hono';
import { getAuth } from '../auth/auth.js';
import type { Env } from '../env.js';
import { runWorldPulseCycle } from '../world/engine.js';
import { processUserChatWorldFeedback, syncUserWorldStakes } from '../world/stakes.js';
import {
  listPassiveWorldContextForUser,
  listRecentUserWorldDeliveries,
  listUserWorldStakes,
  upsertUserWorldStake,
} from '../world/store.js';
import type { RawWorldFeedItem } from '../world/types.js';
import { DEFAULT_DEV_EMAIL, DEV_OTP } from './local-dev.js';
import { seedDevData } from './seed.js';

/**
 * Local-dev-only routes, mounted at /api/dev when IS_LOCAL_DEV is true.
 *
 * GET /api/dev/sign-in?email=&next= signs the browser in (creating the user in the local D1
 * on first use), seeds realistic chat and task history once, then redirects to `next`.
 */
export const devRoutes = new Hono<{ Bindings: Env }>();

function safeNext(raw: string | undefined): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return '/';
  return raw;
}

devRoutes.get('/sign-in', async (c) => {
  const email = (c.req.query('email') || DEFAULT_DEV_EMAIL).trim().toLowerCase();
  const next = safeNext(c.req.query('next'));
  const auth = getAuth(c.env);

  await auth.api.sendVerificationOTP({ body: { email, type: 'sign-in' } });
  const res = await auth.api.signInEmailOTP({ body: { email, otp: DEV_OTP }, asResponse: true });
  if (!res.ok) {
    return c.text(`Dev sign-in failed (${res.status}): ${await res.text()}`, 500);
  }
  const data = (await res.json()) as { user?: { id: string } };
  if (data.user?.id) await seedDevData(c.env.DB, data.user.id);

  const headers = new Headers({ location: next });
  for (const cookie of res.headers.getSetCookie()) headers.append('set-cookie', cookie);
  return new Response(null, { status: 302, headers });
});

/**
 * Local-dev-only world-awareness simulation endpoint (compiled out of prod via IS_LOCAL_DEV).
 * Exercises the real D1 stakes graph, global corroboration, Decisions gate / guardrails,
 * TextSession DO proactive delivery, passive chat context, and mute feedback end-to-end.
 */
devRoutes.post('/world/simulate', async (c) => {
  const email = (c.req.query('email') || DEFAULT_DEV_EMAIL).trim().toLowerCase();
  const userRow = await c.env.DB.prepare('select id from "user" where lower(email) = ? limit 1')
    .bind(email)
    .first<{ id: string }>();
  if (!userRow?.id) {
    return c.json({ error: 'user_not_found', message: 'Sign in via /api/dev/sign-in first.' }, 404);
  }
  const userId = userRow.id;
  const body = (await c.req.json().catch(() => ({}))) as {
    items?: RawWorldFeedItem[];
    muteMessage?: string;
    useLiveModels?: boolean;
    seedDemoStakes?: boolean;
  };

  if (typeof body.muteMessage === 'string' && body.muteMessage.trim()) {
    const fb = await processUserChatWorldFeedback(c.env.DB, userId, body.muteMessage);
    const stakes = await listUserWorldStakes(c.env.DB, userId, { includeMuted: true });
    return c.json({ ok: true, feedback: fb, stakes });
  }

  const syncSummary = await syncUserWorldStakes(c.env.DB, userId, { force: true });
  const now = Date.now();
  if (body.seedDemoStakes) {
    await upsertUserWorldStake(c.env.DB, {
      userId,
      entityType: 'org',
      canonicalKey: 'anthropic',
      label: 'Anthropic',
      tier: 1,
      source: 'vault',
      reason: 'Saved Anthropic / Claude account in Vault',
      nowMs: now,
    });
    await upsertUserWorldStake(c.env.DB, {
      userId,
      entityType: 'org',
      canonicalKey: 'github',
      label: 'GitHub',
      tier: 1,
      source: 'mcp',
      reason: 'Connected GitHub',
      nowMs: now,
    });
  }
  const preFetchedItems: RawWorldFeedItem[] =
    Array.isArray(body.items) && body.items.length > 0
      ? body.items
      : [
          {
            feedId: 'status:anthropic',
            feedName: 'Anthropic Status',
            feedKind: 'statuspage',
            isPrimarySource: true,
            guid: `sim-anthropic-breach-${Math.floor(now / 60_000)}`,
            title: 'Anthropic major incident: elevated errors and unintended user data sharing disclosure',
            summary:
              'Anthropic confirmed a configuration bug shared some Claude users data by mistake and is notifying affected accounts.',
            url: 'https://status.anthropic.com/',
            publishedAt: now,
            fixedEntity: { type: 'org', key: 'anthropic', label: 'Anthropic' },
          },
        ];

  const pulse = await runWorldPulseCycle({
    db: c.env.DB,
    preFetchedItems,
    syncUsers: false,
    ...(body.useLiveModels
      ? {
          modelConfig: {
            ...(c.env.OPENAI_API_KEY?.trim() ? { openaiApiKey: c.env.OPENAI_API_KEY.trim() } : {}),
            ...(c.env.GEMINI_API_KEY?.trim() ? { geminiApiKey: c.env.GEMINI_API_KEY.trim() } : {}),
          },
        }
      : {}),
    deliverPush: async (payload) => {
      const stub = c.env.TEXT_SESSIONS.get(c.env.TEXT_SESSIONS.idFromName(`user:${payload.userId}`));
      const res = await stub.fetch('https://text-session/proactive/deliver-world', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return { ok: false };
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; alertId?: string };
      return { ok: data.ok !== false, alertId: data.alertId ?? null };
    },
    nowMs: now,
  });

  const [stakes, deliveries, passive] = await Promise.all([
    listUserWorldStakes(c.env.DB, userId, { includeMuted: true }),
    listRecentUserWorldDeliveries(c.env.DB, userId, 10),
    listPassiveWorldContextForUser(c.env.DB, userId, now, 5),
  ]);

  return c.json({ ok: true, syncSummary, pulse, stakes, deliveries, passive });
});
