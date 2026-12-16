#!/usr/bin/env node
/**
 * pipeline-core.mjs - deterministic upstream pipeline engine core + CLI.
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
 *  - Canonical deploy receipt binding + live AX approval verification
 *  - Two-layer secret redaction (`sanitizeData` / `sanitizeString`)
 *
 * Verdict vocabulary: `result: done|failed|blocked`, `verdict: PASS|FAIL`.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const _pipelineCoreDir = path.dirname(fileURLToPath(import.meta.url));
const _bundledLedgerLock = path.join(_pipelineCoreDir, 'vendor', 'ledger-lock.mjs');
const _repoLedgerLock = path.resolve(_pipelineCoreDir, '../../packages/core/ledger-lock.mjs');
const { withLock: withLedgerLock, atomicJson: atomicLedgerJson } = await import(
  pathToFileURL(fs.existsSync(_bundledLedgerLock) ? _bundledLedgerLock : _repoLedgerLock).href
);

export const RESULT_DONE = 'done';
export const RESULT_FAILED = 'failed';
export const RESULT_BLOCKED = 'blocked';

export const VERDICT_PASS = 'PASS';
export const VERDICT_FAIL = 'FAIL';

export const MAX_DESIGN_ROUNDS_DEFAULT = 3;
export const ORIGIN_DOC_MAX_BYTES = 6144;

/** Default `ORIGIN.md` brief cap (bytes); override via `NAIA_ORIGIN_BRIEF_MAX_BYTES`. */
export function originBriefMaxBytes(env = process.env) {
  const n = Number(env?.NAIA_ORIGIN_BRIEF_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : ORIGIN_DOC_MAX_BYTES;
}

/** Max inline `ORIGIN.md` bytes in a review prompt; override via `NAIA_REVIEW_ORIGIN_MAX_BYTES`. */
export function reviewOriginMaxBytes(env = process.env) {
  const n = Number(env?.NAIA_REVIEW_ORIGIN_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : ORIGIN_DOC_MAX_BYTES;
}

/** Whether review prompts inline `ORIGIN-FULL.md` (`NAIA_REVIEW_INLINE_ORIGIN_FULL=1` only). */
export function reviewInlineOriginFull(env = process.env) {
  return String(env?.NAIA_REVIEW_INLINE_ORIGIN_FULL ?? '') === '1';
}
export const RECEIPT_KEY_PREFIX = 'rcpt-';
export const RECEIPT_KEY_HEX_LEN = 24;
export const ATOMIC_TEMP_MAX_BYTES = 80;
export const DEFAULT_WORK_LEDGER_DIR = '/var/lib/nextain-ax-portal/work-ledger';

export const DEFAULT_PROTECTED_PATHS = Object.freeze([
  'scripts/pipeline/**',
  'packages/server/**',
  '.agents/hooks/**',
  '**/auth/**',
  '**/billing/**',
  '**/payment/**',
  '**/migrations/**',
  '**/schema*',
  '**/*deploy*',
]);

const NON_DEPLOY_COMMANDS = new Set(['id', 'printf', 'true', 'false', 'cat']);
const COMMAND_WRAPPERS = new Set([
  'sudo',
  'env',
  'su',
  'doas',
  'nohup',
  'timeout',
  'nice',
  'ionice',
  'chrt',
  'setsid',
  'stdbuf',
  'exec',
  'command',
  'time',
]);
const WRAPPER_FLAGS_WITH_ARG = new Set([
  '-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', // sudo / su / doas
  '-S', '-C', '--chdir', '-u', '--unset', // env
  '-k', '-s', // timeout
  '-n', // nice / ionice
  '-c', '-i', '-o', '-e', // stdbuf / ionice
]);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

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

/** Canonical shared receipt path under `<ledgerDir>/receipts/<role>/rcpt-<sha24>.json`. */
export function canonicalReceiptPath(ledgerDir, role, cardId, attemptId) {
  return path.join(ledgerDir, 'receipts', role, receiptKey(role, cardId, attemptId));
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
 * Uses `Atomics.wait` instead of busy CPU spinning. Throws `LOCK_BUSY` on timeout.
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
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const busy = new Error(`lock busy: ${lockPath}`);
        busy.code = 'LOCK_BUSY';
        throw busy;
      }
      Atomics.wait(SLEEP_ARR, 0, 0, Math.min(pollMs, remaining));
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Protected paths & dependency checks
// ---------------------------------------------------------------------------

/** Load protected paths (built-in defaults + optional `NAIA_PIPELINE_PROTECTED_PATHS_JSON`). */
export function loadProtectedPaths(env = process.env) {
  const raw = env?.NAIA_PIPELINE_PROTECTED_PATHS_JSON;
  if (!raw) return [...DEFAULT_PROTECTED_PATHS];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const extra = parsed.filter((x) => typeof x === 'string' && x.trim().length > 0);
      if (extra.length > 0) return [...new Set([...DEFAULT_PROTECTED_PATHS, ...extra])];
    }
  } catch {
    // Fall back to built-in defaults on malformed JSON (never return empty).
  }
  return [...DEFAULT_PROTECTED_PATHS];
}

