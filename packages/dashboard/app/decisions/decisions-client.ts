// Unified decisions API client (single backend source of truth:
// `GET /api/portal/decisions`, `POST /api/portal/decisions/:id/resolve`).
// AI-team `open` todos stay on `/work`; only human-review items live here.

export type DecisionKind = "approval" | "note" | "work" | "publish" | "publish_review"
export type DecisionStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "acknowledged"
  | "resolved"
  | "expired"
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
  notes: number
  workWaits: number
  publish: number
}

export interface DecisionsSnapshot {
  pending: DecisionItem[]
  history: DecisionItem[]
  counts: DecisionCounts
  warnings: string[]
}

export const EMPTY_COUNTS: DecisionCounts = { total: 0, approvals: 0, notes: 0, workWaits: 0, publish: 0 }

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

export async function resolveDecisionItem(
  id: string,
  action: DecisionAction,
  opts: { comment?: string; code?: string; fetchFn?: typeof fetch } = {},
): Promise<{ ok: true; item: DecisionItem } | { ok: false; status: number; error: string }> {
  const fetchFn = opts.fetchFn ?? fetch
  try {
    const res = await fetchFn(`/api/portal/decisions/${encodeURIComponent(id)}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...(opts.comment ? { comment: opts.comment } : {}), ...(opts.code !== undefined ? { code: opts.code } : {}) }),
    })
    const json = (await res.json().catch(() => ({}))) as { item?: DecisionItem; error?: string }
    if (!res.ok || !json.item) return { ok: false, status: res.status, error: json.error ?? `resolve ${res.status}` }
    return { ok: true, item: json.item }
  } catch {
    return { ok: false, status: 0, error: "resolve network" }
  }
}

export function countsOf(items: DecisionItem[]): DecisionCounts {
  const counts = { ...EMPTY_COUNTS, total: items.length }
  for (const item of items) {
    if (item.kind === "approval") counts.approvals += 1
    else if (item.kind === "note") counts.notes += 1
    else if (item.kind === "work") counts.workWaits += 1
    else counts.publish += 1
  }
  return counts
}

export function groupDecisionsByKind(items: DecisionItem[]): Record<DecisionKind, DecisionItem[]> {
  const groups: Record<DecisionKind, DecisionItem[]> = { approval: [], note: [], work: [], publish: [], publish_review: [] }
  for (const item of items) {
    const group = groups[item.kind] ?? groups.publish
    group.push(item)
  }
  return groups
}

export function workCardHref(item: DecisionItem): string {
  const parsePair = (raw: string): { role: string; cardId: string } | null => {
    const sep = raw.indexOf(":")
    if (sep <= 0 || sep >= raw.length - 1) return null
    const role = raw.slice(0, sep).trim()
    const cardId = raw.slice(sep + 1).trim()
    return role && cardId ? { role, cardId } : null
  }
  const fromId = item.id.startsWith("work:") ? parsePair(item.id.slice("work:".length)) : null
  const pair = fromId ?? parsePair(item.decisionId ?? "")
  if (!pair) return "/work"
  return `/work?tab=detail&role=${encodeURIComponent(pair.role)}&card=${encodeURIComponent(pair.cardId)}`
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

// Deep link for an item: doc notes open in `/docs`, work waits in individual `/work` cards.
export function decisionHref(item: DecisionItem): string | null {
  if (item.kind === "note" && item.source && item.path) {
    return `/docs?source=${encodeURIComponent(item.source)}&path=${encodeURIComponent(item.path)}`
  }
  if (item.kind === "work") {
    return workCardHref(item)
  }
  // 게시 확인 항목은 서버가 계산한 /docs 딥링크(요청판 바로 열기)를 그대로 쓴다.
  if ((item.kind === "publish" || item.kind === "publish_review") && item.url) {
    return item.url
  }
  return null
}

export function workDecisionId(role: string, id: string): string {
  return `work:${role}:${id}`
}
