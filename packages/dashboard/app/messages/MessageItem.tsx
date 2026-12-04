"use client"

import React, { useEffect, useState } from "react"
import { CalendarPlus, CornerDownRight, Download, FileText, MessageSquare, Paperclip, Pencil, Pin, PinOff, SmilePlus, Trash2, X } from "lucide-react"
import { copyTextToClipboard } from "../docs/clipboard"
import { MessageBody } from "./MessageBody"
import {
  attachmentHref,
  authorLabel,
  messageAuthorLabel,
  docLinkKey,
  formatBytes,
  formatMessageTime,
  getMessengerStrings,
  parseApprovalForm,
  REACTION_EMOJIS,
  safeTaskId,
  taskHref,
  type Message,
  type MessengerAvatar,
} from "./messenger"
import { useLocale, useT } from "../i18n/provider.tsx"

export interface MessageActions {
  onReact?: (m: Message, emoji: string) => void
  onReply?: (m: Message) => void
  onOpenThread?: (m: Message) => void
  onOpenDoc?: (key: string) => void
  onDecide?: (m: Message, decision: "approve" | "reject") => Promise<void> | void
  /** "일정에 넣기": 보는 사람 본인의 개인 일정에 이 글로 한 줄을 만든다(사람 화면에서만). */
  onAddToSchedule?: (m: Message) => void
  onEdit?: (m: Message, body: string) => Promise<void> | void
  onDelete?: (m: Message) => Promise<void> | void
  onPin?: (m: Message) => Promise<void> | void
  onUnpin?: (m: Message) => Promise<void> | void
}

export interface MessageItemProps extends MessageActions {
  message: Message
  replyCount?: number
  replyParent?: Message | null
  onJumpToMessage?: (messageId: string) => void
  viewerId?: string | null
  viewerKind?: "human" | "agent"
  isChannelAdmin?: boolean
  canPin?: boolean
  isPinned?: boolean
  initialDeleteError?: string | null
  initialPinError?: string | null
  highlighted?: boolean
  now?: Date
  compact?: boolean
  avatar?: MessengerAvatar | null
}

export async function runMessageDelete(
  onDelete: ((m: Message) => Promise<void> | void) | undefined,
  message: Message,
  setDeleteError: (err: string | null) => void,
  errorMessage = "삭제하지 못했습니다.",
): Promise<boolean> {
  if (!onDelete) return false
  setDeleteError(null)
  try {
    await onDelete(message)
    return true
  } catch {
    setDeleteError(errorMessage)
    return false
  }
}

export async function runMessagePin(
  action: ((m: Message) => Promise<void> | void) | undefined,
  message: Message,
  setPinError: (err: string | null) => void,
  errorMessage = "고정 상태를 변경하지 못했습니다.",
): Promise<boolean> {
  if (!action) return false
  setPinError(null)
  try {
    await action(message)
    return true
  } catch {
    setPinError(errorMessage)
    return false
  }
}

export function ActorAvatar({
  id,
  kind,
  avatar,
  size = "md",
  testId,
}: {
  id: string
  kind: "human" | "agent"
  avatar?: MessengerAvatar | null
  size?: "sm" | "md"
  testId?: string
}) {
  const label = authorLabel(id).slice(0, 1)
  const sizeClass = size === "sm" ? "w-5 h-5 text-[11px]" : "w-8 h-8 text-sm"
  const colorClass =
    kind === "agent"
      ? "bg-sky-950 text-sky-300 border border-sky-800/70"
      : "bg-neutral-800 text-neutral-200 border border-neutral-700"
  return (
    <div
      aria-hidden="true"
      data-testid={testId}
      className={`${sizeClass} shrink-0 rounded-full overflow-hidden flex items-center justify-center font-semibold ${colorClass}`}
    >
      {avatar?.image_url ? (
        <img src={avatar.image_url} alt="" className="w-full h-full object-cover" />
      ) : avatar?.emoji ? (
        <span className={size === "sm" ? "text-xs leading-none" : "text-base leading-none"}>{avatar.emoji}</span>
      ) : (
        label
      )}
    </div>
  )
}