function globToRegex(glob) {
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\0GSS\0')
    .replace(/\*\*/g, '\0GS\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\0GSS\0/g, '(?:.*/)?')
    .replace(/\0GS\0/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function matchesProtectedPath(relPath, patterns = loadProtectedPaths()) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  return patterns.some((p) => globToRegex(p).test(norm));
}

/**
 * Check whether an ISO timestamp is on or after `NAIA_PIPELINE_V2_CUTOVER_ISO`.
 * Returns `true` when cutover is unset/invalid or timestamp is missing/on-or-after cutover.
 * Returns `false` only when cutover is a valid ISO date and timestamp strictly predates it.
 */
export function isAfterV2Cutover(timestampIso, env = process.env) {
  const rawCutover = String(env?.NAIA_PIPELINE_V2_CUTOVER_ISO ?? '').trim();
  if (!rawCutover) return true;
  const cutoverMs = Date.parse(rawCutover);
  if (!Number.isFinite(cutoverMs)) return true;
  if (!timestampIso) return true;
  const tsMs = Date.parse(String(timestampIso));
  if (!Number.isFinite(tsMs)) return true;
  return tsMs >= cutoverMs;
}

/**
 * Compute live origin/design sha256 digests directly from a design work dir
 * when callers do not supply explicit precomputed hashes.
 */
export function computeLiveDesignDigests(designWorkDir) {
  let liveOriginSha256 = '';
  const originVerifiedPath = path.join(designWorkDir, '.origin-verified.json');
  if (fs.existsSync(originVerifiedPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(originVerifiedPath, 'utf8'));
      if (parsed?.origin_sha256) liveOriginSha256 = String(parsed.origin_sha256);
    } catch {
      // Leave empty so checkDependencies fails closed on mismatch.
    }
  }
  const resultPath = path.join(designWorkDir, 'RESULT.md');
  const resultMd = fs.existsSync(resultPath) ? fs.readFileSync(resultPath, 'utf8') : '';
  const designDocs = [];
  if (fs.existsSync(designWorkDir)) {
    const ignored = new Set(['ORIGIN.md', 'ORIGIN-FULL.md', 'RESULT.md']);
    for (const entry of fs.readdirSync(designWorkDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.md') || ignored.has(entry.name)) continue;
      designDocs.push({
        relpath: entry.name,
        bytes: fs.readFileSync(path.join(designWorkDir, entry.name)),
      });
    }
  }
  const liveDesignSha256 = liveOriginSha256
    ? computeDesignSha256({ originSha256: liveOriginSha256, designDocs, resultMd })
    : '';
  return { liveOriginSha256, liveDesignSha256 };
}

/**
 * Verify `.latest-pass-pointer.json` under `.design-review-state.lock`.
 * Revokes the pointer atomically if live design/origin hashes diverged.
 */
export function checkDependencies({
  designWorkDir,
  liveDesignSha256,
  liveOriginSha256,
  createdAt = null,
  env = process.env,
} = {}) {
  if (!isAfterV2Cutover(createdAt, env)) {
    return { ok: true, status: 'pre_cutover_exempt', reason: 'before_v2_cutover' };
  }
  if (!designWorkDir || !fs.existsSync(designWorkDir)) {
    return { ok: false, status: 'missing', reason: 'design_dir_missing' };
  }
  const lockPath = path.join(designWorkDir, '.design-review-state.lock');
  const pointerPath = path.join(designWorkDir, '.latest-pass-pointer.json');
  return withLock(lockPath, () => {
    if (!fs.existsSync(pointerPath)) {
      return { ok: false, status: 'missing', reason: 'pass_pointer_missing' };
    }
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    if (pointer.status !== 'active') {
      return { ok: false, status: pointer.status ?? 'revoked', reason: pointer.reason ?? 'pointer_not_active' };
    }
    if (pointer.pass_file && !fs.existsSync(pointer.pass_file)) {
      return { ok: false, status: 'revoked', reason: 'pass_file_missing' };
    }
    let effDesignSha = liveDesignSha256;
    let effOriginSha = liveOriginSha256;
    if (!effDesignSha || !effOriginSha) {
      const computed = computeLiveDesignDigests(designWorkDir);
      if (!effOriginSha) effOriginSha = computed.liveOriginSha256;
      if (!effDesignSha) effDesignSha = computed.liveDesignSha256;
    }
    const binding = checkDesignBinding({
      storedDesignSha256: pointer.design_sha256,
      storedOriginSha256: pointer.origin_sha256,
      liveDesignSha256: effDesignSha,
      liveOriginSha256: effOriginSha,
    });
    if (binding.status !== 'active') {
      atomicWriteJson(pointerPath, { ...pointer, status: 'revoked', reason: binding.reason, revoked_at: new Date().toISOString() });
      return { ok: false, status: 'revoked', reason: binding.reason };
    }
    return { ok: true, status: 'active', pointer };
  });
}

const UI_PATH_RE = /\.(tsx|jsx|css|scss|sass|less|html|svelte|vue)$|(^|\/)(components|pages|app|ui|styles|frontend)\//i;

/**
 * Evaluate git/diff workspace policy:
 *  - Dirty working tree check (`DIRTY_WORKSPACE`) + `workspace_sha256` binding
 *  - Rename-aware `git diff --no-renames --name-only`
 *  - Protected path detection (`matchesProtectedPath`)
 *  - `stage: fix` <= 3 files and zero protected paths
 *  - `stage: impl` >= 8 files (or protected path) review upgrade flag
 */
export function evaluateDiffPolicy({
  repoDir = null,
  baseRef = null,
  stage = 'impl',
  changedFiles = null,
  dirty = null,
  workspaceSha256 = null,
  expectedWorkspaceSha256 = null,
  protectedPaths = null,
  env = process.env,
} = {}) {
  const patterns = Array.isArray(protectedPaths) ? protectedPaths : loadProtectedPaths(env);
  let headSha = '';
  let computedDirty = Boolean(dirty);
  let computedWorkspaceSha = workspaceSha256 || '';
  let files = Array.isArray(changedFiles) ? [...changedFiles] : null;

  if (repoDir) {
    const git = (args) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
    const statusOut = git(['status', '--porcelain']);
    computedDirty = statusOut.trim().length > 0;
    try {
      headSha = git(['rev-parse', 'HEAD']).trim();
    } catch {
      headSha = '';
    }
    computedWorkspaceSha = sha256Hex(`${headSha}\n${statusOut}`);
    if (files === null) {
      let diffOut = '';
      if (baseRef) {
        diffOut = git(['diff', '--no-renames', '--name-only', `${baseRef}..HEAD`]);
      } else {
        try {
          git(['rev-parse', '--verify', 'HEAD~1']);
          diffOut = git(['diff', '--no-renames', '--name-only', 'HEAD~1..HEAD']);
        } catch {
          diffOut = headSha ? git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--no-renames', headSha]) : '';
        }
      }
      files = diffOut.split('\n').map((l) => l.trim()).filter(Boolean);
    }
  } else {
    files = files ?? [];
    if (!computedWorkspaceSha) {
      computedWorkspaceSha = sha256Hex(`${stage}\0${files.join('\n')}`);
    }
  }

  const protectedHits = files.filter((f) => matchesProtectedPath(f, patterns));
  const uiChanged = files.some((f) => UI_PATH_RE.test(f));

  if (computedDirty) {
    return {
      ok: false,
      code: 'DIRTY_WORKSPACE',
      reason: 'working tree has uncommitted changes',
      dirty: true,
      head_sha: headSha,
      workspace_sha256: computedWorkspaceSha,
      fileCount: files.length,
      changedFiles: files,
      protectedHits,
      upgraded: false,
      upgradeReasons: [],
      uiChanged,
    };
  }

  if (expectedWorkspaceSha256 && computedWorkspaceSha && expectedWorkspaceSha256 !== computedWorkspaceSha) {
    return {
      ok: false,
      code: 'DIRTY_WORKSPACE',
      reason: 'workspace_sha256 mismatch',
      dirty: false,
      head_sha: headSha,
      workspace_sha256: computedWorkspaceSha,
      fileCount: files.length,
      changedFiles: files,
      protectedHits,
      upgraded: false,
      upgradeReasons: [],
      uiChanged,
    };
  }

  if (stage === 'fix') {
    if (files.length > 3) {
      return {
        ok: false,
        code: 'FIX_SCOPE_EXCEEDED',
        reason: `stage: fix allows at most 3 files, got ${files.length}`,
        dirty: false,
        head_sha: headSha,
        workspace_sha256: computedWorkspaceSha,
        fileCount: files.length,
        changedFiles: files,
        protectedHits,
        upgraded: false,
        upgradeReasons: [],
        uiChanged,
      };
    }
    if (protectedHits.length > 0) {
      return {
        ok: false,
        code: 'FIX_PROTECTED_PATH',
        reason: `stage: fix cannot modify protected paths: ${protectedHits.join(', ')}`,
        dirty: false,
        head_sha: headSha,
        workspace_sha256: computedWorkspaceSha,
        fileCount: files.length,
        changedFiles: files,
        protectedHits,
        upgraded: false,
        upgradeReasons: [],
        uiChanged,
      };
    }
  }

  const upgradeReasons = [];
  if (stage === 'impl' && files.length >= 8) upgradeReasons.push('impl_files_gte_8');
  if (stage === 'impl' && protectedHits.length > 0) upgradeReasons.push('protected_path_touched');

  return {
    ok: true,
    code: 'DIFF_POLICY_OK',
    reason: upgradeReasons.length > 0 ? upgradeReasons.join(',') : 'clean',
    dirty: false,
    head_sha: headSha,
    workspace_sha256: computedWorkspaceSha,
    fileCount: files.length,
    changedFiles: files,
    protectedHits,
    upgraded: upgradeReasons.length > 0,
    upgradeReasons,
    uiChanged,
  };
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
  const reviewModeRaw = canon.review_mode ? String(canon.review_mode).trim().toLowerCase() : 'standard';
  if (reviewModeRaw !== 'standard' && reviewModeRaw !== 'blind') {
    return { ok: false, errors: ['invalid header: review_mode must be standard|blind'] };
  }
  const brief = { format: 'v2', stage: canon.stage, origin: canon.origin, review_mode: reviewModeRaw, headers: canon };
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
    if (!['dev', 'prod'].includes(canon.env)) {
      return { ok: false, errors: ['stage: deploy requires env: dev|prod'] };
    }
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
// Hash-bound pass pointers & shared schema-2 receipts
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

/**
 * Atomically publish the canonical schema-2 verified PASS receipt to
 * `<ledgerDir>/receipts/<role>/rcpt-<sha24>.json` (mode 0660).
 * Refuses to write a receipt for any verdict other than `PASS`.
 */
export function writeVerifiedReceipt({
  ledgerDir = process.env.NAIA_WORK_LEDGER_DIR ?? DEFAULT_WORK_LEDGER_DIR,
  role,
  cardId,
  attemptId,
  workDir = '',
  reviewedSha,
  originSha256,
  scopeMode = 'full',
  verdict = VERDICT_PASS,
  approval = null,
} = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(role ?? ''))) {
    throw Object.assign(new Error('invalid role for receipt'), { code: 'RECEIPT_INVALID_ROLE' });
  }
  if (!cardId || !attemptId || !reviewedSha || !originSha256) {
    throw Object.assign(new Error('missing required receipt fields'), { code: 'RECEIPT_MISSING_FIELDS' });
  }
  if (String(verdict).toUpperCase() !== VERDICT_PASS) {
    throw Object.assign(new Error('refusing to write shared receipt for non-PASS verdict'), { code: 'RECEIPT_NOT_PASS' });
  }
  if (!['full', 'p0'].includes(scopeMode)) {
    throw Object.assign(new Error(`invalid scope_mode: ${scopeMode}`), { code: 'RECEIPT_INVALID_SCOPE' });
  }
  const key = receiptKey(role, cardId, attemptId);
  const receiptPath = canonicalReceiptPath(ledgerDir, role, cardId, attemptId);
  const receipt = {
    schema: 2,
    role: String(role),
    card_id: String(cardId),
    attempt_id: String(attemptId),
    ...(workDir ? { work_dir: String(workDir) } : {}),
    reviewed_sha: String(reviewedSha),
    origin_sha256: String(originSha256),
    scope_mode: scopeMode,
    verdict: VERDICT_PASS,
    verdict_first_line: 'verdict: PASS',
    verified_at: new Date().toISOString(),
    ...(approval && typeof approval === 'object' ? approval : {}),
  };
  atomicWriteJson(receiptPath, receipt, { mode: 0o660 });
  return { path: receiptPath, key, receipt };
}

/**
 * Atomically register or update a pipeline `task_worker` card in
 * `<ledgerDir>/<role>.json` using the shared flock lock (`${ledgerPath}.lock`)
 * and `atomicJson` from `packages/core/ledger-lock.mjs`.
 * Produces a canonical `version: 1` ledger accepted by both `@naia-adk/core`
 * `loadWorkLedgers` and `scripts/work-ledger/ledger.mjs` `validateLedger`.
 */
export const LEDGER_NOTE_MAX_CHARS = 300;

/** Trim a ledger note to the shared max length (ASCII-safe: counts UTF-16 units). */
export function truncLedgerNote(value, maxLen = LEDGER_NOTE_MAX_CHARS) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export async function upsertWorkLedgerCard({
  ledgerDir = process.env.NAIA_WORK_LEDGER_DIR ?? DEFAULT_WORK_LEDGER_DIR,
  role,
  cardId,
  attemptId = 'w1',
  title = '',
  stage = 'impl',
  workId = '',
  workDir = '',
  channel = 'pipeline',
  msgId = '',
  parentCardId = null,
  note = '',
} = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(role ?? ''))) {
    throw Object.assign(new Error('invalid role'), { code: 'LEDGER_INVALID_ROLE' });
  }
  if (!cardId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(cardId))) {
    throw Object.assign(new Error('missing or invalid cardId'), { code: 'LEDGER_MISSING_CARD_ID' });
  }
  const cleanNote = truncLedgerNote(note);
  fs.mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = path.join(ledgerDir, `${role}.json`);
  return withLedgerLock(ledgerPath, async () => {
    let ledger = {
      version: 1,
      role,
      report: { every_min: 0, channel: '', last_msg_id: null, last_at: null },
      items: [],
    };
    if (fs.existsSync(ledgerPath)) {
      const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      if (!parsed || parsed.version !== 1 || parsed.role !== role || !Array.isArray(parsed.items)) {
        throw Object.assign(new Error(`invalid existing ledger schema for ${role}`), { code: 'LEDGER_INVALID_SCHEMA' });
      }
      const rep = parsed.report && typeof parsed.report === 'object' ? parsed.report : {};
      ledger = {
        ...parsed,
        version: 1,
        role,
        report: {
          every_min: Number.isFinite(rep.every_min) && rep.every_min >= 0 ? rep.every_min : 0,
          channel: typeof rep.channel === 'string' ? rep.channel : '',
          last_msg_id: typeof rep.last_msg_id === 'string' ? rep.last_msg_id : null,
          last_at: typeof rep.last_at === 'string' ? rep.last_at : null,
          ...(rep.day_every_min !== undefined ? { day_every_min: rep.day_every_min } : {}),
          ...(rep.night_every_min !== undefined ? { night_every_min: rep.night_every_min } : {}),
          ...(rep.night_hours !== undefined ? { night_hours: rep.night_hours } : {}),
          ...(rep.timezone !== undefined ? { timezone: rep.timezone } : {}),
        },
        items: parsed.items,
      };
    }
    const now = new Date().toISOString();
    let card = ledger.items.find((i) => i && i.id === cardId);
    if (!card) {
      const safeParent = parentCardId && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(parentCardId))
        ? String(parentCardId)
        : null;
      card = {
        id: String(cardId),
        title: title || workId || String(cardId),
        status: 'in_progress',
        schedule_type: 'undecided',
        due: null,
        card_kind: 'task_worker',
        require_review: true,
        completion_scope: 'full',
        current_attempt_id: String(attemptId),
        stage,
        ...(workId ? { work_id: workId } : {}),
        ...(workDir ? { work_dir: workDir } : {}),
        ...(safeParent ? { parent_id: safeParent } : {}),
        from: { channel: channel || 'pipeline', msg_id: msgId || String(cardId), quote: '' },
        worker: workId
          ? { name: workId, result: workDir ? path.join(workDir, 'RESULT.md') : '', done_file: workDir ? path.join(workDir, '.done') : '' }
          : null,
        created_at: now,
        updated_at: now,
        checked_at: now,
        note: cleanNote,
      };
      ledger.items.push(card);
    } else {
      card.card_kind = 'task_worker';
      card.require_review = true;
      if (cleanNote) card.note = cleanNote;
      card.current_attempt_id = String(attemptId);
      if (card.due === null && card.schedule_type !== 'ongoing' && card.schedule_type !== 'undecided') {
        card.schedule_type = 'undecided';
      }
      if (card.status === 'open') card.status = 'in_progress';
      if (stage) card.stage = stage;
      if (workId) card.work_id = workId;
      if (workDir) card.work_dir = workDir;
      if (!card.created_at) card.created_at = now;
      card.updated_at = now;
      card.checked_at = now;
    }
    await atomicLedgerJson(ledgerPath, ledger, { mode: 0o660 });
    return { ledgerPath, card };
  });
}

