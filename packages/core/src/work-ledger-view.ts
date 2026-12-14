import {
  isActiveWorkLedgerStatus,
  isTodoWorkLedgerStatus,
  type WorkLedgerNormalizedItem,
  type WorkLedgerStatus,
} from "./work-ledger.js"

export type { WorkLedgerNormalizedItem, WorkLedgerStatus }

/** Board "in progress" column: `open` cards with a worker plus `in_progress` cards. */
export function isInProgressViewStatus(status: string): boolean {
  return status === "open" || status === "in_progress"
}

/** Cards that render side-by-side with live threads without duplication. */
export function dedupeViewCardsAgainstThreads<T extends { id: string }>(
  cards: T[],
  liveThreadIds: Set<string> | string[],
): T[] {
  const seen = liveThreadIds instanceof Set ? liveThreadIds : new Set(liveThreadIds)
  return cards.filter((card) => !seen.has(card.id))
}

/** View-model grouping used by `WorkBoard` parallel rendering. */
export function groupLedgerItemsForView(
  items: WorkLedgerNormalizedItem[],
): {
  todo: WorkLedgerNormalizedItem[]
  inProgress: WorkLedgerNormalizedItem[]
  waitingHuman: WorkLedgerNormalizedItem[]
  reviewPending: WorkLedgerNormalizedItem[]
  interrupted: WorkLedgerNormalizedItem[]
  closed: WorkLedgerNormalizedItem[]
} {
  const todo: WorkLedgerNormalizedItem[] = []
  const inProgress: WorkLedgerNormalizedItem[] = []
  const waitingHuman: WorkLedgerNormalizedItem[] = []
  const reviewPending: WorkLedgerNormalizedItem[] = []
  const interrupted: WorkLedgerNormalizedItem[] = []
  const closed: WorkLedgerNormalizedItem[] = []
  for (const item of items) {
    if (item.status === "done" || item.status === "dropped") {
      closed.push(item)
      continue
    }
    if (item.status === "review_pending") {
      reviewPending.push(item)
      continue
    }
    if (item.status === "interrupted") {
      interrupted.push(item)
      continue
    }
    if (item.status === "waiting_human" || item.status === "escalated_human") {
      waitingHuman.push(item)
      continue
    }
    if (item.status === "in_progress" || (item.status === "open" && item.workerName)) {
      inProgress.push(item)
      continue
    }
    if (isTodoWorkLedgerStatus(item.status) || isActiveWorkLedgerStatus(item.status)) {
      todo.push(item)
      continue
    }
    todo.push(item)
  }
  return { todo, inProgress, waitingHuman, reviewPending, interrupted, closed }
}
