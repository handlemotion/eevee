-- Composite cursor index for fast paginated older-message lookups.
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_created_id
  ON chat_messages(user_id, created_at DESC, id DESC);
