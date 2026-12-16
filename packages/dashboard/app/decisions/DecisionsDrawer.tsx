"use client"

import React, { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { Check, Copy, X } from "lucide-react"
import {
  decisionDocHref,
  decisionHref,
  fetchDecisions,
  formatDecisionTimestamp,
  isApprovalInvalidatedError,
  resolveDecisionItem,
  decisionStatusBadgeClass,
  displayDecisionId,
  notifyWorkspaceDecisionsChanged,
  postDecisionComment,
  withdrawDecisionItem,
  WORKSPACE_DECISIONS_CHANGED_EVENT,
  type DecisionAction,
  type DecisionItem,
  type DecisionKind,
  type DecisionsSnapshot,
} from "./decisions-client"
import { ApprovalCodeConfirm } from "./ApprovalCodeConfirm"
import { DecisionCommentForm } from "./DecisionCommentForm"
import { DecisionFullDetailSheet } from "./DecisionFullDetail"
import { copyTextToClipboard } from "../docs/clipboard"
import { extractApprovalCodesFromBody, extractApprovalSectionLines } from "../messages/messenger"
import { useT } from "../i18n/provider.tsx"

export function extractDecisionApprovalCode(item: DecisionItem): string | null {
  if (item.id.startsWith("channel-approval:")) {
    const code = item.id.slice("channel-approval:".length).trim()
    return code || null
  }
  if (item.kind === "approval" && item.decisionId) {
    const did = item.decisionId.trim()
    if (did.includes("/")) {
      const [plan, step] = did.split("/", 2)
      if (plan && step) return `${plan} ${step}`
    }
    if (/^[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4}$/.test(did)) {
      return did
    }
  }
  const detail = item.detail ?? ""
  const fromDetail = extractApprovalCodesFromBody(detail)
  if (fromDetail.length > 0) {
    if (
      fromDetail.length >= 2 &&
      /^PLAN-[A-Z0-9]{6}$/.test(fromDetail[0]!) &&
      /^STEP-[A-Z0-9]{6}$/.test(fromDetail[1]!)
    ) {
      return `${fromDetail[0]} ${fromDetail[1]}`
    }
    return fromDetail[0]!
  }
  // Fail closed: if detail declared an approval section header that was empty/placeholder,
  // do NOT fall back to item.title (avoids leaking superseded codes from title).
  if (extractApprovalSectionLines(detail).hasSection) return null
  const fromTitle = extractApprovalCodesFromBody(item.title ?? "")
  if (fromTitle.length > 0) return fromTitle[0]!
  return null
}

export type DecisionTabFilter = "" | "approval"

// Single approvals list: approval + publish + publish_review.
export const REVIEW_KINDS: readonly DecisionKind[] = ["approval", "publish", "publish_review"]

export function isReviewKind(kind: DecisionKind): boolean {
  return (REVIEW_KINDS as readonly string[]).includes(kind)
}

const TABS: { id: DecisionTabFilter; labelKey: "dec.tabAll" | "dec.tabApprovals" }[] = [
  { id: "", labelKey: "dec.tabAll" },
  { id: "approval", labelKey: "dec.tabApprovals" },
]

export function historyStatusLabel(status: DecisionItem["status"], t: (key: any) => string): string {
  switch (status) {
    case "approved":
      return t("dec.approve")
    case "rejected":
      return t("dec.reject")
    case "withdrawn":
      return t("dec.withdrawn")
    case "acknowledged":
      return t("dec.acknowledge")
    case "resolved":
      return t("dec.resolved")
    case "invalidated":
      return t("dec.invalidated")
    case "expired":
      return status
    default:
      return t("dec.pendingTab")
  }
}

export function kindBadgeClass(kind: DecisionKind): string {
  switch (kind) {
    case "approval":
      return "border-amber-700/70 bg-amber-950/60 text-amber-300"
    default:
      return "border-neutral-700 bg-neutral-900 text-neutral-300"
  }
}

export interface DecisionsDrawerProps {
  open: boolean
  onClose: () => void
  onChanged?: () => void
  initialSnapshot?: DecisionsSnapshot | null
  fetchFn?: typeof fetch
}

function DecisionRow({
  item,
  busy,
  onResolve,
  onChanged,
}: {
  item: DecisionItem
  busy: boolean
  onResolve: (id: string, action: DecisionAction, code?: string) => void
  onChanged?: () => void
}) {
  const t = useT()
  const [confirming, setConfirming] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const [idCopied, setIdCopied] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [commentOpen, setCommentOpen] = useState(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [withdrawError, setWithdrawError] = useState<string | null>(null)
  const href = decisionHref(item)
  const docLink = item.kind === "approval" ? decisionDocHref(item) : null
  const requestIso = item.createdAt ?? item.updatedAt
  const requestLabel = formatDecisionTimestamp(requestIso)
  const updatedLabel =
    item.updatedAt && item.createdAt && item.updatedAt !== item.createdAt
      ? formatDecisionTimestamp(item.updatedAt)
      : null
  const isExpandable = Boolean(item.detail && (item.detail.includes("\n") || item.detail.length > 100))
  const approvalCode = item.kind === "approval" ? extractDecisionApprovalCode(item) : null
  const displayId = item.displayId ?? displayDecisionId(item)
  const isPendingApproval = item.kind === "approval" && item.status === "pending"
  const handleCopyCode = async () => {
    if (!approvalCode) return
    const ok = await copyTextToClipboard(approvalCode)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }
  const handleCopyId = async () => {
    const ok = await copyTextToClipboard(displayId)
    if (ok) {
      setIdCopied(true)
      setTimeout(() => setIdCopied(false), 2000)
    }
  }
  const handleWithdraw = async () => {
    if (withdrawing) return
    setWithdrawing(true)
    setWithdrawError(null)
    const res = await withdrawDecisionItem(item.id)
    setWithdrawing(false)
    if (res.ok) {
      onChanged?.()
    } else {
      setWithdrawError(t("dec.withdrawFailed"))
    }
  }
  return (
    <div
      data-testid={`decision-row-${item.id}`}
      className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3 space-y-1.5"
    >
      <div className="flex items-center gap-1.5">
        <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[0.625rem] font-semibold ${kindBadgeClass(item.kind)}`}>
          {item.kind === "approval" ? t("dec.tabApprovals") : item.kind}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-white" title={item.title}>
          {item.title}
        </span>
        {requestLabel && (
          <time
            dateTime={requestIso ?? undefined}
            title={requestIso ?? undefined}
            data-testid={`decision-time-${item.id}`}
            className="shrink-0 text-xs font-medium text-neutral-300 tabular-nums"
          >
            {requestLabel}
          </time>
        )}
        {updatedLabel && (
          <time
            dateTime={item.updatedAt ?? undefined}
            title={item.updatedAt ?? undefined}
            data-testid={`decision-time-updated-${item.id}`}
            className="shrink-0 text-xs font-medium text-neutral-500 tabular-nums"
          >
            {`· ${updatedLabel}`}
          </time>
        )}
        {item.status === "withdrawn" && (
          <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[0.625rem] font-semibold ${decisionStatusBadgeClass(item.status)}`}>
            {t("dec.withdrawn")}
          </span>
        )}
      </div>
      {item.detail && (
        <div className="space-y-1">
          <p
            className={
              expanded
                ? "text-xs text-neutral-300 whitespace-pre-wrap break-words"
                : "text-xs text-neutral-400 line-clamp-3 whitespace-pre-wrap break-words"
            }
          >
            {item.detail}
          </p>
          {item.kind !== "approval" && isExpandable && (
            <button
              type="button"
              data-testid={`decision-expand-${item.id}`}
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="text-[0.6875rem] text-neutral-400 underline hover:text-neutral-200"
            >
              {expanded ? t("dec.collapseDetail") : t("dec.expandDetail")}
            </button>
          )}
        </div>
      )}
      {item.kind === "approval" && (
        <div>
          <button
            type="button"
            data-testid={`decision-full-detail-button-${item.id}`}
            onClick={() => setSheetOpen(true)}
            className="text-[0.6875rem] font-medium text-emerald-400 underline hover:text-emerald-300"
          >
            {t("dec.viewFullDetail")}
          </button>
        </div>
      )}
      {sheetOpen && item.kind === "approval" && (
        <DecisionFullDetailSheet
          item={item}
          approvalCode={approvalCode}
          busy={busy}
          onClose={() => setSheetOpen(false)}
          onResolve={onResolve}
          onChanged={onChanged}
        />
      )}
      {(approvalCode || displayId) && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {(() => {
            const primaryCode = approvalCode ?? displayId
            const showSecondaryId = Boolean(
              approvalCode && displayId && displayId.trim() !== approvalCode.trim(),
            )
            return (
              <>
                <button
                  type="button"
                  data-testid={approvalCode ? `decision-copy-code-${item.id}` : `decision-copy-id-${item.id}`}
                  title={approvalCode ? approvalCode : `${t("dec.copyId")}: ${displayId}`}
                  aria-label={approvalCode ? `${t("dec.copyId")}: ${approvalCode}` : `${t("dec.copyId")}: ${displayId}`}
                  onClick={() => void (approvalCode ? handleCopyCode() : handleCopyId())}
                  className="inline-flex items-center gap-1 rounded border border-amber-800/60 bg-amber-950/40 px-1.5 py-0.5 text-[0.6875rem] font-medium text-amber-200 hover:bg-amber-900/50"
                >
                  {(approvalCode ? copied : idCopied) ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      <span>{t("common.copied")} ✓</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span className="font-mono">{primaryCode}</span>
                    </>
                  )}
                </button>
                {showSecondaryId && (
                  <button
                    type="button"
                    data-testid={`decision-copy-id-${item.id}`}
                    title={t("dec.copyId")}
                    aria-label={`${t("dec.copyId")}: ${displayId}`}
                    onClick={() => void handleCopyId()}
                    className="inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-800 px-1.5 py-0.5 text-[0.6875rem] font-medium text-neutral-200 hover:bg-neutral-700 hover:text-white"
                  >
                    {idCopied ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        <span>{t("common.copied")} ✓</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>{displayId}</span>
                      </>
                    )}
                  </button>
                )}
              </>
            )
          })()}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {docLink &&
          (docLink.external ? (
            <a
              href={docLink.href}
              target="_blank"
              rel="noopener noreferrer"
              data-testid={`decision-doc-link-${item.id}`}
              className="text-[0.6875rem] text-emerald-400 underline hover:text-emerald-300"
              onClick={(e) => e.stopPropagation()}
            >
              {t("work.viewSource")}
            </a>
          ) : (
            <Link
              href={docLink.href}
              data-testid={`decision-doc-link-${item.id}`}
              className="text-[0.6875rem] text-emerald-400 underline hover:text-emerald-300"
              onClick={(e) => e.stopPropagation()}
            >
              {t("dec.openInDocs")}
            </Link>
          ))}
        {href && (
          <Link
            href={href}
            className="text-[0.6875rem] text-blue-400 underline hover:text-blue-300"
            onClick={(e) => e.stopPropagation()}
          >
            {t("dec.openInDocs")}
          </Link>
        )}
        {item.actor && <span className="text-[0.6875rem] text-neutral-500">{item.actor}</span>}
        <span className="ml-auto flex flex-wrap items-center gap-1.5">
          {item.kind === "publish_review" ? null : item.kind === "approval" ? (
            item.status === "pending" ? (
              <>
                <button
                  type="button"
                  data-testid={`decision-comment-toggle-${item.id}`}
                  onClick={() => setCommentOpen((v) => !v)}
                  className="rounded bg-neutral-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-2.5 sm:py-1 text-sm sm:text-[11px] font-medium text-white hover:bg-neutral-600"
                >
                  {t("dec.comment")}
                </button>
                <button
                  type="button"
                  data-testid={`decision-withdraw-${item.id}`}
                  disabled={busy || withdrawing}
                  onClick={() => void handleWithdraw()}
                  className="rounded bg-neutral-800 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-2.5 sm:py-1 text-sm sm:text-[11px] font-medium text-neutral-200 hover:bg-neutral-700 hover:text-white disabled:opacity-50"
                >
                  {t("dec.withdraw")}
                </button>
                <button
                  type="button"
                  data-testid={`decision-approve-${item.id}`}
                  disabled={busy}
                  onClick={() => setConfirming(true)}
                  className="rounded bg-emerald-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-2.5 sm:py-1 text-sm sm:text-[11px] font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                >
                  {t("dec.approve")}
                </button>
                <button
                  type="button"
                  data-testid={`decision-reject-${item.id}`}
                  disabled={busy}
                  onClick={() => onResolve(item.id, "reject")}
                  className="rounded bg-rose-800 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-2.5 sm:py-1 text-sm sm:text-[11px] font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  {t("dec.reject")}
                </button>
              </>
            ) : null
          ) : (
            item.status === "pending" && (
              <button
                type="button"
                data-testid={`decision-ack-${item.id}`}
                disabled={busy}
                onClick={() => onResolve(item.id, "acknowledge")}
                className="rounded bg-neutral-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-2.5 sm:py-1 text-sm sm:text-[11px] font-medium text-white hover:bg-neutral-600 disabled:opacity-50"
              >
                {t("dec.acknowledge")}
              </button>
            )
          )}
        </span>
      </div>
      {isPendingApproval && commentOpen && (
        <div className="pt-1">
          <DecisionCommentForm
            inputTestId={`decision-comment-input-${item.id}`}
            submitTestId={`decision-comment-submit-${item.id}`}
            onSubmit={async (text) => (await postDecisionComment(item.id, text)).ok}
          />
        </div>
      )}
      {isPendingApproval && withdrawError && (
        <p role="alert" className="text-xs text-rose-400">
          {withdrawError}
        </p>
      )}
      {confirming && item.kind === "approval" && (
        <ApprovalCodeConfirm
          expectedCode={approvalCode}
          busy={busy}
          testIdPrefix={`decision-${item.id}`}
          onConfirm={(code) => {
            setConfirming(false)
            onResolve(item.id, "approve", code)
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  )
}

export function DecisionsDrawer({ open, onClose, onChanged, initialSnapshot, fetchFn }: DecisionsDrawerProps) {
  const t = useT()
  const [tab, setTab] = useState<DecisionTabFilter>("")
  const [snapshot, setSnapshot] = useState<DecisionsSnapshot | null>(initialSnapshot ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    const res = await fetchDecisions(fetchFn)
    setLoading(false)
    if (res.ok) {
      setSnapshot(res.snapshot)
    } else {
      setError(t("dec.errLoadGeneric"))
    }
  }, [t, fetchFn])

  useEffect(() => {
    if (open && !initialSnapshot) {
      void refresh()
    }
  }, [open, initialSnapshot, refresh])

  useEffect(() => {
    if (!open || initialSnapshot) return
    if (typeof window === "undefined") return
    const onExternal = () => {
      void refresh()
    }
    window.addEventListener(WORKSPACE_DECISIONS_CHANGED_EVENT, onExternal)
    return () => window.removeEventListener(WORKSPACE_DECISIONS_CHANGED_EVENT, onExternal)
  }, [open, initialSnapshot, refresh])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [open, onClose])

  const handleResolve = useCallback(
    async (id: string, action: DecisionAction, code?: string) => {
      setBusyId(id)
      const res = await resolveDecisionItem(id, action, { fetchFn, code })
      setBusyId(null)
      if (res.ok) {
        await refresh()
        onChanged?.()
        notifyWorkspaceDecisionsChanged()
      } else if (isApprovalInvalidatedError(res)) {
        await refresh()
        onChanged?.()
        notifyWorkspaceDecisionsChanged()
        setError(t("dec.resolveInvalidated"))
      } else {
        setError(t("dec.resolveFailed"))
      }
    },
    [refresh, onChanged, t, fetchFn],
  )

  const reviewPending = useMemo(() => {
    const pending = snapshot?.pending ?? []
    return pending.filter((i) => isReviewKind(i.kind))
  }, [snapshot])
  const items = useMemo(() => {
    return tab ? reviewPending.filter((i) => i.kind === tab) : reviewPending
  }, [reviewPending, tab])
  const counts = useMemo(() => {
    return {
      all: reviewPending.length,
      approval: reviewPending.filter((i) => i.kind === "approval").length,
    }
  }, [reviewPending])
  const reviewHistory = useMemo(() => {
    const history = snapshot?.history ?? []
    const filtered = history.filter((i) => isReviewKind(i.kind))
    const byTab = tab ? filtered.filter((i) => i.kind === tab) : filtered
    return byTab.slice(0, 10)
  }, [snapshot, tab])

  if (!open) return null

  return (
    <div data-testid="decisions-drawer" role="dialog" aria-label={t("dec.title")} className="fixed inset-y-0 right-0 z-50 flex w-full max-w-sm flex-col border-l border-neutral-800 bg-neutral-950 shadow-2xl">
      <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
        <h2 className="text-sm font-semibold text-white">
          {t("dec.pendingTab")} ({reviewPending.length})
        </h2>
        <button
          type="button"
          data-testid="decisions-drawer-close"
          onClick={onClose}
          aria-label={t("common.close")}
          className="rounded p-1 text-neutral-400 hover:bg-neutral-900 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div role="tablist" aria-label={t("dec.pendingTab")} className="grid grid-cols-2 gap-1 border-b border-neutral-800 p-2">
        {TABS.map(({ id, labelKey }) => {
          const selected = tab === id
          const count = id === "" ? counts.all : counts[id]
          return (
            <button
              key={id || "all"}
              type="button"
              role="tab"
              aria-selected={selected}
              data-testid={`decisions-tab-${id || "all"}`}
              onClick={() => setTab(id)}
              className={`rounded px-1 py-1.5 text-xs transition-colors ${
                selected ? "bg-neutral-700 font-semibold text-white" : "text-neutral-400 hover:text-white"
              }`}
            >
              {t(labelKey)} ({count})
            </button>
          )
        })}
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {loading && <p className="py-6 text-center text-xs text-neutral-500">{t("dec.loading")}</p>}
        {error && (
          <div className="rounded bg-red-950/40 border border-red-900/60 p-2.5 text-xs text-red-300" role="alert">
            {error}
          </div>
        )}
        {!loading && !error && items.length === 0 && (
          <p className="py-6 text-center text-xs text-neutral-500">{t("dec.empty")}</p>
        )}
        {items.map((item) => (
          <DecisionRow
            key={item.id}
            item={item}
            busy={busyId === item.id}
            onResolve={handleResolve}
            onChanged={() => {
              void refresh()
              onChanged?.()
              notifyWorkspaceDecisionsChanged()
            }}
          />
        ))}
        {reviewHistory.length > 0 && (
          <section data-testid="decisions-drawer-history" aria-label={`${t("dec.historyTab")} (${reviewHistory.length})`}>
            <h3 className="px-1 pt-2 text-xs font-semibold text-neutral-400">
              {t("dec.historyTab")} ({reviewHistory.length})
            </h3>
            <div className="space-y-1.5 pt-1">
              {reviewHistory.map((item) => {
                const code = item.kind === "approval" ? extractDecisionApprovalCode(item) : null
                const stamp = formatDecisionTimestamp(item.updatedAt ?? item.createdAt)
                return (
                  <div
                    key={item.id}
                    data-testid={`decision-history-row-${item.id}`}
                    className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-2.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[0.625rem] font-semibold ${decisionStatusBadgeClass(item.status)}`}>
                        {historyStatusLabel(item.status, t)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm text-neutral-200" title={item.title}>
                        {item.title}
                      </span>
                      {stamp && (
                        <time
                          dateTime={item.updatedAt ?? item.createdAt ?? undefined}
                          className="shrink-0 text-xs text-neutral-500 tabular-nums"
                        >
                          {stamp}
                        </time>
                      )}
                    </div>
                    {code && (
                      <div className="pt-1">
                        <span className="inline-flex items-center rounded border border-amber-800/60 bg-amber-950/40 px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-amber-200">
                          {code}
                        </span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )}
      </div>

      <div className="border-t border-neutral-800 p-3">
        <Link
          href="/decisions"
          onClick={onClose}
          className="block rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2 text-center text-xs font-medium text-neutral-200 hover:bg-neutral-800 hover:text-white"
        >
          {t("dec.openFullPage")}
        </Link>
      </div>
    </div>
  )
}
