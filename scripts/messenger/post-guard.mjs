import { readFileSync } from 'node:fs';

/**
 * Default forbidden praise/flattery phrases for agent messenger posts.
 * Instance-specific phrases can be layered via a NegativePromptsConfig JSON
 * (`NAIA_NEGATIVE_PROMPTS_FILE`, schemaVersion: 1) matching packages/core/src/negative-prompts.ts.
 */
export const DEFAULT_BANNED_PHRASES = Object.freeze([
  '매의 눈',
  '100% 정확히',
  '완벽합니다',
  '정확합니다',
  '아주 좋습니다',
  '초고속',
  '깔끔하게 끝내',
  '정말 감사합니다',
]);

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const MARKDOWN_TABLE_RE = /^[ \t]*\|?.+\|.+\r?\n[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/m;
const PRECEDING_WORD_CHAR_RE = /[가-힣A-Za-z0-9]/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g;

export function stripClosedFencedCodeBlocks(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let openChar = null;
  let openLen = 0;
  let fenceBuf = [];

  for (const line of lines) {
    if (openChar === null) {
      const m = line.match(FENCE_OPEN_RE);
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        openChar = m[1][0];
        openLen = m[1].length;
        fenceBuf = [line];
      } else {
        out.push(line);
      }
    } else {
      fenceBuf.push(line);
      const closeMatch = line.match(FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1][0] === openChar && closeMatch[1].length >= openLen) {
        openChar = null;
        openLen = 0;
        fenceBuf = [];
      }
    }
  }

  if (openChar !== null && fenceBuf.length > 0) {
    out.push(...fenceBuf);
  }
  return out.join('\n');
}

export function containsBannedPhrase(text, phrase) {
  if (!phrase) return false;
  const normalizedText = String(text ?? '').replace(ZERO_WIDTH_RE, '');
  const normalizedPhrase = String(phrase).replace(ZERO_WIDTH_RE, '');
  if (!normalizedPhrase) return false;
  let idx = normalizedText.indexOf(normalizedPhrase);
  while (idx !== -1) {
    const prev = idx > 0 ? normalizedText[idx - 1] : '';
    if (!prev || !PRECEDING_WORD_CHAR_RE.test(prev)) {
      return true;
    }
    idx = normalizedText.indexOf(normalizedPhrase, idx + 1);
  }
  return false;
}

export function stripFencedCodeBlocks(content) {
  return stripClosedFencedCodeBlocks(content);
}

export function hasMarkdownTable(content) {
  return MARKDOWN_TABLE_RE.test(stripFencedCodeBlocks(content).replace(ZERO_WIDTH_RE, ''));
}

/**
 * Extracts banned_phrases from a NegativePromptsConfig object
 * (compatible with packages/core/src/negative-prompts.ts).
 */
export function extractBannedPhrasesFromConfig(config, requestedScopes) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('negative-prompts config must be an object');
  }
  if (config.schemaVersion !== 1 || !config.scopes || typeof config.scopes !== 'object' || Array.isArray(config.scopes)) {
    throw new Error('negative-prompts config requires schemaVersion: 1 and scopes object');
  }
  const activeScopes = Array.isArray(requestedScopes) && requestedScopes.length > 0
    ? requestedScopes
    : (Array.isArray(config.enabled_scopes) && config.enabled_scopes.length > 0
      ? config.enabled_scopes
      : Object.keys(config.scopes));
  const phrases = [];
  for (const name of activeScopes) {
    if (!Object.hasOwn(config.scopes, name)) {
      throw new Error(`unknown negative-prompt scope: "${name}"`);
    }
    const scope = config.scopes[name];
    if (Array.isArray(scope?.banned_phrases)) {
      for (const phrase of scope.banned_phrases) {
        if (typeof phrase === 'string' && phrase.trim()) phrases.push(phrase.trim());
      }
    }
  }
  return [...new Set(phrases)];
}

export function loadNegativePromptsBannedPhrases(filePath, requestedScopes) {
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  return extractBannedPhrasesFromConfig(raw, requestedScopes);
}

function truthyFlag(value) {
  return /^(1|true|on|yes|enforce)$/i.test(String(value ?? '').trim());
}

/**
 * Evaluates a message body against banned praise/flattery phrases and optional
 * markdown-table restrictions.
 */
