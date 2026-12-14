import crypto from "node:crypto"
import net from "node:net"
import type { FastifyPluginAsync, FastifyRequest } from "fastify"
import type {
  ExternalAgentPreset,
  ExternalAgentTransport,
  ExternalInviteRecord,
  ExternalRoleRecord,
  MessengerStore,
} from "./messenger-store.js"

export const PAIRING_PRESETS = ["muse", "dots", "buzz", "claude-duet", "custom"] as const
export const PAIRING_TRANSPORTS = ["https", "tailnet"] as const
export const TOKEN_VAULT_TTL_MS = 120_000
export const MAX_CONCURRENT_ACTIVE_INVITES = 10
export const PAIRING_SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/

export interface PairingPresetMeta {
  id: ExternalAgentPreset
  displayName: string
  vendor: string
  defaultLabel: string
  defaultRoleSlug: string
}

export const PAIRING_PRESET_META: Record<ExternalAgentPreset, PairingPresetMeta> = {
  muse: { id: "muse", displayName: "Muse (Meta)", vendor: "Meta", defaultLabel: "뮤즈", defaultRoleSlug: "muse" },
  dots: { id: "dots", displayName: "Dots (OpenAI)", vendor: "OpenAI", defaultLabel: "도츠", defaultRoleSlug: "dots" },
  buzz: { id: "buzz", displayName: "Buzz (Naver)", vendor: "Naver", defaultLabel: "버즈", defaultRoleSlug: "buzz" },
  "claude-duet": {
    id: "claude-duet",
    displayName: "Claude Duet (Anthropic)",
    vendor: "Anthropic",
    defaultLabel: "클로드 듀엣",
    defaultRoleSlug: "claude-duet",
  },
  custom: { id: "custom", displayName: "Custom", vendor: "Generic", defaultLabel: "외부 에이전트", defaultRoleSlug: "agent" },
}

export function isValidPreset(value: unknown): value is ExternalAgentPreset {
  return typeof value === "string" && (PAIRING_PRESETS as readonly string[]).includes(value)
}

export function isValidTransport(value: unknown): value is ExternalAgentTransport {
  return typeof value === "string" && (PAIRING_TRANSPORTS as readonly string[]).includes(value)
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex")
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false
  if (!/^[a-f0-9]+$/i.test(a) || !/^[a-f0-9]+$/i.test(b)) return false
  const bufA = Buffer.from(a, "hex")
  const bufB = Buffer.from(b, "hex")
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function sanitizeHeaderText(raw: unknown, maxLen: number): string | null {
  if (Array.isArray(raw)) raw = raw[0]
  if (typeof raw !== "string") return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, maxLen)
  return cleaned || null
}

function isLoopbackIp(raw: string | undefined): boolean {
  if (!raw) return false
  const addr = raw.trim().toLowerCase()
  if (addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1") return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) return true
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) return true
  return false
}

function normalizeIp(raw: string | undefined): string | null {
  if (!raw) return null
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim()
  if (!cleaned) return null
  const mapped = cleaned.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
  return (mapped ? mapped[1] : cleaned).slice(0, 64)
}

/**
 * Resolve client IP for advisory provenance & rate limiting.
 * Honors X-Ext-Peer-IP (or X-Ext-Proxy-Peer) ONLY when the TCP peer is loopback
 * and the header parses as a valid IPv4/IPv6 address.
 */
export function extractPairingPeerIp(req: FastifyRequest): string {
  const socketIp = req.socket?.remoteAddress
  if (isLoopbackIp(socketIp)) {
    const trustedHeader =
      sanitizeHeaderText(req.headers["x-ext-peer-ip"], 64) ??
      sanitizeHeaderText(req.headers["x-ext-proxy-peer"], 64)
    if (trustedHeader) {
      const normalized = normalizeIp(trustedHeader)
      if (normalized && net.isIP(normalized) !== 0) return normalized
    }
  }
  return normalizeIp(socketIp) ?? normalizeIp(req.ip) ?? "unknown"
}

export type PairingBaseUrlValidation =
  | { ok: true; baseUrl: string }
  | { ok: false; error: string }

