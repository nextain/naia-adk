import React from "react"
import { getServerHealth, loadWorkspaceSettingsSnapshot } from "./settings-data.ts"
import { SettingsViewRouted } from "./settings-view.tsx"
import { getRequestLocale } from "../i18n/server"

export const dynamic = "force-dynamic"

export default async function SettingsPage() {
  const [snapshot, health, locale] = await Promise.all([
    loadWorkspaceSettingsSnapshot(),
    getServerHealth(),
    getRequestLocale(),
  ])

  return <SettingsViewRouted snapshot={snapshot} health={health} locale={locale} />
}
