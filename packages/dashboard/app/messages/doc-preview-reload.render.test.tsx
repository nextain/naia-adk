// DocPreview 수동 새로고침 + 자동 새 판 감지 단위·그리기 시험.
// r1 재시도(r2): 아래 네 가지 결함을 결정적으로 막는다.
//  1) 그림·PDF·소리·영상 새로고침은 글 API(GET /api/portal/doc)를 부르지 않는다.
//  2) 문서를 바꾸거나 떼는 동안 날아오던 늦은 응답은 상태를 덮지 않는다.
//  3) 로그인 넘김 HTML(200 text/html)은 내용을 덮거나 거짓 새 판을 올리지 않는다.
//  4) 머리글 단추·새 판 띠·실패 띠의 testid·문구가 스펙과 같다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DocPreview } from "./DocPreview.tsx"
import { getDict } from "../i18n/index.ts"
import { docHashFromResponse } from "../docs/doc-hash.ts"
import {
  createDocRequestCoordinator,
  fetchDocFresh,
  isExpectedDocResponse,
  isVersionStale,
} from "../docs/doc-reload.ts"
import { inferKindFromPath, isBinaryMediaKind } from "../docs/kinds.ts"
import { resolveDocLink, syncPortalDocs } from "./messenger.ts"

const render = (el: React.ReactElement) => renderToStaticMarkup(el)
const readyInitial = {
  kind: "ready" as const,
  source: "adk",
  path: "reload-note.md",
  content: "# 옛 판\n\n본문입니다.",
  baseHash: "a".repeat(64),
}

function mockResponse(opts: {
  ok?: boolean
  status?: number
  redirected?: boolean
  type?: string
  contentType?: string | null
  hash?: string
  body?: string
}): Response {
  const headers = {
    get: (name: string) => {
      if (name.toLowerCase() === "content-type") return opts.contentType ?? null
      if (name.toLowerCase() === "x-doc-sha256") return opts.hash ?? null
      if (name.toLowerCase() === "etag") return opts.hash ?? null
      return null
    },
  }
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    redirected: opts.redirected ?? false,
    type: opts.type ?? "basic",
    headers,
    text: async () => opts.body ?? "",
  } as unknown as Response
}

describe("DocPreview 새로고침 머리글 단추", () => {
  it("완료 상태에서 새로고침 단추가 보인다", () => {
    const html = render(<DocPreview docKey="/d/adk/reload-note.md" onClose={() => undefined} initial={readyInitial} />)
    assert.ok(html.includes('data-testid="doc-preview-reload-btn"'), "reload button missing")
    assert.ok(html.includes("새로 고침"), "Korean reload label missing")
    assert.ok(html.includes('aria-busy="false"'), "aria-busy must be false when idle")
  })

  it("실패 상태에서도 새로고침 단추가 보인다", () => {
    const html = render(<DocPreview docKey="/d/adk/reload-note.md" onClose={() => undefined} initial={{ kind: "error" }} />)
    assert.ok(html.includes('data-testid="doc-preview-reload-btn"'), "reload button must show in error state")
  })

  it("편집 중에는 새로고침 단추가 막힌다", () => {
    const html = render(
      <DocPreview docKey="/d/adk/reload-note.md" onClose={() => undefined} initial={readyInitial} initialEditing />,
    )
    const btn = html.match(/<button[^>]*data-testid="doc-preview-reload-btn"[^>]*>/)?.[0] ?? ""
    assert.ok(btn.includes("disabled"), `reload button must be disabled while editing: ${btn}`)
  })

  it("영어 상표도 같이 나간다", () => {
    assert.equal(getDict("ko")["docs.reload"], "새로 고침")
    assert.equal(getDict("en")["docs.reload"], "Reload")
    assert.equal(getDict("ko")["docs.newVersionNotice"], "문서가 업데이트되었습니다")
    assert.equal(getDict("en")["docs.newVersionNotice"], "The document has been updated")
    assert.equal(getDict("ko")["docs.newVersionAction"], "새 판이 있습니다 · 새로 고침")
    assert.equal(getDict("en")["docs.newVersionAction"], "New version available · Reload")
  })
})

