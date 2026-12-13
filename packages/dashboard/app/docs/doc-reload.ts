// 문서 수동 새로고침·60초 판 감시 순수 도우미 (doc-reload 규격).
// 이 모듈은 DOM 을 건드리지 않는다. page.tsx·DocsView.tsx 가 가져다 쓴다.

import { docHashFromResponse } from "./doc-hash"
import { formatMessage, getDict } from "../i18n/index.ts"
import type { Locale } from "../i18n/types.ts"

// 60초 판 감시 간격
export const DOC_POLL_INTERVAL_MS = 60_000

export type ReloadGuard = "allow" | "confirm-note" | "block-editing" | "block-publish-review"

interface MinimalResponse {
  ok: boolean
  status: number
  redirected: boolean
  type: string
  headers: { get: (name: string) => string | null } | null
  text: () => Promise<string>
}

function asMinimal(res: Response): MinimalResponse {
  return res as unknown as MinimalResponse
}

// 로그인·게이트 HTML 로 넘어온 응답인지 가린다.
export function isExpectedDocResponse(res: Response): boolean {
  const r = asMinimal(res)
  if (r.redirected === true) return false
  if (r.type === "opaqueredirect") return false
  let contentType: string | null = null
  try {
    contentType = r.headers?.get("content-type") ?? r.headers?.get("Content-Type") ?? null
  } catch {
    return false
  }
  if (contentType === null) return true
  const lower = contentType.toLowerCase()
  if (lower.includes("text/html")) return false
  if (lower.includes("text/markdown") || lower.includes("text/plain")) return true
  return false
}

function docUrl(source: string, docPath: string): string {
  return `/api/portal/doc?source=${encodeURIComponent(source)}&path=${encodeURIComponent(docPath)}`
}

export interface FetchDocFreshOk {
  ok: true
  status: 200
  content: string
  hash: string
}

export interface FetchDocFreshFail {
  ok: false
  status: number
  error: string
  unauthorized?: boolean
  forbidden?: boolean
}

export async function fetchDocFresh(params: {
  source: string
  path: string
  signal?: AbortSignal
  fetchFn?: typeof fetch
  locale?: Locale
}): Promise<FetchDocFreshOk | FetchDocFreshFail> {
  const { source, path } = params
  const fetcher = params.fetchFn ?? fetch
  const locale: Locale = params.locale ?? "ko"
  const dict = getDict(locale)
  let res: Response
  try {
    res = await fetcher(docUrl(source, path), {
      cache: "no-store",
      credentials: "same-origin",
      signal: params.signal,
    })
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, status: 0, error: "" }
    }
    throw err
  }
  if (res.status === 401) {
    return { ok: false, status: 401, unauthorized: true, error: dict["docs.reloadAuthRequired"] }
  }
  if (res.status === 403) {
    return { ok: false, status: 403, forbidden: true, error: dict["docs.forbidden"] }
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: formatMessage(dict["docs.docNotFound"], { status: res.status }),
    }
  }
  if (!isExpectedDocResponse(res)) {
    return {
      ok: false,
      status: res.status,
      unauthorized: true,
      error: dict["docs.reloadAuthRequired"],
    }
  }
  const hash = docHashFromResponse(res)
  if (!hash) {
    return { ok: false, status: res.status, error: dict["docs.reloadFailed"] }
  }
  const content = await res.text()
  return { ok: true, status: 200, content, hash }
}

export interface CheckDocVersionResult {
  ok: boolean
  status: number
  authBlocked: boolean
  hash: string
}

