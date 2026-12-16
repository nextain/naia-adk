import type { FastifyInstance, FastifyPluginCallback, FastifyRequest, FastifyReply } from "fastify"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import {
  validateCompanyConfig,
  type CompanyConfig,
  type CompanyUnitConfig,
  isReservedLedgerStem,
  projectPublicLedgerItem,
  type WorkLedgerNormalizedItem,
} from "@naia-adk/core"
import {
  loadCompanyUnitsFromRoot,
  mergePortalUnits,
  resolveEffectiveUnitsContext,
  appendDocsRbacAuditLog,
  isDocPathRestrictedForCaller,
  PortalRbacError,
  verifiedAgentRoleFromRequest,
  type PortalRbacContext,
} from "../portal-rbac.js"
import {
  readViewFoldersFile,
  evaluateViewFolder,
  resolveFolderContext,
  type FolderCheckContext,
} from "../view-folders.js"
import {
  readFavorites,
  readFavoritesSecure,
  saveFavorites,
  getFavoritesFilePath,
  type DocFavoriteItem,
} from "../favorites.js"
import { withFileLock, FileLockTimeoutError } from "../file-lock.js"
import { isPublishPrivatePath, withPublishLock } from "../publish-lock.js"
import { openRegularFile, readRegularFile } from "../publish-files.js"
import { appendDocEditHistory } from "../doc-edit-history.js"
import { DOC_ASSET_BODY_LIMIT, directoryFdPath, DocAssetError, saveDocAsset } from "../doc-assets.js"
import { isLedgerRequestAllowed, queryPortalWorkLedger, WorkWakeOutboxSweeper, type LedgerQueryParams } from "../work-ledger-portal.js"
import {
  createPortalWorkLedgerItem,
  LedgerWriteError,
  patchPortalWorkLedgerItem,
  resolveWorkWakeSpoolDir,
  type CreateLedgerItemInput,
  type PatchLedgerItemInput,
} from "../work-ledger-write.js"
import { defaultServerPersonalScheduleDir, messengerEnabled, type MessengerPostGuardOptions } from "./portal-messenger.js"
import { p0ReceiptFileName } from "../p0-approval-verify.js"
import { verifyLiveP0Approval, APPROVAL_STALE_OR_INVALIDATED } from "../p0-approval-verify.js"
import { MessengerStore } from "../messenger-store.js"
import {
  acquirePersonalScheduleLock,
  assertPersonalScheduleUnchanged,
  ensurePersonalScheduleDir,
  getPersonalScheduleFilePath,
  isValidScheduleItemId as isValidPersonalScheduleItemId,
  issuePersonalScheduleIcsToken,
  PersonalScheduleBusyError,
  PersonalScheduleConflictError,
  personalScheduleRevision,
  readPersonalSchedule,
  readVersionedPersonalSchedule,
  resolvePersonalScheduleIcsToken,
  resolveWorkLedgerLocation,
  revokePersonalScheduleIcsToken,
  serializePersonalScheduleIcs,
  serializePersonalScheduleYaml,
  snapshotPersonalSchedule,
  validateAndNormalizeItem,
  writePersonalScheduleAtomic,
} from "@naia-adk/core"
import {
  appendPersonalScheduleAudit,
  parsePersonalScheduleDelegates,
  resolveDelegatedOwner,
} from "../personal-schedule-delegation.js"

function normalizeLedgerWriteItem(raw: Record<string, unknown>, role: string): WorkLedgerNormalizedItem {
  const status = typeof raw.status === "string" ? raw.status : "open"
  const due = typeof raw.due === "string" && Number.isFinite(Date.parse(raw.due)) ? raw.due : null
  const createdAt = typeof raw.created_at === "string" && Number.isFinite(Date.parse(raw.created_at)) ? raw.created_at : null
  const checkedAt = typeof raw.checked_at === "string" && Number.isFinite(Date.parse(raw.checked_at)) ? raw.checked_at : null
  const from = raw.from && typeof raw.from === "object" ? raw.from as Record<string, unknown> : {}
  return {
    id: String(raw.id ?? ""), role, title: String(raw.title ?? ""), status: status as WorkLedgerNormalizedItem["status"],
    due, dueMs: due ? Date.parse(due) : null, overdue: false, isTodo: status === "open" || status === "in_progress" || status === "review_pending",
    createdAt, checkedAt, note: "", channel: "", msgId: "", quote: "",
    sourceUrl: null, rawResults: Array.isArray(raw.links) ? raw.links.filter((x): x is string => typeof x === "string") : [],
    workerName: null, hasDrive: false, group_id: typeof raw.group_id === "string" ? raw.group_id : null,
    scheduleType: raw.schedule_type === "ongoing" || raw.schedule_type === "recurring" || raw.schedule_type === "undecided" ? raw.schedule_type : "once",
    scheduleScope: raw.schedule_scope === "personal" || raw.schedule_scope === "group" ? raw.schedule_scope : "agent",
    recurrence: null, nextRunAt: null, lastRunAt: null, runCount: 0, runHistory: [],
  }
}

async function findVerifiedReviewReceipt(root: string, role: string, cardId: string, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env, requestedScope?: unknown) {
  const location = await resolveWorkLedgerLocation(root, env)
  const dir = location.dir ? path.resolve(location.dir) : path.join(root, ".agents/work/ledger")
  const receiptDir = path.resolve(dir, "receipts", role)
  const realDir = path.resolve(dir)
  if (!receiptDir.startsWith(`${realDir}${path.sep}`) || isReservedLedgerStem(role) || !/^[a-z0-9_-]+$/.test(role)) return null
  let realReceiptDir: string
  try {
    fs.mkdirSync(receiptDir, { recursive: true })
    realReceiptDir = fs.realpathSync.native(receiptDir)
  } catch { return null }
  const cardMetadata = (() => {
    try {
      const ledger = JSON.parse(fs.readFileSync(path.join(dir, `${role}.json`), "utf8"))
      const card = ledger.items?.find((item: any) => item?.id === cardId)
      return card ? { attemptId: card.current_attempt_id, scope: requestedScope ?? card.completion_scope ?? "full", completionScope: card.completion_scope ?? null } : null
    } catch { return null }
  })()
  if (cardMetadata?.attemptId === undefined || cardMetadata.attemptId === null || !String(cardMetadata.attemptId)) return null
  const activeAttemptId = String(cardMetadata.attemptId)
  const targetScope = cardMetadata.scope
  const receiptPath = path.join(receiptDir, p0ReceiptFileName(role, cardId, activeAttemptId))
  try {
    const stat = fs.lstatSync(receiptPath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) return null
    const realReceiptPath = fs.realpathSync.native(receiptPath)
    if (!realReceiptPath.startsWith(`${realReceiptDir}${path.sep}`)) return null
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"))
    if (receipt?.verdict != null && String(receipt.verdict).toUpperCase() !== "PASS") return null
    const schema2Pass = receipt?.schema === 2
      && receipt?.role === role
      && receipt?.card_id === cardId
      && String(receipt?.attempt_id) === activeAttemptId
      && typeof receipt?.reviewed_sha === "string" && receipt.reviewed_sha.length > 0
      && typeof receipt?.origin_sha256 === "string" && receipt.origin_sha256.length > 0
      && typeof receipt?.verified_at === "string" && Number.isFinite(Date.parse(receipt.verified_at))
      && (receipt?.verdict === undefined || String(receipt.verdict).toUpperCase() === "PASS");
    const legacyPass = receipt?.schema !== 2
      && (receipt?.verdict === "PASS" || receipt?.verdict === "pass");
    if ((schema2Pass || legacyPass) && receipt?.role === role && receipt?.card_id === cardId
      && String(receipt?.attempt_id) === activeAttemptId
      && (receipt?.scope_mode === targetScope || (targetScope === "full" && receipt?.scope_mode === undefined))
      && (requestedScope === undefined || requestedScope === null || receipt?.scope_mode === requestedScope)
      ) return receipt
  } catch { /* missing or malformed receipts are not review evidence */ }
  return null
}
import {
  clampDateRange,
  findCompanyScheduleItemById,
  parseStatesQueryParam,
  readCompanySchedules,
} from "../company-schedule.js"
import {
  deleteScheduleComment,
  generateScheduleCommentId,
  getScheduleCommentFilePath,
  getScheduleOverridesFilePath,
  inferTargetRole,
  isValidScheduleCommentId,
  isValidScheduleItemId,
  listScheduleComments,
  readScheduleComment,
  readScheduleOverrides,
  saveScheduleComment,
  saveScheduleOverrides,
  validateScheduleCommentBody,
  validateScheduleOverridePatch,
  type ScheduleComment,
} from "../company-schedule-feedback.js"
import {
  collectDecisions,
  commentDecisionItem,
  resolveDecisionItem,
  withdrawDecisionItem,
} from "../decisions-service.js"
import { resolveTeamContext, resolveTenantOverridePath, TeamContextError, type ResolvedTeamContext } from "../team-context.js"
import {
  DocOverlayStore,
  type OverlayEntry,
  isValidOverlaySource,
  overlayDbPath,
} from "../doc-overlay-store.js"
import { createDocSyncService, type DocSyncOptions, type DocSyncService } from "../doc-sync.js"

export type FileKind = "doc" | "image" | "video" | "audio" | "pdf" | "text" | "other"

export interface PortalTreeNode {
  name: string
  path: string
  type: "file" | "directory"
  kind?: FileKind
  size?: number
  title?: string
  children?: PortalTreeNode[]
  truncated?: boolean
}

export interface PortalSource {
  id: string
  title: string
  tree: PortalTreeNode[]
  truncated?: boolean
  tab?: "common" | "brand" | "developer"
  readOnly?: boolean
  missing?: boolean
}

export interface PortalBoardInfo {
  port: number
}

export interface PortalBrandLogo {
  lightUrl?: string
  darkUrl?: string
}

export interface PortalResponse {
  sources: PortalSource[]
  board: PortalBoardInfo | null
  messenger?: { enabled: boolean }
  brandLogo?: PortalBrandLogo
  units?: CompanyUnitConfig[]
}

type BrandLogoVariant = "light" | "dark"

const MAX_BRAND_LOGO_BYTES = 5 * 1024 * 1024
const BRAND_LOGO_SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'"

function isBrandLogoVariant(value: unknown): value is BrandLogoVariant {
  return value === "light" || value === "dark"
}

interface ResolvedBrandLogoFile {
  filePath: string
  contentType: "image/svg+xml" | "image/png"
  isSvg: boolean
}

export function resolveBrandLogoFile(
  variant: BrandLogoVariant,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedBrandLogoFile | null {
  if (!isBrandLogoVariant(variant)) return null
  const rawDir = typeof env.NAIA_BRAND_LOGO_DIR === "string" ? env.NAIA_BRAND_LOGO_DIR.trim() : ""
  if (!rawDir) return null

  let realBaseDir: string
  try {
    realBaseDir = fs.realpathSync.native(path.resolve(rawDir))
    if (!fs.statSync(realBaseDir).isDirectory()) return null
  } catch {
    return null
  }

  const candidates: ReadonlyArray<{
    fileName: string
    contentType: "image/svg+xml" | "image/png"
    isSvg: boolean
  }> = [
    { fileName: `logo-${variant}.svg`, contentType: "image/svg+xml", isSvg: true },
    { fileName: `logo-${variant}.png`, contentType: "image/png", isSvg: false },
  ]

  for (const candidate of candidates) {
    const candidatePath = path.join(realBaseDir, candidate.fileName)
    try {
      const lstat = fs.lstatSync(candidatePath)
      if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) continue
      const realFilePath = fs.realpathSync.native(candidatePath)
      if (!isInside(realFilePath, realBaseDir)) continue
      return {
        filePath: realFilePath,
        contentType: candidate.contentType,
        isSvg: candidate.isSvg,
      }
    } catch {
      continue
    }
  }

  return null
}

export function resolvePortalBrandLogo(env: NodeJS.ProcessEnv = process.env): PortalBrandLogo | null {
  const hasLight = resolveBrandLogoFile("light", env) !== null
  const hasDark = resolveBrandLogoFile("dark", env) !== null
  if (!hasLight && !hasDark) return null
  return {
    ...(hasLight ? { lightUrl: "/api/portal/brand-logo/light" } : {}),
    ...(hasDark ? { darkUrl: "/api/portal/brand-logo/dark" } : {}),
  }
}

export function getFileKind(fileName: string): FileKind {
  const ext = path.extname(fileName).toLowerCase().replace(/^\./, "")
  if (!ext) return "other"
  // 실행될 수 있는 형식(html, htm, xhtml, js, mjs 등)은 other로 다룬다.
  if (["html", "htm", "xhtml", "js", "mjs", "cjs", "jsx", "ts", "tsx"].includes(ext)) {
    return "other"
  }
  switch (ext) {
    case "md":
      return "doc"
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "svg":
    case "avif":
      return "image"
    case "mp4":
    case "webm":
    case "mov":
    case "m4v":
      return "video"
    case "mp3":
    case "wav":
    case "ogg":
    case "m4a":
    case "flac":
      return "audio"
    case "pdf":
      return "pdf"
    case "json":
    case "yaml":
    case "yml":
    case "txt":
    case "csv":
    case "log":
    case "toml":
      return "text"
    default:
      return "other"
  }
}

export function getAssetContentType(fileName: string, kind: FileKind): string {
  const ext = path.extname(fileName).toLowerCase()
  if (kind === "doc" || kind === "text") {
    return "text/plain; charset=utf-8"
  }
  if (kind === "pdf") {
    return "application/pdf"
  }
  if (kind === "image") {
    switch (ext) {
      case ".png": return "image/png"
      case ".jpg":
      case ".jpeg": return "image/jpeg"
      case ".gif": return "image/gif"
      case ".webp": return "image/webp"
      case ".svg": return "image/svg+xml"
      case ".avif": return "image/avif"
      default: return "image/png"
    }
  }
  if (kind === "video") {
    switch (ext) {
      case ".mp4": return "video/mp4"
      case ".webm": return "video/webm"
      case ".mov": return "video/quicktime"
      case ".m4v": return "video/mp4"
      default: return "video/mp4"
    }
  }
  if (kind === "audio") {
    switch (ext) {
      case ".mp3": return "audio/mpeg"
      case ".wav": return "audio/wav"
      case ".ogg": return "audio/ogg"
      case ".m4a": return "audio/mp4"
      case ".flac": return "audio/flac"
      default: return "audio/mpeg"
    }
  }
  return "application/octet-stream"
}

function normalizeRelativePath(rawPath: string): string | null {
  if (!rawPath || typeof rawPath !== "string") return null
  // Fastify가 이미 쿼리를 풀었으므로 다시 풀지 않는다('%'가 든 이름이 오류 나지 않게).
  const decoded = rawPath.replace(/\\/g, "/")
  const segments = decoded.split("/").filter((s) => s.length > 0)
  if (segments.includes("..") || path.isAbsolute(decoded) || decoded.startsWith("/")) {
    return null
  }
  return segments.join("/")
}

// 이름은 소문자로 바꾸고 끝의 점·공백을 뗀 뒤 비교한다. 대소문자를 가리지 않는 Windows·macOS 파일 시스템 대비.
// 숨김(점 시작)·node_modules·data-private이면 제외.
export function isExcludedName(name: string): boolean {
  if (!name || typeof name !== "string") return true
  const trimmed = name.normalize("NFC").replace(/[\s.]+$/, "").toLowerCase()
  if (!trimmed) return true
  if (trimmed.startsWith(".") || trimmed === "node_modules" || trimmed === "data-private") {
    return true
  }
  return false
}

// 출처 루트 안쪽의 상대 경로 조각 중 하나라도 숨김·node_modules·data-private이면 참.
// 빈 경로는 출처 루트(루트 자체)이므로 거짓.
export function isHiddenPath(relPath: string): boolean {
  if (!relPath || typeof relPath !== "string") return false
  const segments = relPath.replace(/\\/g, "/").split("/").filter((s) => s.length > 0)
  return segments.some(isExcludedName)
}

const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)

const loggedHardlinkPaths = new Set<string>()

export function logHardlinkHidden(filePath: string) {
  if (!loggedHardlinkPaths.has(filePath)) {
    loggedHardlinkPaths.add(filePath)
    console.log(`${filePath}: 하드 링크라 숨김`)
  }
}

export function clearLoggedHardlinks() {
  loggedHardlinkPaths.clear()
}

export interface InspectFileResult {
  ok: boolean
  fd?: number
  stat?: fs.Stats
  isHardlink?: boolean
  error?: "hardlink" | "not_file" | "open_failed"
  cause?: unknown
}

/**
 * 실경로(realpath)로 푼 뒤 연 fd의 fstat으로 판정하는 공통 함수.
 * 정규 파일이고 nlink === 1일 때만 ok: true.
 * nlink > 1이면 없는 파일처럼 취급.
 * forListing === true일 때 하드링크이면 API 로그에 1회 '하드 링크라 숨김' 기록.
 * keepFdOpen === true이면 fd를 닫지 않고 반환 (호출자가 사용 후 반드시 closeSync 해야 함).
 */
export function inspectSecureFile(
  realPath: string,
  keepFdOpen = false,
  forListing = false,
): InspectFileResult {
  // 승인 보관소·서명키는 목록·읽기에서 숨긴다 (환경 미설정 시 항상 거짓).
  if (isPublishPrivatePath(realPath)) return { ok: false, error: "open_failed" }
  let fd: number
  try {
    fd = openRegularFile(realPath).fd
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EISDIR") return { ok: false, error: "not_file" }
    if ((cause as NodeJS.ErrnoException).code === "EMLINK") {
      if (forListing) logHardlinkHidden(realPath)
      return { ok: false, isHardlink: true, error: "hardlink" }
    }
    return { ok: false, error: "open_failed", cause }
  }

  try {
    const stat = fs.fstatSync(fd)
    // 실제로 연 파일도 다시 검사해 경로 검사 뒤 링크가 바뀌는 경우를 막는다.
    if (isPublishPrivatePath(realPath) || (process.platform === "linux" && isPublishPrivatePath(`/proc/self/fd/${fd}`))) {
      fs.closeSync(fd)
      return { ok: false, error: "open_failed" }
    }
    if (!stat.isFile()) {
      fs.closeSync(fd)
      return { ok: false, error: "not_file" }
    }
    if (stat.nlink > 1) {
      fs.closeSync(fd)
      if (forListing) {
        logHardlinkHidden(realPath)
      }
      return { ok: false, isHardlink: true, error: "hardlink" }
    }

    if (keepFdOpen) {
      return { ok: true, fd, stat }
    } else {
      fs.closeSync(fd)
      return { ok: true, stat }
    }
  } catch {
    try {
      fs.closeSync(fd)
    } catch {}
    return { ok: false, error: "open_failed" }
  }
}

const MARKDOWN_TITLE_READ_BYTES = 2048
const MARKDOWN_TITLE_MAX_CHARS = 120