function Avatar({ id, kind, avatar }: { id: string; kind: "human" | "agent"; avatar?: MessengerAvatar | null }) {
  return <ActorAvatar id={id} kind={kind} avatar={avatar} size="md" testId="msg-avatar" />
}

export function ReactionBar({ message, onReact }: { message: Message; onReact?: (m: Message, emoji: string) => void }) {
  const S = getMessengerStrings(useLocale())
  const [picker, setPicker] = useState(false)
  const shown = message.reactions.filter((r) => r.count > 0)
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="msg-reactions">
      {shown.map((r) => (
        <button
          key={r.emoji}
          type="button"
          data-testid="msg-reaction"
          aria-pressed={r.mine}
          title={r.mine ? S.removeReaction : S.addReaction}
          onClick={() => onReact?.(message, r.emoji)}
          className={`px-1.5 py-0.5 rounded-full border text-xs leading-5 transition-colors ${
            r.mine ? "border-blue-700 bg-blue-950/60 text-blue-200" : "border-neutral-800 bg-neutral-900 text-neutral-300 hover:border-neutral-600"
          }`}
        >
          <span className="mr-1">{r.emoji}</span>
          {r.count}
        </button>
      ))}
      <div className="relative">
        <button
          type="button"
          data-testid="msg-reaction-add"
          aria-label={S.pickReaction}
          aria-expanded={picker}
          onClick={() => setPicker((v) => !v)}
          className={`p-1 rounded-full text-neutral-500 hover:text-neutral-200 hover:bg-neutral-900 transition-colors ${
            shown.length ? "" : "opacity-0 group-hover:opacity-100 focus:opacity-100 max-sm:opacity-100"
          }`}
        >
          <SmilePlus className="w-3.5 h-3.5" />
        </button>
        {picker && (
          <div role="menu" data-testid="msg-reaction-picker" className="absolute z-10 left-0 bottom-full mb-1 flex gap-0.5 rounded-lg border border-neutral-800 bg-neutral-950 p-1 shadow-xl">
            {REACTION_EMOJIS.map((e) => (
              <button
                key={e}
                type="button"
                role="menuitem"
                onClick={() => {
                  setPicker(false)
                  onReact?.(message, e)
                }}
                className="w-8 h-8 rounded-md text-base hover:bg-neutral-800"
              >
                {e}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function ApprovalCard({
  message,
  viewerKind = "human",
  onDecide,
  onOpenDoc,
}: {
  message: Message
  viewerKind?: "human" | "agent"
  onDecide?: MessageActions["onDecide"]
  onOpenDoc?: (key: string) => void
}) {
  const locale = useLocale()
  const S = getMessengerStrings(locale)
  const t = useT()
  const approval = message.approval!
  const form = parseApprovalForm(message.body, approval)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle")
  const docKey = form.docUrl ? docLinkKey(form.docUrl) : null
  const status = approval.status
  const statusLabel = status === "approved" ? S.approvalApproved : status === "rejected" ? S.approvalRejected : S.approvalPending
  const statusClass =
    status === "approved"
      ? "bg-emerald-950/60 border-emerald-800 text-emerald-300"
      : status === "rejected"
        ? "bg-rose-950/60 border-rose-800 text-rose-300"
        : "bg-amber-950/60 border-amber-800 text-amber-300"
  const decide = async (d: "approve" | "reject") => {
    if (!onDecide || busy) return
    setBusy(true)
    setError(false)
    try {
      await onDecide(message, d)
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div data-testid="approval-card" data-status={status} className="dashboard-card mt-1 rounded-lg border border-neutral-800 bg-neutral-900/70 p-3 sm:p-4 max-w-2xl">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-neutral-500 mb-0.5">{S.approvalRequest}</div>
          <div data-testid="approval-title" className="font-semibold text-neutral-100 break-words">
            {form.title || S.noTitle}
          </div>
        </div>
        <span data-testid="approval-status" className={`shrink-0 px-2 py-0.5 rounded-full border text-xs ${statusClass}`}>
          {statusLabel}
        </span>
      </div>
      {form.summary && <p className="mt-2 text-sm text-neutral-300 whitespace-pre-wrap">{form.summary}</p>}
      {/* 대시보드 문서(/d/...)만 링크로 만든다. 그 밖의 주소는 글자로만 보인다. */}
      {form.docUrl && !docKey && (
        <div data-testid="approval-doc-text" className="mt-2 text-sm text-neutral-400 break-all">
          {form.docUrl}
        </div>
      )}
      {docKey && (
        <a
          href={docKey}
          data-testid="approval-doc-link"
          onClick={(e) => {
            if (!onOpenDoc || e.metaKey || e.ctrlKey) return
            e.preventDefault()
            onOpenDoc(docKey)
          }}
          className="mt-2 inline-flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-200 underline decoration-sky-800 underline-offset-2 break-all"
        >
          <FileText className="w-3.5 h-3.5 shrink-0" />
          {form.docUrl}
        </a>
      )}
      {form.code && (
        <div className="mt-3 flex items-center gap-2">
          <code data-testid="approval-code" className="px-2 py-1 rounded bg-neutral-950 border border-neutral-800 font-mono text-xs text-neutral-200">
            {form.code}
          </code>
        </div>
      )}
      {viewerKind === "human" && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {status === "pending" && (
            <>
              <button
                type="button"
                data-testid="approval-approve"
                disabled={busy}
                onClick={() => decide("approve")}
                className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium disabled:opacity-50 transition-colors"
              >
                {S.approve}
              </button>
              <button
                type="button"
                data-testid="approval-reject"
                disabled={busy}
                onClick={() => decide("reject")}
                className="px-3 py-1.5 rounded-md border border-neutral-700 bg-neutral-900 hover:bg-neutral-800 text-neutral-200 text-sm font-medium disabled:opacity-50 transition-colors"
              >
                {S.reject}
              </button>
            </>
          )}
          {form.code && (
            <button
              type="button"
              data-testid="approval-copy-code"
              onClick={async () => {
                const ok = await copyTextToClipboard(form.code!).catch(() => false)
                setCopy(ok ? "copied" : "failed")
                setTimeout(() => setCopy("idle"), 1500)
              }}
              className="px-3 py-1.5 rounded-md border border-neutral-800 bg-neutral-950 hover:bg-neutral-800 text-neutral-300 text-sm transition-colors"
            >
              {copy === "copied" ? S.copied : copy === "failed" ? S.copyFailed : S.copyCode}
            </button>
          )}
        </div>
      )}
      {status !== "pending" && approval.decided_by && (
        <div className="mt-2 text-xs text-neutral-500">
          {authorLabel(approval.decided_by)} · {approval.decided_at ? formatMessageTime(approval.decided_at, new Date(), locale) : ""}
        </div>
      )}
      {error && (
        <div role="status" className="mt-2 text-xs text-red-400">
          {S.approvalFailed}
        </div>
      )}
    </div>
  )
}

export function MessageItem({
  message,
  replyCount = 0,
  replyParent = null,
  onJumpToMessage,
  viewerId,
  viewerKind = "human",
  isChannelAdmin = false,
  canPin,
  isPinned = false,
  initialDeleteError = null,
  initialPinError = null,
  highlighted = false,
  now,
  compact = false,
  avatar,
  onReact,
  onReply,
  onOpenThread,
  onOpenDoc,
  onDecide,
  onAddToSchedule,
  onEdit,
  onDelete,
  onPin,
  onUnpin,
}: MessageItemProps) {
  const locale = useLocale()
  const S = getMessengerStrings(locale)
  const t = useT()
  const [editing, setEditing] = useState(false)
  const [editBody, setEditBody] = useState(message.body)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(initialDeleteError)
  const [pinBusy, setPinBusy] = useState(false)
  const [pinError, setPinError] = useState<string | null>(initialPinError)
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null)

  useEffect(() => {
    if (!lightboxImage) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [lightboxImage])
  const isDeleted = Boolean(message.deleted_at)
  const isEdited = Boolean(message.edited_at) && !isDeleted
  const isMine = Boolean(viewerId && message.author_id === viewerId && message.author_kind === viewerKind)
  const canEdit = !isDeleted && isMine && Boolean(onEdit)
  const canDelete = !isDeleted && (isMine || isChannelAdmin) && Boolean(onDelete)
  const allowPin = !isDeleted && (canPin ?? (isMine || isChannelAdmin)) && Boolean(isPinned ? onUnpin : onPin)
  const addToSchedule = viewerKind === "human" && !isDeleted ? onAddToSchedule : undefined

  const handleDelete = async () => {
    if (!onDelete || deleteBusy) return
    setDeleteBusy(true)
    try {
      await runMessageDelete(onDelete, message, setDeleteError, t("msg.deleteFailed"))
    } finally {
      setDeleteBusy(false)
    }
  }

  const handlePin = async () => {
    const action = isPinned ? onUnpin : onPin
    if (!action || pinBusy) return
    setPinBusy(true)
    try {
      await runMessagePin(action, message, setPinError, t("msg.pinFailed"))
    } finally {
      setPinBusy(false)
    }
  }

  const submitEdit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!onEdit || !editBody.trim() || editBusy) return
    setEditBusy(true)
    setEditError(null)
    try {
      await onEdit(message, editBody)
      setEditing(false)
    } catch {
      setEditError(t("msg.editFailed"))
    } finally {
      setEditBusy(false)
    }
  }
  return (
    <article
      id={`msg-${message.id}`}
      data-testid="msg-item"
      data-message-id={message.id}
      className={`group relative flex gap-3 px-3 sm:px-4 py-2 rounded-md transition-colors hover:bg-neutral-900/50 ${
        highlighted ? "bg-amber-950/30 ring-1 ring-amber-800/60" : ""
      }`}
    >
      <Avatar id={message.author_id} kind={message.author_kind} avatar={avatar} />
      <div className="min-w-0 flex-1">
        {!compact && message.reply_to_id && !message.thread_root_id && replyParent && (
          <button
            type="button"
            data-testid="msg-reply-ref"
            onClick={() => onJumpToMessage?.(replyParent.id)}
            className="mb-0.5 flex max-w-full items-center gap-1 text-left text-xs text-neutral-400 hover:text-neutral-200 transition-colors"
          >
            <span aria-hidden="true" className="shrink-0 text-neutral-500">↩</span>
            <span className="shrink-0 font-medium text-neutral-300">{messageAuthorLabel(replyParent)}:</span>
            <span className="truncate">{replyParent.deleted_at ? t("msg.deleted") : replyParent.body.split("\n")[0].slice(0, 80)}</span>
          </button>
        )}
        <div className="flex items-baseline gap-2 flex-wrap">
          <span className="text-sm font-semibold text-neutral-100">{messageAuthorLabel(message)}</span>
          {message.author_kind === "agent" && (
            <span className="px-1.5 rounded bg-sky-950/70 border border-sky-800/70 text-[10px] leading-4 text-sky-300">{S.agent}</span>
          )}
          <time dateTime={message.created_at} className="text-xs text-neutral-500">
            {formatMessageTime(message.created_at, now, locale)}
          </time>
          {isEdited && (
            <span data-testid="msg-edited-badge" className="text-[11px] text-neutral-500">
              {t("msg.edited")}
            </span>
          )}
          {(() => {
            const tid = safeTaskId(message.task_id)
            const href = tid ? taskHref(tid) : null
            return tid && href ? (
              <a
                href={href}
                data-testid="msg-task-link"
                className="px-1.5 rounded bg-indigo-950/70 border border-indigo-800/70 text-[10px] leading-4 text-indigo-300 hover:text-indigo-100 hover:border-indigo-600 transition-colors"
              >
                {tid}
              </a>
            ) : null
          })()}
          {message.delivery_status === "queued" && (
            <span
              data-testid="msg-queued-badge"
              className="px-1.5 rounded bg-amber-950/70 border border-amber-800/70 text-[10px] leading-4 text-amber-300"
            >
              {locale === "en" ? "Queued" : "전송 대기 중"}
            </span>
          )}
        </div>
        {isDeleted ? (
          <p data-testid="msg-deleted" className="mt-0.5 text-sm italic text-neutral-500">
            {t("msg.deleted")}
          </p>
        ) : editing ? (
          <form data-testid="msg-edit-form" onSubmit={submitEdit} className="mt-1 space-y-1.5">
            <textarea
              data-testid="msg-edit-input"
              value={editBody}
              onChange={(e) => setEditBody(e.target.value)}
              rows={2}
              className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100 focus:border-blue-600 focus:outline-none"
            />
            {editError && <p className="text-xs text-red-400">{editError}</p>}
            <div className="flex items-center gap-1.5">
              <button
                type="submit"
                data-testid="msg-edit-save"
                disabled={editBusy || !editBody.trim()}
                className="rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {t("msg.save")}
              </button>
              <button
                type="button"
                data-testid="msg-edit-cancel"
                onClick={() => {
                  setEditing(false)
                  setEditBody(message.body)
                  setEditError(null)
                }}
                className="rounded-md px-2.5 py-1 text-xs text-neutral-400 hover:text-white"
              >
                {S.cancel}
              </button>
            </div>
          </form>
        ) : message.approval ? (
          <ApprovalCard message={message} viewerKind={viewerKind} onDecide={onDecide} onOpenDoc={onOpenDoc} />
        ) : (
          <MessageBody body={message.body} onOpenDoc={onOpenDoc} />
        )}
        {message.attachments.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-2">
            {message.attachments.map((a) =>
              a.mime?.startsWith("image/") ? (
                <button
                  key={a.id}
                  type="button"
                  data-testid="msg-image-preview-btn"
                  onClick={() => setLightboxImage({ url: attachmentHref(a), name: a.name })}
                  className="block rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-zoom-in"
                >
                  <img src={attachmentHref(a)} alt={a.name} className="max-h-48 max-w-full rounded-md border border-neutral-800" />
                </button>
              ) : a.mime?.startsWith("audio/") ? (
                <div key={a.id} className="flex flex-col gap-1 w-full max-w-xs">
                  <audio
                    controls
                    preload="metadata"
                    src={attachmentHref(a)}
                    data-testid="msg-audio-player"
                    className="w-full max-w-xs h-9"
                  />
                  <a
                    href={attachmentHref(a)}
                    download={a.name}
                    data-testid="msg-attachment"
                    className="inline-flex items-center gap-1 text-[11px] text-neutral-400 hover:text-neutral-200 truncate"
                  >
                    <Download className="w-3 h-3 shrink-0" />
                    <span className="truncate">{a.name}</span>
                    {a.size ? <span className="text-neutral-500 shrink-0">{formatBytes(a.size)}</span> : null}
                  </a>
                </div>
              ) : (
                <a
                  key={a.id}
                  href={attachmentHref(a)}
                  data-testid="msg-attachment"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-neutral-800 bg-neutral-900 text-xs text-neutral-300 hover:bg-neutral-800"
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  {a.name}
                  {a.size ? <span className="text-neutral-500">{formatBytes(a.size)}</span> : null}
                </a>
              ),
            )}
          </div>
        )}
        {lightboxImage && (
          <div
            data-testid="image-lightbox"
            role="dialog"
            aria-modal="true"
            onClick={() => setLightboxImage(null)}
            className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="flex flex-col items-center gap-3 max-w-[92vw] max-h-[92vh]"
            >
              <div className="flex w-full items-center justify-between gap-4 text-sm text-white">
                <span className="truncate font-medium">{lightboxImage.name}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={lightboxImage.url}
                    download={lightboxImage.name}
                    data-testid="image-lightbox-download"
                    className="inline-flex items-center gap-1.5 rounded-md border border-white/30 bg-white/10 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/20"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{t("msg.download")}</span>
                  </a>
                  <button
                    type="button"
                    data-testid="image-lightbox-close"
                    aria-label={t("msg.closePreview")}
                    onClick={() => setLightboxImage(null)}
                    className="rounded-md p-1 text-white hover:bg-white/20"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <img
                src={lightboxImage.url}
                alt={lightboxImage.name}
                className="max-w-[90vw] max-h-[85vh] object-contain rounded-md border border-neutral-700 bg-neutral-950"
              />
            </div>
          </div>
        )}
        {deleteError && (
          <p role="alert" data-testid="msg-delete-error" className="mt-1 text-xs text-red-400">
            {deleteError}
          </p>
        )}
        {pinError && (
          <p role="alert" data-testid="msg-pin-error" className="mt-1 text-xs text-red-400">
            {pinError}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <ReactionBar message={message} onReact={onReact} />
          {!compact && replyCount > 0 && (
            <button
              type="button"
              data-testid="msg-thread-open"
              onClick={() => onOpenThread?.(message)}
              className="mt-1 inline-flex items-center gap-1 text-xs text-blue-300 hover:text-blue-200"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              {S.replies(replyCount)}
            </button>
          )}
        </div>
      </div>
      {(onReply || onOpenThread || addToSchedule || canEdit || canDelete || allowPin) && (
        <div className="absolute right-2 top-1 flex gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 max-sm:opacity-100">
          {allowPin && (
            <button
              type="button"
              data-testid={isPinned ? "msg-unpin" : "msg-pin"}
              title={isPinned ? t("msg.unpin") : t("msg.pin")}
              aria-label={isPinned ? t("msg.unpin") : t("msg.pin")}
              disabled={pinBusy}
              onClick={() => void handlePin()}
              className={`p-1 rounded-md hover:bg-neutral-800 disabled:opacity-50 ${isPinned ? "text-amber-300 hover:text-amber-200" : "text-neutral-500 hover:text-amber-200"}`}
            >
              {isPinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              data-testid="msg-edit"
              title={t("msg.edit")}
              aria-label={t("msg.edit")}
              onClick={() => {
                setEditBody(message.body)
                setEditError(null)
                setEditing(true)
              }}
              className="p-1 rounded-md text-neutral-500 hover:text-blue-200 hover:bg-neutral-800"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              data-testid="msg-delete"
              title={t("msg.delete")}
              aria-label={t("msg.delete")}
              disabled={deleteBusy}
              onClick={() => void handleDelete()}
              className="p-1 rounded-md text-neutral-500 hover:text-red-300 hover:bg-neutral-800 disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
          {addToSchedule && (
            <button
              type="button"
              data-testid="msg-add-schedule"
              title={S.addToSchedule}
              aria-label={S.addToSchedule}
              onClick={() => addToSchedule(message)}
              className="p-1 rounded-md text-neutral-500 hover:text-emerald-200 hover:bg-neutral-800"
            >
              <CalendarPlus className="w-3.5 h-3.5" />
            </button>
          )}
          {onReply && (
          <button
            type="button"
            data-testid="msg-reply"
            title={S.reply}
            aria-label={S.reply}
            onClick={() => onReply(message)}
            className="p-1 rounded-md text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
          >
            <CornerDownRight className="w-3.5 h-3.5" />
          </button>
          )}
          {onOpenThread && (
          <button
            type="button"
            data-testid="msg-thread"
            title={S.thread}
            aria-label={S.thread}
            onClick={() => onOpenThread(message)}
            className="p-1 rounded-md text-neutral-500 hover:text-blue-200 hover:bg-neutral-800"
          >
            <MessageSquare className="w-3.5 h-3.5" />
          </button>
          )}
        </div>
      )}
    </article>
  )
}
