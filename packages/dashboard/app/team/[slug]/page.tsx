"use client"

import React from "react"
import { useParams } from "next/navigation"
import { useI18n } from "../../i18n/provider"
import { MessengerView } from "../../messages/MessengerView"

export default function TeamWorkspacePage() {
  const params = useParams<{ slug?: string }>()
  const slug = typeof params?.slug === "string" ? params.slug : ""
  const { dict } = useI18n()

  return (
    <div data-testid="team-workspace-page" style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <header
        data-testid="team-context-header"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "0.5rem 1rem",
          borderBottom: "1px solid var(--border, #d0d7de)",
          background: "var(--surface, #fff)",
          fontSize: "0.9rem",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontWeight: 700 }}>{dict["team.headerBadge"]}</span>
          <code>www.naia.land/team/{slug}</code>
        </div>
        <a href="/team/new" style={{ color: "var(--accent, #2563eb)", textDecoration: "none", fontWeight: 600 }}>
          {dict["team.newTeamLink"]}
        </a>
      </header>
      <div style={{ flex: 1, minHeight: 0 }}>
        <MessengerView />
      </div>
    </div>
  )
}
