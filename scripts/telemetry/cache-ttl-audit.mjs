#!/usr/bin/env node
/**
 * Cache TTL Telemetry & Placement Audit (`scripts/telemetry/cache-ttl-audit.mjs`)
 *
 * Measures prompt-cache hit economics under short-TTL (default 5m / 300s) vs.
 * long-TTL (default 30m / 1800s) caching policies from multi-format JSONL
 * transcript and usage logs (Antigravity, Claude, Codex, OpenAI, Gemini).
 *
 * Privacy guarantee: only timestamps, sanitized metadata (session_id, role,
 * model), and numeric token counters are extracted. Message bodies, prompts,
 * tool payloads, and secrets are never retained or emitted.
 *
 * Usage:
 *   node scripts/telemetry/cache-ttl-audit.mjs \
 *     --input <file-or-dir> [--input <file-or-dir> ...] \
 *     [--short-ttl-sec 300] [--long-ttl-sec 1800] \
 *     [--json] [--out-md <file>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_SHORT_TTL_SEC = 300;
const DEFAULT_LONG_TTL_SEC = 1800;
const MAX_META_LEN = 128;

/**
 * Sanitize a short metadata label (session_id, role, model) so control
 * characters, newlines, or oversized strings cannot corrupt reports.
 */
function sanitizeLabel(value, fallback = 'unknown') {
  if (value === null || value === undefined) return fallback;
  const cleaned = String(value)
    .replace(/[\r\n\t|]+/g, ' ')
    .replace(/[^\x20-\x7E\u00A0-\uFFFF]/g, '')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_META_LEN ? cleaned.slice(0, MAX_META_LEN) : cleaned;
}

/**
 * Parse a timestamp value (ISO-8601 string, epoch ms, or epoch s) into epoch ms.
 * Returns null if invalid.
 */
function parseTimestampMs(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // Heuristic: < 1e11 is epoch seconds (valid through year 5138)
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseTimestampMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function toNonNegInt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  return 0;
}

function hasAnyKey(obj, keys) {
  if (!obj || typeof obj !== 'object') return false;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return true;
  }
  return false;
}

const USAGE_KEYS = [
  'cache_creation_input_tokens',
  'cache_write_tokens',
  'cache_creation_tokens',
  'cache_read_input_tokens',
  'cached_input_tokens',
  'cache_read_tokens',
  'cachedContentTokenCount',
  'input_tokens',
  'prompt_tokens',
  'promptTokenCount',
  'uncached_input_tokens',
  'output_tokens',
  'completion_tokens',
  'candidatesTokenCount',
  'prompt_tokens_details',
  'input_tokens_details',
  'cache_creation',
];

