"use client"

import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { CalendarPlus, Check, Copy, CornerDownRight, Download, FileText, MessageSquare, Paperclip, Pencil, Pin, PinOff, SmilePlus, Square, Trash2, Volume2, X } from "lucide-react"
import { copyTextToClipboard } from "../docs/clipboard"
import { speechLangForLocale } from "./Composer"
import { NAIA_TTS_CLAIM_EVENT, stripMarkdownForSpeech } from "./voice-session"
export { stripMarkdownForSpeech }
import { MessageBody } from "./MessageBody"
import {
  approvalCodeMatches,
  attachmentHref,
  authorLabel,
  computeReactionPickerPosition,
  messageAuthorLabel,
  docLinkKey,
  extractApprovalCodesFromBody,
  formatBytes,
  formatMessageTime,
  getMessengerStrings,
  hasApprovalCodeContext,
  parseApprovalForm,
  safeTaskId,
  taskHref,
  TEAM_REACTIONS,
  WORK_REACTIONS,
  type Channel,
  type MentionRole,
  type Message,
  type MessengerAvatar,
} from "./messenger"
import { useLocale, useT } from "../i18n/provider.tsx"
import { useTeamSlug, appendTeamQuery } from "../team/TeamSlugContext"

export interface MessageActions {
  onReact?: (m: Message, emoji: string) => void
  onReply?: (m: Message) => void
  onOpenThread?: (m: Message) => void
  onOpenDoc?: (key: string) => void
  onDecide?: (m: Message, decision: "approve" | "reject", code?: string) => Promise<void> | void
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
  channels?: readonly Channel[]
  roles?: readonly MentionRole[]
  onOpenDm?: (peerId: string) => void
  onOpenAvatarSettings?: () => void
  initialProfileOpen?: boolean
  initialEditing?: boolean
}

export interface InlineEditKeyEventLike {
  key: string
  shiftKey?: boolean
  keyCode?: number
  isComposing?: boolean
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

export function shouldSaveInlineEditKey(e: InlineEditKeyEventLike): boolean {
  if (e.key !== "Enter" || e.shiftKey) return false
  if (e.isComposing || e.nativeEvent?.isComposing) return false
  if (e.keyCode === 229 || e.nativeEvent?.keyCode === 229) return false
  return true
}

const INTERACTIVE_TAGS = new Set([
  "A",
  "BUTTON",
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "AUDIO",
  "VIDEO",
  "SUMMARY",
  "LABEL",
])

export function shouldToggleMessageActionsOnClick(opts: {
  closestInteractiveTag: string | null
  selectedText: string
  isEditing: boolean
  isDeleted: boolean
}): boolean {
  if (opts.isEditing || opts.isDeleted) return false
  if (opts.selectedText.trim().length > 0) return false
  if (opts.closestInteractiveTag && INTERACTIVE_TAGS.has(opts.closestInteractiveTag.toUpperCase())) {
    return false
  }
  return true
}

export function handleInlineEditKeyDown(
  e: InlineEditKeyEventLike & { preventDefault: () => void },
  handlers: { onSave: () => void; onCancel: () => void },
): "save" | "cancel" | "noop" {
  if (e.key === "Escape") {
    e.preventDefault()
    handlers.onCancel()
    return "cancel"
  }
  if (shouldSaveInlineEditKey(e)) {
    e.preventDefault()
    handlers.onSave()
    return "save"
  }
  return "noop"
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
  size?: "sm" | "md" | "lg" | "xl"
  testId?: string
}) {
  const teamSlug = useTeamSlug()
  const label = authorLabel(id).slice(0, 1)
  const sizeClass =
    size === "sm"
      ? "w-5 h-5 text-[0.6875rem]"
      : size === "lg"
        ? "w-12 h-12 text-lg"
        : size === "xl"
          ? "w-20 h-20 text-2xl"
          : "w-8 h-8 text-sm"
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
        <img src={appendTeamQuery(avatar.image_url, teamSlug)} alt="" className="w-full h-full object-cover" />
      ) : avatar?.emoji ? (
        <span
          className={
            size === "sm"
              ? "text-xs leading-none"
              : size === "lg"
                ? "text-2xl leading-none"
                : size === "xl"
                  ? "text-4xl leading-none"
                  : "text-base leading-none"
          }
        >
          {avatar.emoji}
        </span>
      ) : (
        label
      )}
    </div>
  )
}

