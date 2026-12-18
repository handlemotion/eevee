-- Better Auth tables over D1, one person per account. Apply with:
--   wrangler d1 migrations apply granola-memory --remote
--
-- Column names follow Better Auth's Drizzle schema (src/auth/schema.ts). No
-- organization, team or member tables: this is one person per account.

create table if not exists "user" (
  id text primary key,
  name text not null,
  email text not null unique,
  email_verified integer not null default 0,
  image text,
  created_at integer not null,
  updated_at integer not null
);

create table if not exists session (
  id text primary key,
  expires_at integer not null,
  token text not null unique,
  created_at integer not null,
  updated_at integer not null,
  ip_address text,
  user_agent text,
  user_id text not null references "user" (id) on delete cascade
);

create index if not exists session_user_idx on session (user_id);
create index if not exists session_token_idx on session (token);

create table if not exists account (
  id text primary key,
  account_id text not null,
  provider_id text not null,
  user_id text not null references "user" (id) on delete cascade,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at integer,
  refresh_token_expires_at integer,
  scope text,
  password text,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists account_user_idx on account (user_id);

create table if not exists verification (
  id text primary key,
  identifier text not null,
  value text not null,
  expires_at integer not null,
  created_at integer,
  updated_at integer
);

create index if not exists verification_identifier_idx on verification (identifier);

-- The desktop device flow: a one-time code per sign-in, stored hashed.
create table if not exists device_codes (
  code_hash text primary key,
  user_id text not null references "user" (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text,
  expires_at integer not null,
  used_at integer,
  created_at integer not null
);

create index if not exists device_codes_user_idx on device_codes (user_id);