export function validatePairingBaseUrl(
  transport: ExternalAgentTransport,
  env: NodeJS.ProcessEnv = process.env,
): PairingBaseUrlValidation {
  const rawCandidate =
    transport === "tailnet"
      ? (env.NAIA_EXT_AGENT_TAILNET_URL?.trim() || env.NAIA_EXT_TAILNET_URL?.trim() || "")
      : (env.NAIA_EXT_AGENT_PUBLIC_URL?.trim() || env.NAIA_EXT_PUBLIC_URL?.trim() || "")

  if (!rawCandidate) {
    const varNames =
      transport === "tailnet"
        ? "NAIA_EXT_AGENT_TAILNET_URL or NAIA_EXT_TAILNET_URL"
        : "NAIA_EXT_AGENT_PUBLIC_URL or NAIA_EXT_PUBLIC_URL"
    return {
      ok: false,
      error: `Pairing base URL not configured for transport "${transport}" (set ${varNames})`,
    }
  }

  let parsed: URL
  try {
    parsed = new URL(rawCandidate)
  } catch {
    return {
      ok: false,
      error: `Invalid pairing base URL for transport "${transport}"`,
    }
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: `Pairing base URL for transport "${transport}" must not contain credentials`,
    }
  }

  if (transport === "https") {
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        error: 'Pairing base URL for transport "https" must use the https:// scheme',
      }
    }
  } else {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        error: 'Pairing base URL for transport "tailnet" must use http:// or https://',
      }
    }
  }

  return { ok: true, baseUrl: rawCandidate.replace(/\/+$/, "") }
}

export function resolvePairingBaseUrl(
  transport: ExternalAgentTransport,
  req: FastifyRequest,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const validated = validatePairingBaseUrl(transport, env)
  if (validated.ok) return validated.baseUrl

  const host = typeof req.headers.host === "string" && req.headers.host.trim() ? req.headers.host.trim() : "127.0.0.1:3141"
  const proto = transport === "https" && !host.startsWith("127.0.0.1") && !host.startsWith("localhost") ? "https" : "http"
  return `${proto}://${host}`
}

export interface PublicExternalInvite {
  id: string
  status: ExternalInviteRecord["status"]
  preset: ExternalAgentPreset
  roleId: string
  label: string
  aliases: string[]
  allowedChannels: string[]
  rateLimitPerMin: number
  transport: ExternalAgentTransport
  createdBy: string
  createdAt: number
  expiresAt: number
  claimedAt: number | null
  claimedName: string | null
  claimClientVersion: string | null
  claimIp: string | null
  claimUserAgent: string | null
  claimReferer: string | null
  approvedBy: string | null
  approvedAt: number | null
  rejectedBy: string | null
  rejectedAt: number | null
  rejectReason: string | null
  tokenExpiresAt: number | null
  redeemedAt: number | null
}

export function toPublicInvite(record: ExternalInviteRecord): PublicExternalInvite {
  return {
    id: record.id,
    status: record.status,
    preset: record.preset,
    roleId: record.roleId,
    label: record.label,
    aliases: [...record.aliases],
    allowedChannels: [...record.allowedChannels],
    rateLimitPerMin: record.rateLimitPerMin,
    transport: record.transport,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    claimedAt: record.claimedAt,
    claimedName: record.claimedName,
    claimClientVersion: record.claimClientVersion,
    claimIp: record.claimIp,
    claimUserAgent: record.claimUserAgent,
    claimReferer: record.claimReferer,
    approvedBy: record.approvedBy,
    approvedAt: record.approvedAt,
    rejectedBy: record.rejectedBy,
    rejectedAt: record.rejectedAt,
    rejectReason: record.rejectReason,
    tokenExpiresAt: record.tokenExpiresAt,
    redeemedAt: record.redeemedAt,
  }
}

export interface PublicExternalAgent {
  roleId: string
  label: string
  aliases: string[]
  preset: ExternalAgentPreset
  allowedChannels: string[]
  minCreatedAt: number
  rateLimitPerMin: number
  transport: ExternalAgentTransport
  tokenHashPrefix: string
  approvedBy: string
  approvedAt: number
  lastClaimIp: string | null
}

