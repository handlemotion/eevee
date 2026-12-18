-- D1 memory schema. Apply with:
--   wrangler d1 migrations apply granola-memory
--
-- Embeddings are stored as a JSON array of floats. D1 has no vector type, so
-- similarity is computed in the Worker over recent candidate rows.
-- TODO(scale): move embeddings to Cloudflare Vectorize and keep D1 for the text.

create table if not exists memories (
  id text primary key,
  kind text not null check (kind in ('preference', 'active_task', 'conversation_summary', 'fact')),
  text text not null,
  embedding text not null,
  metadata text not null default '{}',
  created_at text not null,
  updated_at text not null
);

create index if not exists memories_kind_idx on memories (kind);
create index if not exists memories_updated_idx on memories (updated_at desc);
