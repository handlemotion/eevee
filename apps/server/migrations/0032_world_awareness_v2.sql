-- Persistent per-user stake sync cursor so cold Worker isolates never re-scan
-- all users on every scheduled world pulse.

create table if not exists user_world_sync_state (
  user_id text primary key,
  last_synced_at integer not null
);

create index if not exists idx_user_world_sync_state_synced
  on user_world_sync_state(last_synced_at asc);