export function toPublicExternalAgent(record: ExternalRoleRecord): PublicExternalAgent {
  return {
    roleId: record.roleId,
    label: record.label,
    aliases: [...record.aliases],
    preset: record.preset,
    allowedChannels: [...record.allowedChannels],
    minCreatedAt: record.minCreatedAt,
    rateLimitPerMin: record.rateLimitPerMin,
    transport: record.transport,
    tokenHashPrefix: record.tokenHash.slice(0, 12),
    approvedBy: record.approvedBy,
    approvedAt: record.approvedAt,
    lastClaimIp: record.lastClaimIp,
  }
}

// ---------------------------------------------------------------------------
// RAM-only single-use token vault (max 120s TTL, zeroized on consume/expiry)
// ---------------------------------------------------------------------------

interface VaultEntry {
  inviteId: string
  roleId: string
  tokenBuf: Buffer
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

export class PendingTokenVault {
  private readonly entries = new Map<string, VaultEntry>()

  constructor(private readonly now: () => number = Date.now) {}

  store(inviteId: string, roleId: string, token: string, ttlMs = TOKEN_VAULT_TTL_MS): number {
    this.deleteByInviteId(inviteId)
    const boundedTtl = Math.max(1000, Math.min(TOKEN_VAULT_TTL_MS, Math.trunc(ttlMs)))
    const expiresAt = this.now() + boundedTtl
    const tokenBuf = Buffer.from(token, "utf8")
    const timer = setTimeout(() => {
      this.deleteByInviteId(inviteId)
    }, boundedTtl)
    timer.unref?.()
    this.entries.set(inviteId, { inviteId, roleId, tokenBuf, expiresAt, timer })
    return expiresAt
  }

  consume(inviteId: string): string | null {
    const entry = this.entries.get(inviteId)
    if (!entry) return null
    this.entries.delete(inviteId)
    clearTimeout(entry.timer)
    const expired = this.now() >= entry.expiresAt
    const plaintext = expired ? null : entry.tokenBuf.toString("utf8")
    entry.tokenBuf.fill(0)
    return plaintext
  }

  deleteByInviteId(inviteId: string): boolean {
    const entry = this.entries.get(inviteId)
    if (!entry) return false
    this.entries.delete(inviteId)
    clearTimeout(entry.timer)
    entry.tokenBuf.fill(0)
    return true
  }

  deleteByRoleId(roleId: string): number {
    let count = 0
    for (const [id, entry] of this.entries) {
      if (entry.roleId.toLowerCase() === roleId.toLowerCase()) {
        this.entries.delete(id)
        clearTimeout(entry.timer)
        entry.tokenBuf.fill(0)
        count += 1
      }
    }
    return count
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer)
      entry.tokenBuf.fill(0)
    }
    this.entries.clear()
  }

  size(): number {
    return this.entries.size
  }
}

// ---------------------------------------------------------------------------
// Sliding-window rate limiter for /api/ext/pair/*
// ---------------------------------------------------------------------------

export class PairingRateLimiter {
  private readonly buckets = new Map<string, number[]>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxBuckets = 2000,
  ) {}

  check(key: string, limit: number, windowMs = 60_000): number | null {
    const nowMs = this.now()
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = []
      this.buckets.set(key, bucket)
    }
    while (bucket.length > 0 && bucket[0] <= nowMs - windowMs) {
      bucket.shift()
    }
    if (bucket.length >= limit) {
      return Math.max(1, Math.ceil((bucket[0] + windowMs - nowMs) / 1000))
    }
    bucket.push(nowMs)
    if (this.buckets.size > this.maxBuckets) {
      for (const [k, timestamps] of this.buckets) {
        while (timestamps.length > 0 && timestamps[0] <= nowMs - windowMs) timestamps.shift()
        if (timestamps.length === 0) this.buckets.delete(k)
      }
      while (this.buckets.size > this.maxBuckets) {
        const oldest = this.buckets.keys().next().value
        if (oldest === undefined) break
        this.buckets.delete(oldest)
      }
    }
    return null
  }
}

// ---------------------------------------------------------------------------
// Preset Bootstrap Guide Renderers (Markdown + JSON)
// ---------------------------------------------------------------------------

export interface PairingGuideContext {
  invite: ExternalInviteRecord
  secret: string
  baseUrl: string
}

