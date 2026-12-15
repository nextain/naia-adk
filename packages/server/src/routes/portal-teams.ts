import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { messengerEnabled } from './portal-messenger.js'

export interface PortalTeamsOptions {
  dbPath: string
  adkRoot?: string
  now?: () => number
  resolveCname?: (hostname: string) => Promise<string[]>
  messengerStatus?: { enabled: boolean }
}

export type ExecutionMode = 'local_bridge' | 'onprem_bridge'
export type TeamPreset = 'solo' | 'product' | 'marketing' | 'custom'
export type ReviewMode =
  | 'cross_provider'
  | 'cross_family'
  | 'isolated_session_fallback'
  | 'unconfigured'

export interface CliPoolEntry {
  cli: string
  models: string[]
}

export interface TeamBridgeNode {
  id: string
  team_slug: string
  node_name: string
  host_os: string
  mode: ExecutionMode
  cli_pool: CliPoolEntry[]
  status: string
  last_seen_at: number
  created_at: number
}

export type TeamMemberRole = 'owner' | 'admin' | 'member'
export type TeamMemberStatus = 'active' | 'read_only'
export type TeamBillingStatus = 'active' | 'grace' | 'soft_frozen'

export interface TeamBillingState {
  status: TeamBillingStatus
  grace_days_remaining: number | null
  frozen_features: string[]
  data_preserved: true
}

export interface TeamMember {
  team_slug: string
  user_id: string
  role: TeamMemberRole
  status: TeamMemberStatus
  joined_at: number
}

export interface TeamPlanCapabilities {
  plan: 'starter' | 'pro' | 'team' | 'enterprise'
  maxSeats: number
  maxBridgeNodes: number
  customDomainIncluded: boolean
  threeTierDrawer: boolean
  orgAirlockPolicy: boolean
  sharedAdminPool: boolean
  basicSecretGuard: boolean
}

export interface ModelRoutingProfile {
  shared_single_cli: boolean
  tier3: string
  tier2_dev: string
  tier2_review: string
  fallback_order: string[]
  review_mode?: ReviewMode
  advisory_add_second_cli?: boolean
}

export interface PublicTeamTenant {
  slug: string
  name: string
  owner_id: string
  execution_mode: ExecutionMode
  preset: TeamPreset
  custom_domain: string | null
  plan: string
  model_routing: ModelRoutingProfile
  created_at: number
  updated_at: number
  url: string
}

const ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const RESERVED_SLUGS = new Set([
  'new',
  'admin',
  'api',
  'settings',
  'auth',
  'login',
  'team',
  'teams',
  'messages',
  'docs',
])
const EXECUTION_MODES = new Set<ExecutionMode>(['local_bridge', 'onprem_bridge'])
const TEAM_PRESETS = new Set<TeamPreset>(['solo', 'product', 'marketing', 'custom'])
const CNAME_TARGET = 'teams.naia.land'
const DEFAULT_HUB_URL = 'https://www.naia.land'
const PAIRING_TOKEN_HEX_RE = /^[a-f0-9]{16,128}$/
const SHELL_UNSAFE_RE = /[\s'"`$;&|<>\\]/

export interface CustomDomainDnsResult {
  domain: string
  cname_target: string
  cname_verified: boolean
  tls_status: 'active' | 'pending_dns'
  resolved_records: string[]
}

export interface OnpremInstallBundle {
  docker_command: string
  systemd_command: string
  env_snippet: string
  pairing_token: string
}

export async function verifyCustomDomainDns(
  domain: string,
  resolver?: (host: string) => Promise<string[]>
): Promise<CustomDomainDnsResult> {
  const normalized = typeof domain === 'string' ? domain.trim().toLowerCase().replace(/\.+$/, '') : ''
  if (!HOSTNAME_RE.test(normalized)) {
    return {
      domain: normalized,
      cname_target: CNAME_TARGET,
      cname_verified: false,
      tls_status: 'pending_dns',
      resolved_records: [],
    }
  }
  const resolveFn = resolver ?? ((host: string) => dns.promises.resolveCname(host))
  let rawRecords: string[] = []
  try {
    rawRecords = await resolveFn(normalized)
  } catch {
    rawRecords = []
  }
  const resolved_records = Array.isArray(rawRecords)
    ? rawRecords
        .filter((r): r is string => typeof r === 'string')
        .map((r) => r.trim().toLowerCase().replace(/\.+$/, ''))
        .filter(Boolean)
    : []
  const cname_verified = resolved_records.includes(CNAME_TARGET)
  return {
    domain: normalized,
    cname_target: CNAME_TARGET,
    cname_verified,
    tls_status: cname_verified ? 'active' : 'pending_dns',
    resolved_records,
  }
}

export function buildOnpremInstallBundle(params: {
  slug: string
  pairingToken: string
  hubUrl?: string
}): OnpremInstallBundle {
  const slug = normalizeSlug(params.slug)
  if (!SLUG_RE.test(slug)) {
    throw failure(400, 'Invalid team slug')
  }
  const pairingToken = typeof params.pairingToken === 'string' ? params.pairingToken.trim() : ''
  if (!PAIRING_TOKEN_HEX_RE.test(pairingToken)) {
    throw failure(400, 'Invalid pairing token format')
  }
  const rawHubUrl =
    typeof params.hubUrl === 'string' && params.hubUrl.trim().length > 0
      ? params.hubUrl.trim().replace(/\/+$/, '')
      : DEFAULT_HUB_URL
  if (SHELL_UNSAFE_RE.test(rawHubUrl)) {
    throw failure(400, 'Invalid hubUrl')
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawHubUrl)
  } catch {
    throw failure(400, 'Invalid hubUrl')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw failure(400, 'hubUrl must use http:// or https://')
  }
  const hubUrl = rawHubUrl
  const docker_command = `docker run -d --name naia-bridge-${slug} --restart unless-stopped -e NAIA_TEAM_SLUG=${slug} -e NAIA_PAIRING_TOKEN=${pairingToken} -e NAIA_HUB_URL=${hubUrl} ghcr.io/naia-team/bridge:latest`
  const systemd_command = `curl -fsSL ${hubUrl}/install/naia-bridge.sh | NAIA_TEAM_SLUG=${slug} NAIA_PAIRING_TOKEN=${pairingToken} NAIA_HUB_URL=${hubUrl} sh`
  const env_snippet = `NAIA_TEAM_SLUG=${slug}\nNAIA_PAIRING_TOKEN=${pairingToken}\nNAIA_HUB_URL=${hubUrl}`
  return {
    docker_command,
    systemd_command,
    env_snippet,
    pairing_token: pairingToken,
  }
}

export const DEFAULT_MODEL_ROUTING: ModelRoutingProfile = {
  shared_single_cli: true,
  tier3: 'high',
  tier2_dev: 'med',
  tier2_review: 'cross_model',
  fallback_order: [],
}

const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode })

export function normalizeSlug(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

export function validateSlugFormat(normalized: string): 'invalid_format' | 'reserved' | null {
  if (!SLUG_RE.test(normalized)) return 'invalid_format'
  if (RESERVED_SLUGS.has(normalized)) return 'reserved'
  return null
}

const VALID_REVIEW_MODES = new Set<ReviewMode>([
  'cross_provider',
  'cross_family',
  'isolated_session_fallback',
  'unconfigured',
])

const BLOCKED_PATH_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|\/)\.ssh(?:\/|$)/i, reason: 'blocked_path:.ssh/' },
  { re: /(?:^|\/)keys(?:\/|$)/i, reason: 'blocked_path:keys/' },
  { re: /(?:^|\/)personal\/data-private(?:\/|$)/i, reason: 'blocked_path:personal/data-private/' },
]

