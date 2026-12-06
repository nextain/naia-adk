"use client"

import React, { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { DEV_NAV_LINKS, isMessagesPath, isTopNavTabActive, settingsMenuNavLinks, visibleTopNavTabs } from "./nav-tabs"
import { observeAxMessengerStatus } from "./ax-messenger-status.mjs"
import { useI18n, useOptionalLocale } from "../i18n/provider.tsx"
import { tFor } from "../i18n/index.ts"
import type { Locale } from "../i18n/types.ts"
import {
  DEFAULT_FONT_SIZE_STEP,
  DEFAULT_THEME_PREFERENCE,
  applyDocumentPreferences,
  detectSystemPrefersDark,
  fontSizeSteps,
  readFontSizeStep,
  readThemePreference,
  resolveTheme,
  stepFontSize,
  themeOptions,
  writeFontSizeStep,
  writeThemePreference,
  type FontSizeStep,
  type ResolvedTheme,
  type ThemePreference,
} from "../theme-prefs"

export interface BrandLogoConfig {
  lightUrl?: string | null
  darkUrl?: string | null
}

export function resolveBrandLogoUrl(
  brandLogo: BrandLogoConfig | null | undefined,
  resolvedTheme: ResolvedTheme,
): string | null {
  if (!brandLogo) return null
  const light = typeof brandLogo.lightUrl === "string" && brandLogo.lightUrl.trim() ? brandLogo.lightUrl.trim() : null
  const dark = typeof brandLogo.darkUrl === "string" && brandLogo.darkUrl.trim() ? brandLogo.darkUrl.trim() : null
  return resolvedTheme === "light" ? (light ?? dark) : (dark ?? light)
}

interface PortalData {
  board: { port: number } | null
  messenger?: { enabled: boolean }
  brandLogo?: BrandLogoConfig | null
}

export interface NavProps {
  initialTheme?: ThemePreference
  initialFontSize?: FontSizeStep
  hasBoard?: boolean | null
  hasLedger?: boolean | null
  hasMessenger?: boolean | null
  hasAxMessenger?: boolean | null
  /** @deprecated The navigation no longer displays ledger todo counts. */
  todoBadgeCount?: number | null
  workspaceDisplayName?: string
  brandLogo?: BrandLogoConfig | null
  initialSettingsOpen?: boolean
  pathnameOverride?: string
}

const tabClass = (active: boolean) =>
  `whitespace-nowrap px-1.5 sm:px-3 py-1 sm:py-1.5 rounded-md text-[12px] sm:text-sm font-medium transition-colors ${
    active ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white hover:bg-neutral-900"
  }`

export interface NavTabsProps {
  pathname: string
  hasBoard: boolean | null
  hasLedger?: boolean | null
  hasMessenger?: boolean | null
  hasAxMessenger?: boolean | null
}

export function NavTabs({
  pathname,
  hasBoard,
  hasLedger,
  hasMessenger,
  hasAxMessenger,
  locale: localeProp,
}: NavTabsProps & { locale?: Locale }) {
  const ctxLocale = useOptionalLocale()
  const locale = ctxLocale ?? localeProp ?? "ko"
  const t = tFor(locale)
  const boardDisabledTitle = t("nav.boardDisabled")
  return (
    <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
      {visibleTopNavTabs(hasMessenger, hasAxMessenger, locale).map((tab) => {
        if (tab.requiresBoard && hasBoard === false && hasLedger !== true) {
          return (
            <span
              key={tab.id}
              data-testid={`nav-tab-${tab.id}`}
              aria-disabled="true"
              className="px-1.5 sm:px-3 py-1 sm:py-1.5 text-[12px] sm:text-sm font-medium text-neutral-600 cursor-not-allowed whitespace-nowrap"
              title={boardDisabledTitle}
            >
              {tab.label}
            </span>
          )
        }
        const active = isTopNavTabActive(tab, pathname)
        return (
          <Link
            key={tab.id}
            href={tab.href}
            data-testid={`nav-tab-${tab.id}`}
            aria-current={active ? "page" : undefined}
            className={tabClass(active)}
          >
            {tab.label}
          </Link>
        )
      })}
    </div>
  )
}

export function LocaleSwitcher({ locale: localeProp }: { locale?: Locale } = {}) {
  const ctxLocale = useOptionalLocale()
  const ctx = useI18n()
  const locale = ctxLocale ?? localeProp ?? "ko"
  const t = tFor(locale)
  const switchLocale = (next: Locale) => {
    if (next === locale) return
    try {
      ctx.setLocale(next)
    } catch {
      // Switching outside the provider must never throw.
    }
  }
  return (
    <div
      role="group"
      aria-label={t("nav.localeGroup")}
      data-testid="locale-switcher"
      className="inline-flex items-center rounded-md border border-neutral-800 bg-neutral-900 p-0.5"
    >
      {(["en", "ko"] as const).map((value) => {
        const active = locale === value
        return (
          <button
            key={value}
            type="button"
            onClick={() => switchLocale(value)}
            aria-label={value === "en" ? t("nav.switchToEn") : t("nav.switchToKo")}
            aria-pressed={active}
            data-testid={`locale-btn-${value}`}
            className={`px-1 sm:px-2 py-1 rounded text-[11px] sm:text-[12px] leading-none font-medium transition-colors whitespace-nowrap ${
              active ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white"
            }`}
          >
            {value === "en" ? "EN" : "KO"}
          </button>
        )
      })}
    </div>
  )
}

export function Nav({
  initialTheme = DEFAULT_THEME_PREFERENCE,
  initialFontSize = DEFAULT_FONT_SIZE_STEP,
  hasBoard: hasBoardProp,
  hasLedger: hasLedgerProp,
  hasMessenger: hasMessengerProp,
  hasAxMessenger: hasAxMessengerProp,
  locale: localeProp,
  workspaceDisplayName = "Naia ADK",
  brandLogo: brandLogoProp,
  initialSettingsOpen = false,
  pathnameOverride,
}: NavProps & { locale?: Locale } = {}) {
  const routerPathname = usePathname()
  const pathname = pathnameOverride ?? routerPathname ?? "/"
  const ctxLocale = useOptionalLocale()
  const locale = ctxLocale ?? localeProp ?? "ko"
  const t = tFor(locale)
  const [fetchedHasBoard, setFetchedHasBoard] = useState<boolean | null>(null)
  const [fetchedHasLedger, setFetchedHasLedger] = useState<boolean | null>(null)
  const [fetchedHasMessenger, setFetchedHasMessenger] = useState<boolean | null>(null)
  const [fetchedHasAxMessenger, setFetchedHasAxMessenger] = useState(false)
  const [fetchedBrandLogo, setFetchedBrandLogo] = useState<BrandLogoConfig | null>(null)
  const [failedLogoUrl, setFailedLogoUrl] = useState<string | null>(null)
  const [themePref, setThemePref] = useState<ThemePreference>(initialTheme)
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() => resolveTheme(initialTheme, true))
  const [fontSize, setFontSize] = useState<FontSizeStep>(initialFontSize)
  const [settingsOpen, setSettingsOpen] = useState<boolean>(initialSettingsOpen)
  const settingsContainerRef = useRef<HTMLDivElement | null>(null)

  const hasBoard = hasBoardProp !== undefined ? hasBoardProp : fetchedHasBoard
  const hasLedger = hasLedgerProp !== undefined ? hasLedgerProp : fetchedHasLedger
  const hasMessenger = hasMessengerProp !== undefined ? hasMessengerProp : fetchedHasMessenger
  const hasAxMessenger = hasAxMessengerProp !== undefined ? hasAxMessengerProp : fetchedHasAxMessenger
  const brandLogo = brandLogoProp !== undefined ? brandLogoProp : fetchedBrandLogo

  useEffect(() => {
    if (hasBoardProp !== undefined && hasMessengerProp !== undefined && brandLogoProp !== undefined) return
    fetch("/api/portal")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: PortalData | null) => {
        if (hasBoardProp === undefined) {
          setFetchedHasBoard(Boolean(data?.board?.port))
        }
        if (hasMessengerProp === undefined) {
          // Older servers do not send messenger; keep the tab then.
          setFetchedHasMessenger(typeof data?.messenger?.enabled === "boolean" ? data.messenger.enabled : null)
        }
        if (brandLogoProp === undefined) {
          setFetchedBrandLogo(data?.brandLogo ?? null)
        }
      })
      .catch(() => {
        if (hasBoardProp === undefined) setFetchedHasBoard(false)
      })
  }, [hasBoardProp, hasMessengerProp, brandLogoProp])

  useEffect(() => {
    if (hasAxMessengerProp !== undefined) return
    return observeAxMessengerStatus(
      (signal: AbortSignal) => fetch("/api/ax-messenger/status", { cache: "no-store", signal }),
      setFetchedHasAxMessenger,
    )
  }, [hasAxMessengerProp])



  useEffect(() => {
    if (hasLedgerProp !== undefined) return
    fetch("/api/portal/ledger?status=todo", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { configured?: boolean } | null) => {
        setFetchedHasLedger(Boolean(data?.configured))
      })
      .catch(() => {
        setFetchedHasLedger(false)
      })
  }, [hasLedgerProp])

  useEffect(() => {
    const storedTheme = readThemePreference()
    const storedFont = readFontSizeStep()
    setThemePref(storedTheme)
    setFontSize(storedFont)
    const resolved = resolveTheme(storedTheme, detectSystemPrefersDark())
    setResolvedTheme(resolved)
    applyDocumentPreferences(document.documentElement, resolved, storedTheme, storedFont)
  }, [])

  useEffect(() => {
    if (themePref !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return
    }
    try {
      const mql = window.matchMedia("(prefers-color-scheme: dark)")
      const onChange = () => {
        const resolved = resolveTheme("system", detectSystemPrefersDark())
        setResolvedTheme(resolved)
        applyDocumentPreferences(document.documentElement, resolved, "system", fontSize)
      }
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange)
        return () => mql.removeEventListener("change", onChange)
      }
    } catch {
      // matchMedia 이벤트 구독 실패 시 무시
    }
  }, [themePref, fontSize])

  const selectTheme = (nextPref: ThemePreference) => {
    setThemePref(nextPref)
    writeThemePreference(nextPref)
    const resolved = resolveTheme(nextPref, detectSystemPrefersDark())
    setResolvedTheme(resolved)
    if (typeof document !== "undefined") {
      applyDocumentPreferences(document.documentElement, resolved, nextPref, fontSize)
    }
  }

  const selectFontSize = (nextStep: FontSizeStep) => {
    setFontSize(nextStep)
    writeFontSizeStep(nextStep)
    const resolved = resolveTheme(themePref, detectSystemPrefersDark())
    if (typeof document !== "undefined") {
      applyDocumentPreferences(document.documentElement, resolved, themePref, nextStep)
    }
  }

  const adjustFontSize = (direction: -1 | 1) => {
    selectFontSize(stepFontSize(fontSize, direction))
  }

  useEffect(() => {
    if (!settingsOpen || typeof document === "undefined") return
    const onPointerDown = (event: MouseEvent) => {
      const container = settingsContainerRef.current
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setSettingsOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsOpen(false)
      }
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [settingsOpen])

  const isActive = (href: string) => pathname === href || pathname.startsWith(`${href}/`)
  const activeLogoUrl = resolveBrandLogoUrl(brandLogo, resolvedTheme)
  const showBrandLogo = Boolean(activeLogoUrl && failedLogoUrl !== activeLogoUrl)
  const menuNavLinks = settingsMenuNavLinks(hasBoard, hasAxMessenger, locale)
  const boardDisabledTitle = t("nav.boardDisabled")

  if (isMessagesPath(pathname)) {
    return null
  }

  return (
    <>
    <nav className="sticky top-0 z-20 h-14 border-b border-neutral-800 bg-neutral-950 px-2 sm:px-6 flex items-center gap-2 sm:gap-4">
      <Link href="/messages" className="font-bold text-[13px] sm:text-lg text-white shrink-0 whitespace-nowrap flex items-center">
        {showBrandLogo && activeLogoUrl ? (
          <img
            src={activeLogoUrl}
            alt={workspaceDisplayName}
            className="h-6 w-auto max-w-[140px] object-contain"
            onError={() => setFailedLogoUrl(activeLogoUrl)}
          />
        ) : (
          workspaceDisplayName
        )}
      </Link>

      <div className="ml-auto flex items-center gap-1.5 sm:gap-3 shrink-0">
        <div ref={settingsContainerRef} className="relative">
          <button
            type="button"
            data-testid="nav-settings-btn"
            aria-label={t("nav.settingsMenuAria")}
            aria-expanded={settingsOpen}
            aria-haspopup="dialog"
            onClick={() => setSettingsOpen((prev) => !prev)}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 rounded-md border text-[12px] sm:text-sm font-medium transition-colors ${
              settingsOpen
                ? "border-neutral-600 bg-neutral-800 text-white"
                : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:text-white hover:bg-neutral-800"
            }`}
          >
            <span aria-hidden="true">⚙️</span>
            <span>{t("nav.settingsMenu")}</span>
          </button>

          {settingsOpen && (
            <div
              data-testid="nav-settings-menu"
              role="dialog"
              aria-label={t("nav.settingsMenuAria")}
              className="absolute right-0 mt-2 w-72 sm:w-80 rounded-lg border border-neutral-800 bg-neutral-950 shadow-2xl p-3 space-y-3 z-30"
            >
              {/* 화면 설정: 언어, 테마, 글자 크기 */}
              <div className="space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
                  {t("nav.displaySettings")}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <LocaleSwitcher locale={localeProp} />

                  <div
                    role="group"
                    aria-label={t("nav.themeGroup")}
                    className="inline-flex items-center rounded-md border border-neutral-800 bg-neutral-900 p-0.5"
                  >
                    {themeOptions(locale).map((opt) => {
                      const active = themePref === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => selectTheme(opt.value)}
                          aria-label={opt.ariaLabel}
                          aria-pressed={active}
                          data-testid={`theme-btn-${opt.value}`}
                          className={`px-1.5 sm:px-2 py-1 rounded text-[11px] sm:text-[12px] leading-none font-medium transition-colors whitespace-nowrap ${
                            active ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white"
                          }`}
                        >
                          {opt.label}
                        </button>
                      )
                    })}
                  </div>

                  <div
                    role="group"
                    aria-label={t("nav.fontGroup")}
                    className="inline-flex items-center rounded-md border border-neutral-800 bg-neutral-900 p-0.5"
                  >
                    <button
                      type="button"
                      onClick={() => adjustFontSize(-1)}
                      disabled={fontSize === "sm"}
                      aria-label={t("nav.fontDecrease")}
                      title={t("nav.fontDecreaseTitle")}
                      data-testid="font-size-dec"
                      className="px-1.5 sm:px-2 py-1 rounded text-[11px] sm:text-[12px] leading-none font-semibold text-neutral-200 hover:text-white hover:bg-neutral-800 disabled:text-neutral-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      A−
                    </button>
                    <select
                      value={fontSize}
                      onChange={(e) => selectFontSize(e.target.value as FontSizeStep)}
                      aria-label={t("nav.fontStepSelect")}
                      data-testid="font-size-select"
                      className="w-[46px] sm:w-auto appearance-none bg-transparent px-1 sm:px-1.5 py-1 text-[11px] sm:text-[12px] leading-none font-medium text-neutral-200 text-center cursor-pointer focus:outline-none"
                    >
                      {fontSizeSteps(locale).map((step) => (
                        <option key={step.value} value={step.value} className="bg-neutral-900 text-neutral-100">
                          {step.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => adjustFontSize(1)}
                      disabled={fontSize === "3xl"}
                      aria-label={t("nav.fontIncrease")}
                      title={t("nav.fontIncreaseTitle")}
                      data-testid="font-size-inc"
                      className="px-1.5 sm:px-2 py-1 rounded text-[11px] sm:text-[12px] leading-none font-semibold text-neutral-200 hover:text-white hover:bg-neutral-800 disabled:text-neutral-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      A+
                    </button>
                  </div>
                </div>
              </div>

              {/* 페이지 바로가기 */}
              <div className="border-t border-neutral-800 pt-2.5 space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
                  {t("nav.quickLinks")}
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {menuNavLinks.map((item) => {
                    if (item.requiresBoard && hasBoard === false && hasLedger !== true) {
                      return (
                        <span
                          key={item.id}
                          aria-disabled="true"
                          title={boardDisabledTitle}
                          className="px-2.5 py-1.5 rounded-md text-xs font-medium text-neutral-600 cursor-not-allowed"
                        >
                          {item.label}
                        </span>
                      )
                    }
                    const active = isActive(item.href)
                    return (
                      <Link
                        key={item.id}
                        href={item.href}
                        onClick={() => setSettingsOpen(false)}
                        aria-current={active ? "page" : undefined}
                        className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                          active ? "bg-neutral-800 text-white" : "text-neutral-300 hover:text-white hover:bg-neutral-900"
                        }`}
                      >
                        {item.label}
                      </Link>
                    )
                  })}
                </div>
              </div>

              {/* 개발자 도구 */}
              <div className="border-t border-neutral-800 pt-2.5 space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">
                  {t("nav.devTools")}
                </div>
                <div className="flex flex-wrap gap-1">
                  {DEV_NAV_LINKS.map((item) => {
                    const active = item.exact ? pathname === item.href : isActive(item.href)
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        onClick={() => setSettingsOpen(false)}
                        className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                          active ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white hover:bg-neutral-900"
                        }`}
                      >
                        {t(item.labelKey)}
                      </Link>
                    )
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </nav>
    </>
  )
}
