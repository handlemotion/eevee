-- Per-user Eevee email handles (<handle>@eevee.work) and inbound email log.

create table if not exists user_email_handles (
  user_id text primary key references "user" ("id") on delete cascade,
  handle text not null unique,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists idx_user_email_handles_handle
  on user_email_handles(handle);

create table if not exists inbound_emails (
  id text primary key,
  user_id text,
  recipient_handle text not null,
  recipient_address text not null,
  sender_email text not null,
  sender_name text,
  subject text not null default '',
  text_body text not null default '',
  message_id text,
  in_reply_to text,
  auth_spf text,
  auth_dkim text,
  route_kind text not null,
  alert_id text,
  received_at integer not null
);

create unique index if not exists idx_inbound_emails_dedup
  on inbound_emails(recipient_handle, message_id)
  where message_id is not null;

create index if not exists idx_inbound_emails_user_recent
  on inbound_emails(user_id, received_at desc);
