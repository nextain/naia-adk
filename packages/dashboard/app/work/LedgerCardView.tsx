import React from "react"
import { ExternalLink, FileText, AlertTriangle } from "lucide-react"
import {
  formatDueLabel,
  isSafeHttpUrl,
  ledgerStatusLabel,
  type LedgerCardItem,
  type LedgerStatus,
} from "./work-ledger-view.ts"
import { formatMessage, tFor, type Locale } from "../i18n/index.ts"

// Next-free presentational ledger card shared by the Next.js WorkBoard and the
// framework-agnostic embed shell. In-app links go through `renderLink` so each
// host supplies its own router link (next/link, or a plain anchor + handler).
export interface LedgerLinkProps {
  href: string
  className: string
  testId: string
  children: React.ReactNode
}
export type RenderLedgerLink = (props: LedgerLinkProps) => React.ReactNode

export const defaultRenderLink: RenderLedgerLink = ({ href, className, testId, children }) => (
  <a href={href} data-testid={testId} className={className}>{children}</a>
)

export function statusBadgeClass(status: LedgerStatus): string {
  switch (status) {
    case "open":
      return "border-blue-800/80 bg-blue-950/60 text-blue-300"
    case "waiting_human":
      return "border-amber-800/80 bg-amber-950/60 text-amber-300"
    case "escalated_human":
      return "border-rose-700/80 bg-rose-950/70 text-rose-300"
    case "done":
      return "border-emerald-800/80 bg-emerald-950/60 text-emerald-300"
    case "dropped":
      return "border-neutral-700 bg-neutral-900 text-neutral-400"
  }
}

export function ResultLinksListView({ item, locale = "ko", renderLink = defaultRenderLink }: { item: LedgerCardItem; locale?: Locale; renderLink?: RenderLedgerLink }) {
  const t = tFor(locale)
  if (!item.resultLinks || item.resultLinks.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
      {item.resultLinks.map((link, idx) => {
        if (link.kind === "doc" && link.href) {
          return (
            <React.Fragment key={`${item.id}-res-${idx}`}>
              {renderLink({
                href: link.href,
                testId: `ledger-result-doc-${item.id}`,
                className: "inline-flex items-center gap-1 rounded border border-emerald-800/70 bg-emerald-950/40 px-2 py-0.5 text-[11px] text-emerald-300 hover:bg-emerald-900/50 transition-colors",
                children: (
                  <>
                    <FileText className="w-3 h-3 shrink-0" />
                    <span className="truncate max-w-[220px]">{link.label}</span>
                  </>
                ),
              })}
            </React.Fragment>
          )
        }
        if (link.kind === "url" && isSafeHttpUrl(link.href)) {
          return (
            <a
              key={`${item.id}-res-${idx}`}
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              data-testid={`ledger-result-url-${item.id}`}
              className="inline-flex items-center gap-1 rounded border border-emerald-800/70 bg-emerald-950/40 px-2 py-0.5 text-[11px] text-emerald-300 hover:bg-emerald-900/50 transition-colors"
            >
              <ExternalLink className="w-3 h-3 shrink-0" />
              <span className="truncate max-w-[220px]">{link.label}</span>
            </a>
          )
        }
        return (
          <span
            key={`${item.id}-res-${idx}`}
            className="inline-flex items-center gap-1 rounded border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-400"
            title={t("work.outsideDocs")}
          >
            <FileText className="w-3 h-3 shrink-0" />
            <span className="truncate max-w-[220px]">{link.label}</span>
          </span>
        )
      })}
    </div>
  )
}

export function LedgerCardView({
  item,
  nowMs,
  locale,
  highlighted = false,
  renderLink = defaultRenderLink,
}: {
  item: LedgerCardItem
  nowMs?: number
  locale: Locale
  highlighted?: boolean
  renderLink?: RenderLedgerLink
}) {
  const t = tFor(locale)
  const dueText = formatDueLabel(item.due, item.overdue, nowMs, "Asia/Seoul", locale)
  return (
    <article
      data-testid={`ledger-card-${item.id}`}
      data-overdue={item.overdue ? "true" : "false"}
      data-role={item.role}
      data-highlighted={highlighted ? "true" : undefined}
      className={`rounded-lg border p-3 space-y-2 transition-colors ${
        highlighted
          ? "ring-2 ring-amber-400/80 border-amber-500/80 bg-amber-950/20"
          : item.overdue
            ? "border-rose-700/80 bg-rose-950/20"
            : "border-neutral-800 bg-neutral-900/50 hover:border-neutral-700"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid={`ledger-role-${item.id}`}
            className="inline-flex items-center rounded-full border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-[11px] font-semibold text-neutral-100"
          >
            {item.role}
          </span>
          <span
            data-testid={`ledger-status-${item.id}`}
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusBadgeClass(item.status)}`}
          >
            {ledgerStatusLabel(item.status, locale)}
          </span>
          {item.workerName && (
            <span
              data-testid={`ledger-worker-${item.id}`}
              title={item.workerName}
              className="inline-flex items-center rounded-full border border-violet-700/80 bg-violet-950/60 px-2 py-0.5 text-[11px] font-semibold text-violet-200"
            >
              {item.workerName}
            </span>
          )}
          {item.overdue && (
            <span
              data-testid={`ledger-overdue-${item.id}`}
              className="inline-flex items-center gap-1 rounded-full border border-rose-600/80 bg-rose-950/70 px-2 py-0.5 text-[11px] font-semibold text-rose-300"
            >
              <AlertTriangle className="w-3 h-3" />
              {t("work.overdueBadge")}
            </span>
          )}
        </div>
        <span className={`text-[11px] font-mono ${item.overdue ? "text-rose-300 font-semibold" : "text-neutral-400"}`}>
          {dueText}
        </span>
      </div>

      <div className="text-sm font-medium text-white break-words">{item.title}</div>

      {item.note && (
        <p className="text-xs text-neutral-400 break-words whitespace-pre-wrap">{item.note}</p>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
        {isSafeHttpUrl(item.sourceUrl) ? (
          <a
            href={item.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`ledger-source-link-${item.id}`}
            className="inline-flex items-center gap-1 rounded border border-blue-800/70 bg-blue-950/40 px-2 py-0.5 text-blue-300 hover:bg-blue-900/50 transition-colors"
          >
            <ExternalLink className="w-3 h-3" />
            {t("work.viewSource")}
          </a>
        ) : item.channel ? (
          <span className="text-neutral-500">{formatMessage(t("work.channel"), { name: item.channel })}</span>
        ) : null}
        <span className="text-neutral-500 font-mono truncate max-w-[160px]" title={item.id}>
          {item.id}
        </span>
        {item.status === "waiting_human" && (
          renderLink({
            href: `/decisions?item=${encodeURIComponent(`work:${item.role}:${item.id}`)}`,
            testId: `ledger-decisions-link-${item.id}`,
            className: "inline-flex items-center gap-1 rounded border border-amber-800/70 bg-amber-950/40 px-2 py-0.5 text-amber-300 hover:bg-amber-900/50 transition-colors",
            children: t("work.viewInDecisions"),
          })
        )}
      </div>

      <ResultLinksListView item={item} locale={locale} renderLink={renderLink} />
    </article>
  )
}
