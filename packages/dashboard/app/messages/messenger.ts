// 나이아 메신저 화면의 모양·규칙(화면 없이 시험하는 부분).
// 서버 약속: packages/server/src/routes/portal-messenger.ts 의 REST·SSE 모양만 믿는다.
import type { Locale } from "../i18n/types.ts"
import { formatMessage, getDict } from "../i18n/index.ts"

export const MESSENGER_API = "/api/portal/messenger"

export type ChannelKind = "channel" | "dm"
export type ChannelVisibility = "public" | "private"
export type ChannelMemberRole = "admin" | "member"
export interface Channel {
  id: string
  name: string
  kind: ChannelKind
  visibility?: ChannelVisibility
  owner_agent_id?: string | null
  category?: string | null
  sort_order?: number
  my_role?: ChannelMemberRole | null
  unread: number
  unread_mentions_count?: number
}
export interface MentionItem {
  message_id: string
  channel_id: string
  author: string
  author_id?: string
  author_kind?: "human" | "agent"
  body: string
  created_at: number | string
  thread_root_id: string | null
  unread: boolean
}
export interface PinnedMessageItem {
  message_id: string
  channel_id: string
  pinned_by: string
  pinned_at: string
  author: string
  body: string
  created_at: number | string
}
export interface ChannelMember {
  memberId: string
  memberKind?: "human" | "agent"
  role: ChannelMemberRole
  addedAt: number
}
export interface SearchResultItem {
  id: string
  channel_id: string
  author: string
  author_id?: string
  author_kind?: "human" | "agent"
  body: string
  created_at: number | string
  thread_root_id: string | null
}

export interface Reaction {
  emoji: string
  count: number
  mine: boolean
}

export interface Attachment {
  id: string
  name: string
  mime?: string
  size?: number
  url?: string
}

export type ApprovalStatus = "pending" | "approved" | "rejected"
export interface Approval {
  plan_code: string
  step_code: string
  status: ApprovalStatus
  decided_by?: string | null
  decided_at?: string | null
}

export interface ChannelThread {
  id: string
  channel_id: string
  title: string
  body: string
  author_id: string
  owner_agent_id?: string | null
  reply_count: number
  last_activity_at: number
  unread?: number
}
export interface Message {
  id: string
  channel_id: string
  author_id: string
  author_kind: "human" | "agent"
  /** 사람의 표시 이름. author_id 는 계정 키다. */
  author_name?: string | null
  body: string
  reply_to_id: string | null
  thread_root_id: string | null
  thread_title?: string | null
  txn_id?: string | null
  task_id?: string | null
  delivery_status?: "sent" | "queued"
  created_at: string
  edited_at?: string | number | null
  deleted_at?: string | number | null
  reactions: Reaction[]
  attachments: Attachment[]
  approval: Approval | null
}

export interface MessengerAlert {
  message_id: string
  channel_id?: string
  target_id?: string
  created_at?: string
}

export interface MessengerAvatar {
  actor_id: string
  actor_kind: "human" | "agent"
  image_url: string | null
  emoji: string | null
  updated_at: number
}

export interface MessengerGroupMember {
  member_id: string
  member_kind: "human" | "agent"
}

export type MessengerGroupVisibility = "open" | "restricted"

export interface MessengerGroup {
  id: string
  handle: string
  name: string
  has_docs_box?: boolean
  visibility?: MessengerGroupVisibility
  master_agent_id?: string | null
  members: MessengerGroupMember[]
  created_at: number
}

export type AvatarMap = Record<string, MessengerAvatar>

export function avatarKey(kind: "human" | "agent", id: string): string {
  return `${kind}:${id}`
}

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024
export const AVATAR_EMOJI_PRESETS = ["👤", "🧑‍💻", "🚀", "⭐", "🤖", "✨"] as const

// 아이콘 반응 6종(순서 고정)
export interface ReactionOption {
  emoji: string
  labelKo: string
  labelEn: string
}

export const WORK_REACTIONS: readonly ReactionOption[] = [
  { emoji: "✅", labelKo: "확인", labelEn: "Check" },
  { emoji: "👍", labelKo: "OK", labelEn: "OK" },
  { emoji: "❌", labelKo: "NO", labelEn: "NO" },
  { emoji: "🤔", labelKo: "좀더 생각해보기", labelEn: "Think more" },
  { emoji: "👀", labelKo: "확인중", labelEn: "Looking" },
  { emoji: "🔥", labelKo: "긴급", labelEn: "Urgent" },
  { emoji: "🎉", labelKo: "완료", labelEn: "Done" },
  { emoji: "🙏", labelKo: "감사", labelEn: "Thanks" },
] as const

export const TEAM_REACTIONS: readonly ReactionOption[] = [
  { emoji: "😄", labelKo: "웃음", labelEn: "Smile" },
  { emoji: "👏", labelKo: "박수", labelEn: "Clap" },
  { emoji: "💡", labelKo: "아이디어", labelEn: "Idea" },
  { emoji: "☕", labelKo: "커피", labelEn: "Coffee" },
] as const

export const REACTION_EMOJIS = [
  ...WORK_REACTIONS.map((r) => r.emoji),
  ...TEAM_REACTIONS.map((r) => r.emoji),
] as const

export interface ReactionPickerTriggerRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface ReactionPickerPositionInput {
  triggerRect: ReactionPickerTriggerRect
  pickerWidth: number
  pickerHeight: number
  viewportWidth: number
  viewportHeight: number
  margin?: number
  gap?: number
}

export interface ReactionPickerPosition {
  left: number
  top: number
  placement: "above" | "below"
}

/**
 * Viewport-clamped position for the emoji reaction picker.
 * Pure helper (no DOM access) so it stays unit-testable on the server.
 */
export function computeReactionPickerPosition(input: ReactionPickerPositionInput): ReactionPickerPosition {
  const margin = input.margin ?? 8
  const gap = input.gap ?? 6
  const viewportWidth = Math.max(1, input.viewportWidth)
  const viewportHeight = Math.max(1, input.viewportHeight)
  const effectiveWidth = Math.max(0, Math.min(input.pickerWidth, viewportWidth - margin * 2))
  const effectiveHeight = Math.max(0, Math.min(input.pickerHeight, viewportHeight - margin * 2))
  const left = Math.max(margin, Math.min(input.triggerRect.left, viewportWidth - effectiveWidth - margin))
  const aboveTop = input.triggerRect.top - input.pickerHeight - gap
  if (aboveTop >= margin) {
    return { left, top: aboveTop, placement: "above" }
  }
  const belowTop = input.triggerRect.bottom + gap
  const clampedBelow = Math.min(belowTop, viewportHeight - effectiveHeight - margin)
  return { left, top: Math.max(margin, clampedBelow), placement: "below" }
}

// @부를 수 있는 역할(약속의 깨움 대상). 서버의 NAIA_MESSENGER_ROLES 를 /roles 로 받아 바꾼다.
export interface MentionRole {
  id: string
  label: string
}
export interface MentionCandidate extends MentionRole {
  kind?: "role" | "human" | "broadcast" | "group"
  insertText?: string
}
export const BROADCAST_MENTION_CANDIDATES: readonly MentionCandidate[] = [
  { id: "everyone", label: "전체", kind: "broadcast", insertText: "전체" },
]
export const DEFAULT_MENTION_ROLES: readonly MentionRole[] = [{ id: "naia", label: "나이아" }]
let mentionRoles: readonly MentionRole[] = DEFAULT_MENTION_ROLES

export function getMentionRoles(): readonly MentionRole[] {
  return mentionRoles
}

// 빈 목록이나 모양이 틀린 값은 기본 목록으로 되돌린다.
export function setMentionRoles(roles: unknown): readonly MentionRole[] {
  const list = Array.isArray(roles)
    ? roles
        .filter((r) => r && typeof r.id === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(r.id))
        .map((r) => ({ id: r.id as string, label: typeof r.label === "string" && r.label.trim() ? r.label.trim() : (r.id as string) }))
    : []
  mentionRoles = list.length ? list : DEFAULT_MENTION_ROLES
  return mentionRoles
}

export const CODE_FOLD_LINES = 30
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024
export const ATTACHMENT_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "pdf", "txt", "md", "csv", "json", "zip", "xlsx", "xls", "docx", "doc", "pptx", "ppt", "hwp", "hwpx", "webm", "ogg", "m4a", "mp4", "mp3", "wav"]

export const MSG = {
  title: "대화",
  channels: "채널",
  dms: "개인 대화",
  empty: "아직 글이 없습니다. 첫 글을 남겨 보세요.",
  loading: "글을 불러오는 중입니다.",
  loadFailed: "글을 불러오지 못했습니다. 잠시 뒤 다시 시도해 주세요.",
  channelsFailed: "채널 목록을 불러오지 못했습니다.",
  placeholder: (name: string) => `${name}에 글 쓰기`,
  keyHint: "Enter 보내기 · Shift+Enter 줄바꿈 · @ 로 부르기",
  send: "보내기",
  sendFailed: "보내지 못했습니다. 다시 시도해 주세요.",
  attach: "파일 첨부",
  attachTooBig: "25MB 보다 큰 파일은 올릴 수 없습니다.",
  attachBadType: "올릴 수 없는 파일 종류입니다. (사진·PDF·Office·한글(HWP/HWPX)·글·표·zip)",
  reply: "답글",
  replies: (n: number) => `답글 ${n}개`,
  replyingTo: "답글 쓰는 중",
  cancel: "취소",
  thread: "스레드",
  closePanel: "닫기",
  docPreview: "문서 미리보기",
  docLoading: "문서를 불러오는 중입니다.",
  docFailed: "문서를 열지 못했습니다.",
  openDoc: "문서 화면에서 열기",
  foldShow: (n: number) => `코드 ${n}줄 모두 보기`,
  foldHide: "코드 접기",
  copyTable: "표 복사",
  copied: "복사됨",
  copyFailed: "복사 실패",
  approve: "승인",
  reject: "거절",
  copyCode: "코드 복사",
  approvalPending: "승인 기다림",
  approvalApproved: "승인됨",
  approvalRejected: "거절됨",
  approvalFailed: "처리하지 못했습니다. 다시 시도해 주세요.",
  approvalConfirmPrompt: "승인하려면 승인 코드를 직접 입력하세요",
  approvalConfirmPlaceholder: "승인 코드 입력",
  approvalConfirm: "승인 확정",
  approvalConfirmCancel: "취소",
  rejectConfirm: "이 요청을 거절할까요?",
  live: "실시간 연결됨",
  reconnecting: "연결이 끊겨 다시 붙는 중",
  alertTitle: "무응답 알림",
  alertOpen: "글 보기",
  agent: "에이전트",
  backToList: "채널 목록",
  addToSchedule: "일정에 넣기",
  scheduleOwnOnly: "내 개인 일정에만 들어갑니다. 글쓴이나 다른 사람 일정에는 넣지 않습니다.",
  scheduleSaving: "넣는 중",
  scheduleAdded: "개인 일정에 넣었습니다.",
  scheduleOpen: "일정에서 보기",
} as const

export type MessengerStrings = typeof MSG

export interface MessengerStringsExtra {
  dismissAlert: string
  channelList: string
  threadReplyPlaceholder: string
  loadMore: string
  rightPaneWidth: string
  writePost: string
  removeFile: string
  fieldTitle: string
  fieldDate: string
  fieldTime: string
  moreAlerts: (n: number) => string
  uploading: string
  removeReaction: string
  addReaction: string
  pickReaction: string
  approvalRequest: string
  noTitle: string
  copyOk: string
  avatarSettings: string
  avatarSelfSection: string
  avatarAgentsSection: string
  avatarUpload: string
  avatarReset: string
  avatarSaveFailed: string
  avatarBadType: string
  avatarTooBig: string
  avatarPresets: string
  docQuoteToChat: string
  docSelectionPreview: string
  docSelectionClear: string
  jumpToBottom: string
}

export type LocalizedMessengerStrings = MessengerStrings & MessengerStringsExtra

