-- Per-user encrypted secrets (AES-GCM envelope with HKDF key per user, copied from handlemotion/dorks).
create table if not exists user_secrets (
  user_id text not null references "user" ("id") on delete cascade,
  name text not null,
  value_enc text not null,
  updated_at integer not null,
  primary key (user_id, name)
);

-- Antigravity CLI (agy) Google AI subscription sign-in state (one active attempt per user).
create table if not exists antigravity_sign_ins (
  user_id text primary key references "user" ("id") on delete cascade,
  attempt text not null,
  state text not null check (state in ('installing', 'signing_in', 'failed')),
  provider text not null default 'boat',
  sandbox_id text,
  command_id text,
  work_dir text,
  url text,
  mode text not null default 'stdin',
  error text,
  started_at integer not null
);

-- Models listed by `agy models` for the user's Google AI subscription.
create table if not exists antigravity_models (
  user_id text primary key references "user" ("id") on delete cascade,
  models text not null,
  updated_at integer not null
);

-- Connected local computers (Mac / Linux machines running granola sidecar or agy locally).
create table if not exists computers (
  id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  name text not null,
  platform text not null default 'darwin',
  capabilities text not null default '["agy"]',
  last_seen_at integer not null,
  created_at integer not null
);

create index if not exists computers_user_idx on computers (user_id, last_seen_at desc);

-- Delegated tasks (one Boat.dev sandbox or one connected computer run per task).
create table if not exists tasks (
  id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  session_id text not null default 'browser',
  description text not null,
  status text not null check (status in ('queued', 'provisioning', 'running', 'completed', 'failed', 'cancelled')),
  target text not null check (target in ('boat', 'computer')),
  computer_id text,
  sandbox_id text,
  command_id text,
  runner text not null default 'agy',
  model text,
  urgency text not null default 'routine',
  stdout text not null default '',
  stderr text not null default '',
  exit_code integer,
  error text,
  created_at integer not null,
  started_at integer,
  finished_at integer,
  updated_at integer not null
);

create index if not exists tasks_user_idx on tasks (user_id, created_at desc);
create index if not exists tasks_status_idx on tasks (user_id, status);