export const LEDGER_CLOSE_STATUSES = Object.freeze(['done', 'dropped']);

/**
 * Terminally close a pipeline `task_worker` card (`done` on success,
 * `dropped` on failure) under the shared flock lock (`${ledgerPath}.lock`),
 * atomically persisting `status`, `closed_at`, `updated_at`, and `note`
 * with mode 0660. `note`/`reason` are trimmed to 300 chars; an empty note
 * keeps the existing card note.
 */
export async function closeWorkLedgerCard({
  ledgerDir = process.env.NAIA_WORK_LEDGER_DIR ?? DEFAULT_WORK_LEDGER_DIR,
  role,
  cardId,
  status,
  reason = '',
  workDir = '',
  note = '',
} = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(role ?? ''))) {
    throw Object.assign(new Error('invalid role'), { code: 'LEDGER_INVALID_ROLE' });
  }
  if (!cardId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(cardId))) {
    throw Object.assign(new Error('missing or invalid cardId'), { code: 'LEDGER_MISSING_CARD_ID' });
  }
  if (status !== 'done' && status !== 'dropped') {
    throw Object.assign(new Error('status must be done|dropped'), { code: 'LEDGER_INVALID_CLOSE_STATUS' });
  }
  fs.mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = path.join(ledgerDir, `${role}.json`);
  return withLedgerLock(ledgerPath, async () => {
    if (!fs.existsSync(ledgerPath)) {
      throw Object.assign(new Error(`no ledger for role ${role}`), { code: 'LEDGER_CARD_NOT_FOUND' });
    }
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (!parsed || parsed.version !== 1 || parsed.role !== role || !Array.isArray(parsed.items)) {
      throw Object.assign(new Error(`invalid existing ledger schema for ${role}`), { code: 'LEDGER_INVALID_SCHEMA' });
    }
    const card = parsed.items.find((i) => i && i.id === cardId);
    if (!card) {
      throw Object.assign(new Error(`card ${cardId} not found`), { code: 'LEDGER_CARD_NOT_FOUND' });
    }
    const now = new Date().toISOString();
    card.status = status;
    card.closed_at = now;
    card.updated_at = now;
    card.checked_at = now;
    const cleanNote = truncLedgerNote(note);
    if (cleanNote) card.note = cleanNote;
    const cleanReason = truncLedgerNote(reason);
    if (cleanReason) card.close_reason = cleanReason;
    if (workDir) card.work_dir = String(workDir);
    await atomicLedgerJson(ledgerPath, parsed, { mode: 0o660 });
    return { ledgerPath, card };
  });
}