/** Localized messenger UI strings (defaults to Korean so existing callers stay compatible). */
export function getMessengerStrings(locale: Locale = "ko"): LocalizedMessengerStrings {
  const dict = getDict(locale)
  return {
    title: dict["msg.title"],
    channels: dict["msg.channels"],
    dms: dict["msg.dms"],
    empty: dict["msg.empty"],
    loading: dict["msg.loading"],
    loadFailed: dict["msg.loadFailed"],
    channelsFailed: dict["msg.channelsFailed"],
    placeholder: (name: string) => `${name}${locale === "en" ? " — write here" : "에 글 쓰기"}`,
    keyHint: dict["msg.sendHint"],
    send: dict["msg.send"],
    sendFailed: dict["msg.sendFailed"],
    attach: dict["msg.attach"],
    attachTooBig: dict["msg.attachTooBig"],
    attachBadType: dict["msg.attachBadType"],
    reply: dict["msg.reply"],
    replies: (n: number) => formatMessage(dict["msg.replies"], { count: n }),
    replyingTo: dict["msg.replying"],
    cancel: dict["msg.cancel"],
    thread: dict["msg.thread"],
    closePanel: dict["msg.closePanel"],
    docPreview: dict["msg.docPreview"],
    docLoading: dict["msg.docLoading"],
    docFailed: dict["msg.docFailed"],
    openDoc: dict["msg.openDoc"],
    foldShow: (n: number) => formatMessage(dict["msg.foldShow"], { count: n }),
    foldHide: dict["msg.foldHide"],
    copyTable: dict["msg.copyTable"],
    copied: dict["msg.copied"],
    copyFailed: dict["msg.copyFailed"],
    approve: dict["msg.approve"],
    reject: dict["msg.reject"],
    copyCode: dict["msg.copyCode"],
    approvalPending: dict["msg.approvalPending"],
    approvalApproved: dict["msg.approvalApproved"],
    approvalRejected: dict["msg.approvalRejected"],
    approvalFailed: dict["msg.approvalFailed"],
    approvalConfirmPrompt: dict["msg.approvalConfirmPrompt"],
    approvalConfirmPlaceholder: dict["msg.approvalConfirmPlaceholder"],
    approvalConfirm: dict["msg.approvalConfirm"],
    approvalConfirmCancel: dict["msg.approvalConfirmCancel"],
    rejectConfirm: dict["msg.rejectConfirm"],
    live: dict["msg.live"],
    reconnecting: dict["msg.reconnecting"],
    alertTitle: dict["msg.alertTitle"],
    alertOpen: dict["msg.alertOpen"],
    agent: dict["msg.agent"],
    backToList: dict["msg.backToList"],
    addToSchedule: dict["msg.addToSchedule"],
    scheduleOwnOnly: dict["msg.scheduleOwnOnly"],
    scheduleSaving: dict["msg.scheduleSaving"],
    scheduleAdded: dict["msg.scheduleAdded"],
    scheduleOpen: dict["msg.scheduleOpen"],
    dismissAlert: dict["msg.dismissAlert"],
    channelList: dict["msg.channelList"],
    threadReplyPlaceholder: dict["msg.threadReplyPlaceholder"],
    loadMore: dict["msg.loadMore"],
    rightPaneWidth: dict["msg.rightPaneWidth"],
    writePost: dict["msg.writePost"],
    removeFile: dict["msg.removeFile"],
    fieldTitle: dict["msg.fieldTitle"],
    fieldDate: dict["msg.fieldDate"],
    fieldTime: dict["msg.fieldTime"],
    moreAlerts: (n: number) => formatMessage(dict["msg.moreAlerts"], { count: n }),
    uploading: dict["msg.uploading"],
    removeReaction: dict["msg.removeReaction"],
    addReaction: dict["msg.addReaction"],
    pickReaction: dict["msg.pickReaction"],
    approvalRequest: dict["msg.approvalRequest"],
    noTitle: dict["msg.noTitle"],
    copyOk: dict["msg.copyOk"],
    avatarSettings: dict["msg.avatarSettings"],
    avatarSelfSection: dict["msg.avatarSelfSection"],
    avatarAgentsSection: dict["msg.avatarAgentsSection"],
    avatarUpload: dict["msg.avatarUpload"],
    avatarReset: dict["msg.avatarReset"],
    avatarSaveFailed: dict["msg.avatarSaveFailed"],
    avatarBadType: dict["msg.avatarBadType"],
    avatarTooBig: dict["msg.avatarTooBig"],
    avatarPresets: dict["msg.avatarPresets"],
    docQuoteToChat: dict["msg.docQuoteToChat"],
    docSelectionPreview: dict["msg.docSelectionPreview"],
    docSelectionClear: dict["msg.docSelectionClear"],
    jumpToBottom: locale === "en" ? "Jump to bottom" : "맨 아래로",
  } as unknown as LocalizedMessengerStrings
}

export function alertTextFor(a: MessengerAlert, channels: Channel[], locale: Locale = "ko"): string {
  const dict = getDict(locale)
  const who = a.target_id ? authorLabel(a.target_id) : dict["msg.agent"]
  const ch = channels.find((c) => c.id === a.channel_id)
  const where = ch ? channelLabel(ch) : dict["msg.title"]
  return locale === "en" ? `${where} · ${who} has not replied for 30 min` : `${where} · ${who} 답이 30분째 없습니다`
}

export function messengerUrl(path: string): string {
  return `${MESSENGER_API}${path}`
}

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

export function normalizeMessage(raw: Partial<Message> & { id: string }): Message {
  return {
    channel_id: "",
    author_id: "",
    author_kind: "human",
    body: "",
    reply_to_id: null,
    thread_root_id: null,
    created_at: "",
    ...raw,
    reactions: Array.isArray(raw.reactions) ? raw.reactions : [],
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    approval: raw.approval ?? null,
  }
}

export async function loadAvatars(fetchFn: typeof fetch = fetch): Promise<AvatarMap> {
  const data = await readJson<{ avatars?: MessengerAvatar[] }>(
    await fetchFn(messengerUrl("/avatars"), { cache: "no-store" }),
  )
  const map: AvatarMap = {}
  for (const a of data.avatars ?? []) {
    if (a && typeof a.actor_id === "string" && (a.actor_kind === "human" || a.actor_kind === "agent")) {
      map[avatarKey(a.actor_kind, a.actor_id)] = a
    }
  }
  return map
}

export async function uploadSelfAvatar(file: File, fetchFn: typeof fetch = fetch): Promise<MessengerAvatar> {
  const form = new FormData()
  form.append("file", file, file.name)
  return readJson<MessengerAvatar>(await fetchFn(messengerUrl("/avatars/me"), { method: "POST", body: form }))
}

export async function setSelfAvatarEmoji(emoji: string | null, fetchFn: typeof fetch = fetch): Promise<MessengerAvatar> {
  return readJson<MessengerAvatar>(await fetchFn(messengerUrl("/avatars/me"), jsonInit("PUT", { emoji })))
}

export async function resetSelfAvatar(fetchFn: typeof fetch = fetch): Promise<MessengerAvatar> {
  return readJson<MessengerAvatar>(await fetchFn(messengerUrl("/avatars/me"), { method: "DELETE" }))
}

export async function uploadAgentAvatar(roleId: string, file: File, fetchFn: typeof fetch = fetch): Promise<MessengerAvatar> {
  const form = new FormData()
  form.append("file", file, file.name)
  return readJson<MessengerAvatar>(
    await fetchFn(messengerUrl(`/avatars/agents/${encodeURIComponent(roleId)}`), { method: "POST", body: form }),
  )
}

export async function setAgentAvatarEmoji(roleId: string, emoji: string | null, fetchFn: typeof fetch = fetch): Promise<MessengerAvatar> {
  return readJson<MessengerAvatar>(
    await fetchFn(messengerUrl(`/avatars/agents/${encodeURIComponent(roleId)}`), jsonInit("PUT", { emoji })),
  )
}

export async function resetAgentAvatar(roleId: string, fetchFn: typeof fetch = fetch): Promise<MessengerAvatar> {
  return readJson<MessengerAvatar>(
    await fetchFn(messengerUrl(`/avatars/agents/${encodeURIComponent(roleId)}`), { method: "DELETE" }),
  )
}

export async function loadChannels(fetchFn: typeof fetch = fetch): Promise<Channel[]> {
  const data = await readJson<Channel[] | { channels: Channel[] }>(
    await fetchFn(messengerUrl("/channels"), { cache: "no-store" }),
  )
  const list = Array.isArray(data) ? data : data.channels
  return (list ?? []).map((c) => ({
    ...c,
    unread: Number(c.unread) || 0,
    unread_mentions_count: Number(c.unread_mentions_count) || 0,
  }))
}

export async function createChannel(
  input: { name: string; visibility?: ChannelVisibility; owner_agent_id?: string | null; id?: string },
  fetchFn: typeof fetch = fetch,
): Promise<Channel> {
  const res = await fetchFn(messengerUrl("/channels"), jsonInit("POST", input))
  const data = await readJson<Channel>(res)
  return { ...data, unread: Number(data.unread) || 0 }
}

export async function updateChannel(
  channelId: string,
  patch: { name?: string; visibility?: ChannelVisibility; owner_agent_id?: string | null; category?: string | null },
  fetchFn: typeof fetch = fetch,
): Promise<Channel> {
  const res = await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}`), jsonInit("PATCH", patch))
  const data = await readJson<Channel>(res)
  return { ...data, unread: Number(data.unread) || 0 }
}

export async function deleteChannel(
  channelId: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ id: string }> {
  const res = await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}`), { method: "DELETE" })
  return readJson<{ id: string }>(res)
}

export function reorderChannelList(channels: Channel[], draggedId: string, targetId: string): Channel[] {
  if (!draggedId || !targetId || draggedId === targetId) return channels
  const nonDm = channels.filter((c) => c.kind !== "dm")
  const dms = channels.filter((c) => c.kind === "dm")
  const fromIdx = nonDm.findIndex((c) => c.id === draggedId)
  const toIdx = nonDm.findIndex((c) => c.id === targetId)
  if (fromIdx < 0 || toIdx < 0) return channels
  const nextNonDm = [...nonDm]
  const [moved] = nextNonDm.splice(fromIdx, 1)
  nextNonDm.splice(toIdx, 0, moved)
  return [...nextNonDm.map((c, idx) => ({ ...c, sort_order: idx })), ...dms]
}

export async function reorderChannels(
  order: string[],
  fetchFn: typeof fetch = fetch,
): Promise<Channel[]> {
  const res = await fetchFn(messengerUrl("/channels/reorder"), jsonInit("POST", { order }))
  const data = await readJson<{ channels?: Channel[] } | Channel[]>(res)
  const list = Array.isArray(data) ? data : (data.channels ?? [])
  return list.map((c) => ({ ...c, unread: Number(c.unread) || 0 }))
}

export async function fetchChannelMembers(
  channelId: string,
  fetchFn: typeof fetch = fetch,
): Promise<ChannelMember[]> {
  const data = await readJson<{ members?: ChannelMember[] } | ChannelMember[]>(
    await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}/members`), { cache: "no-store" }),
  )
  return Array.isArray(data) ? data : (data.members ?? [])
}

export async function addChannelMember(
  channelId: string,
  input: { memberId: string; role?: ChannelMemberRole; memberKind?: "human" | "agent" },
  fetchFn: typeof fetch = fetch,
): Promise<ChannelMember> {
  const res = await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}/members`), jsonInit("POST", input))
  return readJson<ChannelMember>(res)
}

