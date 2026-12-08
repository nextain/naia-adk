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

export function TeamWorkspaceShell({
  slug,
  locale = "ko",
  initialSettingsOpen = false,
  showMessenger = true,
}: TeamWorkspaceShellProps) {
  const dict = getDict(locale)
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen)
  const [adminState, setAdminState] = useState<LoadedTeamAdminState>({
    version: 0,
    isAdmin: true,
    plan: "starter",
    customDomain: null,
    bridgeNodes: [],
    members: [],
  })

  useEffect(() => {
    if (!settingsOpen || !slug) return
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
          setAdminState((prev) => ({ ...prev, version: prev.version + 1, isAdmin: false }))
          return
        }

        const settingsData = settingsRes.ok ? await settingsRes.json().catch(() => null) : null
        const nodesData = nodesRes.ok ? await nodesRes.json().catch(() => null) : null
        const membersData = membersRes.ok ? await membersRes.json().catch(() => null) : null
        const billingData = billingRes.ok ? await billingRes.json().catch(() => null) : null
        if (cancelled) return

        setAdminState((prev) => ({
          version: prev.version + 1,
          isAdmin: true,
          plan: typeof settingsData?.plan === "string" ? settingsData.plan : prev.plan,
          routing: settingsData?.model_routing ?? prev.routing,
          customDomain:
            settingsData && "custom_domain" in settingsData
              ? (settingsData.custom_domain ?? null)
              : prev.customDomain,
          bridgeNodes: Array.isArray(nodesData?.nodes) ? nodesData.nodes : prev.bridgeNodes,
          members: Array.isArray(membersData?.members) ? membersData.members : prev.members,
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
              : prev.billing,
        }))
      } catch {
        // Keep current state on transient network errors
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [settingsOpen, slug])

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
              key={`${slug}-${adminState.version}`}
              slug={slug}
              isAdmin={adminState.isAdmin}
              locale={locale}
              plan={adminState.plan}
              billing={adminState.billing}
              initialRouting={adminState.routing}
              initialCustomDomain={adminState.customDomain}
              initialBridgeNodes={adminState.bridgeNodes}
              initialMembers={adminState.members}
            />
          </div>
        ) : showMessenger ? (
          <MessengerView embedded />
        ) : null}
      </div>
    </div>
  )
}
