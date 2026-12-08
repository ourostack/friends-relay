import { describe, expect, it } from "vitest"

import { sha256Hex } from "../security/hash"
import { D1CredentialStore } from "../store/d1/credentials"
import { D1InboxStore } from "../store/d1/inbox"
import { D1InviteStore } from "../store/d1/invites"
import { D1HandleLifecycleStore } from "../store/d1/lifecycle"
import { D1RegistryStore } from "../store/d1/registry"
import { migrateD1 } from "../store/d1/schema"
import type { A2AMessage, PublicAgentCard, Registration } from "../types"
import { createSqliteD1 } from "./d1-harness"

function makeCard(name: string): PublicAgentCard {
  return {
    name,
    url: `https://example.invalid/${name}`,
    version: "1.0.0",
    capabilities: {},
    skills: [],
  }
}

function makeMessage(id: string): A2AMessage {
  return {
    role: "user",
    parts: [
      {
        kind: "data",
        data: {
          v: 1,
          recipientDid: "did:key:zRecip",
          sealed: { v: 1, ePk: "pk", n: "nonce", ct: `opaque-${id}` },
        },
      },
    ],
  }
}

describe("Cloudflare D1 storage adapters", () => {
  it("migrates idempotently and enforces content-blind inbox schema", async () => {
    const { db, raw } = createSqliteD1()
    await migrateD1(db)
    await migrateD1(db)

    const cols = raw.prepare(`pragma table_info(inbox)`).all() as Array<{ name: string }>
    expect(cols.map((c) => c.name)).not.toContain("recipient_did")
    expect(cols.map((c) => c.name)).toEqual(["seq", "handle", "queue_id", "message", "enqueued_at", "expires_at", "size_bytes"])
  })

  it("D1RegistryStore supports put, getByHandle, recency getByDid, re-registration, and remove", async () => {
    const { db } = createSqliteD1()
    await migrateD1(db)
    const store = new D1RegistryStore(db)

    expect(await store.getByHandle("missing")).toBeUndefined()
    expect(await store.getByDid("did:key:missing")).toBeUndefined()
    expect(await store.remove("missing")).toBe(false)

    const r1: Registration = { handle: "alice", did: "did:key:shared", agentCard: makeCard("alice"), keyAgreementPubKey: "k1", registeredAt: 100 }
    const r2: Registration = { handle: "bob", did: "did:key:shared", agentCard: makeCard("bob"), registeredAt: 200 }
    await store.put(r1)
    await store.put(r2)

    expect(await store.getByHandle("alice")).toEqual(r1)
    expect(await store.getByHandle("bob")).toEqual({ ...r2, keyAgreementPubKey: undefined })
    expect((await store.getByDid("did:key:shared"))?.handle).toBe("bob")

    expect(await store.remove("bob")).toBe(true)
    expect((await store.getByDid("did:key:shared"))?.handle).toBe("alice")
  })

  it("D1InviteStore hashes tokens at rest and decrements/deletes atomically", async () => {
    const { db, raw } = createSqliteD1()
    await migrateD1(db)
    const store = new D1InviteStore(db)

    expect(await store.getRemaining("missing")).toBeUndefined()
    expect(await store.decrementOrDelete("missing")).toBe(false)

    await store.setRemaining("secret-invite", 2)
    expect(await store.getRemaining("secret-invite")).toBe(2)

    const stored = raw.prepare(`select token, remaining from invites`).all() as Array<{ token: string; remaining: number }>
    expect(stored).toEqual([{ token: sha256Hex("secret-invite"), remaining: 2 }])

    expect(await store.decrementOrDelete("secret-invite")).toBe(true)
    expect(await store.getRemaining("secret-invite")).toBe(1)
    expect(await store.decrementOrDelete("secret-invite")).toBe(true)
    expect(await store.getRemaining("secret-invite")).toBeUndefined()
    expect(await store.decrementOrDelete("secret-invite")).toBe(false)
  })

  it("D1CredentialStore hashes secrets at rest, rotates, and deletes conditionally", async () => {
    const { db, raw } = createSqliteD1()
    await migrateD1(db)
    const store = new D1CredentialStore(db)

    expect(await store.getCurrent("alice")).toBeUndefined()
    expect(await store.handleForInboxAuth("nope")).toBeNull()
    expect(await store.handleForSendCredential("nope")).toBeNull()

    await store.setCurrent("alice", { inboxAuth: "in-1", sendCredential: "send-1" })
    const rawRow = raw.prepare(`select inbox_auth, send_credential from credentials where handle = 'alice'`).get() as {
      inbox_auth: string
      send_credential: string
    }
    expect(rawRow.inbox_auth).toBe(sha256Hex("in-1"))
    expect(rawRow.send_credential).toBe(sha256Hex("send-1"))

    expect(await store.handleForInboxAuth("in-1")).toBe("alice")
    expect(await store.handleForSendCredential("send-1")).toBe("alice")

    const current = await store.getCurrent("alice")
    expect(current).toEqual({ inboxAuth: sha256Hex("in-1"), sendCredential: sha256Hex("send-1") })

    await store.setCurrent("alice", { inboxAuth: "in-2", sendCredential: "send-2" })
    expect(await store.handleForInboxAuth("in-1")).toBeNull()
    expect(await store.handleForInboxAuth("in-2")).toBe("alice")

    // Deleting the stale digest pair must not revoke the current pair.
    await store.deleteFor("alice", current!)
    expect(await store.handleForInboxAuth("in-2")).toBe("alice")

    const current2 = await store.getCurrent("alice")
    await store.deleteFor("alice", current2!)
    expect(await store.getCurrent("alice")).toBeUndefined()
  })

  it("D1InboxStore enforces FIFO order, quotas, TTL, ack, purge, dropExpired, and registration guard", async () => {
    const { db } = createSqliteD1()
    await migrateD1(db)
    const regStore = new D1RegistryStore(db)
    const inbox = new D1InboxStore(db, { maxMessages: 2, maxBytes: 100 }, { requireRegistration: true })

    // Unknown handle refused when requireRegistration is on
    expect(
      await inbox.enqueue({ handle: "alice", message: makeMessage("0"), enqueuedAt: 10, expiresAt: 100, sizeBytes: 10 }),
    ).toEqual({ ok: false, reason: "unknown_handle" })

    await regStore.put({ handle: "alice", did: "did:key:alice", agentCard: makeCard("alice"), registeredAt: 5 })

    // Registration mismatch refused (both DID mismatch and registeredAt mismatch)
    expect(
      await inbox.enqueue({
        handle: "alice",
        message: makeMessage("mismatch-did"),
        enqueuedAt: 10,
        expiresAt: 100,
        sizeBytes: 10,
        registration: { did: "did:key:other", registeredAt: 5 },
      }),
    ).toEqual({ ok: false, reason: "registration_changed" })
    expect(
      await inbox.enqueue({
        handle: "alice",
        message: makeMessage("mismatch-ts"),
        enqueuedAt: 10,
        expiresAt: 100,
        sizeBytes: 10,
        registration: { did: "did:key:alice", registeredAt: 999 },
      }),
    ).toEqual({ ok: false, reason: "registration_changed" })

    // Matching registration + bare registration guard both succeed
    const r1 = await inbox.enqueue({
      handle: "alice",
      message: makeMessage("1"),
      enqueuedAt: 10,
      expiresAt: 100,
      sizeBytes: 60,
      registration: { did: "did:key:alice", registeredAt: 5 },
    })
    expect(r1.ok).toBe(true)

    // Byte quota exceeded
    expect(
      await inbox.enqueue({
        handle: "alice",
        message: makeMessage("big"),
        enqueuedAt: 11,
        expiresAt: 100,
        sizeBytes: 50,
      }),
    ).toEqual({ ok: false, reason: "quota_bytes" })

    const r2 = await inbox.enqueue({
      handle: "alice",
      message: makeMessage("2"),
      enqueuedAt: 12,
      expiresAt: 50,
      sizeBytes: 30,
    })
    expect(r2.ok).toBe(true)

    // Count quota exceeded
    expect(
      await inbox.enqueue({
        handle: "alice",
        message: makeMessage("3"),
        enqueuedAt: 13,
        expiresAt: 100,
        sizeBytes: 1,
      }),
    ).toEqual({ ok: false, reason: "quota_count" })

    expect(await inbox.depth("alice", 15)).toBe(2)
    const listed = await inbox.list("alice", 15)
    expect(listed.map((m) => m.sizeBytes)).toEqual([60, 30])

    // Ack works and is idempotent
    expect(await inbox.ack("alice", listed[0].queueId)).toBe(true)
    expect(await inbox.ack("alice", listed[0].queueId)).toBe(false)

    // Drop expired sweeps expired messages
    expect(await inbox.dropExpired(60)).toBe(1)
    expect(await inbox.depth("alice", 60)).toBe(0)

    // Without requireRegistration, bare enqueue, quota refusal, and purge work
    const bare = new D1InboxStore(db, { maxMessages: 1, maxBytes: 1000 })
    const r3 = await bare.enqueue({ handle: "orphan", message: makeMessage("o"), enqueuedAt: 1, expiresAt: 1000, sizeBytes: 10 })
    expect(r3.ok).toBe(true)
    expect(await bare.enqueue({ handle: "orphan", message: makeMessage("o2"), enqueuedAt: 2, expiresAt: 1000, sizeBytes: 10 })).toEqual({
      ok: false,
      reason: "quota_count",
    })
    expect(await bare.purge("orphan")).toBe(1)
    expect(await bare.purge("orphan")).toBe(0)
  })

  it("D1HandleLifecycleStore atomically registers (clearing stale inbox only on create) and deregisters", async () => {
    const { db } = createSqliteD1()
    await migrateD1(db)
    const inbox = new D1InboxStore(db, { maxMessages: 5, maxBytes: 1000 })
    const creds = new D1CredentialStore(db)
    const lifecycle = new D1HandleLifecycleStore(db)

    // Leftover orphan mail before first registration gets cleared on brand-new register
    await inbox.enqueue({ handle: "alice", message: makeMessage("stale"), enqueuedAt: 1, expiresAt: 9999, sizeBytes: 10 })
    expect(await lifecycle.register({ handle: "alice", did: "did:key:a", agentCard: makeCard("alice"), registeredAt: 10 })).toBe(true)
    expect(await inbox.depth("alice", 10)).toBe(0)

    // Re-registering preserves existing live mail
    await inbox.enqueue({ handle: "alice", message: makeMessage("live"), enqueuedAt: 11, expiresAt: 9999, sizeBytes: 10 })
    await creds.setCurrent("alice", { inboxAuth: "in", sendCredential: "send" })
    expect(await lifecycle.register({ handle: "alice", did: "did:key:a", agentCard: makeCard("alice"), registeredAt: 20 })).toBe(false)
    expect(await inbox.depth("alice", 20)).toBe(1)

    // Deregister atomically clears credentials, registration, and inbox
    expect(await lifecycle.deregister("alice")).toBe(true)
    expect(await lifecycle.deregister("alice")).toBe(false)
    expect(await inbox.depth("alice", 20)).toBe(0)
    expect(await creds.getCurrent("alice")).toBeUndefined()
  })
})