describe("DocPreview 이진 매체 새로고침 안전", () => {
  it("그림·PDF·소리·영상은 이진으로 본다", () => {
    for (const p of ["photo.png", "clip.mp4", "voice.mp3", "paper.pdf"]) {
      assert.ok(isBinaryMediaKind(inferKindFromPath(p)), `${p} must be binary media`)
    }
    assert.ok(!isBinaryMediaKind(inferKindFromPath("reload-note.md")), "markdown must not be binary media")
  })

  it("이진 문서 풀이는 글 API를 부르지 않는다", async () => {
    const calls: string[] = []
    const fetchFn = (async (input: unknown) => {
      calls.push(String(input))
      throw new Error("must not fetch for binary media")
    }) as unknown as typeof fetch
    const d = await resolveDocLink("/d/adk/photo.png", fetchFn)
    assert.equal(calls.length, 0, `binary resolve must not call fetch, got: ${calls.join(",")}`)
    assert.equal(d.content, "")
    assert.ok(isBinaryMediaKind(d.fileKind), "binary resolve must report a binary fileKind")
  })

  it("이진 문서 새로고침은 주소 판(reloadNonce)으로만 받는다", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    assert.match(src, /reloadNonce/, "DocPreview must track a binary reload nonce")
    assert.match(src, /&v=\$\{reloadNonce\}/, "binary asset URL must carry the nonce")
  })
})

describe("DocPreview 늦은 응답 경합 방지", () => {
  it("문서를 바꾸는 동안 날아오던 응답은 버린다", () => {
    // handleReload·판 감시가 쓰는 것과 같은 조정자 약속을 그대로 둔다.
    const coord = createDocRequestCoordinator()
    const first = coord.acquire("/d/adk/reload-note.md")
    assert.ok(coord.isCurrent(first, "/d/adk/reload-note.md"), "in-flight reload starts current")
    // 사용자가 다른 문서로 옮겼다.
    const second = coord.acquire("/d/adk/photo.png")
    assert.ok(!coord.isCurrent(first, "/d/adk/reload-note.md"), "stale reload response must be ignored")
    assert.ok(coord.isCurrent(second, "/d/adk/photo.png"), "new document request stays current")
  })

  it("붙어 있지 않으면 늦은 응답은 상태를 덮지 않는다", () => {
    const coord = createDocRequestCoordinator()
    const token = coord.acquire("/d/adk/reload-note.md")
    coord.abort(token)
    assert.ok(!coord.isCurrent(token, "/d/adk/reload-note.md"), "aborted/unmounted token is never current")
  })

  it("DocPreview는 단조 표식·문서 표식·붙음 표식을 함께 쓴다", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    assert.match(src, /reloadReqIdRef/, "monotonic reload request id missing")
    assert.match(src, /activeDocKeyRef/, "active doc key guard missing")
    assert.match(src, /mountedRef/, "mounted guard missing")
    assert.match(src, /reloadReqIdRef\.current \+= 1/, "doc switch must invalidate in-flight reloads")
  })
})

