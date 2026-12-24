-- Images people send in chat, so every signed-in device can show them. Base64 split into chunks
-- because one D1 value tops out at 2 MB.
create table if not exists chat_attachments (
  user_id text not null,
  id text not null,
  message_id text not null,
  seq integer not null,
  mime_type text not null,
  data text not null,
  created_at integer not null,
  primary key (user_id, id, seq)
);

create index if not exists chat_attachments_message_idx on chat_attachments (user_id, message_id);
