"use client"

import React, { useRef, useState } from "react"
import { Paperclip, SendHorizontal, X } from "lucide-react"
import {
  applyMention,
  messageAuthorLabel,
  checkAttachment,
  composerKeyAction,
  describeSendError,
  formatBytes,
  generateTxnId,
  getMessengerStrings,
  mentionCandidates,
  mentionQueryAt,
  type Attachment,
  type Message,
} from "./messenger"
import { useLocale } from "../i18n/provider.tsx"

export interface ComposerProps {
  placeholder: string
  replyTo?: Message | null
  onCancelReply?: () => void
  onSend: (body: string, attachmentIds: string[], txnId?: string) => Promise<{ queued?: boolean } | void>
  onUpload?: (file: File) => Promise<Attachment>
  initialText?: string
  testId?: string
  draftControl?: { draft: ComposerDraft; update: React.Dispatch<React.SetStateAction<ComposerDraft>> }
}

export interface ComposerDraft {
  text: string
  textRevision: number
  caret: number
  files: Attachment[]
  error: string | null
  queuedNotice?: boolean
  pendingTxnId?: string | null
  sending: boolean
  uploading: number
  pick: number
  mentionClosed: boolean
}

export function createComposerDraft(initialText = ""): ComposerDraft {
  return { text: initialText, textRevision: 0, caret: initialText.length, files: [], error: null, queuedNotice: false, pendingTxnId: null, sending: false, uploading: 0, pick: 0, mentionClosed: false }
}

export function setDraftText(draft: ComposerDraft, value: string): ComposerDraft {
  return { ...draft, text: value, textRevision: draft.textRevision + 1, pendingTxnId: undefined }
}

export function setDraftFiles(draft: ComposerDraft, change: (value: Attachment[]) => Attachment[]): ComposerDraft {
  return { ...draft, files: change(draft.files), pendingTxnId: undefined }
}

export function resolveSendTxnId(draft: Pick<ComposerDraft, "pendingTxnId">): string {
  return draft.pendingTxnId || generateTxnId()
}

