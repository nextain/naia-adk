#!/usr/bin/env node
/**
 * fetch-origin-context.mjs - AX / Discord / internal origin collector.
 *
 * Builds the full AX origin context for one work item:
 *  - reply chain (target + reply_to_id ancestors, max 20 hops, cycle-guarded)
 *  - saturated thread pagination (`GET /channels/:id/threads/:rootId/messages`,
 *    `limit <= 100`, `before=<oldest_id>` until page returns `< limit`)
 *  - bounded channel backfill (`GET /channels/:id/messages`, ULID cursors
 *    `limit=<older>&before=<target.id>` and `limit=<newer>&since=<target.id>`,
 *    defaults `older: 10, newer: 10` via `NAIA_ORIGIN_OLDER_LIMIT` /
 *    `NAIA_ORIGIN_NEWER_LIMIT`)
 *  - long bodies (>6KB preserved in ORIGIN-FULL.md, capped in ORIGIN.md)
 *  - DM channels (`dm:*`) and `internal` evidence files
 *  - `origin_sha256` fingerprinting
 *
 * Every persisted artifact passes through `sanitizeData()` first: zero bytes
 * of proxy secrets, tokens, or auth headers may land in ORIGIN.md,
 * ORIGIN-FULL.md, evidence files, crash-recovered `.json` / `.raw.md`
 * payloads, or error logs. A `/me` `min_created_at`/`minCreatedAt` 404 is
 * classified via `classifyMeError` as ORIGIN_AUTH_SCOPE_ERROR (restricted
 * token) vs ORIGIN_NOT_FOUND (genuinely absent resource).
 *
 * This module is transport-agnostic: callers inject `getMessage`,
 * `listThreadMessages`, `listChannelMessages`, and optional `getMe`. The CLI
 * wraps an HTTP transport supplied through environment configuration.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeOriginSha256, fingerprintInternal, sanitizeData, ORIGIN_DOC_MAX_BYTES, originBriefMaxBytes } from './pipeline-core.mjs';

export const MAX_ANCESTOR_HOPS = 20;
export const THREAD_PAGE_LIMIT = 100;
export const MAX_API_LIST_LIMIT = 100;
export const RESUME_ATTEMPTS_MAX = 5;
export const DEFAULT_CHANNEL_OLDER_LIMIT = 10;
export const DEFAULT_CHANNEL_NEWER_LIMIT = 10;

/** Bounded channel-backfill window; overrides via `NAIA_ORIGIN_OLDER_LIMIT` / `NAIA_ORIGIN_NEWER_LIMIT`. */
export function channelBackfillLimits(env = process.env) {
  const olderRaw = Number(env?.NAIA_ORIGIN_OLDER_LIMIT);
  const newerRaw = Number(env?.NAIA_ORIGIN_NEWER_LIMIT);
  return {
    older: Number.isFinite(olderRaw) && olderRaw > 0 ? Math.min(Math.trunc(olderRaw), MAX_API_LIST_LIMIT) : DEFAULT_CHANNEL_OLDER_LIMIT,
    newer: Number.isFinite(newerRaw) && newerRaw > 0 ? Math.min(Math.trunc(newerRaw), MAX_API_LIST_LIMIT) : DEFAULT_CHANNEL_NEWER_LIMIT,
  };
}

function clampLimit(limit, fallback = THREAD_PAGE_LIMIT) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) return Math.min(fallback, MAX_API_LIST_LIMIT);
  return Math.min(Math.trunc(n), MAX_API_LIST_LIMIT);
}

function msgIdOf(msg) {
  return String(msg?.id ?? msg?.msg_id ?? '');
}

function explicitThreadCountOf(msg) {
  const n = msg?.explicit_thread_reply_count;
  return Number.isInteger(n) ? n : 0;
}

/**
 * Collect the reply ancestry of `target` (up to 20 hops, cycle-guarded).
 * Returns `{ chain, byId, visited, truncated }`.
 */
