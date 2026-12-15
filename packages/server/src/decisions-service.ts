// Unified human-review inbox (single backend source of truth).
//
// Aggregates every active human-action-required item plus the permanent
// completed decision/approval history from:
//   1. messenger approval requests and their approval-code resolutions
//      (pending AND decided approvals are preserved),
//   2. work-ledger `waiting_human` items,
//   3. publish-review items (extensible slot, wired when present).
//
// Items dedupe strictly by explicit linkage id (`decisionId`: shared
// approval/card/plan id) so the same item is never double-counted. Human
// resolutions append to a permanent JSONL audit log under the workspace state
// dir, so history survives git syncs. Everything instance-specific (role
// names, channels, hosts) lives in the underlying stores or env — this module
// ships zero built-in names.
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { withFileLock } from "./file-lock.js"
import { MessengerStore, approvalCodeMatches, classifyApprovalDecision, stripCodeBlocksAndUrls } from "./messenger-store.js"
import { PublishStore } from "./publish-store.js"
import { MessengerWatch, defaultWakeSpoolDir } from "./messenger-watch.js"
import { inferTenantSlugFromRoot, resolveTenantOverridePath } from "./team-context.js"

export type DecisionKind = "approval" | "publish" | "publish_review" | "work"
export type DecisionStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "withdrawn"
  | "acknowledged"
  | "resolved"
  | "expired"
  | "invalidated"
export type DecisionAction = "approve" | "reject" | "acknowledge" | "comment" | "withdraw"

export interface DecisionAttachment {
  id: string
  name: string
  mime: string
  size: number
}

export interface DecisionItem {
  /** Namespaced id: `approval:<messageId>` | `work:<role>:<itemId>` | `publish:<key>`. */
  id: string
  /** Explicit linkage id used for cross-source dedup. */
  decisionId: string
  /** Stable human-facing id for copy/share (`MAIL-*`, `PLAN-* *`, `DEC-*`, `PUB-*`). */
  displayId: string
  kind: DecisionKind
  status: DecisionStatus
  title: string
  detail: string | null
  /**
   * Untruncated request text for approval items (list `detail` stays short).
   * Present on `approval:*` / `channel-approval:*`; null or absent otherwise.
   */
  fullDetail?: string | null
  /**
   * Messenger attachments of the approval request message
   * (`approval:*` message itself, `channel-approval:*` preceding request message).
   */
  attachments?: DecisionAttachment[] | null
  source: string | null
  path: string | null
  url: string | null
  actor: string | null
  method: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface DecisionCounts {
  total: number
  approvals: number
  workWaits: number
  publish: number
}

export interface DecisionsSnapshot {
  pending: DecisionItem[]
  history: DecisionItem[]
  counts: DecisionCounts
  /** Sources whose scan failed but did not take down the inbox (e.g. "publish"). */
  warnings: string[]
}

export interface DecisionAuditEntry {
  at: string
  id: string
  decisionId: string
  kind: DecisionKind
  action: DecisionAction
  outcome: DecisionStatus
  actor: string
  via: string
  title: string
  comment: string | null
}

function validateAuditFileOverride(raw: unknown): string {
  if (typeof raw !== "string") fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
  const trimmed = raw.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
  if (!path.isAbsolute(trimmed)) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
  if (trimmed.endsWith("/") || trimmed.endsWith(path.sep)) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
  const rawSegments = trimmed.split(/[\\/]/).filter(Boolean)
  if (rawSegments.length === 0 || rawSegments.includes("..")) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)

  const resolved = path.resolve(trimmed)
  const rootPrefix = path.parse(resolved).root
  if (resolved === rootPrefix) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)

  const parentParts = path.dirname(resolved).slice(rootPrefix.length).split(path.sep).filter(Boolean)
  let current = rootPrefix
  for (const part of parentParts) {
    current = path.join(current, part)
    let st: fs.Stats
    try {
      st = fs.lstatSync(current)
    } catch (err: any) {
      if (err?.code === "ENOENT") break
      fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
    }
    if (st.isSymbolicLink() || !st.isDirectory()) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
  }

  for (const candidate of [resolved, `${resolved}.lock`]) {
    try {
      const st = fs.lstatSync(candidate)
      if (st.isSymbolicLink() || !st.isFile()) fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
    } catch (err: any) {
      if (err?.code !== "ENOENT") fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
    }
  }

  return resolved
}

export function decisionsAuditPath(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  teamSlug?: string | null,
): string {
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  const override = env.NAIA_DECISIONS_AUDIT_FILE
  if (override !== undefined && override !== "") {
    const validated = validateAuditFileOverride(override)
    return effectiveSlug ? resolveTenantOverridePath(validated, effectiveSlug, { isDir: false }) : validated
  }
  return path.join(root, ".agents", "work", "state", "decisions-audit.jsonl")
}

export function messengerDbPath(root: string, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
  const raw = typeof env.NAIA_MESSENGER_DB === "string" && env.NAIA_MESSENGER_DB.trim()
    ? env.NAIA_MESSENGER_DB.trim()
    : path.join(root, "data-company", "messenger", "messenger.db")
  return path.isAbsolute(raw) ? raw : path.join(root, raw)
}

function fail(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode })
}

function oneLine(text: string, max = 160): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max) + "…" : flat
}

function msToIso(ms: unknown): string | null {
  const n = typeof ms === "number" ? ms : Number(ms)
  if (!Number.isSafeInteger(n) || n <= 0) return null
  try {
    return new Date(n).toISOString()
  } catch {
    return null
  }
}

function formatApprovalDecisionId(planCode: unknown, stepCode: unknown): string {
  const plan = String(planCode ?? "").trim()
  const step = String(stepCode ?? "").trim()
  return step ? `${plan}/${step}` : plan
}

function formatApprovalCodeLabel(planCode: unknown, stepCode: unknown): string {
  const plan = String(planCode ?? "").trim()
  const step = String(stepCode ?? "").trim()
  return step ? `${plan} ${step}` : plan
}

/**
 * UX bundle: stable human-facing id shared with the dashboard client.
 * Approval code when present (pair decisionIds read `PLAN/STEP` as `PLAN STEP`,
 * matching the card code label); otherwise `DEC-<last-8>` for `approval:*`,
 * `PUB-<first-8>` for publish keys, `DEC-<last-8>` fallback.
 */
export function decisionDisplayId(id: string, decisionId: string, kind: DecisionKind): string {
  const did = String(decisionId ?? "").trim()
  if (kind === "approval" && did) return did.replace("/", " ")
  if (id.startsWith("publish:")) {
    const key = id.slice("publish:".length)
    return `PUB-${key.slice(0, 8).toUpperCase()}`
  }
  const tail = id.includes(":") ? id.slice(id.lastIndexOf(":") + 1) : id
  return `DEC-${tail.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(-8)}`
}

/**
 * task_id marker for opinion replies posted via the comment endpoint.
 * The channel-code parser skips these so an opinion can never flip a
 * pending card (the structured path uses `skipTextApproval` instead).
 */
export const DECISION_COMMENT_TASK_ID = "decision-comment"

// --- messenger approvals (pending + decided, preserved) ---------------------

