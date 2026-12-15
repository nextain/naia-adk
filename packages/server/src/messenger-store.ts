import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { isExactPositiveP0Reply } from './p0-approval-verify.js';
import { chmodSync, closeSync, constants, fchmodSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { mergeExternalRoles, messengerRoleIds, messengerRoles, type MessengerRole } from './messenger-roles.js'

export type ExternalAgentPreset = 'muse' | 'dots' | 'buzz' | 'claude-duet' | 'custom';
export type ExternalAgentTransport = 'https' | 'tailnet';
export type ExternalInviteStatus =
  | 'open'
  | 'pending'
  | 'approved'
  | 'redeemed'
  | 'rejected'
  | 'expired'
  | 'expired_token'
  | 'revoked';

export interface ExternalRoleRecord {
  roleId: string;
  label: string;
  aliases: string[];
  preset: ExternalAgentPreset;
  allowedChannels: string[];
  minCreatedAt: number;
  rateLimitPerMin: number;
  transport: ExternalAgentTransport;
  tokenHash: string;
  approvedBy: string;
  approvedAt: number;
  lastClaimIp: string | null;
  revokedAt: number | null;
  revokedBy: string | null;
}

export interface ExternalInviteRecord {
  id: string;
  inviteSecretHash: string;
  claimSecretHash: string | null;
  status: ExternalInviteStatus;
  preset: ExternalAgentPreset;
  roleId: string;
  label: string;
  aliases: string[];
  allowedChannels: string[];
  rateLimitPerMin: number;
  transport: ExternalAgentTransport;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  claimedAt: number | null;
  claimedName: string | null;
  claimClientVersion: string | null;
  claimIp: string | null;
  claimUserAgent: string | null;
  claimReferer: string | null;
  approvedBy: string | null;
  approvedAt: number | null;
  rejectedBy: string | null;
  rejectedAt: number | null;
  rejectReason: string | null;
  tokenExpiresAt: number | null;
  redeemedAt: number | null;
}

export interface AgentTokenScope {
  allowedChannels?: ReadonlySet<string> | null;
  minCreatedAt?: number | null;
  external?: boolean;
  rateLimitPerMin?: number | null;
}

export interface MessengerAuthor { id: string; kind: 'human' | 'agent'; scope?: AgentTokenScope }
export type ChannelVisibility = 'public' | 'private';
export type ChannelMemberRole = 'admin' | 'member';
export interface ChannelMember {
  memberId: string;
  memberKind: 'human' | 'agent';
  role: ChannelMemberRole;
  addedAt: number;
}
export interface SearchMessageResult {
  id: string;
  channel_id: string;
  author: string;
  author_id: string;
  author_kind: 'human' | 'agent';
  body: string;
  created_at: number;
  thread_root_id: string | null;
}
export interface MentionItem {
  message_id: string;
  channel_id: string;
  author: string;
  author_id: string;
  author_kind: 'human' | 'agent';
  body: string;
  created_at: number;
  thread_root_id: string | null;
  unread: boolean;
}
export interface PinnedMessageItem {
  message_id: string;
  channel_id: string;
  pinned_by: string;
  pinned_at: string;
  author: string;
  body: string;
  created_at: number;
}
export interface PushSubscriptionPublic {
  id: string;
  actor: string;
  endpoint: string;
  device_label: string | null;
  created_at: string;
}
export interface PushSubscriptionRaw {
  id: string;
  actor: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel: string | null;
  created_at: string;
}
export interface MessengerAvatar {
  actor_id: string;
  actor_kind: 'human' | 'agent';
  image_path: string | null;
  mime: string | null;
  emoji: string | null;
  updated_at: number;
}
export interface MessengerGroupMember {
  member_id: string;
  member_kind: 'human' | 'agent';
}
export type GroupVisibility = 'open' | 'restricted';
export interface MessengerGroup {
  id: string;
  handle: string;
  name: string;
  has_docs_box: boolean;
  visibility: GroupVisibility;
  master_agent_id: string | null;
  members: MessengerGroupMember[];
  created_at: number;
}
const GROUP_HANDLE_RE = /^[\p{L}\p{N}_-]{1,32}$/u;
const RESERVED_GROUP_HANDLES = new Set(['everyone', '전체']);
export function matchesGroupMention(body: string, group: Pick<MessengerGroup, 'handle' | 'name'>): boolean {
  if (!body) return false;
  if (group.handle) {
    const handleRe = new RegExp(`(?<![\\p{L}\\p{N}_@])@${escapeMentionRegExp(group.handle)}(?![\\p{L}\\p{N}_-])`, 'iu');
    if (handleRe.test(body)) return true;
  }
  if (group.name && group.name.toLowerCase() !== group.handle.toLowerCase()) {
    const nameRe = new RegExp(`(?<![\\p{L}\\p{N}_@])@${escapeMentionRegExp(group.name)}(?![\\p{L}\\p{N}_-])`, 'iu');
    if (nameRe.test(body)) return true;
  }
  return false;
}
const escapeMentionRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Every @ spelling that resolves to a role's canonical id: id, label, and each alias. */
export function roleMentionSpellings(role: MessengerRole): string[] {
  const out = [role.id];
  if (role.label && role.label.toLowerCase() !== role.id.toLowerCase()) out.push(role.label);
  for (const alias of role.aliases ?? []) {
    if (alias && alias.toLowerCase() !== role.id.toLowerCase()
      && (!role.label || alias.toLowerCase() !== role.label.toLowerCase())) out.push(alias);
  }
  return out;
}
export function extractMentions(body: string, roles: readonly MessengerRole[] = messengerRoles()): string[] {
  if (typeof body !== 'string' || !body) return [];
  const seen = new Set<string>();
  const re = /(?<![\p{L}\p{N}_@])@([a-zA-Z0-9._-]+)/gu;
  for (const match of body.matchAll(re)) {
    const id = match[1].replace(/[._-]+$/, '').toLowerCase();
    if (id) seen.add(id);
  }
  for (const role of roles) {
    for (const spelling of roleMentionSpellings(role)) {
      if (spelling.toLowerCase() === role.id.toLowerCase()) continue;
      const spellingRe = new RegExp(`(?<![\\p{L}\\p{N}_@])@${escapeMentionRegExp(spelling)}(?![\\p{L}\\p{N}_-])`, 'iu');
      if (spellingRe.test(body)) {
        seen.add(role.id.toLowerCase());
        break;
      }
    }
  }
  return Array.from(seen);
}
export function normalizeMentionId(raw: string, roles: readonly MessengerRole[] = messengerRoles()): string {
  const cleaned = raw.trim().replace(/^@+/, '').trim();
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  for (const role of roles) {
    if (role.label && role.label.toLowerCase() === lower) {
      return role.id.toLowerCase();
    }
    for (const alias of role.aliases ?? []) {
      if (alias && alias.toLowerCase() === lower) {
        return role.id.toLowerCase();
      }
    }
  }
  return lower;
}
export interface MessageFilterOptions {
  channelId?: string;
  authorKind?: 'human' | 'agent';
  authorId?: string;
  mentions?: string;
  before?: string;
  since?: string;
  limit?: number;
}
export interface FilteredMessengerMessage extends MessengerMessage {
  channel_name: string;
}
export interface TimelineMessagesOptions {
  limit?: number;
  since?: number;
  sinceId?: string;
  afterCursor?: string;
  before?: number;
  beforeId?: string;
  beforeCursor?: string;
  cursor?: string;
  authorKind?: 'human' | 'agent';
  channelId?: string;
  excludeDeleted?: boolean;
  order?: 'asc' | 'desc';
  teamSlug?: string | null;
}
export interface TimelineMessagesResult {
  messages: FilteredMessengerMessage[];
  next_before: number | null;
  next_cursor: string | null;
  order: 'asc' | 'desc';
  has_more: boolean;
}
export interface ChannelThreadSummary {
  id: string;
  channel_id: string;
  title: string;
  body: string;
  author_id: string;
  owner_agent_id?: string | null;
  reply_count: number;
  last_activity_at: number;
  unread?: number;
}
export type ApprovalDecisionMethod = 'button' | 'code' | 'reply_allowlist';
export interface MessengerMessage {
  id: string; channel_id: string; author_id: string; author_kind: 'human' | 'agent';
  /** A person's latest display name; null for agents and for people the gate has not named. */
  author_name: string | null;
  body: string; reply_to_id: string | null; thread_root_id: string | null;
  thread_title?: string | null;
  txn_id?: string | null; task_id?: string | null;
  created_at: number; edited_at: number | null; deleted_at?: number | null; deleted_by?: string | null;
  /** Monotonic edit counter: incremented by the same UPDATE that changes the body (A->B->A detectable). */
  edit_version: number;
  /** Frozen parent fingerprint for replies: parent body sha256 + parent edit_version at reply time. */
  reply_parent_body_sha256: string | null;
  reply_parent_edit_version: number | null;
  /**
   * Origin-context depth signal: number of non-deleted replies rooted at this
   * message (`thread_root_id = ?`). Lets clients show full thread depth cleanly.
   */
  explicit_thread_reply_count: number;
  reactions: { emoji: string; count: number; mine: boolean }[];
  attachments: Record<string, unknown>[];
  approval: {
    plan_code: string; step_code: string; status: string;
    decided_by: string | null; decided_at: number | null;
    approved_body_sha256: string | null;
    decision_method: ApprovalDecisionMethod | null;
    decision_message_id: string | null;
  } | null;
}
/** sha256 hex of a message body (forms, parents, decision receipts all share it). */
export function sha256HexBody(body: string): string {
  return createHash('sha256').update(String(body ?? ''), 'utf8').digest('hex');
}
export interface MessengerMessageAuditRecord {
  id: string;
  channel_id: string;
  author_id: string;
  author_kind: 'human' | 'agent';
  body: string;
  reply_to_id: string | null;
  thread_root_id: string | null;
  thread_title: string | null;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  deleted_by: string | null;
  channel_deleted_at: number | null;
  channel_deleted_by: string | null;
}
export const SAFE_BRIDGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
function fail(message: string, statusCode = 400): never { throw Object.assign(new Error(message), { statusCode }); }
/** 승인 코드 비교: 공백·대소문자 무시. step_code가 있으면 "plan step" 둘 다 맞아야 한다. */
export function approvalCodeMatches(approval: { plan_code: string; step_code: string }, code: unknown): boolean {
  if (typeof code !== 'string') return false;
  const norm = (v: string) => v.replace(/\s+/g, '').toUpperCase();
  const given = norm(code);
  if (given === '') return false;
  const expected = norm(`${approval.plan_code}${approval.step_code}`);
  if (given === expected) return true;
  const source = code.toUpperCase();
  return new RegExp(`(?<![A-Z0-9-])${escapeMentionRegExp(approval.plan_code)}(?![A-Z0-9-])`, 'i').test(source)
    && (!approval.step_code || new RegExp(`(?<![A-Z0-9-])${escapeMentionRegExp(approval.step_code)}(?![A-Z0-9-])`, 'i').test(source));
}
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let previousTime = -1;
let previousRandom = 0n;
function ulid(now: number): string {
  const time = Math.max(Math.floor(now), previousTime);
  previousRandom = time === previousTime ? previousRandom + 1n : BigInt(`0x${randomBytes(10).toString('hex')}`);
  previousTime = time;
  let value = (BigInt(time) << 80n) | previousRandom;
  let result = '';
  for (let i = 0; i < 26; i++) { result = alphabet[Number(value & 31n)] + result; value >>= 5n; }
  return result;
}
// The approval document must live on this dashboard: NAIA_DASHBOARD_PUBLIC_URL when set, otherwise any https host.
// A set value that is not an https origin accepts no approval form (fail closed); approvalDocWarning names it.
export function approvalDocOrigin(env: NodeJS.ProcessEnv = process.env): { ok: true; origin: string | null } | { ok: false } {
  const raw = (env.NAIA_DASHBOARD_PUBLIC_URL ?? '').trim();
  if (!raw) return { ok: true, origin: null };
  const origin = raw.replace(/\/+$/, '');
  return /^https:\/\/[^\s/?#@]+$/.test(origin) ? { ok: true, origin } : { ok: false };
}
export function approvalDocWarning(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return approvalDocOrigin(env).ok ? undefined : 'NAIA_DASHBOARD_PUBLIC_URL is not an https origin (https://host[:port]); approval forms are refused until it is fixed';
}
// Only the first "3. 문서:" line counts, the same line the dashboard card links to.
export function approvalDocPattern(env: NodeJS.ProcessEnv = process.env): RegExp {
  const pin = approvalDocOrigin(env);
  if (!pin.ok) return /(?!)/;
  const base = pin.origin ? pin.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : 'https:\\/\\/[^\\s/]+';
  return new RegExp(`^3\\.\\s*문서:\\s*${base}\\/d\\/[^\\s]+`);
}
export function approvalDocLine(body: string): string | null {
  return body.match(/3\.\s*문서:[^\r\n]*/)?.[0] ?? null;
}
export function isApprovalForm(body: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const docLine = approvalDocLine(body);
  return /1\.\s*제목:\s*\[[^\]\r\n]+\]\s*\S/.test(body)
    && /2\.\s*요약:/.test(body)
    && docLine !== null && approvalDocPattern(env).test(docLine);
}
/** A pending approval the requester took back by posting a revised request. */
export interface WithdrawnApproval {
  messageId: string;
  planCode: string;
  stepCode: string;
  body: string;
}
/** First `3. 문서:` URL of an approval form body (raw, unnormalized). */
export function extractApprovalDocUrl(body: string): string | null {
  const match = String(body ?? '').match(/^3\.\s*문서:\s*(https?:\/\/\S+)/m);
  return match ? match[1] : null;
}
/**
 * Normalized approval document URL for supersede matching: scheme+host
 * lowercased, query/fragment stripped, trailing punctuation and slashes
 * removed, path case preserved.
 */
export function normalizeApprovalDocUrl(body: string): string | null {
  const raw = extractApprovalDocUrl(body);
  if (!raw) return null;
  let url = raw.replace(/[.,;:)>\\\]]+$/, '');
  const hashAt = url.indexOf('#');
  if (hashAt >= 0) url = url.slice(0, hashAt);
  const queryAt = url.indexOf('?');
  if (queryAt >= 0) url = url.slice(0, queryAt);
  url = url.replace(/\/+$/, '');
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return null;
  const scheme = url.slice(0, schemeEnd).toLowerCase();
  const rest = url.slice(schemeEnd + 3);
  const slashAt = rest.indexOf('/');
  const host = (slashAt < 0 ? rest : rest.slice(0, slashAt)).toLowerCase();
  if (!host) return null;
  return `${scheme}://${host}${slashAt < 0 ? '' : rest.slice(slashAt)}`;
}
/** Normalized `1. 제목:` line for supersede matching (whitespace collapsed, lowercased). */
export function normalizeApprovalTitle(body: string): string | null {
  const match = String(body ?? '').match(/^1\.\s*제목:\s*(.+)$/m);
  if (!match) return null;
  const norm = match[1].replace(/\s+/g, ' ').trim().toLowerCase();
  return norm ? norm : null;
}
// Same channel and document rule as scripts/messenger/msg.mjs validateApproval: approval forms live only in this channel.
export const APPROVAL_CHANNEL = '업무-요청';
export interface ParsedHumanApprovalText {
  decision: 'approve' | 'reject';
  planCode?: string;
  stepCode?: string;
  singleCodes?: string[];
}
export interface ResolvedApprovalResult {
  messageId: string;
  decision: 'approve' | 'reject';
  planCode: string;
  stepCode: string;
  body: string;
}
export interface ExtractedApprovalCodes {
  planCode: string;
  stepCode: string;
}
const APPROVAL_CODE_PAIR_RE = /\b(PLAN-[A-Z0-9]{6})\s+(STEP-[A-Z0-9]{6})\b/;
const APPROVAL_APPROVE_RE = /(?:승인|진행|허가|\bapprove(?:d)?\b|\blgtm\b)/i;
export const APPROVAL_SINGLE_CODE_TOKEN_RE = /^[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4}$/;
// /g 정규식: 다른 모듈은 matchAll 로만 쓰거나 지역 복사본을 쓴다
export const APPROVAL_SINGLE_CODE_SCAN_GLOBAL_RE = /(?<![A-Z0-9-])([A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4})(?![A-Z0-9-])/g;
const APPROVAL_SINGLE_INLINE_RE =
  /^[ \t]*(?:[-*][ \t]*|\d+\.[ \t]*)?(?:\*\*)?승인[ \t]*코드(?:\*\*)?[ \t]*[:：]?[ \t]*`?([A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4})`?(?![A-Z0-9-])/m;
const APPROVAL_REJECT_RE = /(?:반려|거절|취소|\breject(?:ed)?\b|\bdeny\b|\bdenied\b)/i;
const APPROVAL_HOLD_RE = /(?:보류|대기|검토\s*중|승인\s*불가|불가)/i;
/**
 * Negation guard for reply-based approval decisions (P1-3): an approval
 * keyword joined with a negation ("승인 안 함", "승인 보류", "not approved",
 * "don't approve", ...) must never resolve to approve. Checked after explicit
 * reject so "반려" still rejects, but before approve/hold fallthrough.
 */
