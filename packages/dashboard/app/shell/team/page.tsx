"use client"

import React from "react"
import { useI18n } from "../../i18n/provider"
import { NaiaShellTeamView } from "./NaiaShellTeamView"

export default function NaiaShellTeamPage() {
  const { locale } = useI18n()
  return <NaiaShellTeamView locale={locale} />
}
