#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import {
  access,
  constants,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { assertLedgerOwner } from "../lib/work-ledger-owner.mjs";
import { createNotifier } from "../notify.mjs";
import { configuredHumans, createAdapter, verifyCardCancellation, verifyCardReply } from "./messenger.mjs";
import { withLock, atomicJson } from "../../packages/core/ledger-lock.mjs";
export { withLock, atomicJson };
export function safeName(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value))
    throw new Error("Invalid role or item id");
  return value;
}
export function ledgerPath(root, role, env = process.env) {
  return path.join(resolveWorkLedgerLocation(root, env).dir, `${safeName(role)}.json`);
}

/** Ledger stems that are never role ledgers (runtime snapshot, pump state). */
export const RESERVED_LEDGER_STEMS = ["runtime-status", "watch-state", "ledger", "receipts", "wake-received"];

export function isReservedLedgerStem(stem) {
  return RESERVED_LEDGER_STEMS.includes(stem);
}

/**
 * Resolve the ledger directory for a work root, honoring the shared
 * `/var/lib/nextain-ax-portal/work-ledger` layout via `NAIA_WORK_LEDGER_DIR`.
 * Legacy callers without the env var keep the `.agents/work/ledger` layout.
 */
export function resolveWorkLedgerLocation(root, env = process.env) {
  const override = typeof env?.NAIA_WORK_LEDGER_DIR === "string" ? env.NAIA_WORK_LEDGER_DIR.trim() : "";
  if (override) {
    const dir = path.isAbsolute(override) ? override : path.resolve(root, override);
    return { root, dir };
  }
  return { root, dir: path.join(root, ".agents/work/ledger") };
}

export function ledgerFileFor(root, role, env = process.env) {
  return path.join(resolveWorkLedgerLocation(root, env).dir, `${safeName(role)}.json`);
}

/** Fixed-length deterministic envelope key: `w-<role>-<event_key>` (34-37B << 255). */
export function makeWorkId(role, eventKey) {
  return `w-${safeName(role)}-${eventKey}`;
}

/** Canonical work event key for a card: `work-<sha16(role:card_id)>` (21 chars). */
export function makeWorkEventKey(role, cardId) {
  return `work-${createHash("sha256").update(`${role}:${cardId}`).digest("hex").slice(0, 16)}`;
}

/** Strict work-wake file name: `<17-digit-ts>-work-<16hex>-route-<role>.md`. */
export const WORK_WAKE_RE = /^\d{17}-work-[0-9a-f]{16}-route-[a-z0-9_-]+\.md$/;
/** Strict pipeline-failure wake file name: `<17-digit-ts>-pf-<16hex>-route-<role>.md`. */
export const FAIL_WAKE_RE = /^\d{17}-pf-[0-9a-f]{16}-route-[a-z0-9_-]+\.md$/;

export function parseWorkWakeFile(name) {
  const match = /^(\d{17})-(work-[0-9a-f]{16})-route-([a-z0-9_-]+)\.md$/.exec(name ?? "");
  if (!match) return null;
  return { ts: match[1], eventKey: match[2], role: match[3] };
}

export function parseFailWakeFile(name) {
  const match = /^(\d{17})-(pf-[0-9a-f]{16})-route-([a-z0-9_-]+)\.md$/.exec(name ?? "");
  if (!match) return null;
  return { ts: match[1], failKey: match[2], role: match[3] };
}

/** Fixed-length receipt key: `rcpt-<sha24>` (34B final, atomic tmp 75B <= 80B). */
export function receiptKeyFor(role, cardId, attemptId) {
  return `rcpt-${createHash("sha256").update(`${role}:${cardId}:${attemptId}`).digest("hex").slice(0, 24)}`;
}

export function receiptPathFor(ledgerDir, role, receiptKey) {
  return path.join(ledgerDir, "receipts", safeName(role), `${receiptKey}.json`);
}

export function failWakeAckPathFor(ledgerDir, role, failKey) {
  return path.join(ledgerDir, "wake-received", safeName(role), `${failKey}.acked.json`);
}

/** Shared `/var/lib/nextain-ax-portal/work-ledger` layout (or `NAIA_WORK_LEDGER_DIR`). */
export function sharedWorkLedgerDir(env = process.env) {
  const override = typeof env?.NAIA_WORK_LEDGER_DIR === "string" ? env.NAIA_WORK_LEDGER_DIR.trim() : "";
  if (override) return override;
  return "/var/lib/nextain-ax-portal/work-ledger";
}

const WORK_EVENT_EXPIRY_MS = 35 * 86400_000;

/**
 * Shared terminal verdict for a work wake event. `card.created_at` may be an
 * ISO string, so it is converted with `Date.parse` (never a raw subtraction
 * that yields `NaN`); an unparseable timestamp disables the 35-day expiry leg.
 */
export function isWorkEventTerminal(card, eventKey, now = Date.now()) {
  if (card == null) return true;
  const receipts = card?.wake_receipts;
  if (receipts && typeof receipts === "object" && !Array.isArray(receipts) && receipts[eventKey] != null) return true;
  if (card.status === "done" || card.status === "dropped") return true;
  const rawCreatedMs = card?.created_at_ms;
  const createdAtMs = typeof rawCreatedMs === "number" ? rawCreatedMs : Date.parse(String(card?.created_at ?? ""));
  if (Number.isFinite(createdAtMs) && now - createdAtMs > WORK_EVENT_EXPIRY_MS) return true;
  return false;
}

/** Legacy inference for cards created before `--card-kind` existed. */
export function inferCardKind(card) {
  if (card?.card_kind === "task_worker" || card?.card_kind === "review_worker" || card?.card_kind === "manual") {
    return card.card_kind;
  }
  const name = typeof card?.worker?.name === "string" ? card.worker.name : "";
  if (name.startsWith("w-rv-")) return "review_worker";
  if (name.startsWith("w-")) return "task_worker";
  return "manual";
}

/** A `task_worker` with `require_review === true` needs a verified receipt for `done`. */
export function isReviewGatedCard(card) {
  return inferCardKind(card) === "task_worker" && card?.require_review !== false;
}

/**
 * Read and validate the fixed-length verdict receipt for a review-gated card.
 * Returns the receipt object, or throws `REVIEW_REQUIRED` when no verified
 * receipt exists for this card + attempt.
 */
