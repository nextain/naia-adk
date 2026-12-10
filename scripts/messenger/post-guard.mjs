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
