"use client"

import React from "react"
import { useParams } from "next/navigation"
import { useI18n } from "../../i18n/provider"
import { TeamWorkspaceShell } from "../TeamWorkspaceShell"

export default function TeamWorkspacePage() {
  const params = useParams<{ slug?: string }>()
  const slug = typeof params?.slug === "string" ? params.slug : ""
  const { locale } = useI18n()

  return <TeamWorkspaceShell key={slug} slug={slug} locale={locale} />
}