// ---------------------------------------------------------------------------
// Deploy validation: dev+prod env binding, wrapper-proof runner check,
// canonical source_work receipt binding, live AX prod approval verification
// ---------------------------------------------------------------------------

/**
 * Inspect a runner command array, unwrapping wrappers (`sudo`, `env`, `nohup`,
 * `timeout`, etc.) and rejecting any non-deploy command (`id`, `printf`,
 * `true`, `false`, `cat`) appearing as `cmd[0]`, the unwrapped target, or any
 * non-flag wrapper target.
 */
export function inspectRunnerCommand(cmd) {
  if (!Array.isArray(cmd) || cmd.length === 0) {
    return { ok: false, target: null, targets: [] };
  }
  const tokens = cmd.map((t) => String(t ?? '').trim());
  if (tokens.some((t) => !t)) return { ok: false, target: null, targets: [] };

  const firstBase = path.basename(tokens[0]);
  if (NON_DEPLOY_COMMANDS.has(firstBase)) {
    return { ok: false, target: tokens[0], targets: [tokens[0]] };
  }

  let idx = 0;
  const seenTargets = [];
  while (idx < tokens.length) {
    const base = path.basename(tokens[idx]);
    if (!COMMAND_WRAPPERS.has(base)) break;
    idx += 1;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === '--') {
        idx += 1;
        break;
      }
      // `env KEY=VAL ...` assignment tokens
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
        continue;
      }
      // `timeout <duration>` positional duration
      if (base === 'timeout' && /^\d+(?:\.\d+)?[smhd]?$/.test(tok)) {
        idx += 1;
        continue;
      }
      if (tok.startsWith('-')) {
        idx += 1;
        if (WRAPPER_FLAGS_WITH_ARG.has(tok) && idx < tokens.length) idx += 1;
        continue;
      }
      break;
    }
  }

  const resolvedTarget = tokens[idx] ?? null;
  if (!resolvedTarget) return { ok: false, target: null, targets: [] };
  seenTargets.push(resolvedTarget);

  // Reject shell `-c` wrappers (e.g., `sh -c ...`, `bash -c ...`).
  const targetBase = path.basename(resolvedTarget);
  if (['sh', 'bash', 'dash', 'zsh'].includes(targetBase) && tokens.slice(idx + 1).some((t) => t === '-c' || t === '-lc')) {
    return { ok: false, target: resolvedTarget, targets: seenTargets };
  }

  // Inspect resolved target and all non-flag arguments after wrappers.
  for (let j = idx; j < tokens.length; j += 1) {
    const tok = tokens[j];
    if (tok.startsWith('-')) continue;
    seenTargets.push(tok);
    if (NON_DEPLOY_COMMANDS.has(path.basename(tok))) {
      return { ok: false, target: resolvedTarget, targets: seenTargets };
    }
  }

  return { ok: true, target: resolvedTarget, targets: seenTargets };
}

