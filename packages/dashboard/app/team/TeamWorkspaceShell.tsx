"use client"

import React, { useEffect, useState } from "react"
import { getDict } from "../i18n/index"
import type { Locale } from "../i18n/types"
import { MessengerView } from "../messages/MessengerView"
import {
  TeamAdminSettingsPanel,
  type TeamBillingInfo,
  type TeamBridgeNode,
  type TeamMemberItem,
  type TeamModelRouting,
} from "./TeamAdminSettingsPanel"
import {
  TEAM_FEATURE_DISABLED_CLASS,
  resolveTeamFeatureGates,
  type TeamFeatureGates,
} from "./featureGates"

export interface TeamWorkspaceShellProps {
  slug: string
  locale?: Locale
  initialSettingsOpen?: boolean
  showMessenger?: boolean
  /** F1-B: optional Gate 3 unlocks for testing. Defaults keep Gate 2 `disabled` gray UI. */
  featureGates?: Partial<TeamFeatureGates>
  /** F1-B: connected preset agent count. The `#일반` notice shows while this is 0. */
  presetAgentCount?: number
}

interface LoadedTeamAdminState {
  version: number
  isAdmin: boolean
  plan: string
  routing?: Partial<TeamModelRouting>
  customDomain: string | null
  bridgeNodes: TeamBridgeNode[]
  members: TeamMemberItem[]
  billing?: TeamBillingInfo
}

type TeamAccessStatus = "loading" | "ok" | "unauthenticated" | "forbidden" | "not_found" | "error"

const EMPTY_ADMIN_STATE: LoadedTeamAdminState = {
  version: 0,
  isAdmin: true,
  plan: "starter",
  customDomain: null,
  bridgeNodes: [],
  members: [],
}

