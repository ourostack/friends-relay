// store/d1/credentials — Cloudflare D1 CredentialStore adapter. Stores SHA-256
// digests of inboxAuth and sendCredential at rest, matching PgCredentialStore.
import { sha256Hex } from "../../security/hash"
import type { CredentialPair, CredentialStore } from "../interfaces"
import type { D1DatabaseLike } from "./schema"

export class D1CredentialStore implements CredentialStore {
  constructor(private readonly db: D1DatabaseLike) {}

  async setCurrent(handle: string, pair: CredentialPair): Promise<void> {
    await this.db
      .prepare(
        `insert into credentials (handle, inbox_auth, send_credential) values (?, ?, ?)
         on conflict (handle) do update set
           inbox_auth = excluded.inbox_auth,
           send_credential = excluded.send_credential`,
      )
      .bind(handle, sha256Hex(pair.inboxAuth), sha256Hex(pair.sendCredential))
      .run()
  }

  async getCurrent(handle: string): Promise<CredentialPair | undefined> {
    const row = await this.db
      .prepare(`select inbox_auth, send_credential from credentials where handle = ?`)
      .bind(handle)
      .first<{ inbox_auth: string; send_credential: string }>()
    return row ? { inboxAuth: row.inbox_auth, sendCredential: row.send_credential } : undefined
  }

  async deleteFor(handle: string, pair: CredentialPair): Promise<void> {
    await this.db
      .prepare(`delete from credentials where handle = ? and inbox_auth = ? and send_credential = ?`)
      .bind(handle, pair.inboxAuth, pair.sendCredential)
      .run()
  }

  async handleForInboxAuth(inboxAuth: string): Promise<string | null> {
    const row = await this.db
      .prepare(`select handle from credentials where inbox_auth = ?`)
      .bind(sha256Hex(inboxAuth))
      .first<{ handle: string }>()
    return row ? row.handle : null
  }

  async handleForSendCredential(sendCredential: string): Promise<string | null> {
    const row = await this.db
      .prepare(`select handle from credentials where send_credential = ?`)
      .bind(sha256Hex(sendCredential))
      .first<{ handle: string }>()
    return row ? row.handle : null
  }

  async setSenders(handle: string, hashes: string[]): Promise<void> {
    await this.db.batch([
      this.db.prepare(`delete from senders where handle = ?`).bind(handle),
      this.db
        .prepare(`insert or ignore into senders (handle, credential_hash) select ?, value from json_each(?)`)
        .bind(handle, JSON.stringify(hashes)),
    ])
  }

  async isSender(handle: string, sendCredential: string): Promise<boolean> {
    const row = await this.db
      .prepare(`select handle from senders where handle = ? and credential_hash = ?`)
      .bind(handle, sha256Hex(sendCredential))
      .first<{ handle: string }>()
    return row !== null
  }
}