export async function verifyReviewReceipt({ ledgerDir, role, card, scope }) {
  const attemptId = card?.current_attempt_id;
  if (attemptId === undefined || attemptId === null || String(attemptId).trim() === "") {
    const err = new Error(`REVIEW_REQUIRED: card ${card?.id} has no attempt to verify a receipt against`);
    err.code = "REVIEW_REQUIRED";
    throw err;
  }
  const key = receiptKeyFor(role, card.id, String(attemptId));
  let receipt = null;
  try {
    receipt = JSON.parse(await readFile(receiptPathFor(ledgerDir, role, key), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const targetScope = scope ?? card?.completion_scope ?? "full";
  const verdictOkay = receipt?.verdict == null || String(receipt.verdict).toUpperCase() === "PASS";
  if (
    receipt &&
    verdictOkay &&
    receipt.role === role &&
    receipt.card_id === card.id &&
    String(receipt.attempt_id) === String(attemptId) &&
    receipt.scope_mode === targetScope &&
    typeof receipt.reviewed_sha === "string" && receipt.reviewed_sha.trim() &&
    typeof receipt.origin_sha256 === "string" && receipt.origin_sha256.trim() &&
    typeof receipt.verified_at === "string" && receipt.verified_at.trim()
  ) {
    return receipt;
  }
  const err = new Error(`REVIEW_REQUIRED: card ${card?.id} (attempt ${attemptId}) has no verified verdict receipt ${key}.json`);
  err.code = "REVIEW_REQUIRED";
  throw err;
}

/**
 * Shared `done` gate for `task_worker` cards with `require_review === true`.
 * Review workers and manual cards pass through untouched.
 */
export async function assertReviewReceiptForDone({ ledgerDir, role, card, receipt, scope, env = process.env, fetchImpl, verifyLiveP0Approval }) {
  if (!isReviewGatedCard(card)) return receipt ?? null;
  if (receipt) {
    const attemptId = card?.current_attempt_id;
    const targetScope = scope ?? card?.completion_scope ?? "full";
    if (
      (receipt.verdict == null || String(receipt.verdict).toUpperCase() === "PASS") &&
      receipt.role === role &&
      receipt.card_id === card.id &&
      receipt.scope_mode === targetScope &&
      attemptId != null && String(receipt.attempt_id) === String(attemptId) &&
      typeof receipt.reviewed_sha === "string" && receipt.reviewed_sha.trim() &&
      typeof receipt.origin_sha256 === "string" && receipt.origin_sha256.trim() &&
      typeof receipt.verified_at === "string" && receipt.verified_at.trim()
    ) {
      await verifyP0ReceiptLive({ ledgerDir, role, card, receipt, scope, env, fetchImpl, verifyLiveP0Approval });
      return receipt;
    }
  }
  const verified = await verifyReviewReceipt({ ledgerDir, role, card, scope });
  await verifyP0ReceiptLive({ ledgerDir, role, card, receipt: verified, scope, env, fetchImpl, verifyLiveP0Approval });
  return verified;
}

function isP0Receipt(receipt, card) {
  return receipt?.scope_mode === "p0" || receipt?.approval_channel_id != null || receipt?.approval_message_id != null || receipt?.completion_scope === "p0" || card?.completion_scope === "p0";
}

/** Revalidate P0 approval at close time; injected verifiers make CLI/reconcile deterministic in tests. */
export async function verifyP0ReceiptLive({ ledgerDir, role, card, receipt, scope, env = process.env, fetchImpl = globalThis.fetch, verifyLiveP0Approval }) {
  if (!isP0Receipt(receipt, card)) return;
  try {
    if (typeof verifyLiveP0Approval === "function") {
      await verifyLiveP0Approval({ ledgerDir, role, card, receipt });
      return;
    }
    const base = String(env.NAIA_MESSENGER_URL ?? "").replace(/\/$/, "");
    const token = String(env.NAIA_MESSENGER_TOKEN ?? "").trim();
    if (!base || !token || typeof fetchImpl !== "function" || !receipt?.approval_message_id || !receipt?.approval_channel_id) throw new Error("live P0 verifier unavailable");
    const headers = { "x-ax-agent-token": token };
    const read = async (id) => {
      const url = `${base}/api/portal/messenger/messages/${encodeURIComponent(id)}?team=${encodeURIComponent(String(env.NAIA_TEAM_SLUG ?? ""))}`;
      const response = await fetchImpl(url, { headers });
      if (!response.ok) throw new Error("live P0 approval could not be read");
      const data = await response.json();
      return data?.message ?? data;
    };
    const approval = await read(String(receipt.approval_message_id));
    if (!approval || approval.deleted_at != null || approval.edited_at != null || Number(approval.edit_version ?? 0) !== 0 || String(approval.channel_id) !== String(receipt.approval_channel_id)) throw new Error("stale P0 approval");
    const decisionId = approval.approval?.decision_message_id;
    const decision = decisionId ? await read(String(decisionId)) : null;
    if (approval.approval?.status !== "approved") throw new Error("approval not approved");
    if (approval.approval?.decision_method !== "button" && (!decision || decision.deleted_at != null || decision.edited_at != null || Number(decision.edit_version ?? 0) !== 0)) throw new Error("live P0 decision missing or invalidated");
    const expectedHash = receipt.approval_body_sha256;
    if (expectedHash && createHash("sha256").update(String(approval.body ?? "")).digest("hex") !== String(expectedHash)) throw new Error("P0 approval body changed");
    const scopeText = String(approval.body ?? "");
    if (!/(?:^|[^A-Za-z0-9])P0(?:$|[^A-Za-z0-9])/i.test(scopeText) || !scopeText.includes(`role: ${role}`) || !scopeText.includes(`card_id: ${card.id}`)) throw new Error("P0 target mismatch");
    const method = approval.approval?.decision_method;
    if (method === "reply_allowlist") {
      const positive = String(decision.body ?? "").trim().replace(/[.!\uFF01~\u3002]+$/u, "").trim();
      if (!/^(승인|승인합니다|승인함|진행|진행해|진행하세요|ok|okay|lgtm|approved|approve|yes)$/i.test(positive) || String(decision.author_kind) !== "human") throw new Error("P0 reply is not an approval");
    } else if (method !== "button" && method !== "code") throw new Error("invalid P0 approval method");
  } catch (error) {
    const stale = new Error("APPROVAL_STALE_OR_INVALIDATED");
    stale.code = "APPROVAL_STALE_OR_INVALIDATED";
    throw stale;
  }
}

/**
 * Shared terminal transition for `done` / `confirm --as done|dropped`.
 * `done` on a `task_worker` card with `require_review === true` throws
 * `REVIEW_REQUIRED` unless a verified verdict receipt exists; `reconcile.mjs`
 * catches that case and moves the card to `review_pending` instead.
 */
export async function closeItem(item, targetStatus, record, { ledgerDir, role, receipt = null, scope, now = Date.now(), env = process.env, fetchImpl, verifyLiveP0Approval } = {}) {
  if (targetStatus === "done") {
    await assertReviewReceiptForDone({ ledgerDir, role, card: item, receipt, scope, env, fetchImpl, verifyLiveP0Approval });
  }
  if (closedProperly(item)) throw new Error("Item is already closed");
  const at = new Date(now).toISOString();
  item.status = targetStatus;
  if (driven(item)) {
    item.drive.closed = { ...record, at };
  } else if (targetStatus === "done") {
    item.completed_at = at;
  }
  item.checked_at = at;
  clearTerminalTransientFields(item);
  return item;
}

/**
 * Atomic single-lock `open -> in_progress` commit for a work wake event.
 * Records `processed_event_keys` + `wake_receipts[event_key]` in the same
 * file replacement as the status transition (1 lock, 1 write, 1 receipt).
 */
export async function workAckEvent({ root, role, cardId, eventKey, status, env = process.env, now = Date.now() }) {
  const key = eventKey ?? makeWorkEventKey(role, cardId);
  const at = new Date(now).toISOString();
  let workId = null;
  await changeLedger(root, safeName(role), (ledger) => {
    const card = ledger.items.find((i) => i.id === cardId);
    if (!card) throw new Error(`Unknown card ${cardId}`);
    workId = makeWorkId(role, key);
    if (card.status === "open") card.status = "in_progress";
    else if (card.status !== "in_progress") {
      const err = new Error(`ERR_WORK_ACK_STATE: card ${cardId} is ${card.status}, not open/in_progress`);
      err.code = "ERR_WORK_ACK_STATE";
      throw err;
    }
    if (!Array.isArray(card.processed_event_keys)) card.processed_event_keys = [];
    if (!card.processed_event_keys.includes(key)) card.processed_event_keys.push(key);
    if (!card.wake_receipts || typeof card.wake_receipts !== "object" || Array.isArray(card.wake_receipts)) {
      card.wake_receipts = {};
    }
    card.wake_receipts[key] = {
      event_key: key,
      card_id: card.id,
      role,
      acked_at: at,
      status: status ?? card.status,
    };
    card.checked_at = at;
    return { work_id: workId, event_key: key, status: card.status };
  }, env);
  return { work_id: workId, event_key: key };
}
export function resolveConfigPath(root, configPath) {
  return configPath
    ? path.resolve(root, configPath)
    : path.join(root, "config/work-ledger.json");
}
export async function loadLedgerConfig({
  root,
  configPath,
  role,
  requireConfig = false,
  requireRole = Boolean(role),
} = {}) {
  const configFile = resolveConfigPath(root, configPath);
  let config = {};
  let loaded = false;
  try {
    config = JSON.parse(await readFile(configFile, "utf8"));
    loaded = true;
  } catch (error) {
    if (error.code !== "ENOENT" || configPath || requireConfig) throw error;
  }
  let roleConfig;
  if (loaded && role !== undefined) {
    roleConfig = config.roles?.find((entry) => entry.role === role);
    if (requireRole && !roleConfig) throw new Error("Role missing in configuration");
  }
  return { configFile, config, roleConfig, loaded };
}
export function runtimeEnv(env = process.env) {
  return {
    ...env,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? ""}`,
  };
}
// The runner receives an argv array, never shell text. Tests inject a fake.
export function systemRunner(command, args, options = {}) {
  if (process.env.NODE_TEST_CONTEXT || process.env.ADK_FORBID_SYSTEM_RUNNER === "1")
    throw new Error("System runner forbidden in tests; inject a runner");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `${command} exited ${code}`)),
    );
  });
}
// Process identity = pid + kernel start time, so a reused pid is not mistaken for the worker.
export function processStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!existsSync("/proc/self/stat")) {
    try {
      process.kill(pid, 0);
      return "unknown";
    } catch {
      return null;
    }
  }
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? null : fields[19];
  } catch {
    return null;
  }
}
// Shared kernel flock & atomicJson live in packages/core/ledger-lock.mjs (re-exported above).
export function validDate(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() ===
      value.replace(/Z$/, value.includes(".") ? "Z" : ".000Z")
  );
}
export const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const oneLine = (value) =>
  typeof value === "string" && value.trim() !== "" && !/[\r\n]/.test(value);
async function resultAddress(root, value) {
  if (!oneLine(value)) throw new Error("done requires --result <file or URL>");
  if (/^https?:\/\//i.test(value)) {
    if (/[\s\\]/.test(value) || !URL.canParse(value)) throw new Error("Invalid HTTP(S) result URL");
    return value;
  }
  const address = path.resolve(root, value);
  const info = await stat(address).catch(() => null);
  if (!info?.isFile() || info.size === 0) throw new Error(`Result file is missing or empty: ${address}`);
  return address;
}
export function findUnfinishedDependencies(ledger, item) {
  const deps = Array.isArray(item?.depends_on) ? item.depends_on : [];
  if (!deps.length) return [];
  const unfinished = [];
  for (const depId of deps) {
    const dep = ledger?.items?.find((candidate) => candidate.id === depId);
    if (!dep) unfinished.push(`${depId}(missing)`);
    else if (dep.status !== "done") unfinished.push(`${depId}(${dep.status})`);
    // A `completion_scope === "p0"` parent only unblocks `depends_scope === "p0"`
    // children; default (`full`) children stay blocked on the p0 slice.
    else if (dep.completion_scope === "p0" && item?.depends_scope !== "p0") {
      unfinished.push(`${depId}(p0-scope)`);
    }
  }
  return unfinished;
}
export function assertDependenciesDone(ledger, item, { force = false } = {}) {
  const unfinished = findUnfinishedDependencies(ledger, item);
  if (force) return unfinished;
  if (unfinished.length > 0) {
    const err = new Error(
      `ERR_UNFINISHED_DEPENDENCIES: card ${item.id} has unfinished dependencies: ${unfinished.join(", ")}. Pass --force to override.`,
    );
    err.code = "ERR_UNFINISHED_DEPENDENCIES";
    throw err;
  }
  return [];
}
export async function validateCardBasis(root, item) {
  if (item?.basis === undefined || item?.basis === null) return { ok: true };
  const raw = String(item.basis).trim();
  if (!raw) return { ok: true };
  const tokens = raw
    .split(/[\s,]+/)
    .map((t) => t.replace(/^[(["'`]+|[)\]"'`,;]+$/g, ""))
    .filter(Boolean);
  const nonUrlTokens = tokens.filter((t) => !/^https?:\/\//i.test(t));
  if (nonUrlTokens.length === 0) {
    const err = new Error(
      `ERR_INVALID_BASIS: card ${item.id ?? "(unknown)"} has URL-only basis without a local path: ${raw}`,
    );
    err.code = "ERR_INVALID_BASIS";
    throw err;
  }
  if (nonUrlTokens.length === tokens.length && !raw.includes(",")) {
    const wholeResolved = path.resolve(root, raw);
    try {
      const info = await stat(wholeResolved);
      if (info.isFile()) {
        await access(wholeResolved, constants.R_OK);
        return { ok: true, path: wholeResolved, paths: [wholeResolved] };
      }
    } catch {
      // fall through to per-token validation
    }
  }
  const resolvedPaths = [];
  for (const candidate of nonUrlTokens) {
    const resolved = path.resolve(root, candidate);
    let readable = false;
    try {
      const info = await stat(resolved);
      if (info.isFile()) {
        await access(resolved, constants.R_OK);
        readable = true;
        resolvedPaths.push(resolved);
      }
    } catch {
      // handled below
    }
    if (!readable) {
      const err = new Error(
        `ERR_INVALID_BASIS: card ${item.id ?? "(unknown)"} basis is not a readable local file: ${candidate}`,
      );
      err.code = "ERR_INVALID_BASIS";
      throw err;
    }
  }
  return { ok: true, path: resolvedPaths[0], paths: resolvedPaths };
}
export const isWorkerItem = (item) => item?.kind === "worker";
export function validUnitName(value) {
  return (
    oneLine(value) &&
    Buffer.byteLength(value) <= 255 &&
    /^[a-zA-Z0-9][a-zA-Z0-9:_.@-]*\.(?:service|scope)$/.test(value)
  );
}
export function validToolName(value) {
  return oneLine(value) && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value);
}
export const MAX_HUMAN_DROPS = 2;
export const MAX_HUMAN_DEFERS = 2;
export function normalizeMsgId(msgId) {
  return typeof msgId === "string" ? msgId.trim() : "";
}
export function hasHumanMsgId(msgId) {
  const trimmed = normalizeMsgId(msgId);
  if (!trimmed || trimmed === "-") return false;
  if (/^(?:none|null|self)(?:[-:]|$)/i.test(trimmed)) return false;
  return true;
}
function humanInstructionSource(item) {
  if (isWorkerItem(item)) return;
  if (hasHumanMsgId(item.from.msg_id)) return item.from;
  return item.intake_messages?.find(source => hasHumanMsgId(source.msg_id));
}
function sameHumanMsgId(a, b) {
  return hasHumanMsgId(a) && hasHumanMsgId(b) && normalizeMsgId(a) === normalizeMsgId(b);
}
export function matchesSource(source, channel, msgId) {
  return source?.channel === channel && sameHumanMsgId(source?.msg_id, msgId);
}
export function taskForSource(items, channel, msgId) {
  return items.find(item => !isWorkerItem(item) && (matchesSource(item.from, channel, msgId) ||
    item.intake_messages?.some(message => matchesSource(message, channel, msgId))));
}
export function intakeSettings(config, roleConfig) {
  return { ...config.intake, ...config.defaults?.intake, ...roleConfig?.intake };
}
function itemDropCount(item) {
  if (Number.isInteger(item?.drop_count) && item.drop_count > 0)
    return item.drop_count;
  return item?.status === "dropped" ? 1 : 0;
}
function itemDeferCount(item) {
  return Number.isInteger(item?.defer_count) && item.defer_count > 0
    ? item.defer_count
    : 0;
}
// An item with an instruction file ("drive") is worked by a worker the ledger
// starts itself (drive.mjs). The field is optional and additive: items without
// it behave exactly as before, and older readers ignore it.
export const driven = (item) => item.drive !== undefined;
// Such an item counts as closed only with its record: a result address, or a
// verified owner message. Anything else is reopened by the next drive pass.
export const closedProperly = (item) =>
  ["done", "dropped"].includes(item.status) &&
  isObject(item.drive?.closed) &&
  ((item.drive.closed.by === "result" &&
    item.status === "done" &&
    oneLine(item.drive.closed.result)) ||
    (item.drive.closed.by === "owner" &&
      oneLine(item.drive.closed.msg_id) &&
      oneLine(item.drive.closed.author)));
function validDrive(drive) {
  return (
    isObject(drive) &&
    oneLine(drive.prompt) &&
    oneLine(drive.result_file) &&
    oneLine(drive.model) &&
    (drive.cwd === undefined || oneLine(drive.cwd)) &&
    (drive.run === null ||
      (isObject(drive.run) &&
        Number.isInteger(drive.run.attempts) &&
        drive.run.attempts >= 0 &&
        validDate(drive.run.started_at) &&
        (drive.run.ended_at === null || validDate(drive.run.ended_at)))) &&
    (drive.closed === null || isObject(drive.closed)) &&
    isObject(drive.alerts) &&
    Object.values(drive.alerts).every(validDate)
  );
}
function validWorkerItem(item, role) {
  if (
    item.kind !== "worker" ||
    item.role !== role ||
    (item.name !== undefined && !oneLine(item.name)) ||
    (item.parent !== null &&
      (item.parent === item.id ||
        typeof item.parent !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.parent))) ||
    (item.unit !== null && !validUnitName(item.unit)) ||
    !validToolName(item.tool) ||
    !["running", "done", "failed"].includes(item.status) ||
    !validDate(item.started) ||
    (item.status === "running" ? item.ended !== null : !validDate(item.ended)) ||
    (item.result !== null && !oneLine(item.result)) ||
    (item.status === "running"
      ? item.exit !== null
      : item.exit !== null && !Number.isInteger(item.exit)) ||
    (item.pid !== undefined && item.pid !== null && (!Number.isInteger(item.pid) || item.pid <= 0)) ||
    (item.start_token !== undefined && item.start_token !== null && !oneLine(item.start_token)) ||
    (item.log !== undefined && item.log !== null && !oneLine(item.log)) ||
    (item.cwd !== undefined && item.cwd !== null && !oneLine(item.cwd)) ||
    (item.reason !== undefined && item.reason !== null && !oneLine(item.reason)) ||
    (item.launch_pending !== undefined && typeof item.launch_pending !== "boolean") ||
    (item.initial_result !== undefined &&
      item.initial_result !== null &&
      (!isObject(item.initial_result) ||
        !Number.isInteger(item.initial_result.size) ||
        item.initial_result.size < 0 ||
        typeof item.initial_result.mtime_ns !== "string")) ||
    item.worker !== null ||
    item.drive !== undefined
  )
    return false;
  return true;
}
function validLease(lease) {
  if (lease === undefined || lease === null) return true;
  if (!isObject(lease)) return false;
  return (
    oneLine(lease.holder_session) &&
    validDate(lease.acquired_at) &&
    validDate(lease.heartbeat_at) &&
    Number.isInteger(lease.ttl_sec) &&
    lease.ttl_sec >= 60 &&
    lease.ttl_sec <= 86400 &&
    (lease.expired_at === undefined || lease.expired_at === null || validDate(lease.expired_at))
  );
}
function validCheckpoint(cp) {
  if (cp === undefined || cp === null) return true;
  if (!isObject(cp)) return false;
  return (
    oneLine(cp.step) &&
    cp.step.length <= 200 &&
    Array.isArray(cp.artifacts) &&
    cp.artifacts.length <= 20 &&
    cp.artifacts.every(oneLine) &&
    validDate(cp.updated_at)
  );
}
function clearTerminalTransientFields(item) {
  delete item.lease;
  delete item.interrupted_reason;
  delete item.interrupted_exit;
}
export function validateLedger(ledger, role) {
  if (
    !ledger ||
    ledger.version !== 1 ||
    ledger.role !== role ||
    !Array.isArray(ledger.items) ||
    !ledger.report ||
    !Number.isFinite(ledger.report.every_min) ||
    ledger.report.every_min < 0 ||
    typeof ledger.report.channel !== "string" ||
    (ledger.report.last_msg_id !== null &&
      typeof ledger.report.last_msg_id !== "string")
  )
    throw new Error("Invalid ledger schema");
  for (const field of ["day_every_min", "night_every_min"])
    if (ledger.report[field] !== undefined && (!Number.isFinite(ledger.report[field]) || ledger.report[field] <= 0)) throw new Error(`Invalid ${field}`);
  if (ledger.report.night_hours !== undefined && (!Array.isArray(ledger.report.night_hours) || ledger.report.night_hours.length !== 2 || !ledger.report.night_hours.every(Number.isInteger) || ledger.report.night_hours.some(hour => hour < 0 || hour > 23) || ledger.report.night_hours[0] === ledger.report.night_hours[1])) throw new Error("Invalid night_hours");
  if (ledger.report.timezone !== undefined) {
    try { new Intl.DateTimeFormat("en-US", { timeZone: ledger.report.timezone, hour: "2-digit", hourCycle: "h23" }); } catch { throw new Error(`Invalid timezone: ${ledger.report.timezone}`); }
  }
  const ids = new Set();
  for (const item of ledger.items) {
    safeName(item.id);
    if (item.group !== undefined) safeName(item.group);
    if (item.group_id !== undefined && item.group_id !== null) safeName(item.group_id);
    if (item.parent_id !== undefined && item.parent_id !== null) safeName(item.parent_id);
    const allowNullDue = item.schedule_type === "ongoing" || item.schedule_type === "undecided";
    const dueValid = item.due === null ? allowNullDue : validDate(item.due);
    if (
      ids.has(item.id) ||
      typeof item.title !== "string" ||
      !item.from ||
      typeof item.from.msg_id !== "string" ||
      typeof item.from.channel !== "string" ||
      typeof item.from.quote !== "string" ||
      typeof item.note !== "string" ||
      !dueValid ||
      (item.created_at !== undefined && !validDate(item.created_at)) ||
      (item.checked_at !== null && !validDate(item.checked_at))
    )
      throw new Error("Invalid ledger item");
    if (isWorkerItem(item)) {
      if (!validWorkerItem(item, role)) throw new Error("Invalid ledger item");
    } else if (
      (item.kind !== undefined && item.kind !== "task") ||
      !["waiting", "open", "in_progress", "waiting_human", "escalated_human", "interrupted", "review_pending", "done", "dropped"].includes(item.status) ||
      (item.schedule_type !== undefined && !["once", "ongoing", "recurring", "undecided"].includes(item.schedule_type)) ||
      (item.schedule_scope !== undefined && !["personal", "agent", "group"].includes(item.schedule_scope)) ||
      (item.next_run_at !== undefined && item.next_run_at !== null && !validDate(item.next_run_at)) ||
      (item.last_run_at !== undefined && item.last_run_at !== null && !validDate(item.last_run_at)) ||
      (item.run_count !== undefined && (!Number.isInteger(item.run_count) || item.run_count < 0)) ||
      (item.run_history !== undefined && !Array.isArray(item.run_history)) ||
      (item.recurrence !== undefined && item.recurrence !== null && !isObject(item.recurrence)) ||
      (item.regular_schedule_id !== undefined && item.regular_schedule_id !== null && !oneLine(item.regular_schedule_id)) ||
      (item.drop_count !== undefined &&
        (!Number.isInteger(item.drop_count) || item.drop_count < 0)) ||
      (item.drop_confirmation !== undefined && !(isObject(item.drop_confirmation) &&
        oneLine(item.drop_confirmation.author) && oneLine(item.drop_confirmation.channel) &&
        /^\d+$/.test(item.drop_confirmation.channel) && oneLine(item.drop_confirmation.msg_id) &&
        /^\d+$/.test(item.drop_confirmation.msg_id) && validDate(item.drop_confirmation.at))) ||
      (item.defer_count !== undefined &&
        (!Number.isInteger(item.defer_count) || item.defer_count < 0)) ||
      (item.human_msg_id !== undefined && !oneLine(item.human_msg_id)) ||
      (item.intake_messages !== undefined && (!Array.isArray(item.intake_messages) ||
        !item.intake_messages.every(e => oneLine(e?.channel) && oneLine(e.msg_id) && validDate(e.at) &&
          (e.pending === undefined || (oneLine(e.pending?.title) && validDate(e.pending.due)))))) ||
      (item.required_skills !== undefined && (!Array.isArray(item.required_skills) || !item.required_skills.every(oneLine))) ||
      (item.preflight_base !== undefined && !oneLine(item.preflight_base)) ||
      (item.verification_tier !== undefined && !oneLine(item.verification_tier)) ||
      (item.depends_on !== undefined && (!Array.isArray(item.depends_on) || !item.depends_on.every((d) => typeof d === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(d)))) ||
      (item.basis !== undefined && typeof item.basis !== "string") ||
      (item.origin_sha256 !== undefined && !oneLine(item.origin_sha256)) ||
      (item.wait_until !== undefined && !validDate(item.wait_until)) ||
      (item.recheck_at !== undefined && !validDate(item.recheck_at)) ||
      (item.request_ref !== undefined && !oneLine(item.request_ref)) ||
      (item.worker !== null &&
        (!item.worker ||
          typeof item.worker.done_file !== "string" ||
          typeof item.worker.name !== "string" ||
          typeof item.worker.result !== "string" ||
          (item.worker.unit !== undefined && item.worker.unit !== null && !validUnitName(item.worker.unit)) ||
          (item.worker.pid !== undefined && item.worker.pid !== null && (!Number.isInteger(item.worker.pid) || item.worker.pid <= 0)) ||
          (item.worker.start_token !== undefined && item.worker.start_token !== null && !oneLine(item.worker.start_token)) ||
          (item.worker.review_gated !== undefined && typeof item.worker.review_gated !== "boolean"))) ||
      !validLease(item.lease) ||
      !validCheckpoint(item.checkpoint) ||
      (item.interrupted_reason !== undefined && item.interrupted_reason !== null && !oneLine(item.interrupted_reason)) ||
      (item.interrupted_exit !== undefined && item.interrupted_exit !== null && !Number.isInteger(item.interrupted_exit)) ||
      (item.superseded_by !== undefined && item.superseded_by !== null && (item.superseded_by === item.id || typeof item.superseded_by !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(item.superseded_by))) ||
      (item.review_gated !== undefined && typeof item.review_gated !== "boolean") ||
      (item.completed_at !== undefined && item.completed_at !== null && !validDate(item.completed_at)) ||
      (driven(item) && !validDrive(item.drive))
    )
      throw new Error("Invalid ledger item");
    ids.add(item.id);
  }
  if (ledger.report.last_at !== null && !validDate(ledger.report.last_at))
    throw new Error("Invalid report date");
  return ledger;
}
function parseLedger(text, role) {
  return validateLedger(JSON.parse(text), role);
}
export async function readLedger(root, role, env = process.env) {
  return parseLedger(await readFile(ledgerPath(root, role, env), "utf8"), role);
}
export function readLedgerFileSync(file, role) {
  return parseLedger(readFileSync(file, "utf8"), role);
}

