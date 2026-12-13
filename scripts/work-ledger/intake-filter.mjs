const APPROVAL_CODE_RE =
  /^(?:(?:PLAN|STEP|APPROVE|ACK|CONFIRM|GATE)-[A-Z0-9._-]+(?:\s+|$))+$/i;

const EXPLICIT_TASK_TAG_RE = /(?:#task\b|\[(?:task|작업)\]|\/task\b)/i;

const EN_ACK_CHATTER_RE =
  /^(?:ok|okay|k|thx|thanks|thank you|ty|lgtm|ack|got it|roger|ping|pong|nice|cool|good|yes|no|yep|nope|\+1|hi|hello|hey|good morning|status\?|alive\?)[.!~]*$/i;

const KO_ACK_CHATTER_RE =
  /^(?:ㅇㅋ|네|넵|넹|예|감사|감사합니다|고맙습니다|알겠습니다|알겠어요|확인|확인했습니다|고생|고생하셨습니다|수고|수고하셨습니다|좋아요|좋습니다|굿|ㅇㅇ|ㅋㅋ+|ㅎㅎ+|ㅎㅇ|안녕|안녕하세요|살아있어\?|상태\?)[.!~]*$/u;

const KO_IMPERATIVE_ENDING_RE =
  /(?:해|줘|봐|자|라|세요|십시오|하시오|할\s*것|부탁|요청|필수|바람|올려|내려|열어|닫아|꺼|켜|고쳐|바꿔|찾아|처리|진행)\s*[.!~]*$/u;

const KO_TASK_LEXICON_RE =
  /배포|롤백|재시작|리부트|수정|구현|작성|검토|리뷰|설계|조사|확인|실행|테스트|빌드|커밋|푸시|추가|삭제|제거|정리|분석|요약|보고|보내|예약|닫|머지|검증|패치|업그레이드|작업|만들|고치|적용|준비|체크|중단|복구|백업/u;

const EN_TASK_VERB_RE =
  /\b(?:fix|implement|build|create|update|deploy|rollback|restart|revert|review|audit|design|investigate|check|run|test|add|remove|delete|refactor|migrate|write|draft|prepare|analyze|summarize|send|schedule|close|drop|merge|verify|debug|patch|upgrade|commit|push|ship|sync|clean|prune|stop|start|open|release|backup|restore|enable|disable|configure|install|publish)\b/i;

const TECH_WORK_REF_RE = /(?:https?:\/\/|\/[^\s]+|#\d+|\bPR\b|`[^`]+`)/i;

const MAX_CUSTOM_PATTERN_LEN = 256;

export function stripDiscordMentions(text) {
  return String(text ?? "")
    .replace(/<@!?\w[\w-]*>/g, "")
    .replace(/<@&\w[\w-]*>/g, "")
    .replace(/<#\w[\w-]*>/g, "")
    .replace(/(?<![\p{L}\p{N}_@])@(?:everyone|here)\b/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasPayloadAttachmentOrEmbed(message, stripped) {
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  const embeds = Array.isArray(message?.embeds) ? message.embeds : [];
  if (!attachments.length && !embeds.length) return false;
  if (stripped.length > 0) return true;
  if (attachments.some((a) => typeof a === "string" ? a.trim().length > 0 : Boolean(a?.filename || a?.name || a?.url))) {
    return true;
  }
  if (embeds.some((e) => Boolean(e?.title || e?.description || e?.url))) {
    return true;
  }
  return false;
}

function matchesCustomPatterns(patterns, text) {
  if (!Array.isArray(patterns) || !patterns.length) return false;
  for (const raw of patterns) {
    if (typeof raw !== "string" || !raw || raw.length > MAX_CUSTOM_PATTERN_LEN) continue;
    try {
      const re = new RegExp(raw, "iu");
      if (re.test(text)) return true;
    } catch {
      // Ignore invalid user regexes (fail-open).
    }
  }
  return false;
}

function hasActionableSignal(stripped, { ownMention, inDirectChannel }) {
  if (KO_IMPERATIVE_ENDING_RE.test(stripped)) return true;
  if (KO_TASK_LEXICON_RE.test(stripped)) return true;
  if (EN_TASK_VERB_RE.test(stripped)) return true;
  if (TECH_WORK_REF_RE.test(stripped)) return true;
  if (/[?？]/.test(stripped) && (ownMention || inDirectChannel)) return true;
  return false;
}

/**
 * Deterministic intake noise classifier.
 * Never drops legitimate short human imperatives; rejects only deterministic
 * non-work tokens, untagged broadcasts, and zero-signal chatter.
 */
export function classifyIntakeMessage(
  message,
  {
    mentions,
    ownMention = false,
    ownReply = false,
    inDirectChannel = false,
    followsRecordedTask = false,
    filterConfig = {},
  } = {},
) {
  const rawBody = String(message?.body ?? message?.content ?? "");
  const stripped = stripDiscordMentions(rawBody);
  const cfg = filterConfig && typeof filterConfig === "object" ? filterConfig : {};

  if (cfg.enabled === false) {
    return { accept: true, reason: "filter_disabled", stripped };
  }

  // 1. Approval / Gate codes -> REJECT
  const codeCandidate = stripped
    .replace(/^[\s,.:;!?()[\]"'~]+|[\s,.:;!?()[\]"'~]+$/g, "")
    .trim();
  if (codeCandidate && APPROVAL_CODE_RE.test(codeCandidate)) {
    return { accept: false, reason: "approval_code", stripped };
  }

  // 2. Explicit task tag / payload -> ACCEPT
  if (EXPLICIT_TASK_TAG_RE.test(rawBody)) {
    return { accept: true, reason: "explicit_task_tag", stripped };
  }
  if (Array.isArray(cfg.allow_tags)) {
    const lowerRaw = rawBody.toLowerCase();
    for (const tag of cfg.allow_tags) {
      if (typeof tag === "string" && tag.trim() && lowerRaw.includes(tag.trim().toLowerCase())) {
        return { accept: true, reason: "explicit_task_tag", stripped };
      }
    }
  }
  if (hasPayloadAttachmentOrEmbed(message, stripped)) {
    return { accept: true, reason: "explicit_task_tag", stripped };
  }

  // 3. Untagged broadcast -> REJECT
  const everyoneOrHere =
    mentions?.everyoneOrHere === true ||
    message?.mention_everyone === true ||
    /(?<![\p{L}\p{N}_@])@(?:everyone|here)\b/u.test(rawBody);
  if (
    everyoneOrHere &&
    !ownMention &&
    !ownReply &&
    !inDirectChannel &&
    !followsRecordedTask
  ) {
    return { accept: false, reason: "broadcast_only", stripped };
  }

  // 4. Pure acknowledgments / greetings / status pings / emoji-only -> REJECT
  if (!stripped || !/[\p{L}\p{N}]/u.test(stripped)) {
    return { accept: false, reason: "ack_chatter", stripped };
  }
  if (EN_ACK_CHATTER_RE.test(stripped) || KO_ACK_CHATTER_RE.test(stripped)) {
    return { accept: false, reason: "ack_chatter", stripped };
  }

  // 5. Strict-mode zero-signal short chatter -> REJECT
  const mode = cfg.mode === "strict" ? "strict" : "baseline";
  const minChars =
    Number.isInteger(cfg.min_chars) && cfg.min_chars > 0 ? cfg.min_chars : 16;
  if (mode === "strict" && !followsRecordedTask && stripped.length < minChars) {
    if (!hasActionableSignal(stripped, { ownMention, inDirectChannel })) {
      return { accept: false, reason: "short_chatter", stripped };
    }
  }

  // 6. Custom allow_patterns / deny_patterns
  if (matchesCustomPatterns(cfg.allow_patterns, stripped) || matchesCustomPatterns(cfg.allow_patterns, rawBody)) {
    return { accept: true, reason: "custom_allow_pattern", stripped };
  }
  if (matchesCustomPatterns(cfg.deny_patterns, stripped) || matchesCustomPatterns(cfg.deny_patterns, rawBody)) {
    return { accept: false, reason: "custom_deny_pattern", stripped };
  }

  // 7. Default -> ACCEPT
  return { accept: true, reason: "actionable_directive", stripped };
}
