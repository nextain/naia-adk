#!/usr/bin/env node
/**
 * pipeline-core.mjs - deterministic upstream pipeline engine core.
 *
 * Single Engine for the OSS-clean upstream pipeline under `scripts/pipeline/`.
 * All defaults are English. Localized aliases (e.g. Korean brief headers or
 * verdict spellings) are loaded ONLY from an optional external JSON file
 * pointed to by `NAIA_PIPELINE_ALIASES_FILE` and never hardcoded here.
 *
 * Covered contracts (Stage A design, Phase 1 + Section 5):
 *  - v2 brief parsing, 4-stage contract, hash boundaries, deploy env binding
 *  - BLOCKER / IMPL_NOTE severity split + verdict adjudication
 *  - MAX_DESIGN_ROUNDS + diminishing-returns convergence breaker
 *  - Round-2 (r2) scope lock
 *  - Generation / round / attempt tracking (`rv-<slug>-g<gen>-r<1|2>-a<att>`)
 *  - Read-only design snapshots + design_sha256 / origin_sha256 binding
 *  - Fixed-length receipts (`rcpt-<sha24>.json`, 34B final, <=80B temp)
 *  - Two-layer secret redaction (`sanitizeData`)
 *
 * Verdict vocabulary: `result: done|failed|blocked`, `verdict: PASS|FAIL`.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RESULT_DONE = 'done';
export const RESULT_FAILED = 'failed';
export const RESULT_BLOCKED = 'blocked';

export const VERDICT_PASS = 'PASS';
export const VERDICT_FAIL = 'FAIL';

export const MAX_DESIGN_ROUNDS_DEFAULT = 3;
export const ORIGIN_DOC_MAX_BYTES = 20480;
export const RECEIPT_KEY_PREFIX = 'rcpt-';
export const RECEIPT_KEY_HEX_LEN = 24;
export const ATOMIC_TEMP_MAX_BYTES = 80;

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/** sha256 hex digest of a string or Buffer. */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Deterministic receipt filename: `rcpt-<sha24>.json` (34 bytes total). */
export function receiptKey(role, cardId, attemptId) {
  const digest = sha256Hex(`${role}:${cardId}:${attemptId}`).slice(0, RECEIPT_KEY_HEX_LEN);
  return `${RECEIPT_KEY_PREFIX}${digest}.json`;
}

/**
 * Crash-safe temp file name for atomic JSON writes.
 * Stays well under NAME_MAX (<= 80 bytes) even for very long card IDs,
 * because the key material is always a fixed-length hash.
 */