function Avatar({ id, kind, avatar }: { id: string; kind: "human" | "agent"; avatar?: MessengerAvatar | null }) {
  return <ActorAvatar id={id} kind={kind} avatar={avatar} size="md" testId="msg-avatar" />
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export function ReactionBar({
  message,
  onReact,
  initialPickerOpen = false,
}: {
  message: Message
  onReact?: (m: Message, emoji: string) => void
  initialPickerOpen?: boolean
}) {
  const locale = useLocale()
  const t = useT()
  const S = getMessengerStrings(locale)
  const [picker, setPicker] = useState(initialPickerOpen)
  const [mounted, setMounted] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number; placement: "above" | "below" } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const shown = message.reactions.filter((r) => r.count > 0)

  useEffect(() => {
    setMounted(true)
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (!picker) {
      setPos(null)
      return
    }
    if (typeof window === "undefined") return
    const update = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const r = trigger.getBoundingClientRect()
      const el = pickerRef.current
      const pickerWidth = el?.offsetWidth || 256
      const pickerHeight = el?.offsetHeight || 280
      setPos(
        computeReactionPickerPosition({
          triggerRect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
          pickerWidth,
          pickerHeight,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        }),
      )
    }
    update()
    window.addEventListener("resize", update)
    document.addEventListener("scroll", update, true)
    return () => {
      window.removeEventListener("resize", update)
      document.removeEventListener("scroll", update, true)
    }
  }, [picker])

  useEffect(() => {
    if (!picker) return
    if (typeof window === "undefined" || typeof document === "undefined") return
    const onPointer = (e: Event) => {
      const target = e.target as Node | null
      if (!target) return
      if (pickerRef.current?.contains(target)) return
      if (triggerRef.current?.contains(target)) return
      setPicker(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPicker(false)
    }
    document.addEventListener("pointerdown", onPointer)
    document.addEventListener("mousedown", onPointer)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("pointerdown", onPointer)
      document.removeEventListener("mousedown", onPointer)
      document.removeEventListener("keydown", onKey)
    }
  }, [picker])

  const pickerInner = (
    <>
      <div>
        <div className="mb-1 px-1 text-[0.625rem] font-semibold uppercase tracking-wide text-neutral-400">
          {t("msg.reactionSectionWork")}
        </div>
        <div className="grid grid-cols-4 gap-1">
          {WORK_REACTIONS.map((opt) => {
            const label = locale === "en" ? opt.labelEn : opt.labelKo
            return (
              <button
                key={opt.emoji}
                type="button"
                role="menuitem"
                title={`${opt.emoji} ${label}`}
                aria-label={`${opt.emoji} ${label}`}
                onClick={(e) => {
                  e.stopPropagation()
                  setPicker(false)
                  onReact?.(message, opt.emoji)
                }}
                className="flex flex-col items-center justify-center rounded-md px-1 py-1 hover:bg-neutral-800 transition-colors"
              >
                <span className="text-base leading-none">{opt.emoji}</span>
                <span className="mt-0.5 max-w-full truncate text-[0.625rem] text-neutral-400">{label}</span>
              </button>
            )
          })}
        </div>
      </div>
      <div className="border-t border-neutral-800 pt-1.5">
        <div className="mb-1 px-1 text-[0.625rem] font-semibold uppercase tracking-wide text-neutral-400">
          {t("msg.reactionSectionTeam")}
        </div>
        <div className="flex gap-1">
          {TEAM_REACTIONS.map((opt) => {
            const label = locale === "en" ? opt.labelEn : opt.labelKo
            return (
              <button
                key={opt.emoji}
                type="button"
                role="menuitem"
                title={`${opt.emoji} ${label}`}
                aria-label={`${opt.emoji} ${label}`}
                onClick={(e) => {
                  e.stopPropagation()
                  setPicker(false)
                  onReact?.(message, opt.emoji)
                }}
                className="w-8 h-8 rounded-md text-base hover:bg-neutral-800 transition-colors"
              >
                {opt.emoji}
              </button>
            )
          })}
        </div>
      </div>
    </>
  )

  const usePortal = mounted && typeof document !== "undefined"
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="msg-reactions">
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
          ref={triggerRef}
          type="button"
          data-testid="msg-reaction-add"
          aria-label={S.pickReaction}
          aria-expanded={picker}
          onClick={(e) => {
            e.stopPropagation()
            setPicker((v) => !v)
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          className={`p-1 rounded-full text-neutral-500 hover:text-neutral-200 hover:bg-neutral-900 transition-colors ${
            shown.length ? "" : "opacity-0 group-hover:opacity-100 focus:opacity-100 max-sm:opacity-100"
          }`}
        >
          <SmilePlus className="w-3.5 h-3.5" />
        </button>
        {picker &&
          (usePortal ? (
            createPortal(
              <div
                ref={pickerRef}
                role="menu"
                data-testid="msg-reaction-picker"
                data-placement={pos?.placement ?? "above"}
                className="fixed z-50 w-64 max-w-[calc(100vw-16px)] rounded-lg border border-neutral-800 bg-neutral-950 p-2 shadow-xl space-y-2"
                style={pos ? { left: pos.left, top: pos.top } : { left: 8, top: 8, visibility: "hidden" as const }}
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {pickerInner}
              </div>,
              document.body,
            )
          ) : (
            <div
              ref={pickerRef}
              role="menu"
              data-testid="msg-reaction-picker"
              className="absolute z-20 left-0 bottom-full mb-1 w-64 max-w-[calc(100vw-16px)] rounded-lg border border-neutral-800 bg-neutral-950 p-2 shadow-xl space-y-2"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {pickerInner}
            </div>
          ))}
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
  // 승인은 한 번 눌러서 되지 않는다: 승인 코드를 직접 입력해야 '승인 확정'이 켜진다(모바일 오터치 방지).
  const [confirming, setConfirming] = useState(false)
  const [typed, setTyped] = useState("")
  const codeOk = approvalCodeMatches(approval, typed)
  const decide = async (d: "approve" | "reject", code?: string) => {
    if (!onDecide || busy) return
    if (d === "approve" && !(code !== undefined && approvalCodeMatches(approval, code))) return
    setBusy(true)
    setError(false)
    try {
      await onDecide(message, d, code)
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
                onClick={() => setConfirming(true)}
                className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium disabled:opacity-50 transition-colors"
              >
                {S.approve}
              </button>
              <button
                type="button"
                data-testid="approval-reject"
                disabled={busy}
                onClick={() => {
                  if (typeof window !== "undefined" && !window.confirm(S.rejectConfirm)) return
                  void decide("reject")
                }}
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
      {viewerKind === "human" && status === "pending" && confirming && (
        <div data-testid="approval-confirm" className="mt-3 flex flex-col gap-2">
          <label htmlFor={`approval-confirm-${message.id}`} className="text-xs text-neutral-400">
            {S.approvalConfirmPrompt}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id={`approval-confirm-${message.id}`}
              data-testid="approval-confirm-input"
              type="text"
              value={typed}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder={S.approvalConfirmPlaceholder}
              onChange={(e) => setTyped(e.target.value)}
              className="min-w-0 flex-1 px-2 py-1.5 rounded-md border border-neutral-700 bg-neutral-950 font-mono text-xs text-neutral-100"
            />
            <button
              type="button"
              data-testid="approval-confirm-submit"
              disabled={busy || !codeOk}
              onClick={() => void decide("approve", typed)}
              className="px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium disabled:opacity-50 transition-colors"
            >
              {S.approvalConfirm}
            </button>
            <button
              type="button"
              data-testid="approval-confirm-cancel"
              onClick={() => {
                setConfirming(false)
                setTyped("")
              }}
              className="px-3 py-1.5 rounded-md border border-neutral-700 bg-neutral-900 hover:bg-neutral-800 text-neutral-200 text-sm transition-colors"
            >
              {S.approvalConfirmCancel}
            </button>
          </div>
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

function areReactionsEqual(
  a: Message["reactions"] | undefined,
  b: Message["reactions"] | undefined,
): boolean {
  if (a === b) return true
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    const ra = listA[i]
    const rb = listB[i]
    if (ra.emoji !== rb.emoji || ra.count !== rb.count || Boolean(ra.mine) !== Boolean(rb.mine)) {
      return false
    }
  }
  return true
}

function areAttachmentsEqual(
  a: Message["attachments"] | undefined,
  b: Message["attachments"] | undefined,
): boolean {
  if (a === b) return true
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    if (listA[i].id !== listB[i].id) return false
  }
  return true
}

export function areMessageItemPropsEqual(prev: MessageItemProps, next: MessageItemProps): boolean {
  const pm = prev.message
  const nm = next.message
  if (pm !== nm) {
    if (
      pm.id !== nm.id ||
      pm.body !== nm.body ||
      pm.edited_at !== nm.edited_at ||
      pm.deleted_at !== nm.deleted_at ||
      pm.thread_title !== nm.thread_title ||
      pm.author_id !== nm.author_id ||
      pm.author_kind !== nm.author_kind ||
      pm.author_name !== nm.author_name ||
      pm.created_at !== nm.created_at ||
      pm.task_id !== nm.task_id ||
      pm.delivery_status !== nm.delivery_status ||
      pm.reply_to_id !== nm.reply_to_id ||
      pm.thread_root_id !== nm.thread_root_id ||
      pm.approval?.status !== nm.approval?.status ||
      pm.approval?.decided_by !== nm.approval?.decided_by ||
      pm.approval?.decided_at !== nm.approval?.decided_at ||
      !areReactionsEqual(pm.reactions, nm.reactions) ||
      !areAttachmentsEqual(pm.attachments, nm.attachments)
    ) {
      return false
    }
  }

  if (
    prev.highlighted !== next.highlighted ||
    prev.isChannelAdmin !== next.isChannelAdmin ||
    prev.canPin !== next.canPin ||
    prev.isPinned !== next.isPinned ||
    prev.viewerId !== next.viewerId ||
    prev.viewerKind !== next.viewerKind ||
    prev.compact !== next.compact ||
    prev.replyCount !== next.replyCount ||
    prev.replyParent?.id !== next.replyParent?.id ||
    prev.replyParent?.body !== next.replyParent?.body ||
    prev.replyParent?.deleted_at !== next.replyParent?.deleted_at ||
    prev.avatar?.updated_at !== next.avatar?.updated_at ||
    prev.avatar?.emoji !== next.avatar?.emoji ||
    prev.avatar?.image_url !== next.avatar?.image_url
  ) {
    return false
  }

  if (prev.now !== next.now) {
    if (formatMessageTime(pm.created_at, prev.now) !== formatMessageTime(nm.created_at, next.now)) {
      return false
    }
  }

  return true
}

// 승인 카드가 이미 보여 주는 코드(plan_code/step_code)는 카드 아래 코드 막대에서 뺀다(한 글에 코드 두 번 방지).
function isApprovalCardCode(approval: Message["approval"], code: string): boolean {
  if (!approval) return false
  const norm = (v: string) => v.replace(/\s+/g, "").toUpperCase()
  const c = norm(code)
  return c !== "" && (c === norm(approval.plan_code) || c === norm(approval.step_code))
}

function hasStructuredApprovalCode(approval: Message["approval"]): boolean {
  if (!approval) return false
  return Boolean(approval.plan_code?.trim() || approval.step_code?.trim())
}

function MessageItemImpl({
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
  channels,
  roles,
  onOpenDm,
  onOpenAvatarSettings,
  initialProfileOpen = false,
  initialEditing = false,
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
  const teamSlug = useTeamSlug()
  const S = getMessengerStrings(locale)
  const t = useT()
  const [profileOpen, setProfileOpen] = useState(initialProfileOpen)
  const [actionsOpen, setActionsOpen] = useState(false)
  const [editing, setEditing] = useState(initialEditing)
  const [editBody, setEditBody] = useState(message.body)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(initialDeleteError)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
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

  useEffect(() => {
    if (!confirmDeleteOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConfirmDeleteOpen(false)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [confirmDeleteOpen])

  const handleCopyApproval = async (key: string, text: string) => {
    const ok = await copyTextToClipboard(text).catch(() => false)
    if (!ok) return
    setCopiedKey(key)
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev))
    }, 2000)
  }

  const isDeleted = Boolean(message.deleted_at)
  const [speaking, setSpeaking] = useState(false)
  const speakingRef = useRef(false)
  const ttsText = !isDeleted ? stripMarkdownForSpeech(message.body) : ""
  const canTts = ttsText.length > 0

  useEffect(() => {
    const onTtsClaim = () => {
      if (speakingRef.current) {
        speakingRef.current = false
        setSpeaking(false)
      }
    }
    if (typeof window !== "undefined") {
      window.addEventListener(NAIA_TTS_CLAIM_EVENT, onTtsClaim)
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener(NAIA_TTS_CLAIM_EVENT, onTtsClaim)
      }
      if (speakingRef.current && typeof window !== "undefined" && "speechSynthesis" in window && window.speechSynthesis) {
        try {
          window.speechSynthesis.cancel()
        } catch {
          // ignore
        }
      }
      speakingRef.current = false
    }
  }, [])

  const handleToggleTts = () => {
    if (!canTts) return
    if (typeof window === "undefined" || !("speechSynthesis" in window) || !window.speechSynthesis) return
    const synth = window.speechSynthesis
    if (speakingRef.current) {
      try {
        synth.cancel()
      } catch {
        // ignore
      }
      speakingRef.current = false
      setSpeaking(false)
      return
    }
    if (typeof SpeechSynthesisUtterance === "undefined") return
    try {
      synth.cancel()
      const utterance = new SpeechSynthesisUtterance(ttsText)
      utterance.lang = speechLangForLocale(locale)
      utterance.onend = () => {
        speakingRef.current = false
        setSpeaking(false)
      }
      utterance.onerror = () => {
        speakingRef.current = false
        setSpeaking(false)
      }
      speakingRef.current = true
      setSpeaking(true)
      synth.speak(utterance)
    } catch {
      speakingRef.current = false
      setSpeaking(false)
    }
  }
  const approvalCodes =
    !isDeleted &&
    !editing &&
    message.author_kind !== "human" &&
    !hasStructuredApprovalCode(message.approval) &&
    hasApprovalCodeContext(message.body, {
      channelId: message.channel_id,
      hasApproval: Boolean(message.approval),
    })
      ? extractApprovalCodesFromBody(message.body).filter((code) => !isApprovalCardCode(message.approval, code))
      : []
  const deletePreviewText = (() => {
    const singleLine = message.body.replace(/\s+/g, " ").trim()
    return singleLine.length > 80 ? `${singleLine.slice(0, 80)}…` : singleLine
  })()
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

  const cancelEdit = () => {
    setEditing(false)
    setEditBody(message.body)
    setEditError(null)
  }

  const submitEdit = async (e?: React.FormEvent) => {
    e?.preventDefault()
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
  const handleMessageClick = (e: React.MouseEvent<HTMLElement>) => {
    const closestInteractiveTag =
      e.target instanceof Element
        ? (e.target.closest("a,button,input,textarea,select,audio,video,summary,label")?.tagName ?? null)
        : null
    const selectedText = typeof window !== "undefined" ? (window.getSelection()?.toString() ?? "") : ""
    if (shouldToggleMessageActionsOnClick({ closestInteractiveTag, selectedText, isEditing: editing, isDeleted })) {
      setActionsOpen((prev) => !prev)
    }
  }
  return (
    <article
      id={`msg-${message.id}`}
      data-testid="msg-item"
      data-message-id={message.id}
      onClick={handleMessageClick}
      className={`group relative flex gap-3 px-3 sm:px-4 py-2 rounded-md transition-colors hover:bg-neutral-900/50 ${
        highlighted ? "bg-amber-950/30 ring-1 ring-amber-800/60" : ""
      }`}
    >
      <div className="relative shrink-0">
        <button
          type="button"
          data-testid="msg-avatar-btn"
          aria-label={messageAuthorLabel(message)}
          aria-expanded={profileOpen}
          onClick={() => setProfileOpen((v) => !v)}
          className="rounded-full focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          <Avatar id={message.author_id} kind={message.author_kind} avatar={avatar} />
        </button>
        {profileOpen && (() => {
          const roleInfo = message.author_kind === "agent" ? roles?.find((r) => r.id === message.author_id) : undefined
          const managedChannels = (channels ?? []).filter((ch) => ch.kind !== "dm" && ch.owner_agent_id === message.author_id)
          return (
            <div
              role="dialog"
              data-testid="actor-profile-popover"
              className="absolute left-0 top-10 z-30 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-neutral-700 bg-neutral-950 p-4 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3.5 min-w-0">
                  <ActorAvatar id={message.author_id} kind={message.author_kind} avatar={avatar} size="xl" />
                  <div className="min-w-0">
                    <div className="truncate text-base font-bold text-neutral-100">{messageAuthorLabel(message)}</div>
                    <div className="truncate text-sm text-neutral-400">@{message.author_id}</div>
                    <span className={`mt-1.5 inline-flex items-center rounded px-2 py-0.5 text-xs font-medium ${
                      message.author_kind === "agent"
                        ? "bg-sky-950/80 border border-sky-800/70 text-sky-300"
                        : "bg-neutral-800 border border-neutral-700 text-neutral-200"
                    }`}>
                      {message.author_kind === "agent" ? t("msg.profileAgentBadge") : t("msg.profileHumanBadge")}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={S.closePanel}
                  onClick={() => setProfileOpen(false)}
                  className="p-1 rounded text-neutral-500 hover:text-white"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {roleInfo?.label && (
                <div className="mt-2 text-xs text-neutral-400">
                  {roleInfo.label}
                </div>
              )}
              {managedChannels.length > 0 && (
                <div className="mt-2 border-t border-neutral-800 pt-2">
                  <div className="text-[0.6875rem] font-medium text-neutral-400">{t("msg.profileManagedChannels")}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {managedChannels.map((ch) => (
                      <span key={ch.id} className="rounded bg-neutral-900 border border-neutral-800 px-1.5 py-0.5 text-[0.6875rem] text-neutral-300">
                        #{ch.name}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              <div className="mt-3 flex items-center gap-1.5 border-t border-neutral-800 pt-2">
                <button
                  type="button"
                  data-testid="profile-dm-btn"
                  onClick={() => {
                    setProfileOpen(false)
                    onOpenDm?.(message.author_id)
                  }}
                  className="flex-1 rounded-md bg-blue-600 px-2 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                >
                  {t("msg.profileDirectMessage")}
                </button>
                <button
                  type="button"
                  data-testid="profile-avatar-btn"
                  onClick={() => {
                    setProfileOpen(false)
                    onOpenAvatarSettings?.()
                  }}
                  className="rounded-md border border-neutral-700 px-2 py-1.5 text-xs text-neutral-200 hover:bg-neutral-800"
                >
                  {t("msg.profileEditIcon")}
                </button>
              </div>
            </div>
          )
        })()}
      </div>
      <div className="min-w-0 flex-1">
        {!compact && message.reply_to_id && message.reply_to_id !== message.thread_root_id && replyParent && (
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
            <span className="px-1.5 rounded bg-sky-950/70 border border-sky-800/70 text-[0.625rem] leading-4 text-sky-300">{S.agent}</span>
          )}
          <time dateTime={message.created_at} className="text-xs text-neutral-500">
            {formatMessageTime(message.created_at, now, locale)}
          </time>
          {isEdited && (
            <span data-testid="msg-edited-badge" className="text-[0.6875rem] text-neutral-500">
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
                className="px-1.5 rounded bg-indigo-950/70 border border-indigo-800/70 text-[0.625rem] leading-4 text-indigo-300 hover:text-indigo-100 hover:border-indigo-600 transition-colors"
              >
                {tid}
              </a>
            ) : null
          })()}
          {message.delivery_status === "queued" && (
            <span
              data-testid="msg-queued-badge"
              className="px-1.5 rounded bg-amber-950/70 border border-amber-800/70 text-[0.625rem] leading-4 text-amber-300"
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
              onKeyDown={(e) => {
                handleInlineEditKeyDown(e, {
                  onSave: () => {
                    void submitEdit()
                  },
                  onCancel: cancelEdit,
                })
              }}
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
                onClick={cancelEdit}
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
        {approvalCodes.length > 0 && (
          <div
            data-testid="msg-approval-code-bar"
            className="mt-1.5 flex flex-wrap items-center gap-1.5"
          >
            {approvalCodes.map((code) => {
              const codeKey = `code:${code}`
              const isCopied = copiedKey === codeKey
              return (
                <button
                  key={code}
                  type="button"
                  data-testid="msg-copy-code-btn"
                  title={`${t("msg.copyApprovalCode")}: ${code}`}
                  onClick={() => {
                    void handleCopyApproval(codeKey, code)
                  }}
                  className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 py-1 rounded-md border border-neutral-700 bg-neutral-900/90 text-xs font-mono text-neutral-200 hover:bg-neutral-800 hover:border-neutral-600 transition-colors"
                >
                  {isCopied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span className="font-sans text-emerald-300">{t("msg.copiedShort")} ✓</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                      <span>{code}</span>
                    </>
                  )}
                </button>
              )
            })}
          </div>
        )}
        {!isDeleted && message.attachments.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-2">
            {message.attachments.map((a) =>
              a.mime?.startsWith("image/") ? (
                <button
                  key={a.id}
                  type="button"
                  data-testid="msg-image-preview-btn"
                  onClick={() => setLightboxImage({ url: attachmentHref(a, teamSlug), name: a.name })}
                  className="block rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-zoom-in"
                >
                  <img src={attachmentHref(a, teamSlug)} alt={a.name} className="max-h-48 max-w-full rounded-md border border-neutral-800" />
                </button>
              ) : a.mime?.startsWith("audio/") ? (
                <div key={a.id} className="flex flex-col gap-1 w-full max-w-xs">
                  <audio
                    controls
                    preload="metadata"
                    src={attachmentHref(a, teamSlug)}
                    data-testid="msg-audio-player"
                    className="w-full max-w-xs h-9"
                  />
                  <a
                    href={attachmentHref(a, teamSlug)}
                    download={a.name}
                    data-testid="msg-attachment"
                    className="inline-flex items-center gap-1 text-[0.6875rem] text-neutral-400 hover:text-neutral-200 truncate"
                  >
                    <Download className="w-3 h-3 shrink-0" />
                    <span className="truncate">{a.name}</span>
                    {a.size ? <span className="text-neutral-500 shrink-0">{formatBytes(a.size)}</span> : null}
                  </a>
                </div>
              ) : (
                <a
                  key={a.id}
                  href={attachmentHref(a, teamSlug)}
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
        <div data-testid="msg-footer" className="mt-1 flex flex-wrap items-center gap-1.5 sm:gap-2">
          {(onReply || onOpenThread || addToSchedule || canTts || canEdit || canDelete || allowPin) && (
            <div
              data-testid="msg-actions"
              data-open={actionsOpen ? "true" : undefined}
              className={`flex-wrap items-center gap-1.5 sm:gap-1 ${
                actionsOpen
                  ? "flex opacity-100"
                  : "hidden sm:flex sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 max-sm:opacity-100"
              }`}
            >
            {onReply && (
              <button
                type="button"
                data-testid="msg-reply"
                title={S.reply}
                aria-label={S.reply}
                onClick={() => {
                  setActionsOpen(false)
                  onReply(message)
                }}
                className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md text-neutral-300 sm:text-neutral-500 hover:text-neutral-200 bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800"
              >
                <CornerDownRight className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                <span className="sm:hidden">{S.reply}</span>
              </button>
            )}
            {onOpenThread && (
              <button
                type="button"
                data-testid="msg-thread"
                title={S.thread}
                aria-label={S.thread}
                onClick={() => {
                  setActionsOpen(false)
                  onOpenThread(message)
                }}
                className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md text-neutral-300 sm:text-neutral-500 hover:text-blue-200 bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800"
              >
                <MessageSquare className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                <span className="sm:hidden">{S.thread}</span>
              </button>
            )}
            {addToSchedule && (
              <button
                type="button"
                data-testid="msg-add-schedule"
                title={S.addToSchedule}
                aria-label={S.addToSchedule}
                onClick={() => {
                  setActionsOpen(false)
                  addToSchedule(message)
                }}
                className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md text-neutral-300 sm:text-neutral-500 hover:text-emerald-200 bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800"
              >
                <CalendarPlus className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </button>
            )}
            {canTts && (
              <button
                type="button"
                data-testid="msg-tts-btn"
                title={speaking ? (locale === "en" ? "Stop" : "중지") : locale === "en" ? "Read aloud" : "읽어주기"}
                aria-label={speaking ? (locale === "en" ? "Stop" : "중지") : locale === "en" ? "Read aloud" : "읽어주기"}
                onClick={() => {
                  setActionsOpen(false)
                  handleToggleTts()
                }}
                className={`inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800 ${
                  speaking ? "text-blue-300 hover:text-blue-200" : "text-neutral-300 sm:text-neutral-500 hover:text-blue-200"
                }`}
              >
                {speaking ? <Square className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> : <Volume2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" />}
              </button>
            )}
            {allowPin && (
              <button
                type="button"
                data-testid={isPinned ? "msg-unpin" : "msg-pin"}
                title={isPinned ? t("msg.unpin") : t("msg.pin")}
                aria-label={isPinned ? t("msg.unpin") : t("msg.pin")}
                disabled={pinBusy}
                onClick={() => {
                  setActionsOpen(false)
                  void handlePin()
                }}
                className={`inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800 disabled:opacity-50 ${isPinned ? "text-amber-300 hover:text-amber-200" : "text-neutral-300 sm:text-neutral-500 hover:text-amber-200"}`}
              >
                {isPinned ? <PinOff className="w-4 h-4 sm:w-3.5 sm:h-3.5" /> : <Pin className="w-4 h-4 sm:w-3.5 sm:h-3.5" />}
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                data-testid="msg-edit"
                title={t("msg.edit")}
                aria-label={t("msg.edit")}
                onClick={() => {
                  setActionsOpen(false)
                  setEditBody(message.body)
                  setEditError(null)
                  setEditing(true)
                }}
                className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md text-neutral-300 sm:text-neutral-500 hover:text-blue-200 bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800"
              >
                <Pencil className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </button>
            )}
            {canDelete && (
              <button
                type="button"
                data-testid="msg-delete"
                title={t("msg.delete")}
                aria-label={t("msg.delete")}
                disabled={deleteBusy}
                onClick={() => {
                  setActionsOpen(false)
                  setConfirmDeleteOpen(true)
                }}
                className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm sm:min-h-0 sm:px-2 sm:py-1 sm:text-xs rounded-md text-neutral-300 sm:text-neutral-500 hover:text-red-300 bg-neutral-900/80 sm:bg-transparent hover:bg-neutral-800 disabled:opacity-50"
              >
                <Trash2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </button>
            )}
          </div>
          )}
          <ReactionBar
            message={message}
            onReact={
              onReact
                ? (m, emoji) => {
                    setActionsOpen(false)
                    onReact(m, emoji)
                  }
                : undefined
            }
          />
          {!compact && replyCount > 0 && (
            <button
              type="button"
              data-testid="msg-thread-open"
              onClick={() => onOpenThread?.(message)}
              className="inline-flex items-center gap-1 text-xs text-blue-300 hover:text-blue-200"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              {S.replies(replyCount)}
            </button>
          )}
        </div>
        {confirmDeleteOpen && (
          <div
            data-testid="msg-delete-confirm-modal"
            role="dialog"
            aria-modal="true"
            onClick={() => setConfirmDeleteOpen(false)}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm rounded-lg border border-neutral-700 bg-neutral-900 p-4 shadow-xl space-y-3"
            >
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-neutral-100">{t("msg.deleteConfirmTitle")}</h3>
                <p className="text-xs text-neutral-400">{t("msg.deleteConfirmDesc")}</p>
              </div>
              {deletePreviewText && (
                <p className="rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-300 truncate">
                  {deletePreviewText}
                </p>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  data-testid="msg-delete-cancel-btn"
                  onClick={() => setConfirmDeleteOpen(false)}
                  className="min-h-[40px] rounded-md border border-neutral-700 px-3.5 py-2 text-xs font-medium text-neutral-200 hover:bg-neutral-800"
                >
                  {S.cancel}
                </button>
                <button
                  type="button"
                  data-testid="msg-delete-confirm-btn"
                  disabled={deleteBusy}
                  onClick={() => {
                    setConfirmDeleteOpen(false)
                    void handleDelete()
                  }}
                  className="min-h-[40px] rounded-md bg-red-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {t("msg.delete")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </article>
  )
}

export const MessageItem = React.memo(MessageItemImpl, areMessageItemPropsEqual)
