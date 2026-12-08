import {
  GATE_ACCOUNT_HEADER,
  GATE_SECRET_HEADER,
  inspectSingleHeaderOnReq,
  isTrustedIdentityPeer,
  readGateSecret,
  verifyGateSecretValue,
} from "./gate-secret.mjs"

// API 는 대시보드가 붙인 이 표시가 있을 때만 메신저의 사람 신원을 믿는다.
export const MESSENGER_GATE_MARK_HEADER = "x-naia-gate-verified"

const MESSENGER_API_PATH = "/api/portal/messenger"
const DISPLAY_HEADER = "x-ax-user"
// 로그인 게이트의 계정 이름 원형과 같다.
const ACCOUNT_KEY_RE = /^[a-z][a-z0-9-]{1,31}$/
const verifiedAccounts = new WeakMap()

export function verifiedMessengerAccount(req) { return verifiedAccounts.get(req)?.account ?? null }

function isMessengerApiPath(url) {
  if (typeof url !== "string") return false
  const pathname = url.split("?")[0]
  return pathname === MESSENGER_API_PATH || pathname.startsWith(`${MESSENGER_API_PATH}/`) || pathname === "/api/ax-messenger" || pathname.startsWith("/api/ax-messenger/") || pathname === "/ax/messenger" || pathname.startsWith("/ax/messenger/")
}

// 통합 결재 보관함 해결(POST /api/portal/decisions/:id/resolve)은 메신저
// 승인과 같은 사람 신원 게이트를 거친다. 앞단 게이트 비밀·계정 머리글을
// 확인한 요청에만 계정·표시 이름과 검증 표시를 넘긴다.
function isDecisionsPath(url) {
  if (typeof url !== "string") return false
  const pathname = url.split("?")[0]
  return pathname === "/api/portal/decisions" || pathname.startsWith("/api/portal/decisions/")
}

function isTeamsPath(url) {
  if (typeof url !== "string") return false
  const pathname = url.split("?")[0]
  return pathname === "/api/portal/teams" || pathname.startsWith("/api/portal/teams/")
}

const TEAMS_HEADLESS_PAIR_RE = /^\/api\/portal\/teams\/[^/]+\/bridge\/pair\/?$/
const TEAMS_HEADLESS_HEARTBEAT_RE = /^\/api\/portal\/teams\/[^/]+\/bridge\/nodes\/[^/]+\/heartbeat\/?$/
const TEAMS_HEADLESS_INVITE_PREVIEW_RE = /^\/api\/portal\/teams\/[^/]+\/invites\/preview\/?$/

export function isTeamsHeadlessPath(url, method) {
  if (typeof url !== "string") return false
  if (typeof method !== "string" || method.toUpperCase() !== "POST") return false
  let pathname = url.split("?")[0]
  try {
    pathname = decodeURIComponent(pathname)
  } catch {
    return false
  }
  pathname = pathname.toLowerCase()
  return (
    TEAMS_HEADLESS_PAIR_RE.test(pathname) ||
    TEAMS_HEADLESS_HEARTBEAT_RE.test(pathname) ||
    TEAMS_HEADLESS_INVITE_PREVIEW_RE.test(pathname)
  )
}

// 포털 문서함(/api/portal 및 하위 문서·검색·텍스트·에셋·폴더·메모·즐겨찾기·게시·저장소)도
// 격리(restricted) 그룹 RBAC 판정에 검증된 로그인 계정(x-ax-account-key)이 필요하다.
function isPortalDocsPath(url) {
  if (typeof url !== "string") return false
  const pathname = url.split("?")[0].replace(/\/+$/, "") || "/"
  return (
    pathname === "/api/portal" ||
    pathname === "/api/portal/doc" ||
    pathname === "/api/portal/doc/create" ||
    pathname === "/api/portal/doc-assets" ||
    pathname === "/api/portal/docs" ||
    pathname === "/api/portal/text" ||
    pathname === "/api/portal/search" ||
    pathname === "/api/portal/asset" ||
    pathname === "/api/portal/folder" ||
    pathname === "/api/portal/notes" ||
    pathname.startsWith("/api/portal/notes/") ||
    pathname === "/api/portal/favorites" ||
    pathname.startsWith("/api/portal/favorites/") ||
    pathname === "/api/portal/publish" ||
    pathname.startsWith("/api/portal/publish/") ||
    pathname === "/api/portal/storage" ||
    pathname.startsWith("/api/portal/storage/")
  )
}

function isLedgerOrSchedulePath(url) {
  if (typeof url !== "string") return false
  const pathname = url.split("?")[0].replace(/\/+$/, "") || "/"
  return (
    pathname === "/api/portal/ledger" ||
    pathname.startsWith("/api/portal/ledger/") ||
    pathname === "/api/portal/schedule" ||
    pathname.startsWith("/api/portal/schedule/")
  )
}

function isIdentityForwardPath(url) {
  return (
    isMessengerApiPath(url) ||
    isDecisionsPath(url) ||
    isTeamsPath(url) ||
    isPortalDocsPath(url) ||
    isLedgerOrSchedulePath(url)
  )
}

/**
 * 로그인 게이트가 넘긴 요청인지 확인한다(닫힌 쪽 기본값).
 * 비밀이 없거나, 믿는 출처가 아니거나, 비밀·계정 머리글이 맞지 않으면 사람 신원은 없다.
 * 게이트 비밀 머리글을 지우는 가드보다 먼저 불러야 한다.
 */
