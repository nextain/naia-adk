// Top tabs and main-area width. hasMessenger is /api/portal messenger.enabled: the 대화 tab hides only
// when the server says the messenger is off; older servers that omit it keep the tab.
import type { Locale } from "../i18n/types.ts"

export type TopNavTabId = "docs" | "schedule" | "decisions" | "work" | "messages" | "ax-messenger"

export interface TopNavTabItem {
  id: TopNavTabId
  label: string
  href: string
  requiresBoard: boolean
}

export const TOP_NAV_TABS: readonly TopNavTabItem[] = [
  { id: "messages", label: "대화", href: "/messages", requiresBoard: false },
  { id: "schedule", label: "일정", href: "/schedule", requiresBoard: false },
  { id: "decisions", label: "결정", href: "/decisions", requiresBoard: false },
  { id: "work", label: "작업", href: "/work", requiresBoard: true },
  { id: "docs", label: "문서", href: "/docs", requiresBoard: false },
  { id: "ax-messenger", label: "Matrix 대화", href: "/ax/messenger", requiresBoard: false },
]

export interface DevNavLinkItem {
  href: string
  labelKey: "nav.overview" | "nav.workspace" | "nav.settings"
  exact?: boolean
}

export const DEV_NAV_LINKS: readonly DevNavLinkItem[] = [
  { href: "/overview", labelKey: "nav.overview", exact: true },
  { href: "/workspace", labelKey: "nav.workspace" },
  { href: "/settings", labelKey: "nav.settings" },
]

const TOP_NAV_TAB_LABELS: Record<Locale, Record<TopNavTabId, string>> = {
  ko: {
    docs: "문서",
    schedule: "일정",
    decisions: "결정",
    work: "작업",
    messages: "대화",
    "ax-messenger": "Matrix 대화",
  },
  en: {
    docs: "Docs",
    schedule: "Schedule",
    decisions: "Decisions",
    work: "Work",
    messages: "Chat",
    "ax-messenger": "Matrix Chat",
  },
}

export function topNavTabLabel(id: TopNavTabId, locale: Locale = "ko"): string {
  return TOP_NAV_TAB_LABELS[locale === "en" ? "en" : "ko"][id] ?? id
}

export function topNavTabs(locale: Locale = "ko"): readonly TopNavTabItem[] {
  return TOP_NAV_TABS.map((tab) => ({ ...tab, label: topNavTabLabel(tab.id, locale) }))
}

export function visibleTopNavTabs(
  hasMessenger: boolean | null | undefined,
  hasAxMessenger?: boolean | null,
  locale: Locale = "ko",
): readonly TopNavTabItem[] {
  return topNavTabs(locale).filter(tab => (tab.id !== "messages" || hasMessenger !== false) && (tab.id !== "ax-messenger" || hasAxMessenger === true))
}

export type SettingsMenuNavLinkId = "groups" | "docs" | "schedule" | "decisions" | "work" | "external-agents" | "ax-messenger"

export interface SettingsMenuNavLinkItem {
  id: SettingsMenuNavLinkId
  label: string
  href: string
  requiresBoard: boolean
  disabled?: boolean
}

const SETTINGS_MENU_LABELS: Record<Locale, Record<SettingsMenuNavLinkId, string>> = {
  ko: {
    groups: "그룹 관리",
    docs: "문서",
    schedule: "일정",
    decisions: "결정",
    work: "작업",
    "external-agents": "외부 에이전트",
    "ax-messenger": "Matrix 대화",
  },
  en: {
    groups: "Groups",
    docs: "Docs",
    schedule: "Schedule",
    decisions: "Decisions",
    work: "Work",
    "external-agents": "External Agents",
    "ax-messenger": "Matrix Chat",
  },
}

export function settingsMenuNavLinks(
  hasBoard: boolean | null | undefined,
  hasAxMessenger?: boolean | null,
  locale: Locale = "ko",
): readonly SettingsMenuNavLinkItem[] {
  const labels = SETTINGS_MENU_LABELS[locale === "en" ? "en" : "ko"]
  const links: SettingsMenuNavLinkItem[] = [
    { id: "groups", label: labels.groups, href: "/messages/groups", requiresBoard: false },
    { id: "docs", label: labels.docs, href: "/docs", requiresBoard: false },
    { id: "schedule", label: labels.schedule, href: "/schedule", requiresBoard: false },
    { id: "decisions", label: labels.decisions, href: "/decisions", requiresBoard: false },
    { id: "work", label: labels.work, href: "/work", requiresBoard: true, disabled: hasBoard === false },
    { id: "external-agents", label: labels["external-agents"], href: "/settings/external-agents", requiresBoard: false },
  ]
  if (hasAxMessenger === true) {
    links.push({ id: "ax-messenger", label: labels["ax-messenger"], href: "/ax/messenger", requiresBoard: false })
  }
  return links
}

const under = (pathname: string | null, href: string) =>
  pathname !== null && (pathname === href || pathname.startsWith(`${href}/`))

export function isMessagesPath(pathname: string | null): boolean {
  return under(pathname, "/messages")
}

export function isTopNavTabActive(tab: TopNavTabItem, pathname: string | null): boolean {
  return under(pathname, tab.href)
}

export function mainClassForPath(pathname: string | null): string {
  // The messages screen fills the space under the nav bar; its message list scrolls by itself.
  if (isMessagesPath(pathname) || under(pathname, "/ax/messenger")) return "w-full"
  // Docs reading and editing use the full viewport width so wide monitors do not waste side margins.
  if (under(pathname, "/docs")) return "w-full px-4 sm:px-6 py-6"
  return "max-w-7xl mx-auto px-6 py-8"
}
