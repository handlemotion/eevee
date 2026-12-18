-- Keyword search over memories, with SQLite's FTS5 (D1 ships it).
--
-- The virtual table mirrors the memories rows: the triggers keep it in step on
-- insert, update and delete, so a row written by any driver is searchable and
-- no application code has to remember to index it.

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

-- Backfill rows written before this migration.
insert into memories_fts (rowid, text) select rowid, text from memories;