export function checkPostGuard(content, options = {}) {
  const env = options.env ?? process.env;
  const text = String(content ?? '');
  const stripped = stripFencedCodeBlocks(text);
  const violations = [];

  const phraseList = [];
  if (options.useDefaults !== false) phraseList.push(...DEFAULT_BANNED_PHRASES);
  if (Array.isArray(options.bannedPhrases)) phraseList.push(...options.bannedPhrases);
  if (Array.isArray(options.extraBannedPhrases)) phraseList.push(...options.extraBannedPhrases);

  const configPath = options.policyPath ?? (env.NAIA_NEGATIVE_PROMPTS_FILE ? String(env.NAIA_NEGATIVE_PROMPTS_FILE).trim() : '');
  if (options.negativePromptsConfig) {
    phraseList.push(...extractBannedPhrasesFromConfig(options.negativePromptsConfig, options.scopes));
  } else if (configPath) {
    phraseList.push(...loadNegativePromptsBannedPhrases(configPath, options.scopes));
  }

  const seen = new Set();
  for (const rawPhrase of phraseList) {
    const phrase = typeof rawPhrase === 'string' ? rawPhrase.trim() : '';
    if (!phrase || seen.has(phrase)) continue;
    seen.add(phrase);
    if (containsBannedPhrase(stripped, phrase)) {
      violations.push({
        kind: 'banned_phrase',
        match: phrase,
        message: `금지 표현 포함: "${phrase}"`,
      });
    }
  }

  const blockTables = options.blockTables !== undefined
    ? Boolean(options.blockTables)
    : truthyFlag(env.NAIA_POST_GUARD_BLOCK_TABLES);
  if (blockTables && hasMarkdownTable(stripped)) {
    violations.push({
      kind: 'markdown_table',
      match: 'markdown_table',
      message: '마크다운 표 사용 금지 정책에 의해 차단됨',
    });
  }

  return { ok: violations.length === 0, violations };
}

export function assertPostGuard(content, options = {}) {
  const result = checkPostGuard(content, options);
  if (!result.ok) {
    throw new Error(`post-guard 차단: ${result.violations.map((v) => v.message).join('; ')}`);
  }
  return result;
}

// 사람에게 가는 글의 로컬 절대 경로 보고를 막는 문구와 판별기.
// 승인·금지어 관문과 달리 끌 수 있는 환경 변수는 두지 않는다.
export const LOCAL_PATH_GUIDE = '사람에게 로컬 경로를 보내지 않음: 문서를 AX 문서로 올리고 /d/키 짧은 주소를 붙임 (short-link make)';