export async function checkDocVersion(params: {
  source: string
  path: string
  signal?: AbortSignal
  fetchFn?: typeof fetch
}): Promise<CheckDocVersionResult> {
  const { source, path } = params
  const fetcher = params.fetchFn ?? fetch
  let res: Response
  try {
    res = await fetcher(docUrl(source, path), {
      method: "HEAD",
      cache: "no-store",
      credentials: "same-origin",
      signal: params.signal,
    })
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ok: false, status: 0, authBlocked: false, hash: "" }
    }
    throw err
  }
  if (res.status === 401 || res.status === 403 || (res as unknown as MinimalResponse).redirected) {
    return { ok: false, status: res.status, authBlocked: true, hash: "" }
  }
  if (!(res as unknown as MinimalResponse).ok || !isExpectedDocResponse(res)) {
    return { ok: false, status: res.status, authBlocked: false, hash: "" }
  }
  return { ok: true, status: res.status, authBlocked: false, hash: docHashFromResponse(res) }
}

// 두 판 지문이 모두 있을 때만 다름을 알린다.
export function isVersionStale(currentHash: string, remoteHash: string): boolean {
  return Boolean(currentHash && remoteHash && currentHash !== remoteHash)
}

// 새로고침 덮어쓰기 판정: 편집·게시 확인은 막고, 메모 작성은 확인을 거친다.
export function resolveReloadGuard(params: {
  isEditing: boolean
  isPublishReviewOpen: boolean
  isNoteComposing: boolean
}): ReloadGuard {
  if (params.isEditing) return "block-editing"
  if (params.isPublishReviewOpen) return "block-publish-review"
  if (params.isNoteComposing) return "confirm-note"
  return "allow"
}

// 메모 작성 중 합성: 옆판이 닫히면 NotesPanel 보고는 낡은 값일 수 있어 무시한다.
// 모바일 메모창 인용이 열려 있으면 언제나 작성 중이다.
export function resolveNoteComposing(params: {
  sidePanelOpen: boolean
  notesPanelComposing: boolean
  memoSheetQuote: string | null
}): boolean {
  return (params.sidePanelOpen && params.notesPanelComposing) || params.memoSheetQuote !== null
}

// 메모 작성 중 판정: 인용만 열어도(빈 초안) 작성 중이다.
export function isNoteComposingState(params: {
  isWriting: boolean
  editingId: string | null
  submitting: boolean
}): boolean {
  return params.isWriting || params.editingId !== null || params.submitting
}

// 판 감시 틱 건너뛰기: 숨은 탭·새로고침 중에는 요청하지 않는다.
export function shouldSkipPollTick(params: {
  visibilityState: string
  docReloading: boolean
}): boolean {
  if (params.docReloading) return true
  return params.visibilityState !== "visible"
}

// 짧아진 문서에 스크롤을 고정한다.
export function clampRestoredScrollY(savedScrollY: number, docHeight: number, innerHeight: number): number {
  const maxY = Math.max(0, docHeight - innerHeight)
  return Math.min(Math.max(0, savedScrollY), maxY)
}

export interface RequestToken {
  seq: number
  addressKey: string
  aborted: boolean
  controller: AbortController
}

// 빠른 문서 전환에 늦은 응답이 덮어쓰지 않게 하는 작은 조정자.
export function createDocRequestCoordinator() {
  let seq = 0
  const live = new Map<number, RequestToken>()
  return {
    acquire(addressKey: string): RequestToken {
      seq += 1
      for (const [, entry] of live) entry.controller.abort()
      live.clear()
      const token: RequestToken = { seq, addressKey, aborted: false, controller: new AbortController() }
      live.set(seq, token)
      return token
    },
    abort(token: RequestToken): void {
      const entry = live.get(token.seq)
      if (entry) {
        entry.controller.abort()
        live.delete(token.seq)
      }
      token.aborted = true
    },
    release(token: RequestToken): void {
      live.delete(token.seq)
    },
    isCurrent(token: RequestToken, activeAddressKey: string): boolean {
      if (token.aborted) return false
      const entry = live.get(token.seq)
      if (!entry) return false
      if (entry.controller.signal.aborted) return false
      return token.addressKey === activeAddressKey
    },
  }
}
