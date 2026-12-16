import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  MessengerStore,
  MAX_LIST_LIMIT,
  MAX_TIMELINE_LIMIT,
  SAFE_BRIDGE_ID_RE,
  approvalCodeMatches,
  approvalDocWarning,
  extractApprovalCodes,
  extractMentions,
  isApprovalForm,
  matchesGroupMention,
  type AgentTokenScope,
  type MessengerAvatar,
  type PushSubscriptionRaw,
} from '../messenger-store.js'
import { appendDecisionAudit, assertDecisionAuditWritable, backfillApprovalAuditForMessage, messengerApprovalAuditEntry } from '../decisions-service.js'
import { MessengerWatch, defaultWakeSpoolDir } from '../messenger-watch.js'
import { validateAttachment, parseMultipartAttachment, parseMultipartAvatar, MAX_ATTACHMENT_BYTES, MAX_AVATAR_BYTES } from '../messenger-attachments.js'
import { cleanRoleAlias, messengerAssistantRoleId, messengerRoleIds, messengerRoles, resolveCompanyAssistantRoleId, ROLE_ID_RE } from '../messenger-roles.js'
import {
  addScopedAgentToken,
  parseAgentTokenEntry,
  revokeAgentTokenByHashOrPrefix,
  revokeAgentTokensByRole,
  type ParsedAgentToken,
} from '../agent-tokens-file.js'
import {
  MAX_CONCURRENT_ACTIVE_INVITES,
  TOKEN_VAULT_TTL_MS,
  PendingTokenVault,
  isValidPreset,
  isValidTransport,
  sanitizeHeaderText,
  sha256Hex,
  toPublicExternalAgent,
  toPublicInvite,
  validatePairingBaseUrl,
  type MutablePairingContext,
} from '../messenger-pairing.js'
import { MessengerPushDispatcher, createWebPushSender, resolveVapidConfig, type PushSender } from '../messenger-push.js'
import { startScheduleAlarmWatcher } from '../schedule-alarm-watcher.js'
import { validateNegativePromptsConfig, getActiveScopes, type NegativePromptsConfig } from '@naia-adk/core'
import { loadProtectedGroupHandlesFromRoot } from '../portal-rbac.js'
import { resolveTeamContext, listTeamMemberUserIds, assertTeamMemberInDb, type ResolvedTeamContext } from '../team-context.js'

export interface MessengerPostGuardOptions {
  enabled?: boolean
  useDefaults?: boolean
  bannedPhrases?: string[]
  negativePromptsConfig?: NegativePromptsConfig
  policyPath?: string
  scopes?: string[]
  blockTables?: boolean
}

const DEFAULT_AGENT_BANNED_PHRASES = [
  '매의 눈',
  '100% 정확히',
  '완벽합니다',
  '정확합니다',
  '아주 좋습니다',
  '초고속',
  '깔끔하게 끝내',
  '정말 감사합니다',
] as const

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const MARKDOWN_TABLE_RE = /^[ \t]*\|?.+\|.+\r?\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/m
const PRECEDING_WORD_CHAR_RE = /[가-힣A-Za-z0-9]/
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g

function stripClosedFencedCodeBlocks(text: string): string {
  const lines = String(text ?? '').split(/\r?\n/)
  const out: string[] = []
  let openChar: string | null = null
  let openLen = 0
  let fenceBuf: string[] = []

  for (const line of lines) {
    if (openChar === null) {
      const m = line.match(FENCE_OPEN_RE)
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        openChar = m[1][0]
        openLen = m[1].length
        fenceBuf = [line]
      } else {
        out.push(line)
      }
    } else {
      fenceBuf.push(line)
      const closeMatch = line.match(FENCE_CLOSE_RE)
      if (closeMatch && closeMatch[1][0] === openChar && closeMatch[1].length >= openLen) {
        openChar = null
        openLen = 0
        fenceBuf = []
      }
    }
  }

  if (openChar !== null && fenceBuf.length > 0) {
    out.push(...fenceBuf)
  }
  return out.join('\n')
}

function containsBannedPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false
  const normalizedText = String(text ?? '').replace(ZERO_WIDTH_RE, '')
  const normalizedPhrase = String(phrase).replace(ZERO_WIDTH_RE, '')
  if (!normalizedPhrase) return false
  let idx = normalizedText.indexOf(normalizedPhrase)
  while (idx !== -1) {
    const prev = idx > 0 ? normalizedText[idx - 1] : ''
    if (!prev || !PRECEDING_WORD_CHAR_RE.test(prev)) {
      return true
    }
    idx = normalizedText.indexOf(normalizedPhrase, idx + 1)
  }
  return false
}

export function evaluateAgentPostGuard(content: string, guardOpts?: MessengerPostGuardOptions, env: NodeJS.ProcessEnv = process.env): string[] {
  const stripped = stripClosedFencedCodeBlocks(content)
  const phrases: string[] = []
  if (guardOpts?.useDefaults !== false) phrases.push(...DEFAULT_AGENT_BANNED_PHRASES)
  if (Array.isArray(guardOpts?.bannedPhrases)) phrases.push(...guardOpts.bannedPhrases)

  let npConfig = guardOpts?.negativePromptsConfig
  const policyPath = guardOpts?.policyPath ?? (env.NAIA_NEGATIVE_PROMPTS_FILE?.trim() || undefined)
  if (!npConfig && policyPath) {
    const parsed = validateNegativePromptsConfig(JSON.parse(fs.readFileSync(policyPath, 'utf8')))
    if (!parsed.valid) throw new Error(parsed.error)
    npConfig = parsed.data
  }
  if (npConfig) {
    for (const scopeName of getActiveScopes(npConfig, guardOpts?.scopes)) {
      const banned = npConfig.scopes[scopeName]?.banned_phrases
      if (banned) phrases.push(...banned)
    }
  }

  const violations: string[] = []
  const seen = new Set<string>()
  for (const raw of phrases) {
    const phrase = raw.trim()
    if (!phrase || seen.has(phrase)) continue
    seen.add(phrase)
    if (containsBannedPhrase(stripped, phrase)) violations.push(`금지 표현 포함: "${phrase}"`)
  }
  const blockTables = guardOpts?.blockTables ?? /^(1|true|on|yes|enforce)$/i.test((env.NAIA_POST_GUARD_BLOCK_TABLES ?? '').trim())
  if (blockTables && MARKDOWN_TABLE_RE.test(stripped.replace(ZERO_WIDTH_RE, ''))) {
    violations.push('마크다운 표 사용 금지 정책에 의해 차단됨')
  }
  return violations
}

export interface PushNotificationPayload {
  title: string
  body: string
  channelId: string
  messageId: string
  author: string
}

export interface PushNotifier {
  send(subscription: PushSubscriptionRaw, payload: PushNotificationPayload): Promise<void> | void
}

export interface MessengerOptions {
  adkRoot?: string
  dbPath?: string; now?: () => number; dashboardUrl?: string; tokensFile?: string
  /** Folder the API writes wakes into; defaults to NAIA_MESSENGER_WAKE_SPOOL_DIR or wake-spool next to the DB. */
  wakeSpoolDir?: string
  /** Total bytes one uploader may keep; defaults to NAIA_MESSENGER_UPLOAD_QUOTA_BYTES or 500 MB. */
  uploadQuotaBytes?: number
  /** How often an open agent SSE stream re-checks its token. */
  identityRecheckMs?: number
  /** Shared with /api/portal; set to false when the messenger cannot start. */
  status?: { enabled: boolean }
  /** Optional async Web Push notifier invoked on @mentions and DMs. */
  pushNotifier?: PushNotifier
  /** Optional injectable VAPID Web Push sender (for tests; defaults to web-push when VAPID env vars are set). */
  pushSender?: PushSender
  /** Optional VAPID public key override (defaults to NAIA_PUSH_VAPID_PUBLIC_KEY). */
  vapidPublicKey?: string
  /** Optional VAPID private key override (defaults to NAIA_PUSH_VAPID_PRIVATE_KEY). */
  vapidPrivateKey?: string
  /** Optional VAPID subject override (defaults to NAIA_PUSH_VAPID_SUBJECT or mailto:noreply@localhost). */
  vapidSubject?: string
  /** Personal schedule dir scanned by the schedule alarm watcher (defaults to NAIA_PERSONAL_SCHEDULE_DIR or the dashboard personal schedule data dir under adkRoot). */
  personalScheduleDir?: string
  /** Override the 30s schedule alarm watcher interval (primarily for tests). */
  scheduleAlarmIntervalMs?: number
  /** Optional post-guard policy for agent messages (enforces negative-prompts banned phrases / table bans). */
  postGuard?: MessengerPostGuardOptions
  /** Shared WPS pairing context between /api/portal/messenger and /api/ext/pair. */
  pairingContext?: MutablePairingContext
  /** Optional per-IP rate limit override for /api/ext/pair/* (defaults to 20/min). */
  pairingPerIpLimitPerMin?: number
  /** Optional per-secret rate limit override for /api/ext/pair/:secret/token (defaults to 40/min). */
  pairingPerSecretLimitPerMin?: number
  channelReplyLang?: Record<string, string>
  teamReplyLang?: Record<string, string>
  teamDefaultLang?: Record<string, string>
  projectReplyLang?: string
}
const DEFAULT_UPLOAD_QUOTA_BYTES = 500 * 1024 * 1024
const ORPHAN_UPLOAD_MS = 24 * 3600_000
/** NAIA_MESSENGER_ENABLED=0 (or false/off) leaves every messenger route and the response watch unregistered. */
export function messengerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|off)$/i.test((env.NAIA_MESSENGER_ENABLED ?? '').trim())
}
/** Default personal schedule dir for the schedule alarm watcher (mirrors the dashboard resolver). */
export function defaultServerPersonalScheduleDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const dashboard = fs.existsSync(path.join(root, 'packages', 'dashboard', 'package.json'))
    ? path.join(root, 'packages', 'dashboard') : root
  return path.resolve(env.NAIA_PERSONAL_SCHEDULE_DIR?.trim() || path.join(dashboard, 'data', 'schedule', 'personal'))
}
// Same shape as the login gate's account names; the display name is never an identity.
const ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/
const failure = (statusCode: number, message: string) => Object.assign(new Error(message), {statusCode})

export { parseAgentTokenEntry, type ParsedAgentToken }
export interface AuthenticatedMessengerActor { id: string; kind: 'human' | 'agent'; name?: string; tokenHash?: string; scope?: AgentTokenScope }
export function isScopedExternal(who: { kind: string; scope?: AgentTokenScope }): boolean {
  return who.kind === 'agent' && Boolean(who.scope?.external || who.scope?.allowedChannels)
}

