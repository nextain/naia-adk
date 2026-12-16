"use client"

import { ApprovalCodeConfirm } from "./ApprovalCodeConfirm"
import React, { useEffect, useState } from "react"
import { Check, Copy, X } from "lucide-react"
import { copyTextToClipboard } from "../docs/clipboard"
import { useT } from "../i18n/provider.tsx"
import { DecisionCommentForm } from "./DecisionCommentForm"
import {
  decisionStatusBadgeClass,
  displayDecisionId,
  formatDecisionTimestamp,
  postDecisionComment,
  withdrawDecisionItem,
  type DecisionAction,
  type DecisionAttachment,
  type DecisionItem,
} from "./decisions-client"

/** Messenger attachment download endpoint (same shape as the messages UI). */
export function decisionAttachmentHref(attachmentId: string): string {
  return `/api/portal/messenger/attachments/${encodeURIComponent(attachmentId)}`
}

/** Sheet body: approval items prefer the untruncated `fullDetail`, otherwise list `detail`. */
export function decisionFullText(item: DecisionItem): string {
  const full = (item.fullDetail ?? "").trim()
  if (full) return item.fullDetail as string
  return item.detail ?? ""
}

const ATTACH_LINE_RE = /^(?:\d+\.\s*)?첨부\s*[:：]\s*(.+)$/

/**
 * 요청 글 안의 `첨부:` 줄(앞에 `N.` 번호 가능, `:`/`：` 구분자)을 파일명 목록으로 정리한다.
 * 값은 `,`/`;`/`；`/`、``/`/` 로 나눈다.
 */
export function parseAttachmentLines(fullText: string): string[] {
  const names: string[] = []
  for (const raw of String(fullText ?? "").split(/\r?\n/)) {
    const match = raw.trim().match(ATTACH_LINE_RE)
    if (!match?.[1]) continue
    for (const part of match[1].split(/[,;；、/]/)) {
      const name = part.trim()
      if (name) names.push(name)
    }
  }
  return names
}

export interface DecisionFullDetailSheetProps {
  item: DecisionItem
  approvalCode: string | null
  busy: boolean
  onClose: () => void
  onResolve: (id: string, action: DecisionAction, code?: string) => void
  onChanged?: () => void
}

/**
 * 승인 항목 전문 시트: 휴대폰(<640px) 전체 화면, PC(sm+) 중앙 모달.
 * 전문(whitespace-pre-wrap, 스크롤) + `첨부:` 목록 + 메신저 첨부 열기 링크 + 승인/거절·코드 복사.
 */