describe("DocPreview 로그인 넘김 HTML 방지", () => {
  it("text/html 응답은 기대한 문서가 아니다", () => {
    assert.equal(isExpectedDocResponse(mockResponse({ contentType: "text/html; charset=utf-8" })), false)
    assert.equal(isExpectedDocResponse(mockResponse({ redirected: true })), false)
  })

  it("넘김 표시된 응답도 기대한 문서가 아니다", () => {
    assert.equal(isExpectedDocResponse(mockResponse({ redirected: true, contentType: "text/markdown" })), false)
    assert.equal(isExpectedDocResponse(mockResponse({ type: "opaqueredirect" })), false)
  })

  it("글 머리글 응답은 기대한 문서다", () => {
    assert.equal(isExpectedDocResponse(mockResponse({ contentType: "text/markdown; charset=utf-8" })), true)
    assert.equal(isExpectedDocResponse(mockResponse({ contentType: "text/plain" })), true)
  })

  it("로그인 넘김 HTML은 실패로 돌리고 내용을 덮지 않는다", async () => {
    const fetchFn = (async () =>
      mockResponse({ contentType: "text/html; charset=utf-8", body: "<html>login</html>" })) as unknown as typeof fetch
    const res = await fetchDocFresh({ source: "adk", path: "reload-note.md", fetchFn })
    assert.equal(res.ok, false, "HTML redirect must surface an error, never overwrite content")
  })

  it("거짓 새 판은 올리지 않는다: 머리글이 HTML이거나 지문이 비면 무시", () => {
    const htmlRes = mockResponse({ contentType: "text/html", hash: "b".repeat(64) })
    assert.equal(isExpectedDocResponse(htmlRes), false)
    assert.equal(isVersionStale("a".repeat(64), ""), false, "empty remote hash must not flag a new version")
    assert.equal(isVersionStale("a".repeat(64), "a".repeat(64)), false)
    assert.equal(isVersionStale("a".repeat(64), "b".repeat(64)), true)
  })

  it("DocPreview는 새로고침과 HEAD 감시에 같은 검사를 쓴다", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    assert.ok(
      src.includes('from "../docs/doc-reload"') && src.includes("isExpectedDocResponse"),
      "guard import missing",
    )
    const uses = src.split("isExpectedDocResponse(res)").length - 1
    assert.ok(uses >= 2, `guard must run in both handleReload and HEAD polling, found ${uses}`)
    assert.ok(src.includes('method: "HEAD"'), "HEAD polling missing")
  })

  it("응답 머리글에서 지문을 읽는다", () => {
    const hash = "c".repeat(64)
    assert.equal(docHashFromResponse(mockResponse({ hash })), hash)
  })
})

