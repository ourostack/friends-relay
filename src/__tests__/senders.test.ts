// senders.test — an agent whose handle is its own DID: it chooses its inbox auth, names
// its senders by digest, and nobody else can take the handle over. Over every backend.
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { ManualClock } from "../clock"
import type { RelayConfig } from "../config"
import { MemoryLogger } from "../logger"
import { Relay } from "../relay"
import type { RelayDeps } from "../relay"
import { sha256Hex } from "../security/hash"
import { SequenceTokenSource } from "../security/tokens"
import { authorizeBeforeBody, bodyLimitFor, handle, SMALL_BODY_BYTES } from "../server/http"
import { D1CredentialStore } from "../store/d1/credentials"
import { D1InboxStore } from "../store/d1/inbox"
import { D1InviteStore } from "../store/d1/invites"
import { D1HandleLifecycleStore } from "../store/d1/lifecycle"
import { D1RegistryStore } from "../store/d1/registry"
import { D1_SENDERS_DDL, migrateD1 } from "../store/d1/schema"
import { MemoryCredentialStore, MemoryInboxStore, MemoryInviteStore, MemoryRegistryStore, SequentialHandleLifecycle } from "../store/memory"
import { PgCredentialStore } from "../store/postgres/credentials"
import { PgInboxStore } from "../store/postgres/inbox"
import { PgInviteStore } from "../store/postgres/invites"
import { PgHandleLifecycleStore } from "../store/postgres/lifecycle"
import { PgRegistryStore } from "../store/postgres/registry"
import { createSqliteD1 } from "./d1-harness"
import { migratedPgMem } from "./pg-harness"

const DID = "did:key:zOwner"
const PATH = encodeURIComponent(DID)
const OWN = "own-inbox-auth-worked-out-from-the-key"
const BOUNDS = { maxMessages: 10, maxBytes: 1_000_000 }
const config = {
  publicUrl: "https://relay.test",
  did: "did:web:relay.test",
  version: "1",
  protocolVersion: "0.3.0",
  invitePolicy: "closed",
  adminCredential: "admin",
  inboxBounds: BOUNDS,
  messageTtlMs: 1000,
  sendRateLimit: { capacity: 100, refillPerSec: 1 },
  maxBodyBytes: 1024 * 1024,
} as RelayConfig

type Stores = Pick<RelayDeps, "inbox" | "registry" | "invites" | "credentials" | "lifecycle">

const backends: Record<string, () => Promise<Stores>> = {
  async memory() {
    const registry = new MemoryRegistryStore()
    const credentials = new MemoryCredentialStore()
    const inbox = new MemoryInboxStore(BOUNDS, registry)
    return { registry, credentials, inbox, invites: new MemoryInviteStore(), lifecycle: new SequentialHandleLifecycle(registry, credentials, inbox) }
  },
  async d1() {
    const { db } = createSqliteD1()
    await migrateD1(db)
    return {
      registry: new D1RegistryStore(db),
      credentials: new D1CredentialStore(db),
      inbox: new D1InboxStore(db, BOUNDS, { requireRegistration: true }),
      invites: new D1InviteStore(db),
      lifecycle: new D1HandleLifecycleStore(db),
    }
  },
  async postgres() {
    const { pool } = await migratedPgMem()
    return {
      registry: new PgRegistryStore(pool),
      credentials: new PgCredentialStore(pool),
      inbox: new PgInboxStore(pool, BOUNDS, { requireRegistration: true }),
      invites: new PgInviteStore(pool),
      lifecycle: new PgHandleLifecycleStore(pool),
    }
  },
}

