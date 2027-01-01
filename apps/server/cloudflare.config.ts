import { bindings, defineConfig, exports, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

const WORKER_NAME = 'eevee';

export default defineConfig({
  accountId: '473fbe436e39d8f3d33b6bb09afd3dd7',
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: '2026-12-19',
    compatibilityFlags: ['nodejs_compat'],
    triggers: [triggers.scheduled({ schedule: '*/20 * * * *' })],
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*', '/v1/*', '/health', '/token', '/signin'],
    },
    domains: ['eevee.work'],
    workersDev: true,
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    exports: {
      TaskCoordinator: exports.durableObject({ storage: 'sqlite' }),
      ConfirmationStoreObject: exports.durableObject({ storage: 'sqlite' }),
      TextSession: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      DB: bindings.d1({
        id: '522c3559-2ac1-46de-9f40-374b2114e9ea',
        name: 'granola',
      }),
      ARTIFACTS: bindings.r2({
        name: 'eevee-artifacts',
      }),
      EMAIL: bindings.sendEmail(),
      TASKS: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: 'TaskCoordinator',
      }),
      CONFIRMATIONS: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: 'ConfirmationStoreObject',
      }),
      TEXT_SESSIONS: bindings.durableObject({
        worker: WORKER_NAME,
        exportName: 'TextSession',
      }),
      BETTER_AUTH_URL: bindings.text('https://eevee.work'),
      EMAIL_FROM: bindings.text('sign-in@eevee.work'),
      ALLOWED_ORIGIN: bindings.text('https://eevee.work,http://127.0.0.1:5173,http://localhost:5173'),
      LIVE_MODEL: bindings.text(process.env.LIVE_MODEL ?? 'gpt-live-1.2'),
      CHAT_MODEL: bindings.text(process.env.CHAT_MODEL ?? 'gemini-helium'),
      MEMORY_MODEL: bindings.text('gemini-3.5-flash-lite'),
      TOKEN_TTL_SECONDS: bindings.text('300'),
      SESSION_IDLE_TIMEOUT_SECONDS: bindings.text('60'),
      EMBEDDING_DIMENSIONS: bindings.text('768'),
      CONFIRMATION_TTL_SECONDS: bindings.text('120'),
      BETTER_AUTH_SECRET: bindings.secret(),
      SECRETS_KEK: bindings.secret(),
      GOOGLE_CLIENT_ID: bindings.secret(),
      GOOGLE_CLIENT_SECRET: bindings.secret(),
      GITHUB_CLIENT_ID: bindings.secret(),
      GITHUB_CLIENT_SECRET: bindings.secret(),
      APPLE_CLIENT_ID: bindings.secret(),
      APPLE_CLIENT_SECRET: bindings.secret(),
      BOAT_OAUTH_CLIENT_ID: bindings.secret(),
      BOAT_OAUTH_CLIENT_SECRET: bindings.secret(),
      GEMINI_API_KEY: bindings.secret(),
      OPENAI_API_KEY: bindings.secret(),
      FLY_API_TOKEN: bindings.secret(),
      FLY_APP_NAME: bindings.text(process.env.FLY_APP_NAME ?? 'eevee-worker'),
      FLY_REGION: bindings.text(process.env.FLY_REGION ?? 'iad'),
      FLY_WORKER_IMAGE: bindings.secret(),
      FLY_API_BASE_URL: bindings.text(process.env.FLY_API_BASE_URL ?? ''),
      STRIPE_SECRET_KEY: bindings.secret(),
      STRIPE_WEBHOOK_SECRET: bindings.secret(),
      STRIPE_PRICE_ID: bindings.secret(),
      STRIPE_METER_EVENT_NAME: bindings.text(process.env.STRIPE_METER_EVENT_NAME ?? 'eevee_usage_units'),
      STRIPE_METER_MODE: bindings.text(process.env.STRIPE_METER_MODE ?? 'aggregate'),
      STRIPE_METER_FLUSH_THRESHOLD: bindings.text(process.env.STRIPE_METER_FLUSH_THRESHOLD ?? '10'),
      STRIPE_API_BASE_URL: bindings.text(process.env.STRIPE_API_BASE_URL ?? ''),
      BILLING_CRON_SECRET: bindings.secret(),
    },
  },
});