export async function collectReplyChain(target, getMessage, { maxHops = MAX_ANCESTOR_HOPS } = {}) {
  const byId = new Map();
  const chain = [];
  const visited = new Set();
  let cursor = target;
  let truncated = false;
  for (let hop = 0; hop <= maxHops; hop += 1) {
    if (!cursor) break;
    const id = msgIdOf(cursor);
    if (!id || visited.has(id)) break;
    visited.add(id);
    byId.set(id, cursor);
    chain.push(cursor);
    const parentId = cursor.reply_to_id ?? cursor.replyToId ?? null;
    if (parentId == null) break;
    if (hop === maxHops) {
      truncated = true;
      break;
    }
    try {
      const parent = await getMessage(parentId);
      if (!parent) break;
      cursor = parent;
    } catch {
      break;
    }
  }
  return { chain, byId, visited, truncated };
}

/**
 * Drain one thread to a fixed cutoff using `before=<oldest_id>` cursors.
 * `listThreadMessages({ channelId, rootId, before, since, limit })` returns
 * `{ root?, messages }` (with `limit <= 100`). Continues paginating until a
 * page returns fewer than `limit` messages (or `cutoffId` is reached, or no
 * new cursor progress is possible) - never truncates just because `hasMore`
 * is absent from the server payload.
 */
export async function paginateThread(
  rootId,
  listThreadMessages,
  byId,
  { channelId = null, cutoffId = null, limit = THREAD_PAGE_LIMIT } = {},
) {
  const effectiveLimit = clampLimit(limit, THREAD_PAGE_LIMIT);
  let before = null;
  const since = null;
  let pages = 0;
  for (;;) {
    const page = await listThreadMessages({ channelId, rootId, before, since, limit: effectiveLimit });
    if (page?.root) {
      const rootMsgId = msgIdOf(page.root);
      if (rootMsgId && !byId.has(rootMsgId)) byId.set(rootMsgId, page.root);
    }
    const messages = Array.isArray(page?.messages) ? page.messages : [];
    if (messages.length === 0) break;
    for (const m of messages) {
      const id = msgIdOf(m);
      if (id && !byId.has(id)) byId.set(id, m);
    }
    pages += 1;
    if (cutoffId != null && messages.some((m) => msgIdOf(m) === String(cutoffId))) break;
    if (page?.hasMore === false) break;
    if (messages.length < effectiveLimit) break;
    const ids = messages.map(msgIdOf).filter(Boolean);
    if (ids.length === 0) break;
    const oldestId = ids.reduce((min, id) => (id < min ? id : min), ids[0]);
    if (!oldestId || oldestId === before) break;
    before = oldestId;
    if (pages >= 200) break;
  }
  return { pages };
}

/**
 * Unified collection: ancestors first, then every implicated thread drained
 * to its cutoff; when no thread root exists, run bounded channel backfill
 * using ULID cursors (`limit=<older>&before=<target.id>` and
 * `limit=<newer>&since=<target.id>`, defaults `10`/`10` via
 * `NAIA_ORIGIN_OLDER_LIMIT` / `NAIA_ORIGIN_NEWER_LIMIT`).
 * Throws `ORIGIN_INCOMPLETE_HISTORY` when resume state is not exhausted
 * within the attempt budget.
 */
