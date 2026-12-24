// store/d1/lifecycle — atomic register / deregister over Cloudflare D1 `batch`.
import type { Registration } from "../../types"
import type { HandleLifecycleStore } from "../interfaces"
import { D1_UPSERT_REGISTRATION_SQL, d1RegistrationParams } from "./registry"
import type { D1DatabaseLike } from "./schema"

export class D1HandleLifecycleStore implements HandleLifecycleStore {
  constructor(private readonly db: D1DatabaseLike) {}

  async register(reg: Registration): Promise<boolean> {
    // One atomic D1 batch: check existence, clear any leftover inbox rows only if this
    // handle is newly created, then upsert the registration.
    const [existing] = await this.db.batch<{ present: number }>([
      this.db.prepare(`select 1 as present from registrations where handle = ?`).bind(reg.handle),
      this.db
        .prepare(`delete from inbox where handle = ? and not exists (select 1 from registrations where handle = ?)`)
        .bind(reg.handle, reg.handle),
      this.db.prepare(D1_UPSERT_REGISTRATION_SQL).bind(...d1RegistrationParams(reg)),
    ])
    return existing.results.length === 0
  }

  async deregister(handle: string): Promise<boolean> {
    const [, removed] = await this.db.batch<{ handle: string }>([
      this.db.prepare(`delete from credentials where handle = ?`).bind(handle),
      this.db.prepare(`delete from registrations where handle = ? returning handle`).bind(handle),
      this.db.prepare(`delete from inbox where handle = ?`).bind(handle),
      this.db.prepare(`delete from senders where handle = ?`).bind(handle),
    ])
    return removed.results.length > 0
  }
}