function readApprovalItems(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  dbPathOverride?: string,
  teamSlug?: string | null,
): { pending: DecisionItem[]; history: DecisionItem[] } {
  const pending: DecisionItem[] = []
  const history: DecisionItem[] = []
  const dbPath = dbPathOverride ?? messengerDbPath(root, env)
  if (!fs.existsSync(dbPath)) return { pending, history }
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    db.exec("PRAGMA busy_timeout=5000")
    const hasTeamSlugCol = (
      db.prepare("PRAGMA table_info(channels)").all() as Array<{ name?: string }>
    ).some((c) => c.name === "team_slug")
    const messageCols = new Set(
      (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string }>)
        .map((c) => String(c.name ?? "")),
    )
    const approvalCols = new Set(
      (db.prepare("PRAGMA table_info(approvals)").all() as Array<{ name?: string }>)
        .map((c) => String(c.name ?? "")),
    )
    if (!messageCols.has("edit_version") || !approvalCols.has("approved_body_sha256")) {
      // Legacy databases may predate approval provenance columns. Preserve
      // already-decided rows for inbox history and fail closed on edit/delete.
      if (approvalCols.has("status") && messageCols.has("edited_at") && messageCols.has("deleted_at")) {
        const rows = db.prepare(
          `SELECT a.message_id, a.plan_code, a.step_code, a.status, a.decided_by, a.decided_at,
                  m.channel_id, m.author_id, m.body, m.created_at, m.edited_at, m.deleted_at
           FROM approvals a JOIN messages m ON m.id=a.message_id
           ${hasTeamSlugCol ? "JOIN channels c ON c.id=m.channel_id" : ""}
           WHERE ${hasTeamSlugCol ? (effectiveSlug ? "c.team_slug=?" : "c.team_slug IS NULL") : "1=1"}
           ORDER BY m.id`,
        ).all(...(hasTeamSlugCol && effectiveSlug ? [effectiveSlug] : [])) as any[]
        for (const row of rows) {
          const body = String(row.body ?? "")
          const titleMatch = body.match(/^1\.\s*제목:\s*(.+)$/m)
          const codeLabel = formatApprovalCodeLabel(row.plan_code, row.step_code)
          const formInvalid = row.edited_at != null || row.deleted_at != null
          const status: DecisionStatus = formInvalid ? "invalidated" : row.status === "approved" ? "approved" : row.status === "rejected" ? "rejected" : row.status === "withdrawn" ? "withdrawn" : "pending"
          const item: DecisionItem = {
            id: `approval:${String(row.message_id)}`,
            decisionId: formatApprovalDecisionId(row.plan_code, row.step_code),
            displayId: decisionDisplayId(`approval:${String(row.message_id)}`, formatApprovalDecisionId(row.plan_code, row.step_code), "approval"),
            kind: "approval", status,
            title: oneLine(titleMatch ? titleMatch[1].trim() : body.split("\n").find(Boolean) ?? codeLabel),
            detail: formatApprovalDetail(body, `${codeLabel} · ${oneLine(String(row.channel_id ?? ""), 80)}`),
            fullDetail: formatFullDetail(body, `${codeLabel} · ${oneLine(String(row.channel_id ?? ""), 80)}`),
            source: `messenger:${String(row.channel_id ?? "")}`, path: null, url: extractApprovalDocUrl(body),
            actor: row.decided_by ? String(row.decided_by) : String(row.author_id ?? ""), method: "approval-code",
            createdAt: msToIso(row.created_at), updatedAt: row.decided_at ? msToIso(row.decided_at) : msToIso(row.created_at),
          }
          if (item.status === "pending") pending.push(item)
          else history.push(item)
        }
      }
      return { pending, history }
    }
    if (!hasTeamSlugCol && effectiveSlug) return { pending, history }
    // P1-3: deleted form rows are NOT filtered out: the terminal
    // invalidated_by_edit/invalidated_by_delete DB state is read as-is so the
    // inbox never shows a stale pending for an edited/deleted form.
    const rows = (
      hasTeamSlugCol
        ? effectiveSlug
          ? db.prepare(
              `SELECT a.message_id, a.plan_code, a.step_code, a.status, a.decided_by, a.decided_at,
                      a.approved_body_sha256, a.decision_method, a.decision_message_id,
                      m.channel_id, m.author_id, m.author_kind, m.body, m.created_at,
                      m.edited_at, m.edit_version, m.deleted_at
               FROM approvals a
               JOIN messages m ON m.id = a.message_id
               JOIN channels c ON c.id = m.channel_id
               WHERE c.team_slug = ?
               ORDER BY m.id`,
            ).all(effectiveSlug)
          : db.prepare(
              `SELECT a.message_id, a.plan_code, a.step_code, a.status, a.decided_by, a.decided_at,
                      a.approved_body_sha256, a.decision_method, a.decision_message_id,
                      m.channel_id, m.author_id, m.author_kind, m.body, m.created_at,
                      m.edited_at, m.edit_version, m.deleted_at
               FROM approvals a
               JOIN messages m ON m.id = a.message_id
               JOIN channels c ON c.id = m.channel_id
               WHERE c.team_slug IS NULL
               ORDER BY m.id`,
            ).all()
        : db.prepare(
            `SELECT a.message_id, a.plan_code, a.step_code, a.status, a.decided_by, a.decided_at,
                    a.approved_body_sha256, a.decision_method, a.decision_message_id,
                    m.channel_id, m.author_id, m.author_kind, m.body, m.created_at,
                    m.edited_at, m.edit_version, m.deleted_at
             FROM approvals a JOIN messages m ON m.id = a.message_id
             ORDER BY m.id`,
          ).all()
    ) as any[]
    for (const row of rows) {
      const body = String(row.body ?? "")
      const titleMatch = body.match(/^1\.\s*제목:\s*(.+)$/m)
      const rawTitle = titleMatch ? titleMatch[1].trim() : body.split("\n").map((l) => l.trim()).find(Boolean) ?? ""
      const messageId = String(row.message_id)
      const codeLabel = formatApprovalCodeLabel(row.plan_code, row.step_code)
      // Invalidated terminal states take precedence over stale pending: an
      // edited/deleted form is exposed as invalidated history, never pending.
      const formEdited = (row.edited_at !== null && row.edited_at !== undefined) || Number(row.edit_version ?? 0) > 0
      const formDeleted = row.deleted_at !== null && row.deleted_at !== undefined
      const dbStatus = String(row.status ?? "pending")
      const terminal: DecisionStatus =
        dbStatus === "invalidated_by_edit" || dbStatus === "invalidated_by_delete" ? "invalidated"
        : formEdited || formDeleted ? "invalidated"
        : dbStatus === "approved" ? "approved"
        : dbStatus === "rejected" ? "rejected"
        : dbStatus === "withdrawn" ? "withdrawn"
        : "pending"
      const item: DecisionItem = {
        id: `approval:${messageId}`,
        decisionId: formatApprovalDecisionId(row.plan_code, row.step_code),
        displayId: decisionDisplayId(`approval:${messageId}`, formatApprovalDecisionId(row.plan_code, row.step_code), "approval"),
        kind: "approval",
        status: terminal,
        title: oneLine(rawTitle) || codeLabel,
        detail: formatApprovalDetail(body, `${codeLabel} · ${oneLine(String(row.channel_id ?? ""), 80)}`),
        fullDetail: formatFullDetail(body, `${codeLabel} · ${oneLine(String(row.channel_id ?? ""), 80)}`),
        attachments: queryDecisionAttachments(db, messageId, effectiveSlug),
        source: `messenger:${String(row.channel_id ?? "")}`,
        path: null,
        url: extractApprovalDocUrl(body),
        actor: row.decided_by ? String(row.decided_by) : String(row.author_id ?? ""),
        method: "approval-code",
        createdAt: msToIso(row.created_at),
        updatedAt: row.decided_at ? msToIso(row.decided_at) : msToIso(row.created_at),
      }
      if (item.status === "pending") pending.push(item)
      else history.push(item)
    }
  } catch {
    return { pending, history }
  } finally {
    try {
      db?.close()
    } catch {}
  }
  return { pending, history }
}

// --- channel approval code parsing (#업무-요청: standalone + inline) --------

export interface ChannelApprovalMessageRow {
  id: string | number
  author_id: string
  author_kind: string
  body: string
  reply_to_id?: string | null
  created_at: number | string | null
  /** P1-3: present when read from the channel message table (edit/delete-aware). */
  edited_at?: number | null
  edit_version?: number | null
  deleted_at?: number | null
  /** UX bundle: comment-endpoint marker (`decision-comment`) — never a decision. */
  task_id?: string | null
}

const CHANNEL_APPROVAL_CHANNEL_ID = "업무-요청"
const CHANNEL_APPROVAL_LOOKBACK_LIMIT = 5
const CHANNEL_APPROVAL_LOOKBACK_WINDOW_MS = 600_000
const STANDALONE_APPROVAL_CODE_RE = /^[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,12}){1,4}$/
const INLINE_APPROVAL_CODE_RE =
  /^[ \t]*(?:[-*][ \t]*|\d+\.[ \t]*)?(?:\*\*)?승인[ \t]*코드(?:\*\*)?[ \t]*[:：][ \t]*`?([A-Z0-9][A-Z0-9-]{2,})`?[ \t]*\r?$/m
// Section-scoped approval extraction: explicit "4. 승인 코드" / "Approval code" headers
// restrict code lookup to that section so superseded codes in 2. 요약 never surface.
export const SERVER_APPROVAL_SECTION_HEADER_RE =
  /^[ \t]*(?:#{1,6}[ \t]+)?(?:[-*•][ \t]+)?(?:\*{1,2})?(?:\d+[.)][ \t]+)?(?:\*{1,2})?(?:승인[ \t]*코드|approval[ \t]*codes?)(?:[ \t]*\([^)\r\n]{1,40}\))?(?:\*{1,2})?(?:[ \t]*[:：](.*)|[ \t]*$|[ \t]+(`?[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4}`?(?:[\s,/]+.*)?))$/i
const SERVER_APPROVAL_SECTION_END_RE =
  /^[ \t]*(?:(?:\*{1,2})?\d+[.)][ \t]+\S|#{1,6}[ \t]+\S|(?:---+|\*\*\*+|___+)[ \t]*$)/
const SERVER_CODE_TOKEN_SRC = "[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4}"
const SERVER_CODE_LEADING_RE = new RegExp(`^\\s*\`?(${SERVER_CODE_TOKEN_SRC})\`?(?![A-Za-z0-9_-])`)
const SERVER_CODE_TOKEN_RE = new RegExp(`^\`?(${SERVER_CODE_TOKEN_SRC})\`?$`)
const SERVER_KNOWN_PREFIX_SCAN_RE =
  /(?<![A-Za-z0-9_/-])((?:DEPLOY|MAIL|APPROVE|ADK|NAIA|AX|PROD|DEV|RELEASE|SEND|PAY|PUBLISH|EXEC|PLAN|STEP)(?:-[A-Z0-9]{2,16}){1,4})(?![A-Za-z0-9_-])/g
const SERVER_KNOWN_PREFIX_TEST_RE =
  /(?<![A-Za-z0-9_/-])((?:DEPLOY|MAIL|APPROVE|ADK|NAIA|AX|PROD|DEV|RELEASE|SEND|PAY|PUBLISH|EXEC|PLAN|STEP)(?:-[A-Z0-9]{2,16}){1,4})(?![A-Za-z0-9_-])/
// NOTE: "TEST" is intentionally NOT a placeholder word here:
// PROD-TEST-0001 / TEST-CODE-01 are live contract codes in channel-code tests.
const SERVER_PLACEHOLDER_WORDS = new Set(["EXAMPLE", "SAMPLE", "DUMMY", "PLACEHOLDER"])
const SERVER_REPEATED_PLACEHOLDER_SEGMENT_RE = /^([XYZ09])\1{3,}$/
const SERVER_SUPERSEDED_RE =
  /(?:앞\s*코드|이전\s*코드|기존\s*코드|옛\s*코드|구\s*코드|폐기|취소|무효|사용하지|쓰지\s*않|쓰지\s*마|무시|\bsuperseded\b|\breplaced\b|\bdeprecated\b|\bcancel(?:led|ed)?\b|\bobsolete\b|\bdo\s+not\s+use\b|\bdon'?t\s+use\b|\bno\s+longer\s+valid\b)/i

export function hasApprovalSectionHeader(body: string): boolean {
  if (!body) return false
  return body
    .replace(/(```|~~~)[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ""))
    .split(/\r?\n/)
    .some((line) => !/^[ \t]*>/.test(line) && SERVER_APPROVAL_SECTION_HEADER_RE.test(line))
}

function isServerPlaceholderApprovalCode(code: string): boolean {
  const segments = code.toUpperCase().split("-")
  return segments.some(
    (seg) => SERVER_REPEATED_PLACEHOLDER_SEGMENT_RE.test(seg) || SERVER_PLACEHOLDER_WORDS.has(seg),
  )
}

function cleanServerSectionLine(line: string): string {
  let cleaned = line
    .replace(/~~[^~\n]+~~/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
  // Drop "(superseded note containing old code)", e.g. "(이전 코드 MAIL-111111 대체)".
  cleaned = cleaned.replace(/\(([^()\n]{1,160})\)/g, (full, inner: string) =>
    SERVER_KNOWN_PREFIX_TEST_RE.test(inner) && SERVER_SUPERSEDED_RE.test(inner) ? " " : full,
  )
  return cleaned
}

// Extracts the active single approval code from an explicit approval section.
// PLAN/STEP pairs belong to the approvals table (not channel codes) -> null.
// Empty/placeholder-only sections fail closed -> null (never scans 2. 요약).
function extractSectionApprovalCode(body: string): string | null {
  const rawLines = body
    .replace(/(```|~~~)[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ""))
    .split(/\r?\n/)
  let hasSection = false
  let inSection = false
  let inlineRest = ""
  const followLines: string[] = []
  for (const rawLine of rawLines) {
    if (/^[ \t]*>/.test(rawLine)) continue
    const m = SERVER_APPROVAL_SECTION_HEADER_RE.exec(rawLine)
    if (m) {
      hasSection = true
      inSection = true
      inlineRest = (m[1] ?? m[2] ?? "").trim()
      followLines.length = 0
      continue
    }
    if (inSection) {
      if (SERVER_APPROVAL_SECTION_END_RE.test(rawLine)) {
        inSection = false
        continue
      }
      followLines.push(rawLine)
    }
  }
  if (!hasSection) return null
  const activeLines = [inlineRest, ...followLines]
    .map(cleanServerSectionLine)
    .filter((line) => line.trim() && !SERVER_SUPERSEDED_RE.test(line))
  const activeText = activeLines.join("\n")
  // (a) PLAN/STEP pair inside the section -> approvals-table territory, not a channel code.
  if (/\bPLAN-[A-Z0-9]{6}\s+STEP-[A-Z0-9]{6}\b/.test(activeText)) return null
  // (b) Inline remainder leading token (preserves DUP-CODE-01, backtick codes, TEST codes).
  if (inlineRest) {
    const cleaned = cleanServerSectionLine(inlineRest)
    if (cleaned.trim() && !SERVER_SUPERSEDED_RE.test(cleaned)) {
      const leading = cleaned.match(SERVER_CODE_LEADING_RE)
      if (leading?.[1] && !isServerPlaceholderApprovalCode(leading[1])) return leading[1]
    }
  }
  // (c) Standalone token lines inside the section.
  for (const line of activeLines) {
    const token = line.trim().match(SERVER_CODE_TOKEN_RE)
    if (token?.[1] && !isServerPlaceholderApprovalCode(token[1])) return token[1]
  }
  // (d) Prose lines inside the section with known-prefix codes (never matches SCR-04 style tech IDs).
  for (const line of activeLines) {
    for (const m of line.matchAll(SERVER_KNOWN_PREFIX_SCAN_RE)) {
      if (m[1] && !isServerPlaceholderApprovalCode(m[1])) return m[1]
    }
  }
  // (e) Fail closed.
  return null
}
const CHANNEL_APPROVAL_TITLE_RE = /^(?:1\.\s*)?제목:\s*(.+)$/m
const CHANNEL_APPROVAL_URL_RE = /^(?:\d+\.\s*)?문서:\s*(\S+)$/m
const CHANNEL_APPROVAL_INLINE_URL_RE = /(https?:\/\/[^\s)>"'<>]+\/d\/[^\s)>"'<>]+|\/docs(?:\/|\?)[^\s)>"'<>]+)/
const APPROVAL_DETAIL_MAX_LEN = 2000
/** Untruncated approval request text cap for `fullDetail` (list `detail` stays at 2000). */
export const FULL_DETAIL_MAX_LEN = 20000

function isSafeDocUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  if ((trimmed.startsWith("/docs") || trimmed.startsWith("/d/")) && !trimmed.startsWith("//")) return true
  return isSafeHttpUrl(trimmed)
}

function isSafeHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function extractApprovalDocUrl(body: string): string | null {
  const labeled = body.match(CHANNEL_APPROVAL_URL_RE)
  if (labeled?.[1] && isSafeDocUrl(labeled[1])) return labeled[1].trim()
  const inline = body.match(CHANNEL_APPROVAL_INLINE_URL_RE)
  if (inline?.[1] && isSafeDocUrl(inline[1])) return inline[1].trim()
  return null
}

function formatApprovalDetail(body: string, fallback: string): string {
  const trimmed = String(body ?? "").trim()
  if (!trimmed) return fallback
  return trimmed.length > APPROVAL_DETAIL_MAX_LEN ? trimmed.slice(0, APPROVAL_DETAIL_MAX_LEN) : trimmed
}

function formatFullDetail(body: string, fallback: string): string {
  const trimmed = String(body ?? "").trim()
  if (!trimmed) return fallback
  return trimmed.length > FULL_DETAIL_MAX_LEN ? trimmed.slice(0, FULL_DETAIL_MAX_LEN) : trimmed
}

type AttachmentsQueryable = { prepare: (sql: string) => { all: (...args: any[]) => any[] } }

/**
 * Messenger attachments of one request message. Team-scoped: when `teamSlug`
 * is given, the message's channel must belong to the same scope (`null` =
 * team-less channels only), otherwise null is returned so another team's
 * attachments never leak across. Legacy DBs without `channels.team_slug`
 * skip the scope check.
 */
function queryDecisionAttachments(
  db: AttachmentsQueryable | null | undefined,
  messageId: string,
  teamSlug?: string | null,
): DecisionAttachment[] | null {
  if (!db || !messageId) return null
  try {
    if (teamSlug !== undefined) {
      let hasTeamSlugCol = false
      try {
        hasTeamSlugCol = (
          db.prepare("PRAGMA table_info(channels)").all() as Array<{ name?: string }>
        ).some((c) => c?.name === "team_slug")
      } catch {
        hasTeamSlugCol = false
      }
      if (hasTeamSlugCol) {
        let scopeOk = false
        try {
          const scopeRows = db
            .prepare(
              `SELECT c.team_slug AS team_slug FROM messages m LEFT JOIN channels c ON c.id = m.channel_id WHERE m.id = ? AND m.deleted_at IS NULL LIMIT 1`,
            )
            .all(messageId) as Array<{ team_slug?: string | null }>
          const found = Array.isArray(scopeRows) ? scopeRows[0] : undefined
          if (found) {
            const msgSlug = found.team_slug ?? null
            scopeOk = teamSlug ? msgSlug === teamSlug : msgSlug == null
          }
        } catch {
          scopeOk = false
        }
        if (!scopeOk) return null
      }
    }
    const rows = db
      .prepare("SELECT id, name, mime, size FROM attachments WHERE message_id = ? ORDER BY rowid ASC")
      .all(messageId) as any[]
    const list = (Array.isArray(rows) ? rows : [])
      .filter((r) => r && typeof r.id === "string" && typeof r.name === "string")
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        mime: typeof r.mime === "string" ? r.mime : "application/octet-stream",
        size: Number(r.size) || 0,
      }))
    return list.length > 0 ? list : null
  } catch {
    return null
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function rowCreatedAtMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const asNum = Number(trimmed)
    if (Number.isSafeInteger(asNum) && asNum > 0) return asNum
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  )
}

interface ParsedChannelCodeApproval {
  item: DecisionItem
  code: string
  messageId: string
  /** Request message carrying `contextBody` (preceding agent message, or the code message itself when inline). */
  contextMessageId: string | null
}

