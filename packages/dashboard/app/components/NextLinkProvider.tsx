"use client"

import React, { useCallback, useRef } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { LinkProvider, type DashboardLinkComponent } from "./LinkContext.tsx"
import { I18nProvider } from "../i18n/provider.tsx"
import type { Locale } from "../i18n/types.ts"

export function NextLinkProvider({ children }: { children: React.ReactNode }) {
  return (
    <LinkProvider LinkComponent={Link as unknown as DashboardLinkComponent}>
      {children}
    </LinkProvider>
  )
}

export function NextI18nProvider({
  initialLocale = "ko",
  children,
}: {
  initialLocale?: Locale
  children: React.ReactNode
}) {
  let router: { refresh: () => void } | null = null
  try {
    router = useRouter() as unknown as { refresh: () => void }
  } catch {
    router = null
  }
  const routerRef = useRef(router)
  routerRef.current = router
  const onLocaleChange = useCallback(() => {
    try {
      routerRef.current?.refresh()
    } catch {
      // Refresh outside the Next router must never throw.
    }
  }, [])
  return (
    <I18nProvider initialLocale={initialLocale} onLocaleChange={onLocaleChange}>
      {children}
    </I18nProvider>
  )
}
