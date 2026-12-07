"use client"

import React from "react"
import { DashboardLink as Link } from "../components/LinkContext.tsx"
import { createBreadcrumbs } from "./kinds"
import { docHref, type DocTab } from "./tabs"
import { useT } from "../i18n/provider.tsx"

export interface DocBreadcrumbProps {
  sourceId: string
  sourceTitle: string
  path: string
  tab: DocTab
  onNavigate?: (targetHref: string) => boolean
  onSelectFolder?: (sourceId: string, folderPath: string) => void
}

/**
 * Returns the immediate parent folder path for a document path.
 * - "a/b/c.md" -> "a/b"
 * - "index.md" -> "" (source root)
 * - ""         -> null (already at root)
 */
export function getParentFolderPath(path: string): string | null {
  const segments = path.split("/").filter(Boolean)
  if (segments.length === 0) return null
  return segments.slice(0, -1).join("/")
}

/**
 * Returns every ancestor directory path (inclusive) from root down to `folderPath`.
 * - "a/b/c" -> ["a", "a/b", "a/b/c"]
 * - ""      -> []
 */
export function getAncestorFolderPaths(folderPath: string): string[] {
  const segments = folderPath.split("/").filter(Boolean)
  const paths: string[] = []
  let acc = ""
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : seg
    paths.push(acc)
  }
  return paths
}

export function DocBreadcrumb({
  sourceId,
  sourceTitle,
  path,
  tab,
  onNavigate,
  onSelectFolder,
}: DocBreadcrumbProps) {
  const t = useT()
  const breadcrumbs = createBreadcrumbs(sourceTitle, path)
  const parentPath = getParentFolderPath(path)

  const handleFolderClick = (e: React.MouseEvent, targetPath: string) => {
    const href = docHref(tab, sourceId, targetPath)
    if (onNavigate && !onNavigate(href)) {
      e.preventDefault()
      return
    }
    onSelectFolder?.(sourceId, targetPath)
  }

  return (
    <nav
      aria-label={t("docs.docPath")}
      data-testid="doc-breadcrumb"
      className="flex items-center gap-1.5 text-xs text-neutral-400 flex-wrap min-w-0 max-w-full"
    >
      {parentPath !== null && (
        <Link
          href={docHref(tab, sourceId, parentPath)}
          data-testid="doc-breadcrumb-up"
          aria-label={t("docs.goParentFolder")}
          title={t("docs.goParentFolder")}
          onClick={(e) => handleFolderClick(e, parentPath)}
          className="inline-flex items-center justify-center px-1.5 py-0.5 rounded border border-neutral-800 bg-neutral-900/70 hover:bg-neutral-800 text-neutral-300 hover:text-white transition-colors shrink-0"
        >
          <span aria-hidden="true">↑</span>
        </Link>
      )}

      <ol className="flex items-center gap-1.5 flex-wrap min-w-0">
        {breadcrumbs.map((crumb, idx) => {
          const isLast = idx === breadcrumbs.length - 1
          const key = crumb.path || "root"
          if (isLast) {
            return (
              <li key={key} className="min-w-0 max-w-full">
                <span
                  aria-current="page"
                  className="block font-medium text-neutral-200 truncate"
                >
                  {crumb.name}
                </span>
              </li>
            )
          }

          const crumbHref = docHref(tab, sourceId, crumb.path)
          return (
            <li key={key} className="flex items-center gap-1.5 min-w-0 max-w-full">
              <Link
                href={crumbHref}
                data-testid={`doc-breadcrumb-crumb-${idx}`}
                onClick={(e) => handleFolderClick(e, crumb.path)}
                className="hover:text-neutral-200 transition-colors truncate max-w-[14rem]"
              >
                {crumb.name}
              </Link>
              <span aria-hidden="true" className="text-neutral-600 shrink-0 select-none">
                /
              </span>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
