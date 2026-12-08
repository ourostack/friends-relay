// worker — Cloudflare Workers entrypoint for friends-relay backed by Cloudflare D1.
// Runs the exact same Relay core and HTTP router (`handle`, `authorizeBeforeBody`,
// `bodyLimitFor`) as the Node server, with zero Postgres or container overhead.
import { systemClock } from "./clock"
import type { Clock } from "./clock"
import { loadConfig } from "./config"
import type { RelayConfig } from "./config"
import { silentLogger } from "./logger"
import type { Logger } from "./logger"
import { Relay } from "./relay"
import { cryptoTokenSource } from "./security/tokens"
import type { TokenSource } from "./security/tokens"
import { authorizeBeforeBody, bodyLimitFor, handle, toRelayRequest } from "./server/http"
import type { RelayResponse } from "./server/http"
import { D1CredentialStore } from "./store/d1/credentials"
import { D1InboxStore } from "./store/d1/inbox"
import { D1InviteStore } from "./store/d1/invites"
import { D1HandleLifecycleStore } from "./store/d1/lifecycle"
import { D1RegistryStore } from "./store/d1/registry"
import { migrateD1 } from "./store/d1/schema"
import type { D1DatabaseLike } from "./store/d1/schema"

export interface RelayWorkerEnv {
  RELAY_DB: D1DatabaseLike
  RELAY_PUBLIC_URL?: string
  RELAY_DID?: string
  RELAY_VERSION?: string
  RELAY_PROTOCOL_VERSION?: string
  RELAY_INVITE_POLICY?: string
  RELAY_ADMIN_CREDENTIAL?: string
  RELAY_DIRECTORY_CREDENTIAL?: string
  RELAY_INBOX_MAX_MESSAGES?: string
  RELAY_INBOX_MAX_BYTES?: string
  RELAY_MESSAGE_TTL_MS?: string
  RELAY_SEND_RATE_CAPACITY?: string
  RELAY_SEND_RATE_REFILL_PER_SEC?: string
  RELAY_MAX_BODY_BYTES?: string
}

export interface WorkerRuntimeDeps {
  clock?: Clock
  tokens?: TokenSource
  logger?: Logger
}

const CONFIG_KEYS = [
  "RELAY_PUBLIC_URL",
  "RELAY_DID",
  "RELAY_VERSION",
  "RELAY_PROTOCOL_VERSION",
  "RELAY_INVITE_POLICY",
  "RELAY_ADMIN_CREDENTIAL",
  "RELAY_DIRECTORY_CREDENTIAL",
  "RELAY_INBOX_MAX_MESSAGES",
  "RELAY_INBOX_MAX_BYTES",
  "RELAY_MESSAGE_TTL_MS",
  "RELAY_SEND_RATE_CAPACITY",
  "RELAY_SEND_RATE_REFILL_PER_SEC",
  "RELAY_MAX_BODY_BYTES",
] as const

interface CachedRuntime {
  sig: string
  config: RelayConfig
  relay: Relay
  inbox: D1InboxStore
  migrated: boolean
}

function envBag(env: RelayWorkerEnv): NodeJS.ProcessEnv {
  const bag: NodeJS.ProcessEnv = {}
  for (const key of CONFIG_KEYS) {
    const value = env[key]
    if (value !== undefined) bag[key] = value
  }
  return bag
}

function jsonResponse(res: RelayResponse): Response {
  return new Response(JSON.stringify(res.body), {
    status: res.status,
    headers: { "content-type": "application/json" },
  })
}

async function readBoundedText(request: Request, limit: number): Promise<string | "too_large"> {
  if (Number(request.headers.get("content-length")) > limit) return "too_large"
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const step = await reader.read()
    if (step.done) break
    size += step.value.byteLength
    if (size > limit) {
      await reader.cancel()
      return "too_large"
    }
    chunks.push(step.value)
  }
  const merged = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export function createWorkerHandler(deps: WorkerRuntimeDeps = {}): {
  fetch(request: Request, env: RelayWorkerEnv): Promise<Response>
  scheduled(_event: unknown, env: RelayWorkerEnv): Promise<number>
} {
  const clock = deps.clock ?? systemClock
  const tokens = deps.tokens ?? cryptoTokenSource
  const logger = deps.logger ?? silentLogger
  const cache = new WeakMap<D1DatabaseLike, CachedRuntime>()

  async function runtimeFor(env: RelayWorkerEnv): Promise<CachedRuntime> {
    const bag = envBag(env)
    const sig = JSON.stringify(bag)
    let entry = cache.get(env.RELAY_DB)
    if (!entry || entry.sig !== sig) {
      const config = loadConfig(bag)
      const inbox = new D1InboxStore(env.RELAY_DB, config.inboxBounds, { requireRegistration: true })
      const registry = new D1RegistryStore(env.RELAY_DB)
      const invites = new D1InviteStore(env.RELAY_DB)
      const credentials = new D1CredentialStore(env.RELAY_DB)
      const lifecycle = new D1HandleLifecycleStore(env.RELAY_DB)
      const relay = new Relay({
        config,
        inbox,
        registry,
        invites,
        credentials,
        lifecycle,
        tokens,
        clock,
        logger,
      })
      entry = { sig, config, relay, inbox, migrated: false }
      cache.set(env.RELAY_DB, entry)
    }
    if (!entry.migrated) {
      await migrateD1(env.RELAY_DB)
      entry.migrated = true
    }
    return entry
  }

  return {
    async fetch(request: Request, env: RelayWorkerEnv): Promise<Response> {
      try {
        const { config, relay } = await runtimeFor(env)
        const url = new URL(request.url)
        const headers: Record<string, string | undefined> = {}
        request.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value
        })
        const head = toRelayRequest({
          method: request.method,
          url: url.pathname,
          headers,
          body: undefined,
        })
        const denied = await authorizeBeforeBody(config, relay, head)
        if (denied) return jsonResponse(denied)

        const routeLimit = bodyLimitFor(head, config.maxBodyBytes)
        const raw = await readBoundedText(request, routeLimit)
        if (raw === "too_large") {
          return jsonResponse({ status: 413, body: { error: "payload_too_large" } })
        }

        let body: unknown
        if (raw.length > 0) {
          try {
            body = JSON.parse(raw)
          } catch {
            return jsonResponse({ status: 400, body: { error: "bad_json" } })
          }
        }
        const response = await handle(config, relay, { ...head, body, rateChecked: true })
        return jsonResponse(response)
      } catch {
        logger.log("error", "request_failed")
        return jsonResponse({ status: 500, body: { error: "internal_error" } })
      }
    },

    async scheduled(_event: unknown, env: RelayWorkerEnv): Promise<number> {
      const { inbox } = await runtimeFor(env)
      return inbox.dropExpired(clock.now())
    },
  }
}

export default createWorkerHandler()