function parseAllowedRunners(allowedRunners) {
  if (Array.isArray(allowedRunners)) {
    return allowedRunners.map((s) => String(s).trim()).filter(Boolean);
  }
  const raw = typeof allowedRunners === 'string'
    ? allowedRunners
    : (process.env.NAIA_DEPLOY_ALLOWED_RUNNERS ?? '');
  if (!raw.trim()) return null;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Live AX approval verification for `stage: deploy env: prod`.
 * Queries `GET <apiBase>/messages/<formId>` using `x-ax-agent-token`.
 * Fails closed when the message is missing, edited, deleted, unapproved,
 * or does not match the deploy brief's commit/plan/step.
 */
export async function verifyLiveDeployApproval({
  apiBase,
  token,
  approval,
  brief,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiBase || !token || typeof fetchImpl !== 'function') {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_UNVERIFIED)' };
  }
  const formId = approval?.form_message_id ?? approval?.message_id ?? approval?.approval_form_id ?? null;
  if (!formId) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_UNVERIFIED)' };
  }
  const getMsg = async (msgId) => {
    const url = new URL(`messages/${encodeURIComponent(msgId)}`, apiBase.endsWith('/') ? apiBase : `${apiBase}/`);
    const res = await fetchImpl(url, { headers: { 'x-ax-agent-token': token } });
    if (!res.ok) return null;
    return res.json();
  };
  let form;
  try {
    form = await getMsg(formId);
  } catch {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_UNVERIFIED)' };
  }
  if (!form || form.deleted_at != null || form.edited_at != null || Number(form.edit_version ?? 0) !== 0) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_STALE_OR_INVALIDATED)' };
  }
  const ap = form.approval;
  if (!ap || ap.status !== 'approved') {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_STALE_OR_INVALIDATED)' };
  }
  if (ap.approved_body_sha256 && sha256Hex(String(form.body ?? '')) !== String(ap.approved_body_sha256)) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_STALE_OR_INVALIDATED)' };
  }
  if (ap.plan_code && brief?.plan_id && String(ap.plan_code) !== String(brief.plan_id)) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_COMMIT_MISMATCH)' };
  }
  if (ap.step_code && brief?.step_id && String(ap.step_code) !== String(brief.step_id)) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_COMMIT_MISMATCH)' };
  }
  if (brief?.commit && !String(form.body ?? '').includes(brief.commit)) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_COMMIT_MISMATCH)' };
  }
  const method = ap.decision_method;
  if (method && method !== 'button') {
    if (!ap.decision_message_id) {
      return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_STALE_OR_INVALIDATED)' };
    }
    let decMsg;
    try {
      decMsg = await getMsg(ap.decision_message_id);
    } catch {
      return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_UNVERIFIED)' };
    }
    if (!decMsg || decMsg.deleted_at != null || decMsg.edited_at != null || Number(decMsg.edit_version ?? 0) !== 0) {
      return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_STALE_OR_INVALIDATED)' };
    }
  }
  return { ok: true, code: 'APPROVAL_VERIFIED', form };
}

/**
 * Upstream deploy gate (spec P1-1.4).
 * Supports both `env: dev` (when runner `allowed_env === "dev"`) and `env: prod`
 * (when runner `allowed_env === "prod"`).
 * Checks, in order:
 *  1) runner registered -> 2) env binding (`dev` or `prod`, must match `spec.allowed_env`) ->
 *  3) 40-hex commit shape -> 4) runner command safety & `NAIA_DEPLOY_ALLOWED_RUNNERS` ->
 *  5) source receipt commit & PASS verdict (& canonical `source_work` binding in prod) ->
 *  6) in `prod`: approval present, 3-way match, and live approval verification when enabled.
 */
export function validateDeployRequest({
  brief,
  runners = {},
  sourceReceipt = null,
  approval = null,
  allowedRunners = undefined,
  liveApprovalVerified = undefined,
} = {}) {
  const spec = runners?.[brief?.runner];
  if (!spec) return { ok: false, code: 'PERMANENT_FAIL (RUNNER_NOT_REGISTERED)' };
  if (!['dev', 'prod'].includes(brief?.env) || !['dev', 'prod'].includes(spec.allowed_env) || brief.env !== spec.allowed_env) {
    return { ok: false, code: 'PERMANENT_FAIL (RUNNER_ENV_MISMATCH)' };
  }
  if (!/^[0-9a-f]{40}$/.test(brief.commit ?? '')) {
    return { ok: false, code: 'PERMANENT_FAIL (INVALID_COMMIT)' };
  }
  const cmdCheck = inspectRunnerCommand(spec.cmd);
  if (!cmdCheck.ok) {
    return { ok: false, code: 'PERMANENT_FAIL (INVALID_DEPLOY_RUNNER)' };
  }
  const allowlist = parseAllowedRunners(allowedRunners);
  if (allowlist !== null) {
    const resolvedTarget = path.resolve(cmdCheck.target);
    const allowed = allowlist.includes(brief.runner)
      || allowlist.includes(cmdCheck.target)
      || allowlist.some((entry) => path.resolve(entry) === resolvedTarget);
    if (!allowed) {
      return { ok: false, code: 'PERMANENT_FAIL (RUNNER_NOT_ALLOWED)' };
    }
  }
  if (!sourceReceipt || sourceReceipt.reviewed_sha !== brief.commit) {
    return { ok: false, code: 'PERMANENT_FAIL (SOURCE_COMMIT_MISMATCH)' };
  }
  const receiptVerdictPass = (
    (sourceReceipt.verdict !== undefined && String(sourceReceipt.verdict).toUpperCase() === VERDICT_PASS)
    || (sourceReceipt.verdict === undefined && sourceReceipt.verdict_first_line === 'verdict: PASS')
  );
  if (!receiptVerdictPass) {
    return { ok: false, code: 'PERMANENT_FAIL (SOURCE_NOT_PASS)' };
  }
  if (brief.env === 'dev') {
    if (brief.source_work && sourceReceipt.card_id != null && sourceReceipt.card_id !== brief.source_work) {
      return { ok: false, code: 'PERMANENT_FAIL (SOURCE_WORK_MISMATCH)' };
    }
    return { ok: true, code: 'READY' };
  }
  // env === 'prod': strict canonical source_work receipt binding + prod approval.
  if (sourceReceipt.schema !== 2 || !brief.source_work || sourceReceipt.card_id !== brief.source_work) {
    return { ok: false, code: 'PERMANENT_FAIL (SOURCE_WORK_MISMATCH)' };
  }
  if (!approval) return { ok: false, code: 'WAITING (approval_required)' };
  if (
    approval.env !== 'prod'
    || approval.runner !== brief.runner
    || approval.commit !== brief.commit
    || approval.plan_id !== brief.plan_id
    || approval.step_id !== brief.step_id
    || approval.approval_code !== brief.approval_code
  ) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_COMMIT_MISMATCH)' };
  }
  if (liveApprovalVerified === false) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_STALE_OR_INVALIDATED)' };
  }
  if (liveApprovalVerified !== true) {
    return { ok: false, code: 'PERMANENT_FAIL (APPROVAL_UNVERIFIED)' };
  }
  return { ok: true, code: 'READY' };
}

