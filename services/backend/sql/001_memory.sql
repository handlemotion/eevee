-- Granola memory schema for Supabase (Postgres + pgvector).
-- Apply with: supabase db execute --file sql/001_memory.sql
-- or paste into the Supabase SQL editor.

create extension if not exists vector;

create table if not exists memories (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('preference', 'active_task', 'conversation_summary', 'fact')),
  text text not null,
  embedding vector(768) not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists memories_kind_idx on memories (kind);
create index if not exists memories_updated_idx on memories (updated_at desc);
create index if not exists memories_embedding_idx on memories using ivfflat (embedding vector_cosine_ops) with (lists = 100);

-- Similarity search used by services/backend/src/memory/supabase.ts
create or replace function match_memories (
  query_embedding vector(768),
  match_count int default 8,
  min_similarity float default 0.15,
  filter_kind text default null
)
returns table (
  id uuid,
  kind text,
  text text,
  metadata jsonb,
  created_at timestamptz,
  updated_at timestamptz,
  similarity float
)
language sql stable
as $$
  select
    m.id,
    m.kind,
    m.text,
    m.metadata,
    m.created_at,
    m.updated_at,
    1 - (m.embedding <=> query_embedding) as similarity
  from memories m
  where (filter_kind is null or m.kind = filter_kind)
    and 1 - (m.embedding <=> query_embedding) >= min_similarity
  order by m.embedding <=> query_embedding
  limit match_count;
$$;
