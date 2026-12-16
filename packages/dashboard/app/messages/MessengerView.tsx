"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { TeamSlugContext, appendTeamQuery, isSameOriginPortalUrl } from "../team/TeamSlugContext"
import { LocaleSwitcher } from "../components/Nav"
import { DEV_NAV_LINKS, settingsMenuNavLinks } from "../components/nav-tabs"
import {
  DEFAULT_FONT_SIZE_STEP,
  DEFAULT_THEME_PREFERENCE,
  applyDocumentPreferences,
  detectSystemPrefersDark,
  fontSizeSteps,
  readFontSizeStep,
  readThemePreference,
  resolveTheme,
  stepFontSize,
  themeOptions,
  writeFontSizeStep,
  writeThemePreference,
  type FontSizeStep,
  type ThemePreference,
} from "../theme-prefs"
import { AlertTriangle, ArrowDown, AtSign, Bell, BellOff, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Download, Hash, Lock, MessageSquarePlus, MoreHorizontal, PanelRight, Pin, Plus, Search, Settings, ShieldCheck, Smile, Upload, User, Users, X } from "lucide-react"
import {
  MESSENGER_NOTIFICATION_TAG,
  NOTIFY_OPT_IN_STORAGE_KEY,
  shouldNotifyIncomingMessage,
  showBrowserNotification,
  subscribeMessengerPush,
  syncAppUnreadBadge,
  type BeforeInstallPromptEventLike,
  type NotificationStatus,
} from "./pwa-push"
import { PanelResizer } from "../docs/PanelResizer"
import { Composer, createComposerDraft, setDraftFiles, setDraftText, speechLangForLocale, type ComposerDraft } from "./Composer"
import { HandsFreeVoiceOverlay } from "./HandsFreeVoiceOverlay"
import {
  HANDS_FREE_MIC_HANDOFF_MS,
  NAIA_TTS_CLAIM_EVENT,
  unlockSpeechSynthesisFromUserGesture,
  type SpeechSynthesisLike,
} from "./voice-session"
import { DocPreview } from "./DocPreview"
import { WorkspaceDrawer, notifyWorkspaceDecisionsChanged, type WorkspaceTab } from "./WorkspaceDrawer"
import { DecisionsDrawer } from "../decisions/DecisionsDrawer.tsx"
import { fetchDecisions } from "../decisions/decisions-client.ts"
import { ActorAvatar, MessageItem, areMessageItemPropsEqual } from "./MessageItem"
export { areMessageItemPropsEqual }
import { AvatarSettingsPanel } from "./AvatarSettingsPanel"
import { ScheduleAddPanel } from "./ScheduleAddPanel"
import {
  MESSENGER_API,
  addChannelMember,
  addGroupMember,
  alertTextFor,
  appendQuoteToDraft,
  applyStreamEvent,
  avatarKey,
  channelLabel,
  checkAttachment,
  collectUnreadMentionLatestByChannel,
  collectUnreadSidebarTargets,
  unreadTargetSelector,
  computeMentionsClearedCursor,
  stepUnreadIndex,
  createChannel,
  createChannelThread,
  createGroup,
  createReplySelectHandler,
  decideApproval,
  deleteChannel,
  deleteChannelThread,
  deleteGroup,
  deleteMessage,
  createCoalescedRefetch,
  dismissAlert,
  dismissAllAlerts,
  editMessage,
  fetchChannelMembers,
  fetchChannelPins,
  fetchGroups,
  fetchMentions,
  fetchThreadMessages,
  filterClearedMentions,
  formatDocQuoteForChat,
  getMentionRoles,
  getMessengerStrings,
  loadAlerts,
  loadAvatars,
  loadChannels,
  loadCollapsedThreadChannels,
  fetchMessengerRoles,
  loadRoles,
  extractDmPeerId,
  partitionSidebarDms,
  PINNED_ASSISTANT_DM_STORAGE_KEY,
  loadThreads,
  resolveMobileBackAction,
  pinMessage,
  readMentionsClearedAfter,
  removeChannelMember,
  removeGroupMember,
  writeMentionsClearedAfter,
  resetAgentAvatar,
  resetSelfAvatar,
  setAgentAvatarEmoji,
  setMentionRoles,
  setSelfAvatarEmoji,
  loadMessages,
  loadMessagesThrough,
  markRead,
  markThreadRead,
  messagesHref,
  messengerUrl,
  openDm,
  optimisticReaction,
  postMessage,
  extractDroppedFiles,
  hasDraggedFiles,
  resolveDropDraftTarget,
  readLastChannelId,
  reconnectDelay,
  resolveInitialChannelId,
  reorderChannelList,
  reorderChannels,
  resolveRestoredChannelId,
  saveCollapsedThreadChannels,
  saveLastChannelId,
  scrollContainerToBottom,
  searchMessages,
  shouldAutoScrollToBottom,
  shouldIgnoreScrollEvent,
  streamPath,
  splitThreads,
  threadRootOf,
  toggleReaction,
  unpinMessage,
  updateChannel,
  updateChannelThread,
  uploadAgentAvatar,
  uploadAttachment,
  uploadSelfAvatar,
  upsertMessage,
  type AvatarMap,
  type Channel,
  type ChannelMember,
  type ChannelMemberRole,
  type ChannelThread,
  type ChannelVisibility,
  type MentionCandidate,
  type MentionItem,
  type MentionRole,
  type Message,
  type MessengerAlert,
  type MessengerAvatar,
  type MessengerGroup,
  type MessengerState,
  type PinnedMessageItem,
  type SearchResultItem,
  type StreamEventType,
} from "./messenger"
import { useLocale, useT } from "../i18n/provider.tsx"

const STREAM_EVENTS: StreamEventType[] = ["message", "message_updated", "message_deleted", "pin_updated", "attachment", "reaction", "read", "approval", "alert", "alert_dismissed", "channel", "channel_member", "channel_deleted", "channels_reordered", "avatar_updated", "group_updated", "thread_created", "thread_updated", "thread_deleted"]
const PAGE_SIZE = 50
const SIDE_WIDTH_KEY = "naia-messenger-side-width"

export function clampSidePaneWidth(px: number, availableWidth: number): number {
  const minWidth = 320
  const maxWidth = Math.max(720, Math.floor(availableWidth * 0.85))
  if (!Number.isFinite(px)) return 440
  return Math.min(maxWidth, Math.max(minWidth, Math.round(px)))
}

export type SidePanel =
  | { kind: "thread"; rootId: string }
  | { kind: "doc"; key: string }
  | { kind: "schedule"; message: Message }
  | { kind: "channel-settings" }
  | { kind: "workspace"; tab: WorkspaceTab }
  | null

export interface MessengerViewProps {
  initialChannelId?: string | null
  initialMessageId?: string | null
  viewerId?: string | null
  // 시험용: 주면 처음 불러오기를 건너뛴다.
  initialState?: MessengerState
  initialPanel?: SidePanel
  initialThreads?: ChannelThread[]
  initialChannelMembers?: ChannelMember[]
  initialShowCreateChannel?: boolean
  initialShowCreateDm?: boolean
  initialSearchResults?: SearchResultItem[]
  initialMentions?: MentionItem[]
  initialShowMentions?: boolean
  initialPins?: PinnedMessageItem[]
  initialGroups?: MessengerGroup[]
  initialAtBottom?: boolean
  initialInstallPrompt?: BeforeInstallPromptEventLike | null
  initialPendingDecisionsCount?: number
  initialDecisionsPopupOpen?: boolean
  initialExitConfirmOpen?: boolean
  initialPushPromptOpen?: boolean
  fetchFn?: typeof fetch
  disableStream?: boolean
  embedded?: boolean
  teamSlug?: string | null
  now?: Date
}

type StreamStatus = "live" | "reconnecting"

// SSE 를 붙이고, 끊기면 브라우저가 Last-Event-ID 로 다시 붙는다. 완전히 닫히면 직접 다시 연다.
function useMessengerStream(
  enabled: boolean,
  onEvent: (type: StreamEventType, data: unknown) => void,
  onReconnected: () => void,
  teamSlug?: string | null,
): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>("reconnecting")
  const handlers = useRef({ onEvent, onReconnected })
  handlers.current = { onEvent, onReconnected }
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return
    let es: EventSource | null = null
    let attempt = 0
    let lost = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    let lastEventId: string | null = null
    const connect = () => {
      if (stopped) return
      es = new EventSource(appendTeamQuery(messengerUrl(streamPath(lastEventId)), teamSlug))
      es.onopen = () => {
        setStatus("live")
        attempt = 0
        // 커서 없는 첫 연결은 과거를 다시 받지 않으므로, 첫 읽기와 연결 사이에 온 글을 한 번 채운다.
        if (lost || lastEventId === null) handlers.current.onReconnected()
        lost = false
      }
      for (const type of STREAM_EVENTS) {
        es.addEventListener(type, (ev) => {
          if ((ev as MessageEvent).lastEventId) lastEventId = (ev as MessageEvent).lastEventId
          try {
            handlers.current.onEvent(type, JSON.parse((ev as MessageEvent).data))
          } catch {
            // 모양이 틀린 이벤트는 버린다.
          }
        })
      }
      es.onerror = () => {
        setStatus("reconnecting")
        lost = true
        if (es && es.readyState === EventSource.CLOSED) {
          es.close()
          timer = setTimeout(connect, reconnectDelay(attempt++))
        }
      }
    }
    connect()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      es?.close()
    }
  }, [enabled, teamSlug])
  return enabled ? status : "live"
}

function useIsWide(): boolean {
  const [wide, setWide] = useState(true)
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)")
    const update = () => setWide(mq.matches)
    update()
    mq.addEventListener("change", update)
    return () => mq.removeEventListener("change", update)
  }, [])
  return wide
}

function writeUrl(href: string) {
  if (typeof window === "undefined") return
  if (window.location.pathname !== href) window.history.replaceState(window.history.state, "", href)
}

export function AlertBanner({
  alerts,
  channels,
  onOpen,
  onDismiss,
  onDismissAll,
}: {
  alerts: MessengerAlert[]
  channels: Channel[]
  onOpen: (a: MessengerAlert) => void
  onDismiss: (a: MessengerAlert) => void
  onDismissAll?: () => void
}) {
  const locale = useLocale()
  const S = getMessengerStrings(locale)
  const t = useT()
  if (alerts.length === 0) return null
  const shown = alerts.slice(0, 3)
  return (
    <div role="alert" data-testid="messenger-alert" className="border-b border-rose-900 bg-rose-800 text-white">
      {shown.map((a) => (
        <div key={`${a.message_id}-${a.target_id ?? ""}`} className="flex items-center gap-2 px-3 sm:px-4 py-1.5 text-sm">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="font-semibold shrink-0 max-sm:hidden">{S.alertTitle}</span>
          <span className="min-w-0 flex-1 truncate">{alertTextFor(a, channels, locale)}</span>
          {a.channel_id && (
            <button
              type="button"
              data-testid="messenger-alert-open"
              onClick={() => onOpen(a)}
              className="shrink-0 px-2 py-0.5 rounded-md border border-white/60 bg-white/15 hover:bg-white/30 text-xs font-medium"
            >
              {S.alertOpen}
            </button>
          )}
          <button type="button" aria-label={S.dismissAlert} onClick={() => onDismiss(a)} className="shrink-0 p-0.5 rounded hover:bg-white/20">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
      <div className="flex items-center justify-between gap-2 px-3 sm:px-4 pb-1.5 text-xs text-rose-100">
        <span>{alerts.length > shown.length ? S.moreAlerts(alerts.length - shown.length) : ""}</span>
        {onDismissAll && (
          <button
            type="button"
            data-testid="alert-dismiss-all"
            onClick={onDismissAll}
            className="shrink-0 px-2 py-0.5 rounded-md border border-white/50 bg-white/10 hover:bg-white/25 text-xs font-medium text-white whitespace-nowrap"
          >
            {t("msg.dismissAllAlerts")}
          </button>
        )}
      </div>
    </div>
  )
}

export function ChannelList({
  channels,
  activeId,
  onSelect,
  avatars,
  threads,
  roles,
  activeThreadId,
  threadUnreadByRoot,
  onSelectThread,
  onReorder,
  assistantRoleId,
  pinnedAssistantId,
  viewerId,
  onStartDm,
  onTogglePinAssistantDm,
  highlightedUnreadKey,
}: {
  channels: Channel[]
  activeId: string | null
  onSelect: (c: Channel) => void
  avatars?: AvatarMap
  threads?: ChannelThread[]
  roles?: readonly MentionRole[]
  activeThreadId?: string | null
  threadUnreadByRoot?: Record<string, number>
  onSelectThread?: (t: ChannelThread) => void
  onReorder?: (nextChannels: Channel[], order: string[]) => void
  assistantRoleId?: string | null
  pinnedAssistantId?: string | null
  viewerId?: string | null
  onStartDm?: (peerId: string) => void
  onTogglePinAssistantDm?: (channelId: string) => void
  highlightedUnreadKey?: string | null
}) {
  const S = getMessengerStrings(useLocale())
  const t = useT()
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({})
  const [collapsedThreadChannels, setCollapsedThreadChannels] = useState<Record<string, boolean>>(() =>
    loadCollapsedThreadChannels(),
  )
  const toggleChannelThreads = (channelId: string) => {
    setCollapsedThreadChannels((prev) => {
      const next = { ...prev, [channelId]: !prev[channelId] }
      saveCollapsedThreadChannels(next)
      return next
    })
  }
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const regularChannels = channels.filter((c) => c.kind !== "dm")
  const dmChannels = channels.filter((c) => c.kind === "dm")
  const defaultAssistantId =
    (assistantRoleId ?? "").trim() ||
    (roles?.find((r) => r.id.trim().toLowerCase() === "alpha")?.id ?? "")
  const effectivePinnedId = (pinnedAssistantId ?? "").trim() || defaultAssistantId || null
  const { pinnedDm, otherDms } = partitionSidebarDms(dmChannels, effectivePinnedId, viewerId, roles)
  const assistantRoleLabel =
    defaultAssistantId && roles?.length
      ? (roles.find((r) => r.id === defaultAssistantId)?.label ?? defaultAssistantId)
      : defaultAssistantId
  const uncategorizedChannels = regularChannels.filter((c) => !c.category || !c.category.trim())
  const categoryMap = new Map<string, Channel[]>()
  for (const c of regularChannels) {
    const cat = c.category?.trim()
    if (!cat) continue
    const list = categoryMap.get(cat) ?? []
    list.push(c)
    categoryMap.set(cat, list)
  }
  const namedCategories = Array.from(categoryMap.entries())

  const renderChannelItem = (c: Channel) => {
    const active = c.id === activeId
    const isChannelHighlighted = highlightedUnreadKey === `channel:${c.id}`
    const isNonDm = c.kind !== "dm"
    const Icon = c.kind === "dm" ? User : c.visibility === "private" ? Lock : Hash
    const isDropTarget = isNonDm && dragOverId === c.id && draggedId !== null && draggedId !== c.id
    const chThreads = isNonDm ? (threads ?? []).filter((th) => th.channel_id === c.id) : []
    const threadsCollapsed = Boolean(collapsedThreadChannels[c.id])
    return (
      <li key={c.id}>
        <div className="mx-1.5 flex items-center gap-0.5">
          <a
            href={messagesHref(c.id)}
            data-testid="channel-item"
            data-channel-id={c.id}
            data-unread-highlighted={isChannelHighlighted ? "true" : undefined}
            draggable={isNonDm}
            aria-current={active ? "page" : undefined}
            onDragStart={isNonDm ? (e) => {
              setDraggedId(c.id)
              try {
                e.dataTransfer.effectAllowed = "move"
                e.dataTransfer.setData("text/plain", c.id)
              } catch {}
            } : undefined}
            onDragOver={isNonDm ? (e) => {
              e.preventDefault()
              if (dragOverId !== c.id) setDragOverId(c.id)
            } : undefined}
            onDragLeave={isNonDm ? () => {
              if (dragOverId === c.id) setDragOverId(null)
            } : undefined}
            onDrop={isNonDm ? (e) => {
              e.preventDefault()
              let srcId = draggedId
              if (!srcId) {
                try { srcId = e.dataTransfer.getData("text/plain") || null } catch {}
              }
              setDraggedId(null)
              setDragOverId(null)
              if (!srcId || srcId === c.id) return
              const nextChannels = reorderChannelList(channels, srcId, c.id)
              if (nextChannels === channels) return
              const nextOrder = nextChannels.filter((ch) => ch.kind !== "dm").map((ch) => ch.id)
              onReorder?.(nextChannels, nextOrder)
            } : undefined}
            onDragEnd={isNonDm ? () => {
              setDraggedId(null)
              setDragOverId(null)
            } : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey) return
              e.preventDefault()
              onSelect(c)
            }}
            className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-[0.9375rem] sm:text-sm transition-colors ${
              isDropTarget ? "border-t-2 border-blue-500" : ""
            } ${
              isChannelHighlighted
                ? "ring-2 ring-blue-400 bg-blue-950/80 text-white"
                : active
                  ? "dashboard-selected bg-neutral-800 text-white"
                  : c.unread > 0
                    ? "text-neutral-100 font-semibold hover:bg-neutral-900"
                    : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
            }`}
          >
            {c.kind === "dm" && avatars ? (() => {
              const peerId = extractDmPeerId(c, viewerId, roles)
              const peerAvatar = avatars[avatarKey("agent", peerId)] ?? avatars[avatarKey("human", peerId)] ?? null
              const peerKind: "agent" | "human" =
                avatars[avatarKey("agent", peerId)] ||
                roles?.some((r) => r.id.trim().toLowerCase() === peerId.toLowerCase())
                  ? "agent"
                  : "human"
              return (
                <ActorAvatar
                  id={peerId}
                  kind={peerKind}
                  avatar={peerAvatar}
                  size="sm"
                />
              )
            })() : (
              <Icon className="w-3.5 h-3.5 shrink-0 text-neutral-500" />
            )}
            <span className="min-w-0 flex-1 truncate">{c.kind === "dm" ? channelLabel(c) : c.name}</span>
            {(c.unread_mentions_count ?? 0) > 0 && !active && (
              <span data-testid="channel-unread-mentions" className="min-w-5 px-1.5 rounded-full bg-rose-600 text-white text-[0.6875rem] leading-5 text-center font-semibold">
                @{c.unread_mentions_count! > 99 ? "99+" : c.unread_mentions_count}
              </span>
            )}
            {c.unread > 0 && !active && (
              <span data-testid="channel-unread" className="min-w-5 px-1.5 rounded-full bg-blue-600 text-white text-[0.6875rem] leading-5 text-center font-semibold">
                {c.unread > 99 ? "99+" : c.unread}
              </span>
            )}
          </a>
          {chThreads.length > 0 && (
            <button
              type="button"
              data-testid={`channel-threads-toggle-${c.id}`}
              aria-expanded={!threadsCollapsed}
              aria-label={threadsCollapsed ? t("msg.expandChannelThreads") : t("msg.collapseChannelThreads")}
              title={threadsCollapsed ? t("msg.expandChannelThreads") : t("msg.collapseChannelThreads")}
              onClick={() => toggleChannelThreads(c.id)}
              className="shrink-0 rounded p-1 text-neutral-500 hover:bg-neutral-900 hover:text-neutral-200"
            >
              {threadsCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>
        {chThreads.length > 0 && !threadsCollapsed && (
            <ul className="ml-5 mt-0.5 space-y-0.5 border-l border-neutral-800 pl-2 pr-1.5">
              {chThreads.map((th) => {
                const threadActive = activeThreadId === th.id
                const threadUnread = threadUnreadByRoot?.[th.id] ?? 0
                const isThreadHighlighted = highlightedUnreadKey === `thread:${th.id}`
                return (
                  <li key={th.id}>
                    <button
                      type="button"
                      data-testid={`sidebar-thread-item-${th.id}`}
                      data-unread-highlighted={isThreadHighlighted ? "true" : undefined}
                      onClick={() => onSelectThread?.(th)}
                      className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[0.9375rem] sm:text-sm transition-colors ${
                        isThreadHighlighted
                          ? "ring-2 ring-blue-400 bg-blue-950/80 text-white"
                          : threadActive
                            ? "bg-neutral-800 text-white font-medium"
                            : threadUnread > 0
                              ? "text-neutral-100 font-semibold hover:bg-neutral-900"
                              : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-200"
                      }`}
                    >
                      <span className="shrink-0 text-neutral-500" aria-hidden="true">↳</span>
                      <span className="min-w-0 flex-1 truncate">{th.title || th.body}</span>
                      {threadUnread > 0 && !threadActive && (
                        <span
                          data-testid={`thread-unread-badge-${th.id}`}
                          className="min-w-5 px-1.5 rounded-full bg-blue-600 text-white text-[0.6875rem] leading-5 text-center font-semibold shrink-0"
                        >
                          {threadUnread > 99 ? "99+" : threadUnread}
                        </span>
                      )}
                      {th.reply_count > 0 && (
                        <span className="shrink-0 rounded-full bg-neutral-800 px-1.5 text-[0.625rem] text-neutral-400">
                          {th.reply_count}
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
        )}
      </li>
    )
  }

  return (
    <nav aria-label={S.channelList} data-testid="channel-list" className="py-2">
      {(pinnedDm || defaultAssistantId) && (
        <div data-testid="assistant-dm-section" className="mb-3 border-b border-neutral-800/80 pb-2">
          <div className="px-3 pb-1 text-xs font-semibold text-blue-400">{t("msg.assistantAi")}</div>
          {pinnedDm ? (
            <ul>{renderChannelItem(pinnedDm)}</ul>
          ) : defaultAssistantId ? (
            <div className="mx-1.5">
              <button
                type="button"
                data-testid="assistant-dm-quick-open"
                onClick={() => onStartDm?.(defaultAssistantId)}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[0.9375rem] sm:text-sm text-neutral-300 hover:bg-neutral-800/70 hover:text-white transition-colors"
              >
                <User className="w-4 h-4 shrink-0 text-blue-400" />
                <span className="truncate flex-1">{assistantRoleLabel || t("msg.assistantQuickOpen")}</span>
              </button>
            </div>
          ) : null}
        </div>
      )}
      {regularChannels.length > 0 && (
        <div className="mb-3">
          <div className="px-3 pb-1 text-xs font-semibold text-neutral-500">{S.channels}</div>
          {uncategorizedChannels.length > 0 && (
            <ul>{uncategorizedChannels.map(renderChannelItem)}</ul>
          )}
          {namedCategories.map(([categoryName, items]) => {
            const collapsed = Boolean(collapsedCategories[categoryName])
            return (
              <div key={categoryName} className="mt-2 border-t border-neutral-800/80 pt-2">
                <button
                  type="button"
                  data-testid={`channel-category-header-${categoryName}`}
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsedCategories((prev) => ({ ...prev, [categoryName]: !prev[categoryName] }))}
                  className="flex w-full items-center gap-1 px-3 pb-1 text-left text-[0.6875rem] font-semibold uppercase tracking-wide text-neutral-500 hover:text-neutral-300"
                >
                  {collapsed ? <ChevronRight className="w-3 h-3 shrink-0" /> : <ChevronDown className="w-3 h-3 shrink-0" />}
                  <span className="truncate">{categoryName}</span>
                </button>
                {!collapsed && <ul>{items.map(renderChannelItem)}</ul>}
              </div>
            )
          })}
        </div>
      )}
      {otherDms.length > 0 && (
        <div className="mb-3 border-t border-neutral-800/80 pt-2">
          <div className="px-3 pb-1 text-xs font-semibold text-neutral-500">{S.dms}</div>
          <ul>{otherDms.map(renderChannelItem)}</ul>
        </div>
      )}
    </nav>
  )
}