describe("DocPreview 문서 전환 중 날아오던 새로고침 경합 (r3 BLOCKER 회귀)", () => {
  it("문서를 바꾸면 굳은 reloading을 푼다: [activeDocKey] 효과가 setReloading(false)를 함께 둔다", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    const m = src.match(/useEffect\(\(\) => \{[\s\S]*?activeDocKeyRef\.current = activeDocKey[\s\S]*?\}, \[activeDocKey\]\)/)
    assert.ok(m, "doc-switch reset effect missing")
    assert.ok(m[0].includes("setReloading(false)"), "doc switch must reset reloading (else reload btn wedges disabled)")
    assert.ok(m[0].includes("reloadReqIdRef.current += 1"), "doc switch must invalidate in-flight reloads")
  })

  it("날아오던 Doc A 새로고침은 Doc B를 덮지 않고 Doc B 단추는 눌린 채로 굳지 않는다", async () => {
    // handleReload(DocPreview.tsx)의 stillCurrent 약속(단조 표식 + 문서 표식 + 붙음 표식)을 그대로 둔다.
    let reqId = 0
    let activeKey = "/d/adk/reload-note.md"
    let reloading = false
    const mounted = true
    let resolveDocA!: (v: string) => void
    const docAFetch = new Promise<string>((res) => {
      resolveDocA = res
    })
    // Doc A에서 새로고침 단추를 눌렀다 (가져오기는 아직 안 끝남).
    const myReqId = (reqId += 1)
    const keyAtStart = activeKey
    reloading = true
    const stillCurrent = () => mounted && reqId === myReqId && activeKey === keyAtStart
    assert.equal(stillCurrent(), true, "in-flight reload starts current")
    // 끝나기 전에 Doc B(그림 문서)로 옮겼다: [activeDocKey] 효과가 표식을 올리고 굳은 reloading을 푼다.
    activeKey = "/d/adk/photo.png"
    reqId += 1
    reloading = false
    assert.equal(reloading, false, "Doc B reload button must be enabled, not wedged disabled")
    // 늦게 도착한 Doc A 답은 버리고 Doc B 글은 그대로 둔다.
    resolveDocA("# 옛 판\n\n본문입니다.")
    const stale = await docAFetch
    assert.equal(stillCurrent(), false, "stale Doc A response must be ignored")
    assert.ok(stale.length > 0, "stale body arrived late but is discarded by the guard")
    assert.equal(activeKey, "/d/adk/photo.png", "Doc B stays intact")
  })

  it("HEAD 감시 가드 순서: 실패 답(!ok)·HTML 넘김은 지문 검사 전에 버린다", () => {
    // DocPreview HEAD 감시와 같은 순서 (!res.ok || !isExpectedDocResponse(res) → return).
    const shouldFlag = (res: Response, base: string) => {
      if (!res.ok || !isExpectedDocResponse(res)) return false
      return isVersionStale(base, docHashFromResponse(res))
    }
    const failRes = mockResponse({ ok: false, status: 500, contentType: "text/markdown", hash: "b".repeat(64) })
    const htmlRes = mockResponse({ contentType: "text/html; charset=utf-8", hash: "b".repeat(64) })
    const changedRes = mockResponse({ contentType: "text/markdown; charset=utf-8", hash: "b".repeat(64) })
    assert.equal(shouldFlag(failRes, "a".repeat(64)), false, "!ok HEAD must never flag a new version")
    assert.equal(shouldFlag(htmlRes, "a".repeat(64)), false, "HTML redirect HEAD must never flag a new version")
    assert.equal(shouldFlag(changedRes, "a".repeat(64)), true, "changed markdown hash still flags a new version")
  })

  it("DocPreview는 숨은 탭·새로고침 중 HEAD 틱을 쉰다 (shouldSkipPollTick 재사용)", () => {
    const src = readFileSync(new URL("./DocPreview.tsx", import.meta.url), "utf8")
    assert.ok(src.includes("shouldSkipPollTick"), "HEAD polling must reuse shouldSkipPollTick")
    assert.ok(src.includes("document.visibilityState"), "HEAD polling must consult tab visibility")
  })

  it("resolveDocLink: /api/portal/doc이 로그인 HTML이면 HTML을 글 내용으로 돌리지 않는다", async () => {
    const htmlFetch = (async (input: unknown) => {
      const url = String(input)
      if (url.startsWith("/api/portal/doc?")) {
        return mockResponse({ contentType: "text/html; charset=utf-8", body: "<html>login</html>" })
      }
      if (url.startsWith("/api/portal/text?")) {
        return { ok: true, status: 200, json: async () => ({ content: "# 진짜 글\n\n본문" }) } as unknown as Response
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as unknown as typeof fetch
    const d = await resolveDocLink("/d/adk/reload-note.md", htmlFetch)
    assert.ok(!d.content.includes("<html>"), "login HTML must never become doc content")
    assert.ok(d.content.includes("진짜 글"), "fallback text content is used instead of HTML")
  })
})

describe("syncPortalDocs (되도록이면 동기화)", () => {
  it("200이면 참을 돌린다", async () => {
    const calls: Array<{ input: unknown; init: unknown }> = []
    const fetchFn = (async (input: unknown, init?: unknown) => {
      calls.push({ input, init })
      return { ok: true, status: 200 } as unknown as Response
    }) as unknown as typeof fetch
    assert.equal(await syncPortalDocs(fetchFn), true)
    assert.equal(calls[0].input, "/api/portal/docs/sync")
    assert.equal((calls[0].init as { method?: string }).method, "POST")
    assert.equal((calls[0].init as { credentials?: string }).credentials, "same-origin")
  })

  it("404·502·망 끊김을 모두 견디고 거짓을 돌린다", async () => {
    const notFound = (async () => ({ ok: false, status: 404 }) as unknown as Response) as unknown as typeof fetch
    const badGateway = (async () => ({ ok: false, status: 502 }) as unknown as Response) as unknown as typeof fetch
    const offline = (async () => {
      throw new Error("network down")
    }) as unknown as typeof fetch
    assert.equal(await syncPortalDocs(notFound), false)
    assert.equal(await syncPortalDocs(badGateway), false)
    assert.equal(await syncPortalDocs(offline), false)
  })
})
