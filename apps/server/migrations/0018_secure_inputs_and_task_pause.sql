-- Secure input requests & sealed values (adapted from handlemotion/dorks)
-- plus pausable/resumable task runtime state and task-to-Eevee status updates.

create table if not exists input_requests (
  id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  task_id text,
  session_id text,
  title text not null,
  description text,
  fields_json text not null,
  link_json text,
  status text not null default 'pending' check (status in ('pending', 'provided', 'dismissed', 'expired')),
  provided_names_json text not null default '[]',
  saved_vault_name text,
  expires_at integer not null,
  created_at integer not null,
  decided_at integer
);

create index if not exists input_requests_user_idx on input_requests (user_id, created_at desc);
create index if not exists input_requests_task_idx on input_requests (task_id, created_at desc);
create index if not exists input_requests_status_idx on input_requests (user_id, status, expires_at);

-- Sealed secure input values (AES-GCM with per-user HKDF key + AAD `input|<userId>|<scopeId>|<name>`).
-- `scope_id` is `'chat'` for chat-level inputs passed on to tasks, or `'task:<taskId>'` for task-scoped inputs.
create table if not exists input_values (
  user_id text not null references "user" ("id") on delete cascade,
  scope_id text not null,
  name text not null,
  request_id text not null,
  value_enc text not null,
  expires_at integer not null,
  updated_at integer not null,
  primary key (user_id, scope_id, name)
);

create index if not exists input_values_scope_idx on input_values (user_id, scope_id, expires_at);

-- Pausable / resumable task state (preserves runner session IDs, pause reasons, and checkpoints across VM re-wakes).
create table if not exists task_runtime_state (
  task_id text primary key references tasks (id) on delete cascade,
  user_id text not null references "user" ("id") on delete cascade,
  state text not null default 'active' check (state in ('active', 'paused', 'completed')),
  pause_kind text check (pause_kind in ('action', 'input', 'user')),
  pause_message text,
  pause_input_request_id text,
  checkpoint_json text,
  runner_session_id text,
  resume_count integer not null default 0,
  last_resume_message text,
  paused_at integer,
  resumed_at integer,
  updated_at integer not null
);

create index if not exists task_runtime_state_user_idx on task_runtime_state (user_id, state, updated_at desc);

-- Task-to-Eevee progress & pause updates so Eevee can notify the user naturally in chat/iMessage.
create table if not exists task_updates (
  id text primary key,
  task_id text not null references tasks (id) on delete cascade,
  user_id text not null references "user" ("id") on delete cascade,
  kind text not null check (kind in ('progress', 'pause', 'input_request', 'resumed', 'completed', 'failed')),
  message text not null,
  metadata_json text,
  created_at integer not null
);

create index if not exists task_updates_task_idx on task_updates (task_id, created_at asc);
create index if not exists task_updates_user_idx on task_updates (user_id, created_at desc);