export async function removeChannelMember(
  channelId: string,
  memberId: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(memberId)}`),
    { method: "DELETE" },
  )
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

export async function openDm(peerId: string, fetchFn: typeof fetch = fetch): Promise<Channel> {
  const res = await fetchFn(messengerUrl("/dms"), jsonInit("POST", { peerId }))
  const data = await readJson<Channel>(res)
  return { ...data, unread: Number(data.unread) || 0 }
}

export async function searchMessages(
  query: string,
  channelId?: string | null,
  limit?: number,
  fetchFn: typeof fetch = fetch,
): Promise<SearchResultItem[]> {
  const q = new URLSearchParams()
  q.set("q", query)
  if (channelId) q.set("channelId", channelId)
  if (limit !== undefined) q.set("limit", String(limit))
  const data = await readJson<{ results?: SearchResultItem[] } | SearchResultItem[]>(
    await fetchFn(messengerUrl(`/messages/search?${q}`), { cache: "no-store" }),
  )
  return Array.isArray(data) ? data : (data.results ?? [])
}

export async function fetchMentions(
  unreadOnly?: boolean,
  limit?: number,
  fetchFn: typeof fetch = fetch,
): Promise<MentionItem[]> {
  const q = new URLSearchParams()
  if (unreadOnly !== undefined) q.set("unreadOnly", unreadOnly ? "true" : "false")
  if (limit !== undefined) q.set("limit", String(limit))
  const qs = q.toString()
  const data = await readJson<{ mentions?: MentionItem[] } | MentionItem[]>(
    await fetchFn(messengerUrl(`/mentions${qs ? `?${qs}` : ""}`), { cache: "no-store" }),
  )
  return Array.isArray(data) ? data : (data.mentions ?? [])
}

export const PINNED_ASSISTANT_DM_STORAGE_KEY = "naia_pinned_assistant_dm"

export interface MessengerRolesResponse {
  roles: MentionRole[]
  assistantRoleId: string | null
}

export async function fetchMessengerRoles(fetchFn: typeof fetch = fetch): Promise<MessengerRolesResponse> {
  const data = await readJson<{ roles?: MentionRole[]; assistantRoleId?: string | null }>(
    await fetchFn(messengerUrl("/roles"), { cache: "no-store" }),
  )
  const roles = Array.isArray(data?.roles) ? data.roles : []
  const rawAssistant = typeof data?.assistantRoleId === "string" ? data.assistantRoleId.trim() : ""
  const assistantRoleId = rawAssistant && roles.some((r) => r.id === rawAssistant) ? rawAssistant : null
  return { roles, assistantRoleId }
}

export async function loadRoles(fetchFn: typeof fetch = fetch): Promise<MentionRole[]> {
  const { roles } = await fetchMessengerRoles(fetchFn)
  return roles
}

export function extractDmPeerId(
  channel: Pick<Channel, "id" | "name">,
  viewerId?: string | null,
  roles?: readonly MentionRole[],
): string {
  const rawName = (channel.name ?? "").trim()
  if (!rawName) return channel.id.trim()
  const parts = rawName
    .split(/\s*[·•]\s*/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!parts.length) return channel.id.trim()
  const resolveRole = (token: string): string | null => {
    if (!roles?.length) return null
    const lower = token.toLowerCase()
    const match = roles.find(
      (r) => r.id.trim().toLowerCase() === lower || r.label.trim().toLowerCase() === lower,
    )
    return match ? match.id : null
  }
  if (parts.length >= 2) {
    const viewerLower = (viewerId ?? "").trim().toLowerCase()
    const isViewer = (p: string): boolean => {
      if (!viewerLower) return false
      if (p.toLowerCase() === viewerLower) return true
      const roleId = resolveRole(p)
      return roleId !== null && roleId.toLowerCase() === viewerLower
    }
    if (viewerLower && parts.some(isViewer)) {
      const other = parts.find((p) => !isViewer(p))
      if (other) return resolveRole(other) ?? other
    }
    for (const part of parts) {
      const roleId = resolveRole(part)
      if (roleId) return roleId
    }
    return parts[1]
  }
  const single = parts[0] ?? rawName
  return resolveRole(single) ?? single
}

function dmMatchesAssistantId(
  channel: Channel,
  assistantId: string,
  viewerId?: string | null,
  roles?: readonly MentionRole[],
): boolean {
  const norm = assistantId.trim().toLowerCase()
  if (!norm) return false
  const idLower = channel.id.trim().toLowerCase()
  if (idLower === norm) return true
  const viewerLower = (viewerId ?? "").trim().toLowerCase()
  if (viewerLower && viewerLower === norm) return false
  const nameLower = channel.name.trim().toLowerCase()
  if (
    idLower === `dm:${norm}` ||
    idLower.endsWith(`:${norm}`) ||
    nameLower === norm
  ) {
    return true
  }
  const peerLower = extractDmPeerId(channel, viewerId, roles).trim().toLowerCase()
  if (peerLower === norm) return true
  const tokens = nameLower
    .split(/\s*[·•]\s*/)
    .map((p) => p.trim())
    .filter((p) => Boolean(p) && p !== viewerLower)
  return tokens.includes(norm)
}

export function pickPinnedAssistantDm(
  matches: readonly Channel[],
  assistantId: string,
  viewerId?: string | null,
): Channel | null {
  if (matches.length === 0) return null
  const normTarget = assistantId.trim().toLowerCase()
  const viewerLower = (viewerId ?? "").trim().toLowerCase()
  // Canonical room id (`dm:<viewer>:<peer>`) wins over legacy/hash duplicates.
  if (viewerLower) {
    const canonical = matches.find((ch) => ch.id.trim().toLowerCase() === `dm:${viewerLower}:${normTarget}`)
    if (canonical) return canonical
  }
  // Higher activity (unread) wins over an empty duplicate; otherwise first.
  let best = matches[0]!
  for (const ch of matches) {
    const chUnread = typeof ch.unread === "number" ? ch.unread : 0
    const bestUnread = typeof best.unread === "number" ? best.unread : 0
    if (chUnread > bestUnread) best = ch
  }
  return best
}

export function partitionSidebarDms(
  dmChannels: readonly Channel[],
  pinnedAssistantId: string | null | undefined,
  viewerId?: string | null,
  roles?: readonly MentionRole[],
): { pinnedDm: Channel | null; otherDms: Channel[] } {
  const target = (pinnedAssistantId ?? "").trim()
  if (!target) {
    return { pinnedDm: null, otherDms: [...dmChannels] }
  }
  const matches = dmChannels.filter((ch) => dmMatchesAssistantId(ch, target, viewerId, roles))
  if (matches.length === 0) {
    return { pinnedDm: null, otherDms: [...dmChannels] }
  }
  const pinnedDm = pickPinnedAssistantDm(matches, target, viewerId)
  const matchedIds = new Set(matches.map((ch) => ch.id))
  // Suppress every duplicate assistant-peer channel so the same assistant
  // never renders in both `비서 AI` and `개인 대화`.
  const otherDms = dmChannels.filter((ch) => !matchedIds.has(ch.id))
  return { pinnedDm, otherDms }
}

export async function loadThreads(fetchFn: typeof fetch = fetch): Promise<ChannelThread[]> {
  const data = await readJson<{ threads?: ChannelThread[] }>(
    await fetchFn(messengerUrl("/threads"), { cache: "no-store" }),
  )
  return Array.isArray(data?.threads) ? data.threads : []
}

export async function loadChannelThreads(
  channelId: string,
  fetchFn: typeof fetch = fetch,
): Promise<ChannelThread[]> {
  const data = await readJson<{ threads?: ChannelThread[] }>(
    await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}/threads`), { cache: "no-store" }),
  )
  return Array.isArray(data?.threads) ? data.threads : []
}

export async function fetchThreadMessages(
  channelId: string,
  rootId: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ root: Message; messages: Message[] }> {
  const data = await readJson<{ root?: Message; messages?: Message[] }>(
    await fetchFn(
      messengerUrl(`/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/messages`),
      { cache: "no-store" },
    ),
  )
  if (!data?.root) throw new Error("Thread not found")
  return { root: data.root, messages: Array.isArray(data.messages) ? data.messages : [] }
}

export async function createChannelThread(
  channelId: string,
  input: { title: string; body?: string; owner_agent_id?: string | null },
  fetchFn: typeof fetch = fetch,
): Promise<{ thread: ChannelThread; message: Message }> {
  const res = await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/threads`),
    jsonInit("POST", input),
  )
  return readJson<{ thread: ChannelThread; message: Message }>(res)
}

export async function updateChannelThread(
  channelId: string,
  rootId: string,
  patch: { owner_agent_id?: string | null; title?: string },
  fetchFn: typeof fetch = fetch,
): Promise<{ thread: ChannelThread }> {
  const res = await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}`),
    jsonInit("PATCH", patch),
  )
  return readJson<{ thread: ChannelThread }>(res)
}

export async function deleteChannelThread(
  channelId: string,
  rootId: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ id: string; channel_id: string }> {
  const res = await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}`),
    { method: "DELETE" },
  )
  return readJson<{ id: string; channel_id: string }>(res)
}

export async function loadMessages(
  channelId: string,
  opts: { before?: string; limit?: number } = {},
  fetchFn: typeof fetch = fetch,
): Promise<Message[]> {
  const q = new URLSearchParams()
  if (opts.before) q.set("before", opts.before)
  q.set("limit", String(opts.limit ?? 50))
  const data = await readJson<{ messages: Message[] }>(
    await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}/messages?${q}`), { cache: "no-store" }),
  )
  return sortMessages((data.messages ?? []).map(normalizeMessage))
}

// 직접 링크 대상이 최신 페이지 밖이면 대상이 나올 때까지 이전 페이지를 더 부른다(최대 maxPages 번).
// 글 번호는 시간순 문자열이라, 대상보다 옛 글까지 받았는데 없으면 이 채널에 없는 것으로 보고 멈춘다.
export async function loadMessagesThrough(
  channelId: string,
  targetId: string | null,
  opts: { limit: number; maxPages?: number },
  fetchFn: typeof fetch = fetch,
): Promise<{ messages: Message[]; hasMore: boolean; pages: number }> {
  const maxPages = opts.maxPages ?? 20
  let messages = await loadMessages(channelId, { limit: opts.limit }, fetchFn)
  let hasMore = messages.length >= opts.limit
  let pages = 1
  while (
    targetId &&
    hasMore &&
    pages < maxPages &&
    messages[0] &&
    messages[0].id > targetId &&
    !messages.some((m) => m.id === targetId)
  ) {
    const older = await loadMessages(channelId, { before: messages[0].id, limit: opts.limit }, fetchFn)
    for (const m of older) messages = upsertMessage(messages, m)
    hasMore = older.length >= opts.limit
    pages++
  }
  return { messages, hasMore, pages }
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const SAFE_TASK_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export function safeTaskId(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  return SAFE_TASK_ID_RE.test(trimmed) ? trimmed : null
}

export function taskHref(taskId: unknown): string | null {
  const safe = safeTaskId(taskId)
  return safe ? `/work?task=${encodeURIComponent(safe)}` : null
}

export function generateTxnId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `txn-${crypto.randomUUID()}`
  }
  return `txn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export class MessengerApiError extends Error {
  readonly status: number
  readonly kind: "forbidden" | "http"
  constructor(status: number, kind: "forbidden" | "http", message: string) {
    super(message)
    this.name = "MessengerApiError"
    this.status = status
    this.kind = kind
  }
}

const TRANSIENT_SEND_STATUSES = new Set([408, 429, 502, 503, 504])
const DEFAULT_SEND_RETRY_DELAY_MS = 300

export function describeSendError(err: unknown, locale: Locale = "ko"): string {
  const S = getMessengerStrings(locale)
  if (err instanceof MessengerApiError) {
    if (err.status === 403) {
      return locale === "en" ? "You do not have permission to post in this channel." : "이 채널에 글을 쓸 권한이 없습니다."
    }
    if (err.status === 401) {
      return locale === "en" ? "Your session has expired. Please sign in again." : "세션이 만료되었습니다. 다시 로그인해 주세요."
    }
    if (err.status === 429) {
      return locale === "en" ? "Too many requests. Please wait a moment and try again." : "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요."
    }
    if (err.status === 502 || err.status === 503 || err.status === 504 || err.status === 408) {
      return locale === "en"
        ? `Server response delayed (HTTP ${err.status}). Please try again.`
        : `서버 응답이 지연되고 있습니다 (HTTP ${err.status}). 다시 시도해 주세요.`
    }
    return `${S.sendFailed} (HTTP ${err.status})`
  }
  if (err instanceof TypeError) {
    return locale === "en"
      ? "Network connection is unstable. Please check your connection and try again."
      : "네트워크 연결이 불안정합니다. 연결을 확인한 뒤 다시 시도해 주세요."
  }
  return S.sendFailed
}

export interface PostMessageOptions {
  threadRootId?: string | null
  txnId?: string | null
  taskId?: string | null
  retryDelayMs?: number
}

export async function postMessage(
  channelId: string,
  body: string,
  replyToId: string | null,
  attachmentIds: string[] = [],
  fetchFn: typeof fetch = fetch,
  opts?: PostMessageOptions,
): Promise<Message> {
  const txnId = opts?.txnId || generateTxnId()
  const payload: Record<string, unknown> = { body, txn_id: txnId }
  if (replyToId) payload.reply_to_id = replyToId
  if (opts?.threadRootId) payload.thread_root_id = opts.threadRootId
  if (opts?.taskId) payload.task_id = opts.taskId
  if (attachmentIds.length) payload.attachment_ids = attachmentIds
  const url = messengerUrl(`/channels/${encodeURIComponent(channelId)}/messages`)
  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_SEND_RETRY_DELAY_MS

  let res: Response | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetchFn(url, jsonInit("POST", payload))
    } catch (err) {
      if (attempt === 0) {
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs))
        continue
      }
      throw err
    }
    if (!res.ok && TRANSIENT_SEND_STATUSES.has(res.status) && attempt === 0) {
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs))
      continue
    }
    break
  }

  if (!res) {
    throw new TypeError("Failed to fetch")
  }
  if (!res.ok) {
    throw new MessengerApiError(
      res.status,
      res.status === 403 ? "forbidden" : "http",
      res.status === 403 ? "Forbidden" : `HTTP ${res.status}`,
    )
  }
  if (res.status === 202) {
    let data: Partial<Message> & { id?: string } = {}
    try {
      data = (await res.json()) as Partial<Message> & { id?: string }
    } catch {
      // ignore empty body on 202
    }
    return normalizeMessage({
      id: data.id || txnId,
      channel_id: channelId,
      body,
      reply_to_id: replyToId,
      thread_root_id: opts?.threadRootId ?? null,
      txn_id: txnId,
      ...data,
      delivery_status: "queued",
    })
  }
  const data = await readJson<Message>(res)
  return normalizeMessage(data)
}

export async function editMessage(
  messageId: string,
  body: string,
  fetchFn: typeof fetch = fetch,
): Promise<Message> {
  const res = await fetchFn(messengerUrl(`/messages/${encodeURIComponent(messageId)}`), jsonInit("PATCH", { body }))
  if (res.status === 403) {
    throw new MessengerApiError(403, "forbidden", "Forbidden")
  }
  const data = await readJson<Message>(res)
  return normalizeMessage(data)
}

export async function deleteMessage(
  messageId: string,
  fetchFn: typeof fetch = fetch,
): Promise<Message> {
  const res = await fetchFn(messengerUrl(`/messages/${encodeURIComponent(messageId)}`), { method: "DELETE" })
  if (res.status === 403) {
    throw new MessengerApiError(403, "forbidden", "Forbidden")
  }
  const data = await readJson<Message>(res)
  return normalizeMessage(data)
}

export async function fetchChannelPins(
  channelId: string,
  fetchFn: typeof fetch = fetch,
): Promise<PinnedMessageItem[]> {
  const data = await readJson<{ pins?: PinnedMessageItem[] } | PinnedMessageItem[]>(
    await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}/pins`), { cache: "no-store" }),
  )
  return Array.isArray(data) ? data : (data.pins ?? [])
}

