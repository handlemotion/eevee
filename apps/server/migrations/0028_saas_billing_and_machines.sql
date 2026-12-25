-- Eevee SaaS billing, idempotent period grants, idempotent usage metering,
-- bulk Stripe meter event batches, voice sessions, and per-user Fly Machines.

create table if not exists billing_subscriptions (
  user_id text primary key,
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  stripe_price_id text,
  plan_id text not null default 'eevee_monthly',
  status text not null default 'none',
  current_period_start integer,
  current_period_end integer,
  cancel_at_period_end integer not null default 0,
  canceled_at integer,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists idx_billing_subscriptions_customer
  on billing_subscriptions (stripe_customer_id);

create table if not exists billing_grants (
  id text primary key,
  user_id text not null,
  idempotency_key text not null unique,
  source text not null,
  stripe_invoice_id text,
  stripe_credit_grant_id text,
  credits_granted integer not null,
  period_start integer not null,
  period_end integer not null,
  created_at integer not null
);

create index if not exists idx_billing_grants_user_period
  on billing_grants (user_id, period_end desc);

create table if not exists usage_events (
  id text primary key,
  user_id text not null,
  idempotency_key text not null unique,
  kind text not null,
  credits integer not null,
  raw_quantity real not null default 0,
  model text,
  meta_json text,
  period_start integer not null,
  period_end integer not null,
  stripe_status text not null default 'pending',
  stripe_batch_id text,
  stripe_event_identifier text,
  reported_at integer,
  created_at integer not null
);

create index if not exists idx_usage_events_user_period
  on usage_events (user_id, period_start, period_end);

create index if not exists idx_usage_events_stripe_status
  on usage_events (stripe_status, created_at);

create table if not exists billing_meter_batches (
  id text primary key,
  user_id text not null,
  stripe_customer_id text not null,
  meter_event_name text not null,
  event_count integer not null,
  total_credits integer not null,
  status text not null default 'pending',
  stripe_response_json text,
  error text,
  attempts integer not null default 0,
  created_at integer not null,
  sent_at integer
);

create index if not exists idx_billing_meter_batches_status
  on billing_meter_batches (status, created_at);

create table if not exists stripe_webhook_events (
  event_id text primary key,
  event_type text not null,
  processed_at integer not null
);

create table if not exists voice_sessions (
  interaction_id text primary key,
  user_id text not null,
  provider text not null,
  model text not null,
  started_at integer not null,
  ended_at integer,
  billed_minutes integer not null default 1
);

create index if not exists idx_voice_sessions_user
  on voice_sessions (user_id, started_at desc);

create table if not exists user_machines (
  user_id text primary key,
  provider text not null default 'fly',
  app_name text not null,
  machine_id text not null,
  volume_id text,
  region text not null default 'iad',
  image text,
  worker_session_id text,
  status text not null default 'provisioning',
  last_woken_at integer,
  last_error text,
  created_at integer not null,
  updated_at integer not null
);
