"use client"

import React, { createContext, useContext } from "react"

export const TeamSlugContext = createContext<string | null>(null)

export function useTeamSlug(): string | null {
  return useContext(TeamSlugContext)
}

export function isPortalPath(url: string): boolean {
  return url === "/api/portal" || url.startsWith("/api/portal/") || url.startsWith("/api/portal?")
}

export function isSameOriginPortalUrl(url: string): boolean {
  if (isPortalPath(url)) return true
  if (typeof window === "undefined" || !window.location?.origin) return false
  try {
    const parsed = new URL(url, window.location.origin)
    return parsed.origin === window.location.origin && isPortalPath(parsed.pathname)
  } catch {
    return false
  }
}

export function appendTeamQuery(url: string, teamSlug?: string | null): string {
  if (!teamSlug) return url
  const hashIdx = url.indexOf("#")
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : ""
  if (!isPortalPath(base)) return url
  if (/[?&]team=/.test(base)) return url
  const sep = base.includes("?") ? "&" : "?"
  return `${base}${sep}team=${encodeURIComponent(teamSlug)}${hash}`
}