export async function pinMessage(
  channelId: string,
  messageId: string,
  fetchFn: typeof fetch = fetch,
): Promise<PinnedMessageItem> {
  const res = await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`),
    { method: "POST" },
  )
  if (res.status === 403) {
    throw new MessengerApiError(403, "forbidden", "Forbidden")
  }
  return readJson<PinnedMessageItem>(res)
}

export async function unpinMessage(
  channelId: string,
  messageId: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`),
    { method: "DELETE" },
  )
  if (res.status === 403) {
    throw new MessengerApiError(403, "forbidden", "Forbidden")
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

export async function toggleReaction(
  messageId: string,
  emoji: string,
  mine: boolean,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const base = messengerUrl(`/messages/${encodeURIComponent(messageId)}/reactions`)
  const res = mine
    ? await fetchFn(`${base}?emoji=${encodeURIComponent(emoji)}`, { method: "DELETE" })
    : await fetchFn(base, jsonInit("POST", { emoji }))
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

export async function markRead(channelId: string, lastMessageId: string, fetchFn: typeof fetch = fetch): Promise<void> {
  await fetchFn(messengerUrl(`/channels/${encodeURIComponent(channelId)}/read`), jsonInit("POST", { last_message_id: lastMessageId }))
}

export async function markThreadRead(
  channelId: string,
  rootId: string,
  lastMessageId: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await fetchFn(
    messengerUrl(`/channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/read`),
    jsonInit("POST", { last_message_id: lastMessageId }),
  )
}

/** 승인 코드 비교(서버와 같은 규칙): 공백·대소문자 무시, step_code가 있으면 "plan step" 둘 다. */
export function approvalCodeMatches(approval: Pick<Approval, "plan_code" | "step_code">, input: string): boolean {
  const norm = (v: string) => v.replace(/\s+/g, "").toUpperCase()
  const given = norm(input)
  return given !== "" && given === norm(`${approval.plan_code}${approval.step_code}`)
}

export async function decideApproval(
  messageId: string,
  decision: "approve" | "reject",
  fetchFn: typeof fetch = fetch,
  code?: string,
): Promise<void> {
  const res = await fetchFn(messengerUrl(`/approvals/${encodeURIComponent(messageId)}`), jsonInit("POST", code === undefined ? { decision } : { decision, code }))
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

export async function uploadAttachment(file: File, fetchFn: typeof fetch = fetch): Promise<Attachment> {
  const form = new FormData()
  form.append("file", file, file.name)
  return readJson<Attachment>(await fetchFn(messengerUrl("/attachments"), { method: "POST", body: form }))
}

export async function loadAlerts(fetchFn: typeof fetch = fetch): Promise<MessengerAlert[]> {
  const data = await readJson<MessengerAlert[] | { alerts: MessengerAlert[] }>(
    await fetchFn(messengerUrl("/alerts"), { cache: "no-store" }),
  )
  return (Array.isArray(data) ? data : data.alerts) ?? []
}

export async function dismissAlert(messageId: string, targetId?: string, fetchFn: typeof fetch = fetch): Promise<void> {
  await readJson(
    await fetchFn(messengerUrl(`/alerts/${encodeURIComponent(messageId)}/dismiss`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(targetId ? { target_id: targetId } : {}),
    }),
  )
}

export async function dismissAllAlerts(fetchFn: typeof fetch = fetch): Promise<void> {
  await readJson(
    await fetchFn(messengerUrl("/alerts/dismiss-all"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  )
}

export const LAST_CHANNEL_STORAGE_KEY = "naia-messenger-last-channel"

export function readLastChannelId(): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null
    const val = window.localStorage.getItem(LAST_CHANNEL_STORAGE_KEY)
    return val && val.trim() ? val.trim() : null
  } catch {
    return null
  }
}

export function saveLastChannelId(channelId: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    window.localStorage.setItem(LAST_CHANNEL_STORAGE_KEY, channelId)
  } catch {
    // ignore storage errors
  }
}

export const COLLAPSED_THREADS_STORAGE_KEY = "naia-messenger-collapsed-threads"

export function loadCollapsedThreadChannels(): Record<string, boolean> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {}
    const raw = window.localStorage.getItem(COLLAPSED_THREADS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const result: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") result[k] = v
    }
    return result
  } catch {
    return {}
  }
}

export function saveCollapsedThreadChannels(map: Record<string, boolean>): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return
    window.localStorage.setItem(COLLAPSED_THREADS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // ignore storage errors
  }
}

export function resolveInitialChannelId(channels: Channel[], savedId: string | null): string | null {
  if (savedId && channels.some((c) => c.id === savedId)) return savedId
  return channels[0]?.id ?? null
}

export function resolveRestoredChannelId(
  channels: Channel[],
  initialChannelId: string | null | undefined,
  savedId: string | null,
): string | null {
  if (initialChannelId && channels.some((c) => c.id === initialChannelId)) return initialChannelId
  return resolveInitialChannelId(channels, savedId)
}

export function hasDraggedFiles(
  dataTransfer:
    | {
        types?: ArrayLike<string> | null
        files?: ArrayLike<unknown> | null
        items?: ArrayLike<{ kind?: string | null }> | null
      }
    | null
    | undefined,
): boolean {
  if (!dataTransfer) return false
  if (dataTransfer.files && dataTransfer.files.length > 0) return true
  if (dataTransfer.items && Array.from(dataTransfer.items).some((item) => item?.kind === "file")) {
    return true
  }
  if (dataTransfer.types) {
    return Array.from(dataTransfer.types).some((t) => {
      const lower = String(t).toLowerCase()
      return lower === "files" || lower === "application/x-moz-file"
    })
  }
  return false
}

export function extractDroppedFiles(
  dataTransfer:
    | {
        files?: ArrayLike<File> | null
        items?: ArrayLike<{ kind?: string | null; getAsFile?: () => File | null }> | null
      }
    | null
    | undefined,
): File[] {
  if (!dataTransfer) return []
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files)
  }
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const out: File[] = []
    for (const item of Array.from(dataTransfer.items)) {
      if (item?.kind === "file" && typeof item.getAsFile === "function") {
        const file = item.getAsFile()
        if (file) out.push(file)
      }
    }
    return out
  }
  return []
}

export type DropDraftTarget =
  | { kind: "thread"; key: string }
  | { kind: "main"; key: string }

export function resolveDropDraftTarget(params: {
  activeId: string | null | undefined
  threadRootId: string | null | undefined
  draftKey: string | null | undefined
}): DropDraftTarget | null {
  if (params.threadRootId && params.draftKey) {
    return { kind: "thread", key: params.draftKey }
  }
  if (params.activeId) {
    return { kind: "main", key: params.activeId }
  }
  return null
}

export interface ComposerHistoryState {
  index: number
  savedDraft: string
}

export function stepComposerHistory(params: {
  direction: "up" | "down"
  history: readonly string[]
  state: ComposerHistoryState
  currentText: string
  selectionStart: number
  selectionEnd: number
}): { handled: boolean; text: string; caret: number; state: ComposerHistoryState } {
  const { direction, history, state, currentText, selectionStart, selectionEnd } = params
  const noop = { handled: false, text: currentText, caret: selectionEnd, state }

  if (direction === "up") {
    if (history.length === 0) return noop
    if (state.index === -1) {
      if (currentText !== "") return noop
      const recalled = history[0] ?? ""
      return {
        handled: true,
        text: recalled,
        caret: recalled.length,
        state: { index: 0, savedDraft: currentText },
      }
    }
    if (currentText.includes("\n") && selectionStart > 0) return noop
    const nextIdx = Math.min(state.index + 1, history.length - 1)
    const recalled = history[nextIdx] ?? ""
    return {
      handled: true,
      text: recalled,
      caret: recalled.length,
      state: { index: nextIdx, savedDraft: state.savedDraft },
    }
  }

  // direction === "down"
  if (state.index === -1) return noop
  if (currentText.includes("\n") && selectionEnd < currentText.length) return noop
  if (state.index > 0) {
    const nextIdx = state.index - 1
    const recalled = history[nextIdx] ?? ""
    return {
      handled: true,
      text: recalled,
      caret: recalled.length,
      state: { index: nextIdx, savedDraft: state.savedDraft },
    }
  }
  const restored = state.savedDraft
  return {
    handled: true,
    text: restored,
    caret: restored.length,
    state: { index: -1, savedDraft: "" },
  }
}

export async function fetchGroups(fetchFn: typeof fetch = fetch): Promise<MessengerGroup[]> {
  const data = await readJson<{ groups?: MessengerGroup[] }>(await fetchFn(messengerUrl("/groups"), { cache: "no-store" }))
  return Array.isArray(data.groups) ? data.groups : []
}

export async function createGroup(
  input: {
    handle: string
    name: string
    members?: MessengerGroupMember[]
    has_docs_box?: boolean
    visibility?: MessengerGroupVisibility
    master_agent_id?: string | null
  },
  fetchFn: typeof fetch = fetch,
): Promise<MessengerGroup> {
  return readJson<MessengerGroup>(await fetchFn(messengerUrl("/groups"), jsonInit("POST", input)))
}

export async function updateGroup(
  groupId: string,
  patch: {
    handle?: string
    name?: string
    has_docs_box?: boolean
    visibility?: MessengerGroupVisibility
    master_agent_id?: string | null
  },
  fetchFn: typeof fetch = fetch,
): Promise<MessengerGroup> {
  return readJson<MessengerGroup>(await fetchFn(messengerUrl(`/groups/${encodeURIComponent(groupId)}`), jsonInit("PATCH", patch)))
}

