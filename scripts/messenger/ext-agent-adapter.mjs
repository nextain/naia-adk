/**
 * ext-agent-adapter.mjs — generic external agent adapter on top of ext-agent-client.mjs.
 *
 * Lets ANY external containerized agent or custom integration join a naia-adk
 * messenger workspace without touching server internals:
 *
 *   import { createExternalAgentAdapter } from './ext-agent-adapter.mjs';
 *   const adapter = createExternalAgentAdapter({
 *     url: 'https://messenger.example.internal',
 *     tokenFile: '/run/secrets/messenger-token',
 *     stateFile: '/var/lib/ext-agent/state.json',
 *     ackBody: 'received',
 *     onMention: async (message, ctx) => {
 *       await ctx.reply(`working on it: ${message.id}`);
 *     },
 *   });
 *   await adapter.pollOnce(); // cron-friendly one-shot
 *   // ...or live: await adapter.start(); ... adapter.stop();
 *
 * Guarantees:
 *   - Mentions match the canonical role id, the role label, and every alias
 *     from the `id:label:alias1|alias2` role format (Unicode-boundary regex).
 *   - Self-authored messages never trigger onMention (no echo loops).
 *   - Persistent cursor + bounded dedup store (stateFile, mode 0600), so
 *     duplicate deliveries across restarts never re-trigger onMention.
 *   - Optional acknowledgement replies carry deterministic
 *     txn_id "ack:<message.id>" and are therefore idempotent.
 *
 * Zero external dependencies (only ext-agent-client.mjs + node builtins).
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createExtAgentClient, loadToken, watchChannel } from './ext-agent-client.mjs';

export const ACK_TXN_PREFIX = 'ack:';
export const MAX_SEEN_IDS = 2000;
export const ADAPTER_STATE_MODE = 0o600;

const escapeRegExp = (value) => String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build Unicode-boundary @mention matchers for a role identity
 * { roleId, label?, aliases? }. Empty spellings never match.
 */
export function createMentionMatcher({ roleId, label, aliases = [] } = {}) {
  const spellings = [roleId, label, ...(Array.isArray(aliases) ? aliases : [])]
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);
  const patterns = [];
  const seenLower = new Set();
  const dedupedSpellings = [];
  for (const spelling of spellings) {
    const lower = spelling.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    dedupedSpellings.push(spelling);
    patterns.push(new RegExp(`(?<![\\p{L}\\p{N}_@])@${escapeRegExp(spelling)}(?![\\p{L}\\p{N}_-])`, 'iu'));
  }
  return {
    spellings: dedupedSpellings,
    matches(body) {
      const text = String(body ?? '');
      return patterns.some((re) => re.test(text));
    },
  };
}

/** Load the persistent adapter state; corrupt/missing files start fresh. */
export function loadAdapterState(stateFile) {
  if (!stateFile) return { cursors: {}, seen: [] };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    const cursors = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.cursors && typeof parsed.cursors === 'object' ? { ...parsed.cursors } : {};
    const seen = Array.isArray(parsed?.seen) ? parsed.seen.filter((id) => typeof id === 'string') : [];
    return { cursors, seen: seen.slice(-MAX_SEEN_IDS) };
  } catch {
    return { cursors: {}, seen: [] };
  }
}

/** Atomically persist the adapter state (tmp + rename, mode 0600). */
export function saveAdapterState(stateFile, state) {
  if (!stateFile) return;
  const target = resolve(stateFile);
  mkdirSync(dirname(target), { recursive: true });
  const payload = JSON.stringify({
    cursors: state.cursors ?? {},
    seen: (state.seen ?? []).slice(-MAX_SEEN_IDS),
  });
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, `${payload}\n`, { mode: ADAPTER_STATE_MODE });
  renameSync(tmp, target);
}

/**
 * Create the adapter. Call pollOnce() for cron use, or start()/stop() for a
 * live SSE + catch-up hybrid (one watcher per accessible channel).
 */
