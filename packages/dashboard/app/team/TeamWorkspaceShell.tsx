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

export interface TeamWorkspaceShellProps {
  slug: string
  locale?: Locale
  initialSettingsOpen?: boolean
  showMessenger?: boolean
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
}: TeamWorkspaceShellProps) {
  const dict = getDict(locale)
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
        style={{
          maxWidth: 480,
          margin: "3rem auto",
          padding: "1.75rem",
          borderRadius: 12,
          border: "1px solid var(--border, #d0d7de)",
          background: "var(--surface, #fff)",
        }}
      >
        <h1 style={{ fontSize: 18, fontWeight: 700, marginTop: 0 }}>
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
        <p style={{ fontSize: 14, color: "var(--text-muted, #57606a)" }}>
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
          style={{ color: "var(--accent, #2563eb)", fontWeight: 600, textDecoration: "none", fontSize: 14 }}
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
        className="flex flex-wrap items-center justify-between gap-2"
        style={{
          padding: "0.5rem 1rem",
          borderBottom: "1px solid var(--border, #d0d7de)",
          background: "var(--surface, #fff)",
          fontSize: "0.9rem",
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0" style={{ fontWeight: 700 }}>
            {dict["team.headerBadge"]}
          </span>
          <code className="min-w-0 truncate">www.naia.land/team/{slug}</code>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            data-testid="team-settings-toggle"
            className="whitespace-nowrap shrink-0"
            aria-pressed={settingsOpen}
            onClick={() => setSettingsOpen((prev) => !prev)}
            style={{
              padding: "0.35rem 0.75rem",
              borderRadius: 6,
              border: "1px solid var(--border, #d0d7de)",
              background: settingsOpen ? "var(--accent, #2563eb)" : "var(--surface-muted, #f6f8fa)",
              color: settingsOpen ? "#fff" : "var(--text, #1f2328)",
              fontWeight: 600,
              fontSize: "0.85rem",
              cursor: "pointer",
            }}
          >
            {dict["team.settingsToggle"]}
          </button>
          <a
            href="/team/new"
            className="whitespace-nowrap shrink-0"
            style={{ color: "var(--accent, #2563eb)", textDecoration: "none", fontWeight: 600 }}
          >
            {dict["team.newTeamLink"]}
          </a>
        </div>
      </header>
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
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                height: "100%",
                color: "var(--text-muted, #57606a)",
                fontSize: 14,
              }}
            >
              {locale === "en" ? "Loading workspace..." : "워크스페이스 불러오는 중..."}
            </div>
          )
        ) : null}
      </div>
    </div>
  )
}