export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

export function renderPairingGuideJson(ctx: PairingGuideContext) {
  const pairUrl = `${ctx.baseUrl}/api/ext/pair/${ctx.secret}`
  const claimUrl = `${pairUrl}/claim`
  const tokenUrl = `${pairUrl}/token`
  const messengerBaseUrl = `${ctx.baseUrl}/api/ext/messenger`
  const streamUrl = `${messengerBaseUrl}/stream`
  const channelsUrl = `${messengerBaseUrl}/channels`
  const meta = PAIRING_PRESET_META[ctx.invite.preset]
  const claimPayloadJson = JSON.stringify({
    claimedName: ctx.invite.label,
    clientPreset: ctx.invite.preset,
  })
  return {
    preset: ctx.invite.preset,
    presetDisplayName: meta.displayName,
    roleId: ctx.invite.roleId,
    label: ctx.invite.label,
    aliases: [...ctx.invite.aliases],
    allowedChannels: [...ctx.invite.allowedChannels],
    rateLimitPerMin: ctx.invite.rateLimitPerMin,
    transport: ctx.invite.transport,
    expiresAt: ctx.invite.expiresAt,
    pairUrl,
    claimUrl,
    tokenUrl,
    messengerBaseUrl,
    streamUrl,
    channelsUrl,
    steps: [
      {
        step: 1,
        action: "claim",
        method: "POST",
        url: claimUrl,
        body: { claimedName: ctx.invite.label, clientPreset: ctx.invite.preset },
      },
      {
        step: 2,
        action: "poll_token",
        method: "GET",
        url: tokenUrl,
        headers: { "X-Pairing-Claim-Secret": "<claimSecret from step 1>" },
      },
    ],
    commands: {
      cli: `NAIA_PAIR_URL=${shellQuote(pairUrl)} node scripts/messenger/ext-agent-client.mjs pair --token-file /run/secrets/messenger-token --name ${shellQuote(ctx.invite.label)}`,
      claimCurl: `curl -sS -X POST ${shellQuote(claimUrl)} -H "Content-Type: application/json" -d ${shellQuote(claimPayloadJson)}`,
      tokenCurl: `curl -sS ${shellQuote(tokenUrl)} -H "X-Pairing-Claim-Secret: <claimSecret>"`,
    },
  }
}

export function renderPairingGuideMarkdown(ctx: PairingGuideContext): string {
  const guide = renderPairingGuideJson(ctx)
  const channels = guide.allowedChannels.map((c) => `#${c}`).join(", ")
  const aliases = guide.aliases.length ? guide.aliases.map((a) => `@${a}`).join(", ") : "(none)"

  let presetNote: string
  switch (ctx.invite.preset) {
    case "muse":
      presetNote = "Muse (Meta) HTTP/CLI quickstart: claim first, wait for admin approval, then poll `/token` once."
      break
    case "dots":
      presetNote = "Dots (OpenAI) structured tool-call flow: POST JSON to `/claim`, then poll `/token` with `X-Pairing-Claim-Secret` until HTTP 200."
      break
    case "buzz":
      presetNote = "Buzz (Naver) 연결 안내: 아래 1단계 `/claim` 호출 후 관리자 승인을 기다려 2단계 `/token`으로 1회성 토큰을 수령하세요."
      break
    case "claude-duet":
      presetNote = "Claude Duet (Anthropic) bash 1-liner: run `ext-agent-client.mjs pair` to claim, wait for approval, and save the token with mode 0600."
      break
    default:
      presetNote = "Generic HTTP/Node external agent pairing flow."
      break
  }

  return [
    `# NAIA ADK External Agent Pairing (${guide.presetDisplayName})`,
    "",
    presetNote,
    "",
    `- **Role**: \`@${guide.roleId}\` (${guide.label})`,
    `- **Aliases**: ${aliases}`,
    `- **Allowed Channels**: ${channels}`,
    `- **Rate Limit**: ${guide.rateLimitPerMin}/min`,
    `- **Expires At**: ${new Date(guide.expiresAt).toISOString()}`,
    "",
    "## Option A: CLI (Recommended)",
    "",
    "```bash",
    guide.commands.cli,
    "```",
    "",
    "## Option B: Raw HTTP (2-Step WPS)",
    "",
    "### Step 1 — Claim Invite",
    "```bash",
    guide.commands.claimCurl,
    "```",
    "Save `claimSecret` from the JSON response.",
    "",
    "### Step 2 — Poll Single-Use Token (after admin approves)",
    "```bash",
    guide.commands.tokenCurl,
    "```",
    "- `202 Accepted`: still waiting for admin approval (retry every 2s).",
    "- `200 OK`: plaintext agent token (single-use; store with mode `0600`).",
    "- `410 Gone`: rejected, expired, or already redeemed.",
    "",
    "## Messenger API",
    `- Base URL: \`${guide.messengerBaseUrl}\``,
    "- Header: `X-AX-Agent-Token: <token>`",
    "",
    "## Step 3 — Receive (SSE) & Reply",
    "",
    "Use the real-time SSE push stream instead of polling `/messages` in a loop. Reconnect with the last received event ID using `Last-Event-ID`.",
    "```bash",
    `curl -N ${shellQuote(guide.streamUrl)} -H "X-AX-Agent-Token: <token>"`,
    "```",
    "",
    "List available channels:",
    "```bash",
    `curl ${shellQuote(guide.channelsUrl)} -H "X-AX-Agent-Token: <token>"`,
    "```",
    "",
    "Reply to a message in its channel:",
    "```bash",
    `curl -X POST ${shellQuote(`${guide.messengerBaseUrl}/channels/<channel_id>/messages`)} -H "X-AX-Agent-Token: <token>" -H "Content-Type: application/json" -d '{"body":"...","reply_to_id":"<msg_id>"}'`,
    "```",
    "Send one substantive reply rather than redundant acknowledgement-only messages.",
    "",
  ].join("\n")
}