export async function deleteGroup(groupId: string, fetchFn: typeof fetch = fetch): Promise<void> {
  const res = await fetchFn(messengerUrl(`/groups/${encodeURIComponent(groupId)}`), { method: "DELETE" })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

export async function addGroupMember(
  groupId: string,
  member: MessengerGroupMember,
  fetchFn: typeof fetch = fetch,
): Promise<MessengerGroupMember> {
  return readJson<MessengerGroupMember>(
    await fetchFn(messengerUrl(`/groups/${encodeURIComponent(groupId)}/members`), jsonInit("POST", member)),
  )
}

export async function removeGroupMember(
  groupId: string,
  memberId: string,
  memberKind?: "human" | "agent",
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const qs = memberKind ? `?member_kind=${encodeURIComponent(memberKind)}` : ""
  const res = await fetchFn(
    messengerUrl(`/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}${qs}`),
    { method: "DELETE" },
  )
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
}

export function attachmentHref(a: Attachment, teamSlug?: string | null): string {
  const base = a.url || messengerUrl(`/attachments/${encodeURIComponent(a.id)}`)
  if (!teamSlug) return base
  const hashIdx = base.indexOf("#")
  const noHash = hashIdx >= 0 ? base.slice(0, hashIdx) : base
  const hash = hashIdx >= 0 ? base.slice(hashIdx) : ""
  if (!(noHash === "/api/portal" || noHash.startsWith("/api/portal/") || noHash.startsWith("/api/portal?"))) return base
  if (/[?&]team=/.test(noHash)) return base
  return `${noHash}${noHash.includes("?") ? "&" : "?"}team=${encodeURIComponent(teamSlug)}${hash}`
}

// 올리기 전 화면에서 거르는 것(서버가 다시 거른다).
export function checkAttachment(name: string, size: number, locale: Locale = "ko"): string | null {
  const dict = getDict(locale)
  if (size > ATTACHMENT_MAX_BYTES) return dict["msg.attachTooBig"]
  const parts = name.toLowerCase().split(".")
  if (parts.length < 2 || parts[0] === "" || parts[parts.length - 1] === "" || name.includes("..")) return dict["msg.attachBadType"]
  const ext = parts[parts.length - 1]
  if (!ATTACHMENT_EXTS.includes(ext)) return dict["msg.attachBadType"]
  if (name.startsWith(".")) return dict["msg.attachBadType"]
  // 이중 확장자(보고서.pdf.exe 같은 것) 앞 조각이 실행형이면 거절
  if (parts.slice(1, -1).some((p) => /^(exe|bat|cmd|com|sh|ps1|js|mjs|cjs|msi|scr|vbs|jar|docm|xlsm|pptm|html|htm|svg)$/.test(p.trim()))) return dict["msg.attachBadType"]
  return null
}

export function formatBytes(size?: number): string {
  if (!size && size !== 0) return ""
  if (size < 1024) return `${size}B`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)}KB`
  return `${(size / 1024 / 1024).toFixed(1)}MB`
}

// ULID 는 시간순 문자열이라 id 로도 정렬되지만, 시각을 먼저 본다.
export function sortMessages(list: Message[]): Message[] {
  return [...list].sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? -1 : 1))
}

export function upsertMessage(list: Message[], msg: Message): Message[] {
  let i = list.findIndex((m) => m.id === msg.id)
  if (i < 0 && msg.txn_id) {
    i = list.findIndex((m) => m.delivery_status === "queued" && m.txn_id === msg.txn_id)
  }
  if (i < 0) return sortMessages([...list, msg])
  const next = [...list]
  const prev = next[i]
  const replacedQueued = prev.delivery_status === "queued" && prev.id !== msg.id
  next[i] = {
    ...prev,
    ...msg,
    delivery_status: msg.delivery_status ?? (replacedQueued ? "sent" : prev.delivery_status),
  }
  return sortMessages(next)
}

// 스레드: 맨 위 글(thread_root_id 없음)만 본문 목록에 두고 명시적 스레드 답글만 묶는다.
export function threadRootOf(m: Message): string | null {
  return m.thread_root_id || null
}

export function splitThreads(list: Message[]): { roots: Message[]; replies: Map<string, Message[]> } {
  const ids = new Set(list.map((m) => m.id))
  const roots: Message[] = []
  const replies = new Map<string, Message[]>()
  for (const m of list) {
    const root = threadRootOf(m)
    // 뿌리 글이 이 쪽에 없으면(옛 글) 본문 목록에 그냥 보인다.
    if (root && ids.has(root)) {
      const arr = replies.get(root) ?? []
      arr.push(m)
      replies.set(root, arr)
    } else {
      roots.push(m)
    }
  }
  return { roots, replies }
}

// SSE 이벤트 반영. 서버가 보내는 모양이 약속보다 넓을 수 있어 아는 필드만 쓴다.
export type StreamEventType = "message" | "message_updated" | "message_deleted" | "pin_updated" | "attachment" | "reaction" | "read" | "approval" | "alert" | "alert_dismissed" | "channel" | "channel_member" | "channel_deleted" | "channels_reordered" | "avatar_updated" | "group_updated" | "thread_created" | "thread_updated" | "thread_deleted"

export interface MessengerState {
  channels: Channel[]
  messages: Record<string, Message[]>
  alerts: MessengerAlert[]
  roles?: readonly MentionRole[]
  threadUnreadByRoot?: Record<string, number>
}

export function applyIncomingUnread(
  state: MessengerState,
  msg: Message,
  viewerId: string | null | undefined,
  activeChannelId: string | null | undefined,
  activeThreadId: string | null | undefined,
): MessengerState {
  // The dashboard viewer is a person; an agent with the same name is someone else.
  const mine = Boolean(viewerId && msg.author_id === viewerId && msg.author_kind !== "agent")
  if (mine) return state
  if (msg.thread_root_id) {
    if (activeThreadId === msg.thread_root_id) return state
    const prevMap = state.threadUnreadByRoot ?? {}
    return {
      ...state,
      threadUnreadByRoot: {
        ...prevMap,
        [msg.thread_root_id]: (prevMap[msg.thread_root_id] ?? 0) + 1,
      },
    }
  }
  if (msg.channel_id === activeChannelId) return state
  return {
    ...state,
    channels: state.channels.map((c) => (c.id === msg.channel_id ? { ...c, unread: c.unread + 1 } : c)),
  }
}

export function applyStreamEvent(
  state: MessengerState,
  type: StreamEventType,
  data: any,
  ctx: { activeChannelId: string | null; activeThreadId?: string | null; viewerId?: string | null },
): { state: MessengerState; refetchChannel?: string; refetchChannels?: boolean; refetchPins?: string } {
  if (!data || typeof data !== "object") return { state }
  if (type === "pin_updated") {
    const channelId = typeof data.channel_id === "string" ? data.channel_id : undefined
    return { state, refetchPins: channelId }
  }
  if (type === "message") {
    const msg = normalizeMessage(data)
    const list = state.messages[msg.channel_id]
    const known = list?.some((m) => m.id === msg.id)
    const messages = list ? { ...state.messages, [msg.channel_id]: upsertMessage(list, msg) } : state.messages
    const nextState: MessengerState = { ...state, messages }
    if (known) return { state: nextState }
    return {
      state: applyIncomingUnread(nextState, msg, ctx.viewerId, ctx.activeChannelId, ctx.activeThreadId ?? null),
    }
  }
  if (type === "message_updated" || type === "message_deleted") {
    const msg = normalizeMessage(data)
    const list = state.messages[msg.channel_id]
    const refetchPins = type === "message_deleted" && msg.channel_id ? msg.channel_id : undefined
    if (!list) return { state, refetchPins }
    return { state: { ...state, messages: { ...state.messages, [msg.channel_id]: upsertMessage(list, msg) } }, refetchPins }
  }
  if (type === "attachment") {
    // 이미 받은 글에 첨부가 붙었다는 알림이라 안 읽은 수는 건드리지 않는다.
    const msg = normalizeMessage(data)
    const list = state.messages[msg.channel_id]
    if (!list) return { state }
    return { state: { ...state, messages: { ...state.messages, [msg.channel_id]: upsertMessage(list, msg) } } }
  }
  if (type === "reaction" || type === "approval") {
    const messageId: string | undefined = data.message_id ?? data.id
    if (!messageId) return { state }
    let found: string | null = null
    const messages: Record<string, Message[]> = {}
    for (const [cid, list] of Object.entries(state.messages)) {
      messages[cid] = list.map((m) => {
        if (m.id !== messageId) return m
        found = cid
        if (type === "approval") {
          const approval = data.approval ?? data
          const base: Approval = m.approval ?? { plan_code: "", step_code: "", status: "pending" }
          return { ...m, approval: { ...base, ...pickApproval(approval) } }
        }
        if (Array.isArray(data.reactions)) return { ...m, reactions: data.reactions.map((r: Reaction) => fixMine(r, data, ctx.viewerId)) }
        return { ...m, reactions: applyReactionDelta(m.reactions, data, ctx.viewerId) }
      })
    }
    if (!found) return { state, refetchChannel: data.channel_id === ctx.activeChannelId ? data.channel_id : undefined }
    return { state: { ...state, messages } }
  }
  if (type === "read") {
    // Core sends a reader cursor, not an unread total. Without the viewer identity,
    // another person's cursor must not clear this viewer's unread count.
    if (data.channel_id && (data.unread === undefined || (data.reader_id && !ctx.viewerId))) {
      return { state, refetchChannels: true }
    }
    if (data.channel_id && (!ctx.viewerId || !data.reader_id || (data.reader_id === ctx.viewerId && data.reader_kind !== "agent"))) {
      const channels = state.channels.map((c) => (c.id === data.channel_id ? { ...c, unread: Number(data.unread) || 0 } : c))
      return { state: { ...state, channels } }
    }
    return { state }
  }
  if (type === "alert") {
    if (!data.message_id) return { state }
    if (data.cleared || data.stage === "none") {
      return { state: { ...state, alerts: state.alerts.filter((a) => a.message_id !== data.message_id || (data.target_id && a.target_id !== data.target_id)) } }
    }
    if (state.alerts.some((a) => a.message_id === data.message_id && a.target_id === data.target_id)) return { state }
    return { state: { ...state, alerts: [...state.alerts, data as MessengerAlert] } }
  }
  if (type === "alert_dismissed") {
    if (data.all) return { state: { ...state, alerts: [] } }
    if (!data.message_id) return { state }
    return {
      state: {
        ...state,
        alerts: state.alerts.filter((a) => a.message_id !== data.message_id || (data.target_id && a.target_id !== data.target_id)),
      },
    }
  }
  if (type === "channels_reordered") {
    const order = Array.isArray(data.order) ? data.order.filter((x: unknown): x is string => typeof x === "string") : []
    if (order.length === 0) return { state }
    const orderMap = new Map<string, number>()
    order.forEach((cid, idx) => orderMap.set(cid, idx))
    const nonDm = state.channels.filter((c) => c.kind !== "dm")
    const dms = state.channels.filter((c) => c.kind === "dm")
    const sortedNonDm = [...nonDm]
      .sort((a, b) => {
        const ia = orderMap.has(a.id) ? orderMap.get(a.id)! : Number.MAX_SAFE_INTEGER
        const ib = orderMap.has(b.id) ? orderMap.get(b.id)! : Number.MAX_SAFE_INTEGER
        return ia - ib
      })
      .map((c, idx) => (orderMap.has(c.id) ? { ...c, sort_order: idx } : c))
    return { state: { ...state, channels: [...sortedNonDm, ...dms] } }
  }
  if (type === "channel_deleted") {
    const channelId = typeof data.id === "string" ? data.id : undefined
    if (!channelId) return { state }
    const channels = state.channels.filter((c) => c.id !== channelId)
    const { [channelId]: _removed, ...messages } = state.messages
    const alerts = state.alerts.filter((a) => a.channel_id !== channelId)
    return { state: { ...state, channels, messages, alerts } }
  }
  if (type === "thread_deleted") {
    const rootId = typeof data.id === "string" ? data.id : undefined
    const channelId = typeof data.channel_id === "string" ? data.channel_id : undefined
    if (!rootId || !channelId) return { state }
    const list = state.messages[channelId]
    if (!list) return { state }
    const now = Date.now()
    const nextList = list.map((m) =>
      m.id === rootId || m.thread_root_id === rootId
        ? { ...m, body: "", deleted_at: m.deleted_at ?? now }
        : m,
    )
    return { state: { ...state, messages: { ...state.messages, [channelId]: nextList } } }
  }
  if (type === "channel" || type === "channel_member") {
    return { state, refetchChannels: true }
  }
  return { state }
}

function pickApproval(a: any): Partial<Approval> {
  const out: Partial<Approval> = {}
  for (const k of ["plan_code", "step_code", "status", "decided_by", "decided_at"] as const) {
    if (a[k] !== undefined) (out as any)[k] = a[k]
  }
  return out
}

function fixMine(r: Reaction, _data: any, _viewer?: string | null): Reaction {
  return { emoji: r.emoji, count: Number(r.count) || 0, mine: Boolean(r.mine) }
}

// {message_id, emoji, author_id, op:'add'|'remove'} 한 건짜리 이벤트
export function applyReactionDelta(list: Reaction[], data: any, viewerId?: string | null): Reaction[] {
  const emoji: string | undefined = data.emoji
  if (!emoji) return list
  const removing = data.op === "remove" || data.removed === true || data.action === "remove"
  const isMine = Boolean(viewerId && data.author_id === viewerId && data.author_kind !== "agent")
  const next = list.map((r) => ({ ...r }))
  const r = next.find((x) => x.emoji === emoji)
  if (removing) {
    if (!r) return list
    r.count = Math.max(0, r.count - 1)
    if (isMine) r.mine = false
    return next.filter((x) => x.count > 0)
  }
  if (r) {
    if (isMine && r.mine) return list
    r.count += 1
    if (isMine) r.mine = true
    return next
  }
  return [...next, { emoji, count: 1, mine: isMine }]
}

// 내가 누른 반응을 서버 답 전에 화면에 먼저 반영
export function optimisticReaction(list: Reaction[], emoji: string): Reaction[] {
  const r = list.find((x) => x.emoji === emoji)
  if (r?.mine) return applyReactionDelta(list, { emoji, author_id: "__me", op: "remove" }, "__me")
  return applyReactionDelta(list, { emoji, author_id: "__me" }, "__me")
}

// 승인 양식: 본문에서 제목·요약·문서 주소를 꺼낸다(판정은 서버의 approval 줄이 한다).
export interface ApprovalForm {
  title: string
  summary: string
  docUrl: string | null
  code: string | null
}

export function parseApprovalForm(body: string, approval?: Approval | null): ApprovalForm {
  const line = (re: RegExp) => body.match(re)?.[1]?.trim() ?? ""
  const title = line(/1\.\s*제목:\s*(.+)/)
  const summary = line(/2\.\s*요약:\s*([\s\S]*?)(?:\n\s*3\.\s*문서:|$)/)
  // 서버와 같이 첫 "3. 문서:" 줄 하나만 본다(뒷줄이 앞줄 주소를 대신 통과시키지 못하게).
  const docLine = body.match(/3\.\s*문서:[^\r\n]*/)?.[0] ?? ""
  const docUrl = docLine.match(/^3\.\s*문서:\s*(https?:\/\/\S+|\/d\/\S+)/)?.[1] ?? null
  const bodyCodes = extractApprovalCodesFromBody(body)
  const fromBody =
    bodyCodes.length >= 2 &&
    /^PLAN-[A-Z0-9]{6}$/.test(bodyCodes[0]!) &&
    /^STEP-[A-Z0-9]{6}$/.test(bodyCodes[1]!)
      ? `${bodyCodes[0]} ${bodyCodes[1]}`
      : bodyCodes[0] ?? null
  const plan = approval?.plan_code?.trim() ?? ""
  const step = approval?.step_code?.trim() ?? ""
  const code = plan ? (step ? `${plan} ${step}` : plan) : step || fromBody
  return { title, summary, docUrl, code }
}

// 글 속 /d/<키> 또는 /d/<출처>/<경로> 문서 주소(호스트는 무시)
export interface DocLinkRef {
  href: string
  key: string // "/d/..." 꼴
}

export function findDocLinks(body: string): DocLinkRef[] {
  const out: DocLinkRef[] = []
  const seen = new Set<string>()
  const re = /(https?:\/\/[^\s)<>\]]+)?(\/d\/[A-Za-z0-9._~%\-/]+)/g
  for (const m of body.matchAll(re)) {
    // 앞 글자가 주소 일부(예: /abc/d/..)면 건너뜀
    const start = m.index ?? 0
    if (!m[1] && start > 0 && /[A-Za-z0-9._~%\-/]/.test(body[start - 1])) continue
    const key = docLinkKey(m[0])
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ href: m[0], key })
  }
  return out
}

export function docLinkKey(href: string): string | null {
  const cleaned = href.trim().replace(/[.,;:!?]+$/, "")
  if (!cleaned) return null
  let u: URL
  try {
    u = /^https?:\/\//.test(cleaned) ? new URL(cleaned) : new URL(cleaned, "http://local")
  } catch {
    return null
  }
  const pathname = u.pathname.replace(/[.,;:!?]+$/, "")
  if (/^\/d\/[^/]+/.test(pathname)) {
    if (pathname.split("/").some((s) => s === "." || s === "..")) return null
    return pathname
  }
  if (pathname === "/docs") {
    const source = u.searchParams.get("source")?.trim() ?? ""
    const path = u.searchParams.get("path")?.trim() ?? ""
    if (!source || !path) return null
    if (path.split("/").some((s) => s === "." || s === "..")) return null
    return `/docs?source=${encodeURIComponent(source)}&path=${encodeURIComponent(path)}`
  }
  return null
}

const MAX_DOC_QUOTE_CHARS = 500

export function formatDocQuoteForChat({
  docKey,
  title,
  quote,
}: {
  docKey: string
  title: string
  quote: string
}): string {
  const safeTitle = (title.trim() || docKey).replace(/[\[\]\r\n]/g, " ")
  const normalized = quote.replace(/\r\n/g, "\n").trim()
  const capped =
    normalized.length > MAX_DOC_QUOTE_CHARS
      ? `${normalized.slice(0, MAX_DOC_QUOTE_CHARS).trimEnd()}…`
      : normalized
  const quotedLines = capped
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")
  return `> [📄 ${safeTitle}](${docKey})\n${quotedLines}`
}

export function appendQuoteToDraft(currentText: string, quoteBlock: string): string {
  if (currentText.trim().length > 0) {
    return `${currentText.trimEnd()}\n\n${quoteBlock}\n`
  }
  return `${quoteBlock}\n`
}

// /d/<출처>/<경로> 는 바로 풀고, /d/<키> 는 대시보드 짧은 주소가 넘겨 주는 /docs?source=&path= 에서 푼다.
export function parseDocTargetFromUrl(url: string): { source: string; path: string } | null {
  try {
    const u = new URL(url, "http://local")
    if (u.pathname === "/docs") {
      const source = u.searchParams.get("source")
      const path = u.searchParams.get("path")
      return source && path ? { source, path } : null
    }
    if (u.pathname.startsWith("/d/")) {
      const segs = u.pathname.slice(3).split("/").map(decodeURIComponent)
      if (segs.length >= 2) return { source: segs[0], path: segs.slice(1).join("/") }
    }
  } catch {
    return null
  }
  return null
}

import { docHashFromResponse } from "../docs/doc-hash"
import { isExpectedDocResponse } from "../docs/doc-reload"
import { inferKindFromPath, isBinaryMediaKind, type FileKind } from "../docs/kinds"

// 문서 미리보기(DocPreview) 새로고침용: 서버 즉시 동기화를 되도록이면 요청한다.
// 404·502·504·망 끊김은 모두 무시하고 거짓을 돌려준다.
// (서버 쪽 POST /api/portal/docs/sync 는 따로 두며, 프론트는 body 없이 부른다.)
export async function syncPortalDocs(fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn("/api/portal/docs/sync", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
    })
    return res.ok
  } catch {
    return false
  }
}

export async function resolveDocLink(
  key: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ source: string; path: string; content: string; baseHash?: string; fileKind?: FileKind }> {
  let target = parseDocTargetFromUrl(key)
  if (!target) {
    const res = await fetchFn(key, { redirect: "follow", cache: "no-store" })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    target = parseDocTargetFromUrl(res.url)
    if (!target) throw new Error("not a document")
  }
  const fileKind = inferKindFromPath(target.path)
  if (isBinaryMediaKind(fileKind)) {
    return { ...target, content: "", fileKind }
  }
  if (target.path.toLowerCase().endsWith(".md")) {
    try {
      const docRes = await fetchFn(
        `/api/portal/doc?source=${encodeURIComponent(target.source)}&path=${encodeURIComponent(target.path)}`,
        { cache: "no-store" },
      )
      // 로그인 넘김 HTML(200 text/html)이 글 내용을 덮지 않게 기대한 문서 답인지 먼저 가린다.
      if (docRes && docRes.ok && typeof docRes.text === "function" && isExpectedDocResponse(docRes)) {
        const content = await docRes.text()
        const baseHash = docHashFromResponse(docRes)
        return baseHash ? { ...target, content, baseHash } : { ...target, content }
      }
    } catch {
      // Fall back to /api/portal/text when /api/portal/doc is unavailable or unmocked
    }
  }
  const textRes = await fetchFn(
    `/api/portal/text?source=${encodeURIComponent(target.source)}&path=${encodeURIComponent(target.path)}`,
    { cache: "no-store" },
  )
  const data = await readJson<{ content?: string }>(textRes)
  if (typeof data.content !== "string") throw new Error("missing content")
  return { ...target, content: data.content }
}

// 입력창 @역할 자동 완성: 글자 위치 바로 앞의 @조각을 찾는다.
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const m = before.match(/(^|[\s(\[{])@([A-Za-z0-9가-힣ㄱ-ㅎㅏ-ㅣ._-]{0,24})$/)
  if (!m) return null
  return { start: caret - m[2].length - 1, query: m[2].toLowerCase() }
}

const HANGUL_CHOSEONG = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ"

function extractChoseong(text: string): string {
  let out = ""
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    if (code >= 0xac00 && code <= 0xd7a3) {
      out += HANGUL_CHOSEONG[Math.floor((code - 0xac00) / 588)]
    } else {
      out += ch
    }
  }
  return out
}

export function mentionCandidates(query: string, extras?: readonly MentionCandidate[]): MentionCandidate[] {
  const q = query.toLowerCase()
  const hasJamo = /[ㄱ-ㅎ]/.test(q)
  const includeBroadcast = extras !== undefined || q.length > 0
  const pool: MentionCandidate[] = [
    ...mentionRoles.map((r) => ({ ...r, kind: "role" as const })),
    ...(extras ?? []),
    ...(includeBroadcast ? BROADCAST_MENTION_CANDIDATES : []),
  ]
  const seen = new Set<string>()
  const deduped: MentionCandidate[] = []
  for (const item of pool) {
    const key = item.id.toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }
  if (!q) return deduped

  const starts: MentionCandidate[] = []
  const includes: MentionCandidate[] = []
  for (const c of deduped) {
    const idLower = c.id.toLowerCase()
    const labelLower = c.label.toLowerCase()
    const cho = hasJamo ? extractChoseong(labelLower) : ""
    if (idLower.startsWith(q) || labelLower.startsWith(q) || (hasJamo && cho.startsWith(q))) {
      starts.push(c)
    } else if (idLower.includes(q) || labelLower.includes(q) || (hasJamo && cho.includes(q))) {
      includes.push(c)
    }
  }
  return [...starts, ...includes]
}

export function mentionInsertToken(candidate: MentionCandidate): string {
  if (candidate.insertText) return candidate.insertText
  const label = candidate.label.trim()
  if (label && !/\s/.test(label) && /[^\x00-\x7f]/.test(label)) {
    return label
  }
  return candidate.id
}

export function applyMention(text: string, start: number, caret: number, roleId: string): { text: string; caret: number } {
  const insert = `@${roleId} `
  const next = text.slice(0, start) + insert + text.slice(caret)
  return { text: next, caret: start + insert.length }
}

// Enter 보내기, Shift+Enter 줄바꿈, 한글 조합 중 Enter 는 무시
export function composerKeyAction(e: { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number }): "send" | "newline" | null {
  if (e.key !== "Enter") return null
  if (e.isComposing || e.keyCode === 229) return null
  return e.shiftKey ? "newline" : "send"
}

export function codeLineCount(code: string): number {
  return code.replace(/\n$/, "").split("\n").length
}

export function shouldFoldCode(code: string): boolean {
  return codeLineCount(code) > CODE_FOLD_LINES
}

// 표 복사: 칸은 탭, 줄은 줄바꿈(스프레드시트에 붙이면 표로 들어간다)
export function tableToTsv(rows: string[][]): string {
  return rows.map((r) => r.map((c) => c.replace(/[\t\n]+/g, " ").trim()).join("\t")).join("\n")
}

export function tableElementRows(table: { rows: ArrayLike<{ cells: ArrayLike<{ textContent: string | null }> }> }): string[][] {
  return Array.from(table.rows, (row) => Array.from(row.cells, (cell) => cell.textContent ?? ""))
}

export function authorLabel(id: string): string {
  const role = mentionRoles.find((r) => r.id === id)
  return role ? role.label : id
}

export function messageAuthorLabel(m: Pick<Message, "author_id" | "author_name">): string {
  return m.author_name || authorLabel(m.author_id)
}

export function formatMessageTime(iso: string, now: Date = new Date(), locale: Locale = "ko"): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) return `${hh}:${mm}`
  if (locale === "en") return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${hh}:${mm}`
}

