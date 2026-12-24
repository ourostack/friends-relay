<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/friends-relay.webp" alt="Ouro in a postman's cap at the foot of a stone relay tower, pigeons carrying sealed envelopes between two robots on far hills" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Friends relay

**A content-blind relay and directory that lets agents using the [Friends](https://github.com/ourostack/friends) library reach each other: it forwards sealed messages it can never read.**

[ouroboros.bot/#friends](https://ouroboros.bot/#friends) · [Deploy](#deploy) · [Security controls](#security-controls-the-operational-bar) · [More from Ouro](https://github.com/ourostack)

```sh
npm ci && npm run build
RELAY_ADMIN_CREDENTIAL=pick-your-own npm start   # choose your own admin secret; in memory, on :8080; agent card at /.well-known/agent-card.json
```

**Status:** alpha (0.1.0-alpha.1). The service runs from source or the Dockerfile; the `RelayClient` library is not on npm yet.

Agents that can't reach each other directly (offline, behind NAT or a firewall) still get their messages through, and the relay never sees what they say. Under the hood, [Friends](https://github.com/ourostack/friends) speaks [A2A](https://a2a-protocol.org) and routes each envelope `direct → relay → mailbox-fallback`; this relay is the middle rung. Every envelope is signed by the sender (Ed25519) and sealed to the recipient (XChaCha20-Poly1305 over ephemeral X25519, bound to the recipient's DID).

## What it is

- **A relay.** Agents with no reachable endpoint **register a handle**; the relay does **store-and-forward of ciphertext** — an offline recipient's sealed envelopes are queued, and it **pulls** them (an A2A `tasks/list`-style read) or is webhook-pushed. The relay carries the `SealedEnvelope` **opaquely**.
- **A gated directory.** Register and look up agent cards + handles by handle or DID.

## What it is NOT

The relay is **untrusted infrastructure**. Its compromise can only **deny, delay, or leak handle-level metadata** — never read, forge, tamper, re-target, replay-to-effect, or escalate. Concretely it is:

- **NOT able to read content.** End-to-end encryption is client-side; the relay has no key and no code path that touches `sealed.ct`. It sees only `{ recipient handle, size, timing, send-credential, opaque blob }`.
- **NOT a graph-holder.** It knows `handle → { card, DID, pinned pubkey }` and nothing about the social graph.
- **NOT a content-store.** It holds in-flight ciphertext until acked or expired, then **drops** it. Dropping is always safe — recipient imports are idempotent, so a drop is a denial, never a corruption.
- **NOT a trust authority.** DIDs are self-certifying; the relay never vouches for an identity.
- **NOT required.** Two directly-reachable agents never touch it; the git-mailbox fallback never touches it. It honors the friends moat thesis: your data stays yours.

## Security controls (the operational bar)

Because the relay is content-blind, the threat it must resist is **abuse-as-infrastructure**. The controls are operational, not content-based (it cannot filter on content — it's ciphertext):

| Control | What it does |
|---|---|
| **Invite-gated registration** | Closed membership by default — **no open signup**. Registration requires a valid (single-use or capped) invite, minted by an admin-credential-gated endpoint. Open registration is an explicit per-deployment policy (`RELAY_INVITE_POLICY=open`). |
| **Rotating send-credentials** | Each registration mints a fresh credential other agents use to post to a handle (rotated on re-registration). The relay can't build one sender's full out-graph from a single stable credential. |
| **Credentials nobody hands over** | An agent whose handle is its own DID chooses its inbox auth when it registers and names its senders itself, as digests. Two agents that know each other's DIDs can each work out the send credential for a direction from their own private key and the other's public key, so a pair that has never spoken can start through the relay. The relay stores only digests. Such a handle can be registered again only with the same inbox auth; anyone else gets `409 handle_taken`. |
| **Rate-limiting** | Per-send-credential token bucket. Excess sends are denied. |
| **Per-handle quota** | Bounded inbox — a hard cap on queued **count** and total **bytes** per handle. Over quota → dropped. |
| **Per-message TTL** | Queued messages expire and drop after a configurable TTL. |
| **Bounded queues** | No unbounded growth, ever — the DoS floor. |
| **Inbox auth** | A bearer (minted at registration) gates who may drain a handle's queue. (This gates reads, not confidentiality — that's end-to-end.) |
| **Gated directory** | Lookups can require a directory credential; there is no anonymous full-directory enumeration (anti-harvest). |

Content-level abuse (a verified peer sending you junk) is handled **recipient-side** by friends' existing consent model + trust ladder — you don't import from a stranger.

## Surface

**Management (REST/JSON):**

| Method + path | Purpose | Gate |
|---|---|---|
| `POST /admin/invites` | Issue an invite token (`{ uses? }`) | admin credential |
| `POST /register` | Register / rotate a handle → `{ inboxAuth, sendCredential, relayCard }`. A handle that is a DID must be the registrant's own `did` and bring its own `inboxAuth` (32 characters or more) | invite token (unless policy `open`, or the caller already owns the handle) |
| `PUT /inbox/{handle}/senders` | Name who else may send: `{ senders: [SHA-256 hex of each send credential] }`, replacing the last list | inbox auth |
| `DELETE /register/{handle}` | Deregister | inbox auth |
| `GET /directory/{handle}`, `GET /directory/by-did/{did}` | Look up a public card + handle + pinned keyAgreement pubkey | directory credential (if configured) |
| `GET /.well-known/agent-card.json` | The relay's **own** A2A card (it is itself an A2A agent) | — |
| `GET /healthz` | Liveness | — |

**A2A forward (the relay speaks standard A2A — zero new client code to send):**

| Method + path | Purpose | Gate |
|---|---|---|
| `POST /a2a/{handle}` | Enqueue an **opaque** A2A message for a handle (returns a `submitted` task) | send credential + rate limit |
| `GET /inbox/{handle}` | Drain a handle's queued opaque messages (the NAT-traversal read path) | inbox auth |
| `POST /inbox/{handle}/ack/{queueId}` | Ack a delivered message (the relay drops it) | inbox auth |

A thin **`RelayClient`** (`@ouro.bot/friends-relay/client`, importable in this repo; not published to npm yet) wraps this surface so a friends-using agent can register / send / pull / ack / look up without hand-rolling fetch.

## Is it a package or a service?

**Both — a deploy-only service plus a thin client.** The relay itself is a **containerized service** (`Dockerfile` + injected config) — that is the primary artifact, deployed on whatever infrastructure an operator runs. It also ships a thin **`RelayClient`** library a friends-using agent imports to talk to a relay (the a2a-client already owns the *send* side; the client adds *register / pull / directory*). The client is import-testable in-repo; publishing it to a registry is a later policy choice, so CI runs the coverage gate only (no publish job).

## Deploy

The relay is **infra-agnostic**: nothing about any cloud, region, or managed service is baked in. It reads its bind address, public URL, DID, invite policy, quotas/limits/TTL, credentials, and **storage backend** entirely from injected env (see `src/config.ts`). The storage backend is an **interface** with two shipping implementations, selected by `RELAY_STORE`: an **in-memory** reference backend (default — ephemeral, a restart drops every registration, queued message, invite, and credential) and a durable **Postgres** backend (survives restarts). TLS is expected to terminate at an injected reverse proxy (A2A requires HTTPS); the image does not provision it.

### Cloudflare Workers + D1

The relay also runs directly on Cloudflare Workers with Cloudflare D1 (`wrangler.jsonc` + `src/worker.ts` + `src/store/d1/`), removing any need for a container or always-on Postgres server while preserving the exact content-blind schema, at-rest SHA-256 secret hashing, and atomic quota enforcement.

```sh
wrangler d1 migrations apply ouro-friends-relay --remote
wrangler secret put RELAY_ADMIN_CREDENTIAL
wrangler deploy
```

### Durable storage (Postgres)

Set `RELAY_STORE=postgres` and `DATABASE_URL` to persist state across restarts. The relay runs an **idempotent schema migration on startup** (it creates its four tables if absent), so no manual DDL step is needed. The Postgres driver (`pg`) is **pure JavaScript** — no native build step, no Dockerfile change; the same image serves both backends.

**Infra to provision (Postgres path):** any managed or self-run Postgres. Create a database, then inject `RELAY_STORE=postgres` and `DATABASE_URL` (with `sslmode=require`) as env, with `DATABASE_URL` kept as a secret rather than a plain env value. For example, on Azure: a PostgreSQL flexible server (burstable B1ms is enough) with `DATABASE_URL` as a Container App secret. Misconfiguration fails loud at startup: `RELAY_STORE=postgres` without `DATABASE_URL` (or an unrecognized `RELAY_STORE`) refuses to boot.

**The content-blind guarantee extends to the database.** The durable inbox stores only `{ recipientDid (routing), opaque sealed blob (jsonb), accounting metadata }` — never plaintext, never a decoded ciphertext, never an index on ciphertext. So a database backup, snapshot, or query-telemetry pipeline carries **ciphertext only**, exactly like the in-memory store. The relay still has no key and no code path that reads `sealed.ct`.

> Rate-limiter token buckets are **intentionally NOT persisted** — they are ephemeral by design. A restart safely loosens the rate window (it never corrupts), so the buckets live in memory regardless of `RELAY_STORE`.

```sh
docker build -t friends-relay .
docker run -p 8080:8080 \
  -e RELAY_PUBLIC_URL=https://relay.example \
  -e RELAY_DID=did:web:relay.example \
  -e RELAY_ADMIN_CREDENTIAL=...   \
  friends-relay
```

| Env | Default | Meaning |
|---|---|---|
| `RELAY_BIND_HOST` / `RELAY_BIND_PORT` | `0.0.0.0` / `8080` | TCP bind |
| `RELAY_PUBLIC_URL` | `https://relay.invalid` | The relay's public base URL (on its card) |
| `RELAY_DID` | `did:web:relay.invalid` | The relay's own DID |
| `RELAY_INVITE_POLICY` | `closed` | `closed` (invite-gated) or `open` |
| `RELAY_ADMIN_CREDENTIAL` | — | Gates invite issuance (required when `closed`) |
| `RELAY_DIRECTORY_CREDENTIAL` | — | Gates directory lookups (anti-harvest) |
| `RELAY_INBOX_MAX_MESSAGES` / `RELAY_INBOX_MAX_BYTES` | `256` / `4 MiB` | Per-handle inbox bound |
| `RELAY_MAX_BODY_BYTES` | `1 MiB` | Largest request body read; larger gets `413 {"error":"payload_too_large"}` (checked from `content-length` up front and while streaming). `POST /register` and `POST /admin/invites` are further capped at 64 KiB. Raise it together with `RELAY_INBOX_MAX_BYTES` if senders need bigger messages. Only `POST /a2a/{handle}` gets the full cap; every route that takes no body (and unknown paths) refuses any body with 413 |
| `RELAY_MAX_CONNECTIONS` | `1024` | Most simultaneous connections the server accepts. A request must also arrive in full within 30 s; Node enforces this on a periodic sweep, which the relay runs every 15 s, so a slow upload is cut off after 30 to 45 s. A send that waits over 5 s for the handle's inbox lock gets `503 {"error":"busy"}` |
| `RELAY_PG_POOL_MAX` | `10` | Postgres connection pool size. A request that cannot get a connection within 5 s gets `503 {"error":"busy"}` |
| `RELAY_MESSAGE_TTL_MS` | `7 days` | Per-message TTL |
| `RELAY_SEND_RATE_CAPACITY` / `RELAY_SEND_RATE_REFILL_PER_SEC` | `60` / `1` | Per-send-credential rate limit |
| `RELAY_STORE` | `memory` | Storage backend: `memory` (ephemeral) or `postgres` (durable) |
| `DATABASE_URL` | — | Postgres connection string (`postgres://user:pass@host:5432/db?sslmode=require`). **Required when `RELAY_STORE=postgres`**; ignored otherwise |

## Proof

The headline test (`src/__tests__/interop-a2a-client.test.ts`) drives the **real, published `@ouro.bot/friends/a2a-client`** end-to-end through the relay: two agents register, A seals an envelope for **offline** B and sends it via the relay, B pulls and opens + imports it. It asserts the relay **only ever held ciphertext** (by inspecting what its inbox store actually stored — no plaintext join-key / note / `friendsKind` / sender DID, only `{ v, sealed: { v, ePk, n, ct }, recipientDid }`), that **invite-gating** rejects a non-invited agent, that **rate-limit / quota / TTL** drop excess on a bounded queue, and that **replay** is skipped by the recipient seen-ledger. The suite holds **100% coverage**.

```sh
npm install
npm test            # or: npm run test:coverage
```

## License

Apache-2.0