const BLOCKED_SECRET_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, reason: 'blocked_secret:private_key' },
  { re: /(?:^|[^A-Za-z0-9_])sk-[A-Za-z0-9_-]{6,}/, reason: 'blocked_secret:sk_token' },
  { re: /ghp_[A-Za-z0-9_]{6,}/, reason: 'blocked_secret:ghp_token' },
  { re: /AIza[0-9A-Za-z_-]{8,}/, reason: 'blocked_secret:aiza_key' },
]

export function checkAirlockSecretPath(
  filePath: string,
  contentSnippet?: string
): { blocked: boolean; reason?: string } {
  const normalizedPath = String(filePath ?? '').replace(/\\/g, '/').trim()
  for (const { re, reason } of BLOCKED_PATH_PATTERNS) {
    if (re.test(normalizedPath)) {
      return { blocked: true, reason }
    }
  }
  if (typeof contentSnippet === 'string' && contentSnippet.length > 0) {
    for (const { re, reason } of BLOCKED_SECRET_PATTERNS) {
      if (re.test(contentSnippet)) {
        return { blocked: true, reason }
      }
    }
  }
  return { blocked: false }
}

export function getTeamPlanCapabilities(plan: string): TeamPlanCapabilities {
  const normalized = typeof plan === 'string' ? plan.trim().toLowerCase() : 'starter'
  switch (normalized) {
    case 'pro':
      return {
        plan: 'pro',
        maxSeats: 3,
        maxBridgeNodes: 3,
        customDomainIncluded: true,
        threeTierDrawer: false,
        orgAirlockPolicy: false,
        sharedAdminPool: false,
        basicSecretGuard: true,
      }
    case 'team':
      return {
        plan: 'team',
        maxSeats: 5,
        maxBridgeNodes: -1,
        customDomainIncluded: true,
        threeTierDrawer: true,
        orgAirlockPolicy: true,
        sharedAdminPool: true,
        basicSecretGuard: true,
      }
    case 'enterprise':
      return {
        plan: 'enterprise',
        maxSeats: -1,
        maxBridgeNodes: -1,
        customDomainIncluded: true,
        threeTierDrawer: true,
        orgAirlockPolicy: true,
        sharedAdminPool: true,
        basicSecretGuard: true,
      }
    default:
      return {
        plan: 'starter',
        maxSeats: 1,
        maxBridgeNodes: 1,
        customDomainIncluded: false,
        threeTierDrawer: false,
        orgAirlockPolicy: false,
        sharedAdminPool: false,
        basicSecretGuard: true,
      }
  }
}

const GRACE_PERIOD_DAYS = 7
const DAY_MS = 86_400_000
const GRACE_PERIOD_MS = GRACE_PERIOD_DAYS * DAY_MS
const SOFT_FROZEN_FEATURES = [
  'custom_domain',
  'extra_seats_write',
  'extra_bridge_nodes',
  'advanced_routing',
]

/**
 * F1-B Gate 2 staging flag (PLAN.md v2.3 §3.2 · §5.1).
 * Default `"1"` (enforced): preserves 100% of existing billing behavior.
 * `"0"`: `dev` staging keeps `billing_status: "active"` and `monthly_cost: 0`
 * even with 2+ seats so no contradictory `grace` warning is shown.
 */
export function isTeamBillingEnforced(): boolean {
  return process.env.NAIA_TEAM_BILLING_ENFORCE !== '0'
}

export function computeTeamMonthlyCreditCost(opts: {
  plan: string
  extraSeats?: number
  customDomainAddon?: boolean
}): number {
  const normalized = typeof opts.plan === 'string' ? opts.plan.trim().toLowerCase() : 'starter'
  const extraSeats = Math.max(0, Math.floor(Number(opts.extraSeats ?? 0) || 0))
  switch (normalized) {
    case 'pro':
      return 10000 + extraSeats * 5000
    case 'team':
      return 30000 + extraSeats * 5000
    case 'enterprise':
      return 0
    default:
      return (opts.customDomainAddon ? 5000 : 0) + extraSeats * 5000
  }
}

export function evaluateTeamBillingState(opts: {
  monthlyCost: number
  creditBalance: number
  graceStartedAt: number | null
  now: number
}): TeamBillingState {
  if (opts.monthlyCost <= 0 || opts.creditBalance >= opts.monthlyCost) {
    return {
      status: 'active',
      grace_days_remaining: null,
      frozen_features: [],
      data_preserved: true,
    }
  }
  if (opts.graceStartedAt === null || opts.now - opts.graceStartedAt < GRACE_PERIOD_MS) {
    const elapsed = opts.graceStartedAt === null ? 0 : Math.max(0, opts.now - opts.graceStartedAt)
    const remainingDays = Math.max(
      1,
      Math.min(GRACE_PERIOD_DAYS, Math.ceil((GRACE_PERIOD_MS - elapsed) / DAY_MS))
    )
    return {
      status: 'grace',
      grace_days_remaining: remainingDays,
      frozen_features: [],
      data_preserved: true,
    }
  }
  return {
    status: 'soft_frozen',
    grace_days_remaining: 0,
    frozen_features: [...SOFT_FROZEN_FEATURES],
    data_preserved: true,
  }
}

function sanitizeCliPool(raw: unknown): CliPoolEntry[] {
  if (!Array.isArray(raw)) return []
  const result: CliPoolEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const cli = typeof (item as any).cli === 'string' ? (item as any).cli.trim() : ''
    if (!cli) continue
    const models = Array.isArray((item as any).models)
      ? (item as any).models
          .filter((m: unknown): m is string => typeof m === 'string' && m.trim().length > 0)
          .map((m: string) => m.trim())
      : []
    result.push({ cli, models })
  }
  return result
}

export function computeAutoModelRouting(cliPool: CliPoolEntry[]): ModelRoutingProfile {
  const normalized = sanitizeCliPool(cliPool)
  if (normalized.length === 0) {
    return {
      ...DEFAULT_MODEL_ROUTING,
      fallback_order: [],
      review_mode: 'unconfigured',
    }
  }
  if (normalized.length >= 2) {
    const first = normalized[0]
    const second = normalized[1]
    return {
      shared_single_cli: false,
      tier3: `${first.cli}:high`,
      tier2_dev: `${first.cli}:med`,
      tier2_review: `${second.cli}:review`,
      review_mode: 'cross_provider',
      fallback_order: normalized.map((entry) => entry.cli),
    }
  }
  const only = normalized[0]
  if (only.models.length >= 2) {
    return {
      shared_single_cli: true,
      tier3: `${only.cli}:${only.models[0]}:high`,
      tier2_dev: `${only.cli}:${only.models[0]}:med`,
      tier2_review: `${only.cli}:${only.models[1]}`,
      review_mode: 'cross_family',
      fallback_order: [only.cli],
    }
  }
  const singleModel = only.models[0]
  return {
    shared_single_cli: true,
    tier3: singleModel ? `${only.cli}:${singleModel}:high` : `${only.cli}:high`,
    tier2_dev: singleModel ? `${only.cli}:${singleModel}:med` : `${only.cli}:med`,
    tier2_review: `${only.cli}:isolated_session`,
    review_mode: 'isolated_session_fallback',
    advisory_add_second_cli: true,
    fallback_order: [only.cli],
  }
}

function parseModelRouting(raw: string): ModelRoutingProfile {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      const profile: ModelRoutingProfile = {
        shared_single_cli: Boolean(parsed.shared_single_cli ?? true),
        tier3: typeof parsed.tier3 === 'string' && parsed.tier3.trim() ? parsed.tier3.trim() : 'high',
        tier2_dev: typeof parsed.tier2_dev === 'string' && parsed.tier2_dev.trim() ? parsed.tier2_dev.trim() : 'med',
        tier2_review:
          typeof parsed.tier2_review === 'string' && parsed.tier2_review.trim()
            ? parsed.tier2_review.trim()
            : 'cross_model',
        fallback_order: Array.isArray(parsed.fallback_order)
          ? parsed.fallback_order.filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
          : [],
      }
      if (typeof parsed.review_mode === 'string' && VALID_REVIEW_MODES.has(parsed.review_mode as ReviewMode)) {
        profile.review_mode = parsed.review_mode as ReviewMode
      }
      if (typeof parsed.advisory_add_second_cli === 'boolean') {
        profile.advisory_add_second_cli = parsed.advisory_add_second_cli
      }
      return profile
    }
  } catch {
    // fallback to default
  }
  return { ...DEFAULT_MODEL_ROUTING, fallback_order: [] }
}

