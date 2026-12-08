// store/d1/invites — Cloudflare D1 InviteStore adapter. Stores SHA-256 digests at
// rest (never plaintext invite tokens) and decrements/deletes atomically via batch.
import { sha256Hex } from "../../security/hash"
import type { InviteStore } from "../interfaces"
import type { D1DatabaseLike } from "./schema"

export class D1InviteStore implements InviteStore {
  constructor(private readonly db: D1DatabaseLike) {}

  async setRemaining(token: string, remaining: number): Promise<void> {
    await this.db
      .prepare(`insert into invites (token, remaining) values (?, ?) on conflict (token) do update set remaining = excluded.remaining`)
      .bind(sha256Hex(token), remaining)
      .run()
  }

  async getRemaining(token: string): Promise<number | undefined> {
    const row = await this.db
      .prepare(`select remaining from invites where token = ?`)
      .bind(sha256Hex(token))
      .first<{ remaining: number }>()
    return row ? Number(row.remaining) : undefined
  }

  async decrementOrDelete(token: string): Promise<boolean> {
    const key = sha256Hex(token)
    const [updated] = await this.db.batch<{ remaining: number }>([
      this.db.prepare(`update invites set remaining = remaining - 1 where token = ? and remaining >= 1 returning remaining`).bind(key),
      this.db.prepare(`delete from invites where token = ? and remaining <= 0`).bind(key),
    ])
    return updated.results.length > 0
  }
}
