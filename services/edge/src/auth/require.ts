import type { Env } from '../env.js';
import { createAuth } from './auth.js';

/**
 * The session check every private route goes through.
 *
 * `auth.api.getSession` reads the session cookie or, with the bearer plugin, an
 * `Authorization: Bearer <token>` header, so the desktop app and the browser
 * both work without a second auth path.
 */

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export type SessionCheck = { ok: true; user: SessionUser } | { ok: false; status: 401; error: string };

export async function checkSession(request: Request, env: Env): Promise<SessionCheck> {
  const auth = createAuth(env);
  const result = await auth.api.getSession({ headers: request.headers });
  if (result === null || result === undefined) return { ok: false, status: 401, error: 'unauthorized' };
  const user = result.user as { id: string; email: string; name: string };
  return { ok: true, user: { id: user.id, email: user.email, name: user.name } };
}
