"use client"

import React, { useEffect, useState } from "react"
import { fetchDecisions, notifyWorkspaceDecisionsChanged, WORKSPACE_DECISIONS_CHANGED_EVENT } from "./decisions-client"
import { DecisionsDrawer } from "./DecisionsDrawer"
import { formatMessage } from "../i18n/index.ts"
import { useT } from "../i18n/provider.tsx"

// Single amber approvals badge (`결재/확인 N`) + right-side quick drawer.
// Hidden when `count === null || count === 0`; shown only when `count > 0`.
// `initialCount` is a test seam: when set, no network fetch runs on mount.
export function DecisionsBadge({ initialCount }: { initialCount?: number | null }) {
  const t = useT()
  const [count, setCount] = useState<number | null>(initialCount ?? null)
  const [open, setOpen] = useState(false)

  const refresh = () => {
    fetchDecisions()
      .then((res) => {
        if (res.ok) {
          setCount(res.snapshot.pending.filter((item) =>
            item.kind === "approval" || item.kind === "publish" || item.kind === "publish_review",
          ).length)
        }
        else setCount(null)
      })
      .catch(() => setCount(null))
  }

  useEffect(() => {
    if (initialCount !== undefined) return
    refresh()
    const timer = setInterval(refresh, 60000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (initialCount !== undefined) return
    if (typeof window === "undefined") return
    const onExternal = () => refresh()
    window.addEventListener(WORKSPACE_DECISIONS_CHANGED_EVENT, onExternal)
    return () => window.removeEventListener(WORKSPACE_DECISIONS_CHANGED_EVENT, onExternal)
  }, [initialCount])

  return (
    <>
      {count !== null && count > 0 && (
        <button
          type="button"
          data-testid="decisions-badge"
          onClick={() => setOpen(true)}
          aria-label={formatMessage(t("nav.reviewBadge"), { count })}
          title={t("nav.reviewTitle")}
          aria-expanded={open}
          className="whitespace-nowrap px-2 sm:px-3 py-1 sm:py-1.5 rounded-md text-[12px] sm:text-sm font-medium transition-colors bg-amber-600 text-white hover:bg-amber-500"
        >
          {formatMessage(t("nav.reviewBadge"), { count })}
        </button>
      )}
      <DecisionsDrawer
        open={open}
        onClose={() => setOpen(false)}
        onChanged={() => {
          refresh()
          notifyWorkspaceDecisionsChanged()
        }}
      />
    </>
  )
}
