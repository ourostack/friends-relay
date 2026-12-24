-- Senders a handle's owner named itself, as SHA-256 digests of their send credentials.
create table if not exists senders (
  handle text not null,
  credential_hash text not null,
  primary key (handle, credential_hash)
);
