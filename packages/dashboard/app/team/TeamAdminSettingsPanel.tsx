"use client"

import React, { useState } from "react"
import { getDict } from "../i18n/index"
import type { Locale } from "../i18n/types"
import {
  TEAM_FEATURE_DISABLED_CLASS,
  resolveTeamFeatureGates,
  type TeamFeatureGates,
} from "./featureGates"

function DisabledBadge({ label }: { label: string }) {
  return (
    <span className="inline-block rounded-full border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-[11px] font-bold text-neutral-400">
      {label}
    </span>
  )
}

export type TeamReviewMode =
  | "cross_provider"
  | "cross_family"
  | "isolated_session_fallback"
  | "unconfigured"

export interface TeamCliPoolEntry {
  cli: string
  models: string[]
}

export interface TeamBridgeNode {
  id: string
  node_name: string
  host_os: string
  mode: string
  cli_pool: TeamCliPoolEntry[]
  status: string
  last_seen_at: number
}

export interface TeamModelRouting {
  shared_single_cli: boolean
  tier3: string
  tier2_dev: string
  tier2_review: string
  fallback_order: string[]
  review_mode?: TeamReviewMode
  advisory_add_second_cli?: boolean
}

export interface TeamMemberItem {
  user_id: string
  role: "owner" | "admin" | "member"
  status: "active" | "read_only"
}

export interface TeamBillingInfo {
  monthly_cost: number
  credit_balance: number
  billing_status: "active" | "grace" | "soft_frozen"
  grace_days_remaining: number | null
  frozen_features?: string[]
  data_preserved?: boolean
}

export interface TeamAdminSettingsPanelProps {
  slug: string
  isAdmin: boolean
  locale?: Locale
  /** F1-B: optional Gate 3 unlocks for testing. Defaults keep Gate 2 `disabled` gray UI. */
  featureGates?: Partial<TeamFeatureGates>
  plan?: string
  billing?: TeamBillingInfo
  initialRouting?: Partial<TeamModelRouting>
  initialCustomDomain?: string | null
  initialDomainStatus?: { cname_verified: boolean; tls_status: "active" | "pending_dns" }
  initialBridgeNodes?: TeamBridgeNode[]
  initialMembers?: TeamMemberItem[]
  onSaved?: (settings: { model_routing: TeamModelRouting; custom_domain: string | null }) => void
}