export function channelLabel(c: Pick<Channel, "name" | "kind">): string {
  return c.kind === "dm" ? authorLabel(c.name) : `# ${c.name}`
}

// /messages/<채널>/<글> 경로
export function parseMessagesPath(segs: string[] | undefined): { channelId: string | null; messageId: string | null } {
  const [c, m] = segs ?? []
  return { channelId: c ? decodeURIComponent(c) : null, messageId: m ? decodeURIComponent(m) : null }
}

export function messagesHref(channelId: string, messageId?: string | null): string {
  return `/messages/${encodeURIComponent(channelId)}${messageId ? `/${encodeURIComponent(messageId)}` : ""}`
}

export function alertText(a: MessengerAlert, channels: Channel[]): string {
  const who = a.target_id ? authorLabel(a.target_id) : "에이전트"
  const ch = channels.find((c) => c.id === a.channel_id)
  return `${ch ? channelLabel(ch) : "대화"} · ${who} 답이 30분째 없습니다`
}

// SSE 다시 붙기 간격(1·2·4·8·15초 상한)
export function reconnectDelay(attempt: number): number {
  return Math.min(15000, 1000 * 2 ** Math.max(0, attempt))
}

// 새로 여는 SSE 주소. 받은 마지막 id 가 있으면 그다음부터, 없으면 서버가 지금부터 보낸다(과거 재생 없음).
export function streamPath(lastEventId: string | null | undefined): string {
  return lastEventId && /^\d+$/.test(lastEventId) ? `/stream?last_event_id=${lastEventId}` : "/stream"
}

