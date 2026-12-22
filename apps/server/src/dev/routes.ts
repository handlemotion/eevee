import { Hono } from 'hono';
import { getAuth } from '../auth/auth.js';
import type { Env } from '../env.js';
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
