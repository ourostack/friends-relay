// store/d1/schema — the canonical Cloudflare D1 (SQLite) DDL and minimal structural
// D1Database interface. Structural typing keeps the store decoupled from
// @cloudflare/workers-types so both Cloudflare's native D1 binding and an in-memory
// node:sqlite test harness satisfy it cleanly.
//
// CONTENT-BLIND BY CONSTRUCTION: the `inbox` table holds only the opaque `message`
// JSON text + accounting metadata (`handle`, timestamps, `size_bytes`, monotonic
// `seq`). There is NO `recipient_did` column and NO index on `message`, ever.

/** Structural subset of Cloudflare D1PreparedStatement used by the relay adapters. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  first<T = Record<string, unknown>>(): Promise<T | null>
  run(): Promise<{ meta?: { changes?: number } }>
}

/** One result entry returned from `D1DatabaseLike.batch`. */
export interface D1BatchResultLike<T = Record<string, unknown>> {
  results: T[]
  meta?: { changes?: number }
}

/** Structural subset of Cloudflare D1Database used by the relay adapters. */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike
  batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1BatchResultLike<T>[]>
}

export const D1_INBOX_DDL = `create table if not exists inbox (
  seq integer primary key autoincrement,
  handle text not null,
  queue_id text not null unique,
  message text not null,
  enqueued_at integer not null,
  expires_at integer not null,
  size_bytes integer not null
)`

export const D1_INBOX_INDEX_DDL = `create index if not exists inbox_handle_expires on inbox (handle, expires_at)`

export const D1_REGISTRATIONS_DDL = `create table if not exists registrations (
  handle text primary key,
  did text not null,
  agent_card text not null,
  key_agreement_pubkey text,
  registered_at integer not null
)`

export const D1_REGISTRATIONS_INDEX_DDL = `create index if not exists registrations_did on registrations (did)`

export const D1_INVITES_DDL = `create table if not exists invites (
  token text primary key,
  remaining integer not null
)`

export const D1_CREDENTIALS_DDL = `create table if not exists credentials (
  handle text primary key,
  inbox_auth text not null,
  send_credential text not null
)`

export const D1_CREDENTIALS_INBOX_AUTH_INDEX_DDL = `create unique index if not exists credentials_inbox_auth on credentials (inbox_auth)`

export const D1_CREDENTIALS_SEND_CREDENTIAL_INDEX_DDL = `create unique index if not exists credentials_send_credential on credentials (send_credential)`

/** The senders each handle's owner named itself, as digests of their send credentials. */
export const D1_SENDERS_DDL = `create table if not exists senders (
  handle text not null,
  credential_hash text not null,
  primary key (handle, credential_hash)
)`

export const D1_SCHEMA_STATEMENTS: readonly string[] = [
  D1_INBOX_DDL,
  D1_INBOX_INDEX_DDL,
  D1_REGISTRATIONS_DDL,
  D1_REGISTRATIONS_INDEX_DDL,
  D1_INVITES_DDL,
  D1_CREDENTIALS_DDL,
  D1_CREDENTIALS_INBOX_AUTH_INDEX_DDL,
  D1_CREDENTIALS_SEND_CREDENTIAL_INDEX_DDL,
  D1_SENDERS_DDL,
]

/** Run the schema migration idempotently against D1. */
export async function migrateD1(db: D1DatabaseLike): Promise<void> {
  await db.batch(D1_SCHEMA_STATEMENTS.map((stmt) => db.prepare(stmt)))
}
