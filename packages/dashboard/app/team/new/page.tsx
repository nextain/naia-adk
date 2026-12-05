"use client"

import React from "react"
import { useI18n } from "../../i18n/provider"
import { TeamOnboardingWizard } from "./TeamOnboardingWizard"

export default function NewTeamPage() {
  const { locale } = useI18n()
  return <TeamOnboardingWizard locale={locale} />
}
