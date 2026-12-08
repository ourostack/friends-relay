import { describe, expect, it } from "vitest"

import { MemoryLogger } from "../logger"
import { SequenceTokenSource } from "../security/tokens"
import type { D1DatabaseLike } from "../store/d1/schema"
import { createWorkerHandler } from "../worker"
import type { RelayWorkerEnv } from "../worker"
import { createSqliteD1 } from "./d1-harness"

function makeEnv(db: D1DatabaseLike, extra: Partial<RelayWorkerEnv> = {}): RelayWorkerEnv {
  return {
    RELAY_DB: db,
    RELAY_PUBLIC_URL: "https://relay.ouro.bot",
    RELAY_DID: "did:web:relay.ouro.bot",
    RELAY_INVITE_POLICY: "closed",
    RELAY_ADMIN_CREDENTIAL: "admin-secret",
    RELAY_MAX_BODY_BYTES: "2048",
    ...extra,
  }
}

function makeSealedMessage(recipientDid: string, ct = "ciphertext-opaque") {
  return {
    messageId: "msg-1",
    role: "agent",
    parts: [
      {
        kind: "data",
        data: {
          v: 1,
          recipientDid,
          sealed: { v: 1, ePk: "epk", n: "nonce", ct },
        },
      },
    ],
  }
}

describe("Cloudflare Worker entrypoint", () => {
  it("runs the full invite → register → enqueue → pull → ack → deregister lifecycle on D1", async () => {
    const { db } = createSqliteD1()
    let now = 1_000_000
    const logger = new MemoryLogger()
    const worker = createWorkerHandler({
      clock: { now: () => now },
      tokens: new SequenceTokenSource("w"),
      logger,
    })
    const env = makeEnv(db)

    // Health and agent card
    const health = await worker.fetch(new Request("https://relay.ouro.bot/healthz"), env)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })

    const card = await worker.fetch(new Request("https://relay.ouro.bot/.well-known/agent-card.json"), env)
    expect(card.status).toBe(200)
    expect((await card.json() as { url: string }).url).toBe("https://relay.ouro.bot")

    // Unauth invite fails before body
    const unauth = await worker.fetch(new Request("https://relay.ouro.bot/admin/invites", { method: "POST" }), env)
    expect(unauth.status).toBe(401)

    // Mint invite
    const invRes = await worker.fetch(
      new Request("https://relay.ouro.bot/admin/invites", {
        method: "POST",
        headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
        body: JSON.stringify({ uses: 1 }),
      }),
      env,
    )
    expect(invRes.status).toBe(200)
    const { inviteToken } = (await invRes.json()) as { inviteToken: string }

    // Register handle
    const regRes = await worker.fetch(
      new Request("https://relay.ouro.bot/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          handle: "bob",
          did: "did:key:zBob",
          agentCard: { name: "Bob", url: "https://bob.invalid", version: "1.0.0", capabilities: {}, skills: [] },
          inviteToken,
        }),
      }),
      env,
    )
    expect(regRes.status).toBe(200)
    const grant = (await regRes.json()) as { inboxAuth: string; sendCredential: string }

    // Send sealed message
    const sendRes = await worker.fetch(
      new Request("https://relay.ouro.bot/a2a/bob", {
        method: "POST",
        headers: { authorization: `Bearer ${grant.sendCredential}`, "content-type": "application/json" },
        body: JSON.stringify(makeSealedMessage("did:key:zBob")),
      }),
      env,
    )
    expect(sendRes.status).toBe(202)
    const { taskId } = (await sendRes.json()) as { taskId: string }

    // Pull inbox
    const pullRes = await worker.fetch(
      new Request("https://relay.ouro.bot/inbox/bob", {
        headers: { authorization: `Bearer ${grant.inboxAuth}` },
      }),
      env,
    )
    expect(pullRes.status).toBe(200)
    const pulled = (await pullRes.json()) as { messages: Array<{ queueId: string }> }
    expect(pulled.messages.map((m) => m.queueId)).toEqual([taskId])

    // Ack
    const ackRes = await worker.fetch(
      new Request(`https://relay.ouro.bot/inbox/bob/ack/${taskId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${grant.inboxAuth}` },
      }),
      env,
    )
    expect(ackRes.status).toBe(200)
    expect(await ackRes.json()).toEqual({ acked: true })

    // Scheduled sweep expires old messages
    await worker.fetch(
      new Request("https://relay.ouro.bot/a2a/bob", {
        method: "POST",
        headers: { authorization: `Bearer ${grant.sendCredential}`, "content-type": "application/json" },
        body: JSON.stringify(makeSealedMessage("did:key:zBob", "will-expire")),
      }),
      env,
    )
    now += 8 * 24 * 60 * 60 * 1000
    expect(await worker.scheduled({}, env)).toBe(1)

    // Deregister
    const dereg = await worker.fetch(
      new Request("https://relay.ouro.bot/register/bob", {
        method: "DELETE",
        headers: { authorization: `Bearer ${grant.inboxAuth}` },
      }),
      env,
    )
    expect(dereg.status).toBe(200)
  })

  it("enforces Content-Length limit, streaming body limit, bad JSON, config reload, and 500 error isolation", async () => {
    const { db } = createSqliteD1()
    const logger = new MemoryLogger()
    const worker = createWorkerHandler({ logger })
    const env = makeEnv(db, { RELAY_INVITE_POLICY: "open", RELAY_ADMIN_CREDENTIAL: undefined, RELAY_MAX_BODY_BYTES: "64" })

    // Declared Content-Length over limit
    const bigHeader = await worker.fetch(
      new Request("https://relay.ouro.bot/register", {
        method: "POST",
        headers: { "content-length": "999999" },
        body: "{}",
      }),
      env,
    )
    expect(bigHeader.status).toBe(413)

    // Streamed body over limit without Content-Length
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(100)))
        controller.close()
      },
    })
    const bigStream = await worker.fetch(
      new Request("https://relay.ouro.bot/register", {
        method: "POST",
        body: stream,
        duplex: "half",
      } as RequestInit),
      env,
    )
    expect(bigStream.status).toBe(413)

    // Malformed JSON -> 400 bad_json
    const badJson = await worker.fetch(
      new Request("https://relay.ouro.bot/register", {
        method: "POST",
        body: "{not-json",
      }),
      env,
    )
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toEqual({ error: "bad_json" })

    // Config change rebuilds cached runtime cleanly
    const updatedEnv = makeEnv(db, { RELAY_PUBLIC_URL: "https://relay2.ouro.bot", RELAY_INVITE_POLICY: "open", RELAY_ADMIN_CREDENTIAL: undefined })
    const card2 = await worker.fetch(new Request("https://relay2.ouro.bot/.well-known/agent-card.json"), updatedEnv)
    expect((await card2.json() as { url: string }).url).toBe("https://relay2.ouro.bot")

    // Unexpected D1 failure returns 500 and logs static event name only
    const brokenDb: D1DatabaseLike = {
      prepare() {
        throw new Error("secret-db-details")
      },
      async batch() {
        throw new Error("secret-db-details")
      },
    }
    const errRes = await worker.fetch(new Request("https://relay.ouro.bot/healthz"), makeEnv(brokenDb))
    expect(errRes.status).toBe(500)
    expect(await errRes.json()).toEqual({ error: "internal_error" })
    expect(logger.entries.at(-1)).toEqual({ level: "error", event: "request_failed", fields: {} })
  })
})
