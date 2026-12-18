import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { bearer } from 'better-auth/plugins/bearer';
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../env.js';
import * as schema from './schema.js';

/**
 * Better Auth on the Worker, over D1.
 *
 * The bearer plugin is what makes this usable from a desktop app: the client
 * sends `Authorization: Bearer <session token>` instead of holding cookies.
 * Nothing here is organization-aware: one person per account.
 */

const cache = new WeakMap<object, Auth>();

function build(env: Env) {
  const db = drizzle(env.DB, { schema });
  return betterAuth({
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    secret: env.BETTER_AUTH_SECRET ?? 'granola-development-secret-change-me-32chars',
    baseURL: env.BETTER_AUTH_URL ?? 'http://localhost:8787',
    basePath: '/api/auth',
    trustedOrigins: (env.GRANOLA_ALLOWED_ORIGIN ?? 'http://127.0.0.1:5173')
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ''),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      minPasswordLength: 8,
    },
    session: {
      // A desktop token that lasts a month, refreshed on use.
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    plugins: [bearer()],
  });
}

export type Auth = ReturnType<typeof build>;

/** One instance per D1 binding: Better Auth keeps state on the instance. */
export function createAuth(env: Env): Auth {
  const key = env.DB as unknown as object;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const auth = build(env);
  cache.set(key, auth);
  return auth;
}
