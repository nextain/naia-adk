"use client"

import React, { useEffect, useMemo, useRef, useState } from "react"
import { DashboardLink as Link } from "../components/LinkContext.tsx"
import { ExternalLink, FileText, Plus, RefreshCw, AlertTriangle } from "../components/icons.tsx"
import {
  createPortalWorkItem,
  detailStatusFilters,
  effectiveLedgerStatus,
  filterLedgerCards,
  formatDueLabel,
  isProcessingWorkerItem,
  isReservedLedgerStem,
  isSafeHttpUrl,
  ledgerStatusLabel,
  makeClientRequestId,
  normalizeWorkTask,
  splitSummaryColumns,
  summarizeLedgerCards,
  summarizeRoles,
  workBoardTabs,
  type DetailStatusFilter,
  type LedgerCardItem,
  type LedgerPayload,
  type LedgerScheduleScope,
  type LedgerScheduleType,
  type LedgerStatus,
  type WorkBoardTab,
} from "./work-ledger-view.ts"
import { formatMessage, tFor } from "../i18n/index.ts"
import { LedgerCardView, ResultLinksListView, statusBadgeClass, type RenderLedgerLink } from "./LedgerCardView.tsx"
import { useLocale, useOptionalLocale, useT } from "../i18n/provider.tsx"

export interface WorkBoardProps {
  status: "loading" | "ready" | "error"
  ledger: LedgerPayload | null
  hasBoard: boolean | null
  initialTab?: WorkBoardTab
  initialRole?: string
  initialCardId?: string
  initialDetailStatus?: DetailStatusFilter
  initialOverdueOnly?: boolean
  initialQuery?: string
  focusTaskId?: string | null
  nowMs?: number
  onRefresh?: () => void
  renderLink?: RenderLedgerLink
  fetchFn?: typeof fetch
  initialAddOpen?: boolean
}

const nextLink: RenderLedgerLink = ({ href, className, testId, children }) => (
  <Link href={href} data-testid={testId} className={className}>{children}</Link>
)

export { statusBadgeClass }

export function ResultLinksList({
  item,
  locale: localeProp,
  renderLink = nextLink,
}: {
  item: LedgerCardItem
  locale?: Parameters<typeof tFor>[0]
  renderLink?: RenderLedgerLink
}) {
  const ctxLocale = useOptionalLocale()
  return <ResultLinksListView item={item} locale={ctxLocale ?? localeProp ?? "ko"} renderLink={renderLink} />
}

function LedgerCard({
  item,
  nowMs,
  locale,
  highlighted = false,
  renderLink = nextLink,
}: {
  item: LedgerCardItem
  nowMs?: number
  locale: Parameters<typeof tFor>[0]
  highlighted?: boolean
  renderLink?: RenderLedgerLink
}) {
  return <LedgerCardView item={item} nowMs={nowMs} locale={locale} highlighted={highlighted} renderLink={renderLink} />
}

