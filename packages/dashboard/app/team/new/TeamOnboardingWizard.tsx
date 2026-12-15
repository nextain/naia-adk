"use client"

import React, { useEffect, useState } from "react"
import { getDict } from "../../i18n/index"
import type { Locale } from "../../i18n/types"
import {
  TEAM_FEATURE_DISABLED_CLASS,
  resolveTeamFeatureGates,
  type TeamFeatureGates,
} from "../featureGates"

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
  initialPreset?: TeamPreset
  /** F1-B: optional Gate 3 unlocks for testing. Defaults keep Gate 2 `disabled` gray UI. */
  featureGates?: Partial<TeamFeatureGates>
}

const PRESET_CHANNELS: Record<TeamPreset, string[]> = {
  solo: ["일반", "업무-요청", "개발-노트"],
  product: ["일반", "업무-요청", "기획-스펙", "개발-리뷰"],
  marketing: ["일반", "업무-요청", "콘텐츠-일정", "지표-브리프"],
  custom: ["일반", "업무-요청"],
}

const PRESET_GROUPS: Record<TeamPreset, Array<{ handle: string; name: string }>> = {
  solo: [{ handle: "base", name: "기본" }],
  product: [
    { handle: "base", name: "기본" },
    { handle: "product", name: "제품" },
  ],
  marketing: [
    { handle: "base", name: "기본" },
    { handle: "marketing", name: "마케팅·운영" },
  ],
  custom: [{ handle: "base", name: "기본" }],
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
  initialPreset = "solo",
  featureGates,
}: TeamOnboardingWizardProps) {
  const dict = getDict(locale)
  const gates = resolveTeamFeatureGates(featureGates)
  const [name, setName] = useState("")
  const [slug, setSlug] = useState("")
  const [slugTouched, setSlugTouched] = useState(false)
  const [slugStatus, setSlugStatus] = useState<{
    available: boolean
    reason?: string
    normalized: string
  } | null>(null)
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("local_bridge")
  const [preset, setPreset] = useState<TeamPreset>(initialPreset)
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
        className="mx-auto my-8 max-w-[640px] rounded-xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100"
      >
        <h2 className="mt-0 text-xl font-bold">{dict["team.createdTitle"]}</h2>
        <p className="mt-1 mb-4">
          <strong>{created.name}</strong> — <code>www.naia.land{created.url}</code>
        </p>

        <fieldset
          disabled={!gates.pairingExecution}
          data-feature-gate={gates.pairingExecution ? undefined : "disabled"}
          data-feature-id="pairingExecution"
          aria-describedby="team-pairing-disabled-desc"
          className={`mb-5 rounded-lg border border-neutral-800 p-3 ${gates.pairingExecution ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div className="mb-1 flex items-center gap-2">
            <strong>{dict["team.pairingDisabledTitle"]}</strong>
            {gates.pairingExecution ? null : (
              <span className="inline-block rounded-full border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-[11px] font-bold text-neutral-400">
                {dict["team.readySoon"]}
              </span>
            )}
          </div>
          <p id="team-pairing-disabled-desc" className="mt-0 mb-3 text-[0.85rem]">
            {dict["team.pairingDisabledDesc"]}
          </p>
          <div className="mb-4">
            <label className="mb-1 block font-semibold">
              {dict["team.pairingTokenLabel"]}
            </label>
            <code
              data-testid="team-pairing-token"
              className="block break-all rounded-md bg-neutral-950 px-3 py-2 text-neutral-100"
            >
              {created.pairing_token}
            </code>
            <small className="text-neutral-400">
              {dict["team.pairingTokenOnceNote"]}
            </small>
          </div>

          <div className="mb-5">
            <label className="mb-1 block font-semibold">
              {dict["team.installCmdLabel"]}
            </label>
            <pre
              data-testid="team-install-cmd"
              className="m-0 overflow-x-auto rounded-md bg-neutral-950 p-3 text-neutral-100"
            >
              {created.install_cmd}
            </pre>
          </div>
        </fieldset>

        <a
          href={created.url}
          data-testid="team-enter-link"
          className="inline-block rounded-lg bg-blue-600 px-5 py-2.5 font-semibold text-neutral-100 no-underline hover:bg-blue-500"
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
      className="mx-auto my-8 max-w-[640px] rounded-xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100"
    >
      <h1 className="mt-0 text-2xl font-bold">{dict["team.createTitle"]}</h1>
      <p className="mt-1 mb-4 text-neutral-400">
        {dict["team.createSubtitle"]}
      </p>

      <div
        data-testid="team-bridge-prep-notice"
        role="note"
        className="mb-4 rounded-lg border border-blue-800 bg-blue-950/60 px-4 py-3 text-[0.85rem] text-blue-200"
      >
        <strong className="mb-1 block">{dict["team.bridgePrepTitle"]}</strong>
        <span>{dict["team.bridgePrepDesc"]}</span>
      </div>

      <div className="mb-4">
        <label htmlFor="team-name-input" className="mb-1 block font-semibold">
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
          className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-neutral-100"
        />
      </div>

      <div className="mb-4">
        <label htmlFor="team-slug-input" className="mb-1 block font-semibold">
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
          className="w-full rounded-md border border-neutral-800 bg-neutral-950 px-3 py-2 text-neutral-100"
        />
        <div className="mt-1.5 text-sm text-neutral-400">
          {dict["team.slugPreviewLabel"]}:{" "}
          <strong data-testid="team-slug-preview" className="text-neutral-200">
            www.naia.land/team/{effectiveSlug || "{slug}"}
          </strong>
        </div>
        {slugHint && (
          <div
            data-testid="team-slug-status"
            className={`mt-1 text-[0.85rem] ${slugStatus?.available ? "text-emerald-400" : "text-red-400"}`}
          >
            {slugHint}
          </div>
        )}
      </div>

      <fieldset className="mb-4 border-0 p-0">
        <legend className="mb-1.5 font-semibold">{dict["team.modeLabel"]}</legend>
        <label className="mb-2 block cursor-pointer">
          <input
            type="radio"
            name="execution_mode"
            value="local_bridge"
            checked={executionMode === "local_bridge"}
            onChange={() => setExecutionMode("local_bridge")}
          />{" "}
          <strong>{dict["team.modeLocal"]}</strong>
          <div className="ml-5 text-[0.85rem] text-neutral-400">
            {dict["team.modeLocalDesc"]}
          </div>
        </label>
        <fieldset
          disabled={!gates.onpremServerMode}
          data-feature-gate={gates.onpremServerMode ? undefined : "disabled"}
          data-feature-id="onpremServerMode"
          aria-describedby="team-onprem-disabled-desc"
          className={`mt-2 rounded-lg border border-neutral-800 px-3 py-2 ${gates.onpremServerMode ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <div className="mb-1 flex items-center gap-2">
            {gates.onpremServerMode ? null : (
              <span className="inline-block rounded-full border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-[11px] font-bold text-neutral-400">
                {dict["team.readySoonTier3"]}
              </span>
            )}
          </div>
          <p id="team-onprem-disabled-desc" className="mt-0 mb-2 text-[0.85rem]">
            {dict["team.onpremDisabledDesc"]}
          </p>
          <label className="block cursor-pointer">
            <input
              type="radio"
              name="execution_mode"
              value="onprem_bridge"
              checked={executionMode === "onprem_bridge"}
              onChange={() => setExecutionMode("onprem_bridge")}
            />{" "}
            <strong>{dict["team.modeOnprem"]}</strong>
            <div className="ml-5 text-[0.85rem] text-neutral-400">
              {dict["team.modeOnpremDesc"]}
            </div>
          </label>
        </fieldset>
      </fieldset>

      <div
        data-testid="team-preset-preview"
        className="mb-5 rounded-lg border border-neutral-800 bg-neutral-950 px-4 py-3 text-[0.85rem]"
      >
        <strong className="mb-1 block">{dict["team.presetPreviewTitle"]}</strong>
        <div className="mb-1 flex flex-wrap gap-1.5">
          {PRESET_CHANNELS[preset].map((channel) => (
            <span
              key={channel}
              className="rounded-full border border-blue-800 bg-blue-950/60 px-2 py-0.5 text-xs text-blue-200"
            >
              #{channel}
            </span>
          ))}
          {PRESET_GROUPS[preset].map((group) => (
            <span
              key={group.handle}
              data-testid={`team-preset-group-${group.handle}`}
              className="rounded-full border border-emerald-800 bg-emerald-950/60 px-2 py-0.5 text-xs text-emerald-200"
            >
              {group.name}
            </span>
          ))}
        </div>
        <span className="text-[0.8rem] text-neutral-400">{dict["team.presetPreviewDesc"]}</span>
      </div>

      <fieldset className="mb-5 border-0 p-0">
        <legend className="mb-1.5 font-semibold">{dict["team.presetLabel"]}</legend>
        <div className="grid grid-cols-2 gap-2">
          {presets.map((item) => (
            <label
              key={item.id}
              className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-neutral-800 bg-neutral-950/60 px-3 py-2"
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
        <div role="alert" className="mb-4 text-[0.9rem] text-red-400">
          {error}
        </div>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="cursor-pointer rounded-lg border-0 bg-blue-600 px-5 py-2.5 font-semibold text-neutral-100 hover:bg-blue-500"
      >
        {submitting ? dict["team.creating"] : dict["team.submitCreate"]}
      </button>
    </form>
  )
}