describe.each(Object.entries(backends))("a handle that is its owner's DID (%s)", (_name, stores) => {
  async function setup() {
    const relay = new Relay({ config, ...(await stores()), tokens: new SequenceTokenSource("t"), clock: new ManualClock(0), logger: new MemoryLogger() })
    const call = (method: string, path: string, bearer?: string, body?: unknown) => handle(config, relay, { method, path, headers: {}, bearer, body })
    const register = async (over: Record<string, unknown> = {}) =>
      call("POST", "/register", undefined, { handle: DID, did: DID, agentCard: { name: "o" }, inviteToken: await relay.issueInvite(), inboxAuth: OWN, ...over })
    const senders = (list: unknown, bearer: string | undefined = OWN) => call("PUT", `/inbox/${PATH}/senders`, bearer, { senders: list })
    const send = (credential: string) =>
      call("POST", `/a2a/${PATH}`, credential, { messageId: "m", role: "agent", parts: [{ kind: "data", data: { v: 1, sealed: { v: 1, ePk: "e", n: "n", ct: "c" }, recipientDid: DID } }] })
    return { relay, call, register, senders, send }
  }

  it("takes messages from exactly the senders its owner named, and drops them on deregistration", async () => {
    const { call, register, senders, send } = await setup()
    expect((await register()).status).toBe(200)
    expect((await send("from-a")).status).toBe(403)

    expect((await senders([sha256Hex("from-a"), sha256Hex("from-b"), sha256Hex("from-a")])).status).toBe(200)
    expect((await send("from-a")).status).toBe(202)
    expect((await send("from-b")).status).toBe(202)
    expect((await senders([sha256Hex("from-b"), sha256Hex("from-c")])).status).toBe(200)
    expect((await send("from-a")).status).toBe(403)
    expect((await send("from-c")).status).toBe(202)
    // The digest the relay keeps is not itself a credential.
    expect((await send(sha256Hex("from-b"))).status).toBe(403)

    const mail = await call("GET", `/inbox/${PATH}`, OWN)
    expect((mail.body as { messages: unknown[] }).messages).toHaveLength(3)

    expect((await call("DELETE", `/register/${PATH}`, OWN)).status).toBe(200)
    expect((await register()).status).toBe(200)
    expect((await send("from-b")).status).toBe(403)
  })

  it("can be registered again by its owner without an invite, and by nobody else with one", async () => {
    const { register, senders, send } = await setup()
    expect((await register()).status).toBe(200)
    await senders([sha256Hex("from-a")])
    const other = "another-agents-inbox-auth-0123456789"
    expect(await register({ inboxAuth: other })).toEqual({ status: 409, body: { error: "handle_taken" } })
    expect((await register({ inviteToken: undefined })).status).toBe(200)
    expect((await send("from-a")).status).toBe(202)
  })

  it("must be the registrant's own DID with an inbox auth worth the name", async () => {
    const { register } = await setup()
    for (const over of [{ did: "did:key:zSomeoneElse" }, { inboxAuth: undefined }, { inboxAuth: "short" }, { handle: "plain" }]) {
      expect((await register(over)).status, JSON.stringify(over)).toBe(400)
    }
    expect((await register({ inviteToken: "made-up" })).status).toBe(403)
  })

  it("lets only its owner name senders, and only as digests", async () => {
    const { register, senders, call } = await setup()
    await register()
    expect((await senders([], "wrong")).status).toBe(401)
    expect((await call("PUT", `/inbox/${PATH}/senders`)).status).toBe(401)
    for (const list of [undefined, "x", ["plain-credential"], [1]]) expect((await senders(list)).status).toBe(400)
    expect((await call("PUT", `/inbox/${PATH}/senders`, OWN)).status).toBe(400)
    expect((await senders([])).status).toBe(200)
  })

  it("is checked before the body is read, and the list has the small body cap", async () => {
    const { relay, register } = await setup()
    await register()
    const head = { method: "PUT", path: `/inbox/${PATH}/senders`, headers: {} }
    expect((await authorizeBeforeBody(config, relay, head))?.status).toBe(401)
    expect(await authorizeBeforeBody(config, relay, { ...head, bearer: OWN })).toBeUndefined()
    expect(bodyLimitFor(head, config.maxBodyBytes)).toBe(SMALL_BODY_BYTES)
    expect(bodyLimitFor({ ...head, path: "/inbox/x" }, config.maxBodyBytes)).toBe(0)
  })
})

it("the D1 migration file makes the table the store uses", () => {
  const squash = (sql: string) => sql.replace(/\s+/g, " ")
  expect(squash(readFileSync("migrations/0002_senders.sql", "utf8"))).toContain(squash(D1_SENDERS_DDL))
})