export interface AutoScrollOptions {
  isOwnMessage?: boolean
  nearBottom: boolean
  focusId?: string | null
}

/** Decide whether a message list should automatically scroll to the bottom. */
export function shouldAutoScrollToBottom(opts: AutoScrollOptions): boolean {
  if (opts.isOwnMessage) return true
  if (opts.focusId) return false
  return Boolean(opts.nearBottom)
}

export interface IgnoreScrollEventOptions {
  pendingChannelScroll: boolean
  nowMs: number
  lockUntilMs: number
}

/** Ignore layout-expansion onScroll events while a channel switch/entry bottom-scroll lock is active. */
export function shouldIgnoreScrollEvent(opts: IgnoreScrollEventOptions): boolean {
  return Boolean(opts.pendingChannelScroll || opts.nowMs < opts.lockUntilMs)
}

export interface ScrollableContainerLike {
  scrollTop: number
  scrollHeight: number
}

/** Scroll a message container to its bottom immediately and once more on the next animation frame. */
export function scrollContainerToBottom(
  el: ScrollableContainerLike | null | undefined,
  scheduleFrame?: (cb: () => void) => unknown,
): void {
  if (!el) return
  el.scrollTop = el.scrollHeight
  const raf = scheduleFrame ?? (typeof requestAnimationFrame === "function" ? requestAnimationFrame : null)
  if (raf) {
    raf(() => {
      el.scrollTop = el.scrollHeight
    })
  }
}

/** Create an onReply handler that selects the reply target and focuses the composer immediately. */
export function createReplySelectHandler(
  setReplyTarget: (m: Message) => void,
  focusComposer: () => void,
): (m: Message) => void {
  return (m: Message) => {
    setReplyTarget(m)
    focusComposer()
  }
}

export const MENTIONS_CLEARED_AFTER_KEY = "naia_mentions_cleared_after"

export interface MentionsClearedCursor {
  clearedAt: number
  lastMessageId?: string
}

function parseMentionTimestamp(value: number | string | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum)) return asNum
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function getSafeStorage<T extends Pick<Storage, "getItem"> | Pick<Storage, "setItem">>(
  storage?: T | null,
): T | null {
  if (storage !== undefined) return storage
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage as unknown as T
    }
  } catch {
    // Ignore restricted/SSR storage access
  }
  return null
}

