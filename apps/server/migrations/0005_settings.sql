-- Account-level (all-device) voice & assistant settings.
create table if not exists user_settings (
  user_id text primary key references "user" ("id") on delete cascade,
  settings_json text not null default '{}',
  updated_at integer not null
);

-- Per-device settings overrides on registered desktop computers.
alter table computers add column settings_json text not null default '{}';
