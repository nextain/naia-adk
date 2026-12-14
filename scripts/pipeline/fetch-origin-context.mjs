#!/usr/bin/env node
/**
 * fetch-origin-context.mjs - AX / Discord / internal origin collector.
 *
 * Builds the full AX origin context for one work item:
 *  - reply chain (target + reply_to_id ancestors, max 20 hops, cycle-guarded)
 *  - saturated thread pagination (`before` / `since` cursors, 200-msg pages)
 *  - long bodies (>20KB preserved in ORIGIN-FULL.md, capped in ORIGIN.md)
 *  - DM channels (`dm:*`) and `internal` evidence files
 *  - `origin_sha256` fingerprinting
 *
 * Every persisted artifact passes through `sanitizeData()` first: zero bytes
 * of proxy secrets, tokens, or auth headers may land in ORIGIN.md,
 * ORIGIN-FULL.md, evidence files, crash-recovered `.json` / `.raw.md`
 * payloads, or error logs. A `/me` `min_created_at` 404 is classified as
 * ORIGIN_AUTH_SCOPE_ERROR (restricted token) vs ORIGIN_NOT_FOUND
 * (genuinely absent resource).
 *
 * This module is transport-agnostic: callers inject `getMessage`,
 * `listThreadMessages`, and `listChannelMessages`. The CLI wraps an
 * HTTP transport supplied through environment configuration.
 */
import fs from 'node:fs';
import path from 'node:path';
import { computeOriginSha256, fingerprintInternal, sanitizeData, ORIGIN_DOC_MAX_BYTES } from './pipeline-core.mjs';

export const MAX_ANCESTOR_HOPS = 20;
export const THREAD_PAGE_LIMIT = 200;
export const RESUME_ATTEMPTS_MAX = 5;

function msgIdOf(msg) {
  return String(msg?.id ?? msg?.msg_id ?? '');
}

function explicitThreadCountOf(msg) {
  const n = msg?.explicit_thread_reply_count;
  return Number.isInteger(n) ? n : 0;
}

/**
 * Collect the reply ancestry of `target` (up to 20 hops, cycle-guarded).
 * Returns `{ chain, visited, truncated }`.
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
 * Drain one thread to a fixed cutoff using `before` / `since` cursors.
 * `listThreadMessages({ rootId, before, since, limit })` must return
 * `{ messages, hasMore }`. Merges into `byId`; never drops {A,B,C,D,T}.
 */
export async function paginateThread(rootId, listThreadMessages, byId, { cutoffId = null, limit = THREAD_PAGE_LIMIT } = {}) {
  let before = null;
  let since = null;
  let pages = 0;
  for (;;) {
    const page = await listThreadMessages({ rootId, before, since, limit });
    const messages = page?.messages ?? [];
    if (messages.length === 0) break;
    for (const m of messages) {
      const id = msgIdOf(m);
      if (id && !byId.has(id)) byId.set(id, m);
    }
    pages += 1;
    if (cutoffId != null && messages.some((m) => msgIdOf(m) === String(cutoffId))) break;
    if (page?.hasMore !== true) break;
    const ids = messages.map(msgIdOf).filter(Boolean);
    before = ids[ids.length - 1] ?? before;
    if (pages > 200) break;
  }
  return { pages };
}

/**
 * Unified collection: ancestors first, then every implicated thread drained
 * to its cutoff, else a bounded channel backfill (`before=50` / `since=30`).
 * Throws `ORIGIN_INCOMPLETE_HISTORY` when resume state is not exhausted
 * within the attempt budget.
 */
