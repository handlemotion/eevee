-- Persistent 1-on-1 iMessage text identity per user (via Inkbox) + webhook delivery deduplication.
create table if not exists imessage_channels (
  user_id text primary key references "user" ("id") on delete cascade,
  identity_id text not null,
  allowed_phone text not null,
  conversation_id text,
  sandbox_id text,
  model text,
  enabled integer not null default 1,
  bridge_epoch integer not null default 1,
  created_at integer not null,
  updated_at integer not null
);

create unique index if not exists imessage_channels_identity_idx on imessage_channels (identity_id);
create index if not exists imessage_channels_phone_idx on imessage_channels (allowed_phone);

create table if not exists imessage_webhook_deliveries (
  event_id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  received_at integer not null
);

create index if not exists imessage_webhook_deliveries_time_idx on imessage_webhook_deliveries (received_at);
