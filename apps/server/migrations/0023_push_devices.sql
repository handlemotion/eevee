create table push_devices (
  token text primary key,
  user_id text not null,
  environment text not null check (environment in ('sandbox', 'production')),
  updated_at integer not null
);
create index push_devices_user_idx on push_devices (user_id);
