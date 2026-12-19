// Adapted from handlemotion/dorks apps/cloud/src/auth.ts
import { betterAuth } from 'better-auth';
import { bearer, emailOTP } from 'better-auth/plugins';
import type { Env } from '../env.js';
import { sendSignInCode } from './email.js';

function trustedOrigins(env: Env): string[] {
  const configured = (env.ALLOWED_ORIGIN ?? 'https://eevee.work')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const dev = env.DEV === '1' ? ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://localhost:5173'] : [];
  return [...new Set(['eevee://', ...configured, ...dev])];
}

function createAuth(env: Env) {
  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET ?? 'development-secret-change-me-32chars-minimum',
    baseURL: env.BETTER_AUTH_URL ?? 'https://eevee.work',
    basePath: '/api/auth',
    trustedOrigins: trustedOrigins(env),
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
    },
    plugins: [
      bearer(),
      emailOTP({
        otpLength: 6,
        expiresIn: 600,
        allowedAttempts: 5,
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== 'sign-in') return;
          await sendSignInCode(env, email, otp);
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

const cache = new WeakMap<object, Auth>();

/** One Better Auth instance per D1 binding. */
export function getAuth(env: Env): Auth {
  const key = env.DB as unknown as object;
  const cached = cache.get(key);
  if (cached) return cached;
  const auth = createAuth(env);
  cache.set(key, auth);
  return auth;
}

export interface AuthedUser {
  id: string;
  email: string;
  name: string;
}

export type SessionCheck =
  | { ok: true; user: AuthedUser; sessionId: string }
  | { ok: false };

export async function checkSession(request: Request, env: Env): Promise<SessionCheck> {
  const result = await getAuth(env).api.getSession({ headers: request.headers });
  if (!result || !result.user) return { ok: false };
  return {
    ok: true,
    user: {
      id: result.user.id,
      email: result.user.email,
      name: result.user.name,
    },
    sessionId: result.session.id,
  };
}
