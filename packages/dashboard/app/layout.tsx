import React from "react"
import type { Metadata, Viewport } from "next"

// 390px phones get a 390 CSS px layout viewport (not the ~980px desktop
// fallback): without this, bottom sheets render zoomed-out and taps land on
// the backdrop instead of the controls.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#2563eb",
}
import "./globals.css"
import { Nav } from "./components/Nav"
import { MainArea } from "./components/MainArea"
import { NextI18nProvider, NextLinkProvider } from "./components/NextLinkProvider"
import { buildThemeInitScript } from "./theme-prefs"
import { buildLocaleInitScript } from "./i18n/index.ts"
import { getRequestLocale } from "./i18n/server"
import type { Locale } from "./i18n/types.ts"
import { loadWorkspaceSettingsSnapshot } from "./workspace-settings"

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
      title: "NAIA AX",
    },
  }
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
  const { workspaceDisplayName } = await loadWorkspaceSettingsSnapshot()
  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: buildThemeInitScript() }} />
        <script dangerouslySetInnerHTML={{ __html: buildLocaleInitScript() }} />
      </head>
      <body className="bg-neutral-950 text-neutral-100 antialiased">
        <NextI18nProvider initialLocale={locale}>
          <NextLinkProvider>
            <Nav workspaceDisplayName={workspaceDisplayName} />
            <MainArea>{children}</MainArea>
          </NextLinkProvider>
        </NextI18nProvider>
      </body>
    </html>
  )
}
