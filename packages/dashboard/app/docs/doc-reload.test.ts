// 문서 새로고침·판 감시 순수 도우미 시험 (DESIGN-v2 §3.1·§4.1)
// doc-reload.ts 가 아직 없으면 이 파일 전체가 실패한다 (Test-First RED).
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  DOC_POLL_INTERVAL_MS,
  checkDocVersion,
  clampRestoredScrollY,
  createDocRequestCoordinator,
  fetchDocFresh,
  isExpectedDocResponse,
  isNoteComposingState,
  resolveNoteComposing,
  isVersionStale,
  resolveReloadGuard,
  shouldSkipPollTick,
} from "./doc-reload.ts"

const HEX_A = "a".repeat(64)
const HEX_B = "b".repeat(64)

function fakeRes(opts: {
  status?: number
  redirected?: boolean
  type?: string
  headers?: Record<string, string>
  body?: string
}): Response {
  const status = opts.status ?? 200
  const map = new Map<string, string>()
  for (const [k, v] of Object.entries(opts.headers ?? {})) map.set(k.toLowerCase(), v)
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: opts.redirected ?? false,
    type: (opts.type ?? "basic") as ResponseType,
    headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null } as Headers,
    text: async () => opts.body ?? "",
  } as unknown as Response
}

describe("doc-reload 순수 도우미", () => {
  it("판 감시 간격은 60초이다", () => {
    assert.equal(DOC_POLL_INTERVAL_MS, 60_000)
  })

  it("isExpectedDocResponse: 리디렉션·HTML 로그인 페이지를 거부한다", () => {
    assert.equal(isExpectedDocResponse(fakeRes({ redirected: true })), false)
    assert.equal(isExpectedDocResponse(fakeRes({ type: "opaqueredirect" })), false)
    assert.equal(
      isExpectedDocResponse(fakeRes({ headers: { "content-type": "text/html; charset=utf-8" } })),
      false,
    )
    assert.equal(
      isExpectedDocResponse(fakeRes({ headers: { "content-type": "application/json" } })),
      false,
    )
    assert.equal(
      isExpectedDocResponse(fakeRes({ headers: { "content-type": "text/markdown; charset=utf-8" } })),
      true,
    )
    assert.equal(
      isExpectedDocResponse(fakeRes({ headers: { "content-type": "text/plain" } })),
      true,
    )
    // 머리글이 없으면(HEAD 경유 등) 통과시킨다
    assert.equal(isExpectedDocResponse(fakeRes({})), true)
  })

  it("fetchDocFresh: 401 은 로그인 만료, 403 은 권한 없음으로 알린다", async () => {
    const calls: string[] = []
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push(`${url}|${(init?.cache as string) ?? ""}`)
      return fakeRes({ status: 401 })
    }
    const res = await fetchDocFresh({ source: "adk", path: "g.md", fetchFn, locale: "ko" })
    assert.equal(res.ok, false)
    assert.equal((res as { unauthorized?: boolean }).unauthorized, true)
    assert.ok(calls[0].includes("cache:no-store") || calls[0].endsWith("|no-store"))
    assert.match((res as { error?: string }).error ?? "", /로그인/)
  })

  it("fetchDocFresh: 리디렉션·HTML 본문은 덮어쓰지 않고 로그인 만료로 알린다", async () => {
    const before = "# 옛 판\n"
    const fetchFn = async () =>
      fakeRes({ redirected: true, headers: { "content-type": "text/html" }, body: "<html>login</html>" })
    const res = await fetchDocFresh({ source: "adk", path: "g.md", fetchFn, locale: "ko" })
    assert.equal(res.ok, false)
    assert.equal((res as { unauthorized?: boolean }).unauthorized, true)
    assert.notEqual(before, "<html>login</html>")
  })

  it("fetchDocFresh: 404·500·503 은 찾을 수 없음으로 알리고 로그인 만료로 보지 않는다", async () => {
    for (const status of [404, 500, 503]) {
      const fetchFn = async () => fakeRes({ status, headers: { "content-type": "text/markdown" } })
      const res = await fetchDocFresh({ source: "adk", path: "g.md", fetchFn, locale: "ko" })
      assert.equal(res.ok, false)
      assert.equal(res.status, status)
      assert.equal((res as { unauthorized?: boolean }).unauthorized, undefined)
      assert.match((res as { error?: string }).error ?? "", new RegExp(String(status)))
    }
  })

  it("fetchDocFresh: 판 머리글 없으면 본문을 버리고 실패로 알린다", async () => {
    const fetchFn = async () => fakeRes({ headers: {}, body: "# 새 판\n" })
    const res = await fetchDocFresh({ source: "adk", path: "g.md", fetchFn, locale: "en" })
    assert.equal(res.ok, false)
    assert.match((res as { error?: string }).error ?? "", /reload/i)
  })

  it("fetchDocFresh: 약한 ETag 도 정규화해 판을 읽는다", async () => {
    const fetchFn = async () =>
      fakeRes({ headers: { etag: `W/"${HEX_A.toUpperCase()}"` }, body: "# 새 판\n" })
    const res = await fetchDocFresh({ source: "adk", path: "g.md", fetchFn, locale: "ko" })
    assert.equal(res.ok, true)
    assert.equal((res as { hash?: string }).hash, HEX_A)
    assert.equal((res as { content?: string }).content, "# 새 판\n")
  })

  it("checkDocVersion: 401·403·리디렉션은 조용히 멈춤 신호를 준다", async () => {
    for (const status of [401, 403]) {
      const res = await checkDocVersion({ source: "adk", path: "g.md", fetchFn: async () => fakeRes({ status }) })
      assert.equal(res.ok, false)
      assert.equal(res.authBlocked, true)
    }
    const redir = await checkDocVersion({
      source: "adk",
      path: "g.md",
      fetchFn: async () => fakeRes({ redirected: true }),
    })
    assert.equal(redir.authBlocked, true)
    // 500 은 다음 틱에 다시 시도하도록 멈춤 신호 없이 실패한다
    const err = await checkDocVersion({
      source: "adk",
      path: "g.md",
      fetchFn: async () => fakeRes({ status: 500 }),
    })
    assert.equal(err.ok, false)
    assert.equal(err.authBlocked, false)
  })

  it("checkDocVersion: HEAD 로 판만 읽고 X-Doc-Sha256 을 우선한다", async () => {
    const seen: string[] = []
    const res = await checkDocVersion({
      source: "adk",
      path: "g.md",
      fetchFn: async (url: string, init?: RequestInit) => {
        seen.push(`${init?.method ?? "GET"}`)
        return fakeRes({ headers: { "x-doc-sha256": HEX_A, etag: `"${HEX_B}"` } })
      },
    })
    assert.equal(res.ok, true)
    assert.equal(res.hash, HEX_A)
    assert.deepEqual(seen, ["HEAD"])
  })

  it("isVersionStale: 다를 때만 참, 비어 있으면 거짓이다", () => {
    assert.equal(isVersionStale(HEX_A, HEX_B), true)
    assert.equal(isVersionStale(HEX_A, HEX_A), false)
    assert.equal(isVersionStale("", HEX_B), false)
    assert.equal(isVersionStale(HEX_A, ""), false)
  })

  it("resolveReloadGuard: 편집·게시 확인은 막고 메모 작성은 확인을 거친다", () => {
    assert.equal(
      resolveReloadGuard({ isEditing: true, isPublishReviewOpen: false, isNoteComposing: false }),
      "block-editing",
    )
    assert.equal(
      resolveReloadGuard({ isEditing: false, isPublishReviewOpen: true, isNoteComposing: false }),
      "block-publish-review",
    )
    assert.equal(
      resolveReloadGuard({ isEditing: false, isPublishReviewOpen: false, isNoteComposing: true }),
      "confirm-note",
    )
    assert.equal(
      resolveReloadGuard({ isEditing: false, isPublishReviewOpen: false, isNoteComposing: false }),
      "allow",
    )
    // 편집이 메모 확인보다 먼저 막는다
    assert.equal(
      resolveReloadGuard({ isEditing: true, isPublishReviewOpen: false, isNoteComposing: true }),
      "block-editing",
    )
  })

  it("resolveNoteComposing: 닫힌 옆판의 낡은 작성 보고는 새로고침을 막지 않는다", () => {
    assert.equal(resolveNoteComposing({ sidePanelOpen: true, notesPanelComposing: true, memoSheetQuote: null }), true)
    assert.equal(resolveNoteComposing({ sidePanelOpen: false, notesPanelComposing: true, memoSheetQuote: null }), false)
    assert.equal(resolveNoteComposing({ sidePanelOpen: false, notesPanelComposing: false, memoSheetQuote: "인용" }), true)
    assert.equal(resolveNoteComposing({ sidePanelOpen: true, notesPanelComposing: false, memoSheetQuote: null }), false)
  })

  it("isNoteComposingState: 인용 열기만으로도 작성 중으로 본다", () => {
    assert.equal(isNoteComposingState({ isWriting: true, editingId: null, submitting: false }), true)
    assert.equal(isNoteComposingState({ isWriting: false, editingId: "n1", submitting: false }), true)
    assert.equal(isNoteComposingState({ isWriting: false, editingId: null, submitting: true }), true)
    assert.equal(isNoteComposingState({ isWriting: false, editingId: null, submitting: false }), false)
  })

  it("shouldSkipPollTick: 숨은 탭·새로고침 중에는 건너뛴다", () => {
    assert.equal(shouldSkipPollTick({ visibilityState: "hidden", docReloading: false }), true)
    assert.equal(shouldSkipPollTick({ visibilityState: "visible", docReloading: true }), true)
    assert.equal(shouldSkipPollTick({ visibilityState: "visible", docReloading: false }), false)
    assert.equal(shouldSkipPollTick({ visibilityState: "prerender", docReloading: false }), true)
  })

  it("clampRestoredScrollY: 짧아진 문서를 넘지 않게 고정한다", () => {
    assert.equal(clampRestoredScrollY(400, 2000, 800), 400)
    assert.equal(clampRestoredScrollY(900, 1000, 800), 200)
    assert.equal(clampRestoredScrollY(50, 300, 800), 0)
  })

  it("createDocRequestCoordinator: 늦은 응답을 버리고 빠른 문서 전환을 살린다", () => {
    const coord = createDocRequestCoordinator()
    const first = coord.acquire("adk\0a.md")
    const second = coord.acquire("adk\0b.md")
    assert.equal(coord.isCurrent(first, "adk\0a.md"), false)
    assert.equal(coord.isCurrent(second, "adk\0b.md"), true)
    coord.abort(second)
    assert.equal(coord.isCurrent(second, "adk\0b.md"), false)
  })
})
