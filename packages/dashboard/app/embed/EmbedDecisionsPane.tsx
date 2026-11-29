import React, { useMemo, useState } from "react"
import { tFor, type Locale } from "../i18n/index.ts"
import { Check, Filter, X } from "../components/icons.tsx"
import type { EmbedDecisionEntry } from "./adapter.ts"

export interface EmbedDecisionsPaneProps {
  decisions: EmbedDecisionEntry[]
  locale: Locale
}

type VerdictFilter = "all" | "approved" | "rejected"

function classifyVerdict(verdict: string): "approved" | "rejected" | "other" {
  const v = verdict.trim().toLowerCase()
  if (v === "allow" || v === "approved" || v === "approve" || v === "accept" || v === "승인") return "approved"
  if (v === "deny" || v === "denied" || v === "reject" || v === "rejected" || v === "block" || v === "거부") return "rejected"
  return "other"
}

function verdictBadgeClass(verdict: string): string {
  const kind = classifyVerdict(verdict)
  if (kind === "approved") return "border-emerald-700/70 bg-emerald-950/60 text-emerald-300"
  if (kind === "rejected") return "border-rose-700/70 bg-rose-950/60 text-rose-300"
  return "border-amber-700/70 bg-amber-950/60 text-amber-300"
}

export function EmbedDecisionsPane({ decisions, locale }: EmbedDecisionsPaneProps) {
  const t = tFor(locale)
  const [filter, setFilter] = useState<VerdictFilter>("all")

  const counts = useMemo(() => {
    let approved = 0
    let rejected = 0
    let other = 0
    for (const d of decisions) {
      const k = classifyVerdict(d.verdict)
      if (k === "approved") approved += 1
      else if (k === "rejected") rejected += 1
      else other += 1
    }
    return { total: decisions.length, approved, rejected, other }
  }, [decisions])

  const filtered = useMemo(() => {
    if (filter === "all") return decisions
    return decisions.filter((d) => classifyVerdict(d.verdict) === filter)
  }, [decisions, filter])

  const labels = locale === "en"
    ? { total: "Total", approved: "Approved", rejected: "Rejected", other: "Other", all: "All" }
    : { total: "전체", approved: "승인", rejected: "거부", other: "기타", all: "전체" }

  return (
    <div className="space-y-4">
      {/* Top summary KPI strip */}
      <div data-testid="embed-decisions-summary" className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3">
          <div className="text-xs text-neutral-400">{labels.total}</div>
          <div className="text-xl font-bold text-white mt-1 tabular-nums">{counts.total}</div>
        </div>
        <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3">
          <div className="text-xs text-emerald-300">{labels.approved}</div>
          <div className="text-xl font-bold text-emerald-200 mt-1 tabular-nums">{counts.approved}</div>
        </div>
        <div className="rounded-lg border border-rose-900/60 bg-rose-950/20 p-3">
          <div className="text-xs text-rose-300">{labels.rejected}</div>
          <div className="text-xl font-bold text-rose-200 mt-1 tabular-nums">{counts.rejected}</div>
        </div>
        <div className="rounded-lg border border-amber-900/60 bg-amber-950/20 p-3">
          <div className="text-xs text-amber-300">{labels.other}</div>
          <div className="text-xl font-bold text-amber-200 mt-1 tabular-nums">{counts.other}</div>
        </div>
      </div>

      {/* Verdict filter pills */}
      <div className="flex flex-wrap items-center gap-1.5" role="group">
        <Filter className="w-3.5 h-3.5 text-neutral-500 mr-1" />
        {(
          [
            { id: "all", label: `${labels.all} (${counts.total})` },
            { id: "approved", label: `${labels.approved} (${counts.approved})` },
            { id: "rejected", label: `${labels.rejected} (${counts.rejected})` },
          ] as const
        ).map((pill) => {
          const active = filter === pill.id
          return (
            <button
              key={pill.id}
              type="button"
              data-testid={`embed-decision-filter-${pill.id}`}
              aria-pressed={active}
              onClick={() => setFilter(pill.id)}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                active
                  ? "border-blue-600 bg-blue-950/70 text-blue-200"
                  : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-700"
              }`}
            >
              {pill.label}
            </button>
          )
        })}
      </div>

      {/* Decision cards */}
      {filtered.length === 0 ? (
        <p className="text-sm text-neutral-500">{t("embed.noItems")}</p>
      ) : (
        <ul className="space-y-2.5">
          {filtered.map((d) => {
            const kind = classifyVerdict(d.verdict)
            return (
              <li
                key={d.id}
                data-testid={`embed-decision-${d.id}`}
                className="rounded-lg border border-neutral-800 bg-neutral-900/50 p-3.5 text-xs space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-neutral-950 border border-neutral-800 px-2 py-0.5 font-mono text-neutral-100">
                      {d.code}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-semibold ${verdictBadgeClass(d.verdict)}`}
                    >
                      {kind === "approved" && <Check className="w-3 h-3" />}
                      {kind === "rejected" && <X className="w-3 h-3" />}
                      {d.verdict}
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-neutral-500">{d.decidedAt}</span>
                </div>
                <div className="text-neutral-200 font-medium">
                  <span className="text-blue-300 font-mono">{d.toolName}</span>
                  <span className="text-neutral-500 mx-1.5">·</span>
                  <span className="break-all">{d.target}</span>
                </div>
                <div className="font-mono text-[11px] text-neutral-500 truncate">{d.payloadHash}</div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
