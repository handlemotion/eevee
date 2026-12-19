-- 1Password for Agents (Agentic Autofill) OAuth state (PKCE verifier, 15m TTL)
-- and refresh-token rotation lease.

create table if not exists onepassword_oauth_states (
  state text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  verifier text not null,
  return_to text,
  expires_at integer not null
);

create index if not exists onepassword_oauth_states_user_idx on onepassword_oauth_states (user_id);

create table if not exists onepassword_oauth_refresh (
  user_id text primary key references "user" ("id") on delete cascade,
  holder text not null,
  until integer not null,
  attempt_hash text,
  attempt_at integer,
  failures integer not null default 0,
  retry_at integer,
  last_error text,
  last_error_at integer,
  revoked_reason text,
  revoked_at integer
);