function parseChannelCodeApprovalsDetailed(rows: readonly ChannelApprovalMessageRow[]): ParsedChannelCodeApproval[] {
  const entries: ParsedChannelCodeApproval[] = []
  const seenCodes = new Set<string>()

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (!row || row.author_kind !== "agent") continue
    const rowEdited = (row.edited_at !== null && row.edited_at !== undefined) || Number(row.edit_version ?? 0) > 0
    const rowDeleted = row.deleted_at !== null && row.deleted_at !== undefined
    const rawBody = String(row.body ?? "")
    const trimmedBody = rawBody.trim()
    let code: string | null = null
    let isInline = false
    if (STANDALONE_APPROVAL_CODE_RE.test(trimmedBody)) {
      code = trimmedBody
    } else if (hasApprovalSectionHeader(rawBody)) {
      // Any explicit approval section (single- or multi-line) routes through the
      // section-scoped extractor so placeholder rejection, fenced-block stripping,
      // and last-section-wins apply. Fail closed: an empty/placeholder section
      // yields no code (never scans 2. 요약, never INLINE fallback).
      const sectionCode = extractSectionApprovalCode(rawBody)
      if (sectionCode) {
        code = sectionCode
        isInline = true
      }
    } else {
      // Fenced code blocks are examples, not live approvals: strip them before
      // the INLINE fallback so a fenced-only "4. 승인 코드: MAIL-111111" yields [].
      const unfencedBody = rawBody.replace(/(```|~~~)[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ""))
      const inlineMatch = unfencedBody.match(INLINE_APPROVAL_CODE_RE)
      if (inlineMatch?.[1]) {
        code = inlineMatch[1].trim()
        isInline = true
      }
    }
    if (!code || rowEdited || rowDeleted) continue
    if (seenCodes.has(code)) continue
    seenCodes.add(code)

    const reqMs = rowCreatedAtMs(row.created_at)
    const reqIso = reqMs !== null ? msToIso(reqMs) : null

    let contextBody: string
    let contextMessageId: string | null = null
    if (isInline && CHANNEL_APPROVAL_TITLE_RE.test(rawBody)) {
      contextBody = rawBody
      contextMessageId = String(row.id)
    } else {
      // Find preceding message from the same agent within 5 messages and 10 minutes.
      let titleRowBody: string | null = null
      let titleRowId: string | null = null
      let fallbackBody: string | null = null
      let fallbackId: string | null = null
      let sameAuthorChecked = 0
      for (let j = i - 1; j >= 0 && sameAuthorChecked < CHANNEL_APPROVAL_LOOKBACK_LIMIT; j -= 1) {
        const prev = rows[j]
        if (!prev) continue
        const prevMs = rowCreatedAtMs(prev.created_at)
        if (reqMs !== null && prevMs !== null && reqMs - prevMs > CHANNEL_APPROVAL_LOOKBACK_WINDOW_MS) {
          break
        }
        if (prev.author_kind !== "agent" || prev.author_id !== row.author_id) continue
        sameAuthorChecked += 1
        const prevBody = String(prev.body ?? "")
        if (CHANNEL_APPROVAL_TITLE_RE.test(prevBody)) {
          titleRowBody = prevBody
          titleRowId = String(prev.id)
          break
        }
        if (fallbackBody === null && !STANDALONE_APPROVAL_CODE_RE.test(prevBody.trim())) {
          fallbackBody = prevBody
          fallbackId = String(prev.id)
        }
      }
      contextBody = titleRowBody ?? fallbackBody ?? (isInline ? rawBody : "")
      contextMessageId = titleRowId ?? fallbackId ?? (isInline ? String(row.id) : null)
    }

    const contextRow = contextMessageId ? rows.find((candidate) => String(candidate.id) === contextMessageId) : null
    const contextInvalid = Boolean(contextRow && ((contextRow.edited_at !== null && contextRow.edited_at !== undefined) || Number(contextRow.edit_version ?? 0) > 0 || (contextRow.deleted_at !== null && contextRow.deleted_at !== undefined)))
    const titleMatch = contextBody.match(CHANNEL_APPROVAL_TITLE_RE)
    const rawTitle = titleMatch
      ? titleMatch[1].trim()
      : firstNonEmptyLine(
          isInline && contextBody === rawBody
            ? contextBody
                .split("\n")
                .filter(
                  (line) =>
                    !INLINE_APPROVAL_CODE_RE.test(line) &&
                    !SERVER_APPROVAL_SECTION_HEADER_RE.test(line) &&
                    line.trim() !== code,
                )
                .join("\n")
            : contextBody,
        )
    const url = extractApprovalDocUrl(contextBody) ?? (isInline ? extractApprovalDocUrl(rawBody) : null)

    // P1-3: an edited/deleted request or decision message never reads as a
    // live approval. The first decisive human reply decides: pristine replies
    // approve/reject, edited/deleted replies invalidate (fail closed).
    const codeTokenRe = new RegExp(`(?<![A-Z0-9-])${escapeRegExp(code)}(?![A-Z0-9-])`)
    let status: "pending" | "approved" | "rejected" | "withdrawn" | "invalidated" = "pending"
    let actor = String(row.author_id ?? "")
    let updatedAt = reqIso

    for (let k = i + 1; k < rows.length; k += 1) {
      const cand = rows[k]
      if (!cand) continue
      // UX bundle: opinion replies from the comment endpoint are never decisions.
      if (cand.task_id === DECISION_COMMENT_TASK_ID) continue
      const candMs = rowCreatedAtMs(cand.created_at)
      if (reqMs !== null && candMs !== null && candMs < reqMs) continue
      const candBody = String(cand.body ?? "")
      const cleaned = stripCodeBlocksAndUrls(candBody).trim()
      const contextId = contextMessageId
      const directReply = Boolean(contextId && String(cand.reply_to_id ?? '') === contextId)
      if (!cleaned || !codeTokenRe.test(cleaned)) continue
      // UX bundle: `회수 <code>` takes the card back (human, or the agent that
      // posted the request). Checked before approve/reject so a bare withdraw
      // line can never read as an approval; anyone else's is ignored.
      const withdrawRemainder = cleaned.replace(codeTokenRe, '').trim().replace(/[.!~\s]+$/u, '')
      if (/^회수$/.test(withdrawRemainder)) {
        const isRequester = String(cand.author_id ?? "") === String(row.author_id ?? "")
        if (cand.author_kind === "human" || (cand.author_kind === "agent" && isRequester)) {
          const candEdited = (cand.edited_at !== null && cand.edited_at !== undefined) || Number(cand.edit_version ?? 0) > 0
          const candDeleted = cand.deleted_at !== null && cand.deleted_at !== undefined
          status = candEdited || candDeleted ? "invalidated" : "withdrawn"
          actor = String(cand.author_id ?? "")
          updatedAt = (candMs !== null ? msToIso(candMs) : null) ?? reqIso
          break
        }
        continue
      }
      // Security invariant: ONLY human messages may approve or reject a code.
      if (cand.author_kind !== "human") continue
      const decisionText = cleaned.replace(codeTokenRe, '').trim()
      const decision = classifyApprovalDecision(cleaned, true)
      if (/승인할지|반려할지|승인할까|반려할까|고민중|고민 중/.test(cleaned)) continue
      if (directReply && decision === 'approve' && !/^(?:승인|승인합니다|승인함|진행|진행해|진행하세요|ok|okay|lgtm|approved|approve|yes)$/i.test(decisionText.replace(/[.!~]+$/u, '').trim())) continue
      if (decision === 'reject' && !directReply && cleaned.replace(codeTokenRe, '').trim() && /^(?:반려|반려합니다|거절|거절합니다|reject|rejected|deny|denied)[.!~]*$/i.test(cleaned.replace(codeTokenRe, '').trim())) {
        // Exact code plus an explicit reject is accepted; unrelated reject prose is not.
      } else if (decision === 'reject' && !directReply) continue
      if (!decision) continue
      const candEdited = (cand.edited_at !== null && cand.edited_at !== undefined) || Number(cand.edit_version ?? 0) > 0
      const candDeleted = cand.deleted_at !== null && cand.deleted_at !== undefined
      if (candEdited || candDeleted) {
        status = "invalidated"
      } else {
        status = decision === "reject" ? "rejected" : "approved"
      }
      actor = String(cand.author_id ?? "")
      updatedAt = (candMs !== null ? msToIso(candMs) : null) ?? reqIso
      break
    }
    // An edited/deleted request is never pending: like structured forms, it
    // reads as invalidated history until a fresh request is posted.
    if (rowEdited || rowDeleted || contextInvalid) status = "invalidated"

    const item: DecisionItem = {
      id: `channel-approval:${code}`,
      decisionId: code,
      displayId: decisionDisplayId(`channel-approval:${code}`, code, "approval"),
      kind: "approval",
      status,
      title: oneLine(rawTitle, 160) || code,
      detail: formatApprovalDetail(contextBody, `${code} · ${CHANNEL_APPROVAL_CHANNEL_ID}`),
      fullDetail: formatFullDetail(contextBody, `${code} · ${CHANNEL_APPROVAL_CHANNEL_ID}`),
      source: `messenger:${CHANNEL_APPROVAL_CHANNEL_ID}`,
      path: null,
      url,
      actor,
      method: "approval-code",
      createdAt: reqIso,
      updatedAt,
    }
    entries.push({ item, code, messageId: String(row.id), contextMessageId })
  }

  return entries
}

export function parseChannelCodeApprovals(
  rows: readonly ChannelApprovalMessageRow[],
): { pending: DecisionItem[]; history: DecisionItem[] } {
  const pending: DecisionItem[] = []
  const history: DecisionItem[] = []
  for (const entry of parseChannelCodeApprovalsDetailed(rows)) {
    if (entry.item.status === "pending") pending.push(entry.item)
    else history.push(entry.item)
  }
  return { pending, history }
}

function resolveApprovalChannelId(db: DatabaseSync, teamSlug: string | null): string | null {
  const hasTeamSlugCol = (
    db.prepare("PRAGMA table_info(channels)").all() as Array<{ name?: string }>
  ).some((c) => c.name === "team_slug")
  if (!teamSlug) {
    if (!hasTeamSlugCol) return CHANNEL_APPROVAL_CHANNEL_ID
    const row = db
      .prepare("SELECT id FROM channels WHERE id = ? AND team_slug IS NULL AND deleted_at IS NULL LIMIT 1")
      .get(CHANNEL_APPROVAL_CHANNEL_ID) as { id?: string } | undefined
    return typeof row?.id === "string" && row.id ? row.id : null
  }
  if (!hasTeamSlugCol) return null
  const row = db
    .prepare("SELECT id FROM channels WHERE name = ? AND team_slug = ? AND deleted_at IS NULL LIMIT 1")
    .get(CHANNEL_APPROVAL_CHANNEL_ID, teamSlug) as { id?: string } | undefined
  return typeof row?.id === "string" && row.id ? row.id : null
}

function readChannelCodeApprovalItems(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  dbPathOverride?: string,
  teamSlug?: string | null,
): { pending: DecisionItem[]; history: DecisionItem[] } {
  const dbPath = dbPathOverride ?? messengerDbPath(root, env)
  if (!fs.existsSync(dbPath)) return { pending: [], history: [] }
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    db.exec("PRAGMA busy_timeout=5000")
    const targetChannelId = resolveApprovalChannelId(db, effectiveSlug)
    if (!targetChannelId) return { pending: [], history: [] }
    // P1-3: read edit/delete markers too (spec: channel message query carries
    // edited_at/edit_version/deleted_at); deleted rows stay visible so the
    // parser can expose them as invalidated instead of dropping them.
    const hasTaskIdCol = (
      db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string }>
    ).some((c) => c.name === "task_id")
    const rows = db
      .prepare(
        `SELECT id, author_id, author_kind, body, reply_to_id, created_at, edited_at, edit_version, deleted_at${hasTaskIdCol ? ", task_id" : ""}
         FROM messages
         WHERE channel_id = ?
         ORDER BY id ASC`,
      )
      .all(targetChannelId) as unknown as ChannelApprovalMessageRow[]
    const pending: DecisionItem[] = []
    const history: DecisionItem[] = []
    for (const entry of parseChannelCodeApprovalsDetailed(rows)) {
      entry.item.attachments = queryDecisionAttachments(db, entry.contextMessageId ?? entry.messageId, effectiveSlug)
      if (entry.item.status === "pending") pending.push(entry.item)
      else history.push(entry.item)
    }
    return { pending, history }
  } catch {
    return { pending: [], history: [] }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

// --- work-ledger waiting_human --------------------------------------------------



// --- publish-review items (pending requests + completed approvals) ---------------
// Fail-open for unconfigured stores: no PUBLISH_STATE_DIR means no publish items.
// A broken store degrades instead of taking down the inbox: callers keep the
// other decision sources and surface the warning.
function readPublishReviewItems(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  teamSlug?: string | null,
): { pending: DecisionItem[]; history: DecisionItem[]; degraded: boolean } {
  const pending: DecisionItem[] = []
  const history: DecisionItem[] = []
  const rawStateDir = typeof env.PUBLISH_STATE_DIR === "string" ? env.PUBLISH_STATE_DIR.trim() : ""
  if (!rawStateDir) return { pending, history, degraded: false }
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  let stateDir = rawStateDir
  if (effectiveSlug) {
    try {
      stateDir = resolveTenantOverridePath(rawStateDir, effectiveSlug, { isDir: true, mode: 0o700 })
    } catch {
      return { pending, history, degraded: false }
    }
  }
  let store: PublishStore
  try {
    store = new PublishStore(stateDir)
  } catch {
    return { pending, history, degraded: true }
  }
  try {
    return { ...scanPublishReviewItems(root, store), degraded: false }
  } catch {
    return { pending, history, degraded: true }
  }
}

function scanPublishReviewItems(
  root: string,
  store: PublishStore,
): { pending: DecisionItem[]; history: DecisionItem[] } {
  const pending: DecisionItem[] = []
  const history: DecisionItem[] = []
  const titleOf = (slug: string): string => {
    try {
      const descriptor = store.json<{ frontmatter?: { title?: unknown } }>(`descriptors/${slug}.json`)
      const title = descriptor?.frontmatter?.title
      if (typeof title === "string" && title.trim()) return title.trim()
    } catch {}
    return slug
  }
  const pathOf = (slug: string): string | null => {
    try {
      const descriptor = store.json<{ source?: unknown; path?: unknown }>(`descriptors/${slug}.json`)
      if (typeof descriptor?.path === "string" && descriptor.path) return `source:${String(descriptor.source ?? "?")}/${descriptor.path}`
    } catch {}
    return null
  }
  const reviewUrlOf = (review: any): string | null => {
    const url = review?.result?.review_url
    return typeof url === "string" && url.startsWith("/docs?") ? url : null
  }
  // One canonical history row per completed review: the review-derived row
  // (with the /docs deep link) wins; the approval-derived twin is skipped
  // when that row already exists.
  const emittedHistoryIds = new Set<string>()
  const completedRevisions = new Set(store.committedRecords("approvals").map((approval) => `${approval.slug}/${approval.revision_id}`))
  const selected = new Map<string, any>()
  for (const selection of store.committedRecords("selections")) {
    if (!selected.has(selection.slug) || selection.sequence > selected.get(selection.slug).sequence) selected.set(selection.slug, selection)
  }
  const reviews = store.committedRecords("reviews").sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
  for (const review of reviews) {
    if (typeof review?.review_id !== "string" || typeof review?.slug !== "string") continue
    let targets = ""
    try {
      const revision = typeof review.revision_id === "string" && review.revision_id.startsWith("rev_") ? review.revision_id.slice(4) : null
      const manifest = revision ? store.json<{ targets?: unknown }>(`objects/${revision}/manifest.json`) : null
      if (Array.isArray(manifest?.targets)) targets = manifest.targets.map(String).join(", ")
    } catch {}
    const item: DecisionItem = {
      id: `publish:${review.review_id}`,
      decisionId: review.review_id,
      displayId: decisionDisplayId(`publish:${review.review_id}`, review.review_id, "publish_review"),
      kind: "publish_review",
      status: "pending",
      title: `게시 확인: ${titleOf(review.slug)}`,
      detail: `대상 ${targets || "?"} · 판 ${String(review.revision_id ?? "?")} · 요청 ${String(review.requester_id ?? "?")}`,
      source: "publish",
      path: pathOf(review.slug),
      url: reviewUrlOf(review),
      actor: typeof review.requester_id === "string" ? review.requester_id : null,
      method: "publish_review",
      createdAt: typeof review.created_at === "string" ? review.created_at : null,
      updatedAt: typeof review.created_at === "string" ? review.created_at : null,
    }
    if (completedRevisions.has(`${review.slug}/${review.revision_id}`)) {
      history.push({ ...item, status: "approved" })
      emittedHistoryIds.add(item.id)
    } else if (selected.get(review.slug)?.review_id !== review.review_id) {
      history.push({ ...item, status: "expired" })
      emittedHistoryIds.add(item.id)
    } else {
      pending.push(item)
    }
  }
  const approvals = store.committedRecords("approvals").sort((a, b) => String(b.approved_at ?? "").localeCompare(String(a.approved_at ?? "")))
  for (const approval of approvals) {
    if (typeof approval?.review_id !== "string" || typeof approval?.slug !== "string") continue
    if (emittedHistoryIds.has(`publish:${approval.review_id}`)) continue
    const receipt = approval.result?.receipt
    history.push({
      id: `publish:${approval.review_id}`,
      decisionId: approval.review_id,
      displayId: decisionDisplayId(`publish:${approval.review_id}`, approval.review_id, "publish_review"),
      kind: "publish_review",
      status: "approved",
      title: `게시 승인: ${titleOf(approval.slug)}`,
      detail: `대상 ${Array.isArray(receipt?.targets) ? receipt.targets.join(", ") : "?"} · 판 ${String(approval.revision_id ?? "?")} · 승인 ${String(receipt?.approver_id ?? "?")}`,
      source: "publish",
      path: pathOf(approval.slug),
      url: null,
      actor: typeof receipt?.approver_id === "string" ? receipt.approver_id : null,
      method: "publish_review",
      createdAt: typeof approval.approved_at === "string" ? approval.approved_at : null,
      updatedAt: typeof approval.approved_at === "string" ? approval.approved_at : null,
    })
  }
  return { pending, history }
}

// --- audit log ------------------------------------------------------------------

export function readAuditLog(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  teamSlug?: string | null,
): DecisionAuditEntry[] {
  const file = decisionsAuditPath(root, env, teamSlug)
  let raw: string
  let fd: number | null = null
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    if (!fs.fstatSync(fd).isFile()) return []
    raw = fs.readFileSync(fd, "utf-8")
  } catch (err: any) {
    if (err?.code === "ELOOP") fail("Invalid NAIA_DECISIONS_AUDIT_FILE", 503)
    return []
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
  const entries: DecisionAuditEntry[] = []
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as DecisionAuditEntry
      if (parsed && typeof parsed.id === "string" && typeof parsed.action === "string") entries.push(parsed)
    } catch {}
  }
  return entries
}

function appendAuditLog(
  root: string,
  entry: DecisionAuditEntry,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  teamSlug?: string | null,
): void {
  const file = decisionsAuditPath(root, env, teamSlug)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0),
    0o600,
  )
  try {
    fs.appendFileSync(fd, `${JSON.stringify(entry)}\n`, "utf-8")
  } finally {
    fs.closeSync(fd)
  }
}

/** 결정된 메신저 승인 행에서 영구 감사 항목을 만든다(부재 시 backfill용). */
function decidedRowAuditEntry(row: any): DecisionAuditEntry | null {
  const messageId = String(row?.message_id ?? "")
  if (!messageId) return null
  const status = String(row?.status ?? "")
  const invalidated = status === "invalidated"
  if (!invalidated && status !== "approved" && status !== "rejected" && status !== "withdrawn") return null
  const body = String(row?.body ?? "")
  const titleMatch = body.match(/^1\.\s*제목:\s*(.+)$/m)
  const title = oneLine(titleMatch ? titleMatch[1].trim() : body.split("\n").find(Boolean) || messageId)
  const action: DecisionAction = invalidated ? "acknowledge" : status === "approved" ? "approve" : status === "withdrawn" ? "withdraw" : "reject"
  const outcome: DecisionStatus = invalidated ? "invalidated" : status === "approved" ? "approved" : status === "withdrawn" ? "withdrawn" : status === "rejected" ? "rejected" : "invalidated"
  return {
    at: msToIso(row?.decided_at) ?? new Date().toISOString(),
    id: `approval:${messageId}`,
    decisionId: formatApprovalDecisionId(row?.plan_code, row?.step_code),
    kind: "approval",
    action,
    outcome,
    actor: String(row?.decided_by ?? row?.author_id ?? "dashboard"),
    via: "backfill",
    title,
    comment: null,
  }
}

function readDecidedApprovalRows(dbPath: string, messageId?: string, teamSlug?: string | null): any[] {
  if (!fs.existsSync(dbPath)) return []
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    db.exec("PRAGMA busy_timeout=5000")
    const hasTeamSlugCol = (
      db.prepare("PRAGMA table_info(channels)").all() as Array<{ name?: string }>
    ).some((c) => c.name === "team_slug")
    if (!hasTeamSlugCol && teamSlug) return []
    const hasChannelsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channels'").get())
    const tenantCond = hasTeamSlugCol && hasChannelsTable ? (teamSlug ? "AND c.team_slug = ?" : "AND c.team_slug IS NULL") : ""
    const tenantArgs = hasTeamSlugCol && hasChannelsTable && teamSlug ? [teamSlug] : []
    const sql = messageId === undefined
      ? `SELECT a.message_id, a.plan_code, a.step_code, a.status, a.decided_by, a.decided_at,
                m.author_id, m.body, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id ${hasChannelsTable ? "JOIN channels c ON c.id = m.channel_id" : ""}
         WHERE a.status != 'pending' ${tenantCond}`
      : `SELECT a.message_id, a.plan_code, a.step_code, a.status, a.decided_by, a.decided_at,
                m.author_id, m.body, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id ${hasChannelsTable ? "JOIN channels c ON c.id = m.channel_id" : ""}
         WHERE a.message_id = ? AND a.status != 'pending' ${tenantCond}`
    const args = messageId === undefined ? tenantArgs : [messageId, ...tenantArgs]
    return db.prepare(sql).all(...args) as any[]
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

export async function backfillMissingApprovalAudits(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  dbPath?: string,
  teamSlug?: string | null,
): Promise<number> {
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  const rows = readDecidedApprovalRows(dbPath ?? messengerDbPath(root, env), undefined, effectiveSlug)
  if (rows.length === 0) return 0
  try {
    return await withFileLock(decisionsAuditPath(root, env, effectiveSlug), async () => {
      const known = new Set(readAuditLog(root, env, effectiveSlug).map((e) => e.id))
      let added = 0
      for (const row of rows) {
        const invalidatedLegacyApproval =
          String(row.status ?? "") === "approved" &&
          ((row.edited_at !== null && row.edited_at !== undefined) || Number(row.edit_version ?? 0) > 0 || (row.deleted_at !== null && row.deleted_at !== undefined))
        if (invalidatedLegacyApproval) {
          row.status = "invalidated"
        }
        const entry = decidedRowAuditEntry(row)
        if (!entry || known.has(entry.id)) continue
        try {
          appendAuditLog(root, entry, env, effectiveSlug)
          known.add(entry.id)
          added += 1
        } catch {}
      }
      return added
    })
  } catch {
    return 0
  }
}

export async function backfillApprovalAuditForMessage(
  root: string,
  messageId: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  dbPath?: string,
  teamSlug?: string | null,
): Promise<boolean> {
  if (!messageId) return false
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  try {
    return await withFileLock(decisionsAuditPath(root, env, effectiveSlug), async () => {
      if (readAuditLog(root, env, effectiveSlug).some((e) => e.id === `approval:${messageId}`)) return false
      const rows = readDecidedApprovalRows(dbPath ?? messengerDbPath(root, env), messageId, effectiveSlug)
      const entry = rows.length > 0 ? decidedRowAuditEntry(rows[0]) : null
      if (!entry) return false
      try {
        appendAuditLog(root, entry, env, effectiveSlug)
        return true
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

export async function appendDecisionAudit(
  root: string,
  entry: DecisionAuditEntry,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  teamSlug?: string | null,
): Promise<void> {
  const effectiveSlug = teamSlug ?? inferTenantSlugFromRoot(root)
  await withFileLock(decisionsAuditPath(root, env, effectiveSlug), () => {
    if (readAuditLog(root, env, effectiveSlug).some((e) => e.id === entry.id)) return
    appendAuditLog(root, entry, env, effectiveSlug)
  })
}

export function assertDecisionAuditWritable(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  teamSlug?: string | null,
): void {
  const file = decisionsAuditPath(root, env, teamSlug)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    fail("Audit log unavailable", 503)
  }
  try {
    fs.accessSync(path.dirname(file), fs.constants.W_OK)
    const fd = fs.openSync(
      file,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0),
      0o600,
    )
    try {
      if (!fs.fstatSync(fd).isFile()) fail("Audit log unavailable", 503)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (error: any) {
    if (error?.statusCode === 503) throw error
    fail("Audit log unavailable", 503)
  }
}

/** 메신저 승인 메시지에서 감사 기록 항목을 만든다(portal-messenger와 공유). */
export function messengerApprovalAuditEntry(params: {
  messageId: string
  body: string
  planCode: string
  stepCode: string
  action: DecisionAction
  outcome: DecisionStatus
  actor: string
  via: string
  at?: string
  comment?: string | null
}): DecisionAuditEntry {
  const titleMatch = String(params.body ?? "").match(/^1\.\s*제목:\s*(.+)$/m)
  const title = oneLine((titleMatch ? titleMatch[1].trim() : String(params.body ?? "").split("\n").find(Boolean)) || params.messageId)
  return {
    at: params.at ?? new Date().toISOString(),
    id: `approval:${params.messageId}`,
    decisionId: formatApprovalDecisionId(params.planCode, params.stepCode),
    kind: "approval",
    action: params.action,
    outcome: params.outcome,
    actor: params.actor,
    via: params.via,
    title,
    comment: params.comment ?? null,
  }
}

// 메신저 게이트의 사람 신원 규칙과 같은 모양: 로그인 게이트가 확인한
// 계정 키만 믿는다. 표시 이름·합성 대체 값은 신원이 아니다.
const VERIFIED_ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/

/**
 * 승인 항목 해결용 사람 행위자를 검증한다. 게이트를 거치지 않은
 * 호출(비어 있음·합성 `"dashboard"`·형식 오류)은 401/403으로 거절한다.
 */
export function verifiedMessengerActorName(actor: unknown, kind?: unknown): string {
  if (kind !== undefined && kind !== "human") fail("Human approval required", 403)
  const name = typeof actor === "string" ? actor.trim() : ""
  if (!name) fail("Human identity required", 401)
  if (name === "dashboard" || !VERIFIED_ACCOUNT_KEY_RE.test(name)) fail("Unverified actor", 403)
  return name
}

function auditOutcomeToHistory(entry: DecisionAuditEntry): DecisionItem {
  return {
    id: entry.id,
    decisionId: entry.decisionId,
    displayId: decisionDisplayId(entry.id, entry.decisionId, entry.kind),
    kind: entry.kind,
    status: entry.outcome,
    title: entry.title,
    detail: entry.comment,
    source: null,
    path: null,
    url: null,
    actor: entry.actor,
    method: null,
    createdAt: null,
    updatedAt: entry.at,
  }
}

// --- aggregation ------------------------------------------------------------------

export async function collectDecisions(
  root: string,
  opts: {
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>
    /** `createServer({ messenger: { dbPath } })`로 고정한 메신저 DB 경로. 없으면 env/기본값. */
    dbPath?: string
    teamSlug?: string | null
  } = {},
): Promise<DecisionsSnapshot> {
  const env = opts.env ?? process.env
  const effectiveSlug = opts.teamSlug ?? inferTenantSlugFromRoot(root)
  const approvals = readApprovalItems(root, env, opts.dbPath, effectiveSlug)
  const channelApprovals = readChannelCodeApprovalItems(root, env, opts.dbPath, effectiveSlug)
  const approvalDecisionIds = new Set<string>([
    ...approvals.pending.map((item) => item.decisionId),
    ...approvals.history.map((item) => item.decisionId),
  ])
  const channelPending = channelApprovals.pending.filter((item) => !approvalDecisionIds.has(item.decisionId))
  const channelHistory = channelApprovals.history.filter((item) => !approvalDecisionIds.has(item.decisionId))
  try {
    await backfillMissingApprovalAudits(root, env, opts.dbPath, effectiveSlug)
  } catch {}
  const publish = readPublishReviewItems(root, env, effectiveSlug)

  const seen = new Set<string>()
  const pending: DecisionItem[] = []
  // Priority order keeps the richest record when sources overlap on one linkage id.
  for (const item of [...approvals.pending, ...channelPending, ...publish.pending]) {
    if (seen.has(item.decisionId)) continue
    seen.add(item.decisionId)
    pending.push(item)
  }

  const history: DecisionItem[] = [...approvals.history, ...channelHistory, ...publish.history]
  const historyIds = new Set(history.map((h) => h.id))
  const historyApprovalDecisionIds = new Set(
    history.filter((h) => h.kind === "approval" && h.decisionId).map((h) => h.decisionId),
  )

  // Publish reviews are
  // NEVER closed here: the publish store alone decides their pending/history
  // state, so legacy audit rows for `publish:*` ids are ignored in both
  // directions and the inbox can never disagree with the publish state.
  const auditEntries = readAuditLog(root, env, effectiveSlug)
  for (const entry of auditEntries) {
    if (typeof entry.id === "string" && entry.id.startsWith("publish:")) continue
    if (typeof entry.id === "string" && /^(?:note|work):/.test(entry.id)) continue
    if (historyIds.has(entry.id)) continue
    if (entry.kind === "approval" && entry.decisionId && historyApprovalDecisionIds.has(entry.decisionId)) continue
    historyIds.add(entry.id)
    if (entry.kind === "approval" && entry.decisionId) historyApprovalDecisionIds.add(entry.decisionId)
    history.push(auditOutcomeToHistory(entry))
  }

  // Anything the audit log already resolved drops out of pending. Opinion
  // entries (`comment`) never resolve: the card stays open by design.
  const resolvedIds = new Set(auditEntries.filter((e) => (typeof e.id !== "string" || !e.id.startsWith("publish:")) && e.action !== "comment").map((e) => e.id))
  const open = pending.filter((item) => !resolvedIds.has(item.id))

  const counts: DecisionCounts = {
    total: open.length,
    approvals: open.filter((i) => i.kind === "approval").length,
    workWaits: 0,
    publish: open.filter((i) => i.kind === "publish" || i.kind === "publish_review").length,
  }
  return { pending: open, history, counts, warnings: publish.degraded ? ["publish"] : [] }
}

// --- resolution ---------------------------------------------------------------------

export interface ResolveOptions {
  action: DecisionAction
  actor?: string
  /** 승인 항목은 "human"만 받는다(게이트 확인 계정). 다른 값은 403. */
  actorKind?: string
  via?: string
  comment?: string
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>
  /** 고정된 메신저 DB 경로(없으면 env/기본값). */
  dbPath?: string
  teamSlug?: string | null
  /** 승인(approve)은 사람이 직접 입력한 승인 코드가 있어야 한다(거절·확인은 불필요). */
  code?: unknown
}

const TERMINAL: Record<DecisionAction, DecisionStatus> = {
  approve: "approved",
  reject: "rejected",
  acknowledge: "acknowledged",
  comment: "pending",
  withdraw: "withdrawn",
}

function cleanActor(actor: unknown): string {
  const name = typeof actor === "string" ? actor.trim() : ""
  if (!name || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) return "dashboard"
  return name
}

export async function resolveDecisionItem(
  root: string,
  id: string,
  opts: ResolveOptions,
): Promise<DecisionItem> {
  const { action } = opts
  if (action !== "approve" && action !== "reject" && action !== "acknowledge") fail("Invalid action", 400)
  const outcome = TERMINAL[action]
  const actor = cleanActor(opts.actor)
  const via = typeof opts.via === "string" && opts.via ? opts.via.slice(0, 160) : "dashboard"
  const comment = typeof opts.comment === "string" && opts.comment.trim()
    ? opts.comment.trim().slice(0, 2000)
    : null
  const at = new Date().toISOString()
  const env = opts.env ?? process.env
  const effectiveSlug = (opts as { teamSlug?: string | null }).teamSlug ?? inferTenantSlugFromRoot(root)

  if (id.startsWith("approval:") || id.startsWith("channel-approval:")) {
    const isChannelApprovalId = id.startsWith("channel-approval:")
    const key = isChannelApprovalId ? id.slice("channel-approval:".length).trim() : id.slice("approval:".length)
    if (!key) fail("Unknown decision item", 404)
    // 메신저 승인 게이트와 같은 검증: 로그인 게이트 확인 계정만 사람 행위자다.
    const messengerActor = verifiedMessengerActorName(opts.actor, opts.actorKind ?? "human")
    const dbPath = opts.dbPath ?? messengerDbPath(root, env)
    if (!fs.existsSync(dbPath)) fail("Messenger unavailable", 503)
    const store = new MessengerStore(dbPath)
    try {
      const targetApprovalChannelId = resolveApprovalChannelId(store.db, effectiveSlug)
      const before = !isChannelApprovalId
        ? (effectiveSlug
            ? (store.db
                .prepare(
                  "SELECT a.message_id, a.status, a.plan_code, a.step_code, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id WHERE a.message_id=? AND c.team_slug=?",
                )
                .get(key, effectiveSlug) as any)
            : (store.db
                .prepare(
                  "SELECT a.message_id, a.status, a.plan_code, a.step_code, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id WHERE a.message_id=? AND c.team_slug IS NULL",
                )
                .get(key) as any))
        : targetApprovalChannelId
          ? (store.db
              .prepare(
                "SELECT a.message_id, a.status, a.plan_code, a.step_code, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id WHERE m.channel_id=? AND a.plan_code=? AND a.step_code='' ORDER BY CASE WHEN a.status='pending' THEN 0 ELSE 1 END, a.message_id DESC LIMIT 1",
              )
              .get(targetApprovalChannelId, key) as any)
          : undefined
      if (before) {
        // P1-3: terminal invalidated state (or any form edit/delete history)
        // rejects with 409 BEFORE the audit log is written, on all 3 paths.
        const beforeStatus = String(before.status ?? "pending")
        const beforeEdited = (before.edited_at !== null && before.edited_at !== undefined) || Number(before.edit_version ?? 0) > 0
        const beforeDeleted = before.deleted_at !== null && before.deleted_at !== undefined
        if (beforeStatus === "invalidated_by_edit" || beforeStatus === "invalidated_by_delete" || beforeEdited || beforeDeleted) {
          fail("APPROVAL_INVALIDATED", 409)
        }
        const targetMessageId = String(before.message_id)
        const canonicalId = `approval:${targetMessageId}`
        if (action === "acknowledge" && before.status === "pending") {
          fail("Pending approvals require approve or reject", 400)
        }
        if (action === "acknowledge") {
          // 이미 끝난 승인에 대한 확인: 승인 코드 쓰기 없이 감사 기록만 남긴다.
        } else if (before.status === "pending") {
          if (
            action === "approve" &&
            !approvalCodeMatches({ plan_code: String(before.plan_code ?? ""), step_code: String(before.step_code ?? "") }, opts.code)
          ) {
            fail("Approval code required", 400)
          }
          // 메신저 쪽 해결과 같은 쓰기 + 같은 SSE 방출(DB 사건 기록).
          const decided = store.decideApproval(targetMessageId, { id: messengerActor, kind: "human" }, action)
          store.addEvent("approval", { ...decided.message, team_slug: effectiveSlug })
          // 결재함 결정도 채널에 글을 남기지 않으므로 카드를 올린 에이전트를 깨운다. 깨움 실패가 결정을 되돌리지는 않는다.
          try {
            new MessengerWatch(store, defaultWakeSpoolDir(dbPath, env), Date.now, env.NAIA_DASHBOARD_PUBLIC_URL ?? "http://localhost:3242", { adkRoot: root, env })
              .onApprovalDecided(decided.message as any)
          } catch {}
        }
        const after = store.db.prepare(
          `SELECT a.status, a.decided_by, a.decided_at, a.plan_code, a.step_code, m.channel_id, m.author_id, m.body, m.created_at
           FROM approvals a JOIN messages m ON m.id = a.message_id WHERE a.message_id=?`,
        ).get(targetMessageId) as any
        const titleMatch = String(after.body ?? "").match(/^1\.\s*제목:\s*(.+)$/m)
        const title = oneLine((titleMatch ? titleMatch[1].trim() : String(after.body ?? "").split("\n").find(Boolean)) || targetMessageId)
        const item: DecisionItem = {
          id: canonicalId,
          decisionId: formatApprovalDecisionId(after.plan_code, after.step_code),
          displayId: decisionDisplayId(canonicalId, formatApprovalDecisionId(after.plan_code, after.step_code), "approval"),
          kind: "approval",
          status: action === "acknowledge" ? "acknowledged" : after.status === "approved" ? "approved" : after.status === "rejected" ? "rejected" : outcome,
          title,
          detail: comment,
          fullDetail: formatFullDetail(String(after.body ?? ""), title),
          attachments: queryDecisionAttachments(store.db, targetMessageId, effectiveSlug),
          source: `messenger:${String(after.channel_id ?? "")}`,
          path: null,
          url: extractApprovalDocUrl(String(after.body ?? "")),
          actor: messengerActor,
          method: "approval-code",
          createdAt: msToIso(after.created_at),
          updatedAt: after.decided_at ? msToIso(after.decided_at) : at,
        }
        await appendDecisionAudit(root, { at, id: canonicalId, decisionId: item.decisionId, kind: "approval", action, outcome: item.status, actor: messengerActor, via, title, comment }, env, effectiveSlug)
        return item
      }

      // Fallback / channel-approval:<code>: resolve #업무-요청 text-format approval request.
      if (!targetApprovalChannelId) fail("Unknown decision item", 404)
      const rows = store.db
        .prepare(
          `SELECT id, author_id, author_kind, body, created_at, edited_at, edit_version, deleted_at
           FROM messages
           WHERE channel_id = ?
           ORDER BY id ASC`,
        )
        .all(targetApprovalChannelId) as unknown as ChannelApprovalMessageRow[]
      const parsed = parseChannelCodeApprovalsDetailed(rows)
      const matched = isChannelApprovalId
        ? parsed.find((entry) => entry.code === key)
        : parsed.find((entry) => entry.messageId === key)
      if (!matched) fail("Unknown decision item", 404)
      // P1-3: an edited/deleted channel form or decision rejects with 409
      // BEFORE the audit log is written (same as the structured path).
      if (matched.item.status === "invalidated") fail("APPROVAL_INVALIDATED", 409)
      if (action === "acknowledge" && matched.item.status === "pending") {
        fail("Pending approvals require approve or reject", 400)
      }
      if (action === "approve" && matched.item.status === "pending" && !approvalCodeMatches({ plan_code: matched.code, step_code: "" }, opts.code)) {
        fail("Approval code required", 400)
      }
      if (action !== "acknowledge" && matched.item.status === "pending") {
        const replyBody = action === "approve" ? matched.code : `반려 ${matched.code}`
        const posted = store.createMessage(targetApprovalChannelId, { id: messengerActor, kind: "human" }, replyBody)
        store.addEvent("message", { ...posted, team_slug: effectiveSlug })
      }
      const nextStatus: DecisionStatus =
        action === "acknowledge"
          ? "acknowledged"
          : matched.item.status === "pending"
            ? outcome
            : matched.item.status
      const item: DecisionItem = {
        ...matched.item,
        id,
        status: nextStatus,
        detail: comment ?? matched.item.detail,
        attachments: queryDecisionAttachments(store.db, matched.contextMessageId ?? matched.messageId, effectiveSlug),
        actor: messengerActor,
        updatedAt: at,
      }
      await appendDecisionAudit(
        root,
        { at, id, decisionId: matched.code, kind: "approval", action, outcome: item.status, actor: messengerActor, via, title: matched.item.title, comment },
        env,
        effectiveSlug,
      )
      return item
    } finally {
      try {
        store.close()
      } catch {}
    }
  }

  // Publish reviews are closed ONLY by the publish workflow
  // (`POST /api/portal/publish/*/request-review|approve` recording a terminal
  // result). Generic approve/reject/acknowledge here would let the inbox and
  // the publish state disagree, so every action on a `publish:` id is
  // rejected with 409 and the item stays pending.
  if (id.startsWith("publish:")) {
    fail("게시 확인 항목은 일반 결재로 닫을 수 없습니다. /api/portal/publish/* 게시 흐름에서 처리해 주세요.", 409)
  }

  if (id.startsWith("work:")) {
    const snapshot = await collectDecisions(root, { env: opts.env, dbPath: opts.dbPath, teamSlug: effectiveSlug })
    const found = snapshot.pending.find((item) => item.id === id)
    if (!found) fail("Unknown decision item", 404)
    const item: DecisionItem = { ...found, status: outcome, detail: comment ?? found.detail, actor, updatedAt: at }
    await appendDecisionAudit(root, { at, id, decisionId: found.decisionId, kind: found.kind, action, outcome, actor, via, title: found.title, comment }, env, effectiveSlug)
    return item
  }

  fail("Unknown decision item", 404)
}

// --- opinion + withdraw (UX bundle) -------------------------------------------

export interface CommentOptions {
  actor?: string
  via?: string
  comment: string
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>
  dbPath?: string
  teamSlug?: string | null
}

export interface WithdrawOptions {
  actor?: string
  actorKind?: string
  via?: string
  reason?: string
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>
  dbPath?: string
  teamSlug?: string | null
}

/** `@author [displayId] comment`, skipping parts the opinion already carries. */
function formatCommentBody(requestAuthorId: string, displayId: string, comment: string): string {
  const authorTag = `@${requestAuthorId}`
  const idTag = `[${displayId}]`
  const prefix = [
    comment.includes(authorTag) ? null : authorTag,
    comment.includes(idTag) ? null : idTag,
  ].filter((part): part is string => part !== null)
  return prefix.length > 0 ? `${prefix.join(" ")} ${comment}` : comment
}

function structuredApprovalRow(store: MessengerStore, messageId: string, effectiveSlug: string | null): any {
  return effectiveSlug
    ? store.db
        .prepare(
          "SELECT a.message_id, a.status, a.plan_code, a.step_code, m.channel_id, m.author_id, m.body, m.created_at, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id WHERE a.message_id=? AND c.team_slug=?",
        )
        .get(messageId, effectiveSlug)
    : store.db
        .prepare(
          "SELECT a.message_id, a.status, a.plan_code, a.step_code, m.channel_id, m.author_id, m.body, m.created_at, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id = a.message_id JOIN channels c ON c.id = m.channel_id WHERE a.message_id=? AND c.team_slug IS NULL",
        )
        .get(messageId)
}

function channelApprovalRows(store: MessengerStore, channelId: string): ChannelApprovalMessageRow[] {
  let hasTaskIdCol = false
  try {
    hasTaskIdCol = (
      store.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string }>
    ).some((c) => c.name === "task_id")
  } catch {}
  return store.db
    .prepare(
      `SELECT id, author_id, author_kind, body, reply_to_id, created_at, edited_at, edit_version, deleted_at${hasTaskIdCol ? ", task_id" : ""}
       FROM messages
       WHERE channel_id = ?
       ORDER BY id ASC`,
    )
    .all(channelId) as unknown as ChannelApprovalMessageRow[]
}

function wakeForComment(store: MessengerStore, root: string, dbPath: string, env: NodeJS.ProcessEnv | Record<string, string | undefined>, posted: unknown): void {
  try {
    new MessengerWatch(store, defaultWakeSpoolDir(dbPath, env), Date.now, env.NAIA_DASHBOARD_PUBLIC_URL ?? "http://localhost:3242", { adkRoot: root, env })
      .onMessage(posted as any)
  } catch {}
}

/**
 * Post an opinion on a pending approval without touching its status.
 * Human-only (the route enforces `verifiedMessengerAccount`).
 */
export async function commentDecisionItem(
  root: string,
  id: string,
  opts: CommentOptions,
): Promise<DecisionItem> {
  const comment = typeof opts.comment === "string" ? opts.comment.trim().slice(0, 2000) : ""
  if (!comment) fail("Comment required", 400)
  const messengerActor = verifiedMessengerActorName(opts.actor, "human")
  const via = typeof opts.via === "string" && opts.via ? opts.via.slice(0, 160) : "dashboard"
  const at = new Date().toISOString()
  const env = opts.env ?? process.env
  const effectiveSlug = opts.teamSlug ?? inferTenantSlugFromRoot(root)
  const dbPath = opts.dbPath ?? messengerDbPath(root, env)
  if (!fs.existsSync(dbPath)) fail("Messenger unavailable", 503)
  const store = new MessengerStore(dbPath)
  try {
    const targetApprovalChannelId = resolveApprovalChannelId(store.db, effectiveSlug)
    if (id.startsWith("approval:")) {
      const messageId = id.slice("approval:".length)
      if (!messageId) fail("Unknown decision item", 404)
      const row = structuredApprovalRow(store, messageId, effectiveSlug)
      if (!row) fail("Unknown decision item", 404)
      const invalidated =
        String(row.status ?? "") === "invalidated_by_edit" ||
        String(row.status ?? "") === "invalidated_by_delete" ||
        (row.edited_at !== null && row.edited_at !== undefined) ||
        Number(row.edit_version ?? 0) > 0 ||
        (row.deleted_at !== null && row.deleted_at !== undefined)
      if (invalidated) fail("APPROVAL_INVALIDATED", 409)
      const canonicalId = `approval:${String(row.message_id)}`
      const decisionId = formatApprovalDecisionId(row.plan_code, row.step_code)
      const displayId = decisionDisplayId(canonicalId, decisionId, "approval")
      const replyBody = formatCommentBody(String(row.author_id ?? ""), displayId, comment)
      // skipTextApproval: an opinion must never decide the form it discusses.
      const posted = store.createMessageWithStatus(
        String(row.channel_id),
        { id: messengerActor, kind: "human" },
        replyBody,
        String(row.message_id),
        false,
        { skipTextApproval: true, taskId: DECISION_COMMENT_TASK_ID },
      ).message
      store.addEvent("message", { ...posted, team_slug: effectiveSlug })
      wakeForComment(store, root, dbPath, env, posted)
      const titleMatch = String(row.body ?? "").match(/^1\.\s*제목:\s*(.+)$/m)
      const title = oneLine((titleMatch ? titleMatch[1].trim() : String(row.body ?? "").split("\n").find(Boolean)) || String(row.message_id))
      const status: DecisionStatus =
        String(row.status ?? "") === "approved" ? "approved"
        : String(row.status ?? "") === "rejected" ? "rejected"
        : String(row.status ?? "") === "withdrawn" ? "withdrawn"
        : "pending"
      const item: DecisionItem = {
        id: canonicalId,
        decisionId,
        displayId,
        kind: "approval",
        status,
        title,
        detail: comment,
        fullDetail: formatFullDetail(String(row.body ?? ""), title),
        attachments: queryDecisionAttachments(store.db, String(row.message_id), effectiveSlug),
        source: `messenger:${String(row.channel_id ?? "")}`,
        path: null,
        url: extractApprovalDocUrl(String(row.body ?? "")),
        actor: messengerActor,
        method: "approval-code",
        createdAt: msToIso((row as any).created_at),
        updatedAt: at,
      }
      await appendDecisionAudit(root, { at, id: canonicalId, decisionId, kind: "approval", action: "comment", outcome: status, actor: messengerActor, via, title, comment }, env, effectiveSlug)
      return item
    }
    if (id.startsWith("channel-approval:")) {
      const code = id.slice("channel-approval:".length).trim()
      if (!code) fail("Unknown decision item", 404)
      if (!targetApprovalChannelId) fail("Unknown decision item", 404)
      const channelRows = channelApprovalRows(store, targetApprovalChannelId)
      const parsed = parseChannelCodeApprovalsDetailed(channelRows)
      const matched = parsed.find((entry) => entry.code === code)
      if (!matched) fail("Unknown decision item", 404)
      if (matched.item.status === "invalidated") fail("APPROVAL_INVALIDATED", 409)
      const requestAuthor = String(channelRows.find((r) => String(r.id) === matched.messageId)?.author_id ?? matched.item.actor ?? "")
      const displayId = decisionDisplayId(`channel-approval:${code}`, code, "approval")
      const replyTarget = matched.contextMessageId ?? matched.messageId
      const replyBody = formatCommentBody(requestAuthor, displayId, comment)
      const posted = store.createMessageWithStatus(
        targetApprovalChannelId,
        { id: messengerActor, kind: "human" },
        replyBody,
        replyTarget,
        false,
        { skipTextApproval: true, taskId: DECISION_COMMENT_TASK_ID },
      ).message
      store.addEvent("message", { ...posted, team_slug: effectiveSlug })
      wakeForComment(store, root, dbPath, env, posted)
      const item: DecisionItem = {
        ...matched.item,
        id: `channel-approval:${code}`,
        status: matched.item.status,
        detail: comment,
        attachments: queryDecisionAttachments(store.db, matched.contextMessageId ?? matched.messageId, effectiveSlug),
        actor: messengerActor,
        updatedAt: at,
      }
      await appendDecisionAudit(root, { at, id: `channel-approval:${code}`, decisionId: code, kind: "approval", action: "comment", outcome: matched.item.status, actor: messengerActor, via, title: matched.item.title, comment }, env, effectiveSlug)
      return item
    }
    return fail("Comment is only supported for approval items", 400)
  } finally {
    try {
      store.close()
    } catch {}
  }
}

/**
 * Take back a pending approval. A verified person, or the agent that posted
 * the request itself, may withdraw; anyone else gets 403, decided or
 * invalidated cards get 409. `decideApproval`'s human-only approve/reject
 * invariant is untouched.
 */
export async function withdrawDecisionItem(
  root: string,
  id: string,
  opts: WithdrawOptions,
): Promise<DecisionItem> {
  const reason = typeof opts.reason === "string" && opts.reason.trim() ? opts.reason.trim().slice(0, 2000) : null
  const via = typeof opts.via === "string" && opts.via ? opts.via.slice(0, 160) : "dashboard"
  const at = new Date().toISOString()
  const env = opts.env ?? process.env
  const effectiveSlug = opts.teamSlug ?? inferTenantSlugFromRoot(root)
  const dbPath = opts.dbPath ?? messengerDbPath(root, env)
  if (!fs.existsSync(dbPath)) fail("Messenger unavailable", 503)
  const store = new MessengerStore(dbPath)
  try {
    const targetApprovalChannelId = resolveApprovalChannelId(store.db, effectiveSlug)
    if (id.startsWith("approval:")) {
      const messageId = id.slice("approval:".length)
      if (!messageId) fail("Unknown decision item", 404)
      const row = structuredApprovalRow(store, messageId, effectiveSlug)
      if (!row) fail("Unknown decision item", 404)
      const rowStatus = String(row.status ?? "pending")
      if (rowStatus === "invalidated_by_edit" || rowStatus === "invalidated_by_delete") fail("APPROVAL_INVALIDATED", 409)
      if ((row.edited_at !== null && row.edited_at !== undefined) || Number(row.edit_version ?? 0) > 0) fail("APPROVAL_INVALIDATED", 409)
      if (row.deleted_at !== null && row.deleted_at !== undefined) fail("APPROVAL_INVALIDATED", 409)
      if (rowStatus !== "pending") fail("Approval already decided", 409)
      let actorId: string
      let actorKind: "human" | "agent"
      if (opts.actorKind === "agent") {
        actorId = typeof opts.actor === "string" ? opts.actor.trim() : ""
        if (!actorId) fail("Human identity required", 401)
        if (actorId !== String(row.author_id ?? "")) fail("Only the requester may withdraw", 403)
        actorKind = "agent"
      } else {
        actorId = verifiedMessengerActorName(opts.actor, "human")
        actorKind = "human"
      }
      const withdrawn = store.withdrawApproval(String(row.message_id), { id: actorId, kind: actorKind })
      store.addEvent("approval", { ...withdrawn.message, team_slug: effectiveSlug })
      const canonicalId = `approval:${String(row.message_id)}`
      const decisionId = formatApprovalDecisionId(row.plan_code, row.step_code)
      const displayId = decisionDisplayId(canonicalId, decisionId, "approval")
      const titleMatch = String(row.body ?? "").match(/^1\.\s*제목:\s*(.+)$/m)
      const title = oneLine((titleMatch ? titleMatch[1].trim() : String(row.body ?? "").split("\n").find(Boolean)) || String(row.message_id))
      const item: DecisionItem = {
        id: canonicalId,
        decisionId,
        displayId,
        kind: "approval",
        status: "withdrawn",
        title,
        detail: reason,
        fullDetail: formatFullDetail(String(row.body ?? ""), title),
        attachments: queryDecisionAttachments(store.db, String(row.message_id), effectiveSlug),
        source: `messenger:${String(row.channel_id ?? "")}`,
        path: null,
        url: extractApprovalDocUrl(String(row.body ?? "")),
        actor: actorId,
        method: "approval-code",
        createdAt: msToIso((row as any).created_at),
        updatedAt: at,
      }
      await appendDecisionAudit(root, { at, id: canonicalId, decisionId, kind: "approval", action: "withdraw", outcome: "withdrawn", actor: actorId, via, title, comment: reason }, env, effectiveSlug)
      return item
    }
    if (id.startsWith("channel-approval:")) {
      const code = id.slice("channel-approval:".length).trim()
      if (!code) fail("Unknown decision item", 404)
      if (!targetApprovalChannelId) fail("Unknown decision item", 404)
      const rows = channelApprovalRows(store, targetApprovalChannelId)
      const parsed = parseChannelCodeApprovalsDetailed(rows)
      const matched = parsed.find((entry) => entry.code === code)
      if (!matched) fail("Unknown decision item", 404)
      if (matched.item.status === "invalidated") fail("APPROVAL_INVALIDATED", 409)
      if (matched.item.status !== "pending") fail("Approval already decided", 409)
      const requestAuthor = String(rows.find((r) => String(r.id) === matched.messageId)?.author_id ?? "")
      let actorId: string
      let actorKind: "human" | "agent"
      if (opts.actorKind === "agent") {
        actorId = typeof opts.actor === "string" ? opts.actor.trim() : ""
        if (!actorId) fail("Human identity required", 401)
        if (!requestAuthor || actorId !== requestAuthor) fail("Only the requester may withdraw", 403)
        actorKind = "agent"
      } else {
        actorId = verifiedMessengerActorName(opts.actor, "human")
        actorKind = "human"
      }
      // The withdraw line is read back by the channel parser (`회수 <code>`
      // from a person or the original requester); skipTextApproval keeps it
      // out of the structured approval path on the write side.
      const posted = store.createMessageWithStatus(
        targetApprovalChannelId,
        { id: actorId, kind: actorKind },
        `회수 ${code}`,
        undefined,
        false,
        { skipTextApproval: true },
      ).message
      store.addEvent("message", { ...posted, team_slug: effectiveSlug })
      const item: DecisionItem = {
        ...matched.item,
        id: `channel-approval:${code}`,
        status: "withdrawn",
        detail: reason,
        attachments: queryDecisionAttachments(store.db, matched.contextMessageId ?? matched.messageId, effectiveSlug),
        actor: actorId,
        updatedAt: at,
      }
      await appendDecisionAudit(root, { at, id: `channel-approval:${code}`, decisionId: code, kind: "approval", action: "withdraw", outcome: "withdrawn", actor: actorId, via, title: matched.item.title, comment: reason }, env, effectiveSlug)
      return item
    }
    return fail("Withdraw is only supported for approval items", 400)
  } finally {
    try {
      store.close()
    } catch {}
  }
}
