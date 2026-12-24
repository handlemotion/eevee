-- Store chat attachment bytes in the R2 ARTIFACTS bucket instead of base64 rows in D1.
alter table chat_attachments add column r2_key text;
alter table chat_attachments add column title text;
alter table chat_attachments add column size_bytes integer;