export interface ThreadPanelProps {
  threadRoot: Message
  threadReplies: Message[]
  activeChannel: Channel | null
  focusId: string | null
  messageById?: Map<string, Message>
  onJumpToMessage?: (id: string) => void
  now?: Date
  avatars?: AvatarMap
  actions: {
    onReact: (m: Message, emoji: string) => void
    onOpenThread: (m: Message) => void
    onOpenDoc: (key: string) => void
    onDecide: (m: Message, decision: "approve" | "reject", code?: string) => Promise<void>
    onAddToSchedule: (m: Message) => void
  }
  onClose: () => void
  onSend: (body: string, attachmentIds: string[], txnId?: string) => Promise<{ queued?: boolean } | void>
  onUpload: (file: File) => Promise<import("./messenger").Attachment>
  mentionPeople?: readonly MentionCandidate[]
  roles?: readonly MentionRole[]
  threadOwnerAgentId?: string | null
  onUpdateThreadOwner?: (ownerAgentId: string | null) => Promise<void>
  onRenameThread?: (title: string) => Promise<void>
  onDeleteThread?: () => Promise<void>
  draftControl?: { draft: ComposerDraft; update: React.Dispatch<React.SetStateAction<ComposerDraft>> }
  onOpenHandsFree?: (opts: { hadActiveDictation: boolean }) => void
  voiceRecordSignal?: number
}

function ThreadHeaderControls({
  threadRoot,
  activeChannel,
  roles,
  threadOwnerAgentId,
  onUpdateThreadOwner,
  onRenameThread,
  onDeleteThread,
  onClose,
}: {
  threadRoot: Message
  activeChannel: Channel | null
  roles: readonly MentionRole[]
  threadOwnerAgentId: string | null
  onUpdateThreadOwner?: (ownerAgentId: string | null) => Promise<void>
  onRenameThread?: (title: string) => Promise<void>
  onDeleteThread?: () => Promise<void>
  onClose: () => void
}) {
  const t = useT()
  const S = getMessengerStrings(useLocale())
  const [threadTitle, setThreadTitle] = useState(threadRoot.thread_title ?? "")
  const [confirmDeleteThread, setConfirmDeleteThread] = useState(false)
  const [threadBusy, setThreadBusy] = useState(false)
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false)

  useEffect(() => {
    setThreadTitle(threadRoot.thread_title ?? "")
    setConfirmDeleteThread(false)
  }, [threadRoot.id, threadRoot.thread_title])

  const submitRenameThread = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!onRenameThread || !threadTitle.trim()) return
    setThreadBusy(true)
    try {
      await onRenameThread(threadTitle.trim())
    } finally {
      setThreadBusy(false)
    }
  }

  const handleConfirmDeleteThread = async () => {
    if (!onDeleteThread) return
    setThreadBusy(true)
    try {
      await onDeleteThread()
    } finally {
      setThreadBusy(false)
      setConfirmDeleteThread(false)
    }
  }

  return (
    <header className="flex flex-col gap-1.5 border-b border-neutral-800 px-3 py-2">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          {onRenameThread && activeChannel?.kind !== "dm" ? (
            <form onSubmit={submitRenameThread} className="flex items-center gap-1.5">
              <input
                type="text"
                data-testid="thread-rename-input"
                value={threadTitle}
                onChange={(e) => setThreadTitle(e.target.value)}
                maxLength={120}
                placeholder={t("msg.threadRenamePlaceholder")}
                aria-label={t("msg.threadRenamePlaceholder")}
                className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-sm font-semibold text-neutral-100 placeholder:text-neutral-500"
              />
              <button
                type="submit"
                data-testid="thread-rename-save"
                disabled={threadBusy || !threadTitle.trim()}
                className="shrink-0 rounded bg-blue-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {t("msg.threadRenameSave")}
              </button>
            </form>
          ) : (
            <div className="truncate text-sm font-semibold text-neutral-100">
              {threadRoot.thread_title || S.thread}
            </div>
          )}
          {activeChannel && <div className="text-xs text-neutral-500">{channelLabel(activeChannel)}</div>}
        </div>
        <button type="button" aria-label={S.closePanel} onClick={onClose} className="shrink-0 p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900">
          <X className="w-4 h-4" />
        </button>
      </div>
      {(onUpdateThreadOwner || onDeleteThread) && activeChannel?.kind !== "dm" && (
        <div className="flex items-center justify-between gap-2">
          {onUpdateThreadOwner ? (
            <select
              data-testid="thread-owner-select"
              aria-label={t("msg.threadOwnerLabel")}
              value={threadOwnerAgentId ?? ""}
              onChange={(e) => void onUpdateThreadOwner(e.target.value || null)}
              className="shrink-0 max-w-44 rounded border border-neutral-700 bg-neutral-900 px-1.5 py-1 text-xs text-neutral-200"
            >
              <option value="">{t("msg.threadOwnerInherit")}</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label ? `${r.label} (@${r.id})` : `@${r.id}`}
                </option>
              ))}
            </select>
          ) : (
            <span />
          )}
          {onDeleteThread && (
            confirmDeleteThread ? (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="thread-delete-confirm"
                  disabled={threadBusy}
                  onClick={() => void handleConfirmDeleteThread()}
                  className="rounded bg-red-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                >
                  {t("msg.threadDeleteConfirmBtn")}
                </button>
                <button
                  type="button"
                  disabled={threadBusy}
                  onClick={() => setConfirmDeleteThread(false)}
                  className="rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800"
                >
                  {t("msg.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="thread-delete-btn"
                disabled={threadBusy}
                onClick={() => setConfirmDeleteThread(true)}
                className="shrink-0 rounded border border-red-900/60 px-2 py-0.5 text-xs text-red-300 hover:bg-red-950/60 disabled:opacity-50"
              >
                {t("msg.threadDelete")}
              </button>
            )
          )}
        </div>
      )}
    </header>
  )
}

export { unreadTargetSelector }