export function wakeHeader(items, { channel, msgId, cardId } = {}, nowMs) {
  const sourceKey = (item) => hasHumanMsgId(item.from?.msg_id)
    ? JSON.stringify([item.from.channel, normalizeMsgId(item.from.msg_id)])
    : item.id;
  const lastUpdate = (item) => [item.updated_at, item.checked_at, item.created_at, item.due]
    .map((date) => Date.parse(date)).find(Number.isFinite) ?? 0;
  const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const recent = items.filter((item) => !isWorkerItem(item))
    .sort((a, b) => lastUpdate(b) - lastUpdate(a) || byId(a, b));
  const matched = recent.find(item => cardId && item.id === cardId) ??
    (channel ? taskForSource(recent, channel, msgId) : recent.find(item => sameHumanMsgId(item.from?.msg_id, msgId)));
  const latest = recent.find((item) => ["open", "in_progress", "review_pending", "interrupted"].includes(item.status));
  const seen = new Set();
  const selected = [matched, latest].filter((item) => {
    if (!item || seen.has(sourceKey(item))) return false;
    seen.add(sourceKey(item));
    return true;
  });
  const overdue = recent.filter((item) =>
    ["open", "waiting_human"].includes(item.status) && Date.parse(item.due) < nowMs)
    .sort((a, b) => Date.parse(a.due) - Date.parse(b.due) || byId(a, b))
    .filter((item) => {
      const key = sourceKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const lines = [...selected, ...overdue.slice(0, 3)].map((item) => {
    const title = [...item.title.replace(/\s+/g, " ").trim()].slice(0, 80).join("");
    return `- ${item.id.slice(0, 8)} | ${item.status} | ${title} | ${item.due}`;
  });
  if (overdue.length > 3) lines.push(`외 ${overdue.length - 3}건`);
  if (!lines.length) lines.push("열린 업무 없음 — 이 글이 업무면 장부에 올릴 것");
  return ["[내 장부 먼저]", ...lines].join("\n");
}
export async function changeLedger(root, role, update, env = process.env) {
  await assertLedgerOwner(root);
  const file = ledgerPath(root, role, env);
  return withLock(file, async () => {
    let ledger;
    try {
      ledger = await readLedger(root, role, env);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      ledger = {
        version: 1,
        role,
        report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
        items: [],
      };
    }
    const result = await update(ledger);
    validateLedger(ledger, role);
    await atomicJson(file, ledger, { env });
    return result ?? ledger;
  });
}
const BOOLEAN_FLAGS = new Set([
  "dry",
  "dry-run",
  "apply",
  "all",
  "force",
  "json",
  "allow-drop-human",
  "include-recent",
  "resume",
  "block-external",
  "restore",
]);
export function parseArgs(args) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        opts[key] = true;
        if (key === "dry-run") opts.dry = true;
        continue;
      }
      // Bare `--require-review` means opted-in (`true`); an explicit
      // `--require-review false` still opts out.
      if (key === "require-review" && (!args[i + 1] || args[i + 1].startsWith("--"))) {
        opts[key] = "true";
        continue;
      }
      if (!args[i + 1] || args[i + 1].startsWith("--"))
        throw new Error(`Missing --${key} value`);
      opts[key] = args[++i];
    } else positional.push(args[i]);
  }
  return { opts, positional };
}

