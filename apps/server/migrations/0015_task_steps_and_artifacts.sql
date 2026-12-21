-- Structured task progress (folded steps, clean markdown result, tools used, usage) and task artifacts.
alter table tasks add column title text;
alter table tasks add column result text not null default '';
alter table tasks add column steps_json text not null default '[]';
alter table tasks add column tools_used_json text not null default '[]';
alter table tasks add column duration_ms integer;
alter table tasks add column usage_json text;

create table if not exists task_artifacts (
  id text primary key,
  task_id text not null references tasks (id) on delete cascade,
  user_id text not null references "user" ("id") on delete cascade,
  call_key text not null,
  kind text not null check (kind in ('doc', 'table', 'image', 'file')),
  title text not null,
  summary text not null default '',
  mime_type text,
  content text not null,
  created_at integer not null,
  unique (task_id, call_key)
);

create index if not exists task_artifacts_task_idx on task_artifacts (task_id, created_at desc);
create index if not exists task_artifacts_user_idx on task_artifacts (user_id, created_at desc);
