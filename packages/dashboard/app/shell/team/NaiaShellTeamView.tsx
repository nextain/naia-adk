"use client"

import React, { useEffect, useRef, useState } from "react"
import { TeamWorkspaceShell } from "../../team/TeamWorkspaceShell"
import { TeamOnboardingWizard } from "../../team/new/TeamOnboardingWizard"
import {
  extractTeamSlugFromPath,
  isSafeShellPath,
  isTeamOnboardingPath,
  resolveAllowedParentOrigin,
} from "./shell-helpers"
import {
  TEAM_FEATURE_DISABLED_CLASS,
  resolveTeamFeatureGates,
  type TeamFeatureGates,
} from "../../team/featureGates"
import { getDict } from "../../i18n/index"

interface TeamSummary {
  slug: string
  name: string
}

interface ShellManifestResponse {
  id?: string
  entry?: string
  onboarding?: string
  allowed_shell_origins?: string[]
}

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/

function isValidTeamSlug(value: string | null | undefined): value is string {
  return Boolean(value && value !== "new" && VALID_SLUG_RE.test(value))
}

export function NaiaShellTeamView({
  initialSlug = null,
  locale = "ko",
  featureGates,
}: {
  initialSlug?: string | null
  locale?: "ko" | "en"
  /** F1-B: optional Gate 3 unlocks for testing. Defaults keep Gate 2 `disabled` gray UI. */
  featureGates?: Partial<TeamFeatureGates>
}) {
  const gates = resolveTeamFeatureGates(featureGates)
  const dict = getDict(locale)
  const validInitialSlug = isValidTeamSlug(initialSlug) ? initialSlug : null
  const [teams, setTeams] = useState<TeamSummary[]>([])
  const [activeSlug, setActiveSlug] = useState<string | null>(validInitialSlug)
  const [viewMode, setViewMode] = useState<"loading" | "workspace" | "onboarding">(
    validInitialSlug ? "workspace" : "loading",
  )
  const allowedOriginsRef = useRef<string[]>([])
  const manifestLoadedRef = useRef<boolean>(false)
  const manifestAppIdRef = useRef<string>("land.naia.team")
  const parentOriginRef = useRef<string | null>(null)
  const explicitNavigationRef = useRef<boolean>(false)
  const routeResolvedRef = useRef<boolean>(Boolean(validInitialSlug))
  const activeSlugRef = useRef<string | null>(activeSlug)
  activeSlugRef.current = activeSlug
  const viewModeRef = useRef<"loading" | "workspace" | "onboarding">(viewMode)
  viewModeRef.current = viewMode

  const currentRoute = (): string => {
    if (viewModeRef.current === "onboarding") return "/team/new"
    return activeSlugRef.current ? `/team/${activeSlugRef.current}` : "/team/new"
  }

  const postToVerifiedParent = (payload: Record<string, unknown>) => {
    if (typeof window === "undefined" || window.parent === window) return
    const targetOrigin = parentOriginRef.current
    if (!targetOrigin || !allowedOriginsRef.current.includes(targetOrigin)) return
    window.parent.postMessage(payload, targetOrigin)
  }

  useEffect(() => {
    let cancelled = false
    const pendingMessages: Array<{ origin: string; data: unknown }> = []

    const querySlug =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("team")?.trim().toLowerCase() ?? null
        : null
    const validQuerySlug = isValidTeamSlug(querySlug) ? querySlug : null
    if (validQuerySlug) {
      activeSlugRef.current = validQuerySlug
      viewModeRef.current = "workspace"
      routeResolvedRef.current = true
      setActiveSlug(validQuerySlug)
      setViewMode("workspace")
    }

    const handleVerifiedMessage = (origin: string, data: unknown) => {
      if (!allowedOriginsRef.current.includes(origin)) return
      parentOriginRef.current = origin
      if (!data || typeof data !== "object") return
      const type = (data as { type?: unknown }).type
      if (type === "naia:shell:init") {
        if (routeResolvedRef.current) {
          postToVerifiedParent({
            type: "naia:shell:ready",
            appId: manifestAppIdRef.current,
            route: currentRoute(),
          })
        }
        return
      }
      if (type === "naia:shell:navigate") {
        const targetPath = (data as { path?: unknown }).path
        if (!isSafeShellPath(targetPath)) return
        if (isTeamOnboardingPath(targetPath)) {
          explicitNavigationRef.current = true
          routeResolvedRef.current = true
          setViewMode("onboarding")
          viewModeRef.current = "onboarding"
          postToVerifiedParent({ type: "naia:shell:route-changed", route: "/team/new" })
          return
        }
        const slug = extractTeamSlugFromPath(targetPath)
        if (slug) {
          explicitNavigationRef.current = true
          routeResolvedRef.current = true
          setActiveSlug(slug)
          setViewMode("workspace")
          activeSlugRef.current = slug
          viewModeRef.current = "workspace"
          postToVerifiedParent({ type: "naia:shell:route-changed", route: `/team/${slug}` })
        }
      }
    }

    const onMessage = (event: MessageEvent) => {
      if (typeof window === "undefined" || window.parent === window || event.source !== window.parent) return
      if (!manifestLoadedRef.current) {
        if (pendingMessages.length < 32) {
          pendingMessages.push({ origin: event.origin, data: event.data })
        }
        return
      }
      handleVerifiedMessage(event.origin, event.data)
    }

    window.addEventListener("message", onMessage)

    // Load shell manifest independently so early postMessage handshakes never block on /api/portal/teams
    const manifestPromise = fetch("/api/portal/shell-manifest", { credentials: "same-origin" })
      .then((r) => (r.ok ? (r.json() as Promise<ShellManifestResponse>) : null))
      .catch(() => null)
      .then((manifest) => {
        if (cancelled) return manifest
        const allowed = Array.isArray(manifest?.allowed_shell_origins)
          ? manifest!.allowed_shell_origins!.filter((o): o is string => typeof o === "string" && o.length > 0)
          : []
        allowedOriginsRef.current = allowed
        if (typeof manifest?.id === "string" && manifest.id) {
          manifestAppIdRef.current = manifest.id
        }
        manifestLoadedRef.current = true
        if (typeof document !== "undefined" && document.referrer) {
          const verified = resolveAllowedParentOrigin(document.referrer, allowed)
          if (verified) parentOriginRef.current = verified
        }
        while (pendingMessages.length > 0) {
          const queued = pendingMessages.shift()!
          handleVerifiedMessage(queued.origin, queued.data)
        }
        return manifest
      })

    const teamsPromise = fetch("/api/portal/teams", { credentials: "same-origin" })
      .then((r) => (r.ok ? (r.json() as Promise<{ teams?: TeamSummary[] }>) : null))
      .catch(() => null)

    Promise.all([manifestPromise, teamsPromise]).then(([manifest, teamsData]) => {
      if (cancelled) return
      const list = Array.isArray(teamsData?.teams) ? teamsData!.teams! : []
      setTeams(list)
      if (!explicitNavigationRef.current) {
        const chosen = validQuerySlug ?? activeSlugRef.current ?? (list[0]?.slug ?? null)
        if (chosen) {
          setActiveSlug(chosen)
          setViewMode("workspace")
          activeSlugRef.current = chosen
          viewModeRef.current = "workspace"
        } else {
          setViewMode("onboarding")
          viewModeRef.current = "onboarding"
        }
      }
      routeResolvedRef.current = true

      postToVerifiedParent({
        type: "naia:shell:ready",
        appId: manifest?.id ?? manifestAppIdRef.current,
        route: currentRoute(),
      })
    })

    return () => {
      cancelled = true
      window.removeEventListener("message", onMessage)
    }
  }, [])

  return (
    <div data-testid="naia-shell-team-root" className="flex flex-col min-h-screen">
      <div
        data-testid="naia-shell-team-bar"
        className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-neutral-200 dark:border-neutral-800 text-xs"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-semibold shrink-0">NAIA Team</span>
          {teams.length > 1 && (
            <select
              aria-label={locale === "en" ? "Switch team" : "팀 전환"}
              data-testid="naia-shell-team-switcher"
              value={activeSlug ?? ""}
              onChange={(e) => {
                const next = e.target.value
                if (isValidTeamSlug(next)) {
                  explicitNavigationRef.current = true
                  setActiveSlug(next)
                  setViewMode("workspace")
                  activeSlugRef.current = next
                  viewModeRef.current = "workspace"
                  postToVerifiedParent({ type: "naia:shell:route-changed", route: `/team/${next}` })
                }
              }}
              className="rounded border border-neutral-300 dark:border-neutral-700 bg-transparent px-2 py-0.5 text-xs"
            >
              {!activeSlug && (
                <option value="" disabled>
                  {locale === "en" ? "Select team..." : "팀 선택..."}
                </option>
              )}
              {teams.map((t) => (
                <option key={t.slug} value={t.slug}>
                  {t.name} ({t.slug})
                </option>
              ))}
            </select>
          )}
          <a
            href="/settings/external-agents"
            data-testid="team-external-agents-link"
            className="shrink-0 px-3 py-1.5 rounded-md text-xs font-medium bg-neutral-800 text-neutral-100 hover:bg-neutral-700 transition-colors whitespace-nowrap"
          >
            {locale === "en" ? "External agents" : "외부 에이전트 연결"}
          </a>
        </div>
        <button
          type="button"
          data-testid="naia-shell-new-team-btn"
          onClick={() => {
            explicitNavigationRef.current = true
            const nextMode = viewMode === "onboarding" && activeSlug ? "workspace" : "onboarding"
            setViewMode(nextMode)
            viewModeRef.current = nextMode
            postToVerifiedParent({
              type: "naia:shell:route-changed",
              route: nextMode === "workspace" && activeSlug ? `/team/${activeSlug}` : "/team/new",
            })
          }}
          className="text-blue-600 dark:text-blue-400 font-medium hover:underline shrink-0"
        >
          {viewMode === "onboarding" && activeSlug
            ? locale === "en"
              ? "Back to Workspace"
              : "워크스페이스로 돌아가기"
            : locale === "en"
              ? "+ New Team"
              : "+ 새 팀 만들기"}
        </button>
      </div>

      <div
        data-testid="naia-shell-team-status-strip"
        className="flex flex-wrap items-center gap-2 px-3 py-1.5 border-b border-neutral-800 text-xs"
      >
        <a
          href="/shell"
          data-testid="naia-shell-back-personal"
          className="font-medium text-blue-600 dark:text-blue-400 hover:underline shrink-0"
        >
          {dict["team.backToPersonalShell"]}
        </a>
        {gates.bridgeStatusChip ? (
          <span
            data-testid="naia-shell-bridge-chip"
            data-feature-id="bridgeStatusChip"
            className="inline-flex items-center gap-1.5 rounded-full border border-neutral-800 bg-neutral-900 px-2.5 py-0.5 text-neutral-300"
          >
            <strong>{dict["team.bridgeChipTitle"]}</strong>
          </span>
        ) : (
          <span
            aria-disabled="true"
            aria-describedby="naia-shell-bridge-chip-desc"
            data-testid="naia-shell-bridge-chip"
            data-feature-gate="disabled"
            data-feature-id="bridgeStatusChip"
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 ${TEAM_FEATURE_DISABLED_CLASS}`}
          >
            <strong>{dict["team.bridgeChipTitle"]}</strong>
            <span>{dict["team.readySoon"]}</span>
            <span id="naia-shell-bridge-chip-desc">{dict["team.bridgeChipPending"]}</span>
          </span>
        )}
        <fieldset
          disabled={!gates.multiTeamNotifications}
          data-testid="naia-shell-multi-notif"
          data-feature-gate={gates.multiTeamNotifications ? undefined : "disabled"}
          data-feature-id="multiTeamNotifications"
          aria-describedby="naia-shell-multi-notif-desc"
          className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 ${gates.multiTeamNotifications ? "border-neutral-800 bg-neutral-900 text-neutral-300" : TEAM_FEATURE_DISABLED_CLASS}`}
          style={{ margin: 0, paddingLeft: "0.625rem", paddingRight: "0.625rem" }}
        >
          <input type="checkbox" aria-label={dict["team.multiNotifTitle"]} />
          <span>{dict["team.multiNotifTitle"]}</span>
          {gates.multiTeamNotifications ? null : <span>{dict["team.readySoon"]}</span>}
        </fieldset>
        <span id="naia-shell-multi-notif-desc" className="sr-only">
          {dict["team.multiNotifDesc"]}
        </span>
      </div>

      <div className="flex-1 min-h-0">
        {viewMode === "loading" ? (
          <div
            data-testid="naia-shell-loading"
            className="flex items-center justify-center p-8 text-sm text-neutral-500"
          >
            {locale === "en" ? "Loading NAIA Team..." : "NAIA Team 불러오는 중..."}
          </div>
        ) : viewMode === "workspace" && activeSlug ? (
          <TeamWorkspaceShell key={activeSlug} slug={activeSlug} locale={locale} featureGates={featureGates} />
        ) : (
          <TeamOnboardingWizard locale={locale} featureGates={featureGates} />
        )}
      </div>
    </div>
  )
}
