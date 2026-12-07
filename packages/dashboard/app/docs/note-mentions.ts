import type { Locale } from "../i18n/types.ts"

export interface NoteMentionCandidate {
  id: string
  nameKo?: string
  nameEn?: string
  label?: string
  aliases?: string[]
}

export interface NoteMentionQuery {
  start: number
  end: number
  query: string
}

export interface NoteMentionSegment {
  type: "text" | "mention"
  text: string
  mentionId?: string
}

const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/

function readEnvRolesRaw(env?: Record<string, string | undefined>): string {
  if (env) return String(env.NAIA_MESSENGER_ROLES ?? "").trim()
  if (typeof process !== "undefined" && process.env) {
    return String(process.env.NAIA_MESSENGER_ROLES ?? "").trim()
  }
  return ""
}

function capitalizeId(id: string): string {
  return id ? id[0].toUpperCase() + id.slice(1) : id
}

export const DEFAULT_NOTE_MENTION_CANDIDATES: readonly NoteMentionCandidate[] = Object.freeze([
  Object.freeze({ id: "naia", nameKo: "나이아", nameEn: "Naia" }),
])

export function getDefaultNoteMentionCandidates(
  env?: Record<string, string | undefined>,
): NoteMentionCandidate[] {
  const raw = readEnvRolesRaw(env)
  if (!raw) return DEFAULT_NOTE_MENTION_CANDIDATES.map((c) => ({ ...c }))
  const out: NoteMentionCandidate[] = []
  for (const part of raw.split(",")) {
    const [rawId, ...rest] = part.split(":")
    const id = rawId.trim().toLowerCase()
    if (!ROLE_ID_RE.test(id) || out.some((c) => c.id === id)) continue
    const label = rest.join(":").trim().slice(0, 40)
    out.push({
      id,
      nameKo: label || id,
      nameEn: capitalizeId(id),
    })
  }
  return out.length > 0 ? out : DEFAULT_NOTE_MENTION_CANDIDATES.map((c) => ({ ...c }))
}

export function candidateDisplayName(candidate: NoteMentionCandidate, locale: Locale = "ko"): string {
  if (locale === "en") {
    return candidate.nameEn?.trim() || candidate.label?.trim() || candidate.id
  }
  return candidate.nameKo?.trim() || candidate.label?.trim() || candidate.id
}

export function candidateInsertToken(candidate: NoteMentionCandidate, locale: Locale = "ko"): string {
  const display = candidateDisplayName(candidate, locale)
  return /\s/.test(display) ? candidate.id : display
}

function candidateSearchTerms(candidate: NoteMentionCandidate): string[] {
  const terms: string[] = [candidate.id]
  if (candidate.nameKo) terms.push(candidate.nameKo)
  if (candidate.nameEn) terms.push(candidate.nameEn)
  if (candidate.label) terms.push(candidate.label)
  if (candidate.aliases) {
    for (const alias of candidate.aliases) {
      if (alias.trim()) terms.push(alias.trim())
    }
  }
  return terms
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function getNoteMentionQuery(text: string, caret: number): NoteMentionQuery | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, safeCaret)
  const match = before.match(/(?:^|[\s([{"'“‘])@([\p{L}\p{N}_-]{0,32})$/u)
  if (!match) return null
  const query = match[1] ?? ""
  const start = safeCaret - query.length - 1
  return { start, end: safeCaret, query }
}

export function filterNoteMentionCandidates(
  query: string,
  candidates: readonly NoteMentionCandidate[] = getDefaultNoteMentionCandidates(),
): NoteMentionCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...candidates]
  return candidates.filter((c) =>
    candidateSearchTerms(c).some((term) => term.toLowerCase().includes(q)),
  )
}

export function applyNoteMention(
  text: string,
  start: number,
  end: number,
  token: string,
): { text: string; caret: number } {
  const clean = token.trim().replace(/^@+/, "")
  const inserted = `@${clean} `
  const nextText = text.slice(0, start) + inserted + text.slice(end)
  return { text: nextText, caret: start + inserted.length }
}

function buildMentionRegex(candidates: readonly NoteMentionCandidate[]): {
  regex: RegExp | null
  termToId: Map<string, string>
} {
  const termToId = new Map<string, string>()
  for (const c of candidates) {
    for (const raw of candidateSearchTerms(c)) {
      const cleaned = raw.trim().replace(/^@+/, "")
      if (!cleaned) continue
      const key = cleaned.toLowerCase()
      if (!termToId.has(key)) termToId.set(key, c.id)
    }
  }
  const terms = [...termToId.keys()].sort((a, b) => b.length - a.length)
  if (terms.length === 0) return { regex: null, termToId }
  const alternation = terms.map(escapeRegExp).join("|")
  // 이메일(user@naia.io) 오탐 방지: '@' 앞은 문자열 시작 또는 비단어/비점 문자, 뒤는 단어/한글 연속이 아니어야 함
  const regex = new RegExp(`(^|[^\\p{L}\\p{N}._-])@(${alternation})(?![\\p{L}\\p{N}_-])`, "giu")
  return { regex, termToId }
}

export function extractNoteMentions(
  body: string,
  candidates: readonly NoteMentionCandidate[] = getDefaultNoteMentionCandidates(),
): string[] {
  if (!body) return []
  const { regex, termToId } = buildMentionRegex(candidates)
  if (!regex) return []
  const found: string[] = []
  const seen = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = regex.exec(body)) !== null) {
    const matchedTerm = (match[2] ?? "").toLowerCase()
    const id = termToId.get(matchedTerm)
    if (id && !seen.has(id)) {
      seen.add(id)
      found.push(id)
    }
  }
  return found
}

export function tokenizeNoteMentions(
  body: string,
  candidates: readonly NoteMentionCandidate[] = getDefaultNoteMentionCandidates(),
): NoteMentionSegment[] {
  if (!body) return [{ type: "text", text: "" }]
  const { regex, termToId } = buildMentionRegex(candidates)
  if (!regex) return [{ type: "text", text: body }]

  const segments: NoteMentionSegment[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(body)) !== null) {
    const prefix = match[1] ?? ""
    const token = match[2] ?? ""
    const mentionStart = match.index + prefix.length
    const mentionEnd = mentionStart + 1 + token.length

    if (mentionStart > cursor) {
      segments.push({ type: "text", text: body.slice(cursor, mentionStart) })
    }
    segments.push({
      type: "mention",
      text: body.slice(mentionStart, mentionEnd),
      mentionId: termToId.get(token.toLowerCase()),
    })
    cursor = mentionEnd
  }

  if (cursor < body.length) {
    segments.push({ type: "text", text: body.slice(cursor) })
  }
  return segments.length > 0 ? segments : [{ type: "text", text: body }]
}
