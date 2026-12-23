-- Payment audit log for zero-exposure Vault card grants & substitutions (never stores raw card values).
create table if not exists payment_audit_log (
  id text primary key,
  user_id text not null,
  task_id text,
  request_id text,
  grant_id text,
  event text not null,
  tool_name text,
  ref_names_json text,
  target_host text,
  detail text,
  created_at integer not null
);

create index if not exists payment_audit_log_user_idx on payment_audit_log (user_id, created_at desc);
create index if not exists payment_audit_log_task_idx on payment_audit_log (task_id, created_at desc);

-- Binary/PDF artifact metadata columns (size + optional R2 object key).
alter table task_artifacts add column size_bytes integer;
alter table task_artifacts add column r2_key text;
