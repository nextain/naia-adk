// Unified decisions API client (single backend source of truth:
// `GET /api/portal/decisions`, `POST /api/portal/decisions/:id/resolve`).
// The inbox displays approvals and publish reviews; legacy work items are filtered out.

export type DecisionKind = "approval" | "work" | "publish" | "publish_review"
export type DecisionStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "withdrawn"
  | "acknowledged"
  | "resolved"
  | "expired"
  | "invalidated"
export type DecisionAction = "approve" | "reject" | "acknowledge"

export interface DecisionAttachment {
  id: string
  name: string
  mime: string
  size: number
}

export interface DecisionItem {
  id: string
  decisionId: string
  /** Stable human-facing id for copy/share (`MAIL-*`, `PLAN-* *`, `DEC-*`, `PUB-*`). */
  displayId?: string | null
  kind: DecisionKind
  status: DecisionStatus
  title: string
  detail: string | null
  /** Untruncated request text for approval items (list `detail` stays short). */
  fullDetail?: string | null
  /** Messenger attachments of the approval request message. */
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
  warnings: string[]
}

export const EMPTY_COUNTS: DecisionCounts = { total: 0, approvals: 0, workWaits: 0, publish: 0 }

export async function fetchDecisions(
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; snapshot: DecisionsSnapshot } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetchFn("/api/portal/decisions", { cache: "no-store" })
    if (!res.ok) return { ok: false, status: res.status, error: `decisions ${res.status}` }
    const json = (await res.json()) as Partial<DecisionsSnapshot>
    return {
      ok: true,
      snapshot: {
        pending: Array.isArray(json.pending) ? json.pending : [],
        history: Array.isArray(json.history) ? json.history : [],
        counts: { ...EMPTY_COUNTS, ...(json.counts ?? {}) },
        warnings: Array.isArray(json.warnings) ? json.warnings.filter((w): w is string => typeof w === "string") : [],
      },
    }
  } catch {
    return { ok: false, status: 0, error: "decisions network" }
  }
}

export type ResolveDecisionResult =
  | { ok: true; item: DecisionItem }
  | { ok: false; status: number; error: string; code?: string }

export function decisionStatusBadgeClass(status: DecisionStatus): string {
  switch (status) {
    case "approved":
    case "resolved":
    case "acknowledged":
      return "border-emerald-800/70 bg-emerald-950/60 text-emerald-300"
    case "rejected":
      return "border-rose-700/70 bg-rose-950/60 text-rose-300"
    case "withdrawn":
      return "border-neutral-600 bg-neutral-900/60 text-neutral-300"
    case "invalidated":
      return "border-red-700/70 bg-red-950/60 text-red-300"
    case "expired":
      return "border-neutral-700 bg-neutral-900 text-neutral-400"
    default:
      return "border-amber-700/70 bg-amber-950/60 text-amber-300"
  }
}

/**
 * Concise request timestamp for approval cards: `MM/DD HH:mm` (24h).
 * Uses `Asia/Seoul` so SSR and browser renders agree; returns `null`
 * for null/undefined/empty/invalid inputs.
 */
export function formatDecisionTimestamp(iso: string | null | undefined, locale?: "ko" | "en"): string | null {
  void locale
  if (typeof iso !== "string") return null
  const trimmed = iso.trim()
  if (!trimmed) return null
  const dt = new Date(trimmed)
  if (!Number.isFinite(dt.getTime())) return null
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(dt)
  const map: Record<string, string> = {}
  for (const part of parts) {
    map[part.type] = part.value
  }
  if (!map.month || !map.day || !map.hour || !map.minute) return null
  const hour = map.hour === "24" ? "00" : map.hour
  return `${map.month}/${map.day} ${hour}:${map.minute}`
}

/**
 * Stable human-facing decision id, kept identical to the server value.
 * Approval code when present (pair ids read `PLAN/STEP` as `PLAN STEP`);
 * otherwise `DEC-<last-8>` for `approval:*`, `PUB-<first-8>` for publish keys.
 */
export function displayDecisionId(item: Pick<DecisionItem, "id" | "decisionId" | "kind">): string {
  const did = (item.decisionId ?? "").trim()
  if (item.kind === "approval" && did) return did.replace("/", " ")
  if (item.id.startsWith("publish:")) {
    return `PUB-${item.id.slice("publish:".length, "publish:".length + 8).toUpperCase()}`
  }
  const tail = item.id.includes(":") ? item.id.slice(item.id.lastIndexOf(":") + 1) : item.id
  return `DEC-${tail.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(-8)}`
}

