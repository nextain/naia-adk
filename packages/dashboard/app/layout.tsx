import React from "react"
import type { Metadata, Viewport } from "next"

// 390px phones get a 390 CSS px layout viewport (not the ~980px desktop
// fallback): without this, bottom sheets render zoomed-out and taps land on
// the backdrop instead of the controls.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#2563eb",
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
}
import "./globals.css"
import { Nav, type BrandLogoConfig } from "./components/Nav"
import { apiBase } from "./api-base.ts"
import { MainArea } from "./components/MainArea"
import { NextI18nProvider, NextLinkProvider } from "./components/NextLinkProvider"
import { buildThemeInitScript } from "./theme-prefs"
import { buildLocaleInitScript } from "./i18n/index.ts"
import { getRequestLocale } from "./i18n/server"
import type { Locale } from "./i18n/types.ts"
import { loadWorkspaceSettingsSnapshot } from "./workspace-settings"
import { ScheduleAlarmRunner } from "./schedule/ScheduleAlarmRunner"

export const dynamic = "force-dynamic"

export async function generateMetadata(): Promise<Metadata> {
  const { workspaceDisplayName } = await loadWorkspaceSettingsSnapshot()
  return {
    title: workspaceDisplayName,
    description: "AI Development Kit Dashboard",
    manifest: "/manifest.webmanifest",
    appleWebApp: {
      capable: true,
      statusBarStyle: "default",
      title: workspaceDisplayName,
    },
  }
}

async function loadPortalBrandLogo(): Promise<BrandLogoConfig | null | undefined> {
  try {
    const res = await fetch(`${apiBase()}/api/portal`, { cache: "no-store" })
    if (res.ok) {
      const data = (await res.json()) as { brandLogo?: BrandLogoConfig | null }
      if (data && typeof data === "object" && data.brandLogo) {
        return data.brandLogo
      }
      return null
    }
  } catch {
    // Fall back to client-side /api/portal fetch or text display name.
  }
  return undefined
}

export default async function RootLayout({
  children,
  initialLocale,
}: {
  children: React.ReactNode
  initialLocale?: Locale
}) {
  // Per-request locale (cookie > Accept-Language > default) so SSR HTML and
  // <html lang> match the viewer's language. Unit renders pass initialLocale.
  const locale: Locale = initialLocale ?? (await getRequestLocale())
  const [{ workspaceDisplayName }, brandLogo] = await Promise.all([
    loadWorkspaceSettingsSnapshot(),
    loadPortalBrandLogo(),
  ])
  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: buildThemeInitScript() }} />
        <script dangerouslySetInnerHTML={{ __html: buildLocaleInitScript() }} />
      </head>
      <body className="bg-neutral-950 text-neutral-100 antialiased">
        <NextI18nProvider initialLocale={locale}>
          <NextLinkProvider>
            <Nav workspaceDisplayName={workspaceDisplayName} brandLogo={brandLogo} />
            <MainArea>{children}</MainArea>
            <ScheduleAlarmRunner />
          </NextLinkProvider>
        </NextI18nProvider>
      </body>
    </html>
  )
}
