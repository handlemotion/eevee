export interface SendEmailBinding {
  send(message: {
    from: string | { email: string; name?: string };
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string | { email: string; name?: string };
    headers?: Record<string, string>;
  }): Promise<void>;
}

export interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  EMAIL?: SendEmailBinding;
  TASKS: DurableObjectNamespace;
  CONFIRMATIONS: DurableObjectNamespace;
  TEXT_SESSIONS: DurableObjectNamespace;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  APPLE_CLIENT_ID?: string;
  APPLE_CLIENT_SECRET?: string;
  APPLE_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_KEY_P8?: string;
  SECRETS_KEK?: string;
  GEMINI_API_KEY?: string;
  EXA_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GOOGLE_MAPS_API_KEY?: string;
  BOAT_OAUTH_CLIENT_ID?: string;
  BOAT_OAUTH_CLIENT_SECRET?: string;
  BOAT_OAUTH_URL?: string;
  ONEPASSWORD_OAUTH_CLIENT_ID?: string;
  ONEPASSWORD_OAUTH_CLIENT_SECRET?: string;
  ONEPASSWORD_WEB_ORIGIN?: string;
  ONEPASSWORD_API_ORIGIN?: string;
  ONEPASSWORD_EXTENSION_ID?: string;
  EMAIL_FROM?: string;
  ALLOWED_ORIGIN?: string;
  LIVE_MODEL?: string;
  GPT_LIVE_DELEGATION_MODEL?: string;
  CHAT_MODEL?: string;
  CHATGPT_MODEL?: string;
  CODEX_MODEL?: string;
  CLAUDE_MODEL?: string;
  AGY_MODEL?: string;
  EEVEE_TASK_MODEL?: string;
  EEVEE_TASK_MAX_USD?: string;
  MEMORY_MODEL?: string;
  OPENAI_OAUTH_CLIENT_ID?: string;
  OPENAI_OAUTH_CLIENT_SECRET?: string;
  FLY_API_TOKEN?: string;
  FLY_APP_NAME?: string;
  FLY_MACHINE_ID?: string;
  FLY_REGION?: string;
  FLY_WORKER_IMAGE?: string;
  CLOUDFLARE_TURN_TOKEN_ID?: string;
  CLOUDFLARE_TURN_API_TOKEN?: string;
  FLY_API_BASE_URL?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID?: string;
  STRIPE_METER_EVENT_NAME?: string;
  STRIPE_METER_MODE?: string;
  STRIPE_METER_FLUSH_THRESHOLD?: string;
  STRIPE_API_BASE_URL?: string;
  BILLING_CRON_SECRET?: string;
  TOKEN_TTL_SECONDS?: string;
  SESSION_IDLE_TIMEOUT_SECONDS?: string;
  EMBEDDING_DIMENSIONS?: string;
  CONFIRMATION_TTL_SECONDS?: string;
  DEV?: string;
}

export function intVar(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
