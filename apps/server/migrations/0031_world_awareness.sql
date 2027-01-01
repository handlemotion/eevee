-- Global shared world-awareness events, inverted entity index, per-user typed stakes graph,
-- and three-speed delivery / passive context buffer.

create table if not exists world_events (
  id text primary key,
  cluster_key text not null unique,
  event_type text not null,
  title text not null,
  summary text not null,
  source_url text not null,
  source_names_json text not null default '[]',
  source_count integer not null default 1,
  is_primary_source integer not null default 0,
  consequence_score real not null default 0,
  entities_json text not null default '[]',
  vector_json text,
  published_at integer not null,
  fanned_out_at integer,
  created_at integer not null,
  expires_at integer not null
);

create index if not exists idx_world_events_pending_fanout
  on world_events(fanned_out_at, created_at desc);

create index if not exists idx_world_events_expires
  on world_events(expires_at);

create table if not exists world_event_entities (
  event_id text not null,
  entity_type text not null,
  canonical_key text not null,
  label text not null,
  primary key (event_id, entity_type, canonical_key)
);

create index if not exists idx_world_event_entities_lookup
  on world_event_entities(entity_type, canonical_key, event_id);

create table if not exists world_feed_cursors (
  feed_id text primary key,
  etag text,
  last_modified text,
  last_polled_at integer not null,
  seen_guids_json text not null default '[]',
  failure_count integer not null default 0,
  backoff_until integer
);

create table if not exists user_world_stakes (
  user_id text not null,
  entity_type text not null,
  canonical_key text not null,
  label text not null,
  tier integer not null,
  source text not null,
  reason text not null,
  weight real not null default 1.0,
  ignored_count integer not null default 0,
  engaged_count integer not null default 0,
  last_reinforced_at integer not null,
  expires_at integer,
  updated_at integer not null,
  primary key (user_id, entity_type, canonical_key)
);

create index if not exists idx_user_world_stakes_match
  on user_world_stakes(entity_type, canonical_key, tier, user_id);

create index if not exists idx_user_world_stakes_user
  on user_world_stakes(user_id, tier, updated_at desc);

create table if not exists user_world_deliveries (
  id text primary key,
  user_id text not null,
  event_id text not null,
  cluster_key text not null,
  matched_entity_key text not null,
  delivery_mode text not null,
  decision_score real not null default 0,
  delivered_text text,
  alert_id text,
  pulse_consumed_at integer,
  engaged_at integer,
  dismissed_at integer,
  created_at integer not null,
  expires_at integer not null,
  unique (user_id, event_id)
);

create index if not exists idx_user_world_deliveries_user_mode
  on user_world_deliveries(user_id, delivery_mode, created_at desc);

create index if not exists idx_user_world_deliveries_entity_recent
  on user_world_deliveries(user_id, matched_entity_key, created_at desc);

create index if not exists idx_user_world_deliveries_alert
  on user_world_deliveries(alert_id);
