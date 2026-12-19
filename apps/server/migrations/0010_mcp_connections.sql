-- Cloud-managed remote MCP connections (OAuth 2.1, static bearer token, or unauthenticated).
-- Shared across Eevee (live voice assistant) and delegated Tasks (Boat.dev sandboxes & connected computers).

create table if not exists mcp_connections (
  id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  name text not null,
  url text not null,
  transport text not null default 'http' check (transport in ('http', 'sse')),
  auth_mode text not null default 'auto' check (auth_mode in ('auto', 'oauth', 'token', 'none')),
  auth_header_name text,
  oauth_client_id text,
  oauth_scopes text,
  enabled integer not null default 1,
  state text not null default 'disconnected' check (state in ('disconnected', 'connected', 'auth_required', 'authorizing', 'error')),
  error text,
  server_info_json text,
  tools_json text not null default '[]',
  disabled_tools_json text not null default '[]',
  challenge_json text,
  secret_enc text,
  last_connected_at integer,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists mcp_connections_user_idx on mcp_connections (user_id, created_at asc);

-- Short-lived OAuth 2.1 PKCE state & client registration payload (15m TTL, encrypted per user).
create table if not exists mcp_oauth_states (
  state text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  connection_id text not null references mcp_connections (id) on delete cascade,
  payload_enc text not null,
  return_to text,
  expires_at integer not null
);

create index if not exists mcp_oauth_states_user_idx on mcp_oauth_states (user_id);