function cleanMarkdownHeading(raw: string): string | undefined {
  const cleaned = raw
    .replace(/\s+#+\s*$/, "")
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/`/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return undefined
  return cleaned.length > MARKDOWN_TITLE_MAX_CHARS
    ? cleaned.slice(0, MARKDOWN_TITLE_MAX_CHARS).trim()
    : cleaned
}

export function extractMarkdownTitleFromBuffer(text: string): string | undefined {
  if (!text) return undefined
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text
  let body = normalized

  const fmMatch = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (fmMatch) {
    const fmBlock = fmMatch[1]
    const titleMatch = fmBlock.match(/^title\s*:\s*(.+?)\s*$/m)
    if (titleMatch) {
      let fmTitle = titleMatch[1].trim()
      if (
        (fmTitle.startsWith('"') && fmTitle.endsWith('"') && fmTitle.length >= 2) ||
        (fmTitle.startsWith("'") && fmTitle.endsWith("'") && fmTitle.length >= 2)
      ) {
        fmTitle = fmTitle.slice(1, -1).trim()
      }
      if (fmTitle) {
        const collapsed = fmTitle.replace(/\s+/g, " ").trim()
        if (collapsed) {
          return collapsed.length > MARKDOWN_TITLE_MAX_CHARS
            ? collapsed.slice(0, MARKDOWN_TITLE_MAX_CHARS).trim()
            : collapsed
        }
      }
    }
    body = normalized.slice(fmMatch[0].length)
  }

  let inFence = false
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const h1Match = line.match(/^#\s+(.+)$/)
    if (h1Match) {
      const cleaned = cleanMarkdownHeading(h1Match[1])
      if (cleaned) return cleaned
    }
  }

  return undefined
}

export function readMarkdownTitle(realPath: string): string | undefined {
  let fd: number | null = null
  try {
    fd = fs.openSync(realPath, "r")
    const buf = Buffer.allocUnsafe(MARKDOWN_TITLE_READ_BYTES)
    const bytesRead = fs.readSync(fd, buf, 0, MARKDOWN_TITLE_READ_BYTES, 0)
    if (bytesRead <= 0) return undefined
    const text = buf.subarray(0, bytesRead).toString("utf8")
    return extractMarkdownTitleFromBuffer(text)
  } catch {
    return undefined
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

export function buildTree(
  absBaseDir: string,
  currentRelDir: string,
  options?: { skipTitles?: boolean },
): PortalTreeNode[] {
  const currentAbsDir = path.join(absBaseDir, currentRelDir)
  if (isPublishPrivatePath(currentAbsDir)) return []
  if (!fs.existsSync(currentAbsDir)) return []

  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(currentAbsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const validEntries = entries.filter((e) => !isExcludedName(e.name))

  const dirEntries: fs.Dirent[] = []
  const fileEntries: fs.Dirent[] = []

  for (const entry of validEntries) {
    if (entry.isDirectory()) {
      dirEntries.push(entry)
    } else if (entry.isFile()) {
      fileEntries.push(entry)
    }
  }

  dirEntries.sort((a, b) => a.name.localeCompare(b.name, "ko"))

  const dirNodes: PortalTreeNode[] = []
  let nonEmptyDirCount = 0

  for (const dirEntry of dirEntries) {
    // W1b-2: 비어 있지 않은 폴더가 이미 500개일 때만 그 뒤 폴더를 열지 않는다.
    if (nonEmptyDirCount >= 500) {
      break
    }

    const relPath = currentRelDir ? `${currentRelDir}/${dirEntry.name}` : dirEntry.name
    const children = buildTree(absBaseDir, relPath, options)
    // 파일 하나라도 있는 폴더는 넣는다.
    if (children.length > 0) {
      nonEmptyDirCount++
      const truncated = children.length > 500
      dirNodes.push({
        name: dirEntry.name,
        path: relPath,
        type: "directory",
        children: truncated ? children.slice(0, 500) : children,
        ...(truncated ? { truncated: true } : {}),
      })
    }
  }

  const fileNodes: PortalTreeNode[] = []
  for (const fileEntry of fileEntries) {
    const relPath = currentRelDir ? `${currentRelDir}/${fileEntry.name}` : fileEntry.name
    const absPath = path.join(absBaseDir, relPath)
    try {
      let realPath: string
      try {
        realPath = fs.realpathSync.native(absPath)
      } catch {
        continue
      }
      if (isPublishPrivatePath(realPath)) continue
      let stat: fs.Stats
      try {
        stat = fs.statSync(realPath)
      } catch {
        continue
      }
      if (!stat.isFile()) {
        continue
      }
      if (stat.nlink > 1) {
        logHardlinkHidden(realPath)
        continue
      }
      const kind = getFileKind(fileEntry.name)
      const isMarkdown = kind === "doc" || /\.mdx$/i.test(fileEntry.name)
      const title = !options?.skipTitles && isMarkdown ? readMarkdownTitle(realPath) : undefined
      fileNodes.push({
        name: fileEntry.name,
        path: relPath,
        type: "file",
        kind,
        size: stat.size,
        ...(title ? { title } : {}),
      })
    } catch {
      // 읽을 수 없는 파일 무시
    }
  }

  fileNodes.sort((a, b) => a.name.localeCompare(b.name, "ko"))

  return [...dirNodes, ...fileNodes]
}

// 하위 호환성 및 기존 호출 호환을 위해 buildMdTree도 유지하되 내부적으로 buildTree를 호출할 수 있게 하거나 buildTree를 기본으로 둠
export const buildMdTree = buildTree

export interface ResolvedSource {
  id: string
  title: string
  baseDir: string
  allowedPrefixes: string[] | null // null means entire baseDir is allowed
  readOnly?: boolean
  tab?: "common" | "brand" | "developer"
}

function loadCompanyConfigs(adkRoot: string): Array<{
  companyName: string
  companyDir: string
  config: CompanyConfig
}> {
  const dataCompanyDir = path.join(adkRoot, "data-company")
  if (!fs.existsSync(dataCompanyDir)) return []

  const list: Array<{ companyName: string; companyDir: string; config: CompanyConfig }> = []
  try {
    const entries = fs.readdirSync(dataCompanyDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const configPath = path.join(dataCompanyDir, entry.name, "adk-company.json")
      if (!fs.existsSync(configPath)) continue

      try {
        const raw = JSON.parse(fs.readFileSync(configPath, "utf-8"))
        const validation = validateCompanyConfig(raw)
        if (validation.valid) {
          list.push({
            companyName: entry.name,
            companyDir: path.join(dataCompanyDir, entry.name),
            config: validation.data,
          })
        }
      } catch {
        // Skip malformed configs
      }
    }
  } catch {
    // Ignore directory read errors
  }

  return list
}

export function getSourcesAndBoard(
  adkRoot: string,
  context?: FolderCheckContext,
  options?: { skipTitles?: boolean },
): {
  sources: PortalSource[]
  resolvedSources: Map<string, ResolvedSource>
  board: PortalBoardInfo | null
  units?: CompanyUnitConfig[]
} {
  const sources: PortalSource[] = []
  const resolvedSources = new Map<string, ResolvedSource>()
  let boardInfo: PortalBoardInfo | null = null
  let units: CompanyUnitConfig[] | undefined

  // 1. ADK docs
  const adkDocsDir = path.join(adkRoot, "docs")
  if (fs.existsSync(adkDocsDir)) {
    const adkTree = buildTree(adkDocsDir, "", options)
    const truncated = adkTree.length > 500
    sources.push({
      id: "adk",
      title: "ADK 문서",
      tree: truncated ? adkTree.slice(0, 500) : adkTree,
      ...(truncated ? { truncated: true } : {}),
    })
    resolvedSources.set("adk", {
      id: "adk",
      title: "ADK 문서",
      baseDir: adkDocsDir,
      allowedPrefixes: null,
    })
  }

  // 2. Company docs and repos
  const companyList = loadCompanyConfigs(adkRoot)

  for (const { companyName, companyDir, config } of companyList) {
    const companyId = `company:${companyName}`
    const includeDirs = config.docs?.include || []
    const companyTree: PortalTreeNode[] = []

    for (const inc of includeDirs) {
      const incTree = buildTree(companyDir, inc, options)
      if (incTree.length > 0) {
        const truncated = incTree.length > 500
        companyTree.push({
          name: inc,
          path: inc,
          type: "directory",
          children: truncated ? incTree.slice(0, 500) : incTree,
          ...(truncated ? { truncated: true } : {}),
        })
      }
    }

    sources.push({
      id: companyId,
      title: config.title || "회사 문서",
      tree: companyTree,
    })

    resolvedSources.set(companyId, {
      id: companyId,
      title: config.title || "회사 문서",
      baseDir: companyDir,
      allowedPrefixes: includeDirs,
    })

    // Repos
    if (Array.isArray(config.repos)) {
      for (const repo of config.repos) {
        const repoPathNorm = repo.path.replace(/\\/g, "/")
        const repoAbsDir = path.resolve(adkRoot, repoPathNorm)
        const repoIncludeDirs = repo.docs?.include || []
        const repoTree: PortalTreeNode[] = []

        if (fs.existsSync(repoAbsDir)) {
          for (const inc of repoIncludeDirs) {
            const incTree = buildTree(repoAbsDir, inc, options)
            if (incTree.length > 0) {
              const truncated = incTree.length > 500
              repoTree.push({
                name: inc,
                path: inc,
                type: "directory",
                children: truncated ? incTree.slice(0, 500) : incTree,
                ...(truncated ? { truncated: true } : {}),
              })
            }
          }
        }

        sources.push({
          id: repo.id,
          title: repo.docs?.title || repo.id,
          tree: repoTree,
        })

        resolvedSources.set(repo.id, {
          id: repo.id,
          title: repo.docs?.title || repo.id,
          baseDir: repoAbsDir,
          allowedPrefixes: repoIncludeDirs,
        })
      }
    }

    // Board info
    if (!boardInfo && config.board && config.board.port) {
      boardInfo = { port: config.board.port }
    }
    if (!units && Array.isArray(config.units) && config.units.length > 0) {
      units = config.units
    }
  }

  // 3. View folders (data:<id>)
  const resolvedCtx = resolveFolderContext(adkRoot, context)
  const { folders, errors } = readViewFoldersFile(adkRoot)
  if (errors.length > 0) {
    for (const err of errors) {
      console.warn(`[view-folders] ${err}`)
    }
  }

  for (const folder of folders) {
    const evalResult = evaluateViewFolder(folder, resolvedCtx)
    const sourceId = `data:${folder.id}`
    const tab = folder.tab || "common"

    if (evalResult.status === "forbidden") {
      console.warn(`[view-folders] Skipping forbidden folder ${folder.id}: ${evalResult.reason}`)
      continue
    }

    if (evalResult.status === "missing") {
      sources.push({
        id: sourceId,
        title: folder.label,
        tree: [],
        tab,
        readOnly: true,
        missing: true,
      })
      continue
    }

    const realPath = evalResult.realPath
    const folderTree = buildTree(realPath, "", options)
    const truncated = folderTree.length > 500

    sources.push({
      id: sourceId,
      title: folder.label,
      tree: truncated ? folderTree.slice(0, 500) : folderTree,
      ...(truncated ? { truncated: true } : {}),
      tab,
      readOnly: true,
    })

    resolvedSources.set(sourceId, {
      id: sourceId,
      title: folder.label,
      baseDir: realPath,
      allowedPrefixes: null,
      readOnly: true,
      tab,
    })
  }

  return { sources, resolvedSources, board: boardInfo, ...(units ? { units } : {}) }
}

// 트리를 만들지 않고 출처 id에서 허용 폴더 목록만 푼다. 파일·글자·폴더·편집·메모 API가 쓴다.
export function resolveSourceBase(
  adkRoot: string,
  sourceId: string,
  context?: FolderCheckContext,
): ResolvedSource | null {
  if (!sourceId || typeof sourceId !== "string") return null

  // 1. ADK docs
  if (sourceId === "adk") {
    const adkDocsDir = path.join(adkRoot, "docs")
    if (fs.existsSync(adkDocsDir)) {
      return {
        id: "adk",
        title: "ADK 문서",
        baseDir: adkDocsDir,
        allowedPrefixes: null,
      }
    }
    return null
  }

  // 2. Company config (company:<name> or repo id)
  const companyList = loadCompanyConfigs(adkRoot)
  for (const { companyName, companyDir, config } of companyList) {
    const companyId = `company:${companyName}`
    if (sourceId === companyId) {
      return {
        id: companyId,
        title: config.title || "회사 문서",
        baseDir: companyDir,
        allowedPrefixes: config.docs?.include || [],
      }
    }

    if (Array.isArray(config.repos)) {
      for (const repo of config.repos) {
        if (repo.id === sourceId) {
          const repoPathNorm = repo.path.replace(/\\/g, "/")
          const repoAbsDir = path.resolve(adkRoot, repoPathNorm)
          return {
            id: repo.id,
            title: repo.docs?.title || repo.id,
            baseDir: repoAbsDir,
            allowedPrefixes: repo.docs?.include || [],
          }
        }
      }
    }
  }

  // 3. View folders (data:<id>)
  if (sourceId.startsWith("data:")) {
    const dataId = sourceId.slice(5)
    const { folders } = readViewFoldersFile(adkRoot)
    const folder = folders.find((f) => f.id === dataId)
    if (!folder) return null

    const resolvedCtx = resolveFolderContext(adkRoot, context)
    const evalResult = evaluateViewFolder(folder, resolvedCtx)
    if (evalResult.status !== "ok") {
      return null
    }

    return {
      id: sourceId,
      title: folder.label,
      baseDir: evalResult.realPath,
      allowedPrefixes: null,
      readOnly: true,
      tab: folder.tab || "common",
    }
  }

  return null
}

// 문서가 속한 보여 주기 폴더(ADK 문서는 docs 전체)를 돌려준다. 없으면 null.
export function matchingAllowedDir(source: ResolvedSource, normPath: string): string | null {
  if (source.allowedPrefixes === null) return source.baseDir
  for (const prefix of source.allowedPrefixes) {
    const cleanPrefix = prefix.replace(/\\/g, "/").replace(/\/+$/, "")
    if (normPath === cleanPrefix || normPath.startsWith(`${cleanPrefix}/`)) {
      return path.resolve(source.baseDir, cleanPrefix)
    }
  }
  return null
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

function isInsideOrEqual(child: string, parent: string): boolean {
  if (child === parent) return true
  const relative = path.relative(parent, child)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

export interface SecureFileResult {
  absPath: string
  fd?: number
  stat: fs.Stats
}

export function resolveSecureFile(
  source: ResolvedSource,
  normPath: string,
  options?: { keepFdOpen?: boolean; forListing?: boolean; rejectLinks?: boolean },
): { error: "not_found"; cause?: unknown; reason?: "not_file" } | SecureFileResult {
  if (isHiddenPath(normPath)) return { error: "not_found" }

  const allowedDir = matchingAllowedDir(source, normPath)
  if (!allowedDir) return { error: "not_found" }

  const absPath = path.resolve(source.baseDir, normPath)
  if (isPublishPrivatePath(absPath)) return { error: "not_found" }
  let namedStat: fs.Stats
  try {
    namedStat = fs.lstatSync(absPath)
  } catch (cause) {
    return { error: "not_found", cause }
  }

  let realPath: string
  let realAllowedDir: string
  let realBaseDir: string
  try {
    realPath = fs.realpathSync.native(absPath)
    realAllowedDir = fs.realpathSync.native(allowedDir)
    realBaseDir = fs.realpathSync.native(source.baseDir)
  } catch (cause) {
    return { error: "not_found", cause }
  }
  if (isPublishPrivatePath(realPath)) return { error: "not_found" }

  // 심볼릭 링크를 따라간 실제 위치가 그 보여 주기 폴더 안이어야 한다.
  // 같은 저장소의 제외 폴더(예: 증빙서류)를 가리키는 링크도 여기서 막힌다.
  if (!isInside(realPath, realAllowedDir)) return { error: "not_found" }

  // 출처 루트 실경로 기준 상대 경로 조각 검사 (숨김·node_modules·data-private 차단)
  const realRelPath = path.relative(realBaseDir, realPath)
  if (isHiddenPath(realRelPath)) return { error: "not_found" }

  // 게시 경로는 경로 조각의 링크를 모두 거절한다 (원문 파일 무결성).
  if (options?.rejectLinks) {
    let current = path.parse(absPath).root
    try {
      for (const part of absPath.slice(current.length).split(path.sep).filter(Boolean)) {
        current = path.join(current, part)
        const stat = fs.lstatSync(current)
        if (stat.isSymbolicLink() || (current !== absPath && !stat.isDirectory())) return { error: "not_found", reason: "not_file" }
      }
    } catch (cause) {
      return { error: "not_found", cause }
    }
  }

  // 허용 경계 안의 비정규 파일은 열기 전에 구분한다. FIFO 열기의 대기도 피한다.
  if (!namedStat.isFile() && !namedStat.isSymbolicLink()) return { error: "not_found", reason: "not_file" }

  const check = inspectSecureFile(realPath, options?.keepFdOpen, options?.forListing)
  if (!check.ok || !check.stat) {
    if (check.error === "not_file") return { error: "not_found", reason: "not_file" }
    if (options?.rejectLinks && (check.error === "hardlink" || ["ELOOP", "ESTALE"].includes((check.cause as NodeJS.ErrnoException)?.code ?? ""))) {
      return { error: "not_found", reason: "not_file" }
    }
    return check.cause ? { error: "not_found", cause: check.cause } : { error: "not_found" }
  }

  return { absPath: realPath, fd: check.fd, stat: check.stat }
}

// 빈 경로는 출처 루트. 실경로(realpath)가 출처의 허용 폴더 안(또는 같음)이고 폴더인지 확인한다.
// 심볼릭 링크로 밖을 가리키면 거절. 폴더 격자·대표 그림·폴더 즐겨찾기가 이것을 쓴다.
export function resolveSecureDir(
  source: ResolvedSource,
  relPath: string,
): { error: "not_found"; cause?: unknown } | { absPath: string } {
  const normPath = relPath === "" ? "" : normalizeRelativePath(relPath)
  if (normPath === null) return { error: "not_found" }
  if (isHiddenPath(normPath)) return { error: "not_found" }

  let absPath: string
  let targetAllowedDir: string

  if (normPath === "") {
    // 빈 경로는 출처 루트
    absPath = source.baseDir
    if (source.allowedPrefixes === null) {
      targetAllowedDir = source.baseDir
    } else {
      // 회사·repo 출처는 출처 루트가 허용 폴더 밖이므로 거절 (FE 53행)
      return { error: "not_found" }
    }
  } else {
    const allowedDir = matchingAllowedDir(source, normPath)
    if (!allowedDir) return { error: "not_found" }
    targetAllowedDir = allowedDir
    absPath = path.resolve(source.baseDir, normPath)
  }

  if (isPublishPrivatePath(absPath)) return { error: "not_found" }
  try { fs.lstatSync(absPath) } catch (cause) { return { error: "not_found", cause } }

  let realPath: string
  let realAllowedDir: string
  let realBaseDir: string
  try {
    realPath = fs.realpathSync.native(absPath)
    realAllowedDir = fs.realpathSync.native(targetAllowedDir)
    realBaseDir = fs.realpathSync.native(source.baseDir)
  } catch (cause) {
    return { error: "not_found", cause }
  }

  if (isPublishPrivatePath(realPath)) return { error: "not_found" }

  // 실경로가 출처의 허용 폴더 안(또는 같음)인지 확인
  if (!isInsideOrEqual(realPath, realAllowedDir)) return { error: "not_found" }

  // 출처 루트 실경로 기준 상대 경로 조각 검사
  const realRelPath = path.relative(realBaseDir, realPath)
  if (isHiddenPath(realRelPath)) return { error: "not_found" }

  try {
    if (!fs.statSync(realPath).isDirectory()) return { error: "not_found" }
  } catch (cause) { return { error: "not_found", cause } }
  return { absPath: realPath }
}

export interface PortalArchiveInfo {
  // 첫 줄 표시의 종류. 표시 없이 보관 폴더에만 있으면 null.
  kind: "대체됨" | "보관" | null
  date: string | null
}

export interface PortalSearchHit {
  source: string
  path: string
  title: string
  snippet: string
  // 보관 문서면 채운다. 현행 문서는 null.
  archive: PortalArchiveInfo | null
}

export interface PortalSearchResult {
  results: PortalSearchHit[]
  // 보관 문서 포함을 끈 채 찾았을 때 숨긴 보관 문서 수.
  archivedHidden: number
}

// 옛 판을 모아 두는 폴더 이름. ADK는 archive/, 회사 문서는 "지난 기록/"을 쓴다.
const ARCHIVE_DIR_NAMES = new Set(["archive", "지난 기록"])

export function isArchiveDirName(name: string): boolean {
  return ARCHIVE_DIR_NAMES.has(name.normalize("NFC").trim().toLowerCase())
}

// 경로의 폴더 가운데 하나라도 보관 폴더면 보관 문서다(파일 이름은 보지 않는다).
export function isArchivedPath(relPath: string): boolean {
  const segments = relPath.split("/").filter((s) => s.length > 0)
  return segments.slice(0, -1).some(isArchiveDirName)
}

// 옮긴 옛 판의 첫 줄 "> 대체됨|보관 YYYY-MM-DD · 이유: … · 현행: …"을 읽는다(앞머리 YAML은 건너뛴다).
const ARCHIVE_HEADER_RE = /^>\s*(대체됨|보관)\s+(\d{4}-\d{2}-\d{2})\b/

export function parseArchiveHeader(content: string): PortalArchiveInfo | null {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/)
  let i = 0
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, idx) => idx > 0 && /^(---|\.\.\.)\s*$/.test(l))
    if (end > 0) i = end + 1
  }
  while (i < lines.length && lines[i].trim() === "") i++
  const m = (lines[i] ?? "").normalize("NFC").match(ARCHIVE_HEADER_RE)
  return m ? { kind: m[1] as "대체됨" | "보관", date: m[2] } : null
}

export function archiveInfoOf(relPath: string, content: string): PortalArchiveInfo | null {
  const header = parseArchiveHeader(content)
  if (header) return header
  return isArchivedPath(relPath.normalize("NFC")) ? { kind: null, date: null } : null
}

// 쿼리의 archived 값을 읽는다. "1"·"true"만 켠 것으로 본다.
export function includeArchivedParam(raw: unknown): boolean {
  return raw === "1" || raw === "true"
}

const SEARCH_MAX_RESULTS = 50
const SEARCH_MAX_QUERY = 100
const SEARCH_MAX_FILE_BYTES = 1024 * 1024
const SNIPPET_RADIUS = 60

function fold(text: string): string {
  return text.normalize("NFC").toLowerCase()
}

function* treeFiles(nodes: PortalTreeNode[]): Generator<PortalTreeNode> {
  for (const node of nodes) {
    if (node.type === "file") yield node
    else if (node.children) yield* treeFiles(node.children)
  }
}

function docTitle(body: string, fileName: string): string {
  const m = body.match(/^#\s+(.+)$/m)
  return (m ? m[1] : fileName.replace(/\.md$/i, "")).trim()
}

// 원문 줄에서 검색어 둘레를 잘라 한 줄 구절을 만든다. 위치는 줄마다 소문자로 바꿔 찾되,
// 소문자로 바꾸며 길이가 바뀌는 글자가 있으면 줄 앞부분을 쓴다.
function snippetFrom(line: string, term: string): string {
  const clean = line.replace(/\s+/g, " ").trim()
  const lower = clean.toLowerCase()
  let at = lower.length === clean.length ? lower.indexOf(term) : -1
  if (at < 0) at = 0
  const start = Math.max(0, at - SNIPPET_RADIUS)
  const end = Math.min(clean.length, at + term.length + SNIPPET_RADIUS)
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`
}

// 문서 목록 트리에 있는 파일만 찾는다. 트리는 심볼릭 링크·점 폴더·node_modules를 넣지 않으므로
// 디스크를 직접 훑지 않는다. 파일마다 문서 열기와 같은 안전 확인을 거친다.
// FE 2장: 검색은 doc만 본다.
export function searchDocs(
  sources: PortalSource[],
  resolved: Map<string, ResolvedSource>,
  rawQuery: unknown,
  includeArchived = false,
): PortalSearchResult {
  const empty: PortalSearchResult = { results: [], archivedHidden: 0 }
  if (typeof rawQuery !== "string") return empty
  const terms = fold(rawQuery.slice(0, SEARCH_MAX_QUERY)).split(/\s+/).filter((t) => t.length > 0)
  if (terms.length === 0) return empty
  let archivedHidden = 0

  const scored: Array<PortalSearchHit & { score: number; order: number }> = []
  let order = 0
  for (const source of sources) {
    const resolvedSource = resolved.get(source.id)
    if (!resolvedSource) continue
    for (const file of treeFiles(source.tree)) {
      if (file.kind !== "doc") continue
      if (isExcludedName(file.name) || isHiddenPath(file.path)) continue
      const secure = resolveSecureFile(resolvedSource, file.path, { keepFdOpen: true, forListing: true })
      if ("error" in secure) continue
      const fd = secure.fd
      if (fd === undefined) continue
      let content: string
      try {
        if (secure.stat.size > SEARCH_MAX_FILE_BYTES) continue
        const buf = Buffer.alloc(secure.stat.size)
        let totalRead = 0
        while (totalRead < secure.stat.size) {
          const bytesRead = fs.readSync(fd, buf, totalRead, secure.stat.size - totalRead, totalRead)
          if (bytesRead === 0) break
          totalRead += bytesRead
        }
        content = buf.subarray(0, totalRead).toString("utf-8").normalize("NFC")
      } catch {
        continue
      } finally {
        try {
          fs.closeSync(fd)
        } catch {}
      }
      const title = docTitle(content, file.name.normalize("NFC"))
      const titleF = fold(title)
      const pathF = fold(file.path)
      const bodyF = content.toLowerCase()
      if (!terms.every((t) => titleF.includes(t) || pathF.includes(t) || bodyF.includes(t))) continue

      let score = 0
      for (const t of terms) {
        if (titleF.includes(t)) score += 1000
        if (pathF.includes(t)) score += 100
        score += Math.min(bodyF.split(t).length - 1, 50)
      }
      const lines = content.split(/\r?\n/)
      const bodyLines = lines.filter((l) => l.trim().length > 0 && !/^#\s/.test(l))
      // 본문에 든 첫 검색어의 줄을 보여 준다. 제목·경로에만 든 검색어는 건너뛴다.
      let snippet = snippetFrom(bodyLines[0] ?? "", "")
      for (const t of terms) {
        const hitLine = lines.find((l) => l.trim().length > 0 && l.toLowerCase().includes(t) && !/^#\s/.test(l))
        if (hitLine) {
          snippet = snippetFrom(hitLine, t)
          break
        }
      }
      const archive = archiveInfoOf(file.path, content)
      if (archive && !includeArchived) {
        archivedHidden++
        continue
      }
      scored.push({ source: source.id, path: file.path, title, snippet, archive, score, order: order++ })
    }
  }
  // 현행 문서를 먼저, 보관 문서는 그 아래에 둔다. 같은 무리 안에서는 점수 순.
  scored.sort(
    (a, b) => Number(a.archive !== null) - Number(b.archive !== null) || b.score - a.score || a.order - b.order,
  )
  return {
    results: scored.slice(0, SEARCH_MAX_RESULTS).map(({ score: _s, order: _o, ...hit }) => hit),
    archivedHidden,
  }
}

// FE 8장 117행: 믿음 판정이 새 보기를 허용하지 않으면 각 출처에서 kind가 doc·image가 아닌 파일 노드를 빼고
// 그 결과 파일이 없는 폴더는 넣지 않는다.
export function filterUntrustedTree(nodes: PortalTreeNode[]): PortalTreeNode[] {
  const filtered: PortalTreeNode[] = []
  for (const node of nodes) {
    if (node.type === "directory") {
      const children = node.children ? filterUntrustedTree(node.children) : []
      if (children.length > 0) {
        filtered.push({
          ...node,
          children,
        })
      }
    } else if (node.type === "file") {
      if (node.kind === "doc" || node.kind === "image") {
        filtered.push(node)
      }
    }
  }
  return filtered
}

export interface FolderEntry {
  name: string
  path: string
  type: "file" | "directory"
  kind?: FileKind
  size?: number
  title?: string
  cover?: string
}

// 폴더 안 첫 그림의 경로(너비 우선, 깊이 3까지, 이름 순, 찾은 파일 2000개에서 중단)
export function findFolderCover(
  source: ResolvedSource,
  folderRelPath: string,
  folderAbsPath: string,
  isPathAllowed?: (relPath: string) => boolean,
): string | undefined {
  const queue: Array<{ absPath: string; relPath: string; depth: number }> = [
    { absPath: folderAbsPath, relPath: folderRelPath, depth: 1 },
  ]
  let inspectedFiles = 0

  while (queue.length > 0) {
    const current = queue.shift()!
    if (isPathAllowed && current.relPath && !isPathAllowed(current.relPath)) {
      continue
    }
    let dirents: fs.Dirent[] = []
    try {
      dirents = fs.readdirSync(current.absPath, { withFileTypes: true })
    } catch {
      continue
    }

    const validDirents = dirents.filter((d) => !isExcludedName(d.name))
    validDirents.sort((a, b) => a.name.localeCompare(b.name, "ko"))

    const subDirs: fs.Dirent[] = []

    // 파일 먼저 검사하여 첫 그림을 찾으면 즉시 반환
    for (const dirent of validDirents) {
      const itemRelPath = current.relPath ? `${current.relPath}/${dirent.name}` : dirent.name
      if (isPathAllowed && !isPathAllowed(itemRelPath)) {
        continue
      }

      if (dirent.isDirectory()) {
        if (current.depth < 3) {
          const secCheck = resolveSecureDir(source, itemRelPath)
          if (!("error" in secCheck)) {
            subDirs.push(dirent)
          }
        }
      } else if (dirent.isFile()) {
        inspectedFiles++
        if (inspectedFiles > 2000) {
          return undefined
        }
        const kind = getFileKind(dirent.name)
        if (kind === "image") {
          const secCheck = resolveSecureFile(source, itemRelPath, { forListing: true })
          if (!("error" in secCheck)) {
            return itemRelPath
          }
        }
      }
    }

    for (const subDir of subDirs) {
      const subRel = current.relPath ? `${current.relPath}/${subDir.name}` : subDir.name
      const subAbs = path.join(current.absPath, subDir.name)
      queue.push({ absPath: subAbs, relPath: subRel, depth: current.depth + 1 })
    }
  }

  return undefined
}

interface RawFolderEntry {
  name: string
  path: string
  type: "file" | "directory"
  kind?: FileKind
  size?: number
  title?: string
  absPath?: string
}

function collectFolderEntries(
  source: ResolvedSource,
  currentRelPath: string,
  absDir: string,
): RawFolderEntry[] {
  let dirents: fs.Dirent[] = []
  try {
    dirents = fs.readdirSync(absDir, { withFileTypes: true })
  } catch {
    return []
  }

  const entries: RawFolderEntry[] = []
  for (const dirent of dirents) {
    if (isExcludedName(dirent.name)) continue

    const entryRelPath = currentRelPath ? `${currentRelPath}/${dirent.name}` : dirent.name

    if (dirent.isDirectory()) {
      const secureCheck = resolveSecureDir(source, entryRelPath)
      if ("error" in secureCheck) continue
      entries.push({
        name: dirent.name,
        path: entryRelPath,
        type: "directory",
        absPath: secureCheck.absPath,
      })
    } else if (dirent.isFile()) {
      const secureCheck = resolveSecureFile(source, entryRelPath, { forListing: true })
      if ("error" in secureCheck) continue
      try {
        const kind = getFileKind(dirent.name)
        const isMarkdown = kind === "doc" || /\.mdx$/i.test(dirent.name)
        const title = isMarkdown ? readMarkdownTitle(secureCheck.absPath) : undefined
        entries.push({
          name: dirent.name,
          path: entryRelPath,
          type: "file",
          kind,
          size: secureCheck.stat.size,
          ...(title ? { title } : {}),
        })
      } catch {
        // ignore
      }
    }
  }

  return entries
}

export function isDataSourceId(sourceId: string): boolean {
  return typeof sourceId === "string" && sourceId.startsWith("data:")
}

export function isSourceAllowedForUntrusted(sourceId: string, isTrusted: boolean): boolean {
  if (isDataSourceId(sourceId) && !isTrusted) {
    return false
  }
  return true
}

/**
 * 공개 모드 프록시가 붙인 표시. 대시보드는 공개 모드에서 검증한 메일만
 * `x-naia-user-email` 로 넘기고, 내부 모드에서는 이 머리글을 항상 지운다.
 * 루프백 비밀 값만으로는 이 표시를 우회할 수 없다: decisions 보관함은
 * 이 표시가 있으면 403.
 */
export function isPublicProxyRequest(req: FastifyRequest): boolean {
  const raw = req.headers["x-naia-user-email"]
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === "string" && first.trim() !== ""
}

export interface PortalOptions {
  beforeRename?: () => Promise<void> | void
  beforeAssetWrite?: () => Promise<void> | void
  /** Messenger state shared with portal-messenger; off when disabled or its initialization failed. */
  messengerStatus?: { enabled: boolean }
  /** Effective messenger DB path resolved by `createServer` (explicit `messenger.dbPath` or env/default). */
  messengerDbPath?: string
  /** Effective messenger agent tokens file resolved by `createServer`. */
  messengerTokensFile?: string
  /** Personal schedule directory shared with the messenger schedule watcher. */
  personalScheduleDir?: string
  /** Delegation allowlist (`agentRole -> owner account keys`) for `/schedule/personal`. */
  personalScheduleDelegates?: Record<string, string[]>
  /** Append-only JSONL audit file for `/schedule/personal` delegation. */
  personalScheduleAuditFile?: string
  /** Post guard options forwarded from `config.messenger?.postGuard`. */
  postGuard?: MessengerPostGuardOptions
  docSync?: DocSyncService
  docSyncOptions?: DocSyncOptions
}

// 로그인 게이트가 확인한 사람 계정 키 모양(메신저 게이트와 같은 규칙).
const VERIFIED_ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/

const docWriteLocks = new Map<string, Promise<void>>()

export async function withDocWriteLock<T>(realPath: string, fn: () => Promise<T>, publishLockDir?: string): Promise<T> {
  // 게시 공통 잠금과 문서별 Promise 사슬이 첫 열기부터 rename까지 감싼다.
  return withPublishLock(async () => {
    const prev = docWriteLocks.get(realPath) ?? Promise.resolve()
    let release: () => void
    const current = new Promise<void>((r) => {
      release = r
    })
    docWriteLocks.set(realPath, prev.then(() => current, () => current))
    try {
      await prev
      return await fn()
    } finally {
      release!()
      if (docWriteLocks.get(realPath) === current) {
        docWriteLocks.delete(realPath)
      }
    }
  }, publishLockDir)
}

export const portalRoutes: FastifyPluginCallback<PortalOptions> = (app, opts, done) => {
  const root = (app as FastifyInstance & { adkRoot: string }).adkRoot
  const personalScheduleDir = opts?.personalScheduleDir ?? defaultServerPersonalScheduleDir(root)
  const getFolderCtx = (): FolderCheckContext | undefined => (app as any).folderCheckContext
  const requestRootOf = (req: FastifyRequest): string => (req as any).portalTeamCtx?.tenantRoot ?? root
  const beforeRenameHook = opts?.beforeRename
  const beforeAssetWriteHook = opts?.beforeAssetWrite
  const docSyncService = opts?.docSync ?? createDocSyncService(opts?.docSyncOptions)

  // Raw-byte parser for image uploads (POST /doc-assets only).
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, parsed) => parsed(null, body))

  // Non-git AX doc overlay: dashboard edits survive `git reset --hard` and
  // read-only mounts. Reads prefer the overlay; writes record it.
  // 저장소가 준비되지 않으면 읽기도 쓰기도 절대 조용히 넘어가지 않는다(fail closed).
  let overlayStore: DocOverlayStore | null = null
  let overlayInitError: string | null = null
  const tenantOverlayStores = new Map<string, DocOverlayStore>()
  try {
    overlayStore = new DocOverlayStore(overlayDbPath(root))
  } catch (error) {
    overlayInitError = String((error as any)?.message ?? error)
    app.log.warn({ error: overlayInitError }, "Doc overlay store unavailable; doc writes fail closed")
    overlayStore = null
  }
  app.addHook("onClose", async () => {
    try {
      overlayStore?.close()
    } catch {}
    for (const store of tenantOverlayStores.values()) {
      try { store.close() } catch {}
    }
    tenantOverlayStores.clear()
  })

  // Keep outbox recovery inside the configured ledger/spool roots. This service
  // runs with ProtectHome=yes and must never traverse role home directories.
  const startLedgerSweeper = async (effectiveRoot: string) => {
    const location = await resolveWorkLedgerLocation(effectiveRoot, process.env)
    if (!location.configured || !location.available || !location.dir) return
    const resolvedLedgerDir = path.resolve(location.dir)
    const spoolDir = resolveWorkWakeSpoolDir(resolvedLedgerDir, process.env)
    const sweeper = new WorkWakeOutboxSweeper(resolvedLedgerDir, spoolDir)
    sweeper.start()
    portalSweepers.push(sweeper)
  }
  const portalSweepers: WorkWakeOutboxSweeper[] = []
  app.addHook("onClose", async () => { for (const sweeper of portalSweepers) sweeper.stop() })
  const ledgerSweeperRoots = new Set<string>()
  const ensureLedgerSweeper = async (effectiveRoot: string) => {
    const location = await resolveWorkLedgerLocation(effectiveRoot, process.env)
    if (!location.dir) return
    const key = path.resolve(location.dir)
    if (ledgerSweeperRoots.has(key)) return
    ledgerSweeperRoots.add(key)
    await startLedgerSweeper(effectiveRoot)
  }
  app.addHook("onReady", async () => {
    try { await ensureLedgerSweeper(root) }
      catch (error) { app.log.warn({ error: String(error) }, "Work wake sweeper unavailable") }
  })

  const verifyP0ReceiptIfNeeded = async (
    effectiveRoot: string,
    routeOptions: PortalOptions,
    role: string,
    cardId: string,
    receipt: any,
    input: PatchLedgerItemInput,
  ) => {
    const signalsP0 = receipt?.scope_mode === "p0" || receipt?.approval_channel_id != null || receipt?.approval_message_id != null || (input as any).completion_scope === "p0" || (input as any).card?.completion_scope === "p0"
    if (!signalsP0) return
    try {
      const ledgerLocation = await resolveWorkLedgerLocation(effectiveRoot, process.env)
      if (!ledgerLocation.dir) throw new Error(APPROVAL_STALE_OR_INVALIDATED)
      const ledgerPath = path.join(ledgerLocation.dir, `${role}.json`)
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"))
      const card = ledger.items?.find((entry: any) => entry?.id === cardId)
      const needsLiveP0 = receipt?.scope_mode === "p0" || receipt?.approval_channel_id != null || receipt?.approval_message_id != null || card?.completion_scope === "p0" || (input as any).completion_scope === "p0"
      if (!needsLiveP0) return
      if (!card || !receipt || typeof receipt.approval_message_id !== "string") throw new Error(APPROVAL_STALE_OR_INVALIDATED)
      const dbPath = routeOptions.messengerDbPath ?? path.join(effectiveRoot, "data-company/messenger/messenger.db")
      const store = new MessengerStore(dbPath)
      try {
        const read = (id: string) => {
          const msg = store.message(id, { id: "portal-approval-verifier", kind: "human" })
          if (!msg) return null
          const raw = store.db.prepare("SELECT reply_to_id, reply_parent_body_sha256, reply_parent_edit_version FROM messages WHERE id=?").get(id) as any
          return { ...msg, reply_to_id: raw?.reply_to_id ?? null, reply_parent_body_sha256: raw?.reply_parent_body_sha256 ?? null, reply_parent_edit_version: raw?.reply_parent_edit_version ?? null, approval: msg.approval ? { ...msg.approval } : null }
        }
        const approval = read(receipt.approval_message_id)
        if (approval?.channel_id !== receipt.approval_channel_id) throw new Error(APPROVAL_STALE_OR_INVALIDATED)
        const ref = approval?.approval?.decision_method === "reply_allowlist" && approval.approval.decision_message_id
          ? { replyMessageId: String(approval.approval.decision_message_id), parentMessageId: String(receipt.approval_message_id) }
          : { formMessageId: String(receipt.approval_message_id) }
        verifyLiveP0Approval(read, ref as any, role, { role, id: cardId }, ledger.items.map((item: any) => ({ role, id: String(item.id), origin_msg_id: item?.from?.msg_id ?? null })), { env: process.env, close: { receiptBodySha256: receipt.approval_body_sha256 } })
      } finally { store.close() }
    } catch (error: any) {
      const err = Object.assign(new Error(APPROVAL_STALE_OR_INVALIDATED), { statusCode: 409, code: APPROVAL_STALE_OR_INVALIDATED })
      throw err
    }
  }

  app.addHook("onRequest", async (req, reply) => {
    const routeUrl = req.routeOptions?.url ?? ""
    const allowQueryFallback = routeUrl === "/asset" || routeUrl.endsWith("/asset")
    try {
      const ctx = resolveTeamContext(req, {
        adkRoot: root,
        dbPath: opts?.messengerDbPath,
        allowQueryFallback,
      })
      ;(req as any).portalTeamCtx = ctx
    } catch (err: any) {
      if (err instanceof TeamContextError) {
        return reply.code(err.statusCode).send({ error: err.message })
      }
      throw err
    }
  })

  const teamCtxOf = (req: FastifyRequest): ResolvedTeamContext | null => (req as any).portalTeamCtx ?? null
  const teamSlugOf = (req: FastifyRequest): string | null => teamCtxOf(req)?.teamSlug ?? null
  const effectiveRootOf = (req: FastifyRequest): string => teamCtxOf(req)?.tenantRoot ?? root
  const publishLockDirFor = (req: FastifyRequest): string | undefined => {
    const tSlug = teamSlugOf(req)
    const rawStateDir = process.env.PUBLISH_STATE_DIR?.trim()
    if (!tSlug || !rawStateDir) return undefined
    try {
      return resolveTenantOverridePath(rawStateDir, tSlug, { isDir: true, mode: 0o700 })
    } catch {
      return undefined
    }
  }
  const overlayStoreFor = (req: FastifyRequest): DocOverlayStore | null => {
    const ctx = teamCtxOf(req)
    if (!ctx) return overlayStore
    let store = tenantOverlayStores.get(ctx.teamSlug)
    if (!store) {
      try {
        store = new DocOverlayStore(overlayDbPath(ctx.tenantRoot, process.env, ctx.teamSlug))
        tenantOverlayStores.set(ctx.teamSlug, store)
      } catch {
        return null
      }
    }
    return store
  }

  // 문서 저장 이력: PUT /doc 성공 뒤 JSONL로 남긴다. 기록 실패는 저장을
  // 실패로 만들지 않는다 (저장 자체는 완료된 상태).
  const recordDocEditHistory = (
    req: FastifyRequest,
    sourceId: string,
    normPath: string,
    previousHash: string,
    newHash: string,
    origin?: unknown,
  ) => {
    try {
      appendDocEditHistory(effectiveRootOf(req), {
        timestamp: new Date().toISOString(),
        source: sourceId,
        path: normPath,
        previousHash,
        newHash,
        origin: origin === "ai-note-processing" ? "AI 메모 처리" : "대시보드",
      })
    } catch (error) {
      req.log.warn({ err: error, source: sourceId, path: normPath }, "문서 저장 이력 기록 실패; 문서 저장은 완료됨")
    }
  }

  const dashboardActor = (req: FastifyRequest): string => {
    const headerName = (process.env.NAIA_NOTE_USER_HEADER || "x-ax-user").toLowerCase()
    const raw = req.headers[headerName]
    if (typeof raw === "string" && raw && !raw.includes(",")) {
      try {
        const name = decodeURIComponent(raw).trim()
        if (name && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name)) return name
      } catch {}
    }
    return "dashboard"
  }

  // 메신저 승인 게이트와 같은 사람 신원 확인. 대시보드는 로그인 게이트를
  // 통과한 요청에만 이 표시와 계정 키를 붙여 넘긴다. 표시 이름·합성 값은
  // 신원 근거가 아니라서 여기서 읽지 않는다.
  const verifiedMessengerAccount = (req: FastifyRequest): string | null => {
    const mark = req.headers["x-naia-gate-verified"]
    if (mark !== "1") return null
    const raw = req.headers["x-ax-account-key"]
    const account = Array.isArray(raw) ? raw[0] : raw
    if (typeof account !== "string" || !VERIFIED_ACCOUNT_KEY_RE.test(account)) return null
    return account
  }

  // Calendar subscriptions are bearer-token reads. Token creation and revocation
  // require the same trusted session and gate-verified human identity as decisions.
  app.post("/schedule/personal/ics-token", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store")
    if (!checkWriteSecurity(req, reply, false)) return
    if (isPublicProxyRequest(req)) return reply.code(403).send({ error: "Forbidden" })
    const user = verifiedMessengerAccount(req)
    if (!user) return reply.code(401).send({ error: "Human identity required" })
    try {
      const issued = issuePersonalScheduleIcsToken(personalScheduleDir, user)
      return reply.code(200).send({ ok: true, user, ...issued, feedPath: `/api/portal/schedule/personal/ics?token=${issued.token}` })
    } catch {
      return reply.code(500).send({ error: "Unable to issue calendar token" })
    }
  })

  app.delete("/schedule/personal/ics-token", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store")
    if (!checkWriteSecurity(req, reply, false)) return
    if (isPublicProxyRequest(req)) return reply.code(403).send({ error: "Forbidden" })
    const user = verifiedMessengerAccount(req)
    if (!user) return reply.code(401).send({ error: "Human identity required" })
    try {
      const result = revokePersonalScheduleIcsToken(personalScheduleDir, user)
      return reply.code(200).send({ ok: true, user, revoked: result.revoked })
    } catch {
      return reply.code(500).send({ error: "Unable to revoke calendar token" })
    }
  })

  app.get("/schedule/personal/ics", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store")
    reply.header("X-Content-Type-Options", "nosniff")
    const rawToken = (req.query as { token?: unknown } | undefined)?.token
    if (typeof rawToken !== "string") return reply.code(401).send({ error: "Invalid or expired calendar token" })
    const user = resolvePersonalScheduleIcsToken(personalScheduleDir, rawToken)
    if (!user) return reply.code(401).send({ error: "Invalid or expired calendar token" })
    try {
      const doc = readPersonalSchedule(user, personalScheduleDir)
      const body = serializePersonalScheduleIcs(doc, { calendarName: `Personal Schedule (${user})` })
      return reply.code(200).header("Content-Type", "text/calendar; charset=utf-8").header("Content-Disposition", 'inline; filename="personal-schedule.ics"').send(body)
    } catch {
      return reply.code(500).send({ error: "Unable to read personal schedule" })
    }
  })

  // Agent-delegated personal schedule access (`alpha -> luke` by default).
  // Strictly allowlisted via `personalScheduleDelegates` / NAIA_PERSONAL_SCHEDULE_DELEGATES.
  const delegationAuditFile = () => opts?.personalScheduleAuditFile ?? path.join(personalScheduleDir, "_delegation-audit.jsonl")

  const authenticateDelegatedAgent = (req: FastifyRequest, reply: FastifyReply): string | null => {
    try {
      const role = verifiedAgentRoleFromRequest(req, opts?.messengerTokensFile)
      if (!role) {
        reply.code(401).send({ error: "Agent authentication required" })
        return null
      }
      return role
    } catch (error) {
      if (error instanceof PortalRbacError) {
        const status = error.statusCode === 503 ? 503 : 401
        reply.code(status).send({ error: status === 503 ? "Agent authentication unavailable" : "Agent authentication required" })
        return null
      }
      throw error
    }
  }

  const resolveDelegatedScheduleOwner = (
    req: FastifyRequest,
    reply: FastifyReply,
    agentRole: string,
  ): string | null => {
    const query = (req.query ?? {}) as Record<string, unknown>
    const body = (req.body ?? {}) as Record<string, unknown>
    const rawUser = query.user ?? (typeof body === "object" && body !== null ? body.user : undefined)
    const resolved = resolveDelegatedOwner(agentRole, rawUser, parsePersonalScheduleDelegates(process.env.NAIA_PERSONAL_SCHEDULE_DELEGATES, opts?.personalScheduleDelegates))
    if (resolved.ok) return resolved.owner
    if (resolved.status === 403) {
      appendPersonalScheduleAudit(delegationAuditFile(), {
        actorAgent: agentRole,
        targetUser: typeof rawUser === "string" ? rawUser : "unknown",
        method: req.method,
        status: 403,
        outcome: "denied",
        error: resolved.error,
      })
    }
    reply.code(resolved.status).send({ error: resolved.error })
    return null
  }

  // GET /api/portal/schedule/personal
  app.get("/schedule/personal", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store")
    reply.header("X-Content-Type-Options", "nosniff")
    const agentRole = authenticateDelegatedAgent(req, reply)
    if (!agentRole) return
    if (isPublicProxyRequest(req)) return reply.code(403).send({ error: "Forbidden" })
    const owner = resolveDelegatedScheduleOwner(req, reply, agentRole)
    if (!owner) return
    try {
      const doc = readVersionedPersonalSchedule(owner, personalScheduleDir)
      return reply.code(200).header("ETag", doc.revision).send({ ...doc, delegatedBy: owner, actorAgent: agentRole })
    } catch (error) {
      if (error instanceof PersonalScheduleConflictError) return reply.code(409).send({ error: "personal-schedule-conflict" })
      return reply.code(500).send({ error: "personal-schedule-read-failed" })
    }
  })

  const handleDelegatedScheduleWrite = async (req: FastifyRequest, reply: FastifyReply, method: string) => {
    reply.header("Cache-Control", "private, no-store")
    reply.header("X-Content-Type-Options", "nosniff")
    const agentRole = authenticateDelegatedAgent(req, reply)
    if (!agentRole) return
    if (isPublicProxyRequest(req)) return reply.code(403).send({ error: "Forbidden" })
    const expectedRevision = req.headers["if-match"]
    if (typeof expectedRevision !== "string" || !/^"[a-f0-9]{64}"$/.test(expectedRevision)) {
      return reply.code(428).send({ error: "personal-schedule-revision-required" })
    }
    const owner = resolveDelegatedScheduleOwner(req, reply, agentRole)
    if (!owner) return
    const auditFile = delegationAuditFile()
    const auditError = (itemId: string | undefined, status: number, error: string) => {
      appendPersonalScheduleAudit(auditFile, {
        actorAgent: agentRole, targetUser: owner, method, itemId, beforeRevision: expectedRevision, status, outcome: "error", error,
      })
    }
    const rawBody: unknown = req.body ?? {}
    if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
      auditError(undefined, 400, "invalid-request")
      return reply.code(400).send({ error: "invalid-request" })
    }
    const body = rawBody as Record<string, unknown>
    let releaseLock: (() => void) | undefined
    try {
      const safeDir = ensurePersonalScheduleDir(personalScheduleDir)
      const file = getPersonalScheduleFilePath(owner, safeDir)
      releaseLock = await acquirePersonalScheduleLock(file)
      const original = snapshotPersonalSchedule(file)
      if (personalScheduleRevision(owner, original) !== expectedRevision) throw new PersonalScheduleConflictError()
      let doc: ReturnType<typeof readPersonalSchedule>
      try {
        doc = readPersonalSchedule(owner, safeDir)
      } catch (error) {
        assertPersonalScheduleUnchanged(file, original)
        throw error
      }
      assertPersonalScheduleUnchanged(file, original)
      if (doc.warnings?.length) {
        auditError(undefined, 409, "personal-schedule-has-warnings")
        return reply.code(409).send({ error: "personal-schedule-has-warnings" })
      }
      const items = [...doc.items]
      let id: string | undefined
      if (method === "POST") {
        id = `ps-${crypto.randomBytes(12).toString("hex")}`
      } else {
        const query = (req.query ?? {}) as Record<string, unknown>
        const supplied = body.id ?? query.id
        if (!isValidPersonalScheduleItemId(supplied)) {
          auditError(undefined, 400, "invalid-id")
          return reply.code(400).send({ error: "invalid-id" })
        }
        id = (supplied as string).trim()
      }
      const index = method === "POST" ? -1 : items.findIndex((item) => item.id === id)
      if (method !== "POST" && index < 0) {
        auditError(id, 404, "schedule-item-not-found")
        return reply.code(404).send({ error: "schedule-item-not-found" })
      }
      if (method === "DELETE") {
        items.splice(index, 1)
      } else {
        const existing = index >= 0 ? items[index] : undefined
        const input = method === "PATCH"
          ? { ...existing, ...body, id }
          : {
              ...body,
              ...(method === "PUT" && !Object.hasOwn(body, "beforeMinutes") && existing?.beforeMinutes !== undefined
                ? { beforeMinutes: existing.beforeMinutes }
                : {}),
              ...(method === "PUT" && !Object.hasOwn(body, "alarm") && existing?.alarm !== undefined
                ? { alarm: existing.alarm }
                : {}),
              id,
            }
        const checked = validateAndNormalizeItem(input as never, Math.max(index, 0))
        if (!checked.ok) {
          auditError(id, 400, (checked as { error: string }).error)
          return reply.code(400).send({ error: (checked as { error: string }).error })
        }
        if (method === "POST") items.push({ ...checked.item, id: id! })
        else items[index] = { ...checked.item, id: id! }
      }
      writePersonalScheduleAtomic(file, serializePersonalScheduleYaml(owner, items), original)
      const after = readVersionedPersonalSchedule(owner, safeDir)
      appendPersonalScheduleAudit(auditFile, {
        actorAgent: agentRole, targetUser: owner, method, itemId: id, beforeRevision: expectedRevision,
        afterRevision: after.revision, status: method === "POST" ? 201 : 200, outcome: "ok",
      })
      return reply.code(method === "POST" ? 201 : 200).header("ETag", after.revision).send({ ...after, delegatedBy: owner, actorAgent: agentRole })
    } catch (error) {
      if (error instanceof PersonalScheduleBusyError) {
        auditError(undefined, 409, "personal-schedule-busy")
        return reply.code(409).send({ error: "personal-schedule-busy" })
      }
      if (error instanceof PersonalScheduleConflictError) {
        auditError(undefined, 409, "personal-schedule-conflict")
        return reply.code(409).send({ error: "personal-schedule-conflict" })
      }
      auditError(undefined, 500, "personal-schedule-write-failed")
      return reply.code(500).send({ error: "personal-schedule-write-failed" })
    } finally {
      releaseLock?.()
    }
  }

  app.post("/schedule/personal", async (req, reply) => { await handleDelegatedScheduleWrite(req, reply, "POST") })
  app.put("/schedule/personal", async (req, reply) => { await handleDelegatedScheduleWrite(req, reply, "PUT") })
  app.patch("/schedule/personal", async (req, reply) => { await handleDelegatedScheduleWrite(req, reply, "PATCH") })
  app.delete("/schedule/personal", async (req, reply) => { await handleDelegatedScheduleWrite(req, reply, "DELETE") })

  function resolvePortalUnits(req?: FastifyRequest, _configUnits?: CompanyUnitConfig[] | undefined): CompanyUnitConfig[] | undefined {
    const effRoot = req ? effectiveRootOf(req) : root
    const tSlug = req ? teamSlugOf(req) : null
    return mergePortalUnits(loadCompanyUnitsFromRoot(effRoot), opts?.messengerDbPath, tSlug)
  }

  function resolveEffectiveUnitsContextForRequest(
    req: FastifyRequest,
    units: CompanyUnitConfig[] | undefined,
  ): PortalRbacContext | null {
    return resolveEffectiveUnitsContext(req, units, {
      dbPath: opts?.messengerDbPath,
      tokensFile: opts?.messengerTokensFile,
      teamSlug: teamSlugOf(req),
    })
  }

  function resolveEffectiveUnitsForRequest(
    req: FastifyRequest,
    units: CompanyUnitConfig[] | undefined,
  ): Set<string> | null {
    return resolveEffectiveUnitsContextForRequest(req, units)?.effectiveUnitIds ?? null
  }

  function assertDocPathAllowedForRequest(
    req: FastifyRequest,
    reply: FastifyReply,
    sourceId: string,
    normPath: string,
    notFoundBody: Record<string, unknown> = { error: "Not found" },
  ): boolean {
    const units = resolvePortalUnits(req)
    const rbacCtx = resolveEffectiveUnitsContextForRequest(req, units)
    if (rbacCtx && units && isDocPathRestrictedForCaller(sourceId, normPath, units, rbacCtx.effectiveUnitIds)) {
      appendDocsRbacAuditLog(effectiveRootOf(req), {
        action: "restricted_doc_denied",
        caller: rbacCtx.caller,
        source: sourceId,
        path: normPath,
        callerGroups: rbacCtx.callerGroups,
        agentGroups: rbacCtx.agentGroups,
      })
      reply.code(404).send(notFoundBody)
      return false
    }
    return true
  }

  function assertResolvedAbsPathAllowed(
    req: FastifyRequest,
    reply: FastifyReply,
    source: ResolvedSource,
    sourceId: string,
    absPath: string,
    notFoundBody: Record<string, unknown> = { error: "Not found" },
    fdToClose?: number,
  ): boolean {
    let realRelPath: string
    try {
      const realBase = fs.realpathSync.native(source.baseDir)
      realRelPath = path.relative(realBase, absPath).split(path.sep).join("/")
    } catch {
      if (fdToClose !== undefined) {
        try { fs.closeSync(fdToClose) } catch {}
      }
      reply.code(404).send(notFoundBody)
      return false
    }
    const ok = assertDocPathAllowedForRequest(req, reply, sourceId, realRelPath, notFoundBody)
    if (!ok && fdToClose !== undefined) {
      try { fs.closeSync(fdToClose) } catch {}
    }
    return ok
  }

  function filterRestrictedTree(
    sourceId: string,
    nodes: PortalTreeNode[],
    units: CompanyUnitConfig[],
    effectiveUnitIds: ReadonlySet<string>,
  ): PortalTreeNode[] {
    const out: PortalTreeNode[] = []
    for (const node of nodes) {
      if (node.type === "file") {
        if (!isDocPathRestrictedForCaller(sourceId, node.path, units, effectiveUnitIds)) {
          out.push(node)
        }
      } else {
        const children = filterRestrictedTree(sourceId, node.children ?? [], units, effectiveUnitIds)
        if (children.length > 0) {
          out.push({ ...node, children })
        }
      }
    }
    return out
  }

  // GET /api/portal
  app.get("/", async (req, reply) => {
    // The dashboard hides its messages tab when NAIA_MESSENGER_ENABLED turns the messenger routes off or they failed to start.
    const messenger = { enabled: opts?.messengerStatus?.enabled ?? messengerEnabled() }
    const effRoot = effectiveRootOf(req)
    const { sources, board, units: configUnits } = getSourcesAndBoard(effRoot, getFolderCtx())
    const units = resolvePortalUnits(req, configUnits)
    const isTrusted = (req as any).trust?.trusted === true
    const effectiveUnitIds = resolveEffectiveUnitsForRequest(req, units)
    const baseSources = isTrusted
      ? sources
      : sources
          .filter((s) => !isDataSourceId(s.id))
          .map((s) => ({
            ...s,
            tree: filterUntrustedTree(s.tree),
          }))
    const resultSources =
      effectiveUnitIds && units
        ? baseSources.map((s) => ({
            ...s,
            tree: filterRestrictedTree(s.id, s.tree, units, effectiveUnitIds),
          }))
        : baseSources
    const visibleUnits =
      effectiveUnitIds && units ? units.filter((u) => effectiveUnitIds.has(u.id)) : units
    const brandLogo = resolvePortalBrandLogo(process.env)
    return reply.send({
      sources: resultSources,
      board,
      messenger,
      ...(brandLogo ? { brandLogo } : {}),
      ...(visibleUnits && visibleUnits.length > 0 ? { units: visibleUnits } : {}),
    })
  })

  // GET /api/portal/brand-logo/:variant (light | dark)
  app.get("/brand-logo/:variant", async (req, reply) => {
    const { variant } = req.params as { variant?: string }
    if (!isBrandLogoVariant(variant)) {
      return reply.code(400).send({ error: "Invalid brand logo variant" })
    }
    const resolved = resolveBrandLogoFile(variant, process.env)
    if (!resolved) {
      return reply.code(404).send({ error: "Not found" })
    }
    let bytes: Buffer
    try {
      bytes = readRegularFile(resolved.filePath, MAX_BRAND_LOGO_BYTES)
    } catch {
      return reply.code(404).send({ error: "Not found" })
    }
    reply.header("X-Content-Type-Options", "nosniff")
    reply.header("Cache-Control", "public, max-age=300")
    if (resolved.isSvg) {
      reply.header("Content-Security-Policy", BRAND_LOGO_SVG_CSP)
    }
    return reply.type(resolved.contentType).send(bytes)
  })

  // GET /api/portal/workspace
  app.get("/workspace", async (req, reply) => {
    let resolved = path.resolve(effectiveRootOf(req))
    try {
      resolved = fs.realpathSync.native(resolved)
    } catch {
      // 실제 경로를 못 얻으면 받은 경로를 그대로 알린다.
    }
    return reply.send({ root: resolved })
  })

  // GET /api/portal/schedule/company?from=YYYY-MM-DD&to=YYYY-MM-DD
  app.get("/schedule/company", async (req, reply) => {
    const secFetchSite = req.headers["sec-fetch-site"]
    if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const query = req.query as Record<string, unknown>
    const rawFrom = typeof query.from === "string" && query.from.trim() ? query.from.trim() : undefined
    const rawTo = typeof query.to === "string" && query.to.trim() ? query.to.trim() : undefined

    const range = clampDateRange(rawFrom, rawTo)
    if (!range.ok) {
      return reply.code(400).send({ error: range.error })
    }

    const includeCanceled = query.includeCanceled === "1" || query.includeCanceled === "true"
    const allowedRegularStates = parseStatesQueryParam(query.states)

    const result = readCompanySchedules({
      adkRoot: effectiveRootOf(req),
      from: range.from,
      to: range.to,
      includeCanceled,
      allowedRegularStates,
    })

    return reply.send(result)
  })

  function buildScheduleFeedback(
    scheduleId: string,
    action: "comment" | "edit" | "delete",
    input: { body: string; scheduleTitle?: unknown; targetRole?: unknown; sourceDocPath?: unknown },
  ): ScheduleComment {
    const now = new Date().toISOString()
    const scheduleTitle =
      typeof input.scheduleTitle === "string" ? input.scheduleTitle.slice(0, 500) : ""
    const sourceDocPath =
      typeof input.sourceDocPath === "string" && input.sourceDocPath.trim()
        ? input.sourceDocPath.trim().slice(0, 500)
        : null
    return {
      schemaVersion: 1,
      id: generateScheduleCommentId(),
      scheduleId,
      scheduleTitle,
      targetRole: inferTargetRole({ role: input.targetRole, sourceDocPath }),
      sourceDocPath,
      author: "portal",
      action,
      body: input.body,
      createdAt: now,
    }
  }

  // GET /api/portal/schedule/company/:id/comments — 해당 회사 일정 댓글 목록
  app.get("/schedule/company/:id/comments", async (req, reply) => {
    if (!isNewViewAllowed(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const { id } = req.params as { id: string }
    if (!isValidScheduleItemId(id)) {
      return reply.code(400).send({ error: "Invalid schedule id" })
    }
    const comments = listScheduleComments(effectiveRootOf(req), id, process.env)
    return reply.send({ comments })
  })

  // POST /api/portal/schedule/company/:id/comments — 댓글 작성 + 담당 AI 피드백 레코드
  app.post("/schedule/company/:id/comments", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }
    const { id } = req.params as { id: string }
    if (!isValidScheduleItemId(id)) {
      return reply.code(400).send({ error: "Invalid schedule id" })
    }
    const body = req.body as
      | { body?: unknown; scheduleTitle?: unknown; targetRole?: unknown; sourceDocPath?: unknown }
      | undefined
    const lengthCheck = validateScheduleCommentBody(body?.body)
    if (!lengthCheck.valid) {
      return reply.code(400).send({ error: lengthCheck.error })
    }
    const comment = buildScheduleFeedback(id, "comment", {
      body: body!.body as string,
      scheduleTitle: body?.scheduleTitle,
      targetRole: body?.targetRole,
      sourceDocPath: body?.sourceDocPath,
    })
    const effRoot = effectiveRootOf(req)
    const filePath = getScheduleCommentFilePath(effRoot, comment.id, process.env)
    try {
      await withFileLock(filePath, () => {
        saveScheduleComment(effRoot, comment, process.env)
      })
      return reply.code(201).send({ ok: true, comment })
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        return reply.code(409).send({ error: "changed" })
      }
      throw err
    }
  })

  // DELETE /api/portal/schedule/company/:id/comments/:commentId — 댓글 삭제
  app.delete("/schedule/company/:id/comments/:commentId", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, false)) {
      return
    }
    const { id, commentId } = req.params as { id: string; commentId: string }
    if (!isValidScheduleItemId(id) || !isValidScheduleCommentId(commentId)) {
      return reply.code(400).send({ error: "Invalid id" })
    }
    const effRoot = effectiveRootOf(req)
    const filePath = getScheduleCommentFilePath(effRoot, commentId, process.env)
    try {
      const deleted = await withFileLock(filePath, () => {
        const existing = readScheduleComment(effRoot, commentId, process.env)
        if (!existing || existing.scheduleId !== id) return false
        const actor = verifiedMessengerAccount(req) ?? dashboardActor(req)
        deleteScheduleComment(effRoot, commentId, process.env, actor)
        return true
      })
      if (!deleted) {
        return reply.code(404).send({ error: "Comment not found" })
      }
      return reply.send({ ok: true })
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        return reply.code(409).send({ error: "changed" })
      }
      throw err
    }
  })

  // PATCH /api/portal/schedule/company/:id — 회사 일정 직접 수정(오버레이) + edit 피드백 레코드
  app.patch("/schedule/company/:id", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }
    const { id } = req.params as { id: string }
    if (!isValidScheduleItemId(id)) {
      return reply.code(400).send({ error: "Invalid schedule id" })
    }
    const effRoot = effectiveRootOf(req)
    const existing = findCompanyScheduleItemById({ adkRoot: effRoot, id, env: process.env })
    if (!existing) {
      return reply.code(404).send({ error: "Schedule not found" })
    }
    const check = validateScheduleOverridePatch(req.body, existing)
    if (!check.valid) {
      return reply.code(400).send({ error: check.error })
    }
    const now = new Date().toISOString()
    const filePath = getScheduleOverridesFilePath(effRoot, process.env)
    let previousOverride: ReturnType<typeof readScheduleOverrides>["overrides"][string] | undefined
    try {
      const override = await withFileLock(filePath, () => {
        const data = readScheduleOverrides(effRoot, process.env)
        previousOverride = data.overrides[id]
        const prev = previousOverride ?? {
          updatedAt: now,
          updatedBy: "portal",
        }
        data.overrides[id] = {
          ...prev,
          ...check.patch,
          deleted: false,
          updatedAt: now,
          updatedBy: "portal",
        }
        saveScheduleOverrides(effRoot, data, process.env)
        return data.overrides[id]
      })

      const feedbackBody = req.body as
        | { scheduleTitle?: unknown; targetRole?: unknown; sourceDocPath?: unknown }
        | undefined
      const changedKeys = Object.keys(check.patch).join(", ")
      const feedback = buildScheduleFeedback(id, "edit", {
        body: `일정 직접 수정: ${changedKeys}`,
        scheduleTitle: feedbackBody?.scheduleTitle,
        targetRole: feedbackBody?.targetRole,
        sourceDocPath: feedbackBody?.sourceDocPath,
      })
      const feedbackPath = getScheduleCommentFilePath(effRoot, feedback.id, process.env)
      try {
        await withFileLock(feedbackPath, () => {
          saveScheduleComment(effRoot, feedback, process.env)
        })
      } catch (err) {
        await withFileLock(filePath, () => {
          const data = readScheduleOverrides(effRoot, process.env)
          if (previousOverride) data.overrides[id] = previousOverride
          else delete data.overrides[id]
          saveScheduleOverrides(effRoot, data, process.env)
        })
        throw err
      }

      return reply.send({ ok: true, id, override })
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        return reply.code(409).send({ error: "changed" })
      }
      throw err
    }
  })

  // DELETE /api/portal/schedule/company/:id — 회사 일정 직접 삭제(오버레이) + delete 피드백 레코드
  app.delete("/schedule/company/:id", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, false)) {
      return
    }
    const { id } = req.params as { id: string }
    if (!isValidScheduleItemId(id)) {
      return reply.code(400).send({ error: "Invalid schedule id" })
    }
    const effRoot = effectiveRootOf(req)
    const existing = findCompanyScheduleItemById({ adkRoot: effRoot, id, env: process.env })
    if (!existing) {
      return reply.code(404).send({ error: "Schedule not found" })
    }
    const now = new Date().toISOString()
    const filePath = getScheduleOverridesFilePath(effRoot, process.env)
    let previousOverride: ReturnType<typeof readScheduleOverrides>["overrides"][string] | undefined
    try {
      await withFileLock(filePath, () => {
        const data = readScheduleOverrides(effRoot, process.env)
        previousOverride = data.overrides[id]
        data.overrides[id] = {
          deleted: true,
          updatedAt: now,
          updatedBy: "portal",
        }
        saveScheduleOverrides(effRoot, data, process.env)
      })

      const feedbackBody = req.body as
        | { scheduleTitle?: unknown; targetRole?: unknown; sourceDocPath?: unknown }
        | undefined
      const feedback = buildScheduleFeedback(id, "delete", {
        body: "일정 직접 삭제",
        scheduleTitle: feedbackBody?.scheduleTitle,
        targetRole: feedbackBody?.targetRole,
        sourceDocPath: feedbackBody?.sourceDocPath,
      })
      const feedbackPath = getScheduleCommentFilePath(effRoot, feedback.id, process.env)
      try {
        await withFileLock(feedbackPath, () => {
          saveScheduleComment(effRoot, feedback, process.env)
        })
      } catch (err) {
        await withFileLock(filePath, () => {
          const data = readScheduleOverrides(effRoot, process.env)
          if (previousOverride) data.overrides[id] = previousOverride
          else delete data.overrides[id]
          saveScheduleOverrides(effRoot, data, process.env)
        })
        throw err
      }

      return reply.send({ ok: true, id })
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        return reply.code(409).send({ error: "changed" })
      }
      throw err
    }
  })

  // GET /api/portal/search?q=<검색어>[&archived=1]
  app.get("/search", async (req, reply) => {
    const query = req.query as Record<string, unknown>
    const effRoot = effectiveRootOf(req)
    const { sources, resolvedSources, units: configUnits } = getSourcesAndBoard(effRoot, getFolderCtx(), { skipTitles: true })
    const units = resolvePortalUnits(req, configUnits)
    const isTrusted = (req as any).trust?.trusted === true
    const targetSources = isTrusted ? sources : sources.filter((s) => !isDataSourceId(s.id))
    const effectiveUnitIds = resolveEffectiveUnitsForRequest(req, units)
    const filteredSources =
      effectiveUnitIds && units
        ? targetSources.map((s) => ({
            ...s,
            tree: filterRestrictedTree(s.id, s.tree, units, effectiveUnitIds),
          }))
        : targetSources
    return reply.send(searchDocs(filteredSources, resolvedSources, query.q, includeArchivedParam(query.archived)))
  })

  // GET/HEAD /api/portal/doc?source=<id>&path=<relative path>
  // 판 확인용 HEAD 는 GET 과 같은 검사·머리글 계약을 나눈다 (doc-reload).
  // 실패(400/403/404/503)에는 판 머리글을 붙이지 않고, 성공에는
  // Cache-Control: private, no-store 와 같은 판 머리글을 붙인다. 304 없음.
  async function handlePortalDoc(req: FastifyRequest, reply: FastifyReply, includeBody: boolean) {
    const query = req.query as Record<string, string | undefined>
    const sourceId = query.source
    const rawPath = query.path

    if (!sourceId || !rawPath) {
      return reply.code(404).send({ error: "Missing source or path" })
    }

    const isTrusted = (req as any).trust?.trusted === true
    if (!isSourceAllowedForUntrusted(sourceId, isTrusted)) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const normPath = normalizeRelativePath(rawPath)
    if (!normPath || isHiddenPath(normPath) || !normPath.toLowerCase().endsWith(".md")) {
      return reply.code(404).send({ error: "File not found or not markdown" })
    }

    if (!assertDocPathAllowedForRequest(req, reply, sourceId, normPath, { error: "Document not found" })) {
      return
    }

    // 출처·폴더 경계를 먼저 확인한다. 출처가 사라지거나 허용 폴더가
    // 좁혀지면 낡은 오버레이 행을 절대 내놓지 않는다(403/404).
    const source = resolveSourceBase(effectiveRootOf(req), sourceId, getFolderCtx())
    if (!source) {
      return reply.code(404).send({ error: "Source not found" })
    }
    if (!matchingAllowedDir(source, normPath)) {
      return reply.code(404).send({ error: "Document not found" })
    }

    // Overlay wins over the git checkout baseline, so a periodic
    // `git reset --hard` never loses dashboard edits. 존재 검사는 엄격한
    // null 비교로 한다(빈 문자열 ""도 유효한 오버레이 본문이다).
    // 저장소 초기화에 실패했으면(기본 경로 포함) 조용히 체크아웃으로
    // 넘어가지 않고 503으로 막는다.
    const reqOverlayStore = overlayStoreFor(req)
    if (reqOverlayStore !== null) {
      try {
        const overlayHit = isValidOverlaySource(sourceId) ? reqOverlayStore.get(sourceId, normPath) : null
        if (overlayHit !== null) {
          const overlayHash = crypto.createHash("sha256").update(overlayHit.content, "utf-8").digest("hex")
          const overlayReply = reply
            .header("Cache-Control", "private, no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header("ETag", `"${overlayHash}"`)
            .header("X-Doc-Sha256", overlayHash)
            .header("X-Doc-Source", "overlay")
            .header("X-Overlay-Updated-At", overlayHit.updatedAt)
            .type("text/markdown; charset=utf-8")
          if (!includeBody) return overlayReply.send()
          return overlayReply.send(overlayHit.content)
        }
      } catch {
        return reply.code(503).send({ error: "Overlay unavailable" })
      }
    } else {
      return reply.code(503).send({ error: "Overlay unavailable" })
    }

    const result = resolveSecureFile(source, normPath, { keepFdOpen: true })
    if ("error" in result) {
      return reply.code(404).send({ error: "Document not found" })
    }
    if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, result.absPath, { error: "Document not found" }, result.fd)) {
      return
    }

    // W1b-2: 실경로 확장자가 md일 때만 본문을 주고, 아니면 404(본문 없음)
    const realExt = path.extname(result.absPath).toLowerCase()
    if (realExt !== ".md") {
      if (result.fd !== undefined) {
        try { fs.closeSync(result.fd) } catch {}
      }
      return reply.code(404).send()
    }

    try {
      const buf = Buffer.alloc(result.stat.size)
      fs.readSync(result.fd!, buf, 0, result.stat.size, 0)
      const hash = crypto.createHash("sha256").update(buf).digest("hex")
      const gitReply = reply
        .header("Cache-Control", "private, no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("ETag", `"${hash}"`)
        .header("X-Doc-Sha256", hash)
        .header("X-Doc-Source", "git")
        .type("text/markdown; charset=utf-8")
      if (!includeBody) return gitReply.send()
      return gitReply.send(buf.toString("utf-8"))
    } catch {
      return reply.code(404).send({ error: "Failed to read document" })
    } finally {
      if (result.fd !== undefined) {
        try { fs.closeSync(result.fd) } catch {}
      }
    }
  }

  app.get("/doc", { exposeHeadRoute: false }, (req, reply) => handlePortalDoc(req, reply, true))
  app.head("/doc", (req: FastifyRequest, reply: FastifyReply) => handlePortalDoc(req, reply, false))

  // GET /api/portal/asset?source=<id>&path=<relative path>[&download=1]
  app.get("/asset", async (req, reply) => {
    // FE 8장 9번: Sec-Fetch-Site: cross-site 거절
    const secFetchSite = req.headers["sec-fetch-site"]
    if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const query = req.query as Record<string, string | undefined>
    const sourceId = query.source
    const rawPath = query.path

    if (!sourceId || !rawPath) {
      return reply.code(404).send({ error: "Missing source or path" })
    }

    const isTrusted = (req as any).trust?.trusted === true
    if (!isSourceAllowedForUntrusted(sourceId, isTrusted)) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const normPath = normalizeRelativePath(rawPath)
    if (!normPath || isHiddenPath(normPath)) {
      return reply.code(404).send({ error: "Invalid path" })
    }

    if (!assertDocPathAllowedForRequest(req, reply, sourceId, normPath, { error: "Not found" })) {
      return
    }

    const source = resolveSourceBase(effectiveRootOf(req), sourceId, getFolderCtx())
    if (!source) {
      return reply.code(404).send({ error: "Source not found" })
    }

    const result = resolveSecureFile(source, normPath, { keepFdOpen: true })
    if ("error" in result) {
      return reply.code(404).send({ error: "Asset not found" })
    }
    if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, result.absPath, { error: "Not found" }, result.fd)) {
      return
    }

    const reqKind = getFileKind(normPath)
    const realKind = getFileKind(result.absPath)

    // FE 8장 116행 & W1b-2: 요청 이름과 실경로 이름이 둘 다 doc 또는 image일 때만 믿지 않는 요청에 200이고, 하나라도 아니면 403
    if (!isTrusted) {
      const reqAllowed = reqKind === "doc" || reqKind === "image"
      const realAllowed = realKind === "doc" || realKind === "image"
      if (!reqAllowed || !realAllowed) {
        if (result.fd !== undefined) {
          try { fs.closeSync(result.fd) } catch {}
        }
        return reply.code(403).send({ error: "Forbidden" })
      }
    }

    reply.header("X-Content-Type-Options", "nosniff")
    if (realKind === "pdf") {
      reply.header(
        "Content-Security-Policy",
        "default-src 'none'; object-src 'self'; plugin-types application/pdf",
      )
    } else {
      reply.header("Content-Security-Policy", "sandbox")
    }

    // Content-Type·CSP·attachment·download 파일 이름은 실경로 확장자의 종류만 따른다.
    const contentType = getAssetContentType(result.absPath, realKind)
    reply.type(contentType)

    const isDownload = query.download === "1"
    const isOther = realKind === "other"
    if (isDownload || isOther) {
      const fileName = path.basename(result.absPath)
      const encoded = encodeURIComponent(fileName)
      reply.header("Content-Disposition", `attachment; filename*=UTF-8''${encoded}`)
    }

    const totalSize = result.stat.size
    reply.header("Accept-Ranges", "bytes")

    const rangeHeader = req.headers.range
    if (rangeHeader && typeof rangeHeader === "string") {
      const rangeMatch = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/)
      if (!rangeMatch || totalSize === 0) {
        if (result.fd !== undefined) {
          try { fs.closeSync(result.fd) } catch {}
        }
        return reply.code(416).header("Content-Range", `bytes */${totalSize}`).send()
      }

      let start: number
      let end: number
      const startStr = rangeMatch[1]
      const endStr = rangeMatch[2]

      if (startStr && endStr) {
        start = parseInt(startStr, 10)
        end = parseInt(endStr, 10)
      } else if (startStr) {
        start = parseInt(startStr, 10)
        end = totalSize - 1
      } else if (endStr) {
        const suffix = parseInt(endStr, 10)
        start = Math.max(0, totalSize - suffix)
        end = totalSize - 1
      } else {
        if (result.fd !== undefined) {
          try { fs.closeSync(result.fd) } catch {}
        }
        return reply.code(416).header("Content-Range", `bytes */${totalSize}`).send()
      }

      if (isNaN(start) || isNaN(end) || start > end || start >= totalSize) {
        if (result.fd !== undefined) {
          try { fs.closeSync(result.fd) } catch {}
        }
        return reply.code(416).header("Content-Range", `bytes */${totalSize}`).send()
      }

      if (end >= totalSize) {
        end = totalSize - 1
      }

      const contentLength = end - start + 1
      reply.code(206)
      reply.header("Content-Range", `bytes ${start}-${end}/${totalSize}`)
      reply.header("Content-Length", contentLength)
      return reply.send(fs.createReadStream(result.absPath, { fd: result.fd, start, end, autoClose: true }))
    }

    reply.header("Content-Length", totalSize)
    return reply.send(fs.createReadStream(result.absPath, { fd: result.fd, autoClose: true }))
  })

  // GET /api/portal/text?source=<id>&path=<relative path>
  app.get("/text", async (req, reply) => {
    // FE 8장 9번: Sec-Fetch-Site: cross-site 거절
    const secFetchSite = req.headers["sec-fetch-site"]
    if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const isTrusted = (req as any).trust?.trusted === true
    if (!isTrusted) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const query = req.query as Record<string, string | undefined>
    const sourceId = query.source
    const rawPath = query.path

    if (!sourceId || !rawPath) {
      return reply.code(404).send({ error: "Missing source or path" })
    }

    if (!isSourceAllowedForUntrusted(sourceId, isTrusted)) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const normPath = normalizeRelativePath(rawPath)
    if (!normPath || isHiddenPath(normPath)) {
      return reply.code(404).send({ error: "Invalid path" })
    }

    if (!assertDocPathAllowedForRequest(req, reply, sourceId, normPath, { error: "Not found" })) {
      return
    }

    const source = resolveSourceBase(effectiveRootOf(req), sourceId, getFolderCtx())
    if (!source) {
      return reply.code(404).send({ error: "Source not found" })
    }

    const result = resolveSecureFile(source, normPath, { keepFdOpen: true })
    if ("error" in result) {
      return reply.code(404).send({ error: "File not found" })
    }
    if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, result.absPath, { error: "Not found" }, result.fd)) {
      return
    }

    const reqKind = getFileKind(normPath)
    const realKind = getFileKind(result.absPath)
    if (
      reqKind === "image" ||
      reqKind === "video" ||
      reqKind === "audio" ||
      reqKind === "pdf" ||
      realKind === "image" ||
      realKind === "video" ||
      realKind === "audio" ||
      realKind === "pdf"
    ) {
      if (result.fd !== undefined) {
        try { fs.closeSync(result.fd) } catch {}
      }
      return reply.code(415).send({ error: "Binary file cannot be read as text", kind: realKind })
    }

    try {
      const MAX_TEXT_BYTES = 1024 * 1024
      const truncated = result.stat.size > MAX_TEXT_BYTES
      const bytesToRead = truncated ? MAX_TEXT_BYTES : result.stat.size
      const buffer = Buffer.alloc(bytesToRead)
      fs.readSync(result.fd!, buffer, 0, bytesToRead, 0)
      const content = buffer.toString("utf-8")
      return reply.send({ content, truncated })
    } catch {
      return reply.code(404).send({ error: "File not found" })
    } finally {
      if (result.fd !== undefined) {
        try { fs.closeSync(result.fd) } catch {}
      }
    }
  })

  // GET /api/portal/folder?source=<id>[&path=<relative path>]
  app.get("/folder", async (req, reply) => {
    // FE 8장 9번: Sec-Fetch-Site: cross-site 거절
    const secFetchSite = req.headers["sec-fetch-site"]
    if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
      return reply.code(403).send({ error: "Forbidden" })
    }

    // FE 8장 116행: 새 보기 보호
    const isTrusted = (req as any).trust?.trusted === true
    if (!isTrusted) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const query = req.query as Record<string, string | undefined>
    const sourceId = query.source
    if (!sourceId) {
      return reply.code(404).send({ error: "Missing source" })
    }

    if (!isSourceAllowedForUntrusted(sourceId, isTrusted)) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const effRoot = effectiveRootOf(req)
    const source = resolveSourceBase(effRoot, sourceId, getFolderCtx())
    if (!source) {
      return reply.code(404).send({ error: "Source not found" })
    }

    const rawPath = query.path ?? ""
    const normPath = rawPath === "" ? "" : normalizeRelativePath(rawPath)
    if (normPath === null || (rawPath !== "" && isHiddenPath(normPath))) {
      return reply.code(404).send({ error: "Invalid path" })
    }

    const folderUnits = resolvePortalUnits(req)
    const folderRbacCtx = resolveEffectiveUnitsContextForRequest(req, folderUnits)
    if (
      normPath !== "" &&
      folderRbacCtx &&
      folderUnits &&
      isDocPathRestrictedForCaller(sourceId, normPath, folderUnits, folderRbacCtx.effectiveUnitIds)
    ) {
      appendDocsRbacAuditLog(effRoot, {
        action: "restricted_doc_denied",
        caller: folderRbacCtx.caller,
        source: sourceId,
        path: normPath,
        callerGroups: folderRbacCtx.callerGroups,
        agentGroups: folderRbacCtx.agentGroups,
      })
      return reply.code(404).send({ error: "Folder not found" })
    }

    let allRawEntries: RawFolderEntry[] = []

    if (normPath === "") {
      if (source.allowedPrefixes !== null) {
        for (const prefix of source.allowedPrefixes) {
          const cleanPrefix = prefix.replace(/\\/g, "/").replace(/\/+$/, "")
          if (isHiddenPath(cleanPrefix)) continue
          const absPrefix = path.resolve(source.baseDir, cleanPrefix)
          if (fs.existsSync(absPrefix) && fs.statSync(absPrefix).isDirectory()) {
            const secureCheck = resolveSecureDir(source, cleanPrefix)
            if (!("error" in secureCheck)) {
              allRawEntries.push({
                name: cleanPrefix,
                path: cleanPrefix,
                type: "directory",
                absPath: secureCheck.absPath,
              })
            }
          }
        }
      } else {
        const secureResult = resolveSecureDir(source, "")
        if ("error" in secureResult) {
          return reply.code(404).send({ error: "Folder not found" })
        }
        allRawEntries = collectFolderEntries(source, "", secureResult.absPath)
      }
    } else {
      const secureResult = resolveSecureDir(source, normPath)
      if ("error" in secureResult) {
        return reply.code(404).send({ error: "Folder not found" })
      }
      if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, secureResult.absPath, { error: "Folder not found" })) {
        return
      }
      allRawEntries = collectFolderEntries(source, normPath, secureResult.absPath)
    }

    if (folderRbacCtx && folderUnits) {
      allRawEntries = allRawEntries.filter(
        (entry) => !isDocPathRestrictedForCaller(sourceId, entry.path, folderUnits, folderRbacCtx.effectiveUnitIds),
      )
    }

    allRawEntries.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1
      return a.name.localeCompare(b.name, "ko")
    })

    const total = allRawEntries.length
    const truncated = total > 500
    const sliced = truncated ? allRawEntries.slice(0, 500) : allRawEntries

    const isFolderEntryAllowed =
      folderRbacCtx && folderUnits
        ? (relPath: string) => !isDocPathRestrictedForCaller(sourceId, relPath, folderUnits, folderRbacCtx.effectiveUnitIds)
        : undefined
    const entries: FolderEntry[] = []
    for (const item of sliced) {
      if (item.type === "directory") {
        const cover = item.absPath ? findFolderCover(source, item.path, item.absPath, isFolderEntryAllowed) : undefined
        entries.push({
          name: item.name,
          path: item.path,
          type: "directory",
          ...(cover ? { cover } : {}),
        })
      } else {
        entries.push({
          name: item.name,
          path: item.path,
          type: "file",
          kind: item.kind,
          size: item.size,
          ...(item.title ? { title: item.title } : {}),
        })
      }
    }

    return reply.send({ entries, total, truncated })
  })

  // 보안 가드 헬퍼 (FE 8장)
  function isNewViewAllowed(req: FastifyRequest): boolean {
    const secFetchSite = req.headers["sec-fetch-site"]
    if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
      return false
    }
    return (req as any).trust?.trusted === true
  }

  function checkWriteSecurity(
    req: FastifyRequest,
    reply: FastifyReply,
    hasBody = true,
    forbiddenBody: { error: string; message?: string } = { error: "Forbidden" },
  ): boolean {
    const isTrusted = (req as any).trust?.trusted === true
    const originOk = (req as any).trust?.originOk === true
    if (!isTrusted || !originOk) {
      reply.code(403).send(forbiddenBody)
      return false
    }

    if (hasBody) {
      const contentType = req.headers["content-type"]
      if (!contentType || !contentType.toLowerCase().includes("application/json")) {
        reply.code(415).send({ error: "Unsupported Media Type: application/json required" })
        return false
      }
    }

    return true
  }

  // PUT /api/portal/doc (FE 5장)
  app.put(
    "/doc",
    {
      bodyLimit: 3 * 1024 * 1024,
    },
    async (req, reply) => {
      if (!checkWriteSecurity(req, reply, true)) {
        return
      }

      const query = req.query as Record<string, string | undefined>
      const sourceId = query.source
      const rawPath = query.path

      if (!sourceId || !rawPath) {
        return reply.code(404).send({ error: "Missing source or path" })
      }

      const body = req.body as { content?: unknown; baseHash?: unknown; origin?: unknown } | undefined
      if (!body || typeof body.content !== "string" || typeof body.baseHash !== "string") {
        return reply.code(400).send({ error: "Invalid body: content and baseHash are required" })
      }

      const bodyContent = body.content
      const bodyBaseHash = body.baseHash

      const contentBytes = Buffer.byteLength(bodyContent, "utf-8")
      const MAX_DOC_BYTES = 2 * 1024 * 1024
      if (contentBytes > MAX_DOC_BYTES) {
        return reply.code(400).send({ error: "Content exceeds 2MB limit" })
      }

      const source = resolveSourceBase(effectiveRootOf(req), sourceId, getFolderCtx())
      if (!source) {
        return reply.code(404).send({ error: "Source not found" })
      }

      if (source.readOnly) {
        return reply.code(403).send({ error: "Source is read-only" })
      }

      const normPath = normalizeRelativePath(rawPath)
      if (!normPath || isHiddenPath(normPath) || !normPath.toLowerCase().endsWith(".md")) {
        return reply.code(404).send({ error: "File not found or not markdown" })
      }

      if (!assertDocPathAllowedForRequest(req, reply, sourceId, normPath, { error: "Document not found" })) {
        return
      }

      // 폴더 허용 목록을 오버레이 조회·ETag 비교보다 먼저 확인한다.
      // 허용되지 않은 폴더는 오버레이 유무와 baseHash 일치 여부와
      // 무관하게 항상 403으로 거절한다(ETag 누출 409 방지).
      if (!matchingAllowedDir(source, normPath)) {
        return reply.code(403).send({ error: "Forbidden" })
      }

      // 오버레이 저장소가 없으면 쓰기를 절대 200으로 속이지 않는다.
      const store = overlayStoreFor(req)
      if (store === null) {
        return reply.code(503).send({ error: "Overlay unavailable" })
      }

      const absPath = path.resolve(source.baseDir, normPath)
      if (!fs.existsSync(absPath)) {
        return reply.code(404).send({ error: "Document not found" })
      }

      let realPath: string
      try {
        realPath = fs.realpathSync.native(absPath)
      } catch {
        return reply.code(404).send({ error: "Document not found" })
      }
      if (isPublishPrivatePath(realPath)) return reply.code(404).send({ error: "Document not found" })
      if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, realPath, { error: "Document not found" })) {
        return
      }

      const stripEtag = (raw: string): string =>
        raw.trim().replace(/^W\//i, "").replace(/^"(.*)"$/, "$1").trim()
      const cleanBaseHash = stripEtag(bodyBaseHash)

      // 오버레이 우선 베이스: 대시보드는 오버레이 우선으로 읽으므로, 오버레이
      // 리비전이 있으면 baseHash는 그 내용을 가리킨다. git 체크아웃이 리셋돼도
      // baseHash가 오버레이와 맞으면 409가 아니라 저장으로 간다.
      // 존재 검사는 엄격한 null 비교로 한다(빈 문자열 ""도 유효한 본문이다).
      let overlayBase: string | null = null
      try {
        const existing = isValidOverlaySource(sourceId) ? store.get(sourceId, normPath) : null
        if (existing !== null) {
          if (crypto.createHash("sha256").update(existing.content, "utf-8").digest("hex") !== cleanBaseHash) {
            return reply.code(409).send({ error: "changed" })
          }
          overlayBase = existing.content
        }
      } catch {
        return reply.code(503).send({ error: "Overlay unavailable" })
      }

      // 프로세스 안 잠금 (realpath 하나 단위 Promise 사슬)이 첫 열기부터 rename까지 감싼다.
      // 읽기 전용 체크아웃(EROFS/EACCES/EPERM)에서는 git 쓰기 대신 오버레이에만 저장한다.
      const lockDir = publishLockDirFor(req)
      try {
        return await withDocWriteLock(realPath, async () => {
        if (isPublishPrivatePath(realPath)) return reply.code(404).send({ error: "Document not found" })
        // 경로 및 허용 폴더 검사를 오버레이 조회·ETag 비교보다 먼저 한다.
        // 허용되지 않은 폴더는 항상 403으로 거절한다(ETag 누출 409 방지).
        const allowedDir = matchingAllowedDir(source, normPath)
        if (!allowedDir) return reply.code(403).send({ error: "Forbidden" })

        let realAllowedDir: string
        let realBaseDir: string
        try {
          realAllowedDir = fs.realpathSync.native(allowedDir)
          realBaseDir = fs.realpathSync.native(source.baseDir)
        } catch {
          return reply.code(404).send({ error: "Document not found" })
        }
        // 오버레이가 있으면 잠금 안에서 다시 견준다 (동시 PUT 충돌 보호).
        // 엄격한 null 비교: 빈 문자열 ""도 유효한 오버레이 본문이다.
        // rename 직전 409에서 오버레이 커밋을 되돌릴 수 있게 이전 행 전체를 잡아 둔다.
        let overlayNow: string | null = null
        let overlayPrevEntry: OverlayEntry | null = null
        try {
          overlayPrevEntry = isValidOverlaySource(sourceId) ? (store.get(sourceId, normPath) ?? null) : null
          overlayNow = overlayPrevEntry?.content ?? null
        } catch {
          return reply.code(503).send({ error: "Overlay unavailable" })
        }
        if (overlayNow !== null) {
          if (crypto.createHash("sha256").update(overlayNow, "utf-8").digest("hex") !== cleanBaseHash) {
            return reply.code(409).send({ error: "changed" })
          }
          overlayBase = overlayNow
        } else {
          overlayBase = null
        }

        if (!isInside(realPath, realAllowedDir)) {
          return reply.code(404).send({ error: "Document not found" })
        }

        const realRelPath = path.relative(realBaseDir, realPath)
        if (isHiddenPath(realRelPath)) {
          return reply.code(404).send({ error: "Document not found" })
        }

        if (path.extname(realPath).toLowerCase() !== ".md") {
          return reply.code(404).send({ error: "Document not found" })
        }

        // 대상은 O_NOFOLLOW fd로 한 번 열고 rename까지 닫지 않는다.
        let targetFd: number
        try {
          targetFd = fs.openSync(realPath, OPEN_READ_FLAGS)
        } catch (err: any) {
          if (err?.code === "ELOOP") {
            return reply.code(409).send({ error: "changed" })
          }
          return reply.code(404).send({ error: "Document not found" })
        }

        try {
          let initialStat: fs.Stats
          try {
            initialStat = fs.fstatSync(targetFd)
          } catch {
            return reply.code(404).send({ error: "Document not found" })
          }

          // 정규 파일·nlink === 1 판정
          if (!initialStat.isFile() || initialStat.nlink > 1) {
            return reply.code(404).send({ error: "Document not found" })
          }

          // 2MB 판정 (넘치면 더 읽지 않고 지금의 2MB 초과 거절과 같은 상태·본문)
          if (initialStat.size > MAX_DOC_BYTES) {
            return reply.code(400).send({ error: "Content exceeds 2MB limit" })
          }

          // 그 fd에서 읽은 최대 2MB로만 해시·CRLF 판정
          const readBuf = Buffer.alloc(initialStat.size)
          let totalRead = 0
          while (totalRead < initialStat.size) {
            const n = fs.readSync(targetFd, readBuf, totalRead, initialStat.size - totalRead, totalRead)
            if (n === 0) break
            totalRead += n
          }

          const initialContentBuf = readBuf.subarray(0, totalRead)
          const currentHash = crypto.createHash("sha256").update(initialContentBuf).digest("hex")

          // 오버레이가 baseHash와 맞았으면 git 쪽 해시는 리셋으로 어긋나 있을 수 있어 견주지 않는다.
          if (overlayBase === null && currentHash !== cleanBaseHash) {
            return reply.code(409).send({ error: "changed" })
          }

          const originalStr = overlayBase ?? initialContentBuf.toString("utf-8")
          const isCRLF = originalStr.includes("\r\n")
          const finalContent = isCRLF
            ? bodyContent.replace(/\r?\n/g, "\r\n")
            : bodyContent.replace(/\r\n/g, "\n")

          // 4번: 실제로 쓸 바이트(CRLF 변환 뒤)가 2MB를 넘으면 임시 파일을 만들지 않거나 지우고 거절
          const finalBuf = Buffer.from(finalContent, "utf-8")
          if (finalBuf.byteLength > MAX_DOC_BYTES) {
            return reply.code(400).send({ error: "Content exceeds 2MB limit" })
          }

          // SQLite 오버레이를 git 체크아웃 쓰기보다 먼저 커밋한다(단일
          // BEGIN IMMEDIATE 트랜잭션: CAS + 리비전 + 현재 행 + 이력).
          // CAS 충돌(409)이나 저장소 오류(500)는 체크아웃을 건드리지 않고 거절한다.
          // 커밋 뒤 rename 직전 검사가 409를 내면 아래 rollbackOverlayAnd409가
          // 오버레이 커밋까지 되돌려 체크아웃·오버레이 둘 다 거부한다.
          let overlayUpdatedAt: string
          let committedRevision: number | null = null
          try {
            const entry = store.put({
              source: sourceId,
              path: normPath,
              content: finalContent,
              updatedBy: dashboardActor(req),
              baseGitSha: cleanBaseHash,
              expectedBaseHash: overlayBase !== null ? cleanBaseHash : null,
            })
            overlayUpdatedAt = entry.updatedAt
            committedRevision = entry.revision
          } catch (err: any) {
            if (err?.statusCode === 409) {
              return reply.code(409).send({ error: "changed" })
            }
            return reply.code(500).send({ error: "Overlay unavailable" })
          }
          // 오버레이 되돌림이 실패하면 409로 속이지 않고 500으로 알린다(fail closed):
          // 되돌림 실패는 거부된 편집이 오버레이에 남았다는 뜻이라 깨끗한 거부가 아니다.
          const rollbackOverlayAnd409 = () => {
            if (committedRevision !== null) {
              try {
                store.rollbackRevision(sourceId, normPath, committedRevision, overlayPrevEntry)
              } catch (rollbackErr: any) {
                return reply.code(500).send({
                  error: "overlay_rollback_failed",
                  detail: String(rollbackErr?.message ?? rollbackErr),
                })
              }
            }
            return reply.code(409).send({ error: "changed" })
          }

          const newHash = crypto.createHash("sha256").update(finalBuf).digest("hex")
          recordDocEditHistory(req, sourceId, normPath, cleanBaseHash, newHash, body.origin)
          const overlaySuccess = () =>
            reply
              .header("ETag", `"${newHash}"`)
              .header("X-Doc-Sha256", newHash)
              .header("X-Doc-Source", "overlay")
              .header("X-Overlay-Updated-At", overlayUpdatedAt)
              .send({ ok: true, sha256: newHash })

          // 오버레이가 이미 커밋됐으므로 체크아웃 쓰기는 선택 사항이다.
          const targetDir = path.dirname(realPath)
          const tempPath = path.join(
            targetDir,
            `.tmp-${path.basename(realPath)}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
          )
          try {
            fs.writeFileSync(tempPath, finalBuf)
          } catch (err: any) {
            // 읽기 전용 체크아웃(EACCES/EROFS/EPERM): 오버레이 성공을 그대로 돌려준다.
            if (err?.code === "EACCES" || err?.code === "EROFS" || err?.code === "EPERM") {
              return overlaySuccess()
            }
            throw err
          }

          let renameCompleted = false
          try {
            // 시험 훅: "해시 확인과 rename 사이에 끼워 넣는 시험을 위해, 라우트가 부르는 'rename 직전 단계' 앞에 시험에서만 넘기는 비동기 훅 인자"
            if (beforeRenameHook) {
              await beforeRenameHook()
            }

            // "rename 직전 단계":
            // (가) 같은 fd를 처음부터 다시 읽어(2MB에서 끊음) sha256이 baseHash와 같고 fstat의 dev·ino·nlink가 처음과 같은지
            let reStat: fs.Stats
            try {
              reStat = fs.fstatSync(targetFd)
            } catch {
              return reply.code(404).send({ error: "Document not found" })
            }

            if (!reStat.isFile() || reStat.nlink > 1) {
              return reply.code(404).send({ error: "Document not found" })
            }

            if (
              reStat.dev !== initialStat.dev ||
              reStat.ino !== initialStat.ino ||
              reStat.nlink !== initialStat.nlink
            ) {
              return rollbackOverlayAnd409()
            }

            if (reStat.size > MAX_DOC_BYTES) {
              return rollbackOverlayAnd409()
            }

            const reReadBuf = Buffer.alloc(reStat.size)
            let reReadTotal = 0
            while (reReadTotal < reStat.size) {
              const n = fs.readSync(targetFd, reReadBuf, reReadTotal, reStat.size - reReadTotal, reReadTotal)
              if (n === 0) break
              reReadTotal += n
            }

            const reHash = crypto.createHash("sha256").update(reReadBuf.subarray(0, reReadTotal)).digest("hex")
            if (overlayBase === null && reHash !== cleanBaseHash) {
              return rollbackOverlayAnd409()
            }

            // (나) 경로를 O_NOFOLLOW로 다시 열어 같은 dev·ino인지 확인하고, 둘 다 맞을 때만 즉시 rename한다.
            let verifyFd: number
            try {
              verifyFd = fs.openSync(realPath, OPEN_READ_FLAGS)
            } catch (err: any) {
              if (err?.code === "ELOOP") {
                return rollbackOverlayAnd409()
              }
              return reply.code(404).send({ error: "Document not found" })
            }

            try {
              const pathStat = fs.fstatSync(verifyFd)
              if (!pathStat.isFile() || pathStat.nlink > 1) {
                return reply.code(404).send({ error: "Document not found" })
              }
              if (pathStat.dev !== initialStat.dev || pathStat.ino !== initialStat.ino) {
                return rollbackOverlayAnd409()
              }
            } finally {
              try {
                fs.closeSync(verifyFd)
              } catch {}
            }

            // 둘 다 맞을 때만 즉시 rename한다.
            fs.renameSync(tempPath, realPath)
            renameCompleted = true

            return overlaySuccess()
          } catch (err: any) {
            // rename 단계 읽기 전용: 오버레이는 이미 커밋됐으므로 성공으로 돌려준다.
            if (!renameCompleted && (err?.code === "EACCES" || err?.code === "EROFS" || err?.code === "EPERM")) {
              return overlaySuccess()
            }
            throw err
          } finally {
            if (!renameCompleted) {
              try {
                fs.unlinkSync(tempPath)
              } catch {}
            }
          }
        } finally {
          try {
            fs.closeSync(targetFd)
          } catch {}
        }
        }, lockDir)
      } catch (err: any) {
        const readOnly = err && (err.code === "EROFS" || err.code === "EACCES" || err.code === "EPERM")
        if (!readOnly) throw err
        // 읽기 전용 체크아웃: 잠금 안에서 경로·폴더 경계를 다시 확인하고,
        // 오버레이 우선 현재 본문과 baseHash를 견준 뒤 오버레이에만 저장한다.
        // 잠금 밖 평범한 읽기나 경계 없는 되돌림은 절대 쓰지 않는다.
        // 폴더 허용 목록은 오버레이 조회보다 먼저 확인하고(403),
        // O_NOFOLLOW 기술자·정규 파일 검사는 오버레이 행이 있어도 항상 수행한다.
        return await withDocWriteLock(realPath, async () => {
          const allowedDir = matchingAllowedDir(source, normPath)
          if (!allowedDir) return reply.code(403).send({ error: "Forbidden" })
          let realAllowedDir: string
          let realBaseDir: string
          try {
            realAllowedDir = fs.realpathSync.native(allowedDir)
            realBaseDir = fs.realpathSync.native(source.baseDir)
          } catch {
            return reply.code(404).send({ error: "Document not found" })
          }
          let freshReal: string
          try {
            freshReal = fs.realpathSync.native(absPath)
          } catch {
            return reply.code(404).send({ error: "Document not found" })
          }
          if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, freshReal, { error: "Document not found" })) {
            return
          }
          if (!isInside(freshReal, realAllowedDir)) {
            return reply.code(404).send({ error: "Document not found" })
          }
          if (isHiddenPath(path.relative(realBaseDir, freshReal))) {
            return reply.code(404).send({ error: "Document not found" })
          }
          if (path.extname(freshReal).toLowerCase() !== ".md") {
            return reply.code(404).send({ error: "Document not found" })
          }
          // 오버레이 행이 있어도 기술자 검사를 건너뛰지 않는다.
          let fd: number
          try {
            fd = fs.openSync(freshReal, OPEN_READ_FLAGS)
          } catch (openErr: any) {
            if (openErr?.code === "ELOOP") return reply.code(409).send({ error: "changed" })
            return reply.code(404).send({ error: "Document not found" })
          }
          let fdContent: string
          try {
            const stat = fs.fstatSync(fd)
            if (!stat.isFile() || stat.nlink > 1) {
              return reply.code(404).send({ error: "Document not found" })
            }
            if (stat.size > MAX_DOC_BYTES) {
              return reply.code(409).send({ error: "changed" })
            }
            const buf = Buffer.alloc(stat.size)
            let totalRead = 0
            while (totalRead < stat.size) {
              const n = fs.readSync(fd, buf, totalRead, stat.size - totalRead, totalRead)
              if (n === 0) break
              totalRead += n
            }
            fdContent = buf.subarray(0, totalRead).toString("utf-8")
          } catch {
            return reply.code(404).send({ error: "Document not found" })
          } finally {
            try {
              fs.closeSync(fd)
            } catch {}
          }
          let overlayNow: string | null = null
          try {
            overlayNow = isValidOverlaySource(sourceId) ? (store.get(sourceId, normPath)?.content ?? null) : null
          } catch {
            return reply.code(503).send({ error: "Overlay unavailable" })
          }
          const currentContent: string = overlayNow !== null ? overlayNow : fdContent
          const currentHash = crypto.createHash("sha256").update(currentContent, "utf-8").digest("hex")
          if (currentHash !== cleanBaseHash) {
            return reply.code(409).send({ error: "changed" })
          }
          const isCRLF = currentContent.includes("\r\n")
          const fallbackContent = isCRLF ? bodyContent.replace(/\r?\n/g, "\r\n") : bodyContent.replace(/\r\n/g, "\n")
          if (Buffer.byteLength(fallbackContent, "utf-8") > MAX_DOC_BYTES) {
            return reply.code(400).send({ error: "Content exceeds 2MB limit" })
          }
          let updatedAt: string
          try {
            updatedAt = store.put({
              source: sourceId,
              path: normPath,
              content: fallbackContent,
              updatedBy: dashboardActor(req),
              baseGitSha: cleanBaseHash,
              expectedBaseHash: overlayNow !== null ? cleanBaseHash : null,
            }).updatedAt
          } catch (putErr: any) {
            if (putErr?.statusCode === 409) {
              return reply.code(409).send({ error: "changed" })
            }
            return reply.code(503).send({ error: "Overlay unavailable" })
          }
          const newHash = crypto.createHash("sha256").update(fallbackContent, "utf-8").digest("hex")
          recordDocEditHistory(req, sourceId, normPath, cleanBaseHash, newHash, body.origin)
          return reply
            .header("ETag", `"${newHash}"`)
            .header("X-Doc-Sha256", newHash)
            .header("X-Doc-Source", "overlay")
            .header("X-Overlay-Updated-At", updatedAt)
            .send({ ok: true, sha256: newHash })
        }, lockDir)
      }
    },
  )

  // POST /api/portal/doc-assets?source=<id>&path=<doc rel path>&name=<file name>
  // Rich editor image upload: stores into the document folder's assets/.
  app.post(
    "/doc-assets",
    {
      bodyLimit: DOC_ASSET_BODY_LIMIT,
      errorHandler: (error, _req, reply) => {
        if (error instanceof PortalRbacError) {
          return reply.code(error.statusCode).send({ error: error.message })
        }
        if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
          return reply.code(413).send({ error: "too_large", message: "그림 한 장을 20메비바이트 이하로 줄여 주세요." })
        }
        return reply.code(415).send({ error: "unsupported_type", message: "그림 파일을 원래 바이트 본문으로 다시 올려 주세요." })
      },
    },
    async (req, reply) => {
      if (!checkWriteSecurity(req, reply, false, { error: "forbidden", message: "이 작업 공간에서 문서를 편집할 수 있는 요청으로 다시 올려 주세요." })) {
        return
      }
      const fail = (status: number, error: string, message: string) => reply.code(status).send({ error, message })
      if (String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/octet-stream") {
        return fail(415, "unsupported_type", "그림 파일을 원래 바이트 본문으로 다시 올려 주세요.")
      }
      const query = req.query as Record<string, string | undefined>
      const normPath = query.path ? normalizeRelativePath(query.path) : null
      if (!normPath || normPath.includes("\0") || isHiddenPath(normPath)) {
        return fail(400, "path_escape", "숨김 폴더와 상위 경로를 빼고 문서의 상대 경로를 지정해 주세요.")
      }
      const source = query.source ? resolveSourceBase(effectiveRootOf(req), query.source, getFolderCtx()) : null
      if (!source) {
        return fail(404, "doc_not_found", "문서 출처를 다시 선택한 뒤 올려 주세요.")
      }
      if (!assertDocPathAllowedForRequest(req, reply, query.source!, normPath, { error: "doc_not_found", message: "문서를 찾을 수 없습니다." })) {
        return
      }
      if (source.readOnly) {
        return fail(403, "forbidden", "읽기 전용 폴더입니다. 편집할 수 있는 문서 폴더를 선택해 주세요.")
      }
      const findDocument = () => {
        const requestedPath = path.resolve(source.baseDir, normPath)
        let documentStat: fs.Stats
        try {
          documentStat = fs.lstatSync(requestedPath)
        } catch (error: any) {
          if (error.code === "ENOENT") throw new DocAssetError(404, "doc_not_found", "문서를 먼저 저장하거나 실제로 있는 문서를 선택해 주세요.")
          throw error
        }
        if (documentStat.isSymbolicLink()) {
          throw new DocAssetError(403, "path_escape", "파일 링크 문서에는 그림을 올릴 수 없습니다. 링크 대신 실제 문서를 열어 주세요.")
        }
        const document = resolveSecureFile(source, normPath)
        if ("error" in document) {
          throw new DocAssetError(403, "path_escape", "문서의 실제 위치가 허용된 문서 폴더 안인지 확인해 주세요.")
        }
        try {
          const realBase = fs.realpathSync.native(source.baseDir)
          const realRel = path.relative(realBase, document.absPath).split(path.sep).join("/")
          const assetUnits = resolvePortalUnits(req)
          const assetRbac = resolveEffectiveUnitsContextForRequest(req, assetUnits)
          if (assetRbac && assetUnits && isDocPathRestrictedForCaller(query.source!, realRel, assetUnits, assetRbac.effectiveUnitIds)) {
            throw new DocAssetError(404, "doc_not_found", "문서를 찾을 수 없습니다.")
          }
        } catch (err) {
          if (err instanceof DocAssetError) throw err
          throw new DocAssetError(404, "doc_not_found", "문서를 찾을 수 없습니다.")
        }
        if (path.extname(document.absPath).toLowerCase() !== ".md") {
          throw new DocAssetError(404, "doc_not_found", "그림을 넣을 마크다운 문서를 선택해 주세요.")
        }
        return document.absPath
      }
      try {
        const documentPath = findDocument()
        const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        const result = await saveDocAsset(documentPath, bytes, query.name ?? "", undefined, () => {
          if (findDocument() !== documentPath) {
            throw new DocAssetError(403, "path_escape", "문서 경로가 바뀌었습니다. 문서를 다시 열어 주세요.")
          }
        }, beforeAssetWriteHook, publishLockDirFor(req))
        return reply.send(result)
      } catch (error) {
        if (error instanceof DocAssetError) return fail(error.status, error.category, error.message)
        return fail(403, "forbidden", "그림 폴더의 쓰기 권한과 파일 연결을 확인한 뒤 다시 올려 주세요.")
      }
    },
  )

  // POST /api/portal/doc?source=<id>&path=<relative .md path>
  // Create a new markdown document inside a writable source + allowed directory.
  app.post(
    "/doc",
    {
      bodyLimit: 3 * 1024 * 1024,
    },
    async (req, reply) => {
      if (!checkWriteSecurity(req, reply, true)) {
        return
      }

      const query = req.query as Record<string, string | undefined>
      const sourceId = query.source
      const rawPath = query.path

      if (!sourceId) {
        return reply.code(400).send({ error: "Missing source" })
      }
      if (!rawPath) {
        return reply.code(400).send({ error: "Missing path" })
      }

      const normPath = normalizeRelativePath(rawPath)
      if (!normPath || isHiddenPath(normPath) || !normPath.toLowerCase().endsWith(".md")) {
        return reply.code(400).send({ error: "Invalid markdown path" })
      }
      if (!assertDocPathAllowedForRequest(req, reply, sourceId, normPath, { error: "Document not found" })) {
        return
      }

      const body = req.body as { content?: unknown } | undefined
      if (!body || typeof body.content !== "string") {
        return reply.code(400).send({ error: "Invalid body: content is required" })
      }

      const contentBuf = Buffer.from(body.content, "utf-8")
      const MAX_DOC_BYTES = 2 * 1024 * 1024
      if (contentBuf.byteLength > MAX_DOC_BYTES) {
        return reply.code(400).send({ error: "Content exceeds 2MB limit" })
      }

      const source = resolveSourceBase(effectiveRootOf(req), sourceId, getFolderCtx())
      if (!source) {
        return reply.code(404).send({ error: "Source not found" })
      }
      if (source.readOnly) {
        return reply.code(403).send({ error: "Source is read-only" })
      }
      if (!matchingAllowedDir(source, normPath)) {
        return reply.code(403).send({ error: "Forbidden" })
      }

      let realBaseDir: string
      try {
        realBaseDir = fs.realpathSync.native(source.baseDir)
      } catch {
        return reply.code(404).send({ error: "Source base directory not found" })
      }

      const parentRelDir = path.posix.dirname(normPath) === "." ? "" : path.posix.dirname(normPath)
      if (parentRelDir !== "" && isHiddenPath(parentRelDir)) {
        return reply.code(400).send({ error: "Invalid path" })
      }

      const absParentDir = parentRelDir === "" ? source.baseDir : path.resolve(source.baseDir, parentRelDir)
      let realParentDir: string
      try {
        realParentDir = fs.realpathSync.native(absParentDir)
      } catch {
        return reply.code(404).send({ error: "Parent directory not found" })
      }

      if (!isInsideOrEqual(realParentDir, realBaseDir)) {
        return reply.code(403).send({ error: "Parent directory escapes baseDir" })
      }

      const fileName = path.posix.basename(normPath)
      const targetPath = path.join(realParentDir, fileName)
      if (isPublishPrivatePath(targetPath)) {
        return reply.code(403).send({ error: "Forbidden document path" })
      }
      if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, targetPath, { error: "Document not found" })) {
        return
      }

      const createFlags =
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW || 0)

      return withDocWriteLock(targetPath, async () => {
        if (isPublishPrivatePath(targetPath)) {
          return reply.code(403).send({ error: "Forbidden document path" })
        }
        let fd: number | null = null
        try {
          fd = fs.openSync(targetPath, createFlags, 0o644)
          fs.writeFileSync(fd, contentBuf)
          fs.fsyncSync(fd)
        } catch (err: any) {
          if (err?.code === "EEXIST") {
            return reply.code(409).send({ error: "Document already exists" })
          }
          return reply.code(500).send({ error: "Failed to create document" })
        } finally {
          if (fd !== null) {
            try {
              fs.closeSync(fd)
            } catch {}
          }
        }
        const sha256 = crypto.createHash("sha256").update(contentBuf).digest("hex")
        reply.header("X-Doc-Sha256", sha256)
        reply.header("ETag", `"${sha256}"`)
        return reply.code(201).send({ ok: true, source: sourceId, path: normPath, sha256 })
      }, publishLockDirFor(req))
    },
  )

  // POST /api/portal/doc/create?source=adk&path=<relative path to index.md>
  // adk 출처에만 index.md를 만든다.
  app.post(
    "/doc/create",
    {
      bodyLimit: 3 * 1024 * 1024,
    },
    async (req, reply) => {
      if (!checkWriteSecurity(req, reply, true)) {
        return
      }

      const query = req.query as Record<string, string | undefined>
      const sourceId = query.source
      const rawPath = query.path

      if (!sourceId) {
        return reply.code(400).send({ error: "Missing source" })
      }
      if (sourceId !== "adk") {
        return reply.code(403).send({ error: "Forbidden: only adk source is allowed" })
      }
      if (!rawPath) {
        return reply.code(400).send({ error: "Missing path" })
      }

      const normPath = normalizeRelativePath(rawPath)
      if (!normPath || isHiddenPath(normPath)) {
        return reply.code(400).send({ error: "Invalid path" })
      }

      const fileName = path.posix.basename(normPath)
      if (fileName !== "index.md") {
        return reply.code(400).send({ error: "Only index.md can be created" })
      }
      if (!assertDocPathAllowedForRequest(req, reply, sourceId, normPath, { error: "Document not found" })) {
        return
      }

      const body = req.body as { content?: unknown } | undefined
      if (!body || typeof body.content !== "string") {
        return reply.code(400).send({ error: "Invalid body: content is required" })
      }

      const contentBuf = Buffer.from(body.content, "utf-8")
      const MAX_DOC_BYTES = 2 * 1024 * 1024
      if (contentBuf.byteLength > MAX_DOC_BYTES) {
        return reply.code(400).send({ error: "Content exceeds 2MB limit" })
      }

      const source = resolveSourceBase(effectiveRootOf(req), "adk", getFolderCtx())
      if (!source) {
        return reply.code(404).send({ error: "Source not found" })
      }
      if (source.readOnly) {
        return reply.code(403).send({ error: "Source is read-only" })
      }

      let realBaseDir: string
      try {
        realBaseDir = fs.realpathSync.native(source.baseDir)
      } catch {
        return reply.code(404).send({ error: "Source base directory not found" })
      }

      const parentRelDir = path.posix.dirname(normPath) === "." ? "" : path.posix.dirname(normPath)
      if (parentRelDir !== "" && isHiddenPath(parentRelDir)) {
        return reply.code(400).send({ error: "Invalid path" })
      }

      const absParentDir = parentRelDir === "" ? source.baseDir : path.resolve(source.baseDir, parentRelDir)
      try {
        const lstat = fs.lstatSync(absParentDir)
        if (lstat.isSymbolicLink() && !fs.existsSync(absParentDir)) {
          return reply.code(403).send({ error: "Forbidden symlink parent" })
        }
      } catch {
        return reply.code(404).send({ error: "Parent directory not found" })
      }

      let realParentDir: string
      try {
        realParentDir = fs.realpathSync.native(absParentDir)
      } catch {
        return reply.code(404).send({ error: "Parent directory not found" })
      }

      if (!isInsideOrEqual(realParentDir, realBaseDir)) {
        return reply.code(403).send({ error: "Parent directory escapes baseDir" })
      }

      const realParentRel = path.relative(realBaseDir, realParentDir)
      if (realParentRel !== "" && isHiddenPath(realParentRel)) {
        return reply.code(403).send({ error: "Hidden parent directory not allowed" })
      }

      let parentStat: fs.Stats
      try {
        parentStat = fs.statSync(realParentDir)
      } catch {
        return reply.code(404).send({ error: "Parent directory not found" })
      }
      if (!parentStat.isDirectory()) {
        return reply.code(404).send({ error: "Parent is not a directory" })
      }

      const targetPath = path.join(realParentDir, "index.md")
      if (isPublishPrivatePath(targetPath)) return reply.code(403).send({ error: "Forbidden document path" })
      if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, targetPath, { error: "Document not found" })) {
        return
      }
      const createFlags =
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW || 0)

      return withDocWriteLock(targetPath, async () => {
        if (isPublishPrivatePath(targetPath)) return reply.code(403).send({ error: "Forbidden document path" })
      if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, targetPath, { error: "Document not found" })) {
        return
      }
        // 잠금 안에서 부모 폴더를 다시 고정한다(그림 올리기와 같은 방식):
        // 부모 실경로를 다시 풀어 허용 뿌리 안인지·숨김 폴더가 아닌지
        // 확인하고, 열린 폴더 설명자(fstat)와 경로 이름(lstat)의 장치·inode가
        // 같은지, 열린 설명자 경로가 같은 폴더를 가리키는지까지 맞춘다.
        // 잠금 전에 확인한 부모가 그 사이 교체됐으면 여기서 걸러진다.
        let lockedParentDir: string
        try {
          lockedParentDir = fs.realpathSync.native(absParentDir)
        } catch {
          return reply.code(404).send({ error: "Parent directory not found" })
        }
        if (!isInsideOrEqual(lockedParentDir, realBaseDir)) {
          return reply.code(403).send({ error: "Parent directory escapes baseDir" })
        }
        const lockedParentRel = path.relative(realBaseDir, lockedParentDir)
        if (lockedParentRel !== "" && isHiddenPath(lockedParentRel)) {
          return reply.code(403).send({ error: "Hidden parent directory not allowed" })
        }
        const directoryFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0)
        let parentFd: number
        try {
          parentFd = fs.openSync(lockedParentDir, directoryFlags)
        } catch {
          return reply.code(404).send({ error: "Parent directory not found" })
        }
        try {
          const fdStat = fs.fstatSync(parentFd)
          let namedStat: fs.Stats
          try {
            namedStat = fs.lstatSync(absParentDir)
          } catch {
            return reply.code(404).send({ error: "Parent directory not found" })
          }
          if (!fdStat.isDirectory() || namedStat.dev !== fdStat.dev || namedStat.ino !== fdStat.ino) {
            return reply.code(403).send({ error: "Parent directory changed" })
          }
          // 열린 설명자 자체의 실경로를 커널 기준으로 다시 확인한다.
          // 경로 이름 조회(`lockedParentDir` realpath·`absParentDir` lstat)는 바뀐
          // 상위 폴더를 함께 가리킬 수 있어 서로 비교해도 탈출을 못 막는다.
          // 대신 열린 설명자의 실경로(`/proc/self/fd`)를 풀어 허용 뿌리 안인지·
          // 숨김 조각이 없는지 확인하고, 그 실경로의 장치·inode가 열린 설명자와
          // 같은지까지 맞춘다. 잎 만들기는 이 설명자에 고정하므로 확인 뒤
          // 이름이 바뀌어도 다른 폴더로 가지 않는다.
          let fdRealPath: string
          try {
            fdRealPath = fs.realpathSync.native(directoryFdPath(parentFd))
          } catch {
            return reply.code(403).send({ error: "Parent directory changed" })
          }
          if (!isInsideOrEqual(fdRealPath, realBaseDir)) {
            return reply.code(403).send({ error: "Parent directory escapes baseDir" })
          }
          if (!assertResolvedAbsPathAllowed(req, reply, source, sourceId, path.join(fdRealPath, "index.md"), { error: "Document not found" })) {
            return
          }
          const fdRealRel = path.relative(realBaseDir, fdRealPath)
          if (fdRealRel !== "" && (fdRealRel.split(path.sep).some((seg) => seg === "." || seg === "..") || isHiddenPath(fdRealRel))) {
            return reply.code(403).send({ error: "Hidden parent directory not allowed" })
          }
          let fdRealStat: fs.Stats
          try {
            fdRealStat = fs.statSync(fdRealPath)
          } catch {
            return reply.code(404).send({ error: "Parent directory not found" })
          }
          if (!fdRealStat.isDirectory() || fdRealStat.dev !== fdStat.dev || fdRealStat.ino !== fdStat.ino) {
            return reply.code(403).send({ error: "Parent directory changed" })
          }
          let pinnedTarget: string
          try {
            pinnedTarget = path.join(directoryFdPath(parentFd), "index.md")
          } catch {
            return reply.code(403).send({ error: "Parent directory changed" })
          }
          if (isPublishPrivatePath(pinnedTarget)) return reply.code(403).send({ error: "Forbidden document path" })
          let fd: number
          try {
            fd = fs.openSync(pinnedTarget, createFlags, 0o644)
          } catch (err: any) {
            if (err?.code === "EEXIST" || err?.code === "ELOOP") {
              return reply.code(409).send({ error: "already_exists" })
            }
            return reply.code(404).send({ error: "Failed to create document" })
          }

          try {
            let written = 0
            while (written < contentBuf.byteLength) {
              const n = fs.writeSync(fd, contentBuf, written, contentBuf.byteLength - written)
              written += n
            }
          } finally {
            try {
              fs.closeSync(fd)
            } catch {}
          }

          const newHash = crypto.createHash("sha256").update(contentBuf).digest("hex")
          return reply.code(201).header("ETag", newHash).send({ ok: true, sha256: newHash })
        } finally {
          try {
            fs.closeSync(parentFd)
          } catch {}
        }
      }, publishLockDirFor(req))
    },
  )

  // P2-1 delete-first: /notes routes removed (Fastify default 404).
  // GET /api/portal/favorites (FE 7장)
  app.get("/favorites", async (req, reply) => {
    if (!isNewViewAllowed(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }

    const effRoot = effectiveRootOf(req)
    const favResult = readFavoritesSecure(effRoot)
    if (!favResult.ok) {
      return reply.code(409).send({ error: "favorites_file_invalid" })
    }

    const data = favResult.data
    const favUnits = resolvePortalUnits(req)
    const favEffIds = resolveEffectiveUnitsForRequest(req, favUnits)
    const visibleItems =
      favEffIds && favUnits
        ? data.items.filter((item) => !isDocPathRestrictedForCaller(item.source, item.path, favUnits, favEffIds))
        : data.items
    const itemsWithExists = visibleItems.map((item) => {
      const source = resolveSourceBase(effRoot, item.source, getFolderCtx())
      if (!source) {
        return { ...item, exists: false }
      }

      if (item.path === "") {
        return { ...item, exists: true }
      }

      if (item.type === "file") {
        const check = resolveSecureFile(source, item.path)
        return { ...item, exists: !("error" in check) }
      } else {
        const check = resolveSecureDir(source, item.path)
        return { ...item, exists: !("error" in check) }
      }
    })

    return reply.send({ items: itemsWithExists })
  })

  // POST /api/portal/favorites (FE 7장)
  app.post("/favorites", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }

    const body = req.body as { source?: unknown; path?: unknown } | undefined
    if (!body || typeof body.source !== "string" || typeof body.path !== "string") {
      return reply.code(400).send({ error: "source and path are required strings" })
    }

    const effRoot = effectiveRootOf(req)
    const source = resolveSourceBase(effRoot, body.source, getFolderCtx())
    if (!source) {
      return reply.code(404).send({ error: "Source not found" })
    }

    let type: "file" | "directory"
    let targetPath: string

    if (body.path === "") {
      if (!assertDocPathAllowedForRequest(req, reply, body.source, "", { error: "File or directory not found" })) {
        return
      }
      // 빈 경로는 출처 루트 (디렉터리)
      type = "directory"
      targetPath = ""
    } else {
      const normPath = normalizeRelativePath(body.path)
      if (!normPath || isHiddenPath(normPath)) {
        return reply.code(400).send({ error: "Invalid path" })
      }
      if (!assertDocPathAllowedForRequest(req, reply, body.source, normPath, { error: "File or directory not found" })) {
        return
      }
      targetPath = normPath

      // 실재 확인: 파일 또는 폴더
      const fileSec = resolveSecureFile(source, normPath)
      if (!("error" in fileSec)) {
        if (!assertResolvedAbsPathAllowed(req, reply, source, body.source, fileSec.absPath, { error: "File or directory not found" })) {
          return
        }
        type = "file"
      } else {
        const dirSec = resolveSecureDir(source, normPath)
        if (!("error" in dirSec)) {
          if (!assertResolvedAbsPathAllowed(req, reply, source, body.source, dirSec.absPath, { error: "File or directory not found" })) {
            return
          }
          type = "directory"
        } else {
          return reply.code(404).send({ error: "File or directory not found" })
        }
      }
    }

    const filePath = getFavoritesFilePath(effRoot)
    try {
      const result = await withFileLock(filePath, async () => {
        const favResult = readFavoritesSecure(effRoot)
        if (!favResult.ok) {
          return { errorStatus: 409, error: "favorites_file_invalid" } as const
        }
        const data = favResult.data

        const existing = data.items.find(
          (it) => it.source === body.source && it.path === targetPath,
        )
        if (existing) {
          return { ok: true, item: existing } as const
        }

        if (data.items.length >= 200) {
          return { errorStatus: 400, error: "Favorites limit reached (200)" } as const
        }

        const newItem: DocFavoriteItem = {
          source: body.source as string,
          path: targetPath,
          type,
          addedAt: new Date().toISOString(),
        }

        data.items.push(newItem)
        saveFavorites(effRoot, data)

        return { ok: true, item: newItem } as const
      })

      if ("errorStatus" in result && typeof result.errorStatus === "number") {
        return reply.code(result.errorStatus).send({ error: result.error })
      }

      if ("item" in result) {
        return reply.send({ ok: true, item: result.item })
      }
      return reply.send({ ok: true })
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        return reply.code(409).send({ error: "changed" })
      }
      throw err
    }
  })

  // DELETE /api/portal/favorites (FE 7장: 본문 { source, path } 있음, JSON 형식)
  app.delete("/favorites", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }

    const body = req.body as { source?: unknown; path?: unknown } | undefined
    if (!body || typeof body.source !== "string" || typeof body.path !== "string") {
      return reply.code(400).send({ error: "source and path are required strings" })
    }

    const targetPath = body.path === "" ? "" : normalizeRelativePath(body.path)
    if (targetPath === null) {
      return reply.code(400).send({ error: "Invalid path" })
    }
    if (!assertDocPathAllowedForRequest(req, reply, body.source, targetPath, { error: "Not found" })) {
      return
    }

    const effRoot = effectiveRootOf(req)
    const filePath = getFavoritesFilePath(effRoot)
    try {
      const result = await withFileLock(filePath, async () => {
        const favResult = readFavoritesSecure(effRoot)
        if (!favResult.ok) {
          return { errorStatus: 409, error: "favorites_file_invalid" } as const
        }
        const data = favResult.data
        const initialLength = data.items.length
        data.items = data.items.filter(
          (it) => !(it.source === body.source && it.path === targetPath),
        )

        if (data.items.length !== initialLength) {
          saveFavorites(effRoot, data)
        }
        return { ok: true } as const
      })

      if ("errorStatus" in result && typeof result.errorStatus === "number") {
        return reply.code(result.errorStatus).send({ error: result.error })
      }

      return reply.send({ ok: true })
    } catch (err) {
      if (err instanceof FileLockTimeoutError) {
        return reply.code(409).send({ error: "changed" })
      }
      throw err
    }
  })

  // GET /api/portal/ledger (업무 장부 조회)
  app.get("/ledger", async (req, reply) => {
    if (!isLedgerRequestAllowed(req.headers, (req as any).trust)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const query = (req.query || {}) as LedgerQueryParams
    const data = await queryPortalWorkLedger(effectiveRootOf(req), {
      folderCtx: getFolderCtx(),
      query,
    })
    return reply.header("cache-control", "no-store").send(data)
  })

  // POST /api/portal/ledger (작업 카드 등록 — 일정 정보 필수 포함)
  app.post("/ledger", async (req, reply) => {
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    if (!checkWriteSecurity(req, reply, true)) return
    const body = (req.body || {}) as CreateLedgerItemInput
    try {
      const idempotencyKey = req.headers["idempotency-key"]
      const created = await createPortalWorkLedgerItem(effectiveRootOf(req), { ...body, ...(body.resultLinks ? { resultLinks: body.resultLinks } : {}) }, {
        idempotencyKey: Array.isArray(idempotencyKey) ? idempotencyKey[0] : idempotencyKey,
      })
      return reply.code(created.idempotent ? 200 : 201).header("cache-control", "no-store").send({
        role: created.role,
        id: created.id,
        item: projectPublicLedgerItem(normalizeLedgerWriteItem(created.item, created.role)),
      })
    } catch (err) {
      if (err instanceof LedgerWriteError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message })
      }
      throw err
    }
  })

  // PATCH /api/portal/ledger/:role/:id (상태 전이 · 반복 회차 시작/종료 · 일정 메타 수정)
  app.patch("/ledger/:role/:id", async (req, reply) => {
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    if (!checkWriteSecurity(req, reply, true)) return
    const { role, id } = req.params as { role: string; id: string }
    const body = (req.body || {}) as PatchLedgerItemInput
    try {
      const receipt = await findVerifiedReviewReceipt(effectiveRootOf(req), role, id, process.env, (body as any).completion_scope)
      const transitionsToDone = body.status === "done" || (body.action === "archive" && body.status !== "dropped") || (body.action === "finish_run" && body.outcome === "done")
      if (transitionsToDone) await verifyP0ReceiptIfNeeded(effectiveRootOf(req), opts, role, id, receipt, body)
      const updated = await patchPortalWorkLedgerItem(effectiveRootOf(req), role, id, body, { reviewReceipt: receipt })
      return reply.header("cache-control", "no-store").send({ role: updated.role, id: updated.id, item: projectPublicLedgerItem(normalizeLedgerWriteItem(updated.item, role)) })
    } catch (err) {
      if ((err as any)?.code === APPROVAL_STALE_OR_INVALIDATED) return reply.code(409).send({ error: APPROVAL_STALE_OR_INVALIDATED, code: APPROVAL_STALE_OR_INVALIDATED })
      if (err instanceof LedgerWriteError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message })
      }
      throw err
    }
  })

  // Compatibility archive endpoint follows the same live P0 approval gate as PATCH transitions.
  app.post("/ledger/:role/:id/archive", async (req, reply) => {
    if (isPublicProxyRequest(req)) return reply.code(403).send({ error: "Forbidden" })
    if (!checkWriteSecurity(req, reply, true)) return
    const { role, id } = req.params as { role: string; id: string }
    const body = (req.body || {}) as PatchLedgerItemInput
    try {
      const receipt = await findVerifiedReviewReceipt(effectiveRootOf(req), role, id, process.env, (body as any).completion_scope)
      await verifyP0ReceiptIfNeeded(effectiveRootOf(req), opts, role, id, receipt, body)
      const updated = await patchPortalWorkLedgerItem(effectiveRootOf(req), role, id, { ...body, action: "archive" }, { reviewReceipt: receipt })
      return reply.header("cache-control", "no-store").send({ role: updated.role, id: updated.id, item: projectPublicLedgerItem(normalizeLedgerWriteItem(updated.item, role)) })
    } catch (err) {
      if ((err as any)?.code === APPROVAL_STALE_OR_INVALIDATED) return reply.code(409).send({ error: APPROVAL_STALE_OR_INVALIDATED, code: APPROVAL_STALE_OR_INVALIDATED })
      if (err instanceof LedgerWriteError) return reply.code(err.statusCode).send({ error: err.code, message: err.message })
      throw err
    }
  })

  // PATCH /api/portal/ledger/:id (body.role 필수; 누락 시 409)
  app.patch("/ledger/:id", async (req, reply) => {
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    if (!checkWriteSecurity(req, reply, true)) return
    const { id } = req.params as { id: string }
    const body = (req.body || {}) as PatchLedgerItemInput
    if (typeof body.role !== "string" || !body.role.trim()) {
      return reply.code(409).send({ error: "ROLE_REQUIRED", message: "role is required for PATCH /ledger/:id" })
    }
    try {
      const receipt = await findVerifiedReviewReceipt(effectiveRootOf(req), body.role.trim(), id, process.env, (body as any).completion_scope)
      const transitionsToDone = body.status === "done" || (body.action === "archive" && body.status !== "dropped") || (body.action === "finish_run" && body.outcome === "done")
      if (transitionsToDone) await verifyP0ReceiptIfNeeded(effectiveRootOf(req), opts, body.role.trim(), id, receipt, body)
      const updated = await patchPortalWorkLedgerItem(effectiveRootOf(req), body.role.trim(), id, body, { reviewReceipt: receipt })
      return reply.header("cache-control", "no-store").send({ role: updated.role, id: updated.id, item: projectPublicLedgerItem(normalizeLedgerWriteItem(updated.item, body.role.trim())) })
    } catch (err) {
      if ((err as any)?.code === APPROVAL_STALE_OR_INVALIDATED) return reply.code(409).send({ error: APPROVAL_STALE_OR_INVALIDATED, code: APPROVAL_STALE_OR_INVALIDATED })
      if (err instanceof LedgerWriteError) {
        return reply.code(err.statusCode).send({ error: err.code, message: err.message })
      }
      throw err
    }
  })

  // GET /api/portal/docs — overlay entries: dashboard edits that survive git resets.
  // 출처·폴더 경계 검증을 통과한 행만 내놓는다. 출처가 사라지거나 허용
  // 폴더가 좁혀진 낡은 행은 버린다.
  app.get("/docs", async (req, reply) => {
    if (!isNewViewAllowed(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const reqOverlayStore = overlayStoreFor(req)
    if (reqOverlayStore === null) {
      return reply.code(503).send({ error: "Overlay unavailable" })
    }
    const effRoot = effectiveRootOf(req)
    const docsUnits = resolvePortalUnits(req)
    const docsEffIds = resolveEffectiveUnitsForRequest(req, docsUnits)
    try {
      const rows = reqOverlayStore.list()
      const live = rows.filter((row) => {
        const source = resolveSourceBase(effRoot, row.source, getFolderCtx())
        if (source === null || matchingAllowedDir(source, row.path) === null) return false
        if (docsEffIds && docsUnits && isDocPathRestrictedForCaller(row.source, row.path, docsUnits, docsEffIds)) {
          return false
        }
        return true
      })
      return reply.send({ overlays: live })
    } catch {
      return reply.code(503).send({ error: "Overlay unavailable" })
    }
  })

  // POST /api/portal/docs/sync — request an immediate docs checkout refresh.
  app.post("/docs/sync", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store")
    if (!checkWriteSecurity(req, reply, false)) return
    if (isPublicProxyRequest(req)) return reply.code(403).send({ error: "Forbidden" })
    const res = await docSyncService.sync()
    if (res.ok) return reply.code(200).send(res)
    if (res.status === "timeout") {
      return reply.code(504).send({ ok: false, status: "timeout", error: res.error, durationMs: res.durationMs })
    }
    return reply.code(502).send({ ok: false, status: "error", error: res.error, durationMs: res.durationMs })
  })

  // GET /api/portal/decisions — unified human-review inbox (single source of truth).
  // Trusted dashboard sessions only: public-domain requests never see decisions.
  app.get("/decisions", async (req, reply) => {
    if (!isNewViewAllowed(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const snapshot = await collectDecisions(effectiveRootOf(req), {
      dbPath: opts?.messengerDbPath,
      teamSlug: teamSlugOf(req),
    })
    return reply.header("cache-control", "no-store").send(snapshot)
  })

  // POST /api/portal/decisions/:id/resolve — confirm / reject / acknowledge.
  // 승인 항목은 메신저 승인 게이트와 같은 검증을 거친다: 로그인 게이트가
  // 확인한 계정 키(`x-ax-account-key` + `x-naia-gate-verified: 1`)만 사람
  // 행위자로 믿고, 합성 `"dashboard"`·표시 이름은 절대 쓰지 않는다.
  app.post("/decisions/:id/resolve", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const { id } = req.params as { id: string }
    if (!id || typeof id !== "string" || id.length > 512) {
      return reply.code(400).send({ error: "Invalid id" })
    }
    const body = req.body as { action?: unknown; comment?: unknown; code?: unknown } | undefined
    let actor = dashboardActor(req)
    let actorKind = "dashboard"
    if (id.startsWith("approval:") || id.startsWith("channel-approval:")) {
      const verified = verifiedMessengerAccount(req)
      if (!verified) {
        return reply.code(401).send({ error: "Human identity required" })
      }
      actor = verified
      actorKind = "human"
    }
    try {
      const item = await resolveDecisionItem(effectiveRootOf(req), id, {
        action: body?.action as "approve" | "reject" | "acknowledge",
        actor,
        actorKind,
        via: "portal-decisions",
        comment: typeof body?.comment === "string" ? body.comment : undefined,
        code: body?.code,
        dbPath: opts?.messengerDbPath,
        teamSlug: teamSlugOf(req),
      })
      return reply.send({ ok: true, item })
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 500
      if (status === 500) throw err
      return reply.code(status).send({ error: err?.message ?? "Failed to resolve" })
    }
  })

  // POST /api/portal/decisions/:id/comment — opinion on an approval.
  // The approval status never changes: the reply is fenced off from the
  // approval-text path (skipTextApproval + comment marker) so an opinion
  // can never decide the card it discusses.
  app.post("/decisions/:id/comment", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const { id } = req.params as { id: string }
    if (!id || typeof id !== "string" || id.length > 512) {
      return reply.code(400).send({ error: "Invalid id" })
    }
    const actor = verifiedMessengerAccount(req)
    if (!actor) {
      return reply.code(401).send({ error: "Human identity required" })
    }
    const body = req.body as { comment?: unknown } | undefined
    try {
      const item = await commentDecisionItem(effectiveRootOf(req), id, {
        actor,
        via: "portal-decisions",
        comment: typeof body?.comment === "string" ? body.comment : "",
        dbPath: opts?.messengerDbPath,
        teamSlug: teamSlugOf(req),
      })
      return reply.send({ ok: true, item })
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 500
      if (status === 500) throw err
      return reply.code(status).send({ error: err?.message ?? "Failed to comment" })
    }
  })

  // POST /api/portal/decisions/:id/withdraw — take back a pending approval.
  // A verified person, or the agent that posted the request itself (agent
  // token role must equal the request author), may withdraw.
  app.post("/decisions/:id/withdraw", async (req, reply) => {
    if (!checkWriteSecurity(req, reply, true)) {
      return
    }
    if (isPublicProxyRequest(req)) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const { id } = req.params as { id: string }
    if (!id || typeof id !== "string" || id.length > 512) {
      return reply.code(400).send({ error: "Invalid id" })
    }
    let actor: string | null = verifiedMessengerAccount(req)
    let actorKind = "human"
    if (!actor) {
      try {
        const role = verifiedAgentRoleFromRequest(req, opts?.messengerTokensFile)
        if (role) {
          actor = role
          actorKind = "agent"
        }
      } catch (err: any) {
        const status = typeof err?.statusCode === "number" ? err.statusCode : 401
        return reply.code(status).send({ error: err?.message ?? "Human identity required" })
      }
    }
    if (!actor) {
      return reply.code(401).send({ error: "Human identity required" })
    }
    const body = req.body as { reason?: unknown } | undefined
    try {
      const item = await withdrawDecisionItem(effectiveRootOf(req), id, {
        actor,
        actorKind,
        via: "portal-decisions",
        reason: typeof body?.reason === "string" ? body.reason : undefined,
        dbPath: opts?.messengerDbPath,
        teamSlug: teamSlugOf(req),
      })
      return reply.send({ ok: true, item })
    } catch (err: any) {
      const status = typeof err?.statusCode === "number" ? err.statusCode : 500
      if (status === 500) throw err
      return reply.code(status).send({ error: err?.message ?? "Failed to withdraw" })
    }
  })

  done()
}
