-- Eevee Vault (adapted 1:1 from handlemotion/dorks 0058_vault.sql for single-user accounts).
-- Stores logins, payment cards, API secrets, and private notes encrypted per-user with
-- HKDF(SECRETS_KEK, user_id) + AES-GCM using `vault|<user_id>|<item_id>` as AAD.
-- `fields` stores field keys, labels, and kinds — never raw values.

create table if not exists vault_items (
  id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  name text not null,
  title text not null,
  kind text not null,
  url text,
  fields text not null,
  value_enc text not null,
  created_at integer not null,
  updated_at integer not null,
  last_used_at integer
);

create unique index if not exists vault_items_user_name_idx on vault_items (user_id, name);
create index if not exists vault_items_user_idx on vault_items (user_id);
