#!/usr/bin/env node
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { acquirePidLock } from './lib/pid-lock.mjs';
import { createNotifier, validateNotify, recipientOk, notifyKind } from './notify.mjs';
// Instance-configurable message text; {name} placeholders are replaced, unknown ones are left as is.
export function fill(template, values) { return String(template).replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m)); }

const isSnowflake = id => typeof id === 'string' && /^\d+$/.test(id);
export const compare = (a, b) => {
  const sa = String(a), sb = String(b);
  if (isSnowflake(sa) && isSnowflake(sb)) {
    const ba = BigInt(sa), bb = BigInt(sb);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
};
const eligible = m => [0, 19].includes(m.type ?? 0) && !!m.author?.id && !m.author.bot && !m.webhook_id;
const ref = m => m.message_reference?.message_id;
const KOREAN_PARTICLES = /^(?:님(?:께|께서|에게|한테|들|도|는|은|이|가|만)?|께서|에게|한테|에서|으로|분들|이랑|로|도|는|가|은|이|을|를|께|들|만|의|에|와|과|랑|야|아|요)(?:$|[\s,.:;!?()[\]{}"'`*~_<>/])/u;
const namedRole = (content, name, { ignoreCase = false, allowKoreanParticle = false } = {}) => {
  const haystack = ignoreCase ? content.toLowerCase() : content;
  const marker = `@${ignoreCase ? name.toLowerCase() : name}`;
  for (let at = haystack.indexOf(marker); at >= 0; at = haystack.indexOf(marker, at + marker.length)) {
    const preceding = haystack[at - 1], tail = haystack.slice(at + marker.length), following = tail[0];
    const precedingOk = !preceding || /[\s([{"'`*~_<>/-]/u.test(preceding);
    if (!precedingOk) continue;
    const dotDomain = following === '.' && /[a-z0-9]/i.test(tail[1] ?? '');
    const followingOk = (!following || (/[\s,.:;!?()[\]{}"'`*~_<>/]/u.test(following) && !dotDomain))
      || (allowKoreanParticle && KOREAN_PARTICLES.test(tail));
    if (followingOk) return true;
  }
  return false;
};
const isBroadcastMention = (message, content) =>
  message.mention_everyone === true
  || namedRole(content, '전체', { allowKoreanParticle: true })
  || namedRole(content, 'all', { ignoreCase: true })
  || namedRole(content, 'everyone', { ignoreCase: true })
  || namedRole(content, 'here', { ignoreCase: true });
const isDmChannel = (channel, metadata) => channel.isDm === true || metadata.type === 1 || metadata.type === 3;
const isThreadChannel = metadata => [10, 11, 12].includes(metadata.type);
const extractUserId = u => (typeof u === 'string' ? u : u?.id ?? u?.user_id ?? u?.author_id);
const reactionEmojiParam = emoji => {
  if (typeof emoji === 'string') return emoji ? encodeURIComponent(emoji) : null;
  if (!emoji?.name && !emoji?.id) return null;
  return emoji.id ? `${encodeURIComponent(emoji.name ?? 'e')}:${emoji.id}` : encodeURIComponent(emoji.name);
};
const reactionFingerprint = reactions => {
  if (!Array.isArray(reactions) || !reactions.length) return '';
  return reactions.map(r => {
    const key = typeof r.emoji === 'string' ? r.emoji : (r.emoji?.id ? `${r.emoji.name ?? ''}:${r.emoji.id}` : (r.emoji?.name ?? ''));
    const inline = Array.isArray(r.users) ? r.users.map(extractUserId).join('|')
      : Array.isArray(r.user_ids) ? r.user_ids.join('|')
      : (r.user_id ?? r.author_id ?? '');
    return `${key}:${r.count ?? 0}:${r.me ? 1 : 0}:${r.mine ? 1 : 0}:${inline}`;
  }).sort().join(',');
};
async function checkBotReaction(api, channelId, message, botId) {
  const reactions = message?.reactions;
  if (!Array.isArray(reactions) || !reactions.length) return { acked: false, complete: true };
  let complete = true;
  for (const reaction of reactions) {
    if (reaction.me === true || reaction.mine === true) return { acked: true, complete: true };
    if (Array.isArray(reaction.users)) {
      if (reaction.users.some(u => extractUserId(u) === botId)) return { acked: true, complete: true };
      continue;
    }
    if (Array.isArray(reaction.user_ids)) {
      if (reaction.user_ids.includes(botId)) return { acked: true, complete: true };
      continue;
    }
    const singleUser = reaction.user_id ?? reaction.author_id;
    if (singleUser != null) {
      if (singleUser === botId) return { acked: true, complete: true };
      continue;
    }
    const emoji = reactionEmojiParam(reaction.emoji);
    if (!emoji) continue;
    try {
      const users = await api(`/channels/${channelId}/messages/${message.id}/reactions/${emoji}?limit=100`);
      if (Array.isArray(users) && users.some(u => extractUserId(u) === botId)) return { acked: true, complete: true };
    } catch (error) {
      if (error.status === 429) throw error;
      complete = false;
    }
  }
  return { acked: false, complete };
}
const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

export function validateConfig(config) {
  const id = value => typeof value === 'string' && /^\d+$/.test(value);
  const requireId = value => { if (!id(value)) throw new Error('invalid configured Discord id'); };
  if (!config.stateFile || !Array.isArray(config.guilds) || !config.guilds.length) throw new Error('stateFile and guilds required');
  const nudge = config.thresholds?.nudgeMinutes ?? 10;
  const escalate = config.thresholds?.escalateMinutes ?? 30;
  if (!(Number.isFinite(nudge) && nudge > 0 && Number.isFinite(escalate) && escalate > nudge)) throw new Error('invalid thresholds');
  // Optional read-receipt deadline for people listed in `ack.humanUserIds` (off without that list).
  if (config.ack) {
    const minutes = config.ack.minutes ?? 5;
    if (!Number.isFinite(minutes) || minutes <= 0 || !Array.isArray(config.ack.humanUserIds) || !config.ack.humanUserIds.length || !config.ack.humanUserIds.every(id)) throw new Error('invalid ack');
  }
  if (!Number.isInteger(config.maxPages ?? 100) || (config.maxPages ?? 100) < 1) throw new Error('invalid maxPages');
  validateNotify(config.notify);
  const messenger = notifyKind(config.notify) === 'messenger';
  const channels = new Set();
  for (const guild of config.guilds) {
    // In messenger mode alerts go to notify.channel, and the escalation user may be a messenger name.
    [guild.id, guild.defaultBotId, ...(messenger ? [] : [guild.nudgeChannelId, guild.escalation?.channelId])].forEach(requireId);
    if (!recipientOk(config.notify, guild.escalation?.userId)) throw new Error('invalid escalation user');
    if (!Array.isArray(guild.channels) || !guild.channels.length) throw new Error('channels required');
    for (const channel of guild.channels) {
      requireId(channel.id); if (channel.botId) requireId(channel.botId);
      if (channels.has(channel.id)) throw new Error('duplicate watched channel');
      channels.add(channel.id);
      if (channel.mode && !['mentions', 'all-human'].includes(channel.mode)) throw new Error('invalid channel mode');
    }
    for (const role of guild.roles ?? []) { requireId(role.id); requireId(role.botId); }
    // Role IDs here are Discord role IDs, so in messenger mode every bot a nudge can mention needs its messenger name.
    if (messenger) for (const bot of [guild.defaultBotId, ...guild.channels.map(c => c.botId), ...(guild.roles ?? []).map(r => r.botId)]) if (bot && !Object.hasOwn(config.notify.mentions ?? {}, bot)) throw new Error(`notify.mentions needs a messenger name for bot ${bot}`);
    (guild.excludeChannelIds ?? []).forEach(requireId);
  }
  for (const site of config.sites ?? []) {
    const url = new URL(site.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('site URL must have no credentials, query or fragment');
    if (!messenger) requireId(site.channelId);
    if (!Number.isInteger(site.failureThreshold ?? 2) || (site.failureThreshold ?? 2) < 1) throw new Error('invalid site threshold');
  }
  return config;
}

// Shared Discord transport used by watchers; callers supply their own durable intent policy.
export function createDiscordApi(fetchImpl, token) {
  return async (path, body) => {
    let response;
    try { response = await fetchImpl(`https://discord.com/api/v10${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) }); }
    catch { const error = new Error('Discord transport failure'); error.uncertain = !!body; throw error; }
    if (!response.ok) {
      const error = new Error(`Discord HTTP ${response.status}`);
      error.status = response.status;
      const retryAfter = response.headers?.get?.('retry-after');
      if (retryAfter != null && Number.isFinite(Number(retryAfter))) error.retryAfter = Number(retryAfter);
      error.uncertain = !!body && response.status >= 500;
      throw error;
    }
    try { return await response.json(); }
    catch { const error = new Error('Discord invalid JSON'); error.uncertain = !!body; throw error; }
  };
}
export async function postDiscord(api, { channelId, content, mentions, nonce }) {
  return api(`/channels/${channelId}/messages`, { content, allowed_mentions: { parse: [], users: mentions }, nonce, enforce_nonce: true });
}

export async function runWatch(config, { fetchImpl = fetch, token, dry = false, now = Date.now(), log = event => console.log(JSON.stringify(event)), notifier, env = process.env } = {}) {
  validateConfig(config);
  notifier ??= createNotifier(config.notify, { token, env, fetchImpl });
  if (!token) throw new Error('configured token environment variable is empty');
  const trace = randomUUID(), started = Date.now(), stateFile = resolve(config.stateFile);
  const emit = (stage, result, extra = {}) => log({ trace, stage, result, ...extra });
  emit('start', dry ? 'dry' : 'running');
  let lock;
  if (!dry) {
    await mkdir(dirname(stateFile), { recursive: true });
    lock = await acquirePidLock(`${stateFile}.lock`, {
      onRecover: rec => emit('lock', 'recovered', { deadPid: rec.deadPid, reason: rec.reason, quarantinedTo: rec.quarantinedTo }),
    });
  }
  let state, degraded = false;
  try {
    try { state = JSON.parse(await readFile(stateFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('state unreadable; refusing reset'); state = { version: 1, channels: {}, sites: {} }; }
    if (state.version !== 1 || !state.channels || !state.sites) throw new Error('unsupported state');
    state.errors ??= {};
    const save = async () => {
      if (dry) return;
      const temporary = `${stateFile}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, stateFile);
    };
    const api = createDiscordApi(fetchImpl, token);
    const send = async (holder, key, channelId, content, mentions, stage, people) => {
      const existing = holder[key];
      if (existing?.status === 'confirmed' || existing?.status === 'intent' || existing?.status === 'uncertain') {
        if (existing.status !== 'confirmed') { degraded = true; emit('send', 'reconciliation_required', { key: fingerprint(key) }); }
        return;
      }
      if (dry) { emit('send', 'would_send', { key: fingerprint(key) }); return; }
      holder[key] = { status: 'intent', at: now };
      await save();
      try {
        const receipt = stage === 'late'
          ? await postDiscord(api, { channelId, content, mentions, nonce: fingerprint(key) })
          : await notifier.send({ stage, channelId, content, mentions, people, nonce: fingerprint(key) });
        if (!receipt.id) { const error = new Error('notification missing send receipt'); error.uncertain = true; throw error; }
        holder[key] = { status: 'confirmed', at: now, messageId: receipt.id };
        emit('send', 'confirmed', { key: fingerprint(key) });
      } catch (error) {
        degraded = true;
        holder[key] = { status: error.uncertain ? 'uncertain' : 'rejected', at: now, error: error.message };
        emit('send', holder[key].status, { reason: error.message, key: fingerprint(key) });
      }
      await save();
    };
    for (const guild of config.guilds) for (const channel of guild.channels) {
      if ((guild.excludeChannelIds ?? []).includes(channel.id)) continue;
      const key = `${guild.id}/${channel.id}`;
      const previous = state.channels[key];
      try {
        // Validate membership before consuming a cursor: a typo cannot silently monitor another guild.
        const metadata = await api(`/channels/${channel.id}`);
        const dm = isDmChannel(channel, metadata);
        if (metadata.guild_id != null ? metadata.guild_id !== guild.id : !dm) throw new Error('channel guild mismatch');
        if (!previous) {
          const latest = await api(`/channels/${channel.id}/messages?limit=1`);
          if (!Array.isArray(latest)) throw new Error('invalid message page');
          state.channels[key] = { cursor: latest[0]?.id ?? '0', pending: {}, baselineAt: now };
          delete state.errors[key];
          await save(); emit('baseline', 'recorded', { channel: fingerprint(key) }); continue;
        }
        const messages = [];
        const recentById = new Map();
        let before, complete = false;
        for (let page = 0; page < (config.maxPages ?? 100); page++) {
          const rows = await api(`/channels/${channel.id}/messages?limit=100${before ? `&before=${before}` : ''}`);
          if (!Array.isArray(rows)) throw new Error('invalid message page');
          for (const message of rows) {
            if (message?.id) recentById.set(message.id, message);
            if (compare(message.id, previous.cursor) > 0) messages.push(message);
          }
          if (rows.length < 100 || rows.some(m => compare(m.id, previous.cursor) <= 0)) { complete = true; break; }
          const oldest = rows.reduce((a, b) => compare(a.id, b.id) < 0 ? a : b).id;
          if (oldest === before) throw new Error('pagination did not advance');
          before = oldest;
        }
        if (!complete) throw new Error('pagination limit reached; cursor retained');
        const next = structuredClone(previous);
        const replies = structuredClone(state.replies ?? {});
        const botId = channel.botId ?? guild.defaultBotId;
        const roleBotIds = new Set((guild.roles ?? []).map(r => r.botId));
        const knownBotIds = new Set([guild.defaultBotId, ...(guild.channels ?? []).map(c => c.botId).filter(Boolean), ...roleBotIds]);
        const watchedBotIds = new Set([botId, ...roleBotIds]);
        const thread = isThreadChannel(metadata);
        for (const message of messages.sort((a, b) => compare(a.id, b.id))) {
          if (![0, 19].includes(message.type ?? 0)) continue;
          if (message.author?.bot || (message.author?.id && knownBotIds.has(message.author.id))) {
            // Burst resolution: any reply/post by the assigned bot in this channel or thread resolves all earlier pending requests for that bot.
            const postedAt = Date.parse(message.timestamp) || now;
            let resolvedAny = false;
            for (const [id, pending] of Object.entries(next.pending)) {
              if (pending.botId !== message.author.id || compare(message.id, id) <= 0) continue;
              if (pending.human && !pending.ackedAt && postedAt < pending.at + (config.ack?.minutes ?? 5) * 60000) pending.ackedAt = postedAt;
              delete next.pending[id];
              resolvedAny = true;
            }
            if (resolvedAny) {
              const at = Date.parse(message.timestamp);
              if (Number.isFinite(at) && at <= now) {
                const old = replies[message.author.id]?.at ?? 0;
                replies[message.author.id] = { at: Math.max(old, at) };
              }
            }
            continue;
          }
          if (!eligible(message)) continue;
          const content = message.content ?? '';
          const mentions = message.mentions ?? [];
          const roles = (guild.roles ?? []).filter(role => (message.mention_roles ?? []).includes(role.id) || (role.name && namedRole(content, role.name)));
          const candidates = new Set(roles.map(role => role.botId));
          for (const entry of mentions) {
            const mentionedId = extractUserId(entry);
            if (mentionedId && watchedBotIds.has(mentionedId)) candidates.add(mentionedId);
          }
          for (const match of content.matchAll(/<@!?(\d+)>/g)) {
            if (watchedBotIds.has(match[1])) candidates.add(match[1]);
          }
          if (candidates.size > 1) throw new Error('ambiguous assignment; cursor retained');
          let assigned = [...candidates][0];
          if (!assigned) {
            if (dm) {
              assigned = botId;
            } else if (isBroadcastMention(message, content)) {
              assigned = botId;
            } else {
              const refId = ref(message);
              let refAuthorId = message.referenced_message?.author?.id ?? (refId ? recentById.get(refId)?.author?.id : undefined);
              if (refId && !refAuthorId) {
                try {
                  const parent = await api(`/channels/${channel.id}/messages/${refId}`);
                  if (parent && !Array.isArray(parent) && parent.id === refId) {
                    recentById.set(refId, parent);
                    refAuthorId = parent.author?.id;
                  } else if (Array.isArray(parent)) {
                    const found = parent.find(m => m?.id === refId);
                    if (found) { recentById.set(refId, found); refAuthorId = found.author?.id; }
                  }
                } catch (error) {
                  if (error?.status !== 404) {
                    if (error?.status === 429) emit('channel', 'rate_limited', { channel: fingerprint(key), ...(error.retryAfter != null ? { retryAfter: error.retryAfter } : {}) });
                    throw error;
                  }
                }
              }
              if (refId && refAuthorId && watchedBotIds.has(refAuthorId)) {
                assigned = refAuthorId;
              } else if (thread && metadata.owner_id && watchedBotIds.has(metadata.owner_id) && !mentions.length && !(message.mention_roles?.length) && !/<@!?[0-9A-Za-z_-]+>/.test(content) && (!refAuthorId || refAuthorId === metadata.owner_id)) {
                assigned = metadata.owner_id;
              }
            }
          }
          if (!assigned) continue;
          const timestamp = Date.parse(message.timestamp);
          if (!Number.isFinite(timestamp)) throw new Error('invalid request timestamp');
          next.pending[message.id] = { botId: assigned, at: timestamp, stages: {}, ...(config.ack?.humanUserIds.includes(message.author.id) ? { human: true } : {}) };
        }
        // Reaction acknowledgement: clear any pending message where the assigned bot has reacted.
        let reactionRateLimited = false;
        const deferredAlertIds = new Set();
        const checkLocalReaction = (reactions, botId) => {
          if (!Array.isArray(reactions) || !reactions.length) return { acked: false, needsRest: false };
          let needsRest = false;
          for (const reaction of reactions) {
            if (reaction.me === true || reaction.mine === true) return { acked: true, needsRest: false };
            if (Array.isArray(reaction.users)) {
              if (reaction.users.some(u => extractUserId(u) === botId)) return { acked: true, needsRest: false };
              continue;
            }
            if (Array.isArray(reaction.user_ids)) {
              if (reaction.user_ids.includes(botId)) return { acked: true, needsRest: false };
              continue;
            }
            const singleUser = reaction.user_id ?? reaction.author_id;
            if (singleUser != null) {
              if (singleUser === botId) return { acked: true, needsRest: false };
              continue;
            }
            if (reactionEmojiParam(reaction.emoji)) needsRest = true;
          }
          return { acked: false, needsRest };
        };
        for (const [messageId, request] of Object.entries(next.pending)) {
          const allConfirmed = request.stages[`${key}/${messageId}/escalate`]?.status === 'confirmed'
            && request.stages[`${key}/${messageId}/nudge`]?.status === 'confirmed'
            && (!config.ack || !request.human || request.ackedAt || request.stages[`${key}/${messageId}/late`]?.status === 'confirmed');
          if (allConfirmed) continue;
          let source = recentById.get(messageId);
          if (!source) {
            if (reactionRateLimited) { deferredAlertIds.add(messageId); continue; }
            try {
              const fetched = await api(`/channels/${channel.id}/messages/${messageId}`);
              if (fetched && !Array.isArray(fetched) && fetched.id === messageId) source = fetched;
              else if (Array.isArray(fetched)) source = fetched.find(m => m?.id === messageId);
            } catch (error) {
              if (error.status === 404) { delete next.pending[messageId]; continue; }
              if (error.status === 429) {
                reactionRateLimited = true;
                degraded = true;
                deferredAlertIds.add(messageId);
                emit('reactions', 'rate_limited', { channel: fingerprint(key), ...(error.retryAfter != null ? { retryAfter: error.retryAfter } : {}) });
                continue;
              }
              continue;
            }
          }
          if (!source) continue;
          const fp = reactionFingerprint(source.reactions);
          if (!fp) { delete request.reactionFp; continue; }
          if (request.reactionFp === fp) continue;
          if (reactionRateLimited) {
            const local = checkLocalReaction(source.reactions, request.botId);
            if (local.acked) delete next.pending[messageId];
            else if (local.needsRest) deferredAlertIds.add(messageId);
            else request.reactionFp = fp;
            continue;
          }
          try {
            const { acked, complete: reactionComplete } = await checkBotReaction(api, channel.id, source, request.botId);
            if (acked) delete next.pending[messageId];
            else if (reactionComplete) request.reactionFp = fp;
          } catch (error) {
            if (error.status === 429) {
              reactionRateLimited = true;
              degraded = true;
              deferredAlertIds.add(messageId);
              emit('reactions', 'rate_limited', { channel: fingerprint(key), ...(error.retryAfter != null ? { retryAfter: error.retryAfter } : {}) });
            }
          }
        }
        if (messages.length) next.cursor = messages.at(-1).id;
        delete next.error;
        delete state.errors[key];
        state.channels[key] = next; state.replies = replies; await save();
        for (const [messageId, request] of Object.entries(next.pending)) {
          if (deferredAlertIds.has(messageId)) continue;
          const age = (now - request.at) / 60000;
          const link = `https://discord.com/channels/${guild.id}/${channel.id}/${messageId}`;
          // Same-channel late notice: re-calls the bot (its mention wakes it) and tells the room once.
          const ackMinutes = config.ack?.minutes ?? 5;
          if (config.ack && request.human && !request.ackedAt && age >= ackMinutes) await send(request.stages, `${key}/${messageId}/late`, channel.id, fill(config.messages?.late ?? '[늦음] <@{bot}> 가 {minutes}분 안에 받았다는 답을 하지 않았습니다: {link}', { bot: request.botId, minutes: ackMinutes, link }), [request.botId], 'late');
          if (age >= (config.thresholds?.nudgeMinutes ?? 10)) await send(request.stages, `${key}/${messageId}/nudge`, guild.nudgeChannelId, fill(config.messages?.nudge ?? '<@{bot}> Please respond to the pending request: {link}', { bot: request.botId, link }), [request.botId], 'nudge');
          if (age >= (config.thresholds?.escalateMinutes ?? 30)) await send(request.stages, `${key}/${messageId}/escalate`, guild.escalation.channelId, fill(config.messages?.escalate ?? '<@{user}> Response remains unconfirmed: {link}', { user: guild.escalation.userId, link }), [guild.escalation.userId], 'escalate', [guild.escalation.userId]);
        }
      } catch (error) {
        degraded = true;
        state.errors[key] = { at: now, reason: error.message };
        if (state.channels[key]) state.channels[key].error = state.errors[key];
        emit('channel', 'failed', { channel: fingerprint(key), reason: error.message }); await save();
      }
    }
    for (const site of config.sites ?? []) {
      const key = fingerprint(site.url);
      const baseline = !state.sites[key];
      const record = state.sites[key] ??= { failures: 0, cycle: 0, stages: {} };
      let healthy = false;
      try { healthy = (await fetchImpl(site.url, { redirect: 'error', signal: AbortSignal.timeout(15000) })).ok; } catch { /* Count timeout and transport failures without logging the URL. */ }
      if (healthy) {
        if (record.alerted) {
          await send(record.stages, `site/${key}/${record.cycle}/recovery`, site.channelId, fill(config.messages?.siteRecovered ?? 'Configured site check {site} recovered.', { site: key }), [], 'siteRecovered');
          if (record.stages[`site/${key}/${record.cycle}/recovery`]?.status === 'confirmed') { record.alerted = false; record.cycle++; record.stages = {}; }
        }
        record.failures = 0;
      } else {
        degraded = true;
        record.failures++;
        if (!baseline && record.failures >= (site.failureThreshold ?? 2)) {
          await send(record.stages, `site/${key}/${record.cycle}/failure`, site.channelId, fill(config.messages?.siteFailure ?? 'Configured site check {site} failed repeatedly.', { site: key }), [], 'siteFailure');
          record.alerted = true;
        }
      }
      emit('site', healthy ? 'healthy' : 'failed', { site: key, failures: record.failures }); await save();
    }
    state.lastRun = { at: now, result: degraded ? 'degraded' : 'complete' };
    await save();
    emit('end', state.lastRun.result, { durationMs: Date.now() - started });
    return state;
  } catch (error) { emit('end', 'failed', { reason: error.message, durationMs: Date.now() - started }); throw error; }
  finally { if (lock) await lock.release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const configAt = args.indexOf('--config');
  if (configAt < 0 || !args[configAt + 1] || args.some((arg, i) => !['--config', '--dry'].includes(arg) && i !== configAt + 1)) {
    console.error('Usage: node scripts/response-watch.mjs --config <file> [--dry]'); process.exitCode = 1;
  } else {
    try {
      const config = JSON.parse(await readFile(args[configAt + 1], 'utf8'));
      const state = await runWatch(config, { token: process.env[config.tokenEnv ?? 'DISCORD_BOT_TOKEN'], dry: args.includes('--dry') || process.env.DRY_RUN === '1' });
      if (state.lastRun.result === 'degraded') process.exitCode = 2;
    } catch (error) { console.error(JSON.stringify({ stage: 'startup', result: 'failed', reason: error.message })); process.exitCode = 1; }
  }
}
