"use client"

import React, { useState } from "react"
import { useT } from "../i18n/provider.tsx"

export interface DecisionCommentFormProps {
  inputTestId: string
  submitTestId: string
  onSubmit: (comment: string) => Promise<boolean>
}

/** Inline opinion form shared by the drawer card, full sheet, and decisions page. */
export function DecisionCommentForm({ inputTestId, submitTestId, onSubmit }: DecisionCommentFormProps) {
  const t = useT()
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSend = async () => {
    const value = text.trim()
    if (!value || busy) return
    setBusy(true)
    setError(null)
    const ok = await onSubmit(value)
    setBusy(false)
    if (ok) {
      setText("")
      setSent(true)
    } else {
      setError(t("dec.commentFailed"))
    }
  }

  return (
    <div className="space-y-1.5">
      <input
        type="text"
        data-testid={inputTestId}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setSent(false)
        }}
        maxLength={2000}
        placeholder={t("dec.commentPlaceholder")}
        aria-label={t("dec.commentPlaceholder")}
        className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-2 text-sm text-neutral-100 placeholder:text-neutral-500"
      />
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid={submitTestId}
          disabled={busy || !text.trim()}
          onClick={() => void handleSend()}
          className="rounded bg-blue-700 min-h-[44px] sm:min-h-0 px-4 py-2 sm:px-2.5 sm:py-1 text-sm sm:text-[11px] font-medium text-white hover:bg-blue-600 disabled:opacity-50"
        >
          {t("dec.commentSend")}
        </button>
        {sent && <span className="text-xs text-emerald-400">{t("dec.commentSent")}</span>}
        {error && (
          <span role="alert" className="text-xs text-rose-400">
            {error}
          </span>
        )}
      </div>
    </div>
  )
}
