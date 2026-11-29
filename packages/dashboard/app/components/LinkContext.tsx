"use client"

import React, { createContext, useContext } from "react"

export type DashboardLinkProps = Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  href: string
  children?: React.ReactNode
}

export type DashboardLinkComponent = React.ComponentType<DashboardLinkProps>

export interface LinkContextValue {
  LinkComponent?: DashboardLinkComponent
  onNavigate?: (href: string) => boolean
}

export const LinkContext = createContext<LinkContextValue>({})

function readLinkContext(): LinkContextValue {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: {
        H?: { useContext?: unknown } | null
      }
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
  if (internals && (!internals.H || typeof internals.H.useContext !== "function")) {
    return {}
  }
  try {
    return useContext(LinkContext)
  } catch {
    return {}
  }
}

export interface LinkProviderProps {
  LinkComponent?: DashboardLinkComponent
  onNavigate?: (href: string) => boolean
  children: React.ReactNode
}

export function LinkProvider({ LinkComponent, onNavigate, children }: LinkProviderProps) {
  return (
    <LinkContext.Provider value={{ LinkComponent, onNavigate }}>
      {children}
    </LinkContext.Provider>
  )
}

export function DashboardLink({ href, onClick, children, ...rest }: DashboardLinkProps) {
  const ctx = readLinkContext()
  const handleClick: React.MouseEventHandler<HTMLAnchorElement> = (e) => {
    onClick?.(e)
    if (e?.defaultPrevented) return
    if (ctx.onNavigate && ctx.onNavigate(href) === false) {
      e?.preventDefault?.()
    }
  }
  if (ctx.LinkComponent) {
    const Comp = ctx.LinkComponent
    return (
      <Comp href={href} onClick={onClick || ctx.onNavigate ? handleClick : undefined} {...rest}>
        {children}
      </Comp>
    )
  }
  return (
    <a href={href} onClick={onClick || ctx.onNavigate ? handleClick : undefined} {...rest}>
      {children}
    </a>
  )
}
