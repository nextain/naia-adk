"use client"

import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { Check, Copy } from "lucide-react"
import { copyTextToClipboard } from "../docs/clipboard"
import { DecisionCommentForm } from "./DecisionCommentForm"
import {
  decisionDocHref,
  decisionHref,
  decisionStatusBadgeClass,
  displayDecisionId,
  fetchDecisions,
  formatDecisionTimestamp,
  isApprovalInvalidatedError,
  postDecisionComment,
  resolveDecisionItem,
  withdrawDecisionItem,
  type DecisionAction,
  type DecisionItem,
  type DecisionsSnapshot,
} from "./decisions-client"
import { DecisionFullDetailSheet } from "./DecisionFullDetail"
import { ApprovalCodeConfirm } from "./ApprovalCodeConfirm"
import { extractDecisionApprovalCode } from "./DecisionsDrawer"
import { useT } from "../i18n/provider.tsx"

type MainTab = "pending" | "history"
type Category = "" | "approval"

const CATEGORIES: { id: Category; labelKey: "dec.tabAll" | "dec.tabApprovals" }[] = [
  { id: "", labelKey: "dec.tabAll" },
  { id: "approval", labelKey: "dec.tabApprovals" },
]

function statusLabel(status: DecisionItem["status"], t: (key: any) => string): string {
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

function statusBadgeClass(status: DecisionItem["status"]): string {
  return decisionStatusBadgeClass(status)
}

function DecisionsRow({
  item,
  highlight,
  busy,
  onResolve,
  onChanged,
}: {
  item: DecisionItem
  highlight: boolean
  busy: boolean
  onResolve: (id: string, action: DecisionAction, code?: string) => void
  onChanged?: () => void
}) {
  const t = useT()
  const [confirming, setConfirming] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [commentOpen, setCommentOpen] = useState(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [withdrawError, setWithdrawError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [idCopied, setIdCopied] = useState(false)
  const href = decisionHref(item)
  const docLink = item.kind === "approval" || item.kind === "work" ? decisionDocHref(item) : null
  const approvalCode = item.kind === "approval" ? extractDecisionApprovalCode(item) : null
  const displayId = item.displayId ?? displayDecisionId(item)
  const requestIso = item.createdAt ?? item.updatedAt
  const requestLabel = formatDecisionTimestamp(requestIso)
  const updatedLabel =
    item.updatedAt && item.createdAt && item.updatedAt !== item.createdAt
      ? formatDecisionTimestamp(item.updatedAt)
      : null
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
      data-highlight={highlight ? "true" : undefined}
      className={`rounded-lg border p-4 space-y-2 ${highlight ? "border-amber-500 bg-amber-950/20" : "border-neutral-800 bg-neutral-900/40"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[0.6875rem] font-semibold ${statusBadgeClass(item.status)}`}>
          {statusLabel(item.status, t)}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-white" title={item.title}>
          {item.title}
        </span>
        {requestLabel && (
          <time
            dateTime={requestIso ?? undefined}
            title={requestIso ?? undefined}
            data-testid={`decision-page-time-${item.id}`}
            className="shrink-0 text-xs font-medium text-neutral-300 tabular-nums"
          >
            {requestLabel}
            {updatedLabel ? ` · ${updatedLabel}` : ""}
          </time>
        )}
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
                className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-800/60 bg-amber-950/40 px-1.5 py-0.5 text-[0.6875rem] font-medium text-amber-200 hover:bg-amber-900/50"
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
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-neutral-700 bg-neutral-800 px-1.5 py-0.5 text-[0.6875rem] font-medium text-neutral-200 hover:bg-neutral-700 hover:text-white"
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
      {item.detail && <p className="text-xs text-neutral-400 break-words whitespace-pre-wrap">{item.detail}</p>}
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
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-neutral-500">
        <span>{item.kind}</span>
        {item.actor && <span>{item.actor}</span>}
        {item.method && <span className="font-mono">{item.method}</span>}
        {updatedLabel && <span className="tabular-nums">{updatedLabel}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {docLink &&
          (docLink.external ? (
            <a
              href={docLink.href}
              target="_blank"
              rel="noopener noreferrer"
              data-testid={`decision-doc-link-${item.id}`}
              className="text-xs text-emerald-400 underline hover:text-emerald-300"
            >
              {t("work.viewSource")}
            </a>
          ) : (
            <Link
              href={docLink.href}
              data-testid={`decision-doc-link-${item.id}`}
              className="text-xs text-emerald-400 underline hover:text-emerald-300"
            >
              {t("dec.openInDocs")}
            </Link>
          ))}
        {href && (
          <Link href={href} className="text-xs text-blue-400 underline hover:text-blue-300">
            {item.kind === "work" ? t("dec.viewWork") : t("dec.openInDocs")}
          </Link>
        )}
        {item.status === "pending" && item.kind !== "publish_review" && (
          <span className="ml-auto flex flex-wrap items-center gap-1.5">
            {item.kind === "approval" ? (
              <>
                <button
                  type="button"
                  data-testid={`decision-comment-toggle-${item.id}`}
                  onClick={() => setCommentOpen((v) => !v)}
                  className="rounded bg-neutral-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1 text-sm sm:text-xs font-medium text-white hover:bg-neutral-600"
                >
                  {t("dec.comment")}
                </button>
                <button
                  type="button"
                  data-testid={`decision-withdraw-${item.id}`}
                  disabled={busy || withdrawing}
                  onClick={() => void handleWithdraw()}
                  className="rounded bg-neutral-800 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1 text-sm sm:text-xs font-medium text-neutral-200 hover:bg-neutral-700 hover:text-white disabled:opacity-50"
                >
                  {t("dec.withdraw")}
                </button>
                <button
                  type="button"
                  data-testid={`decision-approve-${item.id}`}
                  disabled={busy}
                  onClick={() => setConfirming(true)}
                  className="rounded bg-emerald-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1 text-sm sm:text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                >
                  {t("dec.approve")}
                </button>
                <button
                  type="button"
                  data-testid={`decision-reject-${item.id}`}
                  disabled={busy}
                  onClick={() => onResolve(item.id, "reject")}
                  className="rounded bg-rose-800 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1 text-sm sm:text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  {t("dec.reject")}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onResolve(item.id, "acknowledge")}
                className="rounded bg-neutral-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1 text-sm sm:text-xs font-medium text-white hover:bg-neutral-600 disabled:opacity-50"
              >
                {t("dec.acknowledge")}
              </button>
            )}
          </span>
        )}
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
      {confirming && item.status === "pending" && item.kind === "approval" && (
        <ApprovalCodeConfirm
          expectedCode={approvalCode}
          busy={busy}
          testIdPrefix={`decision-page-${item.id}`}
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

function DecisionsInner() {
  const t = useT()
  const searchParams = useSearchParams()
  const focusItem = searchParams?.get("item") ?? null
  const [mainTab, setMainTab] = useState<MainTab>("pending")
  const [category, setCategory] = useState<Category>("")
  const [snapshot, setSnapshot] = useState<DecisionsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    const res = await fetchDecisions()
    setLoading(false)
    if (res.ok) setSnapshot(res.snapshot)
    else setError(t("dec.errLoadGeneric"))
  }, [t])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!focusItem || !snapshot) return
    setMainTab("pending")
    const el = document.querySelector(`[data-testid="decision-row-${CSS.escape(focusItem)}"]`)
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", behavior: "smooth" })
    }
  }, [focusItem, snapshot])

  const handleResolve = useCallback(
    async (id: string, action: DecisionAction, code?: string) => {
      setBusyId(id)
      const res = await resolveDecisionItem(id, action, { code })
      setBusyId(null)
      if (res.ok) {
        await refresh()
      } else if (isApprovalInvalidatedError(res)) {
        await refresh()
        setError(t("dec.resolveInvalidated"))
      } else {
        setError(t("dec.resolveFailed"))
      }
    },
    [refresh, t],
  )

  // Display only approval/publish/publish_review items from the compatible API response.
  const reviewKinds = useMemo(() => new Set(["approval", "publish", "publish_review"]), [])
  const list = useMemo(() => {
    const base = mainTab === "pending" ? (snapshot?.pending ?? []) : (snapshot?.history ?? [])
    const reviewOnly = base.filter((i) => reviewKinds.has(i.kind))
    const filtered = category ? reviewOnly.filter((i) => i.kind === category) : reviewOnly
    if (focusItem && mainTab === "pending") {
      return [...filtered].sort((a, b) => (a.id === focusItem ? -1 : b.id === focusItem ? 1 : 0))
    }
    return filtered
  }, [snapshot, mainTab, category, focusItem, reviewKinds])

  return (
    <main className="mx-auto max-w-3xl px-4 py-8 text-neutral-100">
      <h1 className="mb-1 text-2xl font-bold">{t("dec.title")}</h1>
      <p className="mb-4 text-xs text-neutral-500">{t("dec.openDoc")}</p>

      <div role="tablist" aria-label={t("dec.title")} className="mb-3 grid grid-cols-2 gap-1 rounded-lg border border-neutral-800 bg-neutral-900 p-1">
        {(
          [
            { id: "pending", label: t("dec.pendingTab"), count: (snapshot?.pending ?? []).filter((i) => reviewKinds.has(i.kind)).length },
            { id: "history", label: t("dec.historyTab"), count: (snapshot?.history ?? []).filter((i) => reviewKinds.has(i.kind)).length },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={mainTab === tab.id}
            data-testid={`decisions-main-tab-${tab.id}`}
            onClick={() => setMainTab(tab.id)}
            className={`rounded px-3 py-1.5 text-sm transition-colors ${
              mainTab === tab.id ? "bg-neutral-700 font-semibold text-white" : "text-neutral-400 hover:text-white"
            }`}
          >
            {tab.label} ({tab.count})
          </button>
        ))}
      </div>

      <div role="tablist" aria-label={t("dec.tabAll")} className="mb-4 flex flex-wrap gap-1.5">
        {CATEGORIES.map(({ id, labelKey }) => (
          <button
            key={id || "all"}
            type="button"
            role="tab"
            aria-selected={category === id}
            data-testid={`decisions-category-${id || "all"}`}
            onClick={() => setCategory(id)}
            className={`rounded-full border px-3 py-1 text-xs transition-colors ${
              category === id
                ? "border-blue-600 bg-blue-950/70 text-blue-200"
                : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-700"
            }`}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>

      {loading && <p className="py-8 text-center text-sm text-neutral-500">{t("dec.loading")}</p>}
      {error && (
        <div role="alert" className="mb-4 rounded border border-red-900/60 bg-red-950/40 p-3 text-sm text-red-300">
          {error}{" "}
          <button type="button" className="underline" onClick={() => void refresh()}>
            {t("dec.retry")}
          </button>
        </div>
      )}
      {!loading && !error && list.length === 0 && (
        <p className="py-8 text-center text-sm text-neutral-500">{t("dec.empty")}</p>
      )}
      <div className="space-y-3">
        {list.map((item) => (
          <DecisionsRow
            key={item.id}
            item={item}
            highlight={focusItem === item.id}
            busy={busyId === item.id}
            onResolve={handleResolve}
            onChanged={() => void refresh()}
          />
        ))}
      </div>
    </main>
  )
}

export default function DecisionsPage() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-3xl px-4 py-8 text-neutral-100" />}>
      <DecisionsInner />
    </Suspense>
  )
}
