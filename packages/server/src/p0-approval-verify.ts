// Shared live P0 approval verification (Stage A P1-3).
//
// AX messenger is the only P0 split-approval source (`approval_source: "ax"`).
// Issuers and closers (CLI `ledger.mjs` / `reconcile.mjs` / API PATCH) call the
// same `verifyLiveP0Approval` so a form/decision edit or delete, or a parent
// change (`A->B->A` included), blocks every path with the same 409.
import { createHash } from 'node:crypto';
import { stripCodeBlocksAndUrls } from './messenger-store.js';

export const APPROVAL_STALE_OR_INVALIDATED = 'APPROVAL_STALE_OR_INVALIDATED';
export const APPROVAL_INVALIDATED = 'APPROVAL_INVALIDATED';

function fail409(code: string): never {
  throw Object.assign(new Error(code), { statusCode: 409 });
}

/** Approver allowlist comes only from `NAIA_APPROVER_IDS` (comma separated). Empty means nobody. */
export function approverIds(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string[] {
  const raw = env.NAIA_APPROVER_IDS;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Exact-match positive P0 reply (P1-3): quotes/URLs/edge whitespace/trailing
 * `[.!~]` are stripped, then the whole body must equal one allowlisted token.
 * Anything else (negations like "승인 안 함", questions, prose) is not approval.
 */
export function isExactPositiveP0Reply(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  const text = stripCodeBlocksAndUrls(body).trim().replace(/[.!\uFF01~\u3002]+$/u, '').trim();
  return /^(승인|승인합니다|승인함|진행|진행해|진행하세요|ok|okay|lgtm|approved|approve|yes)$/i.test(text);
}

/** Explicit P0 split-scope marker is mandatory on every P0 target body. */
export function hasExplicitP0Scope(body: unknown): boolean {
  if (typeof body !== 'string' || !body) return false;
  return /(?:[^A-Za-z0-9]|^)P0(?:[^A-Za-z0-9]|$)/i.test(body);
}

export interface P0LedgerCardRef {
  role: string;
  id: string;
  origin_msg_id?: string | null;
}

export interface P0TargetCard {
  role: string;
  id: string;
}

interface ListedIdentifier {
  kind: 'pair' | 'origin';
  role?: string;
  id?: string;
  origin?: string;
}

/** `role: <r> ... card_id: <id>` pairs in either order (quoted or bare). */
const PAIR_ROLE_FIRST_RE = /role\s*[:=]\s*["']?([A-Za-z0-9_-]+)["']?[^A-Za-z0-9_:=."']{0,120}?card_id\s*[:=]\s*["']?([A-Za-z0-9_.-]+)["']?/gi;
const PAIR_CARD_FIRST_RE = /card_id\s*[:=]\s*["']?([A-Za-z0-9_.-]+)["']?[^A-Za-z0-9_:=."']{0,120}?role\s*[:=]\s*["']?([A-Za-z0-9_-]+)["']?/gi;
/** Bare `card_id: <id>` without a role is invalid on its own (P1-3 condition 2). */
const BARE_CARD_ID_RE = /card_id\s*[:=]\s*["']?([A-Za-z0-9_.-]+)["']?/gi;
/** `origin_msg_id: <token>` entries. */
const ORIGIN_MSG_ID_RE = /origin_msg_id\s*[:=]\s*["']?(\S+?)["']?(?=[\s,)\]}]|$)/gi;

function collectIdentifiers(body: string): { identifiers: ListedIdentifier[]; bareCardIdWithoutRole: boolean } {
  const identifiers: ListedIdentifier[] = [];
  const pairSpans: Array<[number, number]> = [];
  for (const re of [PAIR_ROLE_FIRST_RE, PAIR_CARD_FIRST_RE]) {
    re.lastIndex = 0;
    for (const m of body.matchAll(re)) {
      const role = re === PAIR_ROLE_FIRST_RE ? m[1] : m[2];
      const id = re === PAIR_ROLE_FIRST_RE ? m[2] : m[1];
      identifiers.push({ kind: 'pair', role, id });
      pairSpans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
    }
  }
  ORIGIN_MSG_ID_RE.lastIndex = 0;
  for (const m of body.matchAll(ORIGIN_MSG_ID_RE)) {
    identifiers.push({ kind: 'origin', origin: m[1] });
  }
  // A bare card_id counts as role-less only when it is not part of a pair span.
  BARE_CARD_ID_RE.lastIndex = 0;
  let bareCardIdWithoutRole = false;
  for (const m of body.matchAll(BARE_CARD_ID_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const insidePair = pairSpans.some(([s, e]) => start >= s && end <= e);
    if (!insidePair) bareCardIdWithoutRole = true;
  }
  return { identifiers, bareCardIdWithoutRole };
}

/**
 * Unique target-card match (P1-3): ALL THREE conditions must hold (AND).
 * 1) an explicit P0 split scope is written (never skipped),
 * 2) at least one identifier exists and no role-less bare `card_id` is written,
 * 3) EVERY listed identifier resolves to the same single target card: pairs
 *    equal `(targetRole, target.id)`, and every `origin_msg_id` resolves to
 *    exactly one ledger card (across all roles) which is the target card
 *    (conflicting ids such as `naia/fixture-id` + `jina/fixture-id` fail both).
 */
export function matchesUniqueTargetCard(
  body: unknown,
  targetRole: string,
  targetCard: P0TargetCard,
  allLedgers: ReadonlyArray<P0LedgerCardRef>,
): boolean {
  if (typeof body !== 'string' || !body) return false;
  if (!targetRole || !targetCard?.id) return false;
  if (hasExplicitP0Scope(body) !== true) return false;
  const { identifiers, bareCardIdWithoutRole } = collectIdentifiers(body);
  if (identifiers.length === 0) return false;
  if (bareCardIdWithoutRole) return false;
  for (const idn of identifiers) {
    if (idn.kind === 'pair') {
      if (idn.role !== targetRole || idn.id !== targetCard.id) return false;
    } else {
      const token = String(idn.origin ?? '');
      const resolved = allLedgers.filter(
        (c) => (c.origin_msg_id != null && String(c.origin_msg_id) === token) || `${c.role}/${c.id}` === token,
      );
      if (resolved.length !== 1) return false;
      if (resolved[0].role !== targetRole || resolved[0].id !== targetCard.id) return false;
    }
  }
  return true;
}

/** Fixed-length deterministic receipt key: `rcpt-` + 24 hex chars (34B file name with `.json`). */
export function p0ReceiptKey(role: string, cardId: string, attemptId: string): string {
  return 'rcpt-' + createHash('sha256').update(`${role}:${cardId}:${attemptId}`, 'utf8').digest('hex').slice(0, 24);
}

export function p0ReceiptFileName(role: string, cardId: string, attemptId: string): string {
  return `${p0ReceiptKey(role, cardId, attemptId)}.json`;
}

/** `receipts/<role>/rcpt-<sha24>.json` under the work ledger dir. */
export function p0ReceiptRelativePath(role: string, cardId: string, attemptId: string): string {
  return `receipts/${role}/${p0ReceiptFileName(role, cardId, attemptId)}`;
}

export function isValidP0ReceiptKey(key: unknown): boolean {
  return typeof key === 'string' && /^rcpt-[0-9a-f]{24}$/.test(key);
}

export interface P0MessageSnapshot {
  id: string;
  body: string;
  author_id?: string | null;
  author_kind?: string | null;
  created_at?: number | null;
  edited_at?: number | null;
  edit_version?: number | null;
  deleted_at?: number | null;
  reply_to_id?: string | null;
  reply_parent_body_sha256?: string | null;
  reply_parent_edit_version?: number | null;
  approval?: {
    status: string;
    plan_code?: string | null;
    step_code?: string | null;
    approved_body_sha256?: string | null;
    decision_method?: string | null;
    decision_message_id?: string | null;
    decided_by?: string | null;
  } | null;
}

export type P0ReadMessage = (id: string) => P0MessageSnapshot | null | undefined;

export interface P0CloseExpectation {
  /** At closing time the live body hash must also equal the receipted hash. */
  receiptBodySha256?: string;
  /** Path-B closing: live parent hash/version must equal the receipted ones. */
  receiptParentBodySha256?: string;
  receiptParentEditVersion?: number | null;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isLiveRow(row: P0MessageSnapshot | null | undefined): row is P0MessageSnapshot {
  return Boolean(row) && (row!.deleted_at === null || row!.deleted_at === undefined)
    && (row!.edited_at === null || row!.edited_at === undefined)
    && Number(row!.edit_version ?? 0) === 0;
}

/**
 * Shared live verification for P0 split approvals (issue + close call it).
 *
 * Path A (structured AX approval form): the form must be live, approved, and
 * hash-bound; button decisions need no decision message, other methods need a
 * live decision message; the form body must uniquely target the card.
 *
 * Path B (direct human reply on the split request): the reply and its current
 * parent must be live, the reply must be an exact allowlisted positive from an
 * approver, and the frozen parent fingerprint must still match the live parent
 * (any parent edit, including A->B->A, fails).
 *
 * Any staleness fails with 409 `APPROVAL_STALE_OR_INVALIDATED`.
 */
export function verifyLiveP0Approval(
  readMessage: P0ReadMessage,
  ref: { formMessageId: string } | { replyMessageId: string; parentMessageId: string },
  targetRole: string,
  targetCard: P0TargetCard,
  allLedgers: ReadonlyArray<P0LedgerCardRef>,
  opts?: {
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    close?: P0CloseExpectation;
  },
): { ok: true; path: 'A' | 'B' } {
  const env = opts?.env ?? process.env;
  if ('formMessageId' in ref) {
    const form = readMessage(ref.formMessageId);
    if (!form || !isLiveRow(form)) fail409(APPROVAL_STALE_OR_INVALIDATED);
    const approval = form.approval;
    if (!approval || approval.status !== 'approved') fail409(APPROVAL_STALE_OR_INVALIDATED);
    const method = approval.decision_method;
    if (method !== 'button' && method !== 'code' && method !== 'reply_allowlist') fail409(APPROVAL_STALE_OR_INVALIDATED);
    if (sha256Hex(String(form.body ?? '')) !== String(approval.approved_body_sha256 ?? '')) fail409(APPROVAL_STALE_OR_INVALIDATED);
    if (opts?.close?.receiptBodySha256 !== undefined && sha256Hex(String(form.body ?? '')) !== opts.close.receiptBodySha256) {
      fail409(APPROVAL_STALE_OR_INVALIDATED);
    }
    const allowed = approverIds(env);
    if (!approval.decided_by || !allowed.includes(String(approval.decided_by))) fail409(APPROVAL_STALE_OR_INVALIDATED);
    if (!matchesUniqueTargetCard(String(form.body ?? ''), targetRole, targetCard, allLedgers)) fail409(APPROVAL_STALE_OR_INVALIDATED);
    if (method !== 'button') {
      const decisionId = approval.decision_message_id;
      if (!decisionId) fail409(APPROVAL_STALE_OR_INVALIDATED);
      const decisionMsg = readMessage(String(decisionId));
      if (!decisionMsg || !isLiveRow(decisionMsg)) fail409(APPROVAL_STALE_OR_INVALIDATED);
      if (method === 'reply_allowlist' && !isExactPositiveP0Reply(String(decisionMsg.body ?? ''))) {
        fail409(APPROVAL_STALE_OR_INVALIDATED);
      }
    }
    return { ok: true, path: 'A' };
  }
  const reply = readMessage(ref.replyMessageId);
  const parent = readMessage(ref.parentMessageId);
  if (!reply || !isLiveRow(reply)) fail409(APPROVAL_STALE_OR_INVALIDATED);
  // The parent itself needs only to exist and not be deleted: any edit
  // (including A->B->A) fails below on the frozen fingerprint comparison.
  if (!parent) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (parent.deleted_at !== null && parent.deleted_at !== undefined) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (String(reply.reply_to_id ?? '') !== String(parent.id)) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (String(reply.author_kind ?? '') !== 'human') fail409(APPROVAL_STALE_OR_INVALIDATED);
  const allowed = approverIds(env);
  if (!reply.author_id || !allowed.includes(String(reply.author_id))) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (!isExactPositiveP0Reply(String(reply.body ?? ''))) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (reply.reply_parent_body_sha256 == null || reply.reply_parent_edit_version == null) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (Number(parent.edit_version ?? 0) !== Number(reply.reply_parent_edit_version)) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (sha256Hex(String(parent.body ?? '')) !== String(reply.reply_parent_body_sha256)) fail409(APPROVAL_STALE_OR_INVALIDATED);
  if (opts?.close?.receiptParentBodySha256 !== undefined && sha256Hex(String(parent.body ?? '')) !== opts.close.receiptParentBodySha256) {
    fail409(APPROVAL_STALE_OR_INVALIDATED);
  }
  if (opts?.close?.receiptParentEditVersion !== undefined && opts?.close?.receiptParentEditVersion !== null
    && Number(parent.edit_version ?? 0) !== Number(opts.close.receiptParentEditVersion)) {
    fail409(APPROVAL_STALE_OR_INVALIDATED);
  }
  if (!matchesUniqueTargetCard(String(parent.body ?? ''), targetRole, targetCard, allLedgers)) fail409(APPROVAL_STALE_OR_INVALIDATED);
  return { ok: true, path: 'B' };
}
