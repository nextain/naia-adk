import type { WorkLedgerStatus } from "./work-ledger.js"

export type { WorkLedgerStatus }

/** Card kinds stored at creation time (`ledger.mjs add --card-kind`). */
export type WorkLedgerCardKind = "task_worker" | "review_worker" | "manual"

export const VALID_WORK_LEDGER_CARD_KINDS = new Set<WorkLedgerCardKind>([
  "task_worker",
  "review_worker",
  "manual",
])

export function isValidWorkLedgerCardKind(value: unknown): value is WorkLedgerCardKind {
  return (
    value === "task_worker" || value === "review_worker" || value === "manual"
  )
}

export interface WorkLedgerWriteCard {
  id: string
  status: string
  card_kind?: unknown
  require_review?: unknown
  current_attempt_id?: unknown
  completion_scope?: unknown
}

/**
 * Infer the stored card kind for cards created before `--card-kind` existed:
 * `w-rv-*` workers are review workers, other `w-*` workers are task workers
 * with review required; anything else is manual.
 */
export function inferWorkLedgerCardKind(card: {
  card_kind?: unknown
  worker?: { name?: unknown } | null
  id?: unknown
}): WorkLedgerCardKind {
  if (isValidWorkLedgerCardKind(card.card_kind)) return card.card_kind
  const name = typeof card.worker?.name === "string" ? card.worker.name : ""
  if (name.startsWith("w-rv-")) return "review_worker"
  if (name.startsWith("w-")) return "task_worker"
  const id = typeof card.id === "string" ? card.id : ""
  if (id.startsWith("w-rv-")) return "review_worker"
  if (id.startsWith("w-")) return "task_worker"
  return "manual"
}

/** Whether this card must present a verified verdict receipt before `done`. */
export function requiresReviewVerdict(card: WorkLedgerWriteCard): boolean {
  return inferWorkLedgerCardKind(card) === "task_worker" && card.require_review !== false
}

export interface ReviewReceipt {
  role?: unknown
  card_id?: unknown
  attempt_id?: unknown
  scope_mode?: unknown
}

/** Narrow `done` gate for `task_worker` cards with `require_review === true`. */
export function canCloseAsDone(
  card: WorkLedgerWriteCard,
  receipt: ReviewReceipt | null | undefined,
): { ok: true } | { ok: false; code: string; message: string } {
  const kind = inferWorkLedgerCardKind(card)
  if (kind === "task_worker" && card.require_review !== false) {
    if (!receipt) {
      return {
        ok: false,
        code: "REVIEW_REQUIRED",
        message: `card ${card.id} is a require_review task_worker: a verified verdict receipt is required before done`,
      }
    }
    if (
      receipt.card_id !== card.id ||
      (card.current_attempt_id != null && receipt.attempt_id !== card.current_attempt_id)
    ) {
      return {
        ok: false,
        code: "REVIEW_REQUIRED",
        message: `card ${card.id}: verdict receipt does not match this card/attempt`,
      }
    }
    return { ok: true }
  }
  return { ok: true }
}

/** Status to move to when a `done` close is refused for a missing receipt. */
export function refusedDoneFallbackStatus(): WorkLedgerStatus {
  return "review_pending"
}