export async function collectOriginContext(
  target,
  { getMessage, listThreadMessages, listChannelMessages } = {},
  { resumeState = null, attemptsUsed = 0 } = {},
) {
  if (typeof getMessage !== 'function') throw new Error('ORIGIN_TRANSPORT_MISSING (getMessage)');
  const { chain, byId } = await collectReplyChain(target, getMessage);
  const roots = new Set();
  const rootChannels = new Map();
  for (const m of [target, ...chain]) {
    const ch = m?.channel_id ?? m?.channelId ?? target?.channel_id ?? target?.channelId ?? null;
    const root = m?.thread_root_id ?? m?.threadRootId ?? null;
    if (root != null) {
      const key = String(root);
      roots.add(key);
      if (ch != null && !rootChannels.has(key)) rootChannels.set(key, String(ch));
    } else if (m?.thread_title != null || explicitThreadCountOf(m) > 0) {
      const key = msgIdOf(m);
      if (key) {
        roots.add(key);
        if (ch != null && !rootChannels.has(key)) rootChannels.set(key, String(ch));
      }
    }
  }
  if (roots.size > 0 && typeof listThreadMessages === 'function') {
    for (const rootId of roots) {
      const cutoff = resumeState?.cutoffs?.[rootId] ?? null;
      const channelId = rootChannels.get(rootId) ?? target?.channel_id ?? target?.channelId ?? null;
      await paginateThread(rootId, listThreadMessages, byId, { channelId, cutoffId: cutoff });
    }
  } else if (roots.size === 0 && typeof listChannelMessages === 'function') {
    const channelId = target?.channel_id ?? target?.channelId ?? null;
    const targetId = msgIdOf(target);
    if (channelId != null && targetId) {
      const { older: olderLimit, newer: newerLimit } = channelBackfillLimits();
      const older = await listChannelMessages({ channelId, limit: olderLimit, before: targetId });
      const newer = await listChannelMessages({ channelId, limit: newerLimit, since: targetId });
      for (const m of [...(older?.messages ?? []), ...(newer?.messages ?? [])]) {
        const id = msgIdOf(m);
        if (id && !byId.has(id)) byId.set(id, m);
      }
    }
  }
  if (!byId.has(msgIdOf(target))) {
    if (attemptsUsed >= RESUME_ATTEMPTS_MAX) {
      const err = new Error(`incomplete origin history after ${attemptsUsed} resume attempts`);
      err.code = 'ORIGIN_INCOMPLETE_HISTORY';
      throw err;
    }
    return { byId, chain, complete: false, attemptsUsed: attemptsUsed + 1 };
  }
  for (const m of chain) {
    if (!byId.has(msgIdOf(m))) {
      if (attemptsUsed >= RESUME_ATTEMPTS_MAX) {
        const err = new Error(`incomplete origin history after ${attemptsUsed} resume attempts`);
        err.code = 'ORIGIN_INCOMPLETE_HISTORY';
        throw err;
      }
      return { byId, chain, complete: false, attemptsUsed: attemptsUsed + 1 };
    }
  }
  return { byId, chain, complete: true, attemptsUsed };
}

/** Render the canonical full-fidelity origin document (never truncated). */
export function renderOriginFull(messages) {
  const lines = ['# ORIGIN-FULL', ''];
  const sorted = [...messages].sort((a, b) => String(msgIdOf(a)).localeCompare(String(msgIdOf(b))));
  for (const m of sorted) {
    lines.push(`## ${msgIdOf(m)}`);
    if (m?.author != null) lines.push(`author: ${m.author}`);
    if (m?.channel_id != null) lines.push(`channel: ${m.channel_id}`);
    if (m?.created_at != null) lines.push(`created_at: ${m.created_at}`);
    lines.push('');
    lines.push(String(m?.body ?? ''));
    lines.push('');
  }
  return lines.join('\n');
}