export function WorkBoard({
  status,
  ledger,
  hasBoard,
  initialTab = "summary",
  initialRole = "",
  initialCardId = "",
  initialDetailStatus,
  initialOverdueOnly = false,
  initialQuery = "",
  focusTaskId = null,
  nowMs,
  onRefresh,
  renderLink = nextLink,
  fetchFn = fetch,
  initialAddOpen = false,
}: WorkBoardProps) {
  const safeFocusTask = normalizeWorkTask(focusTaskId)
  const [activeTab, setActiveTab] = useState<WorkBoardTab>(initialTab)
  const [selectedRole, setSelectedRole] = useState<string>(initialRole)
  const [detailStatus, setDetailStatus] = useState<DetailStatusFilter>(
    initialDetailStatus ?? (initialCardId ? "all" : "todo"),
  )
  const [overdueOnly, setOverdueOnly] = useState<boolean>(initialOverdueOnly)
  const [query, setQuery] = useState<string>(initialQuery || safeFocusTask || "")
  const [dismissedFocus, setDismissedFocus] = useState<boolean>(false)
  const [addOpen, setAddOpen] = useState<boolean>(initialAddOpen)
  const [addTitle, setAddTitle] = useState<string>("")
  const [addResultLinks, setAddResultLinks] = useState<string>("")
  const [addRole, setAddRole] = useState<string>(initialRole)
  const [addScope, setAddScope] = useState<LedgerScheduleScope>("agent")
  const [addType, setAddType] = useState<LedgerScheduleType>("once")
  const [addDue, setAddDue] = useState<string>("")
  const [addEvery, setAddEvery] = useState<"day" | "week" | "month">("day")
  const [addTime, setAddTime] = useState<string>("09:00")
  const [adding, setAdding] = useState<boolean>(false)
  const [addError, setAddError] = useState<string | null>(null)
  const addIdempotencyKeyRef = useRef<string | null>(null)
  const activeFocusTask = !dismissedFocus ? safeFocusTask : null
  const locale = useLocale()
  const t = useT()
  const tabs = workBoardTabs(locale)
  const statusFilters = detailStatusFilters(locale)

  const items = useMemo(
    () => (ledger?.items ?? []).filter((item) => !isReservedLedgerStem(item.role)),
    [ledger?.items],
  )
  const configuredRoles = useMemo(
    () => (ledger?.roles ?? []).filter((r) => typeof r === "string" && r.trim().length > 0 && !isReservedLedgerStem(r)),
    [ledger?.roles],
  )
  const roleBuckets = useMemo(
    () => summarizeRoles(items, configuredRoles, locale),
    [items, configuredRoles, locale],
  )
  const availableRoles = useMemo(
    () => (configuredRoles.length > 0 ? configuredRoles : roleBuckets.map((rb) => rb.role)),
    [configuredRoles, roleBuckets],
  )
  const summaryColumns = useMemo(
    () => splitSummaryColumns(items, { role: selectedRole, overdueOnly, query, recentDoneLimit: 20, locale }),
    [items, selectedRole, overdueOnly, query, locale],
  )
  const detailItems = useMemo(
    () => filterLedgerCards(items, { role: selectedRole, statusFilter: detailStatus, overdueOnly, query, locale }),
    [items, selectedRole, detailStatus, overdueOnly, query, locale],
  )
  const boardSummary = useMemo(
    () => (items.length > 0 ? summarizeLedgerCards(items) : (ledger?.summary ?? summarizeLedgerCards([]))),
    [items, ledger?.summary],
  )

  useEffect(() => {
    if (!initialCardId || status !== "ready" || typeof document === "undefined") return
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(initialCardId)
        : initialCardId.replace(/["\\]/g, "\\$&")
    const el =
      document.querySelector(`[data-testid="ledger-card-${escaped}"]`) ??
      document.querySelector(`[data-testid="detail-row-${escaped}"]`)
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" })
    }
  }, [initialCardId, status, activeTab, detailItems.length])

  if (status === "loading") {
    return (
      <div data-testid="work-loading" className="py-12 text-center text-sm text-neutral-400">
        {t("work.loading")}
      </div>
    )
  }

  if (status === "error") {
    return (
      <div data-testid="work-error" className="p-6 rounded-lg border border-red-900/60 bg-red-950/30 text-sm text-red-300 space-y-3">
        <p>{t("work.loadFailed")}</p>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded border border-red-800 px-3 py-1.5 text-xs hover:bg-red-950"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {t("work.reload")}
          </button>
        )}
      </div>
    )
  }

  // 장부 설정이 없는 서버는 옛 작업보드 화면 그대로 띄운다.
  if (!ledger || !ledger.configured) {
    return (
      <iframe
        src="/board/index.html"
        title={t("work.legacyBoardTitle")}
        data-testid="legacy-board-iframe"
        className="fixed inset-x-0 top-14 h-[calc(100dvh-3.5rem)] w-full border-0 bg-neutral-950"
      />
    )
  }

  const summary = boardSummary
  const maxSubagents = ledger.maxSubagents ?? null
  const liveThreads = ledger.liveThreads ?? []
  const filteredLiveThreads = selectedRole
    ? liveThreads.filter((th) => th.role === selectedRole)
    : liveThreads
  const filteredProcessingItems = selectedRole
    ? items.filter((item) => item.role === selectedRole && (isProcessingWorkerItem(item) || item.status === "in_progress" || item.status === "review_pending"))
    : items.filter((item) => isProcessingWorkerItem(item) || item.status === "in_progress" || item.status === "review_pending")
  const renderedProcessingItems = filteredProcessingItems.filter((item) =>
    !filteredLiveThreads.some((thread) => thread.role === item.role && (thread.id === item.id || thread.parentId === item.id || thread.id === `${item.id}:drive`)),
  )
  const processingCount =
    filteredLiveThreads.length > 0
      ? filteredLiveThreads.length + renderedProcessingItems.length
      : renderedProcessingItems.length
  const waitingCount = summary.waiting_human + summary.escalated_human

  return (
    <div data-testid="work-ledger-board" className="space-y-5">
      {/* 상단 제목 및 요약 지표 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-2xl font-bold text-white">{t("work.title")}</h1>
            <span className="rounded-full border border-neutral-700 bg-neutral-900 px-2.5 py-0.5 text-xs text-neutral-300">
              {t("work.readOnlyBadge")}
            </span>
          </div>
          <p className="text-xs text-neutral-400 mt-1">
            {t("work.desc")}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {availableRoles.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setAddOpen((v) => !v)
                setAddError(null)
              }}
              data-testid="work-add-toggle"
              className="inline-flex items-center gap-1.5 rounded-md border border-blue-700/80 bg-blue-950/60 px-3 py-1.5 text-xs font-medium text-blue-100 hover:bg-blue-900/60 transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              {locale === "en" ? "New Work" : "작업 등록"}
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              data-testid="work-refresh-btn"
              className="inline-flex items-center gap-1.5 rounded-md border border-neutral-800 bg-neutral-900 px-3 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-800 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {t("work.refresh")}
            </button>
          )}
        </div>
      </div>

      {/* 새 작업 카드 등록 폼 */}
      {addOpen && availableRoles.length > 0 && (
        <form
          data-testid="work-add-form"
          className="rounded-lg border border-neutral-800 bg-neutral-900/70 p-4 space-y-2.5 text-xs"
          onSubmit={async (e) => {
            e.preventDefault()
            if (adding) return
            const title = addTitle.trim()
            if (!title) {
              setAddError(locale === "en" ? "Title is required." : "작업 제목을 입력해 주세요.")
              return
            }
            const targetRole = addRole || selectedRole || availableRoles[0] || ""
            if (!targetRole) {
              setAddError(locale === "en" ? "Role is required." : "담당 에이전트를 선택해 주세요.")
              return
            }
            setAdding(true)
            setAddError(null)
            const idempotencyKey = addIdempotencyKeyRef.current ?? makeClientRequestId("work")
            addIdempotencyKeyRef.current = idempotencyKey
            try {
              const res = await createPortalWorkItem(
                {
                  role: targetRole,
                  title,
                  resultLinks: addResultLinks,
                  scheduleScope: addScope,
                  scheduleType: addType,
                  due: addType === "once" && addDue ? `${addDue}T00:00:00.000Z` : null,
                  recurrence: addType === "recurring" ? { every: addEvery, time: addTime, timezone: "Asia/Seoul" } : null,
                },
                { fetchFn, idempotencyKey },
              )
              if (!res.ok) {
                setAddError("error" in res ? res.error : "Failed")
                return
              }
              addIdempotencyKeyRef.current = null
              setAddTitle("")
              setAddResultLinks("")
              setAddDue("")
              setAddOpen(false)
              onRefresh?.()
            } finally {
              setAdding(false)
            }
          }}
        >
          <div className="font-semibold text-neutral-100">
            {locale === "en" ? "Create Work Card" : "새 작업 카드 등록"}
          </div>
          <input
            type="text"
            data-testid="work-add-title"
            value={addTitle}
            onChange={(e) => {
              setAddTitle(e.target.value)
              addIdempotencyKeyRef.current = null
            }}
            placeholder={locale === "en" ? "Work card title" : "작업 카드 제목"}
            className="w-full rounded border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100 placeholder:text-neutral-500 focus:border-neutral-500 focus:outline-none"
          />
          <textarea
            aria-label={locale === "en" ? "Result links" : "결과 링크"}
            data-testid="work-add-result-links"
            rows={2}
            value={addResultLinks}
            onChange={(e) => {
              setAddResultLinks(e.target.value)
              addIdempotencyKeyRef.current = null
            }}
            placeholder={locale === "en" ? "Result links, one per line" : "결과 링크를 한 줄에 하나씩 입력"}
            className="w-full rounded border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100 placeholder:text-neutral-500 focus:border-neutral-500 focus:outline-none"
          />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <select
              aria-label={locale === "en" ? "Assignee role" : "담당 역할"}
              data-testid="work-add-role"
              value={addRole || selectedRole || availableRoles[0] || ""}
              onChange={(e) => {
                setAddRole(e.target.value)
                addIdempotencyKeyRef.current = null
              }}
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-100"
            >
              {availableRoles.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
            <select
              aria-label={locale === "en" ? "Schedule scope" : "일정 범위"}
              data-testid="work-add-scope"
              value={addScope}
              onChange={(e) => {
                setAddScope(e.target.value as LedgerScheduleScope)
                addIdempotencyKeyRef.current = null
              }}
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-100"
            >
              <option value="agent">{locale === "en" ? "Agent" : "에이전트"}</option>
              <option value="group">{locale === "en" ? "Group" : "그룹"}</option>
              <option value="personal">{locale === "en" ? "Personal" : "개인"}</option>
            </select>
            <select
              aria-label={locale === "en" ? "Schedule type" : "업무 유형"}
              data-testid="work-add-type"
              value={addType}
              onChange={(e) => {
                setAddType(e.target.value as LedgerScheduleType)
                addIdempotencyKeyRef.current = null
              }}
              className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-100"
            >
              <option value="once">{locale === "en" ? "One-off" : "단발 업무"}</option>
              <option value="recurring">{locale === "en" ? "Recurring" : "반복 업무"}</option>
              <option value="ongoing">{locale === "en" ? "Ongoing" : "상시 업무"}</option>
              <option value="undecided">{locale === "en" ? "Undecided" : "미정"}</option>
            </select>
          </div>
          {addType === "once" && (
            <input
              type="date"
              data-testid="work-add-due"
              value={addDue}
              onChange={(e) => {
                setAddDue(e.target.value)
                addIdempotencyKeyRef.current = null
              }}
              className="w-full sm:w-48 rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-100"
            />
          )}
          {addType === "recurring" && (
            <div className="grid grid-cols-2 gap-2 sm:max-w-xs">
              <select
                value={addEvery}
                onChange={(e) => {
                  setAddEvery(e.target.value as "day" | "week" | "month")
                  addIdempotencyKeyRef.current = null
                }}
                className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-100"
              >
                <option value="day">{locale === "en" ? "Daily" : "매일"}</option>
                <option value="week">{locale === "en" ? "Weekly" : "매주"}</option>
                <option value="month">{locale === "en" ? "Monthly" : "매월"}</option>
              </select>
              <input
                type="time"
                value={addTime}
                onChange={(e) => {
                  setAddTime(e.target.value)
                  addIdempotencyKeyRef.current = null
                }}
                className="rounded border border-neutral-700 bg-neutral-950 px-2 py-1.5 text-xs text-neutral-100"
              />
            </div>
          )}
          {addError && (
            <p role="alert" data-testid="work-add-error" className="text-xs text-rose-300">
              {addError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setAddOpen(false)
                setAddError(null)
              }}
              className="rounded border border-neutral-700 px-3 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
            >
              {locale === "en" ? "Cancel" : "취소"}
            </button>
            <button
              type="submit"
              data-testid="work-add-submit"
              disabled={adding}
              className="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {locale === "en" ? "Save" : "저장"}
            </button>
          </div>
        </form>
      )}

      {/* 작업 포커스 배너 (?task=) */}
      {activeFocusTask && (
        <div
          data-testid="work-focus-task"
          className="flex items-center justify-between gap-2 rounded-lg border border-blue-800/70 bg-blue-950/30 px-4 py-2 text-xs text-blue-200"
        >
          <span>
            {locale === "en" ? "Focused task:" : "선택된 작업:"}{" "}
            <strong className="font-mono text-blue-100">{activeFocusTask}</strong>
          </span>
          <button
            type="button"
            onClick={() => {
              setDismissedFocus(true)
              if (query === activeFocusTask) setQuery("")
            }}
            className="rounded border border-blue-700/70 px-2 py-0.5 text-[11px] text-blue-200 hover:bg-blue-900/50"
          >
            {locale === "en" ? "Clear" : "해제"}
          </button>
        </div>
      )}

      {/* 경고 배너 (장부 파일 일부 읽기 실패 등) */}
      {(!ledger.available || ledger.warnings.length > 0) && (
        <div
          data-testid="work-warnings"
          className="rounded-lg border border-amber-800/70 bg-amber-950/30 px-4 py-2.5 text-xs text-amber-300 space-y-1"
        >
          {!ledger.available && <p>{t("work.warningsUnavailable")}</p>}
          {ledger.warnings.slice(0, 5).map((w, i) => (
            <p key={i}>{w}</p>
          ))}
        </div>
      )}

      {/* 핵심 지표 카드 */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="rounded-lg border border-violet-800/60 bg-violet-950/20 p-3">
          <div className="text-xs text-violet-200">{t("work.processing")}</div>
          <div data-testid="work-kpi-processing" className="text-2xl font-bold text-violet-200 mt-1">
            {maxSubagents !== null ? `${processingCount} / ${maxSubagents}` : `${processingCount}`}
          </div>
        </div>
        <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3">
          <div className="text-xs text-neutral-400">{t("work.todo")}</div>
          <div data-testid="summary-todo-count" className="text-2xl font-bold text-white mt-1">
            {summary.todoCount}
          </div>
        </div>
        <div className="rounded-lg border border-rose-900/60 bg-rose-950/20 p-3">
          <div className="text-xs text-rose-300">{t("work.overdue")}</div>
          <div data-testid="summary-overdue-count" className="text-2xl font-bold text-rose-300 mt-1">
            {summary.overdue}
          </div>
        </div>
        <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3">
          <div className="text-xs text-neutral-400">{t("work.open")}</div>
          <div data-testid="summary-open-count" className="text-2xl font-bold text-blue-300 mt-1">{summary.open}</div>
        </div>
        <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3">
          <div className="text-xs text-neutral-400">{t("work.waiting")}</div>
          <div data-testid="summary-waiting-count" className="text-2xl font-bold text-amber-300 mt-1">{waitingCount}</div>
        </div>
        <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3">
          <div className="text-xs text-neutral-400">{t("work.doneCancelled")}</div>
          <div className="text-2xl font-bold text-neutral-300 mt-1">{summary.done + summary.dropped}</div>
        </div>
      </div>

      {/* 보기 탭: 요약 / 상세 / 보관(옛 대기열) */}
      <div role="tablist" aria-label={t("work.viewLabel")} className="flex items-center gap-1 border-b border-neutral-800">
        {tabs.map((tab) => {
          const active = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`work-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap ${
                active
                  ? "border-blue-500 text-white"
                  : "border-transparent text-neutral-400 hover:text-neutral-200"
              }`}
            >
              {tab.label}
            </button>
          )
        })}
      </div>

      {/* 역할 필터 + 검색 (요약/상세 탭에서만) */}
      {activeTab !== "archive" && (
        <div className="space-y-2.5 rounded-lg border border-neutral-800 bg-neutral-950 p-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("work.roleFilter")}>
            <button
              type="button"
              data-testid="role-filter-all"
              aria-pressed={selectedRole === ""}
              onClick={() => setSelectedRole("")}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                selectedRole === ""
                  ? "border-blue-600 bg-blue-950/70 text-blue-200"
                  : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-700"
              }`}
            >
              {formatMessage(t("work.allRoles"), { count: summary.todoCount })}
            </button>
            {roleBuckets.map((rb) => {
              const active = selectedRole === rb.role
              return (
                <button
                  key={rb.role}
                  type="button"
                  data-testid={`role-filter-${rb.role}`}
                  aria-pressed={active}
                  onClick={() => setSelectedRole(active ? "" : rb.role)}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "border-blue-600 bg-blue-950/70 text-blue-200"
                      : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-700"
                  }`}
                >
                  {rb.role} ({rb.todoCount})
                  {rb.overdueCount > 0 && (
                    <span className="ml-1 text-rose-300">{formatMessage(t("work.roleOverdue"), { count: rb.overdueCount })}</span>
                  )}
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("work.searchPlaceholder")}
              aria-label={t("work.searchLabel")}
              data-testid="work-search-input"
              className="flex-1 min-w-[200px] rounded-md border border-neutral-800 bg-neutral-900 px-3 py-1.5 text-xs text-neutral-100 placeholder:text-neutral-500 focus:border-neutral-600 focus:outline-none"
            />
            <label className="inline-flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={overdueOnly}
                onChange={(e) => setOverdueOnly(e.target.checked)}
                data-testid="work-overdue-only"
                className="accent-rose-500"
              />
              {t("work.overdueOnly")}
            </label>
          </div>
        </div>
      )}

      {/* 1. 요약 탭 */}
      {activeTab === "summary" && (
        <div data-testid="work-summary-view" className="space-y-4">
          <section data-testid="work-processing-section" className="rounded-lg border border-violet-800/60 bg-violet-950/10 p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-violet-800/40 pb-2">
              <div>
                <h2 className="text-sm font-semibold text-white">
                  {locale === "en" ? "AI Live Concurrent Threads" : "AI 동시작업 쓰레드"}
                </h2>
                <p className="text-[11px] text-neutral-400">{t("work.processingDesc")}</p>
              </div>
              <span className="rounded-full bg-violet-950 px-2 py-0.5 text-xs text-violet-200">
                {processingCount}
                {typeof maxSubagents === "number" && maxSubagents > 0 ? ` / ${maxSubagents}` : ""}
              </span>
            </div>
            <div className="space-y-2.5">
              {filteredLiveThreads.length > 0 || renderedProcessingItems.length > 0 ? (
                <div data-testid="work-live-threads-list" className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {filteredLiveThreads.map((th) => (
                    <div
                      key={`${th.role}:${th.id}`}
                      data-testid={`work-live-thread-${th.id}`}
                      className="rounded-md border border-violet-800/60 bg-violet-950/30 px-3 py-2 text-xs space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-violet-200 truncate">{th.workerName}</span>
                        <span className="rounded bg-violet-900/70 px-1.5 py-0.5 text-[10px] text-violet-100 shrink-0">
                          {th.role}
                        </span>
                      </div>
                      {th.parentTitle && (
                        <div className="truncate text-[11px] text-neutral-300">{th.parentTitle}</div>
                      )}
                    </div>
                  ))}
                  {renderedProcessingItems.map((item) => (
                      <LedgerCard
                        key={`${item.role}:${item.id}`}
                        item={item}
                        nowMs={nowMs}
                        locale={locale}
                        highlighted={Boolean(initialCardId && item.id === initialCardId)}
                        renderLink={renderLink}
                      />
                  ))}
                </div>
              ) : (
                <p className="py-4 text-center text-xs text-neutral-500">{t("work.emptyProcessing")}</p>
              )}
            </div>
          </section>
          {summaryColumns.queuedWaitingItems.length > 0 && (
            <section data-testid="work-queued-waiting-section" className="rounded-lg border border-violet-900/50 bg-neutral-950 p-3 space-y-2.5">
              <div className="flex items-center justify-between border-b border-neutral-800 pb-2">
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    {locale === "en" ? "Waiting (Scheduled / Recurring)" : "대기 (예정·반복 작업)"}
                  </h2>
                  <p className="text-[11px] text-neutral-500">
                    {locale === "en"
                      ? "Recurring and scheduled tasks awaiting their next run."
                      : "다음 실행 주기를 대기 중인 반복·상시·예정 작업입니다."}
                  </p>
                </div>
                <span className="rounded-full bg-violet-950 px-2 py-0.5 text-xs text-violet-200">
                  {summaryColumns.queuedWaitingItems.length}
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {summaryColumns.queuedWaitingItems.map((item) => (
                  <LedgerCard
                    key={`${item.role}:${item.id}`}
                    item={item}
                    nowMs={nowMs}
                    locale={locale}
                    highlighted={Boolean(initialCardId && item.id === initialCardId)}
                    renderLink={renderLink}
                  />
                ))}
              </div>
            </section>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
          <section data-testid="work-open-section" className="rounded-lg border border-neutral-800 bg-neutral-950 p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-2">
              <div>
                <h2 className="text-sm font-semibold text-white">{t("work.openSection")}</h2>
                <p className="text-[11px] text-neutral-500">{t("work.openSectionDesc")}</p>
              </div>
              <span className="rounded-full bg-neutral-800 px-2 py-0.5 text-xs text-neutral-200">
                {summaryColumns.openItems.length}
              </span>
            </div>
            <div className="space-y-2.5 max-h-[65vh] overflow-y-auto pr-1">
              {summaryColumns.openItems.length === 0 ? (
                <p className="py-6 text-center text-xs text-neutral-500">{t("work.emptyOpen")}</p>
              ) : (
                summaryColumns.openItems.map((item) => (
                  <LedgerCard
                    key={`${item.role}:${item.id}`}
                    item={item}
                    nowMs={nowMs}
                    locale={locale}
                    highlighted={Boolean(initialCardId && item.id === initialCardId)}
                    renderLink={renderLink}
                  />
                ))
              )}
            </div>
          </section>

          <section data-testid="work-waiting-section" className="rounded-lg border border-neutral-800 bg-neutral-950 p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-2">
              <div>
                <h2 className="text-sm font-semibold text-white">{t("work.waitingSection")}</h2>
                <p className="text-[11px] text-neutral-500">{t("work.waitingSectionDesc")}</p>
              </div>
              <span className="rounded-full bg-neutral-800 px-2 py-0.5 text-xs text-neutral-200">
                {summaryColumns.waitingItems.length}
              </span>
            </div>
            <div className="space-y-2.5 max-h-[65vh] overflow-y-auto pr-1">
              {summaryColumns.waitingItems.length === 0 ? (
                <p className="py-6 text-center text-xs text-neutral-500">{t("work.emptyWaiting")}</p>
              ) : (
                summaryColumns.waitingItems.map((item) => (
                  <LedgerCard
                    key={`${item.role}:${item.id}`}
                    item={item}
                    nowMs={nowMs}
                    locale={locale}
                    highlighted={Boolean(initialCardId && item.id === initialCardId)}
                    renderLink={renderLink}
                  />
                ))
              )}
            </div>
          </section>

          <section data-testid="work-done-section" className="rounded-lg border border-neutral-800 bg-neutral-950 p-3 space-y-3">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-2">
              <div>
                <h2 className="text-sm font-semibold text-white">{t("work.recentDone")}</h2>
                <p className="text-[11px] text-neutral-500">{t("work.recentDoneDesc")}</p>
              </div>
              <span className="rounded-full bg-neutral-800 px-2 py-0.5 text-xs text-neutral-200">
                {summaryColumns.recentDoneItems.length}
              </span>
            </div>
            <div className="space-y-2.5 max-h-[65vh] overflow-y-auto pr-1">
              {summaryColumns.recentDoneItems.length === 0 ? (
                <p className="py-6 text-center text-xs text-neutral-500">{t("work.emptyDone")}</p>
              ) : (
                summaryColumns.recentDoneItems.map((item) => (
                  <LedgerCard
                    key={`${item.role}:${item.id}`}
                    item={item}
                    nowMs={nowMs}
                    locale={locale}
                    highlighted={Boolean(initialCardId && item.id === initialCardId)}
                    renderLink={renderLink}
                  />
                ))
              )}
            </div>
          </section>
          </div>
        </div>
      )}

      {/* 2. 상세 탭 */}
      {activeTab === "detail" && (
        <div data-testid="work-detail-view" className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("work.statusFilter")}>
            {statusFilters.map((sf) => {
              const active = detailStatus === sf.id
              return (
                <button
                  key={sf.id}
                  type="button"
                  data-testid={`detail-status-${sf.id}`}
                  aria-pressed={active}
                  onClick={() => setDetailStatus(sf.id)}
                  className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "border-blue-600 bg-blue-950/70 text-blue-200"
                      : "border-neutral-800 bg-neutral-900 text-neutral-400 hover:text-neutral-200"
                  }`}
                >
                  {sf.label}
                </button>
              )
            })}
            <span className="ml-auto text-xs text-neutral-400">{formatMessage(t("work.count"), { count: detailItems.length })}</span>
          </div>

          <div className="overflow-x-auto rounded-lg border border-neutral-800 bg-neutral-950">
            <table className="min-w-full divide-y divide-neutral-800 text-xs">
              <thead className="bg-neutral-900/80 text-neutral-400">
                <tr>
                  <th className="px-3 py-2.5 text-left font-semibold">{t("work.colAssignee")}</th>
                  <th className="px-3 py-2.5 text-left font-semibold">{t("work.colStatus")}</th>
                  <th className="px-3 py-2.5 text-left font-semibold">{t("work.colTitle")}</th>
                  <th className="px-3 py-2.5 text-left font-semibold">{t("work.colDue")}</th>
                  <th className="px-3 py-2.5 text-left font-semibold">{t("work.colSource")}</th>
                  <th className="px-3 py-2.5 text-left font-semibold">{t("work.colResult")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800/80">
                {detailItems.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-neutral-500">
                      {t("work.noRows")}
                    </td>
                  </tr>
                ) : (
                  detailItems.map((item) => {
                    const highlighted = Boolean(initialCardId && item.id === initialCardId)
                    const displayStatus = effectiveLedgerStatus(item)
                    const detailReason = item.humanAction?.trim() || item.note
                    return (
                    <tr
                      key={`${item.role}:${item.id}`}
                      data-testid={`detail-row-${item.id}`}
                      data-highlighted={highlighted ? "true" : undefined}
                      className={
                        highlighted
                          ? "ring-2 ring-amber-400/80 border-amber-500/80 bg-amber-950/25"
                          : item.overdue
                            ? "bg-rose-950/15"
                            : "hover:bg-neutral-900/40"
                      }
                    >
                      <td className="px-3 py-2.5 align-top whitespace-nowrap">
                        <span className="inline-flex rounded-full border border-neutral-700 bg-neutral-800 px-2 py-0.5 font-semibold text-neutral-100">
                          {item.role}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 align-top whitespace-nowrap">
                        <div className="flex flex-col gap-1 items-start">
                          <span className={`inline-flex rounded-full border px-2 py-0.5 font-medium ${statusBadgeClass(displayStatus)}`}>
                            {ledgerStatusLabel(displayStatus, locale)}
                          </span>
                          {item.overdue && (
                            <span className="inline-flex rounded-full border border-rose-600/80 bg-rose-950/70 px-2 py-0.5 font-semibold text-rose-300">
                              {t("work.overdueBadge")}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top min-w-[260px] max-w-[440px]">
                        <div className="font-medium text-white break-words">{item.title}</div>
                        {detailReason && <div className="text-neutral-400 mt-0.5 break-words">{detailReason}</div>}
                        <div className="text-[10px] text-neutral-500 font-mono mt-0.5">{item.id}</div>
                      </td>
                      <td className={`px-3 py-2.5 align-top whitespace-nowrap font-mono ${item.overdue ? "text-rose-300 font-semibold" : "text-neutral-300"}`}>
                        {formatDueLabel(item.due, item.overdue, nowMs, "Asia/Seoul", locale)}
                      </td>
                      <td className="px-3 py-2.5 align-top whitespace-nowrap">
                        {isSafeHttpUrl(item.sourceUrl) ? (
                          <a
                            href={item.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-blue-300 hover:underline"
                          >
                            <ExternalLink className="w-3 h-3" />
                            {t("home.sourcePost")}
                          </a>
                        ) : (
                          <span className="text-neutral-500">-</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 align-top min-w-[180px]">
                        {item.resultLinks.length > 0 ? <ResultLinksList item={item} locale={locale} renderLink={renderLink} /> : <span className="text-neutral-500">-</span>}
                      </td>
                    </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3. 보관(옛 대기열) 탭 */}
      {activeTab === "archive" && (
        <div data-testid="work-archive-view">
          {hasBoard === false ? (
            <div className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-6 text-center text-sm text-neutral-400">
              {t("work.noArchive")}
            </div>
          ) : (
            <iframe
              src="/board/index.html"
              title={t("work.archiveTitle")}
              data-testid="archive-board-iframe"
              className="w-full h-[calc(100dvh-16rem)] min-h-[480px] rounded-lg border border-neutral-800 bg-neutral-950"
            />
          )}
        </div>
      )}
    </div>
  )
}
