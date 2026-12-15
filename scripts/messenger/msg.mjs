#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertPostGuard, bodyMentionIds, GROUP_MENTION_IDS, hasFutureKstStamp, hasLocalPathToken, hasUtcClockToken, KST_FUTURE_STAMP_GUIDE, LOCAL_PATH_GUIDE, UTC_TIME_GUIDE } from './post-guard.mjs';
// 승인 양식의 문서 주소 검사. 서버(packages/server/src/messenger-store.ts approvalDocPattern)와 같은 규칙:
// 첫 "3. 문서:" 줄만 본다. NAIA_DASHBOARD_PUBLIC_URL 이 있으면 그 원점 아래 /d/ 만, 없으면 아무 https 주소의 /d/.
// 값이 있는데 https 원점(https://호스트[:포트]) 꼴이 아니면 어떤 양식도 받지 않는다.
export function approvalDocOk(content, env = process.env) {
  const raw = String(env.NAIA_DASHBOARD_PUBLIC_URL ?? '').trim();
  const origin = raw.replace(/\/+$/, '');
  if (raw && !/^https:\/\/[^\s/?#@]+$/.test(origin)) return false;
  const base = raw ? origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : 'https:\\/\\/[^\\s/]+';
  const line = content.match(/3\.\s*문서:[^\r\n]*/)?.[0];
  return !!line && new RegExp(`^3\\.\\s*문서:\\s*${base}\\/d\\/[^\\s]+`).test(line);
}
// 양식 글 안에 코드가 있는지(서버 messenger-store.ts extractApprovalCodes 의 pair·inline 꼴과 같다).
const APPROVAL_CODE_IN_POST_RE = /\bPLAN-[A-Z0-9]{6}\s+STEP-[A-Z0-9]{6}\b|^[ \t]*(?:[-*][ \t]*|\d+\.[ \t]*)?(?:\*\*)?승인[ \t]*코드(?:\*\*)?[ \t]*[:：]?[ \t]*`?[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4}`?(?![A-Z0-9-])/m;
export const APPROVAL_OLD_FORM_WARNING = '경고: 승인 코드를 다음 글에 따로 올리는 옛 꼴입니다. 앞으로는 양식 글 안에 "4. 승인 코드: <코드>" 로 한 번에 올리세요(카드에 코드 복사 버튼이 있어 다음 글은 필요 없습니다).';
// 승인을 묻는 글은 #업무-요청 에 양식으로만 올린다. 서버도 같은 채널·같은 문서 규칙으로만 승인 카드를 만든다.
export function validateApproval(content, channelName, env = process.env, { humanDirected = false } = {}) {
  const asksApproval = /(승인|허락|허가)\s*(해\s*주|부탁|주시면|주세요|여쭙|요청드)|올려\s*라고|"올려"\s*라고|코드\s*(를\s*)?주시면/.test(content)
    || (humanDirected && /결정\s*(해\s*주|하실\s*것|할\s*것|부탁|주시면|주세요|여쭙|요청드)|정해\s*(주|부탁)|(승인|허락|허가)\s*(하실\s*것|할\s*것)/.test(content));
  if (asksApproval) {
    const formatted = /1\.\s*제목:\s*\[/.test(content) && /2\.\s*요약:/.test(content) && approvalDocOk(content, env) && /4\.\s*승인\s*코드/.test(content);
    if (channelName !== '업무-요청') throw new Error("승인 묻는 글은 #업무-요청 에 양식으로만 올림: 이 채널에는 '올렸습니다(글 번호)'만");
    if (!formatted) throw new Error('승인 양식 아님: 1. 제목: [분류] 조치 / 2. 요약: / 3. 문서: https://<대시보드 주소>/d/키 (NAIA_DASHBOARD_PUBLIC_URL 이 있으면 그 주소) / 4. 승인 코드: <코드> (한 글 안에, 예: 4. 승인 코드: MAIL-AB12CD)');
    // 이행 기간: 옛 꼴(코드 줄이 "4. 승인 코드 (다음 글)" 뿐이고 코드를 다음 글에 따로 올림)도 받되 경고만 돌려준다.
    if (!APPROVAL_CODE_IN_POST_RE.test(content)) return APPROVAL_OLD_FORM_WARNING;
  }
}
export function createClient({ url, token, fetchImpl = fetch, env = process.env, postGuard } = {}) {
  if (!url || !token) throw new Error('NAIA_MESSENGER_URL과 토큰을 설정하세요');
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('HTTP(S) 서버 주소가 필요합니다');
  const prefix = base.href.replace(/\/$/, '') + '/api/portal/messenger';
  async function request(path, options = {}) {
    const response = await fetchImpl(prefix + path, { ...options, redirect: 'error', headers: { 'X-AX-Agent-Token': token, ...options.headers } });
    if (!response.ok) throw new Error(`메신저 요청 실패 (${response.status})`);
    return response;
  }
  const json = async (path, value) => { const response = await request(path, value === undefined ? {} : { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(value) }); const text = await response.text(); return text ? JSON.parse(text) : null; };
  const channels = () => json('/channels');
  async function channel(value) {
    const found = (await channels()).find(item => item.id === value || item.name === value);
    if (!found) throw new Error('채널을 찾지 못했습니다');
    return found;
  }
  // 답글 대상 글의 작성자 종류를 이미 있는 글 목록 API로 조회한다. 실패·미발견이면 undefined(막지 않고 지금 동작 유지).
  async function replyParentKind(channelId, reply, limit = 50, maxPages = 20) {
    let before;
    for (let page = 0; page < maxPages; page++) {
      const query = new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) });
      let listed;
      try {
        listed = (await json(`/messages?channel_id=${encodeURIComponent(channelId)}&${query}`)).messages;
      } catch {
        return undefined;
      }
      if (!Array.isArray(listed)) return undefined;
      const found = listed.find((item) => item && item.id === reply);
      if (found) return found.author_kind;
      const ids = listed.map((item) => item && item.id).filter((id) => typeof id === 'string' && id);
      if (!ids.length || listed.length < limit) return undefined;
      before = ids.reduce((a, id) => (a < id ? a : id), ids[0]);
    }
    return undefined;
  }
  // 멘션 대상의 종류는 이미 있는 채널 멤버 API(GET /channels/:id/members, memberKind)로 푼다.
  // 에이전트 역할(@지나 등)은 멤버 목록에 agent 로 나오므로 사람이 아니다. 조회 실패·목록에 없는 이름은 사람 아님.
  async function mentionsHuman(body, channelId) {
    const ids = bodyMentionIds(body);
    if (!ids.length) return false;
    if (ids.some((id) => GROUP_MENTION_IDS.includes(id))) return true;
    try {
      const { members } = await json(`/channels/${encodeURIComponent(channelId)}/members`);
      if (!Array.isArray(members)) return false;
      const humans = new Set(members.filter((item) => item && item.memberKind === 'human').map((item) => String(item.memberId).toLowerCase()));
      return ids.some((id) => humans.has(id));
    } catch {
      return false;
    }
  }
  async function isHumanDirected({ body, channelName, channelId, reply }) {
    if (channelName === '업무-요청') return true;
    if (await mentionsHuman(body, channelId)) return true;
    if (reply && reply !== '-') {
      let kind;
      try {
        kind = await replyParentKind(channelId, reply);
      } catch {
        kind = undefined;
      }
      if (kind === 'human') return true;
    }
    return false;
  }
  // 승인 회수: POST /api/portal/decisions/:id/withdraw (id 앞자리로 대상을 푼다).
  async function withdraw(idOrCode, { reason } = {}) {
    const trimmed = String(idOrCode ?? '').trim();
    if (!trimmed) throw new Error('회수할 승인 id 또는 코드를 입력하세요');
    let decisionId;
    if (trimmed.startsWith('approval:') || trimmed.startsWith('channel-approval:')) decisionId = trimmed;
    else if (/^01[0-9A-Za-z]{20,30}$/.test(trimmed)) decisionId = `approval:${trimmed}`;
    else if (/^[A-Z][A-Z0-9]{1,12}(?:-[A-Z0-9]{2,16}){1,4}$/.test(trimmed)) decisionId = `channel-approval:${trimmed}`;
    else decisionId = trimmed;
    const portalPrefix = base.href.replace(/\/$/, '') + '/api/portal';
    const response = await fetchImpl(portalPrefix + `/decisions/${encodeURIComponent(decisionId)}/withdraw`, {
      method: 'POST', redirect: 'error',
      headers: { 'X-AX-Agent-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(reason ? { reason } : {}),
    });
    if (!response.ok) throw new Error(`메신저 요청 실패 (${response.status})`);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }
  return { request, channels, withdraw,
    async post(value, reply, bodyFile, attachments = [], opts = {}) {
      const ch = await channel(value), body = readFileSync(bodyFile, 'utf8');
      if (!body.trim() || body.length > 64000) throw new Error('본문은 1~64000자입니다');
      const humanDirected = await isHumanDirected({ body, channelName: ch.name, channelId: ch.id, reply });
      const approvalWarning = validateApproval(body, ch.name, env, { humanDirected });
      if (postGuard !== false) assertPostGuard(body, { env, ...(postGuard && typeof postGuard === 'object' ? postGuard : {}) });
      if (hasLocalPathToken(body) && humanDirected) {
        throw new Error(LOCAL_PATH_GUIDE);
      }
      if (hasUtcClockToken(body) && humanDirected) {
        throw new Error(UTC_TIME_GUIDE);
      }
      if (hasFutureKstStamp(body) && humanDirected) {
        throw new Error(KST_FUTURE_STAMP_GUIDE);
      }
      const files = attachments.map(path => ({name:basename(path), bytes:readFileSync(path)}));
      const ALLOWED_EXT_RE = /^(png|jpg|jpeg|webp|gif|pdf|txt|md|csv|json|zip|xlsx|xls|docx|doc|pptx|ppt|hwp|hwpx|webm|ogg|m4a|mp4|mp3|wav)$/i;
      const BLOCKED_INNER_EXT_RE = /^(exe|bat|cmd|com|sh|ps1|js|mjs|cjs|msi|scr|vbs|jar|docm|xlsm|pptm|html|htm|svg)$/i;
      for (const file of files) {
        const parts = file.name.split('.');
        const ext = parts.length >= 2 ? parts[parts.length - 1] : '';
        const nameOk = Boolean(file.name) && file.name.length <= 255 && file.name === file.name.trim()
          && !/[/\\\x00-\x1f\x7f:%]/u.test(file.name)
          && !file.name.startsWith('.') && !file.name.endsWith('.') && !file.name.includes('..')
          && parts.length >= 2 && !parts.some(p => p.length === 0)
          && ALLOWED_EXT_RE.test(ext)
          && !parts.slice(1, -1).some(p => BLOCKED_INNER_EXT_RE.test(p.trim()));
        if (file.bytes.length > 25 * 1024 * 1024 || !nameOk) throw new Error('첨부 확장자 또는 25MB 제한을 확인하세요');
      }
      const supersedeIds = Array.isArray(opts?.supersedeIds)
        ? [...new Set(opts.supersedeIds.map(id => String(id ?? '').trim()).filter(id => id))]
        : [];
      const message = await json(`/channels/${encodeURIComponent(ch.id)}/messages`, { body, ...(reply === '-' ? {} : {reply_to_id:reply}), ...(supersedeIds.length > 0 ? { supersede_message_ids: supersedeIds } : {}) });
      if (approvalWarning) console.error(approvalWarning);
      for (const file of files) {
        const form = new FormData(); form.append('file', new Blob([file.bytes]), file.name);
        try { await request(`/attachments?message_id=${encodeURIComponent(message.id)}`, {method:'POST', body:form}); }
        catch (error) { throw new Error(`글 ${message.id} 전송 완료, 첨부 실패: ${error.message}`); }
      }
      return message;
    },
    async read(value, sinceOrOpts) {
      const ch = await channel(value);
      const opts = typeof sinceOrOpts === 'string' ? { since: sinceOrOpts } : (sinceOrOpts ?? {});
      const since = opts.since;
      const explicitLimit = opts.limit !== undefined ? Number(opts.limit) : undefined;
      if (explicitLimit !== undefined && (!Number.isInteger(explicitLimit) || explicitLimit < 1 || explicitLimit > 100)) {
        throw new Error('--limit 값은 1~100 정수여야 합니다');
      }
      const extra = {
        ...(opts.authorKind ? { author_kind: opts.authorKind } : {}),
        ...(opts.authorId ? { author_id: opts.authorId } : {}),
        ...(opts.mentions ? { mentions: opts.mentions } : {}),
      };
      if (explicitLimit !== undefined) {
        const query = new URLSearchParams({
          limit: String(explicitLimit),
          ...extra,
          ...(since ? { since } : {}),
          ...(opts.before ? { before: opts.before } : {}),
        });
        const page = (await json(`/channels/${encodeURIComponent(ch.id)}/messages?${query}`)).messages;
        if (!Array.isArray(page)) throw new Error('잘못된 글 목록 응답');
        return page.filter(m => !since || m.id > since).slice(0, explicitLimit).sort((a,b) => a.id.localeCompare(b.id));
      }
      let before = opts.before, result = []; const seen = new Set();
      do {
        const query = new URLSearchParams({ limit: '50', ...extra, ...(before ? { before } : {}) });
        const page = (await json(`/channels/${encodeURIComponent(ch.id)}/messages?${query}`)).messages;
        if (!Array.isArray(page)) throw new Error('잘못된 글 목록 응답');
        result.push(...page.filter(m => !since || m.id > since));
        if (!since || page.length < 50 || page.some(m => m.id <= since)) break;
        before = page.reduce((a,m) => a < m.id ? a : m.id, page[0].id);
        if (seen.has(before)) throw new Error('글 목록 페이지가 반복됩니다');
        seen.add(before);
      } while (true);
      return result.sort((a,b) => a.id.localeCompare(b.id));
    },
    async messages(opts = {}) {
      const ch = opts.channel ? await channel(opts.channel) : undefined;
      const query = new URLSearchParams({
        ...(ch ? { channel_id: ch.id } : {}),
        ...(opts.authorKind ? { author_kind: opts.authorKind } : {}),
        ...(opts.authorId ? { author_id: opts.authorId } : {}),
        ...(opts.mentions ? { mentions: opts.mentions } : {}),
        ...(opts.since ? { since: opts.since } : {}),
        ...(opts.before ? { before: opts.before } : {}),
        ...(opts.limit ? { limit: String(opts.limit) } : {}),
      });
      const qs = query.toString();
      const res = await json(`/messages${qs ? `?${qs}` : ''}`);
      if (!Array.isArray(res?.messages)) throw new Error('잘못된 글 목록 응답');
      return res.messages;
    },
    async timeline(opts = {}) {
      const ch = opts.channel ? await channel(opts.channel) : undefined;
      const query = new URLSearchParams({
        ...(ch ? { channel_id: ch.id } : {}),
        ...(opts.authorKind ? { author_kind: opts.authorKind } : {}),
        ...(opts.since !== undefined ? { since: String(opts.since) } : {}),
        ...(opts.before !== undefined ? { before: String(opts.before) } : {}),
        ...(opts.cursor !== undefined ? { cursor: String(opts.cursor) } : {}),
        ...(opts.limit !== undefined ? { limit: String(opts.limit) } : {}),
        ...(opts.order ? { order: opts.order } : {}),
      });
      const qs = query.toString();
      const res = await json(`/timeline${qs ? `?${qs}` : ''}`);
      if (!Array.isArray(res?.messages)) throw new Error('잘못된 타임라인 응답');
      return res;
    },
    react: (id,emoji) => { if (!emoji || Buffer.byteLength(emoji) > 32) throw new Error('이모지는 32바이트까지입니다'); return json(`/messages/${encodeURIComponent(id)}/reactions`, {emoji}); },
  };
}
export async function watch(client, { role, signal, output = line => console.log(line), reconnectMs = 1000 } = {}) {
  if (!role || !/^[\p{L}\p{N}_-]+$/u.test(role)) throw new Error('watch에는 --role 또는 NAIA_MESSENGER_ROLE이 필요합니다');
  let lastId = ''; const seen = new Set();
  const mention = new RegExp(`(^|[^\\p{L}\\p{N}_@-])@${role}(?![\\p{L}\\p{N}_-])`, 'u');
  while (!signal?.aborted) {
    try {
      const response = await client.request('/stream', {signal, headers:{Accept:'text/event-stream', ...(lastId ? {'Last-Event-ID':lastId} : {})}});
      let buffer = '';
      const decoder = new TextDecoder();
      const consume = block => {
        let event = 'message', id, data = [];
        for (const line of block.split('\n')) {
          const colon = line.indexOf(':'); const key = colon < 0 ? line : line.slice(0,colon); const value = colon < 0 ? '' : line.slice(colon+1).replace(/^ /,'');
          if (key === 'event') event = value; else if (key === 'id') id = value; else if (key === 'data') data.push(value);
        }
        if (id !== undefined && !id.includes('\0')) lastId = id;
        if (event !== 'message' || !data.length) return;
        const payload = JSON.parse(data.join('\n')), message = payload.message ?? payload;
        if (id && seen.has(id)) return;
        if (id) { seen.add(id); if (seen.size > 1000) seen.delete(seen.values().next().value); }
        if (typeof message.body === 'string' && mention.test(message.body)) output(JSON.stringify(message));
      };
      let pendingCarriage = '';
      const append = (text, final = false) => {
        text = pendingCarriage + text;
        pendingCarriage = !final && text.endsWith('\r') ? '\r' : '';
        if (pendingCarriage) text = text.slice(0,-1);
        buffer += text.replace(/\r\n|\r/g,'\n');
        let end; while ((end = buffer.indexOf('\n\n')) >= 0) { consume(buffer.slice(0,end)); buffer = buffer.slice(end+2); }
      };
      for await (const chunk of response.body) append(decoder.decode(chunk, {stream:true}));
      append(decoder.decode(), true);
    } catch (error) { if (signal?.aborted) return; if (/\((401|403)\)/.test(error.message)) throw error; }
    try { await delay(reconnectMs, undefined, {signal}); } catch { return; }
  }
}
export function parseTimelineTimestamp(raw, flagName) {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  if (/^\d{1,15}$/.test(trimmed)) return Number(trimmed);
  if (/^\d{1,15}:[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  throw new Error(`${flagName} 값은 밀리초 epoch, <ms>:<id> 커서, 또는 ISO 시각이어야 합니다`);
}
export function parseTimelineCursor(raw, flagName = '--cursor') {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  if (/^\d{1,15}:[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return trimmed;
  throw new Error(`${flagName} 값은 <ms>:<id> 형식이어야 합니다`);
}
export function formatTimelinePretty(res) {
  const lines = (res?.messages ?? []).map((m) => {
    const ts = typeof m.created_at === 'number' && Number.isFinite(m.created_at)
      ? new Date(m.created_at).toISOString()
      : String(m.created_at ?? '');
    const ch = m.channel_name || m.channel_id || '?';
    const body = String(m.body ?? '').replace(/\s+/g, ' ').trim();
    return `[${ts}] #${ch} @${m.author_id} (${m.author_kind}): ${body}`;
  });
  if (res?.next_before !== null && res?.next_before !== undefined) {
    lines.push(`-- next_before=${res.next_before}`);
  }
  if (res?.next_cursor) {
    lines.push(`-- next_cursor=${res.next_cursor}`);
  }
  return lines.join('\n');
}
export async function main(args = process.argv.slice(2), env = process.env) {
  function option(name) { const index = args.indexOf(name); if (index < 0) return undefined; if (!args[index+1] || args[index+1].startsWith('--')) throw new Error(`${name} 값이 필요합니다`); return args.splice(index,2)[1]; }
  function flag(name) { const index = args.indexOf(name); if (index < 0) return false; args.splice(index, 1); return true; }
  const tokenFile = option('--token-file'), role = option('--role') ?? env.NAIA_MESSENGER_ROLE, since = option('--since'), before = option('--before'), cursor = option('--cursor');
  const supersedeRaw = option('--supersede'), reasonRaw = option('--reason');
  const flagHumans = flag('--humans');
  const flagHumanOnly = flag('--human-only');
  const humansOnly = flagHumans || flagHumanOnly;
  const pretty = flag('--pretty');
  const order = option('--order');
  if (order !== undefined && order !== 'asc' && order !== 'desc') {
    throw new Error('--order 값은 asc 또는 desc여야 합니다');
  }
  const rawAuthorKind = option('--author-kind');
  if (rawAuthorKind !== undefined && rawAuthorKind !== 'human' && rawAuthorKind !== 'agent') {
    throw new Error('--author-kind 값은 human 또는 agent여야 합니다');
  }
  if (humansOnly && rawAuthorKind && rawAuthorKind !== 'human') {
    throw new Error('--humans와 --author-kind agent는 함께 쓸 수 없습니다');
  }
  const authorKind = rawAuthorKind ?? (humansOnly ? 'human' : undefined);
  const authorId = option('--author'), mentions = option('--mentions'), channelOpt = option('--channel'), limitRaw = option('--limit');
  const [command,...rest] = args;
  const USAGE = 'msg.mjs post <채널> <답글id|-> <본문파일> [첨부] [--supersede <id,...>] | read <채널> [--since id] [--humans] [--author id] [--mentions id] [--limit N] | humans [...] | messages [...] | timeline [--limit N] [--since <ms|ISO|ms:id>] [--before <ms|ISO|ms:id>] [--cursor <ms:id>] [--human-only] [--order asc|desc] [--pretty] | react <글id> <이모지> | withdraw <id|코드> [--reason <사유>] | channels | watch --role <역할>';
  if (supersedeRaw !== undefined && command !== 'post') throw new Error(USAGE);
  if (reasonRaw !== undefined && command !== 'withdraw') throw new Error(USAGE);
  let limit;
  if (limitRaw !== undefined) {
    const parsed = Number(limitRaw);
    const maxLimit = command === 'timeline' ? 200 : 100;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) throw new Error(`--limit 값은 1~${maxLimit} 정수여야 합니다`);
    limit = parsed;
  }
  const hasTimelineOnlyOpt = Boolean(pretty || order !== undefined || cursor !== undefined);
  const hasFilterOpt = Boolean(authorKind || authorId || mentions || before || limit !== undefined || channelOpt || hasTimelineOnlyOpt);
  const client = createClient({url:env.NAIA_MESSENGER_URL, token:env.NAIA_MESSENGER_TOKEN || (tokenFile ? readFileSync(tokenFile,'utf8').trim() : ''), env});
  if (command === 'watch' && !rest.length && !since && !hasFilterOpt) { const controller = new AbortController(); const stop = () => controller.abort(); process.once('SIGINT',stop); process.once('SIGTERM',stop); try { await watch(client,{role,signal:controller.signal}); } finally { process.removeListener('SIGINT',stop); process.removeListener('SIGTERM',stop); } return; }
  let result;
  if (command === 'post' && rest.length >= 3 && !since && !hasFilterOpt && reasonRaw === undefined) {
    const supersedeIds = supersedeRaw === undefined ? [] : [...new Set(String(supersedeRaw).split(',').map(s => s.trim()).filter(s => s))];
    result = await client.post(rest[0], rest[1], rest[2], rest.slice(3), { supersedeIds });
  }
  else if (command === 'read' && rest.length === 1 && !channelOpt && !hasTimelineOnlyOpt) result = await client.read(rest[0], { since, before, authorKind, authorId, mentions, limit });
  else if (command === 'humans' && !rest.length && !rawAuthorKind && !hasTimelineOnlyOpt) result = await client.messages({ channel: channelOpt, authorKind: 'human', authorId, mentions, since, before, limit });
  else if (command === 'messages' && !rest.length && !hasTimelineOnlyOpt) result = await client.messages({ channel: channelOpt, authorKind, authorId, mentions, since, before, limit });
  else if (command === 'timeline' && !rest.length && !authorId && !mentions) {
    const sinceMs = parseTimelineTimestamp(since, '--since');
    const beforeMs = parseTimelineTimestamp(before, '--before');
    const cursorVal = parseTimelineCursor(cursor, '--cursor');
    result = await client.timeline({ channel: channelOpt, authorKind, since: sinceMs, before: beforeMs, cursor: cursorVal, limit, order });
    if (pretty) { console.log(formatTimelinePretty(result)); return; }
  }
  else if (command === 'react' && rest.length === 2 && !since && !hasFilterOpt) result = await client.react(...rest);
  else if (command === 'withdraw' && rest.length === 1 && !since && !hasFilterOpt && supersedeRaw === undefined) result = await client.withdraw(rest[0], reasonRaw !== undefined ? { reason: reasonRaw } : {});
  else if (command === 'channels' && !rest.length && !since && !hasFilterOpt) result = await client.channels();
  else throw new Error(USAGE);
  console.log(JSON.stringify(result));
}
function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isDirectExecution()) main().catch(error => { console.error(error.message); process.exitCode=1; });