export function parseRequireReview(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim().toLowerCase();
  if (["true", "1", "yes", "y"].includes(text)) return true;
  if (["false", "0", "no", "n"].includes(text)) return false;
  throw new Error("Invalid --require-review (expected true/false)");
}
export async function notifyLedgerEvent(
  event,
  { config = {}, roleConfig, notifier, env = process.env, fetchImpl, sleep, warn = console.warn } = {},
) {
  const parts = [
    `[work-ledger] ${event.type} role=${event.role} item=${event.item_id} status=${event.status}`,
    event.reason ? `reason=${event.reason}` : "",
    event.unfinished_children?.length
      ? `unfinished_children=${event.unfinished_children.join(",")}`
      : "",
  ].filter(Boolean);
  const content = `${parts.join(" ")}\n${JSON.stringify(event)}`;
  const channelId =
    roleConfig?.report?.channel ||
    config.notify?.channelId ||
    config.notify?.channel ||
    env.ADK_WORK_LEDGER_NOTIFY_CHANNEL ||
    undefined;
  const providerType = config.provider?.type;
  const discordTokenEnv = config.notify?.tokenEnv || config.provider?.token_env || "DISCORD_BOT_TOKEN";
  const discordToken = env[discordTokenEnv] || env.DISCORD_BOT_TOKEN;
  const makePending = (reason) => ({
    type: event.type,
    at: event.at || new Date().toISOString(),
    reason,
    event,
  });
  let activeNotifier = notifier;
  if (!activeNotifier) {
    try {
      if (config.notify) {
        activeNotifier = createNotifier(config.notify, { token: discordToken, env, fetchImpl, sleep });
      } else if (providerType === "discord") {
        if (channelId && discordToken) {
          activeNotifier = createNotifier({ kind: "discord" }, { token: discordToken, env, fetchImpl, sleep });
        } else {
          return {
            sent: false,
            reason: "no-notify-target-configured",
            event,
            notify_pending: makePending("no-notify-target-configured"),
          };
        }
      } else if (channelId && env.NAIA_MESSENGER_URL && env.NAIA_MESSENGER_TOKEN) {
        activeNotifier = createNotifier({ kind: "messenger", channel: channelId }, { env, fetchImpl, sleep });
      } else if (channelId && discordToken) {
        activeNotifier = createNotifier({ kind: "discord" }, { token: discordToken, env, fetchImpl, sleep });
      } else {
        return {
          sent: false,
          reason: "no-notify-target-configured",
          event,
          notify_pending: makePending("no-notify-target-configured"),
        };
      }
    } catch (error) {
      warn(`notify: 설정 오류 (${error.message})`);
      return {
        sent: false,
        error: error.message,
        event,
        notify_pending: makePending(error.message),
      };
    }
  }
  try {
    const receipt = await activeNotifier.send({
      stage: event.type,
      channelId,
      content,
      event,
    });
    return { sent: true, receipt, event };
  } catch (error) {
    warn(`notify: 못 보냄 (${error.message})`);
    return {
      sent: false,
      error: error.message,
      event,
      notify_pending: makePending(error.message),
    };
  }
}
export async function main(args = process.argv.slice(2), { runner, unitProbe, pidProbe, now, clock = now === undefined ? Date.now : () => now, warn = console.warn, fetchImpl, env = process.env, sleep, freeGb, notifier } = {}) {
  const {
    opts: o,
    positional: [command, id],
  } = parseArgs(args);
  const root = path.resolve(o.root || process.cwd());
  if (command === "add" && isReservedLedgerStem(String(o.role ?? ""))) {
    throw new Error(`Reserved ledger stem cannot be used as a role: ${o.role}`);
  }
  if (command === "drive") {
    // One pass over every configured role: start workers for overdue items that carry an instruction.
    const { config: driveConfig, configFile } = await loadLedgerConfig({
      root,
      configPath: o.config,
      requireConfig: true,
      requireRole: false,
    });
    return (await import("./drive.mjs")).tick({ root, config: driveConfig, configPath: configFile, now: clock(), dry: o.dry === true, env, freeGb });
  }
  if (command === "reconcile") {
    const { config: recConfig, configFile } = await loadLedgerConfig({
      root,
      configPath: o.config,
      requireConfig: false,
      requireRole: false,
    });
    const { reconcileRoles } = await import("./reconcile.mjs");
    const recResult = await reconcileRoles({
      root,
      config: recConfig,
      role: o.role,
      all: o.all === true,
      dry: o.dry === true,
      now: clock(),
      runner,
      unitProbe,
      pidProbe,
      env,
    });
    if (!o.dry && recResult.roles.length > 0 && recConfig.due_timer?.enabled === true) {
      try {
        const { reconcileCurrent } = await import("./due-timer.mjs");
        const warnings = await reconcileCurrent({ root, config: recConfig, roles: recResult.roles, clock, runner, configPath: o.config ? configFile : undefined });
        for (const warning of warnings) warn(`timer: 못 걺 (${warning})`);
      } catch (error) { warn(`timer: 못 걺 (${error.message})`); }
    }
    return recResult;
  }
  if (command === "sweep-orphans") {
    const { config: sweepConfig, configFile } = await loadLedgerConfig({
      root,
      configPath: o.config,
      requireConfig: false,
      requireRole: false,
    });
    const { sweepOrphans } = await import("./reconcile.mjs");
    const dry = o.apply !== true;
    const overdueDays = o["overdue-days"] !== undefined ? Number(o["overdue-days"]) : 7;
    const minAgeHours = o["min-age-hours"] !== undefined ? Number(o["min-age-hours"]) : 24;
    if (!Number.isFinite(overdueDays) || overdueDays < 1) throw new Error("Invalid --overdue-days");
    if (!Number.isFinite(minAgeHours) || minAgeHours < 0) throw new Error("Invalid --min-age-hours");
    const sweepResult = await sweepOrphans({
      root,
      config: sweepConfig,
      role: o.role,
      all: o.all === true,
      dry,
      overdueDays,
      minAgeHours,
      allowDropHuman: o["allow-drop-human"] === true,
      includeRecent: o["include-recent"] === true,
      now: clock(),
      runner,
      unitProbe,
      pidProbe,
      env,
    });
    if (!dry && sweepResult.roles.length > 0 && sweepConfig.due_timer?.enabled === true) {
      try {
        const { reconcileCurrent } = await import("./due-timer.mjs");
        const warnings = await reconcileCurrent({ root, config: sweepConfig, roles: sweepResult.roles, clock, runner, configPath: o.config ? configFile : undefined });
        for (const warning of warnings) warn(`timer: 못 걺 (${warning})`);
      } catch (error) { warn(`timer: 못 걺 (${error.message})`); }
    }
    return sweepResult;
  }
  if (command === "work-ack-event") {
    const ackRole = safeName(o.role);
    const cardId = id || o.id;
    if (!cardId) throw new Error("work-ack-event requires a card <id> or --id");
    return workAckEvent({
      root,
      role: ackRole,
      cardId,
      eventKey: o["event-key"],
      env,
      now: clock(),
    });
  }
  const role = safeName(o.role);
  if (command === "list") {
    const l = await readLedger(root, role, env);
    return (
      l.items
        .map((i) => `${i.id} [${i.status}] ${i.due} ${i.title}`)
        .join("\n") || "(빈 장부)"
    );
  }
  const { configFile, config, roleConfig } = await loadLedgerConfig({
    root,
    configPath: o.config,
    role,
  });
  const instructed = Boolean(o.prompt || o["result-file"] || o.model);
  const drive =
    ["adopt", "start", "attach", "confirm"].includes(command) || (command === "add" && instructed)
      ? await import("./drive.mjs")
      : null;
  const find = (l) => {
    const item = l.items.find((i) => i.id === (id || o.id));
    if (!item) throw new Error("Unknown item");
    return item;
  };
  // Shared ledger dir for verdict receipts (`NAIA_WORK_LEDGER_DIR` aware).
  const ledgerDir = resolveWorkLedgerLocation(root, env).dir;
  // Shared terminal transition (review-receipt gate included for `done`).
  const close = (item, status, record, extra = {}) =>
    closeItem(item, status, record, { ledgerDir, role, now: clock(), ...extra });
  let ownerRecord, cancellation;
  const humanAck = normalizeMsgId(o["human-msg-id"]);
  let humanResult;
  if (command === "confirm") {
    if (!["done", "dropped"].includes(o.as ?? "dropped")) throw new Error("--as must be done or dropped");
    const target = find(await readLedger(root, role, env));
    if (!driven(target)) throw new Error("confirm requires an item with an instruction file");
    // The messenger is read before the ledger lock is taken.
    const proof = { config, item: target, channel: o.channel, msgId: o["msg-id"], fetchImpl, env, sleep };
    if ((o.as ?? "dropped") === "dropped" && humanInstructionSource(target)) {
      if (!closedProperly(target)) cancellation = await drive.verifyOwner({ ...proof, cancel: true });
    } else ownerRecord = await drive.verifyOwner(proof);
  } else if ((command === "done" || (command === "drop" && o.reason?.trim())) && o["human-msg-id"] !== undefined) {
    const target = find(await readLedger(root, role, env));
    const source = command === "done" ? target.from : humanInstructionSource(target);
    if (!isWorkerItem(target) && !driven(target) && target.status !== "done" &&
        source && (command === "done" || target.status !== "dropped")) {
      if (!hasHumanMsgId(humanAck) || sameHumanMsgId(humanAck, source.msg_id))
        throw new Error("--human-msg-id에는 원 지시와 다른 사람 확인 답글 번호가 필요합니다");
      const authors = configuredHumans(config, roleConfig);
      if (!Array.isArray(authors) || !authors.length) throw new Error("No configured humans for this role's --human-msg-id");
      const channel = o.channel ?? source.channel;
      const adapter = createAdapter(config.provider, { fetchImpl, env, sleep });
      const proof = { adapter, authors, item: target, channel, msgId: humanAck, ordinary: true };
      if (command === "drop") cancellation = await verifyCardCancellation(proof);
      else {
        const message = await verifyCardReply(proof);
        const direct = (roleConfig?.direct_channels ?? config.defaults?.direct_channels ?? config.direct_channels ?? []).includes(channel);
        const guildId = message.guild_id || roleConfig?.guild_id || config.defaults?.guild_id || config.guild_id;
        humanResult = adapter.messageUrl(channel, humanAck, { direct, guildId }) ?? `${channel}/${humanAck}`;
      }
    }
  }
  let startedItem;
  let escalationError = null;
  let notifyEvent = null;
  const result = await changeLedger(root, role, async (l) => {
    if (roleConfig?.report) {
      if (l.report.every_min === 0 && roleConfig.report.every_min !== undefined) l.report.every_min = roleConfig.report.every_min;
      if (!l.report.channel && roleConfig.report.channel) l.report.channel = roleConfig.report.channel;
      for (const field of ["day_every_min", "night_every_min", "night_hours", "timezone"])
        if (l.report[field] === undefined && roleConfig.report[field] !== undefined) l.report[field] = roleConfig.report[field];
    }
    if (command === "add") {
      const normalizedMsgId = normalizeMsgId(o["msg-id"]);
      if (!o.title || !validDate(o.due) || !o.channel || !normalizedMsgId)
        throw new Error(
          "add requires --title --due (UTC ISO) --channel --msg-id",
        );
      const received = taskForSource(l.items, o.channel, normalizedMsgId);
      if (received && (received.intake_messages || intakeSettings(config, roleConfig).enabled === true)) {
        if (instructed || o["worker-name"] || o["done-file"] || o.result || o["worker-step"] ||
            (o.id && o.id !== received.id)) {
          throw new Error(`Source already belongs to card ${received.id}. Use that card ID; use adopt to attach instructions.`);
        }
        return received.id;
      }
      if (hasHumanMsgId(normalizedMsgId)) {
        const sameMsgItems = l.items.filter((i) =>
          !isWorkerItem(i) && sameHumanMsgId(i.from?.msg_id, normalizedMsgId),
        );
        const totalDrops = sameMsgItems.reduce((sum, i) => sum + itemDropCount(i), 0);
        const totalDefers = sameMsgItems.reduce((sum, i) => sum + itemDeferCount(i), 0);
        if (
          sameMsgItems.some((i) => i.status === "escalated_human" || Boolean(i.human_msg_id)) ||
          totalDrops > MAX_HUMAN_DROPS ||
          totalDefers > MAX_HUMAN_DEFERS
        ) {
          throw new Error(
            `이미 사람에게 올림(escalated_human) 상태인 사람 지시이거나 취소·연기 상한을 넘긴 지시(msg_id=${normalizedMsgId})는 새 카드로 재생성할 수 없습니다`,
          );
        }
      }
      const itemId = safeName(o.id || randomUUID());
      const existing = l.items.find((i) => i.id === itemId);
      // `--restore` reopens a dropped card under the same id instead of
      // failing with "Duplicate id" (archived/dropped card recovery).
      if (existing && o.restore === true) {
        if (existing.status !== "dropped") throw new Error(`Only dropped cards can be restored (${itemId} is ${existing.status})`);
        existing.status = "open";
        existing.checked_at = new Date(clock()).toISOString();
        delete existing.drop_count;
        return itemId;
      }
      if (existing) throw new Error("Duplicate id");
      const workerStep = o["worker-step"] === undefined ? undefined : safeName(o["worker-step"]);
      if (workerStep === "review") throw new Error("Use worker-run --review-of to review a completed producer");
      if (
        (o["worker-name"] || o.result || o["done-file"]) &&
        !(o["worker-name"] && o.result && o["done-file"])
      )
        throw new Error("Worker requires --worker-name --result --done-file");
      const parentId = o["parent-id"] || o.parent ? safeName(o["parent-id"] || o.parent) : undefined;
      if (parentId === itemId) throw new Error("parent_id cannot equal item id");
      const requiredSkills = o["required-skills"] !== undefined
        ? String(o["required-skills"]).split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const dependsOn = o["depends-on"] !== undefined
        ? String(o["depends-on"]).split(",").map((s) => s.trim()).filter(Boolean).map(safeName)
        : [];
      const preflightBase = o["preflight-base"] !== undefined ? String(o["preflight-base"]).trim() : undefined;
      if (preflightBase !== undefined && !oneLine(preflightBase)) throw new Error("Invalid --preflight-base");
      const verificationTier = o["verification-tier"] !== undefined ? String(o["verification-tier"]).trim().toUpperCase() : undefined;
      if (verificationTier !== undefined && !oneLine(verificationTier)) throw new Error("Invalid --verification-tier");
      const basis = o.basis !== undefined ? String(o.basis).trim() : undefined;
      const originSha256 = o["origin-sha256"] !== undefined ? String(o["origin-sha256"]).trim() : undefined;
      if (originSha256 !== undefined && !oneLine(originSha256)) throw new Error("Invalid --origin-sha256");
      const cardKind = o["card-kind"] !== undefined ? String(o["card-kind"]).trim() : undefined;
      if (cardKind !== undefined && !["task_worker", "review_worker", "manual"].includes(cardKind)) {
        throw new Error("Invalid --card-kind (expected task_worker|review_worker|manual)");
      }
      const requireReview = parseRequireReview(o["require-review"]);
      const dependsScope = o["depends-scope"] !== undefined ? String(o["depends-scope"]).trim() : undefined;
      if (dependsScope !== undefined && !["p0", "full"].includes(dependsScope)) {
        throw new Error("Invalid --depends-scope (expected p0|full)");
      }
      const linkList = o.link !== undefined
        ? String(o.link).split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      for (const link of linkList) {
        if (!oneLine(link)) throw new Error("Invalid --link (expected single-line values)");
      }
      const priority = o.priority !== undefined ? String(o.priority).trim() : undefined;
      if (priority !== undefined && !oneLine(priority)) throw new Error("Invalid --priority");
      const intakeState = o["intake-state"] !== undefined ? String(o["intake-state"]).trim() : undefined;
      if (intakeState !== undefined && !oneLine(intakeState)) throw new Error("Invalid --intake-state");
      const card = {
        id: itemId,
        ...(roleConfig?.handoff ? { group: safeName(roleConfig.handoff.group) } : {}),
        ...(parentId ? { parent_id: parentId } : {}),
        title: o.title,
        from: { channel: o.channel, msg_id: normalizedMsgId, quote: o.quote || "" },
        ...(workerStep ? { worker_step: workerStep } : {}),
        ...(requiredSkills.length ? { required_skills: requiredSkills } : {}),
        ...(preflightBase ? { preflight_base: preflightBase } : {}),
        ...(verificationTier ? { verification_tier: verificationTier } : {}),
        ...(dependsOn.length ? { depends_on: dependsOn } : {}),
        ...(basis ? { basis } : {}),
        ...(originSha256 ? { origin_sha256: originSha256 } : {}),
        ...(cardKind ? { card_kind: cardKind } : {}),
        ...(requireReview !== undefined ? { require_review: requireReview } : {}),
        ...(dependsScope ? { depends_scope: dependsScope } : {}),
        ...(linkList.length ? { links: linkList } : {}),
        ...(priority ? { priority } : {}),
        ...(intakeState ? { intake_state: intakeState } : {}),
        ...(o["block-external"] === true ? { block_external: true } : {}),
        due: o.due,
        created_at: new Date(clock()).toISOString(),
        status: "open",
        worker: o["worker-name"]
          ? {
              name: o["worker-name"],
              result: o.result,
              done_file: o["done-file"],
            }
          : null,
        checked_at: null,
        note: o.note || "",
      };
      if (basis) await validateCardBasis(root, card);
      if (drive) card.drive = await drive.register({ root, config, role, ledger: l, opts: o, now: clock(), card });
      l.items.push(card);
      return itemId;
    }
    if (command === "report") {
      if (!o["msg-id"] || !o.channel)
        throw new Error("report requires --msg-id --channel");
      if (o["every-min"] !== undefined) {
        const n = Number(o["every-min"]);
        if (!Number.isFinite(n) || n < 0) throw new Error("Invalid every-min");
        l.report.every_min = n;
      }
      for (const [option, field] of [["day-every-min", "day_every_min"], ["night-every-min", "night_every_min"]]) {
        if (o[option] === undefined) continue;
        const n = Number(o[option]);
        if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${option}`);
        l.report[field] = n;
      }
      if (o["night-hours"] !== undefined) {
        const match = /^(\d+)-(\d+)$/.exec(o["night-hours"]);
        if (!match) throw new Error("Invalid night-hours; expected start-end");
        const hours = match.slice(1).map(Number);
        if (hours.some(hour => hour > 23) || hours[0] === hours[1]) throw new Error("Invalid night-hours");
        l.report.night_hours = hours;
      }
      if (o.timezone !== undefined) {
        try { new Intl.DateTimeFormat("en-US", { timeZone: o.timezone, hour: "2-digit", hourCycle: "h23" }); } catch { throw new Error(`Invalid timezone: ${o.timezone}`); }
        l.report.timezone = o.timezone;
      }
      l.report.channel = o.channel;
      l.report.last_msg_id = o["msg-id"];
      l.report.last_at = new Date().toISOString();
      return "보고 기록";
    }
    if (!["done", "drop", "touch", "due", "wait", "adopt", "start", "attach", "confirm", "lease", "heartbeat", "checkpoint", "work-ack-event"].includes(command))
      throw new Error("Commands: add due done drop wait touch report list adopt start attach confirm drive reconcile lease heartbeat checkpoint sweep-orphans work-ack-event");
    const item = find(l);
    if (isWorkerItem(item) && command !== "touch")
      throw new Error(`Worker run item (${item.id}) is managed by worker-run.mjs`);
    if (command === "lease") {
      if (item.status === "done" || item.status === "dropped") {
        const err = new Error(
          `ERR_TERMINAL_CARD_MONOTONIC: item ${item.id} is already closed (${item.status}) and cannot acquire lease`,
        );
        err.code = "ERR_TERMINAL_CARD_MONOTONIC";
        throw err;
      }
      const sid = o.session !== undefined ? String(o.session).trim() : "";
      if (!oneLine(sid)) throw new Error("lease requires --session <sid>");
      const ttl = o.ttl !== undefined ? Number(o.ttl) : 1800;
      if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86400)
        throw new Error("lease --ttl must be an integer between 60 and 86400");
      const at = new Date(clock()).toISOString();
      const acquiredAt =
        item.lease?.holder_session === sid && validDate(item.lease?.acquired_at)
          ? item.lease.acquired_at
          : at;
      item.lease = {
        holder_session: sid,
        acquired_at: acquiredAt,
        heartbeat_at: at,
        ttl_sec: ttl,
        expired_at: null,
      };
      if (item.status === "interrupted") {
        item.status = "open";
        delete item.interrupted_reason;
        delete item.interrupted_exit;
        item.checked_at = at;
        (item.events ??= []).push({
          type: "ledger.resumed",
          at,
          holder_session: sid,
        });
      }
      return item.id;
    }
    if (command === "heartbeat") {
      if (item.status === "done" || item.status === "dropped") {
        const err = new Error(
          `ERR_TERMINAL_CARD_MONOTONIC: item ${item.id} is already closed (${item.status}) and cannot heartbeat`,
        );
        err.code = "ERR_TERMINAL_CARD_MONOTONIC";
        throw err;
      }
      const sid = o.session !== undefined ? String(o.session).trim() : item.lease?.holder_session || "";
      if (!oneLine(sid)) throw new Error("heartbeat requires --session <sid>");
      const at = new Date(clock()).toISOString();
      const ttl = item.lease?.ttl_sec ?? 1800;
      item.lease = {
        holder_session: sid,
        acquired_at: item.lease?.acquired_at && validDate(item.lease.acquired_at) ? item.lease.acquired_at : at,
        heartbeat_at: at,
        ttl_sec: ttl,
        expired_at: null,
      };
      if (o.step !== undefined) {
        const step = String(o.step).trim();
        if (!oneLine(step) || step.length > 200) throw new Error("Invalid --step");
        const artifacts = o.artifacts !== undefined
          ? String(o.artifacts).split(",").map((s) => s.trim()).filter(Boolean)
          : (item.checkpoint?.artifacts ?? []);
        item.checkpoint = { step, artifacts: artifacts.slice(0, 20), updated_at: at };
      }
      return item.id;
    }
    if (command === "checkpoint") {
      if (item.status === "done" || item.status === "dropped") {
        const err = new Error(
          `ERR_TERMINAL_CARD_MONOTONIC: item ${item.id} is already closed (${item.status}) and cannot checkpoint`,
        );
        err.code = "ERR_TERMINAL_CARD_MONOTONIC";
        throw err;
      }
      const step = o.step !== undefined ? String(o.step).trim() : "";
      if (!oneLine(step) || step.length > 200) throw new Error("checkpoint requires --step <text> (<= 200 chars)");
      const at = new Date(clock()).toISOString();
      const artifacts = o.artifacts !== undefined
        ? String(o.artifacts).split(",").map((s) => s.trim()).filter(Boolean)
        : (item.checkpoint?.artifacts ?? []);
      item.checkpoint = { step, artifacts: artifacts.slice(0, 20), updated_at: at };
      return item.id;
    }
    if (command === "adopt") {
      if (driven(item)) throw new Error("Item already has an instruction file");
      if (item.status !== "open") throw new Error("adopt requires an open item");
      if (o["worker-step"] !== undefined && o["worker-step"] !== item.worker_step) throw new Error("The work step is set on the original card");
      item.drive = await drive.register({ root, config, role, ledger: l, opts: o, now: clock(), card: item });
      return item.id;
    }
    if (command === "start") {
      if (item.status === "interrupted") {
        item.status = "open";
        delete item.interrupted_reason;
        delete item.interrupted_exit;
      }
      const text = await drive.start({ root, config, configPath: configFile, role, item, ledger: l, now: clock(), env, freeGb });
      startedItem = item;
      return text;
    }
    if (command === "attach") return drive.attach(item, o.pid, clock(), { root, config, role });
    const UNFINISHED_CHILD_STATUSES = new Set([
      "waiting",
      "open",
      "in_progress",
      "running",
      "waiting_human",
      "escalated_human",
      "interrupted",
      "review_pending",
      "failed",
    ]);
    const findUnfinishedChildren = (parentItem) =>
      l.items.filter(
        (child) =>
          child.id !== parentItem.id &&
          (child.parent === parentItem.id || child.parent_id === parentItem.id) &&
          UNFINISHED_CHILD_STATUSES.has(child.status),
      );
    const assertNoUnfinishedChildren = (parentItem) => {
      const unfinished = findUnfinishedChildren(parentItem);
      if (o.force === true) return unfinished.map((c) => `${c.id}(${c.status})`);
      if (unfinished.length > 0) {
        const list = unfinished.map((c) => `${c.id}(${c.status})`).join(", ");
        const err = new Error(
          `ERR_UNFINISHED_CHILDREN: cannot close card ${parentItem.id} while child items remain unfinished: ${list}. Pass --force to override.`,
        );
        err.code = "ERR_UNFINISHED_CHILDREN";
        throw err;
      }
      return [];
    };
    const STRUCTURED_VERIFICATION_TIERS = new Set(["T2", "T3", "IT", "E2E"]);
    const assertPostworkVerification = async (targetItem, ledgerState, resultPathOrUrl) => {
      if (o.force === true || !targetItem.verification_tier) return;
      const tier = String(targetItem.verification_tier).trim().toUpperCase();
      if (!STRUCTURED_VERIFICATION_TIERS.has(tier)) return;
      const trackedId = targetItem.drive?.run?.worker_id;
      const passedWorker = ledgerState.items.find(
        (w) =>
          isWorkerItem(w) &&
          w.status === "done" &&
          w.postwork_gate?.passed === true &&
          (w.parent === targetItem.id || (trackedId && w.id === trackedId)),
      );
      if (passedWorker) return;
      if (typeof resultPathOrUrl === "string" && resultPathOrUrl && !/^https?:\/\//i.test(resultPathOrUrl)) {
        try {
          const body = await readFile(resultPathOrUrl, "utf8");
          const { hasStructuredVerificationEvidence } = await import("./worker-run.mjs");
          const workCwd = targetItem.drive?.cwd ? path.resolve(root, targetItem.drive.cwd) : root;
          if (hasStructuredVerificationEvidence(body, { workCwd })) return;
        } catch {
          // fall through to rejection
        }
      }
      const err = new Error(
        `ERR_POSTWORK_VERIFICATION_MISSING: card ${targetItem.id} (${tier}) requires structured verification evidence or a passed worker postwork_gate before closing. Pass --force to override.`,
      );
      err.code = "ERR_POSTWORK_VERIFICATION_MISSING";
      throw err;
    };
    if (command === "confirm") {
      if (!driven(item)) throw new Error("confirm requires an item with an instruction file");
      const targetStatus = o.as ?? "dropped";
      const source = humanInstructionSource(item);
      if (targetStatus === "dropped" && source) {
        if (closedProperly(item)) {
          if (item.status === "dropped" && item.drive.closed.by === "owner" &&
              item.drive.closed.channel === o.channel && item.drive.closed.msg_id === o["msg-id"]) return item.id;
          throw new Error("Item is already closed with different evidence");
        }
        if (!cancellation) throw new Error("A verified owner cancellation is required");
        cancellation.assertBound(item, l.items, source);
        ownerRecord = cancellation.record;
      }
      const unfinishedChildren =
        targetStatus === "done"
          ? assertNoUnfinishedChildren(item)
          : findUnfinishedChildren(item).map((c) => `${c.id}(${c.status})`);
      if (targetStatus === "done") {
        assertDependenciesDone(l, item, { force: o.force === true });
      }
      await close(item, targetStatus, { by: "owner", ...ownerRecord });
      if (o.reason) item.note = o.reason;
      if (targetStatus === "dropped") {
        notifyEvent = {
          type: "ledger.drop",
          role,
          item_id: item.id,
          title: item.title,
          status: "dropped",
          reason: o.reason?.trim() || "",
          forced: false,
          unfinished_children: unfinishedChildren,
          at: item.checked_at,
        };
      } else if (o.force === true) {
        notifyEvent = {
          type: "ledger.force_close",
          role,
          item_id: item.id,
          title: item.title,
          status: "done",
          reason: o.reason?.trim() || "",
          forced: true,
          unfinished_children: unfinishedChildren,
          at: item.checked_at,
        };
      }
      return item.id;
    }
    // An item with an instruction closes only on a result address or an owner confirmation.
    if (driven(item) && command === "drop")
      throw new Error("drop is not available for an item with an instruction file. Close with: done <id> --result <file or URL>, or confirm <id> --channel <id> --msg-id <id> (owner confirmation)");
    if (driven(item) && command === "done") {
      if ((item.drive.profiled || item.drive.run?.profile || item.preflight_base) && !(await import("./drive.mjs")).verifiedDriveResult(item, l, { root })) {
        throw new Error("A scheduled worker requires its successful terminal receipt");
      }
      const overriddenChildren = assertNoUnfinishedChildren(item);
      assertDependenciesDone(l, item, { force: o.force === true });
      if (o.force !== true) await validateCardBasis(root, item);
      const address = await resultAddress(root, o.result);
      await assertPostworkVerification(item, l, address);
      await close(item, "done", { by: "result", result: address });
      if (o.reason) item.note = o.reason;
      if (o.force === true) {
        notifyEvent = {
          type: "ledger.force_close",
          role,
          item_id: item.id,
          title: item.title,
          status: "done",
          reason: o.reason?.trim() || "",
          forced: true,
          unfinished_children: overriddenChildren,
          at: item.checked_at,
        };
      }
      return item.id;
    }
    // Its due time is what starts the worker, so a command cannot push it away.
    if (driven(item) && command === "due")
      throw new Error("due is not available for an item with an instruction file. Close it (done --result or confirm) and register the new due time as a new item");
    if (command === "drop" && !o.reason?.trim())
      throw new Error("drop requires --reason");
    if (command === "due") {
      if (!o.reason?.trim() || !validDate(o.due))
        throw new Error("due requires --reason and --due (UTC ISO)");
      if (item.status === "escalated_human")
        throw new Error(
          `사람에게 올림(escalated_human) 상태인 카드(${item.id})는 기한을 미룰 수 없습니다`,
        );
      if (item.status !== "open") throw new Error("due requires an open item");
      const isDefer = Date.parse(o.due) >= Date.parse(item.due);
      if (isDefer && hasHumanMsgId(item.from?.msg_id)) {
        const priorDefers = l.items
          .filter((i) => sameHumanMsgId(i.from?.msg_id, item.from.msg_id))
          .reduce((sum, i) => sum + itemDeferCount(i), 0);
        if (priorDefers >= MAX_HUMAN_DEFERS) {
          item.status = "escalated_human";
          item.defer_count = (item.defer_count ?? 0) + 1;
          item.checked_at = new Date(clock()).toISOString();
          item.note = `사람에게 올림 (기한 미룸 ${priorDefers + 1}회 거절): ${o.reason.trim()}`;
          escalationError = new Error(
            `사람 지시 카드(${item.id}, msg_id=${normalizeMsgId(item.from.msg_id)})는 기한 미룸 ${MAX_HUMAN_DEFERS}회를 넘어 거절되었으며 사람에게 올림(escalated_human) 상태로 전환되었습니다`,
          );
          return item.id;
        }
      }
      item.due = o.due;
      if (item.due_assumed === true) delete item.due_assumed;
      if (isDefer) item.defer_count = (item.defer_count ?? 0) + 1;
    } else if (command === "wait") {
      if (["done", "dropped"].includes(item.status)) {
        const err = new Error(
          `ERR_TERMINAL_CARD_MONOTONIC: item ${item.id} is already closed (${item.status}) and cannot transition to waiting_human`,
        );
        err.code = "ERR_TERMINAL_CARD_MONOTONIC";
        throw err;
      }
      if (item.status === "escalated_human") {
        throw new Error(`사람에게 올림(escalated_human) 상태인 카드(${item.id})는 waiting_human으로 전환할 수 없습니다`);
      }
      const recheckAt = o["recheck-at"] ?? o.until;
      if (o["recheck-at"] !== undefined && o.until !== undefined && o["recheck-at"] !== o.until) {
        throw new Error("wait --until and --recheck-at must match when both are provided");
      }
      if (recheckAt !== undefined && !validDate(recheckAt)) {
        throw new Error("wait requires valid --until / --recheck-at (UTC ISO)");
      }
      const requestRef = o["request-ref"] !== undefined ? String(o["request-ref"]).trim() : undefined;
      if (requestRef !== undefined && !oneLine(requestRef)) {
        throw new Error("wait requires non-empty single-line --request-ref");
      }
      const at = new Date(clock()).toISOString();
      item.status = "waiting_human";
      item.checked_at = at;
      if (recheckAt !== undefined) {
        item.wait_until = recheckAt;
        item.recheck_at = recheckAt;
      }
      if (requestRef !== undefined) {
        item.request_ref = requestRef;
      }
      const waitEvent = {
        type: "ledger.wait",
        at,
        status: "waiting_human",
        ...(o.reason?.trim() ? { reason: o.reason.trim() } : {}),
        ...(recheckAt !== undefined ? { until: recheckAt, recheck_at: recheckAt } : {}),
        ...(requestRef !== undefined ? { request_ref: requestRef } : {}),
      };
      (item.events ??= []).push(waitEvent);
      notifyEvent = {
        type: "ledger.wait",
        role,
        item_id: item.id,
        title: item.title,
        status: "waiting_human",
        reason: o.reason?.trim() || "",
        ...(recheckAt !== undefined ? { until: recheckAt, recheck_at: recheckAt } : {}),
        ...(requestRef !== undefined ? { request_ref: requestRef } : {}),
        at,
      };
    } else if (command === "touch") item.checked_at = new Date().toISOString();
    else if (command === "drop") {
      const currentDrops =
        item.drop_count ?? (item.status === "dropped" ? 1 : 0);
      const source = humanInstructionSource(item);
      if (item.status === "done") {
        const err = new Error(
          `ERR_TERMINAL_CARD_MONOTONIC: item ${item.id} is already closed (done) and cannot transition to dropped`,
        );
        err.code = "ERR_TERMINAL_CARD_MONOTONIC";
        throw err;
      }
      if (source) {
        if (item.status === "dropped") {
          if (item.drop_confirmation?.msg_id === humanAck &&
              item.drop_confirmation.channel === (o.channel ?? source.channel)) return item.id;
          throw new Error("Item is already closed with different evidence");
        }
        if (!cancellation) throw new Error("Dropping a human instruction requires --human-msg-id <explicit cancellation ID>");
        cancellation.assertBound(item, l.items, source);
        if (item.status === "escalated_human")
          throw new Error(`사람에게 올림(escalated_human) 상태인 카드(${item.id})는 중단할 수 없습니다`);
        const priorDrops = l.items
          .filter((i) => sameHumanMsgId(humanInstructionSource(i)?.msg_id, source.msg_id))
          .reduce((sum, i) => sum + itemDropCount(i), 0);
        if (priorDrops >= MAX_HUMAN_DROPS) {
          item.status = "escalated_human";
          item.drop_count = currentDrops + 1;
          item.checked_at = new Date(clock()).toISOString();
          item.note = `사람에게 올림 (drop ${priorDrops + 1}회 거절): ${o.reason.trim()}`;
          escalationError = new Error(
            `사람 지시 카드(${item.id}, msg_id=${normalizeMsgId(source.msg_id)})는 drop ${MAX_HUMAN_DROPS}회를 넘어 거절되었으며 사람에게 올림(escalated_human) 상태로 전환되었습니다`,
          );
          return item.id;
        }
        item.checked_at = new Date(clock()).toISOString();
        item.drop_confirmation = { ...cancellation.record, at: item.checked_at };
      }
      const unfinishedChildren = findUnfinishedChildren(item).map((c) => `${c.id}(${c.status})`);
      item.status = "dropped";
      item.drop_count = currentDrops + 1;
      clearTerminalTransientFields(item);
      notifyEvent = {
        type: "ledger.drop",
        role,
        item_id: item.id,
        title: item.title,
        status: "dropped",
        reason: o.reason?.trim() || "",
        forced: false,
        unfinished_children: unfinishedChildren,
        at: new Date(clock()).toISOString(),
      };
    } else {
      if (item.status === "dropped") {
        if (item.drop_confirmation)
          throw new Error("Item is already closed by a verified cancellation");
        const err = new Error(
          `ERR_TERMINAL_CARD_MONOTONIC: item ${item.id} is already closed (dropped) and cannot transition to done`,
        );
        err.code = "ERR_TERMINAL_CARD_MONOTONIC";
        throw err;
      }
      if (item.status === "done") {
        if ((o.result !== undefined && item.result !== o.result && item.result !== path.resolve(root, o.result)) ||
            (o["human-msg-id"] !== undefined && item.human_msg_id !== humanAck))
          throw new Error("Item is already closed with different evidence");
        return item.id;
      }
      const overriddenChildren = assertNoUnfinishedChildren(item);
      assertDependenciesDone(l, item, { force: o.force === true });
      if (o.force !== true) await validateCardBasis(root, item);
      if (item.status === "escalated_human" && !humanResult)
        throw new Error(`사람에게 올림(escalated_human) 상태인 카드(${item.id})를 닫으려면 --human-msg-id <확인 답글 ID>가 필요합니다`);
      if (o.result === undefined && !humanResult)
        throw new Error("done requires --result <file or URL> or --human-msg-id <confirmation ID>");
      const resolvedResult = o.result === undefined ? humanResult : await resultAddress(root, o.result);
      await assertPostworkVerification(item, l, resolvedResult);
      // `task_worker` + `require_review === true` needs a verified verdict
      // receipt: without one this throws REVIEW_REQUIRED (non-zero exit).
      await assertReviewReceiptForDone({ ledgerDir, role, card: item, env, fetchImpl: o.fetchImpl, verifyLiveP0Approval: o.verifyLiveP0Approval });
      item.result = resolvedResult;
      if (humanResult) item.human_msg_id = humanAck;
      else delete item.human_msg_id;
      if (item.status === "dropped" && item.drop_count === undefined) {
        item.drop_count = 1;
      }
      item.status = "done";
      item.completed_at = new Date(clock()).toISOString();
      item.checked_at = item.completed_at;
      clearTerminalTransientFields(item);
      if (o.force === true) {
        notifyEvent = {
          type: "ledger.force_close",
          role,
          item_id: item.id,
          title: item.title,
          status: "done",
          reason: o.reason?.trim() || "",
          forced: true,
          unfinished_children: overriddenChildren,
          at: item.completed_at,
        };
      }
    }
    if (o.reason) item.note = o.reason;
    return item.id;
  }, env).catch((error) => {
    // A worker whose run could not be recorded would be started a second time.
    if (startedItem) try { process.kill(-startedItem.drive.run.pid, "SIGKILL"); } catch { /* already gone */ }
    throw error;
  });
  if (["add", "due", "wait", "done", "drop", "confirm", "lease"].includes(command) && config.due_timer?.enabled === true) {
    try {
      const { reconcileCurrent } = await import("./due-timer.mjs");
      const warnings = await reconcileCurrent({ root, config, roles: [role], clock, runner, configPath: o.config ? configFile : undefined });
      for (const warning of warnings) warn(`timer: 못 걺 (${warning})`);
    } catch (error) { warn(`timer: 못 걺 (${error.message})`); }
  }
  if (notifyEvent) {
    const notifyResult = await notifyLedgerEvent(notifyEvent, { config, roleConfig, notifier, env, fetchImpl, sleep, warn });
    if (!notifyResult?.sent) {
      const pendingEntry = notifyResult?.notify_pending ?? {
        type: notifyEvent.type,
        at: notifyEvent.at || new Date(clock()).toISOString(),
        reason: notifyResult?.error || notifyResult?.reason || "notify-failed",
        event: notifyEvent,
      };
      await changeLedger(root, role, (l) => {
        const target = l.items.find((i) => i.id === notifyEvent.item_id);
        if (!target) return;
        (target.notify_pending ??= []).push(pendingEntry);
      }, env).catch((err) => {
        warn(`notify_pending 기록 실패: ${err.message}`);
      });
    }
  }
  if (escalationError) throw escalationError;
  return result;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
)
  main()
    .then(async (value) => {
      const { opts, positional } = parseArgs(process.argv.slice(2));
      if (positional[0] === "add" && validDate(opts.due)) {
        console.error(`지금부터 ${Math.round((Date.parse(opts.due) - Date.now()) / 60000)}분 뒤`);
        // Flush queued diagnostics before the ID when the shell merges stderr and stdout.
        await new Promise(resolve => process.stderr.write("", resolve));
      }
      console.log(typeof value === "string" ? value : JSON.stringify(value));
      if (["drive", "reconcile", "sweep-orphans"].includes(positional[0]) && value?.errors?.length) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
