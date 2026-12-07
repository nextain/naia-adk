"use client"

import React, { useMemo, useRef, useState } from "react"
import Link from "next/link"
import { scheduleLinkPath } from "@naia-adk/core/src/schedule-link"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { remarkSafeBr } from "../lib/remark-safe-br"
import { CodeBlock, isUnsafeMarkdownHref } from "./MessageMarkdown"
import { copyTextToClipboard } from "../docs/clipboard"
import { codeLineCount, docLinkKey, getMessengerStrings, shouldFoldCode, tableElementRows, tableToTsv } from "./messenger"
import { useLocale } from "../i18n/provider.tsx"

function textOf(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (React.isValidElement(node)) return textOf((node.props as { children?: React.ReactNode }).children)
  return ""
}

// 30줄 넘는 코드는 접어 두고 [모두 보기]로 편다.
export function FoldableCode({ children, initialOpen = false }: { children: React.ReactNode; initialOpen?: boolean }) {
  const S = getMessengerStrings(useLocale())
  const code = textOf(children)
  const fold = shouldFoldCode(code)
  const [open, setOpen] = useState(initialOpen)
  if (!fold) return <CodeBlock>{children}</CodeBlock>
  return (
    <div data-testid="msg-code-fold" data-open={open ? "1" : "0"} className="relative">
      <div className={open ? "" : "max-h-72 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]"}>
        <CodeBlock>{children}</CodeBlock>
      </div>
      <button
        type="button"
        data-testid="msg-code-fold-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="-mt-2 mb-2 px-2.5 py-1 rounded-md border border-neutral-800 bg-neutral-900 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white transition-colors"
      >
        {open ? S.foldHide : S.foldShow(codeLineCount(code))}
      </button>
    </div>
  )
}

export function CopyableTable({ children }: { children: React.ReactNode }) {
  const S = getMessengerStrings(useLocale())
  const ref = useRef<HTMLTableElement>(null)
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle")
  const copy = async () => {
    if (!ref.current) return
    const ok = await copyTextToClipboard(tableToTsv(tableElementRows(ref.current))).catch(() => false)
    setStatus(ok ? "copied" : "failed")
    setTimeout(() => setStatus("idle"), 1500)
  }
  return (
    <div data-testid="msg-table" className="relative my-2 group/table">
      <div className="overflow-x-auto rounded-md border border-neutral-800">
        <table ref={ref} className="min-w-full divide-y divide-neutral-800 text-sm">
          {children}
        </table>
      </div>
      <button
        type="button"
        data-testid="msg-table-copy"
        onClick={copy}
        aria-live="polite"
        className={`mt-1 px-2 py-0.5 rounded text-xs bg-neutral-900 border border-neutral-800 hover:bg-neutral-800 transition-colors ${
          status === "failed" ? "text-red-400" : "text-neutral-400 hover:text-neutral-200"
        }`}
      >
        {status === "copied" ? S.copied : status === "failed" ? S.copyFailed : S.copyTable}
      </button>
    </div>
  )
}