function toBridgeNode(row: any): TeamBridgeNode {
  let cliPool: CliPoolEntry[] = []
  try {
    cliPool = sanitizeCliPool(JSON.parse(String(row.cli_pool_json || '[]')))
  } catch {
    cliPool = []
  }
  return {
    id: String(row.id),
    team_slug: String(row.team_slug),
    node_name: String(row.node_name),
    host_os: String(row.host_os),
    mode: row.mode as ExecutionMode,
    cli_pool: cliPool,
    status: String(row.status || 'online'),
    last_seen_at: Number(row.last_seen_at),
    created_at: Number(row.created_at),
  }
}

function toPublicTeam(row: any): PublicTeamTenant {
  return {
    slug: String(row.slug),
    name: String(row.name),
    owner_id: String(row.owner_id),
    execution_mode: row.execution_mode as ExecutionMode,
    preset: row.preset as TeamPreset,
    custom_domain: row.custom_domain ? String(row.custom_domain) : null,
    plan: String(row.plan || 'starter'),
    model_routing: parseModelRouting(String(row.model_routing_json || '{}')),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    url: `/team/${String(row.slug)}`,
  }
}

function buildInstallCmd(slug: string, executionMode: ExecutionMode, pairingToken: string): string {
  if (executionMode === 'onprem_bridge') {
    return `docker run -d --name naia-bridge-${slug} -e NAIA_TEAM=${slug} -e NAIA_PAIRING_TOKEN=${pairingToken} ghcr.io/naia-team/bridge:latest`
  }
  return `npx naia-bridge pair --team ${slug} --token ${pairingToken}`
}

const BRIDGE_PAIRING_TTL_MS = 15 * 60 * 1000
const ROLE_RANK: Record<TeamMemberRole, number> = { member: 1, admin: 2, owner: 3 }

interface PresetSeedTemplate {
  channels: string[]
  groups: Array<{ handle: string; name: string; indexBody: (teamName: string) => string }>
}

function getPresetSeedTemplate(preset: TeamPreset): PresetSeedTemplate {
  const baseIndex = (teamName: string) =>
    `# ${teamName} 기본 문서함\n\n- 환영합니다! 이 공간은 팀 전체가 함께 보는 기본 문서함입니다.\n- 새 그룹 문서함을 만들면 상단 탭에 자동으로 표시됩니다.\n`
  switch (preset) {
    case 'solo':
      return {
        channels: ['일반', '업무-요청', '개발-노트'],
        groups: [
          {
            handle: 'base',
            name: '기본',
            indexBody: (teamName) =>
              `# ${teamName} 기본 문서함 (1인 창업자 SW 공학 가이드)\n\n- 환영합니다! 기획·설계·작업 장부·적대 리뷰 산출물을 이 문서함에서 체계적으로 관리하세요.\n- 새 그룹 문서함을 만들면 상단 탭에 자동으로 표시됩니다.\n`,
          },
        ],
      }
    case 'product':
      return {
        channels: ['일반', '업무-요청', '기획-스펙', '개발-리뷰'],
        groups: [
          { handle: 'base', name: '기본', indexBody: baseIndex },
          {
            handle: 'product',
            name: '제품',
            indexBody: (teamName) =>
              `# ${teamName} 제품 문서함\n\n- PRD, 아키텍처 설계서, 릴리스 노트를 이곳에 정리합니다.\n`,
          },
        ],
      }
    case 'marketing':
      return {
        channels: ['일반', '업무-요청', '콘텐츠-일정', '지표-브리프'],
        groups: [
          { handle: 'base', name: '기본', indexBody: baseIndex },
          {
            handle: 'marketing',
            name: '마케팅·운영',
            indexBody: (teamName) =>
              `# ${teamName} 마케팅 문서함\n\n- 캠페인 브리프, 콘텐츠 캘린더, 성과 리포트를 이곳에 정리합니다.\n`,
          },
        ],
      }
    default:
      return {
        channels: ['일반', '업무-요청'],
        groups: [{ handle: 'base', name: '기본', indexBody: baseIndex }],
      }
  }
}

const HEADLESS_ROUTE_PATTERNS = new Set([
  '/:slug/bridge/pair',
  '/api/portal/teams/:slug/bridge/pair',
  '/:slug/bridge/nodes/:nodeId/heartbeat',
  '/api/portal/teams/:slug/bridge/nodes/:nodeId/heartbeat',
  '/:slug/invites/preview',
  '/api/portal/teams/:slug/invites/preview',
])

function isHeadlessTeamsRoute(req: FastifyRequest): boolean {
  if ((req.method || '').toUpperCase() !== 'POST') return false
  const routeUrl = (req as any).routeOptions?.url
  return typeof routeUrl === 'string' && HEADLESS_ROUTE_PATTERNS.has(routeUrl)
}

function resolveHumanActor(req: FastifyRequest): { id: string } {
  const trust = (req as any).trust
  if (!trust?.trusted || !trust?.secretValid || (req.method !== 'GET' && !trust.originOk)) {
    throw failure(403, 'Trusted dashboard required')
  }
  if (req.headers['x-naia-gate-verified'] !== '1') {
    throw Object.assign(failure(401, 'Login gate required'), { code: 'auth_required' })
  }
  const account = req.headers['x-ax-account-key']
  if (typeof account !== 'string' || !ACCOUNT_KEY_RE.test(account)) {
    throw Object.assign(failure(401, 'Human identity required'), { code: 'auth_required' })
  }
  return { id: account }
}