export function isApprovalInvalidatedError(
  res: ResolveDecisionResult | { status?: number; error?: string; code?: string },
): boolean {
  if (!("status" in res) || res.status !== 409) return false
  const text = `${"code" in res && res.code ? res.code : ""} ${"error" in res && res.error ? res.error : ""}`
  return /\bAPPROVAL_INVALIDATED\b/.test(text)
}

export async function resolveDecisionItem(
  id: string,
  action: DecisionAction,
  opts: { comment?: string; code?: string; fetchFn?: typeof fetch } = {},
): Promise<ResolveDecisionResult> {
  const fetchFn = opts.fetchFn ?? fetch
  try {
    const res = await fetchFn(`/api/portal/decisions/${encodeURIComponent(id)}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...(opts.comment ? { comment: opts.comment } : {}), ...(opts.code !== undefined ? { code: opts.code } : {}) }),
    })
    const json = (await res.json().catch(() => ({}))) as { item?: DecisionItem; error?: string; code?: string }
    if (!res.ok || !json.item) {
      return {
        ok: false,
        status: res.status,
        error: json.error ?? json.code ?? `resolve ${res.status}`,
        ...(json.code ? { code: json.code } : {}),
      }
    }
    return { ok: true, item: json.item }
  } catch {
    return { ok: false, status: 0, error: "resolve network" }
  }
}

export type PostDecisionCommentResult =
  | { ok: true; item: DecisionItem }
  | { ok: false; status: number; error: string }

async function postDecisionAction(
  id: string,
  action: "comment" | "withdraw",
  payload: Record<string, unknown>,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<PostDecisionCommentResult> {
  const fetchFn = opts.fetchFn ?? fetch
  try {
    const res = await fetchFn(`/api/portal/decisions/${encodeURIComponent(id)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    const json = (await res.json().catch(() => ({}))) as { item?: DecisionItem; error?: string }
    if (!res.ok || !json.item) {
      return { ok: false, status: res.status, error: json.error ?? `${action} ${res.status}` }
    }
    return { ok: true, item: json.item }
  } catch {
    return { ok: false, status: 0, error: `${action} network` }
  }
}

export async function postDecisionComment(
  id: string,
  comment: string,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<PostDecisionCommentResult> {
  return postDecisionAction(id, "comment", { comment }, opts)
}

export async function withdrawDecisionItem(
  id: string,
  reason?: string,
  opts: { fetchFn?: typeof fetch } = {},
): Promise<PostDecisionCommentResult> {
  return postDecisionAction(id, "withdraw", reason ? { reason } : {}, opts)
}

// Cross-surface refresh bus: dispatched after any approval resolve (drawer,
// WorkspaceDrawer 결재 tab, inline message button, chat SSE `approval` event)
// so every open decisions surface refreshes immediately without manual reload.
export const WORKSPACE_DECISIONS_CHANGED_EVENT = "naia:decisions-changed"

export function notifyWorkspaceDecisionsChanged(): void {
  try {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(WORKSPACE_DECISIONS_CHANGED_EVENT))
    }
  } catch {
    // never break approval flows on event dispatch
  }
}

export function decisionDocHref(item: DecisionItem): { href: string; external: boolean } | null {
  if (item.source && item.path) {
    return {
      href: `/docs?source=${encodeURIComponent(item.source)}&path=${encodeURIComponent(item.path)}`,
      external: false,
    }
  }
  if (typeof item.url === "string") {
    const u = item.url.trim()
    if (u.startsWith("/") && !u.startsWith("//")) {
      return { href: u, external: false }
    }
    if (/^https?:\/\//i.test(u)) {
      return { href: u, external: true }
    }
  }
  return null
}

// Publish reviews use their server-provided document URL.
export function decisionHref(item: DecisionItem): string | null {
  // 게시 확인 항목은 서버가 계산한 /docs 딥링크(요청판 바로 열기)를 그대로 쓴다.
  if ((item.kind === "publish" || item.kind === "publish_review") && item.url) {
    return item.url
  }
  return null
}
