"use client"

import React, { useEffect, useState } from "react"
import Link from "next/link"
import { Star, Download, FileText, Music, File as FileIcon, Eye, Code2 } from "lucide-react"
import {
  createBreadcrumbs,
  formatDimensions,
  formatFileSize,
  formatJsonIfPossible,
  getFileName,
  inferKindFromPath,
  type FileKind,
} from "./kinds"
import { useTeamSlug, appendTeamQuery } from "../team/TeamSlugContext.tsx"
import { useLocale, useT } from "../i18n/provider.tsx"
import { docHref, type DocTab } from "./tabs"
import { LinkedCardsPanel } from "./LinkedCardsPanel"
import type { LedgerCardItem } from "../work/work-ledger-view"

const MAX_HTML_PREVIEW_BYTES = 1024 * 1024

export function isHtmlFilePath(filePath: string): boolean {
  const clean = filePath.split("?")[0].split("#")[0]
  return /\.(html|htm)$/i.test(clean)
}

export interface FileViewProps {
  sourceId: string
  sourceTitle: string
  path: string
  tab: DocTab
  size?: number
  kind?: FileKind
  textContent?: string | null
  textTruncated?: boolean
  isFavorite?: boolean
  onToggleFavorite?: () => void
  starError?: string | null
  onNavigate?: (targetHref: string) => boolean
  linkedCards?: LedgerCardItem[]
}

