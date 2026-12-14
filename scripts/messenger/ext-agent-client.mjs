#!/usr/bin/env node
/**
 * ext-agent-client.mjs — zero-dependency connector CLI for external agents.
 *
 * Lets ANY external containerized agent talk to naia-adk messenger over
 * HTTPS/Tailnet/internal LAN without touching server internals:
 *
 *   NAIA_MESSENGER_URL=https://messenger.example.internal \
 *   NAIA_MESSENGER_TOKEN_FILE=/run/secrets/messenger-token \
 *   node ext-agent-client.mjs health
 *
 * Security invariants:
 *   - NEVER a --token CLI flag (tokens would leak via ps aux / /proc/<pid>/cmdline).
 *   - Token resolution: NAIA_MESSENGER_TOKEN env, then --token-file /
 *     NAIA_MESSENGER_TOKEN_FILE. On POSIX the token file must be mode 0600/0400.
 *
 * Zero external dependencies: node:fs, node:crypto, global fetch/FormData/Blob.
 */
import { readFileSync, statSync, writeFileSync, renameSync, mkdirSync, chmodSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_URL = 'http://127.0.0.1:3141';
export const CURSOR_FILE_MODE = 0o600;

// ---------------------------------------------------------------------------
// Token loading (fail-closed)
// ---------------------------------------------------------------------------

/**
 * Resolve the agent token. Throws when neither source yields a token, or when
 * a POSIX token file is readable beyond its owner.
 */
export function loadToken({ env = process.env, tokenFile } = {}) {
  const fromEnv = typeof env?.NAIA_MESSENGER_TOKEN === 'string' ? env.NAIA_MESSENGER_TOKEN.trim() : '';
  if (fromEnv) return fromEnv;
  const file = tokenFile ?? (typeof env?.NAIA_MESSENGER_TOKEN_FILE === 'string' ? env.NAIA_MESSENGER_TOKEN_FILE : '');
  if (!file) throw new Error('No agent token: set NAIA_MESSENGER_TOKEN or pass --token-file <path>');
  if (process.platform !== 'win32') {
    let mode;
    try {
      mode = statSync(file).mode & 0o777;
    } catch (error) {
      throw new Error(`Cannot read token file "${file}": ${error?.message ?? error}`);
    }
    if ((mode & 0o077) !== 0) {
      throw new Error(`Refusing group/world-readable token file "${file}" (mode ${mode.toString(8)}; use 0600)`);
    }
  }
  const token = readFileSync(file, 'utf8').trim();
  if (!token) throw new Error(`Token file "${file}" is empty`);
  return token;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function newTxnId() {
  return `ext-${randomBytes(9).toString('hex')}`;
}

function sleepWithJitter(ms, signal) {
  const jitter = Math.floor(Math.random() * Math.min(500, ms));
  return delay(ms + jitter, undefined, signal ? { signal } : undefined);
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 20;
}

export function readCursorFile(cursorFile) {
  if (!cursorFile) return undefined;
  try {
    const value = readFileSync(cursorFile, 'utf8').trim();
    return value || undefined;
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Atomically persist the poll cursor (tmp file + rename, mode 0600). */
export function writeCursorFile(cursorFile, cursor) {
  if (!cursorFile || !cursor) return;
  const target = resolve(cursorFile);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${cursor}\n`, { mode: CURSOR_FILE_MODE });
  renameSync(tmp, target);
}

/** Atomically write a received agent token to disk with mode 0600 (never prints token). */
export function writeTokenFileAtomic(tokenFile, token) {
  if (!tokenFile) throw new Error('--token-file <path> is required');
  if (typeof token !== 'string' || !token.trim()) throw new Error('Received empty agent token');
  const target = resolve(tokenFile);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${token.trim()}\n`, { mode: 0o600, flag: 'wx' });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
  return target;
}

/**
 * Execute the 2-step WPS pairing flow:
 * 1. POST <inviteUrl>/claim -> receives claimSecret
 * 2. Poll GET <inviteUrl>/token with X-Pairing-Claim-Secret until 200 OK
 * 3. Atomically persist token with mode 0600 (NEVER returns or logs plaintext token)
 */
export async function pairWithInvite({
  inviteUrl,
  tokenFile,
  name,
  preset,
  pollIntervalMs,
  timeoutMs = 300_000,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  if (!inviteUrl) throw new Error('--invite-url <url> (or NAIA_PAIR_URL) is required for pair');
  if (!tokenFile) throw new Error('--token-file <path> (or NAIA_MESSENGER_TOKEN_FILE) is required for pair');
  const parsed = new URL(String(inviteUrl).trim());
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('HTTP(S) invite URL without credentials is required');
  }
  const basePairUrl = parsed.href.replace(/\/+$/, '').replace(/\/(?:claim|token)$/, '');
  const claimUrl = `${basePairUrl}/claim`;

  const claimBody = {
    ...(name ? { claimedName: String(name) } : {}),
    ...(preset ? { clientPreset: String(preset) } : {}),
  };
  const claimRes = await fetchImpl(claimUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(claimBody),
    redirect: 'error',
  });
  if (!claimRes.ok) {
    const errText = await claimRes.text().catch(() => '');
    throw new Error(`Pairing claim failed (${claimRes.status}): ${errText.slice(0, 200)}`);
  }
  const claimData = await claimRes.json();
  const claimSecret = typeof claimData?.claimSecret === 'string' ? claimData.claimSecret.trim() : '';
  if (!claimSecret) throw new Error('Pairing claim response missing claimSecret');

  const tokenUrl = `${basePairUrl}/token`;
  const serverIntervalMs = Number(claimData?.pollIntervalMs);
  const resolvedInterval = pollIntervalMs !== undefined
    ? Number(pollIntervalMs)
    : (Number.isFinite(serverIntervalMs) && serverIntervalMs > 0 ? serverIntervalMs : 2000);
  const effectiveIntervalMs = Math.max(50, Number.isFinite(resolvedInterval) && resolvedInterval > 0 ? resolvedInterval : 2000);
  const deadline = now() + Math.max(100, Number(timeoutMs) || 300_000);

  let polls = 0;
  for (;;) {
    polls += 1;
    const tokenRes = await fetchImpl(tokenUrl, {
      method: 'GET',
      headers: { 'X-Pairing-Claim-Secret': claimSecret },
      redirect: 'error',
    });
    if (tokenRes.status === 200) {
      const contentType = String(tokenRes.headers?.get?.('content-type') ?? '').toLowerCase();
      let token = '';
      let role;
      let allowedChannels;
      if (contentType.includes('application/json')) {
        const json = await tokenRes.json();
        token = typeof json?.token === 'string' ? json.token.trim() : '';
        role = json?.role;
        allowedChannels = json?.allowedChannels;
      } else {
        token = (await tokenRes.text()).trim();
      }
      if (!token) throw new Error('Pairing token response was empty');
      const writtenPath = writeTokenFileAtomic(tokenFile, token);
      return {
        ok: true,
        tokenFile: writtenPath,
        polls,
        ...(role ? { role } : {}),
        ...(Array.isArray(allowedChannels) ? { allowedChannels } : {}),
      };
    }
    if (tokenRes.status === 202) {
      if (now() >= deadline) {
        throw new Error('Pairing timed out waiting for administrator approval');
      }
      await delay(Math.min(effectiveIntervalMs, Math.max(10, deadline - now())));
      continue;
    }
    if (tokenRes.status === 429) {
      if (now() >= deadline) {
        throw new Error('Pairing timed out waiting for administrator approval');
      }
      const retryMs = parseRetryAfterMs(tokenRes) ?? effectiveIntervalMs;
      await delay(Math.min(Math.max(50, retryMs), Math.max(10, deadline - now())));
      continue;
    }
    const errText = await tokenRes.text().catch(() => '');
    throw new Error(`Pairing token pickup failed (${tokenRes.status}): ${errText.slice(0, 200)}`);
  }
}

class ExtAgentHttpError extends Error {
  constructor(status, body, retryAfterMs) {
    super(`Messenger request failed (${status})`);
    this.name = 'ExtAgentHttpError';
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(response) {
  const raw = response.headers?.get?.('retry-after');
  if (raw === null || raw === undefined) return null;
  const seconds = Number(String(raw).trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds, 3600) * 1000;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createExtAgentClient({ url, token, fetchImpl = fetch, now = Date.now } = {}) {
  if (!url || !token) throw new Error('NAIA_MESSENGER_URL and a token are required');
  const base = new URL(String(url));
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new Error('HTTP(S) server URL without credentials is required');
  }
  const normalizedPath = base.pathname.replace(/\/+$/, '');
  const trimmedHref = base.href.replace(/\/+$/, '');
  const hasMessengerSuffix =
    normalizedPath.endsWith('/api/ext/messenger') ||
    normalizedPath.endsWith('/api/portal/messenger');
  const prefix = hasMessengerSuffix ? trimmedHref : `${trimmedHref}/api/portal/messenger`;
  const streamUrl = `${prefix}/stream`;
  const startedAt = now();

  const isRetryableStatus = (status) => status === 429 || (status >= 500 && status <= 599);
  const isAuthFailure = (status) => status === 401 || status === 403;

  async function request(path, { method = 'GET', body, headers = {}, maxAttempts = 5, baseBackoffMs = 500 } = {}) {
    const outgoing = { 'X-AX-Agent-Token': token, ...headers };
    let attempt = 0;
    let backoffMs = baseBackoffMs;
    for (;;) {
      attempt += 1;
      let response;
      try {
        response = await fetchImpl(prefix + path, {
          method,
          headers: outgoing,
          body,
          redirect: 'error',
        });
      } catch (error) {
        if (attempt >= maxAttempts) throw error;
        await sleepWithJitter(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 10_000);
        continue;
      }
      if (response.ok) return response;
      const text = await response.text().catch(() => '');
      if (isAuthFailure(response.status)) throw new ExtAgentHttpError(response.status, text, null);
      if (!isRetryableStatus(response.status) || attempt >= maxAttempts) {
        throw new ExtAgentHttpError(response.status, text, parseRetryAfterMs(response));
      }
      const waitMs = response.status === 429 ? parseRetryAfterMs(response) ?? backoffMs : backoffMs;
      await sleepWithJitter(waitMs);
      backoffMs = Math.min(backoffMs * 2, 10_000);
    }
  }

  const requestJson = async (path, options = {}) => {
    const response = await request(path, options);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  };

  const me = () => requestJson('/me');
  const channels = async () => requestJson('/channels');

  const messagePath = (id) => `/messages/${encodeURIComponent(id)}`;
  const getMessage = (id) => requestJson(messagePath(id));
  const getApproval = async (id) => (await getMessage(id))?.approval ?? null;

  const channelMessagesPath = (channelId) => `/channels/${encodeURIComponent(channelId)}/messages`;

  /**
   * Forward-paginating poll: GET /channels/:id/messages?since=&limit= until a
   * short page. Returns messages oldest-first.
   */
  async function pollMessages(channelId, { after, mentions, authorKind, limit = 50 } = {}) {
    const out = [];
    let cursor = after;
    for (;;) {
      const query = new URLSearchParams({ limit: String(Math.max(1, Math.min(100, limit))) });
      if (cursor) query.set('since', cursor);
      if (mentions) query.set('mentions', mentions);
      if (authorKind) query.set('author_kind', authorKind);
      const page = await requestJson(`${channelMessagesPath(channelId)}?${query}`);
      const items = Array.isArray(page?.messages) ? page.messages : [];
      out.push(...items);
      if (items.length === 0 || items.length < Number(query.get('limit'))) break;
      cursor = items[items.length - 1]?.id ?? cursor;
      if (!cursor) break;
    }
    return out;
  }

  async function uploadFile({ file, messageId } = {}) {
    if (!file) throw new Error('--file <path> is required for upload');
    const data = readFileSync(file);
    const form = new FormData();
    form.append('file', new Blob([data]), basename(file));
    const query = messageId ? `?message_id=${encodeURIComponent(messageId)}` : '';
    const response = await request(`/attachments${query}`, { method: 'POST', body: form, maxAttempts: 3 });
    return response.json();
  }

  async function postMessage({ channel, body, txnId, taskId, threadRoot, attachments = [], replyTo } = {}) {
    if (!channel) throw new Error('--channel <id> is required');
    if (typeof body !== 'string' || !body.trim()) throw new Error('A non-empty body is required');
    const attachmentIds = [];
    for (const file of attachments) {
      const uploaded = await uploadFile({ file });
      attachmentIds.push(uploaded.id);
    }
    const payload = {
      body,
      txn_id: txnId || newTxnId(),
      ...(taskId ? { task_id: taskId } : {}),
      ...(replyTo ? { reply_to_id: replyTo } : {}),
      ...(threadRoot ? { thread_root_id: threadRoot } : {}),
      ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
    };
    return requestJson(channelMessagesPath(channel), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  const post = (options) => postMessage(options);
  const reply = ({ replyTo, ...rest }) => {
    if (!replyTo) throw new Error('--reply-to <msgId> is required');
    return postMessage({ ...rest, replyTo });
  };

  async function health() {
    const actor = await me();
    const list = await channels();
    return {
      ok: true,
      actor,
      channelsCount: Array.isArray(list) ? list.length : 0,
      latencyMs: now() - startedAt,
    };
  }

  return {
    baseUrl: base.origin,
    streamUrl,
    token,
    request,
    requestJson,
    me,
    channels,
    pollMessages,
    post,
    reply,
    upload: uploadFile,
    uploadFile,
    getMessage,
    getApproval,
    health,
  };
}

// ---------------------------------------------------------------------------
// Hybrid SSE + cursor catch-up watch
// ---------------------------------------------------------------------------

const MAX_SEEN_IDS = 2000;

/** Parse one SSE frame block into { id, event, data } (data stays a raw string). */
export function parseSseFrame(block) {
  const frame = { id: undefined, event: 'message', data: '' };
  for (const line of String(block ?? '').split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'id') frame.id = value;
    else if (field === 'event') frame.event = value || 'message';
    else if (field === 'data') frame.data = frame.data ? `${frame.data}\n${value}` : value;
  }
  return frame;
}

/**
 * Watch a channel: SSE primary, cursor catch-up on startup and every
 * reconnect, bounded dedup, exponential backoff with jitter, fail-fast on
 * 401/403. Emits `{ event, message }` objects (or raw frames) via output().
 */
export async function watchChannel(client, {
  channelId,
  mentions,
  after,
  cursorFile,
  signal,
  output = (line) => process.stdout.write(`${line}\n`),
  fetchImpl = fetch,
  reconnectMs = 1000,
  maxBackoffMs = 30000,
  baseUrl,
  token,
} = {}) {
  if (!client && (!baseUrl || !token)) throw new Error('watchChannel needs a client or { baseUrl, token }');
  if (!channelId) throw new Error('--channel <id> is required for watch');
  const rawBaseUrl = baseUrl !== undefined ? String(baseUrl).replace(/\/+$/, '') : '';
  const targetStreamUrl = rawBaseUrl
    ? (rawBaseUrl.endsWith('/api/ext/messenger') || rawBaseUrl.endsWith('/api/portal/messenger')
      ? `${rawBaseUrl}/stream`
      : `${rawBaseUrl}/api/portal/messenger/stream`)
    : (client?.streamUrl ?? (client?.baseUrl ? `${String(client.baseUrl).replace(/\/+$/, '')}/api/portal/messenger/stream` : ''));
  const watchToken = token ?? client?.token;
  if (!targetStreamUrl || !watchToken) throw new Error('watchChannel needs a reachable base URL and token');
  const authHeader = { 'X-AX-Agent-Token': watchToken };
  const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionRes = mentions
    ? String(mentions).split(',').map((s) => s.trim()).filter(Boolean)
      .map((name) => new RegExp(`(?<![\\p{L}\\p{N}_@])@${escapeRegExp(name)}(?![\\p{L}\\p{N}_-])`, 'iu'))
    : null;
  let lastMsgId = after ?? readCursorFile(cursorFile);
  let lastEventId;
  const seen = new Set();
  const remember = (id) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    if (seen.size > MAX_SEEN_IDS) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
    return true;
  };

  const emitMessage = (event, message) => {
    if (!message || typeof message !== 'object') return;
    if (message.channel_id !== channelId) return;
    if (mentionRes && !mentionRes.some((re) => re.test(String(message.body ?? '')))) return;
    if (!remember(message.id)) return;
    if (typeof message.id === 'string' && (!lastMsgId || message.id > lastMsgId)) {
      lastMsgId = message.id;
      writeCursorFile(cursorFile, lastMsgId);
    }
    output(JSON.stringify({ event, message }));
  };

  // Startup catch-up: never miss what happened while we were away.
  if (lastMsgId && client?.pollMessages) {
    for (const message of await client.pollMessages(channelId, { after: lastMsgId })) {
      emitMessage('catchup', message);
    }
  }

  let backoffMs = Math.max(100, reconnectMs);
  for (;;) {
    if (signal?.aborted) return;
    let response;
    try {
      const headers = { Accept: 'text/event-stream', ...authHeader };
      if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);
      response = await fetchImpl(targetStreamUrl, { headers, redirect: 'error', signal });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return;
      try {
        await sleepWithJitter(backoffMs, signal);
      } catch (sleepError) {
        if (signal?.aborted || isAbortError(sleepError)) return;
      }
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      const body = await response.text().catch(() => '');
      throw new Error(`Watch refused (${response.status}): ${body.slice(0, 200)}`);
    }
    if (!response.ok) {
      try {
        await sleepWithJitter(backoffMs, signal);
      } catch (sleepError) {
        if (signal?.aborted || isAbortError(sleepError)) return;
      }
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
      continue;
    }
    backoffMs = Math.max(100, reconnectMs);
    try {
      let buffer = '';
      const reader = response.body?.getReader?.();
      if (!reader) throw new Error('Streaming response body is not supported by this fetch');
      const onAbortCancel = () => { try { reader.cancel(); } catch {} };
      if (signal) {
        if (signal.aborted) { try { await reader.cancel(); } catch {} return; }
        signal.addEventListener('abort', onAbortCancel, { once: true });
      }
      const decoder = new TextDecoder();
      for (;;) {
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          return;
        }
        let readResult;
        try {
          readResult = await reader.read();
        } catch (readError) {
          if (signal?.aborted || isAbortError(readError)) {
            try { await reader.cancel(); } catch {}
            return;
          }
          throw readError;
        }
        const { done, value } = readResult;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseSseFrame(block);
          if (frame.id !== undefined) lastEventId = frame.id;
          if (frame.event === 'message' || frame.event === 'catchup') {
            let message = null;
            try { message = frame.data ? JSON.parse(frame.data) : null; } catch { message = null; }
            if (message) {
              if (client?.getMessage && typeof message.id === 'string' && message.body === undefined) {
                try { message = await client.getMessage(message.id); } catch {}
              }
              emitMessage(frame.event, message);
            }
          }
        }
      }
      try { signal?.removeEventListener('abort', onAbortCancel); } catch {}
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return;
      // Fall through to catch-up + reconnect below.
    }
    if (signal?.aborted) return;
    // Reconnect catch-up: server restarts never drop mentions.
    try {
      if (lastMsgId && client?.pollMessages) {
        for (const message of await client.pollMessages(channelId, { after: lastMsgId })) {
          emitMessage('catchup', message);
        }
      }
    } catch {
      // Poll failure just shortens this round; the loop reconnects anyway.
    }
    try {
      await sleepWithJitter(backoffMs, signal);
    } catch (sleepError) {
      if (signal?.aborted || isAbortError(sleepError)) return;
    }
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseCliArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      const eqKey = arg.slice(2, eq);
      if (eqKey === 'token') throw new Error('--token is not allowed; use NAIA_MESSENGER_TOKEN or --token-file <path>');
      flags[eqKey] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (key === 'token') throw new Error('--token is not allowed; use NAIA_MESSENGER_TOKEN or --token-file <path>');
    if (['stdin', 'help', 'h'].includes(key)) {
      flags[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    i += 1;
    if (key === 'attach') {
      (flags.attach ??= []).push(value);
    } else {
      flags[key] = value;
    }
  }
  return { command: positional[0], positional: positional.slice(1), flags };
}

async function readBodyInput(flags, { requireBody = true } = {}) {
  if (flags.body !== undefined) return flags.body;
  if (flags['body-file'] !== undefined) return readFileSync(flags['body-file'], 'utf8');
  if (flags.stdin) {
    return new Promise((resolve, reject) => {
      let text = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { text += chunk; });
      process.stdin.on('end', () => resolve(text));
      process.stdin.on('error', reject);
    });
  }
  if (requireBody) throw new Error('Provide the body via --body <text>, --body-file <path>, or --stdin');
  return '';
}

const CLIENT_USAGE = `Usage: ext-agent-client.mjs <command> [flags]

Commands: pair | health | channels | poll | watch | post | reply | upload

Global flags: --url <base> (or NAIA_MESSENGER_URL) --token-file <path>
  (or NAIA_MESSENGER_TOKEN_FILE; NAIA_MESSENGER_TOKEN env also works)

  pair [--invite-url <url>] --token-file <path> [--name <label>] [--preset <id>]
       [--poll-interval-ms N] [--timeout-ms N]  (or NAIA_PAIR_URL env)
  health                              GET /me + GET /channels
  channels                            list allowed channels
  poll --channel <id> [--after <msgId>] [--mentions <id>] [--author-kind h|a]
       [--limit N] [--cursor-file <path>]
  watch --channel <id> [--mentions <id>] [--after <msgId>] [--cursor-file <path>]
        [--reconnect-ms N] [--max-backoff-ms N]
  post --channel <id> (--body|--body-file|--stdin) [--txn-id <id>]
       [--task-id <id>] [--thread-root <id>] [--attach <file>...]
  reply --channel <id> --reply-to <msgId> (--body|--body-file|--stdin) [...]
  upload --file <path> [--message-id <id>]`;

const isClientMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isClientMain) {
  (async () => {
    try {
      const { command, flags } = parseCliArgs(process.argv.slice(2));
      if (!command || flags.help || flags.h) {
        console.log(CLIENT_USAGE);
        process.exit(command ? 0 : 2);
      }
      if (command === 'pair') {
        const result = await pairWithInvite({
          inviteUrl: flags['invite-url'] ?? flags['pair-url'] ?? process.env.NAIA_PAIR_URL,
          tokenFile: flags['token-file'] ?? process.env.NAIA_MESSENGER_TOKEN_FILE,
          name: flags.name,
          preset: flags.preset,
          pollIntervalMs: flags['poll-interval-ms'] === undefined ? undefined : Number(flags['poll-interval-ms']),
          timeoutMs: flags['timeout-ms'] === undefined ? 300_000 : Number(flags['timeout-ms']),
        });
        console.log(JSON.stringify(result));
        return;
      }
      const url = flags.url ?? process.env.NAIA_MESSENGER_URL ?? DEFAULT_URL;
      const token = loadToken({ tokenFile: flags['token-file'] });
      const client = createExtAgentClient({ url, token });
      if (command === 'health') {
        console.log(JSON.stringify(await client.health()));
      } else if (command === 'channels') {
        console.log(JSON.stringify(await client.channels()));
      } else if (command === 'poll') {
        const messages = await client.pollMessages(flags.channel, {
          after: flags.after ?? (flags['cursor-file'] ? readCursorFile(flags['cursor-file']) : undefined),
          mentions: flags.mentions,
          authorKind: flags['author-kind'],
          limit: flags.limit === undefined ? 50 : Number(flags.limit),
        });
        if (flags['cursor-file'] && messages.length > 0) {
          writeCursorFile(flags['cursor-file'], messages[messages.length - 1].id);
        }
        console.log(JSON.stringify(messages));
      } else if (command === 'watch') {
        const controller = new AbortController();
        process.on('SIGINT', () => controller.abort());
        process.on('SIGTERM', () => controller.abort());
        await watchChannel(client, {
          channelId: flags.channel,
          mentions: flags.mentions,
          after: flags.after,
          cursorFile: flags['cursor-file'],
          signal: controller.signal,
          reconnectMs: flags['reconnect-ms'] === undefined ? 1000 : Number(flags['reconnect-ms']),
          maxBackoffMs: flags['max-backoff-ms'] === undefined ? 30000 : Number(flags['max-backoff-ms']),
        });
      } else if (command === 'post' || command === 'reply') {
        if (command === 'reply' && !flags['reply-to']) throw new Error('--reply-to <msgId> is required for reply');
        const body = await readBodyInput(flags);
        const result = await client.post({
          channel: flags.channel,
          body,
          txnId: flags['txn-id'],
          taskId: flags['task-id'],
          threadRoot: flags['thread-root'],
          attachments: flags.attach ?? [],
          ...(command === 'reply' ? { replyTo: flags['reply-to'] } : {}),
        });
        console.log(JSON.stringify(result));
      } else if (command === 'upload') {
        console.log(JSON.stringify(await client.upload({ file: flags.file, messageId: flags['message-id'] })));
      } else {
        throw new Error(`Unknown command: ${command}`);
      }
    } catch (error) {
      console.error(`ext-agent-client: ${error?.message ?? error}`);
      process.exitCode = 1;
    }
  })();
}