export function DecisionFullDetailSheet({ item, approvalCode, busy, onClose, onResolve, onChanged }: DecisionFullDetailSheetProps) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const [idCopied, setIdCopied] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [commentOpen, setCommentOpen] = useState(false)
  const [withdrawing, setWithdrawing] = useState(false)
  const [withdrawError, setWithdrawError] = useState<string | null>(null)
  const fullText = decisionFullText(item)
  const attachmentNames = parseAttachmentLines(fullText)
  const attachments: DecisionAttachment[] = Array.isArray(item.attachments)
    ? item.attachments.filter((a) => a && typeof a.id === "string")
    : []
  const displayId = item.displayId ?? displayDecisionId(item)
  const isPending = item.status === "pending"
  const requestIso = item.createdAt ?? item.updatedAt
  const requestLabel = formatDecisionTimestamp(requestIso)
  const updatedLabel =
    item.updatedAt && item.createdAt && item.updatedAt !== item.createdAt
      ? formatDecisionTimestamp(item.updatedAt)
      : null

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [onClose])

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
      onClose()
    } else {
      setWithdrawError(t("dec.withdrawFailed"))
    }
  }

  return (
    <div
      data-testid={`decision-full-sheet-${item.id}`}
      role="dialog"
      aria-modal="true"
      aria-label={t("dec.fullDetailTitle")}
      className="fixed inset-0 z-[70] flex bg-black/70"
      onClick={onClose}
    >
      <div
        className="m-auto flex h-full w-full flex-col bg-neutral-950 sm:h-auto sm:max-h-[85vh] sm:max-w-2xl sm:rounded-2xl sm:border sm:border-neutral-800 sm:shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-neutral-800 px-4 py-3">
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-white" title={item.title}>
            {t("dec.fullDetailTitle")}: {item.title}
          </h3>
          {item.status === "withdrawn" && (
            <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[0.625rem] font-semibold ${decisionStatusBadgeClass(item.status)}`}>
              {t("dec.withdrawn")}
            </span>
          )}
          <button
            type="button"
            data-testid={`decision-full-close-${item.id}`}
            onClick={onClose}
            aria-label={t("common.close")}
            className="rounded p-1 text-neutral-400 hover:bg-neutral-900 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:max-h-[60vh]">
          {requestLabel && (
            <p data-testid="decision-full-detail-time" className="text-xs font-medium text-neutral-300 tabular-nums">
              <time dateTime={requestIso ?? undefined} title={requestIso ?? undefined}>
                {requestLabel}
              </time>
              {updatedLabel && (
                <time
                  dateTime={item.updatedAt ?? undefined}
                  title={item.updatedAt ?? undefined}
                  className="text-neutral-500"
                >
                  {` · ${updatedLabel}`}
                </time>
              )}
            </p>
          )}
          <p
            data-testid={`decision-full-text-${item.id}`}
            className="text-sm text-neutral-200 whitespace-pre-wrap break-words"
          >
            {fullText}
          </p>

          {(attachmentNames.length > 0 || attachments.length > 0) && (
            <section data-testid={`decision-full-attachments-${item.id}`} aria-label={t("dec.attachments")}>
              <h4 className="mb-1.5 text-xs font-semibold text-neutral-300">
                {t("dec.attachments")} ({attachmentNames.length + attachments.length})
              </h4>
              <ul className="space-y-1">
                {attachmentNames.map((name, index) => (
                  <li
                    key={`text-${index}`}
                    className="rounded border border-neutral-800 bg-neutral-900/60 px-2 py-1 text-xs text-neutral-300"
                  >
                    {name}
                  </li>
                ))}
                {attachments.map((a) => (
                  <li key={a.id} className="rounded border border-neutral-800 bg-neutral-900/60 px-2 py-1 text-xs">
                    <a
                      href={decisionAttachmentHref(a.id)}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid={`decision-attachment-${a.id}`}
                      className="text-emerald-400 underline hover:text-emerald-300"
                    >
                      {a.name}
                    </a>
                    <span className="ml-2 text-neutral-500">
                      {a.mime} · {a.size}B
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        {isPending && (
          <div className="space-y-1.5 border-t border-neutral-800 p-3">
            <button
              type="button"
              data-testid={`decision-full-comment-toggle-${item.id}`}
              onClick={() => setCommentOpen((v) => !v)}
              className="rounded bg-neutral-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1.5 text-sm sm:text-xs font-medium text-white hover:bg-neutral-600"
            >
              {t("dec.comment")}
            </button>
            {commentOpen && (
              <DecisionCommentForm
                inputTestId={`decision-full-comment-input-${item.id}`}
                submitTestId={`decision-full-comment-submit-${item.id}`}
                onSubmit={async (text) => (await postDecisionComment(item.id, text)).ok}
              />
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-neutral-800 p-3">
          {(approvalCode || displayId) &&
            (() => {
              const primaryCode = approvalCode ?? displayId
              const showSecondaryId = Boolean(
                approvalCode && displayId && displayId.trim() !== approvalCode.trim(),
              )
              return (
                <>
                  <button
                    type="button"
                    data-testid={approvalCode ? `decision-full-copy-code-${item.id}` : `decision-full-copy-id-${item.id}`}
                    title={approvalCode ? approvalCode : `${t("dec.copyId")}: ${displayId}`}
                    aria-label={approvalCode ? `${t("dec.copyId")}: ${approvalCode}` : `${t("dec.copyId")}: ${displayId}`}
                    onClick={() => void (approvalCode ? handleCopyCode() : handleCopyId())}
                    className="inline-flex items-center gap-1 rounded border border-amber-800/60 bg-amber-950/40 px-2 py-1 text-[0.6875rem] font-medium text-amber-200 hover:bg-amber-900/50"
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
                      data-testid={`decision-full-copy-id-${item.id}`}
                      title={t("dec.copyId")}
                      aria-label={`${t("dec.copyId")}: ${displayId}`}
                      onClick={() => void handleCopyId()}
                      className="inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-800 px-2 py-1 text-[0.6875rem] font-medium text-neutral-200 hover:bg-neutral-700 hover:text-white"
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
          {isPending ? (
            <span className="ml-auto flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid={`decision-full-withdraw-${item.id}`}
                disabled={busy || withdrawing}
                onClick={() => void handleWithdraw()}
                className="rounded bg-neutral-800 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1.5 text-sm sm:text-xs font-medium text-neutral-200 hover:bg-neutral-700 hover:text-white disabled:opacity-50"
              >
                {t("dec.withdraw")}
              </button>
              <button
                type="button"
                data-testid={`decision-full-approve-${item.id}`}
                disabled={busy}
                onClick={() => setConfirming(true)}
                className="rounded bg-emerald-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1.5 text-sm sm:text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
              >
                {t("dec.approve")}
              </button>
              <button
                type="button"
                data-testid={`decision-full-reject-${item.id}`}
                disabled={busy}
                onClick={() => onResolve(item.id, "reject")}
                className="rounded bg-rose-800 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-3 sm:py-1.5 text-sm sm:text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {t("dec.reject")}
              </button>
            </span>
          ) : null}
        </div>
        {withdrawError && (
          <p role="alert" className="px-3 pb-3 text-xs text-rose-400">
            {withdrawError}
          </p>
        )}
        {confirming && (
          <ApprovalCodeConfirm
            expectedCode={approvalCode}
            busy={busy}
            testIdPrefix={`decision-full-${item.id}`}
            onConfirm={(code) => {
              setConfirming(false)
              onResolve(item.id, "approve", code)
            }}
            onCancel={() => setConfirming(false)}
          />
        )}
      </div>
    </div>
  )
}