export const portalMessengerRoutes: FastifyPluginAsync<MessengerOptions> = async (app, opts) => {
  const root = (app as any).adkRoot as string
  const dbPath = opts.dbPath ?? process.env.NAIA_MESSENGER_DB ?? path.join(root, 'data-company/messenger/messenger.db')
  const now = opts.now ?? Date.now
  const wakeSpoolDir = opts.wakeSpoolDir ?? defaultWakeSpoolDir(dbPath)
  let store: MessengerStore
  let watch: MessengerWatch
  // A messenger that cannot create its DB or spool (read-only root, missing drop-in) answers 503
  // and reports itself off on /api/portal; the rest of the API still starts.
  try {
    store = new MessengerStore(dbPath, opts.now)
    if (store.permissionWarning) app.log.warn({ dbPath }, store.permissionWarning)
    const docWarning = approvalDocWarning()
    if (docWarning) app.log.warn(docWarning)
    try {
      fs.mkdirSync(wakeSpoolDir, { recursive: true, mode: 0o700 })
      fs.accessSync(wakeSpoolDir, fs.constants.W_OK)
      watch = new MessengerWatch(store, wakeSpoolDir, opts.now, opts.dashboardUrl ?? process.env.NAIA_DASHBOARD_PUBLIC_URL ?? 'http://localhost:3242', {
        adkRoot: root,
        channelReplyLang: opts.channelReplyLang,
        teamReplyLang: opts.teamReplyLang,
        teamDefaultLang: opts.teamDefaultLang,
        projectReplyLang: opts.projectReplyLang,
      })
      store.db.exec('CREATE TABLE IF NOT EXISTS messenger_upload_owners(attachment_id TEXT PRIMARY KEY REFERENCES attachments(id), author_id TEXT NOT NULL, author_kind TEXT NOT NULL, created_at INTEGER)')
      if (!store.db.prepare('PRAGMA table_info(messenger_upload_owners)').all().some((column:any)=>column.name==='created_at')) {
        // Earlier uploads have no time; give them a full grace period from this start.
        store.db.exec('ALTER TABLE messenger_upload_owners ADD COLUMN created_at INTEGER')
        store.db.prepare('UPDATE messenger_upload_owners SET created_at=? WHERE created_at IS NULL').run(now())
      }
    } catch (error) { store.close(); throw error }
  } catch (error: any) {
    app.log.warn({ code: error?.code, dbPath, wakeSpoolDir, message: String(error?.message ?? error) }, 'Messenger disabled: initialization failed (set NAIA_MESSENGER_DB to a writable path)')
    if (opts.status) opts.status.enabled = false
    const unavailable = async (_req: FastifyRequest, reply: any) => reply.code(503).send({ error: 'Messenger unavailable' })
    app.all('/', unavailable)
    app.all('/*', unavailable)
    return
  }
  const pairingVault = opts.pairingContext?.vault ?? new PendingTokenVault(now)
  opts.pairingContext?.setStore(store)
  const streams = new Set<{ shutdown: () => void; actorKind: 'human' | 'agent'; actorId: string }>()
  const stopStreams = () => {
    for (const entry of Array.from(streams)) {
      try { entry.shutdown() } catch {}
    }
    streams.clear()
  }
  const closeAgentStreamsForRole = (roleId: string) => {
    const target = roleId.toLowerCase()
    for (const entry of Array.from(streams)) {
      if (entry.actorKind === 'agent' && entry.actorId.toLowerCase() === target) {
        try { entry.shutdown() } catch {}
      }
    }
  }
  app.server.on('messengerShutdown', stopStreams)
  const attachmentDir = path.join(path.dirname(dbPath), 'attachments')
  const envQuota = Number(process.env.NAIA_MESSENGER_UPLOAD_QUOTA_BYTES)
  const uploadQuota = opts.uploadQuotaBytes ?? (Number.isSafeInteger(envQuota) && envQuota > 0 ? envQuota : DEFAULT_UPLOAD_QUOTA_BYTES)
  const removeOrphanUploads = () => {
    const stale = store.db.prepare('SELECT a.id,a.path FROM attachments a LEFT JOIN messenger_upload_owners o ON o.attachment_id=a.id WHERE a.message_id IS NULL AND COALESCE(o.created_at,0)<?').all(now()-ORPHAN_UPLOAD_MS) as any[]
    for (const file of stale) {
      try { fs.unlinkSync(String(file.path)) } catch (error:any) { if (error?.code !== 'ENOENT') { app.log.error(error,'Messenger orphan upload removal failed'); continue } }
      store.db.prepare('DELETE FROM messenger_upload_owners WHERE attachment_id=?').run(file.id)
      store.db.prepare('DELETE FROM attachments WHERE id=? AND message_id IS NULL').run(file.id)
    }
  }
  removeOrphanUploads()
  const displayName = (req: FastifyRequest): string | undefined => {
    const raw = req.headers[(process.env.NAIA_NOTE_USER_HEADER || 'x-ax-user').toLowerCase()]
    if (typeof raw !== 'string' || !raw || raw.includes(',')) return undefined
    try {
      const name = decodeURIComponent(raw).trim()
      return name && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name) ? name : undefined
    } catch { return undefined }
  }
  const identity = (req: FastifyRequest): AuthenticatedMessengerActor => {
    const token = req.headers['x-ax-agent-token']
    if (token !== undefined) {
      if (typeof token !== 'string' || !token || token.includes(',')) throw failure(401, 'Invalid agent token')
      const tokenPath = opts.tokensFile ?? process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
      let roles: Record<string, unknown> = {}
      try {
        if (!tokenPath) throw failure(503, 'Agent authentication unavailable')
        const parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw failure(503, 'Agent authentication unavailable')
        roles = parsed
      } catch (error: any) {
        if (error?.statusCode) throw error
        throw failure(503, 'Agent authentication unavailable')
      }
      const digest = crypto.createHash('sha256').update(token).digest('hex')
      if (!Object.prototype.hasOwnProperty.call(roles, digest)) throw failure(401, 'Invalid agent token')
      const parsed = parseAgentTokenEntry(roles[digest])
      return { id: parsed.role, kind: 'agent' as const, tokenHash: digest, ...(parsed.scope ? { scope: parsed.scope } : {}) }
    }
    const trust = (req as any).trust
    if (!trust?.trusted || !trust?.secretValid || (req.method !== 'GET' && !trust.originOk)) throw failure(403, 'Trusted dashboard required')
    // Only the dashboard writes x-naia-*, and it writes this mark only when the login gate's secret matched.
    if (req.headers['x-naia-gate-verified'] !== '1') throw failure(401, 'Login gate required')
    const account = req.headers['x-ax-account-key']
    if (typeof account !== 'string' || !ACCOUNT_KEY_RE.test(account)) throw failure(401, 'Human identity required')
    return {id:account,kind:'human' as const,name:displayName(req)}
  }
  // Per-token sliding-window rate limiter (rateLimitPerMin from the scoped token file).
  const rateBuckets = new Map<string, number[]>()
  const checkRateLimit = (who: AuthenticatedMessengerActor): number | null => {
    const limit = who.kind === 'agent' ? who.scope?.rateLimitPerMin ?? null : null
    if (limit === null || limit === undefined) return null
    const key = who.tokenHash ?? who.id
    let bucket = rateBuckets.get(key)
    if (!bucket) {
      bucket = []
      rateBuckets.set(key, bucket)
    }
    const nowMs = now()
    while (bucket.length > 0 && bucket[0] <= nowMs - 60_000) bucket.shift()
    if (bucket.length >= limit) {
      return Math.max(1, Math.ceil((bucket[0] + 60_000 - nowMs) / 1000))
    }
    bucket.push(nowMs)
    if (rateBuckets.size > 1000) {
      for (const [tokenKey, timestamps] of rateBuckets) {
        while (timestamps.length > 0 && timestamps[0] <= nowMs - 60_000) timestamps.shift()
        if (timestamps.length === 0) rateBuckets.delete(tokenKey)
      }
    }
    return null
  }
  app.addHook('preHandler', async (req, reply) => {
    const who = identity(req)
    ;(req as any).messengerActor = who
    if (who.kind === 'human' && who.name) store.rememberHumanName(who.id,who.name)
    const retryAfter = checkRateLimit(who)
    if (retryAfter !== null) {
      return reply.code(429).header('Retry-After', String(retryAfter)).send({ error: 'Rate limit exceeded', retry_after: retryAfter })
    }
    const routeUrl = req.routeOptions.url ?? ''
    const allowQueryFallback =
      routeUrl === '/stream' ||
      routeUrl.endsWith('/stream') ||
      routeUrl.includes('/attachments/') ||
      routeUrl.includes('/avatars/')
    const teamCtx = resolveTeamContext(req, {
      adkRoot: opts.adkRoot ?? root,
      dbPath,
      actorId: who.id,
      actorKind: who.kind,
      allowQueryFallback,
    })
    ;(req as any).teamCtx = teamCtx
    const reqTeamSlug = teamCtx?.teamSlug ?? null
    const params = req.params as any
    if (params?.id && !routeUrl.includes('/avatars/') && !routeUrl.includes('/groups/') && !routeUrl.includes('/ext-invites') && !routeUrl.includes('/ext-agents')) {
      // store.message() hides out-of-scope and pre-minCreatedAt rows, so resolve the raw
      // channel here: out-of-scope channels report 403, missing or pre-cutoff ids fall
      // through to the route handler's 404.
      const channelId = routeUrl.includes('/channels/') ? params.id :
        ((store.db.prepare('SELECT channel_id FROM messages WHERE id=?').get(params.id) as any)?.channel_id
          ?? (store.db.prepare('SELECT m.channel_id FROM attachments a JOIN messages m ON m.id=a.message_id WHERE a.id=?').get(params.id) as any)?.channel_id)
      if (channelId && !store.canAccess(channelId, who, reqTeamSlug)) throw failure(403,'Channel membership required')
    }
  })
  const actor = (req: FastifyRequest) => (req as any).messengerActor as AuthenticatedMessengerActor
  const assertNotScopedExternal = (req: FastifyRequest) => {
    if (isScopedExternal(actor(req))) throw failure(403, 'Forbidden for external agent')
  }
  const teamCtxOf = (req: FastifyRequest): ResolvedTeamContext | null => (req as any).teamCtx ?? null
  const teamSlugOf = (req: FastifyRequest): string | null => teamCtxOf(req)?.teamSlug ?? null
  const effectiveRootOf = (req: FastifyRequest): string => teamCtxOf(req)?.tenantRoot ?? (opts.adkRoot ?? root)
  const id = (req: FastifyRequest) => (req.params as any).id as string
  const publish = (type:string,data:unknown) => store.addEvent(type,data)
  const pushDispatcher = new MessengerPushDispatcher(store, {
    sender: opts.pushSender,
    publicKey: opts.vapidPublicKey,
    privateKey: opts.vapidPrivateKey,
    subject: opts.vapidSubject,
    logger: app.log,
  })
  const dispatchBackgroundPush = (message: ReturnType<typeof store.message>) => {
    if (!message) return
    void pushDispatcher.dispatchForMessage(message).catch((err) => {
      app.log.warn({ err: String((err as any)?.message ?? err), messageId: message.id }, 'Background web push dispatch failed')
    })
  }
  app.get('/me', async req => {
    const who = actor(req)
    // P1-1: optional visibility-floor probe for origin-context fetchers.
    // `?min_created_at=<ms>` declares the oldest history the caller wants.
    // A scoped token whose cutoff is newer (restricted range) answers 404
    // ORIGIN_AUTH_SCOPE_ERROR; an unrestricted caller gets a 200 fallback with
    // a null floor. Without the query the shape is byte-identical to legacy.
    const q = req.query as any
    const rawFloor = q?.min_created_at ?? q?.minCreatedAt
    let requestedFloor: number | null = null
    if (rawFloor !== undefined) {
      const text = Array.isArray(rawFloor) ? String(rawFloor[0] ?? '') : String(rawFloor ?? '')
      if (!/^\d{1,15}$/.test(text.trim())) throw failure(400, 'Invalid min_created_at')
      requestedFloor = Number(text.trim())
    }
    const scopeFloor = who.kind === 'agent' && who.scope && typeof who.scope.minCreatedAt === 'number' ? who.scope.minCreatedAt : null
    if (requestedFloor !== null && scopeFloor !== null && requestedFloor < scopeFloor) {
      throw failure(404, 'ORIGIN_AUTH_SCOPE_ERROR')
    }
    if (who.kind === 'agent' && who.scope) {
      // Scoped external agent: JSON-safe scope so the caller learns its own
      // channels, cutoff, rate limit, and mention aliases.
      const roleEntry = store.effectiveRoles().find((role) => role.id === who.id)
      return {
        id: who.id,
        kind: who.kind,
        external: who.scope.external ?? false,
        ...(who.scope.allowedChannels ? { allowedChannels: [...who.scope.allowedChannels].sort() } : {}),
        ...(rawFloor !== undefined ? {
          min_created_at: typeof who.scope.minCreatedAt === 'number' ? who.scope.minCreatedAt : null,
          minCreatedAt: typeof who.scope.minCreatedAt === 'number' ? who.scope.minCreatedAt : null,
        } : {}),
        ...(typeof who.scope.rateLimitPerMin === 'number' ? { rateLimitPerMin: who.scope.rateLimitPerMin } : {}),
        ...(roleEntry?.aliases?.length ? { aliases: [...roleEntry.aliases] } : {}),
      }
    }
    // Legacy shape: never expose the internal tokenHash.
    const { tokenHash: _tokenHash, scope: _scope, ...publicActor } = who
    return rawFloor !== undefined
      ? { ...publicActor, min_created_at: null, minCreatedAt: null }
      : publicActor
  })
  app.get('/channels', async req => store.channels(actor(req), teamSlugOf(req)))
  app.post('/dms', async (req, reply) => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid DM payload')
    const tsSlug = teamSlugOf(req)
    const trimmedPeerId = typeof body.peerId === 'string' ? body.peerId.trim() : ''
    const peerKind =
      body.peerKind === 'agent' || (body.peerKind === undefined && store.effectiveRoleIds().includes(trimmedPeerId))
        ? 'agent'
        : 'human'
    if (tsSlug && peerKind === 'human' && trimmedPeerId) {
      const members = listTeamMemberUserIds(dbPath, tsSlug)
      if (!members.has(trimmedPeerId.toLowerCase())) {
        throw failure(403, 'Target user is not a member of this team')
      }
    }
    const dm = store.openOrCreateDm(actor(req), body.peerId, body.peerKind, tsSlug)
    if (dm.created) {
      publish('channel', { action: 'created', channel_id: dm.id, channel: dm, team_slug: tsSlug })
    }
    return reply.code(dm.created ? 201 : 200).send(dm)
  })
  const singleStringParam = (q: any, key: string, maxLen: number): string | undefined => {
    const val = q?.[key]
    if (val === undefined) return undefined
    if (typeof val !== 'string') throw failure(400, `Invalid ${key}`)
    const trimmed = val.trim()
    return trimmed ? trimmed.slice(0, maxLen) : undefined
  }
  const parseMessageFilters = (q: any) => {
    if (q?.limit !== undefined && typeof q.limit !== 'string' && typeof q.limit !== 'number') {
      throw failure(400, 'Invalid limit')
    }
    const limit = q?.limit === undefined ? 50 : Number(q.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) throw failure(400, 'Invalid limit')
    const rawKind = singleStringParam(q, 'author_kind', 32)
    if (rawKind !== undefined && rawKind !== 'human' && rawKind !== 'agent') throw failure(400, 'Invalid author_kind')
    const authorId = singleStringParam(q, 'author_id', 128)
    const mentions = singleStringParam(q, 'mentions', 128)
    const before = singleStringParam(q, 'before', 64)
    const since = singleStringParam(q, 'since', 64)
    return {
      limit,
      authorKind: rawKind as 'human' | 'agent' | undefined,
      authorId,
      mentions,
      before,
      since,
      hasFilter: Boolean(rawKind || authorId || mentions || since),
    }
  }
  app.get('/messages', async req => {
    const q = req.query as any
    const filters = parseMessageFilters(q)
    const chSnake = singleStringParam(q, 'channel_id', 128)
    const chCamel = singleStringParam(q, 'channelId', 128)
    if (chSnake && chCamel && chSnake !== chCamel) throw failure(400, 'Conflicting channel_id and channelId')
    const rawChannelId = chSnake ?? chCamel
    return {
      messages: store.listMessagesFiltered(actor(req), {
        channelId: rawChannelId,
        authorKind: filters.authorKind,
        authorId: filters.authorId,
        mentions: filters.mentions,
        before: filters.before,
        since: filters.since,
        limit: filters.limit,
        teamSlug: teamSlugOf(req),
      }),
    }
  })
  const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/
  const strictStringParam = (q: any, key: string, maxLen: number): string | undefined => {
    const val = q?.[key]
    if (val === undefined) return undefined
    if (typeof val !== 'string') throw failure(400, `Invalid ${key}`)
    const trimmed = val.trim()
    if (!trimmed) return undefined
    if (trimmed.length > maxLen) throw failure(400, `Invalid ${key}`)
    return trimmed
  }
  const parseEpochMsParam = (q: any, key: string): { ts: number; id?: string } | undefined => {
    const val = q?.[key]
    if (val === undefined) return undefined
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0) throw failure(400, `Invalid ${key}`)
      return { ts: Math.trunc(val) }
    }
    const raw = strictStringParam(q, key, 128)
    if (raw === undefined) return undefined
    if (/^\d{1,15}$/.test(raw)) return { ts: Number(raw) }
    const composite = /^(\d{1,15}):([A-Za-z0-9_-]{1,64})$/.exec(raw)
    if (composite) return { ts: Number(composite[1]), id: composite[2] }
    if (ISO_TIMESTAMP_RE.test(raw)) {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed) && parsed >= 0) return { ts: parsed }
    }
    throw failure(400, `Invalid ${key}`)
  }
  const parseCompositeCursorParam = (q: any, key: string): { ts: number; id: string } | undefined => {
    const raw = strictStringParam(q, key, 128)
    if (raw === undefined) return undefined
    const m = /^(\d{1,15}):([A-Za-z0-9_-]{1,64})$/.exec(raw)
    if (!m) throw failure(400, `Invalid ${key}`)
    return { ts: Number(m[1]), id: m[2] }
  }
  app.get('/timeline', async req => {
    const q = req.query as any
    if (q?.limit !== undefined && typeof q.limit !== 'string' && typeof q.limit !== 'number') {
      throw failure(400, 'Invalid limit')
    }
    const limit = q?.limit === undefined ? 50 : Number(q.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TIMELINE_LIMIT) {
      throw failure(400, 'Invalid limit')
    }
    const sinceParsed = parseEpochMsParam(q, 'since')
    const beforeParsed = parseEpochMsParam(q, 'before')
    const cursorParsed = parseCompositeCursorParam(q, 'cursor')
    const rawKind = strictStringParam(q, 'author_kind', 32)
    if (rawKind !== undefined && rawKind !== 'human' && rawKind !== 'agent') {
      throw failure(400, 'Invalid author_kind')
    }
    const rawOrder = strictStringParam(q, 'order', 16)
    if (rawOrder !== undefined && rawOrder !== 'asc' && rawOrder !== 'desc') {
      throw failure(400, 'Invalid order')
    }
    const order = (rawOrder as 'asc' | 'desc' | undefined) ?? 'desc'
    const rawExcludeDeleted = strictStringParam(q, 'exclude_deleted', 16)
    let excludeDeleted = true
    if (rawExcludeDeleted !== undefined) {
      if (rawExcludeDeleted === 'true' || rawExcludeDeleted === '1') excludeDeleted = true
      else if (rawExcludeDeleted === 'false' || rawExcludeDeleted === '0') excludeDeleted = false
      else throw failure(400, 'Invalid exclude_deleted')
    }
    const chSnake = strictStringParam(q, 'channel_id', 128)
    const chCamel = strictStringParam(q, 'channelId', 128)
    if (chSnake && chCamel && chSnake !== chCamel) throw failure(400, 'Conflicting channel_id and channelId')
    const rawChannelId = chSnake ?? chCamel

    let since = sinceParsed?.ts
    let sinceId = sinceParsed?.id
    let before = beforeParsed?.ts
    let beforeId = beforeParsed?.id
    if (cursorParsed) {
      if (order === 'desc') {
        if (before !== undefined) throw failure(400, 'Conflicting cursor and before')
        before = cursorParsed.ts
        beforeId = cursorParsed.id
      } else {
        if (since !== undefined) throw failure(400, 'Conflicting cursor and since')
        since = cursorParsed.ts
        sinceId = cursorParsed.id
      }
    }

    return store.listTimelineMessages(actor(req), {
      limit,
      since,
      sinceId,
      before,
      beforeId,
      authorKind: rawKind as 'human' | 'agent' | undefined,
      channelId: rawChannelId,
      excludeDeleted,
      order,
      teamSlug: teamSlugOf(req),
    })
  })
  app.get('/messages/search', async req => {
    const q = req.query as any
    const query = typeof q?.q === 'string' ? q.q : ''
    const channelId = typeof q?.channelId === 'string' && q.channelId.trim() ? q.channelId.trim() : undefined
    const limit = q?.limit === undefined ? undefined : Number(q.limit)
    const results = store.searchMessages(actor(req), { query, channelId, limit, teamSlug: teamSlugOf(req) })
    return { results }
  })
  app.get('/messages/:id', async req => {
    const who = actor(req)
    const msg = store.message(id(req), who)
    if (!msg || !store.canAccess(msg.channel_id, who, teamSlugOf(req))) throw failure(404, 'Message not found')
    return msg
  })
  app.get('/mentions', async req => {
    const q = req.query as any
    const unreadOnly = q?.unreadOnly === 'true' || q?.unreadOnly === '1'
    const limit = q?.limit === undefined ? undefined : Number(q.limit)
    const mentions = store.listMentions(actor(req), { unreadOnly, limit, teamSlug: teamSlugOf(req) })
    return { mentions }
  })
  app.get('/push/public-key', async req => {
    actor(req)
    return { publicKey: pushDispatcher.getPublicKey() }
  })
  app.post('/push/subscriptions', async (req, reply) => {
    const who = actor(req)
    if (who.kind !== 'human') throw failure(403, 'Human session required')
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid push subscription payload')
    const { subscription, created } = store.upsertPushSubscription(who.id, {
      endpoint: body.endpoint,
      keys: body.keys,
      deviceLabel: body.deviceLabel,
    })
    return reply.code(created ? 201 : 200).send(subscription)
  })
  app.get('/push/subscriptions', async req => {
    return { subscriptions: store.listPushSubscriptions(actor(req).id) }
  })
  app.delete('/push/subscriptions', async req => {
    const body = req.body as any
    if (!body || typeof body !== 'object' || typeof body.endpoint !== 'string') {
      throw failure(400, 'Invalid push subscription delete payload')
    }
    return { ok: true, ...store.deletePushSubscription(actor(req).id, body.endpoint) }
  })
  app.post('/channels', async (req, reply) => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid channel payload')
    const tsSlug = teamSlugOf(req)
    const created = store.createChannel({ id: body.id, name: body.name, visibility: body.visibility, owner_agent_id: body.owner_agent_id, category: body.category }, actor(req), tsSlug)
    publish('channel', { action: 'created', channel_id: created.id, channel: created, team_slug: tsSlug })
    return reply.code(201).send(created)
  })
  app.post('/channels/reorder', async req => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid reorder payload')
    const tsSlug = teamSlugOf(req)
    const channels = store.reorderChannels(actor(req), body.order, tsSlug)
    publish('channels_reordered', { order: body.order, team_slug: tsSlug })
    return { channels }
  })
  app.patch('/channels/:id', async req => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid channel payload')
    const tsSlug = teamSlugOf(req)
    const updated = store.updateChannel(id(req), { name: body.name, visibility: body.visibility, owner_agent_id: body.owner_agent_id, category: body.category }, actor(req), tsSlug)
    publish('channel', { action: 'updated', channel_id: updated.id, channel: updated, team_slug: tsSlug })
    return updated
  })
  app.delete('/channels/:id', async req => {
    assertNotScopedExternal(req)
    const tsSlug = teamSlugOf(req)
    const result = store.deleteChannel(actor(req), id(req), tsSlug)
    publish('channel_deleted', { id: result.id, channel_id: result.id, team_slug: tsSlug })
    return result
  })
  app.get('/channels/:id/members', async req => {
    return { members: store.listChannelMembers(id(req), actor(req), teamSlugOf(req)) }
  })
  app.post('/channels/:id/members', async (req, reply) => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid member payload')
    const tsSlug = teamSlugOf(req)
    const targetKind = body.memberKind === 'agent' ? 'agent' : 'human'
    if (tsSlug && targetKind === 'human' && typeof body.memberId === 'string' && body.memberId.trim()) {
      const members = listTeamMemberUserIds(dbPath, tsSlug)
      if (!members.has(body.memberId.trim().toLowerCase())) {
        throw failure(403, 'Target user is not a member of this team')
      }
    }
    const member = store.addChannelMember(id(req), { memberId: body.memberId, memberKind: body.memberKind, role: body.role }, actor(req), tsSlug)
    publish('channel_member', { action: 'added', channel_id: id(req), member, team_slug: tsSlug })
    return reply.code(201).send(member)
  })
  app.delete('/channels/:id/members/:memberId', async req => {
    assertNotScopedExternal(req)
    const params = req.params as any
    const q = req.query as any
    const tsSlug = teamSlugOf(req)
    const result = store.removeChannelMember(id(req), { memberId: params.memberId, memberKind: q?.memberKind }, actor(req), tsSlug)
    publish('channel_member', { action: 'removed', channel_id: id(req), memberId: result.memberId, memberKind: result.memberKind, team_slug: tsSlug })
    return result
  })
  app.get('/channels/:id/pins', async req => {
    return { pins: store.listChannelPins(actor(req), id(req), teamSlugOf(req)) }
  })
  app.post('/channels/:id/pins/:messageId', async req => {
    const params = req.params as any
    const tsSlug = teamSlugOf(req)
    const pin = store.pinMessage(actor(req), id(req), String(params.messageId), tsSlug)
    publish('pin_updated', { channel_id: id(req), message_id: pin.message_id, action: 'pinned', pin, team_slug: tsSlug })
    return pin
  })
  app.delete('/channels/:id/pins/:messageId', async req => {
    const params = req.params as any
    const tsSlug = teamSlugOf(req)
    const result = store.unpinMessage(actor(req), id(req), String(params.messageId), tsSlug)
    publish('pin_updated', { channel_id: id(req), message_id: result.message_id, action: 'unpinned', team_slug: tsSlug })
    return result
  })
  // The roles @mentions and DMs reach, so the dashboard offers the same list the server wakes.
  app.get('/roles', async req => {
    const who = actor(req)
    const roles = store.effectiveRoles()
    if (isScopedExternal(who)) {
      // Scoped external agents see only themselves: the internal roster is not leaked.
      const own = roles.find((role) => role.id === who.id)
      return {
        roles: [{ id: who.id, label: own?.label ?? who.id, ...(own?.aliases?.length ? { aliases: [...own.aliases] } : {}) }],
        assistantRoleId: null,
      }
    }
    return { roles, assistantRoleId: messengerAssistantRoleId(process.env, roles, resolveCompanyAssistantRoleId(effectiveRootOf(req))) }
  })
  const seedGroupDocsIndex = (handle: string, name: string, targetRoot?: string) => {
    const baseRoot = targetRoot ?? opts.adkRoot ?? root
    if (!baseRoot) return
    const docsDir = path.join(baseRoot, 'docs')
    try {
      fs.mkdirSync(docsDir, { recursive: true })
      const docsReal = fs.realpathSync(docsDir)
      const dirName = handle.normalize('NFC').toLowerCase()
      if (!dirName || dirName === '.' || dirName === '..' || dirName.includes('/') || dirName.includes('\\')) return
      const targetDir = path.join(docsReal, dirName)
      if (!targetDir.startsWith(`${docsReal}${path.sep}`)) return
      if (fs.existsSync(targetDir)) {
        const st = fs.lstatSync(targetDir)
        if (st.isSymbolicLink() || !st.isDirectory()) return
      } else {
        fs.mkdirSync(targetDir, { mode: 0o755 })
      }
      const targetDirReal = fs.realpathSync(targetDir)
      if (!targetDirReal.startsWith(`${docsReal}${path.sep}`)) return
      const indexFile = path.join(targetDirReal, 'index.md')
      const content = `# ${name} 문서함\n\n- 그룹: \`@${handle}\`\n- 이 문서함에서 팀 문서를 작성하고 관리합니다.\n`
      const fd = fs.openSync(
        indexFile,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o644,
      )
      try {
        fs.writeFileSync(fd, content, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // Best-effort non-overwriting seed (EEXIST / ELOOP safely ignored)
    }
  }
  const loadProtectedHandles = (targetRoot?: string): Set<string> => {
    const baseRoot = targetRoot ?? opts.adkRoot ?? root
    return baseRoot ? loadProtectedGroupHandlesFromRoot(baseRoot) : new Set<string>(['base'])
  }
  app.get('/groups', async req => {
    assertNotScopedExternal(req)
    return { groups: store.listGroups(actor(req), teamSlugOf(req)) }
  })
  app.post('/groups', async (req, reply) => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid group payload')
    const tsSlug = teamSlugOf(req)
    const effRoot = effectiveRootOf(req)
    if (tsSlug && Array.isArray(body.members)) {
      const teamMembers = listTeamMemberUserIds(dbPath, tsSlug)
      for (const m of body.members) {
        if (m && typeof m === 'object' && m.member_kind === 'human' && typeof m.member_id === 'string' && m.member_id.trim()) {
          if (!teamMembers.has(m.member_id.trim().toLowerCase())) {
            throw failure(403, 'Target user is not a member of this team')
          }
        }
      }
    }
    const group = store.createGroup(
      {
        handle: body.handle,
        name: body.name,
        members: body.members,
        has_docs_box: body.has_docs_box,
        visibility: body.visibility,
        master_agent_id: body.master_agent_id,
      },
      actor(req),
      { protectedHandles: loadProtectedHandles(effRoot), teamSlug: tsSlug },
    )
    if (group.has_docs_box) seedGroupDocsIndex(group.handle, group.name, effRoot)
    publish('group_updated', { action: 'created', group, team_slug: tsSlug })
    return reply.code(201).send(group)
  })
  app.patch('/groups/:id', async req => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid group payload')
    const tsSlug = teamSlugOf(req)
    const effRoot = effectiveRootOf(req)
    const group = store.updateGroup(
      id(req),
      {
        handle: body.handle,
        name: body.name,
        has_docs_box: body.has_docs_box,
        visibility: body.visibility,
        master_agent_id: body.master_agent_id,
      },
      actor(req),
      { protectedHandles: loadProtectedHandles(effRoot), teamSlug: tsSlug },
    )
    if (group.has_docs_box) seedGroupDocsIndex(group.handle, group.name, effRoot)
    publish('group_updated', { action: 'updated', group, team_slug: tsSlug })
    return group
  })
  app.delete('/groups/:id', async req => {
    assertNotScopedExternal(req)
    const tsSlug = teamSlugOf(req)
    const result = store.deleteGroup(id(req), actor(req), tsSlug)
    publish('group_updated', { action: 'deleted', group_id: result.id, team_slug: tsSlug })
    return result
  })
  app.post('/groups/:id/members', async (req, reply) => {
    assertNotScopedExternal(req)
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid group member payload')
    const tsSlug = teamSlugOf(req)
    if (tsSlug && body.member_kind === 'human' && typeof body.member_id === 'string' && body.member_id.trim()) {
      const teamMembers = listTeamMemberUserIds(dbPath, tsSlug)
      if (!teamMembers.has(body.member_id.trim().toLowerCase())) {
        throw failure(403, 'Target user is not a member of this team')
      }
    }
    const member = store.addGroupMember(id(req), { member_id: body.member_id, member_kind: body.member_kind }, actor(req), tsSlug)
    publish('group_updated', { action: 'member_added', group_id: id(req), member, team_slug: tsSlug })
    return reply.code(201).send(member)
  })
  app.delete('/groups/:id/members/:memberId', async req => {
    assertNotScopedExternal(req)
    const params = req.params as any
    const q = req.query as any
    const tsSlug = teamSlugOf(req)
    const result = store.removeGroupMember(id(req), String(params.memberId), actor(req), typeof q?.member_kind === 'string' ? q.member_kind : undefined, tsSlug)
    publish('group_updated', { action: 'member_removed', group_id: id(req), member_id: result.member_id, team_slug: tsSlug })
    return result
  })
  app.get('/threads', async req => {
    return { threads: store.listAccessibleThreads(actor(req), teamSlugOf(req)) }
  })
  app.get('/channels/:id/threads', async req => {
    return { threads: store.listChannelThreads(actor(req), id(req), teamSlugOf(req)) }
  })
  app.get('/channels/:id/threads/:rootId/messages', async req => {
    const params = req.params as any
    const q = req.query as any
    const limit = q?.limit === undefined ? 200 : Number(q.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > Math.max(MAX_LIST_LIMIT, 200)) throw failure(400, 'Invalid limit')
    // P1-1: saturated threads (630+ messages) page with `before` (older) and
    // `since` (newer) cursors instead of truncating at the limit.
    const before = singleStringParam(q, 'before', 64)
    const since = singleStringParam(q, 'since', 64)
    return store.threadMessages(id(req), String(params.rootId), actor(req), limit, teamSlugOf(req), { before, since })
  })
  const enforceAgentPostGuard = (req: FastifyRequest, who: { kind: string }, content: string) => {
    if (who.kind !== 'agent') return
    const guardHeader = typeof req.headers['x-ax-post-guard'] === 'string' ? req.headers['x-ax-post-guard'].trim().toLowerCase() : ''
    const disabledByOpt = opts.postGuard?.enabled === false
    const disabledByEnv = /^(0|false|off)$/i.test((process.env.NAIA_MESSENGER_POST_GUARD ?? '').trim())
    const guardEnforced = guardHeader === 'enforce' || (!disabledByOpt && !disabledByEnv)
    if (!guardEnforced) return
    let violations: string[]
    try {
      violations = evaluateAgentPostGuard(content, opts.postGuard)
    } catch (err: any) {
      throw failure(500, `Post guard policy error: ${String(err?.message ?? err)}`)
    }
    if (violations.length > 0) {
      throw failure(422, `Post guard blocked message: ${violations.join('; ')}`)
    }
  }
  app.post('/channels/:id/threads', async (req, reply) => {
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid thread payload')
    const who = actor(req)
    const tsSlug = teamSlugOf(req)
    if (typeof body.title === 'string' && body.title) enforceAgentPostGuard(req, who, body.title)
    if (typeof body.body === 'string' && body.body) enforceAgentPostGuard(req, who, body.body)
    const { message, thread } = store.createChannelThread(id(req), who, {
      title: body.title,
      body: body.body,
      owner_agent_id: body.owner_agent_id,
    }, tsSlug)
    watch.onMessage(message)
    const result = store.message(message.id, actor(req))!
    publish('message', result)
    publish('thread_created', { channel_id: result.channel_id, team_slug: tsSlug, thread, message: result })
    dispatchBackgroundPush(result)
    return reply.code(201).send({ thread, message: result })
  })
  app.patch('/channels/:id/threads/:rootId', async req => {
    const body = req.body as any
    if (!body || typeof body !== 'object') throw failure(400, 'Invalid thread payload')
    const who = actor(req)
    const tsSlug = teamSlugOf(req)
    if (typeof body.title === 'string' && body.title) enforceAgentPostGuard(req, who, body.title)
    const params = req.params as any
    const thread = store.updateChannelThread(id(req), String(params.rootId), {
      owner_agent_id: body.owner_agent_id,
      title: body.title,
    }, who, tsSlug)
    publish('thread_updated', { id: thread.id, channel_id: thread.channel_id, title: thread.title, owner_agent_id: thread.owner_agent_id, thread, team_slug: tsSlug })
    return { thread }
  })
  app.delete('/channels/:id/threads/:rootId', async req => {
    const params = req.params as any
    const tsSlug = teamSlugOf(req)
    const result = store.deleteChannelThread(actor(req), id(req), String(params.rootId), tsSlug)
    publish('thread_deleted', { id: result.id, channel_id: result.channel_id, team_slug: tsSlug })
    return result
  })
  app.get('/channels/:id/messages', async req => {
    const q = req.query as any
    const filters = parseMessageFilters(q)
    const tsSlug = teamSlugOf(req)
    if (filters.hasFilter) {
      return {
        messages: store.listMessagesFiltered(actor(req), {
          channelId: id(req),
          authorKind: filters.authorKind,
          authorId: filters.authorId,
          mentions: filters.mentions,
          before: filters.before,
          since: filters.since,
          limit: filters.limit,
          teamSlug: tsSlug,
        }),
      }
    }
    // P1-1: plain channel history also honors the `since` cursor (with
    // `explicit_thread_reply_count` on every message) for saturated channels.
    return {messages:store.messages(id(req),actor(req),filters.before,filters.limit,tsSlug,filters.since)}
  })
  app.post('/channels/:id/messages', {bodyLimit: 1024*1024}, async (req, reply) => {
    const body = req.body as any
    if (
      !body ||
      typeof body.body !== 'string' ||
      (body.reply_to_id !== undefined && typeof body.reply_to_id !== 'string') ||
      (body.thread_root_id !== undefined && typeof body.thread_root_id !== 'string') ||
      (body.txn_id !== undefined && (typeof body.txn_id !== 'string' || !SAFE_BRIDGE_ID_RE.test(body.txn_id))) ||
      (body.task_id !== undefined && (typeof body.task_id !== 'string' || !SAFE_BRIDGE_ID_RE.test(body.task_id)))
    ) throw failure(400,'Invalid message')
    const who = actor(req)
    enforceAgentPostGuard(req, who, body.body)
    if (body.txn_id) {
      const existing = store.findMessageByTxn(id(req), actor(req), body.txn_id)
      if (existing) {
        reply.header('x-messenger-existed', '1')
        return existing
      }
    }
    if (body.attachment_ids !== undefined) {
      if (!Array.isArray(body.attachment_ids) || body.attachment_ids.length > 20 || body.attachment_ids.some((value:unknown)=>typeof value !== 'string')) throw failure(400,'Invalid attachments')
      for (const attachmentId of body.attachment_ids) {
        const owner = store.db.prepare('SELECT o.*,a.message_id FROM messenger_upload_owners o JOIN attachments a ON a.id=o.attachment_id WHERE attachment_id=?').get(attachmentId) as any
        if (!owner || owner.author_id !== actor(req).id || owner.author_kind !== actor(req).kind || owner.message_id) throw failure(403,'Unattached upload owner required')
      }
    }
    // A revised approval may name the pending cards it replaces; each id is a
    // bare message id, an `approval:<id>`, or a plan code (max 20, 128 chars).
    let supersedeIds: string[] | undefined;
    if (body.supersede_message_ids !== undefined) {
      if (!Array.isArray(body.supersede_message_ids) || body.supersede_message_ids.length > 20) throw failure(400, 'Invalid supersede_message_ids');
      supersedeIds = [];
      for (const item of body.supersede_message_ids) {
        if (typeof item !== 'string') throw failure(400, 'Invalid supersede_message_ids');
        const trimmed = item.trim();
        if (!trimmed || trimmed.length > 128) throw failure(400, 'Invalid supersede_message_ids');
        if (!supersedeIds.includes(trimmed)) supersedeIds.push(trimmed);
      }
    }
    // A message may be attachments only; the uploads were checked above.
    const { message, existed, resolvedApproval, withdrawnApprovals } = store.createMessageWithStatus(
      id(req),
      actor(req),
      body.body,
      body.reply_to_id,
      (body.attachment_ids?.length ?? 0) > 0,
      {
        threadRootId: body.thread_root_id,
        txnId: body.txn_id,
        taskId: body.task_id,
        attachmentIds: body.attachment_ids,
        ...(supersedeIds !== undefined ? { supersedeIds } : {}),
      },
    )
    if (existed) {
      reply.header('x-messenger-existed', '1')
      return message
    }
    watch.onMessage(message)
    const result = store.message(message.id,actor(req))!
    publish('message',result)
    dispatchBackgroundPush(result)
    if (opts.pushNotifier) {
      const ch = store.db
        .prepare('SELECT id, name, kind, visibility, team_slug FROM channels WHERE id=? AND deleted_at IS NULL')
        .get(result.channel_id) as { id: string; name: string; kind: string; visibility: string; team_slug?: string | null } | undefined
      if (ch) {
        const chTeamSlug = typeof ch.team_slug === 'string' && ch.team_slug ? ch.team_slug : null
        const tenantMembers = chTeamSlug ? listTeamMemberUserIds(dbPath, chTeamSlug) : null
        const targets = new Set<string>()
        const authorLower = result.author_id.toLowerCase()
        const memberRows = store.db
          .prepare('SELECT member_id FROM channel_members WHERE channel_id=?')
          .all(result.channel_id) as Array<{ member_id: string }>
        const memberIds = new Set(memberRows.map((r) => String(r.member_id)))
        const memberIdsLower = new Set(memberRows.map((r) => String(r.member_id).toLowerCase()))

        if (ch.kind === 'dm') {
          for (const memberId of memberIds) {
            const lower = memberId.toLowerCase()
            if (lower === authorLower) continue
            if (tenantMembers && !tenantMembers.has(lower)) continue
            targets.add(memberId)
          }
        }
        for (const mentioned of extractMentions(result.body, store.effectiveRoles())) {
          if (mentioned === authorLower) continue
          if (ch.visibility === 'private' || ch.kind === 'dm') {
            if (!memberIdsLower.has(mentioned)) continue
          }
          if (tenantMembers && !tenantMembers.has(mentioned)) continue
          targets.add(mentioned)
        }
        for (const group of store.listGroups(undefined, chTeamSlug)) {
          if (!matchesGroupMention(result.body, group)) continue
          for (const gm of group.members) {
            const memberLower = gm.member_id.toLowerCase()
            if (memberLower === authorLower) continue
            if (!store.canAccess(result.channel_id, { id: gm.member_id, kind: gm.member_kind }, chTeamSlug)) continue
            if (tenantMembers && gm.member_kind === 'human' && !tenantMembers.has(memberLower)) continue
            targets.add(gm.member_id)
          }
        }
        if (targets.size > 0) {
          const subs = store.listRawPushSubscriptionsForActors(Array.from(targets))
          const payload: PushNotificationPayload = {
            title: ch.kind === 'dm' ? `DM from ${result.author_id}` : `#${ch.name} (${result.author_id})`,
            body: result.body.slice(0, 200),
            channelId: result.channel_id,
            messageId: result.id,
            author: result.author_id,
          }
          for (const sub of subs) {
            Promise.resolve()
              .then(() => opts.pushNotifier!.send(sub, payload))
              .catch((err) => {
                app.log.warn({ err: String((err as any)?.message ?? err), endpoint: sub.endpoint }, 'Web push notification failed')
              })
          }
        }
      }
    }
    const codes = extractApprovalCodes(result.body, isApprovalForm(result.body))
    if (codes && !result.approval) {
      const form = store.db.prepare('SELECT a.message_id FROM approvals a JOIN messages m ON m.id=a.message_id WHERE m.channel_id=? AND m.author_id=? AND m.author_kind=? AND a.plan_code=? AND a.step_code=? ORDER BY m.id DESC LIMIT 1').get(result.channel_id,result.author_id,result.author_kind,codes.planCode,codes.stepCode)
      if (form) publish('approval',store.message(String(form.message_id),actor(req)))
    }
    if (resolvedApproval) {
      const who = actor(req)
      const approvalMsg = store.message(resolvedApproval.messageId, who)
      if (approvalMsg) publish('approval', approvalMsg)
      try {
        await appendDecisionAudit(effectiveRootOf(req), messengerApprovalAuditEntry({
          messageId: resolvedApproval.messageId,
          body: resolvedApproval.body,
          planCode: resolvedApproval.planCode,
          stepCode: resolvedApproval.stepCode,
          action: resolvedApproval.decision,
          outcome: resolvedApproval.decision === 'approve' ? 'approved' : 'rejected',
          actor: who.id,
          via: 'messenger-text',
        }), process.env, teamSlugOf(req))
      } catch (error) {
        app.log.warn(
          { messageId: resolvedApproval.messageId, error: String((error as any)?.message ?? error) },
          'Messenger text approval audit mirror failed',
        )
      }
    }
    // A revised request withdraws the requester's earlier pending cards: push
    // each one off the pending list and mirror the take-back in the audit log.
    const withdrawn = withdrawnApprovals ?? []
    for (const w of withdrawn) {
      const withdrawnMsg = store.message(w.messageId, who)
      if (withdrawnMsg) publish('approval', withdrawnMsg)
      try {
        await appendDecisionAudit(effectiveRootOf(req), messengerApprovalAuditEntry({
          messageId: w.messageId,
          body: w.body,
          planCode: w.planCode,
          stepCode: w.stepCode,
          action: 'withdraw',
          outcome: 'withdrawn',
          actor: who.id,
          via: 'messenger-supersede',
          comment: `superseded by ${message.id}`,
        }), process.env, teamSlugOf(req))
      } catch (error) {
        app.log.warn(
          { messageId: w.messageId, error: String((error as any)?.message ?? error) },
          'Messenger supersede audit mirror failed',
        )
      }
    }
    return withdrawn.length > 0 ? { ...result, withdrawn_approval_ids: withdrawn.map((w) => w.messageId) } : result
  })
  app.patch('/messages/:id', async req => {
    const body = req.body as any
    if (!body || typeof body !== 'object' || typeof body.body !== 'string') throw failure(400, 'Invalid message body')
    const who = actor(req)
    enforceAgentPostGuard(req, who, body.body)
    const updated = store.editMessage(who, id(req), body.body, teamSlugOf(req))
    publish('message_updated', updated)
    return updated
  })
  app.delete('/messages/:id', async req => {
    const deleted = store.deleteMessage(actor(req), id(req), teamSlugOf(req))
    publish('message_deleted', deleted)
    return deleted
  })
  app.post('/messages/:id/reactions', async req => {
    const emoji = (req.body as any)?.emoji
    if (typeof emoji !== 'string') throw failure(400,'Invalid emoji')
    store.react(id(req),actor(req),emoji)
    const message = store.message(id(req),actor(req))
    publish('reaction',message); return message
  })
  app.delete('/messages/:id/reactions', async req => {
    const emoji = (req.query as any)?.emoji
    if (typeof emoji !== 'string') throw failure(400,'Invalid emoji')
    store.react(id(req),actor(req),emoji,true)
    const message = store.message(id(req),actor(req))
    publish('reaction',message); return message
  })
  app.post('/channels/:id/read', async req => {
    const last = (req.body as any)?.last_message_id
    if (typeof last !== 'string') throw failure(400,'Invalid read cursor')
    store.markRead(id(req),actor(req),last)
    const data = {channel_id:id(req),reader_id:actor(req).id,reader_kind:actor(req).kind,last_message_id:last}
    publish('read',data); return data
  })
  app.post('/channels/:id/threads/:rootId/read', async req => {
    const params = req.params as any
    const rootId = String(params.rootId)
    const last = (req.body as any)?.last_message_id
    if (typeof last !== 'string' || !last.trim()) throw failure(400, 'Invalid read cursor')
    store.markThreadRead(id(req), rootId, actor(req), last, teamSlugOf(req))
    return {
      channel_id: id(req),
      thread_root_id: rootId,
      reader_id: actor(req).id,
      reader_kind: actor(req).kind,
      last_message_id: last,
    }
  })
  app.post('/approvals/:id', async (req, reply) => {
    const who = actor(req)
    if (who.kind !== 'human') throw failure(403,'Human approval required')
    const decision = (req.body as any)?.decision
    if (decision !== 'approve' && decision !== 'reject') throw failure(400,'Invalid decision')
    // 모바일에서 스치기만 해도 승인되지 않도록, 승인(approve)은 승인 코드를 직접 보내야 한다. 거절은 그대로.
    if (decision === 'approve') {
      const target = store.message(id(req),who)
      if (target?.approval && target.approval.status === 'pending' && !approvalCodeMatches(target.approval,(req.body as any)?.code)) throw failure(400,'Approval code required')
    }
    const auditRoot = effectiveRootOf(req)
    const auditTeamSlug = teamSlugOf(req)
    // 영구 감사 미러가 쓰기 가능해야 해결을 커밋한다(fail closed).
    // 200은 감사 기록이 디스크에 남은 해결에만 돌려준다.
    try {
      assertDecisionAuditWritable(auditRoot, process.env, auditTeamSlug)
    } catch (error: any) {
      return reply.code(error?.statusCode ?? 503).send({ error: 'Audit log unavailable' })
    }
    // 이미 결정된 승인(409)인데 감사 기록에 없으면 여기서 멱등하게
    // 채운 뒤 409를 돌려준다: 커밋 뒤 쓰기 실패(500) 뒤의 재시도가
    // DB 제거 전에 영구 기록을 살린다(best-effort).
    let result: ReturnType<typeof store.decideApproval>
    try {
      result = store.decideApproval(id(req),who,decision)
    } catch (error: any) {
      if (error?.statusCode === 409) {
        try {
          await backfillApprovalAuditForMessage(auditRoot, id(req), process.env, dbPath, auditTeamSlug)
        } catch {}
      }
      throw error
    }
    publish('approval',result.message)
    // 버튼 결정은 채널에 글을 남기지 않으므로 카드를 올린 에이전트를 여기서 깨운다. 깨움 실패가 결정을 되돌리지는 않는다.
    try { watch.onApprovalDecided(result.message as any) } catch (error) { app.log.warn({ messageId: id(req), error: String((error as any)?.message ?? error) }, 'Approval wake failed') }
    // 메신저 쪽 해결도 영구 감사 기록에 비춘다. DB가 나중에 없어져도
    // /api/portal/decisions history에 남는다. 커밋 뒤 쓰기가 실패하면
    // 200을 속이지 않고 500으로 알린다.
    try {
      const approval = (result.message as any)?.approval
      await appendDecisionAudit(auditRoot, messengerApprovalAuditEntry({
        messageId: id(req),
        body: String((result.message as any)?.body ?? ''),
        planCode: String(approval?.plan_code ?? ''),
        stepCode: String(approval?.step_code ?? ''),
        action: decision,
        outcome: decision === 'approve' ? 'approved' : 'rejected',
        actor: who.id,
        via: 'messenger',
      }), process.env, auditTeamSlug)
    } catch (error) {
      app.log.warn({ messageId: id(req), error: String((error as any)?.message ?? error) }, 'Messenger audit mirror failed')
      return reply.code(500).send({ error: 'Audit log unavailable' })
    }
    return result.message
  })
  app.post('/approvals/:id/withdraw', async req => {
    const who = actor(req)
    const rawId = String((req.params as any)?.id ?? '').trim()
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any
    const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 2000) : undefined
    const resolveByPlanCode = (code: string): string | undefined => {
      const trimmed = code.trim()
      if (!trimmed) return undefined
      const params: Array<string> = who.kind === 'agent' ? [trimmed, who.id, who.kind] : [trimmed]
      const rows = store.db.prepare(
        `SELECT a.message_id AS messageId FROM approvals a JOIN messages m ON m.id=a.message_id WHERE a.plan_code=? AND m.deleted_at IS NULL ORDER BY (a.status='pending') DESC${who.kind === 'agent' ? ', (m.author_id=? AND m.author_kind=?) DESC' : ''}, a.message_id DESC LIMIT 1`,
      ).all(...params) as any[]
      return rows.length > 0 ? String(rows[0].messageId) : undefined
    }
    let messageId: string | undefined
    if (rawId.startsWith('approval:')) {
      messageId = rawId.slice('approval:'.length).trim() || undefined
    } else if (rawId.startsWith('channel-approval:')) {
      messageId = resolveByPlanCode(rawId.slice('channel-approval:'.length).trim())
    } else if (/^01[0-9A-Za-z]{20,30}$/.test(rawId)) {
      messageId = rawId
    } else if (rawId) {
      messageId = resolveByPlanCode(rawId)
    }
    if (!messageId) throw failure(404, 'Approval not found')
    if (!store.db.prepare('SELECT message_id FROM approvals WHERE message_id=?').get(messageId)) {
      throw failure(404, 'Approval not found')
    }
    const result = store.withdrawApproval(messageId, who)
    publish('approval', result.message)
    try {
      const approval = (result.message as any)?.approval
      await appendDecisionAudit(effectiveRootOf(req), messengerApprovalAuditEntry({
        messageId,
        body: String((result.message as any)?.body ?? ''),
        planCode: String(approval?.plan_code ?? ''),
        stepCode: String(approval?.step_code ?? ''),
        action: 'withdraw',
        outcome: 'withdrawn',
        actor: who.id,
        via: 'messenger-withdraw',
        comment: reason ?? null,
      }), process.env, teamSlugOf(req))
    } catch (error) {
      app.log.warn({ messageId, error: String((error as any)?.message ?? error) }, 'Messenger withdraw audit mirror failed')
    }
    return { ok: true, message: result.message }
  })
  app.get('/alerts', async req => {
    const who = actor(req)
    const tsSlug = teamSlugOf(req)
    const minCreatedAt = who.kind === 'agent' && typeof who.scope?.minCreatedAt === 'number' ? who.scope.minCreatedAt : null
    return store.db.prepare("SELECT w.*,m.channel_id,m.created_at,m.body FROM watch_state w JOIN messages m ON m.id=w.message_id WHERE w.stage='alert30' AND m.deleted_at IS NULL").all()
      .filter(row => store.canAccess(String(row.channel_id), who, tsSlug)
        && (minCreatedAt === null || Number((row as any).created_at) >= minCreatedAt))
  })
  app.post('/alerts/dismiss-all', async req => {
    assertNotScopedExternal(req)
    const who = actor(req)
    const tsSlug = teamSlugOf(req)
    const rows = store.db.prepare("SELECT w.message_id, w.target_id, m.channel_id FROM watch_state w JOIN messages m ON m.id=w.message_id").all() as any[]
    let dismissed = 0
    for (const row of rows) {
      if (!store.canAccess(String(row.channel_id), who, tsSlug)) continue
      const res = store.db.prepare('DELETE FROM watch_state WHERE message_id=? AND target_id=?').run(row.message_id, row.target_id)
      dismissed += Number(res.changes ?? 0)
    }
    store.addEvent('alert_dismissed', { all: true, team_slug: tsSlug })
    return { ok: true, dismissed }
  })
  app.post('/alerts/:messageId/dismiss', async req => {
    assertNotScopedExternal(req)
    const who = actor(req)
    const tsSlug = teamSlugOf(req)
    const messageId = String((req.params as any)?.messageId ?? '').trim()
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as any
    const targetId = typeof body.target_id === 'string' && body.target_id.trim() ? body.target_id.trim() : undefined
    const msg = store.db.prepare('SELECT channel_id FROM messages WHERE id=?').get(messageId) as any
    if (msg && !store.canAccess(String(msg.channel_id), who, tsSlug)) {
      throw failure(403, 'Channel membership required')
    }
    const res = targetId
      ? store.db.prepare('DELETE FROM watch_state WHERE message_id=? AND target_id=?').run(messageId, targetId)
      : store.db.prepare('DELETE FROM watch_state WHERE message_id=?').run(messageId)
    store.addEvent('alert_dismissed', { message_id: messageId, team_slug: tsSlug, ...(targetId ? { target_id: targetId } : {}) })
    return { ok: true, dismissed: Number(res.changes ?? 0) }
  })
  app.addContentTypeParser(/^multipart\/form-data/i,{parseAs:'buffer',bodyLimit:MAX_ATTACHMENT_BYTES+65536},(_req,body,done)=>done(null,body))
  app.post('/attachments',{bodyLimit:MAX_ATTACHMENT_BYTES+65536}, async req => {
    const {name,data} = parseMultipartAttachment(String(req.headers['content-type'] ?? ''),req.body as Buffer)
    const {mime,sha256} = validateAttachment(name,data)
    const messageId = (req.query as any)?.message_id ?? null
    if (messageId) {
      const message = store.message(messageId,actor(req)) as any
      if (!message || message.author_id !== actor(req).id || message.author_kind !== actor(req).kind) throw failure(403,'Attachment owner required')
      if (!store.canAccess(String(message.channel_id), actor(req), teamSlugOf(req))) throw failure(404,'Message not found')
    }
    removeOrphanUploads()
    const used = Number((store.db.prepare('SELECT COALESCE(sum(a.size),0) AS used FROM attachments a JOIN messenger_upload_owners o ON o.attachment_id=a.id WHERE o.author_id=? AND o.author_kind=?').get(actor(req).id,actor(req).kind) as any).used)
    if (used + data.length > uploadQuota) throw failure(413,'Upload quota exceeded')
    const attachmentId = crypto.randomUUID()
    fs.mkdirSync(attachmentDir,{recursive:true,mode:0o700})
    const target = path.join(attachmentDir,attachmentId)
    fs.writeFileSync(target,data,{flag:'wx',mode:0o600})
    store.db.prepare('INSERT INTO attachments(id,message_id,name,mime,size,sha256,path) VALUES(?,?,?,?,?,?,?)').run(attachmentId,messageId,name,mime,data.length,sha256,target)
    store.db.prepare('INSERT INTO messenger_upload_owners(attachment_id,author_id,author_kind,created_at) VALUES(?,?,?,?)').run(attachmentId,actor(req).id,actor(req).kind,now())
    const tsSlug = teamSlugOf(req)
    // The CLI posts first and uploads after, so a live screen would otherwise keep the message without its file.
    if (messageId) publish('attachment', { ...(store.message(messageId,actor(req)) as any), team_slug: tsSlug })
    const attachUrl = tsSlug
      ? `/api/portal/messenger/attachments/${attachmentId}?team=${encodeURIComponent(tsSlug)}`
      : `/api/portal/messenger/attachments/${attachmentId}`
    return {id:attachmentId,message_id:messageId,name,mime,size:data.length,sha256,url:attachUrl}
  })
  app.get('/attachments/:id', async (req,reply) => {
    const file = store.db.prepare('SELECT * FROM attachments WHERE id=?').get(id(req)) as any
    if (!file) throw failure(404,'Attachment not found')
    if (!file.message_id) {
      const owner = store.db.prepare('SELECT * FROM messenger_upload_owners WHERE attachment_id=?').get(file.id) as any
      if (!owner || owner.author_id !== actor(req).id || owner.author_kind !== actor(req).kind) throw failure(403,'Upload owner required')
    } else {
      const msgRow = store.db.prepare('SELECT channel_id, created_at FROM messages WHERE id=?').get(String(file.message_id)) as { channel_id?: string; created_at?: number } | undefined
      const who = actor(req)
      const minCreatedAt = who.kind === 'agent' && typeof who.scope?.minCreatedAt === 'number' ? who.scope.minCreatedAt : null
      if (!msgRow?.channel_id || !store.canAccess(msgRow.channel_id, who, teamSlugOf(req))
        || (minCreatedAt !== null && Number(msgRow.created_at) < minCreatedAt)) {
        throw failure(404,'Attachment not found')
      }
    }
    reply.header('Content-Disposition',`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`).header('X-Content-Type-Options','nosniff').type(file.mime)
    return reply.send(fs.createReadStream(file.path))
  })
  const avatarDir = path.join(path.dirname(dbPath), 'avatars')
  const SAFE_AVATAR_ACTOR_RE = /^[a-z][a-z0-9_-]{0,63}$/
  const toPublicAvatar = (row: MessengerAvatar, tsSlug?: string | null) => ({
    actor_id: row.actor_id,
    actor_kind: row.actor_kind,
    image_url: row.image_path
      ? `/api/portal/messenger/avatars/${row.actor_kind}/${encodeURIComponent(row.actor_id)}/image?v=${row.updated_at}${tsSlug ? `&team=${encodeURIComponent(tsSlug)}` : ''}`
      : null,
    emoji: row.emoji,
    updated_at: row.updated_at,
  })
  const cleanupAvatarFile = (filePath: string | null, keepPath?: string | null) => {
    if (!filePath || filePath === keepPath) return
    try { fs.unlinkSync(filePath) } catch (error: any) { if (error?.code !== 'ENOENT') app.log.warn(error, 'Failed to remove old avatar file') }
  }
  const saveAvatarUpload = (actorId: string, actorKind: 'human' | 'agent', req: FastifyRequest) => {
    if (!SAFE_AVATAR_ACTOR_RE.test(actorId)) throw failure(400, 'Invalid actor id')
    const { data, mime, ext } = parseMultipartAvatar(String(req.headers['content-type'] ?? ''), req.body as Buffer)
    fs.mkdirSync(avatarDir, { recursive: true, mode: 0o700 })
    const target = path.join(avatarDir, `${actorKind}-${actorId}.${ext}`)
    fs.writeFileSync(target, data, { mode: 0o600 })
    const { avatar, previousImagePath } = store.setAvatarImage(actorId, actorKind, target, mime)
    cleanupAvatarFile(previousImagePath, target)
    const tsSlug = teamSlugOf(req)
    const pub = toPublicAvatar(avatar, tsSlug)
    publish('avatar_updated', { ...pub, team_slug: tsSlug })
    return pub
  }
  const saveAvatarEmoji = (actorId: string, actorKind: 'human' | 'agent', body: unknown, tsSlug: string | null) => {
    if (!SAFE_AVATAR_ACTOR_RE.test(actorId)) throw failure(400, 'Invalid actor id')
    if (!body || typeof body !== 'object' || !('emoji' in body)) throw failure(400, 'Invalid emoji payload')
    const emoji = (body as any).emoji
    if (emoji !== null && typeof emoji !== 'string') throw failure(400, 'Invalid emoji')
    const { avatar, previousImagePath, updated_at } = store.setAvatarEmoji(actorId, actorKind, emoji)
    cleanupAvatarFile(previousImagePath)
    const pub = avatar ? toPublicAvatar(avatar, tsSlug) : { actor_id: actorId, actor_kind: actorKind, image_url: null, emoji: null, updated_at }
    publish('avatar_updated', { ...pub, team_slug: tsSlug })
    return pub
  }
  const resetAvatar = (actorId: string, actorKind: 'human' | 'agent', tsSlug: string | null) => {
    if (!SAFE_AVATAR_ACTOR_RE.test(actorId)) throw failure(400, 'Invalid actor id')
    const { previousImagePath, updated_at } = store.deleteAvatar(actorId, actorKind)
    cleanupAvatarFile(previousImagePath)
    const pub = { actor_id: actorId, actor_kind: actorKind, image_url: null, emoji: null, updated_at }
    publish('avatar_updated', { ...pub, team_slug: tsSlug })
    return pub
  }
  const requireAgentAvatarTarget = (req: FastifyRequest): string => {
    if (teamSlugOf(req)) {
      throw failure(403, 'Global agent avatar cannot be modified from a team workspace')
    }
    const roleId = String((req.params as any)?.roleId ?? '')
    if (!SAFE_AVATAR_ACTOR_RE.test(roleId)) throw failure(400, 'Invalid role id')
    if (!store.effectiveRoleIds().includes(roleId)) throw failure(404, 'Unknown agent role')
    const who = actor(req)
    if (who.kind === 'agent' && who.id !== roleId) throw failure(403, 'Agent cannot modify another role avatar')
    return roleId
  }
  app.get('/avatars', async req => {
    if (isScopedExternal(actor(req))) throw failure(403, 'Forbidden for external agent')
    const tsSlug = teamSlugOf(req)
    const all = store.listAvatars()
    if (!tsSlug) return { avatars: all.map((r) => toPublicAvatar(r)) }
    const members = listTeamMemberUserIds(dbPath, tsSlug)
    const filtered = all.filter((row) => row.actor_kind === 'agent' || members.has(row.actor_id.toLowerCase()))
    return {
      avatars: filtered.map((row) => {
        const pub = toPublicAvatar(row)
        if (pub.image_url && row.actor_kind === 'human') {
          pub.image_url = `${pub.image_url}&team=${encodeURIComponent(tsSlug)}`
        }
        return pub
      }),
    }
  })
  app.get('/avatars/:kind/:id/image', async (req, reply) => {
    assertNotScopedExternal(req)
    const kind = String((req.params as any)?.kind ?? '')
    const actorId = String((req.params as any)?.id ?? '')
    if ((kind !== 'human' && kind !== 'agent') || !SAFE_AVATAR_ACTOR_RE.test(actorId)) throw failure(400, 'Invalid avatar target')
    const tsSlug = teamSlugOf(req)
    if (tsSlug && kind === 'human') {
      const members = listTeamMemberUserIds(dbPath, tsSlug)
      if (!members.has(actorId.toLowerCase())) throw failure(403, 'Team membership required')
    }
    const row = store.getAvatar(actorId, kind)
    if (!row || !row.image_path || !row.mime || !fs.existsSync(row.image_path)) throw failure(404, 'Avatar image not found')
    reply.header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, max-age=60').type(row.mime)
    return reply.send(fs.createReadStream(row.image_path))
  })
  app.post('/avatars/me', { bodyLimit: MAX_AVATAR_BYTES + 65536 }, async req => {
    const who = actor(req)
    if (who.kind === 'agent' && teamSlugOf(req)) throw failure(403, 'Global agent avatar cannot be modified from a team workspace')
    return saveAvatarUpload(who.id, who.kind, req)
  })
  app.put('/avatars/me', async req => {
    const who = actor(req)
    if (who.kind === 'agent' && teamSlugOf(req)) throw failure(403, 'Global agent avatar cannot be modified from a team workspace')
    return saveAvatarEmoji(who.id, who.kind, req.body, teamSlugOf(req))
  })
  app.delete('/avatars/me', async req => {
    const who = actor(req)
    if (who.kind === 'agent' && teamSlugOf(req)) throw failure(403, 'Global agent avatar cannot be modified from a team workspace')
    return resetAvatar(who.id, who.kind, teamSlugOf(req))
  })
  app.post('/avatars/agents/:roleId', { bodyLimit: MAX_AVATAR_BYTES + 65536 }, async req => {
    assertNotScopedExternal(req)
    const roleId = requireAgentAvatarTarget(req)
    return saveAvatarUpload(roleId, 'agent', req)
  })
  app.put('/avatars/agents/:roleId', async req => {
    assertNotScopedExternal(req)
    const roleId = requireAgentAvatarTarget(req)
    return saveAvatarEmoji(roleId, 'agent', req.body, teamSlugOf(req))
  })
  app.delete('/avatars/agents/:roleId', async req => {
    assertNotScopedExternal(req)
    const roleId = requireAgentAvatarTarget(req)
    return resetAvatar(roleId, 'agent', teamSlugOf(req))
  })
  const isGlobalExternalAdmin = (who: AuthenticatedMessengerActor): boolean => {
    if (who.kind !== 'human') return false
    const rawAllowlist =
      process.env.NAIA_MESSENGER_ADMIN_ACCOUNTS?.trim() ||
      process.env.NAIA_ADMIN_ACCOUNTS?.trim() ||
      ''
    if (rawAllowlist) {
      const allowed = new Set(
        rawAllowlist
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      )
      return allowed.has(who.id.toLowerCase())
    }
    if (store.hasConfiguredTeamAdmins()) {
      return store.isTeamAdmin(who.id, null)
    }
    return true
  }

  app.get('/stream', async (req,reply) => {
    const last = req.headers['last-event-id'] ?? (req.query as any)?.last_event_id
    if (last !== undefined && (typeof last !== 'string' || !/^\d+$/.test(last) || !Number.isSafeInteger(Number(last)))) throw failure(400,'Invalid event cursor')
    // No cursor means "from now" (no history replay); a cursor past the newest event (new database) is clamped.
    const newest = store.lastEventId()
    let activeWho = actor(req)
    const streamTeamSlug = teamSlugOf(req)
    // Snapshot the scope the stream opened with: any narrowing below tears the stream down.
    let initialAllowed: Set<string> | null = activeWho.scope?.allowedChannels ? new Set(activeWho.scope.allowedChannels) : null
    let initialMinCreatedAt: number | null = typeof activeWho.scope?.minCreatedAt === 'number' ? activeWho.scope.minCreatedAt : null
    // Re-resolves the token on every event batch and idle recheck: a revoked token, a
    // changed role, a removed channel, or a raised minCreatedAt ends the stream at once.
    const reverifyAgentStream = (): boolean => {
      if (activeWho.kind !== 'human') {
        let current: AuthenticatedMessengerActor | undefined
        try {
          current = identity(req)
        } catch {
          shutdown()
          return false
        }
        if (!current || current.id !== activeWho.id || current.kind !== activeWho.kind) {
          shutdown()
          return false
        }
        const currentAllowed = current.scope?.allowedChannels ? new Set(current.scope.allowedChannels) : null
        if (currentAllowed) {
          if (!initialAllowed) {
            shutdown()
            return false
          }
          for (const channelId of initialAllowed) {
            if (!currentAllowed.has(channelId)) {
              shutdown()
              return false
            }
          }
        }
        const currentMin = typeof current.scope?.minCreatedAt === 'number' ? current.scope.minCreatedAt : null
        if (currentMin !== null && (initialMinCreatedAt === null || currentMin > initialMinCreatedAt)) {
          shutdown()
          return false
        }
        activeWho = current
      }
      return true
    }
    reply.hijack()
    let closed = false
    let poll: ReturnType<typeof setInterval> | undefined
    let keepalive: ReturnType<typeof setInterval> | undefined
    let recheck: ReturnType<typeof setInterval> | undefined
    const streamEntry = { shutdown, actorKind: activeWho.kind, actorId: activeWho.id }
    const cleanup = () => {
      if (closed) return
      closed = true
      if (poll) { clearInterval(poll); poll = undefined }
      if (keepalive) { clearInterval(keepalive); keepalive = undefined }
      if (recheck) { clearInterval(recheck); recheck = undefined }
      streams.delete(streamEntry)
      app.server.removeListener('close', shutdown)
    }
    function shutdown() {
      cleanup()
      try {
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end()
      } catch {}
    }
    streamEntry.shutdown = shutdown
    streams.add(streamEntry)
    reply.raw.on('close', cleanup)
    reply.raw.on('error', (error) => {
      app.log.warn(error, 'Messenger SSE stream error')
      shutdown()
    })
    app.server.once('close', shutdown)
    try {
      reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'})
      reply.raw.write(': connected\n\n')
    } catch (error) {
      app.log.warn(error, 'Messenger SSE initial write failed')
      shutdown()
      return
    }
    let cursor = last === undefined ? newest : Math.min(Number(last),newest)
    const flush = () => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup()
        return
      }
      try {
        const pending = store.eventsAfter(cursor) as any[]
        // Zero-latency revocation/scope enforcement: nothing leaves the socket unchecked.
        if (pending.length > 0 && !reverifyAgentStream()) return
        for (const event of pending) {
          if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
            cleanup()
            return
          }
          cursor = Number(event.id)
          const evTeamSlug = typeof event.data?.team_slug === 'string' && event.data.team_slug ? event.data.team_slug : null
          if (evTeamSlug !== streamTeamSlug) continue
          const evChannelId =
            typeof event.data?.channel_id === 'string'
              ? event.data.channel_id
              : typeof event.data?.thread?.channel_id === 'string'
                ? event.data.thread.channel_id
                : typeof event.data?.message?.channel_id === 'string'
                  ? event.data.message.channel_id
                  : null
          // Pairing & revocation metadata is strictly global-admin human-only.
          if ((event.type === 'ext_invite_updated' || event.type === 'ext_agent_revoked') && !isGlobalExternalAdmin(activeWho)) continue
          const scoped = isScopedExternal(activeWho)
          // Scoped external agents only see channel-bound events they can access.
          if (scoped && !evChannelId) continue
          if (event.type === 'channel_deleted') {
            if (scoped && evChannelId && activeWho.scope?.allowedChannels && !activeWho.scope.allowedChannels.has(evChannelId)) continue
          } else if (evChannelId && !store.canAccess(evChannelId, activeWho, streamTeamSlug)) continue
          if (event.type === 'group_updated' && event.data?.action !== 'deleted') {
            const targetGroupId = typeof event.data?.group?.id === 'string'
              ? event.data.group.id
              : (typeof event.data?.group_id === 'string' ? event.data.group_id : '')
            if (!targetGroupId || !store.canViewGroup(targetGroupId, activeWho, streamTeamSlug)) continue
          }
          let data = event.data
          if (['message','message_updated','message_deleted','reaction','approval','attachment'].includes(event.type) && event.data?.id) {
            data = store.message(event.data.id, activeWho)
            // Out-of-scope or pre-cutoff hydration: deliver nothing for this event.
            if (!data) continue
          }
          if (activeWho.kind === 'agent' && typeof activeWho.scope?.minCreatedAt === 'number') {
            if (event.type === 'pin_updated') {
              const pinMessageId = (event.data as any)?.message_id
              if (typeof pinMessageId !== 'string' || !store.message(pinMessageId, activeWho)) continue
            } else if (event.type === 'thread_updated' || event.type === 'thread_created') {
              const threadMessageId = (event.data as any)?.id ?? (event.data as any)?.thread?.id ?? (event.data as any)?.message?.id
              if (typeof threadMessageId !== 'string' || !store.message(threadMessageId, activeWho)) continue
            }
          }
          reply.raw.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`)
          cursor = Number(event.id)
        }
      } catch (error) {
        app.log.error(error, 'Messenger SSE flush failed')
        shutdown()
      }
    }
    flush()
    if (closed) return
    poll = setInterval(flush,250)
    keepalive = setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup()
        return
      }
      try {
        reply.raw.write(': keepalive\n\n')
      } catch (error) {
        app.log.error(error, 'Messenger SSE keepalive failed')
        shutdown()
      }
    },15000)
    // A revoked/reassigned agent token, a narrowed scope, or a removed team member ends the open stream.
    recheck = (activeWho.kind === 'agent' || (activeWho.kind === 'human' && streamTeamSlug !== null)) ? setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup()
        return
      }
      try {
        if (activeWho.kind === 'human') {
          if (streamTeamSlug !== null) {
            try {
              assertTeamMemberInDb(dbPath, streamTeamSlug, activeWho.id)
            } catch {
              shutdown()
            }
          }
        } else if (!reverifyAgentStream()) {
          return
        }
      } catch (error) {
        app.log.error(error, 'Messenger SSE recheck failed')
        shutdown()
      }
    },opts.identityRecheckMs ?? 5000) : undefined
  })
  // -------------------------------------------------------------------------
  // External Agent WPS 2-Step Pairing & Registry (Admin-only Human Routes)
  // -------------------------------------------------------------------------
  const requireGlobalAdminHuman = (req: FastifyRequest): AuthenticatedMessengerActor => {
    const who = actor(req)
    if (who.kind !== 'human') {
      throw failure(403, 'Human administrator required')
    }
    if (teamSlugOf(req)) {
      throw failure(403, 'Global external agent management is not available in a team workspace')
    }
    if (!isGlobalExternalAdmin(who)) {
      throw failure(403, 'Administrator account required')
    }
    return who
  }

  const requireTokensFilePath = (): string => {
    const tokenPath = opts.tokensFile ?? process.env.NAIA_MESSENGER_AGENT_TOKENS_FILE
    if (!tokenPath || !tokenPath.trim()) {
      throw failure(503, 'Agent tokens file not configured')
    }
    return tokenPath.trim()
  }

  const checkRoleAndAliasCollisions = (
    roleId: string,
    label: string,
    aliases: string[],
    optsCheck: { checkOpenInvites?: boolean } = {},
  ): { conflict: string; conflictingAliases?: string[] } | null => {
    const lowerRoleId = roleId.toLowerCase()
    const staticRoles = messengerRoles()
    const activeExternal = store.listActiveExternalRoles()
    const activeInvites = optsCheck.checkOpenInvites ? store.listOpenOrPendingExtInvites(now()) : []

    if (staticRoles.some((r) => r.id.toLowerCase() === lowerRoleId)) {
      return { conflict: `Role ID "${roleId}" collides with a static internal role` }
    }
    if (activeExternal.some((r) => r.roleId.toLowerCase() === lowerRoleId)) {
      return { conflict: `Role ID "${roleId}" is already registered as an active external role` }
    }
    if (optsCheck.checkOpenInvites && activeInvites.some((inv) => inv.roleId.toLowerCase() === lowerRoleId)) {
      return { conflict: `An open or pending pairing invite already exists for "${roleId}"` }
    }

    const claimed = new Set<string>()
    for (const r of staticRoles) {
      claimed.add(r.id.toLowerCase())
      if (r.label) claimed.add(r.label.toLowerCase())
      for (const a of r.aliases ?? []) claimed.add(a.toLowerCase())
    }
    for (const r of activeExternal) {
      claimed.add(r.roleId.toLowerCase())
      if (r.label) claimed.add(r.label.toLowerCase())
      for (const a of r.aliases) claimed.add(a.toLowerCase())
    }
    for (const inv of activeInvites) {
      claimed.add(inv.roleId.toLowerCase())
      if (inv.label) claimed.add(inv.label.toLowerCase())
      for (const a of inv.aliases) claimed.add(a.toLowerCase())
    }

    if (claimed.has(lowerRoleId)) {
      return { conflict: `Role ID "${roleId}" collides with an existing role label or alias` }
    }
    if (claimed.has(label.toLowerCase())) {
      return { conflict: `Display label "${label}" collides with an existing role` }
    }
    const conflictingAliases = aliases.filter((a) => claimed.has(a.toLowerCase()))
    if (conflictingAliases.length > 0) {
      return {
        conflict: `Aliases collide with existing roles: ${conflictingAliases.join(', ')}`,
        conflictingAliases,
      }
    }
    return null
  }

  app.post('/ext-invites', async (req, reply) => {
    const who = requireGlobalAdminHuman(req)
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null
    if (!body) throw failure(400, 'Invalid request body')

    const preset = body.preset
    if (!isValidPreset(preset)) throw failure(400, 'Invalid preset')

    const rawLabel = typeof body.label === 'string' ? body.label.trim() : ''
    if (!rawLabel || rawLabel.length > 40 || /[\x00-\x1f\x7f]/.test(rawLabel)) {
      throw failure(400, 'Label must be 1..40 printable characters')
    }

    const roleId = typeof body.roleId === 'string' ? body.roleId.trim() : ''
    if (!ROLE_ID_RE.test(roleId)) {
      throw failure(400, 'Invalid roleId (lowercase letter first, then a-z, 0-9, _, -)')
    }

    const rawAliases = body.aliases === undefined ? [] : body.aliases
    if (!Array.isArray(rawAliases) || rawAliases.length > 10) {
      throw failure(400, 'aliases must be an array of at most 10 strings')
    }
    const seenAliases = new Set<string>()
    const aliases: string[] = []
    for (const item of rawAliases) {
      if (typeof item !== 'string') throw failure(400, 'Invalid alias')
      const cleaned = cleanRoleAlias(item, roleId, rawLabel, seenAliases)
      if (cleaned) aliases.push(cleaned)
    }

    const rawChannels = body.allowedChannels
    if (!Array.isArray(rawChannels) || rawChannels.length === 0 || rawChannels.length > 50) {
      throw failure(400, 'allowedChannels must be a non-empty array (max 50)')
    }
    const allowedChannels: string[] = []
    const seenChannels = new Set<string>()
    for (const ch of rawChannels) {
      if (typeof ch !== 'string' || !ch.trim()) throw failure(400, 'Invalid channel id')
      const cid = ch.trim()
      if (seenChannels.has(cid)) continue
      if (!store.channelExistsGlobal(cid) || !store.canAccess(cid, who, null)) {
        throw failure(400, `Channel "${cid}" does not exist or is not accessible`)
      }
      seenChannels.add(cid)
      allowedChannels.push(cid)
    }

    const rateLimitRaw = body.rateLimitPerMin === undefined ? 60 : Number(body.rateLimitPerMin)
    if (!Number.isSafeInteger(rateLimitRaw) || rateLimitRaw < 1 || rateLimitRaw > 10000) {
      throw failure(400, 'rateLimitPerMin must be an integer between 1 and 10000')
    }

    const ttlRaw = body.ttlSeconds === undefined ? 300 : Number(body.ttlSeconds)
    if (!Number.isSafeInteger(ttlRaw) || ttlRaw < 60 || ttlRaw > 900) {
      throw failure(400, 'ttlSeconds must be an integer between 60 and 900')
    }

    const transport = body.transport === undefined ? 'https' : body.transport
    if (!isValidTransport(transport)) throw failure(400, 'transport must be "https" or "tailnet"')

    const baseUrlCheck = validatePairingBaseUrl(transport, process.env)
    if (!baseUrlCheck.ok) {
      throw failure(400, baseUrlCheck.error)
    }

    if (store.countActiveExtInvites(now()) >= MAX_CONCURRENT_ACTIVE_INVITES) {
      throw failure(429, `Too many active pairing invites (max ${MAX_CONCURRENT_ACTIVE_INVITES})`)
    }

    const collision = checkRoleAndAliasCollisions(roleId, rawLabel, aliases, { checkOpenInvites: true })
    if (collision) {
      return reply.code(409).send({
        error: collision.conflict,
        ...(collision.conflictingAliases ? { conflictingAliases: collision.conflictingAliases } : {}),
      })
    }

    const inviteSecret = crypto.randomBytes(32).toString('base64url')
    const inviteSecretHash = sha256Hex(inviteSecret)
    const createdAt = now()
    const expiresAt = createdAt + ttlRaw * 1000

    const invite = store.createExtInvite({
      inviteSecretHash,
      preset,
      roleId,
      label: rawLabel,
      aliases,
      allowedChannels,
      rateLimitPerMin: rateLimitRaw,
      transport,
      createdBy: who.id,
      createdAt,
      expiresAt,
    })

    const pubInvite = toPublicInvite(invite)
    publish('ext_invite_updated', { invite: pubInvite })

    const baseUrl = baseUrlCheck.baseUrl
    const pairUrl = `${baseUrl}/api/ext/pair/${inviteSecret}`
    const copyPrompt = `이거 읽고 연결해줘: ${pairUrl}`

    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send({
        invite: pubInvite,
        pairUrl,
        copyPrompt,
      })
  })

  app.get('/ext-invites', async (req, reply) => {
    requireGlobalAdminHuman(req)
    const invites = store.listExtInvites(now()).map(toPublicInvite)
    return reply.header('Cache-Control', 'no-store').send({ invites })
  })

  app.post('/ext-invites/:id/approve', async (req, reply) => {
    const who = requireGlobalAdminHuman(req)
    const inviteId = String((req.params as any)?.id ?? '').trim()
    if (!inviteId) throw failure(400, 'Invalid invite id')

    const nowMs = now()
    store.sweepExpiredExtInvites(nowMs)
    const current = store.getExtInviteById(inviteId)
    if (!current) throw failure(404, 'Pairing invite not found')
    if (current.status !== 'pending') {
      throw failure(409, `Invite cannot be approved in status "${current.status}"`)
    }

    const collision = checkRoleAndAliasCollisions(current.roleId, current.label, current.aliases)
    if (collision) {
      return reply.code(409).send({
        error: collision.conflict,
        ...(collision.conflictingAliases ? { conflictingAliases: collision.conflictingAliases } : {}),
      })
    }

    const tokensFile = requireTokensFilePath()
    const token = crypto.randomBytes(32).toString('base64url')
    const tokenHash = sha256Hex(token)
    const minCreatedAt = nowMs
    const tokenExpiresAt = nowMs + TOKEN_VAULT_TTL_MS

    await addScopedAgentToken(tokensFile, tokenHash, {
      role: current.roleId,
      external: true,
      allowedChannels: current.allowedChannels,
      minCreatedAt,
      rateLimitPerMin: current.rateLimitPerMin,
    })

    let committed: ReturnType<typeof store.approveExtInvite>
    try {
      committed = store.approveExtInvite({
        id: inviteId,
        tokenHash,
        minCreatedAt,
        approvedBy: who.id,
        approvedAt: nowMs,
        tokenExpiresAt,
      })
    } catch (error) {
      await revokeAgentTokenByHashOrPrefix(tokensFile, tokenHash).catch(() => {})
      throw error
    }

    if (!committed) {
      await revokeAgentTokenByHashOrPrefix(tokensFile, tokenHash).catch(() => {})
      throw failure(409, 'Invite state changed concurrently')
    }

    pairingVault.store(inviteId, current.roleId, token, TOKEN_VAULT_TTL_MS)

    const pubInvite = toPublicInvite(committed.invite)
    const pubRole = toPublicExternalAgent(committed.role)
    publish('ext_invite_updated', { invite: pubInvite })
    publish('roles_updated', { roleId: committed.role.roleId, action: 'approved' })

    return reply.header('Cache-Control', 'no-store').send({
      invite: pubInvite,
      role: pubRole,
      tokenExpiresAt,
    })
  })

  app.post('/ext-invites/:id/reject', async (req, reply) => {
    const who = requireGlobalAdminHuman(req)
    const inviteId = String((req.params as any)?.id ?? '').trim()
    if (!inviteId) throw failure(400, 'Invalid invite id')
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {}
    const reason = sanitizeHeaderText(body.reason, 200)

    const nowMs = now()
    store.sweepExpiredExtInvites(nowMs)
    const updated = store.rejectExtInvite(inviteId, who.id, reason, nowMs)
    if (!updated) {
      const existing = store.getExtInviteById(inviteId)
      if (!existing) throw failure(404, 'Pairing invite not found')
      throw failure(409, `Invite cannot be rejected in status "${existing.status}"`)
    }
    const pubInvite = toPublicInvite(updated)
    publish('ext_invite_updated', { invite: pubInvite })
    return reply.header('Cache-Control', 'no-store').send({ invite: pubInvite })
  })

  app.delete('/ext-invites/:id', async (req, reply) => {
    requireGlobalAdminHuman(req)
    const inviteId = String((req.params as any)?.id ?? '').trim()
    if (!inviteId) throw failure(400, 'Invalid invite id')

    store.sweepExpiredExtInvites(now())
    const updated = store.cancelExtInvite(inviteId)
    if (!updated) {
      const existing = store.getExtInviteById(inviteId)
      if (!existing) throw failure(404, 'Pairing invite not found')
      throw failure(409, `Only open invites can be cancelled (current status: "${existing.status}")`)
    }
    const pubInvite = toPublicInvite(updated)
    publish('ext_invite_updated', { invite: pubInvite })
    return reply.header('Cache-Control', 'no-store').send({ invite: pubInvite })
  })

  app.get('/ext-agents', async (req, reply) => {
    requireGlobalAdminHuman(req)
    const agents = store.listActiveExternalRoles().map(toPublicExternalAgent)
    return reply.header('Cache-Control', 'no-store').send({ agents })
  })

  app.delete('/ext-agents/:roleId', async (req, reply) => {
    const who = requireGlobalAdminHuman(req)
    const roleId = String((req.params as any)?.roleId ?? '').trim()
    if (!ROLE_ID_RE.test(roleId)) throw failure(400, 'Invalid roleId')
    if (messengerRoles().some((r) => r.id.toLowerCase() === roleId.toLowerCase())) {
      throw failure(403, 'Static internal roles cannot be revoked via external agent endpoint')
    }

    const existing = store.getExternalRole(roleId)
    if (!existing || existing.revokedAt !== null) {
      throw failure(404, 'Active external agent not found')
    }

    const tokensFile = requireTokensFilePath()
    const removedTokens = await revokeAgentTokensByRole(tokensFile, existing.roleId)
    const revoked = store.revokeExternalRole(existing.roleId, who.id, now())
    const revokedInvites = store.revokeApprovedExtInvitesForRole(existing.roleId)
    pairingVault.deleteByRoleId(existing.roleId)
    closeAgentStreamsForRole(existing.roleId)

    for (const inv of revokedInvites) {
      publish('ext_invite_updated', { invite: toPublicInvite(inv) })
    }
    publish('roles_updated', { roleId: existing.roleId, action: 'revoked' })
    publish('ext_agent_revoked', { roleId: existing.roleId, revokedBy: who.id, revokedAt: revoked?.revokedAt ?? now() })

    return reply.header('Cache-Control', 'no-store').send({
      revoked: true,
      roleId: existing.roleId,
      removedTokens,
    })
  })

  const timer = setInterval(()=> {try {watch.tick()} catch(error) {app.log.error(error,'Messenger watch failed')}},15000)
  timer.unref()
  const orphanTimer = setInterval(()=> {try {removeOrphanUploads()} catch(error) {app.log.error(error,'Messenger orphan cleanup failed')}},3600_000)
  orphanTimer.unref()
  // Personal important-alarm watcher: scans the personal schedule dir every 30s and
  // pushes due alarms via the same VAPID/push setup as messenger (no-op without a sender).
  let stopScheduleAlarmWatcher: (() => void) | null = null
  try {
    const personalScheduleDir = opts.personalScheduleDir ?? defaultServerPersonalScheduleDir(root)
    fs.mkdirSync(personalScheduleDir, { recursive: true })
    const vapid = resolveVapidConfig(process.env, {
      publicKey: opts.vapidPublicKey,
      privateKey: opts.vapidPrivateKey,
      subject: opts.vapidSubject,
    })
    stopScheduleAlarmWatcher = startScheduleAlarmWatcher({
      dir: personalScheduleDir,
      store,
      sender: opts.pushSender ?? (vapid ? createWebPushSender(vapid) : null),
      nowMs: now,
      intervalMs: opts.scheduleAlarmIntervalMs,
      logger: { warn: (obj, msg) => app.log.warn(obj, msg) },
    })
  } catch (error) {
    app.log.warn({ message: String((error as Error)?.message ?? error) }, 'Schedule alarm watcher disabled: initialization failed')
  }
  app.addHook('onClose',async ()=>{stopStreams();app.server.removeListener('messengerShutdown',stopStreams);clearInterval(timer);clearInterval(orphanTimer);try {stopScheduleAlarmWatcher?.()} catch {} pairingVault.clearAll();opts.pairingContext?.setStore(null);store.close()})
}
