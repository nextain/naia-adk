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
export const KST_FUTURE_STAMP_GUIDE = '본문 시각이 지금보다 늦습니다: 올리기 직전 `TZ=Asia/Seoul date` 로 확인한 시각을 적거나, 앞으로 할 시각이면 "까지·예정·목표" 를 붙이십시오';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
// 날짜가 붙지 않은 시각은 오늘로 보되, now 보다 12시간 넘게 뒤면 어제로 본다(자정 넘김).
const KST_YESTERDAY_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 절은 시각 바로 뒤부터 쉼표·마침표·닫는 괄호·줄바꿈 전까지다. 절 끝은 절마다 한 번만 구한다(시각이 많아도 선형).
const KST_CLAUSE_END_RE = /[,，.。)）\n\r]/g;
// 표지는 낱말·어미 경계로 맞춘다. 한글 낱말 안에 끼어 맞으면(환경·경로·후보·에 올린) 표지가 아니다.
// `후·뒤`는 한 글자라 `후임·뒤이어` 같은 낱말과 겹치기 쉬우므로, 조사 `에·로` 계열이나
// 낱말 끝이 바로 뒤에 올 때만 표지다(`후에·뒤에·후로`, `후임·뒤이어`는 표지 아님).
const KST_WORD_FOLLOW = String.raw`(?:(?![가-힣])|(?=(?:에는|에도|에|엔|로|으로|의|는|은|이|가|도|입니다|임|인|만|라|다|면|일)))`;
const KST_AFTER_FOLLOW = String.raw`(?:(?![가-힣])|(?=(?:에는|에도|에|엔|로|으로)))`;
// `올려드·보내드·보여드`는 앞부분만 보면 완료(`드렸습니다`)와 예정(`드리겠·드릴·드립니다`)을
// 가릴 수 없으므로 앞으로 뜻이 분명한 어미까지 전부 적는다. `볼·보자`도 낱말 전체로 맞추고,
// `-려던` 회상은 예정이 아니므로 뺀다.
const KST_FUTURE_VERBS = String.raw`(?:올리겠|올릴|올립니다|올려[ ]?드리겠|올려[ ]?드릴|올려[ ]?드립니다|올리려(?!던)|올릴게|보낼|보냅니다|보내[ ]?드리겠|보내[ ]?드릴|보내[ ]?드립니다|보여[ ]?드리겠|보여[ ]?드릴|보여[ ]?드립니다|봅니다|볼게|보려(?!던)|보내려(?!던)|보자(?:고|(?![가-힣]))|볼(?:게요|게|겁니다|거예요|거에요|(?![가-힣]))|확인할|확인합니다|시작합니다|시작할|시작해요|시작됩니다|시작될|시작하려(?!던)|시작한다|시작(?![가-힣]))`;
const KST_FUTURE_MARKER_RE = new RegExp(
  String.raw`(?<![가-힣])(?:까지|예정|목표|부터|전에|전까지|이후|마감|기한)${KST_WORD_FOLLOW}` +
    String.raw`|(?<![가-힣])(?:뒤|후)${KST_AFTER_FOLLOW}` +
    String.raw`|겠|에[ ]?(?:다시[ ]?)?${KST_FUTURE_VERBS}`,
  'g',
);
// 경·쯤 은 시각 바로 뒤(공백 0~1개)에 붙은 독립 낱말일 때만 표지다.
const KST_APPROX_RE = /[ ]?(?:경|쯤)(?:(?![가-힣])|(?=(?:에|엔|까지|부터|입니다)))/y;
// 날짜 없는 시각의 날짜를 정하는 날짜 낱말(어제·그제·그저께·오늘) 규칙: 시각과 같은 절에 있고,
// 낱말과 시각 사이에 절 경계(쉼표·마침표·닫는 괄호·줄바꿈), 접속 어미 `-고`(`논의했고 `처럼
// 고 바로 뒤 공백), `별개`(`어제와 별개로`)가 없을 때만 그 시각을 직접 꾸민 것으로 본다.
// 같은 범위 안에 여러 개가 있으면 시각에 가장 가까운 것을 쓴다. 절 길이 제한은 없다.
const KST_DAY_WORD_RE = /오늘|어제|그저께|그제/g;
const KST_DAY_SEP_RE = /(?<=[가-힣])고(?=[ \t])|별개|[,，.。)）\n\r]/g;
// 날짜(연-월-일, 월/일, M월 D일)는 반드시 숫자로 시작한다. 공백 뭉치에서 O(1)로
// 실패해야 5만 자 본문이 2차 폭발하지 않는다(UTC 관문 1c1bbb75 고침과 같은 이유).
const KST_DATE = String.raw`(?:(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})|(\d{1,2})\/(\d{1,2})|(\d{1,2})월[ \t]*(\d{1,2})일)`;
const KST_SUFFIX = String.raw`(?:[ \t]*\([ \t]*KST[ \t]*\)|[ \t]*KST(?![A-Za-z0-9]))`;
const KST_STAMP_RE = new RegExp(
  String.raw`(?<![\w.\/=@#%:])(?:${KST_DATE}[ \t]+)?(\d{1,2}):(\d{2})${KST_SUFFIX}`,
  'gi',
);

