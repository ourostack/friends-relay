// relay — the content-blind, abuse-resistant CORE. It ties registration (invite-
// gated), enqueue (send-credential + rate-limit + per-handle quota + TTL + bounded
// queue), pull (inbox-auth), ack, and the gated directory together. It depends only
// on the storage INTERFACES (swappable backend) + the security primitives.
//
// THE DEFINING SECURITY PROPERTY: the relay NEVER decrypts. There is no key and no
// code path here that reads `sealed.ct`. It sees { recipient handle (=recipientDid),
// size, timing, send-credential, opaque blob } — and routes. Its compromise can
// only deny / delay / leak handle-level metadata; it can never read, forge, tamper,
// re-target, replay-to-effect, or escalate (those are all defeated client-side by
// the a2a-client's sign-then-seal overlay, which the relay does not — cannot —
// weaken).
import { buildRelayAgentCard } from "./agent-card"
import type { Clock } from "./clock"
import type { RelayConfig } from "./config"
import type { Logger } from "./logger"
import { messageSizeBytes, validateOpaqueMessage } from "./message"
import { CredentialManager } from "./security/credentials"
import { InviteManager } from "./security/invites"
import { RateLimiter } from "./security/rate-limit"
import type { TokenSource } from "./security/tokens"
import type { CredentialStore, HandleLifecycleStore, InboxStore, InviteStore, RegistryStore } from "./store/interfaces"
import type {
  A2AMessage,
  PublicAgentCard,
  QueuedMessage,
  RegistrationGrant,
  RelayAgentCard,
} from "./types"

/** Everything the relay core needs injected. Backends + security primitives +
 * clock + logger are all swappable; nothing is hardcoded. */
export interface RelayDeps {
  config: RelayConfig
  inbox: InboxStore
  registry: RegistryStore
  /** Durable store of invite tokens (the InviteManager's persistence). */
  invites: InviteStore
  /** Durable store of credential bindings (the CredentialManager's persistence). */
  credentials: CredentialStore
  /** Atomic register / deregister: a sequential composition of the three stores for
   * the in-memory backend, a transactional one for Postgres. */
  lifecycle: HandleLifecycleStore
  tokens: TokenSource
  clock: Clock
  logger: Logger
}

/** Reasons a registration can be refused. */
export type RegisterError = "invite_required" | "invite_invalid" | "bad_request" | "handle_taken"

/** The least characters in an inbox auth its owner chose: 128 bits, hex or base64url. */
const MIN_OWN_INBOX_AUTH_CHARS = 32
/** A SHA-256 digest in hex, as `setSenders` takes them. */
const HASH = /^[0-9a-f]{64}$/

/** Reasons an enqueue (send to a handle) can be refused. Each is a DENIAL — never a
 * corruption (recipient imports are idempotent). */
export type EnqueueError =
  | "unknown_handle"
  | "bad_send_credential"
  | "rate_limited"
  | "quota_count"
  | "quota_bytes"
  | "busy"
  | "malformed_message"
  | "recipient_mismatch"

/** Reasons an inbox read/ack can be refused. */
export type InboxError = "bad_inbox_auth"

export interface RegisterInput {
  handle: string
  did: string
  agentCard: PublicAgentCard
  keyAgreementPubKey?: string
  /** Required unless the deployment policy is `open`, or the caller owns the handle already. */
  inviteToken?: string
  /** An inbox auth the registrant worked out itself, so it has none to keep. For a handle
   * that is the registrant's DID, and required there. */
  inboxAuth?: string
}

export interface EnqueueInput {
  /** The recipient handle being posted to (routing target). */
  handle: string
  /** The send credential the sender presents (rate-limit subject; bound to handle). */
  sendCredential: string
  /** The opaque A2A message. The relay validates its SHAPE and never reads content. */
  message: unknown
  /** Set by the HTTP layer when `checkSendAccess` already charged the send rate limit
   * for this request (before the body was read), so it is not charged twice. */
  rateLimitChecked?: boolean
}

/** The content-blind, abuse-resistant relay. */
export class Relay {
  private readonly invites: InviteManager
  private readonly credentials: CredentialManager
  private readonly sendLimiter: RateLimiter
  private readonly lifecycle: HandleLifecycleStore