export const portalTeamsRoutes: FastifyPluginAsync<PortalTeamsOptions> = async (app, opts) => {
  const dbPath = opts.dbPath
  const now = opts.now ?? Date.now
  const registerUnavailable = (reason: string) => {
    const unavailable = async (_req: FastifyRequest, reply: any) =>
      reply.code(503).send({ error: 'Teams unavailable', reason })
    app.all('/', unavailable)
    app.all('/*', unavailable)
  }

  const enabled = opts.messengerStatus ? opts.messengerStatus.enabled : messengerEnabled()
  if (!enabled) {
    app.log.info({ dbPath }, 'Teams disabled: messenger is disabled')
    registerUnavailable('messenger_disabled')
    return
  }

  let db: DatabaseSync
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000;')
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_tenants (
          slug TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          execution_mode TEXT NOT NULL,
          preset TEXT NOT NULL,
          custom_domain TEXT,
          custom_domain_verified_at INTEGER,
          custom_domain_tls_status TEXT NOT NULL DEFAULT 'pending_dns',
          plan TEXT NOT NULL DEFAULT 'starter',
          billing_status TEXT NOT NULL DEFAULT 'active',
          grace_started_at INTEGER,
          credit_balance INTEGER NOT NULL DEFAULT 0,
          bridge_pairing_token_hash TEXT,
          bridge_pairing_expires_at INTEGER,
          model_routing_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS team_bridge_nodes (
          id TEXT PRIMARY KEY,
          team_slug TEXT NOT NULL,
          node_name TEXT NOT NULL,
          host_os TEXT NOT NULL,
          mode TEXT NOT NULL,
          cli_pool_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'online',
          node_secret_hash TEXT,
          last_seen_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS team_members (
          team_slug TEXT NOT NULL,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (team_slug, user_id)
        );
        CREATE TABLE IF NOT EXISTS team_invites (
          id TEXT PRIMARY KEY,
          team_slug TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          role TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          used_at INTEGER,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `)
      const existingTenantCols = new Set(
        (db.prepare('PRAGMA table_info(team_tenants)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (!existingTenantCols.has('billing_status')) {
        db.exec("ALTER TABLE team_tenants ADD COLUMN billing_status TEXT NOT NULL DEFAULT 'active'")
      }
      if (!existingTenantCols.has('grace_started_at')) {
        db.exec('ALTER TABLE team_tenants ADD COLUMN grace_started_at INTEGER')
      }
      if (!existingTenantCols.has('credit_balance')) {
        db.exec('ALTER TABLE team_tenants ADD COLUMN credit_balance INTEGER NOT NULL DEFAULT 0')
      }
      if (!existingTenantCols.has('custom_domain_verified_at')) {
        db.exec('ALTER TABLE team_tenants ADD COLUMN custom_domain_verified_at INTEGER')
      }
      if (!existingTenantCols.has('custom_domain_tls_status')) {
        db.exec("ALTER TABLE team_tenants ADD COLUMN custom_domain_tls_status TEXT NOT NULL DEFAULT 'pending_dns'")
      }
      if (!existingTenantCols.has('bridge_pairing_expires_at')) {
        db.exec('ALTER TABLE team_tenants ADD COLUMN bridge_pairing_expires_at INTEGER')
        db.prepare(
          'UPDATE team_tenants SET bridge_pairing_expires_at = created_at + ? WHERE bridge_pairing_token_hash IS NOT NULL AND bridge_pairing_expires_at IS NULL'
        ).run(BRIDGE_PAIRING_TTL_MS)
      }
      const existingNodeCols = new Set(
        (db.prepare('PRAGMA table_info(team_bridge_nodes)').all() as Array<{ name: string }>).map((c) => c.name)
      )
      if (!existingNodeCols.has('node_secret_hash')) {
        db.exec('ALTER TABLE team_bridge_nodes ADD COLUMN node_secret_hash TEXT')
      }
    } catch (initErr) {
      try { db.close() } catch {}
      throw initErr
    }
  } catch (error: any) {
    app.log.warn(
      { code: error?.code, dbPath, message: String(error?.message ?? error) },
      'Teams disabled: database initialization failed',
    )
    registerUnavailable('db_init_failed')
    return
  }
  app.addHook('onClose', async () => {
    try {
      db.close()
    } catch {
      // ignore already closed
    }
  })

  app.addHook('preHandler', async (req, reply) => {
    if (isHeadlessTeamsRoute(req)) return
    try {
      ;(req as any).teamActor = resolveHumanActor(req)
    } catch (err: any) {
      if (err?.statusCode === 401 && err?.code) {
        return reply.code(401).send({ error: String(err.message || 'Unauthorized'), code: String(err.code) })
      }
      throw err
    }
  })

  const actor = (req: FastifyRequest) => (req as any).teamActor as { id: string }

  app.get('/slug-check', async (req) => {
    const q = req.query as Record<string, unknown>
    const normalized = normalizeSlug(q?.slug)
    const formatErr = validateSlugFormat(normalized)
    if (formatErr) {
      return {
        available: false,
        normalized,
        reason: formatErr,
        url: `/team/${normalized}`,
      }
    }
    const existing = db.prepare('SELECT 1 FROM team_tenants WHERE slug = ?').get(normalized)
    if (existing) {
      return {
        available: false,
        normalized,
        reason: 'taken',
        url: `/team/${normalized}`,
      }
    }
    return {
      available: true,
      normalized,
      url: `/team/${normalized}`,
    }
  })

  app.get('/', async (req) => {
    const who = actor(req)
    const rows = db
      .prepare(
        `SELECT DISTINCT t.slug, t.name, t.owner_id, t.execution_mode, t.preset, t.custom_domain, t.plan, t.model_routing_json, t.created_at, t.updated_at
         FROM team_tenants t
         LEFT JOIN team_members m ON m.team_slug = t.slug AND m.user_id = ?
         WHERE t.owner_id = ? OR (m.user_id IS NOT NULL AND m.status IN ('active', 'read_only'))
         ORDER BY t.created_at DESC`
      )
      .all(who.id, who.id)
    return { teams: rows.map(toPublicTeam) }
  })

  app.post('/', async (req, reply) => {
    const who = actor(req)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid team payload')
    }
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > 80) {
      throw failure(400, 'Invalid team name')
    }
    const slug = normalizeSlug(body.slug)
    const slugErr = validateSlugFormat(slug)
    if (slugErr) {
      throw failure(400, slugErr === 'reserved' ? 'Reserved team slug' : 'Invalid team slug format')
    }
    const executionMode = body.execution_mode as ExecutionMode
    if (!EXECUTION_MODES.has(executionMode)) {
      throw failure(400, 'Invalid execution_mode')
    }
    const preset = body.preset as TeamPreset
    if (!TEAM_PRESETS.has(preset)) {
      throw failure(400, 'Invalid preset')
    }

    const existing = db.prepare('SELECT 1 FROM team_tenants WHERE slug = ?').get(slug)
    if (existing) {
      return reply.code(409).send({ error: 'Slug already exists' })
    }

    const pairingToken = crypto.randomBytes(32).toString('hex')
    const pairingTokenHash = crypto.createHash('sha256').update(pairingToken).digest('hex')
    const ts = now()
    const pairingExpiresAt = ts + BRIDGE_PAIRING_TTL_MS
    const routingJson = JSON.stringify(DEFAULT_MODEL_ROUTING)

    db.prepare(
      `INSERT INTO team_tenants (
        slug, name, owner_id, execution_mode, preset, custom_domain, plan,
        bridge_pairing_token_hash, bridge_pairing_expires_at, model_routing_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 'starter', ?, ?, ?, ?, ?)`
    ).run(slug, name, who.id, executionMode, preset, pairingTokenHash, pairingExpiresAt, routingJson, ts, ts)

    db.prepare(
      `INSERT OR IGNORE INTO team_members (
        team_slug, user_id, role, status, joined_at
      ) VALUES (?, ?, 'owner', 'active', ?)`
    ).run(slug, who.id, ts)

    // Idempotent per-team workspace bootstrap by preset (channels, docs groups, and tenant-scoped docs/index.md).
    const seed = getPresetSeedTemplate(preset)
    try {
      const hasChannelsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channels'").get(),
      )
      if (hasChannelsTable) {
        const chCols = new Set(
          (db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>).map((c) => c.name),
        )
        if (chCols.has('team_slug')) {
          for (const chName of seed.channels) {
            const exists = db
              .prepare('SELECT 1 FROM channels WHERE name = ? AND team_slug = ? AND deleted_at IS NULL')
              .get(chName, slug)
            if (!exists) {
              const chId = `ch-${crypto.randomBytes(6).toString('hex')}`
              db.prepare(
                `INSERT OR IGNORE INTO channels(id, name, kind, visibility, created_at, team_slug)
                 VALUES (?, ?, 'channel', 'public', ?, ?)`,
              ).run(chId, chName, ts, slug)
            }
          }
        }
      }
      const hasGroupsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messenger_groups'").get(),
      )
      if (hasGroupsTable) {
        const grpCols = new Set(
          (db.prepare('PRAGMA table_info(messenger_groups)').all() as Array<{ name: string }>).map((c) => c.name),
        )
        if (grpCols.has('team_slug')) {
          for (const grp of seed.groups) {
            const existingGrp = db
              .prepare('SELECT id FROM messenger_groups WHERE LOWER(handle) = LOWER(?) AND team_slug = ?')
              .get(grp.handle, slug) as { id?: string } | undefined
            const grpId = existingGrp?.id ?? `grp-${grp.handle}-${crypto.randomBytes(6).toString('hex')}`
            if (!existingGrp) {
              db.prepare(
                `INSERT OR IGNORE INTO messenger_groups(id, handle, name, created_by, created_at, has_docs_box, visibility, master_agent_id, team_slug)
                 VALUES (?, ?, ?, ?, ?, 1, 'open', NULL, ?)`,
              ).run(grpId, grp.handle, grp.name, who.id, ts, slug)
            }
            db.prepare(
              `INSERT OR IGNORE INTO messenger_group_members(group_id, member_id, member_kind) VALUES (?, ?, 'human')`,
            ).run(grpId, who.id)
          }
        }
      }
    } catch {
      // Best-effort idempotent DB bootstrap
    }

    const effectiveRoot = opts.adkRoot ?? ((app as any).adkRoot as string | undefined)
    if (effectiveRoot) {
      try {
        fs.mkdirSync(effectiveRoot, { recursive: true, mode: 0o755 })
        const rootReal = fs.realpathSync.native(effectiveRoot)
        const tenantsBase = path.join(rootReal, 'data-tenants')
        fs.mkdirSync(tenantsBase, { recursive: true, mode: 0o755 })
        const tenantsBaseReal = fs.realpathSync.native(tenantsBase)
        if (tenantsBaseReal === path.join(rootReal, 'data-tenants') || tenantsBaseReal.startsWith(`${rootReal}${path.sep}`)) {
          const tenantDocsDir = path.join(tenantsBaseReal, slug, 'docs')
          if (tenantDocsDir.startsWith(`${tenantsBaseReal}${path.sep}`)) {
            fs.mkdirSync(tenantDocsDir, { recursive: true, mode: 0o755 })
            const docsReal = fs.realpathSync.native(tenantDocsDir)
            if (docsReal.startsWith(`${tenantsBaseReal}${path.sep}`)) {
              for (const grp of seed.groups) {
                try {
                  const boxDir = path.join(docsReal, grp.handle)
                  if (!boxDir.startsWith(`${docsReal}${path.sep}`)) continue
                  let dirOk = false
                  try {
                    const st = fs.lstatSync(boxDir)
                    dirOk = !st.isSymbolicLink() && st.isDirectory()
                  } catch (statErr: any) {
                    if (statErr?.code === 'ENOENT') {
                      fs.mkdirSync(boxDir, { mode: 0o755 })
                      dirOk = true
                    }
                  }
                  if (!dirOk) continue
                  const boxReal = fs.realpathSync.native(boxDir)
                  if (!boxReal.startsWith(`${docsReal}${path.sep}`)) continue
                  const indexFile = path.join(boxReal, 'index.md')
                  const fd = fs.openSync(
                    indexFile,
                    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
                    0o644,
                  )
                  try {
                    fs.writeFileSync(fd, grp.indexBody(name), 'utf8')
                  } finally {
                    fs.closeSync(fd)
                  }
                } catch {
                  // Non-overwriting seed (EEXIST / ELOOP safely ignored per group)
                }
              }
            }
          }
        }
      } catch (seedErr) {
        app.log.warn({ slug, err: String(seedErr) }, 'Team preset docs seed skipped')
      }
    }

    const row = db
      .prepare(
        'SELECT slug, name, owner_id, execution_mode, preset, custom_domain, plan, model_routing_json, created_at, updated_at FROM team_tenants WHERE slug = ?'
      )
      .get(slug)

    return reply.code(201).send({
      team: toPublicTeam(row),
      url: `/team/${slug}`,
      pairing_token: pairingToken,
      install_cmd: buildInstallCmd(slug, executionMode, pairingToken),
    })
  })

  const assertTeamMember = (req: FastifyRequest, slug: string) => {
    const who = actor(req)
    const row = db
      .prepare(
        'SELECT slug, name, owner_id, execution_mode, preset, custom_domain, custom_domain_verified_at, custom_domain_tls_status, plan, billing_status, grace_started_at, credit_balance, model_routing_json, created_at, updated_at FROM team_tenants WHERE slug = ?'
      )
      .get(slug) as any
    if (!row) {
      throw failure(404, 'Team not found')
    }
    if (row.owner_id === who.id) {
      return { tenant: row, role: 'owner' as TeamMemberRole, status: 'active' as TeamMemberStatus }
    }
    const member = db
      .prepare("SELECT role, status FROM team_members WHERE team_slug = ? AND user_id = ? AND status IN ('active', 'read_only')")
      .get(slug, who.id) as { role: TeamMemberRole; status: TeamMemberStatus } | undefined
    if (!member) {
      throw failure(403, 'Team membership required')
    }
    return { tenant: row, role: member.role, status: member.status }
  }

  const assertTeamAdmin = (req: FastifyRequest, slug: string) => {
    const who = actor(req)
    const row = db
      .prepare(
        'SELECT slug, name, owner_id, execution_mode, preset, custom_domain, custom_domain_verified_at, custom_domain_tls_status, plan, billing_status, grace_started_at, credit_balance, model_routing_json, created_at, updated_at FROM team_tenants WHERE slug = ?'
      )
      .get(slug) as any
    if (!row) {
      throw failure(404, 'Team not found')
    }
    if (row.owner_id !== who.id) {
      const promotedAdmin = db
        .prepare("SELECT 1 FROM team_members WHERE team_slug = ? AND user_id = ? AND role IN ('owner', 'admin') AND status = 'active'")
        .get(slug, who.id)
      if (!promotedAdmin) {
        throw failure(403, 'Admin or owner permission required')
      }
    }
    return row
  }

  app.get('/:slug', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const { tenant, role, status } = assertTeamMember(req, slug)
    return {
      team: toPublicTeam(tenant),
      role,
      status,
    }
  })

  app.get('/:slug/settings', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const team = toPublicTeam(row)
    return {
      slug: team.slug,
      name: team.name,
      owner_id: team.owner_id,
      plan: team.plan,
      model_routing: team.model_routing,
      custom_domain: team.custom_domain,
      cname_target: team.custom_domain ? CNAME_TARGET : null,
      updated_at: team.updated_at,
    }
  })

  app.patch('/:slug/settings', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid settings payload')
    }

    let nextRouting = parseModelRouting(String(row.model_routing_json || '{}'))
    if (body.model_routing !== undefined) {
      if (!body.model_routing || typeof body.model_routing !== 'object' || Array.isArray(body.model_routing)) {
        throw failure(400, 'Invalid model_routing')
      }
      const mr = body.model_routing as Record<string, unknown>
      nextRouting = {
        shared_single_cli:
          typeof mr.shared_single_cli === 'boolean' ? mr.shared_single_cli : nextRouting.shared_single_cli,
        tier3: typeof mr.tier3 === 'string' && mr.tier3.trim() ? mr.tier3.trim() : nextRouting.tier3,
        tier2_dev: typeof mr.tier2_dev === 'string' && mr.tier2_dev.trim() ? mr.tier2_dev.trim() : nextRouting.tier2_dev,
        tier2_review:
          typeof mr.tier2_review === 'string' && mr.tier2_review.trim()
            ? mr.tier2_review.trim()
            : nextRouting.tier2_review,
        fallback_order: Array.isArray(mr.fallback_order)
          ? mr.fallback_order.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
          : nextRouting.fallback_order,
      }
    }

    let nextDomain: string | null = row.custom_domain ? String(row.custom_domain) : null
    if (body.custom_domain !== undefined) {
      if (body.custom_domain === null || body.custom_domain === '') {
        nextDomain = null
      } else if (typeof body.custom_domain === 'string') {
        const normalizedDomain = body.custom_domain.trim().toLowerCase()
        if (!HOSTNAME_RE.test(normalizedDomain)) {
          throw failure(400, 'Invalid custom_domain hostname')
        }
        nextDomain = normalizedDomain
      } else {
        throw failure(400, 'Invalid custom_domain')
      }
    }

    const ts = now()
    db.prepare('UPDATE team_tenants SET model_routing_json = ?, custom_domain = ?, updated_at = ? WHERE slug = ?').run(
      JSON.stringify(nextRouting),
      nextDomain,
      ts,
      slug
    )

    return {
      slug,
      name: String(row.name),
      owner_id: String(row.owner_id),
      plan: String(row.plan || 'starter'),
      model_routing: nextRouting,
      custom_domain: nextDomain,
      cname_target: nextDomain ? CNAME_TARGET : null,
      updated_at: ts,
    }
  })

  app.post('/:slug/bridge/pairing-token', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const pairingToken = crypto.randomBytes(32).toString('hex')
    const pairingTokenHash = crypto.createHash('sha256').update(pairingToken).digest('hex')
    const ts = now()
    const expiresAt = ts + BRIDGE_PAIRING_TTL_MS
    db.prepare(
      'UPDATE team_tenants SET bridge_pairing_token_hash = ?, bridge_pairing_expires_at = ?, updated_at = ? WHERE slug = ?'
    ).run(pairingTokenHash, expiresAt, ts, slug)
    return {
      slug,
      pairing_token: pairingToken,
      expires_at: expiresAt,
      install_cmd: buildInstallCmd(slug, row.execution_mode as ExecutionMode, pairingToken),
    }
  })

  app.post('/:slug/bridge/pair', async (req, reply) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid bridge pair payload')
    }
    const pairingToken = typeof body.pairing_token === 'string' ? body.pairing_token.trim() : ''
    const nodeName = typeof body.node_name === 'string' ? body.node_name.trim() : ''
    const hostOs = typeof body.host_os === 'string' ? body.host_os.trim() : ''
    if (!pairingToken || !nodeName || !hostOs) {
      throw failure(400, 'pairing_token, node_name, and host_os are required')
    }

    const tenant = db
      .prepare('SELECT slug, execution_mode, bridge_pairing_token_hash, bridge_pairing_expires_at FROM team_tenants WHERE slug = ?')
      .get(slug) as
      | { slug: string; execution_mode: ExecutionMode; bridge_pairing_token_hash: string | null; bridge_pairing_expires_at: number | null }
      | undefined
    if (!tenant || !tenant.bridge_pairing_token_hash) {
      return reply.code(401).send({ error: 'Invalid or expired pairing token' })
    }
    const ts = now()
    if (tenant.bridge_pairing_expires_at === null || tenant.bridge_pairing_expires_at === undefined || tenant.bridge_pairing_expires_at < ts) {
      return reply.code(401).send({ error: 'Invalid or expired pairing token' })
    }

    const candidateHash = crypto.createHash('sha256').update(pairingToken).digest('hex')
    const expectedBuf = Buffer.from(tenant.bridge_pairing_token_hash, 'utf8')
    const candidateBuf = Buffer.from(candidateHash, 'utf8')
    if (expectedBuf.length !== candidateBuf.length || !crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
      return reply.code(401).send({ error: 'Invalid or expired pairing token' })
    }

    const cliPool = sanitizeCliPool(body.cli_pool)
    const modelRouting = computeAutoModelRouting(cliPool)
    const nodeId = `node_${crypto.randomBytes(12).toString('hex')}`
    const nodeSecret = crypto.randomBytes(32).toString('base64url')
    const nodeSecretHash = crypto.createHash('sha256').update(nodeSecret).digest('hex')

    db.exec('BEGIN IMMEDIATE')
    try {
      const consumed = db
        .prepare(
          'UPDATE team_tenants SET bridge_pairing_token_hash = NULL, bridge_pairing_expires_at = NULL, model_routing_json = ?, updated_at = ? WHERE slug = ? AND bridge_pairing_token_hash = ?'
        )
        .run(JSON.stringify(modelRouting), ts, slug, tenant.bridge_pairing_token_hash)
      if (!consumed.changes) {
        db.exec('ROLLBACK')
        return reply.code(401).send({ error: 'Invalid or expired pairing token' })
      }
      db.prepare(
        `INSERT INTO team_bridge_nodes (
          id, team_slug, node_name, host_os, mode, cli_pool_json, status, node_secret_hash, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?, ?)`
      ).run(nodeId, slug, nodeName, hostOs, tenant.execution_mode, JSON.stringify(cliPool), nodeSecretHash, ts, ts)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback error
      }
      throw err
    }

    const nodeRow = db.prepare('SELECT * FROM team_bridge_nodes WHERE id = ?').get(nodeId)
    return reply.code(201).send({
      node: toBridgeNode(nodeRow),
      model_routing: modelRouting,
      node_secret: nodeSecret,
    })
  })

  app.get('/:slug/bridge/nodes', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    assertTeamMember(req, slug)
    const rows = db
      .prepare('SELECT * FROM team_bridge_nodes WHERE team_slug = ? ORDER BY created_at DESC')
      .all(slug)
    return { nodes: rows.map(toBridgeNode) }
  })

  app.post('/:slug/bridge/nodes/:nodeId/heartbeat', async (req, reply) => {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader)
    if (!match || !match[1]) {
      return reply.code(401).send({ error: 'Bridge node authorization required' })
    }
    const candidateSecret = match[1]
    const slug = normalizeSlug((req.params as any)?.slug)
    const nodeId = typeof (req.params as any)?.nodeId === 'string' ? (req.params as any).nodeId.trim() : ''
    const existing = db
      .prepare('SELECT * FROM team_bridge_nodes WHERE id = ? AND team_slug = ?')
      .get(nodeId, slug) as any
    if (!existing || existing.status === 'revoked' || !existing.node_secret_hash) {
      return reply.code(401).send({ error: 'Invalid bridge node credentials' })
    }
    const candidateHash = crypto.createHash('sha256').update(candidateSecret).digest('hex')
    const expectedBuf = Buffer.from(String(existing.node_secret_hash), 'utf8')
    const candidateBuf = Buffer.from(candidateHash, 'utf8')
    if (expectedBuf.length !== candidateBuf.length || !crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
      return reply.code(401).send({ error: 'Invalid bridge node credentials' })
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const ts = now()
    const nextCliPoolJson =
      body.cli_pool !== undefined ? JSON.stringify(sanitizeCliPool(body.cli_pool)) : String(existing.cli_pool_json)

    db.prepare(
      "UPDATE team_bridge_nodes SET status = 'online', last_seen_at = ?, cli_pool_json = ? WHERE id = ? AND team_slug = ?"
    ).run(ts, nextCliPoolJson, nodeId, slug)

    const updated = db.prepare('SELECT * FROM team_bridge_nodes WHERE id = ?').get(nodeId)
    return { node: toBridgeNode(updated) }
  })

  app.delete('/:slug/bridge/nodes/:nodeId', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    assertTeamAdmin(req, slug)
    const nodeId = typeof (req.params as any)?.nodeId === 'string' ? (req.params as any).nodeId.trim() : ''
    const existing = db
      .prepare('SELECT id FROM team_bridge_nodes WHERE id = ? AND team_slug = ?')
      .get(nodeId, slug)
    if (!existing) {
      throw failure(404, 'Bridge node not found')
    }
    db.prepare(
      "UPDATE team_bridge_nodes SET status = 'revoked', node_secret_hash = NULL WHERE id = ? AND team_slug = ?"
    ).run(nodeId, slug)
    return { ok: true, id: nodeId, status: 'revoked' }
  })

  const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000
  const ASSIGNABLE_ROLES = new Set(['admin', 'member'])
  const MEMBER_STATUSES = new Set<TeamMemberStatus>(['active', 'read_only'])

  const toMember = (row: any): TeamMember => ({
    team_slug: String(row.team_slug),
    user_id: String(row.user_id),
    role: row.role as TeamMemberRole,
    status: row.status as TeamMemberStatus,
    joined_at: Number(row.joined_at),
  })

  app.post('/:slug/invites', async (req, reply) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    assertTeamAdmin(req, slug)
    const who = actor(req)
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>

    const role = typeof body.role === 'string' ? body.role.trim().toLowerCase() : 'member'
    if (!ASSIGNABLE_ROLES.has(role)) {
      throw failure(400, 'Invalid invite role')
    }

    const ts = now()
    const expiresAt =
      typeof body.expires_at === 'number' && Number.isFinite(body.expires_at)
        ? Math.floor(body.expires_at)
        : typeof body.expires_in_ms === 'number' && Number.isFinite(body.expires_in_ms)
          ? ts + Math.floor(body.expires_in_ms)
          : ts + DEFAULT_INVITE_TTL_MS

    const inviteId = `inv_${crypto.randomBytes(12).toString('hex')}`
    const inviteToken = crypto.randomBytes(24).toString('base64url')
    const tokenHash = crypto.createHash('sha256').update(inviteToken).digest('hex')

    db.prepare(
      `INSERT INTO team_invites (
        id, team_slug, token_hash, role, expires_at, used_at, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(inviteId, slug, tokenHash, role, expiresAt, who.id, ts)

    return reply.code(201).send({
      invite_id: inviteId,
      invite_token: inviteToken,
      invite_url: `/team/${slug}/invite?token=${inviteToken}`,
      role,
      expires_at: expiresAt,
    })
  })

  app.post('/:slug/invites/preview', async (req, reply) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const body = req.body as Record<string, unknown> | null
    const inviteToken = typeof body?.invite_token === 'string' ? body.invite_token.trim() : ''
    if (!inviteToken) {
      throw failure(400, 'invite_token is required')
    }
    const tenant = db
      .prepare('SELECT slug, name FROM team_tenants WHERE slug = ?')
      .get(slug) as { slug: string; name: string } | undefined
    if (!tenant) {
      return { valid: false, reason: 'invalid_token' }
    }
    const candidateHash = crypto.createHash('sha256').update(inviteToken).digest('hex')
    const candidateBuf = Buffer.from(candidateHash, 'utf8')
    const invites = db
      .prepare('SELECT id, token_hash, role, expires_at, used_at FROM team_invites WHERE team_slug = ?')
      .all(slug) as Array<{
      id: string
      token_hash: string
      role: string
      expires_at: number
      used_at: number | null
    }>
    let matched: (typeof invites)[number] | null = null
    for (const inv of invites) {
      const expectedBuf = Buffer.from(inv.token_hash, 'utf8')
      if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
        matched = inv
        break
      }
    }
    if (!matched) {
      return { valid: false, reason: 'invalid_token' }
    }
    const ts = now()
    if (matched.used_at !== null) {
      return { team_name: tenant.name, slug: tenant.slug, role: matched.role, valid: false, reason: 'already_used' }
    }
    if (matched.expires_at < ts) {
      return { team_name: tenant.name, slug: tenant.slug, role: matched.role, valid: false, reason: 'expired' }
    }
    return { team_name: tenant.name, slug: tenant.slug, role: matched.role, valid: true, reason: null }
  })

  app.post('/:slug/invites/accept', async (req, reply) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const who = actor(req)
    const body = req.body as Record<string, unknown> | null
    const inviteToken = typeof body?.invite_token === 'string' ? body.invite_token.trim() : ''
    if (!inviteToken) {
      throw failure(400, 'invite_token is required')
    }

    const tenant = db
      .prepare('SELECT slug, owner_id, billing_status FROM team_tenants WHERE slug = ?')
      .get(slug) as { slug: string; owner_id: string; billing_status: string } | undefined
    if (!tenant) {
      throw failure(404, 'Team not found')
    }

    const candidateHash = crypto.createHash('sha256').update(inviteToken).digest('hex')
    const candidateBuf = Buffer.from(candidateHash, 'utf8')
    const invites = db
      .prepare('SELECT id, token_hash, role, expires_at, used_at FROM team_invites WHERE team_slug = ?')
      .all(slug) as Array<{
      id: string
      token_hash: string
      role: string
      expires_at: number
      used_at: number | null
    }>

    let matched: (typeof invites)[number] | null = null
    for (const inv of invites) {
      const expectedBuf = Buffer.from(inv.token_hash, 'utf8')
      if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
        matched = inv
        break
      }
    }

    if (!matched) {
      return reply.code(401).send({ error: 'Invalid invite token', code: 'invalid_invite_token' })
    }

    const ts = now()
    if (matched.used_at !== null || matched.expires_at < ts) {
      return reply.code(410).send({ error: 'Invite token already used or expired' })
    }

    const existingMember = db
      .prepare('SELECT team_slug, user_id, role, status, joined_at FROM team_members WHERE team_slug = ? AND user_id = ?')
      .get(slug, who.id) as any
    const inviteRole = matched.role as TeamMemberRole
    if (tenant.owner_id === who.id) {
      return {
        member: existingMember
          ? toMember(existingMember)
          : { team_slug: slug, user_id: who.id, role: 'owner' as TeamMemberRole, status: 'active' as TeamMemberStatus, joined_at: ts },
        already_member: true,
      }
    }
    if (existingMember) {
      const currentRole = String(existingMember.role) as TeamMemberRole
      if (currentRole === 'owner' || (ROLE_RANK[currentRole] ?? 0) >= (ROLE_RANK[inviteRole] ?? 0)) {
        return { member: toMember(existingMember), already_member: true }
      }
    }

    // F1-B: Gate 2 `dev` staging (NAIA_TEAM_BILLING_ENFORCE=0) keeps accepted
    // members `active`; default preserves the existing soft-freeze evaluation.
    const nextStatus: TeamMemberStatus = !isTeamBillingEnforced()
      ? 'active'
      : tenant.billing_status === 'soft_frozen' || existingMember?.status === 'read_only'
        ? 'read_only'
        : 'active'

    db.exec('BEGIN IMMEDIATE')
    try {
      const consumed = db
        .prepare('UPDATE team_invites SET used_at = ? WHERE id = ? AND used_at IS NULL')
        .run(ts, matched.id)
      if (!consumed.changes) {
        db.exec('ROLLBACK')
        return reply.code(410).send({ error: 'Invite token already used' })
      }
      db.prepare(
        `INSERT INTO team_members (team_slug, user_id, role, status, joined_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(team_slug, user_id) DO UPDATE SET role = excluded.role, status = excluded.status`
      ).run(slug, who.id, inviteRole, nextStatus, ts)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback error
      }
      throw err
    }

    const memberRow = db
      .prepare('SELECT team_slug, user_id, role, status, joined_at FROM team_members WHERE team_slug = ? AND user_id = ?')
      .get(slug, who.id)
    return { member: toMember(memberRow) }
  })

  app.get('/:slug/members', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    assertTeamMember(req, slug)
    const rows = db
      .prepare('SELECT team_slug, user_id, role, status, joined_at FROM team_members WHERE team_slug = ? ORDER BY joined_at ASC')
      .all(slug)
    return { members: rows.map(toMember) }
  })

  app.patch('/:slug/members/:userId', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    assertTeamAdmin(req, slug)
    const userId = typeof (req.params as any)?.userId === 'string' ? (req.params as any).userId.trim() : ''
    const existing = db
      .prepare('SELECT team_slug, user_id, role, status, joined_at FROM team_members WHERE team_slug = ? AND user_id = ?')
      .get(slug, userId) as any
    if (!existing) {
      throw failure(404, 'Team member not found')
    }

    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid member update payload')
    }

    let nextRole = String(existing.role)
    if (body.role !== undefined) {
      if (existing.role === 'owner') {
        throw failure(403, 'Cannot demote team owner')
      }
      const candidateRole = typeof body.role === 'string' ? body.role.trim().toLowerCase() : ''
      if (!ASSIGNABLE_ROLES.has(candidateRole)) {
        throw failure(400, 'Invalid member role')
      }
      nextRole = candidateRole
    }

    let nextStatus = String(existing.status) as TeamMemberStatus
    if (body.status !== undefined) {
      const candidateStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : ''
      if (!MEMBER_STATUSES.has(candidateStatus as TeamMemberStatus)) {
        throw failure(400, 'Invalid member status')
      }
      nextStatus = candidateStatus as TeamMemberStatus
    }

    db.prepare('UPDATE team_members SET role = ?, status = ? WHERE team_slug = ? AND user_id = ?').run(
      nextRole,
      nextStatus,
      slug,
      userId
    )
    const updated = db
      .prepare('SELECT team_slug, user_id, role, status, joined_at FROM team_members WHERE team_slug = ? AND user_id = ?')
      .get(slug, userId)
    return { member: toMember(updated) }
  })

  const computeTenantMonthlyCost = (row: any): number => {
    const plan = String(row.plan || 'starter')
    const caps = getTeamPlanCapabilities(plan)
    const countRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM team_members WHERE team_slug = ?')
      .get(String(row.slug)) as { cnt: number } | undefined
    const memberCount = Number(countRow?.cnt ?? 0)
    const extraSeats = caps.maxSeats > 0 ? Math.max(0, memberCount - caps.maxSeats) : 0
    const customDomainAddon = !caps.customDomainIncluded && Boolean(row.custom_domain)
    return computeTeamMonthlyCreditCost({ plan, extraSeats, customDomainAddon })
  }

  app.get('/:slug/billing', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const { tenant: row } = assertTeamMember(req, slug)
    // F1-B: Gate 2 `dev` staging (NAIA_TEAM_BILLING_ENFORCE=0) keeps
    // `active` / 0 even with 2+ seats; default preserves existing behavior.
    const monthlyCost = isTeamBillingEnforced() ? computeTenantMonthlyCost(row) : 0
    const creditBalance = Number(row.credit_balance ?? 0)
    const graceStartedAt = row.grace_started_at === null || row.grace_started_at === undefined ? null : Number(row.grace_started_at)
    const evaluated = evaluateTeamBillingState({
      monthlyCost,
      creditBalance,
      graceStartedAt,
      now: now(),
    })
    return {
      slug,
      plan: String(row.plan || 'starter'),
      monthly_cost: monthlyCost,
      credit_balance: creditBalance,
      billing_status: evaluated.status,
      grace_started_at: graceStartedAt,
      grace_days_remaining: evaluated.grace_days_remaining,
      frozen_features: evaluated.frozen_features,
      data_preserved: evaluated.data_preserved,
    }
  })

  app.post('/:slug/billing/sync', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw failure(400, 'Invalid billing sync payload')
    }
    if (typeof body.credit_balance !== 'number' || !Number.isFinite(body.credit_balance) || body.credit_balance < 0) {
      throw failure(400, 'credit_balance must be a non-negative number')
    }
    const creditBalance = Math.floor(body.credit_balance)
    const evalNow =
      typeof body.now === 'number' && Number.isFinite(body.now) ? Math.floor(body.now) : now()
    const monthlyCost = computeTenantMonthlyCost(row)
    const prevGraceStartedAt =
      row.grace_started_at === null || row.grace_started_at === undefined ? null : Number(row.grace_started_at)

    const evaluated = evaluateTeamBillingState({
      monthlyCost,
      creditBalance,
      graceStartedAt: prevGraceStartedAt,
      now: evalNow,
    })
    const nextGraceStartedAt =
      evaluated.status === 'active' ? null : (prevGraceStartedAt ?? evalNow)

    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        'UPDATE team_tenants SET billing_status = ?, grace_started_at = ?, credit_balance = ?, updated_at = ? WHERE slug = ?'
      ).run(evaluated.status, nextGraceStartedAt, creditBalance, evalNow, slug)

      if (evaluated.status === 'soft_frozen') {
        db.prepare(
          "UPDATE team_members SET status = 'read_only' WHERE team_slug = ? AND role != 'owner' AND status = 'active'"
        ).run(slug)
      } else if (evaluated.status === 'active') {
        db.prepare(
          "UPDATE team_members SET status = 'active' WHERE team_slug = ? AND status = 'read_only'"
        ).run(slug)
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore rollback error
      }
      throw err
    }

    return {
      slug,
      plan: String(row.plan || 'starter'),
      monthly_cost: monthlyCost,
      credit_balance: creditBalance,
      billing_status: evaluated.status,
      grace_started_at: nextGraceStartedAt,
      grace_days_remaining: evaluated.grace_days_remaining,
      frozen_features: evaluated.frozen_features,
      data_preserved: evaluated.data_preserved,
    }
  })

  app.get('/:slug/domain', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const caps = getTeamPlanCapabilities(String(row.plan || 'starter'))
    const tlsStatus: 'active' | 'pending_dns' =
      row.custom_domain_tls_status === 'active' ? 'active' : 'pending_dns'
    const cnameVerified =
      tlsStatus === 'active' &&
      row.custom_domain_verified_at !== null &&
      row.custom_domain_verified_at !== undefined
    return {
      custom_domain: row.custom_domain ? String(row.custom_domain) : null,
      cname_target: CNAME_TARGET,
      cname_verified: cnameVerified,
      tls_status: tlsStatus,
      plan_eligible: caps.customDomainIncluded,
    }
  })

  app.post('/:slug/domain/verify', async (req, reply) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    const row = assertTeamAdmin(req, slug)
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>

    let targetDomain = row.custom_domain ? String(row.custom_domain).trim().toLowerCase() : ''
    if (body.custom_domain !== undefined && body.custom_domain !== null && String(body.custom_domain).trim() !== '') {
      const candidate = String(body.custom_domain).trim().toLowerCase().replace(/\.+$/, '')
      if (!HOSTNAME_RE.test(candidate)) {
        throw failure(400, 'Invalid custom_domain hostname')
      }
      targetDomain = candidate
    }
    if (!targetDomain) {
      throw failure(400, 'custom_domain is required')
    }

    const caps = getTeamPlanCapabilities(String(row.plan || 'starter'))
    if (!caps.customDomainIncluded && body.custom_domain_addon !== true) {
      return reply.code(402).send({ error: 'Custom domain requires Pro/Team/Enterprise plan or custom_domain_addon' })
    }

    const result = await verifyCustomDomainDns(targetDomain, opts.resolveCname)
    const ts = now()
    const verifiedAt = result.cname_verified ? ts : null
    db.prepare(
      'UPDATE team_tenants SET custom_domain = ?, custom_domain_verified_at = ?, custom_domain_tls_status = ?, updated_at = ? WHERE slug = ?'
    ).run(result.domain, verifiedAt, result.tls_status, ts, slug)

    return {
      ok: true,
      domain: result.domain,
      cname_target: result.cname_target,
      cname_verified: result.cname_verified,
      tls_status: result.tls_status,
      resolved_records: result.resolved_records,
    }
  })

  app.post('/:slug/bridge/onprem-bundle', async (req) => {
    const slug = normalizeSlug((req.params as any)?.slug)
    assertTeamAdmin(req, slug)
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>
    const hubUrl = typeof body.hub_url === 'string' && body.hub_url.trim() ? body.hub_url.trim() : undefined

    const pairingToken = crypto.randomBytes(32).toString('hex')
    const pairingTokenHash = crypto.createHash('sha256').update(pairingToken).digest('hex')
    const bundle = buildOnpremInstallBundle({ slug, pairingToken, hubUrl })
    const ts = now()
    const expiresAt = ts + BRIDGE_PAIRING_TTL_MS

    db.prepare(
      'UPDATE team_tenants SET bridge_pairing_token_hash = ?, bridge_pairing_expires_at = ?, updated_at = ? WHERE slug = ?'
    ).run(pairingTokenHash, expiresAt, ts, slug)

    return {
      ok: true,
      slug,
      mode: 'onprem_bridge' as const,
      ...bundle,
    }
  })
}
