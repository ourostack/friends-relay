// store/d1/registry — Cloudflare D1 RegistryStore adapter. Reproduces
// MemoryRegistryStore and PgRegistryStore semantics (recency-computed by-DID lookup).
import type { PublicAgentCard, Registration } from "../../types"
import type { RegistryStore } from "../interfaces"
import type { D1DatabaseLike } from "./schema"

interface D1RegistrationRow {
  handle: string
  did: string
  agent_card: string
  key_agreement_pubkey: string | null
  registered_at: number | string
}

export const D1_UPSERT_REGISTRATION_SQL = `insert into registrations (handle, did, agent_card, key_agreement_pubkey, registered_at)
  values (?, ?, ?, ?, ?)
  on conflict (handle) do update set
    did = excluded.did,
    agent_card = excluded.agent_card,
    key_agreement_pubkey = excluded.key_agreement_pubkey,
    registered_at = excluded.registered_at`

export function d1RegistrationParams(reg: Registration): unknown[] {
  return [reg.handle, reg.did, JSON.stringify(reg.agentCard), reg.keyAgreementPubKey ?? null, reg.registeredAt]
}

export class D1RegistryStore implements RegistryStore {
  constructor(private readonly db: D1DatabaseLike) {}

  async put(reg: Registration): Promise<void> {
    await this.db.prepare(D1_UPSERT_REGISTRATION_SQL).bind(...d1RegistrationParams(reg)).run()
  }

  async getByHandle(handle: string): Promise<Registration | undefined> {
    const row = await this.db
      .prepare(`select handle, did, agent_card, key_agreement_pubkey, registered_at from registrations where handle = ?`)
      .bind(handle)
      .first<D1RegistrationRow>()
    return row ? rowToRegistration(row) : undefined
  }

  async getByDid(did: string): Promise<Registration | undefined> {
    const row = await this.db
      .prepare(`select handle, did, agent_card, key_agreement_pubkey, registered_at from registrations where did = ? order by registered_at desc, handle desc limit 1`)
      .bind(did)
      .first<D1RegistrationRow>()
    return row ? rowToRegistration(row) : undefined
  }

  async remove(handle: string): Promise<boolean> {
    const res = await this.db
      .prepare(`delete from registrations where handle = ? returning handle`)
      .bind(handle)
      .all<{ handle: string }>()
    return res.results.length > 0
  }
}

function rowToRegistration(row: D1RegistrationRow): Registration {
  return {
    handle: row.handle,
    did: row.did,
    agentCard: JSON.parse(row.agent_card) as PublicAgentCard,
    keyAgreementPubKey: row.key_agreement_pubkey ?? undefined,
    registeredAt: Number(row.registered_at),
  }
}