export async function collectOriginContext(
  target,
  { getMessage, listThreadMessages, listChannelMessages },
  { resumeState = null, attemptsUsed = 0 } = {},
) {
  if (typeof getMessage !== 'function') throw new Error('ORIGIN_TRANSPORT_MISSING (getMessage)');
  const { chain, byId } = await collectReplyChain(target, getMessage);
  const roots = new Set();
  for (const m of [target, ...chain]) {
    const root = m?.thread_root_id ?? m?.threadRootId ?? null;
    if (root != null) roots.add(String(root));
    else if (m?.thread_title != null || explicitThreadCountOf(m) > 0) roots.add(msgIdOf(m));
  }
  if (typeof listThreadMessages === 'function') {
    for (const rootId of roots) {
      const cutoff = resumeState?.cutoffs?.[rootId] ?? null;
      await paginateThread(rootId, listThreadMessages, byId, { cutoffId: cutoff });
    }
  } else if (typeof listChannelMessages === 'function' && roots.size === 0) {
    const channelId = target?.channel_id ?? target?.channelId ?? null;
    if (channelId != null) {
      const older = await listChannelMessages({ channelId, before: 50 });
      const newer = await listChannelMessages({ channelId, since: 30 });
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

/** Summarize ORIGIN-FULL down to the <= 20,480-byte ORIGIN.md brief. */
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
 * Classify a `/me` lookup 404: restricted tokens yield
 * ORIGIN_AUTH_SCOPE_ERROR, genuinely absent resources ORIGIN_NOT_FOUND.
 */
export function classifyMeError({ status, hasUnlimitedScope }) {
  if (status !== 404) return 'ORIGIN_OK';
  return hasUnlimitedScope ? 'ORIGIN_NOT_FOUND' : 'ORIGIN_AUTH_SCOPE_ERROR';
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
  const sanitizedBrief = sanitizeData(renderOriginBrief(fullDoc), extraSecrets);
  const originSha256 = kind === 'internal' && internalBasis
    ? fingerprintInternal(internalBasis).origin_sha256
    : computeOriginSha256(sanitizedFull);
  fs.writeFileSync(path.join(outDir, 'ORIGIN-FULL.md'), sanitizedFull);
  fs.writeFileSync(path.join(outDir, 'ORIGIN.md'), sanitizedBrief);
  const verified = {
    schema: 2,
    kind,
    origin_sha256: originSha256,
    message_count: messages.length,
    brief_bytes: Buffer.byteLength(sanitizedBrief, 'utf8'),
    ...(kind === 'internal' && internalBasis
      ? { brief_raw_sha256: fingerprintInternal(internalBasis).brief_raw_sha256, basis_raw_sha256: fingerprintInternal(internalBasis).basis_raw_sha256 }
      : {}),
    target: sanitizeData(originTarget, extraSecrets),
  };
  fs.writeFileSync(path.join(outDir, '.origin-verified.json'), `${JSON.stringify(verified, null, 2)}\n`);
  return { originSha256, messageCount: messages.length, verified };
}

function printUsage() {
  console.log('usage: fetch-origin-context.mjs --target <id> --channel <id> --kind ax|discord|internal --out-dir <dir>');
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

export function createHttpTransport({ baseUrl, token, fetchImpl = globalThis.fetch } = {}) {
  if (!baseUrl || !token || typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('ORIGIN_TRANSPORT_MISSING'), { code: 'ORIGIN_TRANSPORT_MISSING' });
  }
  const request = async (route, query = {}) => {
    const url = new URL(route, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    for (const [key, value] of Object.entries(query)) if (value != null) url.searchParams.set(key, String(value));
    const response = await fetchImpl(url, { headers: { authorization: 'Bearer ' + token } });
    if (!response.ok) throw Object.assign(new Error('origin HTTP ' + response.status), { status: response.status });
    return response.json();
  };
  return {
    getMessage: (id) => request('messages/' + encodeURIComponent(id)),
    listThreadMessages: ({ rootId, limit = THREAD_PAGE_LIMIT, before = null, since = null }) => request('messages', { thread_root_id: rootId, limit, before, since }),
    listChannelMessages: ({ channelId, limit = THREAD_PAGE_LIMIT, before = null, since = null }) => request('messages', { channel_id: channelId, limit, before, since }),
  };
}

const isMain = process.argv[1] != null && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.target || !opts.channel || !opts.kind || !opts['out-dir']) {
    printUsage();
    process.exit(2);
  }
  const apiBase = process.env.NAIA_MESSENGER_URL ?? process.env.NAIA_ORIGIN_API_BASE ?? '';
  const apiToken = process.env.NAIA_MESSENGER_TOKEN ?? '';
  if (!apiBase && (opts.kind === 'ax' || opts.kind === 'discord')) {
    console.error('ORIGIN_TRANSPORT_MISSING (set NAIA_MESSENGER_URL and NAIA_MESSENGER_TOKEN)');
    process.exit(1);
  }
  let transport;
  try {
    transport = opts.kind === 'internal' ? null : createHttpTransport({ baseUrl: apiBase, token: apiToken });
    const target = { id: opts.target, channel_id: opts.channel };
    const collected = await collectOriginContext(target, transport);
    if (!collected.complete) {
      const err = new Error('incomplete origin history; resume via saved state');
      err.code = 'ORIGIN_INCOMPLETE_HISTORY';
      throw err;
    }
    writeOriginArtifacts({ outDir: opts['out-dir'], kind: opts.kind, messages: [...collected.byId.values()], originTarget: target });
    console.log(`result: done kind=${opts.kind} messages=${collected.byId.size}`);
  } catch (err) {
    console.error(`result: failed code=${err?.code ?? 'ORIGIN_FETCH_FAILED'}`);
    process.exit(1);
  }
}
