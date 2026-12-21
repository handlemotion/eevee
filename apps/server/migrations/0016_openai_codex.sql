-- ChatGPT (Sign in with ChatGPT) OAuth PKCE states, dynamic client cache,
-- model catalog cache, and Codex CLI device-auth sign-in sessions.

create table if not exists chatgpt_oauth_states (
  state text primary key,
  user_id text not null,
  verifier text not null,
  host_id text not null,
  client_id text not null,
  redirect_uri text not null,
  expires_at integer not null
);

create table if not exists chatgpt_models (
  user_id text primary key,
  models text not null,
  updated_at integer not null
);

create table if not exists codex_sign_ins (
  user_id text primary key,
  attempt text not null,
  state text not null,
  sandbox_id text,
  command_id text,
  work_dir text,
  verification_url text,
  user_code text,
  error text,
  started_at integer not null
);