  constructor(private readonly deps: RelayDeps) {
    this.invites = new InviteManager(deps.tokens, deps.invites)
    this.credentials = new CredentialManager(deps.tokens, deps.credentials)
    this.lifecycle = deps.lifecycle
    this.sendLimiter = new RateLimiter(deps.config.sendRateLimit, deps.clock)
  }

  /** The relay's own A2A agent card (it is itself an A2A agent, so a client can
   * verify it reached the expected relay). */
  agentCard(): RelayAgentCard {
    return buildRelayAgentCard({
      url: this.deps.config.publicUrl,
      did: this.deps.config.did,
      version: this.deps.config.version,
      protocolVersion: this.deps.config.protocolVersion,
    })
  }

  // ── invite issuance (admin-gated at the HTTP layer) ──────────────────────────

  /** Issue an invite (the HTTP layer gates this behind the admin credential).
   * `uses` defaults to single-use. */
  async issueInvite(uses = 1): Promise<string> {
    return this.invites.issue(uses)
  }

  // ── registration (invite-gated; rotates credentials) ─────────────────────────

  /** Register (or re-register → ROTATE) a handle. Invite-gated unless policy=open.
   * Returns the credential grant (inboxAuth + rotating sendCredential). */
  async register(input: RegisterInput): Promise<{ ok: true; grant: RegistrationGrant; relayCard: RelayAgentCard } | { ok: false; error: RegisterError }> {
    if (
      typeof input.handle !== "string" ||
      input.handle.length === 0 ||
      typeof input.did !== "string" ||
      input.did.length === 0 ||
      !input.agentCard ||
      typeof input.agentCard !== "object"
    ) {
      return { ok: false, error: "bad_request" }
    }

    // A handle that is a DID is where that DID's peers send without being told, so it
    // belongs to whoever holds its inbox auth: nobody else can take it over.
    const ownHandle = input.handle.startsWith("did:")
    if (
      ownHandle
        ? input.did !== input.handle || !input.inboxAuth || input.inboxAuth.length < MIN_OWN_INBOX_AUTH_CHARS
        : input.inboxAuth !== undefined
    ) {
      return { ok: false, error: "bad_request" }
    }
    const owned = ownHandle && (await this.ownsInbox(input.handle, input.inboxAuth!))
    if (ownHandle && !owned && (await this.deps.registry.getByHandle(input.handle))) {
      this.deps.logger.log("warn", "register_rejected", { handle: input.handle, reason: "handle_taken" })
      return { ok: false, error: "handle_taken" }
    }

    if (this.deps.config.invitePolicy === "closed" && !owned) {
      if (!input.inviteToken) {
        this.deps.logger.log("warn", "register_rejected", { handle: input.handle, reason: "invite_required" })
        return { ok: false, error: "invite_required" }
      }
      if (!(await this.invites.consume(input.inviteToken))) {
        this.deps.logger.log("warn", "register_rejected", { handle: input.handle, reason: "invite_invalid" })
        return { ok: false, error: "invite_invalid" }
      }
    }

    await this.lifecycle.register({
      handle: input.handle,
      did: input.did,
      agentCard: input.agentCard,
      keyAgreementPubKey: input.keyAgreementPubKey,
      registeredAt: this.deps.clock.now(),
    })
    const { inboxAuth, sendCredential } = await this.credentials.rotate(input.handle, input.inboxAuth)
    this.deps.logger.log("info", "registered", { handle: input.handle, decision: "registered" })
    return {
      ok: true,
      grant: { handle: input.handle, inboxAuth, sendCredential },
      relayCard: this.agentCard(),
    }
  }

  /** Whether `inboxAuth` is the bearer that may drain (and therefore administer)
   * `handle`. The HTTP layer uses this to gate deregistration. */
  async ownsInbox(handle: string, inboxAuth: string): Promise<boolean> {
    return (await this.credentials.handleForInboxAuth(inboxAuth)) === handle
  }

