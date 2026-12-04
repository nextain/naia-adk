import type { Locale } from "../i18n/types.ts"
import type { StorageLike } from "./panel-size"

export const DOC_DRAFT_PREFIX = "ax-doc-draft:v1:"
export const DOC_DRAFT_DEBOUNCE_MS = 600

export interface DocDraft {
  content: string
  savedAt: string
  baseHash: string
}

export function docDraftKey(source: string, path: string): string {
  return `${DOC_DRAFT_PREFIX}${source}:${path}`
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage
  try {
    return typeof window !== "undefined" ? window.localStorage : null
  } catch {
    return null
  }
}

export function loadDocDraft(
  source: string,
  path: string,
  storage?: StorageLike | null,
): DocDraft | null {
  if (!source || !path) return null
  try {
    const store = resolveStorage(storage)
    if (!store) return null
    const raw = store.getItem(docDraftKey(source, path))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<DocDraft> | null
    if (!parsed || typeof parsed !== "object" || typeof parsed.content !== "string") {
      return null
    }
    return {
      content: parsed.content,
      savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
      baseHash: typeof parsed.baseHash === "string" ? parsed.baseHash : "",
    }
  } catch {
    return null
  }
}

export function saveDocDraft(
  source: string,
  path: string,
  draft: { content: string; baseHash: string; savedAt?: string },
  storage?: StorageLike | null,
): boolean {
  if (!source || !path) return false
  try {
    const store = resolveStorage(storage)
    if (!store) return false
    const payload: DocDraft = {
      content: draft.content,
      savedAt: draft.savedAt ?? new Date().toISOString(),
      baseHash: draft.baseHash,
    }
    store.setItem(docDraftKey(source, path), JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

export function clearDocDraft(
  source: string,
  path: string,
  storage?: StorageLike | null,
): void {
  if (!source || !path) return
  try {
    const store = resolveStorage(storage)
    if (!store || typeof store.removeItem !== "function") return
    store.removeItem(docDraftKey(source, path))
  } catch {
    // Ignore SecurityError / storage access errors
  }
}

export function hasRecoverableDraft(
  draft: DocDraft | null,
  currentContent: string | null | undefined,
): draft is DocDraft {
  if (!draft || currentContent === null || currentContent === undefined) return false
  return draft.content !== currentContent
}

export function formatDraftSavedAt(savedAt: string, locale: Locale = "ko"): string {
  if (!savedAt) return ""
  const date = new Date(savedAt)
  if (Number.isNaN(date.getTime())) return savedAt
  try {
    return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "ko-KR", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date)
  } catch {
    return savedAt
  }
}

export interface DocDraftMessages {
  bannerText: (formattedTime: string) => string
  restore: string
  discard: string
}

export function getDocDraftMessages(locale: Locale = "ko"): DocDraftMessages {
  if (locale === "en") {
    return {
      bannerText: (formattedTime) =>
        formattedTime
          ? `Unsaved draft available (${formattedTime})`
          : "Unsaved draft available",
      restore: "Restore",
      discard: "Discard",
    }
  }
  return {
    bannerText: (formattedTime) =>
      formattedTime
        ? `저장되지 않은 임시본이 있습니다 (${formattedTime})`
        : "저장되지 않은 임시본이 있습니다",
    restore: "복구",
    discard: "버리기",
  }
}