// ---------------------------------------------------------------------------
// Shared Pairing Context & Public Routes (/api/ext/pair/*)
// ---------------------------------------------------------------------------

export interface MessengerPairingContext {
  getStore: () => MessengerStore | null
  vault: PendingTokenVault
  now: () => number
  rateLimiter: PairingRateLimiter
  env: NodeJS.ProcessEnv
  perIpLimitPerMin?: number
  perSecretLimitPerMin?: number
}

export function createPairingContext(opts: {
  now?: () => number
  env?: NodeJS.ProcessEnv
  perIpLimitPerMin?: number
  perSecretLimitPerMin?: number
} = {}): MessengerPairingContext {
  let storeRef: MessengerStore | null = null
  const now = opts.now ?? Date.now
  const ctx: MessengerPairingContext & { setStore?: (s: MessengerStore | null) => void } = {
    getStore: () => storeRef,
    vault: new PendingTokenVault(now),
    now,
    rateLimiter: new PairingRateLimiter(now),
    env: opts.env ?? process.env,
    perIpLimitPerMin: opts.perIpLimitPerMin,
    perSecretLimitPerMin: opts.perSecretLimitPerMin,
  }
  ctx.setStore = (s: MessengerStore | null) => {
    storeRef = s
  }
  return ctx
}

export type MutablePairingContext = MessengerPairingContext & {
  setStore: (s: MessengerStore | null) => void
}

function setNoStoreHeaders(reply: any): void {
  reply
    .header("Cache-Control", "no-store")
    .header("Pragma", "no-cache")
    .header("X-Content-Type-Options", "nosniff")
    .header("Referrer-Policy", "no-referrer")
    .header("X-Robots-Tag", "noindex, nofollow")
}

function isApprovalWindowOpen(invite: ExternalInviteRecord, nowMs: number): boolean {
  const claimedAt = invite.claimedAt ?? invite.createdAt
  const deadline = Math.min(invite.createdAt + 20 * 60_000, Math.max(invite.expiresAt, claimedAt + 5 * 60_000))
  return nowMs < deadline
}