export function TeamAdminSettingsPanel({
  slug,
  isAdmin,
  locale = "ko",
  featureGates,
  plan = "starter",
  billing,
  initialRouting,
  initialCustomDomain = "",
  initialDomainStatus,
  initialBridgeNodes = [],
  initialMembers = [],
  onSaved,
}: TeamAdminSettingsPanelProps) {
  const dict = getDict(locale)
  const gates = resolveTeamFeatureGates(featureGates)
  const [sharedSingleCli, setSharedSingleCli] = useState(initialRouting?.shared_single_cli ?? true)
  const [tier3, setTier3] = useState(initialRouting?.tier3 ?? "high")
  const [tier2Dev, setTier2Dev] = useState(initialRouting?.tier2_dev ?? "med")
  const [tier2Review, setTier2Review] = useState(initialRouting?.tier2_review ?? "cross_model")
  const [fallbackText, setFallbackText] = useState((initialRouting?.fallback_order ?? []).join(", "))
  const [customDomain, setCustomDomain] = useState(initialCustomDomain ?? "")
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [creatingInvite, setCreatingInvite] = useState(false)
  const [inviteUrl, setInviteUrl] = useState<string | null>(null)
  const [inviteCopied, setInviteCopied] = useState(false)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])
  const [verifyingDomain, setVerifyingDomain] = useState(false)
  const [domainStatus, setDomainStatus] = useState<{ cname_verified: boolean; tls_status: "active" | "pending_dns" }>(
    initialDomainStatus ?? { cname_verified: false, tls_status: "pending_dns" }
  )
  const [generatingOnprem, setGeneratingOnprem] = useState(false)
  const [onpremBundle, setOnpremBundle] = useState<{ docker_command: string; systemd_command: string } | null>(null)

  if (!isAdmin) {
    return (
      <section
        data-testid="team-admin-locked"
        className="rounded-[10px] border border-neutral-800 bg-neutral-950 px-5 py-4 text-neutral-400"
      >
        <p className="m-0">{dict["team.adminLocked"]}</p>
      </section>
    )
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!gates.modelRoutingEdit) return
    setSaving(true)
    setMessage(null)
    setError(null)
    const fallback_order = fallbackText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    const model_routing: TeamModelRouting = {
      shared_single_cli: sharedSingleCli,
      tier3: tier3.trim() || "high",
      tier2_dev: tier2Dev.trim() || "med",
      tier2_review: tier2Review.trim() || "cross_model",
      fallback_order,
    }
    try {
      const res = await fetch(`/api/portal/teams/${encodeURIComponent(slug)}/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model_routing,
          custom_domain: customDomain.trim() || null,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : `HTTP ${res.status}`)
        return
      }
      setMessage(dict["team.settingsSaved"])
      onSaved?.({
        model_routing: data.model_routing ?? model_routing,
        custom_domain: data.custom_domain ?? (customDomain.trim() || null),
      })
    } catch {
      setError("Network error")
    } finally {
      setSaving(false)
    }
  }

  const handleCreateInvite = async () => {
    setCreatingInvite(true)
    setError(null)
    try {
      const res = await fetch(`/api/portal/teams/${encodeURIComponent(slug)}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : `HTTP ${res.status}`)
        return
      }
      if (typeof data.invite_url === "string") {
        setInviteUrl(data.invite_url)
      }
    } catch {
      setError("Network error")
    } finally {
      setCreatingInvite(false)
    }
  }

  const handleVerifyDomain = async () => {
    if (!gates.customDomainVerify) return
    setVerifyingDomain(true)
    setError(null)
    try {
      const res = await fetch(`/api/portal/teams/${encodeURIComponent(slug)}/domain/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ custom_domain: customDomain.trim() || undefined }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : `HTTP ${res.status}`)
        return
      }
      setDomainStatus({
        cname_verified: Boolean(data.cname_verified),
        tls_status: data.tls_status === "active" ? "active" : "pending_dns",
      })
    } catch {
      setError("Network error")
    } finally {
      setVerifyingDomain(false)
    }
  }

  const handleGenerateOnprem = async () => {
    if (!gates.onpremBundleIssue) return
    setGeneratingOnprem(true)
    setError(null)
    try {
      const res = await fetch(`/api/portal/teams/${encodeURIComponent(slug)}/bridge/onprem-bundle`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : `HTTP ${res.status}`)
        return
      }
      if (typeof data.docker_command === "string" && typeof data.systemd_command === "string") {
        setOnpremBundle({
          docker_command: data.docker_command,
          systemd_command: data.systemd_command,
        })
      }
    } catch {
      setError("Network error")
    } finally {
      setGeneratingOnprem(false)
    }
  }

  const normalizedPlan = plan.trim().toLowerCase()
  const planBadgeLabel =
    normalizedPlan === "enterprise"
      ? "Enterprise"
      : normalizedPlan === "team"
        ? "Team"
        : normalizedPlan === "pro"
          ? "Pro"
          : "Starter"

  const reviewMode = initialRouting?.review_mode
  const reviewModeLabel =
    reviewMode === "cross_provider"
      ? dict["team.bridgeReviewCrossProvider"]
      : reviewMode === "cross_family"
        ? dict["team.bridgeReviewCrossFamily"]
        : reviewMode === "isolated_session_fallback"
          ? dict["team.bridgeReviewIsolatedFallback"]
          : dict["team.bridgeReviewUnconfigured"]
  const showSingleModelAdvisory =
    Boolean(initialRouting?.advisory_add_second_cli) || reviewMode === "isolated_session_fallback"

  const defaultMonthlyCost =
    normalizedPlan === "team" ? 30000 : normalizedPlan === "pro" ? 10000 : 0
  const effectiveBilling: TeamBillingInfo = billing ?? {
    monthly_cost: defaultMonthlyCost,
    credit_balance: defaultMonthlyCost,
    billing_status: "active",
    grace_days_remaining: null,
    frozen_features: [],
    data_preserved: true,
  }
  const billingBadgeClass =
    effectiveBilling.billing_status === "soft_frozen"
      ? "rounded-full border border-red-800 bg-red-950/60 px-2 py-0.5 text-xs font-semibold text-red-200"
      : effectiveBilling.billing_status === "grace"
        ? "rounded-full border border-amber-800 bg-amber-950/60 px-2 py-0.5 text-xs font-semibold text-amber-200"
        : "rounded-full border border-emerald-800 bg-emerald-950/60 px-2 py-0.5 text-xs font-semibold text-emerald-200"
  const billingStatusLabel =
    effectiveBilling.billing_status === "soft_frozen"
      ? dict["team.billingStatusSoftFrozen"]
      : effectiveBilling.billing_status === "grace"
        ? `${dict["team.billingStatusGrace"]}${
            effectiveBilling.grace_days_remaining != null
              ? ` (${effectiveBilling.grace_days_remaining}${dict["team.billingGraceDaysSuffix"]})`
              : ""
          }`
        : dict["team.billingStatusActive"]

  return (
    <section
      data-testid="team-admin-routing-panel"
      className="rounded-xl border border-neutral-800 bg-neutral-900 p-5 text-neutral-100"
    >
      <h2 className="mt-0 text-lg font-bold">{dict["team.adminTitle"]}</h2>

      <div
        data-testid="team-billing-card"
        className="mb-5 rounded-[10px] border border-neutral-800 bg-neutral-950 px-4 py-3.5"
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <strong>{dict["team.billingTitle"]}</strong>
          <span
            data-testid="team-billing-status-badge"
            className={billingBadgeClass}
          >
            {billingStatusLabel}
          </span>
        </div>
        <div className="flex flex-wrap gap-4 text-[13px]">
          <span>
            {dict["team.billingMonthlyCost"]}:{" "}
            <strong>{effectiveBilling.monthly_cost.toLocaleString("en-US")} Cr</strong>
          </span>
          <span>
            {dict["team.billingBalance"]}:{" "}
            <strong>{effectiveBilling.credit_balance.toLocaleString("en-US")} Cr</strong>
          </span>
        </div>
        <fieldset
          disabled={!gates.billingPlanEdit}
          data-testid="team-billing-change"
          data-feature-gate={gates.billingPlanEdit ? undefined : "disabled"}
          data-feature-id="billingPlanEdit"
          aria-describedby="team-billing-change-desc"
          className={`mt-3 rounded-lg border border-neutral-800 px-3 py-2 ${gates.billingPlanEdit ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div className="mb-1 flex items-center gap-2">
            <button
              type="button"
              onClick={(e) => e.preventDefault()}
              className="rounded-lg border border-neutral-700 bg-neutral-900 px-3.5 py-1.5 text-[13px] font-semibold text-neutral-100"
              style={{ cursor: "inherit" }}
            >
              {dict["team.billingChangeBtn"]}
            </button>
            {gates.billingPlanEdit ? null : <DisabledBadge label={dict["team.readySoon"]} />}
          </div>
          <p id="team-billing-change-desc" className="m-0 text-xs">
            {dict["team.billingChangeDesc"]}
          </p>
        </fieldset>
        {effectiveBilling.billing_status === "soft_frozen" && (
          <div
            data-testid="team-billing-soft-frozen-note"
            className="mt-2 rounded-lg border border-red-800 bg-red-950/60 px-2.5 py-1.5 text-[13px] font-medium text-red-200"
          >
            {dict["team.billingSoftFrozenNote"]}
          </div>
        )}
      </div>

      <div
        data-testid="team-bridge-pool-card"
        className="mb-5 rounded-[10px] border border-neutral-800 bg-neutral-950 px-4 py-3.5"
      >
        <div className="mb-2 font-bold">{dict["team.bridgePoolTitle"]}</div>
        <div className="mb-2.5 flex flex-wrap gap-2 text-[13px]">
          <span className="rounded-full border border-blue-800 bg-blue-950/60 px-2 py-0.5 text-blue-200">
            {dict["team.routingTier3"]}: <strong>{tier3}</strong>
          </span>
          <span className="rounded-full border border-indigo-800 bg-indigo-950/60 px-2 py-0.5 text-indigo-200">
            {dict["team.routingTier2Dev"]}: <strong>{tier2Dev}</strong>
          </span>
          <span className="rounded-full border border-emerald-800 bg-emerald-950/60 px-2 py-0.5 text-emerald-200">
            {dict["team.routingTier2Review"]}: <strong>{reviewModeLabel}</strong>
          </span>
        </div>

        {showSingleModelAdvisory && (
          <div
            data-testid="team-bridge-advisory-badge"
            className="mb-2.5 rounded-lg border border-amber-800 bg-amber-950/60 px-2.5 py-1.5 text-[13px] font-medium text-amber-200"
          >
            {dict["team.bridgeAdvisoryAddSecondCli"]}
          </div>
        )}

        {initialBridgeNodes.length === 0 ? (
          <div className="text-[13px] text-neutral-400">{dict["team.bridgeEmptyNodes"]}</div>
        ) : (
          <ul className="m-0 grid list-none gap-1.5 p-0">
            {initialBridgeNodes.map((node) => {
              const online = node.status === "online"
              return (
                <li
                  key={node.id}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1.5 text-[13px]"
                >
                  <strong>{node.node_name}</strong>
                  <span
                    className={
                      online
                        ? "rounded-full border border-emerald-800 bg-emerald-950/60 px-2 py-0.5 text-xs text-emerald-200"
                        : "rounded-full border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300"
                    }
                  >
                    {online ? dict["team.bridgeOnline"] : dict["team.bridgeOffline"]}
                  </span>
                  <span className="text-neutral-400">{node.host_os}</span>
                  <span>{node.cli_pool.map((c) => c.cli).join(", ")}</span>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <form onSubmit={handleSave}>
        <fieldset
          disabled={!gates.modelRoutingEdit}
          data-feature-gate={gates.modelRoutingEdit ? undefined : "disabled"}
          data-feature-id="modelRoutingEdit"
          aria-describedby="team-routing-disabled-desc"
          className={`m-0 rounded-lg border border-neutral-800 p-3 ${gates.modelRoutingEdit ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
            {gates.modelRoutingEdit ? null : <DisabledBadge label={dict["team.readySoon"]} />}
          </div>
          <p id="team-routing-disabled-desc" style={{ margin: "0 0 0.75rem", fontSize: 12 }}>
            {dict["team.featureNoApiNote"]}
          </p>
        <div style={{ marginBottom: "0.85rem" }}>
          <label style={{ marginRight: 16, cursor: "pointer" }}>
            <input
              type="radio"
              name="cli_mode"
              checked={sharedSingleCli}
              onChange={() => setSharedSingleCli(true)}
            />{" "}
            {dict["team.routingSharedSingleCli"]}
          </label>
          <label style={{ cursor: "pointer" }}>
            <input
              type="radio"
              name="cli_mode"
              checked={!sharedSingleCli}
              onChange={() => setSharedSingleCli(false)}
            />{" "}
            {dict["team.routingMultiCli"]}
          </label>
        </div>

        <div style={{ display: "grid", gap: "0.75rem", marginBottom: "1rem" }}>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingTier3"]}</div>
            <input
              type="text"
              value={tier3}
              onChange={(e) => setTier3(e.target.value)}
              className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-neutral-100"
            />
          </label>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingTier2Dev"]}</div>
            <input
              type="text"
              value={tier2Dev}
              onChange={(e) => setTier2Dev(e.target.value)}
              className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-neutral-100"
            />
          </label>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingTier2Review"]}</div>
            <input
              type="text"
              value={tier2Review}
              onChange={(e) => setTier2Review(e.target.value)}
              className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-neutral-100"
            />
          </label>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingFallbackOrder"]}</div>
            <input
              type="text"
              value={fallbackText}
              onChange={(e) => setFallbackText(e.target.value)}
              placeholder="claude, codex"
              className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-neutral-100"
            />
          </label>
        </div>

        {error && (
          <div role="alert" className="mb-2 text-red-400">
            {error}
          </div>
        )}
        {message && (
          <div role="status" className="mb-2 text-emerald-400">
            {message}
          </div>
        )}

        <button
          type="submit"
          disabled={saving}
          className="cursor-pointer rounded-lg border-0 bg-blue-600 px-4 py-2 font-semibold text-neutral-100 hover:bg-blue-500"
        >
          {saving ? dict["common.saving"] : dict["team.saveSettings"]}
        </button>
        </fieldset>
      </form>

      <div
        data-testid="team-invites-section"
        className="mt-5 rounded-[10px] border border-neutral-800 bg-neutral-950 px-4 py-3.5"
      >
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginBottom: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 15 }}>{dict["team.invitesTitle"]}</strong>
            <span
              data-testid="team-plan-badge"
              className="rounded-full border border-indigo-800 bg-indigo-950/60 px-2 py-0.5 text-xs font-semibold text-indigo-200"
            >
              {dict["team.planLabel"]}: {planBadgeLabel}
            </span>
          </div>
          <button
            type="button"
            data-testid="team-invite-create-btn"
            disabled={creatingInvite}
            onClick={handleCreateInvite}
            className="cursor-pointer rounded-lg border-0 bg-blue-600 px-3.5 py-1.5 text-[13px] font-semibold text-neutral-100 hover:bg-blue-500"
          >
            {creatingInvite ? dict["team.inviteCreating"] : dict["team.inviteCreateBtn"]}
          </button>
        </div>

        {inviteUrl && (
          <div style={{ marginBottom: 10, fontSize: 13, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <strong>{dict["team.inviteCreatedLabel"]}:</strong> <code data-testid="team-invite-url">{inviteUrl}</code>
            <button
              type="button"
              data-testid="team-invite-copy-btn"
              onClick={() => {
                const fullUrl =
                  typeof window !== "undefined" && inviteUrl.startsWith("/")
                    ? `${window.location.origin}${inviteUrl}`
                    : inviteUrl
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                  navigator.clipboard.writeText(fullUrl).then(() => {
                    setInviteCopied(true)
                    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
                    copyTimerRef.current = setTimeout(() => setInviteCopied(false), 2000)
                  }).catch(() => {})
                }
              }}
              className="cursor-pointer rounded-md border border-neutral-800 bg-neutral-900 px-2 py-0.5 text-xs font-semibold text-neutral-100"
            >
              {inviteCopied ? (locale === "en" ? "Copied" : "복사됨") : (locale === "en" ? "Copy link" : "링크 복사")}
            </button>
          </div>
        )}

        {initialMembers.length === 0 ? (
          <div className="text-[13px] text-neutral-400">{dict["team.membersEmpty"]}</div>
        ) : (
          <ul className="m-0 grid list-none gap-1.5 p-0">
            {initialMembers.map((member) => (
              <li
                key={member.user_id}
                className="flex flex-wrap items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1.5 text-[13px]"
              >
                <strong>{member.user_id}</strong>
                <span
                  className="rounded-full border border-blue-800 bg-blue-950/60 px-2 py-0.5 text-xs text-blue-200"
                >
                  {member.role}
                </span>
                <span
                  className={
                    member.status === "active"
                      ? "rounded-full border border-emerald-800 bg-emerald-950/60 px-2 py-0.5 text-xs text-emerald-200"
                      : "rounded-full border border-amber-800 bg-amber-950/60 px-2 py-0.5 text-xs text-amber-200"
                  }
                >
                  {member.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div
        data-testid="team-domain-verify-section"
        className="mt-5 rounded-[10px] border border-neutral-800 bg-neutral-950 px-4 py-3.5"
      >
        <fieldset
          disabled={!gates.customDomainVerify}
          data-feature-gate={gates.customDomainVerify ? undefined : "disabled"}
          data-feature-id="customDomainVerify"
          aria-describedby="team-domain-verify-disabled-desc"
          className={`m-0 rounded-lg border border-neutral-800 p-3 ${gates.customDomainVerify ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
            {gates.customDomainVerify ? null : <DisabledBadge label={dict["team.readySoon"]} />}
          </div>
          <p id="team-domain-verify-disabled-desc" style={{ margin: "0 0 0.75rem", fontSize: 12 }}>
            {dict["team.featureNoApiNote"]}
          </p>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginBottom: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 15 }}>{dict["team.domainVerifyTitle"]}</strong>
            <span
              data-testid="team-domain-tls-badge"
              className={
                domainStatus.tls_status === "active"
                  ? "rounded-full border border-emerald-800 bg-emerald-950/60 px-2 py-0.5 text-xs font-semibold text-emerald-200"
                  : "rounded-full border border-amber-800 bg-amber-950/60 px-2 py-0.5 text-xs font-semibold text-amber-200"
              }
            >
              {domainStatus.tls_status === "active" ? dict["team.domainTlsActive"] : dict["team.domainTlsPending"]}
            </span>
          </div>
          <button
            type="button"
            data-testid="team-domain-verify-btn"
            disabled={verifyingDomain}
            onClick={handleVerifyDomain}
            className="cursor-pointer rounded-lg border-0 bg-blue-600 px-3.5 py-1.5 text-[13px] font-semibold text-neutral-100 hover:bg-blue-500"
          >
            {verifyingDomain ? dict["team.domainVerifying"] : dict["team.domainVerifyBtn"]}
          </button>
        </div>
        <div className="mb-3">
          <label className="block">
            <div className="mb-1 font-semibold">{dict["team.customDomainLabel"]}</div>
            <input
              type="text"
              data-testid="team-custom-domain-input"
              value={customDomain}
              onChange={(e) => setCustomDomain(e.target.value)}
              placeholder={dict["team.customDomainPlaceholder"]}
              className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-neutral-100"
            />
          </label>
        </div>
        <div className="text-[13px] text-neutral-400">
          <code>CNAME → teams.naia.land</code> · {dict["team.customDomainCnameGuide"]}
        </div>
        </fieldset>
      </div>

      <div
        data-testid="team-onprem-bundle-section"
        className="mt-5 rounded-[10px] border border-neutral-800 bg-neutral-950 px-4 py-3.5"
      >
        <fieldset
          disabled={!gates.onpremBundleIssue}
          data-feature-gate={gates.onpremBundleIssue ? undefined : "disabled"}
          data-feature-id="onpremBundleIssue"
          aria-describedby="team-onprem-bundle-disabled-desc"
          className={`m-0 rounded-lg border border-neutral-800 p-3 ${gates.onpremBundleIssue ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
            {gates.onpremBundleIssue ? null : <DisabledBadge label={dict["team.readySoonTier3"]} />}
          </div>
          <p id="team-onprem-bundle-disabled-desc" style={{ margin: "0 0 0.75rem", fontSize: 12 }}>
            {dict["team.featureNoApiNote"]}
          </p>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginBottom: 8,
          }}
        >
          <strong style={{ fontSize: 15 }}>{dict["team.onpremTitle"]}</strong>
          <button
            type="button"
            data-testid="team-onprem-generate-btn"
            disabled={generatingOnprem}
            onClick={handleGenerateOnprem}
            className="cursor-pointer rounded-lg border-0 bg-blue-600 px-3.5 py-1.5 text-[13px] font-semibold text-neutral-100 hover:bg-blue-500"
          >
            {generatingOnprem ? dict["team.onpremGenerating"] : dict["team.onpremGenerateBtn"]}
          </button>
        </div>
        <div className={`text-[13px] text-neutral-400 ${onpremBundle ? "mb-2.5" : ""}`}>
          {dict["team.onpremDesc"]}
        </div>
        {gates.onpremBundleIssue && onpremBundle && (
          <div className="grid gap-2 text-xs">
            <div>
              <div className="mb-1 font-semibold">{dict["team.onpremDockerLabel"]}</div>
              <pre
                data-testid="team-onprem-docker-cmd"
                className="m-0 overflow-x-auto rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2"
              >
                <code>{onpremBundle.docker_command}</code>
              </pre>
            </div>
            <div>
              <div className="mb-1 font-semibold">{dict["team.onpremSystemdLabel"]}</div>
              <pre
                data-testid="team-onprem-systemd-cmd"
                className="m-0 overflow-x-auto rounded-md border border-neutral-800 bg-neutral-900 px-3 py-2"
              >
                <code>{onpremBundle.systemd_command}</code>
              </pre>
            </div>
          </div>
        )}
        </fieldset>
      </div>

      <div
        data-testid="team-tier3-harness-card"
        className="mt-5 rounded-[10px] border border-neutral-800 bg-neutral-950 px-4 py-3.5"
      >
        <fieldset
          disabled={!gates.tier3HarnessPreview}
          data-feature-gate={gates.tier3HarnessPreview ? undefined : "disabled"}
          data-feature-id="tier3HarnessPreview"
          aria-describedby="team-tier3-harness-desc"
          className={`m-0 rounded-lg border border-neutral-800 p-3 ${gates.tier3HarnessPreview ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <strong className="text-[15px]">{dict["team.tier3HarnessTitle"]}</strong>
            {gates.tier3HarnessPreview ? null : <DisabledBadge label={dict["team.readySoonTier3"]} />}
          </div>
          <p id="team-tier3-harness-desc" className="mt-0 mb-3 text-xs">
            {dict["team.tier3HarnessDesc"]}
          </p>
          <ul className="m-0 grid list-none gap-1.5 p-0 text-[13px]">
            <li
              data-testid="team-tier3-slot-skilltools"
              className="rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1.5"
            >
              SKILL.md
            </li>
            <li
              data-testid="team-tier3-slot-deploygate"
              className="rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1.5"
            >
              deploy-plan
            </li>
            <li
              data-testid="team-tier3-slot-workerreview"
              className="rounded-md border border-neutral-800 bg-neutral-900 px-2 py-1.5"
            >
              Tier 2
            </li>
          </ul>
        </fieldset>
      </div>
    </section>
  )
}