export function FileView({
  sourceId,
  sourceTitle,
  path,
  tab,
  size,
  kind: propKind,
  textContent,
  textTruncated,
  isFavorite = false,
  onToggleFavorite,
  starError,
  onNavigate,
  linkedCards = [],
}: FileViewProps) {
  const t = useT()
  const locale = useLocale()
  const teamSlug = useTeamSlug()
  const fileName = getFileName(path)
  const kind = inferKindFromPath(path, propKind)
  const isHtml = kind === "other" && isHtmlFilePath(path)
  const breadcrumbs = createBreadcrumbs(sourceTitle, path)
  const [fitToWidth, setFitToWidth] = useState(true)
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number } | null>(null)
  const [htmlViewMode, setHtmlViewMode] = useState<"preview" | "source">("preview")
  const [fetchedHtml, setFetchedHtml] = useState<string | null>(null)
  const [htmlTruncated, setHtmlTruncated] = useState(false)
  const [htmlLoading, setHtmlLoading] = useState(false)
  const [htmlError, setHtmlError] = useState<string | null>(null)

  const assetUrl = appendTeamQuery(`/api/portal/asset?source=${encodeURIComponent(sourceId)}&path=${encodeURIComponent(path)}`, teamSlug)
  const downloadUrl = appendTeamQuery(`/api/portal/asset?source=${encodeURIComponent(sourceId)}&path=${encodeURIComponent(path)}&download=1`, teamSlug)

  const effectiveHtmlContent = typeof textContent === "string" ? textContent : fetchedHtml
  const effectiveHtmlTruncated = Boolean(textTruncated || htmlTruncated)

  useEffect(() => {
    setHtmlViewMode("preview")
    setFetchedHtml(null)
    setHtmlTruncated(false)
    setHtmlError(null)

    if (!isHtml || typeof textContent === "string") {
      setHtmlLoading(false)
      return
    }

    const controller = new AbortController()
    let cancelled = false
    setHtmlLoading(true)

    ;(async () => {
      try {
        const res = await fetch(assetUrl, { credentials: "same-origin", signal: controller.signal })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`)
        }
        let html = ""
        let truncated = false
        if (res.body && typeof res.body.getReader === "function") {
          const reader = res.body.getReader()
          const decoder = new TextDecoder("utf-8")
          let totalBytes = 0
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            if (totalBytes + value.byteLength > MAX_HTML_PREVIEW_BYTES) {
              const remaining = MAX_HTML_PREVIEW_BYTES - totalBytes
              if (remaining > 0) {
                html += decoder.decode(value.subarray(0, remaining), { stream: false })
              }
              truncated = true
              await reader.cancel().catch(() => {})
              break
            }
            totalBytes += value.byteLength
            html += decoder.decode(value, { stream: true })
          }
          if (!truncated) {
            html += decoder.decode()
          }
        } else {
          const raw = await res.text()
          if (raw.length > MAX_HTML_PREVIEW_BYTES) {
            html = raw.slice(0, MAX_HTML_PREVIEW_BYTES)
            truncated = true
          } else {
            html = raw
          }
        }
        if (!cancelled) {
          setFetchedHtml(html)
          setHtmlTruncated(truncated)
          setHtmlLoading(false)
        }
      } catch (err) {
        if (!cancelled && !(err instanceof DOMException && err.name === "AbortError")) {
          setHtmlError(err instanceof Error ? err.message : String(err))
          setHtmlLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [assetUrl, isHtml, textContent])

  const dimensionText = formatDimensions(imageDimensions?.width, imageDimensions?.height)

  const isPdf = kind === "pdf"

  return (
    <div className={isPdf ? "space-y-3" : "space-y-6"}>
      {/* 상단 헤더: 이동 경로, 파일 이름, 별, 크기, 가로세로, 내려받기 */}
      <div
        className={`flex flex-col sm:flex-row sm:items-center justify-between border-b border-neutral-800 ${
          isPdf ? "gap-2 pb-3" : "gap-4 pb-4"
        }`}
      >
        <div className="space-y-1 min-w-0">
          {/* 누를 수 있는 이동 경로 (breadcrumbs) */}
          <nav aria-label={t("docs.filePath")} className="flex items-center gap-1.5 text-xs text-neutral-400 flex-wrap">
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1
              if (isLast) {
                return (
                  <span key={crumb.path || "root"} className="font-medium text-neutral-200 truncate">
                    {crumb.name}
                  </span>
                )
              }
              return (
                <span key={crumb.path || "root"} className="flex items-center gap-1.5">
                  <Link
                    href={docHref(tab, sourceId, crumb.path)}
                    onClick={(e) => {
                      const href = docHref(tab, sourceId, crumb.path)
                      if (onNavigate && !onNavigate(href)) {
                        e.preventDefault()
                      }
                    }}
                    className="hover:text-neutral-200 transition-colors truncate"
                  >
                    {crumb.name}
                  </Link>
                  <span className="text-neutral-600">/</span>
                </span>
              )
            })}
          </nav>

          {/* 파일 제목과 별 버튼 */}
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold text-white truncate">{fileName}</h1>
            {onToggleFavorite && (
              <button
                type="button"
                onClick={onToggleFavorite}
                title={isFavorite ? t("docs.removeFavorite") : t("docs.addFavorite")}
                aria-label={isFavorite ? t("docs.removeFavorite") : t("docs.addFavorite")}
                className="p-1 rounded hover:bg-neutral-800 text-neutral-400 hover:text-amber-400 transition-colors"
              >
                <Star className={`w-5 h-5 ${isFavorite ? "fill-amber-400 text-amber-400" : ""}`} />
              </button>
            )}
            {starError && (
              <span className="text-xs text-amber-400 font-normal">{starError}</span>
            )}
          </div>
        </div>

        {/* 메타 정보 및 내려받기 */}
        <div className="flex items-center gap-3 shrink-0">
          {Boolean(formatFileSize(size)) && (
            <span className="text-xs text-neutral-400">{formatFileSize(size)}</span>
          )}
          {dimensionText && <span className="text-xs text-neutral-400">{dimensionText}</span>}
          <a
            href={downloadUrl}
            download={fileName}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-neutral-900 border border-neutral-800 hover:bg-neutral-800 text-xs font-medium text-neutral-200 hover:text-white transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            {t("common.download")}
          </a>
        </div>
      </div>

      {/* 본문 보기: 종류별 분기 */}
      <div className="min-w-0">
        {kind === "image" && (
          <div className="space-y-2">
            <div className="overflow-auto max-h-[75vh] flex items-center justify-center p-4 rounded-lg bg-neutral-950 border border-neutral-800">
              <img
                src={assetUrl}
                alt={fileName}
                onClick={() => setFitToWidth(!fitToWidth)}
                onLoad={(e) => {
                  const img = e.currentTarget
                  setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight })
                }}
                className={`rounded transition-all cursor-pointer ${
                  fitToWidth ? "max-w-full h-auto object-contain" : "max-w-none w-auto"
                }`}
                title={fitToWidth ? t("docs.actualSize") : t("docs.fitWidth")}
              />
            </div>
            <p className="text-center text-xs text-neutral-500">
              {fitToWidth ? t("docs.actualSizeTitle") : t("docs.fitWidthTitle")}
            </p>
          </div>
        )}

        {kind === "video" && (
          <div className="p-4 rounded-lg bg-neutral-950 border border-neutral-800 flex justify-center">
            <video src={assetUrl} controls className="max-w-full max-h-[75vh] rounded" preload="metadata">
              {t("docs.videoUnsupported")}
            </video>
          </div>
        )}

        {kind === "audio" && (
          <div className="p-8 rounded-lg bg-neutral-950 border border-neutral-800 flex flex-col items-center gap-4">
            <Music className="w-12 h-12 text-neutral-500" />
            <audio src={assetUrl} controls className="w-full max-w-md" preload="metadata">
              {t("docs.audioUnsupported")}
            </audio>
          </div>
        )}

        {kind === "pdf" && (
          <div
            data-testid="pdf-viewer-container"
            className="w-full rounded-lg bg-neutral-950 border border-neutral-800 overflow-hidden"
          >
            <object
              data={assetUrl}
              type="application/pdf"
              data-testid="pdf-viewer-object"
              className="block w-full h-[calc(100dvh-11rem)] min-h-[600px]"
            >
              <div className="p-8 text-center text-neutral-400 space-y-3">
                <FileText className="w-10 h-10 mx-auto text-neutral-500" />
                <p className="text-sm">{t("docs.pdfUnsupported")}</p>
                <a
                  href={downloadUrl}
                  download={fileName}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-neutral-800 text-neutral-200 text-xs hover:bg-neutral-700"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t("common.download")}
                </a>
              </div>
            </object>
          </div>
        )}

        {kind === "text" && (
          <div className="space-y-2">
            {textTruncated && (
              <div className="px-3 py-2 rounded bg-amber-950/40 border border-amber-900/60 text-amber-300 text-xs">
                {t("docs.truncatedText")}
              </div>
            )}
            <pre className="p-4 rounded-lg bg-neutral-900 border border-neutral-800 overflow-x-auto text-xs font-mono text-neutral-200 whitespace-pre-wrap leading-relaxed max-h-[75vh]">
              {formatJsonIfPossible(textContent ?? "")}
            </pre>
          </div>
        )}

        {isHtml && (
          <div className="space-y-3" data-testid="html-viewer">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="inline-flex rounded-md border border-neutral-800 bg-neutral-900 p-0.5">
                <button
                  type="button"
                  data-testid="html-mode-preview"
                  onClick={() => setHtmlViewMode("preview")}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium transition-colors ${
                    htmlViewMode === "preview"
                      ? "bg-neutral-700 text-white"
                      : "text-neutral-400 hover:text-neutral-200"
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                  {locale === "en" ? "Preview" : "미리보기"}
                </button>
                <button
                  type="button"
                  data-testid="html-mode-source"
                  onClick={() => setHtmlViewMode("source")}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium transition-colors ${
                    htmlViewMode === "source"
                      ? "bg-neutral-700 text-white"
                      : "text-neutral-400 hover:text-neutral-200"
                  }`}
                >
                  <Code2 className="w-3.5 h-3.5" />
                  {locale === "en" ? "Source" : "소스 보기"}
                </button>
              </div>
              <span className="text-[11px] text-neutral-500">
                {locale === "en"
                  ? "Sandboxed HTML preview (scripts disabled)"
                  : "보안 샌드박스 HTML 미리보기 (스크립트 차단)"}
              </span>
            </div>

            {effectiveHtmlTruncated && (
              <div className="px-3 py-2 rounded bg-amber-950/40 border border-amber-900/60 text-amber-300 text-xs">
                {t("docs.truncatedText")}
              </div>
            )}

            {htmlLoading && effectiveHtmlContent === null && (
              <div className="p-10 rounded-lg bg-neutral-950 border border-neutral-800 text-center text-xs text-neutral-400">
                {locale === "en" ? "Loading HTML preview..." : "HTML 미리보기 불러오는 중..."}
              </div>
            )}

            {htmlError && (
              <div className="p-4 rounded-lg bg-red-950/40 border border-red-900/60 text-red-300 text-xs">
                {locale === "en" ? `Failed to load HTML: ${htmlError}` : `HTML을 불러오지 못했습니다: ${htmlError}`}
              </div>
            )}

            {effectiveHtmlContent !== null && htmlViewMode === "preview" && (
              <div className="rounded-lg bg-white border border-neutral-800 overflow-hidden">
                <iframe
                  data-testid="html-preview-iframe"
                  title={fileName}
                  sandbox=""
                  referrerPolicy="no-referrer"
                  srcDoc={effectiveHtmlContent}
                  className="w-full h-[75vh] min-h-[560px] border-0 bg-white block"
                />
              </div>
            )}

            {effectiveHtmlContent !== null && htmlViewMode === "source" && (
              <pre
                data-testid="html-source-pre"
                className="p-4 rounded-lg bg-neutral-900 border border-neutral-800 overflow-x-auto text-xs font-mono text-neutral-200 whitespace-pre-wrap leading-relaxed max-h-[75vh]"
              >
                {effectiveHtmlContent}
              </pre>
            )}
          </div>
        )}

        {kind === "other" && !isHtml && (
          <div className="p-12 rounded-lg bg-neutral-950 border border-neutral-800 text-center space-y-4">
            <FileIcon className="w-12 h-12 mx-auto text-neutral-600" />
            <div className="space-y-1">
              <p className="text-sm text-neutral-300">{t("docs.noPreview")}</p>
              <p className="text-xs text-neutral-500">{t("docs.formatUnsupported")}</p>
            </div>
            <a
              href={downloadUrl}
              download={fileName}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-neutral-800 hover:bg-neutral-700 text-xs font-medium text-white transition-colors"
            >
              <Download className="w-4 h-4" />
              {t("common.download")}
            </a>
          </div>
        )}
      </div>

      <LinkedCardsPanel cards={linkedCards} />
    </div>
  )
}