export function atomicTempName(finalPath) {
  const base = `${path.basename(finalPath)}.tmp-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  if (Buffer.byteLength(base, 'utf8') > ATOMIC_TEMP_MAX_BYTES) {
    return `.tmp-${randomUUID().replace(/-/g, '')}`;
  }
  return base;
}

/** Atomically write JSON: temp file + fsync + rename. Returns the final path. */
export function atomicWriteJson(finalPath, obj, { mode = 0o660 } = {}) {
  const dir = path.dirname(finalPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, atomicTempName(finalPath));
  fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, { mode });
  fs.chmodSync(tmpPath, mode);
  const fd = fs.openSync(tmpPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, finalPath);
  return finalPath;
}

/**
 * Mutual-exclusion lock via atomic directory creation.
 * Runs `fn()` while holding `<lockPath>` (a directory), always releasing it.
 * Throws `LOCK_BUSY` when the lock cannot be acquired within `timeoutMs`.
 */
export function withLock(lockPath, fn, { timeoutMs = 30000, pollMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockPath);
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        const busy = new Error(`lock busy: ${lockPath}`);
        busy.code = 'LOCK_BUSY';
        throw busy;
      }
      const end = Date.now() + pollMs;
      while (Date.now() < end) { /* minimal backoff sleep */ }
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Aliases (external JSON only - never hardcoded localized strings)
// ---------------------------------------------------------------------------

/**
 * Alias file schema (all fields optional):
 * {
 *   "headers": { "<canonical>": ["<alias>", ...] },
 *   "verdict_pass": ["PASS", ...],
 *   "verdict_fail": ["FAIL", ...],
 *   "blocker": ["BLOCKER", ...],
 *   "impl_note": ["IMPL_NOTE", ...]
 * }
 */
export function loadAliases(filePath = process.env.NAIA_PIPELINE_ALIASES_FILE) {
  const empty = { headers: {}, verdict_pass: [], verdict_fail: [], blocker: [], impl_note: [] };
  if (!filePath) return empty;
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return empty;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  return {
    headers: parsed?.headers && typeof parsed.headers === 'object' ? parsed.headers : {},
    verdict_pass: Array.isArray(parsed?.verdict_pass) ? parsed.verdict_pass : [],
    verdict_fail: Array.isArray(parsed?.verdict_fail) ? parsed.verdict_fail : [],
    blocker: Array.isArray(parsed?.blocker) ? parsed.blocker : [],
    impl_note: Array.isArray(parsed?.impl_note) ? parsed.impl_note : [],
  };
}

/** Map a raw header name to its canonical English form via the alias table. */
export function normalizeHeaderName(name, aliases = loadAliases()) {
  const needle = String(name).trim().toLowerCase();
  for (const [canonical, list] of Object.entries(aliases.headers ?? {})) {
    if (String(canonical).toLowerCase() === needle) return canonical;
    if (Array.isArray(list) && list.some((a) => String(a).trim().toLowerCase() === needle)) {
      return canonical;
    }
  }
  return String(name).trim().toLowerCase();
}

/** Map a raw verdict token to PASS / FAIL / null via canonical + alias lists. */
export function normalizeVerdictValue(value, aliases = loadAliases()) {
  const needle = String(value).trim();
  const upper = needle.toUpperCase();
  if (upper === VERDICT_PASS || (aliases.verdict_pass ?? []).includes(needle)) return VERDICT_PASS;
  if (upper === VERDICT_FAIL || (aliases.verdict_fail ?? []).includes(needle)) return VERDICT_FAIL;
  return null;
}

function includesTag(line, canonical, aliasList) {
  const tagRe = new RegExp(`\\[${canonical}\\]`, 'i');
  if (tagRe.test(line)) return true;
  return (aliasList ?? []).some((alias) => line.includes(`[${alias}]`));
}

// ---------------------------------------------------------------------------
// Brief parsing (format v2)
// ---------------------------------------------------------------------------

const STAGES = new Set(['design', 'impl', 'fix', 'deploy']);

function parseHeaderBlock(text) {
  const headers = {};
  const order = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) break;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key) continue;
    headers[key] = value;
    order.push(key);
  }
  return { headers, order };
}

/**
 * Parse a v2 pipeline brief. Required headers: `format: v2`,
 * `stage: design|impl|fix|deploy`, `origin: <source>`.
 * Stage extras: design -> `importance: normal|high`; impl -> `design: <ref>`;
 * fix -> `analysis: <text>`; deploy -> `env`, `commit`, `source_work`, `runner`
 * (plus `plan_id`, `step_id`, `approval_code` for `env: prod`).
 * Returns `{ ok: true, brief }` or `{ ok: false, errors: [...] }`.
 */
export function parseBrief(text, { aliases = loadAliases() } = {}) {
  const { headers } = parseHeaderBlock(text);
  const canon = {};
  for (const [k, v] of Object.entries(headers)) canon[normalizeHeaderName(k, aliases)] = v;
  const errors = [];
  if (canon.format !== 'v2') errors.push('missing or invalid header: format: v2 is required');
  if (!STAGES.has(canon.stage)) errors.push('missing or invalid header: stage must be design|impl|fix|deploy');
  if (!canon.origin) errors.push('missing header: origin is required');
  if (errors.length > 0) return { ok: false, errors };
  const brief = { format: 'v2', stage: canon.stage, origin: canon.origin, headers: canon };
  if (brief.stage === 'design') {
    if (!['normal', 'high'].includes(canon.importance)) {
      return { ok: false, errors: ['stage: design requires importance: normal|high'] };
    }
    brief.importance = canon.importance;
  }
  if (brief.stage === 'impl') {
    if (!canon.design) return { ok: false, errors: ['stage: impl requires design: <origin-ref>'] };
    brief.design = canon.design;
  }
  if (brief.stage === 'fix') {
    if (!canon.analysis) return { ok: false, errors: ['stage: fix requires analysis: <existing-behavior-analysis>'] };
    brief.analysis = canon.analysis;
  }
  if (brief.stage === 'deploy') {
    for (const key of ['env', 'commit', 'source_work', 'runner']) {
      if (!canon[key]) errors.push(`stage: deploy requires header: ${key}`);
    }
    if (errors.length > 0) return { ok: false, errors };
    if (!/^[0-9a-f]{40}$/.test(canon.commit)) {
      return { ok: false, errors: ['stage: deploy requires commit: <40-hex-sha>'] };
    }
    brief.env = canon.env;
    brief.commit = canon.commit;
    brief.source_work = canon.source_work;
    brief.runner = canon.runner;
    if (canon.env === 'prod') {
      for (const key of ['plan_id', 'step_id', 'approval_code']) {
        if (!canon[key]) errors.push(`stage: deploy env: prod requires header: ${key}`);
      }
      if (errors.length > 0) return { ok: false, errors };
      brief.plan_id = canon.plan_id;
      brief.step_id = canon.step_id;
      brief.approval_code = canon.approval_code;
    }
  }
  return { ok: true, brief };
}

// ---------------------------------------------------------------------------
// Review verdicts: BLOCKER / IMPL_NOTE split, r2 scope lock
// ---------------------------------------------------------------------------

/**
 * Parse a reviewer output document. The first non-empty line must be
 * `verdict: PASS` or `verdict: FAIL` (or a configured alias spelling).
 * Findings use `[BLOCKER]` (architecture contradiction, security/ACL breach,
 * data loss, impossible runtime boundary, external contract conflict) or
 * `[IMPL_NOTE]` (non-blocking code-level detail) tags.
 */
export function parseVerdict(text, { aliases = loadAliases() } = {}) {
  const lines = String(text).split('\n');
  let verdict = null;
  let verdictLine = 0;
  const blockers = [];
  const implNotes = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (verdict === null) {
      // Accept a verdict token on one of the first lines (canonical or alias).
      const m = line.match(/^(verdict|result)\s*:\s*(.+)$/i) ?? line.match(/^(.+?)\s*[:]\s*(.+)$/);
      const value = (m?.[2] ?? '').trim();
      const norm = value ? normalizeVerdictValue(value, aliases) : null;
      if (norm !== null && (i < 3 || /verdict/i.test(line))) {
        verdict = norm;
        verdictLine = i + 1;
        continue;
      }
    }
    if (includesTag(lines[i], 'BLOCKER', aliases.blocker)) blockers.push(lines[i].trim());
    else if (includesTag(lines[i], 'IMPL_NOTE', aliases.impl_note)) implNotes.push(lines[i].trim());
  }
  return { verdict, verdictLine, blockers, implNotes };
}

/**
 * CEO loop-breaker 1 - strict severity split.
 * `stage: design` FAIL is allowed ONLY when at least one BLOCKER exists.
 * With zero BLOCKERs the review passes and IMPL_NOTEs are forwarded to the
 * implementation brief / test checklist instead of blocking the design.
 */
export function adjudicateDesignVerdict(parsed) {
  const blockers = parsed.blockers ?? [];
  const implNotes = parsed.implNotes ?? [];
  if (parsed.verdict === null || parsed.verdict === undefined) {
    return { verdict: VERDICT_FAIL, blockers, forwardedNotes: implNotes, reason: 'missing_verdict' };
  }
  if (blockers.length > 0) {
    return { verdict: VERDICT_FAIL, blockers, forwardedNotes: implNotes, reason: 'blocker_present' };
  }
  return { verdict: VERDICT_PASS, blockers: [], forwardedNotes: implNotes, reason: 'no_blocker' };
}

/**
 * CEO loop-breaker 3 - round-2 scope lock.
 * The r2 reviewer may only FAIL on BLOCKERs within the r1 scope
 * (BLOCKER already raised in r1, or an r1-fix consistency break).
 * Novel speculative findings are demoted to IMPL_NOTE and never FAIL.
 *
 * `findings`: [{ id, severity: 'BLOCKER'|'IMPL_NOTE', inR1Scope: boolean }]
 */
export function checkR2Scope({ r1FixConsistent = true, findings = [] } = {}) {
  const blockers = [];
  const implNotes = [];
  const demoted = [];
  for (const f of findings) {
    if (f.severity === 'BLOCKER' && f.inR1Scope === true) {
      blockers.push(f);
    } else if (f.severity === 'BLOCKER') {
      demoted.push(f);
      implNotes.push({ ...f, severity: 'IMPL_NOTE', demotedFrom: 'BLOCKER' });
    } else {
      implNotes.push(f);
    }
  }
  if (!r1FixConsistent) {
    return { verdict: VERDICT_FAIL, blockers, implNotes, demoted, reason: 'r1_fix_inconsistent' };
  }
  if (blockers.length > 0) {
    return { verdict: VERDICT_FAIL, blockers, implNotes, demoted, reason: 'r1_scope_blocker' };
  }
  return { verdict: VERDICT_PASS, blockers: [], implNotes, demoted, reason: 'r2_locked' };
}

// ---------------------------------------------------------------------------
// Design review state machine (2 consecutive clean PASS + loop-breaker 2)
// ---------------------------------------------------------------------------

const REVIEW_DIR_RE = /^rv-(.+)-g(\d+)-r([12])-a(\d+)$/;

/** Build a deterministic review attempt directory name. */
export function reviewDirName(slug, generation, round, attempt) {
  return `rv-${slug}-g${generation}-r${round}-a${attempt}`;
}

/** Parse a review directory name back into its coordinates (null if alien). */
export function parseReviewDir(name) {
  const match = REVIEW_DIR_RE.exec(String(name).trim());
  if (!match) return null;
  return { slug: match[1], generation: Number(match[2]), round: Number(match[3]), attempt: Number(match[4]) };
}

/** Configured design-round ceiling (`NAIA_MAX_DESIGN_ROUNDS`, default 3). */
export function maxDesignRounds() {
  const raw = process.env.NAIA_MAX_DESIGN_ROUNDS;
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < 1) return MAX_DESIGN_ROUNDS_DEFAULT;
  return n;
}

/**
 * CEO loop-breaker 2 - MAX_DESIGN_ROUNDS + diminishing-returns breaker.
 * Halts Markdown revision looping and escalates to the owner with a 1-line
 * summary plus the forwarded IMPL_NOTE list, instead of spawning new rounds.
 */
export function evaluateDesignLoop({
  generation,
  recentResidualCounts = [],
  implNotes = [],
  maxRounds = maxDesignRounds(),
} = {}) {
  const forwardedNotes = [...implNotes];
  if (generation > maxRounds) {
    return {
      decision: 'escalate',
      state: 'design_loop_capped',
      summary: `design loop capped at generation ${generation} (max ${maxRounds}); escalate to owner`,
      forwardedNotes,
      reason: 'max_rounds_exceeded',
    };
  }
  const tail = recentResidualCounts.slice(-2);
  if (tail.length === 2 && tail.every((n) => Number.isInteger(n) && n <= 2)) {
    return {
      decision: 'escalate',
      state: 'design_loop_capped',
      summary: `design findings converged to <= 2 non-architectural residuals over 2 rounds; escalate to owner`,
      forwardedNotes,
      reason: 'diminishing_returns',
    };
  }
  return { decision: 'continue', state: 'in_review', summary: '', forwardedNotes, reason: 'rounds_remain' };
}

/** Freeze a design snapshot read-only (dir 0555, files 0444). */
export function freezeSnapshot(snapshotDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(snapshotDir);
  for (const file of files) fs.chmodSync(file, 0o444);
  fs.chmodSync(snapshotDir, 0o555);
  return { dir: snapshotDir, files, dirMode: 0o555, fileMode: 0o444 };
}

// ---------------------------------------------------------------------------
// Hash-bound pass pointers (design_sha256 + origin_sha256)
// ---------------------------------------------------------------------------

/** `origin_sha256` for ax/discord: sha256 of the canonical ORIGIN-FULL doc. */
export function computeOriginSha256(canonicalDoc) {
  return sha256Hex(canonicalDoc);
}

/** Fingerprint for `internal` origins (hashes only - never raw secrets). */
export function fingerprintInternal({ rawBriefBytes, basisFiles = [] }) {
  const briefRawSha256 = sha256Hex(rawBriefBytes);
  const sorted = [...basisFiles].sort((a, b) => (a.relpath < b.relpath ? -1 : a.relpath > b.relpath ? 1 : 0));
  const basisH = createHash('sha256');
  for (const f of sorted) {
    basisH.update(f.relpath, 'utf8');
    basisH.update('\0', 'utf8');
    basisH.update(typeof f.bytes === 'string' ? Buffer.from(f.bytes, 'utf8') : f.bytes);
    basisH.update('\0', 'utf8');
  }
  const basisRawSha256 = basisH.digest('hex');
  const originSha256 = sha256Hex(`${briefRawSha256}\0${basisRawSha256}`);
  return { brief_raw_sha256: briefRawSha256, basis_raw_sha256: basisRawSha256, origin_sha256: originSha256 };
}

/** `design_sha256`: bound to (origin_sha256, design docs, RESULT.md). */
export function computeDesignSha256({ originSha256, designDocs = [], resultMd = '' }) {
  const sorted = [...designDocs].sort((a, b) => (a.relpath < b.relpath ? -1 : a.relpath > b.relpath ? 1 : 0));
  const h = createHash('sha256');
  h.update(originSha256, 'utf8');
  h.update('\0', 'utf8');
  for (const f of sorted) {
    h.update(f.relpath, 'utf8');
    h.update('\0', 'utf8');
    h.update(typeof f.bytes === 'string' ? Buffer.from(f.bytes, 'utf8') : f.bytes);
    h.update('\0', 'utf8');
  }
  h.update(typeof resultMd === 'string' ? Buffer.from(resultMd, 'utf8') : resultMd);
  return h.digest('hex');
}

/**
 * Validate a stored clean-design pass against live state.
 * Unrelated code commits keep PASS (they do not move live_design_sha256);
 * a design-doc or origin edit revokes the pass and blocks implementation.
 */
export function checkDesignBinding({ storedDesignSha256, storedOriginSha256, liveDesignSha256, liveOriginSha256 }) {
  if (liveOriginSha256 !== storedOriginSha256) {
    return { status: 'revoked', reason: 'origin_mutated_after_pass' };
  }
  if (liveDesignSha256 !== storedDesignSha256) {
    return { status: 'revoked', reason: 'design_mutated_after_pass' };
  }
  return { status: 'active', reason: 'hashes_match' };
}

// ---------------------------------------------------------------------------
// Deploy validation: commit-only, runner-env binding, prod approval receipt
// ---------------------------------------------------------------------------

/**
 * Upstream deploy gate. The upstream engine dispatches `env: prod` only:
 * any other env is rejected BEFORE the runner is invoked (zero dev calls).
 * Checks, in order: runner registered -> env binding -> commit shape ->
 * source receipt commit match -> live prod approval receipt match.
 */
export function validateDeployRequest({ brief, runners = {}, sourceReceipt = null, approval = null } = {}) {
  const spec = runners?.[brief?.runner];
  if (!spec) return { ok: false, code: 'PERMANENT_FAIL (RUNNER_NOT_REGISTERED)' };
  if (brief.env !== 'prod' || spec.allowed_env !== 'prod' || brief.env !== spec.allowed_env) {
    return { ok: false, code: 'PERMANENT_FAIL (RUNNER_ENV_MISMATCH)' };
  }
  if (!/^[0-9a-f]{40}$/.test(brief.commit ?? '')) {
    return { ok: false, code: 'PERMANENT_FAIL (INVALID_COMMIT)' };
  }
  if (!sourceReceipt || sourceReceipt.reviewed_sha !== brief.commit) {
    return { ok: false, code: 'PERMANENT_FAIL (SOURCE_COMMIT_MISMATCH)' };
  }
  if (sourceReceipt.verdict_first_line !== 'verdict: PASS') {
    return { ok: false, code: 'PERMANENT_FAIL (SOURCE_NOT_PASS)' };
  }
  const cmd = spec.cmd;
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd[0] || ['id', 'printf', 'true', 'false', 'cat'].includes(path.basename(String(cmd[0])))) {
    return { ok: false, code: 'PERMANENT_FAIL (INVALID_DEPLOY_RUNNER)' };
  }
  if (!approval) return { ok: false, code: 'WAITING (approval_required)' };
  if (approval.env !== 'prod' || approval.runner !== brief.runner || approval.commit !== brief.commit ||
      approval.plan_id !== brief.plan_id || approval.step_id !== brief.step_id || approval.approval_code !== brief.approval_code) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_COMMIT_MISMATCH)' };
  }
  return { ok: true, code: 'READY' };
}

// ---------------------------------------------------------------------------
// Secret redaction (two layers)
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /x-naia-proxy-secret|api[_-]?key|client[_-]?secret|secret|token|passwd|password|bearer|authorization|cookie|set-cookie/i;
const BEARER_VALUE_RE = /(?<=(?:bearer|token)\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE_SECRET_RE = /((?:x-naia-proxy-secret|api_key)\s*[:=]\s*)[^\s,;]+/gi;

/** Redact one string: precise known-secret replacement + bearer-value scrub. */
export function sanitizeString(value, extraSecrets = []) {
  let out = String(value);
  for (const s of extraSecrets) {
    if (typeof s !== 'string' || s.length < 4) continue;
    out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(BEARER_VALUE_RE, '[REDACTED]');
  out = out.replace(INLINE_SECRET_RE, '$1[REDACTED]');
  return out;
}

/**
 * Deep-clone `node`, redacting secret material on every artifact:
 * layer 1 drops values under secret-ish keys; layer 2 scrubs known secret
 * values from free text. Applied before writing ORIGIN docs, briefs,
 * prompts, wait-v2 envelopes, state files, and error logs.
 */
export function sanitizeData(node, extraSecrets = []) {
  if (typeof node === 'string') return sanitizeString(node, extraSecrets);
  if (Array.isArray(node)) return node.map((v) => sanitizeData(v, extraSecrets));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (SECRET_KEY_RE.test(k)) out[k] = '[REDACTED]';
      else out[k] = sanitizeData(v, extraSecrets);
    }
    return out;
  }
  return node;
}

