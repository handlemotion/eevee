// Adapted from handlemotion/dorks apps/cloud/src/auth.ts
import { betterAuth } from 'better-auth';
import { bearer, emailOTP } from 'better-auth/plugins';
import type { Env } from '../env.js';
import { sendSignInCode } from './email.js';
import { DEV_OTP, IS_LOCAL_DEV } from '../dev/local-dev.js';

function trustedOrigins(env: Env): string[] {
  const configured = (env.ALLOWED_ORIGIN ?? 'https://eevee.work')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const dev =
    env.DEV === '1' || IS_LOCAL_DEV
      ? ['http://localhost:8787', 'http://127.0.0.1:8787', 'http://localhost:5173', 'https://*.on.boat.dev']
      : [];
  return [...new Set(['eevee://', 'https://appleid.apple.com', ...configured, ...dev])];
}

export function signInMethods(env: Env) {
  return {
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    github: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    appleWeb: Boolean(env.APPLE_CLIENT_SECRET),
    email: Boolean(env.EMAIL_FROM || IS_LOCAL_DEV || env.DEV === '1'),
  };
}

function createAuth(env: Env) {
  const socialProviders: Record<string, Record<string, unknown>> = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      prompt: 'select_account',
    };
  }
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    socialProviders.github = {
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
    };
  }
  if (env.APPLE_CLIENT_SECRET) {
    socialProviders.apple = {
      clientId: env.APPLE_CLIENT_ID || 'work.eevee.web',
      clientSecret: env.APPLE_CLIENT_SECRET,
    };
  }

  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET ?? 'development-secret-change-me-32chars-minimum',
    baseURL: env.BETTER_AUTH_URL ?? 'https://eevee.work',
    basePath: '/api/auth',
    trustedOrigins: trustedOrigins(env),
    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),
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
        // Local dev server only: every code is 000000 and no email is sent.
        ...(IS_LOCAL_DEV ? { generateOTP: () => DEV_OTP } : {}),
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== 'sign-in' || IS_LOCAL_DEV) return;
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
  image: string | null;
}

const MAX_PROFILE_IMAGE_CHARS = 350_000;
const PROFILE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

export function validateProfileImage(
  input: unknown,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (input === null || input === '') {
    return { ok: true, value: null };
  }
  if (typeof input !== 'string') {
    return { ok: false, message: 'Choose a valid PNG, JPEG, or WebP image.' };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > MAX_PROFILE_IMAGE_CHARS) {
    return { ok: false, message: 'Image is too large. Choose a smaller photo.' };
  }
  if (!PROFILE_IMAGE_DATA_URL_RE.test(trimmed)) {
    return { ok: false, message: 'Choose a valid PNG, JPEG, or WebP image.' };
  }
  return { ok: true, value: trimmed };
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
      image: typeof result.user.image === 'string' && result.user.image.trim() ? result.user.image : null,
    },
    sessionId: result.session.id,
  };
}
