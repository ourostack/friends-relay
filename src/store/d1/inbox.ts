// store/d1/inbox — Cloudflare D1 InboxStore adapter. Content-blind FIFO queue of
// opaque ciphertext blobs with atomic registration + quota checks executed inside one
// D1 `batch` transaction.
import { randomUUID } from "node:crypto"

import type { A2AMessage, QueuedMessage } from "../../types"
import type { EnqueueResult, InboxStore } from "../interfaces"
import type { InboxBounds } from "../memory"
import type { D1DatabaseLike } from "./schema"

interface D1InboxRow {
  queue_id: string
  message: string
  enqueued_at: number | string
  expires_at: number | string
  size_bytes: number | string
}

interface D1RegRow {
  did: string
  registered_at: number | string
}

interface D1AggRow {
  n: number | string
  bytes: number | string
}

export class D1InboxStore implements InboxStore {
  constructor(
    private readonly db: D1DatabaseLike,
    private readonly bounds: InboxBounds,
    private readonly options: {
      /** Refuse an enqueue whose handle has no matching registration row, checked
       * atomically inside the same D1 batch transaction as the insert. */
      requireRegistration?: boolean
    } = {},
  ) {}

  async enqueue(input: {
    handle: string
    message: A2AMessage
    enqueuedAt: number
    expiresAt: number
    sizeBytes: number
    registration?: { did: string; registeredAt: number }
  }): Promise<EnqueueResult> {
    const queueId = randomUUID()
    const requireReg = Boolean(this.options.requireRegistration)

    const regGuardSql = !requireReg
      ? `1 = 1`
      : input.registration
        ? `exists (select 1 from registrations where handle = ? and did = ? and registered_at = ?)`
        : `exists (select 1 from registrations where handle = ?)`

    const regGuardParams = !requireReg
      ? []
      : input.registration
        ? [input.handle, input.registration.did, input.registration.registeredAt]
        : [input.handle]

    const statements = [
      this.db.prepare(`delete from inbox where handle = ? and expires_at <= ?`).bind(input.handle, input.enqueuedAt),
      this.db.prepare(`select did, registered_at from registrations where handle = ?`).bind(input.handle),
      this.db
        .prepare(`select count(*) as n, coalesce(sum(size_bytes), 0) as bytes from inbox where handle = ? and expires_at > ?`)
        .bind(input.handle, input.enqueuedAt),
      this.db
        .prepare(
          `insert into inbox (handle, queue_id, message, enqueued_at, expires_at, size_bytes)
           select ?, ?, ?, ?, ?, ?
           where ${regGuardSql}
             and (select count(*) from inbox where handle = ? and expires_at > ?) < ?
             and (select coalesce(sum(size_bytes), 0) from inbox where handle = ? and expires_at > ?) + ? <= ?
           returning queue_id`,
        )
        .bind(
          input.handle,
          queueId,
          JSON.stringify(input.message),
          input.enqueuedAt,
          input.expiresAt,
          input.sizeBytes,
          ...regGuardParams,
          input.handle,
          input.enqueuedAt,
          this.bounds.maxMessages,
          input.handle,
          input.enqueuedAt,
          input.sizeBytes,
          this.bounds.maxBytes,
        ),
    ]

    const [, regRes, aggRes, insRes] = await this.db.batch(statements)
    if (insRes.results.length > 0) {
      return { ok: true, queueId }
    }

    if (requireReg) {
      const regRow = (regRes.results as unknown as D1RegRow[])[0]
      if (!regRow) return { ok: false, reason: "unknown_handle" }
      if (input.registration && (regRow.did !== input.registration.did || Number(regRow.registered_at) !== input.registration.registeredAt)) {
        return { ok: false, reason: "registration_changed" }
      }
    }

    const agg = (aggRes.results as unknown as D1AggRow[])[0]
    if (Number(agg.n) >= this.bounds.maxMessages) {
      return { ok: false, reason: "quota_count" }
    }
    return { ok: false, reason: "quota_bytes" }
  }

  async list(handle: string, now: number): Promise<QueuedMessage[]> {
    const [, rowsRes] = await this.db.batch<D1InboxRow>([
      this.db.prepare(`delete from inbox where handle = ? and expires_at <= ?`).bind(handle, now),
      this.db
        .prepare(`select queue_id, message, enqueued_at, expires_at, size_bytes from inbox where handle = ? and expires_at > ? order by seq asc`)
        .bind(handle, now),
    ])
    return rowsRes.results.map(rowToQueued)
  }

  async ack(handle: string, queueId: string): Promise<boolean> {
    const res = await this.db
      .prepare(`delete from inbox where handle = ? and queue_id = ? returning queue_id`)
      .bind(handle, queueId)
      .all<{ queue_id: string }>()
    return res.results.length > 0
  }

  async dropExpired(now: number): Promise<number> {
    const res = await this.db
      .prepare(`delete from inbox where expires_at <= ? returning queue_id`)
      .bind(now)
      .all<{ queue_id: string }>()
    return res.results.length
  }

  async purge(handle: string): Promise<number> {
    const res = await this.db
      .prepare(`delete from inbox where handle = ? returning queue_id`)
      .bind(handle)
      .all<{ queue_id: string }>()
    return res.results.length
  }

  async depth(handle: string, now: number): Promise<number> {
    const [, countRes] = await this.db.batch<{ n: number | string }>([
      this.db.prepare(`delete from inbox where handle = ? and expires_at <= ?`).bind(handle, now),
      this.db.prepare(`select count(*) as n from inbox where handle = ? and expires_at > ?`).bind(handle, now),
    ])
    return Number(countRes.results[0].n)
  }
}

function rowToQueued(row: D1InboxRow): QueuedMessage {
  return {
    queueId: row.queue_id,
    message: JSON.parse(row.message) as A2AMessage,
    enqueuedAt: Number(row.enqueued_at),
    expiresAt: Number(row.expires_at),
    sizeBytes: Number(row.size_bytes),
  }
}