const APPROVAL_NEGATION_RE = /(?:안\s*함|안\s*해|안\s*합|하지\s*않|못\s*함|하지\s*마|보류|거부|반대|불가|취소|no\b.{0,12}approv|approv.{0,12}(?:not|n't|never)|don'?t\s+approv|never\s+approv|not\s+approv)/i;
export function isNegatedApprovalText(cleaned: string): boolean {
  if (!cleaned) return false;
  return APPROVAL_NEGATION_RE.test(cleaned);
}
export function stripCodeBlocksAndUrls(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:^|[\s(])\/(?:d\/|docs(?:\/|\?))\S+/g, ' ');
}
export function classifyApprovalDecision(cleaned: string, allowBareCode: boolean): 'approve' | 'reject' | null {
  if (!cleaned || /[?？]/.test(cleaned)) return null;
  const isReject = APPROVAL_REJECT_RE.test(cleaned);
  const isHold = APPROVAL_HOLD_RE.test(cleaned);
  const isApprove = !isHold && APPROVAL_APPROVE_RE.test(cleaned);
  if (isReject) return 'reject';
  // Negated approvals ("승인 안 함", "not approved", ...) never approve, even
  // when an approval keyword is present: block before the approve fallthrough.
  if (isNegatedApprovalText(cleaned) && (isApprove || allowBareCode)) return null;
  if (isHold) return null;
  if (isApprove) return 'approve';
  return allowBareCode ? 'approve' : null;
}
export function extractApprovalCodes(body: string, isForm = isApprovalForm(body)): ExtractedApprovalCodes | null {
  if (typeof body !== 'string') return null;
  const pair = body.match(APPROVAL_CODE_PAIR_RE);
  if (pair) {
    return { planCode: pair[1], stepCode: pair[2] };
  }
  const inline = body.match(APPROVAL_SINGLE_INLINE_RE);
  if (inline?.[1]) {
    return { planCode: inline[1].trim(), stepCode: '' };
  }
  if (!isForm) {
    const trimmed = body.trim().replace(/^`([^`]+)`$/, '$1').trim();
    if (APPROVAL_SINGLE_CODE_TOKEN_RE.test(trimmed)) {
      return { planCode: trimmed, stepCode: '' };
    }
  }
  return null;
}
export function parseHumanApprovalText(
  body: string,
  hasPendingReplyTarget: boolean,
): ParsedHumanApprovalText | null {
  if (typeof body !== 'string') return null;
  const trimmed = body.trim();
  if (!trimmed) return null;
  const cleaned = stripCodeBlocksAndUrls(trimmed).trim();
  if (!cleaned) return null;
  const codes = cleaned.match(APPROVAL_CODE_PAIR_RE);
  if (codes) {
    if (/승인할지|반려할지|승인할까|반려할까|고민중|고민 중/.test(cleaned)) return null;
    const decision = classifyApprovalDecision(cleaned, true);
    if (!decision) return null;
    return { decision, planCode: codes[1], stepCode: codes[2] };
  }
  const singleCodes: string[] = [];
  const seenSingle = new Set<string>();
  for (const m of cleaned.matchAll(APPROVAL_SINGLE_CODE_SCAN_GLOBAL_RE)) {
    const tok = m[1];
    if (tok && !seenSingle.has(tok)) {
      seenSingle.add(tok);
      singleCodes.push(tok);
    }
  }
  if (singleCodes.length > 0) {
    if (/승인할지|반려할지|승인할까|반려할까|고민중|고민 중/.test(cleaned)) return null;
    const decision = classifyApprovalDecision(cleaned, true);
    if (!decision) return null;
    return {
      decision,
      planCode: singleCodes[0],
      stepCode: '',
      singleCodes,
    };
  }
  if (!hasPendingReplyTarget) return null;
  const bareDecision = isExactPositiveP0Reply(cleaned)
    ? 'approve'
    : classifyApprovalDecision(cleaned, false) === 'reject' && !/승인할지|반려할지|승인할까|반려할까|고민중|고민 중/.test(cleaned) ? 'reject' : null;
  if (!bareDecision) return null;
  return { decision: bareDecision };
}
export const MAX_LIST_LIMIT = 100;
export const MAX_TIMELINE_LIMIT = 200;
// The database holds every message and DM: its folder is 0700 and its files 0600 whatever the umask.
// SQLite gives -wal and -shm the mode of the main file. An existing folder stays as it is, with a warning.
function prepareDbFiles(path: string): string | undefined {
  const dir = dirname(path);
  let warning: string | undefined;
  mkdirSync(dirname(dir), { recursive: true });
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error: any) {
    if (error?.code !== 'EEXIST') throw error;
    const mode = statSync(dir).mode & 0o777;
    if (mode & 0o077) warning = `Messenger DB folder ${dir} is mode ${mode.toString(8)}, not 700`;
  }
  const file = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(file, 0o600); } finally { closeSync(file); }
  for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
    try { chmodSync(sidecar, 0o600); } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
  }
  return warning;
}
export class MessengerStore {
  readonly db: DatabaseSync;
  readonly permissionWarning?: string;
  private savepointSeq = 0;
  constructor(path: string, readonly now: () => number = Date.now) {
    if (path !== ':memory:') this.permissionWarning = prepareDbFiles(path);
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('channel','dm')),visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','private')),owner_agent_id TEXT,created_at INTEGER NOT NULL,deleted_at INTEGER DEFAULT NULL,deleted_by TEXT DEFAULT NULL);
      CREATE TABLE IF NOT EXISTS channel_members(channel_id TEXT NOT NULL REFERENCES channels(id),member_id TEXT NOT NULL,member_kind TEXT NOT NULL CHECK(member_kind IN ('human','agent')),role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('admin','member')),added_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(channel_id,member_id,member_kind));
      CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES channels(id),author_id TEXT NOT NULL,author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),body TEXT NOT NULL CHECK(length(body)<=64000),reply_to_id TEXT REFERENCES messages(id),thread_root_id TEXT REFERENCES messages(id),created_at INTEGER NOT NULL,edited_at INTEGER,deleted_at INTEGER,deleted_by TEXT DEFAULT NULL,edit_version INTEGER NOT NULL DEFAULT 0,reply_parent_body_sha256 TEXT DEFAULT NULL,reply_parent_edit_version INTEGER DEFAULT NULL);
      CREATE INDEX IF NOT EXISTS messenger_messages_channel ON messages(channel_id,id);
      CREATE INDEX IF NOT EXISTS messenger_messages_thread_root ON messages(thread_root_id) WHERE thread_root_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS reactions(message_id TEXT NOT NULL REFERENCES messages(id),author_id TEXT NOT NULL,author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),emoji TEXT NOT NULL,PRIMARY KEY(message_id,author_id,author_kind,emoji));
      CREATE TABLE IF NOT EXISTS read_cursors(channel_id TEXT NOT NULL REFERENCES channels(id),reader_id TEXT NOT NULL,reader_kind TEXT NOT NULL CHECK(reader_kind IN ('human','agent')),last_message_id TEXT NOT NULL REFERENCES messages(id),updated_at INTEGER NOT NULL,PRIMARY KEY(channel_id,reader_id,reader_kind));
      CREATE TABLE IF NOT EXISTS thread_read_cursors(thread_root_id TEXT NOT NULL,reader_id TEXT NOT NULL,reader_kind TEXT NOT NULL CHECK(reader_kind IN ('human','agent')),last_message_id TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(thread_root_id,reader_id,reader_kind));
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY,message_id TEXT REFERENCES messages(id),name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,path TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals(message_id TEXT PRIMARY KEY REFERENCES messages(id),plan_code TEXT NOT NULL,step_code TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','withdrawn','invalidated_by_edit','invalidated_by_delete')),decided_by TEXT,decided_at INTEGER,approved_body_sha256 TEXT DEFAULT NULL,decision_method TEXT DEFAULT NULL CHECK(decision_method IS NULL OR decision_method IN ('button','code','reply_allowlist')),decision_message_id TEXT DEFAULT NULL REFERENCES messages(id));
      CREATE TABLE IF NOT EXISTS watch_state(message_id TEXT NOT NULL REFERENCES messages(id),target_id TEXT NOT NULL,stage TEXT NOT NULL DEFAULT 'none',updated_at INTEGER NOT NULL,PRIMARY KEY(message_id,target_id));
      CREATE TABLE IF NOT EXISTS human_names(id TEXT PRIMARY KEY,name TEXT NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messenger_events(id INTEGER PRIMARY KEY AUTOINCREMENT,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS message_mentions(message_id TEXT NOT NULL REFERENCES messages(id),channel_id TEXT NOT NULL REFERENCES channels(id),mentioned_id TEXT NOT NULL,PRIMARY KEY(message_id,mentioned_id));
      CREATE INDEX IF NOT EXISTS messenger_mentions_target ON message_mentions(mentioned_id,channel_id);
      CREATE TABLE IF NOT EXISTS channel_pins(channel_id TEXT NOT NULL,message_id TEXT NOT NULL,pinned_by TEXT NOT NULL,pinned_at TEXT NOT NULL,PRIMARY KEY(channel_id,message_id));
      CREATE INDEX IF NOT EXISTS messenger_channel_pins_order ON channel_pins(channel_id,pinned_at DESC);
      CREATE TABLE IF NOT EXISTS push_subscriptions(id TEXT PRIMARY KEY,actor TEXT NOT NULL,endpoint TEXT NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,device_label TEXT,created_at TEXT NOT NULL,UNIQUE(actor,endpoint));
      CREATE INDEX IF NOT EXISTS messenger_push_subscriptions_actor ON push_subscriptions(actor);
      CREATE INDEX IF NOT EXISTS messenger_push_subscriptions_endpoint ON push_subscriptions(endpoint);
      CREATE TABLE IF NOT EXISTS messenger_avatars(actor_id TEXT NOT NULL,actor_kind TEXT NOT NULL CHECK(actor_kind IN ('human','agent')),image_path TEXT,mime TEXT,emoji TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(actor_id,actor_kind));
      CREATE TABLE IF NOT EXISTS messenger_groups(id TEXT PRIMARY KEY,handle TEXT NOT NULL,name TEXT NOT NULL,created_by TEXT NOT NULL,created_at INTEGER NOT NULL,has_docs_box INTEGER NOT NULL DEFAULT 0,visibility TEXT NOT NULL DEFAULT 'open' CHECK(visibility IN ('open','restricted')),master_agent_id TEXT DEFAULT NULL,team_slug TEXT DEFAULT NULL);
      CREATE TABLE IF NOT EXISTS messenger_group_members(group_id TEXT NOT NULL REFERENCES messenger_groups(id) ON DELETE CASCADE,member_id TEXT NOT NULL,member_kind TEXT NOT NULL CHECK(member_kind IN ('human','agent')),PRIMARY KEY(group_id,member_id,member_kind));
      CREATE TABLE IF NOT EXISTS messenger_external_roles(
        role_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        preset TEXT NOT NULL DEFAULT 'custom' CHECK(preset IN ('muse','dots','buzz','claude-duet','custom')),
        allowed_channels_json TEXT NOT NULL DEFAULT '[]',
        min_created_at INTEGER NOT NULL,
        rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
        transport TEXT NOT NULL DEFAULT 'https' CHECK(transport IN ('https','tailnet')),
        token_hash TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        last_claim_ip TEXT,
        revoked_at INTEGER DEFAULT NULL,
        revoked_by TEXT DEFAULT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messenger_ext_roles_active ON messenger_external_roles(revoked_at);
      CREATE TABLE IF NOT EXISTS messenger_ext_invites(
        id TEXT PRIMARY KEY,
        invite_secret_hash TEXT NOT NULL UNIQUE,
        claim_secret_hash TEXT DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','pending','approved','redeemed','rejected','expired','expired_token','revoked')),
        preset TEXT NOT NULL CHECK(preset IN ('muse','dots','buzz','claude-duet','custom')),
        role_id TEXT NOT NULL,
        label TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        allowed_channels_json TEXT NOT NULL,
        rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
        transport TEXT NOT NULL CHECK(transport IN ('https','tailnet')),
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        claimed_at INTEGER DEFAULT NULL,
        claimed_name TEXT DEFAULT NULL,
        claim_client_version TEXT DEFAULT NULL,
        claim_ip TEXT DEFAULT NULL,
        claim_user_agent TEXT DEFAULT NULL,
        claim_referer TEXT DEFAULT NULL,
        approved_by TEXT DEFAULT NULL,
        approved_at INTEGER DEFAULT NULL,
        rejected_by TEXT DEFAULT NULL,
        rejected_at INTEGER DEFAULT NULL,
        reject_reason TEXT DEFAULT NULL,
        token_expires_at INTEGER DEFAULT NULL,
        redeemed_at INTEGER DEFAULT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messenger_ext_invites_status ON messenger_ext_invites(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_messenger_ext_invites_role ON messenger_ext_invites(role_id, status);`);
    this.migrateMemberKind();
    this.migrateKindColumn('reactions','author_kind',`CREATE TABLE reactions(message_id TEXT NOT NULL REFERENCES messages(id),author_id TEXT NOT NULL,author_kind TEXT NOT NULL CHECK(author_kind IN ('human','agent')),emoji TEXT NOT NULL,PRIMARY KEY(message_id,author_id,author_kind,emoji))`,'message_id,author_id,emoji');
    this.migrateKindColumn('read_cursors','reader_kind',`CREATE TABLE read_cursors(channel_id TEXT NOT NULL REFERENCES channels(id),reader_id TEXT NOT NULL,reader_kind TEXT NOT NULL CHECK(reader_kind IN ('human','agent')),last_message_id TEXT NOT NULL REFERENCES messages(id),updated_at INTEGER NOT NULL,PRIMARY KEY(channel_id,reader_id,reader_kind))`,'channel_id,reader_id,last_message_id,updated_at');
    this.migrateBridgeColumns();
    this.migrateMessageColumns();
    this.migrateApprovalsColumns();
    this.migrateChannelColumns();
    this.migrateGroupColumns();
    for (const name of ['업무-요청', '사내-인프라', '자유']) {
      this.db.prepare('INSERT OR IGNORE INTO channels(id,name,kind,created_at) VALUES (?,?,?,?)').run(name, name, 'channel', now());
    }
    this.backfillSingleCodeApprovals();
    this.cleanupLegacyEmptyDuplicateDms();
  }
  private static readonly LEGACY_DM_ID_RE = /^dm:([^:]+):([^:]+)$/;
  private static readonly HASHED_DM_ID_RE = /^dm:[0-9a-f]{24}$/;
  private findLegacyEmptyDuplicateDmIds(): string[] {
    const dmRows = this.db.prepare(
      "SELECT id, visibility, deleted_at FROM channels WHERE kind = 'dm' AND team_slug IS NULL",
    ).all() as Array<{
      id: string;
      visibility: string;
      deleted_at: number | null;
    }>;
    if (dmRows.length < 2) return [];

    const activeHashedIds = new Set<string>();
    for (const row of dmRows) {
      if (row.deleted_at !== null && row.deleted_at !== undefined) continue;
      const id = String(row.id);
      if (MessengerStore.HASHED_DM_ID_RE.test(id)) {
        activeHashedIds.add(id);
      }
    }
    if (activeHashedIds.size === 0) return [];

    const memberRows = this.db.prepare(
      `SELECT cm.channel_id, cm.member_id, cm.member_kind
       FROM channel_members cm
       JOIN channels c ON c.id = cm.channel_id
       WHERE c.kind = 'dm' AND c.deleted_at IS NULL AND c.team_slug IS NULL`,
    ).all() as Array<{
      channel_id: string;
      member_id: string;
      member_kind: string;
    }>;

    const membersByHashedId = new Map<string, Array<{ id: string; kind: string }>>();
    for (const m of memberRows) {
      const channelId = String(m.channel_id);
      if (!activeHashedIds.has(channelId)) continue;
      let list = membersByHashedId.get(channelId);
      if (!list) {
        list = [];
        membersByHashedId.set(channelId, list);
      }
      list.push({ id: String(m.member_id), kind: String(m.member_kind) });
    }

    const activeHashedHumanAgentPairs = new Set<string>();
    for (const members of membersByHashedId.values()) {
      if (members.length !== 2) continue;
      const human = members.find((m) => m.kind === 'human');
      const agent = members.find((m) => m.kind === 'agent');
      if (!human || !agent) continue;
      activeHashedHumanAgentPairs.add(`${human.id}\0${agent.id}`);
    }
    if (activeHashedHumanAgentPairs.size === 0) return [];

    const msgCountStmt = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE channel_id = ?');
    const candidates: string[] = [];
    for (const row of dmRows) {
      if (row.deleted_at !== null && row.deleted_at !== undefined) continue;
      if (String(row.visibility) !== 'public') continue;
      const id = String(row.id);
      const match = MessengerStore.LEGACY_DM_ID_RE.exec(id);
      if (!match) continue;
      let humanId: string;
      try {
        humanId = decodeURIComponent(match[1]);
      } catch {
        continue;
      }
      const role = match[2];
      if (!activeHashedHumanAgentPairs.has(`${humanId}\0${role}`)) continue;
      const countRow = msgCountStmt.get(id) as { cnt: number | bigint } | undefined;
      if (Number(countRow?.cnt ?? 0) !== 0) continue;
      candidates.push(id);
    }
    return candidates;
  }
  /** Idempotent startup migration: remove legacy empty public DM duplicates when an active hashed DM for the exact same human+agent pair exists. */
  cleanupLegacyEmptyDuplicateDms(): number {
    if (this.findLegacyEmptyDuplicateDmIds().length === 0) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidateIds = this.findLegacyEmptyDuplicateDmIds();
      if (candidateIds.length === 0) {
        this.db.exec('COMMIT');
        return 0;
      }
      const deleteMembers = this.db.prepare('DELETE FROM channel_members WHERE channel_id = ?');
      const deleteReadCursors = this.db.prepare('DELETE FROM read_cursors WHERE channel_id = ?');
      const deleteMentions = this.db.prepare('DELETE FROM message_mentions WHERE channel_id = ?');
      const deletePins = this.db.prepare('DELETE FROM channel_pins WHERE channel_id = ?');
      const deleteChannel = this.db.prepare('DELETE FROM channels WHERE id = ?');
      let deleted = 0;
      for (const channelId of candidateIds) {
        deleteMembers.run(channelId);
        deleteReadCursors.run(channelId);
        deleteMentions.run(channelId);
        deletePins.run(channelId);
        const res = deleteChannel.run(channelId);
        deleted += Number(res.changes ?? 0);
      }
      this.db.exec('COMMIT');
      return deleted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** Idempotent startup migration: backfill historical #업무-요청 single-code approval forms into `approvals`. */
  backfillSingleCodeApprovals(): number {
    const messages = this.db.prepare(
      'SELECT id, author_id, author_kind, body, reply_to_id, created_at, edited_at, edit_version, deleted_at FROM messages WHERE channel_id=? ORDER BY id ASC',
    ).all(APPROVAL_CHANNEL) as Array<{
      id: string;
      author_id: string;
      author_kind: string;
      body: string;
      reply_to_id: string | null;
      created_at: number;
      edited_at: number | null;
      edit_version: number | null;
      deleted_at: number | null;
    }>;
    if (messages.length === 0) return 0;
    const existingRows = this.db.prepare('SELECT message_id FROM approvals').all() as Array<{ message_id: string }>;
    const existingIds = new Set(existingRows.map(r => String(r.message_id)));
    const toInsert: Array<{
      messageId: string;
      planCode: string;
      stepCode: string;
      status: 'pending' | 'approved' | 'rejected';
      decidedBy: string | null;
      decidedAt: number | null;
      approvedBodySha256: string | null;
      decisionMethod: ApprovalDecisionMethod | null;
      decisionMessageId: string | null;
    }> = [];
    const isEditedRow = (r: { edited_at: unknown; edit_version: unknown }): boolean =>
      (r.edited_at !== null && r.edited_at !== undefined) || Number(r.edit_version ?? 0) > 0;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      const msgId = String(msg.id);
      if (existingIds.has(msgId)) continue;
      if (msg.deleted_at !== null && msg.deleted_at !== undefined) continue;
      const msgBody = String(msg.body ?? '');
      if (!isApprovalForm(msgBody)) continue;
      // Zero backfill of historical already-edited forms: an edited form never
      // becomes approved from history; a fresh form is required instead.
      if (isEditedRow(msg)) continue;
      let extracted = extractApprovalCodes(msgBody, true);
      let codeMsgIdx = i;
      if (!extracted && i + 1 < messages.length) {
        const next = messages[i + 1];
        const nextBody = String(next.body ?? '');
        if (
          String(next.author_id) === String(msg.author_id) &&
          String(next.author_kind) === String(msg.author_kind) &&
          (next.deleted_at === null || next.deleted_at === undefined) &&
          !isEditedRow(next) &&
          !isApprovalForm(nextBody)
        ) {
          extracted = extractApprovalCodes(nextBody, false);
          if (extracted) codeMsgIdx = i + 1;
        }
      }
      if (!extracted) continue;
      let status: 'pending' | 'approved' | 'rejected' = 'pending';
      let decidedBy: string | null = null;
      let decidedAt: number | null = null;
      let approvedBodySha256: string | null = null;
      let decisionMethod: ApprovalDecisionMethod | null = null;
      let decisionMessageId: string | null = null;
      const singleTokenRe = extracted.stepCode === ''
        ? new RegExp(`(?<![A-Z0-9-])${escapeMentionRegExp(extracted.planCode)}(?![A-Z0-9-])`)
        : null;
      const codeMsgId = String(messages[codeMsgIdx].id);
      for (let k = codeMsgIdx + 1; k < messages.length; k++) {
        const cand = messages[k];
        if (String(cand.author_kind) !== 'human') continue;
        if (cand.deleted_at !== null && cand.deleted_at !== undefined) continue;
        // Edited decision replies never backfill: history must show the reply
        // as it was decided.
        if (isEditedRow(cand)) continue;
        const candBody = String(cand.body ?? '');
        if (isApprovalForm(candBody)) continue;
        const cleaned = stripCodeBlocksAndUrls(candBody).trim();
        if (!cleaned) continue;
        const isDirectReply =
          cand.reply_to_id !== null &&
          (String(cand.reply_to_id) === msgId || String(cand.reply_to_id) === codeMsgId);
        const codeText = extracted.stepCode !== ''
          ? cleaned.replace(APPROVAL_CODE_PAIR_RE, '').trim()
          : (singleTokenRe ? cleaned.replace(singleTokenRe, '').trim() : cleaned);
        const directReplyCodeMatched = isDirectReply && (extracted.stepCode !== ''
          ? new RegExp(`(?<![A-Z0-9-])${escapeMentionRegExp(extracted.planCode)}(?![A-Z0-9-])`).test(cleaned) && new RegExp(`(?<![A-Z0-9-])${escapeMentionRegExp(extracted.stepCode)}(?![A-Z0-9-])`).test(cleaned)
          : Boolean(singleTokenRe?.test(cleaned)));
        let decision: 'approve' | 'reject' | null = null;
        if (extracted.stepCode !== '') {
          const pair = cleaned.match(APPROVAL_CODE_PAIR_RE);
          if (pair && pair[1] === extracted.planCode && pair[2] === extracted.stepCode) {
            decision = classifyApprovalDecision(cleaned, true);
          } else if (directReplyCodeMatched && classifyApprovalDecision(cleaned, true) === 'approve') {
            decision = 'approve';
          } else if (isDirectReply && isExactPositiveP0Reply(cleaned)) {
            decision = 'approve';
          } else if (isDirectReply && classifyApprovalDecision(cleaned, false) === 'reject') {
            decision = 'reject';
          }
        } else if (singleTokenRe) {
          if (singleTokenRe.test(cleaned)) {
            const codeDecision = classifyApprovalDecision(cleaned, true);
            decision = codeDecision === 'reject' ? 'reject'
              : codeDecision === 'approve' && (!isDirectReply || directReplyCodeMatched || isExactPositiveP0Reply(codeText) || APPROVAL_APPROVE_RE.test(codeText)) ? 'approve' : null;
          } else if (isDirectReply && isExactPositiveP0Reply(cleaned)) {
            decision = 'approve';
          } else if (isDirectReply && classifyApprovalDecision(cleaned, false) === 'reject') {
            decision = 'reject';
          }
        }
        if (!decision) continue;
        status = decision === 'reject' ? 'rejected' : 'approved';
        decidedBy = String(cand.author_id);
        decidedAt = Number(cand.created_at);
        approvedBodySha256 = sha256HexBody(msgBody);
        const matchingCode = extracted.stepCode !== ''
          ? directReplyCodeMatched || approvalCodeMatches({ plan_code: extracted.planCode, step_code: extracted.stepCode }, cleaned)
          : Boolean(singleTokenRe?.test(cleaned));
        decisionMethod = matchingCode ? 'code' : 'reply_allowlist';
        decisionMessageId = String(cand.id);
        break;
      }
      toInsert.push({
        messageId: msgId,
        planCode: extracted.planCode,
        stepCode: extracted.stepCode,
        status,
        decidedBy,
        decidedAt,
        approvedBodySha256,
        decisionMethod,
        decisionMessageId,
      });
      existingIds.add(msgId);
    }
    if (toInsert.length === 0) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare(
        'INSERT OR IGNORE INTO approvals(message_id,plan_code,step_code,status,decided_by,decided_at,approved_body_sha256,decision_method,decision_message_id) VALUES (?,?,?,?,?,?,?,?,?)',
      );
      let inserted = 0;
      for (const row of toInsert) {
        const res = stmt.run(row.messageId, row.planCode, row.stepCode, row.status, row.decidedBy, row.decidedAt, row.approvedBodySha256, row.decisionMethod, row.decisionMessageId);
        inserted += Number(res.changes ?? 0);
      }
      this.db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  // Earlier databases keyed members by name only; a DM's agent member is the role after the last colon.
  private migrateMemberKind() {
    const columns = this.db.prepare('PRAGMA table_info(channel_members)').all();
    if (columns.some(column => column.name === 'member_kind')) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db.prepare('SELECT channel_id,member_id FROM channel_members').all();
      this.db.exec(`DROP TABLE channel_members;
        CREATE TABLE channel_members(channel_id TEXT NOT NULL REFERENCES channels(id),member_id TEXT NOT NULL,member_kind TEXT NOT NULL CHECK(member_kind IN ('human','agent')),PRIMARY KEY(channel_id,member_id,member_kind));`);
      const insert = this.db.prepare('INSERT OR IGNORE INTO channel_members(channel_id,member_id,member_kind) VALUES (?,?,?)');
      for (const row of rows) {
        const channelId = String(row.channel_id), memberId = String(row.member_id);
        insert.run(channelId, memberId, channelId.slice(channelId.lastIndexOf(':') + 1) === memberId && messengerRoleIds().includes(memberId) ? 'agent' : 'human');
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  // Earlier reactions and read cursors were keyed by name only; the dashboard wrote nearly all of them, so they become human.
  private migrateKindColumn(table: string, kindColumn: string, create: string, columns: string) {
    if (this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === kindColumn)) return;
    // Both tables keep the kind right after the id column.
    const values = columns.split(',');
    const target = [...values.slice(0, 2), kindColumn, ...values.slice(2)].join(',');
    const source = [...values.slice(0, 2), "'human'", ...values.slice(2)].join(',');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`ALTER TABLE ${table} RENAME TO ${table}_kindless; ${create}; INSERT INTO ${table}(${target}) SELECT ${source} FROM ${table}_kindless; DROP TABLE ${table}_kindless;`);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private migrateBridgeColumns() {
    const cols = this.db.prepare('PRAGMA table_info(messages)').all();
    if (!cols.some(c => c.name === 'txn_id')) this.db.exec('ALTER TABLE messages ADD COLUMN txn_id TEXT');
    if (!cols.some(c => c.name === 'task_id')) this.db.exec('ALTER TABLE messages ADD COLUMN task_id TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS messenger_messages_txn ON messages(channel_id,author_id,author_kind,txn_id) WHERE txn_id IS NOT NULL');
  }
  private migrateMessageColumns() {
    const cols = this.db.prepare('PRAGMA table_info(messages)').all();
    if (!cols.some(c => c.name === 'edited_at')) this.db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
    if (!cols.some(c => c.name === 'deleted_at')) this.db.exec('ALTER TABLE messages ADD COLUMN deleted_at INTEGER');
    if (!cols.some(c => c.name === 'deleted_by')) this.db.exec('ALTER TABLE messages ADD COLUMN deleted_by TEXT DEFAULT NULL');
    if (!cols.some(c => c.name === 'thread_title')) this.db.exec('ALTER TABLE messages ADD COLUMN thread_title TEXT');
    if (!cols.some(c => c.name === 'thread_owner_agent_id')) this.db.exec('ALTER TABLE messages ADD COLUMN thread_owner_agent_id TEXT');
    // P1-3: monotonic edit version + frozen reply-parent fingerprint (A->B->A detectable).
    if (!cols.some(c => c.name === 'edit_version')) this.db.exec('ALTER TABLE messages ADD COLUMN edit_version INTEGER NOT NULL DEFAULT 0');
    if (!cols.some(c => c.name === 'reply_parent_body_sha256')) this.db.exec('ALTER TABLE messages ADD COLUMN reply_parent_body_sha256 TEXT DEFAULT NULL');
    if (!cols.some(c => c.name === 'reply_parent_edit_version')) this.db.exec('ALTER TABLE messages ADD COLUMN reply_parent_edit_version INTEGER DEFAULT NULL');
  }
  /**
   * P1-3: approvals CHECK migration + decision provenance columns.
   * Existing DBs carry CHECK(status IN ('pending','approved','rejected')): rebuild
   * the table so 'invalidated_by_edit'/'invalidated_by_delete' fit, preserving
   * every row (zero backfill of historical already-edited forms happens here;
   * backfillSingleCodeApprovals refuses edited forms on its own).
   * UX bundle: the same rebuild also admits 'withdrawn' (pending approvals the
   * requester took back) without touching any existing row.
   */
  private migrateApprovalsColumns() {
    const cols = this.db.prepare('PRAGMA table_info(approvals)').all() as Array<{ name: string }>;
    if (cols.length === 0) return;
    const tableRow = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approvals'").get() as { sql?: string } | undefined;
    const tableSql = String(tableRow?.sql ?? '');
    const needsCheckWidening = !/invalidated_by_edit/.test(tableSql) || !/withdrawn/.test(tableSql);
    const hasBodySha = cols.some(c => c.name === 'approved_body_sha256');
    const hasMethod = cols.some(c => c.name === 'decision_method');
    const hasDecisionMsg = cols.some(c => c.name === 'decision_message_id');
    if (!needsCheckWidening && hasBodySha && hasMethod && hasDecisionMsg) return;
    this.db.exec('PRAGMA foreign_keys=OFF;');
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`CREATE TABLE approvals_new(message_id TEXT PRIMARY KEY REFERENCES messages(id),plan_code TEXT NOT NULL,step_code TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','withdrawn','invalidated_by_edit','invalidated_by_delete')),decided_by TEXT,decided_at INTEGER,approved_body_sha256 TEXT DEFAULT NULL,decision_method TEXT DEFAULT NULL CHECK(decision_method IS NULL OR decision_method IN ('button','code','reply_allowlist')),decision_message_id TEXT DEFAULT NULL REFERENCES messages(id))`);
        const copyCols = ['message_id', 'plan_code', 'step_code', 'status', 'decided_by', 'decided_at'];
        if (hasBodySha) copyCols.push('approved_body_sha256');
        if (hasMethod) copyCols.push('decision_method');
        if (hasDecisionMsg) copyCols.push('decision_message_id');
        const list = copyCols.join(',');
        this.db.exec(`INSERT INTO approvals_new(${list}) SELECT ${list} FROM approvals`);
        this.db.exec('DROP TABLE approvals');
        this.db.exec('ALTER TABLE approvals_new RENAME TO approvals');
        const violations = this.db.prepare('PRAGMA foreign_key_check(approvals)').all();
        if (violations.length > 0) {
          throw new Error(`Foreign key check failed during approvals migration: ${JSON.stringify(violations)}`);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch {}
        throw err;
      }
    } finally {
      this.db.exec('PRAGMA foreign_keys=ON;');
    }
  }
  private migrateChannelColumns() {
    const chCols = this.db.prepare('PRAGMA table_info(channels)').all();
    if (!chCols.some(c => c.name === 'kind')) {
      this.db.exec("ALTER TABLE channels ADD COLUMN kind TEXT NOT NULL DEFAULT 'channel'");
    }
    if (!chCols.some(c => c.name === 'visibility')) {
      this.db.exec("ALTER TABLE channels ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'");
    }
    if (!chCols.some(c => c.name === 'owner_agent_id')) {
      this.db.exec('ALTER TABLE channels ADD COLUMN owner_agent_id TEXT');
    }
    if (!chCols.some(c => c.name === 'category')) {
      this.db.exec('ALTER TABLE channels ADD COLUMN category TEXT');
    }
    if (!chCols.some(c => c.name === 'sort_order')) {
      this.db.exec('ALTER TABLE channels ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
    }
    if (!chCols.some(c => c.name === 'deleted_at')) {
      this.db.exec('ALTER TABLE channels ADD COLUMN deleted_at INTEGER DEFAULT NULL');
    }
    if (!chCols.some(c => c.name === 'deleted_by')) {
      this.db.exec('ALTER TABLE channels ADD COLUMN deleted_by TEXT DEFAULT NULL');
    }
    if (!chCols.some(c => c.name === 'team_slug')) {
      this.db.exec('ALTER TABLE channels ADD COLUMN team_slug TEXT DEFAULT NULL');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_channels_team_slug ON channels(team_slug)');
    const memCols = this.db.prepare('PRAGMA table_info(channel_members)').all();
    if (!memCols.some(c => c.name === 'role')) {
      this.db.exec("ALTER TABLE channel_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
    }
    if (!memCols.some(c => c.name === 'added_at')) {
      this.db.exec('ALTER TABLE channel_members ADD COLUMN added_at INTEGER NOT NULL DEFAULT 0');
    }
  }
  private migrateGroupColumns() {
    const cols = this.db.prepare('PRAGMA table_info(messenger_groups)').all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'has_docs_box')) {
      this.db.exec('ALTER TABLE messenger_groups ADD COLUMN has_docs_box INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.some(c => c.name === 'visibility')) {
      this.db.exec("ALTER TABLE messenger_groups ADD COLUMN visibility TEXT NOT NULL DEFAULT 'open' CHECK(visibility IN ('open','restricted'))");
    }
    if (!cols.some(c => c.name === 'master_agent_id')) {
      this.db.exec('ALTER TABLE messenger_groups ADD COLUMN master_agent_id TEXT DEFAULT NULL');
    }
    const tableRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='messenger_groups'")
      .get() as { sql?: string } | undefined;
    const tableSql = String(tableRow?.sql ?? '');
    const refreshedCols = this.db.prepare('PRAGMA table_info(messenger_groups)').all() as Array<{ name: string }>;
    const hasTeamSlug = refreshedCols.some(c => c.name === 'team_slug');
    const hasGlobalHandleUnique = /\bhandle\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i.test(tableSql);
    if (!hasTeamSlug || hasGlobalHandleUnique) {
      // Safe SQLite parent-table rebuild: disable foreign_keys OUTSIDE the transaction so
      // messenger_group_members (ON DELETE CASCADE) is preserved without FK errors or cascade wipes.
      this.db.exec('PRAGMA foreign_keys=OFF;');
      try {
        this.db.exec('BEGIN IMMEDIATE');
        try {
          this.db.exec(`CREATE TABLE messenger_groups_new(
            id TEXT PRIMARY KEY,
            handle TEXT NOT NULL,
            name TEXT NOT NULL,
            created_by TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            has_docs_box INTEGER NOT NULL DEFAULT 0,
            visibility TEXT NOT NULL DEFAULT 'open' CHECK(visibility IN ('open','restricted')),
            master_agent_id TEXT DEFAULT NULL,
            team_slug TEXT DEFAULT NULL
          )`);
          const teamSlugExpr = hasTeamSlug ? 'team_slug' : 'NULL';
          this.db.exec(`INSERT INTO messenger_groups_new(id, handle, name, created_by, created_at, has_docs_box, visibility, master_agent_id, team_slug)
            SELECT id, handle, name, created_by, created_at, has_docs_box, visibility, master_agent_id, ${teamSlugExpr}
            FROM messenger_groups`);
          this.db.exec('DROP TABLE messenger_groups');
          this.db.exec('ALTER TABLE messenger_groups_new RENAME TO messenger_groups');
          this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messenger_groups_tenant_handle ON messenger_groups(COALESCE(team_slug, ''), LOWER(handle))");
          const fkViolations = [
            ...this.db.prepare('PRAGMA foreign_key_check(messenger_group_members)').all(),
            ...this.db.prepare('PRAGMA foreign_key_check(messenger_groups)').all(),
          ];
          if (fkViolations.length > 0) {
            throw new Error(`Foreign key check failed during messenger_groups migration: ${JSON.stringify(fkViolations)}`);
          }
          this.db.exec('COMMIT');
        } catch (err) {
          try { this.db.exec('ROLLBACK'); } catch {}
          throw err;
        }
      } finally {
        this.db.exec('PRAGMA foreign_keys=ON;');
      }
    } else {
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messenger_groups_tenant_handle ON messenger_groups(COALESCE(team_slug, ''), LOWER(handle))");
    }
  }
  close() { this.db.close(); }
  private allowedChannelsOf(reader: MessengerAuthor): ReadonlySet<string> | null {
    return reader.kind === 'agent' && reader.scope?.allowedChannels ? reader.scope.allowedChannels : null;
  }
  private minCreatedAtOf(reader: MessengerAuthor): number | null {
    return reader.kind === 'agent' && typeof reader.scope?.minCreatedAt === 'number' ? reader.scope.minCreatedAt : null;
  }
  canAccess(channelId: string, reader: MessengerAuthor, teamSlug?: string | null): boolean {
    const allowed = this.allowedChannelsOf(reader);
    if (allowed && !allowed.has(channelId)) return false;
    if (teamSlug) {
      return Boolean(this.db.prepare("SELECT id FROM channels WHERE id=? AND deleted_at IS NULL AND team_slug=? AND ((kind='channel' AND visibility='public') OR EXISTS(SELECT 1 FROM channel_members WHERE channel_id=channels.id AND member_id=? AND member_kind=?))").get(channelId, teamSlug, reader.id, reader.kind));
    }
    return Boolean(this.db.prepare("SELECT id FROM channels WHERE id=? AND deleted_at IS NULL AND team_slug IS NULL AND ((kind='channel' AND visibility='public') OR EXISTS(SELECT 1 FROM channel_members WHERE channel_id=channels.id AND member_id=? AND member_kind=?))").get(channelId, reader.id, reader.kind));
  }
  isChannelAdmin(channelId: string, actor: MessengerAuthor, teamSlug?: string | null): boolean {
    const ch = (teamSlug
      ? this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL AND team_slug=?').get(channelId, teamSlug)
      : this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL AND team_slug IS NULL').get(channelId)) as any;
    if (!ch || ch.kind !== 'channel') return false;
    const row = this.db.prepare('SELECT role FROM channel_members WHERE channel_id=? AND member_id=? AND member_kind=?').get(channelId, actor.id, actor.kind) as any;
    return row?.role === 'admin';
  }
  private validateChannelName(name: unknown): string {
    if (typeof name !== 'string') fail('Invalid channel name', 400);
    const trimmed = name.trim();
    if (!trimmed || [...trimmed].length > 64 || /[\x00-\x1f\x7f]/.test(trimmed)) fail('Invalid channel name', 400);
    return trimmed;
  }
  private validateVisibility(v: unknown): ChannelVisibility {
    if (v !== 'public' && v !== 'private') fail('Invalid visibility', 400);
    return v;
  }
  private validateRole(r: unknown): ChannelMemberRole {
    if (r !== 'admin' && r !== 'member') fail('Invalid role', 400);
    return r;
  }
  private validateOwnerAgentId(v: unknown): string | null {
    if (v === null) return null;
    if (typeof v !== 'string') fail('Invalid owner_agent_id', 400);
    const trimmed = v.trim();
    if (!trimmed) return null;
    if (!this.effectiveRoleIds().includes(trimmed)) fail('Invalid owner_agent_id', 400);
    return trimmed;
  }
  private validateChannelCategory(v: unknown): string | null {
    if (v === null) return null;
    if (typeof v !== 'string') fail('Invalid channel category', 400);
    const trimmed = v.trim();
    if (!trimmed) return null;
    if ([...trimmed].length > 40 || /[\x00-\x1f\x7f]/.test(trimmed)) fail('Invalid channel category', 400);
    return trimmed;
  }
  getChannelTeamSlug(channelId: string): string | null {
    const row = this.db
      .prepare('SELECT team_slug FROM channels WHERE id=?')
      .get(channelId) as { team_slug?: string | null } | undefined;
    return typeof row?.team_slug === 'string' && row.team_slug ? row.team_slug : null;
  }
  createChannel(
    input: { id?: string; name: string; visibility?: ChannelVisibility; owner_agent_id?: string | null; category?: string | null },
    creator: MessengerAuthor,
    teamSlug?: string | null,
  ) {
    const name = this.validateChannelName(input?.name);
    const visibility = input?.visibility === undefined ? 'public' : this.validateVisibility(input.visibility);
    const ownerAgentId = input?.owner_agent_id === undefined ? null : this.validateOwnerAgentId(input.owner_agent_id);
    const category = input?.category === undefined ? null : this.validateChannelCategory(input.category);
    let channelId: string;
    if (!teamSlug && input?.id !== undefined) {
      if (typeof input.id !== 'string' || !SAFE_BRIDGE_ID_RE.test(input.id)) fail('Invalid channel id', 400);
      channelId = input.id;
    } else {
      channelId = `ch-${ulid(this.now()).toLowerCase()}`;
    }
    const ts = this.now();
    let nextSortOrder = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT id FROM channels WHERE id=?').get(channelId)) {
        fail('Channel already exists', 409);
      }
      const maxRow = this.db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM channels WHERE kind='channel' AND deleted_at IS NULL").get() as any;
      nextSortOrder = Number(maxRow?.m ?? -1) + 1;
      this.db.prepare('INSERT INTO channels(id,name,kind,visibility,owner_agent_id,category,sort_order,created_at,team_slug) VALUES (?,?,?,?,?,?,?,?,?)').run(channelId, name, 'channel', visibility, ownerAgentId, category, nextSortOrder, ts, teamSlug ?? null);
      this.db.prepare('INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)').run(channelId, creator.id, creator.kind, 'admin', ts);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id: channelId, name, kind: 'channel' as const, visibility, owner_agent_id: ownerAgentId, category, sort_order: nextSortOrder, created_at: ts, unread: 0, unread_mentions_count: 0, my_role: 'admin' as const };
  }
  reorderChannels(actor: MessengerAuthor, order: unknown, teamSlug?: string | null) {
    if (actor.kind !== 'human') fail('Human actor required', 403);
    if (!Array.isArray(order) || order.length === 0) fail('Invalid channel order', 400);
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of order) {
      if (typeof item !== 'string' || !item.trim()) fail('Invalid channel order', 400);
      if (seen.has(item)) fail('Duplicate channel id in order', 400);
      seen.add(item);
      ids.push(item);
    }
    for (const channelId of ids) {
      const ch = this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
      if (!ch || ch.kind !== 'channel' || !this.canAccess(channelId, actor, teamSlug)) {
        fail('Invalid channel id in order', 400);
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stmt = this.db.prepare('UPDATE channels SET sort_order=? WHERE id=?');
      ids.forEach((channelId, idx) => {
        stmt.run(idx, channelId);
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.channels(actor, teamSlug);
  }
  updateChannel(channelId: string, patch: { name?: string; visibility?: ChannelVisibility; owner_agent_id?: string | null; category?: string | null }, actor: MessengerAuthor, teamSlug?: string | null) {
    const ch = this.db.prepare('SELECT id,name,kind,visibility,owner_agent_id,category,created_at FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
    if (!ch) fail('Channel not found', 404);
    if (ch.kind !== 'channel') fail('Cannot update DM channel', 400);
    if (patch?.name === undefined && patch?.visibility === undefined && patch?.owner_agent_id === undefined && patch?.category === undefined) {
      fail('No channel fields to update', 400);
    }
    const isAdmin = this.isChannelAdmin(channelId, actor, teamSlug);
    const nonAdminAllowedPatch = patch?.name === undefined && patch?.visibility === undefined && (patch?.owner_agent_id !== undefined || patch?.category !== undefined);
    if (!isAdmin && !(nonAdminAllowedPatch && actor.kind === 'human' && this.canAccess(channelId, actor, teamSlug))) {
      fail('Channel admin required', 403);
    }
    const nextName = patch?.name !== undefined ? this.validateChannelName(patch.name) : String(ch.name);
    const nextVisibility = patch?.visibility !== undefined ? this.validateVisibility(patch.visibility) : (String(ch.visibility) as ChannelVisibility);
    const nextOwnerAgentId = patch?.owner_agent_id !== undefined
      ? this.validateOwnerAgentId(patch.owner_agent_id)
      : (ch.owner_agent_id ? String(ch.owner_agent_id) : null);
    const nextCategory = patch?.category !== undefined
      ? this.validateChannelCategory(patch.category)
      : (ch.category ? String(ch.category) : null);
    this.db.prepare('UPDATE channels SET name=?,visibility=?,owner_agent_id=?,category=? WHERE id=?').run(nextName, nextVisibility, nextOwnerAgentId, nextCategory, channelId);
    if (nextVisibility === 'private') {
      this.db.prepare('INSERT OR IGNORE INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)')
        .run(channelId, actor.id, actor.kind, isAdmin ? 'admin' : 'member', this.now());
    }
    return { id: channelId, name: nextName, kind: 'channel' as const, visibility: nextVisibility, owner_agent_id: nextOwnerAgentId, category: nextCategory, created_at: Number(ch.created_at), my_role: isAdmin ? ('admin' as const) : null };
  }
  deleteChannel(actor: MessengerAuthor, channelId: string, teamSlug?: string | null): { id: string } {
    const ch = this.db.prepare('SELECT id, kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as { id: string; kind: string } | undefined;
    if (!ch) fail('Channel not found', 404);
    if (ch.kind !== 'channel') fail('Cannot delete DM channel', 400);
    if (actor.kind !== 'human' || !this.canAccess(channelId, actor, teamSlug) || !this.isChannelAdmin(channelId, actor, teamSlug)) {
      fail('Channel admin required', 403);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ts = this.now();
      this.db.prepare('DELETE FROM watch_state WHERE message_id IN (SELECT id FROM messages WHERE channel_id=?)').run(channelId);
      this.db.prepare('DELETE FROM message_mentions WHERE channel_id=? OR message_id IN (SELECT id FROM messages WHERE channel_id=?)').run(channelId, channelId);
      this.db.prepare('DELETE FROM channel_pins WHERE channel_id=? OR message_id IN (SELECT id FROM messages WHERE channel_id=?)').run(channelId, channelId);
      this.db.prepare('DELETE FROM read_cursors WHERE channel_id=?').run(channelId);
      this.db.prepare('DELETE FROM thread_read_cursors WHERE thread_root_id IN (SELECT id FROM messages WHERE channel_id=?)').run(channelId);
      this.db.prepare('UPDATE messages SET deleted_at=?, deleted_by=? WHERE channel_id=? AND deleted_at IS NULL').run(ts, actor.id, channelId);
      this.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE message_id IN (SELECT id FROM messages WHERE channel_id=?) AND status IN ('pending','approved')").run(channelId);
      this.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE decision_message_id IN (SELECT id FROM messages WHERE channel_id=?) AND status='approved'").run(channelId);
      this.db.prepare('UPDATE channels SET deleted_at=?, deleted_by=? WHERE id=? AND deleted_at IS NULL').run(ts, actor.id, channelId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id: channelId };
  }
  listChannelMembers(channelId: string, actor: MessengerAuthor, teamSlug?: string | null): ChannelMember[] {
    if (!this.db.prepare('SELECT id FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId)) fail('Channel not found', 404);
    if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
    const rows = this.db.prepare('SELECT member_id,member_kind,role,added_at FROM channel_members WHERE channel_id=? ORDER BY added_at,member_id').all(channelId) as any[];
    return rows.map(r => ({
      memberId: String(r.member_id),
      memberKind: (String(r.member_kind) === 'agent' ? 'agent' : 'human') as 'human' | 'agent',
      role: (String(r.role) === 'admin' ? 'admin' : 'member') as ChannelMemberRole,
      addedAt: Number(r.added_at),
    }));
  }
  addChannelMember(channelId: string, target: { memberId: string; memberKind?: 'human' | 'agent'; role?: ChannelMemberRole }, actor: MessengerAuthor, teamSlug?: string | null): ChannelMember {
    const ch = this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
    if (!ch) fail('Channel not found', 404);
    if (ch.kind !== 'channel') fail('Cannot modify DM members', 400);
    if (!this.isChannelAdmin(channelId, actor, teamSlug)) fail('Channel admin required', 403);
    if (typeof target?.memberId !== 'string' || !SAFE_BRIDGE_ID_RE.test(target.memberId)) fail('Invalid memberId', 400);
    const memberKind = target.memberKind ?? 'human';
    if (memberKind !== 'human' && memberKind !== 'agent') fail('Invalid memberKind', 400);
    const role = target.role === undefined ? 'member' : this.validateRole(target.role);
    const ts = this.now();
    this.db.prepare('INSERT INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?) ON CONFLICT(channel_id,member_id,member_kind) DO UPDATE SET role=excluded.role')
      .run(channelId, target.memberId, memberKind, role, ts);
    const saved = this.db.prepare('SELECT member_id,member_kind,role,added_at FROM channel_members WHERE channel_id=? AND member_id=? AND member_kind=?').get(channelId, target.memberId, memberKind) as any;
    return {
      memberId: String(saved.member_id),
      memberKind: String(saved.member_kind) as 'human' | 'agent',
      role: String(saved.role) as ChannelMemberRole,
      addedAt: Number(saved.added_at),
    };
  }
  removeChannelMember(channelId: string, target: { memberId: string; memberKind?: 'human' | 'agent' }, actor: MessengerAuthor, teamSlug?: string | null) {
    const ch = this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
    if (!ch) fail('Channel not found', 404);
    if (ch.kind !== 'channel') fail('Cannot modify DM members', 400);
    if (!this.isChannelAdmin(channelId, actor, teamSlug)) fail('Channel admin required', 403);
    if (typeof target?.memberId !== 'string' || !SAFE_BRIDGE_ID_RE.test(target.memberId)) fail('Invalid memberId', 400);
    if (target.memberKind !== undefined && target.memberKind !== 'human' && target.memberKind !== 'agent') fail('Invalid memberKind', 400);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = (target.memberKind
        ? this.db.prepare('SELECT member_id,member_kind,role FROM channel_members WHERE channel_id=? AND member_id=? AND member_kind=?').get(channelId, target.memberId, target.memberKind)
        : this.db.prepare('SELECT member_id,member_kind,role FROM channel_members WHERE channel_id=? AND member_id=? LIMIT 1').get(channelId, target.memberId)) as any;
      if (!row) fail('Member not found', 404);
      if (row.role === 'admin') {
        const adminCount = Number((this.db.prepare("SELECT count(*) AS cnt FROM channel_members WHERE channel_id=? AND role='admin'").get(channelId) as any)?.cnt ?? 0);
        if (adminCount <= 1) fail('Cannot remove the last channel admin', 409);
      }
      this.db.prepare('DELETE FROM channel_members WHERE channel_id=? AND member_id=? AND member_kind=?').run(channelId, String(row.member_id), String(row.member_kind));
      this.db.exec('COMMIT');
      return { removed: true, memberId: String(row.member_id), memberKind: String(row.member_kind) as 'human' | 'agent' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  openOrCreateDm(actor: MessengerAuthor, peerId: unknown, peerKind?: 'human' | 'agent', teamSlug?: string | null) {
    if (typeof peerId !== 'string') fail('Invalid peerId', 400);
    const trimmedPeer = peerId.trim();
    if (!trimmedPeer || !SAFE_BRIDGE_ID_RE.test(trimmedPeer)) fail('Invalid peerId', 400);
    const resolvedPeerKind: 'human' | 'agent' = peerKind ?? (this.effectiveRoleIds().includes(trimmedPeer) ? 'agent' : 'human');
    if (resolvedPeerKind !== 'human' && resolvedPeerKind !== 'agent') fail('Invalid peerKind', 400);
    if (trimmedPeer === actor.id && resolvedPeerKind === actor.kind) fail('Cannot open DM with yourself', 400);

    const pair = [`${actor.kind}:${actor.id}`, `${resolvedPeerKind}:${trimmedPeer}`].sort();
    const hashInput = teamSlug ? `${teamSlug}\0${pair[0]}\0${pair[1]}` : `${pair[0]}\0${pair[1]}`;
    const pairHash = createHash('sha256').update(hashInput).digest('hex').slice(0, 24);
    const channelId = `dm:${pairHash}`;
    const ts = this.now();

    let created = false;
    let row: any;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      row = this.db.prepare('SELECT id,name,kind,visibility,created_at FROM channels WHERE id=?').get(channelId);
      if (!row) {
        const displayName = `${actor.id} · ${trimmedPeer}`;
        this.db.prepare('INSERT INTO channels(id,name,kind,visibility,created_at,team_slug) VALUES (?,?,?,?,?,?)').run(channelId, displayName, 'dm', 'private', ts, teamSlug ?? null);
        this.db.prepare('INSERT OR IGNORE INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)').run(channelId, actor.id, actor.kind, 'member', ts);
        this.db.prepare('INSERT OR IGNORE INTO channel_members(channel_id,member_id,member_kind,role,added_at) VALUES (?,?,?,?,?)').run(channelId, trimmedPeer, resolvedPeerKind, 'member', ts);
        row = { id: channelId, name: displayName, kind: 'dm', visibility: 'private', created_at: ts };
        created = true;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    return {
      id: String(row.id),
      name: String(row.name),
      kind: 'dm' as const,
      visibility: 'private' as const,
      owner_agent_id: null,
      created_at: Number(row.created_at),
      unread: 0,
      unread_mentions_count: 0,
      my_role: 'member' as const,
      created,
    };
  }
  listMentions(actor: MessengerAuthor, opts?: { unreadOnly?: boolean; limit?: number; teamSlug?: string | null }): MentionItem[] {
    const rawLimit = opts?.limit === undefined ? 20 : Number(opts.limit);
    const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 20));
    const unreadOnly = Boolean(opts?.unreadOnly);
    const scopeSlug = opts?.teamSlug ?? null;
    const targetId = actor.id.toLowerCase();
    const unreadCond = `NOT (m.author_id=? AND m.author_kind=?)
            AND m.id > MAX(
              COALESCE((SELECT last_message_id FROM read_cursors WHERE channel_id=m.channel_id AND reader_id=? AND reader_kind=?), ''),
              CASE
                WHEN m.thread_root_id IS NOT NULL
                THEN COALESCE((SELECT last_message_id FROM thread_read_cursors WHERE thread_root_id=m.thread_root_id AND reader_id=? AND reader_kind=?), '')
                ELSE ''
              END
            )`;
    const unreadParams = [actor.id, actor.kind, actor.id, actor.kind, actor.id, actor.kind];
    const tenantCond = scopeSlug ? 'AND c.team_slug = ?' : 'AND c.team_slug IS NULL';
    const tenantParams = scopeSlug ? [scopeSlug] : [];
    const allowed = this.allowedChannelsOf(actor);
    const minTs = this.minCreatedAtOf(actor);
    if (allowed && allowed.size === 0) return [];
    const channelCond = allowed ? `AND m.channel_id IN (${[...allowed].map(() => '?').join(',')})` : '';
    const channelParams = allowed ? [...allowed] : [];
    const rows = this.db.prepare(`
      SELECT m.id AS message_id, m.channel_id, m.author_id, m.author_kind, m.body, m.created_at, m.thread_root_id,
        CASE
          WHEN ${unreadCond}
          THEN 1 ELSE 0
        END AS is_unread
      FROM message_mentions mm
      JOIN messages m ON m.id = mm.message_id
      JOIN channels c ON c.id = m.channel_id
      WHERE mm.mentioned_id = ?
        AND c.deleted_at IS NULL
        ${tenantCond}
        AND m.deleted_at IS NULL
        AND ((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.member_id=? AND cm.member_kind=?))
        ${channelCond}
        AND (? IS NULL OR m.created_at >= ?)
        ${unreadOnly ? `AND ${unreadCond}` : ''}
      ORDER BY m.id DESC
      LIMIT ?
    `).all(
      ...(unreadOnly
        ? [...unreadParams, targetId, ...tenantParams, actor.id, actor.kind, ...channelParams, minTs, minTs, ...unreadParams, limit]
        : [...unreadParams, targetId, ...tenantParams, actor.id, actor.kind, ...channelParams, minTs, minTs, limit])
    ) as any[];
    return rows
      .filter(r => this.canAccess(String(r.channel_id), actor, scopeSlug))
      .map(r => ({
        message_id: String(r.message_id),
        channel_id: String(r.channel_id),
        author: String(r.author_id),
        author_id: String(r.author_id),
        author_kind: (String(r.author_kind) === 'agent' ? 'agent' : 'human') as 'human' | 'agent',
        body: String(r.body),
        created_at: Number(r.created_at),
        thread_root_id: r.thread_root_id ? String(r.thread_root_id) : null,
        unread: Boolean(r.is_unread),
      }));
  }
  searchMessages(actor: MessengerAuthor, opts: { query: string; channelId?: string; limit?: number; teamSlug?: string | null }): SearchMessageResult[] {
    if (typeof opts?.query !== 'string') fail('Search query required', 400);
    const q = opts.query.trim();
    if (!q) fail('Search query required', 400);
    const rawLimit = opts.limit === undefined ? 20 : Number(opts.limit);
    const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 20));
    const scopeSlug = opts.teamSlug ?? null;
    if (opts.channelId !== undefined && opts.channelId !== '') {
      if (!this.canAccess(opts.channelId, actor, scopeSlug)) fail('Channel membership required', 403);
    }
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const pattern = `%${escaped}%`;
    const allowed = this.allowedChannelsOf(actor);
    const minTs = this.minCreatedAtOf(actor);
    if (!opts.channelId && allowed && allowed.size === 0) return [];
    const channelCond = allowed ? `AND m.channel_id IN (${[...allowed].map(() => '?').join(',')})` : '';
    const channelParams = allowed ? [...allowed] : [];
    const rows = (opts.channelId
      ? this.db.prepare(`SELECT m.id,m.channel_id,m.author_id,m.author_kind,m.body,m.created_at,m.thread_root_id FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.channel_id=? AND c.deleted_at IS NULL AND m.deleted_at IS NULL AND (? IS NULL OR m.created_at >= ?) AND lower(m.body) LIKE lower(?) ESCAPE '\\' ORDER BY m.id DESC LIMIT ?`).all(opts.channelId, minTs, minTs, pattern, limit)
      : scopeSlug
        ? this.db.prepare(`SELECT m.id,m.channel_id,m.author_id,m.author_kind,m.body,m.created_at,m.thread_root_id FROM messages m JOIN channels c ON c.id=m.channel_id WHERE c.deleted_at IS NULL AND c.team_slug=? AND m.deleted_at IS NULL AND ((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.member_id=? AND cm.member_kind=?)) ${channelCond} AND (? IS NULL OR m.created_at >= ?) AND lower(m.body) LIKE lower(?) ESCAPE '\\' ORDER BY m.id DESC LIMIT ?`).all(scopeSlug, actor.id, actor.kind, ...channelParams, minTs, minTs, pattern, limit)
        : this.db.prepare(`SELECT m.id,m.channel_id,m.author_id,m.author_kind,m.body,m.created_at,m.thread_root_id FROM messages m JOIN channels c ON c.id=m.channel_id WHERE c.deleted_at IS NULL AND c.team_slug IS NULL AND m.deleted_at IS NULL AND ((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.member_id=? AND cm.member_kind=?)) ${channelCond} AND (? IS NULL OR m.created_at >= ?) AND lower(m.body) LIKE lower(?) ESCAPE '\\' ORDER BY m.id DESC LIMIT ?`).all(actor.id, actor.kind, ...channelParams, minTs, minTs, pattern, limit)
    ) as any[];
    return rows
      .filter(r => this.canAccess(String(r.channel_id), actor, scopeSlug))
      .map(r => ({
        id: String(r.id),
        channel_id: String(r.channel_id),
        author: String(r.author_id),
        author_id: String(r.author_id),
        author_kind: (String(r.author_kind) === 'agent' ? 'agent' : 'human') as 'human' | 'agent',
        body: String(r.body),
        created_at: Number(r.created_at),
        thread_root_id: r.thread_root_id ? String(r.thread_root_id) : null,
      }));
  }
  channels(reader: MessengerAuthor, teamSlug?: string | null) {
    const readerId = reader.id;
    const scopeSlug = teamSlug ?? null;
    if (reader.kind === 'human') {
      const hashedDmByPairStmt = scopeSlug
        ? this.db.prepare(
            `SELECT c.id
             FROM channels c
             JOIN channel_members cm1 ON cm1.channel_id = c.id AND cm1.member_id = ? AND cm1.member_kind = 'human'
             JOIN channel_members cm2 ON cm2.channel_id = c.id AND cm2.member_id = ? AND cm2.member_kind = 'agent'
             WHERE c.kind = 'dm' AND c.deleted_at IS NULL AND c.team_slug = ?
               AND (SELECT COUNT(*) FROM channel_members cm WHERE cm.channel_id = c.id) = 2`,
          )
        : this.db.prepare(
            `SELECT c.id
             FROM channels c
             JOIN channel_members cm1 ON cm1.channel_id = c.id AND cm1.member_id = ? AND cm1.member_kind = 'human'
             JOIN channel_members cm2 ON cm2.channel_id = c.id AND cm2.member_id = ? AND cm2.member_kind = 'agent'
             WHERE c.kind = 'dm' AND c.deleted_at IS NULL AND c.team_slug IS NULL
               AND (SELECT COUNT(*) FROM channel_members cm WHERE cm.channel_id = c.id) = 2`,
          );
      const hasLegacyReadyStmt = this.db.prepare(
        `SELECT 1 AS ok
         FROM channels c
         WHERE c.id = ?
           AND EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND member_id = ? AND member_kind = 'human')
           AND EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND member_id = ? AND member_kind = 'agent')`,
      );
      const hasActiveHashedDmForRole = (role: string): boolean =>
        ((scopeSlug ? hashedDmByPairStmt.all(readerId, role, scopeSlug) : hashedDmByPairStmt.all(readerId, role)) as Array<{ id: string }>)
          .some((row) => MessengerStore.HASHED_DM_ID_RE.test(String(row.id)));

      const dmIdForRole = (role: string): string => {
        if (!scopeSlug) return `dm:${encodeURIComponent(readerId)}:${role}`;
        const pair = [`human:${readerId}`, `agent:${role}`].sort();
        const pairHash = createHash('sha256').update(`${scopeSlug}\0${pair[0]}\0${pair[1]}`).digest('hex').slice(0, 24);
        return `dm:${pairHash}`;
      };

      const rolesToEnsure: string[] = [];
      for (const role of messengerRoleIds()) {
        if (hasActiveHashedDmForRole(role)) continue;
        const legacyId = dmIdForRole(role);
        if (hasLegacyReadyStmt.get(legacyId, readerId, role)) continue;
        rolesToEnsure.push(role);
      }

      if (rolesToEnsure.length > 0) {
        const insertChannelStmt = this.db.prepare(
          'INSERT OR IGNORE INTO channels(id,name,kind,visibility,created_at,team_slug) VALUES (?,?,?,?,?,?)',
        );
        const insertMemberStmt = this.db.prepare(
          'INSERT OR IGNORE INTO channel_members(channel_id,member_id,member_kind) VALUES (?,?,?)',
        );
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const role of rolesToEnsure) {
            if (hasActiveHashedDmForRole(role)) continue;
            const id = dmIdForRole(role);
            const dmName = `${readerId} · ${role}`;
            insertChannelStmt.run(id, dmName, 'dm', 'private', this.now(), scopeSlug);
            insertMemberStmt.run(id, readerId, 'human');
            insertMemberStmt.run(id, role, 'agent');
          }
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      }
    }
    const minTs = this.minCreatedAtOf(reader);
    const filterAllowed = (rows: any[]) => {
      const allowed = this.allowedChannelsOf(reader);
      return allowed ? rows.filter((r) => allowed.has(String(r.id))) : rows;
    };
    if (scopeSlug) {
      return filterAllowed(this.db.prepare(`SELECT c.id,c.name,c.kind,c.visibility,c.owner_agent_id,c.category,c.sort_order,(SELECT role FROM channel_members WHERE channel_id=c.id AND member_id=? AND member_kind=?) AS my_role,(SELECT count(*) FROM messages m WHERE m.channel_id=c.id AND m.thread_root_id IS NULL AND m.deleted_at IS NULL AND NOT (m.author_id=? AND m.author_kind=?) AND (? IS NULL OR m.created_at >= ?) AND m.id>COALESCE((SELECT last_message_id FROM read_cursors WHERE channel_id=c.id AND reader_id=? AND reader_kind=?),'')) AS unread,(SELECT count(*) FROM message_mentions mm JOIN messages m ON m.id=mm.message_id WHERE mm.channel_id=c.id AND mm.mentioned_id=? AND m.deleted_at IS NULL AND NOT (m.author_id=? AND m.author_kind=?) AND (? IS NULL OR m.created_at >= ?) AND m.id>COALESCE((SELECT last_message_id FROM read_cursors WHERE channel_id=c.id AND reader_id=? AND reader_kind=?),'')) AS unread_mentions_count FROM channels c WHERE c.deleted_at IS NULL AND c.team_slug=? AND ((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members WHERE channel_id=c.id AND member_id=? AND member_kind=?)) ORDER BY c.sort_order ASC,c.created_at ASC,c.rowid ASC`).all(readerId, reader.kind, readerId, reader.kind, minTs, minTs, readerId, reader.kind, readerId.toLowerCase(), readerId, reader.kind, minTs, minTs, readerId, reader.kind, scopeSlug, readerId, reader.kind));
    }
    return filterAllowed(this.db.prepare(`SELECT c.id,c.name,c.kind,c.visibility,c.owner_agent_id,c.category,c.sort_order,(SELECT role FROM channel_members WHERE channel_id=c.id AND member_id=? AND member_kind=?) AS my_role,(SELECT count(*) FROM messages m WHERE m.channel_id=c.id AND m.thread_root_id IS NULL AND m.deleted_at IS NULL AND NOT (m.author_id=? AND m.author_kind=?) AND (? IS NULL OR m.created_at >= ?) AND m.id>COALESCE((SELECT last_message_id FROM read_cursors WHERE channel_id=c.id AND reader_id=? AND reader_kind=?),'')) AS unread,(SELECT count(*) FROM message_mentions mm JOIN messages m ON m.id=mm.message_id WHERE mm.channel_id=c.id AND mm.mentioned_id=? AND m.deleted_at IS NULL AND NOT (m.author_id=? AND m.author_kind=?) AND (? IS NULL OR m.created_at >= ?) AND m.id>COALESCE((SELECT last_message_id FROM read_cursors WHERE channel_id=c.id AND reader_id=? AND reader_kind=?),'')) AS unread_mentions_count FROM channels c WHERE c.deleted_at IS NULL AND c.team_slug IS NULL AND ((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members WHERE channel_id=c.id AND member_id=? AND member_kind=?)) ORDER BY c.sort_order ASC,c.created_at ASC,c.rowid ASC`).all(readerId, reader.kind, readerId, reader.kind, minTs, minTs, readerId, reader.kind, readerId.toLowerCase(), readerId, reader.kind, minTs, minTs, readerId, reader.kind, readerId, reader.kind));
  }
  listChannels(reader: MessengerAuthor, teamSlug?: string | null) {
    return this.channels(reader, teamSlug);
  }
  getChannel(channelId: string): { id: string; name: string; kind: string; visibility: string; owner_agent_id: string | null; category: string | null; sort_order: number; created_at: number } | null {
    const row = this.db.prepare('SELECT id,name,kind,visibility,owner_agent_id,category,sort_order,created_at FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      kind: String(row.kind),
      visibility: String(row.visibility),
      owner_agent_id: row.owner_agent_id ? String(row.owner_agent_id) : null,
      category: row.category ? String(row.category) : null,
      sort_order: Number(row.sort_order ?? 0),
      created_at: Number(row.created_at),
    };
  }
  message(id: string, reader: MessengerAuthor): MessengerMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id) as any;
    if (!row) return undefined;
    const allowed = this.allowedChannelsOf(reader);
    if (allowed && !allowed.has(String(row.channel_id))) return undefined;
    const minCreatedAt = this.minCreatedAtOf(reader);
    if (minCreatedAt !== null && Number(row.created_at) < minCreatedAt) return undefined;
    const isDeleted = row.deleted_at !== null && row.deleted_at !== undefined;
    const reactions = this.db.prepare('SELECT emoji,count(*) AS count,max(author_id=? AND author_kind=?) AS mine FROM reactions WHERE message_id=? GROUP BY emoji ORDER BY emoji').all(reader.id,reader.kind,id).map(r => ({emoji: String(r.emoji),count: Number(r.count),mine: Boolean(r.mine)}));
    const attachments = this.db.prepare('SELECT id,message_id,name,mime,size,sha256 FROM attachments WHERE message_id=?').all(id);
    const approvalRow = this.db.prepare('SELECT plan_code,step_code,status,decided_by,decided_at,approved_body_sha256,decision_method,decision_message_id FROM approvals WHERE message_id=?').get(id) as any;
    const approval = approvalRow ? {
      plan_code: String(approvalRow.plan_code),
      step_code: String(approvalRow.step_code),
      status: String(approvalRow.status),
      decided_by: approvalRow.decided_by === null || approvalRow.decided_by === undefined ? null : String(approvalRow.decided_by),
      decided_at: approvalRow.decided_at === null || approvalRow.decided_at === undefined ? null : Number(approvalRow.decided_at),
      approved_body_sha256: approvalRow.approved_body_sha256 === null || approvalRow.approved_body_sha256 === undefined ? null : String(approvalRow.approved_body_sha256),
      decision_method: approvalRow.decision_method === null || approvalRow.decision_method === undefined ? null : String(approvalRow.decision_method),
      decision_message_id: approvalRow.decision_message_id === null || approvalRow.decision_message_id === undefined ? null : String(approvalRow.decision_message_id),
    } : null;
    // Origin-context depth (P1-1): total non-deleted replies rooted here, no
    // min_created_at floor, so saturated threads still report full depth.
    const threadCountRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_root_id=? AND deleted_at IS NULL').get(id) as any;
    const named = row.author_kind === 'human' ? this.db.prepare('SELECT name FROM human_names WHERE id=?').get(String(row.author_id)) : undefined;
    return {
      ...row,
      body: isDeleted ? '' : String(row.body),
      edit_version: Number(row.edit_version ?? 0),
      reply_parent_body_sha256: row.reply_parent_body_sha256 === null || row.reply_parent_body_sha256 === undefined ? null : String(row.reply_parent_body_sha256),
      reply_parent_edit_version: row.reply_parent_edit_version === null || row.reply_parent_edit_version === undefined ? null : Number(row.reply_parent_edit_version),
      explicit_thread_reply_count: Number(threadCountRow?.cnt ?? 0),
      author_name: named ? String(named.name) : null,
      reactions,
      attachments,
      approval,
    } as unknown as MessengerMessage;
  }
  private mapAuditMessageRow(row: any): MessengerMessageAuditRecord {
    return {
      id: String(row.id),
      channel_id: String(row.channel_id),
      author_id: String(row.author_id),
      author_kind: String(row.author_kind) === 'agent' ? 'agent' : 'human',
      body: String(row.body ?? ''),
      reply_to_id: row.reply_to_id ? String(row.reply_to_id) : null,
      thread_root_id: row.thread_root_id ? String(row.thread_root_id) : null,
      thread_title: row.thread_title ? String(row.thread_title) : null,
      created_at: Number(row.created_at),
      edited_at: row.edited_at === null || row.edited_at === undefined ? null : Number(row.edited_at),
      deleted_at: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
      deleted_by: row.deleted_by === null || row.deleted_by === undefined ? null : String(row.deleted_by),
      channel_deleted_at: row.channel_deleted_at === null || row.channel_deleted_at === undefined ? null : Number(row.channel_deleted_at),
      channel_deleted_by: row.channel_deleted_by === null || row.channel_deleted_by === undefined ? null : String(row.channel_deleted_by),
    };
  }
  getMessageAuditRecord(messageId: string): MessengerMessageAuditRecord | null {
    const row = this.db.prepare(`
      SELECT m.id, m.channel_id, m.author_id, m.author_kind, m.body, m.reply_to_id, m.thread_root_id, m.thread_title,
             m.created_at, m.edited_at, m.deleted_at, m.deleted_by,
             c.deleted_at AS channel_deleted_at, c.deleted_by AS channel_deleted_by
      FROM messages m
      LEFT JOIN channels c ON c.id = m.channel_id
      WHERE m.id = ?
    `).get(messageId) as any;
    return row ? this.mapAuditMessageRow(row) : null;
  }
  listDeletedMessagesForAudit(opts?: { channelId?: string; limit?: number }): MessengerMessageAuditRecord[] {
    const rawLimit = opts?.limit === undefined ? 100 : Number(opts.limit);
    const limit = Math.max(1, Math.min(500, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 100));
    const rows = (opts?.channelId
      ? this.db.prepare(`
          SELECT m.id, m.channel_id, m.author_id, m.author_kind, m.body, m.reply_to_id, m.thread_root_id, m.thread_title,
                 m.created_at, m.edited_at, m.deleted_at, m.deleted_by,
                 c.deleted_at AS channel_deleted_at, c.deleted_by AS channel_deleted_by
          FROM messages m
          LEFT JOIN channels c ON c.id = m.channel_id
          WHERE m.channel_id = ? AND (m.deleted_at IS NOT NULL OR c.deleted_at IS NOT NULL)
          ORDER BY COALESCE(m.deleted_at, c.deleted_at) DESC, m.id DESC
          LIMIT ?
        `).all(opts.channelId, limit)
      : this.db.prepare(`
          SELECT m.id, m.channel_id, m.author_id, m.author_kind, m.body, m.reply_to_id, m.thread_root_id, m.thread_title,
                 m.created_at, m.edited_at, m.deleted_at, m.deleted_by,
                 c.deleted_at AS channel_deleted_at, c.deleted_by AS channel_deleted_by
          FROM messages m
          LEFT JOIN channels c ON c.id = m.channel_id
          WHERE m.deleted_at IS NOT NULL OR c.deleted_at IS NOT NULL
          ORDER BY COALESCE(m.deleted_at, c.deleted_at) DESC, m.id DESC
          LIMIT ?
        `).all(limit)
    ) as any[];
    return rows.map((r) => this.mapAuditMessageRow(r));
  }
  rememberHumanName(id: string, name: string) {
    this.db.prepare('INSERT INTO human_names VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at WHERE name<>excluded.name').run(id,name,this.now());
  }
  messages(channelId: string, reader: MessengerAuthor, before?: string, limit = 50, teamSlug?: string | null, since?: string): MessengerMessage[] {
    if (!this.canAccess(channelId, reader, teamSlug ?? null)) fail('Channel membership required', 403);
    const minTs = this.minCreatedAtOf(reader);
    const clamped = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(limit) || 50));
    const range = 'm.channel_id=? AND c.deleted_at IS NULL AND (? IS NULL OR m.created_at >= ?) AND (? IS NULL OR m.id<?) AND (? IS NULL OR m.id>?)';
    const args = [channelId, minTs, minTs, before ?? null, before ?? null, since ?? null, since ?? null];
    // P1-1: `since`-only walks forward (oldest first) so saturated histories
    // page without truncation; every other shape keeps the legacy
    // newest-window (DESC + reverse to oldest-first) behavior.
    if (since && !before) {
      const rows = this.db.prepare(`SELECT m.id FROM messages m JOIN channels c ON c.id=m.channel_id WHERE ${range} ORDER BY m.id ASC LIMIT ?`).all(...args, clamped);
      return rows.map(row => this.message(String(row.id), reader)!).filter(Boolean);
    }
    const rows = this.db.prepare(`SELECT m.id FROM messages m JOIN channels c ON c.id=m.channel_id WHERE ${range} ORDER BY m.id DESC LIMIT ?`).all(...args, clamped);
    return rows.reverse().map(row => this.message(String(row.id), reader)!).filter(Boolean);
  }
  listMessagesFiltered(reader: MessengerAuthor, opts: MessageFilterOptions & { teamSlug?: string | null } = {}): FilteredMessengerMessage[] {
    const rawLimit = opts.limit === undefined ? 50 : Number(opts.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LIST_LIMIT) {
      fail('Invalid limit', 400);
    }
    if (opts.authorKind !== undefined && opts.authorKind !== 'human' && opts.authorKind !== 'agent') {
      fail('Invalid author_kind', 400);
    }
    const scopeSlug = opts.teamSlug ?? null;
    const channelId = typeof opts.channelId === 'string' && opts.channelId.trim() ? opts.channelId.trim() : undefined;
    if (channelId && !this.canAccess(channelId, reader, scopeSlug)) {
      fail('Channel membership required', 403);
    }
    const authorId = typeof opts.authorId === 'string' && opts.authorId.trim() ? opts.authorId.trim() : undefined;
    const rawMentions = typeof opts.mentions === 'string' && opts.mentions.trim() ? opts.mentions.trim() : undefined;
    const mentionId = rawMentions ? normalizeMentionId(rawMentions, this.effectiveRoles()) : undefined;
    if (rawMentions && !mentionId) {
      fail('Invalid mentions', 400);
    }
    const before = typeof opts.before === 'string' && opts.before.trim() ? opts.before.trim() : undefined;
    const since = typeof opts.since === 'string' && opts.since.trim() ? opts.since.trim() : undefined;

    const where: string[] = ['c.deleted_at IS NULL', 'm.deleted_at IS NULL'];
    const params: Array<string | number> = [];

    const allowed = this.allowedChannelsOf(reader);
    const minTs = this.minCreatedAtOf(reader);
    if (channelId) {
      where.push('m.channel_id = ?');
      params.push(channelId);
    } else {
      if (scopeSlug) {
        where.push('c.team_slug = ?');
        params.push(scopeSlug);
      } else {
        where.push('c.team_slug IS NULL');
      }
      where.push("((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.member_id=? AND cm.member_kind=?))");
      params.push(reader.id, reader.kind);
      if (allowed) {
        if (allowed.size === 0) return [];
        where.push(`m.channel_id IN (${[...allowed].map(() => '?').join(',')})`);
        params.push(...allowed);
      }
    }
    if (minTs !== null) {
      where.push('m.created_at >= ?');
      params.push(minTs);
    }
    if (opts.authorKind) {
      where.push('m.author_kind = ?');
      params.push(opts.authorKind);
    }
    if (authorId) {
      where.push('lower(m.author_id) = lower(?)');
      params.push(authorId);
    }
    if (mentionId) {
      where.push('EXISTS(SELECT 1 FROM message_mentions mm WHERE mm.message_id = m.id AND mm.mentioned_id = ?)');
      params.push(mentionId);
    }
    if (before) {
      where.push('m.id < ?');
      params.push(before);
    }
    if (since) {
      where.push('m.id > ?');
      params.push(since);
    }
    params.push(rawLimit);

    const forward = Boolean(since && !before);
    const sql = `SELECT m.id, m.channel_id, c.name AS channel_name FROM messages m JOIN channels c ON c.id = m.channel_id WHERE ${where.join(' AND ')} ORDER BY m.id ${forward ? 'ASC' : 'DESC'} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as Array<{ id: string; channel_id: string; channel_name: string }>;
    const accessible = rows.filter((r) => this.canAccess(String(r.channel_id), reader, scopeSlug));
    const ordered = forward ? accessible : accessible.reverse();
    return ordered.map((r) => {
      const msg = this.message(String(r.id), reader)!;
      return { ...msg, channel_name: String(r.channel_name) };
    });
  }
  listTimelineMessages(reader: MessengerAuthor, opts: TimelineMessagesOptions = {}): TimelineMessagesResult {
    const rawLimit = opts.limit === undefined ? 50 : Number(opts.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_TIMELINE_LIMIT) {
      fail('Invalid limit', 400);
    }
    if (opts.authorKind !== undefined && opts.authorKind !== 'human' && opts.authorKind !== 'agent') {
      fail('Invalid author_kind', 400);
    }
    const order: 'asc' | 'desc' = opts.order ?? 'desc';
    if (order !== 'asc' && order !== 'desc') {
      fail('Invalid order', 400);
    }
    if (opts.since !== undefined && (typeof opts.since !== 'number' || !Number.isFinite(opts.since) || opts.since < 0)) {
      fail('Invalid since', 400);
    }
    if (opts.before !== undefined && (typeof opts.before !== 'number' || !Number.isFinite(opts.before) || opts.before < 0)) {
      fail('Invalid before', 400);
    }
    const CURSOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
    const parseCompositeCursor = (raw: string, label: string, allowNumericOnly: boolean): { ts: number; id?: string } => {
      if (typeof raw !== 'string') fail(`Invalid ${label}`, 400);
      const trimmed = raw.trim();
      if (allowNumericOnly && /^\d{1,15}$/.test(trimmed)) {
        return { ts: Number(trimmed) };
      }
      const m = /^(\d{1,15}):([A-Za-z0-9_-]{1,64})$/.exec(trimmed);
      if (!m) fail(`Invalid ${label}`, 400);
      return { ts: Number(m[1]), id: m[2] };
    };

    let sinceTs = opts.since;
    let sinceId = opts.sinceId;
    let beforeTs = opts.before;
    let beforeId = opts.beforeId;

    if (sinceId !== undefined) {
      if (typeof sinceId !== 'string' || !CURSOR_ID_RE.test(sinceId) || sinceTs === undefined) {
        fail('Invalid sinceId', 400);
      }
    }
    if (beforeId !== undefined) {
      if (typeof beforeId !== 'string' || !CURSOR_ID_RE.test(beforeId) || beforeTs === undefined) {
        fail('Invalid beforeId', 400);
      }
    }
    if (opts.beforeCursor !== undefined) {
      if (beforeTs !== undefined || beforeId !== undefined) fail('Conflicting before and beforeCursor', 400);
      const parsed = parseCompositeCursor(opts.beforeCursor, 'beforeCursor', true);
      beforeTs = parsed.ts;
      beforeId = parsed.id;
    }
    if (opts.afterCursor !== undefined) {
      if (sinceTs !== undefined || sinceId !== undefined) fail('Conflicting since and afterCursor', 400);
      const parsed = parseCompositeCursor(opts.afterCursor, 'afterCursor', true);
      sinceTs = parsed.ts;
      sinceId = parsed.id;
    }
    if (opts.cursor !== undefined) {
      const parsed = parseCompositeCursor(opts.cursor, 'cursor', false);
      if (order === 'desc') {
        if (beforeTs !== undefined || beforeId !== undefined) fail('Conflicting cursor and before', 400);
        beforeTs = parsed.ts;
        beforeId = parsed.id;
      } else {
        if (sinceTs !== undefined || sinceId !== undefined) fail('Conflicting cursor and since', 400);
        sinceTs = parsed.ts;
        sinceId = parsed.id;
      }
    }

    const excludeDeleted = opts.excludeDeleted !== false;
    const scopeSlug = opts.teamSlug ?? null;
    const channelId = typeof opts.channelId === 'string' && opts.channelId.trim() ? opts.channelId.trim() : undefined;
    if (channelId && !this.canAccess(channelId, reader, scopeSlug)) {
      fail('Channel membership required', 403);
    }

    const where: string[] = ['c.deleted_at IS NULL'];
    const params: Array<string | number> = [];

    if (excludeDeleted) {
      where.push('m.deleted_at IS NULL');
    }

    const allowed = this.allowedChannelsOf(reader);
    const minTs = this.minCreatedAtOf(reader);
    if (channelId) {
      where.push('m.channel_id = ?');
      params.push(channelId);
    } else {
      if (scopeSlug) {
        where.push('c.team_slug = ?');
        params.push(scopeSlug);
      } else {
        where.push('c.team_slug IS NULL');
      }
      where.push("((c.kind='channel' AND c.visibility='public') OR EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id=c.id AND cm.member_id=? AND cm.member_kind=?))");
      params.push(reader.id, reader.kind);
      if (allowed) {
        if (allowed.size === 0) {
          return { messages: [], next_before: null, next_cursor: null, order, has_more: false };
        }
        where.push(`m.channel_id IN (${[...allowed].map(() => '?').join(',')})`);
        params.push(...allowed);
      }
    }
    if (minTs !== null) {
      where.push('m.created_at >= ?');
      params.push(minTs);
    }
    if (opts.authorKind) {
      where.push('m.author_kind = ?');
      params.push(opts.authorKind);
    }
    if (sinceTs !== undefined) {
      if (sinceId !== undefined) {
        where.push('(m.created_at > ? OR (m.created_at = ? AND m.id > ?))');
        params.push(sinceTs, sinceTs, sinceId);
      } else {
        where.push('m.created_at > ?');
        params.push(sinceTs);
      }
    }
    if (beforeTs !== undefined) {
      if (beforeId !== undefined) {
        where.push('(m.created_at < ? OR (m.created_at = ? AND m.id < ?))');
        params.push(beforeTs, beforeTs, beforeId);
      } else {
        where.push('m.created_at < ?');
        params.push(beforeTs);
      }
    }
    params.push(rawLimit + 1);

    const dir = order === 'asc' ? 'ASC' : 'DESC';
    const sql = `SELECT m.id, m.channel_id, c.name AS channel_name FROM messages m JOIN channels c ON c.id = m.channel_id WHERE ${where.join(' AND ')} ORDER BY m.created_at ${dir}, m.id ${dir} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as Array<{ id: string; channel_id: string; channel_name: string }>;
    const accessible = rows.filter((r) => this.canAccess(String(r.channel_id), reader, scopeSlug));
    const hasMore = accessible.length > rawLimit;
    const page = hasMore ? accessible.slice(0, rawLimit) : accessible;
    const messages: FilteredMessengerMessage[] = [];
    for (const r of page) {
      const msg = this.message(String(r.id), reader);
      if (msg) messages.push({ ...msg, channel_name: String(r.channel_name) });
    }
    const last = messages.length > 0 ? messages[messages.length - 1] : null;
    const next_before = order === 'desc' && hasMore && last
      ? last.created_at
      : null;
    const next_cursor = hasMore && last
      ? `${last.created_at}:${last.id}`
      : null;
    return { messages, next_before, next_cursor, order, has_more: hasMore };
  }
  findMessageByTxn(channelId: string, author: MessengerAuthor, txnId: string): MessengerMessage | undefined {
    const row = this.db.prepare('SELECT id FROM messages WHERE channel_id=? AND author_id=? AND author_kind=? AND txn_id=?').get(channelId, author.id, author.kind, txnId);
    return row ? this.message(String(row.id), author) : undefined;
  }
  /** allowEmptyBody: the caller has already checked the attachments this message carries. */
  createMessageWithStatus(
    channelId: string,
    author: MessengerAuthor,
    body: string,
    replyTo?: string,
    allowEmptyBody = false,
    opts?: { threadRootId?: string; threadTitle?: string; threadOwnerAgentId?: string | null; txnId?: string; taskId?: string; skipTextApproval?: boolean; attachmentIds?: string[]; supersedeIds?: string[] },
  ): { message: MessengerMessage; existed: boolean; resolvedApproval?: ResolvedApprovalResult; withdrawnApprovals: WithdrawnApproval[] } {
    if (typeof body !== 'string' || (!allowEmptyBody && !body.trim()) || [...body].length > 64000) fail('Invalid message body');
    if (!this.db.prepare('SELECT id FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId)) fail('Channel not found',404);
    if (opts?.txnId !== undefined && !SAFE_BRIDGE_ID_RE.test(opts.txnId)) fail('Invalid txn_id');
    if (opts?.taskId !== undefined && !SAFE_BRIDGE_ID_RE.test(opts.taskId)) fail('Invalid task_id');
    if (opts?.txnId) {
      const existing = this.findMessageByTxn(channelId, author, opts.txnId);
      if (existing) return { message: existing, existed: true, withdrawnApprovals: [] };
    }
    const parent = replyTo ? this.message(replyTo,author) : undefined;
    if (replyTo && (!parent || parent.channel_id !== channelId)) fail('Invalid reply target');
    let threadRootId: string | null = null;
    if (opts?.threadRootId) {
      const root = this.message(opts.threadRootId, author);
      if (!root || root.channel_id !== channelId) fail('Invalid thread root');
      threadRootId = root.thread_root_id ?? root.id;
    } else if (parent?.thread_root_id) {
      threadRootId = parent.thread_root_id;
    }
    // P1-3: freeze the parent fingerprint on every reply write. Later parent
    // edits (even A->B->A) change edit_version, so live verification can tell
    // the parent the reply approved from the parent that exists now.
    let replyParentSha: string | null = null;
    let replyParentEv: number | null = null;
    if (replyTo) {
      const parentRaw = this.db.prepare('SELECT body, edit_version FROM messages WHERE id=?').get(replyTo) as any;
      if (parentRaw) {
        replyParentSha = sha256HexBody(String(parentRaw.body ?? ''));
        replyParentEv = Number(parentRaw.edit_version ?? 0);
      }
    }
    const id = ulid(this.now());
    const sp = `sp_msg_${++this.savepointSeq}`;
    let resolvedApproval: ResolvedApprovalResult | undefined;
    let withdrawnApprovals: WithdrawnApproval[] = [];
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      try {
        this.db.prepare('INSERT INTO messages(id,channel_id,author_id,author_kind,body,reply_to_id,thread_root_id,created_at,edited_at,edit_version,reply_parent_body_sha256,reply_parent_edit_version,txn_id,task_id,thread_title,thread_owner_agent_id) VALUES (?,?,?,?,?,?,?,?,NULL,0,?,?,?,?,?,?)')
          .run(id,channelId,author.id,author.kind,body,replyTo ?? null,threadRootId,this.now(),replyParentSha,replyParentEv,opts?.txnId ?? null,opts?.taskId ?? null,opts?.threadTitle ?? null,opts?.threadOwnerAgentId ?? null);
      } catch (err: unknown) {
        const e = err as { code?: string; errcode?: number; message?: string } | null;
        const errMsg = String(e?.message ?? '');
        const isTxnUnique = Boolean(
          opts?.txnId &&
          (e?.code === 'SQLITE_CONSTRAINT_UNIQUE' || e?.code === 'ERR_SQLITE_ERROR' || e?.errcode === 2067) &&
          errMsg.includes('UNIQUE constraint failed') &&
          (errMsg.includes('txn_id') || errMsg.includes('messenger_messages_txn')),
        );
        if (isTxnUnique) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
          const existing = this.findMessageByTxn(channelId, author, opts!.txnId!);
          if (existing) return { message: existing, existed: true, withdrawnApprovals: [] };
        }
        throw err;
      }
      const mentions = extractMentions(body, this.effectiveRoles());
      if (mentions.length > 0) {
        const insertMention = this.db.prepare('INSERT OR IGNORE INTO message_mentions(message_id,channel_id,mentioned_id) VALUES (?,?,?)');
        for (const mentionedId of mentions) {
          insertMention.run(id, channelId, mentionedId);
        }
      }
      const isApprovalCh = this.isApprovalChannelId(channelId);
      const formFlag = isApprovalCh && isApprovalForm(body);
      const codes = isApprovalCh ? extractApprovalCodes(body, formFlag) : null;
      if (codes) {
        let target: string | undefined = formFlag ? id : undefined;
        let targetBody: string | undefined = formFlag ? body : undefined;
        if (!target) {
          const previous = this.db.prepare('SELECT id,body,author_id,author_kind FROM messages WHERE channel_id=? AND id<? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').get(channelId,id) as any;
          if (previous && previous.author_id === author.id && previous.author_kind === author.kind && isApprovalForm(String(previous.body))) {
            target = String(previous.id);
            targetBody = String(previous.body);
          }
        }
        let isNewApproval = false;
        if (target) {
          const inserted = this.db.prepare('INSERT OR IGNORE INTO approvals(message_id,plan_code,step_code) VALUES (?,?,?)').run(target,codes.planCode,codes.stepCode);
          isNewApproval = Number(inserted.changes ?? 0) > 0;
        }
        if (target && isNewApproval && targetBody !== undefined) {
          withdrawnApprovals = this.withdrawSupersededApprovals(channelId, author, target, targetBody, codes.planCode, opts?.supersedeIds);
        }
      }
        if (!opts?.skipTextApproval && author.kind === 'human' && isApprovalCh && !formFlag) {
        // P1-3: only a pristine (never edited, never deleted) form accepts a
        // live decision. An edited/deleted form (or decision reply) forces a
        // fresh approval form instead.
        const isPristineFormRow = (r: { edited_at?: number | null; edit_version?: number | null; deleted_at?: number | null } | undefined): boolean =>
          Boolean(r) && (r!.edited_at === null || r!.edited_at === undefined) && Number(r!.edit_version ?? 0) === 0 && (r!.deleted_at === null || r!.deleted_at === undefined);
        const pendingReplyRow = replyTo
          ? (this.db.prepare(
              "SELECT a.message_id, a.plan_code, a.step_code, m.body, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id=a.message_id WHERE a.message_id=? AND a.status='pending' AND m.channel_id=? AND m.deleted_at IS NULL AND m.edited_at IS NULL AND COALESCE(m.edit_version, 0) = 0",
            ).get(replyTo, channelId) as { message_id: string; plan_code: string; step_code: string; body: string; edited_at: number | null; edit_version: number | null; deleted_at: number | null } | undefined)
          : undefined;
        const cleanedReply = stripCodeBlocksAndUrls(body).trim();
        const pendingCodeMentioned = Boolean(pendingReplyRow && new RegExp(`(?<![A-Z0-9-])${escapeMentionRegExp(String(pendingReplyRow.plan_code))}(?![A-Z0-9-])`).test(cleanedReply));
        const pendingCodeDecision: 'approve' | 'reject' | null = pendingCodeMentioned && classifyApprovalDecision(cleanedReply, true) === 'approve' && !isNegatedApprovalText(cleanedReply)
          ? 'approve'
          : pendingCodeMentioned && classifyApprovalDecision(cleanedReply, true) === 'reject' ? 'reject' : null;
        const parsed = pendingCodeDecision
          ? { decision: pendingCodeDecision, planCode: String(pendingReplyRow!.plan_code), stepCode: String(pendingReplyRow!.step_code), singleCodes: [String(pendingReplyRow!.plan_code)] }
          : parseHumanApprovalText(body, Boolean(pendingReplyRow));
        const explicitPendingCodeReply = Boolean(replyTo && pendingReplyRow && pendingCodeMentioned && pendingCodeDecision === 'approve');
        const exactPositiveReply = isExactPositiveP0Reply(cleanedReply)
        if (parsed && (parsed.decision !== 'approve' || parsed.singleCodes?.length || (parsed.planCode !== undefined && parsed.stepCode !== undefined) || isExactPositiveP0Reply(cleanedReply))) {
          type PendingApprovalRow = { message_id: string; plan_code: string; step_code: string; body: string; edited_at: number | null; edit_version: number | null; deleted_at: number | null };
          let targetRow: PendingApprovalRow | undefined;
          const hasExplicitCodes = (parsed.singleCodes?.length ?? 0) > 0 || (parsed.planCode !== undefined && parsed.stepCode !== undefined && parsed.stepCode !== '')
          if (parsed.planCode !== undefined && parsed.stepCode !== undefined && parsed.stepCode !== '') {
            targetRow = this.db.prepare(
              "SELECT a.message_id, a.plan_code, a.step_code, m.body, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id=a.message_id WHERE m.channel_id=? AND a.plan_code=? AND a.step_code=? AND a.status='pending' AND a.message_id!=? AND m.deleted_at IS NULL AND m.edited_at IS NULL AND COALESCE(m.edit_version, 0) = 0 ORDER BY a.message_id DESC LIMIT 1",
            ).get(channelId, parsed.planCode, parsed.stepCode, id) as PendingApprovalRow | undefined;
          } else if (parsed.singleCodes && parsed.singleCodes.length > 0) {
            const findPendingSingle = this.db.prepare(
              "SELECT a.message_id, a.plan_code, a.step_code, m.body, m.edited_at, m.edit_version, m.deleted_at FROM approvals a JOIN messages m ON m.id=a.message_id WHERE m.channel_id=? AND a.plan_code=? AND a.step_code='' AND a.status='pending' AND a.message_id!=? AND m.deleted_at IS NULL AND m.edited_at IS NULL AND COALESCE(m.edit_version, 0) = 0 ORDER BY a.message_id DESC LIMIT 1",
            );
            const matchedRows: PendingApprovalRow[] = [];
            for (const code of parsed.singleCodes) {
              const row = findPendingSingle.get(channelId, code, id) as PendingApprovalRow | undefined;
              if (row) matchedRows.push(row);
            }
            if (pendingReplyRow) {
              const replyMatch = matchedRows.find(r => String(r.message_id) === String(pendingReplyRow.message_id));
              if (replyMatch) {
                targetRow = pendingReplyRow;
              } else if (matchedRows.length === 1 && (!replyTo || isExactPositiveP0Reply(cleanedReply) || (classifyApprovalDecision(cleanedReply, true) === 'approve' && !isNegatedApprovalText(cleanedReply)))) {
                targetRow = matchedRows[0];
              } else if (matchedRows.length === 0) {
                const cleaned = stripCodeBlocksAndUrls(body).trim();
                if (isExactPositiveP0Reply(cleaned) || classifyApprovalDecision(cleaned, false) === 'reject') {
                  targetRow = pendingReplyRow;
                }
              }
            } else if (matchedRows.length === 1) {
              targetRow = matchedRows[0];
            }
          } else {
            targetRow = pendingReplyRow;
          }
          if (targetRow && isPristineFormRow(targetRow)) {
            // Direct replies to the form resolve via the reply allowlist, exact
            // channel codes via the code path; the new message id is the
            // decision message in both cases.
            const hasMatchingCode = (parsed.singleCodes ?? []).some((code) => approvalCodeMatches({ plan_code: String(targetRow!.plan_code), step_code: String(targetRow!.step_code) }, code))
              || (parsed.planCode !== undefined && approvalCodeMatches({ plan_code: String(targetRow!.plan_code), step_code: String(targetRow!.step_code) }, `${parsed.planCode} ${parsed.stepCode ?? ""}`))
            const decisionAccepted = parsed.decision !== 'approve' || !hasMatchingCode || exactPositiveReply || explicitPendingCodeReply ||
              (replyTo == null && hasExplicitCodes) ||
              (replyTo != null && hasExplicitCodes && classifyApprovalDecision(cleanedReply, true) === 'approve' && !isNegatedApprovalText(cleanedReply))
            const nextStatus = parsed.decision === 'approve' ? 'approved' : 'rejected';
            if (decisionAccepted) {
            const method: ApprovalDecisionMethod = hasMatchingCode ? 'code' : 'reply_allowlist';
            const changed = this.db.prepare(
              "UPDATE approvals SET status=?, decided_by=?, decided_at=?, approved_body_sha256=?, decision_method=?, decision_message_id=? WHERE message_id=? AND status='pending'",
            ).run(nextStatus, author.id, this.now(), sha256HexBody(String(targetRow.body ?? '')), method, id, targetRow.message_id);
            if (changed.changes > 0) {
              resolvedApproval = {
                messageId: String(targetRow.message_id),
                decision: parsed.decision,
                planCode: String(targetRow.plan_code),
                stepCode: String(targetRow.step_code),
                body: String(targetRow.body),
              };
            }
            }
          }
        }
      }
      if (opts?.attachmentIds && opts.attachmentIds.length > 0) {
        const attachStmt = this.db.prepare('UPDATE attachments SET message_id=? WHERE id=? AND message_id IS NULL');
        for (const attachmentId of opts.attachmentIds) {
          const updated = attachStmt.run(id, attachmentId);
          if (updated.changes !== 1) fail('Attachment not found or already attached', 409);
        }
      }
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      try { this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      try { this.db.exec(`RELEASE SAVEPOINT ${sp}`); } catch {}
      throw err;
    }
    return { message: this.message(id,author)!, existed: false, ...(resolvedApproval ? { resolvedApproval } : {}), withdrawnApprovals };
  }
  /**
   * Approval supersede: when the same requester registers a revised approval,
   * their own earlier pending approvals for the same target are withdrawn.
   * Explicit `supersedeIds` (bare message id, `approval:<id>`, or plan code)
   * always win; otherwise prior pendings by the same author match when the new
   * form shares the normalized doc URL, the exact plan code, or the normalized
   * title. Never touches another author's rows, unrelated same-author rows,
   * or already-decided rows. Runs inside the caller's savepoint: a 403 throws
   * before any write, so the whole post fails closed.
   */
  private withdrawSupersededApprovals(
    channelId: string,
    author: MessengerAuthor,
    target: string,
    targetBody: string,
    planCode: string,
    supersedeIds?: string[],
  ): WithdrawnApproval[] {
    const matched = new Map<string, WithdrawnApproval>();
    const pendingInChannel = (extraWhere: string, ...extraParams: Array<string | number>) => this.db.prepare(
      `SELECT a.message_id AS messageId, a.plan_code AS planCode, a.step_code AS stepCode, m.body AS body, m.author_id AS authorId, m.author_kind AS authorKind FROM approvals a JOIN messages m ON m.id=a.message_id WHERE m.channel_id=? AND a.message_id!=? AND a.status='pending' AND m.deleted_at IS NULL ${extraWhere}`,
    ).all(channelId, target, ...extraParams) as Array<{ messageId: string; planCode: string; stepCode: string; body: string; authorId: string; authorKind: string }>;
    // A. Explicit supersede: same channel, still pending, not deleted.
    const explicitIds = Array.isArray(supersedeIds)
      ? [...new Set(supersedeIds.map((v) => String(v ?? '').trim()).filter((v) => v))]
      : [];
    if (explicitIds.length > 0) {
      const rows = pendingInChannel('');
      for (const rawSid of explicitIds) {
        const bare = rawSid.startsWith('approval:') ? rawSid.slice('approval:'.length).trim() : rawSid;
        for (const row of rows) {
          const messageId = String(row.messageId);
          const rowPlan = String(row.planCode);
          if (messageId !== bare && messageId !== rawSid && rowPlan !== rawSid && rowPlan !== bare) continue;
          // Only the requester may take back their own card; people may
          // withdraw any pending approval.
          if (author.kind === 'agent' && String(row.authorId) !== author.id) fail('Only the requester may withdraw', 403);
          if (!matched.has(messageId)) {
            matched.set(messageId, { messageId, planCode: rowPlan, stepCode: String(row.stepCode), body: String(row.body) });
          }
        }
      }
    }
    // B. Automatic supersede: same author, same approval target.
    const targetDoc = normalizeApprovalDocUrl(targetBody);
    const targetTitle = normalizeApprovalTitle(targetBody);
    const targetCode = String(planCode ?? '').trim();
    if (targetDoc !== null || targetCode !== '' || (targetTitle !== null && targetTitle !== '')) {
      const rows = pendingInChannel('AND m.author_id=? AND m.author_kind=?', author.id, author.kind);
      for (const row of rows) {
        const messageId = String(row.messageId);
        if (matched.has(messageId)) continue;
        const rowBody = String(row.body);
        const rowDoc = normalizeApprovalDocUrl(rowBody);
        const rowTitle = normalizeApprovalTitle(rowBody);
        const docMatch = targetDoc !== null && rowDoc !== null && rowDoc === targetDoc;
        const codeMatch = targetCode !== '' && String(row.planCode) === targetCode;
        const titleMatch = targetTitle !== null && targetTitle !== '' && rowTitle === targetTitle;
        if (docMatch || codeMatch || titleMatch) {
          matched.set(messageId, { messageId, planCode: String(row.planCode), stepCode: String(row.stepCode), body: rowBody });
        }
      }
    }
    if (matched.size === 0) return [];
    const withdrawStmt = this.db.prepare("UPDATE approvals SET status='withdrawn',decided_by=?,decided_at=? WHERE message_id=? AND status='pending'");
    const decidedAt = this.now();
    const withdrawn: WithdrawnApproval[] = [];
    for (const row of matched.values()) {
      const changed = withdrawStmt.run(author.id, decidedAt, row.messageId);
      if (Number(changed.changes ?? 0) > 0) withdrawn.push(row);
    }
    return withdrawn;
  }
  /** allowEmptyBody: the caller has already checked the attachments this message carries. */
  createMessage(
    channelId: string,
    author: MessengerAuthor,
    body: string,
    replyTo?: string,
    allowEmptyBody = false,
    opts?: { threadRootId?: string; threadTitle?: string; txnId?: string; taskId?: string },
  ): MessengerMessage {
    return this.createMessageWithStatus(channelId, author, body, replyTo, allowEmptyBody, opts).message;
  }
  private isApprovalChannelId(channelId: string): boolean {
    const ch = this.db
      .prepare('SELECT id, name, team_slug FROM channels WHERE id=? AND deleted_at IS NULL')
      .get(channelId) as { id?: string; name?: string; team_slug?: string | null } | undefined;
    if (!ch) return false;
    const slug = typeof ch.team_slug === 'string' && ch.team_slug ? ch.team_slug : null;
    if (slug) return String(ch.name ?? '') === APPROVAL_CHANNEL;
    return String(ch.id ?? '') === APPROVAL_CHANNEL;
  }
  createChannelThread(
    channelId: string,
    author: MessengerAuthor,
    input: { title?: unknown; body?: unknown; owner_agent_id?: unknown },
    teamSlug?: string | null,
  ): { message: MessengerMessage; thread: ChannelThreadSummary } {
    const ch = this.db.prepare('SELECT id, kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as { id: string; kind: string } | undefined;
    if (!ch) fail('Channel not found', 404);
    if (!this.canAccess(channelId, author, teamSlug)) fail('Channel membership required', 403);
    if (ch.kind === 'dm') fail('Cannot create thread in DM channel', 400);
    if (typeof input?.title !== 'string') fail('Invalid thread title', 400);
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle || [...trimmedTitle].length > 120) fail('Invalid thread title', 400);
    if (input?.body !== undefined && typeof input.body !== 'string') fail('Invalid thread body', 400);
    const ownerAgentId = input?.owner_agent_id === undefined ? null : this.validateOwnerAgentId(input.owner_agent_id);
    const trimmedBody = typeof input?.body === 'string' ? input.body.trim() : '';
    const finalBody = trimmedBody || trimmedTitle;
    const { message } = this.createMessageWithStatus(channelId, author, finalBody, undefined, false, {
      threadTitle: trimmedTitle,
      threadOwnerAgentId: ownerAgentId,
    });
    const thread: ChannelThreadSummary = {
      id: message.id,
      channel_id: channelId,
      title: trimmedTitle,
      body: message.body,
      author_id: message.author_id,
      owner_agent_id: ownerAgentId,
      reply_count: 0,
      last_activity_at: message.created_at,
    };
    return { message, thread };
  }
  updateChannelThread(
    channelId: string,
    rootId: string,
    patch: { owner_agent_id?: unknown; title?: unknown },
    actor: MessengerAuthor,
    teamSlug?: string | null,
  ): ChannelThreadSummary {
    const ch = this.db.prepare('SELECT id, kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as { id: string; kind: string } | undefined;
    if (!ch) fail('Channel not found', 404);
    if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
    if (actor.kind !== 'human') fail('Human actor required', 403);
    if (ch.kind === 'dm') fail('Cannot update thread in DM channel', 400);
    if (patch?.owner_agent_id === undefined && patch?.title === undefined) {
      fail('No thread fields to update', 400);
    }
    const row = this.db.prepare(
      'SELECT id, channel_id, thread_title, thread_owner_agent_id, body, author_id, created_at FROM messages WHERE id=? AND channel_id=? AND thread_root_id IS NULL AND deleted_at IS NULL',
    ).get(rootId, channelId) as any;
    if (!row) fail('Thread not found', 404);
    const nextOwner = patch?.owner_agent_id !== undefined
      ? this.validateOwnerAgentId(patch.owner_agent_id)
      : (row.thread_owner_agent_id ? String(row.thread_owner_agent_id) : null);
    let nextTitle = row.thread_title ? String(row.thread_title) : null;
    if (patch?.title !== undefined) {
      if (typeof patch.title !== 'string') fail('Invalid thread title', 400);
      const trimmed = patch.title.trim();
      if (!trimmed || [...trimmed].length > 120) fail('Invalid thread title', 400);
      nextTitle = trimmed;
    }
    this.db.prepare('UPDATE messages SET thread_owner_agent_id=?, thread_title=? WHERE id=?').run(nextOwner, nextTitle, rootId);
    const updated = this.db.prepare(`
      SELECT
        m.id,
        m.channel_id,
        m.thread_title,
        m.thread_owner_agent_id,
        m.body,
        m.author_id,
        m.created_at,
        (SELECT count(*) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL) AS reply_count,
        COALESCE(
          (SELECT MAX(r.created_at) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL),
          m.created_at
        ) AS last_activity_at
      FROM messages m
      WHERE m.id = ?
    `).get(rootId) as any;
    return this.mapThreadRow(updated);
  }
  deleteChannelThread(actor: MessengerAuthor, channelId: string, rootId: string, teamSlug?: string | null): { id: string; channel_id: string } {
    const ch = this.db.prepare('SELECT id, kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as { id: string; kind: string } | undefined;
    if (!ch) fail('Channel not found', 404);
    if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
    if (actor.kind !== 'human') fail('Human actor required', 403);
    if (ch.kind === 'dm') fail('Cannot delete thread in DM channel', 400);
    const row = this.db.prepare(
      'SELECT id FROM messages WHERE id=? AND channel_id=? AND thread_root_id IS NULL AND deleted_at IS NULL',
    ).get(rootId, channelId) as { id: string } | undefined;
    if (!row) fail('Thread not found', 404);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ts = this.now();
      this.db.prepare('UPDATE messages SET deleted_at=?, deleted_by=? WHERE channel_id=? AND (id=? OR thread_root_id=?) AND deleted_at IS NULL').run(ts, actor.id, channelId, rootId, rootId);
      this.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE message_id IN (SELECT id FROM messages WHERE channel_id=? AND (id=? OR thread_root_id=?)) AND status IN ('pending','approved')").run(channelId, rootId, rootId);
      this.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE decision_message_id IN (SELECT id FROM messages WHERE channel_id=? AND (id=? OR thread_root_id=?)) AND status='approved'").run(channelId, rootId, rootId);
      this.db.prepare('DELETE FROM watch_state WHERE message_id IN (SELECT id FROM messages WHERE channel_id=? AND (id=? OR thread_root_id=?))').run(channelId, rootId, rootId);
      this.db.prepare('DELETE FROM message_mentions WHERE message_id IN (SELECT id FROM messages WHERE channel_id=? AND (id=? OR thread_root_id=?))').run(channelId, rootId, rootId);
      this.db.prepare('DELETE FROM channel_pins WHERE message_id IN (SELECT id FROM messages WHERE channel_id=? AND (id=? OR thread_root_id=?))').run(channelId, rootId, rootId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id: rootId, channel_id: channelId };
  }
  private mapThreadRow(r: any): ChannelThreadSummary {
    const rawTitle = r.thread_title ? String(r.thread_title).trim() : '';
    const fallbackTitle = String(r.body ?? '').split(/\r?\n/)[0].trim().slice(0, 80);
    return {
      id: String(r.id),
      channel_id: String(r.channel_id),
      title: rawTitle || fallbackTitle,
      body: String(r.body ?? ''),
      author_id: String(r.author_id),
      owner_agent_id: r.thread_owner_agent_id ? String(r.thread_owner_agent_id) : null,
      reply_count: Number(r.reply_count ?? 0),
      last_activity_at: Number(r.last_activity_at ?? r.created_at ?? 0),
      unread: Number(r.unread ?? 0),
    };
  }
  listChannelThreads(actor: MessengerAuthor, channelId: string, teamSlug?: string | null): ChannelThreadSummary[] {
    const ch = this.db.prepare('SELECT id FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId);
    if (!ch) fail('Channel not found', 404);
    if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
    const minTs = this.minCreatedAtOf(actor);
    const rows = this.db.prepare(`
      SELECT
        m.id,
        m.channel_id,
        m.thread_title,
        m.thread_owner_agent_id,
        m.body,
        m.author_id,
        m.created_at,
        (SELECT count(*) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL AND (? IS NULL OR r.created_at >= ?)) AS reply_count,
        COALESCE(
          (SELECT MAX(r.created_at) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL AND (? IS NULL OR r.created_at >= ?)),
          m.created_at
        ) AS last_activity_at,
        (SELECT count(*) FROM messages r
          WHERE r.thread_root_id = m.id
            AND r.deleted_at IS NULL
            AND (? IS NULL OR r.created_at >= ?)
            AND NOT (r.author_id = ? AND r.author_kind = ?)
            AND r.id > COALESCE(
              (SELECT last_message_id FROM thread_read_cursors WHERE thread_root_id = m.id AND reader_id = ? AND reader_kind = ?),
              (SELECT last_message_id FROM read_cursors WHERE channel_id = m.channel_id AND reader_id = ? AND reader_kind = ?),
              ''
            )
        ) AS unread
      FROM messages m
      WHERE m.channel_id = ?
        AND m.deleted_at IS NULL
        AND (? IS NULL OR m.created_at >= ?)
        AND m.thread_root_id IS NULL
        AND m.thread_title IS NOT NULL
        AND trim(m.thread_title) <> ''
      ORDER BY last_activity_at DESC, m.id DESC
    `).all(minTs, minTs, minTs, minTs, minTs, minTs, actor.id, actor.kind, actor.id, actor.kind, actor.id, actor.kind, channelId, minTs, minTs) as any[];
    return rows.map((r) => this.mapThreadRow(r));
  }
  listAccessibleThreads(actor: MessengerAuthor, teamSlug?: string | null): ChannelThreadSummary[] {
    const scopeSlug = teamSlug ?? null;
    const tenantCond = scopeSlug ? 'AND c.team_slug = ?' : 'AND c.team_slug IS NULL';
    const tenantParams = scopeSlug ? [scopeSlug] : [];
    const allowed = this.allowedChannelsOf(actor);
    const minTs = this.minCreatedAtOf(actor);
    if (allowed && allowed.size === 0) return [];
    const channelCond = allowed ? `AND m.channel_id IN (${[...allowed].map(() => '?').join(',')})` : '';
    const channelParams = allowed ? [...allowed] : [];
    const rows = this.db.prepare(`
      SELECT
        m.id,
        m.channel_id,
        m.thread_title,
        m.thread_owner_agent_id,
        m.body,
        m.author_id,
        m.created_at,
        (SELECT count(*) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL AND (? IS NULL OR r.created_at >= ?)) AS reply_count,
        COALESCE(
          (SELECT MAX(r.created_at) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL AND (? IS NULL OR r.created_at >= ?)),
          m.created_at
        ) AS last_activity_at,
        (SELECT count(*) FROM messages r
          WHERE r.thread_root_id = m.id
            AND r.deleted_at IS NULL
            AND (? IS NULL OR r.created_at >= ?)
            AND NOT (r.author_id = ? AND r.author_kind = ?)
            AND r.id > COALESCE(
              (SELECT last_message_id FROM thread_read_cursors WHERE thread_root_id = m.id AND reader_id = ? AND reader_kind = ?),
              (SELECT last_message_id FROM read_cursors WHERE channel_id = m.channel_id AND reader_id = ? AND reader_kind = ?),
              ''
            )
        ) AS unread
      FROM messages m
      JOIN channels c ON c.id = m.channel_id
      WHERE c.deleted_at IS NULL
        ${tenantCond}
        AND m.deleted_at IS NULL
        AND (? IS NULL OR m.created_at >= ?)
        AND m.thread_root_id IS NULL
        AND c.kind != 'dm'
        ${channelCond}
        AND (
          (c.kind = 'channel' AND c.visibility = 'public')
          OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.member_id = ? AND cm.member_kind = ?)
        )
        AND m.thread_title IS NOT NULL
        AND trim(m.thread_title) <> ''
      ORDER BY last_activity_at DESC, m.id DESC
    `).all(minTs, minTs, minTs, minTs, minTs, minTs, actor.id, actor.kind, actor.id, actor.kind, actor.id, actor.kind, ...tenantParams, minTs, minTs, ...channelParams, actor.id, actor.kind) as any[];
    return rows.map((r) => this.mapThreadRow(r));
  }
  editMessage(actor: MessengerAuthor, messageId: string, body: string, teamSlug?: string | null): MessengerMessage {
    if (typeof body !== 'string' || !body.trim() || [...body].length > 64000) fail('Invalid message body', 400);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT id,channel_id,author_id,author_kind,created_at,deleted_at FROM messages WHERE id=?').get(messageId) as any;
      if (!row) fail('Message not found', 404);
      const editMinTs = this.minCreatedAtOf(actor);
      if (editMinTs !== null && Number(row.created_at) < editMinTs) fail('Message not found', 404);
      const channelId = String(row.channel_id);
      if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
      if (String(row.author_id) !== actor.id || String(row.author_kind) !== actor.kind) {
        fail('Only the message author can edit this message', 403);
      }
      if (row.deleted_at !== null && row.deleted_at !== undefined) {
        fail('Cannot edit a deleted message', 409);
      }
      const ts = this.now();
      // P1-3: the same UPDATE always bumps edit_version, so A->B->A round
      // trips stay detectable against frozen reply_parent fingerprints.
      this.db.prepare('UPDATE messages SET body=?, edited_at=?, edit_version = COALESCE(edit_version, 0) + 1 WHERE id=?').run(body, ts, messageId);
      // P1-3: an edited approval form (pending AND approved) or an edited
      // decision reply moves the approval to invalidated_by_edit at once.
      this.db.prepare("UPDATE approvals SET status='invalidated_by_edit' WHERE message_id=? AND status IN ('pending','approved')").run(messageId);
      this.db.prepare("UPDATE approvals SET status='invalidated_by_edit' WHERE decision_message_id=? AND status='approved'").run(messageId);
      this.db.prepare('DELETE FROM message_mentions WHERE message_id=?').run(messageId);
      const mentions = extractMentions(body, this.effectiveRoles());
      if (mentions.length > 0) {
        const insertMention = this.db.prepare('INSERT OR IGNORE INTO message_mentions(message_id,channel_id,mentioned_id) VALUES (?,?,?)');
        for (const mentionedId of mentions) {
          insertMention.run(messageId, channelId, mentionedId);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.message(messageId, actor)!;
  }
  deleteMessage(actor: MessengerAuthor, messageId: string, teamSlug?: string | null): MessengerMessage {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT id,channel_id,author_id,author_kind,created_at,deleted_at FROM messages WHERE id=?').get(messageId) as any;
      if (!row) fail('Message not found', 404);
      const deleteMinTs = this.minCreatedAtOf(actor);
      if (deleteMinTs !== null && Number(row.created_at) < deleteMinTs) fail('Message not found', 404);
      const channelId = String(row.channel_id);
      if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
      const isAuthor = String(row.author_id) === actor.id && String(row.author_kind) === actor.kind;
      const isAdmin = this.isChannelAdmin(channelId, actor, teamSlug);
      if (!isAuthor && !isAdmin) {
        fail('Only the author or channel admin can delete this message', 403);
      }
      if (row.deleted_at === null || row.deleted_at === undefined) {
        const ts = this.now();
        this.db.prepare('UPDATE messages SET deleted_at=?, deleted_by=? WHERE id=?').run(ts, actor.id, messageId);
        // P1-3: a deleted approval form (pending AND approved) or a deleted
        // decision reply moves the approval to invalidated_by_delete at once.
        this.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE message_id=? AND status IN ('pending','approved')").run(messageId);
        this.db.prepare("UPDATE approvals SET status='invalidated_by_delete' WHERE decision_message_id=? AND status='approved'").run(messageId);
        this.db.prepare('DELETE FROM message_mentions WHERE message_id=?').run(messageId);
        this.db.prepare('DELETE FROM channel_pins WHERE message_id=?').run(messageId);
        this.db.prepare('DELETE FROM watch_state WHERE message_id=?').run(messageId);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.message(messageId, actor)!;
  }
  pinMessage(actor: MessengerAuthor, channelId: string, messageId: string, teamSlug?: string | null): PinnedMessageItem {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ch = this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
      if (!ch || !this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
      const row = this.db.prepare('SELECT id,channel_id,author_id,author_kind,body,created_at,deleted_at FROM messages WHERE id=?').get(messageId) as any;
      if (!row || String(row.channel_id) !== channelId) fail('Message not found', 404);
      const pinMinTs = this.minCreatedAtOf(actor);
      if (pinMinTs !== null && Number(row.created_at) < pinMinTs) fail('Message not found', 404);
      const isDm = String(ch.kind) === 'dm';
      const isAuthor = String(row.author_id) === actor.id && String(row.author_kind) === actor.kind;
      const isAdmin = this.isChannelAdmin(channelId, actor, teamSlug);
      if (!isDm && !isAuthor && !isAdmin) {
        fail('Only the message author or channel admin can pin this message', 403);
      }
      if (row.deleted_at !== null && row.deleted_at !== undefined) {
        fail('Cannot pin a deleted message', 409);
      }
      let existing = this.db.prepare('SELECT channel_id,message_id,pinned_by,pinned_at FROM channel_pins WHERE channel_id=? AND message_id=?').get(channelId, messageId) as any;
      if (!existing) {
        const pinnedAt = new Date(this.now()).toISOString();
        this.db.prepare('INSERT INTO channel_pins(channel_id,message_id,pinned_by,pinned_at) VALUES (?,?,?,?)').run(channelId, messageId, actor.id, pinnedAt);
        existing = { channel_id: channelId, message_id: messageId, pinned_by: actor.id, pinned_at: pinnedAt };
      }
      this.db.exec('COMMIT');
      return {
        message_id: String(existing.message_id),
        channel_id: String(existing.channel_id),
        pinned_by: String(existing.pinned_by),
        pinned_at: String(existing.pinned_at),
        author: String(row.author_id),
        body: String(row.body),
        created_at: Number(row.created_at),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  unpinMessage(actor: MessengerAuthor, channelId: string, messageId: string, teamSlug?: string | null): { unpinned: boolean; channel_id: string; message_id: string } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ch = this.db.prepare('SELECT id,kind FROM channels WHERE id=? AND deleted_at IS NULL').get(channelId) as any;
      if (!ch || !this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
      const row = this.db.prepare('SELECT id,channel_id,author_id,author_kind FROM messages WHERE id=?').get(messageId) as any;
      const isDm = String(ch.kind) === 'dm';
      const isAuthor = Boolean(row && String(row.channel_id) === channelId && String(row.author_id) === actor.id && String(row.author_kind) === actor.kind);
      const isAdmin = this.isChannelAdmin(channelId, actor, teamSlug);
      if (!isDm && !isAuthor && !isAdmin) {
        fail('Only the message author or channel admin can unpin this message', 403);
      }
      this.db.prepare('DELETE FROM channel_pins WHERE channel_id=? AND message_id=?').run(channelId, messageId);
      this.db.exec('COMMIT');
      return { unpinned: true, channel_id: channelId, message_id: messageId };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  listChannelPins(actor: MessengerAuthor, channelId: string, teamSlug?: string | null): PinnedMessageItem[] {
    if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel membership required', 403);
    const minTs = this.minCreatedAtOf(actor);
    const rows = this.db.prepare(`
      SELECT p.message_id, p.channel_id, p.pinned_by, p.pinned_at, m.author_id AS author, m.body, m.created_at
      FROM channel_pins p
      JOIN messages m ON m.id = p.message_id
      WHERE p.channel_id = ? AND m.deleted_at IS NULL AND (? IS NULL OR m.created_at >= ?)
      ORDER BY p.pinned_at DESC, p.rowid DESC
    `).all(channelId, minTs, minTs) as any[];
    return rows.map(r => ({
      message_id: String(r.message_id),
      channel_id: String(r.channel_id),
      pinned_by: String(r.pinned_by),
      pinned_at: String(r.pinned_at),
      author: String(r.author),
      body: String(r.body),
      created_at: Number(r.created_at),
    }));
  }
  react(messageId: string, author: MessengerAuthor, emoji: string, remove = false) {
    if (typeof emoji !== 'string' || !emoji.trim() || Buffer.byteLength(emoji) > 32) fail('Invalid emoji');
    if (!this.message(messageId,author)) fail('Message not found',404);
    this.db.prepare(remove ? 'DELETE FROM reactions WHERE message_id=? AND author_id=? AND author_kind=? AND emoji=?' : 'INSERT OR IGNORE INTO reactions(message_id,author_id,author_kind,emoji) VALUES (?,?,?,?)').run(messageId,author.id,author.kind,emoji);
    return this.message(messageId,author)!;
  }
  markRead(channelId: string, reader: MessengerAuthor, lastId: string) {
    if (this.message(lastId,reader)?.channel_id !== channelId) fail('Invalid read cursor');
    this.db.prepare(`INSERT INTO read_cursors(channel_id,reader_id,reader_kind,last_message_id,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(channel_id,reader_id,reader_kind) DO UPDATE SET last_message_id=MAX(read_cursors.last_message_id,excluded.last_message_id),updated_at=excluded.updated_at`).run(channelId,reader.id,reader.kind,lastId,this.now());
  }
  markThreadRead(channelId: string, rootId: string, reader: MessengerAuthor, lastMessageId: string, teamSlug?: string | null) {
    if (!this.canAccess(channelId, reader, teamSlug)) fail('Channel membership required', 403);
    if (typeof lastMessageId !== 'string' || !lastMessageId.trim()) fail('Invalid read cursor');
    this.db.prepare(
      `INSERT INTO thread_read_cursors(thread_root_id,reader_id,reader_kind,last_message_id,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(thread_root_id,reader_id,reader_kind) DO UPDATE SET last_message_id=MAX(thread_read_cursors.last_message_id,excluded.last_message_id),updated_at=excluded.updated_at`
    ).run(rootId, reader.id, reader.kind, lastMessageId, this.now());
  }
  decideApproval(id: string, author: MessengerAuthor, decision: 'approve' | 'reject') {
    if (author.kind !== 'human') fail('Human identity required',403);
    if (decision !== 'approve' && decision !== 'reject') fail('Invalid decision');
    const message = this.message(id,author);
    if (!message?.approval || !this.isApprovalChannelId(message.channel_id) || !isApprovalForm(message.body)) fail('Approval form required');
    // P1-3: invalidated approvals stay terminal across all 3 paths. The audit
    // mirror is never written for them (decisions-service checks first too).
    if (message.approval.status === 'invalidated_by_edit' || message.approval.status === 'invalidated_by_delete') fail('APPROVAL_INVALIDATED',409);
    if (message.approval.status !== 'pending') fail('Approval already decided',409);
    // A form that was edited or deleted after the approval row was read (or via
    // a path that skipped invalidation) cannot be decided by button: fail
    // closed instead of recording an approval on a changed form.
    if ((message.edited_at !== null && message.edited_at !== undefined) || Number(message.edit_version ?? 0) > 0) fail('APPROVAL_INVALIDATED',409);
    if (message.deleted_at !== null && message.deleted_at !== undefined) fail('APPROVAL_INVALIDATED',409);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare("UPDATE approvals SET status=?,decided_by=?,decided_at=?,approved_body_sha256=?,decision_method='button',decision_message_id=NULL WHERE message_id=? AND status='pending'").run(decision === 'approve' ? 'approved' : 'rejected',author.id,this.now(),sha256HexBody(String(message.body ?? '')),id);
      if (!changed.changes) fail('Approval already decided',409);
      this.db.exec('COMMIT');
      return {message: this.message(id,author)!};
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /**
   * UX bundle: take back a still-pending approval without deciding it.
   * Only a person, or the agent that posted the request itself, may withdraw;
   * other agents get 403. Decided/invalidated forms are terminal (409).
   * `decideApproval`'s human-only approve/reject invariant is untouched.
   */
  withdrawApproval(id: string, actor: MessengerAuthor) {
    const message = this.message(id,actor);
    if (!message?.approval || !this.isApprovalChannelId(message.channel_id) || !isApprovalForm(message.body)) fail('Approval form required');
    if (actor.kind !== 'human' && !(actor.kind === 'agent' && actor.id === message.author_id)) fail('Only the requester may withdraw',403);
    if (message.approval.status === 'invalidated_by_edit' || message.approval.status === 'invalidated_by_delete') fail('APPROVAL_INVALIDATED',409);
    if (message.approval.status !== 'pending') fail('Approval already decided',409);
    if ((message.edited_at !== null && message.edited_at !== undefined) || Number(message.edit_version ?? 0) > 0) fail('APPROVAL_INVALIDATED',409);
    if (message.deleted_at !== null && message.deleted_at !== undefined) fail('APPROVAL_INVALIDATED',409);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare("UPDATE approvals SET status='withdrawn',decided_by=?,decided_at=? WHERE message_id=? AND status='pending'").run(actor.id,this.now(),id);
      if (!changed.changes) fail('Approval already decided',409);
      this.db.exec('COMMIT');
      return {message: this.message(id,actor)!};
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  addEvent(type: string, data: unknown) {
    let enriched: unknown = data;
    if (data && typeof data === 'object' && !Array.isArray(data) && !('team_slug' in (data as Record<string, unknown>))) {
      const rec = data as Record<string, unknown>;
      const chId =
        typeof rec.channel_id === 'string'
          ? rec.channel_id
          : typeof (rec.thread as any)?.channel_id === 'string'
            ? String((rec.thread as any).channel_id)
            : typeof (rec.message as any)?.channel_id === 'string'
              ? String((rec.message as any).channel_id)
              : null;
      if (chId) {
        const chTeamSlug = this.getChannelTeamSlug(chId);
        enriched = { ...rec, team_slug: chTeamSlug };
      }
    }
    const result = this.db.prepare('INSERT INTO messenger_events(type,data,created_at) VALUES (?,?,?)').run(type, JSON.stringify(enriched), this.now());
    return { id: Number(result.lastInsertRowid), type, data: enriched };
  }
  lastEventId(): number {
    return Number(this.db.prepare('SELECT COALESCE(max(id),0) AS id FROM messenger_events').get()?.id ?? 0);
  }
  eventsAfter(id: number) {
    return this.db.prepare('SELECT id,type,data FROM messenger_events WHERE id>? ORDER BY id').all(id).map(row => ({id:Number(row.id),type:String(row.type),data:JSON.parse(String(row.data)) as unknown}));
  }
  upsertPushSubscription(
    actor: string,
    input: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } | null; deviceLabel?: unknown },
  ): { subscription: PushSubscriptionPublic; created: boolean } {
    if (typeof input?.endpoint !== 'string') fail('Invalid push endpoint', 400);
    const endpoint = input.endpoint.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpoint);
    } catch {
      fail('Invalid push endpoint URL', 400);
    }
    if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname) {
      fail('Push endpoint must use https://', 400);
    }
    const p256dh = typeof input?.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : '';
    const auth = typeof input?.keys?.auth === 'string' ? input.keys.auth.trim() : '';
    if (!p256dh || !auth) {
      fail('Push subscription keys (p256dh, auth) are required', 400);
    }
    const rawLabel = typeof input?.deviceLabel === 'string' ? input.deviceLabel.trim() : '';
    const deviceLabel = rawLabel ? rawLabel.slice(0, 128) : null;

    const existing = this.db
      .prepare('SELECT id, created_at FROM push_subscriptions WHERE actor=? AND endpoint=?')
      .get(actor, endpoint) as { id: string; created_at: string } | undefined;

    if (existing) {
      this.db
        .prepare('UPDATE push_subscriptions SET p256dh=?, auth=?, device_label=? WHERE id=?')
        .run(p256dh, auth, deviceLabel, existing.id);
      return {
        created: false,
        subscription: {
          id: existing.id,
          actor,
          endpoint,
          device_label: deviceLabel,
          created_at: existing.created_at,
        },
      };
    }

    const id = ulid(this.now());
    const createdAt = new Date(this.now()).toISOString();
    this.db
      .prepare(
        'INSERT INTO push_subscriptions(id, actor, endpoint, p256dh, auth, device_label, created_at) VALUES (?,?,?,?,?,?,?)',
      )
      .run(id, actor, endpoint, p256dh, auth, deviceLabel, createdAt);
    return {
      created: true,
      subscription: {
        id,
        actor,
        endpoint,
        device_label: deviceLabel,
        created_at: createdAt,
      },
    };
  }
  listPushSubscriptions(actor: string): PushSubscriptionPublic[] {
    const rows = this.db
      .prepare(
        'SELECT id, actor, endpoint, device_label, created_at FROM push_subscriptions WHERE actor=? ORDER BY created_at DESC, id DESC',
      )
      .all(actor) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actor: String(r.actor),
      endpoint: String(r.endpoint),
      device_label: r.device_label === null || r.device_label === undefined ? null : String(r.device_label),
      created_at: String(r.created_at),
    }));
  }
  listRawPushSubscriptionsForActors(actors: string[]): PushSubscriptionRaw[] {
    const unique = Array.from(new Set(actors.map((a) => a.trim()).filter(Boolean)));
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, actor, endpoint, p256dh, auth, device_label, created_at FROM push_subscriptions WHERE actor IN (${placeholders}) ORDER BY created_at DESC, id DESC`,
      )
      .all(...unique) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actor: String(r.actor),
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
      deviceLabel: r.device_label === null || r.device_label === undefined ? null : String(r.device_label),
      created_at: String(r.created_at),
    }));
  }
  listAllRawPushSubscriptions(excludeActor?: string): PushSubscriptionRaw[] {
    const excluded = typeof excludeActor === 'string' ? excludeActor.trim().toLowerCase() : '';
    const rows = (
      excluded
        ? this.db
            .prepare(
              'SELECT id, actor, endpoint, p256dh, auth, device_label, created_at FROM push_subscriptions WHERE LOWER(actor)!=? ORDER BY created_at DESC, id DESC',
            )
            .all(excluded)
        : this.db
            .prepare(
              'SELECT id, actor, endpoint, p256dh, auth, device_label, created_at FROM push_subscriptions ORDER BY created_at DESC, id DESC',
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actor: String(r.actor),
      endpoint: String(r.endpoint),
      p256dh: String(r.p256dh),
      auth: String(r.auth),
      deviceLabel: r.device_label === null || r.device_label === undefined ? null : String(r.device_label),
      created_at: String(r.created_at),
    }));
  }
  deletePushSubscription(actor: string, endpoint: string): { deleted: boolean } {
    if (typeof endpoint !== 'string' || !endpoint.trim()) fail('Invalid push endpoint', 400);
    const res = this.db
      .prepare('DELETE FROM push_subscriptions WHERE actor=? AND endpoint=?')
      .run(actor, endpoint.trim());
    return { deleted: Number(res.changes) > 0 };
  }
  deletePushSubscriptionByEndpoint(endpoint: string): { deleted: boolean } {
    if (typeof endpoint !== 'string' || !endpoint.trim()) return { deleted: false };
    const res = this.db
      .prepare('DELETE FROM push_subscriptions WHERE endpoint=?')
      .run(endpoint.trim());
    return { deleted: Number(res.changes) > 0 };
  }
  private mapAvatarRow(r: Record<string, unknown>): MessengerAvatar {
    return {
      actor_id: String(r.actor_id),
      actor_kind: String(r.actor_kind) === 'agent' ? 'agent' : 'human',
      image_path: r.image_path === null || r.image_path === undefined ? null : String(r.image_path),
      mime: r.mime === null || r.mime === undefined ? null : String(r.mime),
      emoji: r.emoji === null || r.emoji === undefined ? null : String(r.emoji),
      updated_at: Number(r.updated_at),
    };
  }
  listAvatars(): MessengerAvatar[] {
    const rows = this.db
      .prepare('SELECT actor_id, actor_kind, image_path, mime, emoji, updated_at FROM messenger_avatars ORDER BY actor_kind, actor_id')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAvatarRow(r));
  }
  getAvatar(actorId: string, actorKind: 'human' | 'agent'): MessengerAvatar | null {
    const row = this.db
      .prepare('SELECT actor_id, actor_kind, image_path, mime, emoji, updated_at FROM messenger_avatars WHERE actor_id=? AND actor_kind=?')
      .get(actorId, actorKind) as Record<string, unknown> | undefined;
    return row ? this.mapAvatarRow(row) : null;
  }
  setAvatarImage(actorId: string, actorKind: 'human' | 'agent', imagePath: string, mime: string): { avatar: MessengerAvatar; previousImagePath: string | null } {
    const prev = this.getAvatar(actorId, actorKind);
    const updatedAt = this.now();
    this.db
      .prepare(
        `INSERT INTO messenger_avatars(actor_id, actor_kind, image_path, mime, emoji, updated_at)
         VALUES(?, ?, ?, ?, NULL, ?)
         ON CONFLICT(actor_id, actor_kind) DO UPDATE SET image_path=excluded.image_path, mime=excluded.mime, emoji=NULL, updated_at=excluded.updated_at`,
      )
      .run(actorId, actorKind, imagePath, mime, updatedAt);
    return {
      avatar: { actor_id: actorId, actor_kind: actorKind, image_path: imagePath, mime, emoji: null, updated_at: updatedAt },
      previousImagePath: prev?.image_path ?? null,
    };
  }
  setAvatarEmoji(actorId: string, actorKind: 'human' | 'agent', emoji: string | null): { avatar: MessengerAvatar | null; previousImagePath: string | null; updated_at: number } {
    const prev = this.getAvatar(actorId, actorKind);
    const updatedAt = this.now();
    if (emoji === null) {
      this.db.prepare('DELETE FROM messenger_avatars WHERE actor_id=? AND actor_kind=?').run(actorId, actorKind);
      return { avatar: null, previousImagePath: prev?.image_path ?? null, updated_at: updatedAt };
    }
    if (typeof emoji !== 'string') fail('Invalid emoji', 400);
    const trimmed = emoji.trim();
    if (!trimmed || trimmed.length > 16 || /[\x00-\x1f\x7f]/.test(trimmed)) fail('Invalid emoji', 400);
    this.db
      .prepare(
        `INSERT INTO messenger_avatars(actor_id, actor_kind, image_path, mime, emoji, updated_at)
         VALUES(?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(actor_id, actor_kind) DO UPDATE SET image_path=NULL, mime=NULL, emoji=excluded.emoji, updated_at=excluded.updated_at`,
      )
      .run(actorId, actorKind, trimmed, updatedAt);
    return {
      avatar: { actor_id: actorId, actor_kind: actorKind, image_path: null, mime: null, emoji: trimmed, updated_at: updatedAt },
      previousImagePath: prev?.image_path ?? null,
      updated_at: updatedAt,
    };
  }
  deleteAvatar(actorId: string, actorKind: 'human' | 'agent'): { previousImagePath: string | null; updated_at: number } {
    const prev = this.getAvatar(actorId, actorKind);
    const updatedAt = this.now();
    this.db.prepare('DELETE FROM messenger_avatars WHERE actor_id=? AND actor_kind=?').run(actorId, actorKind);
    return { previousImagePath: prev?.image_path ?? null, updated_at: updatedAt };
  }
  private validateGroupHandle(raw: unknown): string {
    if (typeof raw !== 'string') fail('Invalid group handle', 400);
    const handle = raw.trim().normalize('NFC');
    if (!handle || !GROUP_HANDLE_RE.test(handle)) fail('Invalid group handle', 400);
    if (RESERVED_GROUP_HANDLES.has(handle.toLowerCase())) fail('Reserved group handle', 400);
    return handle;
  }
  private validateGroupName(raw: unknown): string {
    if (typeof raw !== 'string') fail('Invalid group name', 400);
    const name = raw.trim();
    if (!name || name.length > 48 || /[\x00-\x1f\x7f]/.test(name)) fail('Invalid group name', 400);
    return name;
  }
  private validateGroupMemberInput(raw: unknown): MessengerGroupMember {
    if (!raw || typeof raw !== 'object') fail('Invalid group member', 400);
    const obj = raw as Record<string, unknown>;
    const memberId = typeof obj.member_id === 'string' ? obj.member_id.trim() : '';
    const memberKind = obj.member_kind === 'human' || obj.member_kind === 'agent' ? obj.member_kind : null;
    if (!memberId || memberId.length > 64 || /[\s\x00-\x1f\x7f]/.test(memberId) || !memberKind) {
      fail('Invalid group member', 400);
    }
    return { member_id: memberId, member_kind: memberKind };
  }
  private validateGroupHasDocsBox(raw: unknown): boolean {
    if (typeof raw !== 'boolean') fail('Invalid group has_docs_box', 400);
    return raw;
  }
  private validateGroupVisibility(raw: unknown): GroupVisibility {
    if (raw !== 'open' && raw !== 'restricted') fail('Invalid group visibility', 400);
    return raw;
  }
  private validateGroupMasterAgentId(raw: unknown): string | null {
    if (raw === null) return null;
    if (typeof raw !== 'string') fail('Invalid master_agent_id', 400);
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  private configuredAdminAccounts(): Set<string> | null {
    const raw = process.env.NAIA_ADMIN_ACCOUNTS;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const set = new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    return set.size > 0 ? set : null;
  }
  isTeamAdmin(accountId: string, teamSlug?: string | null): boolean {
    const clean = typeof accountId === 'string' ? accountId.trim() : '';
    if (!clean) return false;
    if (teamSlug) {
      try {
        const hasTenants = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_tenants'").get();
        if (hasTenants) {
          const ownerRow = this.db
            .prepare('SELECT 1 AS ok FROM team_tenants WHERE slug=? AND lower(owner_id)=lower(?) LIMIT 1')
            .get(teamSlug, clean);
          if (ownerRow) return true;
        }
        const tbl = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_members'").get();
        if (!tbl) return false;
        const row = this.db
          .prepare("SELECT 1 AS ok FROM team_members WHERE team_slug=? AND lower(user_id)=lower(?) AND role IN ('owner','admin') AND status='active' LIMIT 1")
          .get(teamSlug, clean);
        return Boolean(row);
      } catch {
        return false;
      }
    }
    const envAdmins = this.configuredAdminAccounts();
    if (envAdmins?.has(clean.toLowerCase())) return true;
    try {
      const tbl = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_members'").get();
      if (!tbl) return false;
      const hasTenants = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_tenants'").get();
      if (hasTenants) {
        const primary = this.db
          .prepare('SELECT slug FROM team_tenants ORDER BY created_at ASC, slug ASC LIMIT 1')
          .get() as { slug?: unknown } | undefined;
        if (typeof primary?.slug === 'string' && primary.slug) {
          const row = this.db
            .prepare("SELECT 1 AS ok FROM team_members WHERE team_slug=? AND lower(user_id)=lower(?) AND role IN ('owner','admin') AND status='active' LIMIT 1")
            .get(primary.slug, clean);
          return Boolean(row);
        }
      }
      const row = this.db
        .prepare("SELECT 1 AS ok FROM team_members WHERE lower(user_id)=lower(?) AND role IN ('owner','admin') AND status='active' LIMIT 1")
        .get(clean);
      return Boolean(row);
    } catch {
      return false;
    }
  }
  hasConfiguredTeamAdmins(): boolean {
    try {
      const tbl = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_members'").get();
      if (!tbl) return false;
      const hasTenants = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_tenants'").get();
      if (hasTenants) {
        const primary = this.db
          .prepare('SELECT slug FROM team_tenants ORDER BY created_at ASC, slug ASC LIMIT 1')
          .get() as { slug?: unknown } | undefined;
        if (typeof primary?.slug === 'string' && primary.slug) {
          const row = this.db
            .prepare("SELECT 1 AS ok FROM team_members WHERE team_slug=? AND role IN ('owner','admin') AND status='active' LIMIT 1")
            .get(primary.slug);
          return Boolean(row);
        }
      }
      const row = this.db
        .prepare("SELECT 1 AS ok FROM team_members WHERE role IN ('owner','admin') AND status='active' LIMIT 1")
        .get();
      return Boolean(row);
    } catch {
      return false;
    }
  }
  private getGroupAuthMeta(groupId: string, teamSlug?: string | null): { created_by: string; visibility: string; has_docs_box: boolean } | null {
    const row = (teamSlug
      ? this.db.prepare('SELECT created_by, visibility, has_docs_box FROM messenger_groups WHERE id=? AND team_slug=?').get(groupId, teamSlug)
      : this.db.prepare('SELECT created_by, visibility, has_docs_box FROM messenger_groups WHERE id=? AND team_slug IS NULL').get(groupId)) as
      | { created_by?: unknown; visibility?: unknown; has_docs_box?: unknown }
      | undefined;
    if (!row || typeof row.created_by !== 'string') return null;
    return {
      created_by: row.created_by,
      visibility: row.visibility === 'restricted' ? 'restricted' : 'open',
      has_docs_box: Number(row.has_docs_box ?? 0) !== 0,
    };
  }
  private assertCanMutateGroup(groupId: string, actor: MessengerAuthor, teamSlug?: string | null): void {
    if (actor.kind !== 'human') fail('Human identity required', 403);
    const meta = this.getGroupAuthMeta(groupId, teamSlug);
    if (meta === null) fail('Group not found', 404);
    if (this.isTeamAdmin(actor.id, teamSlug)) return;
    if (meta.visibility === 'restricted' || meta.has_docs_box) {
      fail('Team admin required to modify restricted or docs-box group', 403);
    }
    if (meta.created_by.toLowerCase() === actor.id.toLowerCase()) return;
    fail('Group admin or creator required', 403);
  }
  canViewGroup(groupId: string, viewer: MessengerAuthor, teamSlug?: string | null): boolean {
    const group = this.getGroup(groupId, teamSlug);
    if (!group) return false;
    if (group.visibility !== 'restricted') return true;
    if (viewer.kind === 'human' && this.isTeamAdmin(viewer.id, teamSlug)) return true;
    return group.members.some(
      (m) => m.member_kind === viewer.kind && m.member_id.toLowerCase() === viewer.id.toLowerCase(),
    );
  }
  listGroups(viewer?: MessengerAuthor, teamSlug?: string | null): MessengerGroup[] {
    const groups = (teamSlug
      ? this.db
          .prepare('SELECT id, handle, name, created_by, has_docs_box, visibility, master_agent_id, created_at FROM messenger_groups WHERE team_slug = ? ORDER BY created_at ASC, id ASC')
          .all(teamSlug)
      : this.db
          .prepare('SELECT id, handle, name, created_by, has_docs_box, visibility, master_agent_id, created_at FROM messenger_groups WHERE team_slug IS NULL ORDER BY created_at ASC, id ASC')
          .all()) as Array<Record<string, unknown>>;
    const members = this.db
      .prepare('SELECT group_id, member_id, member_kind FROM messenger_group_members ORDER BY member_kind ASC, member_id ASC')
      .all() as Array<Record<string, unknown>>;
    const byGroup = new Map<string, MessengerGroupMember[]>();
    for (const row of members) {
      const gid = String(row.group_id);
      const list = byGroup.get(gid) ?? [];
      list.push({ member_id: String(row.member_id), member_kind: String(row.member_kind) === 'agent' ? 'agent' : 'human' });
      byGroup.set(gid, list);
    }
    const viewerIsAdmin = viewer && viewer.kind === 'human' ? this.isTeamAdmin(viewer.id, teamSlug) : false;
    const out: MessengerGroup[] = [];
    for (const g of groups) {
      const gid = String(g.id);
      const visibility: GroupVisibility = g.visibility === 'restricted' ? 'restricted' : 'open';
      const groupMembers = byGroup.get(gid) ?? [];
      if (viewer && visibility === 'restricted') {
        const isMember = groupMembers.some(
          (m) => m.member_kind === viewer.kind && m.member_id.toLowerCase() === viewer.id.toLowerCase(),
        );
        if (!viewerIsAdmin && !isMember) continue;
      }
      out.push({
        id: gid,
        handle: String(g.handle),
        name: String(g.name),
        has_docs_box: Number(g.has_docs_box ?? 0) !== 0,
        visibility,
        master_agent_id: typeof g.master_agent_id === 'string' && g.master_agent_id.trim() ? g.master_agent_id.trim() : null,
        members: groupMembers,
        created_at: Number(g.created_at),
      });
    }
    return out;
  }
  getGroup(groupId: string, teamSlug?: string | null): MessengerGroup | null {
    const row = (teamSlug
      ? this.db.prepare('SELECT id, handle, name, has_docs_box, visibility, master_agent_id, created_at FROM messenger_groups WHERE id=? AND team_slug=?').get(groupId, teamSlug)
      : this.db.prepare('SELECT id, handle, name, has_docs_box, visibility, master_agent_id, created_at FROM messenger_groups WHERE id=? AND team_slug IS NULL').get(groupId)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const members = (
      this.db
        .prepare('SELECT member_id, member_kind FROM messenger_group_members WHERE group_id=? ORDER BY member_kind ASC, member_id ASC')
        .all(groupId) as Array<Record<string, unknown>>
    ).map((m) => ({
      member_id: String(m.member_id),
      member_kind: (String(m.member_kind) === 'agent' ? 'agent' : 'human') as 'human' | 'agent',
    }));
    return {
      id: String(row.id),
      handle: String(row.handle),
      name: String(row.name),
      has_docs_box: Number(row.has_docs_box ?? 0) !== 0,
      visibility: row.visibility === 'restricted' ? 'restricted' : 'open',
      master_agent_id: typeof row.master_agent_id === 'string' && row.master_agent_id.trim() ? row.master_agent_id.trim() : null,
      members,
      created_at: Number(row.created_at),
    };
  }
  createGroup(
    input: {
      handle: string;
      name: string;
      members?: Array<{ member_id: string; member_kind: string }>;
      has_docs_box?: boolean;
      visibility?: string;
      master_agent_id?: string | null;
    },
    actor: MessengerAuthor,
    opts?: { protectedHandles?: ReadonlySet<string>; teamSlug?: string | null },
  ): MessengerGroup {
    if (actor.kind !== 'human') fail('Human identity required', 403);
    const scopeSlug = opts?.teamSlug ?? null;
    const handle = this.validateGroupHandle(input.handle);
    const name = this.validateGroupName(input.name);
    const hasDocsBox = input.has_docs_box !== undefined ? this.validateGroupHasDocsBox(input.has_docs_box) : false;
    const visibility = input.visibility !== undefined ? this.validateGroupVisibility(input.visibility) : 'open';
    const masterAgentId =
      input.master_agent_id !== undefined ? this.validateGroupMasterAgentId(input.master_agent_id) : null;
    const lowerHandle = handle.toLowerCase();
    const isPrivileged =
      visibility === 'restricted' ||
      hasDocsBox ||
      lowerHandle === 'base' ||
      Boolean(opts?.protectedHandles?.has(lowerHandle));
    if (isPrivileged && !this.isTeamAdmin(actor.id, scopeSlug)) {
      fail('Team admin required for restricted or docs-box group creation', 403);
    }
    const members: MessengerGroupMember[] = [];
    if (input.members !== undefined) {
      if (!Array.isArray(input.members)) fail('Invalid group members', 400);
      for (const m of input.members) members.push(this.validateGroupMemberInput(m));
    }
    const id = ulid(this.now());
    const createdAt = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRows = (scopeSlug
        ? this.db.prepare('SELECT id, handle FROM messenger_groups WHERE team_slug = ?').all(scopeSlug)
        : this.db.prepare('SELECT id, handle FROM messenger_groups WHERE team_slug IS NULL').all()) as Array<{ id?: unknown; handle?: unknown }>;
      if (existingRows.some((r) => typeof r.handle === 'string' && r.handle.normalize('NFC').toLowerCase() === lowerHandle)) {
        fail('Group handle already exists', 409);
      }
      this.db
        .prepare(
          'INSERT INTO messenger_groups(id, handle, name, created_by, created_at, has_docs_box, visibility, master_agent_id, team_slug) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(id, handle, name, actor.id, createdAt, hasDocsBox ? 1 : 0, visibility, masterAgentId, scopeSlug);
      const insertMember = this.db.prepare(
        'INSERT OR IGNORE INTO messenger_group_members(group_id, member_id, member_kind) VALUES (?,?,?)',
      );
      for (const m of members) insertMember.run(id, m.member_id, m.member_kind);
      this.db.exec('COMMIT');
    } catch (error: any) {
      this.db.exec('ROLLBACK');
      if (String(error?.message ?? '').includes('UNIQUE')) fail('Group handle already exists', 409);
      throw error;
    }
    return this.getGroup(id, scopeSlug)!;
  }
  updateGroup(
    groupId: string,
    patch: {
      handle?: string;
      name?: string;
      has_docs_box?: boolean;
      visibility?: string;
      master_agent_id?: string | null;
    },
    actor: MessengerAuthor,
    opts?: { protectedHandles?: ReadonlySet<string>; teamSlug?: string | null },
  ): MessengerGroup {
    const scopeSlug = opts?.teamSlug ?? null;
    this.assertCanMutateGroup(groupId, actor, scopeSlug);
    const current = this.getGroup(groupId, scopeSlug);
    if (!current) fail('Group not found', 404);
    const nextHandle = patch.handle !== undefined ? this.validateGroupHandle(patch.handle) : current.handle;
    const nextName = patch.name !== undefined ? this.validateGroupName(patch.name) : current.name;
    const nextHasDocsBox =
      patch.has_docs_box !== undefined ? this.validateGroupHasDocsBox(patch.has_docs_box) : current.has_docs_box;
    const nextVisibility =
      patch.visibility !== undefined ? this.validateGroupVisibility(patch.visibility) : current.visibility;
    const nextMasterAgentId =
      patch.master_agent_id !== undefined ? this.validateGroupMasterAgentId(patch.master_agent_id) : current.master_agent_id;
    const nextLower = nextHandle.toLowerCase();
    const handleChangedToProtected =
      nextLower !== current.handle.toLowerCase() &&
      (nextLower === 'base' || Boolean(opts?.protectedHandles?.has(nextLower)));
    const enablingDocsBox = !current.has_docs_box && nextHasDocsBox;
    const changingVisibility = nextVisibility !== current.visibility;
    if ((handleChangedToProtected || enablingDocsBox || changingVisibility) && !this.isTeamAdmin(actor.id, scopeSlug)) {
      fail('Team admin required for restricted or docs-box group update', 403);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (nextHandle.toLowerCase() !== current.handle.normalize('NFC').toLowerCase()) {
        const existingRows = (scopeSlug
          ? this.db.prepare('SELECT id, handle FROM messenger_groups WHERE id!=? AND team_slug=?').all(groupId, scopeSlug)
          : this.db.prepare('SELECT id, handle FROM messenger_groups WHERE id!=? AND team_slug IS NULL').all(groupId)) as Array<{ id?: unknown; handle?: unknown }>;
        if (existingRows.some((r) => typeof r.handle === 'string' && r.handle.normalize('NFC').toLowerCase() === nextLower)) {
          fail('Group handle already exists', 409);
        }
      }
      this.db
        .prepare('UPDATE messenger_groups SET handle=?, name=?, has_docs_box=?, visibility=?, master_agent_id=? WHERE id=?')
        .run(nextHandle, nextName, nextHasDocsBox ? 1 : 0, nextVisibility, nextMasterAgentId, groupId);
      this.db.exec('COMMIT');
    } catch (error: any) {
      this.db.exec('ROLLBACK');
      if (String(error?.message ?? '').includes('UNIQUE')) fail('Group handle already exists', 409);
      throw error;
    }
    return this.getGroup(groupId, scopeSlug)!;
  }
  deleteGroup(groupId: string, actor: MessengerAuthor, teamSlug?: string | null): { id: string; deleted: true } {
    const scopeSlug = teamSlug ?? null;
    this.assertCanMutateGroup(groupId, actor, scopeSlug);
    const current = this.getGroup(groupId, scopeSlug);
    if (!current) fail('Group not found', 404);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM messenger_group_members WHERE group_id=?').run(groupId);
      this.db.prepare('DELETE FROM messenger_groups WHERE id=?').run(groupId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { id: groupId, deleted: true };
  }
  addGroupMember(
    groupId: string,
    input: { member_id: string; member_kind: string },
    actor: MessengerAuthor,
    teamSlug?: string | null,
  ): MessengerGroupMember {
    this.assertCanMutateGroup(groupId, actor, teamSlug);
    const member = this.validateGroupMemberInput(input);
    this.db
      .prepare('INSERT OR IGNORE INTO messenger_group_members(group_id, member_id, member_kind) VALUES (?,?,?)')
      .run(groupId, member.member_id, member.member_kind);
    return member;
  }
  removeGroupMember(
    groupId: string,
    memberId: string,
    actor: MessengerAuthor,
    memberKind?: string,
    teamSlug?: string | null,
  ): { group_id: string; member_id: string; deleted: boolean } {
    this.assertCanMutateGroup(groupId, actor, teamSlug);
    const trimmed = typeof memberId === 'string' ? memberId.trim() : '';
    if (!trimmed) fail('Invalid member id', 400);
    const res =
      memberKind === 'human' || memberKind === 'agent'
        ? this.db
            .prepare('DELETE FROM messenger_group_members WHERE group_id=? AND LOWER(member_id)=LOWER(?) AND member_kind=?')
            .run(groupId, trimmed, memberKind)
        : this.db.prepare('DELETE FROM messenger_group_members WHERE group_id=? AND LOWER(member_id)=LOWER(?)').run(groupId, trimmed);
    return { group_id: groupId, member_id: trimmed, deleted: Number(res.changes ?? 0) > 0 };
  }
  threadMessages(
    channelId: string,
    rootId: string,
    actor: MessengerAuthor,
    limit = 200,
    teamSlug?: string | null,
    cursors?: { before?: string; since?: string },
  ): { root: MessengerMessage; messages: MessengerMessage[] } {
    if (!this.canAccess(channelId, actor, teamSlug)) fail('Channel access denied', 403);
    const rootRow = this.db
      .prepare('SELECT id FROM messages WHERE id=? AND channel_id=? AND deleted_at IS NULL')
      .get(rootId, channelId);
    if (!rootRow) fail('Thread not found', 404);
    const root = this.message(rootId, actor);
    if (!root) fail('Thread not found', 404);
    const clampedLimit = Math.max(1, Math.min(Math.max(MAX_LIST_LIMIT, 200), Math.trunc(limit) || 200));
    const minTs = this.minCreatedAtOf(actor);
    const before = cursors?.before ?? null;
    const since = cursors?.since ?? null;
    // Saturated threads (630+ messages) page without truncation: the default
    // and `since` shapes walk forward (oldest first); a lone `before` returns
    // the newest window below the cursor. Results always ascend by id.
    const range = 'channel_id=? AND id!=? AND (thread_root_id=? OR reply_to_id=?) AND deleted_at IS NULL AND (? IS NULL OR created_at >= ?) AND (? IS NULL OR id<?) AND (? IS NULL OR id>?)';
    const args = [channelId, rootId, rootId, rootId, minTs, minTs, before, before, since, since];
    if (before && !since) {
      const replyRows = this.db.prepare(`SELECT id FROM messages WHERE ${range} ORDER BY id DESC LIMIT ?`).all(...args, clampedLimit);
      const messages = replyRows.reverse().map((row) => this.message(String(row.id), actor)!).filter(Boolean);
      return { root, messages };
    }
    const replyRows = this.db.prepare(`SELECT id FROM messages WHERE ${range} ORDER BY id ASC LIMIT ?`).all(...args, clampedLimit);
    const messages = replyRows.map((row) => this.message(String(row.id), actor)!).filter(Boolean);
    return { root, messages };
  }

  // -------------------------------------------------------------------------
  // Dynamic External Role Registry & WPS Pairing Invites
  // -------------------------------------------------------------------------

  private parseJsonStringArray(raw: unknown): string[] {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }

  private mapExternalRoleRow(row: any): ExternalRoleRecord {
    return {
      roleId: String(row.role_id),
      label: String(row.label),
      aliases: this.parseJsonStringArray(row.aliases_json),
      preset: String(row.preset) as ExternalAgentPreset,
      allowedChannels: this.parseJsonStringArray(row.allowed_channels_json),
      minCreatedAt: Number(row.min_created_at),
      rateLimitPerMin: Number(row.rate_limit_per_min),
      transport: String(row.transport) as ExternalAgentTransport,
      tokenHash: String(row.token_hash),
      approvedBy: String(row.approved_by),
      approvedAt: Number(row.approved_at),
      lastClaimIp: row.last_claim_ip === null || row.last_claim_ip === undefined ? null : String(row.last_claim_ip),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
      revokedBy: row.revoked_by === null || row.revoked_by === undefined ? null : String(row.revoked_by),
    };
  }

  private mapExternalInviteRow(row: any): ExternalInviteRecord {
    return {
      id: String(row.id),
      inviteSecretHash: String(row.invite_secret_hash),
      claimSecretHash: row.claim_secret_hash === null || row.claim_secret_hash === undefined ? null : String(row.claim_secret_hash),
      status: String(row.status) as ExternalInviteStatus,
      preset: String(row.preset) as ExternalAgentPreset,
      roleId: String(row.role_id),
      label: String(row.label),
      aliases: this.parseJsonStringArray(row.aliases_json),
      allowedChannels: this.parseJsonStringArray(row.allowed_channels_json),
      rateLimitPerMin: Number(row.rate_limit_per_min),
      transport: String(row.transport) as ExternalAgentTransport,
      createdBy: String(row.created_by),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      claimedAt: row.claimed_at === null || row.claimed_at === undefined ? null : Number(row.claimed_at),
      claimedName: row.claimed_name === null || row.claimed_name === undefined ? null : String(row.claimed_name),
      claimClientVersion: row.claim_client_version === null || row.claim_client_version === undefined ? null : String(row.claim_client_version),
      claimIp: row.claim_ip === null || row.claim_ip === undefined ? null : String(row.claim_ip),
      claimUserAgent: row.claim_user_agent === null || row.claim_user_agent === undefined ? null : String(row.claim_user_agent),
      claimReferer: row.claim_referer === null || row.claim_referer === undefined ? null : String(row.claim_referer),
      approvedBy: row.approved_by === null || row.approved_by === undefined ? null : String(row.approved_by),
      approvedAt: row.approved_at === null || row.approved_at === undefined ? null : Number(row.approved_at),
      rejectedBy: row.rejected_by === null || row.rejected_by === undefined ? null : String(row.rejected_by),
      rejectedAt: row.rejected_at === null || row.rejected_at === undefined ? null : Number(row.rejected_at),
      rejectReason: row.reject_reason === null || row.reject_reason === undefined ? null : String(row.reject_reason),
      tokenExpiresAt: row.token_expires_at === null || row.token_expires_at === undefined ? null : Number(row.token_expires_at),
      redeemedAt: row.redeemed_at === null || row.redeemed_at === undefined ? null : Number(row.redeemed_at),
    };
  }

  listActiveExternalRoles(): ExternalRoleRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messenger_external_roles WHERE revoked_at IS NULL ORDER BY approved_at ASC, role_id ASC')
      .all();
    return rows.map((row) => this.mapExternalRoleRow(row));
  }

  getExternalRole(roleId: string): ExternalRoleRecord | null {
    const row = this.db
      .prepare('SELECT * FROM messenger_external_roles WHERE LOWER(role_id) = LOWER(?)')
      .get(roleId);
    return row ? this.mapExternalRoleRow(row) : null;
  }

  effectiveRoles(env: NodeJS.ProcessEnv = process.env): MessengerRole[] {
    const staticRoles = messengerRoles(env);
    const activeExternal = this.listActiveExternalRoles().map((r): MessengerRole => ({
      id: r.roleId,
      label: r.label,
      ...(r.aliases.length ? { aliases: r.aliases } : {}),
      external: true,
    }));
    return mergeExternalRoles(staticRoles, activeExternal);
  }

  listRoles(env: NodeJS.ProcessEnv = process.env): MessengerRole[] {
    return this.effectiveRoles(env);
  }

  effectiveRoleIds(env: NodeJS.ProcessEnv = process.env): string[] {
    return this.effectiveRoles(env).map((r) => r.id);
  }

  resolveRole(idOrAlias: string, env: NodeJS.ProcessEnv = process.env): MessengerRole | null {
    const cleaned = String(idOrAlias ?? '').trim().replace(/^@+/, '').trim().toLowerCase();
    if (!cleaned) return null;
    const roles = this.effectiveRoles(env);
    for (const role of roles) {
      if (role.id.toLowerCase() === cleaned) return role;
    }
    for (const role of roles) {
      if (role.label && role.label.toLowerCase() === cleaned) return role;
      for (const alias of role.aliases ?? []) {
        if (alias.toLowerCase() === cleaned) return role;
      }
    }
    return null;
  }

  channelExistsGlobal(channelId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM channels WHERE id = ? AND kind = 'channel' AND deleted_at IS NULL AND team_slug IS NULL")
      .get(channelId);
    return Boolean(row);
  }

  sweepExpiredExtInvites(nowMs = this.now()): number {
    const res1 = this.db
      .prepare("UPDATE messenger_ext_invites SET status = 'expired' WHERE status = 'open' AND expires_at <= ?")
      .run(nowMs);
    // Pending invites expire at max(expires_at, claimed_at + 5 min), capped at created_at + 20 min
    const pendingRows = this.db
      .prepare("SELECT id, created_at, expires_at, claimed_at FROM messenger_ext_invites WHERE status = 'pending'")
      .all() as any[];
    let swept = Number(res1.changes ?? 0);
    for (const row of pendingRows) {
      const createdAt = Number(row.created_at);
      const expiresAt = Number(row.expires_at);
      const claimedAt = Number(row.claimed_at ?? createdAt);
      const approvalDeadline = Math.min(createdAt + 20 * 60_000, Math.max(expiresAt, claimedAt + 5 * 60_000));
      if (nowMs >= approvalDeadline) {
        const res = this.db
          .prepare("UPDATE messenger_ext_invites SET status = 'expired' WHERE id = ? AND status = 'pending'")
          .run(String(row.id));
        swept += Number(res.changes ?? 0);
      }
    }
    const res3 = this.db
      .prepare("UPDATE messenger_ext_invites SET status = 'expired_token' WHERE status = 'approved' AND token_expires_at IS NOT NULL AND token_expires_at <= ?")
      .run(nowMs);
    swept += Number(res3.changes ?? 0);
    return swept;
  }

  countActiveExtInvites(nowMs = this.now()): number {
    this.sweepExpiredExtInvites(nowMs);
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM messenger_ext_invites WHERE status IN ('open', 'pending')")
      .get() as any;
    return Number(row?.cnt ?? 0);
  }

  hasActiveExtInviteForRole(roleId: string, nowMs = this.now()): boolean {
    this.sweepExpiredExtInvites(nowMs);
    const row = this.db
      .prepare("SELECT 1 FROM messenger_ext_invites WHERE LOWER(role_id) = LOWER(?) AND status IN ('open', 'pending') LIMIT 1")
      .get(roleId);
    return Boolean(row);
  }

  listOpenOrPendingExtInvites(nowMs = this.now()): ExternalInviteRecord[] {
    this.sweepExpiredExtInvites(nowMs);
    const rows = this.db
      .prepare("SELECT * FROM messenger_ext_invites WHERE status IN ('open', 'pending')")
      .all();
    return rows.map((row) => this.mapExternalInviteRow(row));
  }

  createExtInvite(input: {
    inviteSecretHash: string;
    preset: ExternalAgentPreset;
    roleId: string;
    label: string;
    aliases: string[];
    allowedChannels: string[];
    rateLimitPerMin: number;
    transport: ExternalAgentTransport;
    createdBy: string;
    createdAt?: number;
    expiresAt: number;
  }): ExternalInviteRecord {
    const createdAt = input.createdAt ?? this.now();
    const id = ulid(createdAt);
    this.db
      .prepare(
        `INSERT INTO messenger_ext_invites(
          id, invite_secret_hash, status, preset, role_id, label, aliases_json,
          allowed_channels_json, rate_limit_per_min, transport, created_by, created_at, expires_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        input.inviteSecretHash,
        'open',
        input.preset,
        input.roleId,
        input.label,
        JSON.stringify(input.aliases),
        JSON.stringify(input.allowedChannels),
        input.rateLimitPerMin,
        input.transport,
        input.createdBy,
        createdAt,
        input.expiresAt,
      );
    return this.getExtInviteById(id)!;
  }

  getExtInviteById(id: string): ExternalInviteRecord | null {
    const row = this.db.prepare('SELECT * FROM messenger_ext_invites WHERE id = ?').get(id);
    return row ? this.mapExternalInviteRow(row) : null;
  }

  getExtInviteBySecretHash(secretHash: string): ExternalInviteRecord | null {
    const row = this.db
      .prepare('SELECT * FROM messenger_ext_invites WHERE invite_secret_hash = ?')
      .get(secretHash);
    return row ? this.mapExternalInviteRow(row) : null;
  }

  listExtInvites(nowMs = this.now()): ExternalInviteRecord[] {
    this.sweepExpiredExtInvites(nowMs);
    const cutoff = nowMs - 24 * 3600_000;
    const rows = this.db
      .prepare(
        `SELECT * FROM messenger_ext_invites
          WHERE status IN ('open', 'pending', 'approved') OR created_at >= ?
          ORDER BY created_at DESC LIMIT 50`,
      )
      .all(cutoff);
    return rows.map((row) => this.mapExternalInviteRow(row));
  }

  claimExtInvite(input: {
    id: string;
    claimSecretHash: string;
    claimedName: string | null;
    claimClientVersion: string | null;
    claimIp: string | null;
    claimUserAgent: string | null;
    claimReferer: string | null;
    nowMs?: number;
  }): { status: 'claimed'; invite: ExternalInviteRecord } | { status: 'conflict' } | { status: 'not_found' } {
    const ts = input.nowMs ?? this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `UPDATE messenger_ext_invites
              SET status = 'pending',
                  claim_secret_hash = ?,
                  claimed_name = ?,
                  claim_client_version = ?,
                  claim_ip = ?,
                  claim_user_agent = ?,
                  claim_referer = ?,
                  claimed_at = ?
            WHERE id = ? AND status = 'open' AND expires_at > ?`,
        )
        .run(
          input.claimSecretHash,
          input.claimedName,
          input.claimClientVersion,
          input.claimIp,
          input.claimUserAgent,
          input.claimReferer,
          ts,
          input.id,
          ts,
        );
      if (Number(res.changes ?? 0) === 1) {
        const updated = this.getExtInviteById(input.id)!;
        this.db.exec('COMMIT');
        return { status: 'claimed', invite: updated };
      }
      const existing = this.getExtInviteById(input.id);
      this.db.exec('COMMIT');
      if (existing && ['pending', 'approved', 'redeemed'].includes(existing.status)) {
        return { status: 'conflict' };
      }
      return { status: 'not_found' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  approveExtInvite(input: {
    id: string;
    tokenHash: string;
    minCreatedAt: number;
    approvedBy: string;
    approvedAt: number;
    tokenExpiresAt: number;
  }): { invite: ExternalInviteRecord; role: ExternalRoleRecord } | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.getExtInviteById(input.id);
      if (!current || current.status !== 'pending') {
        this.db.exec('ROLLBACK');
        return null;
      }
      const claimedAt = current.claimedAt ?? current.createdAt;
      const approvalDeadline = Math.min(
        current.createdAt + 20 * 60_000,
        Math.max(current.expiresAt, claimedAt + 5 * 60_000),
      );
      if (input.approvedAt >= approvalDeadline) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const activeRole = this.db
        .prepare('SELECT 1 FROM messenger_external_roles WHERE LOWER(role_id) = LOWER(?) AND revoked_at IS NULL LIMIT 1')
        .get(current.roleId);
      if (activeRole) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const res = this.db
        .prepare(
          `UPDATE messenger_ext_invites
              SET status = 'approved',
                  approved_by = ?,
                  approved_at = ?,
                  token_expires_at = ?
            WHERE id = ? AND status = 'pending'`,
        )
        .run(input.approvedBy, input.approvedAt, input.tokenExpiresAt, input.id);
      if (Number(res.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db
        .prepare(
          `INSERT INTO messenger_external_roles(
            role_id, label, aliases_json, preset, allowed_channels_json,
            min_created_at, rate_limit_per_min, transport, token_hash,
            approved_by, approved_at, last_claim_ip, revoked_at, revoked_by
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)
          ON CONFLICT(role_id) DO UPDATE SET
            label = excluded.label,
            aliases_json = excluded.aliases_json,
            preset = excluded.preset,
            allowed_channels_json = excluded.allowed_channels_json,
            min_created_at = excluded.min_created_at,
            rate_limit_per_min = excluded.rate_limit_per_min,
            transport = excluded.transport,
            token_hash = excluded.token_hash,
            approved_by = excluded.approved_by,
            approved_at = excluded.approved_at,
            last_claim_ip = excluded.last_claim_ip,
            revoked_at = NULL,
            revoked_by = NULL`,
        )
        .run(
          current.roleId,
          current.label,
          JSON.stringify(current.aliases),
          current.preset,
          JSON.stringify(current.allowedChannels),
          input.minCreatedAt,
          current.rateLimitPerMin,
          current.transport,
          input.tokenHash,
          input.approvedBy,
          input.approvedAt,
          current.claimIp,
        );
      const invite = this.getExtInviteById(input.id)!;
      const role = this.getExternalRole(current.roleId)!;
      this.db.exec('COMMIT');
      return { invite, role };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  markExtInviteRedeemed(id: string, nowMs = this.now()): ExternalInviteRecord | null {
    const res = this.db
      .prepare("UPDATE messenger_ext_invites SET status = 'redeemed', redeemed_at = ? WHERE id = ? AND status = 'approved'")
      .run(nowMs, id);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getExtInviteById(id);
  }

  markExtInviteTokenExpired(id: string): ExternalInviteRecord | null {
    const res = this.db
      .prepare("UPDATE messenger_ext_invites SET status = 'expired_token' WHERE id = ? AND status = 'approved'")
      .run(id);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getExtInviteById(id);
  }

  rejectExtInvite(id: string, rejectedBy: string, reason: string | null = null, nowMs = this.now()): ExternalInviteRecord | null {
    const res = this.db
      .prepare(
        "UPDATE messenger_ext_invites SET status = 'rejected', rejected_by = ?, rejected_at = ?, reject_reason = ? WHERE id = ? AND status = 'pending'",
      )
      .run(rejectedBy, nowMs, reason, id);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getExtInviteById(id);
  }

  cancelExtInvite(id: string): ExternalInviteRecord | null {
    const res = this.db
      .prepare("UPDATE messenger_ext_invites SET status = 'revoked' WHERE id = ? AND status = 'open'")
      .run(id);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getExtInviteById(id);
  }

  revokeExternalRole(roleId: string, revokedBy: string, nowMs = this.now()): ExternalRoleRecord | null {
    const res = this.db
      .prepare('UPDATE messenger_external_roles SET revoked_at = ?, revoked_by = ? WHERE LOWER(role_id) = LOWER(?) AND revoked_at IS NULL')
      .run(nowMs, revokedBy, roleId);
    if (Number(res.changes ?? 0) !== 1) return null;
    return this.getExternalRole(roleId);
  }

  revokeApprovedExtInvitesForRole(roleId: string): ExternalInviteRecord[] {
    const rows = this.db
      .prepare("SELECT id FROM messenger_ext_invites WHERE LOWER(role_id) = LOWER(?) AND status = 'approved'")
      .all(roleId) as Array<{ id: string }>;
    if (rows.length === 0) return [];
    this.db
      .prepare("UPDATE messenger_ext_invites SET status = 'revoked' WHERE LOWER(role_id) = LOWER(?) AND status = 'approved'")
      .run(roleId);
    const updated: ExternalInviteRecord[] = [];
    for (const row of rows) {
      const rec = this.getExtInviteById(String(row.id));
      if (rec) updated.push(rec);
    }
    return updated;
  }
}
