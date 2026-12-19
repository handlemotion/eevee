import { bindings, defineConfig, exports } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

const WORKER_NAME = 'eevee';

export default defineConfig({
  accountId: '473fbe436e39d8f3d33b6bb09afd3dd7',
  worker: {
    name: WORKER_NAME,
    entrypoint,
    compatibilityDate: '2026-12-19',
    compatibilityFlags: ['nodejs_compat'],
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*', '/v1/*', '/webhooks/*', '/health', '/token', '/signin'],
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
      LIVE_MODEL: bindings.text('gemini-live-duplex-1'),
      MEMORY_MODEL: bindings.text('gemini-helium'),
      TOKEN_TTL_SECONDS: bindings.text('300'),
      SESSION_IDLE_TIMEOUT_SECONDS: bindings.text('60'),
      EMBEDDING_DIMENSIONS: bindings.text('768'),
      CONFIRMATION_TTL_SECONDS: bindings.text('120'),
      INKBOX_DEFAULT_IDENTITY_ID: bindings.text('ea417e54-5d91-4e0a-a6b0-ca54f74592d2'),
      INKBOX_AGENT_HANDLE: bindings.text('eeveeai'),
      BETTER_AUTH_SECRET: bindings.secret(),
      SECRETS_KEK: bindings.secret(),
      BOAT_OAUTH_CLIENT_ID: bindings.secret(),
      BOAT_OAUTH_CLIENT_SECRET: bindings.secret(),
    },
  },
});
