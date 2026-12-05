"use client"

import React, { useState } from "react"
import { getDict } from "../i18n/index"
import type { Locale } from "../i18n/types"

export interface TeamModelRouting {
  shared_single_cli: boolean
  tier3: string
  tier2_dev: string
  tier2_review: string
  fallback_order: string[]
}

export interface TeamAdminSettingsPanelProps {
  slug: string
  isAdmin: boolean
  locale?: Locale
  initialRouting?: Partial<TeamModelRouting>
  initialCustomDomain?: string | null
  onSaved?: (settings: { model_routing: TeamModelRouting; custom_domain: string | null }) => void
}

export function TeamAdminSettingsPanel({
  slug,
  isAdmin,
  locale = "ko",
  initialRouting,
  initialCustomDomain = "",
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
    </section>
  )
}