export function Composer({ placeholder, replyTo, onCancelReply, onSend, onUpload, initialText = "", testId = "composer", draftControl }: ComposerProps) {
  const locale = useLocale()
  const S = getMessengerStrings(locale)
  const [localDraft, setLocalDraft] = useState(() => createComposerDraft(initialText))
  const { text, textRevision, caret, files, error, queuedNotice, pendingTxnId, sending, uploading, pick, mentionClosed } = draftControl?.draft ?? localDraft
  const setDraft = draftControl?.update ?? setLocalDraft
  const setText = (value: string) => setDraft((p) => setDraftText(p, value))
  const setCaret = (value: number) => setDraft((p) => ({ ...p, caret: value }))
  const setError = (value: string | null) => setDraft((p) => ({ ...p, error: value }))
  const setSending = (value: boolean) => setDraft((p) => ({ ...p, sending: value }))
  const setUploading = (change: (value: number) => number) => setDraft((p) => ({ ...p, uploading: change(p.uploading) }))
  const setFiles = (change: (value: Attachment[]) => Attachment[]) => setDraft((p) => setDraftFiles(p, change))
  const setPick = (value: React.SetStateAction<number>) => setDraft((p) => ({ ...p, pick: typeof value === "function" ? value(p.pick) : value }))
  const setMentionClosed = (value: boolean) => setDraft((p) => ({ ...p, mentionClosed: value }))
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const mention = mentionClosed ? null : mentionQueryAt(text, caret)
  const candidates = mention ? mentionCandidates(mention.query) : []

  const choose = (roleId: string) => {
    if (!mention) return
    const next = applyMention(text, mention.start, caret, roleId)
    setText(next.text)
    setCaret(next.caret)
    setPick(0)
    requestAnimationFrame(() => {
      areaRef.current?.focus()
      areaRef.current?.setSelectionRange(next.caret, next.caret)
    })
  }

  const send = async () => {
    const body = text.trim()
    if ((!body && files.length === 0) || sending || uploading > 0) return
    const txnId = resolveSendTxnId({ pendingTxnId })
    setDraft((p) => ({ ...p, sending: true, error: null, queuedNotice: false, pendingTxnId: txnId }))
    try {
      const submittedIds = files.map((f) => f.id)
      const res = await onSend(body, submittedIds, txnId)
      const isQueued = Boolean(res && typeof res === "object" && res.queued)
      setDraft((p) => ({
        ...p,
        text: p.textRevision === textRevision ? "" : p.text,
        caret: p.textRevision === textRevision ? 0 : p.caret,
        files: p.files.filter((f) => !submittedIds.includes(f.id)),
        pendingTxnId: null,
        queuedNotice: isQueued,
      }))
    } catch (err) {
      setError(describeSendError(err, locale))
    } finally {
      setSending(false)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (candidates.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        setPick((p) => (p + (e.key === "ArrowDown" ? 1 : candidates.length - 1)) % candidates.length)
        return
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.nativeEvent.isComposing) {
        e.preventDefault()
        choose(candidates[Math.min(pick, candidates.length - 1)].id)
        return
      }
      if (e.key === "Escape") {
        setMentionClosed(true)
        return
      }
    }
    const action = composerKeyAction({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode })
    if (action === "send") {
      e.preventDefault()
      void send()
    }
  }

  const onFiles = async (list: FileList | null) => {
    if (!list || !onUpload) return
    setError(null)
    setUploading((n) => n + 1)
    try {
      for (const f of Array.from(list)) {
        const bad = checkAttachment(f.name, f.size, locale)
        if (bad) {
          setError(bad)
          continue
        }
        try {
          const a = await onUpload(f)
          setFiles((prev) => [...prev, a])
        } catch {
          setError(S.sendFailed)
        }
      }
    } finally {
      setUploading((n) => Math.max(0, n - 1))
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  return (
    <div data-testid={testId} className="relative border-t border-neutral-800 bg-neutral-950 px-3 sm:px-4 py-2.5">
      {replyTo && (
        <div data-testid="reply-target-bar" className="mb-1.5 flex items-center justify-between gap-2 rounded-md border border-neutral-800 bg-neutral-900/80 px-2.5 py-1 text-xs text-neutral-400">
          <span className="truncate">
            <span className="font-medium text-neutral-200">{messageAuthorLabel(replyTo)}</span>
            {locale === "en" ? " — replying to: " : "님에게 답글 작성 중 · "}
            <span className="text-neutral-400">{replyTo.body.split("\n")[0].slice(0, 60)}</span>
          </span>
          <button
            type="button"
            data-testid="reply-target-cancel"
            onClick={onCancelReply}
            aria-label={S.cancel}
            className="shrink-0 p-0.5 rounded text-neutral-500 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {files.map((f) => (
            <span key={f.id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-neutral-800 bg-neutral-900 text-xs text-neutral-300">
              <Paperclip className="w-3 h-3" />
              {f.name} <span className="text-neutral-500">{formatBytes(f.size)}</span>
              <button type="button" aria-label={`${f.name} ${S.removeFile}`} onClick={() => setFiles((p) => p.filter((x) => x.id !== f.id))} className="text-neutral-500 hover:text-white">
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {candidates.length > 0 && (
        <ul role="listbox" data-testid="mention-list" className="absolute bottom-full left-3 sm:left-4 mb-1 w-56 rounded-lg border border-neutral-800 bg-neutral-950 py-1 shadow-xl z-20">
          {candidates.map((r, i) => (
            <li key={r.id} role="option" aria-selected={i === pick}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault()
                  choose(r.id)
                }}
                className={`w-full text-left px-3 py-1.5 text-sm flex items-center justify-between ${
                  i === pick ? "bg-neutral-800 text-white" : "text-neutral-300 hover:bg-neutral-900"
                }`}
              >
                <span>@{r.id}</span>
                <span className="text-xs text-neutral-500">{r.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2 rounded-lg border border-neutral-800 bg-neutral-900/80 px-2 py-1.5 focus-within:border-neutral-600">
        {onUpload && (
          <>
            <button
              type="button"
              data-testid="composer-attach"
              aria-label={S.attach}
              title={S.attach}
              onClick={() => fileRef.current?.click()}
              className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-800"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            <input ref={fileRef} type="file" multiple hidden onChange={(e) => onFiles(e.target.files)} />
          </>
        )}
        <textarea
          ref={areaRef}
          data-testid="composer-input"
          aria-label={S.writePost}
          rows={1}
          value={text}
          placeholder={placeholder}
          onChange={(e) => {
            setText(e.target.value)
            setCaret(e.target.selectionStart ?? e.target.value.length)
            setMentionClosed(false)
            setPick(0)
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={onKeyDown}
          className="flex-1 min-w-0 resize-none bg-transparent py-1 text-sm text-neutral-100 placeholder:text-neutral-500 focus:outline-none max-h-40 field-sizing-content"
        />
        <button
          type="button"
          data-testid="composer-send"
          aria-label={S.send}
          disabled={sending || uploading > 0 || (!text.trim() && files.length === 0)}
          onClick={() => void send()}
          className="p-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-40 disabled:bg-neutral-800 transition-colors"
        >
          <SendHorizontal className="w-4 h-4" />
        </button>
      </div>
      <div className="mt-1 hidden sm:block text-[11px] text-neutral-500">{S.keyHint}</div>
      {uploading > 0 && <div role="status" className="mt-1 text-xs text-neutral-400">{S.uploading}</div>}
      {queuedNotice && (
        <div role="status" data-testid="composer-queued" className="mt-1 text-xs text-amber-300">
          {locale === "en" ? "Queued offline. Will send when reconnected." : "오프라인 대기열에 저장되었습니다. 연결되면 전송됩니다."}
        </div>
      )}
      {error && (
        <div role="status" className="mt-1 text-xs text-red-400">
          {error}
        </div>
      )}
    </div>
  )
}