function MessengerSettingsButton({
  onInstallApp,
  canInstallPwa,
  compact = false,
}: {
  onInstallApp?: () => void
  canInstallPwa?: boolean
  compact?: boolean
}) {
  const locale = useLocale()
  const t = useT()
  const [open, setOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null)
  const [themePref, setThemePref] = useState<ThemePreference>(DEFAULT_THEME_PREFERENCE)
  const [fontSize, setFontSize] = useState<FontSizeStep>(DEFAULT_FONT_SIZE_STEP)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const computeMenuPos = useCallback((): { top: number; left: number; maxHeight: number } | null => {
    if (typeof window === "undefined") return null
    const el = containerRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const menuWidth = Math.min(window.innerWidth >= 640 ? 320 : 288, window.innerWidth - 16)
    const preferredLeft = compact ? rect.left : rect.right - menuWidth
    const left = Math.round(Math.max(8, Math.min(preferredLeft, window.innerWidth - menuWidth - 8)))
    const top = Math.round(Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 120)))
    const maxHeight = Math.round(Math.max(112, window.innerHeight - top - 8))
    return { top, left, maxHeight }
  }, [compact])

  useEffect(() => {
    if (!open || typeof window === "undefined") {
      setMenuPos(null)
      return
    }
    const updatePosition = () => {
      const next = computeMenuPos()
      if (!next) return
      setMenuPos((prev) =>
        prev && prev.top === next.top && prev.left === next.left && prev.maxHeight === next.maxHeight
          ? prev
          : next,
      )
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    window.addEventListener("scroll", updatePosition, true)
    return () => {
      window.removeEventListener("resize", updatePosition)
      window.removeEventListener("scroll", updatePosition, true)
    }
  }, [open, computeMenuPos, fontSize])

  useEffect(() => {
    const storedTheme = readThemePreference()
    const storedFont = readFontSizeStep()
    setThemePref(storedTheme)
    setFontSize(storedFont)
    const resolved = resolveTheme(storedTheme, detectSystemPrefersDark())
    applyDocumentPreferences(document.documentElement, resolved, storedTheme, storedFont)
  }, [])

  useEffect(() => {
    if (!open || typeof document === "undefined") return
    const onPointerDown = (event: MouseEvent) => {
      const container = containerRef.current
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open])

  const selectTheme = (nextPref: ThemePreference) => {
    setThemePref(nextPref)
    writeThemePreference(nextPref)
    const resolved = resolveTheme(nextPref, detectSystemPrefersDark())
    if (typeof document !== "undefined") {
      applyDocumentPreferences(document.documentElement, resolved, nextPref, fontSize)
    }
  }

  const selectFontSize = (nextStep: FontSizeStep) => {
    setFontSize(nextStep)
    writeFontSizeStep(nextStep)
    const resolved = resolveTheme(themePref, detectSystemPrefersDark())
    if (typeof document !== "undefined") {
      applyDocumentPreferences(document.documentElement, resolved, themePref, nextStep)
    }
  }

  const menuNavLinks = settingsMenuNavLinks(true, false, locale)

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="nav-settings-btn"
        aria-label={t("nav.settingsMenuAria")}
        title={t("nav.settingsMenu")}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          const next = !open
          setOpen(next)
          setMenuPos(next ? computeMenuPos() : null)
        }}
        className={
          compact
            ? "w-7 h-7 inline-flex items-center justify-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white transition-colors"
            : "inline-flex items-center justify-center whitespace-nowrap shrink-0 rounded-md border border-neutral-800 bg-neutral-900/60 p-1.5 text-neutral-300 hover:bg-neutral-800 hover:text-white transition-colors"
        }
      >
        <span aria-hidden="true" className="text-xs leading-none">⚙️</span>
      </button>
      {open && (
        <div
          data-testid="nav-settings-menu"
          role="dialog"
          aria-label={t("nav.settingsMenuAria")}
          style={
            menuPos
              ? { top: `${menuPos.top}px`, left: `${menuPos.left}px`, maxHeight: `${menuPos.maxHeight}px` }
              : undefined
          }
          className={`${
            menuPos ? "fixed" : compact ? "absolute left-0 mt-2" : "absolute right-0 mt-2"
          } w-[288px] sm:w-[320px] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 shadow-2xl p-3 space-y-3 z-50`}
        >
          <div className="space-y-2">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-neutral-400">
              {t("nav.displaySettings")}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <LocaleSwitcher />
              <div
                role="group"
                aria-label={t("nav.themeGroup")}
                className="inline-flex items-center rounded-md border border-neutral-800 bg-neutral-900 p-0.5"
              >
                {themeOptions(locale).map((opt) => {
                  const active = themePref === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => selectTheme(opt.value)}
                      aria-label={opt.ariaLabel}
                      aria-pressed={active}
                      data-testid={`theme-btn-${opt.value}`}
                      className={`px-1.5 sm:px-2 py-1 rounded text-[0.6875rem] sm:text-[0.75rem] leading-none font-medium transition-colors whitespace-nowrap ${
                        active ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white"
                      }`}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
              <div
                role="group"
                aria-label={t("nav.fontGroup")}
                className="inline-flex items-center rounded-md border border-neutral-800 bg-neutral-900 p-0.5"
              >
                <button
                  type="button"
                  onClick={() => selectFontSize(stepFontSize(fontSize, -1))}
                  disabled={fontSize === "sm"}
                  aria-label={t("nav.fontDecrease")}
                  title={t("nav.fontDecreaseTitle")}
                  data-testid="font-size-dec"
                  className="px-1.5 sm:px-2 py-1 rounded text-[0.6875rem] sm:text-[0.75rem] leading-none font-semibold text-neutral-200 hover:text-white hover:bg-neutral-800 disabled:text-neutral-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  A−
                </button>
                <select
                  value={fontSize}
                  onChange={(e) => selectFontSize(e.target.value as FontSizeStep)}
                  aria-label={t("nav.fontStepSelect")}
                  data-testid="font-size-select"
                  className="w-[46px] sm:w-auto appearance-none bg-transparent px-1 sm:px-1.5 py-1 text-[0.6875rem] sm:text-[0.75rem] leading-none font-medium text-neutral-200 text-center cursor-pointer focus:outline-none"
                >
                  {fontSizeSteps(locale).map((step) => (
                    <option key={step.value} value={step.value} className="bg-neutral-900 text-neutral-100">
                      {step.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => selectFontSize(stepFontSize(fontSize, 1))}
                  disabled={fontSize === "3xl"}
                  aria-label={t("nav.fontIncrease")}
                  title={t("nav.fontIncreaseTitle")}
                  data-testid="font-size-inc"
                  className="px-1.5 sm:px-2 py-1 rounded text-[0.6875rem] sm:text-[0.75rem] leading-none font-semibold text-neutral-200 hover:text-white hover:bg-neutral-800 disabled:text-neutral-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  A+
                </button>
              </div>
            </div>
          </div>

          <div className="border-t border-neutral-800 pt-2.5">
            <button
              type="button"
              data-testid="settings-app-install-btn"
              onClick={() => {
                if (canInstallPwa && onInstallApp) {
                  onInstallApp()
                } else if (typeof window !== "undefined") {
                  window.location.href = "/settings"
                }
                setOpen(false)
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-md border border-blue-700/70 bg-blue-950/60 px-2.5 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-900/70 hover:text-white transition-colors"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>{t("nav.appInstall")}</span>
            </button>
          </div>

          <div className="border-t border-neutral-800 pt-2.5 space-y-1.5">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-neutral-400">
              {t("nav.quickLinks")}
            </div>
            <div className="grid grid-cols-2 gap-1">
              {menuNavLinks.map((item) => (
                <Link
                  key={item.id}
                  href={item.href}
                  onClick={() => setOpen(false)}
                  className="px-2.5 py-1.5 rounded-md text-xs font-medium text-neutral-300 hover:text-white hover:bg-neutral-900 transition-colors"
                >
                  {item.label}
                </Link>
              ))}
            </div>
          </div>

          <div className="border-t border-neutral-800 pt-2.5 space-y-1.5">
            <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-neutral-400">
              {t("nav.devTools")}
            </div>
            <div className="flex flex-wrap gap-1">
              {DEV_NAV_LINKS.map((item) => (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setOpen(false)}
                  className="px-2.5 py-1.5 rounded-md text-xs font-medium text-neutral-400 hover:text-white hover:bg-neutral-900 transition-colors"
                >
                  {t(item.labelKey)}
                </Link>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export function ThreadPanel({
  threadRoot,
  threadReplies,
  activeChannel,
  focusId,
  now,
  avatars,
  actions,
  onClose,
  onSend,
  onUpload,
  mentionPeople,
  roles = [],
  threadOwnerAgentId = null,
  onUpdateThreadOwner,
  onRenameThread,
  onDeleteThread,
  draftControl,
  messageById,
  onJumpToMessage,
  onOpenHandsFree,
  voiceRecordSignal,
}: ThreadPanelProps) {
  const S = getMessengerStrings(useLocale())
  return (
    <section data-testid="thread-panel" aria-label={S.thread} className="flex h-full min-h-0 flex-col bg-neutral-950">
      <ThreadHeaderControls
        threadRoot={threadRoot}
        activeChannel={activeChannel}
        roles={roles}
        threadOwnerAgentId={threadOwnerAgentId}
        onUpdateThreadOwner={onUpdateThreadOwner}
        onRenameThread={onRenameThread}
        onDeleteThread={onDeleteThread}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto py-2">
        <MessageItem
          message={threadRoot}
          avatar={avatars?.[avatarKey(threadRoot.author_kind, threadRoot.author_id)] ?? null}
          now={now}
          compact
          {...actions}
          onReply={undefined}
          onOpenThread={undefined}
        />
        <div className="mx-4 my-1 flex items-center gap-2 text-xs text-neutral-500">
          <span>{S.replies(threadReplies.length)}</span>
          <span className="h-px flex-1 bg-neutral-800" />
        </div>
        {threadReplies.map((m) => (
          <MessageItem
            key={m.id}
            message={m}
            avatar={avatars?.[avatarKey(m.author_kind, m.author_id)] ?? null}
            now={now}
            compact
            replyParent={
              m.reply_to_id && m.reply_to_id !== threadRoot.id
                ? messageById?.get(m.reply_to_id) ?? threadReplies.find((r) => r.id === m.reply_to_id) ?? null
                : null
            }
            onJumpToMessage={onJumpToMessage}
            highlighted={m.id === focusId}
            {...actions}
            onReply={undefined}
            onOpenThread={undefined}
          />
        ))}
      </div>
      <Composer
        key={threadRoot.id}
        testId="thread-composer"
        placeholder={S.threadReplyPlaceholder}
        draftControl={draftControl}
        mentionPeople={mentionPeople}
        onSend={onSend}
        onUpload={onUpload}
        onOpenHandsFree={onOpenHandsFree}
        voiceRecordSignal={voiceRecordSignal}
      />
    </section>
  )
}

export interface ThreadMainViewProps extends Omit<ThreadPanelProps, "onClose"> {
  onBackToChannel: () => void
  onBackToList?: () => void
  workspaceOpen?: boolean
  onToggleWorkspace?: () => void
  pendingDecisionsCount?: number
  onOpenDecisionsPopup?: () => void
  otherUnreadCount?: number
  onJumpNextUnread?: () => void
  mentionsOpen?: boolean
  totalUnreadMentions?: number
  onOpenMentions?: () => void
  replyTo?: Message | null
  onCancelReply?: () => void
  focusSignal?: number
  sentHistory?: readonly string[]
  viewerId?: string | null
  channels?: Channel[]
  onOpenDm?: (peerId: string) => void
  onOpenAvatarSettings?: () => void
  messageById?: Map<string, Message>
  onJumpToMessage?: (id: string) => void
  initialAtBottom?: boolean
}

export function ThreadMainView({
  threadRoot,
  threadReplies,
  activeChannel,
  focusId,
  now,
  avatars,
  actions,
  onBackToChannel,
  onBackToList,
  onSend,
  onUpload,
  mentionPeople,
  roles = [],
  threadOwnerAgentId = null,
  onUpdateThreadOwner,
  onRenameThread,
  onDeleteThread,
  draftControl,
  workspaceOpen = false,
  onToggleWorkspace,
  pendingDecisionsCount = 0,
  onOpenDecisionsPopup,
  otherUnreadCount = 0,
  onJumpNextUnread,
  mentionsOpen = false,
  totalUnreadMentions = 0,
  onOpenMentions,
  replyTo = null,
  onCancelReply,
  focusSignal,
  sentHistory,
  viewerId,
  channels,
  onOpenDm,
  onOpenAvatarSettings,
  messageById,
  onJumpToMessage,
  initialAtBottom = true,
  onOpenHandsFree,
  voiceRecordSignal,
}: ThreadMainViewProps) {
  const t = useT()
  const S = getMessengerStrings(useLocale())
  const [threadTitle, setThreadTitle] = useState(threadRoot.thread_title ?? "")
  const [confirmDeleteThread, setConfirmDeleteThread] = useState(false)
  const [threadBusy, setThreadBusy] = useState(false)
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(initialAtBottom)
  const [atBottom, setAtBottom] = useState(initialAtBottom)
  const atBottomRef = useRef(initialAtBottom)
  const setAtBottomSafe = useCallback((next: boolean) => {
    if (atBottomRef.current !== next) {
      atBottomRef.current = next
      setAtBottom(next)
    }
  }, [])
  const pendingThreadBottomRef = useRef(!focusId)
  const scrollLockUntilRef = useRef(focusId ? 0 : Date.now() + 600)
  const lastReplyId = threadReplies[threadReplies.length - 1]?.id ?? null

  useEffect(() => {
    setThreadTitle(threadRoot.thread_title ?? "")
    setConfirmDeleteThread(false)
    stickRef.current = true
    setAtBottom(true)
    if (!focusId) {
      pendingThreadBottomRef.current = true
      scrollLockUntilRef.current = Date.now() + 600
    } else {
      pendingThreadBottomRef.current = false
      scrollLockUntilRef.current = 0
    }
  }, [threadRoot.id, threadRoot.thread_title])

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const hasThreadFocus = Boolean(
      focusId && (focusId === threadRoot.id || threadReplies.some((m) => m.id === focusId)),
    )
    if (hasThreadFocus && focusId) {
      pendingThreadBottomRef.current = false
      scrollLockUntilRef.current = 0
      const target = document.getElementById(`msg-${focusId}`)
      if (target) {
        target.scrollIntoView({ block: "center" })
        return
      }
    }
    if (pendingThreadBottomRef.current || shouldAutoScrollToBottom({ nearBottom: stickRef.current, focusId: hasThreadFocus ? focusId : null })) {
      scrollContainerToBottom(el)
      stickRef.current = true
      setAtBottom(true)
      if (pendingThreadBottomRef.current && threadReplies.length > 0) {
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          const rafId = window.requestAnimationFrame(() => {
            scrollContainerToBottom(listRef.current)
            stickRef.current = true
            setAtBottom(true)
            pendingThreadBottomRef.current = false
          })
          return () => window.cancelAnimationFrame(rafId)
        }
        pendingThreadBottomRef.current = false
      }
    }
  }, [threadRoot.id, threadReplies.length, lastReplyId, focusId])

  useEffect(() => {
    const contentEl = contentRef.current
    if (!contentEl || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      if (focusId) return
      if (stickRef.current || pendingThreadBottomRef.current) {
        scrollContainerToBottom(listRef.current)
      }
    })
    ro.observe(contentEl)
    return () => ro.disconnect()
  }, [threadRoot.id, focusId])

  const handleSendReply = async (
    body: string,
    attachmentIds: string[],
    txnId?: string,
  ) => {
    const res = await onSend(body, attachmentIds, txnId)
    if (shouldAutoScrollToBottom({ isOwnMessage: true, nearBottom: stickRef.current, focusId })) {
      stickRef.current = true
      setAtBottom(true)
      scrollContainerToBottom(listRef.current)
    }
    return res
  }

  const submitRenameThread = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!onRenameThread || !threadTitle.trim()) return
    setThreadBusy(true)
    try {
      await onRenameThread(threadTitle.trim())
    } finally {
      setThreadBusy(false)
    }
  }

  const handleConfirmDeleteThread = async () => {
    if (!onDeleteThread) return
    setThreadBusy(true)
    try {
      await onDeleteThread()
    } finally {
      setThreadBusy(false)
      setConfirmDeleteThread(false)
    }
  }

  const displayTitle = threadRoot.thread_title || S.thread
  const isNonDm = activeChannel?.kind !== "dm"
  const threadOwnerRole = threadOwnerAgentId ? roles.find((r) => r.id === threadOwnerAgentId) : undefined
  const threadOwnerName = threadOwnerAgentId ? (threadOwnerRole?.label || threadOwnerAgentId) : null

  return (
    <div data-testid="thread-main-view" className="flex min-h-0 flex-1 flex-col">
      <div data-testid="thread-panel" className="flex min-h-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-neutral-800 px-3 sm:px-4 py-1.5 min-h-11 shrink-0">
          {onBackToList && (
            <button
              type="button"
              data-testid="messenger-back"
              aria-label={S.backToList}
              onClick={onBackToList}
              className="sm:hidden -ml-1 p-1 rounded-md text-neutral-400 hover:text-white shrink-0"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}
          <nav
            aria-label={S.thread}
            data-testid="thread-breadcrumb"
            className="flex min-w-0 items-center gap-1.5 text-sm"
          >
            {activeChannel && (
              <>
                <button
                  type="button"
                  data-testid="thread-breadcrumb-channel"
                  title={t("msg.backToChannel")}
                  onClick={onBackToChannel}
                  className="inline-flex items-center whitespace-nowrap shrink-0 rounded px-1.5 py-0.5 text-neutral-400 hover:bg-neutral-900 hover:text-white transition-colors"
                >
                  {channelLabel(activeChannel)}
                </button>
                <span className="shrink-0 text-neutral-600" aria-hidden="true">›</span>
              </>
            )}
            <span className="min-w-0 truncate font-semibold text-neutral-100">{displayTitle}</span>
          </nav>
          {isNonDm && threadOwnerName && (
            <span
              data-testid="chat-header-owner"
              className="hidden sm:inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md border border-blue-800/80 bg-blue-950/60 px-2 py-0.5 text-[0.6875rem] text-blue-200"
            >
              {t("msg.channelOwnerBadge", { name: threadOwnerName })}
            </span>
          )}

          <div className="relative ml-auto flex items-center gap-1.5 shrink-0">
            {otherUnreadCount > 0 && onJumpNextUnread && (
              <button
                type="button"
                data-testid="mobile-next-unread-btn"
                aria-label={t("msg.unreadJumpNextChannel", { count: otherUnreadCount > 99 ? "99+" : otherUnreadCount })}
                title={t("msg.unreadJumpNextChannel", { count: otherUnreadCount > 99 ? "99+" : otherUnreadCount })}
                onClick={() => {
                  onJumpNextUnread()
                  setMobileMoreOpen(false)
                }}
                className="inline-flex sm:hidden items-center gap-1 h-8 px-2 rounded-full bg-blue-600 text-white text-[0.75rem] font-semibold hover:bg-blue-500 active:bg-blue-700 shrink-0 whitespace-nowrap"
              >
                {t("msg.unreadJumpNextChannel", { count: otherUnreadCount > 99 ? "99+" : otherUnreadCount })}
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              </button>
            )}
            {onOpenDecisionsPopup && (
              <button
                type="button"
                data-testid="messenger-approval-badge-btn"
                aria-label={t("nav.reviewTitle")}
                title={t("nav.reviewTitle")}
                onClick={onOpenDecisionsPopup}
                className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md border h-7 px-2 text-xs font-medium transition-colors ${
                  pendingDecisionsCount > 0
                    ? "border-amber-600/70 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                    : "border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white"
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                {pendingDecisionsCount > 0 && (
                  <span className="font-bold tabular-nums">{pendingDecisionsCount}</span>
                )}
              </button>
            )}
            {onToggleWorkspace && (
              <button
                type="button"
                data-testid="workspace-drawer-toggle"
                aria-pressed={workspaceOpen}
                aria-label={t("msg.workspaceToggle")}
                title={t("msg.workspaceToggle")}
                onClick={onToggleWorkspace}
                className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                  workspaceOpen
                    ? "border-neutral-600 bg-neutral-800 text-white"
                    : "border-neutral-800 bg-neutral-900/60 text-neutral-300 hover:bg-neutral-800 hover:text-white"
                }`}
              >
                <PanelRight className="w-3.5 h-3.5 shrink-0" />
                <span className="sr-only">{t("msg.workspaceToggle")}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="mobile-header-more-btn"
              aria-label={t("msg.moreOptions")}
              aria-expanded={mobileMoreOpen}
              onClick={() => setMobileMoreOpen((v) => !v)}
              className="inline-flex items-center justify-center whitespace-nowrap shrink-0 rounded-md border border-neutral-800 bg-neutral-900/60 p-1.5 text-neutral-300 hover:bg-neutral-800 hover:text-white"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
            {mobileMoreOpen && (
              <div
                data-testid="mobile-header-more-menu"
                role="menu"
                className="absolute right-0 top-9 z-40 w-60 rounded-md border border-neutral-700 bg-neutral-950 py-1.5 shadow-xl"
              >
                {onToggleWorkspace && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onToggleWorkspace()
                      setMobileMoreOpen(false)
                    }}
                    className="sm:hidden flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                  >
                    <PanelRight className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                    <span>{t("msg.workspaceToggle")}</span>
                  </button>
                )}
                {onRenameThread && isNonDm && (
                  <form
                    onSubmit={(e) => {
                      void submitRenameThread(e)
                      setMobileMoreOpen(false)
                    }}
                    className="flex items-center gap-1 px-3 py-1.5"
                  >
                    <input
                      type="text"
                      data-testid="thread-rename-input"
                      value={threadTitle}
                      onChange={(e) => setThreadTitle(e.target.value)}
                      maxLength={120}
                      placeholder={t("msg.threadRenamePlaceholder")}
                      aria-label={t("msg.threadRenamePlaceholder")}
                      className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-500"
                    />
                    <button
                      type="submit"
                      data-testid="thread-rename-save"
                      disabled={threadBusy || !threadTitle.trim()}
                      className="whitespace-nowrap shrink-0 rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                    >
                      {t("msg.threadRenameSave")}
                    </button>
                  </form>
                )}
                {onUpdateThreadOwner && isNonDm && (
                  <div className="px-3 py-1.5">
                    <select
                      data-testid="thread-owner-select"
                      aria-label={t("msg.threadOwnerLabel")}
                      value={threadOwnerAgentId ?? ""}
                      onChange={(e) => {
                        void onUpdateThreadOwner(e.target.value || null)
                        setMobileMoreOpen(false)
                      }}
                      className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-1 text-xs text-neutral-200"
                    >
                      <option value="">{t("msg.threadOwnerInherit")}</option>
                      {roles.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label ? `${r.label} (@${r.id})` : `@${r.id}`}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {onDeleteThread && isNonDm && (
                  confirmDeleteThread ? (
                    <div className="flex items-center gap-1.5 px-3 py-1.5">
                      <button
                        type="button"
                        data-testid="thread-delete-confirm"
                        disabled={threadBusy}
                        onClick={() => {
                          void handleConfirmDeleteThread()
                          setMobileMoreOpen(false)
                        }}
                        className="flex-1 whitespace-nowrap rounded bg-red-600 px-2 py-1 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                      >
                        {t("msg.threadDeleteConfirmBtn")}
                      </button>
                      <button
                        type="button"
                        disabled={threadBusy}
                        onClick={() => setConfirmDeleteThread(false)}
                        className="whitespace-nowrap rounded border border-neutral-700 px-2 py-1 text-xs text-neutral-300 hover:bg-neutral-800"
                      >
                        {t("msg.cancel")}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="thread-delete-btn"
                      disabled={threadBusy}
                      onClick={() => setConfirmDeleteThread(true)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-red-300 hover:bg-red-950/60 disabled:opacity-50"
                    >
                      <span>{t("msg.threadDelete")}</span>
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        </header>

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={listRef}
            data-testid="thread-message-list"
            onScroll={(e) => {
              if (
                shouldIgnoreScrollEvent({
                  pendingChannelScroll: pendingThreadBottomRef.current,
                  nowMs: Date.now(),
                  lockUntilMs: scrollLockUntilRef.current,
                })
              ) {
                return
              }
              const el = e.currentTarget
              const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
              stickRef.current = nearBottom
              if (atBottomRef.current !== nearBottom) {
                atBottomRef.current = nearBottom
                setAtBottom(nearBottom)
              }
            }}
            className="min-h-0 flex-1 overflow-y-auto py-2"
          >
            <div ref={contentRef}>
            <MessageItem
              message={threadRoot}
              avatar={avatars?.[avatarKey(threadRoot.author_kind, threadRoot.author_id)] ?? null}
              channels={channels}
              roles={roles}
              onOpenDm={onOpenDm}
              onOpenAvatarSettings={onOpenAvatarSettings}
              viewerId={viewerId}
              isChannelAdmin={activeChannel?.my_role === "admin"}
              now={now}
              highlighted={threadRoot.id === focusId}
              {...actions}
              onOpenThread={undefined}
            />
            <div className="mx-4 my-1 flex items-center gap-2 text-xs text-neutral-500">
              <span>{S.replies(threadReplies.length)}</span>
              <span className="h-px flex-1 bg-neutral-800" />
            </div>
            {threadReplies.map((m) => (
              <MessageItem
                key={m.id}
                message={m}
                avatar={avatars?.[avatarKey(m.author_kind, m.author_id)] ?? null}
                channels={channels}
                roles={roles}
                onOpenDm={onOpenDm}
                onOpenAvatarSettings={onOpenAvatarSettings}
                viewerId={viewerId}
                isChannelAdmin={activeChannel?.my_role === "admin"}
                now={now}
                replyParent={
                  m.reply_to_id && m.reply_to_id !== threadRoot.id
                    ? messageById?.get(m.reply_to_id) ?? threadReplies.find((r) => r.id === m.reply_to_id) ?? null
                    : null
                }
                onJumpToMessage={onJumpToMessage}
                highlighted={m.id === focusId}
                {...actions}
                onOpenThread={undefined}
              />
            ))}
            </div>
          </div>
          {!atBottom && (
            <button
              type="button"
              data-testid="thread-jump-to-bottom-btn"
              aria-label={S.jumpToBottom}
              onClick={() => {
                stickRef.current = true
                setAtBottom(true)
                scrollContainerToBottom(listRef.current)
              }}
              className="absolute bottom-3 right-4 z-20 inline-flex items-center gap-1 rounded-full border border-neutral-700 bg-neutral-900/95 px-3 py-1.5 text-xs font-medium text-neutral-100 shadow-lg hover:bg-neutral-800"
            >
              <ArrowDown className="w-3.5 h-3.5" />
              <span>{S.jumpToBottom}</span>
            </button>
          )}
        </div>

        <Composer
          key={threadRoot.id}
          testId="thread-composer"
          placeholder={S.threadReplyPlaceholder}
          replyTo={replyTo}
          onCancelReply={onCancelReply}
          draftControl={draftControl}
          focusSignal={focusSignal}
          sentHistory={sentHistory}
          mentionPeople={mentionPeople}
          onSend={handleSendReply}
          onUpload={onUpload}
          onOpenHandsFree={onOpenHandsFree}
          voiceRecordSignal={voiceRecordSignal}
        />
      </div>
    </div>
  )
}

export interface ChannelSettingsPanelProps {
  channel: Channel
  members: ChannelMember[]
  isAdmin: boolean
  roles?: readonly MentionRole[]
  onClose: () => void
  onUpdateChannel: (patch: { name?: string; visibility?: ChannelVisibility; owner_agent_id?: string | null; category?: string | null }) => Promise<void>
  onDeleteChannel?: () => Promise<void>
  onAddMember: (input: { memberId: string; role: ChannelMemberRole; memberKind?: "human" | "agent" }) => Promise<void>
  onRemoveMember: (memberId: string) => Promise<void>
}

export function ChannelSettingsPanel({
  channel,
  members,
  isAdmin,
  roles = [],
  onClose,
  onUpdateChannel,
  onDeleteChannel,
  onAddMember,
  onRemoveMember,
}: ChannelSettingsPanelProps) {
  const t = useT()
  const [name, setName] = useState(channel.name)
  const [visibility, setVisibility] = useState<ChannelVisibility>(channel.visibility ?? "public")
  const [ownerAgentId, setOwnerAgentId] = useState<string>(channel.owner_agent_id ?? "")
  const [category, setCategory] = useState<string>(channel.category ?? "")
  const [inviteId, setInviteId] = useState("")
  const [inviteRole, setInviteRole] = useState<ChannelMemberRole>("member")
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setName(channel.name)
    setVisibility(channel.visibility ?? "public")
    setOwnerAgentId(channel.owner_agent_id ?? "")
    setCategory(channel.category ?? "")
    setConfirmDelete(false)
  }, [channel.id, channel.name, channel.visibility, channel.owner_agent_id, channel.category])

  const submitOwner = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await onUpdateChannel({ owner_agent_id: ownerAgentId ? ownerAgentId : null, category: category.trim() || null })
    } catch {
      setError(t("msg.channelSettingsSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const toggleVisibility = async () => {
    const next: ChannelVisibility = visibility === "public" ? "private" : "public"
    setBusy(true)
    setError(null)
    try {
      await onUpdateChannel({ visibility: next })
      setVisibility(next)
    } catch {
      setError(t("msg.channelSettingsSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const submitUpdate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setBusy(true)
    setError(null)
    try {
      await onUpdateChannel({ name: name.trim(), visibility })
    } catch {
      setError(t("msg.channelSettingsSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  const submitInvite = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!inviteId.trim()) return
    setBusy(true)
    setError(null)
    try {
      await onAddMember({ memberId: inviteId.trim(), role: inviteRole })
      setInviteId("")
    } catch {
      setError(t("msg.memberInviteFailed"))
    } finally {
      setBusy(false)
    }
  }

  const handleRemove = async (memberId: string) => {
    setBusy(true)
    setError(null)
    try {
      await onRemoveMember(memberId)
    } catch {
      setError(t("msg.memberRemoveFailed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section data-testid="channel-settings-panel" aria-label={t("msg.membersAndSettings")} className="flex h-full min-h-0 flex-col bg-neutral-950">
      <header className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-neutral-100">{t("msg.membersAndSettings")}</div>
          <div className="text-xs text-neutral-500">{channelLabel(channel)}</div>
        </div>
        <button type="button" aria-label={t("msg.closePanel")} onClick={onClose} className="p-1.5 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-900">
          <X className="w-4 h-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-3 space-y-4">
        {error && <p data-testid="channel-settings-error" className="text-xs text-red-300">{error}</p>}

        <form data-testid="channel-owner-form" onSubmit={submitOwner} className="space-y-2 border-b border-neutral-800 pb-4">
          <div className="text-xs font-semibold text-neutral-400">{t("msg.channelOwner")}</div>
          <select
            data-testid="channel-owner-select"
            value={ownerAgentId}
            onChange={(e) => setOwnerAgentId(e.target.value)}
            className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100"
          >
            <option value="">{t("msg.channelOwnerUnassigned")}</option>
            {roles.map((role) => (
              <option key={role.id} value={role.id}>
                {role.label ? `${role.label} (@${role.id})` : `@${role.id}`}
              </option>
            ))}
          </select>
          <div className="text-xs font-semibold text-neutral-400 pt-1">{t("msg.channelCategoryLabel")}</div>
          <input
            type="text"
            data-testid="channel-category-input"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            maxLength={40}
            placeholder={t("msg.channelCategoryPlaceholder")}
            className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100 placeholder:text-neutral-500"
          />
          <button
            type="submit"
            disabled={busy}
            data-testid="channel-owner-save"
            className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {t("msg.save")}
          </button>
        </form>

        {isAdmin && (
          <form data-testid="channel-edit-form" onSubmit={submitUpdate} className="space-y-2 border-b border-neutral-800 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-neutral-400">{t("msg.channelRenameLabel")}</div>
              <button
                type="button"
                data-testid="channel-visibility-toggle"
                disabled={busy}
                onClick={() => void toggleVisibility()}
                className="rounded-md border border-neutral-700 px-2 py-0.5 text-[0.6875rem] text-neutral-200 hover:bg-neutral-800 disabled:opacity-50"
              >
                {visibility === "private" ? t("msg.visibilityPrivate") : t("msg.visibilityPublic")}
              </button>
            </div>
            <input
              type="text"
              data-testid="channel-rename-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("msg.channelName")}
              className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100"
            />
            <select
              data-testid="channel-edit-visibility"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as ChannelVisibility)}
              className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100"
            >
              <option value="public">{t("msg.publicChannel")}</option>
              <option value="private">{t("msg.privateChannel")}</option>
            </select>
            <button
              type="submit"
              disabled={busy || !name.trim()}
              data-testid="channel-rename-save"
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {t("msg.save")}
            </button>
          </form>
        )}

        {isAdmin && onDeleteChannel && (
          <div className="space-y-2 border-b border-neutral-800 pb-4">
            <div className="text-xs font-semibold text-red-400">{t("msg.channelDelete")}</div>
            {confirmDelete ? (
              <div className="space-y-2 rounded-md border border-red-900/60 bg-red-950/30 p-2.5">
                <p className="text-xs text-red-200">{t("msg.channelDeleteConfirm")}</p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="channel-delete-confirm"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true)
                      setError(null)
                      try {
                        await onDeleteChannel()
                      } catch {
                        setError(t("msg.channelDeleteFailed"))
                      } finally {
                        setBusy(false)
                        setConfirmDelete(false)
                      }
                    }}
                    className="rounded-md bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                  >
                    {t("msg.channelDeleteConfirmBtn")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-md border border-neutral-700 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-800"
                  >
                    {t("msg.cancel")}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="channel-delete-btn"
                disabled={busy}
                onClick={() => setConfirmDelete(true)}
                className="rounded-md border border-red-900/70 px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-red-950/60 disabled:opacity-50"
              >
                {t("msg.channelDelete")}
              </button>
            )}
          </div>
        )}

        <div className="space-y-2">
          <div className="text-xs font-semibold text-neutral-400">{t("msg.membersCount", { count: members.length })}</div>
          <ul className="space-y-1.5">
            {members.map((m) => (
              <li key={`${m.memberId}-${m.memberKind ?? "human"}`} data-testid="channel-member-item" className="flex items-center gap-2 rounded-md border border-neutral-800 px-2.5 py-1.5 text-sm">
                <span className="min-w-0 flex-1 truncate text-neutral-100">{m.memberId}</span>
                <span
                  data-testid="channel-member-role"
                  className={`rounded px-1.5 py-0.5 text-[0.6875rem] font-medium ${m.role === "admin" ? "bg-amber-900/60 text-amber-200" : "bg-neutral-800 text-neutral-300"}`}
                >
                  {m.role === "admin" ? t("msg.roleAdmin") : t("msg.roleMember")}
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    data-testid="channel-member-remove"
                    disabled={busy}
                    onClick={() => handleRemove(m.memberId)}
                    className="rounded px-1.5 py-0.5 text-xs text-red-300 hover:bg-red-950/60 disabled:opacity-50"
                  >
                    {t("msg.remove")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>

        {isAdmin && (
          <form data-testid="channel-invite-form" onSubmit={submitInvite} className="space-y-2 border-t border-neutral-800 pt-4">
            <div className="text-xs font-semibold text-neutral-400">{t("msg.inviteMember")}</div>
            {roles.length > 0 && (
              <div className="space-y-1">
                <div className="text-[0.6875rem] text-neutral-500">{t("msg.quickAddAgents")}</div>
                <div className="flex flex-wrap gap-1.5">
                  {roles.map((role) => {
                    const alreadyMember = members.some((m) => m.memberId === role.id && m.memberKind === "agent")
                    return (
                      <button
                        key={role.id}
                        type="button"
                        disabled={busy || alreadyMember}
                        data-testid={`channel-quick-add-${role.id}`}
                        onClick={async () => {
                          setBusy(true)
                          setError(null)
                          try {
                            await onAddMember({ memberId: role.id, memberKind: "agent", role: "member" })
                          } catch {
                            setError(t("msg.memberInviteFailed"))
                          } finally {
                            setBusy(false)
                          }
                        }}
                        className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-xs text-neutral-200 hover:bg-neutral-800 disabled:opacity-40"
                      >
                        + {role.label || role.id}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
            <input
              type="text"
              data-testid="channel-invite-id"
              value={inviteId}
              onChange={(e) => setInviteId(e.target.value)}
              placeholder={t("msg.memberIdPlaceholder")}
              className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100"
            />
            <select
              data-testid="channel-invite-role"
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as ChannelMemberRole)}
              className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-sm text-neutral-100"
            >
              <option value="member">{t("msg.roleMember")}</option>
              <option value="admin">{t("msg.roleAdmin")}</option>
            </select>
            <button
              type="submit"
              disabled={busy}
              data-testid="channel-invite-submit"
              className="rounded-md bg-neutral-800 px-3 py-1.5 text-xs font-medium text-neutral-100 hover:bg-neutral-700 disabled:opacity-50"
            >
              {t("msg.invite")}
            </button>
          </form>
        )}
      </div>
    </section>
  )
}

export function MessengerView({
  initialChannelId = null,
  initialMessageId = null,
  viewerId = null,
  initialState,
  initialPanel = null,
  initialThreads,
  initialChannelMembers,
  initialShowCreateChannel = false,
  initialShowCreateDm = false,
  initialSearchResults,
  initialMentions,
  initialShowMentions = false,
  initialPins,
  initialGroups,
  initialAtBottom = true,
  initialInstallPrompt = null,
  initialPendingDecisionsCount,
  initialDecisionsPopupOpen = false,
  initialExitConfirmOpen = false,
  initialPushPromptOpen = false,
  fetchFn,
  disableStream = false,
  embedded = false,
  teamSlug = null,
  now,
}: MessengerViewProps) {
  const locale = useLocale()
  const S = getMessengerStrings(locale)
  const t = useT()
  const fetchFnRef = useRef(fetchFn)
  fetchFnRef.current = fetchFn
  const teamSlugRef = useRef(teamSlug)
  teamSlugRef.current = teamSlug
  const f = useCallback((...args: Parameters<typeof fetch>) => {
    const baseFetch = fetchFnRef.current ?? fetch
    const slug = teamSlugRef.current
    if (!slug) return baseFetch(...args)
    const [input, init] = args
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (isSameOriginPortalUrl(urlStr)) {
      const headers = new Headers(
        init?.headers ?? (typeof input !== "string" && !(input instanceof URL) ? input.headers : undefined),
      )
      if (!headers.has("x-naia-team")) headers.set("x-naia-team", slug)
      return baseFetch(input, { ...init, headers })
    }
    return baseFetch(...args)
  }, [])
  const [resolvedViewerId, setResolvedViewerId] = useState<string | null>(viewerId)
  const effectiveViewerId = viewerId ?? resolvedViewerId
  const [notifyPermission, setNotifyPermission] = useState<NotificationStatus>("default")
  const [notifyBusy, setNotifyBusy] = useState(false)
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false)
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEventLike | null>(initialInstallPrompt)
  const [pendingDecisionsCount, setPendingDecisionsCount] = useState<number>(initialPendingDecisionsCount ?? 0)
  const [decisionsPopupOpen, setDecisionsPopupOpen] = useState<boolean>(initialDecisionsPopupOpen)
  const [pushPromptOpen, setPushPromptOpen] = useState<boolean>(initialPushPromptOpen)

  const shouldShowPushOnboarding = useCallback(() => {
    if (typeof window === "undefined" || typeof Notification === "undefined") return false
    if (Notification.permission !== "default") return false
    try {
      if (window.localStorage?.getItem("naia_push_prompt_dismissed") === "1") return false
    } catch {
      // ignore storage errors
    }
    return true
  }, [])

  useEffect(() => {
    if (typeof window === "undefined") return
    const isStandalone = Boolean(
      window.matchMedia?.("(display-mode: standalone)")?.matches ||
        (window.navigator as Navigator & { standalone?: boolean })?.standalone,
    )
    if (isStandalone && shouldShowPushOnboarding()) {
      setPushPromptOpen(true)
    }
    const onBeforeInstallPrompt = (e: Event) => {
      e.preventDefault()
      setInstallPrompt(e as unknown as BeforeInstallPromptEventLike)
    }
    const onAppInstalled = () => {
      setInstallPrompt(null)
      if (shouldShowPushOnboarding()) {
        setPushPromptOpen(true)
      }
    }
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt)
    window.addEventListener("appinstalled", onAppInstalled)
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt)
      window.removeEventListener("appinstalled", onAppInstalled)
    }
  }, [shouldShowPushOnboarding])

  const handleInstallPwa = useCallback(async () => {
    if (!installPrompt) return
    try {
      await installPrompt.prompt()
      const choice = await installPrompt.userChoice
      if (choice?.outcome === "accepted") {
        setInstallPrompt(null)
      }
    } catch {
      // ignore prompt errors
    }
  }, [installPrompt])

  useEffect(() => {
    if (typeof Notification === "undefined") {
      setNotifyPermission("unsupported")
      return
    }
    const perm = Notification.permission as NotificationStatus
    setNotifyPermission(perm)
    if (perm === "granted" && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      void navigator.serviceWorker.register("/sw.js").catch(() => undefined)
    }
  }, [])

  const handleEnableNotifications = useCallback(async () => {
    if (notifyBusy) return
    setNotifyBusy(true)
    try {
      const res = await subscribeMessengerPush({ fetchFn: f })
      setNotifyPermission(res.permission)
      if (res.permission === "granted") {
        try {
          window.localStorage.setItem(NOTIFY_OPT_IN_STORAGE_KEY, "1")
        } catch {
          // ignore storage errors
        }
      }
    } finally {
      setNotifyBusy(false)
    }
  }, [f, notifyBusy])
  const [state, setState] = useState<MessengerState>(() => {
    const base: MessengerState = initialState ?? { channels: [], messages: {}, alerts: [] }
    if (!initialThreads?.length) return base
    const seeded: Record<string, number> = { ...(base.threadUnreadByRoot ?? {}) }
    let changed = false
    for (const th of initialThreads) {
      if (typeof th.unread === "number" && th.unread > 0 && seeded[th.id] === undefined) {
        seeded[th.id] = th.unread
        changed = true
      }
    }
    return changed ? { ...base, threadUnreadByRoot: seeded } : base
  })
  const totalUnread = useMemo(
    () => state.channels.reduce((sum, c) => sum + (c.unread || 0), 0),
    [state.channels],
  )
  const totalUnreadMentions = useMemo(
    () => state.channels.reduce((sum, c) => sum + (c.unread_mentions_count ?? 0), 0),
    [state.channels],
  )
  useEffect(() => {
    syncAppUnreadBadge(totalUnread)
  }, [totalUnread])
  const [activeId, setActiveId] = useState<string | null>(initialChannelId ?? null)
  const [focusId, setFocusId] = useState<string | null>(initialMessageId)
  const [replyTarget, setReplyTarget] = useState<Message | null>(null)
  const [activeThreadId, setActiveThreadId] = useState<string | null>(
    initialPanel?.kind === "thread" ? initialPanel.rootId : null,
  )
  const activeThreadIdRef = useRef<string | null>(activeThreadId)
  activeThreadIdRef.current = activeThreadId
  const clearThreadUnread = useCallback((rootId: string) => {
    setState((s) => {
      if (!s.threadUnreadByRoot?.[rootId]) return s
      return {
        ...s,
        threadUnreadByRoot: { ...s.threadUnreadByRoot, [rootId]: 0 },
      }
    })
  }, [])
  useEffect(() => {
    if (activeThreadId) clearThreadUnread(activeThreadId)
  }, [activeThreadId, clearThreadUnread])
  const [panel, setPanel] = useState<SidePanel>(initialPanel?.kind === "thread" ? null : initialPanel)
  const [threadDrafts, setThreadDrafts] = useState<Record<string, ComposerDraft>>({})
  const [mainDrafts, setMainDrafts] = useState<Record<string, ComposerDraft>>({})
  const [composerFocusSignal, setComposerFocusSignal] = useState(0)
  const [handsFreeOpen, setHandsFreeOpen] = useState(false)
  const [handsFreeInitialDelayMs, setHandsFreeInitialDelayMs] = useState(0)
  const [voiceRecordSignal, setVoiceRecordSignal] = useState(0)
  const openHandsFree = useCallback(
    (opts: { hadActiveDictation: boolean }) => {
      if (typeof window !== "undefined") {
        try {
          window.dispatchEvent(new CustomEvent(NAIA_TTS_CLAIM_EVENT, { detail: { owner: "handsfree" } }))
        } catch {
          // ignore
        }
        const synth = ("speechSynthesis" in window && window.speechSynthesis
          ? (window.speechSynthesis as unknown as SpeechSynthesisLike)
          : null)
        if (synth) {
          if (synth.speaking || synth.pending) {
            try {
              synth.cancel()
            } catch {
              // ignore
            }
          }
          unlockSpeechSynthesisFromUserGesture(synth, speechLangForLocale(locale))
        }
      }
      setHandsFreeInitialDelayMs(opts.hadActiveDictation ? HANDS_FREE_MIC_HANDOFF_MS : 0)
      setHandsFreeOpen(true)
    },
    [locale],
  )
  const [loadState, setLoadState] = useState<"idle" | "loading" | "error">(initialState ? "idle" : "loading")
  const [channelsError, setChannelsError] = useState(false)
  const [threads, setThreads] = useState<ChannelThread[]>(initialThreads ?? [])
  const [showCreateThread, setShowCreateThread] = useState(false)
  const [newThreadTitle, setNewThreadTitle] = useState("")
  const [newThreadBody, setNewThreadBody] = useState("")
  const [newThreadOwner, setNewThreadOwner] = useState("")
  const [createThreadError, setCreateThreadError] = useState<string | null>(null)
  const [creatingThread, setCreatingThread] = useState(false)
  const [hasMore, setHasMore] = useState<Record<string, boolean>>({})
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [sideWidth, setSideWidth] = useState(440)
  const [viewportWidth, setViewportWidth] = useState(1440)
  const [visualViewportBox, setVisualViewportBox] = useState<{ height: number; top: number } | null>(null)
  const [sideExpanded, setSideExpanded] = useState(false)
  const prevSideWidthRef = useRef(440)

  // Keep the standalone messenger shell locked to the real mobile visual viewport
  // (address bar, bottom browser toolbar, and soft keyboard) so the bottom Composer is never clipped.
  useEffect(() => {
    if (embedded || typeof window === "undefined") return
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => {
      const isCoarseLandscape =
        Math.min(window.innerWidth, window.innerHeight) < 640
        && typeof window.matchMedia === "function"
        && window.matchMedia("(pointer: coarse)").matches
      const isMobileViewport = window.innerWidth < 640 || isCoarseLandscape
      if (!isMobileViewport) {
        setVisualViewportBox(null)
        return
      }
      if (typeof vv.scale === "number" && vv.scale > 1.01) {
        return
      }
      const nextHeight = Math.round(vv.height)
      const nextTop = Math.max(0, Math.round(vv.offsetTop))
      if (nextHeight <= 0) return
      setVisualViewportBox((prev) =>
        prev && prev.height === nextHeight && prev.top === nextTop
          ? prev
          : { height: nextHeight, top: nextTop },
      )
    }
    sync()
    vv.addEventListener("resize", sync)
    vv.addEventListener("scroll", sync)
    window.addEventListener("resize", sync)
    window.addEventListener("orientationchange", sync)
    return () => {
      vv.removeEventListener("resize", sync)
      vv.removeEventListener("scroll", sync)
      window.removeEventListener("resize", sync)
      window.removeEventListener("orientationchange", sync)
    }
  }, [embedded])
  useEffect(() => {
    if (viewerId || initialState) return
    let cancelled = false
    void (async () => {
      try {
        const res = await f(`${MESSENGER_API}/me`)
        if (!res.ok || cancelled) return
        const data = (await res.json()) as { id?: string }
        if (!cancelled && typeof data?.id === "string" && data.id) {
          setResolvedViewerId(data.id)
        }
      } catch {
        // Ignore if /me is unavailable in test doubles
      }
    })()
    return () => {
      cancelled = true
    }
  }, [viewerId, initialState])

  const [showCreateChannel, setShowCreateChannel] = useState(initialShowCreateChannel)
  const [newChannelName, setNewChannelName] = useState("")
  const [newChannelVisibility, setNewChannelVisibility] = useState<ChannelVisibility>("public")
  const [createChannelError, setCreateChannelError] = useState<string | null>(null)
  const [showCreateDm, setShowCreateDm] = useState(initialShowCreateDm)
  const [newDmPeerId, setNewDmPeerId] = useState("")
  const [createDmError, setCreateDmError] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [searchResults, setSearchResults] = useState<SearchResultItem[]>(initialSearchResults ?? [])
  const [searchOpen, setSearchOpen] = useState(Boolean(initialSearchResults?.length))
  const [searchError, setSearchError] = useState<string | null>(null)
  const [mentions, setMentions] = useState<MentionItem[]>(initialMentions ?? [])
  const [mentionsOpen, setMentionsOpen] = useState(initialShowMentions)
  const [mentionsError, setMentionsError] = useState<string | null>(null)
  const [unreadMentionsCount, setUnreadMentionsCount] = useState<number>(
    () => (initialMentions ?? []).filter((m) => m.unread).length,
  )
  const [pins, setPins] = useState<PinnedMessageItem[]>(initialPins ?? [])
  const [avatars, setAvatars] = useState<AvatarMap>({})
  const [avatarSettingsOpen, setAvatarSettingsOpen] = useState(false)
  const [groups, setGroups] = useState<MessengerGroup[]>(initialGroups ?? [])
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [channelMembers, setChannelMembers] = useState<ChannelMember[]>(initialChannelMembers ?? [])
  const wide = useIsWide()
  const [backExitToastOpen, setBackExitToastOpen] = useState(false)
  const [exitConfirmOpen, setExitConfirmOpen] = useState(initialExitConfirmOpen)
  const [unreadJumpIdx, setUnreadJumpIdx] = useState(-1)
  const [highlightedUnreadTargetKey, setHighlightedUnreadTargetKey] = useState<string | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = null
      }
    }
  }, [])
  const sidebarScrollRef = useRef<HTMLDivElement>(null)
  const backGuardStateRef = useRef({
    hasOpenPanel: false,
    hasOpenModal: false,
    hasActiveThread: false,
    isMobileChatView: false,
    isMobileViewport: false,
  })
  backGuardStateRef.current = {
    hasOpenPanel: panel !== null,
    hasOpenModal: decisionsPopupOpen || avatarSettingsOpen || groupsOpen || mobileMoreOpen || exitConfirmOpen,
    hasActiveThread: activeThreadId !== null,
    isMobileChatView: !wide && activeId !== null,
    isMobileViewport: !wide,
  }
  useEffect(() => {
    if (typeof window === "undefined") return
    const currentState = window.history.state as { naiaPwaGuard?: boolean } | null
    if (!currentState?.naiaPwaGuard) {
      window.history.pushState({ naiaPwaGuard: true }, "", window.location.href)
    }
    const onPopState = () => {
      const st = backGuardStateRef.current
      if (st.hasOpenModal) {
        setDecisionsPopupOpen(false)
        setAvatarSettingsOpen(false)
        setGroupsOpen(false)
        setMobileMoreOpen(false)
        setExitConfirmOpen(false)
        window.history.pushState({ naiaPwaGuard: true }, "", window.location.href)
        return
      }
      const action = resolveMobileBackAction({
        hasOpenPanel: st.hasOpenPanel,
        hasActiveThread: st.hasActiveThread,
        isMobileChatView: st.isMobileChatView,
        isMobileViewport: st.isMobileViewport,
        nowMs: Date.now(),
        lastExitPromptMs: 0,
      })
      if (action === "close-panel") {
        setPanel(null)
        window.history.pushState({ naiaPwaGuard: true }, "", window.location.href)
        return
      }
      if (action === "close-thread") {
        setActiveThreadId(null)
        window.history.pushState({ naiaPwaGuard: true }, "", window.location.href)
        return
      }
      if (action === "show-channel-list") {
        setActiveId(null)
        setActiveThreadId(null)
        writeUrl("/messages")
        window.history.pushState({ naiaPwaGuard: true }, "", window.location.href)
        return
      }
      setBackExitToastOpen(false)
      setExitConfirmOpen(true)
      window.history.pushState({ naiaPwaGuard: true }, "", window.location.href)
    }
    window.addEventListener("popstate", onPopState)
    return () => {
      window.removeEventListener("popstate", onPopState)
    }
  }, [])

  const syncUnreadMentionsCount = useCallback(() => {
    if (disableStream) return
    void fetchMentions(true, 50, f)
      .then((list) => {
        const filtered = filterClearedMentions(list, readMentionsClearedAfter())
        setUnreadMentionsCount(filtered.filter((m) => m.unread).length)
      })
      .catch(() => undefined)
  }, [disableStream, f])

  useEffect(() => {
    if (disableStream) return
    let cancelled = false
    void fetchMentions(true, 50, f)
      .then((list) => {
        if (cancelled) return
        const filtered = filterClearedMentions(list, readMentionsClearedAfter())
        setUnreadMentionsCount(filtered.filter((m) => m.unread).length)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [disableStream, f, state.channels.length])
  const listRef = useRef<HTMLDivElement>(null)
  const stateRef = useRef(state)
  stateRef.current = state
  const activeRef = useRef(activeId)
  activeRef.current = activeId
  const focusRef = useRef(focusId)
  focusRef.current = focusId

  useEffect(() => {
    const updateWidth = () => {
      if (typeof window !== "undefined") setViewportWidth(window.innerWidth)
    }
    updateWidth()
    try {
      const saved = Number(window.localStorage.getItem(SIDE_WIDTH_KEY))
      if (Number.isFinite(saved) && saved >= 320) {
        const vw = typeof window !== "undefined" ? window.innerWidth : 1440
        setSideWidth(clampSidePaneWidth(saved, vw))
      }
    } catch {
      // Ignore storage access errors
    }
    window.addEventListener("resize", updateWidth)
    return () => window.removeEventListener("resize", updateWidth)
  }, [])

  const maxSideWidth = Math.max(720, Math.floor(viewportWidth * 0.85))
  const toggleSideExpand = useCallback(() => {
    setSideExpanded((prev) => {
      if (!prev) {
        prevSideWidthRef.current = sideWidth
        setSideWidth(clampSidePaneWidth(Math.floor(viewportWidth * 0.85), viewportWidth))
        return true
      }
      const restored = clampSidePaneWidth(prevSideWidthRef.current || 440, viewportWidth)
      setSideWidth(restored)
      return false
    })
  }, [sideWidth, viewportWidth])

  const channelsRefetch = useMemo(
    () =>
      createCoalescedRefetch(
        async () => {
          try {
            const channels = await loadChannels(f)
            setChannelsError(false)
            setState((s) => ({ ...s, channels }))
            return channels
          } catch {
            setChannelsError(true)
            return null
          }
        },
        { debounceMs: 600, minIntervalMs: 1500 },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchFn],
  )

  const threadsRefetch = useMemo(
    () =>
      createCoalescedRefetch(
        async () => {
          try {
            const list = await loadThreads(f)
            setThreads(list)
            setState((s) => {
              const nextMap: Record<string, number> = { ...(s.threadUnreadByRoot ?? {}) }
              let changed = false
              for (const th of list) {
                if (th.id === activeThreadIdRef.current) continue
                if (typeof th.unread === "number" && th.unread > 0 && nextMap[th.id] !== th.unread) {
                  nextMap[th.id] = th.unread
                  changed = true
                }
              }
              return changed ? { ...s, threadUnreadByRoot: nextMap } : s
            })
            return list
          } catch {
            return null
          }
        },
        { debounceMs: 600, minIntervalMs: 1500 },
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchFn],
  )

  useEffect(() => {
    return () => {
      channelsRefetch.cancel()
      threadsRefetch.cancel()
    }
  }, [channelsRefetch, threadsRefetch])

  const refreshChannels = useCallback(
    (immediate = false) => channelsRefetch.trigger(immediate),
    [channelsRefetch],
  )

  const refreshThreads = useCallback(
    (immediate = false) => threadsRefetch.trigger(immediate),
    [threadsRefetch],
  )

  const refreshMessages = useCallback(
    async (channelId: string) => {
      setLoadState((s) => (stateRef.current.messages[channelId] ? s : "loading"))
      try {
        const page = await loadMessagesThrough(channelId, focusRef.current, { limit: PAGE_SIZE }, f)
        setState((s) => {
          let merged = s.messages[channelId] ?? []
          for (const m of page.messages) merged = upsertMessage(merged, m)
          return { ...s, messages: { ...s.messages, [channelId]: merged } }
        })
        // 직접 링크로 이전 페이지까지 받았으면 그 끝이 '더 보기'의 기준이다.
        setHasMore((h) => ({ ...h, [channelId]: page.pages > 1 ? page.hasMore : h[channelId] ?? page.hasMore }))
        setLoadState("idle")
      } catch {
        setLoadState("error")
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchFn],
  )

  // @ 자동 완성 역할 목록은 서버 설정을 따른다(못 받으면 기본 목록).
  const [rolesVersion, setRolesVersion] = useState(0)
  const [assistantRoleId, setAssistantRoleId] = useState<string | null>(null)
  // localStorage key: naia_pinned_assistant_dm (via PINNED_ASSISTANT_DM_STORAGE_KEY)
  const [pinnedAssistantId, setPinnedAssistantId] = useState<string | null>(() => {
    if (typeof window === "undefined") return null
    try {
      const saved = window.localStorage.getItem(PINNED_ASSISTANT_DM_STORAGE_KEY)
      return saved && saved.trim() ? saved.trim() : null
    } catch {
      return null
    }
  })
  const togglePinAssistantDm = useCallback((channelId: string) => {
    setPinnedAssistantId((prev) => {
      const next = prev === channelId ? null : channelId
      try {
        if (next) window.localStorage.setItem(PINNED_ASSISTANT_DM_STORAGE_KEY, next)
        else window.localStorage.removeItem(PINNED_ASSISTANT_DM_STORAGE_KEY)
      } catch {}
      return next
    })
  }, [])
  const rolesRef = useRef(getMentionRoles())
  const refreshRolesLastAtRef = useRef(0)
  const refreshRolesInFlightRef = useRef(false)
  const refreshRolesAliveRef = useRef(true)
  const refreshRoles = useCallback(() => {
    if (disableStream || !refreshRolesAliveRef.current) return
    const now = Date.now()
    if (refreshRolesInFlightRef.current || now - (refreshRolesLastAtRef.current ?? 0) < 5000) return
    refreshRolesLastAtRef.current = now
    refreshRolesInFlightRef.current = true
    void fetchMessengerRoles(f)
      .then(({ roles, assistantRoleId: nextAssistantId }) => {
        if (!refreshRolesAliveRef.current) return
        const normalizedRoles = setMentionRoles(roles)
        rolesRef.current = normalizedRoles
        setAssistantRoleId(nextAssistantId)
        setRolesVersion((v) => v + 1)
      })
      .catch(() => undefined)
      .finally(() => { refreshRolesInFlightRef.current = false })
  }, [disableStream, f])
  useEffect(() => {
    refreshRolesAliveRef.current = true
    refreshRoles()
    const onFocus = () => refreshRoles()
    const onVisibility = () => { if (document.visibilityState === "visible") refreshRoles() }
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      refreshRolesAliveRef.current = false
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [refreshRoles])

  // 처음 불러오기
  useEffect(() => {
    if (initialState) return
    let alive = true
    ;(async () => {
      const channels = await refreshChannels(true)
      if (!alive || !channels) return
      if (!activeRef.current && window.matchMedia("(min-width: 640px)").matches) {
        const nextId = resolveRestoredChannelId(channels, initialChannelId, readLastChannelId())
        if (nextId) {
          setActiveId(nextId)
          saveLastChannelId(nextId)
          writeUrl(messagesHref(nextId, null))
        }
      }
      loadAlerts(f)
        .then((alerts) => alive && setState((s) => ({ ...s, alerts })))
        .catch(() => undefined)
      void refreshThreads(true)
      fetchGroups(f)
        .then((list) => alive && setGroups(list))
        .catch(() => undefined)
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Persist last viewed channel whenever activeId changes (including direct URL visits).
  useEffect(() => {
    if (activeId) saveLastChannelId(activeId)
  }, [activeId])

  // Sync client-side navigation to /messages or /messages/<id> (e.g. clicking top-nav 대화 tab).
  const prevInitialChannelRef = useRef<string | null | undefined>(initialChannelId)
  useEffect(() => {
    if (prevInitialChannelRef.current === initialChannelId) return
    prevInitialChannelRef.current = initialChannelId
    if (initialChannelId) {
      setActiveId(initialChannelId)
      saveLastChannelId(initialChannelId)
      return
    }
    if (stateRef.current.channels.length > 0 && window.matchMedia("(min-width: 640px)").matches) {
      const nextId = resolveRestoredChannelId(stateRef.current.channels, null, readLastChannelId())
      if (nextId) {
        setActiveId(nextId)
        saveLastChannelId(nextId)
        writeUrl(messagesHref(nextId, null))
      }
    }
  }, [initialChannelId])

  // 채널을 바꾸면 다시 읽는다. 같은 채널에서 고른 글(무응답 알림의 '글 보기' 등)이 아직 없으면 그 글까지 불러온다.
  const shownChannelRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activeId || initialState?.messages[activeId]) return
    const switched = shownChannelRef.current !== activeId
    shownChannelRef.current = activeId
    const list = stateRef.current.messages[activeId]
    if (!switched && (!focusId || !list || list.some((m) => m.id === focusId))) return
    void refreshMessages(activeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, focusId])

  const messages = useMemo(() => (activeId ? state.messages[activeId] ?? [] : []), [activeId, state.messages])
  const sentHistory = useMemo(() => {
    const out: string[] = []
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.author_kind !== "human") continue
      if (effectiveViewerId && m.author_id !== effectiveViewerId) continue
      const body = m.body?.trim()
      if (body) out.push(body)
      if (out.length >= 50) break
    }
    return out
  }, [messages, effectiveViewerId])
  const [dragActive, setDragActive] = useState(false)
  const dragDepthRef = useRef(0)
  useEffect(() => {
    const handleWindowDragOver = (e: DragEvent) => {
      if (hasDraggedFiles(e.dataTransfer)) {
        e.preventDefault()
      }
    }
    const handleWindowDrop = (e: DragEvent) => {
      if (hasDraggedFiles(e.dataTransfer)) {
        e.preventDefault()
      }
      dragDepthRef.current = 0
      setDragActive(false)
    }
    const handleWindowDragEnd = () => {
      dragDepthRef.current = 0
      setDragActive(false)
    }
    window.addEventListener("dragover", handleWindowDragOver)
    window.addEventListener("drop", handleWindowDrop)
    window.addEventListener("dragend", handleWindowDragEnd)
    return () => {
      window.removeEventListener("dragover", handleWindowDragOver)
      window.removeEventListener("drop", handleWindowDrop)
      window.removeEventListener("dragend", handleWindowDragEnd)
    }
  }, [])
  const { roots, replies } = useMemo(() => splitThreads(messages), [messages])
  const activeChannel = state.channels.find((c) => c.id === activeId) ?? null
  const lastId = messages[messages.length - 1]?.id

  // 읽음 표시: 보고 있는 채널의 마지막 글
  useEffect(() => {
    if (!activeId || !lastId || initialState) return
    setState((s) => ({ ...s, channels: s.channels.map((c) => (c.id === activeId ? { ...c, unread: 0, unread_mentions_count: 0 } : c)) }))
    setMentions((prev) => {
      const next = markChannelMentionsReadInList(prev, activeId)
      const removed = prev.filter((m) => m.unread).length - next.filter((m) => m.unread).length
      if (removed > 0) setUnreadMentionsCount((c) => Math.max(0, c - removed))
      return next
    })
    void markRead(activeId, lastId, f)
      .then(() => syncUnreadMentionsCount())
      .catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, lastId])

  // 읽음 표시: 보고 있는 스레드의 마지막 답글(없으면 루트)
  const activeThreadReplies = activeThreadId ? replies.get(activeThreadId) : undefined
  const activeThreadLastMsgId = activeThreadReplies?.[activeThreadReplies.length - 1]?.id ?? activeThreadId
  useEffect(() => {
    if (!activeId || !activeThreadId || !activeThreadLastMsgId || initialState) return
    clearThreadUnread(activeThreadId)
    setMentions((prev) => {
      const next = markChannelMentionsReadInList(prev, activeId, activeThreadId)
      const removed = prev.filter((m) => m.unread).length - next.filter((m) => m.unread).length
      if (removed > 0) setUnreadMentionsCount((c) => Math.max(0, c - removed))
      return next
    })
    void markThreadRead(activeId, activeThreadId, activeThreadLastMsgId, f)
      .then(() => syncUnreadMentionsCount())
      .catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, activeThreadId, activeThreadLastMsgId])

  // 새 글이 오면 바닥에 붙어 있을 때만 따라 내려간다. 주소로 고른 글이 있으면 그 글로.
  const contentRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(initialAtBottom)
  const atBottomRef = useRef(initialAtBottom)
  const setAtBottomSafe = useCallback((next: boolean) => {
    if (atBottomRef.current !== next) {
      atBottomRef.current = next
      setAtBottom(next)
    }
  }, [])
  const pendingChannelBottomRef = useRef(!initialMessageId)
  const scrollLockUntilRef = useRef(initialMessageId ? 0 : Date.now() + 600)
  const prevChannelCtxRef = useRef<{ activeId: string | null; activeThreadId: string | null }>({
    activeId,
    activeThreadId,
  })
  const armChannelBottomScroll = useCallback(() => {
    stickRef.current = true
    setAtBottomSafe(true)
    pendingChannelBottomRef.current = true
    scrollLockUntilRef.current = Date.now() + 600
  }, [setAtBottomSafe])
  useEffect(() => {
    const prev = prevChannelCtxRef.current
    const channelChanged = prev.activeId !== activeId
    const returnedFromThread = prev.activeThreadId !== null && activeThreadId === null
    prevChannelCtxRef.current = { activeId, activeThreadId }
    if ((channelChanged || returnedFromThread) && activeId && !activeThreadId && !focusId) {
      armChannelBottomScroll()
    }
  }, [activeId, activeThreadId, focusId, armChannelBottomScroll])
  useEffect(() => {
    if (activeThreadId) return
    const el = listRef.current
    if (!el) return
    if (focusId) {
      pendingChannelBottomRef.current = false
      scrollLockUntilRef.current = 0
      const target = document.getElementById(`msg-${focusId}`)
      if (target) {
        target.scrollIntoView({ block: "center" })
        return
      }
    }
    if (pendingChannelBottomRef.current || shouldAutoScrollToBottom({ nearBottom: stickRef.current, focusId })) {
      if (roots.length > 0) {
        stickRef.current = true
        if (typeof requestAnimationFrame === "function") {
          scrollContainerToBottom(el, (cb) =>
            requestAnimationFrame(() => {
              cb()
              pendingChannelBottomRef.current = false
            }),
          )
        } else {
          scrollContainerToBottom(el)
          pendingChannelBottomRef.current = false
        }
        setAtBottom(true)
      } else if (pendingChannelBottomRef.current) {
        stickRef.current = true
        setAtBottom(true)
      }
    }
  }, [roots.length, lastId, activeId, activeThreadId, focusId])

  useEffect(() => {
    if (activeThreadId) return
    const contentEl = contentRef.current
    if (!contentEl || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      if (focusId) return
      if (stickRef.current || pendingChannelBottomRef.current) {
        scrollContainerToBottom(listRef.current)
      }
    })
    ro.observe(contentEl)
    return () => ro.disconnect()
  }, [activeId, activeThreadId, focusId])

  // 주소로 고른 글이 답글이면 스레드를 연다.
  useEffect(() => {
    if (!focusId) return
    const m = messages.find((x) => x.id === focusId)
    const root = m ? threadRootOf(m) : null
    if (root && messages.some((x) => x.id === root)) setActiveThreadId(root)
  }, [focusId, messages])

  const refreshPins = useCallback(
    async (channelId: string) => {
      try {
        const list = await fetchChannelPins(channelId, f)
        if (activeRef.current === channelId) setPins(list)
      } catch {
        // ignore pin fetch errors
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchFn],
  )

  useEffect(() => {
    if (!activeId || initialPins) return
    setPins([])
    void refreshPins(activeId)
  }, [activeId, initialPins, refreshPins])

  useEffect(() => {
    if (disableStream && initialState) return
    let cancelled = false
    loadAvatars(f)
      .then((map) => {
        if (!cancelled) setAvatars(map)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchFn])

  const applyAvatarUpdate = useCallback((av: MessengerAvatar | null | undefined) => {
    if (!av || typeof av.actor_id !== "string" || (av.actor_kind !== "human" && av.actor_kind !== "agent")) return
    const key = avatarKey(av.actor_kind, av.actor_id)
    setAvatars((prev) => {
      if (!av.image_url && !av.emoji) {
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: av }
    })
  }, [])

  const refreshDecisionsCount = useCallback(async () => {
    try {
      const res = await fetchDecisions(f)
      if (res.ok) {
        const count =
          typeof res.snapshot.counts?.total === "number"
            ? res.snapshot.counts.total
            : (res.snapshot.pending?.length ?? 0)
        setPendingDecisionsCount(count)
      }
    } catch {
      // ignore transient network errors
    }
  }, [f])

  useEffect(() => {
    if (disableStream || initialPendingDecisionsCount !== undefined) return
    void refreshDecisionsCount()
    const timer = setInterval(() => {
      void refreshDecisionsCount()
    }, 60_000)
    return () => clearInterval(timer)
  }, [disableStream, initialPendingDecisionsCount, refreshDecisionsCount])

  const status = useMessengerStream(
    !disableStream,
    (type, data) => {
      if (type === "message") {
        const incoming = data as Message | null
        if (incoming?.author_kind === "agent" && incoming.author_id && !rolesRef.current.some((role) => role.id === incoming.author_id)) {
          refreshRoles()
        }
      }
      if (type === "message" || type === "approval") {
        void refreshDecisionsCount()
      }
      if (type === "approval") {
        notifyWorkspaceDecisionsChanged()
      }
      if (type === "avatar_updated") {
        applyAvatarUpdate(data as MessengerAvatar)
        return
      }
      if (type === "group_updated") {
        fetchGroups(f)
          .then((list) => setGroups(list))
          .catch(() => undefined)
        return
      }
      if (type === "thread_created") {
        const payload = data as { thread?: ChannelThread; message?: Message } | null
        if (payload?.thread) {
          const th = payload.thread
          setThreads((prev) => [th, ...prev.filter((x) => x.id !== th.id)])
        }
        return
      }
      if (type === "thread_updated") {
        const payload = data as { thread?: ChannelThread; id?: string; channel_id?: string; title?: string; owner_agent_id?: string | null } | null
        const th = payload?.thread
        const tid = th?.id ?? payload?.id
        const tcid = th?.channel_id ?? payload?.channel_id
        const ttitle = th?.title ?? payload?.title
        if (tid) {
          setThreads((prev) => prev.map((x) => (x.id === tid ? { ...x, ...(th ?? {}), ...(ttitle !== undefined ? { title: ttitle } : {}) } : x)))
          if (tcid && ttitle !== undefined) {
            setState((s) => {
              const list = s.messages[tcid]
              if (!list) return s
              return { ...s, messages: { ...s.messages, [tcid]: list.map((m) => (m.id === tid ? { ...m, thread_title: ttitle } : m)) } }
            })
          }
        }
        return
      }
      if (type === "thread_deleted") {
        const payload = data as { id?: string; channel_id?: string } | null
        if (payload?.id) {
          setThreads((prev) => prev.filter((x) => x.id !== payload.id))
          setActiveThreadId((curr) => (curr === payload.id ? null : curr))
        }
      }
      if (type === "channel_deleted") {
        const payload = data as { id?: string } | null
        if (payload?.id) {
          const deletedId = payload.id
          setThreads((prev) => prev.filter((x) => x.channel_id !== deletedId))
          if (activeRef.current === deletedId) {
            setPanel(null)
            const fallback = stateRef.current.channels.find((c) => c.id !== deletedId)
            if (fallback) selectChannel(fallback.id)
            else setActiveId(null)
          }
        }
      }
      if (type === "message") {
        const msg = data as Message | null
        if (msg?.thread_root_id) {
          void refreshThreads()
        }
        if (msg && typeof document !== "undefined") {
          const perm: NotificationStatus =
            typeof Notification !== "undefined" ? (Notification.permission as NotificationStatus) : "unsupported"
          if (
            shouldNotifyIncomingMessage({
              permission: perm,
              visibilityState: document.visibilityState,
              activeChannelId: activeRef.current,
              viewerId: effectiveViewerId ?? null,
              message: msg,
            })
          ) {
            const ch = stateRef.current.channels.find((c) => c.id === msg.channel_id)
            const chName = ch ? channelLabel(ch) : msg.channel_id
            const sender = msg.author_name?.trim() || msg.author_id
            const title = ch?.kind === "dm" ? sender : `#${chName} · ${sender}`
            const body = (msg.body || "").replace(/\s+/g, " ").trim().slice(0, 140)
            const url = `/messages/${encodeURIComponent(msg.channel_id)}/${encodeURIComponent(msg.id)}`
            void showBrowserNotification({
              title,
              body,
              url,
              // Fixed collapse tag so the in-app alert replaces (not stacks
              // beside) the service worker push for the same message
              // (ax-pwa-notify-collapse-20261211).
              tag: MESSENGER_NOTIFICATION_TAG,
              // Lets the shared slot dedup the same message arriving via both
              // paths instead of counting it twice (rv finding 1).
              messageId: msg.id,
              onClick: () => selectChannel(msg.channel_id, msg.id),
            })
          }
        }
      }
      if (type === "message_deleted") {
        const deleted = data as { id?: string } | null
        if (deleted?.id) {
          setThreads((prev) => prev.filter((x) => x.id !== deleted.id))
        }
      }
      // 같은 순간에 이벤트가 여럿 오면(예: 승인 카드 + 다른 이벤트) 앞 이벤트 반영을 덮지 않도록 함수형으로 갱신한다.
      const ctx = {
        activeChannelId: activeRef.current,
        activeThreadId: activeThreadIdRef.current,
        viewerId: resolvedViewerId,
      }
      setState((s) => applyStreamEvent(s, type, data, ctx).state)
      // 다시 읽을지 판단만 마지막 화면 상태로 한다(모르는 글의 반응·승인).
      const result = applyStreamEvent(stateRef.current, type, data, ctx)
      if (result.refetchChannel) void refreshMessages(result.refetchChannel)
      if (result.refetchChannels) void refreshChannels()
      if (result.refetchPins && result.refetchPins === activeRef.current) void refreshPins(result.refetchPins)
    },
    () => {
      // 다시 붙으면 놓친 글을 채운다.
      void refreshChannels()
      if (activeRef.current) {
        void refreshMessages(activeRef.current)
        void refreshPins(activeRef.current)
      }
      loadAlerts(f)
        .then((alerts) => setState((s) => ({ ...s, alerts })))
        .catch(() => undefined)
      fetchGroups(f)
        .then((list) => setGroups(list))
        .catch(() => undefined)
    },
    teamSlug,
  )

  const selectChannel = (c: Channel | string, messageId: string | null = null) => {
    const id = typeof c === "string" ? c : c.id
    setActiveId(id)
    saveLastChannelId(id)
    setFocusId(messageId)
    setReplyTarget(null)
    setActiveThreadId(null)
    if (!messageId) {
      armChannelBottomScroll()
    } else {
      pendingChannelBottomRef.current = false
      scrollLockUntilRef.current = 0
    }
    writeUrl(messagesHref(id, messageId))
  }

  const selectSidebarThread = (th: ChannelThread) => {
    setShowCreateThread(false)
    setReplyTarget(null)
    setFocusId(null)
    setActiveId(th.channel_id)
    saveLastChannelId(th.channel_id)
    setActiveThreadId(th.id)
    clearThreadUnread(th.id)
    writeUrl(messagesHref(th.channel_id, null))
  }

  const otherUnreadTargets = useMemo(
    () =>
      collectUnreadSidebarTargets(state.channels, threads, {}, state.threadUnreadByRoot, {
        excludeChannelId: activeThreadId ? null : activeId,
        excludeThreadId: activeThreadId,
      }),
    [state.channels, threads, state.threadUnreadByRoot, activeId, activeThreadId],
  )

  const jumpToNextUnread = useCallback(() => {
    const target = otherUnreadTargets[0]
    if (!target) return
    setMobileMoreOpen(false)
    if (target.kind === "thread") {
      const th = threads.find((x) => x.id === target.id)
      if (th) {
        selectSidebarThread(th)
        return
      }
      selectChannel(target.channelId)
      return
    }
    selectChannel(target.channelId)
  }, [otherUnreadTargets, threads])

  useEffect(() => {
    if (!activeId || !activeThreadId) return
    let cancelled = false
    void fetchThreadMessages(activeId, activeThreadId, f)
      .then(({ root, messages: threadMsgs }) => {
        if (cancelled) return
        setState((s) => {
          let next = s.messages[activeId] ?? []
          next = upsertMessage(next, root)
          for (const m of threadMsgs) next = upsertMessage(next, m)
          return { ...s, messages: { ...s.messages, [activeId]: next } }
        })
        const lastThreadMsgId = threadMsgs[threadMsgs.length - 1]?.id ?? root.id
        if (!initialState && lastThreadMsgId) {
          void markThreadRead(activeId, activeThreadId, lastThreadMsgId, f).catch(() => undefined)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [activeId, activeThreadId])

  const handleCreateThread = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeChannel || activeChannel.kind === "dm") return
    const trimmed = newThreadTitle.trim()
    if (!trimmed) {
      setCreateThreadError(t("msg.threadTitleRequired"))
      return
    }
    setCreatingThread(true)
    setCreateThreadError(null)
    try {
      const { thread, message } = await createChannelThread(
        activeChannel.id,
        { title: trimmed, body: newThreadBody.trim() || undefined, owner_agent_id: newThreadOwner || null },
        f,
      )
      setThreads((prev) => [thread, ...prev.filter((x) => x.id !== thread.id)])
      setState((s) => ({
        ...s,
        messages: {
          ...s.messages,
          [activeChannel.id]: upsertMessage(s.messages[activeChannel.id] ?? [], message),
        },
      }))
      setNewThreadTitle("")
      setNewThreadBody("")
      setNewThreadOwner("")
      setShowCreateThread(false)
      setReplyTarget(null)
      setActiveThreadId(message.id)
    } catch {
      setCreateThreadError(t("msg.threadCreateFailed"))
    } finally {
      setCreatingThread(false)
    }
  }

  const send = async (
    body: string,
    attachmentIds: string[],
    opts?: { replyToId?: string | null; threadRootId?: string | null; txnId?: string },
  ) => {
    if (!activeId) return
    const msg = await postMessage(activeId, body, opts?.replyToId ?? null, attachmentIds, f, {
      threadRootId: opts?.threadRootId ?? null,
      txnId: opts?.txnId,
    })
    if (!opts?.threadRootId && shouldAutoScrollToBottom({ isOwnMessage: true, nearBottom: stickRef.current, focusId })) {
      stickRef.current = true
      setAtBottom(true)
      if (focusId) setFocusId(null)
      scrollContainerToBottom(listRef.current)
    }
    setState((s) => ({ ...s, messages: { ...s.messages, [msg.channel_id || activeId]: upsertMessage(s.messages[msg.channel_id || activeId] ?? [], { ...msg, channel_id: msg.channel_id || activeId }) } }))
    return { queued: msg.delivery_status === "queued", messageId: msg.id, createdAt: msg.created_at }
  }

  const react = async (m: Message, emoji: string) => {
    const mine = Boolean(m.reactions.find((r) => r.emoji === emoji)?.mine)
    const before = m.reactions
    const patch = (reactions: Message["reactions"]) =>
      setState((s) => ({
        ...s,
        messages: { ...s.messages, [m.channel_id]: (s.messages[m.channel_id] ?? []).map((x) => (x.id === m.id ? { ...x, reactions } : x)) },
      }))
    patch(optimisticReaction(before, emoji).map((r) => ({ ...r })))
    try {
      await toggleReaction(m.id, emoji, mine, f)
    } catch {
      patch(before)
    }
  }

  const decide = async (m: Message, decision: "approve" | "reject", code?: string) => {
    await decideApproval(m.id, decision, f, code)
    notifyWorkspaceDecisionsChanged()
    setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        [m.channel_id]: (s.messages[m.channel_id] ?? []).map((x) =>
          x.id === m.id && x.approval ? { ...x, approval: { ...x.approval, status: decision === "approve" ? "approved" : "rejected" } } : x,
        ),
      },
    }))
  }

  const loadOlder = async () => {
    if (!activeId || !messages[0]) return
    stickRef.current = false
    try {
      const older = await loadMessages(activeId, { before: messages[0].id, limit: PAGE_SIZE }, f)
      setHasMore((h) => ({ ...h, [activeId]: older.length >= PAGE_SIZE }))
      setState((s) => {
        let merged = s.messages[activeId] ?? []
        for (const m of older) merged = upsertMessage(merged, m)
        return { ...s, messages: { ...s.messages, [activeId]: merged } }
      })
    } catch {
      setLoadState("error")
    }
  }

  const openDoc = (key: string) => setPanel({ kind: "doc", key })
  const openThread = (m: Message) => {
    const rootId = threadRootOf(m) ?? m.id
    setReplyTarget(null)
    setActiveThreadId(rootId)
    clearThreadUnread(rootId)
  }
  const upload = (file: File) => uploadAttachment(file, f)
  const openScheduleAdd = (m: Message) => setPanel({ kind: "schedule", message: m })
  const refreshMembers = useCallback(
    async (channelId: string) => {
      try {
        const list = await fetchChannelMembers(channelId, f)
        setChannelMembers(list)
      } catch {
        setChannelMembers([])
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchFn],
  )
  useEffect(() => {
    if (panel?.kind !== "channel-settings" || !activeId || initialChannelMembers) return
    void refreshMembers(activeId)
  }, [panel?.kind, activeId, initialChannelMembers, refreshMembers])

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newChannelName.trim()) return
    setCreateChannelError(null)
    try {
      const created = await createChannel({ name: newChannelName.trim(), visibility: newChannelVisibility }, f)
      setState((s) => ({ ...s, channels: [...s.channels.filter((c) => c.id !== created.id), created] }))
      setNewChannelName("")
      setNewChannelVisibility("public")
      setShowCreateChannel(false)
      selectChannel(created)
    } catch {
      setCreateChannelError(t("msg.createChannelFailed"))
    }
  }
  const handleCreateDm = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newDmPeerId.trim()) return
    setCreateDmError(null)
    try {
      const dm = await openDm(newDmPeerId.trim(), f)
      setState((s) => ({ ...s, channels: [...s.channels.filter((c) => c.id !== dm.id), dm] }))
      setNewDmPeerId("")
      setShowCreateDm(false)
      selectChannel(dm)
    } catch {
      setCreateDmError(t("msg.createDmFailed"))
    }
  }
  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault()
    const q = searchQuery.trim()
    if (!q) {
      setSearchResults([])
      setSearchOpen(false)
      return
    }
    setSearchError(null)
    try {
      const results = await searchMessages(q, undefined, 20, f)
      setSearchResults(results)
      setSearchOpen(true)
    } catch {
      setSearchError(t("msg.searchFailed"))
      setSearchOpen(true)
    }
  }
  const handleToggleMentions = async () => {
    const nextOpen = !mentionsOpen
    setMentionsOpen(nextOpen)
    if (!nextOpen) return
    setMentionsError(null)
    try {
      const list = await fetchMentions(false, 20, f)
      setMentions(filterClearedMentions(list, readMentionsClearedAfter()))
    } catch {
      setMentionsError(t("msg.mentionsLoadFailed"))
    }
  }
  const handleClearMentions = async () => {
    const current = mentions
    const cursor = computeMentionsClearedCursor(current)
    writeMentionsClearedAfter(cursor)
    setMentions([])
    setUnreadMentionsCount(0)
    const targets = collectUnreadMentionLatestByChannel(current)
    if (targets.length > 0) {
      await Promise.allSettled(targets.map(({ channelId, lastMessageId }) => markRead(channelId, lastMessageId, f)))
      void refreshChannels()
    }
  }
  const handleEditMessage = async (m: Message, body: string) => {
    const updated = await editMessage(m.id, body, f)
    setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        [m.channel_id]: upsertMessage(s.messages[m.channel_id] ?? [], updated),
      },
    }))
  }
  const handleDeleteMessage = async (m: Message) => {
    const deleted = await deleteMessage(m.id, f)
    setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        [m.channel_id]: upsertMessage(s.messages[m.channel_id] ?? [], deleted),
      },
    }))
    setPins((prev) => prev.filter((p) => p.message_id !== m.id))
  }
  const handlePinMessage = async (m: Message) => {
    const pinned = await pinMessage(m.channel_id, m.id, f)
    setPins((prev) => [pinned, ...prev.filter((p) => p.message_id !== pinned.message_id)])
  }
  const handleUnpinMessage = async (m: Message) => {
    await unpinMessage(m.channel_id, m.id, f)
    setPins((prev) => prev.filter((p) => p.message_id !== m.id))
  }
  const pinnedIds = useMemo(() => new Set(pins.map((p) => p.message_id)), [pins])
  const messageById = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages])
  const mentionPeople = useMemo<MentionCandidate[]>(() => {
    const byId = new Map<string, MentionCandidate>()
    for (const m of messages) {
      if (m.author_kind === "human" && m.author_id) {
        const label = m.author_name?.trim() || m.author_id
        byId.set(m.author_id, { id: m.author_id, label, kind: "human" })
      }
    }
    for (const member of channelMembers) {
      if (member.memberKind !== "agent" && member.memberId && !byId.has(member.memberId)) {
        byId.set(member.memberId, { id: member.memberId, label: member.memberId, kind: "human" })
      }
    }
    for (const g of groups) {
      if (g.handle && !byId.has(g.handle)) {
        byId.set(g.handle, { id: g.handle, label: g.name, kind: "group", insertText: g.handle })
      }
    }
    return Array.from(byId.values())
  }, [messages, channelMembers, groups, rolesVersion])
  const actionsRef = useRef({
    onReact: react,
    onReply: createReplySelectHandler(setReplyTarget, () => setComposerFocusSignal((n) => n + 1)),
    onOpenThread: openThread,
    onOpenDoc: openDoc,
    onDecide: decide,
    onAddToSchedule: openScheduleAdd,
    onEdit: handleEditMessage,
    onDelete: handleDeleteMessage,
    onPin: handlePinMessage,
    onUnpin: handleUnpinMessage,
  })
  actionsRef.current = {
    onReact: react,
    onReply: createReplySelectHandler(setReplyTarget, () => setComposerFocusSignal((n) => n + 1)),
    onOpenThread: openThread,
    onOpenDoc: openDoc,
    onDecide: decide,
    onAddToSchedule: openScheduleAdd,
    onEdit: handleEditMessage,
    onDelete: handleDeleteMessage,
    onPin: handlePinMessage,
    onUnpin: handleUnpinMessage,
  }
  const actions = useMemo(
    () => ({
      onReact: (m: Message, emoji: string) => actionsRef.current.onReact(m, emoji),
      onReply: (m: Message) => actionsRef.current.onReply(m),
      onOpenThread: (m: Message) => actionsRef.current.onOpenThread(m),
      onOpenDoc: (key: string) => actionsRef.current.onOpenDoc(key),
      onDecide: (m: Message, decision: "approve" | "reject", code?: string) => actionsRef.current.onDecide(m, decision, code),
      onAddToSchedule: (m: Message) => actionsRef.current.onAddToSchedule(m),
      onEdit: (m: Message, body: string) => actionsRef.current.onEdit(m, body),
      onDelete: (m: Message) => actionsRef.current.onDelete(m),
      onPin: (m: Message) => actionsRef.current.onPin(m),
      onUnpin: (m: Message) => actionsRef.current.onUnpin(m),
    }),
    [],
  )
  const visibleAlerts = state.alerts.filter((a) => !hidden.has(`${a.message_id}-${a.target_id ?? ""}`))

  const activeThreadMeta = activeThreadId ? threads.find((th) => th.id === activeThreadId) ?? null : null
  const threadRoot: Message | null = activeThreadId
    ? messages.find((m) => m.id === activeThreadId) ??
      (activeThreadMeta && activeId
        ? {
            id: activeThreadMeta.id,
            channel_id: activeThreadMeta.channel_id,
            author_id: "",
            author_kind: "human",
            author_name: null,
            body: "",
            reply_to_id: null,
            thread_root_id: null,
            thread_title: activeThreadMeta.title,
            created_at: now instanceof Date ? now.toISOString() : new Date().toISOString(),
            edited_at: null,
            deleted_at: null,
            reactions: [],
            attachments: [],
            approval: null,
          }
        : null)
    : null
  const threadReplies = useMemo(
    () => (threadRoot ? replies.get(threadRoot.id) ?? [] : []),
    [threadRoot, replies],
  )
  const draftKey = threadRoot && activeId ? JSON.stringify([activeId, threadRoot.id]) : null
  const updateThreadDraft = (key: string): React.Dispatch<React.SetStateAction<ComposerDraft>> => (change) => {
    setThreadDrafts((previous) => {
      const current = previous[key] ?? createComposerDraft()
      return { ...previous, [key]: typeof change === "function" ? change(current) : change }
    })
  }
  const updateMainDraft = (channelId: string): React.Dispatch<React.SetStateAction<ComposerDraft>> => (change) => {
    setMainDrafts((previous) => {
      const current = previous[channelId] ?? createComposerDraft()
      return { ...previous, [channelId]: typeof change === "function" ? change(current) : change }
    })
  }
  const handleDropFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const target = resolveDropDraftTarget({
        activeId,
        threadRootId: threadRoot?.id ?? null,
        draftKey,
      })
      if (!target) return
      const arr = Array.from(fileList)
      if (arr.length === 0) return
      const update = target.kind === "thread" ? updateThreadDraft(target.key) : updateMainDraft(target.key)
      update((p) => ({ ...p, error: null, uploading: p.uploading + 1 }))
      try {
        for (const file of arr) {
          const bad = checkAttachment(file.name, file.size, locale)
          if (bad) {
            update((p) => ({ ...p, error: bad }))
            continue
          }
          try {
            const uploaded = await upload(file)
            update((p) => setDraftFiles(p, (prev) => [...prev, uploaded]))
          } catch {
            update((p) => ({ ...p, error: S.sendFailed }))
          }
        }
      } finally {
        update((p) => ({ ...p, uploading: Math.max(0, p.uploading - 1) }))
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeId, threadRoot?.id, draftKey, locale],
  )

  const sideContent =
    panel?.kind === "channel-settings" && activeChannel && activeChannel.kind !== "dm" ? (
      <ChannelSettingsPanel
        key={activeChannel.id}
        channel={activeChannel}
        members={channelMembers}
        isAdmin={activeChannel.my_role === "admin"}
        roles={state.roles?.length ? state.roles : getMentionRoles()}
        onClose={() => setPanel(null)}
        onUpdateChannel={async (patch) => {
          const updated = await updateChannel(activeChannel.id, patch, f)
          setState((s) => ({
            ...s,
            channels: s.channels.map((c) => (c.id === activeChannel.id ? { ...c, ...updated } : c)),
          }))
        }}
        onDeleteChannel={async () => {
          const deletedId = activeChannel.id
          await deleteChannel(deletedId, f)
          const remaining = state.channels.filter((c) => c.id !== deletedId)
          setState((s) => {
            const { [deletedId]: _removed, ...restMessages } = s.messages
            return {
              ...s,
              channels: s.channels.filter((c) => c.id !== deletedId),
              messages: restMessages,
              alerts: s.alerts.filter((a) => a.channel_id !== deletedId),
            }
          })
          setThreads((prev) => prev.filter((x) => x.channel_id !== deletedId))
          setPanel(null)
          if (remaining[0]) selectChannel(remaining[0].id)
          else setActiveId(null)
        }}
        onAddMember={async (input) => {
          await addChannelMember(activeChannel.id, input, f)
          await refreshMembers(activeChannel.id)
        }}
        onRemoveMember={async (memberId) => {
          await removeChannelMember(activeChannel.id, memberId, f)
          await refreshMembers(activeChannel.id)
        }}
      />
    ) : panel?.kind === "workspace" ? (
      <WorkspaceDrawer
        tab={panel.tab}
        onTabChange={(nextTab) => setPanel({ kind: "workspace", tab: nextTab })}
        onClose={() => setPanel(null)}
        onCiteToChat={
          activeId
            ? (markdown) => {
                const updater = draftKey ? updateThreadDraft(draftKey) : updateMainDraft(activeId)
                updater((prev) => setDraftText(prev, appendQuoteToDraft(prev.text, markdown)))
                setComposerFocusSignal((n) => n + 1)
              }
            : undefined
        }
        onQuoteDocToChat={
          activeId
            ? ({ docKey, title, quote }) => {
                const quoteBlock = formatDocQuoteForChat({ docKey, title, quote })
                const updater = draftKey ? updateThreadDraft(draftKey) : updateMainDraft(activeId)
                updater((prev) => setDraftText(prev, appendQuoteToDraft(prev.text, quoteBlock)))
                setComposerFocusSignal((n) => n + 1)
              }
            : undefined
        }
        fetchFn={f}
        expanded={sideExpanded}
        onToggleExpand={toggleSideExpand}
        pendingDecisionsCount={pendingDecisionsCount}
        onOpenDecisionsPopup={() => setDecisionsPopupOpen(true)}
      />
    ) : panel?.kind === "doc" ? (
      <DocPreview
        docKey={panel.key}
        onClose={() => setPanel(null)}
        onNavigateDoc={(nextKey) => setPanel({ kind: "doc", key: nextKey })}
        expanded={sideExpanded}
        onToggleExpand={toggleSideExpand}
        onQuoteToChat={
          activeId
            ? ({ docKey, title, quote }) => {
                const quoteBlock = formatDocQuoteForChat({ docKey, title, quote })
                const updater = draftKey ? updateThreadDraft(draftKey) : updateMainDraft(activeId)
                updater((prev) => setDraftText(prev, appendQuoteToDraft(prev.text, quoteBlock)))
                setComposerFocusSignal((n) => n + 1)
              }
            : undefined
        }
        fetchFn={f}
      />
    ) : panel?.kind === "schedule" ? (
      <ScheduleAddPanel key={panel.message.id} message={panel.message} onClose={() => setPanel(null)} fetchFn={f} />
    ) : null

  const showListOnly = !activeId // 좁은 화면: 채널을 고르기 전에는 목록만
  return (
    <TeamSlugContext.Provider value={teamSlug ?? null}>
    <div
      data-testid="messenger"
      style={
        !embedded && visualViewportBox
          ? { height: `${visualViewportBox.height}px`, top: `${visualViewportBox.top}px` }
          : undefined
      }
      className={
        embedded
          ? "flex h-full w-full min-h-0 flex-col overflow-hidden overscroll-none bg-neutral-950"
          : `${visualViewportBox ? "fixed inset-x-0 top-0" : "max-sm:fixed max-sm:inset-x-0 max-sm:top-0"} flex h-dvh w-full min-h-0 flex-col overflow-hidden overscroll-none bg-neutral-950`
      }
    >
      <AlertBanner
        alerts={visibleAlerts}
        channels={state.channels}
        onOpen={(a) => a.channel_id && selectChannel(a.channel_id, a.message_id)}
        onDismiss={(a) => {
          setHidden((h) => new Set(h).add(`${a.message_id}-${a.target_id ?? ""}`))
          setState((s) => ({
            ...s,
            alerts: s.alerts.filter((item) => item.message_id !== a.message_id || (a.target_id && item.target_id !== a.target_id)),
          }))
          void dismissAlert(a.message_id, a.target_id, f).catch(() => undefined)
        }}
        onDismissAll={() => {
          setState((s) => ({ ...s, alerts: [] }))
          setHidden(new Set())
          void dismissAllAlerts(f).catch(() => undefined)
        }}
      />
      <div className="flex min-h-0 flex-1">
        <aside
          data-testid="messenger-sidebar"
          className={`relative ${showListOnly ? "flex w-full" : "hidden"} sm:flex sm:w-60 shrink-0 flex-col border-r border-neutral-800 bg-neutral-950 min-h-0`}
        >
          <div className="flex items-center justify-between gap-1.5 px-3 py-2.5 border-b border-neutral-800/60">
            <button
              type="button"
              data-testid="messenger-sidebar-brand-icon"
              aria-label={S.title}
              title={S.title}
              onClick={() => {
                setPanel(null)
                if (typeof window !== "undefined" && window.innerWidth < 640) {
                  setActiveId(null)
                }
              }}
              className="inline-flex items-center justify-center shrink-0 rounded-md hover:opacity-85 transition-opacity"
            >
              <img
                src="/icons/icon-192.png"
                alt={S.title}
                className="h-6 w-6 rounded-md object-contain"
              />
            </button>
            <div data-testid="messenger-sidebar-actions" className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="mobile-sidebar-approval-badge-btn"
                title={t("nav.reviewTitle")}
                aria-label={t("nav.reviewTitle")}
                onClick={() => setDecisionsPopupOpen(true)}
                className={`sm:hidden h-7 inline-flex items-center justify-center gap-1 rounded-md border px-1.5 text-xs font-medium transition-colors ${
                  pendingDecisionsCount > 0
                    ? "border-amber-600/70 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                    : "border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white"
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                {pendingDecisionsCount > 0 && (
                  <span className="font-bold tabular-nums">{pendingDecisionsCount}</span>
                )}
              </button>
              <button
                type="button"
                data-testid="mobile-sidebar-workspace-btn"
                title={t("msg.workspaceToggle")}
                aria-label={t("msg.workspaceToggle")}
                onClick={() => setPanel({ kind: "workspace", tab: "docs" })}
                className="relative sm:hidden w-7 h-7 inline-flex items-center justify-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white transition-colors"
              >
                <PanelRight className="w-3.5 h-3.5 shrink-0" />
              </button>
              <button
                type="button"
                data-testid="new-channel-btn"
                title={t("msg.newChannel")}
                aria-label={t("msg.newChannel")}
                onClick={() => {
                  setShowCreateChannel((v) => !v)
                  setShowCreateDm(false)
                  setGroupsOpen(false)
                  setAvatarSettingsOpen(false)
                }}
                className="w-7 h-7 inline-flex items-center justify-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white transition-colors"
              >
                <Plus className="w-3.5 h-3.5 shrink-0" />
              </button>
              <button
                type="button"
                data-testid="new-dm-btn"
                title={t("msg.newDm")}
                aria-label={t("msg.newDm")}
                onClick={() => {
                  setShowCreateDm((v) => !v)
                  setShowCreateChannel(false)
                  setGroupsOpen(false)
                  setAvatarSettingsOpen(false)
                }}
                className="w-7 h-7 inline-flex items-center justify-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white transition-colors"
              >
                <MessageSquarePlus className="w-3.5 h-3.5 shrink-0" />
              </button>
              <a
                href="/messages/groups"
                data-testid="groups-settings-btn"
                title={t("msg.groups")}
                aria-label={t("msg.groups")}
                className="w-7 h-7 inline-flex items-center justify-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white transition-colors"
              >
                <Users className="w-3.5 h-3.5 shrink-0" />
              </a>
              <button
                type="button"
                data-testid="avatar-settings-btn"
                title={S.avatarSettings}
                aria-label={S.avatarSettings}
                onClick={() => {
                  setAvatarSettingsOpen(true)
                  setShowCreateDm(false)
                  setShowCreateChannel(false)
                  setGroupsOpen(false)
                }}
                className="w-7 h-7 inline-flex items-center justify-center rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white transition-colors"
              >
                <Smile className="w-3.5 h-3.5 shrink-0" />
              </button>
              {(() => {
                const notifyLabel =
                  notifyPermission === "granted"
                    ? t("msg.notifyEnabled")
                    : notifyPermission === "denied"
                      ? t("msg.notifyBlocked")
                      : t("msg.notifyEnable")
                return (
                  <button
                    type="button"
                    data-testid="messenger-notify-btn"
                    onClick={() => void handleEnableNotifications()}
                    disabled={notifyPermission === "denied" || notifyBusy}
                    title={notifyLabel}
                    aria-label={notifyLabel}
                    className={`w-7 h-7 inline-flex items-center justify-center rounded-md border transition-colors ${
                      notifyPermission === "granted"
                        ? "border-emerald-700/70 bg-emerald-950/60 text-emerald-300"
                        : notifyPermission === "denied"
                          ? "border-neutral-800 bg-neutral-900/60 text-neutral-500 cursor-not-allowed"
                          : "border-neutral-700 bg-neutral-900 text-neutral-200 hover:bg-neutral-800 hover:text-white"
                    }`}
                  >
                    {notifyPermission === "denied" ? (
                      <BellOff className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <Bell className="w-3.5 h-3.5 shrink-0" />
                    )}
                  </button>
                )
              })()}
              <MessengerSettingsButton
                compact
                canInstallPwa={Boolean(installPrompt)}
                onInstallApp={() => void handleInstallPwa()}
              />
            </div>
          </div>
          {showCreateDm && (
            <form data-testid="create-dm-form" onSubmit={handleCreateDm} className="mx-2 my-2 space-y-2 rounded-md border border-neutral-800 bg-neutral-900/60 p-2">
              <div className="text-[0.6875rem] font-semibold text-neutral-400">{t("msg.directMessage")}</div>
              <input
                type="text"
                data-testid="create-dm-peer-id"
                value={newDmPeerId}
                onChange={(e) => setNewDmPeerId(e.target.value)}
                placeholder={t("msg.dmPeerPlaceholder")}
                className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
              />
              {createDmError && <p className="text-[0.6875rem] text-red-300">{createDmError}</p>}
              <div className="flex items-center gap-1.5">
                <button type="submit" data-testid="create-dm-submit" className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500">
                  {t("msg.openDm")}
                </button>
                <button type="button" onClick={() => setShowCreateDm(false)} className="rounded px-2 py-1 text-xs text-neutral-400 hover:text-white">
                  {S.cancel}
                </button>
              </div>
            </form>
          )}
          {showCreateChannel && (
            <form data-testid="create-channel-form" onSubmit={handleCreateChannel} className="mx-2 my-2 space-y-2 rounded-md border border-neutral-800 bg-neutral-900/60 p-2">
              <input
                type="text"
                data-testid="create-channel-name"
                value={newChannelName}
                onChange={(e) => setNewChannelName(e.target.value)}
                placeholder={t("msg.channelName")}
                className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
              />
              <select
                data-testid="create-channel-visibility"
                value={newChannelVisibility}
                onChange={(e) => setNewChannelVisibility(e.target.value as ChannelVisibility)}
                className="w-full rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
              >
                <option value="public">{t("msg.visibilityPublic")}</option>
                <option value="private">{t("msg.visibilityPrivate")}</option>
              </select>
              {createChannelError && <p className="text-[0.6875rem] text-red-300">{createChannelError}</p>}
              <div className="flex items-center gap-1.5">
                <button type="submit" data-testid="create-channel-submit" className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500">
                  {t("msg.create")}
                </button>
                <button type="button" onClick={() => setShowCreateChannel(false)} className="rounded px-2 py-1 text-xs text-neutral-400 hover:text-white">
                  {S.cancel}
                </button>
              </div>
            </form>
          )}
          <div className="border-b border-neutral-800/70 px-2 py-1.5">
            <button
              type="button"
              data-testid="mentions-inbox-btn"
              aria-expanded={mentionsOpen}
              onClick={() => void handleToggleMentions()}
              className="flex w-full items-center gap-1.5 rounded-md border border-neutral-800 bg-neutral-900/60 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white whitespace-nowrap"
            >
              <AtSign className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
              <span className="truncate">{t("msg.mentionsBtn")}</span>
              <span className="ml-auto flex items-center gap-1.5 shrink-0">
                {Math.max(totalUnreadMentions, unreadMentionsCount) > 0 && (
                  <span
                    data-testid="mentions-inbox-badge"
                    className="min-w-4 px-1 rounded-full bg-rose-600 text-white text-[0.625rem] leading-4 text-center font-semibold"
                  >
                    {Math.max(totalUnreadMentions, unreadMentionsCount) > 99
                      ? "99+"
                      : Math.max(totalUnreadMentions, unreadMentionsCount)}
                  </span>
                )}
                {mentionsOpen ? (
                  <ChevronDown className="w-3.5 h-3.5 text-neutral-400" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-400" />
                )}
              </span>
            </button>
            {mentionsOpen && (
              <div
                data-testid="mentions-inbox-panel"
                className="mt-1.5 max-h-60 overflow-y-auto rounded-md border border-neutral-800 bg-neutral-950/90"
              >
                <div className="flex items-center justify-between gap-2 border-b border-neutral-800 px-2.5 py-1.5 text-xs text-neutral-400">
                  <span className="truncate">{t("msg.myMentions", { count: mentions.length })}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-testid="mentions-clear-btn"
                      disabled={mentions.length === 0}
                      onClick={() => void handleClearMentions()}
                      className="rounded px-1.5 py-0.5 text-[0.6875rem] text-neutral-400 hover:bg-neutral-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {t("msg.mentionsClear")}
                    </button>
                    <button type="button" onClick={() => setMentionsOpen(false)} className="text-neutral-500 hover:text-white">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                {mentionsError && <p className="px-2.5 py-2 text-xs text-red-300">{mentionsError}</p>}
                {!mentionsError && mentions.length === 0 && (
                  <p className="px-2.5 py-3 text-xs text-neutral-500">{t("msg.mentionsEmpty")}</p>
                )}
                <ul className="divide-y divide-neutral-800">
                  {mentions.map((item) => (
                    <li key={item.message_id}>
                      <button
                        type="button"
                        data-testid="mention-inbox-item"
                        onClick={() => {
                          if (item.unread) {
                            setMentions((prev) => markChannelMentionsReadInList(prev, item.channel_id, item.thread_root_id))
                            setUnreadMentionsCount((c) => Math.max(0, c - 1))
                          }
                          selectChannel(item.channel_id, item.message_id)
                          void refreshChannels()
                          syncUnreadMentionsCount()
                        }}
                        className="w-full px-2.5 py-2 text-left hover:bg-neutral-900"
                      >
                        <div className="flex items-center justify-between text-[0.6875rem] text-neutral-500">
                          <span className="truncate font-medium text-neutral-300">{item.author}</span>
                          <span className="truncate">
                            {resolveMentionChannelLabel(item.channel_id, state.channels)}
                            {item.unread ? t("msg.unreadSuffix") : ""}
                          </span>
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-xs text-neutral-200">{item.body}</div>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div ref={sidebarScrollRef} className="relative min-h-0 flex-1 overflow-y-auto">
            {channelsError && <p className="px-3 py-2 text-xs text-red-300">{S.channelsFailed}</p>}
            <ChannelList
              channels={state.channels}
              activeId={activeId}
              onSelect={(c) => selectChannel(c)}
              avatars={avatars}
              threads={threads}
              roles={state.roles?.length ? state.roles : getMentionRoles()}
              activeThreadId={activeThreadId}
              threadUnreadByRoot={state.threadUnreadByRoot}
              highlightedUnreadKey={highlightedUnreadTargetKey}
              onSelectThread={selectSidebarThread}
              onReorder={(nextChannels, order) => {
                setState((s) => ({ ...s, channels: nextChannels }))
                void reorderChannels(order, f).catch(() => {})
              }}
              assistantRoleId={assistantRoleId}
              pinnedAssistantId={pinnedAssistantId}
              viewerId={effectiveViewerId}
              onTogglePinAssistantDm={togglePinAssistantDm}
              onStartDm={(peerId) => {
                void openDm(peerId, f).then((dm) => {
                  setState((s) => ({
                    ...s,
                    channels: s.channels.some((c) => c.id === dm.id) ? s.channels : [...s.channels, dm],
                  }))
                  selectChannel(dm)
                }).catch(() => undefined)
              }}
            />
          </div>
          {installPrompt && (
            <div
              data-testid="sidebar-pwa-footer"
              className="shrink-0 border-t border-neutral-800/70 px-2 py-2"
            >
              <button
                type="button"
                data-testid="pwa-install-btn"
                onClick={() => void handleInstallPwa()}
                title={t("msg.installApp")}
                aria-label={t("msg.installApp")}
                className="flex w-full h-8 items-center justify-center gap-1.5 rounded-md border border-blue-700/70 bg-blue-950/60 px-2.5 text-xs font-medium text-blue-200 hover:bg-blue-900/70 hover:text-white transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>{t("msg.installApp")}</span>
              </button>
            </div>
          )}
          {(() => {
            const unreadTargets = collectUnreadSidebarTargets(
              state.channels,
              threads,
              {},
              state.threadUnreadByRoot,
            )
            if (unreadTargets.length === 0) return null
            const jumpTo = (dir: "prev" | "next") => {
              const nextIdx = stepUnreadIndex(unreadJumpIdx, unreadTargets.length, dir)
              setUnreadJumpIdx(nextIdx)
              const target = unreadTargets[nextIdx]
              if (!target || typeof document === "undefined") return
              if (highlightTimerRef.current !== null) {
                clearTimeout(highlightTimerRef.current)
                highlightTimerRef.current = null
              }
              const highlightKey = `${target.kind}:${target.id}`
              setHighlightedUnreadTargetKey(highlightKey)
              highlightTimerRef.current = setTimeout(() => {
                setHighlightedUnreadTargetKey(null)
                highlightTimerRef.current = null
              }, 2000)
              const selector = unreadTargetSelector(target)
              const focusTarget = () => {
                const el = sidebarScrollRef.current?.querySelector(selector) as HTMLElement | null
                if (el) {
                  el.scrollIntoView({ behavior: "smooth", block: "center" })
                  el.focus?.()
                }
              }
              if (target.kind === "thread" && !sidebarScrollRef.current?.querySelector(selector)) {
                const toggleBtn = sidebarScrollRef.current?.querySelector(
                  `[data-testid="channel-threads-toggle-${target.channelId}"]`,
                ) as HTMLButtonElement | null
                if (toggleBtn && toggleBtn.getAttribute("aria-expanded") === "false") {
                  toggleBtn.click()
                  if (typeof requestAnimationFrame === "function") {
                    requestAnimationFrame(focusTarget)
                  } else {
                    focusTarget()
                  }
                  return
                }
              }
              focusTarget()
            }
            return (
              <div
                data-testid="unread-jump-controls"
                className={`pointer-events-auto absolute ${installPrompt ? "bottom-28" : "bottom-14"} right-3 z-20 flex flex-col items-center gap-1 rounded-full border border-blue-500/70 bg-neutral-900/95 p-1 shadow-lg shadow-black/40`}
              >
                <span
                  data-testid="unread-jump-count"
                  aria-label={t("msg.unreadJumpCountLabel", { count: unreadTargets.length > 99 ? "99+" : unreadTargets.length })}
                  className="inline-flex min-w-6 items-center justify-center rounded-full bg-blue-600 px-1.5 py-0.5 text-center text-[0.6875rem] font-bold leading-4 text-white"
                >
                  {unreadTargets.length > 99 ? "99+" : unreadTargets.length}
                </span>
                <button
                  type="button"
                  data-testid="unread-jump-prev"
                  title={t("msg.unreadJumpPrev")}
                  aria-label={t("msg.unreadJumpPrev")}
                  onClick={() => jumpTo("prev")}
                  className="inline-flex h-11 w-11 min-h-[44px] min-w-[44px] sm:h-8 sm:w-8 sm:min-h-[32px] sm:min-w-[32px] items-center justify-center rounded-full text-blue-100 hover:bg-blue-900/60 hover:text-white active:bg-blue-800/70"
                >
                  <ChevronUp className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  data-testid="unread-jump-next"
                  title={t("msg.unreadJumpNext")}
                  aria-label={t("msg.unreadJumpNext")}
                  onClick={() => jumpTo("next")}
                  className="inline-flex h-11 w-11 min-h-[44px] min-w-[44px] sm:h-8 sm:w-8 sm:min-h-[32px] sm:min-w-[32px] items-center justify-center rounded-full text-blue-100 hover:bg-blue-900/60 hover:text-white active:bg-blue-800/70"
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
              </div>
            )
          })()}
          <div className="shrink-0 border-t border-neutral-800/80 px-2 py-2">
            <a
              href="/messages/groups"
              data-testid="sidebar-groups-nav-link"
              className="flex w-full items-center gap-2 rounded-md border border-neutral-800 bg-neutral-900/60 px-2.5 py-1.5 text-xs font-medium text-neutral-200 hover:bg-neutral-800 hover:text-white transition-colors"
            >
              <Users className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
              <span className="truncate">{t("nav.groups")}</span>
              {groups.length > 0 && (
                <span
                  data-testid="sidebar-groups-count"
                  className="ml-auto min-w-5 rounded-full bg-neutral-800 px-1.5 py-0.5 text-center text-[0.625rem] font-semibold text-neutral-200"
                >
                  {groups.length}
                </span>
              )}
            </a>
          </div>
        </aside>

        <section
          data-testid="messenger-main"
          className={`relative ${showListOnly ? "hidden sm:flex" : "flex"} min-w-0 flex-1 flex-col min-h-0`}
          onDragEnter={(e) => {
            if (!activeChannel || !hasDraggedFiles(e.dataTransfer)) return
            e.preventDefault()
            dragDepthRef.current += 1
            setDragActive(true)
          }}
          onDragOver={(e) => {
            if (!activeChannel || !hasDraggedFiles(e.dataTransfer)) return
            e.preventDefault()
            e.dataTransfer.dropEffect = "copy"
          }}
          onDragLeave={(e) => {
            if (!activeChannel) return
            e.preventDefault()
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
            if (dragDepthRef.current === 0) setDragActive(false)
          }}
          onDrop={(e) => {
            if (!activeChannel) return
            const files = extractDroppedFiles(e.dataTransfer)
            if (!hasDraggedFiles(e.dataTransfer) && files.length === 0) return
            e.preventDefault()
            e.stopPropagation()
            dragDepthRef.current = 0
            setDragActive(false)
            if (files.length > 0) {
              void handleDropFiles(files)
            }
          }}
        >
          {dragActive && activeChannel && (
            <div
              data-testid="messenger-dropzone-overlay"
              className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-neutral-950/80 backdrop-blur-xs border-2 border-dashed border-blue-500/80 rounded-lg m-2"
            >
              <div className="flex flex-col items-center gap-2 text-blue-300">
                <Upload className="w-8 h-8" />
                <span className="text-sm font-medium">{t("msg.dropFilesToAttach")}</span>
              </div>
            </div>
          )}
          {threadRoot && activeChannel && draftKey ? (
            <ThreadMainView
              key={threadRoot.id}
              threadRoot={threadRoot}
              threadReplies={threadReplies}
              activeChannel={activeChannel}
              focusId={focusId}
              now={now}
              avatars={avatars}
              actions={actions}
              channels={state.channels}
              viewerId={effectiveViewerId}
              messageById={messageById}
              onJumpToMessage={(id) => {
                setFocusId(id)
                if (activeId) writeUrl(messagesHref(activeId, id))
              }}
              onOpenDm={(peerId) => {
                void openDm(peerId, f).then((dm) => {
                  setState((s) => ({
                    ...s,
                    channels: s.channels.some((c) => c.id === dm.id) ? s.channels : [...s.channels, dm],
                  }))
                  selectChannel(dm)
                }).catch(() => undefined)
              }}
              onOpenAvatarSettings={() => setAvatarSettingsOpen(true)}
              onBackToChannel={() => {
                if (focusId && threadRoot && focusId === threadRoot.id) {
                  setFocusId(null)
                  if (activeId) writeUrl(messagesHref(activeId, null))
                }
                setActiveThreadId(null)
                setReplyTarget(null)
                armChannelBottomScroll()
              }}
              onBackToList={() => {
                setActiveId(null)
                setActiveThreadId(null)
                writeUrl("/messages")
              }}
              draftControl={{ draft: threadDrafts[draftKey] ?? createComposerDraft(), update: updateThreadDraft(draftKey) }}
              replyTo={replyTarget}
              onCancelReply={() => setReplyTarget(null)}
              focusSignal={composerFocusSignal}
              sentHistory={sentHistory}
              onSend={async (body, ids, txnId) => {
                const res = await send(body, ids, { threadRootId: threadRoot.id, replyToId: replyTarget?.id ?? null, txnId })
                setReplyTarget(null)
                return res
              }}
              onUpload={upload}
              onOpenHandsFree={openHandsFree}
              voiceRecordSignal={voiceRecordSignal}
              mentionPeople={mentionPeople}
              roles={state.roles?.length ? state.roles : getMentionRoles()}
              threadOwnerAgentId={threads.find((th) => th.id === threadRoot.id)?.owner_agent_id ?? null}
              onUpdateThreadOwner={async (ownerAgentId) => {
                const res = await updateChannelThread(activeChannel.id, threadRoot.id, { owner_agent_id: ownerAgentId }, f)
                setThreads((prev) => prev.map((x) => (x.id === res.thread.id ? { ...x, ...res.thread } : x)))
              }}
              onRenameThread={async (title) => {
                const res = await updateChannelThread(activeChannel.id, threadRoot.id, { title }, f)
                setThreads((prev) => prev.map((x) => (x.id === res.thread.id ? { ...x, ...res.thread } : x)))
                setState((s) => {
                  const list = s.messages[activeChannel.id]
                  if (!list) return s
                  return {
                    ...s,
                    messages: {
                      ...s.messages,
                      [activeChannel.id]: list.map((m) => (m.id === threadRoot.id ? { ...m, thread_title: res.thread.title } : m)),
                    },
                  }
                })
              }}
              onDeleteThread={async () => {
                await deleteChannelThread(activeChannel.id, threadRoot.id, f)
                setThreads((prev) => prev.filter((x) => x.id !== threadRoot.id))
                setState((s) => applyStreamEvent(s, "thread_deleted", { id: threadRoot.id, channel_id: activeChannel.id }, { activeChannelId: activeChannel.id }).state)
                setActiveThreadId(null)
                setReplyTarget(null)
              }}
              workspaceOpen={panel?.kind === "workspace"}
              onToggleWorkspace={() => setPanel((prev) => (prev?.kind === "workspace" ? null : { kind: "workspace", tab: "docs" }))}
              pendingDecisionsCount={pendingDecisionsCount}
              onOpenDecisionsPopup={() => setDecisionsPopupOpen(true)}
              otherUnreadCount={otherUnreadTargets.length}
              onJumpNextUnread={jumpToNextUnread}
              mentionsOpen={mentionsOpen}
              totalUnreadMentions={totalUnreadMentions}
              onOpenMentions={() => void handleToggleMentions()}
            />
          ) : (
            <>
          <header className="flex items-center gap-2 border-b border-neutral-800 px-3 sm:px-4 h-11 shrink-0">
            <button
              type="button"
              data-testid="messenger-back"
              aria-label={S.backToList}
              onClick={() => {
                setActiveId(null)
                setActiveThreadId(null)
                writeUrl("/messages")
              }}
              className="sm:hidden -ml-1 p-1 rounded-md text-neutral-400 hover:text-white"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <h1 data-testid="messenger-channel-title" className="min-w-0 truncate text-sm font-semibold text-neutral-100">
              {activeChannel ? channelLabel(activeChannel) : ""}
            </h1>
            {activeChannel && activeChannel.kind !== "dm" && (() => {
              const availableRoles = state.roles?.length ? state.roles : getMentionRoles()
              const ownerRole = activeChannel.owner_agent_id
                ? availableRoles.find((r) => r.id === activeChannel.owner_agent_id)
                : undefined
              const ownerName = ownerRole?.label || activeChannel.owner_agent_id || null
              if (!ownerName) return null
              const openSettings = () => setPanel((p) => (p?.kind === "channel-settings" ? null : { kind: "channel-settings" }))
              return (
                <button
                  type="button"
                  data-testid="chat-header-owner"
                  onClick={openSettings}
                  className="hidden sm:inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md border border-blue-800/80 bg-blue-950/60 px-2 py-0.5 text-[0.6875rem] text-blue-200 hover:bg-blue-900/60 hover:text-white"
                >
                  {t("msg.channelOwnerBadge", { name: ownerName })}
                </button>
              )
            })()}
            <div className="relative ml-auto flex items-center gap-1.5 shrink-0">
              {otherUnreadTargets.length > 0 && (
                <button
                  type="button"
                  data-testid="mobile-next-unread-btn"
                  aria-label={t("msg.unreadJumpNextChannel", { count: otherUnreadTargets.length > 99 ? "99+" : otherUnreadTargets.length })}
                  title={t("msg.unreadJumpNextChannel", { count: otherUnreadTargets.length > 99 ? "99+" : otherUnreadTargets.length })}
                  onClick={jumpToNextUnread}
                  className="inline-flex sm:hidden items-center gap-1 h-8 px-2 rounded-full bg-blue-600 text-white text-[0.75rem] font-semibold hover:bg-blue-500 active:bg-blue-700 shrink-0 whitespace-nowrap"
                >
                  {t("msg.unreadJumpNextChannel", { count: otherUnreadTargets.length > 99 ? "99+" : otherUnreadTargets.length })}
                  <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                </button>
              )}
              <button
                type="button"
                data-testid="messenger-approval-badge-btn"
                aria-label={t("nav.reviewTitle")}
                title={t("nav.reviewTitle")}
                onClick={() => setDecisionsPopupOpen(true)}
                className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md border h-7 px-2 text-xs font-medium transition-colors ${
                  pendingDecisionsCount > 0
                    ? "border-amber-600/70 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                    : "border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white"
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                {pendingDecisionsCount > 0 && (
                  <span className="font-bold tabular-nums">{pendingDecisionsCount}</span>
                )}
              </button>
              <button
                type="button"
                data-testid="workspace-drawer-toggle"
                aria-pressed={panel?.kind === "workspace"}
                aria-label={t("msg.workspaceToggle")}
                title={t("msg.workspaceToggle")}
                onClick={() => setPanel((prev) => (prev?.kind === "workspace" ? null : { kind: "workspace", tab: "docs" }))}
                className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                  panel?.kind === "workspace"
                    ? "border-neutral-600 bg-neutral-800 text-white"
                    : "border-neutral-800 bg-neutral-900/60 text-neutral-300 hover:bg-neutral-800 hover:text-white"
                }`}
              >
                <PanelRight className="w-3.5 h-3.5 shrink-0" />
                <span className="sr-only">{t("msg.workspaceToggle")}</span>
              </button>
              <form data-testid="message-search-form" onSubmit={handleSearch} className="hidden sm:flex relative items-center">
                <Search className="pointer-events-none absolute left-2 w-3.5 h-3.5 text-neutral-500" />
                <input
                  type="search"
                  data-testid="message-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t("msg.searchPlaceholder")}
                  className="w-36 sm:w-52 rounded-md border border-neutral-800 bg-neutral-900 pl-7 pr-2 py-1 text-xs text-neutral-100 placeholder:text-neutral-500 focus:border-neutral-600 focus:outline-none"
                />
              </form>
              <button
                type="button"
                data-testid="mobile-header-more-btn"
                aria-label={t("msg.moreOptions")}
                aria-expanded={mobileMoreOpen}
                onClick={() => setMobileMoreOpen((v) => !v)}
                className="inline-flex items-center justify-center whitespace-nowrap shrink-0 rounded-md border border-neutral-800 bg-neutral-900/60 p-1.5 text-neutral-300 hover:bg-neutral-800 hover:text-white"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
              <div className="sm:hidden">
                <MessengerSettingsButton
                  canInstallPwa={Boolean(installPrompt)}
                  onInstallApp={() => void handleInstallPwa()}
                />
              </div>
              {mobileMoreOpen && (
                <div
                  data-testid="mobile-header-more-menu"
                  role="menu"
                  className="absolute right-0 top-9 z-40 w-48 rounded-md border border-neutral-700 bg-neutral-950 py-1 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPanel((prev) => (prev?.kind === "workspace" ? null : { kind: "workspace", tab: "docs" }))
                      setMobileMoreOpen(false)
                    }}
                    className="sm:hidden flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                  >
                    <PanelRight className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                    <span>{t("msg.workspaceToggle")}</span>
                  </button>
                  {activeChannel && activeChannel.kind !== "dm" && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="create-thread-btn"
                        onClick={() => {
                          setShowCreateThread((v) => !v)
                          setCreateThreadError(null)
                          setMobileMoreOpen(false)
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                      >
                        <MessageSquarePlus className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                        <span>{t("msg.newThread")}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="channel-settings-btn"
                        onClick={() => {
                          setPanel((p) => (p?.kind === "channel-settings" ? null : { kind: "channel-settings" }))
                          setMobileMoreOpen(false)
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-900"
                      >
                        <Settings className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
                        <span>{t("msg.membersAndSettings")}</span>
                      </button>
                    </>
                  )}
                </div>
              )}
              {searchOpen && (
                <div
                  data-testid="message-search-results"
                  className="absolute right-0 top-9 z-40 w-80 max-h-80 overflow-y-auto rounded-md border border-neutral-700 bg-neutral-950 shadow-xl"
                >
                  <div className="flex items-center justify-between border-b border-neutral-800 px-2.5 py-1.5 text-xs text-neutral-400">
                    <span>{t("msg.searchResults", { count: searchResults.length })}</span>
                    <button type="button" onClick={() => setSearchOpen(false)} className="text-neutral-500 hover:text-white">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {searchError && <p className="px-2.5 py-2 text-xs text-red-300">{searchError}</p>}
                  {!searchError && searchResults.length === 0 && (
                    <p className="px-2.5 py-3 text-xs text-neutral-500">{t("msg.searchEmpty")}</p>
                  )}
                  <ul className="divide-y divide-neutral-800">
                    {searchResults.map((item) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          data-testid="message-search-result-item"
                          onClick={() => {
                            selectChannel(item.channel_id, item.id)
                            setSearchOpen(false)
                          }}
                          className="w-full px-2.5 py-2 text-left hover:bg-neutral-900"
                        >
                          <div className="flex items-center justify-between text-[0.6875rem] text-neutral-500">
                            <span className="truncate font-medium text-neutral-300">{item.author}</span>
                            <span className="truncate">{item.channel_id}</span>
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-xs text-neutral-200">{item.body}</div>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <span
                data-testid="messenger-stream-status"
                title={status === "live" ? S.live : S.reconnecting}
                aria-label={status === "live" ? S.live : S.reconnecting}
                className="inline-flex items-center justify-center shrink-0 p-1"
              >
                <span className={`w-2 h-2 rounded-full ${status === "live" ? "bg-emerald-500" : "bg-amber-400 animate-pulse"}`} />
              </span>
            </div>
          </header>
          {showCreateThread && activeChannel && activeChannel.kind !== "dm" && (
            <form
              data-testid="create-thread-form"
              onSubmit={handleCreateThread}
              className="border-b border-neutral-800 bg-neutral-900/70 px-4 py-3 space-y-2 shrink-0"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-neutral-200">{t("msg.createThreadTitle")}</span>
                <button
                  type="button"
                  data-testid="create-thread-cancel"
                  onClick={() => setShowCreateThread(false)}
                  className="text-xs text-neutral-400 hover:text-white"
                >
                  {S.cancel}
                </button>
              </div>
              <input
                type="text"
                data-testid="create-thread-title"
                value={newThreadTitle}
                onChange={(e) => setNewThreadTitle(e.target.value)}
                placeholder={t("msg.threadTitlePlaceholder")}
                maxLength={120}
                className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-sm text-neutral-100 placeholder:text-neutral-500 focus:border-blue-500 focus:outline-none"
              />
              <textarea
                data-testid="create-thread-body"
                value={newThreadBody}
                onChange={(e) => setNewThreadBody(e.target.value)}
                placeholder={t("msg.threadBodyPlaceholder")}
                rows={2}
                className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-sm text-neutral-100 placeholder:text-neutral-500 focus:border-blue-500 focus:outline-none"
              />
              <select
                data-testid="create-thread-owner"
                aria-label={t("msg.threadOwnerLabel")}
                value={newThreadOwner}
                onChange={(e) => setNewThreadOwner(e.target.value)}
                className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100 focus:border-blue-500 focus:outline-none"
              >
                <option value="">{t("msg.threadOwnerInherit")}</option>
                {(state.roles?.length ? state.roles : getMentionRoles()).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label ? `${r.label} (@${r.id})` : `@${r.id}`}
                  </option>
                ))}
              </select>
              {createThreadError && (
                <p className="text-xs text-red-400">{createThreadError}</p>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  data-testid="create-thread-submit"
                  disabled={creatingThread}
                  className="rounded-md bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  {t("msg.threadCreateSubmit")}
                </button>
                <button
                  type="button"
                  onClick={() => setShowCreateThread(false)}
                  className="rounded-md px-2.5 py-1 text-xs text-neutral-400 hover:text-white"
                >
                  {S.cancel}
                </button>
              </div>
            </form>
          )}

          {pins.length > 0 && (
            <div
              data-testid="pinned-messages-bar"
              className="flex items-center gap-2 border-b border-neutral-800 bg-neutral-900/70 px-3 sm:px-4 py-1.5 text-xs text-neutral-300"
            >
              <Pin className="w-3.5 h-3.5 shrink-0 text-amber-400" />
              <span className="shrink-0 font-semibold text-amber-300">{t("msg.pinnedCount", { count: pins.length })}</span>
              <button
                type="button"
                onClick={() => activeId && selectChannel(activeId, pins[0].message_id)}
                className="min-w-0 flex-1 truncate text-left text-neutral-200 hover:text-white"
              >
                <span className="mr-1.5 font-medium text-neutral-400">{pins[0].author}:</span>
                {pins[0].body}
              </button>
            </div>
          )}

          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={listRef}
              data-testid="message-list"
              onScroll={(e) => {
                if (
                  shouldIgnoreScrollEvent({
                    pendingChannelScroll: pendingChannelBottomRef.current,
                    nowMs: Date.now(),
                    lockUntilMs: scrollLockUntilRef.current,
                  })
                ) {
                  return
                }
                const el = e.currentTarget
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
                stickRef.current = nearBottom
                if (atBottomRef.current !== nearBottom) {
                  atBottomRef.current = nearBottom
                  setAtBottom(nearBottom)
                }
              }}
              className="min-h-0 flex-1 overflow-y-auto py-2"
            >
              <div ref={contentRef}>
              {activeId && hasMore[activeId] && (
                <div className="flex justify-center py-1">
                  <button type="button" onClick={loadOlder} className="px-3 py-1 rounded-md text-xs text-neutral-400 hover:text-white hover:bg-neutral-900">
                    {S.loadMore}
                  </button>
                </div>
              )}
              {loadState === "loading" && messages.length === 0 && <p className="px-4 py-6 text-sm text-neutral-400">{S.loading}</p>}
              {loadState === "error" && <p className="px-4 py-2 text-sm text-red-300">{S.loadFailed}</p>}
              {loadState !== "loading" && activeId && messages.length === 0 && loadState !== "error" && (
                <p className="px-4 py-6 text-sm text-neutral-500">{S.empty}</p>
              )}
              {roots.map((m) => (
                <MessageItem
                  key={m.id}
                  message={m}
                  avatar={avatars[avatarKey(m.author_kind, m.author_id)] ?? null}
                  channels={state.channels}
                  roles={state.roles?.length ? state.roles : getMentionRoles()}
                  onOpenDm={(peerId) => {
                    void openDm(peerId, f).then((dm) => {
                      setState((s) => ({
                        ...s,
                        channels: s.channels.some((c) => c.id === dm.id) ? s.channels : [...s.channels, dm],
                      }))
                      selectChannel(dm)
                    }).catch(() => undefined)
                  }}
                  onOpenAvatarSettings={() => setAvatarSettingsOpen(true)}
                  viewerId={effectiveViewerId}
                  isChannelAdmin={activeChannel?.my_role === "admin"}
                  canPin={
                    activeChannel?.kind === "dm" ||
                    activeChannel?.my_role === "admin" ||
                    Boolean(effectiveViewerId && m.author_id === effectiveViewerId && m.author_kind === "human")
                  }
                  isPinned={pinnedIds.has(m.id)}
                  now={now}
                  replyCount={replies.get(m.id)?.length ?? 0}
                  replyParent={m.reply_to_id && !m.thread_root_id ? messageById.get(m.reply_to_id) ?? null : null}
                  onJumpToMessage={(id) => {
                    setFocusId(id)
                    if (activeId) writeUrl(messagesHref(activeId, id))
                  }}
                  highlighted={m.id === focusId}
                  {...actions}
                />
              ))}
              </div>
            </div>
            {!atBottom && (
              <button
                type="button"
                data-testid="jump-to-bottom-btn"
                aria-label={S.jumpToBottom}
                onClick={() => {
                  stickRef.current = true
                  setAtBottom(true)
                  scrollContainerToBottom(listRef.current)
                }}
                className="absolute bottom-3 right-4 z-20 inline-flex items-center gap-1 rounded-full border border-neutral-700 bg-neutral-900/95 px-3 py-1.5 text-xs font-medium text-neutral-100 shadow-lg hover:bg-neutral-800"
              >
                <ArrowDown className="w-3.5 h-3.5" />
                <span>{S.jumpToBottom}</span>
              </button>
            )}
          </div>

          {activeChannel && (
            <Composer
              key={activeChannel.id}
              placeholder={S.placeholder(channelLabel(activeChannel).replace("# ", "#"))}
              replyTo={replyTarget}
              onCancelReply={() => setReplyTarget(null)}
              mentionPeople={mentionPeople}
              draftControl={{ draft: mainDrafts[activeChannel.id] ?? createComposerDraft(), update: updateMainDraft(activeChannel.id) }}
              focusSignal={composerFocusSignal}
              sentHistory={sentHistory}
              onSend={async (body, ids, txnId) => {
                const res = await send(body, ids, { replyToId: replyTarget?.id ?? null, txnId })
                setReplyTarget(null)
                return res
              }}
              onUpload={upload}
              onOpenHandsFree={openHandsFree}
              voiceRecordSignal={voiceRecordSignal}
            />
          )}
            </>
          )}
        </section>

        {sideContent &&
          (wide ? (
            <>
              <PanelResizer
                value={sideWidth}
                min={320}
                max={maxSideWidth}
                defaultValue={440}
                mode="right-px"
                ariaLabel={S.rightPaneWidth}
                onChange={(v) => {
                  const clamped = clampSidePaneWidth(v, viewportWidth)
                  setSideWidth(clamped)
                  setSideExpanded(false)
                  try {
                    window.localStorage.setItem(SIDE_WIDTH_KEY, String(clamped))
                  } catch {
                    // Ignore storage write errors
                  }
                }}
              />
              <aside
                data-testid="messenger-side"
                style={{ width: sideWidth }}
                className={`${panel?.kind === "workspace" ? "fixed inset-0 z-40 sm:static sm:inset-auto sm:z-auto" : ""} shrink-0 min-h-0 border-l border-neutral-800 bg-neutral-950`}
              >
                {sideContent}
              </aside>
            </>
          ) : (
            <aside
              data-testid="messenger-side"
              className={
                panel?.kind === "workspace"
                  ? "fixed inset-0 z-40 sm:static sm:inset-auto sm:z-auto min-h-0 bg-neutral-950"
                  : "fixed inset-x-0 bottom-0 top-[var(--dashboard-nav-height,3.5rem)] z-30 min-h-0 bg-neutral-950"
              }
            >
              {sideContent}
            </aside>
          ))}
      </div>
      {avatarSettingsOpen && (
        <AvatarSettingsPanel
          me={effectiveViewerId ? { id: effectiveViewerId, kind: "human" } : null}
          roles={getMentionRoles()}
          avatars={avatars}
          onUploadSelf={async (file) => applyAvatarUpdate(await uploadSelfAvatar(file, f))}
          onEmojiSelf={async (emoji) => applyAvatarUpdate(await setSelfAvatarEmoji(emoji, f))}
          onResetSelf={async () => applyAvatarUpdate(await resetSelfAvatar(f))}
          onUploadAgent={async (roleId, file) => applyAvatarUpdate(await uploadAgentAvatar(roleId, file, f))}
          onEmojiAgent={async (roleId, emoji) => applyAvatarUpdate(await setAgentAvatarEmoji(roleId, emoji, f))}
          onResetAgent={async (roleId) => applyAvatarUpdate(await resetAgentAvatar(roleId, f))}
          onClose={() => setAvatarSettingsOpen(false)}
        />
      )}
      {groupsOpen && (
        <GroupsPanel
          groups={groups}
          roles={getMentionRoles()}
          onClose={() => setGroupsOpen(false)}
          onCreateGroup={async (input) => {
            await createGroup(input, f)
            setGroups(await fetchGroups(f))
          }}
          onDeleteGroup={async (groupId) => {
            await deleteGroup(groupId, f)
            setGroups(await fetchGroups(f))
          }}
          onAddMember={async (groupId, member) => {
            await addGroupMember(groupId, member, f)
            setGroups(await fetchGroups(f))
          }}
          onRemoveMember={async (groupId, memberId, memberKind) => {
            await removeGroupMember(groupId, memberId, memberKind, f)
            setGroups(await fetchGroups(f))
          }}
        />
      )}
      {backExitToastOpen && (
        <div
          data-testid="pwa-back-exit-toast"
          role="status"
          aria-live="polite"
          className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full border border-neutral-700 bg-neutral-900/95 px-4 py-2 text-xs font-medium text-neutral-100 shadow-lg"
        >
          {t("msg.backAgainToExit")}
        </div>
      )}
      {exitConfirmOpen && (
        <div
          data-testid="pwa-exit-confirm-modal"
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-xs rounded-xl border border-neutral-800 bg-neutral-950 p-4 shadow-2xl">
            <p className="text-sm font-semibold text-neutral-100">{t("msg.pwaExitConfirmTitle")}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                data-testid="pwa-exit-cancel-btn"
                onClick={() => setExitConfirmOpen(false)}
                className="rounded-md border border-neutral-700 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-testid="pwa-exit-confirm-btn"
                onClick={() => {
                  setExitConfirmOpen(false)
                  if (typeof window !== "undefined") window.history.back()
                }}
                className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
              >
                {t("msg.pwaExitConfirmAction")}
              </button>
            </div>
          </div>
        </div>
      )}
      {pushPromptOpen && (
        <div
          data-testid="pwa-push-onboarding-prompt"
          role="dialog"
          aria-modal="false"
          className="fixed bottom-4 right-4 z-40 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-blue-500/40 bg-neutral-950/95 p-3.5 shadow-2xl"
        >
          <div className="flex items-start gap-2.5">
            <Bell className="mt-0.5 h-4 w-4 shrink-0 text-blue-400" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-neutral-100">{t("msg.pwaPushPromptTitle")}</p>
              <p className="mt-1 text-[0.6875rem] leading-relaxed text-neutral-400">{t("msg.pwaPushPromptDesc")}</p>
              <div className="mt-3 flex justify-end gap-2">
                <button
                  type="button"
                  data-testid="pwa-push-later-btn"
                  onClick={() => {
                    try {
                      window.localStorage?.setItem("naia_push_prompt_dismissed", "1")
                    } catch {
                      // ignore
                    }
                    setPushPromptOpen(false)
                  }}
                  className="rounded-md border border-neutral-700 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-800 hover:text-white"
                >
                  {t("msg.pwaPushPromptLater")}
                </button>
                <button
                  type="button"
                  data-testid="pwa-push-enable-btn"
                  onClick={() => {
                    setPushPromptOpen(false)
                    void handleEnableNotifications()
                  }}
                  className="rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-500"
                >
                  {t("msg.pwaPushPromptEnable")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <DecisionsDrawer
        open={decisionsPopupOpen}
        onClose={() => setDecisionsPopupOpen(false)}
        onChanged={() => {
          void refreshDecisionsCount()
          notifyWorkspaceDecisionsChanged()
        }}
        fetchFn={f}
      />
      {handsFreeOpen && activeChannel && (
        <HandsFreeVoiceOverlay
          scopeKey={`${activeChannel.id}:${threadRoot?.id || ""}`}
          activeChannelId={activeChannel.id}
          activeThreadRootId={threadRoot?.id ?? null}
          scopeLabel={threadRoot ? `${channelLabel(activeChannel)} · ${S.thread}` : channelLabel(activeChannel)}
          currentUserId={effectiveViewerId}
          messages={state.messages[activeChannel.id] ?? []}
          initialStartDelayMs={handsFreeInitialDelayMs}
          onSend={(body, ids, txnId) =>
            send(body, ids, {
              threadRootId: threadRoot?.id ?? null,
              replyToId: null,
              txnId,
            })
          }
          onClose={() => setHandsFreeOpen(false)}
          onFallbackVoiceRecord={
            typeof MediaRecorder !== "undefined"
              ? () => {
                  setVoiceRecordSignal((n) => n + 1)
                }
              : undefined
          }
        />
      )}
    </div>
    </TeamSlugContext.Provider>
  )
}

export interface GroupsPanelProps {
  groups: readonly MessengerGroup[]
  roles: readonly MentionRole[]
  onClose: () => void
  onCreateGroup: (input: { handle: string; name: string }) => Promise<void>
  onDeleteGroup: (groupId: string) => Promise<void>
  onAddMember: (groupId: string, member: { member_id: string; member_kind: "human" | "agent" }) => Promise<void>
  onRemoveMember: (groupId: string, memberId: string, memberKind: "human" | "agent") => Promise<void>
}

export function GroupsPanel({
  groups,
  roles,
  onClose,
  onCreateGroup,
  onDeleteGroup,
  onAddMember,
  onRemoveMember,
}: GroupsPanelProps) {
  const t = useT()
  const [handle, setHandle] = useState("")
  const [name, setName] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [humanInputs, setHumanInputs] = useState<Record<string, string>>({})

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!handle.trim() || !name.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await onCreateGroup({ handle: handle.trim(), name: name.trim() })
      setHandle("")
      setName("")
    } catch {
      setError(t("msg.groupSaveFailed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        data-testid="groups-panel"
        className="w-full max-w-lg max-h-[85vh] flex flex-col rounded-xl border border-neutral-800 bg-neutral-950 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-neutral-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-neutral-100">{t("msg.groups")}</h2>
          <button
            type="button"
            data-testid="groups-panel-close"
            onClick={onClose}
            aria-label={t("common.close")}
            className="rounded p-1 text-neutral-400 hover:bg-neutral-900 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <form data-testid="group-create-form" onSubmit={handleCreate} className="space-y-2 rounded-lg border border-neutral-800 bg-neutral-900/50 p-3">
            <div className="text-xs font-semibold text-neutral-300">{t("msg.groupCreate")}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                data-testid="group-handle-input"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                placeholder={t("msg.groupHandle")}
                className="rounded border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100"
              />
              <input
                type="text"
                data-testid="group-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("msg.groupName")}
                className="rounded border border-neutral-700 bg-neutral-950 px-2.5 py-1.5 text-xs text-neutral-100"
              />
            </div>
            {error && <p className="text-xs text-red-400">{error}</p>}
            <button
              type="submit"
              data-testid="group-create-submit"
              disabled={busy || !handle.trim() || !name.trim()}
              className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40"
            >
              {t("msg.create")}
            </button>
          </form>

          {groups.length === 0 ? (
            <p className="text-xs text-neutral-500">{t("msg.groupEmpty")}</p>
          ) : (
            <div className="space-y-3">
              {groups.map((g) => {
                const existingAgents = new Set(g.members.filter((m) => m.member_kind === "agent").map((m) => m.member_id))
                const humanVal = humanInputs[g.id] ?? ""
                return (
                  <div key={g.id} className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-sm font-medium text-neutral-100">@{g.handle}</span>
                        <span className="ml-2 text-xs text-neutral-400">{g.name}</span>
                      </div>
                      <button
                        type="button"
                        data-testid={`group-delete-${g.handle}`}
                        onClick={() => void onDeleteGroup(g.id)}
                        className="rounded border border-neutral-800 px-2 py-0.5 text-[0.6875rem] text-neutral-400 hover:border-red-800 hover:text-red-300"
                      >
                        {t("msg.groupDelete")}
                      </button>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {g.members.map((m) => {
                        const roleMatch = m.member_kind === "agent" ? roles.find((r) => r.id === m.member_id) : null
                        const label = roleMatch ? `${roleMatch.label} (${m.member_id})` : m.member_id
                        return (
                          <span
                            key={`${m.member_kind}:${m.member_id}`}
                            className="inline-flex items-center gap-1 rounded-full border border-neutral-700 bg-neutral-950 px-2 py-0.5 text-xs text-neutral-200"
                          >
                            <span>{label}</span>
                            <button
                              type="button"
                              aria-label={`${m.member_id} ${t("msg.groupDelete")}`}
                              onClick={() => void onRemoveMember(g.id, m.member_id, m.member_kind)}
                              className="text-neutral-500 hover:text-white"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </span>
                        )
                      })}
                    </div>

                    {roles.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[0.6875rem] text-neutral-500">{t("msg.quickAddAgents")}</div>
                        <div className="flex flex-wrap gap-1.5">
                          {roles.map((r) => {
                            const added = existingAgents.has(r.id)
                            return (
                              <button
                                key={r.id}
                                type="button"
                                data-testid={`group-quick-add-${g.handle}-${r.id}`}
                                disabled={added}
                                onClick={() => void onAddMember(g.id, { member_id: r.id, member_kind: "agent" })}
                                className="rounded border border-neutral-700 bg-neutral-950 px-2 py-0.5 text-[0.6875rem] text-neutral-300 hover:border-blue-600 hover:text-white disabled:opacity-40"
                              >
                                + {r.label} ({r.id})
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        const trimmed = humanVal.trim()
                        if (!trimmed) return
                        void onAddMember(g.id, { member_id: trimmed, member_kind: "human" }).then(() => {
                          setHumanInputs((prev) => ({ ...prev, [g.id]: "" }))
                        })
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={humanVal}
                        onChange={(e) => setHumanInputs((prev) => ({ ...prev, [g.id]: e.target.value }))}
                        placeholder={t("msg.groupAddHumanPlaceholder")}
                        className="flex-1 rounded border border-neutral-700 bg-neutral-950 px-2 py-1 text-xs text-neutral-100"
                      />
                      <button
                        type="submit"
                        disabled={!humanVal.trim()}
                        className="rounded border border-neutral-700 px-2.5 py-1 text-xs text-neutral-200 hover:bg-neutral-800 disabled:opacity-40"
                      >
                        +
                      </button>
                    </form>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function markChannelMentionsReadInList(
  mentions: readonly MentionItem[],
  channelId: string,
  threadRootId?: string | null,
): MentionItem[] {
  return mentions.map((item) => {
    if (!item.unread || item.channel_id !== channelId) return item
    if (threadRootId) {
      if (item.thread_root_id === threadRootId || item.message_id === threadRootId) {
        return { ...item, unread: false }
      }
      return item
    }
    return { ...item, unread: false }
  })
}

export function resolveMentionChannelLabel(
  channelId: string,
  channels: readonly Pick<Channel, "id" | "name" | "kind">[],
): string {
  const ch = channels.find((c) => c.id === channelId)
  if (!ch) return channelId
  return ch.kind === "dm" ? ch.name : `#${ch.name}`
}