function locateUsageObject(obj) {
  const candidates = [
    obj.message?.usage,
    obj.payload?.info?.last_token_usage,
    obj.payload?.usage,
    obj.response?.usage,
    obj.usageMetadata,
    obj.usage,
    obj,
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      if (hasAnyKey(candidate, USAGE_KEYS)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Parse a single JSONL line (or already-parsed object) into a normalized
 * privacy-safe usage/timing record.
 *
 * Returns `null` when the line is empty, malformed JSON, or lacks a valid
 * timestamp. Missing usage fields are allowed (`has_usage: false`) so gap
 * distributions are still computed from timestamps.
 *
 * @param {string | Record<string, unknown>} rawLine
 * @param {{ sessionId?: string, role?: string, model?: string }} [defaults]
 */
export function parseUsageRecord(rawLine, defaults = {}) {
  let obj = rawLine;
  if (typeof rawLine === 'string') {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }

  const timestampMs = parseTimestampMs(
    obj.timestamp ??
      obj.created_at ??
      obj.ts ??
      obj.time ??
      obj.createdAt ??
      obj.event_time ??
      obj.payload?.timestamp ??
      obj.message?.timestamp,
  );
  if (timestampMs === null) {
    return null;
  }

  const sessionId = sanitizeLabel(
    obj.session_id ??
      obj.sessionId ??
      obj.conversation_id ??
      obj.conversationId ??
      obj.thread_id ??
      obj.threadId ??
      obj.payload?.session_id ??
      obj.metadata?.session_id ??
      defaults.sessionId,
    'unknown',
  );

  const role = sanitizeLabel(
    obj.agent_role ??
      obj.agentRole ??
      obj.role_name ??
      obj.roleName ??
      obj.metadata?.role ??
      obj.payload?.source?.subagent?.thread_spawn?.agent_role ??
      obj.role ??
      defaults.role,
    'unknown',
  );

  const model = sanitizeLabel(
    obj.model ??
      obj.message?.model ??
      obj.payload?.model ??
      obj.response?.model ??
      obj.metadata?.model ??
      defaults.model,
    'unknown',
  );

  const u = locateUsageObject(obj);
  let hasUsage = false;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;

  if (u) {
    hasUsage = true;

    const ephemeralWrite =
      toNonNegInt(u.cache_creation?.ephemeral_5m_input_tokens) +
      toNonNegInt(u.cache_creation?.ephemeral_1h_input_tokens);

    cacheWriteTokens = toNonNegInt(
      u.cache_creation_input_tokens ??
        u.cache_write_tokens ??
        u.cache_creation_tokens ??
        (ephemeralWrite > 0 ? ephemeralWrite : 0),
    );

    cacheReadTokens = toNonNegInt(
      u.cache_read_input_tokens ??
        u.cached_input_tokens ??
        u.cache_read_tokens ??
        u.prompt_tokens_details?.cached_tokens ??
        u.input_tokens_details?.cached_tokens ??
        u.cachedContentTokenCount ??
        0,
    );

    outputTokens = toNonNegInt(
      u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? 0,
    );

    if (u.uncached_input_tokens !== undefined && u.uncached_input_tokens !== null) {
      uncachedInputTokens = toNonNegInt(u.uncached_input_tokens);
    } else {
      const rawInput = toNonNegInt(
        u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? 0,
      );
      // OpenAI, Codex, and Gemini report total prompt/input tokens inclusive of
      // cached tokens, whereas Anthropic reports `input_tokens` excluding cache
      // read/creation tokens.
      const inputIncludesCached =
        u.prompt_tokens !== undefined ||
        u.promptTokenCount !== undefined ||
        u.cached_input_tokens !== undefined ||
        u.prompt_tokens_details !== undefined ||
        u.input_tokens_details !== undefined ||
        u.cachedContentTokenCount !== undefined;

      uncachedInputTokens = inputIncludesCached
        ? Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens)
        : rawInput;
    }
  }

  return {
    timestamp_ms: timestampMs,
    session_id: sessionId,
    role,
    model,
    has_usage: hasUsage,
    cache_write_tokens: cacheWriteTokens,
    cache_read_tokens: cacheReadTokens,
    uncached_input_tokens: uncachedInputTokens,
    output_tokens: outputTokens,
  };
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function formatRatio(readTokens, writeTokens) {
  if (writeTokens <= 0) return null;
  return round4(readTokens / writeTokens);
}

/**
 * Deterministically recommend a cache TTL placement policy from aggregated metrics.
 *
 * Rules (evaluated in priority order):
 *   1. `INSUFFICIENT_DATA`: 0 sessions.
 *   2. `DISABLE_CACHE_OR_BATCH`: >= 50% of sessions are 1–2 turn one-shots.
 *   3. `PREFER_LONG_TTL`: >= 25% of inter-turn gaps fall in short..long TTL risk zone.
 *   4. `KEEP_SHORT_TTL`: >= 70% of inter-turn gaps <= short TTL on multi-turn sessions.
 *   5. `REVIEW_WORKLOAD`: mixed or cold-dominated multi-turn workload.
 */
export function recommendPlacement(metrics) {
  const totalSessions = metrics?.total_sessions ?? 0;
  if (totalSessions <= 0) {
    return {
      action: 'INSUFFICIENT_DATA',
      reason: 'No valid sessions found in input telemetry.',
    };
  }

  const oneShotShare = metrics.one_shot_session_share ?? 0;
  const totalGaps = metrics.total_gaps ?? 0;
  const shortHitShare = metrics.gap_buckets?.short_hit?.share ?? 0;
  const midRiskShare = metrics.gap_buckets?.mid_risk?.share ?? 0;

  if (oneShotShare >= 0.5) {
    return {
      action: 'DISABLE_CACHE_OR_BATCH',
      reason: `${(oneShotShare * 100).toFixed(1)}% of sessions are 1-2 turn one-shots (>= 50%); cache writes rarely amortize.`,
    };
  }

  if (totalGaps > 0 && midRiskShare >= 0.25) {
    return {
      action: 'PREFER_LONG_TTL',
      reason: `${(midRiskShare * 100).toFixed(1)}% of inter-turn gaps fall in the short-TTL miss / long-TTL hit zone (>= 25%).`,
    };
  }

  if (totalGaps > 0 && shortHitShare >= 0.7) {
    return {
      action: 'KEEP_SHORT_TTL',
      reason: `${(shortHitShare * 100).toFixed(1)}% of inter-turn gaps stay within short TTL (>= 70%) on multi-turn bursty sessions.`,
    };
  }

  return {
    action: 'REVIEW_WORKLOAD',
    reason: `Mixed gap profile (${(shortHitShare * 100).toFixed(1)}% short-hit, ${(midRiskShare * 100).toFixed(1)}% mid-risk, ${(oneShotShare * 100).toFixed(1)}% one-shot); evaluate per-role batching or cold-miss pruning.`,
  };
}

function buildAggregate(sessionList) {
  let totalTurns = 0;
  let oneShotSessions = 0;
  let shortHit = 0;
  let midRisk = 0;
  let coldMiss = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let uncachedInputTokens = 0;
  let outputTokens = 0;

  for (const s of sessionList) {
    totalTurns += s.turns;
    if (s.is_one_shot) oneShotSessions += 1;
    shortHit += s.gap_buckets.short_hit;
    midRisk += s.gap_buckets.mid_risk;
    coldMiss += s.gap_buckets.cold_miss;
    cacheWriteTokens += s.tokens.cache_write_tokens;
    cacheReadTokens += s.tokens.cache_read_tokens;
    uncachedInputTokens += s.tokens.uncached_input_tokens;
    outputTokens += s.tokens.output_tokens;
  }

  const totalSessions = sessionList.length;
  const totalGaps = shortHit + midRisk + coldMiss;
  const oneShotShare = totalSessions > 0 ? round4(oneShotSessions / totalSessions) : 0;
  const shortShare = totalGaps > 0 ? round4(shortHit / totalGaps) : 0;
  const midShare = totalGaps > 0 ? round4(midRisk / totalGaps) : 0;
  const coldShare = totalGaps > 0 ? round4(coldMiss / totalGaps) : 0;

  const metrics = {
    total_sessions: totalSessions,
    total_turns: totalTurns,
    one_shot_sessions: oneShotSessions,
    one_shot_session_share: oneShotShare,
    total_gaps: totalGaps,
    gap_buckets: {
      short_hit: { count: shortHit, share: shortShare },
      mid_risk: { count: midRisk, share: midShare },
      cold_miss: { count: coldMiss, share: coldShare },
    },
    tokens: {
      cache_write_tokens: cacheWriteTokens,
      cache_read_tokens: cacheReadTokens,
      uncached_input_tokens: uncachedInputTokens,
      output_tokens: outputTokens,
      cache_read_to_write_ratio: formatRatio(cacheReadTokens, cacheWriteTokens),
    },
    short_ttl_miss_risk: {
      at_risk_turns: midRisk,
      at_risk_share: midShare,
    },
  };

  return {
    ...metrics,
    recommendation: recommendPlacement(metrics),
  };
}

/**
 * Analyze normalized usage/timing records across sessions, roles, and models.
 *
 * @param {Array<ReturnType<typeof parseUsageRecord>>} records
 * @param {{ shortTtlSec?: number, longTtlSec?: number, skippedLines?: number }} [options]
 */
export function analyzeSessions(records, options = {}) {
  const shortTtlSec = options.shortTtlSec ?? DEFAULT_SHORT_TTL_SEC;
  const longTtlSec = options.longTtlSec ?? DEFAULT_LONG_TTL_SEC;
  const skippedLines = options.skippedLines ?? 0;

  if (!Number.isFinite(shortTtlSec) || shortTtlSec <= 0) {
    throw new Error(`Invalid shortTtlSec: ${shortTtlSec}`);
  }
  if (!Number.isFinite(longTtlSec) || longTtlSec <= shortTtlSec) {
    throw new Error(`Invalid longTtlSec (${longTtlSec}): must be greater than shortTtlSec (${shortTtlSec})`);
  }

  const bySession = new Map();
  for (const rec of records) {
    if (!rec || typeof rec.timestamp_ms !== 'number' || !Number.isFinite(rec.timestamp_ms)) {
      continue;
    }
    const sid = rec.session_id || 'unknown';
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(rec);
  }

  const sessions = [];
  for (const [sessionId, list] of [...bySession.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sorted = [...list].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    let shortHit = 0;
    let midRisk = 0;
    let coldMiss = 0;

    for (let i = 1; i < sorted.length; i += 1) {
      const gapSec = Math.max(0, (sorted[i].timestamp_ms - sorted[i - 1].timestamp_ms) / 1000);
      if (gapSec <= shortTtlSec) {
        shortHit += 1;
      } else if (gapSec <= longTtlSec) {
        midRisk += 1;
      } else {
        coldMiss += 1;
      }
    }

    let cacheWriteTokens = 0;
    let cacheReadTokens = 0;
    let uncachedInputTokens = 0;
    let outputTokens = 0;
    let role = 'unknown';
    let model = 'unknown';

    for (const r of sorted) {
      cacheWriteTokens += r.cache_write_tokens ?? 0;
      cacheReadTokens += r.cache_read_tokens ?? 0;
      uncachedInputTokens += r.uncached_input_tokens ?? 0;
      outputTokens += r.output_tokens ?? 0;
      if (role === 'unknown' && r.role && r.role !== 'unknown') role = r.role;
      if (model === 'unknown' && r.model && r.model !== 'unknown') model = r.model;
    }

    const turns = sorted.length;
    const totalGaps = shortHit + midRisk + coldMiss;

    sessions.push({
      session_id: sessionId,
      role,
      model,
      turns,
      is_one_shot: turns <= 2,
      total_gaps: totalGaps,
      gap_buckets: {
        short_hit: shortHit,
        mid_risk: midRisk,
        cold_miss: coldMiss,
      },
      tokens: {
        cache_write_tokens: cacheWriteTokens,
        cache_read_tokens: cacheReadTokens,
        uncached_input_tokens: uncachedInputTokens,
        output_tokens: outputTokens,
        cache_read_to_write_ratio: formatRatio(cacheReadTokens, cacheWriteTokens),
      },
      short_ttl_miss_risk_turns: midRisk,
    });
  }

  const byRoleMap = new Map();
  const byModelMap = new Map();

  for (const s of sessions) {
    if (!byRoleMap.has(s.role)) byRoleMap.set(s.role, []);
    byRoleMap.get(s.role).push(s);

    if (!byModelMap.has(s.model)) byModelMap.set(s.model, []);
    byModelMap.get(s.model).push(s);
  }

  const byRole = {};
  for (const [key, group] of [...byRoleMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byRole[key] = buildAggregate(group);
  }

  const byModel = {};
  for (const [key, group] of [...byModelMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byModel[key] = buildAggregate(group);
  }

  return {
    config: {
      short_ttl_sec: shortTtlSec,
      long_ttl_sec: longTtlSec,
    },
    skipped_lines: skippedLines,
    summary: buildAggregate(sessions),
    by_role: byRole,
    by_model: byModel,
    sessions,
  };
}

function fmtPct(share) {
  return `${((share ?? 0) * 100).toFixed(1)}%`;
}

function fmtNum(n) {
  return Number(n ?? 0).toLocaleString('en-US');
}

function fmtRatio(ratio) {
  return ratio === null || ratio === undefined ? 'N/A' : `${ratio.toFixed(2)}x`;
}

function fmtWindow(sec) {
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

/**
 * Render an audit report from `analyzeSessions` as a deterministic Markdown document.
 */
export function renderAuditMarkdown(report) {
  const shortLabel = fmtWindow(report.config.short_ttl_sec);
  const longLabel = fmtWindow(report.config.long_ttl_sec);
  const s = report.summary;

  const lines = [
    '# Cache TTL Telemetry & Placement Audit',
    '',
    `- **Short TTL window:** \`<= ${shortLabel}\` (${report.config.short_ttl_sec}s)`,
    `- **Long TTL risk window:** \`${shortLabel}..${longLabel}\` (${report.config.short_ttl_sec + 1}s..${report.config.long_ttl_sec}s)`,
    `- **Cold miss window:** \`> ${longLabel}\` (> ${report.config.long_ttl_sec}s)`,
    `- **Skipped lines (malformed/no timestamp):** ${fmtNum(report.skipped_lines)}`,
    '',
    '## Overall Summary',
    '',
    `| Metric | Value |`,
    `| --- | ---: |`,
    `| Total sessions | ${fmtNum(s.total_sessions)} |`,
    `| Total turns | ${fmtNum(s.total_turns)} |`,
    `| 1-2 turn one-shot sessions | ${fmtNum(s.one_shot_sessions)} (${fmtPct(s.one_shot_session_share)}) |`,
    `| Total inter-turn gaps | ${fmtNum(s.total_gaps)} |`,
    `| Short-TTL hit (\`<=${shortLabel}\`) | ${fmtNum(s.gap_buckets.short_hit.count)} (${fmtPct(s.gap_buckets.short_hit.share)}) |`,
    `| Short-TTL miss risk (\`${shortLabel}..${longLabel}\`) | ${fmtNum(s.gap_buckets.mid_risk.count)} (${fmtPct(s.gap_buckets.mid_risk.share)}) |`,
    `| Cold miss (\`>${longLabel}\`) | ${fmtNum(s.gap_buckets.cold_miss.count)} (${fmtPct(s.gap_buckets.cold_miss.share)}) |`,
    `| Cache write tokens | ${fmtNum(s.tokens.cache_write_tokens)} |`,
    `| Cache read tokens | ${fmtNum(s.tokens.cache_read_tokens)} |`,
    `| Uncached input tokens | ${fmtNum(s.tokens.uncached_input_tokens)} |`,
    `| Output tokens | ${fmtNum(s.tokens.output_tokens)} |`,
    `| Cache read/write ratio | ${fmtRatio(s.tokens.cache_read_to_write_ratio)} |`,
    '',
    `**Recommendation:** \`${s.recommendation.action}\` — ${s.recommendation.reason}`,
    '',
  ];

  const renderGroupTable = (title, groupObj) => {
    const entries = Object.entries(groupObj);
    if (entries.length === 0) return;
    lines.push(`## ${title}`, '');
    lines.push(
      `| Group | Sessions | One-Shot | Turns | <=${shortLabel} | ${shortLabel}..${longLabel} (Risk) | >${longLabel} | Read/Write | Recommendation |`,
    );
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const [name, g] of entries) {
      lines.push(
        `| ${name} | ${fmtNum(g.total_sessions)} | ${fmtPct(g.one_shot_session_share)} | ${fmtNum(g.total_turns)} | ${fmtPct(g.gap_buckets.short_hit.share)} | ${fmtPct(g.gap_buckets.mid_risk.share)} | ${fmtPct(g.gap_buckets.cold_miss.share)} | ${fmtRatio(g.tokens.cache_read_to_write_ratio)} | \`${g.recommendation.action}\` |`,
      );
    }
    lines.push('');
  };

  renderGroupTable('By Role', report.by_role);
  renderGroupTable('By Model', report.by_model);

  return lines.join('\n');
}

/**
 * Recursively collect `.jsonl` files from a list of file or directory paths.
 */
export function collectInputFiles(inputs) {
  const files = [];
  const seenDirs = new Set();
  const seenFiles = new Set();
  const addFile = (filePath) => {
    let canonical;
    try {
      canonical = fs.realpathSync(filePath);
    } catch {
      return;
    }
    if (seenFiles.has(canonical)) return;
    seenFiles.add(canonical);
    files.push(filePath);
  };
  const visit = (target) => {
    const resolved = path.resolve(target);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Input path does not exist: ${target}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      addFile(resolved);
      return;
    }
    if (stat.isDirectory()) {
      let canonicalDir;
      try {
        canonicalDir = fs.realpathSync(resolved);
      } catch {
        return;
      }
      if (seenDirs.has(canonicalDir)) return;
      seenDirs.add(canonicalDir);

      const entries = fs.readdirSync(resolved, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        const child = path.join(resolved, entry.name);
        if (entry.isSymbolicLink()) {
          let linkStat;
          try {
            linkStat = fs.statSync(child);
          } catch {
            continue;
          }
          if (linkStat.isDirectory()) {
            visit(child);
          } else if (linkStat.isFile() && entry.name.endsWith('.jsonl')) {
            addFile(child);
          }
        } else if (entry.isDirectory()) {
          visit(child);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          addFile(child);
        }
      }
    }
  };

  for (const input of inputs) {
    visit(input);
  }
  return files;
}

/**
 * Load and parse all records from the given JSONL files.
 */
export function loadRecordsFromFiles(files) {
  const records = [];
  let skippedLines = 0;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const defaultSessionId = path.basename(file, path.extname(file));
    const rawLines = content.split(/\r?\n/);
    for (const rawLine of rawLines) {
      if (!rawLine.trim()) continue;
      const parsed = parseUsageRecord(rawLine, { sessionId: defaultSessionId });
      if (parsed) {
        records.push(parsed);
      } else {
        skippedLines += 1;
      }
    }
  }

  return { records, skippedLines };
}

function parseCliArgs(argv) {
  const opts = {
    inputs: [],
    shortTtlSec: DEFAULT_SHORT_TTL_SEC,
    longTtlSec: DEFAULT_LONG_TTL_SEC,
    json: false,
    outMd: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--input') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --input');
      opts.inputs.push(val);
    } else if (arg.startsWith('--input=')) {
      const val = arg.slice('--input='.length);
      if (!val) throw new Error('Missing value for --input');
      opts.inputs.push(val);
    } else if (arg === '--short-ttl-sec') {
      opts.shortTtlSec = Number(argv[++i]);
    } else if (arg.startsWith('--short-ttl-sec=')) {
      opts.shortTtlSec = Number(arg.slice('--short-ttl-sec='.length));
    } else if (arg === '--long-ttl-sec') {
      opts.longTtlSec = Number(argv[++i]);
    } else if (arg.startsWith('--long-ttl-sec=')) {
      opts.longTtlSec = Number(arg.slice('--long-ttl-sec='.length));
    } else if (arg === '--out-md') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --out-md');
      opts.outMd = val;
    } else if (arg.startsWith('--out-md=')) {
      const val = arg.slice('--out-md='.length);
      if (!val) throw new Error('Missing value for --out-md');
      opts.outMd = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

const USAGE_TEXT = [
  'Usage: node scripts/telemetry/cache-ttl-audit.mjs --input <file-or-dir> [options]',
  '',
  'Options:',
  '  --input <path>          JSONL file or directory (repeatable, required)',
  '  --short-ttl-sec <sec>   Short TTL threshold in seconds (default: 300)',
  '  --long-ttl-sec <sec>    Long TTL threshold in seconds (default: 1800)',
  '  --json                  Emit JSON report to stdout',
  '  --out-md <file>         Write Markdown report to file',
  '  -h, --help              Show this help message',
].join('\n');

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE_TEXT}\n`);
    return 0;
  }
  if (opts.inputs.length === 0) {
    process.stderr.write(`Error: at least one --input is required.\n${USAGE_TEXT}\n`);
    return 2;
  }

  const files = collectInputFiles(opts.inputs);
  const { records, skippedLines } = loadRecordsFromFiles(files);
  const report = analyzeSessions(records, {
    shortTtlSec: opts.shortTtlSec,
    longTtlSec: opts.longTtlSec,
    skippedLines,
  });

  const markdown = renderAuditMarkdown(report);
  if (opts.outMd) {
    const outPath = path.resolve(opts.outMd);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, markdown, 'utf8');
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${markdown}\n`);
  }

  return 0;
}

const isDirectRun =
  process.argv[1] &&
  pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exit(code);
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exit(1);
  }
}
