-- Enrolled speaker voiceprints & dynamically learned household voices
-- for live call speaker recognition and voice authorization.
create table if not exists voice_profiles (
  user_id text primary key references "user" ("id") on delete cascade,
  label text not null,
  model_id text not null,
  dim integer not null,
  embeddings_json text not null,
  known_speakers_json text not null default '[]',
  require_voice_auth integer not null default 1,
  updated_at integer not null
);