/** Summarize ORIGIN-FULL down to the <= 6,144-byte ORIGIN.md brief (quota diet). */
export function renderOriginBrief(fullDoc, { maxBytes = ORIGIN_DOC_MAX_BYTES } = {}) {
  const buf = Buffer.from(fullDoc, 'utf8');
  if (buf.length <= maxBytes) return fullDoc;
  const marker = '\n\n[truncated: full context in ORIGIN-FULL.md]';
  const contentLimit = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  // Back up over UTF-8 continuation bytes so the capped document never
  // contains a replacement character from splitting a multibyte code point.
  let end = Math.min(contentLimit, buf.length);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString('utf8')}${marker}`;
}

/**
 * Extract the visibility floor (`min_created_at` or `minCreatedAt`) from a
 * `/me` response payload. Returns a number when restricted, or `null` when
 * the token has unlimited history scope.
 */
export function extractMeMinCreatedAt(me) {
  if (!me || typeof me !== 'object') return null;
  const raw = me.min_created_at !== undefined ? me.min_created_at : me.minCreatedAt;
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Classify a `/me` lookup 404: restricted tokens yield
 * ORIGIN_AUTH_SCOPE_ERROR, genuinely absent resources ORIGIN_NOT_FOUND.
 */
export function classifyMeError({ status, hasUnlimitedScope }) {
  if (status !== 404) return 'ORIGIN_OK';
  return hasUnlimitedScope ? 'ORIGIN_NOT_FOUND' : 'ORIGIN_AUTH_SCOPE_ERROR';
}

/**
 * Fetch the target message via `transport.getMessage(targetId)`. On 404,
 * probes `transport.getMe()` (accepting both `min_created_at` and
 * `minCreatedAt`) and classifies via `classifyMeError`.
 */
export async function fetchTargetMessage(targetId, transport, { fallbackChannel = null } = {}) {
  if (!transport || typeof transport.getMessage !== 'function') {
    throw Object.assign(new Error('ORIGIN_TRANSPORT_MISSING'), { code: 'ORIGIN_TRANSPORT_MISSING' });
  }
  try {
    const msg = await transport.getMessage(targetId);
    if (!msg) {
      throw Object.assign(new Error('origin message missing'), { status: 404 });
    }
    if (fallbackChannel != null && msg.channel_id == null && msg.channelId == null) {
      return { ...msg, channel_id: fallbackChannel };
    }
    return msg;
  } catch (err) {
    if (err?.status === 404) {
      let hasUnlimitedScope = false;
      if (typeof transport.getMe === 'function') {
        try {
          const me = await transport.getMe({ min_created_at: 0 });
          const floor = extractMeMinCreatedAt(me);
          hasUnlimitedScope = floor === null;
        } catch (meErr) {
          hasUnlimitedScope = false;
          if (meErr?.status !== 404) {
            // Non-404 /me failure cannot prove unlimited scope; fail closed.
            hasUnlimitedScope = false;
          }
        }
      }
      const code = classifyMeError({ status: 404, hasUnlimitedScope });
      throw Object.assign(new Error(`origin target fetch 404: ${code}`), { code, status: 404 });
    }
    throw err;
  }
}

/**
 * Write ORIGIN.md, ORIGIN-FULL.md, and .origin-verified.json for one origin.
 * `kind` is `ax`, `discord`, or `internal`. All artifacts are sanitized;
 * `internal` origins additionally record hash-only fingerprints and the
 * caller must unlink the raw brief (`.raw.md`) immediately afterwards.
 */
export function writeOriginArtifacts({
  outDir,
  kind,
  messages = [],
  originTarget = {},
  internalBasis = null,
  extraSecrets = [],
} = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const fullDoc = renderOriginFull(messages);
  const sanitizedFull = sanitizeData(fullDoc, extraSecrets);
  const sanitizedBrief = sanitizeData(renderOriginBrief(fullDoc, { maxBytes: originBriefMaxBytes() }), extraSecrets);
  const internalFp = kind === 'internal' && internalBasis ? fingerprintInternal(internalBasis) : null;
  const originSha256 = internalFp ? internalFp.origin_sha256 : computeOriginSha256(sanitizedFull);
  fs.writeFileSync(path.join(outDir, 'ORIGIN-FULL.md'), sanitizedFull);
  fs.writeFileSync(path.join(outDir, 'ORIGIN.md'), sanitizedBrief);
  const verified = {
    schema: 2,
    kind,
    origin_sha256: originSha256,
    message_count: messages.length,
    brief_bytes: Buffer.byteLength(sanitizedBrief, 'utf8'),
    ...(internalFp
      ? { brief_raw_sha256: internalFp.brief_raw_sha256, basis_raw_sha256: internalFp.basis_raw_sha256 }
      : {}),
    target: sanitizeData(originTarget, extraSecrets),
  };
  fs.writeFileSync(path.join(outDir, '.origin-verified.json'), `${JSON.stringify(verified, null, 2)}\n`);
  return { originSha256, messageCount: messages.length, verified };
}

function printUsage() {
  console.log('usage: fetch-origin-context.mjs --target <id> --channel <id> --kind ax|discord|internal --out-dir <dir> [--brief <file>] [--basis <file1,file2>]');
}

function parseArgs(argv) {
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

/**
 * HTTP transport matching `packages/server/src/routes/portal-messenger.ts`:
 *  - authenticates with `x-ax-agent-token: <token>`
 *  - thread endpoint: `GET /channels/:id/threads/:rootId/messages` (`limit <= 100`)
 *  - channel backfill: `GET /channels/:id/messages` (`limit <= 100`, ULID `before`/`since`)
 *  - message lookup: `GET /messages/:id`
 *  - scope probe: `GET /me?min_created_at=0`
 */
export function createHttpTransport({ baseUrl, token, fetchImpl = globalThis.fetch } = {}) {
  if (!baseUrl || !token || typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('ORIGIN_TRANSPORT_MISSING'), { code: 'ORIGIN_TRANSPORT_MISSING' });
  }
  const request = async (route, query = {}) => {
    const url = new URL(route, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    for (const [key, value] of Object.entries(query)) {
      if (value != null && value !== '') url.searchParams.set(key, String(value));
    }
    const response = await fetchImpl(url, { headers: { 'x-ax-agent-token': token } });
    if (!response.ok) throw Object.assign(new Error(`origin HTTP ${response.status}`), { status: response.status });
    return response.json();
  };
  return {
    getMe: (query = {}) => request('me', { min_created_at: 0, ...query }),
    getMessage: (id) => request(`messages/${encodeURIComponent(id)}`),
    listThreadMessages: ({ channelId, rootId, limit = THREAD_PAGE_LIMIT, before = null, since = null }) => {
      if (!channelId) {
        throw Object.assign(new Error('ORIGIN_CHANNEL_REQUIRED (listThreadMessages)'), { code: 'ORIGIN_CHANNEL_REQUIRED' });
      }
      return request(
        `channels/${encodeURIComponent(channelId)}/threads/${encodeURIComponent(rootId)}/messages`,
        { limit: clampLimit(limit, THREAD_PAGE_LIMIT), before, since },
      );
    },
    listChannelMessages: ({ channelId, limit = THREAD_PAGE_LIMIT, before = null, since = null }) => {
      if (!channelId) {
        throw Object.assign(new Error('ORIGIN_CHANNEL_REQUIRED (listChannelMessages)'), { code: 'ORIGIN_CHANNEL_REQUIRED' });
      }
      return request(
        `channels/${encodeURIComponent(channelId)}/messages`,
        { limit: clampLimit(limit, THREAD_PAGE_LIMIT), before, since },
      );
    },
  };
}

const isMain = (() => {
  if (process.argv[1] == null) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.target || !opts.channel || !opts.kind || !opts['out-dir']) {
    printUsage();
    process.exit(2);
  }
  if (!['ax', 'discord', 'internal'].includes(opts.kind)) {
    console.error(`result: failed code=ORIGIN_INVALID_KIND kind=${opts.kind}`);
    process.exit(2);
  }
  try {
    if (opts.kind === 'internal') {
      const rawBriefBytes = opts.brief && fs.existsSync(opts.brief)
        ? fs.readFileSync(opts.brief)
        : Buffer.from(String(opts.target), 'utf8');
      const basisFiles = [];
      if (opts.basis) {
        for (const p of String(opts.basis).split(',').map((s) => s.trim()).filter(Boolean)) {
          basisFiles.push({ relpath: p, bytes: fs.readFileSync(p) });
        }
      }
      const target = {
        id: opts.target,
        channel_id: opts.channel,
        body: rawBriefBytes.toString('utf8'),
      };
      writeOriginArtifacts({
        outDir: opts['out-dir'],
        kind: 'internal',
        messages: [target],
        originTarget: { id: opts.target, channel_id: opts.channel },
        internalBasis: { rawBriefBytes, basisFiles },
      });
      console.log(`result: done kind=internal messages=1`);
      process.exit(0);
    }

    const apiBase = process.env.NAIA_ORIGIN_API_BASE || process.env.NAIA_MESSENGER_URL || '';
    const apiToken = process.env.NAIA_MESSENGER_TOKEN ?? '';
    if (!apiBase || !apiToken) {
      console.error('ORIGIN_TRANSPORT_MISSING (set NAIA_MESSENGER_URL and NAIA_MESSENGER_TOKEN)');
      process.exit(1);
    }
    const transport = createHttpTransport({ baseUrl: apiBase, token: apiToken });
    const target = await fetchTargetMessage(opts.target, transport, { fallbackChannel: opts.channel });
    const collected = await collectOriginContext(target, transport);
    if (!collected.complete) {
      const err = new Error('incomplete origin history; resume via saved state');
      err.code = 'ORIGIN_INCOMPLETE_HISTORY';
      throw err;
    }
    writeOriginArtifacts({
      outDir: opts['out-dir'],
      kind: opts.kind,
      messages: [...collected.byId.values()],
      originTarget: target,
    });
    console.log(`result: done kind=${opts.kind} messages=${collected.byId.size}`);
  } catch (err) {
    console.error(`result: failed code=${err?.code ?? 'ORIGIN_FETCH_FAILED'}`);
    process.exit(1);
  }
}