function kstDateParts(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function hasFutureKstStamp(content, now = new Date(), toleranceMin = 3) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const toleranceMs = Number(toleranceMin) * 60 * 1000;
  if (!Number.isFinite(nowMs) || !Number.isFinite(toleranceMs)) return false;
  // UTC 관문과 같게 펜스 블록·주소·제로폭·전각 콜론을 먼저 걷는다. 인라인 코드는 본다.
  const text = stripFencedCodeBlocks(content).replace(ZERO_WIDTH_RE, '').replace(/https?:\/\/[^\s<>()\[\]"',]+/gi, ' ').replace(/：/g, ':');
  KST_STAMP_RE.lastIndex = 0;
  let match;
  // 날짜 낱말·날짜 절분리 위치는 본문 전체에서 한 번만 구한다(시각마다 뒤를 훑으면 시각 수 × 본문 길이로 느려진다).
  const dayHits = [];
  KST_DAY_WORD_RE.lastIndex = 0;
  let dayMatch;
  while ((dayMatch = KST_DAY_WORD_RE.exec(text)) !== null) {
    dayHits.push({ index: dayMatch.index, end: dayMatch.index + dayMatch[0].length, word: dayMatch[0] });
  }
  const daySeps = [];
  KST_DAY_SEP_RE.lastIndex = 0;
  let daySepMatch;
  while ((daySepMatch = KST_DAY_SEP_RE.exec(text)) !== null) daySeps.push(daySepMatch.index);
  let dayPtr = 0;
  let daySepPtr = 0;
  // 현재 절 캐시: 절 끝과 절 안 마지막 표지 위치(시각마다 다시 훑지 않는다).
  let clauseEnd = -1;
  let lastMarker = -1;
  while ((match = KST_STAMP_RE.exec(text)) !== null) {
    const hour = Number(match[8]);
    const minute = Number(match[9]);
    if (hour > 23 || minute > 59) continue;
    const hasDate = match[1] !== undefined || match[4] !== undefined || match[6] !== undefined;
    let year;
    let month;
    let day;
    if (match[1] !== undefined) {
      year = Number(match[1]);
      month = Number(match[2]);
      day = Number(match[3]);
    } else if (match[4] !== undefined) {
      ({ y: year } = kstDateParts(nowMs));
      month = Number(match[4]);
      day = Number(match[5]);
    } else if (match[6] !== undefined) {
      ({ y: year } = kstDateParts(nowMs));
      month = Number(match[6]);
      day = Number(match[7]);
    } else {
      ({ y: year, m: month, day } = kstDateParts(nowMs));
    }
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) continue;
    let stamp = Date.UTC(year, month - 1, day, hour - 9, minute);
    if (!hasDate) {
      // 시각 앞 마지막 날짜 낱말을 쓰되, 낱말과 시각 사이에 날짜 절분리가 있으면 다른 내용으로 보고 무시한다.
      // 시각 목록이 앞쪽부터 나오므로 포인터는 뒤로 가지 않는다(시각 수와 무관하게 전체 한 번 훑기).
      while (dayPtr < dayHits.length && dayHits[dayPtr].index < match.index) dayPtr++;
      while (daySepPtr < daySeps.length && daySeps[daySepPtr] < match.index) daySepPtr++;
      const prev = dayPtr > 0 ? dayHits[dayPtr - 1] : null;
      const lastSep = daySepPtr > 0 ? daySeps[daySepPtr - 1] : -1;
      const word = prev && lastSep < prev.end ? prev.word : '';
      if (word === '어제') stamp -= DAY_MS;
      else if (word === '그제' || word === '그저께') stamp -= 2 * DAY_MS;
      else if (!word && stamp - nowMs > KST_YESTERDAY_MS) stamp -= DAY_MS;
    }
    if (stamp <= nowMs + toleranceMs) continue;
    const from = KST_STAMP_RE.lastIndex;
    KST_APPROX_RE.lastIndex = from;
    if (KST_APPROX_RE.test(text)) continue;
    if (from > clauseEnd) {
      KST_CLAUSE_END_RE.lastIndex = from;
      const end = KST_CLAUSE_END_RE.exec(text);
      clauseEnd = end ? end.index : text.length;
      lastMarker = -1;
      KST_FUTURE_MARKER_RE.lastIndex = from;
      let m;
      while ((m = KST_FUTURE_MARKER_RE.exec(text)) !== null && m.index < clauseEnd) lastMarker = m.index;
    }
    if (lastMarker < from) return true;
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
