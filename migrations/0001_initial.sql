-- Initial Cloudflare D1 schema for friends-relay (content-blind inbox + directory).
create table if not exists inbox (
  seq integer primary key autoincrement,
  handle text not null,
  queue_id text not null unique,
  message text not null,
  enqueued_at integer not null,
  expires_at integer not null,
  size_bytes integer not null
);

create index if not exists inbox_handle_expires on inbox (handle, expires_at);

create table if not exists registrations (
  handle text primary key,
  did text not null,
  agent_card text not null,
  key_agreement_pubkey text,
  registered_at integer not null
);

create index if not exists registrations_did on registrations (did);

create table if not exists invites (
  token text primary key,
  remaining integer not null
);

create table if not exists credentials (
  handle text primary key,
  inbox_auth text not null,
  send_credential text not null
);

create unique index if not exists credentials_inbox_auth on credentials (inbox_auth);
create unique index if not exists credentials_send_credential on credentials (send_credential);
