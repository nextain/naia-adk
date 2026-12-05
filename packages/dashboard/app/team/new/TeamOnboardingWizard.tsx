"use client"

import React, { useEffect, useState } from "react"
import { getDict } from "../../i18n/index"
import type { Locale } from "../../i18n/types"

export type ExecutionMode = "local_bridge" | "onprem_bridge"
export type TeamPreset = "solo" | "product" | "marketing" | "custom"

export interface CreatedTeamResult {
  slug: string
  name: string
  url: string
  pairing_token: string
  install_cmd: string
}

export interface TeamOnboardingWizardProps {
  locale?: Locale
  initialCreated?: CreatedTeamResult | null
}

function slugifyDraft(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
}

export function TeamOnboardingWizard({
  locale = "ko",
  initialCreated = null,
}: TeamOnboardingWizardProps) {
  const dict = getDict(locale)
  const [name, setName] = useState("")
  const [slug, setSlug] = useState("")
  const [slugTouched, setSlugTouched] = useState(false)
  const [slugStatus, setSlugStatus] = useState<{
    available: boolean
    reason?: string
    normalized: string
  } | null>(null)
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("local_bridge")
  const [preset, setPreset] = useState<TeamPreset>("solo")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<CreatedTeamResult | null>(initialCreated)

  const effectiveSlug = slug.trim().toLowerCase()

  useEffect(() => {
    if (!effectiveSlug) {
      setSlugStatus(null)
      return
    }
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/portal/teams/slug-check?slug=${encodeURIComponent(effectiveSlug)}`)
        if (!res.ok) return
        const data = await res.json()
        setSlugStatus({
          available: Boolean(data.available),
          reason: data.reason,
          normalized: String(data.normalized ?? effectiveSlug),
        })
      } catch {
        // ignore transient network check error
      }
    }, 250)
    return () => clearTimeout(timer)
  }, [effectiveSlug])

  const handleNameChange = (value: string) => {
    setName(value)
    if (!slugTouched) {
      setSlug(slugifyDraft(value))
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      const res = await fetch("/api/portal/teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          slug: effectiveSlug,
          execution_mode: executionMode,
          preset,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setError(typeof data.error === "string" ? data.error : `HTTP ${res.status}`)
        return
      }
      setCreated({
        slug: String(data.team?.slug ?? effectiveSlug),
        name: String(data.team?.name ?? name.trim()),
        url: String(data.url ?? `/team/${effectiveSlug}`),
        pairing_token: String(data.pairing_token ?? ""),
        install_cmd: String(data.install_cmd ?? ""),
      })
    } catch {
      setError("Network error")
    } finally {
      setSubmitting(false)
    }
  }

  if (created) {
    return (
      <section
        data-testid="team-created-card"
        style={{
          maxWidth: 640,
          margin: "2rem auto",
          padding: "1.5rem",
          border: "1px solid var(--border, #d0d7de)",
          borderRadius: 12,
          background: "var(--surface, #fff)",
        }}
      >
        <h2 style={{ marginTop: 0 }}>{dict["team.createdTitle"]}</h2>
        <p style={{ margin: "0.25rem 0 1rem" }}>
          <strong>{created.name}</strong> — <code>www.naia.land{created.url}</code>
        </p>

        <div style={{ marginBottom: "1rem" }}>
          <label style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
            {dict["team.pairingTokenLabel"]}
          </label>
          <code
            data-testid="team-pairing-token"
            style={{
              display: "block",
              padding: "0.5rem 0.75rem",
              borderRadius: 6,
              background: "var(--surface-muted, #f6f8fa)",
              wordBreak: "break-all",
            }}
          >
            {created.pairing_token}
          </code>
          <small style={{ color: "var(--text-muted, #57606a)" }}>
            {dict["team.pairingTokenOnceNote"]}
          </small>
        </div>

        <div style={{ marginBottom: "1.25rem" }}>
          <label style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
            {dict["team.installCmdLabel"]}
          </label>
          <pre
            data-testid="team-install-cmd"
            style={{
              margin: 0,
              padding: "0.75rem",
              borderRadius: 6,
              background: "var(--surface-muted, #f6f8fa)",
              overflowX: "auto",
            }}
          >
            {created.install_cmd}
          </pre>
        </div>

        <a
          href={created.url}
          data-testid="team-enter-link"
          style={{
            display: "inline-block",
            padding: "0.6rem 1.2rem",
            borderRadius: 8,
            background: "var(--accent, #2563eb)",
            color: "#fff",
            textDecoration: "none",
            fontWeight: 600,
          }}
        >
          {dict["team.enterTeam"]}
        </a>
      </section>
    )
  }

  const slugHint = (() => {
    if (!slugStatus) return null
    if (slugStatus.available) return dict["team.slugAvailable"]
    if (slugStatus.reason === "taken") return dict["team.slugTaken"]
    if (slugStatus.reason === "reserved") return dict["team.slugReserved"]
    return dict["team.slugInvalid"]
  })()

  const presets: { id: TeamPreset; label: string }[] = [
    { id: "solo", label: dict["team.presetSolo"] },
    { id: "product", label: dict["team.presetProduct"] },
    { id: "marketing", label: dict["team.presetMarketing"] },
    { id: "custom", label: dict["team.presetCustom"] },
  ]

  return (
    <form
      data-testid="team-create-form"
      onSubmit={handleSubmit}
      style={{
        maxWidth: 640,
        margin: "2rem auto",
        padding: "1.5rem",
        border: "1px solid var(--border, #d0d7de)",
        borderRadius: 12,
        background: "var(--surface, #fff)",
      }}
    >
      <h1 style={{ marginTop: 0 }}>{dict["team.createTitle"]}</h1>
      <p style={{ color: "var(--text-muted, #57606a)", marginTop: 0 }}>
        {dict["team.createSubtitle"]}
      </p>

      <div style={{ marginBottom: "1rem" }}>
        <label htmlFor="team-name-input" style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
          {dict["team.nameLabel"]}
        </label>
        <input
          id="team-name-input"
          name="name"
          type="text"
          required
          value={name}
          onChange={(e) => handleNameChange(e.target.value)}
          placeholder={dict["team.namePlaceholder"]}
          style={{ width: "100%", padding: "0.5rem 0.75rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
        />
      </div>

      <div style={{ marginBottom: "1rem" }}>
        <label htmlFor="team-slug-input" style={{ display: "block", fontWeight: 600, marginBottom: 4 }}>
          {dict["team.slugLabel"]}
        </label>
        <input
          id="team-slug-input"
          name="slug"
          type="text"
          required
          value={slug}
          onChange={(e) => {
            setSlugTouched(true)
            setSlug(e.target.value)
          }}
          placeholder="acme-team"
          style={{ width: "100%", padding: "0.5rem 0.75rem", borderRadius: 6, border: "1px solid var(--border, #d0d7de)" }}
        />
        <div style={{ marginTop: 6, fontSize: "0.875rem", color: "var(--text-muted, #57606a)" }}>
          {dict["team.slugPreviewLabel"]}:{" "}
          <strong data-testid="team-slug-preview">www.naia.land/team/{effectiveSlug || "{slug}"}</strong>
        </div>
        {slugHint && (
          <div
            data-testid="team-slug-status"
            style={{
              marginTop: 4,
              fontSize: "0.85rem",
              color: slugStatus?.available ? "#1a7f37" : "#cf222e",
            }}
          >
            {slugHint}
          </div>
        )}
      </div>

      <fieldset style={{ border: "none", padding: 0, margin: "0 0 1rem" }}>
        <legend style={{ fontWeight: 600, marginBottom: 6 }}>{dict["team.modeLabel"]}</legend>
        <label style={{ display: "block", marginBottom: 8, cursor: "pointer" }}>
          <input
            type="radio"
            name="execution_mode"
            value="local_bridge"
            checked={executionMode === "local_bridge"}
            onChange={() => setExecutionMode("local_bridge")}
          />{" "}
          <strong>{dict["team.modeLocal"]}</strong>
          <div style={{ fontSize: "0.85rem", color: "var(--text-muted, #57606a)", marginLeft: 20 }}>
            {dict["team.modeLocalDesc"]}
          </div>
        </label>
        <label style={{ display: "block", cursor: "pointer" }}>
          <input
            type="radio"
            name="execution_mode"
            value="onprem_bridge"
            checked={executionMode === "onprem_bridge"}
            onChange={() => setExecutionMode("onprem_bridge")}
          />{" "}
          <strong>{dict["team.modeOnprem"]}</strong>
          <div style={{ fontSize: "0.85rem", color: "var(--text-muted, #57606a)", marginLeft: 20 }}>
            {dict["team.modeOnpremDesc"]}
          </div>
        </label>
      </fieldset>

      <fieldset style={{ border: "none", padding: 0, margin: "0 0 1.25rem" }}>
        <legend style={{ fontWeight: 600, marginBottom: 6 }}>{dict["team.presetLabel"]}</legend>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
          {presets.map((item) => (
            <label
              key={item.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "0.5rem 0.75rem",
                border: "1px solid var(--border, #d0d7de)",
                borderRadius: 8,
                cursor: "pointer",
              }}
            >
              <input
                type="radio"
                name="preset"
                value={item.id}
                checked={preset === item.id}
                onChange={() => setPreset(item.id)}
              />
              <span>{item.label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {error && (
        <div role="alert" style={{ color: "#cf222e", marginBottom: "1rem", fontSize: "0.9rem" }}>
          {error}
        </div>
      )}

      <button
        type="submit"
        disabled={submitting}
        style={{
          padding: "0.65rem 1.25rem",
          borderRadius: 8,
          border: "none",
          background: "var(--accent, #2563eb)",
          color: "#fff",
          fontWeight: 600,
          cursor: "pointer",
        }}
      >
        {submitting ? dict["team.creating"] : dict["team.submitCreate"]}
      </button>
    </form>
  )
}
