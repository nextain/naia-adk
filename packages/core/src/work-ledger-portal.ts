import {
  projectPublicLedgerItem,
  type WorkLedgerNormalizedItem,
  type WorkLedgerPublicItem,
} from "./work-ledger.js"

export { projectPublicLedgerItem, type WorkLedgerPublicItem }

/**
 * Portal-facing projection: the same DM-safe public fields for GET list
 * responses, POST creation responses, and both PATCH update responses, so no
 * portal route can leak `msg_id`, `quote`, or `note` free text.
 */
export function projectPortalLedgerItem(
  item: WorkLedgerNormalizedItem,
): WorkLedgerPublicItem {
  return projectPublicLedgerItem(item)
}

/** Portal list filtering: closed cards are hidden unless explicitly asked for. */
export function filterPortalLedgerItems(
  items: WorkLedgerNormalizedItem[],
  options: { includeClosed?: boolean; closedLimit?: number } = {},
): WorkLedgerNormalizedItem[] {
  const { includeClosed = false, closedLimit = 50 } = options
  if (includeClosed) {
    const openItems = items.filter((item) => item.status !== "done" && item.status !== "dropped")
    const closedItems = items
      .filter((item) => item.status === "done" || item.status === "dropped")
      .slice(0, Math.max(0, closedLimit))
    return [...openItems, ...closedItems]
  }
  return items.filter((item) => item.status !== "done" && item.status !== "dropped")
}