const MENTION_TOKEN_RE = /(^|[\s(\[{])(@[A-Za-z0-9가-힣._-]{1,24})(?=$|[\s)\].,!?:;'"~`])/g

export function highlightMentions(node: React.ReactNode): React.ReactNode {
  if (typeof node === "string") {
    if (!node.includes("@")) return node
    const out: React.ReactNode[] = []
    let lastIndex = 0
    for (const m of node.matchAll(MENTION_TOKEN_RE)) {
      const idx = m.index ?? 0
      const prefix = m[1] ?? ""
      const token = m[2]
      const tokenStart = idx + prefix.length
      if (tokenStart > lastIndex) out.push(node.slice(lastIndex, tokenStart))
      out.push(
        <span
          key={`${tokenStart}-${token}`}
          data-testid="msg-mention"
          className="rounded bg-blue-500/20 px-1 py-0.5 font-medium text-blue-300"
        >
          {token}
        </span>,
      )
      lastIndex = tokenStart + token.length
    }
    if (lastIndex === 0) return node
    if (lastIndex < node.length) out.push(node.slice(lastIndex))
    return out
  }
  if (Array.isArray(node)) {
    return node.map((child, idx) => (
      <React.Fragment key={idx}>{highlightMentions(child)}</React.Fragment>
    ))
  }
  return node
}

export interface MessageBodyProps {
  body: string
  onOpenDoc?: (key: string) => void
}

export function MessageBody({ body, onOpenDoc }: MessageBodyProps) {
  const rendered = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkSafeBr]}
        components={{
          a: ({ href, children }) => {
            const raw = typeof href === "string" ? href : ""
            if (!raw || isUnsafeMarkdownHref(raw)) return <span>{children}</span>
            // 일정 화면 링크(알림 글의 [일정에서 보기])는 새 탭이 아니라 이 대시보드 안에서 연다.
            const schedulePath = scheduleLinkPath(raw, typeof window === "undefined" ? [] : [window.location.origin])
            if (schedulePath) {
              return (
                <Link
                  href={schedulePath}
                  data-testid="msg-schedule-link"
                  className="text-emerald-300 underline decoration-emerald-800 underline-offset-2 hover:text-emerald-200"
                >
                  {children}
                </Link>
              )
            }
            const key = docLinkKey(raw)
            if (key && onOpenDoc) {
              return (
                <a
                  href={key}
                  data-testid="msg-doc-link"
                  data-doc-key={key}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
                    e.preventDefault()
                    onOpenDoc(key)
                  }}
                  className="text-sky-300 underline decoration-sky-800 underline-offset-2 hover:text-sky-200"
                >
                  {children}
                </a>
              )
            }
            return (
              <a href={raw} target="_blank" rel="noreferrer noopener" className="text-blue-300 underline decoration-blue-800 underline-offset-2 hover:text-blue-200">
                {children}
              </a>
            )
          },
          p: ({ children }) => <p className="my-1.5 whitespace-pre-wrap">{highlightMentions(children)}</p>,
          ul: ({ children }) => <ul className="list-disc pl-5 my-1.5 space-y-0.5">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 my-1.5 space-y-0.5">{children}</ol>,
          li: ({ children }) => <li className="text-neutral-200">{highlightMentions(children)}</li>,
          h1: ({ children }) => <p className="my-2 text-base font-bold text-white">{highlightMentions(children)}</p>,
          h2: ({ children }) => <p className="my-2 text-base font-semibold text-neutral-100">{highlightMentions(children)}</p>,
          h3: ({ children }) => <p className="my-1.5 font-semibold text-neutral-100">{highlightMentions(children)}</p>,
          blockquote: ({ children }) => (
            <blockquote className="border-l-4 border-neutral-700 pl-3 my-2 text-neutral-400">{highlightMentions(children)}</blockquote>
          ),
          table: ({ children }) => <CopyableTable>{children}</CopyableTable>,
          th: ({ children }) => (
            <th className="px-3 py-1.5 bg-neutral-900 text-left text-xs font-semibold text-neutral-300 whitespace-nowrap">{highlightMentions(children)}</th>
          ),
          td: ({ children }) => <td className="px-3 py-1.5 text-sm text-neutral-300 border-t border-neutral-800/80 align-top">{highlightMentions(children)}</td>,
          pre: ({ children }) => <FoldableCode>{children}</FoldableCode>,
          code: ({ className, children }) => (
            <code className={className ?? "px-1 py-0.5 rounded bg-neutral-900 border border-neutral-800 text-neutral-200 font-mono text-xs"}>
              {children}
            </code>
          ),
        }}
      >
        {linkifyDocPaths(body)}
      </ReactMarkdown>
    ),
    [body, onOpenDoc],
  )
  return (
    <div data-testid="msg-body" className="text-[length:var(--naia-body-font-size,16px)] leading-relaxed text-neutral-200 break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      {rendered}
    </div>
  )
}

// 맨 /d/키 및 /docs?source=...&path=... (호스트 없는 것)는 GFM 자동 링크가 안 되니 링크 글로 바꿔 준다(코드 블록 안은 건드리지 않음).
export function linkifyDocPaths(body: string): string {
  const parts = body.split(/(```[\s\S]*?```|`[^`\n]*`)/)
  return parts
    .map((p, i) =>
      i % 2 === 1
        ? p
        : p
            .replace(/(^|[\s(])(\/d\/[A-Za-z0-9._~%\-]+(?:\/[A-Za-z0-9._~%\-]+)*)/g, (_m, pre, path) => `${pre}[${path}](${path})`)
            .replace(/(^|[\s(])(\/docs\?[^\s)\]]+)/g, (full, pre, raw) => {
              const trimmed = raw.replace(/[.,;:!?]+$/, "")
              const trailing = raw.slice(trimmed.length)
              if (!docLinkKey(trimmed)) return full
              return `${pre}[${trimmed}](${trimmed})${trailing}`
            }),
    )
    .join("")
}