export function verifyMessengerGate(req, env = process.env) {
  verifiedAccounts.delete(req)
  if (isTeamsHeadlessPath(req?.url, req?.method)) return false
  if (!isIdentityForwardPath(req?.url)) return false
  const gateSecret = readGateSecret(env)
  if (!gateSecret) return false
  if (!isTrustedIdentityPeer(req.socket?.remoteAddress, env)) return false
  const secret = inspectSingleHeaderOnReq(req, GATE_SECRET_HEADER)
  if (!secret.present || !secret.valid || !verifyGateSecretValue(secret.value, gateSecret)) return false
  const account = inspectSingleHeaderOnReq(req, GATE_ACCOUNT_HEADER)
  if (!account.present || !account.valid || !ACCOUNT_KEY_RE.test(account.value ?? "")) return false
  // 표시 이름은 게이트가 덮어쓴 한 개만 받는다. 두 개 오면(브라우저 값이 남은 경우) 넘기지 않는다.
  const display = inspectSingleHeaderOnReq(req, DISPLAY_HEADER)
  verifiedAccounts.set(req, { account: account.value, display: display.present && display.valid ? display.value : null })
  return true
}

/** verifyMessengerGate 가 이 요청의 게이트 비밀·계정을 확인했는지. */
export function isMessengerGateVerified(req) {
  return verifiedAccounts.has(req)
}

/**
 * 쓰기 요청의 Origin 이 같은 호스트 또는 (확인된 요청에 한해) 앞단 프로토콜·공개 주소와 일치하는지 검사한다.
 * host·origin·x-forwarded-proto 는 단일 머리글 규칙(배열·쉼표·중복 키 거부)으로 읽는다.
 */
export function isAllowedMessengerOrigin(
  req,
  env = process.env,
  { socket = req?.socket, allowProxyOrigin = isMessengerGateVerified(req) } = {},
) {
  const hostHeader = inspectSingleHeaderOnReq(req, "host")
  const incomingOrigin = inspectSingleHeaderOnReq(req, "origin")
  if (!hostHeader.present || !hostHeader.valid || !hostHeader.value || !incomingOrigin.present || !incomingOrigin.valid || !incomingOrigin.value) {
    return false
  }
  const scheme = socket?.encrypted ? "https" : "http"
  const allowed = new Set([`${scheme}://${hostHeader.value}`])
  if (allowProxyOrigin) {
    const proto = inspectSingleHeaderOnReq(req, "x-forwarded-proto")
    if (proto.present && proto.valid && /^(http|https)$/.test(proto.value ?? "")) {
      allowed.add(`${proto.value}://${hostHeader.value}`)
    }
    try {
      if (env?.NAIA_DASHBOARD_PUBLIC_URL) {
        const publicUrl = new URL(env.NAIA_DASHBOARD_PUBLIC_URL)
        if (publicUrl.protocol === "http:" || publicUrl.protocol === "https:") {
          allowed.add(publicUrl.origin)
        }
      }
    } catch {}
  }
  return allowed.has(incomingOrigin.value)
}

/**
 * API 로 넘길 머리글을 메신저 길에 맞게 고친다. 다른 길은 건드리지 않는다.
 * 확인된 요청만 계정·표시 이름과 표시를 넘기고, 나머지는 사람 신원 머리글을 모두 지운다.
 * 표시 이름은 확인 때 읽은 값으로 다시 쓴다(앞단 게이트가 x-ax-user 를 덮어쓴다는 규약에 기댄다).
 */
export function applyMessengerIdentity(outHeaders, req, env = process.env) {
  const noteHeader = typeof env?.NAIA_NOTE_USER_HEADER === "string" ? env.NAIA_NOTE_USER_HEADER.trim().toLowerCase() : ""
  if (isTeamsHeadlessPath(req?.url, req?.method)) {
    for (const key of Object.keys(outHeaders)) {
      const lower = key.toLowerCase()
      if (
        lower === GATE_ACCOUNT_HEADER ||
        lower === MESSENGER_GATE_MARK_HEADER ||
        lower === DISPLAY_HEADER ||
        lower === "x-ax-role" ||
        (noteHeader && lower === noteHeader)
      ) {
        delete outHeaders[key]
      }
    }
    return
  }
  if (!isIdentityForwardPath(req?.url)) return
  const verified = verifiedAccounts.get(req)
  const portalDocs = isPortalDocsPath(req?.url)
  for (const key of Object.keys(outHeaders)) {
    const lower = key.toLowerCase()
    if (
      lower === GATE_ACCOUNT_HEADER ||
      lower === MESSENGER_GATE_MARK_HEADER ||
      lower === "x-ax-role" ||
      (!portalDocs && (lower === DISPLAY_HEADER || (!verified && noteHeader && lower === noteHeader)))
    ) {
      delete outHeaders[key]
    }
  }
  if (verified) {
    outHeaders[GATE_ACCOUNT_HEADER] = verified.account
    if (verified.display && !portalDocs) outHeaders[DISPLAY_HEADER] = verified.display
    outHeaders[MESSENGER_GATE_MARK_HEADER] = "1"
  }
}
