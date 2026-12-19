-- Two-tier cross-device memory engine for Eevee.
-- Tier 1: compact soft-guidance Core Profile per user.
-- Tier 2: decay-weighted episodic & semantic memory items with FTS5 recall.

create table if not exists memory_profiles (
  user_id text primary key,
  enabled integer not null default 1,
  summary text not null default '',
  revision integer not null default 0,
  last_consolidated_at integer,
  updated_at integer not null
);

create table if not exists memory_items (
  id text primary key,
  user_id text not null,
  kind text not null check (kind in ('fact', 'habit', 'episode', 'preference', 'thread')),
  text text not null,
  salience real not null default 0.5,
  mention_count integer not null default 1,
  status text not null default 'active' check (status in ('active', 'superseded', 'archived')),
  superseded_by text,
  source text not null default 'auto' check (source in ('auto', 'explicit', 'user_edit')),
  source_device_id text,
  last_reinforced_at integer not null,
  expires_at integer,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists memory_items_user_status_idx
  on memory_items (user_id, status, last_reinforced_at desc);

create index if not exists memory_items_user_kind_idx
  on memory_items (user_id, kind, status);

create virtual table if not exists memory_items_fts using fts5 (
  text,
  content = 'memory_items',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);

create trigger if not exists memory_items_fts_ai after insert on memory_items begin
  insert into memory_items_fts (rowid, text) values (new.rowid, new.text);
end;

create trigger if not exists memory_items_fts_ad after delete on memory_items begin
  insert into memory_items_fts (memory_items_fts, rowid, text) values ('delete', old.rowid, old.text);
end;

create trigger if not exists memory_items_fts_au after update on memory_items begin
  insert into memory_items_fts (memory_items_fts, rowid, text) values ('delete', old.rowid, old.text);
  insert into memory_items_fts (rowid, text) values (new.rowid, new.text);
end;
