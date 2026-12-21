-- Optional metadata JSON for proactive/structured chat messages (alertId, urgency, title, dismissed).
ALTER TABLE chat_messages ADD COLUMN meta_json TEXT;