export function TeamWorkspaceShell({
  slug,
  locale = "ko",
  initialSettingsOpen = false,
  showMessenger = true,
  featureGates,
  presetAgentCount = 0,
}: TeamWorkspaceShellProps) {
  const dict = getDict(locale)
  const gates = resolveTeamFeatureGates(featureGates)
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen)
  const [access, setAccess] = useState<{ slug: string; status: TeamAccessStatus }>({
    slug,
    status: slug ? "loading" : "not_found",
  })
  const [adminState, setAdminState] = useState<LoadedTeamAdminState & { slug: string }>({
    ...EMPTY_ADMIN_STATE,
    slug,
  })

  const effectiveAccessState: TeamAccessStatus =
    access.slug === slug ? access.status : slug ? "loading" : "not_found"
  const effectiveAdminState: LoadedTeamAdminState =
    adminState.slug === slug ? adminState : EMPTY_ADMIN_STATE

  useEffect(() => {
    setAdminState((prev) => ({
      ...EMPTY_ADMIN_STATE,
      version: prev.version + 1,
      slug,
    }))
    if (!slug) {
      setAccess({ slug, status: "not_found" })
      return
    }
    let cancelled = false
    setAccess({ slug, status: "loading" })
    const encoded = encodeURIComponent(slug)
    fetch(`/api/portal/teams/${encoded}`, { credentials: "same-origin" })
      .then((res) => {
        if (cancelled) return
        if (res.status === 401) setAccess({ slug, status: "unauthenticated" })
        else if (res.status === 403) setAccess({ slug, status: "forbidden" })
        else if (res.status === 404) setAccess({ slug, status: "not_found" })
        else if (res.ok) setAccess({ slug, status: "ok" })
        else setAccess({ slug, status: "error" })
      })
      .catch(() => {
        if (!cancelled) setAccess({ slug, status: "error" })
      })
    return () => {
      cancelled = true
    }
  }, [slug])

  useEffect(() => {
    if (!settingsOpen || !slug || effectiveAccessState !== "ok") return
    let cancelled = false
    const encoded = encodeURIComponent(slug)

    const load = async () => {
      try {
        const [settingsRes, nodesRes, membersRes, billingRes] = await Promise.all([
          fetch(`/api/portal/teams/${encoded}/settings`, { credentials: "same-origin" }),
          fetch(`/api/portal/teams/${encoded}/bridge/nodes`, { credentials: "same-origin" }),
          fetch(`/api/portal/teams/${encoded}/members`, { credentials: "same-origin" }),
          fetch(`/api/portal/teams/${encoded}/billing`, { credentials: "same-origin" }),
        ])
        if (cancelled) return

        if (settingsRes.status === 403) {
          setAdminState((prev) => ({
            ...(prev.slug === slug ? prev : EMPTY_ADMIN_STATE),
            slug,
            version: prev.version + 1,
            isAdmin: false,
          }))
          return
        }

        const settingsData = settingsRes.ok ? await settingsRes.json().catch(() => null) : null
        const nodesData = nodesRes.ok ? await nodesRes.json().catch(() => null) : null
        const membersData = membersRes.ok ? await membersRes.json().catch(() => null) : null
        const billingData = billingRes.ok ? await billingRes.json().catch(() => null) : null
        if (cancelled) return

        setAdminState((prev) => {
          const base = prev.slug === slug ? prev : EMPTY_ADMIN_STATE
          return {
            slug,
            version: prev.version + 1,
            isAdmin: true,
            plan: typeof settingsData?.plan === "string" ? settingsData.plan : base.plan,
            routing: settingsData?.model_routing ?? base.routing,
            customDomain:
              settingsData && "custom_domain" in settingsData
                ? (settingsData.custom_domain ?? null)
                : base.customDomain,
            bridgeNodes: Array.isArray(nodesData?.nodes) ? nodesData.nodes : base.bridgeNodes,
            members: Array.isArray(membersData?.members) ? membersData.members : base.members,
            billing:
              billingData && typeof billingData.monthly_cost === "number"
                ? {
                    monthly_cost: billingData.monthly_cost,
                    credit_balance: billingData.credit_balance,
                    billing_status: billingData.billing_status,
                    grace_days_remaining: billingData.grace_days_remaining ?? null,
                    frozen_features: Array.isArray(billingData.frozen_features)
                      ? billingData.frozen_features
                      : [],
                    data_preserved: billingData.data_preserved ?? true,
                  }
                : base.billing,
          }
        })
      } catch {
        // Keep current state on transient network errors
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [settingsOpen, slug, effectiveAccessState])

  if (
    effectiveAccessState === "unauthenticated" ||
    effectiveAccessState === "forbidden" ||
    effectiveAccessState === "not_found" ||
    effectiveAccessState === "error"
  ) {
    return (
      <main
        data-testid="team-workspace-access-denied"
        className="mx-auto my-12 max-w-[480px] rounded-xl border border-neutral-800 bg-neutral-900 p-7 text-neutral-100"
      >
        <h1 className="mt-0 text-lg font-bold">
          {effectiveAccessState === "not_found"
            ? locale === "en"
              ? "Team Not Found"
              : "팀을 찾을 수 없습니다"
            : effectiveAccessState === "unauthenticated"
              ? locale === "en"
                ? "Sign In Required"
                : "로그인이 필요합니다"
              : effectiveAccessState === "error"
                ? locale === "en"
                  ? "Workspace Temporarily Unavailable"
                  : "팀 워크스페이스를 불러올 수 없습니다"
                : locale === "en"
                  ? "Team Access Required"
                  : "팀 접근 권한이 없습니다"}
        </h1>
        <p className="text-sm text-neutral-400">
          {effectiveAccessState === "not_found"
            ? locale === "en"
              ? `Workspace /team/${slug} does not exist.`
              : `/team/${slug} 워크스페이스가 존재하지 않습니다.`
            : effectiveAccessState === "unauthenticated"
              ? locale === "en"
                ? `Sign in to access /team/${slug}.`
                : `/team/${slug} 워크스페이스에 접근하려면 로그인해 주세요.`
              : effectiveAccessState === "error"
                ? locale === "en"
                  ? "Please refresh or try again in a moment."
                  : "잠시 후 다시 시도해 주세요."
                : locale === "en"
                  ? `You are not a member of /team/${slug}. Ask a team admin for an invite link.`
                  : `/team/${slug} 팀의 멤버가 아닙니다. 팀 관리자에게 초대 링크를 요청해 주세요.`}
        </p>
        <a
          href="/team/new"
          className="text-sm font-semibold text-blue-400 no-underline hover:underline"
        >
          {dict["team.newTeamLink"]}
        </a>
      </main>
    )
  }

  return (
    <div
      data-testid="team-workspace-page"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "calc(100dvh - var(--dashboard-nav-height, 3.5rem) - 4rem)",
      }}
    >
      <header
        data-testid="team-context-header"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-800 bg-neutral-900 px-4 py-2 text-[0.9rem] text-neutral-100"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-bold">
            {dict["team.headerBadge"]}
          </span>
          <code className="min-w-0 truncate">www.naia.land/team/{slug}</code>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            data-testid="team-settings-toggle"
            className={`whitespace-nowrap shrink-0 cursor-pointer rounded-md border border-neutral-800 px-3 py-1.5 text-[0.85rem] font-semibold text-neutral-100 ${settingsOpen ? "bg-blue-600" : "bg-neutral-950"}`}
            aria-pressed={settingsOpen}
            onClick={() => setSettingsOpen((prev) => !prev)}
          >
            {dict["team.settingsToggle"]}
          </button>
          <a
            href="/team/new"
            className="whitespace-nowrap shrink-0 font-semibold text-blue-400 no-underline hover:underline"
          >
            {dict["team.newTeamLink"]}
          </a>
        </div>
      </header>
      <div
        data-testid="team-status-strip"
        className="flex flex-wrap items-center gap-2 border-b border-neutral-800 bg-neutral-950 px-4 py-1.5 text-neutral-100"
      >
        {presetAgentCount === 0 ? (
          <div
            data-testid="team-general-agent-notice"
            role="note"
            className="flex-1 basis-full rounded-lg border border-blue-800 bg-blue-950/60 px-3 py-2 text-[0.8rem] text-blue-200"
          >
            {dict["team.generalAgentNotice"]}
          </div>
        ) : null}
        <fieldset
          disabled={!gates.mobileVoiceCommand}
          data-testid="team-voice-command"
          data-feature-gate={gates.mobileVoiceCommand ? undefined : "disabled"}
          data-feature-id="mobileVoiceCommand"
          aria-describedby="team-voice-command-desc"
          className={`m-0 rounded-full border border-neutral-800 px-3 py-0.5 ${gates.mobileVoiceCommand ? "" : TEAM_FEATURE_DISABLED_CLASS}`}
        >
          <button
            type="button"
            onClick={(e) => e.preventDefault()}
            style={{ background: "none", border: "none", padding: 0, fontSize: "0.8rem", fontWeight: 600, cursor: "inherit", color: "inherit" }}
          >
            {dict["team.voiceCommandTitle"]}
          </button>{" "}
          {gates.mobileVoiceCommand ? null : <span style={{ fontSize: "0.75rem" }}>{dict["team.readySoon"]}</span>}
          <span id="team-voice-command-desc" style={{ display: "none" }}>
            {dict["team.featureNoApiNote"]}
          </span>
        </fieldset>
        <span
          aria-disabled={gates.bridgeOfflineQueue ? undefined : "true"}
          aria-describedby={gates.bridgeOfflineQueue ? undefined : "team-offline-queue-desc"}
          data-testid="team-offline-queue-badge"
          data-feature-gate={gates.bridgeOfflineQueue ? undefined : "disabled"}
          data-feature-id="bridgeOfflineQueue"
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 ${gates.bridgeOfflineQueue ? "border-neutral-800 bg-neutral-900 text-neutral-300" : TEAM_FEATURE_DISABLED_CLASS}`}
          style={{ fontSize: "0.75rem" }}
        >
          {dict["team.offlineQueueTitle"]}{" "}
          {gates.bridgeOfflineQueue ? null : <span>{dict["team.readySoon"]}</span>}
        </span>
        <span id="team-offline-queue-desc" className="sr-only">
          {dict["team.featureNoApiNote"]}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: settingsOpen ? "auto" : "hidden" }}>
        {settingsOpen ? (
          <div
            data-testid="team-settings-container"
            style={{
              maxWidth: 920,
              margin: "0 auto",
              padding: "1.25rem 1.5rem 2rem",
            }}
          >
            <TeamAdminSettingsPanel
              key={`${slug}-${effectiveAdminState.version}`}
              slug={slug}
              isAdmin={effectiveAdminState.isAdmin}
              locale={locale}
              featureGates={featureGates}
              plan={effectiveAdminState.plan}
              billing={effectiveAdminState.billing}
              initialRouting={effectiveAdminState.routing}
              initialCustomDomain={effectiveAdminState.customDomain}
              initialBridgeNodes={effectiveAdminState.bridgeNodes}
              initialMembers={effectiveAdminState.members}
            />
          </div>
        ) : showMessenger ? (
          effectiveAccessState === "ok" ? (
            <MessengerView key={slug} embedded teamSlug={slug} />
          ) : (
            <div
              data-testid="team-workspace-loading"
              className="flex h-full items-center justify-center text-sm text-neutral-400"
            >
              {locale === "en" ? "Loading workspace..." : "워크스페이스 불러오는 중..."}
            </div>
          )
        ) : null}
      </div>
    </div>
  )
}