const LOCAL_PATH_RE = /(^|[\s(\[{'"“‘])(\/(home|tmp|opt|var)\/[^\s]*|~\/[^\s]*)/;

export function hasLocalPathToken(content) {
  return LOCAL_PATH_RE.test(String(content ?? ''));
}

// 사람에게 가는 글의 UTC 시각 표기를 막는 문구와 판별기. 로컬 경로 관문과 같이 끌 수 있는 환경 변수는 두지 않는다.
export const UTC_TIME_GUIDE = '사람에게 가는 글의 시각은 한국 시각으로: "07:15Z" 대신 "16:15 KST" 또는 "오후 4시 15분"';

// 시각 뒤붙임(Z·Zulu·UTC·GMT·+00:00, 공백·NBSP·괄호 허용). "UTC+9"·"UTC+09:00" 은 한국 시각 표기라 뺀다(UTC+0·UTC+00:00 은 UTC 그 자체라 막는다).
const UTC_NAME = String.raw`[^\S\r\n]*\(?(?:UTC|GMT)\)?(?!\s*\+\s*0*[1-9])`;
const UTC_SUFFIX = String.raw`(?:Z(?:ulu)?|[^\S\r\n]Z(?:ulu)?(?![가-힣\/-])|${UTC_NAME}|\+00:?00(?!\d))(?![A-Za-z0-9])`;
const AM_PM = String.raw`[^\S\r\n]*[AP]\.?M\.?`;
const UTC_CLOCK_RES = [
  // 07:15Z, 07:15:30Z, 07:15 UTC, 07:15 (utc), 07:15 PM UTC. 앞이 단어·경로 글자면 제외, 단 "06:00-" 범위 뒤와 "2026-12-10T" 뒤는 허용
  new RegExp(String.raw`(?:(?<=\d{4}-\d{2}-\d{2}T)|(?<=\d:\d{2}-)|(?<![\w.\/=@#%-]|\d:))\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:${AM_PM}(?=${UTC_NAME}(?![A-Za-z0-9])))?` + UTC_SUFFIX, 'i'),
  // 7 AM UTC, 7am UTC
  new RegExp(String.raw`(?<![\w.\/=@#%:-])\d{1,2}${AM_PM}(?:${UTC_NAME})(?![A-Za-z0-9])`, 'i'),
  // 07시 15분 UTC, 07시 UTC
  new RegExp(String.raw`(?<!\d)\d{1,2}시(?:[^\S\r\n]*\d{1,2}분)?(?:${UTC_NAME}|\+00:?00(?!\d))(?![A-Za-z0-9])`, 'i'),
  // UTC 07:15, UTC: 07:15, UTC 2026-12-10 07:15, UTC 7시. "16:15 KST (UTC 07:15)" 처럼 KST 뒤에 곁들인 UTC 도 막는 것이 의도.
  /(?<![A-Za-z])UTC[^\S\r\n]*(?::[^\S\r\n]*)?(?:\d{4}-\d{2}-\d{2}[^\S\r\n]+)?\d{1,2}(?::\d{2}(?::\d{2})?(?!\d)|시(?!간))/i,
];

// 인라인 코드(`07:15Z`) 안도 사람은 07시로 읽으므로 일부러 막는다. 펜스 블록만 뺀다.
// 주소 안 시각(?t=...T07:15:00Z)은 검사 전에 주소째 지운다. 전각 콜론은 반각으로 바꾼다.
export function hasUtcClockToken(content) {
  const text = stripFencedCodeBlocks(content).replace(ZERO_WIDTH_RE, '').replace(/https?:\/\/[^\s<>()\[\]"',]+/gi, ' ').replace(/：/g, ':');
  return UTC_CLOCK_RES.some((re) => re.test(text));
}

// 사람에게 가는 글의 KST 미래 시각 표기를 막는 문구와 판별기. 로컬 경로·UTC 관문과 같이 끌 수 있는 환경 변수는 두지 않는다.
export const KST_FUTURE_STAMP_GUIDE = '본문 시각이 지금보다 늦습니다: 올리기 직전 `TZ=Asia/Seoul date` 로 확인한 시각을 적거나, 앞으로 할 시각이면 시각 바로 뒤에 "까지·예정·목표·부터·이후" 중 하나를 붙이십시오(예: 21:00 KST 예정). 표지 바로 뒤에 다른 글자를 붙이지 마십시오(`예정입니다`·`까지는` 은 표지로 안 봅니다)';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
// 날짜가 붙지 않은 시각은 오늘로 보되, now 보다 12시간 넘게 뒤면 어제로 본다(자정 넘김).
const KST_YESTERDAY_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 3회차 규칙(짧고 예측 가능하게): 동사 뜻 읽기를 버리고, 날짜는 시각에 바로 붙은 것만,
// 미래 표지는 시각 바로 뒤 6자 창 안의 고정 낱말만 본다. 애매하면 막는다.
// 시각 바로 앞 날짜: 시각과 날짜 사이에 공백·때말(오전·오후·아침·저녁·밤·새벽)만 올 수 있다.
// 낱말 경계가 있어야 해서 `그제야`·`어제오늘`은 날짜가 아니다.
// `어제(12/09)`처럼 낱말 날짜 뒤에 바로 붙은 숫자 날짜 괄호도 붙은 날짜다.
// 그 밖 자리(다른 낱말이 낀 날짜, 다른 절의 날짜)는 날짜가 없는 것으로 본다.
// 본문 전체를 훑지 않고 시각 앞 64자만 본다.
const KST_PREFIX_DATE_RE = /(?<![가-힣A-Za-z0-9])(오늘|어제|그저께|그제)(?:\([ \t]*(?:\d{1,2}[\/.]\d{1,2}|\d{1,2}월[ \t]*\d{1,2}일)[ \t]*\))?[ \t]*(?:(?:오전|오후|아침|저녁|밤|새벽)[ \t]*)*$/;
// 시각+KST 바로 뒤 날짜 괄호: `(어제)`, `(12/09)`. 공백 1개 정도는 사이에 둬도 된다.
const KST_SUFFIX_DATE_RE = /^[ \t]*\([ \t]*(오늘|어제|그저께|그제|\d{4}[-.\/]\d{1,2}[-.\/]\d{1,2}|\d{1,2}[\/.]\d{1,2}|\d{1,2}월[ \t]*\d{1,2}일)[ \t]*\)/;
const KST_SUFFIX_NUM_RE = /^(\d{4})[-.\/](\d{1,2})[-.\/](\d{1,2})$|^(\d{1,2})[\/.](\d{1,2})$|^(\d{1,2})월[ \t]*(\d{1,2})일$/;
// 미래 표지 창: 시각(+바로 뒤 날짜 괄호) 뒤 최대 6자. 창 안에는 공백·조사(에·는·으로·로)
// 한 개까지만 끼울 수 있고, 창 끝에서 표지 낱말이 바로 시작해야 한다.
// 표지는 낱말 경계까지 본다: `후임`·`뒤이어`·`전에서`·`경로`·`예정보다`·`예정입니다`는 표지가 아니다.
// `전`도 맨 뒤 공백(`전 직원`·`전 구간`)은 표지가 아니다.
// `후`·`뒤`는 `후에`·`뒤에`·`후로`처럼 조사 `에·로`가 바로 붙으면 표지이고,
// `전`은 `전까지`·`전에`처럼 뒤에 `까지`·`에`가 바로 붙을 때만 표지다. 동사 어미 표지는 없다.
const KST_MARKER_GAP_RE = /^[ \t]*(?:에|는|으로|로)?[ \t]*/;
const KST_MARKER_RE = /^(?:까지|예정|목표|부터|이후|전까지|전에|마감|기한|시작[ \t]*예정|경|쯤)(?![가-힣A-Za-z0-9])|^(?:후|뒤)(?:(?![가-힣A-Za-z0-9])|(?=[에로](?![가-힣A-Za-z0-9])))/;
// 날짜(숫자)는 반드시 숫자로 시작한다. 공백 뭉치에서 O(1)로
// 실패해야 5만 자 본문이 2차 폭발하지 않는다(UTC 관문 1c1bbb75 고침과 같은 이유).
// 뒤 요일 괄호(`12/09(수)`, `12월 9일(수)`)는 읽고 버린다. 점 구분(`2026.12.09`, `12.09`)도 날짜다.
const KST_DATE = String.raw`(?:(\d{4})[-.\/](\d{1,2})[-.\/](\d{1,2})|(\d{1,2})[\/.](\d{1,2})|(\d{1,2})월[ \t]*(\d{1,2})일)(?:[ \t]*\([ \t]*[가-힣A-Za-z0-9][ \t]*\))?`;
const KST_SUFFIX = String.raw`(?:[ \t]*\([ \t]*KST[ \t]*\)|[ \t]*KST(?![A-Za-z0-9]))`;
const KST_STAMP_RE = new RegExp(
  String.raw`(?<![\w.\/=@#%:])(?:${KST_DATE}[ \t]+)?(\d{1,2}):(\d{2})${KST_SUFFIX}`,
  'gi',
);

function kstDateParts(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function kstValidDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

export function hasFutureKstStamp(content, now = new Date(), toleranceMin = 3) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const toleranceMs = Number(toleranceMin) * 60 * 1000;
  if (!Number.isFinite(nowMs) || !Number.isFinite(toleranceMs)) return false;
  // UTC 관문과 같게 펜스 블록·주소·제로폭·전각 콜론을 먼저 걷는다. 인라인 코드는 본다.
  const text = stripFencedCodeBlocks(content).replace(ZERO_WIDTH_RE, '').replace(/https?:\/\/[^\s<>()\[\]"',]+/gi, ' ').replace(/：/g, ':');
  KST_STAMP_RE.lastIndex = 0;
  let match;
  const { y: nowY, m: nowM, day: nowDay } = kstDateParts(nowMs);
  while ((match = KST_STAMP_RE.exec(text)) !== null) {
    const hour = Number(match[8]);
    const minute = Number(match[9]);
    if (hour > 23 || minute > 59) continue;
    const hasDateInMatch = match[1] !== undefined || match[4] !== undefined || match[6] !== undefined;
    let year = nowY;
    let month = nowM;
    let day = nowDay;
    let dated = hasDateInMatch;
    if (hasDateInMatch) {
      if (match[1] !== undefined) {
        year = Number(match[1]);
        month = Number(match[2]);
        day = Number(match[3]);
      } else if (match[4] !== undefined) {
        month = Number(match[4]);
        day = Number(match[5]);
      } else {
        month = Number(match[6]);
        day = Number(match[7]);
      }
      if (!kstValidDate(year, month, day)) {
        // 날짜 꼴이 성립하지 않으면 날짜만 버리고 날짜 없는 시각으로 본다(건너뛰지 않음).
        year = nowY;
        month = nowM;
        day = nowDay;
        dated = false;
      }
    }
    if (!dated) {
      // 붙은 낱말 날짜만 본다. 멀리 있거나 다른 낱말이 낀 날짜는 무시한다.
      const prefix = text.slice(Math.max(0, match.index - 64), match.index);
      const found = KST_PREFIX_DATE_RE.exec(prefix);
      if (found) {
        dated = true;
        if (found[1] === '어제') day -= 1;
        else if (found[1] === '그제' || found[1] === '그저께') day -= 2;
      }
    }
    let stamp = Date.UTC(year, month - 1, day, hour - 9, minute);
    // 시각+KST 바로 뒤 날짜 괄호 `(어제)`·`(12/09)`도 붙은 날짜다.
    let windowFrom = KST_STAMP_RE.lastIndex;
    const suffix = KST_SUFFIX_DATE_RE.exec(text.slice(windowFrom, windowFrom + 32));
    if (suffix) {
      const word = suffix[1];
      let suffixOk = true;
      if (word === '어제') {
        stamp -= DAY_MS;
      } else if (word === '그제' || word === '그저께') {
        stamp -= 2 * DAY_MS;
      } else if (word !== '오늘') {
        const num = KST_SUFFIX_NUM_RE.exec(word);
        let sy = nowY;
        let sm;
        let sd;
        if (num[1] !== undefined) {
          sy = Number(num[1]);
          sm = Number(num[2]);
          sd = Number(num[3]);
        } else if (num[4] !== undefined) {
          sm = Number(num[4]);
          sd = Number(num[5]);
        } else {
          sm = Number(num[6]);
          sd = Number(num[7]);
        }
        if (!kstValidDate(sy, sm, sd)) {
          // 뒤 괄호가 날짜 꼴이 아니면 괄호를 무시한다: 날짜로 보지 않고 표지 창도 시각(+KST) 바로 뒤에서 본다.
          suffixOk = false;
        } else {
          stamp = Date.UTC(sy, sm - 1, sd, hour - 9, minute);
        }
      }
      if (suffixOk) {
        dated = true;
        windowFrom += suffix[0].length;
      }
    }
    if (!dated && stamp - nowMs > KST_YESTERDAY_MS) stamp -= DAY_MS;
    if (stamp <= nowMs + toleranceMs) continue;
    // 미래 표지는 시각 바로 뒤 6자 창 안의 고정 낱말만 인정한다.
    const gap = KST_MARKER_GAP_RE.exec(text.slice(windowFrom, windowFrom + 16));
    const gapLen = gap ? gap[0].length : 0;
    if (gapLen > 6) return true;
    if (KST_MARKER_RE.test(text.slice(windowFrom + gapLen, windowFrom + gapLen + 16))) continue;
    return true;
  }
  return false;
}

const HUMAN_MENTION_RE = /(?:^|[\s(\[{'"“‘])@([^\s@.,;:!?)\]}'"”’]+)/gu;

// 본문의 @이름 목록(소문자). 사람인지 에이전트인지는 서버 멤버 목록으로 풀어야 알 수 있다(msg.mjs).
export function bodyMentionIds(content) {
  const ids = [];
  for (const match of String(content ?? '').matchAll(HUMAN_MENTION_RE)) {
    const id = match[1].replace(/[._-]+$/u, '').toLowerCase();
    if (id) ids.push(id);
  }
  return ids;
}

// 전체 멘션은 대표님을 포함한 모두가 받는 글이다.
export const GROUP_MENTION_IDS = Object.freeze(['전체', 'everyone']);
