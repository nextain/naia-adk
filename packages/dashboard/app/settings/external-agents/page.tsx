import React from "react"
import type { Metadata } from "next"
import { loadWorkspaceSettingsSnapshot as loadDisplayNameSnapshot } from "../../workspace-settings"
import { ExternalAgentsPanel } from "./ExternalAgentsPanel"

export const dynamic = "force-dynamic"

export async function generateMetadata(): Promise<Metadata> {
  const { workspaceDisplayName } = await loadDisplayNameSnapshot()
  return { title: `외부 에이전트 관리 — ${workspaceDisplayName}` }
}

export default async function ExternalAgentsSettingsPage() {
  return <ExternalAgentsPanel />
}