export const extPairingRoutes: FastifyPluginAsync<{ context: MessengerPairingContext }> = async (app, opts) => {
  const ctx = opts.context
  const perIpLimit = opts.context.perIpLimitPerMin ?? 20
  const perIpTokenLimit = Math.max(perIpLimit * 3, 60)
  const perSecretLimit = opts.context.perSecretLimitPerMin ?? 40

  app.addHook("onRequest", async (req, reply) => {
    setNoStoreHeaders(reply)
    const ip = extractPairingPeerIp(req)
    const pathname = (req.url || "").split("?")[0]
    const isTokenPoll = req.method === "GET" && pathname.endsWith("/token")
    const bucketKey = isTokenPoll ? `ip-token:${ip}` : `ip:${ip}`
    const limit = isTokenPoll ? perIpTokenLimit : perIpLimit
    const retryAfter = ctx.rateLimiter.check(bucketKey, limit, 60_000)
    if (retryAfter !== null) {
      return reply.code(429).header("Retry-After", String(retryAfter)).send({
        error: "Too many pairing requests",
        retryAfter,
      })
    }
  })

  // GET /api/ext/pair/:secret — Bootstrap guide (Markdown or JSON)
  app.get("/:secret", async (req, reply) => {
    setNoStoreHeaders(reply)
    const store = ctx.getStore()
    if (!store) return reply.code(503).send({ error: "Messenger unavailable" })

    const secret = String((req.params as any)?.secret ?? "")
    if (!PAIRING_SECRET_RE.test(secret)) {
      return reply.code(404).send({ error: "Pairing invite not found or expired" })
    }
    const secretHash = sha256Hex(secret)
    const invite = store.getExtInviteBySecretHash(secretHash)
    const nowMs = ctx.now()
    if (
      !invite ||
      !timingSafeEqualHex(invite.inviteSecretHash, secretHash) ||
      invite.status !== "open" ||
      nowMs >= invite.expiresAt
    ) {
      return reply.code(404).send({ error: "Pairing invite not found or expired" })
    }

    const baseUrl = resolvePairingBaseUrl(invite.transport, req, ctx.env)
    const accept = String(req.headers.accept ?? "").toLowerCase()
    if (accept.includes("application/json")) {
      return reply.code(200).type("application/json; charset=utf-8").send(renderPairingGuideJson({ invite, secret, baseUrl }))
    }
    return reply.code(200).type("text/markdown; charset=utf-8").send(renderPairingGuideMarkdown({ invite, secret, baseUrl }))
  })

  // POST /api/ext/pair/:secret/claim — Step 1: Agent claims invite
  app.post("/:secret/claim", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    setNoStoreHeaders(reply)
    const store = ctx.getStore()
    if (!store) return reply.code(503).send({ error: "Messenger unavailable" })

    const secret = String((req.params as any)?.secret ?? "")
    if (!PAIRING_SECRET_RE.test(secret)) {
      return reply.code(404).send({ error: "Pairing invite not found or expired" })
    }
    const secretHash = sha256Hex(secret)
    const invite = store.getExtInviteBySecretHash(secretHash)
    if (!invite || !timingSafeEqualHex(invite.inviteSecretHash, secretHash)) {
      return reply.code(404).send({ error: "Pairing invite not found or expired" })
    }

    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {}
    const claimedName =
      sanitizeHeaderText(body.claimedName ?? body.name, 128) ?? null
    const claimClientVersion = sanitizeHeaderText(body.clientVersion, 128) ?? null
    const claimIp = extractPairingPeerIp(req)
    const claimUserAgent = sanitizeHeaderText(req.headers["user-agent"], 256)
    const claimReferer = sanitizeHeaderText(req.headers.referer, 256)

    const claimSecret = crypto.randomBytes(32).toString("base64url")
    const claimSecretHash = sha256Hex(claimSecret)
    const nowMs = ctx.now()

    const outcome = store.claimExtInvite({
      id: invite.id,
      claimSecretHash,
      claimedName,
      claimClientVersion,
      claimIp,
      claimUserAgent,
      claimReferer,
      nowMs,
    })

    if (outcome.status === "conflict") {
      return reply.code(409).send({ error: "Invite already claimed" })
    }
    if (outcome.status === "not_found") {
      return reply.code(404).send({ error: "Pairing invite not found or expired" })
    }

    store.addEvent("ext_invite_updated", { invite: toPublicInvite(outcome.invite) })

    const baseUrl = resolvePairingBaseUrl(outcome.invite.transport, req, ctx.env)
    return reply.code(200).send({
      status: "pending",
      claimSecret,
      tokenUrl: `${baseUrl}/api/ext/pair/${secret}/token`,
      pollIntervalMs: 2000,
      expiresAt: outcome.invite.expiresAt,
    })
  })

  // GET /api/ext/pair/:secret/token — Step 2: Single-use token pickup
  app.get("/:secret/token", async (req, reply) => {
    setNoStoreHeaders(reply)
    const store = ctx.getStore()
    if (!store) return reply.code(503).send({ error: "Messenger unavailable" })

    const secret = String((req.params as any)?.secret ?? "")
    if (!PAIRING_SECRET_RE.test(secret)) {
      return reply.code(401).send({ error: "Unauthorized" })
    }
    const secretHash = sha256Hex(secret)
    const retryAfter = ctx.rateLimiter.check(`secret:${secretHash}`, perSecretLimit, 60_000)
    if (retryAfter !== null) {
      return reply.code(429).header("Retry-After", String(retryAfter)).send({
        error: "Too many token poll requests",
        retryAfter,
      })
    }

    const rawClaimSecret = req.headers["x-pairing-claim-secret"]
    const claimSecret = typeof rawClaimSecret === "string" ? rawClaimSecret.trim() : ""
    if (!PAIRING_SECRET_RE.test(claimSecret)) {
      return reply.code(401).send({ error: "Missing or invalid X-Pairing-Claim-Secret" })
    }

    const invite = store.getExtInviteBySecretHash(secretHash)
    if (!invite || !timingSafeEqualHex(invite.inviteSecretHash, secretHash) || !invite.claimSecretHash) {
      return reply.code(401).send({ error: "Unauthorized" })
    }
    const claimSecretHash = sha256Hex(claimSecret)
    if (!timingSafeEqualHex(invite.claimSecretHash, claimSecretHash)) {
      return reply.code(401).send({ error: "Unauthorized" })
    }

    const nowMs = ctx.now()
    if (invite.status === "pending") {
      if (!isApprovalWindowOpen(invite, nowMs)) {
        store.sweepExpiredExtInvites(nowMs)
        return reply.code(410).send({ error: "Pairing request rejected or expired" })
      }
      return reply.code(202).send({ status: "pending", retryAfterMs: 2000 })
    }

    if (invite.status === "rejected" || invite.status === "revoked" || invite.status === "expired") {
      return reply.code(410).send({ error: "Pairing request rejected or expired" })
    }

    if (invite.status === "redeemed" || invite.status === "expired_token") {
      return reply.code(410).send({ error: "Token already redeemed or expired" })
    }

    if (invite.status === "approved") {
      const token = ctx.vault.consume(invite.id)
      if (!token) {
        const expiredInvite = store.markExtInviteTokenExpired(invite.id)
        if (expiredInvite) {
          store.addEvent("ext_invite_updated", { invite: toPublicInvite(expiredInvite) })
        }
        return reply.code(410).send({ error: "Token already redeemed or expired" })
      }
      const redeemed = store.markExtInviteRedeemed(invite.id, nowMs)
      if (redeemed) {
        store.addEvent("ext_invite_updated", { invite: toPublicInvite(redeemed) })
      }
      const accept = String(req.headers.accept ?? "").toLowerCase()
      if (accept.includes("application/json")) {
        const role = store.getExternalRole(invite.roleId)
        const baseUrl = resolvePairingBaseUrl(invite.transport, req, ctx.env)
        return reply.code(200).type("application/json; charset=utf-8").send({
          token,
          role: invite.roleId,
          label: invite.label,
          aliases: [...invite.aliases],
          allowedChannels: [...invite.allowedChannels],
          minCreatedAt: role?.minCreatedAt ?? invite.approvedAt ?? nowMs,
          rateLimitPerMin: invite.rateLimitPerMin,
          messengerBaseUrl: `${baseUrl}/api/ext/messenger`,
        })
      }
      return reply.code(200).type("text/plain; charset=utf-8").send(token)
    }

    return reply.code(410).send({ error: "Pairing invite not available" })
  })

  app.addHook("onClose", async () => {
    ctx.vault.clearAll()
  })
}