// ---------------------------------------------------------------------------
// Secret redaction (two layers)
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /x-naia-proxy-secret|x-ax-agent-token|(?:api|access|private|signing|secret|encryption|master)[_-]?key|(?:webhook|client)[_-]?secret|(?:refresh|auth|bearer)[_-]?token|secret|token|passwd|password|credential|bearer|authorization|cookie|set-cookie/i;
const COOKIE_HEADER_RE = /((?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi;
const INLINE_SECRET_RE = /((?:x-naia-proxy-secret|x-ax-agent-token|(?:api|access|private|signing|secret|encryption|master)[_-]?key|(?:webhook|client)[_-]?secret|(?:refresh|auth|bearer)[_-]?token|authorization|password|passwd|secret|token)\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;'"`]+/gi;
const BEARER_VALUE_RE = /(?<=(?:bearer|token)\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi;

/** Redact one string: precise known-secret replacement + inline/header/bearer scrub. */
export function sanitizeString(value, extraSecrets = []) {
  let out = String(value);
  for (const s of extraSecrets) {
    if (typeof s !== 'string' || s.length < 4) continue;
    out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  out = out.replace(INLINE_SECRET_RE, '$1[REDACTED]');
  out = out.replace(BEARER_VALUE_RE, '[REDACTED]');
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

/**
 * Build a deterministic reviewer prompt (`review-prompt.md`).
 *
 * In `blind` mode, `$WORK_DIR/RESULT.md` (builder self-summary) is
 * intentionally withheld -- ONLY `ORIGIN.md` (+ `ORIGIN-FULL.md`), `git diff` /
 * changed files, and raw test/UT execution logs are included.
 * In `standard` mode, `RESULT.md` is included as a builder claim (not evidence).
 */
export function buildReviewPrompt({
  workDir = '',
  slug = 'work',
  gen = 1,
  round = 1,
  attempt = 1,
  reviewMode = 'standard',
  repoDir = '',
  baseRef = '',
} = {}) {
  const mode = String(reviewMode || 'standard').trim().toLowerCase();
  if (mode !== 'standard' && mode !== 'blind') {
    throw new Error('review_mode must be standard or blind');
  }
  const lines = [
    `# review prompt: ${slug} generation ${gen} round ${round} attempt ${attempt}`,
    '',
  ];
  if (mode === 'blind') {
    lines.push('Review mode: BLIND (builder RESULT.md intentionally withheld; judge solely from ORIGIN, diff, and raw test evidence)');
    lines.push('');
    lines.push('Targets (in priority order): ORIGIN.md, ORIGIN-FULL.md, git diff / changed files,');
    lines.push('raw test and browser UT execution logs.');
  } else {
    lines.push('Review mode: STANDARD');
    lines.push('');
    lines.push('Targets (in priority order): ORIGIN.md, ORIGIN-FULL.md, git diff,');
    lines.push('raw test and browser UT logs. RESULT.md is a builder claim, not evidence.');
  }

  const readCapped = (filePath, maxBytes = 32768) => {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = sanitizeString(raw);
    return clean.length > maxBytes ? `${clean.slice(0, maxBytes)}\n... [truncated]` : clean;
  };

  if (workDir) {
    const originMd = readCapped(path.join(workDir, 'ORIGIN.md'), reviewOriginMaxBytes());
    if (originMd !== null) {
      lines.push('', '## ORIGIN.md', '', originMd.trimEnd());
    }
    const originFullPath = path.join(workDir, 'ORIGIN-FULL.md');
    if (reviewInlineOriginFull()) {
      const originFullMd = readCapped(originFullPath);
      if (originFullMd !== null) {
        lines.push('', '## ORIGIN-FULL.md', '', originFullMd.trimEnd());
      }
    } else if (fs.existsSync(originFullPath)) {
      lines.push('', `Full channel history on disk: ${originFullPath}`);
    }
    if (mode === 'standard') {
      const resultMd = readCapped(path.join(workDir, 'RESULT.md'));
      if (resultMd !== null) {
        lines.push('', '## RESULT.md (builder self-summary; claim, not evidence)', '', resultMd.trimEnd());
      }
    }
    for (const logName of ['test.log', 'ut.log', 'out.log']) {
      const logContent = readCapped(path.join(workDir, logName), 16384);
      if (logContent !== null) {
        lines.push('', `## Raw Execution Log (${logName})`, '', '```', logContent.trimEnd(), '```');
      }
    }
  }

  if (repoDir && fs.existsSync(repoDir)) {
    try {
      const diffRange = baseRef ? `${baseRef}...HEAD` : 'HEAD~1..HEAD';
      const filesOut = execFileSync('git', ['-C', repoDir, 'diff', '--name-status', '--no-renames', diffRange], { encoding: 'utf8' }).trim();
      const diffOut = execFileSync('git', ['-C', repoDir, 'diff', '--no-renames', diffRange], { encoding: 'utf8' }).trim();
      if (filesOut) {
        lines.push('', '## Changed Files (git diff --name-status)', '', '```', sanitizeString(filesOut), '```');
      }
      if (diffOut) {
        const cleanDiff = sanitizeString(diffOut);
        const capped = cleanDiff.length > 32768 ? `${cleanDiff.slice(0, 32768)}\n... [truncated]` : cleanDiff;
        lines.push('', '## Git Diff', '', '```diff', capped, '```');
      }
    } catch {
      // Non-fatal if repoDir has no baseRef or single commit.
    }
  }

  if (Number(round) === 2) {
    lines.push(
      '',
      'SCOPE LOCK (r2): FAIL only on BLOCKER findings already in r1 scope or',
      'r1-fix inconsistency. Novel speculative findings are IMPL_NOTE only.',
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Record a structured `failures/` archive entry and generate a ready-to-submit
 * `stage: design` Spec-back brief (`spec-back-brief.md`), fully sanitized via
 * `sanitizeData` so zero secrets ever leak.
 */
export function createSpecBack({
  workDir,
  reason,
  failuresDir = null,
  workId = null,
  stage = null,
  metadata = null,
} = {}) {
  if (!workDir || !String(workDir).trim()) {
    throw new Error('spec-back requires --work-dir <dir>');
  }
  if (!reason || !String(reason).trim()) {
    throw new Error('spec-back requires --reason <text>');
  }
  const absWorkDir = path.resolve(String(workDir));
  const outDir = failuresDir ? path.resolve(String(failuresDir)) : path.join(absWorkDir, 'failures');

  let meta = {};
  const metaPath = path.join(absWorkDir, '.launch', 'meta.json');
  if (fs.existsSync(metaPath)) {
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {}; } catch { meta = {}; }
  }

  let originSha256 = null;
  const originVerifiedPath = path.join(absWorkDir, '.origin-verified.json');
  if (fs.existsSync(originVerifiedPath)) {
    try {
      const ov = JSON.parse(fs.readFileSync(originVerifiedPath, 'utf8'));
      if (ov && typeof ov.origin_sha256 === 'string' && ov.origin_sha256.trim()) {
        originSha256 = ov.origin_sha256.trim();
      }
    } catch {
      originSha256 = null;
    }
  }

  const resolvedWorkId = String(workId || meta.name || path.basename(absWorkDir)).trim();
  const resolvedStage = String(stage || meta.stage || 'impl').trim();
  const resolvedRole = String(meta.role || 'owner').trim();
  const resolvedCardId = String(meta.card_id || resolvedWorkId).trim().replace(/[^A-Za-z0-9_-]/g, '-');
  let resolvedOrigin = typeof meta.ledger_source_id === 'string' && meta.ledger_source_id.trim()
    ? meta.ledger_source_id.trim()
    : '';
  if (!resolvedOrigin && meta.origin && typeof meta.origin === 'object') {
    const o = meta.origin;
    if ((o.kind === 'ax' || o.kind === 'discord') && o.msg_id) {
      resolvedOrigin = o.channel ? `${o.kind}:${o.channel}:${o.msg_id}` : `${o.kind}:${o.msg_id}`;
    } else if (o.msg_id) {
      resolvedOrigin = String(o.msg_id);
    }
  }
  if (!resolvedOrigin) resolvedOrigin = `internal:${resolvedWorkId}`;

  const createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const stamp = createdAt.replace(/[-:T]/g, '').slice(0, 14);
  const shortHash = sha256Hex(`${resolvedWorkId}:${createdAt}:${String(reason)}`).slice(0, 8);
  const specBackId = `sb-${stamp}-${shortHash}`;

  const record = sanitizeData({
    schema: 1,
    spec_back_id: specBackId,
    work_id: resolvedWorkId,
    stage: resolvedStage,
    role: resolvedRole,
    card_id: resolvedCardId,
    origin: resolvedOrigin,
    origin_sha256: originSha256,
    reason: String(reason).trim(),
    created_at: createdAt,
    brief_file: 'spec-back-brief.md',
    ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
  });

  const mdRecord = sanitizeString([
    `# Failure / Spec-back Record: ${record.spec_back_id}`,
    '',
    `- **spec_back_id**: \`${record.spec_back_id}\``,
    `- **work_id**: \`${record.work_id}\``,
    `- **stage**: \`${record.stage}\``,
    `- **role**: \`${record.role}\``,
    `- **card_id**: \`${record.card_id}\``,
    `- **origin**: \`${record.origin}\``,
    `- **origin_sha256**: \`${record.origin_sha256 ?? 'unknown'}\``,
    `- **created_at**: \`${record.created_at}\``,
    `- **brief_file**: \`${record.brief_file}\``,
    '',
    '## Reason',
    '',
    record.reason,
    '',
  ].join('\n'));

  const specBackCardId = `${record.card_id}-specback`.replace(/^[^A-Za-z0-9]+/, 'sb-');
  const briefContent = sanitizeString([
    'format: v2',
    'stage: design',
    'importance: high',
    `origin: ${record.origin}`,
    `role: ${record.role}`,
    `card_id: ${specBackCardId}`,
    `spec_back_id: ${record.spec_back_id}`,
    `source_work: ${record.work_id}`,
    `source_stage: ${record.stage}`,
    '',
    `# Spec-back Escalation: ${record.work_id}`,
    '',
    `- spec_back_id: \`${record.spec_back_id}\``,
    `- source_work: \`${record.work_id}\` (stage: \`${record.stage}\`)`,
    `- origin: \`${record.origin}\``,
    `- origin_sha256: \`${record.origin_sha256 ?? 'unknown'}\``,
    `- created_at: \`${record.created_at}\``,
    '',
    '## Ambiguity / Failure Reason',
    '',
    record.reason,
    '',
  ].join('\n'));

  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `${specBackId}.json`);
  const mdPath = path.join(outDir, `${specBackId}.md`);
  const briefPath = path.join(outDir, 'spec-back-brief.md');

  atomicWriteJson(jsonPath, record);
  for (const [targetPath, content] of [[mdPath, mdRecord], [briefPath, briefContent]]) {
    const tmpPath = path.join(outDir, atomicTempName(targetPath));
    fs.writeFileSync(tmpPath, content, { mode: 0o660 });
    fs.renameSync(tmpPath, targetPath);
  }

  return {
    ok: true,
    record,
    paths: {
      dir: outDir,
      json: jsonPath,
      md: mdPath,
      brief: briefPath,
    },
  };
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseCliFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) {
        opts[key] = next;
        i += 1;
      } else {
        opts[key] = 'true';
      }
    }
  }
  return opts;
}

function readTextOrStdin(filePath) {
  if (filePath && filePath !== '-') return fs.readFileSync(filePath, 'utf8');
  return fs.readFileSync(0, 'utf8');
}

async function runCli(argv) {
  const [sub, ...rest] = argv;
  const opts = parseCliFlags(rest);
  const aliases = loadAliases(opts.aliases ?? process.env.NAIA_PIPELINE_ALIASES_FILE);

  switch (sub) {
    case 'parse-brief': {
      const text = readTextOrStdin(opts.file);
      const res = parseBrief(text, { aliases });
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'verdict': {
      const text = readTextOrStdin(opts.file);
      const res = parseVerdict(text, { aliases });
      console.log(JSON.stringify(res));
      process.exit(res.verdict ? 0 : 1);
      break;
    }
    case 'adjudicate-design': {
      const text = readTextOrStdin(opts.file);
      const parsed = parseVerdict(text, { aliases });
      const res = adjudicateDesignVerdict(parsed);
      console.log(JSON.stringify({ ...res, parsed }));
      process.exit(res.verdict === VERDICT_PASS ? 0 : 1);
      break;
    }
    case 'check-r2-scope': {
      const payload = JSON.parse(readTextOrStdin(opts.file));
      const res = checkR2Scope(payload);
      console.log(JSON.stringify(res));
      process.exit(res.verdict === VERDICT_PASS ? 0 : 1);
      break;
    }
    case 'evaluate-design-loop': {
      const generation = Number(opts.gen ?? opts.generation ?? 1);
      const maxRounds = opts['max-rounds'] != null ? Number(opts['max-rounds']) : maxDesignRounds();
      const recentResidualCounts = opts.residuals
        ? String(opts.residuals).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n))
        : [];
      const implNotes = opts['impl-notes'] ? JSON.parse(opts['impl-notes']) : [];
      const res = evaluateDesignLoop({ generation, recentResidualCounts, implNotes, maxRounds });
      console.log(JSON.stringify(res));
      process.exit(0);
      break;
    }
    case 'write-receipt': {
      const res = writeVerifiedReceipt({
        ledgerDir: opts['ledger-dir'] ?? process.env.NAIA_WORK_LEDGER_DIR ?? DEFAULT_WORK_LEDGER_DIR,
        role: opts.role,
        cardId: opts['card-id'],
        attemptId: opts['attempt-id'],
        workDir: opts['work-dir'] ?? '',
        reviewedSha: opts['reviewed-sha'],
        originSha256: opts['origin-sha256'],
        scopeMode: opts['scope-mode'] ?? 'full',
        verdict: opts.verdict ?? VERDICT_PASS,
      });
      console.log(JSON.stringify({ ok: true, ...res }));
      process.exit(0);
      break;
    }
    case 'upsert-ledger-card': {
      const res = await upsertWorkLedgerCard({
        ledgerDir: opts['ledger-dir'] ?? process.env.NAIA_WORK_LEDGER_DIR ?? DEFAULT_WORK_LEDGER_DIR,
        role: opts.role,
        cardId: opts['card-id'],
        attemptId: opts['attempt-id'] ?? 'w1',
        title: opts.title ?? '',
        stage: opts.stage ?? 'impl',
        workId: opts['work-id'] ?? '',
        workDir: opts['work-dir'] ?? '',
        channel: opts.channel ?? 'pipeline',
        msgId: opts['msg-id'] ?? '',
        parentCardId: opts['parent-card-id'] || null,
        note: opts.note ?? '',
      });
      console.log(JSON.stringify({ ok: true, ...res }));
      process.exit(0);
      break;
    }
    case 'close-ledger-card': {
      const res = await closeWorkLedgerCard({
        ledgerDir: opts['ledger-dir'] ?? process.env.NAIA_WORK_LEDGER_DIR ?? DEFAULT_WORK_LEDGER_DIR,
        role: opts.role,
        cardId: opts['card-id'],
        status: opts.status,
        reason: opts.reason ?? '',
        workDir: opts['work-dir'] ?? '',
        note: opts.note ?? '',
      });
      console.log(JSON.stringify({ ok: true, ...res }));
      process.exit(0);
      break;
    }
    case 'validate-deploy': {
      const text = readTextOrStdin(opts.brief);
      const parsed = parseBrief(text, { aliases });
      if (!parsed.ok) {
        console.log(JSON.stringify({ status: 'REJECT', code: 'BRIEF_INVALID', detail: parsed.errors.join('; ') }));
        process.exit(1);
      }
      const brief = parsed.brief;
      const runners = JSON.parse(fs.readFileSync(opts.runners, 'utf8'));
      const ledgerDir = opts['ledger-dir'] ?? process.env.NAIA_WORK_LEDGER_DIR ?? '';
      const role = opts.role ?? brief.headers?.role ?? '';
      const attempt = opts.attempt ?? brief.headers?.source_attempt ?? brief.headers?.attempt_id ?? 'w1';

      let receiptPath = opts.receipt ?? '';
      let sourceReceipt = null;
      if (brief.env === 'prod') {
        if (!ledgerDir || !role || !brief.source_work) {
          console.log(JSON.stringify({ status: 'REJECT', code: 'PERMANENT_FAIL (NON_CANONICAL_RECEIPT_PATH)' }));
          process.exit(1);
        }
        const canonicalPath = canonicalReceiptPath(ledgerDir, role, brief.source_work, attempt);
        if (receiptPath && path.resolve(receiptPath) !== path.resolve(canonicalPath)) {
          console.log(JSON.stringify({ status: 'REJECT', code: 'PERMANENT_FAIL (NON_CANONICAL_RECEIPT_PATH)' }));
          process.exit(1);
        }
        receiptPath = canonicalPath;
      } else if (ledgerDir && role && brief.source_work) {
        const canonicalPath = canonicalReceiptPath(ledgerDir, role, brief.source_work, attempt);
        if (!receiptPath && fs.existsSync(canonicalPath)) {
          receiptPath = canonicalPath;
        }
      }
      if (receiptPath && fs.existsSync(receiptPath)) {
        sourceReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      }
      const approval = opts.approval && opts.approval !== 'null' && fs.existsSync(opts.approval)
        ? JSON.parse(fs.readFileSync(opts.approval, 'utf8'))
        : null;

      let liveApprovalVerified;
      if (brief.env === 'prod') {
        const apiBase = opts['approval-api-url'] ?? process.env.NAIA_MESSENGER_URL ?? '';
        const apiToken = opts['approval-token'] ?? process.env.NAIA_MESSENGER_TOKEN ?? '';
        if (!apiBase || !apiToken) {
          console.log(JSON.stringify({ status: 'REJECT', code: 'PERMANENT_FAIL (APPROVAL_UNVERIFIED)' }));
          process.exit(1);
        }
        const live = await verifyLiveDeployApproval({ apiBase, token: apiToken, approval, brief });
        if (!live.ok) {
          console.log(JSON.stringify({ status: 'REJECT', code: live.code }));
          process.exit(1);
        }
        liveApprovalVerified = true;
      }

      const verdict = validateDeployRequest({
        brief,
        runners,
        sourceReceipt,
        approval,
        allowedRunners: opts['allowed-runners'],
        liveApprovalVerified,
      });
      if (!verdict.ok) {
        console.log(JSON.stringify({ status: 'REJECT', code: verdict.code }));
        process.exit(1);
      }
      const spec = runners[brief.runner];
      console.log(JSON.stringify({
        status: 'READY',
        code: verdict.code,
        env: brief.env,
        commit: brief.commit,
        cmd: spec.cmd,
        runner: brief.runner,
        receiptPath,
      }));
      process.exit(0);
      break;
    }
    case 'sanitize': {
      const raw = readTextOrStdin(opts.in ?? opts.file);
      const out = opts.json === 'true'
        ? `${JSON.stringify(sanitizeData(JSON.parse(raw)), null, 2)}\n`
        : sanitizeString(raw);
      if (opts.out) {
        fs.mkdirSync(path.dirname(opts.out), { recursive: true });
        const tmpPath = path.join(path.dirname(opts.out), atomicTempName(opts.out));
        fs.writeFileSync(tmpPath, out);
        fs.renameSync(tmpPath, opts.out);
      } else {
        process.stdout.write(out);
      }
      process.exit(0);
      break;
    }
    case 'check-deps': {
      const res = checkDependencies({
        designWorkDir: opts['design-dir'],
        liveDesignSha256: opts['live-design-sha'],
        liveOriginSha256: opts['live-origin-sha'],
        createdAt: opts['created-at'] ?? null,
      });
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'check-diff-policy': {
      const changedFiles = opts.files
        ? String(opts.files).split(',').map((s) => s.trim()).filter(Boolean)
        : null;
      const res = evaluateDiffPolicy({
        repoDir: opts['repo-dir'] ?? null,
        baseRef: opts['base-ref'] ?? null,
        stage: opts.stage ?? 'impl',
        changedFiles,
        dirty: opts.dirty === 'true',
        expectedWorkspaceSha256: opts['expected-workspace-sha'] ?? null,
      });
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
      break;
    }
    case 'snapshot-freeze': {
      if (!opts.dir) {
        console.error('usage: pipeline-core.mjs snapshot-freeze --dir <snapshot-dir>');
        process.exit(2);
      }
      const res = freezeSnapshot(opts.dir);
      console.log(JSON.stringify(res));
      process.exit(0);
      break;
    }
    case 'build-review-prompt': {
      const prompt = buildReviewPrompt({
        workDir: opts['work-dir'] ?? '',
        slug: opts.slug ?? 'work',
        gen: Number(opts.gen ?? 1),
        round: Number(opts.round ?? 1),
        attempt: Number(opts.attempt ?? 1),
        reviewMode: opts.blind === 'true' ? 'blind' : (opts['review-mode'] ?? 'standard'),
        repoDir: opts['repo-dir'] ?? '',
        baseRef: opts['base-ref'] ?? '',
      });
      if (opts.out) {
        fs.mkdirSync(path.dirname(opts.out), { recursive: true });
        const tmpPath = path.join(path.dirname(opts.out), atomicTempName(opts.out));
        fs.writeFileSync(tmpPath, prompt, { mode: 0o660 });
        fs.renameSync(tmpPath, opts.out);
      } else {
        process.stdout.write(prompt);
      }
      process.exit(0);
      break;
    }
    case 'spec-back': {
      if (!opts['work-dir'] || !opts.reason) {
        console.error('usage: pipeline-core.mjs spec-back --work-dir <dir> --reason <text> [--failures-dir <dir>] [--work-id <id>] [--stage <stage>] [--json]');
        process.exit(2);
      }
      const res = createSpecBack({
        workDir: opts['work-dir'],
        reason: opts.reason,
        failuresDir: opts['failures-dir'] ?? null,
        workId: opts['work-id'] ?? null,
        stage: opts.stage ?? null,
      });
      console.log(opts.json === 'true' ? JSON.stringify(res, null, 2) : JSON.stringify(res));
      process.exit(0);
      break;
    }
    default: {
      console.error('usage: pipeline-core.mjs {parse-brief|verdict|adjudicate-design|check-r2-scope|evaluate-design-loop|write-receipt|upsert-ledger-card|close-ledger-card|validate-deploy|sanitize|check-deps|check-diff-policy|snapshot-freeze|build-review-prompt|spec-back} [...]');
      process.exit(2);
    }
  }
}

const isDirectExecution = process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, code: err?.code ?? 'CLI_ERROR', message: err?.message ?? String(err) }));
    process.exit(1);
  });
}