  /** Replace the senders `handle`'s owner named (auth'd by its inboxAuth at the HTTP layer).
   * `hashes` are digests of the credentials those senders will present, which the owner
   * and each sender work out from their own keys, so none is ever handed over. Returns
   * whether the list was well-formed. */
  async setSenders(handle: string, hashes: unknown): Promise<boolean> {
    if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === "string" && HASH.test(h))) return false
    await this.credentials.setSenders(handle, hashes)
    this.deps.logger.log("info", "senders_set", { handle, count: hashes.length, decision: "set" })
    return true
  }

  /** Deregister a handle (auth'd by its inboxAuth at the HTTP layer). Revokes its
   * credentials, purges its queued messages and removes the registration. Returns whether it existed. */
  async deregister(handle: string): Promise<boolean> {
    // One atomic operation: registration, credentials and queued mail go together or
    // not at all, and a failure can simply be retried.
    const existed = await this.lifecycle.deregister(handle)
    if (existed) {
      this.deps.logger.log("info", "deregistered", { handle, decision: "deregistered" })
    }
    return existed
  }

  /** Cheap pre-body access check for the send route: the same handle-then-credential
   * gate `enqueue` runs first, WITHOUT a message. The HTTP layer uses it to turn away
   * an unauthorised sender before reading the request body. Returns the rejection
   * `enqueue` would give, or null when the sender may proceed. */
  async checkSendAccess(handle: string, sendCredential: string): Promise<"unknown_handle" | "bad_send_credential" | "rate_limited" | null> {
    if (!(await this.deps.registry.getByHandle(handle))) return "unknown_handle"
    if (!(await this.credentials.canSendTo(sendCredential, handle))) {
      this.deps.logger.log("warn", "enqueue_rejected", { handle, reason: "bad_send_credential" })
      return "bad_send_credential"
    }
    // Charge the send rate limit here too, so a flood is refused before its body is read.
    if (!this.sendLimiter.take(sendCredential)) {
      this.deps.logger.log("warn", "enqueue_rejected", { handle, reason: "rate_limited" })
      return "rate_limited"
    }
    return null
  }

  // ── enqueue (the send path: store-and-forward of CIPHERTEXT) ──────────────────

  /** Accept an opaque A2A message addressed to `handle` and queue it. Gated by:
   * (1) the handle exists, (2) the send credential is valid FOR THIS handle,
   * (3) the per-credential rate limit, (4) the DataPart's recipientDid matches the
   * handle's registered DID (a sender can't smuggle a blob sealed to X into Y's
   * queue), (5) the per-handle quota + bound. Every failure is a DENIAL. The relay
   * NEVER reads the sealed content. */
  async enqueue(input: EnqueueInput): Promise<{ ok: true; queueId: string } | { ok: false; error: EnqueueError }> {
    const reg = await this.deps.registry.getByHandle(input.handle)
    if (!reg) {
      return { ok: false, error: "unknown_handle" }
    }
    if (!(await this.credentials.canSendTo(input.sendCredential, input.handle))) {
      this.deps.logger.log("warn", "enqueue_rejected", { handle: input.handle, reason: "bad_send_credential" })
      return { ok: false, error: "bad_send_credential" }
    }
    // Rate-limit on the send credential (the rate-limit subject — a rotating
    // credential keeps this from being a stable per-agent identity by default).
    if (!input.rateLimitChecked && !this.sendLimiter.take(input.sendCredential)) {
      this.deps.logger.log("warn", "enqueue_rejected", { handle: input.handle, reason: "rate_limited" })
      return { ok: false, error: "rate_limited" }
    }

    // Validate the SHAPE only — never the content.
    const payload = validateOpaqueMessage(input.message)
    if (!payload) {
      this.deps.logger.log("warn", "enqueue_rejected", { handle: input.handle, reason: "malformed_message" })
      return { ok: false, error: "malformed_message" }
    }
    // The blob's bound recipient DID must match the handle's registered DID — so a
    // blob sealed to a different recipient can't be parked in this handle's inbox.
    if (payload.recipientDid !== reg.did) {
      this.deps.logger.log("warn", "enqueue_rejected", { handle: input.handle, reason: "recipient_mismatch" })
      return { ok: false, error: "recipient_mismatch" }
    }

    const message = input.message as A2AMessage
    const sizeBytes = messageSizeBytes(message)
    const now = this.deps.clock.now()
    const result = await this.deps.inbox.enqueue({
      handle: input.handle,
      message,
      enqueuedAt: now,
      expiresAt: now + this.deps.config.messageTtlMs,
      sizeBytes,
      registration: { did: reg.did, registeredAt: reg.registeredAt },
    })
    if (!result.ok) {
      // Over quota → DROP (safe). Surface the drop reason; the message is denied.
      this.deps.logger.log("warn", "enqueue_dropped", { handle: input.handle, sizeBytes, reason: result.reason })
      // A registration replaced in flight reads as a credential failure to the sender
      // (the credential it presented belonged to the old registration).
      return { ok: false, error: result.reason === "registration_changed" ? "bad_send_credential" : result.reason }
    }
    this.deps.logger.log("info", "enqueued", { handle: input.handle, sizeBytes, decision: "enqueued" })
    return { ok: true, queueId: result.queueId }
  }

  // ── pull + ack (the NAT-traversal read path; inbox-auth'd) ────────────────────

  /** Drain a handle's queued opaque messages (A2A tasks/list-style). Auth'd by the
   * inboxAuth bearer (which must resolve to THIS handle). Expired messages are not
   * returned (and get dropped). The returned messages are still ciphertext. */
  async pull(handle: string, inboxAuth: string): Promise<{ ok: true; messages: QueuedMessage[] } | { ok: false; error: InboxError }> {
    if ((await this.credentials.handleForInboxAuth(inboxAuth)) !== handle) {
      this.deps.logger.log("warn", "pull_rejected", { handle, reason: "bad_inbox_auth" })
      return { ok: false, error: "bad_inbox_auth" }
    }
    const messages = await this.deps.inbox.list(handle, this.deps.clock.now())
    this.deps.logger.log("info", "pulled", { handle, count: messages.length, decision: "pulled" })
    return { ok: true, messages }
  }

  /** Ack (delete) a delivered message by queueId. Auth'd by the inboxAuth bearer.
   * Returns whether the message existed (idempotent — a re-ack is harmless). */
  async ack(handle: string, inboxAuth: string, queueId: string): Promise<{ ok: true; existed: boolean } | { ok: false; error: InboxError }> {
    if ((await this.credentials.handleForInboxAuth(inboxAuth)) !== handle) {
      this.deps.logger.log("warn", "ack_rejected", { handle, reason: "bad_inbox_auth" })
      return { ok: false, error: "bad_inbox_auth" }
    }
    const existed = await this.deps.inbox.ack(handle, queueId)
    return { ok: true, existed }
  }

  // ── directory (gated lookup — anti-harvest, no anon enumeration) ──────────────

  /** Directory lookup by handle. Returns the registrant's PUBLIC card + handle +
   * pinned keyAgreement pubkey, or null. Gating (the directory credential) is
   * enforced at the HTTP layer — there is no list-ALL surface. */
  async lookupByHandle(handle: string): Promise<{ agentCard: PublicAgentCard; handle: string; keyAgreementPubKey?: string } | null> {
    const reg = await this.deps.registry.getByHandle(handle)
    if (!reg) return null
    return { agentCard: reg.agentCard, handle: reg.handle, keyAgreementPubKey: reg.keyAgreementPubKey }
  }

  /** Directory lookup by DID. */
  async lookupByDid(did: string): Promise<{ agentCard: PublicAgentCard; handle: string; keyAgreementPubKey?: string } | null> {
    const reg = await this.deps.registry.getByDid(did)
    if (!reg) return null
    return { agentCard: reg.agentCard, handle: reg.handle, keyAgreementPubKey: reg.keyAgreementPubKey }
  }

  // ── maintenance ───────────────────────────────────────────────────────────────

  /** Sweep expired messages across all inboxes (a scheduled DoS-hygiene task).
   * Returns the count dropped. Dropping is always safe. */
  async sweepExpired(): Promise<number> {
    const dropped = await this.deps.inbox.dropExpired(this.deps.clock.now())
    if (dropped > 0) {
      this.deps.logger.log("info", "swept_expired", { count: dropped, decision: "swept" })
    }
    return dropped
  }
}
