"use client"

import React, { useState } from "react"
import { getDict } from "../i18n/index"
import type { Locale } from "../i18n/types"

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
        style={{
          padding: "1rem 1.25rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 10,
          background: "var(--surface-muted, #f6f8fa)",
          color: "var(--text-muted, #57606a)",
        }}
      >
        <p style={{ margin: 0 }}>{dict["team.adminLocked"]}</p>
      </section>
    )
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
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
  const billingBadgeStyle =
    effectiveBilling.billing_status === "soft_frozen"
      ? { background: "#fee2e2", color: "#991b1b" }
      : effectiveBilling.billing_status === "grace"
        ? { background: "#fef3c7", color: "#92400e" }
        : { background: "#dcfce7", color: "#166534" }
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
      style={{
        padding: "1.25rem",
        border: "1px solid var(--border, #d0d7de)",
        borderRadius: 12,
        background: "var(--surface, #fff)",
      }}
    >
      <h2 style={{ marginTop: 0 }}>{dict["team.adminTitle"]}</h2>

      <div
        data-testid="team-billing-card"
        style={{
          marginBottom: "1.25rem",
          padding: "0.95rem 1rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 10,
          background: "var(--surface-muted, #f6f8fa)",
        }}
      >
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
          <strong>{dict["team.billingTitle"]}</strong>
          <span
            data-testid="team-billing-status-badge"
            style={{
              padding: "2px 8px",
              borderRadius: 999,
              fontSize: 12,
              fontWeight: 600,
              ...billingBadgeStyle,
            }}
          >
            {billingStatusLabel}
          </span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, fontSize: 13 }}>
          <span>
            {dict["team.billingMonthlyCost"]}:{" "}
            <strong>{effectiveBilling.monthly_cost.toLocaleString("en-US")} Cr</strong>
          </span>
          <span>
            {dict["team.billingBalance"]}:{" "}
            <strong>{effectiveBilling.credit_balance.toLocaleString("en-US")} Cr</strong>
          </span>
        </div>
        {effectiveBilling.billing_status === "soft_frozen" && (
          <div
            data-testid="team-billing-soft-frozen-note"
            style={{
              marginTop: 8,
              padding: "6px 10px",
              borderRadius: 8,
              background: "#fef2f2",
              color: "#991b1b",
              fontSize: 13,
              fontWeight: 500,
            }}
          >
            {dict["team.billingSoftFrozenNote"]}
          </div>
        )}
      </div>

      <div
        data-testid="team-bridge-pool-card"
        style={{
          marginBottom: "1.25rem",
          padding: "0.95rem 1rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 10,
          background: "var(--surface-muted, #f6f8fa)",
        }}
      >
        <div style={{ fontWeight: 700, marginBottom: 8 }}>{dict["team.bridgePoolTitle"]}</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10, fontSize: 13 }}>
          <span style={{ padding: "2px 8px", borderRadius: 999, background: "#dbeafe", color: "#1e40af" }}>
            {dict["team.routingTier3"]}: <strong>{tier3}</strong>
          </span>
          <span style={{ padding: "2px 8px", borderRadius: 999, background: "#e0e7ff", color: "#3730a3" }}>
            {dict["team.routingTier2Dev"]}: <strong>{tier2Dev}</strong>
          </span>
          <span style={{ padding: "2px 8px", borderRadius: 999, background: "#dcfce7", color: "#166534" }}>
            {dict["team.routingTier2Review"]}: <strong>{reviewModeLabel}</strong>
          </span>
        </div>

        {showSingleModelAdvisory && (
          <div
            data-testid="team-bridge-advisory-badge"
            style={{
              marginBottom: 10,
              padding: "6px 10px",
              borderRadius: 8,
              background: "#fef3c7",
              color: "#92400e",
              fontSize: 13,
              fontWeight: 500,
            }}
          >
            {dict["team.bridgeAdvisoryAddSecondCli"]}
          </div>
        )}

        {initialBridgeNodes.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--text-muted, #57606a)" }}>{dict["team.bridgePoolEmpty"]}</div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}>
            {initialBridgeNodes.map((node) => {
              const online = node.status === "online"
              return (
                <li
                  key={node.id}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 8,
                    padding: "6px 8px",
                    borderRadius: 6,
                    background: "var(--surface, #fff)",
                    border: "1px solid var(--border, #d0d7de)",
                    fontSize: 13,
                  }}
                >
                  <strong>{node.node_name}</strong>
                  <span
                    style={{
                      padding: "1px 7px",
                      borderRadius: 999,
                      fontSize: 12,
                      background: online ? "#dcfce7" : "#f1f5f9",
                      color: online ? "#166534" : "#475569",
                    }}
                  >
                    {online ? dict["team.bridgeOnline"] : dict["team.bridgeOffline"]}
                  </span>
                  <span style={{ color: "var(--text-muted, #57606a)" }}>{node.host_os}</span>
                  <span>{node.cli_pool.map((c) => c.cli).join(", ")}</span>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <form onSubmit={handleSave}>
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
              style={{ width: "100%", padding: "0.45rem 0.65rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
            />
          </label>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingTier2Dev"]}</div>
            <input
              type="text"
              value={tier2Dev}
              onChange={(e) => setTier2Dev(e.target.value)}
              style={{ width: "100%", padding: "0.45rem 0.65rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
            />
          </label>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingTier2Review"]}</div>
            <input
              type="text"
              value={tier2Review}
              onChange={(e) => setTier2Review(e.target.value)}
              style={{ width: "100%", padding: "0.45rem 0.65rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
            />
          </label>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.routingFallbackOrder"]}</div>
            <input
              type="text"
              value={fallbackText}
              onChange={(e) => setFallbackText(e.target.value)}
              placeholder="claude, codex"
              style={{ width: "100%", padding: "0.45rem 0.65rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
            />
          </label>
        </div>

        <div style={{ marginBottom: "1rem" }}>
          <label style={{ display: "block" }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.customDomainLabel"]}</div>
            <input
              type="text"
              value={customDomain}
              onChange={(e) => setCustomDomain(e.target.value)}
              placeholder={dict["team.customDomainPlaceholder"]}
              style={{ width: "100%", padding: "0.45rem 0.65rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
            />
          </label>
          <small style={{ display: "block", marginTop: 4, color: "var(--text-muted, #57606a)" }}>
            {dict["team.customDomainCnameGuide"]}
          </small>
        </div>

        {error && (
          <div role="alert" style={{ color: "#cf222e", marginBottom: 8 }}>
            {error}
          </div>
        )}
        {message && (
          <div role="status" style={{ color: "#1a7f37", marginBottom: 8 }}>
            {message}
          </div>
        )}

        <button
          type="submit"
          disabled={saving}
          style={{
            padding: "0.55rem 1.1rem",
            borderRadius: 8,
            border: "none",
            background: "var(--accent, #2563eb)",
            color: "#fff",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {saving ? dict["common.saving"] : dict["team.saveSettings"]}
        </button>
      </form>

      <div
        data-testid="team-invites-section"
        style={{
          marginTop: "1.25rem",
          padding: "0.95rem 1rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 10,
          background: "var(--surface-muted, #f6f8fa)",
        }}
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
              style={{
                padding: "2px 8px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
                background: "#e0e7ff",
                color: "#3730a3",
              }}
            >
              {dict["team.planLabel"]}: {planBadgeLabel}
            </span>
          </div>
          <button
            type="button"
            data-testid="team-invite-create-btn"
            disabled={creatingInvite}
            onClick={handleCreateInvite}
            style={{
              padding: "0.4rem 0.85rem",
              borderRadius: 8,
              border: "none",
              background: "var(--accent, #2563eb)",
              color: "#fff",
              fontWeight: 600,
              fontSize: 13,
              cursor: "pointer",
            }}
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
              style={{
                padding: "2px 8px",
                borderRadius: 6,
                border: "1px solid var(--border, #d0d7de)",
                background: "var(--surface, #fff)",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {inviteCopied ? (locale === "en" ? "Copied" : "복사됨") : (locale === "en" ? "Copy link" : "링크 복사")}
            </button>
          </div>
        )}

        {initialMembers.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--text-muted, #57606a)" }}>{dict["team.membersEmpty"]}</div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}>
            {initialMembers.map((member) => (
              <li
                key={member.user_id}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 8px",
                  borderRadius: 6,
                  background: "var(--surface, #fff)",
                  border: "1px solid var(--border, #d0d7de)",
                  fontSize: 13,
                }}
              >
                <strong>{member.user_id}</strong>
                <span
                  style={{
                    padding: "1px 7px",
                    borderRadius: 999,
                    fontSize: 12,
                    background: "#dbeafe",
                    color: "#1e40af",
                  }}
                >
                  {member.role}
                </span>
                <span
                  style={{
                    padding: "1px 7px",
                    borderRadius: 999,
                    fontSize: 12,
                    background: member.status === "active" ? "#dcfce7" : "#fef3c7",
                    color: member.status === "active" ? "#166534" : "#92400e",
                  }}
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
        style={{
          marginTop: "1.25rem",
          padding: "0.95rem 1rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 10,
          background: "var(--surface-muted, #f6f8fa)",
        }}
      >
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
              style={{
                padding: "2px 8px",
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 600,
                background: domainStatus.tls_status === "active" ? "#dcfce7" : "#fef3c7",
                color: domainStatus.tls_status === "active" ? "#166534" : "#92400e",
              }}
            >
              {domainStatus.tls_status === "active" ? dict["team.domainTlsActive"] : dict["team.domainTlsPending"]}
            </span>
          </div>
          <button
            type="button"
            data-testid="team-domain-verify-btn"
            disabled={verifyingDomain}
            onClick={handleVerifyDomain}
            style={{
              padding: "0.4rem 0.85rem",
              borderRadius: 8,
              border: "none",
              background: "var(--accent, #2563eb)",
              color: "#fff",
              fontWeight: 600,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            {verifyingDomain ? dict["team.domainVerifying"] : dict["team.domainVerifyBtn"]}
          </button>
        </div>
        <div style={{ fontSize: 13, color: "var(--text-muted, #57606a)" }}>
          <code>CNAME → teams.naia.land</code> · {dict["team.customDomainCnameGuide"]}
        </div>
      </div>

      <div
        data-testid="team-onprem-bundle-section"
        style={{
          marginTop: "1.25rem",
          padding: "0.95rem 1rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 10,
          background: "var(--surface-muted, #f6f8fa)",
        }}
      >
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
            style={{
              padding: "0.4rem 0.85rem",
              borderRadius: 8,
              border: "none",
              background: "var(--accent, #2563eb)",
              color: "#fff",
              fontWeight: 600,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            {generatingOnprem ? dict["team.onpremGenerating"] : dict["team.onpremGenerateBtn"]}
          </button>
        </div>
        <div style={{ fontSize: 13, color: "var(--text-muted, #57606a)", marginBottom: onpremBundle ? 10 : 0 }}>
          {dict["team.onpremDesc"]}
        </div>
        {onpremBundle && (
          <div style={{ display: "grid", gap: 8, fontSize: 12 }}>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.onpremDockerLabel"]}</div>
              <pre
                data-testid="team-onprem-docker-cmd"
                style={{
                  margin: 0,
                  padding: "0.5rem 0.75rem",
                  borderRadius: 6,
                  background: "var(--surface, #fff)",
                  border: "1px solid var(--border, #d0d7de)",
                  overflowX: "auto",
                }}
              >
                <code>{onpremBundle.docker_command}</code>
              </pre>
            </div>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{dict["team.onpremSystemdLabel"]}</div>
              <pre
                data-testid="team-onprem-systemd-cmd"
                style={{
                  margin: 0,
                  padding: "0.5rem 0.75rem",
                  borderRadius: 6,
                  background: "var(--surface, #fff)",
                  border: "1px solid var(--border, #d0d7de)",
                  overflowX: "auto",
                }}
              >
                <code>{onpremBundle.systemd_command}</code>
              </pre>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
