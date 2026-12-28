-- Tracks shared monthly Google Search grounding usage across all users so
-- Eevee automatically switches to Exa once the free monthly allotment (5,000
-- search queries) is reached.

create table if not exists search_quota_monthly (
  provider text not null,
  month text not null,
  used integer not null default 0,
  updated_at integer not null,
  primary key (provider, month)
);