export function createExternalAgentAdapter({
  url,
  token,
  tokenFile,
  stateFile,
  ackBody,
  onMention,
  channels: channelOverride,
  pollLimit = 50,
  fetchImpl,
  now = Date.now,
  logger = console,
  reconnectMs = 1000,
  maxBackoffMs = 30000,
} = {}) {
  if (!url) throw new Error('url is required (e.g. https://messenger.example.internal)');
  if (typeof onMention !== 'function') throw new Error('onMention(message, ctx) is required');
  const resolvedToken = token ?? loadToken({ tokenFile });
  const client = createExtAgentClient({ url, token: resolvedToken, fetchImpl, now });

  let initialized = false;
  let identity = null;
  let matcher = null;
  let state = { cursors: {}, seen: [] };
  const seen = new Set();
  let running = false;
  const watchers = new Set();
  let stopping = false;

  const remember = (id) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    state.seen.push(id);
    while (state.seen.length > MAX_SEEN_IDS) {
      const oldest = state.seen.shift();
      seen.delete(oldest);
    }
    return true;
  };

  async function ensureInit() {
    if (initialized) return identity;
    state = loadAdapterState(stateFile);
    for (const id of state.seen) seen.add(id);
    const me = await client.me();
    const roleId = typeof me?.id === 'string' && me.id ? me.id : undefined;
    if (!roleId) throw new Error('GET /me did not return an agent id');
    let label;
    let aliases = [];
    try {
      const roles = await client.requestJson('/roles');
      const own = Array.isArray(roles?.roles) ? roles.roles.find((r) => r?.id === roleId) : null;
      if (own) {
        if (typeof own.label === 'string' && own.label) label = own.label;
        if (Array.isArray(own.aliases)) aliases = own.aliases.filter((a) => typeof a === 'string');
      }
    } catch {
      // Label/alias enrichment is best-effort; id matching always works.
    }
    if (Array.isArray(me?.aliases)) {
      for (const alias of me.aliases) {
        if (typeof alias === 'string' && alias && !aliases.includes(alias)) aliases.push(alias);
      }
    }
    identity = {
      roleId,
      label,
      aliases,
      allowedChannels: Array.isArray(me?.allowedChannels) ? [...me.allowedChannels] : null,
    };
    matcher = createMentionMatcher(identity);
    initialized = true;
    return identity;
  }

  async function resolveChannels() {
    await ensureInit();
    if (Array.isArray(channelOverride) && channelOverride.length) return [...channelOverride];
    if (identity.allowedChannels) return [...identity.allowedChannels];
    const list = await client.channels();
    return (Array.isArray(list) ? list : []).map((c) => c?.id).filter((id) => typeof id === 'string');
  }

  const isSelfAuthored = (message) =>
    message?.author_kind === 'agent' && message?.author_id === identity.roleId;

  function makeCtx(message) {
    return {
      reply: (body, opts = {}) => client.reply({
        channel: message.channel_id,
        replyTo: message.id,
        body,
        ...opts,
      }),
      upload: (filePath) => client.upload({ file: filePath }),
      getMessage: (id) => client.getMessage(id),
      getApproval: (id) => client.getApproval(id),
      client,
    };
  }

  async function acknowledge(message) {
    if (!ackBody) return;
    try {
      await client.reply({
        channel: message.channel_id,
        replyTo: message.id,
        body: ackBody,
        txnId: `${ACK_TXN_PREFIX}${message.id}`,
      });
    } catch (error) {
      logger?.warn?.(`ack failed for ${message.id}: ${error?.message ?? error}`);
    }
  }

  const persistSeenAndCursor = (message) => {
    state.seen.push(message.id);
    while (state.seen.length > MAX_SEEN_IDS) {
      const oldest = state.seen.shift();
      seen.delete(oldest);
    }
    while (seen.size > MAX_SEEN_IDS) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
    const channelId = message.channel_id;
    if (typeof channelId === 'string'
      && (!state.cursors[channelId] || message.id > state.cursors[channelId])) {
      state.cursors[channelId] = message.id;
    }
    saveAdapterState(stateFile, state);
  };

  /**
   * Handle one incoming message: dedupe, cursor-advance, mention-match,
   * onMention, optional ack. Returns true when onMention ran.
   * In-memory `seen` blocks concurrent duplicates; `state.seen`/cursor reach
   * disk only after onMention succeeds (or for non-matching messages), so a
   * transient onMention failure retries instead of dropping the mention.
   */
  async function handleMessage(message) {
    if (!message || typeof message !== 'object' || typeof message.id !== 'string') return false;
    if (seen.has(message.id)) return false;
    // In-memory guard before the async onMention call.
    seen.add(message.id);
    if (!matcher.matches(message.body)) {
      persistSeenAndCursor(message);
      return false;
    }
    if (isSelfAuthored(message)) {
      persistSeenAndCursor(message);
      return false;
    }
    try {
      await onMention(message, makeCtx(message));
    } catch (error) {
      seen.delete(message.id);
      throw error;
    }
    persistSeenAndCursor(message);
    await acknowledge(message);
    return true;
  }

  /** One cron-friendly pass over every accessible channel. Returns handled count. */
  async function pollOnce() {
    await ensureInit();
    const channelIds = await resolveChannels();
    let handled = 0;
    for (const channelId of channelIds) {
      let messages = [];
      try {
        messages = await client.pollMessages(channelId, {
          after: state.cursors[channelId],
          limit: pollLimit,
        });
      } catch (error) {
        logger?.warn?.(`poll failed for ${channelId}: ${error?.message ?? error}`);
        continue;
      }
      for (const message of messages) {
        try {
          if (await handleMessage(message)) handled += 1;
        } catch (error) {
          logger?.warn?.(`onMention failed for ${message?.id}: ${error?.message ?? error}`);
        }
      }
    }
    return { handled, channels: channelIds };
  }

  /** Live mode: catch-up poll, then one SSE watcher per channel. */
  async function start() {
    if (running) return;
    running = true;
    stopping = false;
    try {
      await ensureInit();
      await pollOnce();
    } catch (error) {
      running = false;
      throw error;
    }
    const channelIds = await resolveChannels();
    for (const channelId of channelIds) {
      if (stopping) break;
      const controller = new AbortController();
      watchers.add(controller);
      const loop = (async () => {
        try {
          await watchChannel(client, {
            channelId,
            after: state.cursors[channelId],
            cursorFile: undefined,
            signal: controller.signal,
            fetchImpl,
            reconnectMs,
            maxBackoffMs,
            output: (line) => {
              let parsed = null;
              try { parsed = JSON.parse(line); } catch { parsed = null; }
              const message = parsed?.message;
              if (message) {
                handleMessage(message).catch((error) => {
                  logger?.warn?.(`onMention failed for ${message?.id}: ${error?.message ?? error}`);
                });
              }
            },
          });
        } catch (error) {
          if (!stopping && running) logger?.warn?.(`watch ended for ${channelId}: ${error?.message ?? error}`);
        } finally {
          watchers.delete(controller);
        }
      })();
      void loop;
    }
  }

  function stop() {
    stopping = true;
    running = false;
    for (const controller of watchers) {
      try { controller.abort(); } catch {}
    }
    watchers.clear();
    saveAdapterState(stateFile, state);
  }

  return {
    client,
    pollOnce,
    start,
    stop,
    get running() { return running; },
    get identity() { return identity ? { ...identity } : null; },
    _handleMessage: handleMessage,
    _ensureInit: ensureInit,
  };
}
