-- Per-user memory store with FTS5 keyword search.
create table if not exists memories (
  id text primary key,
  user_id text not null default 'global',
  kind text not null check (kind in ('preference', 'active_task', 'conversation_summary', 'fact')),
  text text not null,
  embedding text not null,
  metadata text not null default '{}',
  created_at text not null,
  updated_at text not null
);

create index if not exists memories_user_idx on memories (user_id, updated_at desc);
create index if not exists memories_kind_idx on memories (kind);

create virtual table if not exists memories_fts using fts5 (
  text,
  content = 'memories',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);

create trigger if not exists memories_fts_ai after insert on memories begin
  insert into memories_fts (rowid, text) values (new.rowid, new.text);
end;

create trigger if not exists memories_fts_ad after delete on memories begin
  insert into memories_fts (memories_fts, rowid, text) values ('delete', old.rowid, old.text);
end;

create trigger if not exists memories_fts_au after update on memories begin
  insert into memories_fts (memories_fts, rowid, text) values ('delete', old.rowid, old.text);
  insert into memories_fts (rowid, text) values (new.rowid, new.text);
end;
