import React from "react"
import type { Metadata } from "next"
import { loadWorkspaceSettingsSnapshot } from "../settings-data.ts"
import { loadWorkspaceSettingsSnapshot as loadDisplayNameSnapshot } from "../../workspace-settings"
import { LLMSettingsView } from "./llm-settings-view.tsx"
import { getRequestLocale } from "../../i18n/server"

export const dynamic = "force-dynamic"

export async function generateMetadata(): Promise<Metadata> {
  const { workspaceDisplayName } = await loadDisplayNameSnapshot()
  return { title: `LLM Settings — ${workspaceDisplayName}` }
}

export default async function LLMSettingsPage() {
  const [snapshot, locale] = await Promise.all([
    loadWorkspaceSettingsSnapshot(),
    getRequestLocale(),
  ])
  return <LLMSettingsView snapshot={snapshot} locale={locale} />
}