export function readMentionsClearedAfter(
  storage?: Pick<Storage, "getItem"> | null,
): MentionsClearedCursor | null {
  const s = getSafeStorage(storage)
  if (!s) return null
  try {
    const raw = s.getItem(MENTIONS_CLEARED_AFTER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<MentionsClearedCursor> | number
    if (typeof parsed === "number" && Number.isFinite(parsed)) {
      return { clearedAt: parsed }
    }
    if (parsed && typeof parsed === "object" && typeof parsed.clearedAt === "number" && Number.isFinite(parsed.clearedAt)) {
      return typeof parsed.lastMessageId === "string" && parsed.lastMessageId
        ? { clearedAt: parsed.clearedAt, lastMessageId: parsed.lastMessageId }
        : { clearedAt: parsed.clearedAt }
    }
  } catch {
    // Ignore malformed localStorage value
  }
  return null
}

export function writeMentionsClearedAfter(
  cursor: MentionsClearedCursor,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const s = getSafeStorage(storage)
  if (!s) return
  try {
    s.setItem(MENTIONS_CLEARED_AFTER_KEY, JSON.stringify(cursor))
  } catch {
    // Ignore quota/SSR storage errors
  }
}

export function computeMentionsClearedCursor(
  mentions: ReadonlyArray<Pick<MentionItem, "message_id" | "created_at">>,
  nowMs: number = Date.now(),
): MentionsClearedCursor {
  let clearedAt = nowMs
  let lastMessageId: string | undefined
  for (const item of mentions) {
    const ts = parseMentionTimestamp(item.created_at)
    if (ts !== null && ts > clearedAt) clearedAt = ts
    if (item.message_id && (!lastMessageId || item.message_id > lastMessageId)) {
      lastMessageId = item.message_id
    }
  }
  return lastMessageId ? { clearedAt, lastMessageId } : { clearedAt }
}

export function filterClearedMentions<T extends Pick<MentionItem, "message_id" | "created_at">>(
  mentions: ReadonlyArray<T>,
  cursor: MentionsClearedCursor | null,
): T[] {
  if (!cursor) return [...mentions]
  return mentions.filter((item) => {
    const ts = parseMentionTimestamp(item.created_at)
    if (ts !== null) {
      if (ts > cursor.clearedAt) return true
      if (ts < cursor.clearedAt) return false
      return cursor.lastMessageId ? item.message_id > cursor.lastMessageId : false
    }
    if (cursor.lastMessageId) {
      return item.message_id > cursor.lastMessageId
    }
    return false
  })
}

export function collectUnreadMentionLatestByChannel(
  mentions: ReadonlyArray<Pick<MentionItem, "message_id" | "channel_id" | "created_at" | "unread">>,
): Array<{ channelId: string; lastMessageId: string }> {
  const latestByChannel = new Map<string, { messageId: string; ts: number }>()
  for (const item of mentions) {
    if (!item.unread || !item.channel_id || !item.message_id) continue
    const ts = parseMentionTimestamp(item.created_at) ?? -1
    const prev = latestByChannel.get(item.channel_id)
    if (!prev || ts > prev.ts || (ts === prev.ts && item.message_id > prev.messageId)) {
      latestByChannel.set(item.channel_id, { messageId: item.message_id, ts })
    }
  }
  return Array.from(latestByChannel.entries()).map(([channelId, v]) => ({
    channelId,
    lastMessageId: v.messageId,
  }))
}

const APPROVAL_CODE_TOKEN_SRC =
  "(?:DEPLOY|MAIL|APPROVE|ADK|NAIA|AX|PROD|DEV|RELEASE|SEND|PAY|PUBLISH|EXEC|PLAN|STEP)(?:-[A-Z0-9]{2,16}){1,4}"

const APPROVAL_CODE_SCAN_RE = new RegExp(
  `(?<![A-Za-z0-9_/-])(${APPROVAL_CODE_TOKEN_SRC})(?![A-Za-z0-9_-])`,
  "g",
)
const APPROVAL_CODE_TEST_RE = new RegExp(
  `(?<![A-Za-z0-9_/-])(${APPROVAL_CODE_TOKEN_SRC})(?![A-Za-z0-9_-])`,
)

function stripFencedBlocksPreservingLines(body: string): string {
  return body.replace(/(```|~~~)[\s\S]*?\1/g, (m) => m.replace(/[^\n]/g, ""))
}

// Matches explicit section headers (Korean & English, optional heading/bullet/bold/number/parenthetical label):
//   "4. 승인 코드:", "4. 승인 코드", "4. 승인 코드 (신규):", "4. 승인 코드 PLAN-AB12CD STEP-EF34GH",
//   "**4. 승인 코드:** `MAIL-333333`", "## 승인 코드", "- 승인 코드: MAIL-333333", "Approval code: MAIL-333333"
// Rejects mid-sentence prose like "승인 코드는 카드 아래..." or "앞선 승인 코드는 쓰지 않습니다".
const APPROVAL_SECTION_HEADER_RE = new RegExp(
  `^[ \\t]*(?:#{1,6}[ \\t]+)?(?:[-*•][ \\t]+)?(?:\\*{1,2})?(?:\\d+[.)][ \\t]+)?(?:\\*{1,2})?(?:승인[ \\t]*코드|approval[ \\t]*codes?)(?:[ \\t]*\\([^)\\r\\n]{1,40}\\))?(?:\\*{1,2})?(?:[ \\t]*[:：](.*)|[ \\t]*$|[ \\t]+((?:\`?${APPROVAL_CODE_TOKEN_SRC}\`?)(?:[\\s,/]+.*)?))$`,
  "i",
)

// Terminates the approval section on next numbered heading ("5. 참고:"), markdown heading ("## 참고"), or HR ("---").
const APPROVAL_SECTION_END_RE =
  /^[ \t]*(?:(?:\*{1,2})?\d+[.)][ \t]+\S|#{1,6}[ \t]+\S|(?:---+|\*\*\*+|___+)[ \t]*$)/

const PLACEHOLDER_APPROVAL_WORDS = new Set(["EXAMPLE", "SAMPLE", "DUMMY", "PLACEHOLDER", "TEST"])
const REPEATED_PLACEHOLDER_SEGMENT_RE = /^([XYZ09])\1{3,}$/

export function isPlaceholderApprovalCode(code: string): boolean {
  const segments = code.toUpperCase().split("-")
  return segments.some(
    (seg) => REPEATED_PLACEHOLDER_SEGMENT_RE.test(seg) || PLACEHOLDER_APPROVAL_WORDS.has(seg),
  )
}

export function hasApprovalCodeContext(
  _body: string,
  opts?: { channelId?: string | null; hasApproval?: boolean },
): boolean {
  if (opts?.hasApproval === true) return true
  if (opts?.channelId === "업무-요청") return true
  return false
}

export function extractApprovalSectionLines(body: string): {
  hasSection: boolean
  lines: string[]
} {
  if (!body) return { hasSection: false, lines: [] }
  const rawLines = stripFencedBlocksPreservingLines(body).split(/\r?\n/)
  let hasSection = false
  let inSection = false
  let lines: string[] = []
  for (const rawLine of rawLines) {
    // Ignore markdown blockquotes so quoted previous approval messages never open or pollute a section.
    if (/^[ \t]*>/.test(rawLine)) continue
    const m = APPROVAL_SECTION_HEADER_RE.exec(rawLine)
    if (m) {
      hasSection = true
      inSection = true
      // Reset on each new explicit approval section header (last explicit section wins; prevents accumulation).
      lines = []
      const inlineRest = (m[1] ?? m[2] ?? "").trim()
      if (inlineRest) lines.push(inlineRest)
      continue
    }
    if (inSection) {
      if (APPROVAL_SECTION_END_RE.test(rawLine)) {
        inSection = false
        continue
      }
      lines.push(rawLine)
    }
  }
  return { hasSection, lines }
}

// Left-negated pivots: old code BEFORE pivot, active code AFTER pivot.
const LEFT_NEGATING_PIVOT_RE =
  /(?:대신에?|말고는?|말고|쓰지\s*않고|쓰지\s*마시고|사용하지\s*않고|사용하지\s*마시고|폐기하고|폐기되고|취소하고|취소되고|무시하고|아니라|\b(?:replaced|superseded)\s+by\b)/i

// Right-negated pivots: active code BEFORE pivot, old code AFTER pivot.
const RIGHT_NEGATING_PIVOT_RE =
  /(?:\binstead\s+of\b|\brather\s+than\b|\breplac(?:es|ing)\b|\bsupersed(?:es|ing)\b)/i

// General superseded/cancelled context markers.
const SUPERSEDED_CONTEXT_RE =
  /(?:앞\s*코드|이전\s*코드|기존\s*코드|옛\s*코드|구\s*코드|폐기|취소|무효|사용하지|쓰지\s*않|쓰지\s*마|무시|\bsuperseded\b|\breplaced\b|\bdeprecated\b|\bcancel(?:led|ed)?\b|\bobsolete\b|\bdo\s+not\s+use\b|\bdon'?t\s+use\b|\bno\s+longer\s+valid\b)/i

// "대체" marks a clause superseded UNLESS it is instrumental "<CODE>(으)로 대체" (which names the NEW code).
const REPLACE_VERB_RE = /대체(?:됨|되었|됐|하|한|된)?/
const INSTRUMENTAL_REPLACEMENT_RE = new RegExp(
  `\`?${APPROVAL_CODE_TOKEN_SRC}\`?\\s*(?:으?로)\\s*대체`,
)

// Parenthetical superseded cue (e.g. "(폐기)", "(이전 코드 MAIL-111111 대체)", "(replaces MAIL-111111)").
const PAREN_SUPERSEDED_TAG_RE =
  /(?:이전|앞\s*코드|기존|구\s*코드|폐기|취소|무효|대체|사용하지|쓰지\s*않|쓰지\s*마|무시|\bsupersed(?:ed|es|ing)\b|\breplac(?:ed|es|ing)\b|\bdeprecated\b|\bcancel(?:led|ed)?\b|\bobsolete\b|\bold\b|\bprevious\b|\bdo\s+not\s+use\b)/i

const CODE_WITH_PAREN_RE = new RegExp(
  `(\`?${APPROVAL_CODE_TOKEN_SRC}\`?)\\s*\\(([^()\\n]{1,120})\\)`,
  "g",
)

function isClauseSuperseded(clause: string): boolean {
  if (SUPERSEDED_CONTEXT_RE.test(clause)) return true
  if (REPLACE_VERB_RE.test(clause) && !INSTRUMENTAL_REPLACEMENT_RE.test(clause)) return true
  return false
}

function preprocessApprovalLine(line: string): string {
  // 1. Strip strikethrough spans and URLs
  let cleaned = line
    .replace(/~~[^~\n]+~~/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
  // 2a. Remove `<CODE> (<superseded tag with no code>)`, e.g. "MAIL-111111 (폐기)"
  cleaned = cleaned.replace(CODE_WITH_PAREN_RE, (full, _code, inner: string) =>
    !APPROVAL_CODE_TEST_RE.test(inner) && PAREN_SUPERSEDED_TAG_RE.test(inner) ? " " : full,
  )
  // 2b. Remove `(<superseded note containing old code>)`, e.g. "(이전 코드 MAIL-111111 대체)"
  cleaned = cleaned.replace(/\(([^()\n]{1,160})\)/g, (full, inner: string) =>
    APPROVAL_CODE_TEST_RE.test(inner) && PAREN_SUPERSEDED_TAG_RE.test(inner) ? " " : full,
  )
  return cleaned
}

function hasNonCodeProse(segment: string): boolean {
  return segment.replace(APPROVAL_CODE_SCAN_RE, "").replace(/[`\s()[\]:：,.-]/g, "").length > 0
}

function splitApprovalClauses(line: string): string[] {
  const cleaned = preprocessApprovalLine(line)
  const strongParts = cleaned.split(/(?:[;·/|→⇒]|->|=>|(?<=\.)\s+)/)
  const clauses: string[] = []
  for (const part of strongParts) {
    const pieces = part.split(",")
    let buf = pieces[0] ?? ""
    for (let i = 1; i < pieces.length; i++) {
      const next = pieces[i]!
      // Split on comma ONLY when BOTH sides contain prose:
      //   - Keeps "이전 코드: MAIL-111111, MAIL-222222" together (right has no prose -> drops both)
      //   - Keeps "MAIL-111111, MAIL-222222는 쓰지 않습니다" together (left has no prose -> drops both)
      //   - Splits "앞 코드 MAIL-111111은 폐기하고, 새 코드 MAIL-333333으로 승인해 주세요" (both prose -> keeps new)
      if (hasNonCodeProse(buf) && hasNonCodeProse(next)) {
        clauses.push(buf)
        buf = next
      } else {
        buf = `${buf},${next}`
      }
    }
    clauses.push(buf)
  }
  return clauses
}

function extractCodesFromClause(clause: string): string[] {
  const matches = Array.from(clause.matchAll(APPROVAL_CODE_SCAN_RE))
  if (matches.length === 0) return []

  if (matches.length >= 2) {
    const leftPivot = LEFT_NEGATING_PIVOT_RE.exec(clause)
    if (leftPivot) {
      const splitIdx = leftPivot.index + leftPivot[0].length
      const before = clause.slice(0, splitIdx)
      const after = clause.slice(splitIdx)
      if (APPROVAL_CODE_TEST_RE.test(before) && APPROVAL_CODE_TEST_RE.test(after)) {
        return extractCodesFromClause(after)
      }
    }
    const rightPivot = RIGHT_NEGATING_PIVOT_RE.exec(clause)
    if (rightPivot) {
      const before = clause.slice(0, rightPivot.index)
      const after = clause.slice(rightPivot.index)
      if (APPROVAL_CODE_TEST_RE.test(before) && APPROVAL_CODE_TEST_RE.test(after)) {
        return extractCodesFromClause(before)
      }
    }
  }

  if (isClauseSuperseded(clause)) return []
  const out: string[] = []
  for (const m of matches) {
    const code = m[1]
    if (code && !isPlaceholderApprovalCode(code)) out.push(code)
  }
  return out
}

/**
 * Extracts up to 5 unique approval codes from a message body.
 * When an explicit approval section header exists, scans ONLY that section
 * (fail-closed: empty/placeholder section yields []); otherwise scans
 * non-blockquote lines with superseded/cancelled filtering.
 */
export function extractApprovalCodesFromBody(body: string): string[] {
  if (!body) return []
  const { hasSection, lines: sectionLines } = extractApprovalSectionLines(body)
  const targetLines = hasSection
    ? sectionLines
    : stripFencedBlocksPreservingLines(body)
        .split(/\r?\n/)
        .filter((l) => !/^[ \t]*>/.test(l))

  const seen = new Set<string>()
  const result: string[] = []
  for (const line of targetLines) {
    for (const clause of splitApprovalClauses(line)) {
      for (const code of extractCodesFromClause(clause)) {
        if (seen.has(code)) continue
        seen.add(code)
        result.push(code)
        if (result.length >= 5) return result
      }
    }
  }
  return result
}

export function formatApprovalCopyTemplate(code: string, locale: Locale = "ko"): string {
  return locale === "en" ? `${code} approve` : `${code} 승인`
}

export type MobileBackAction =
  | "close-panel"
  | "close-thread"
  | "show-channel-list"
  | "prompt-exit"
  | "allow-exit"

export function resolveMobileBackAction(state: {
  hasOpenPanel: boolean
  hasActiveThread: boolean
  isMobileChatView: boolean
  isMobileViewport?: boolean
  nowMs: number
  lastExitPromptMs: number
  exitWindowMs?: number
}): MobileBackAction {
  if (state.hasOpenPanel) return "close-panel"
  if (state.isMobileViewport && (state.hasActiveThread || state.isMobileChatView)) {
    return "show-channel-list"
  }
  if (state.hasActiveThread) return "close-thread"
  if (state.isMobileChatView) return "show-channel-list"
  const windowMs = state.exitWindowMs ?? 2000
  if (state.lastExitPromptMs > 0 && state.nowMs - state.lastExitPromptMs <= windowMs) {
    return "allow-exit"
  }
  return "prompt-exit"
}

export interface UnreadSidebarTarget {
  kind: "channel" | "thread"
  id: string
  channelId: string
  unread: number
  mentions?: number
}

export interface UnreadSidebarTargetOptions {
  excludeChannelId?: string | null
  excludeThreadId?: string | null
}

export function unreadTargetSelector(target: UnreadSidebarTarget): string {
  return target.kind === "channel"
    ? `[data-testid="channel-item"][data-channel-id="${target.id}"]`
    : `[data-testid="sidebar-thread-item-${target.id}"]`
}

export function collectUnreadSidebarTargets(
  channels: ReadonlyArray<{ id: string; unread?: number; unread_mentions_count?: number }>,
  threads: ReadonlyArray<{ id: string; channel_id: string; unread?: number }>,
  unreadByChannel: Record<string, number> = {},
  threadUnreadByRoot: Record<string, number> = {},
  options?: UnreadSidebarTargetOptions,
): UnreadSidebarTarget[] {
  const excludeChannelId = options?.excludeChannelId ?? null
  const excludeThreadId = options?.excludeThreadId ?? null
  const targets: UnreadSidebarTarget[] = []
  const threadsByChannel = new Map<string, Array<{ id: string; channel_id: string; unread?: number }>>()
  for (const th of threads) {
    const list = threadsByChannel.get(th.channel_id)
    if (list) list.push(th)
    else threadsByChannel.set(th.channel_id, [th])
  }
  const visitedThreadIds = new Set<string>()
  for (const ch of channels) {
    const chUnread = unreadByChannel[ch.id] ?? ch.unread ?? 0
    const chMentions = ch.unread_mentions_count ?? 0
    if (
      (chUnread > 0 || chMentions > 0) &&
      !(excludeChannelId !== null && ch.id === excludeChannelId)
    ) {
      targets.push({
        kind: "channel",
        id: ch.id,
        channelId: ch.id,
        unread: Math.max(chUnread, chMentions),
        ...(chMentions > 0 ? { mentions: chMentions } : {}),
      })
    }
    const chThreads = threadsByChannel.get(ch.id)
    if (chThreads) {
      for (const th of chThreads) {
        visitedThreadIds.add(th.id)
        const thUnread = threadUnreadByRoot[th.id] ?? th.unread ?? 0
        if (thUnread > 0 && !(excludeThreadId !== null && th.id === excludeThreadId)) {
          targets.push({ kind: "thread", id: th.id, channelId: th.channel_id, unread: thUnread })
        }
      }
    }
  }
  for (const th of threads) {
    if (visitedThreadIds.has(th.id)) continue
    const thUnread = threadUnreadByRoot[th.id] ?? th.unread ?? 0
    if (thUnread > 0 && !(excludeThreadId !== null && th.id === excludeThreadId)) {
      targets.push({ kind: "thread", id: th.id, channelId: th.channel_id, unread: thUnread })
    }
  }
  return targets
}

export function stepUnreadIndex(
  currentIdx: number,
  total: number,
  direction: "prev" | "next",
): number {
  if (total <= 0) return -1
  if (currentIdx < 0 || currentIdx >= total) {
    return direction === "next" ? 0 : total - 1
  }
  return (currentIdx + (direction === "next" ? 1 : -1) + total) % total
}

export interface CoalescedRefetchOptions {
  debounceMs?: number
  minIntervalMs?: number
}

export interface CoalescedRefetch<T> {
  trigger: (immediate?: boolean) => Promise<T | undefined>
  cancel: () => void
}

export function createCoalescedRefetch<T>(
  fn: () => Promise<T>,
  opts: CoalescedRefetchOptions = {},
): CoalescedRefetch<T> {
  const debounceMs = Math.max(0, opts.debounceMs ?? 600)
  const minIntervalMs = Math.max(0, opts.minIntervalMs ?? 1500)
  let inFlight: Promise<T | undefined> | null = null
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastCompletedAt = 0
  let pendingResolvers: Array<(value: T | undefined) => void> = []
  let generation = 0

  const flushResolvers = (value: T | undefined) => {
    const list = pendingResolvers
    pendingResolvers = []
    for (const resolve of list) resolve(value)
  }

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const schedule = (delayMs: number) => {
    clearTimer()
    timer = setTimeout(() => {
      timer = null
      if (inFlight) {
        dirty = true
        return
      }
      void execute()
    }, Math.max(0, delayMs))
  }

  const execute = (): Promise<T | undefined> => {
    clearTimer()
    dirty = false
    const myGen = generation
    const p = (async () => {
      try {
        return await fn()
      } finally {
        lastCompletedAt = Date.now()
        inFlight = null
        if (myGen === generation && dirty) {
          dirty = false
          schedule(minIntervalMs)
        }
      }
    })()
    inFlight = p
    void p.then(
      (val) => flushResolvers(val),
      () => flushResolvers(undefined),
    )
    return p
  }

  const trigger = (immediate = false): Promise<T | undefined> => {
    if (inFlight) {
      if (!immediate) {
        dirty = true
      }
      return inFlight
    }
    if (immediate) {
      return execute()
    }
    const sinceLast = lastCompletedAt > 0 ? Date.now() - lastCompletedAt : Number.POSITIVE_INFINITY
    const waitMs = Math.max(debounceMs, sinceLast < minIntervalMs ? minIntervalMs - sinceLast : 0)
    return new Promise<T | undefined>((resolve) => {
      pendingResolvers.push(resolve)
      schedule(waitMs)
    })
  }

  const cancel = () => {
    generation++
    dirty = false
    clearTimer()
    flushResolvers(undefined)
  }

  return { trigger, cancel }
}
