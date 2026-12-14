import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DocsView, filterVisibleDocSources, type SearchHit, type Source } from "./DocsView.tsx"
import { loadDocsViewState } from "./docs-handlers.ts"
import { I18nProvider } from "../i18n/provider.tsx"
import {
  isSafeVisibleText,
  MSG_ARCHIVED_DOC,
  MSG_FORBIDDEN,
  MSG_TRUNCATED_GRID,
  MSG_TRUNCATED_TEXT,
} from "./kinds.ts"
import { sectionsForTab } from "./tabs.ts"

// 텍스트 노드 추출 도우미 (태그 속성 제외하고 보이는 텍스트만 추출)
function extractTextNodes(html: string): string[] {
  // <script> and <style> 제거
  const cleanHtml = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
  // 태그들을 공백으로 분리
  const text = cleanHtml.replace(/<[^>]+>/g, " ")
  return text.split(/\s+/).filter(Boolean)
}

describe("DocsView 화면 전체 렌더 시험 (검수 2회차 반영)", () => {
  const dummySources: Source[] = [
    {
      id: "adk",
      title: "ADK 문서",
      tree: [
        { name: "index.md", path: "index.md", type: "file", kind: "doc" },
        {
          name: "developer",
          path: "developer",
          type: "directory",
          children: [
            { name: "guide.md", path: "developer/guide.md", type: "file", kind: "doc" },
            {
              name: "archive",
              path: "developer/archive",
              type: "directory",
              children: [{ name: "old.md", path: "developer/archive/old.md", type: "file", kind: "doc" }],
            },
          ],
        },
      ],
    },
    {
      id: "data:content",
      title: "콘텐츠 결과물",
      tree: [
        { name: "out.png", path: "out.png", type: "file", kind: "image" },
        { name: "ep01.md", path: "ep01.md", type: "file", kind: "doc" },
      ],
      tab: "brand",
      readOnly: true,
    },
  ]

  const tabSections = sectionsForTab(dummySources, "common")

  // ── 1. 폴더 상태 렌더 ──────────────────────────────────────────────────
  it("폴더 상태: 격자가 있고 편집 단추·파일 보기가 없어야 한다", () => {
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer"
        viewMode="grid"
        folderData={{
          entries: [
            { name: "guide.md", path: "developer/guide.md", type: "file", kind: "doc", size: 1024 },
            { name: "archive", path: "developer/archive", type: "directory", cover: "developer/archive/cover.png" },
          ],
          total: 2,
          truncated: false,
        }}
      />,
    )

    // 격자가 존재함 (항목 수, 폴더 및 파일 엔트리)
    assert.ok(html.includes("2개 항목"))
    assert.ok(html.includes(">guide<") || html.includes(">guide.md<"))
    assert.ok(html.includes(">archive<"))
    // 대표 그림 속성에 /api/portal/asset 포함
    assert.ok(html.includes('src="/api/portal/asset?source=adk&amp;path=developer%2Farchive%2Fcover.png"'))

    // 편집 단추와 파일 보기는 없어야 함
    assert.ok(!html.includes(">편집<"))
    assert.ok(!html.includes("내려받기"))
  })

  // ── 2. 문서 상태 렌더 ──────────────────────────────────────────────────
  it("문서 상태: [편집]이 있고 격자가 없어야 한다 (P2-1: 메모 UI 제거 — notes prop 무시)", () => {
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/guide.md"
        viewMode="doc"
        docContent="# 개발자 가이드\n\n내용입니다."
        docBaseHash="hash123"
        onStartEdit={() => {}}
        notes={[
          {
            id: "note-1",
            source: "adk",
            path: "developer/guide.md",
            quote: null,
            body: "메모 본문",
            status: "open",
            reply: null,
            createdAt: "2026-09-26T10:00:00Z",
            updatedAt: "2026-09-26T10:00:00Z",
            resolvedAt: null,
          },
        ]}
      />,
    )

    // 편집 단추는 있고 메모 본문은 더 이상 렌더되지 않음 (P2-1)
    assert.ok(html.includes(">편집<"))
    assert.ok(!html.includes("메모 본문"))
    assert.ok(!html.includes('data-testid="notes-panel"'))
    assert.ok(html.includes("개발자 가이드"))

    // 격자 항목 수나 파일 보기는 없음
    assert.ok(!html.includes("개 항목"))
    assert.ok(!html.includes("내려받기"))
  })

  it("데이터 폴더 및 readOnly 출처의 문서는 [편집] 단추가 없어야 한다", () => {
    const brandSections = sectionsForTab(dummySources, "brand")
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="brand"
        sources={dummySources}
        tabSections={brandSections}
        currentSource="data:content"
        currentPath="ep01.md"
        viewMode="doc"
        docContent="# 1화\n\n대본"
        onStartEdit={() => {}}
      />,
    )

    // data: / readOnly 출처이므로 편집 단추가 없어야 함
    assert.ok(!html.includes(">편집<"))
  })

  // ── 3. 그 밖 파일 상태 렌더 ───────────────────────────────────────────
  it("그 밖 파일 상태: 파일 보기만 있고 격자나 편집 단추가 없어야 한다", () => {
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/sample.pdf"
        viewMode="file"
        fileData={{
          kind: "pdf",
          size: 15360,
        }}
      />,
    )

    // 파일 보기 및 내려받기 링크 존재
    assert.ok(html.includes("sample.pdf"))
    assert.ok(html.includes("15 KB"))
    assert.ok(html.includes("내려받기"))
    assert.ok(html.includes('data="/api/portal/asset?source=adk&amp;path=developer%2Fsample.pdf"'))

    // 격자와 편집 단추 없음
    assert.ok(!html.includes("개 항목"))
    assert.ok(!html.includes(">편집<"))
  })

  // ── 4. 조건부 문구의 양방향(있을 때/없을 때) 단언 ──────────────────────
  it("500개까지만 보입니다: truncated===true일 때만 있고 아닐 때는 없다", () => {
    const htmlNoTrunc = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer"
        viewMode="grid"
        folderData={{ entries: [], total: 10, truncated: false }}
      />,
    )
    assert.ok(!htmlNoTrunc.includes(MSG_TRUNCATED_GRID))

    const htmlTrunc = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer"
        viewMode="grid"
        folderData={{ entries: [], total: 550, truncated: true }}
      />,
    )
    assert.ok(htmlTrunc.includes(MSG_TRUNCATED_GRID))
  })

  it("앞 1MB만 보입니다: textTruncated===true일 때만 있고 아닐 때는 없다", () => {
    const htmlNoTrunc = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="data.json"
        viewMode="file"
        fileData={{ kind: "text", textContent: "{}", textTruncated: false }}
      />,
    )
    assert.ok(!htmlNoTrunc.includes(MSG_TRUNCATED_TEXT))

    const htmlTrunc = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="data.json"
        viewMode="file"
        fileData={{ kind: "text", textContent: "{}", textTruncated: true }}
      />,
    )
    assert.ok(htmlTrunc.includes(MSG_TRUNCATED_TEXT))
  })

  it("보관 문서입니다: 보관 폴더 안의 문서를 편집할 때만 있고 아닐 때는 없다", () => {
    // 일반 문서 편집
    const htmlNormal = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/guide.md"
        viewMode="doc"
        docContent="내용"
        isEditing={true}
      />,
    )
    assert.ok(!htmlNormal.includes(MSG_ARCHIVED_DOC))

    // 보관 폴더(archive) 안의 문서 편집
    const htmlArchived = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/archive/old.md"
        viewMode="doc"
        docContent="옛 내용"
        isEditing={true}
      />,
    )
    assert.ok(htmlArchived.includes(MSG_ARCHIVED_DOC))
  })

  it("SP-06 문장: forbidden===true일 때만 있고 아닐 때는 없다", () => {
    const htmlNormal = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer"
        viewMode="grid"
        forbidden={false}
        folderData={{ entries: [], total: 0, truncated: false }}
      />,
    )
    assert.ok(!htmlNormal.includes(MSG_FORBIDDEN))

    const htmlForbidden = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer"
        viewMode="grid"
        forbidden={true}
        folderData={{ entries: [], total: 0, truncated: false }}
      />,
    )
    assert.ok(htmlForbidden.includes(MSG_FORBIDDEN))
  })

  // ── 5. 검색 결과 렌더 및 보이는 글 검증 ───────────────────────────────
  it("검색 결과 목록: 보이는 글에 파일 이름만 있고 hit.path 전체는 없어야 한다", () => {
    const hits: SearchHit[] = [
      {
        source: "adk",
        path: "developer/deep/nested/guide.md",
        title: "가이드 문서",
        snippet: "문서 본문 일부분...",
        archive: null,
      },
    ]

    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath={null}
        viewMode="grid"
        searching={true}
        queryInput="가이드"
        hits={hits}
      />,
    )

    // 링크 주소에는 전체 경로가 포함될 수 있음
    assert.ok(html.includes('href="/docs?tab=developer&amp;source=adk&amp;path=developer%2Fdeep%2Fnested%2Fguide.md"'))

    // 보이는 글에는 파일 이름(guide.md)만 있고 전체 경로(developer/deep/nested/guide.md)는 없어야 함
    assert.ok(html.includes(">guide.md<"))
    assert.ok(!html.includes(">developer/deep/nested/guide.md<"))

    // 보이는 텍스트에 내부 경로/API/해시 누출 없음
    const textNodes = extractTextNodes(html)
    for (const text of textNodes) {
      assert.ok(isSafeVisibleText(text), `Text node contains leak: "${text}"`)
    }
  })

  // ── 6. 전체 화면의 보이는 글 안전성 종합 검증 ─────────────────────────
  it("문서 화면 전체 렌더 출력의 텍스트 노드에 /api/, 절대 경로, 해시가 없어야 한다", () => {
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/guide.md"
        viewMode="doc"
        docContent="# 개발자 가이드\n\n내용입니다."
        notes={[
          {
            id: "note-1",
            source: "adk",
            path: "developer/guide.md",
            quote: null,
            body: "메모",
            status: "open",
            reply: null,
            createdAt: "2026-09-26T10:00:00Z",
            updatedAt: "2026-09-26T10:00:00Z",
            resolvedAt: null,
          },
        ]}
      />,
    )

    const textNodes = extractTextNodes(html)
    for (const text of textNodes) {
      assert.ok(isSafeVisibleText(text), `Text node contains leak: "${text}"`)
    }
  })

  it("포털 loading 상태에서 파일 보기·회사 설정 안내·'문서 없음'이 없고 불러오는 중 표시가 있다", () => {
    const html = renderToStaticMarkup(
      <DocsView
        portalStatus="loading"
        activeTab="brand"
        sources={[]}
        tabSections={[]}
        currentSource="adk"
        currentPath="sub"
        viewMode="file"
        hasCompanySource={false}
      />,
    )

    assert.ok(!html.includes("내려받기"))
    assert.ok(!html.includes("미리 볼 수 없는 파일입니다"))
    assert.ok(!html.includes("회사 설정이 아직 없습니다"))
    assert.ok(!html.includes("문서 없음"))
    assert.ok(html.includes("불러오는 중"))
  })

  it("문서 작성·열람 영역은 max-w-7xl 제한 없이 가로 전체(w-full)를 사용한다", () => {
    const htmlEdit = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/guide.md"
        viewMode="doc"
        docContent="# 제목\n\n내용"
        isEditing={true}
      />,
    )
    assert.ok(!htmlEdit.includes("max-w-7xl"))
    assert.match(htmlEdit, /<article[^>]*class="[^"]*flex-1[^"]*min-w-0[^"]*w-full[^"]*"/)
    assert.match(htmlEdit, /data-rich-doc-editor="true"[^>]*class="[^"]*w-full[^"]*min-w-0[^"]*"/)

    const htmlRead = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="developer/guide.md"
        viewMode="doc"
        docContent="# 제목\n\n내용"
        isEditing={false}
      />,
    )
    assert.ok(!htmlRead.includes("max-w-7xl"))
    assert.match(htmlRead, /data-testid="doc-body-shell"[^>]*class="[^"]*flex-1[^"]*min-w-0[^"]*w-full[^"]*"/)
    assert.match(htmlRead, /data-testid="doc-markdown"[^>]*class="[^"]*max-w-none[^"]*"/)
  })

  it("문서 뷰어 상단 헤더에 담당 에이전트 배지(ko/en)를 표시하고 미지정 문서는 생략한다", () => {
    const prev = process.env.NAIA_MESSENGER_ROLES
    process.env.NAIA_MESSENGER_ROLES = "naia:나이아,planner:플래너"
    try {
      const htmlNaiaKo = renderToStaticMarkup(
        <I18nProvider initialLocale="ko">
          <DocsView
            activeTab="common"
            sources={dummySources}
            tabSections={tabSections}
            currentSource="adk"
            currentPath="common/naia/radio-post.md"
            viewMode="doc"
            docContent="# 라디오 포스트"
            isEditing={false}
          />
        </I18nProvider>,
      )
      assert.ok(htmlNaiaKo.includes('data-testid="doc-owner-badge"'))
      assert.ok(htmlNaiaKo.includes("담당: 나이아"))

      const htmlFrontmatterEn = renderToStaticMarkup(
        <I18nProvider initialLocale="en">
          <DocsView
            activeTab="common"
            sources={dummySources}
            tabSections={tabSections}
            currentSource="adk"
            currentPath="common/naia/radio-post.md"
            viewMode="doc"
            docContent={"---\nowner: planner\n---\n\n# Radio Post"}
            isEditing={false}
          />
        </I18nProvider>,
      )
      assert.ok(htmlFrontmatterEn.includes('data-testid="doc-owner-badge"'))
      assert.ok(htmlFrontmatterEn.includes("Owner: Planner"))

      const htmlUnowned = renderToStaticMarkup(
        <DocsView
          activeTab="common"
          sources={dummySources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="developer/guide.md"
          viewMode="doc"
          docContent="# 가이드"
          isEditing={false}
        />,
      )
      assert.ok(!htmlUnowned.includes('data-testid="doc-owner-badge"'))
    } finally {
      if (prev === undefined) delete process.env.NAIA_MESSENGER_ROLES
      else process.env.NAIA_MESSENGER_ROLES = prev
    }
  })

  // ── 7. 빈 0파일 문서 소스 자동 숨김 (WorkspaceDrawer 일관성) ─────────────
  it("filterVisibleDocSources: 다중 소스 중 빈(tree: []) 소스는 숨기고, 모두 비어 있거나 1개뿐이면 유지한다", () => {
    const emptyHub: Source = { id: "collab-hub", title: "공동작업 허브", tree: [] }
    const nonEmptyAdk: Source = {
      id: "adk",
      title: "ADK 문서",
      tree: [{ name: "index.md", path: "index.md", type: "file", kind: "doc" }],
    }
    const emptyOther: Source = { id: "empty-other", title: "빈 저장소", tree: [] }

    // 다중 소스 중 파일이 있는 소스가 1개 이상이면 빈 소스 숨김
    const filtered = filterVisibleDocSources([emptyHub, nonEmptyAdk])
    assert.deepEqual(
      filtered.map((s) => s.id),
      ["adk"],
    )

    // 모든 소스가 비어 있으면 전체 유지
    const allEmpty = filterVisibleDocSources([emptyHub, emptyOther])
    assert.deepEqual(
      allEmpty.map((s) => s.id),
      ["collab-hub", "empty-other"],
    )

    // 소스가 1개뿐이면 비어 있어도 유지
    const singleEmpty = filterVisibleDocSources([emptyHub])
    assert.deepEqual(
      singleEmpty.map((s) => s.id),
      ["collab-hub"],
    )
  })

  it("DocsView 렌더: 다중 소스 중 빈 소스는 숨기고, 선택된 빈 소스는 첫 가시 소스로 폴백하며, 모두 비어 있으면 유지한다", () => {
    const emptyHub: Source = { id: "collab-hub", title: "공동작업 허브", tree: [], missing: true }
    const nonEmptyAdk: Source = {
      id: "adk",
      title: "ADK 문서",
      tree: [{ name: "index.md", path: "index.md", type: "file", kind: "doc" }],
    }
    const mixedSources = [emptyHub, nonEmptyAdk]
    const mixedSections = [
      { sourceId: "collab-hub", title: "공동작업 허브", tree: [], unclassified: false, missing: true },
      {
        sourceId: "adk",
        title: "ADK 문서",
        tree: [{ name: "index.md", path: "index.md", type: "file" as const, kind: "doc" as const }],
        unclassified: false,
      },
    ]

    // currentSource가 숨겨진 빈 소스("collab-hub")이면 첫 번째 가시 소스("adk")로 폴백
    const htmlMixed = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={mixedSources}
        tabSections={mixedSections}
        currentSource="collab-hub"
        currentPath=""
        viewMode="grid"
        folderData={{ entries: [], total: 0, truncated: false }}
      />,
    )
    assert.ok(!htmlMixed.includes("공동작업 허브"), "빈 소스는 사이드바·헤더에 렌더되지 않아야 한다")
    assert.ok(htmlMixed.includes("ADK 문서"), "파일이 있는 소스는 렌더되어야 한다")

    // 모든 소스가 비어 있으면 유지(빈 상태 정상 렌더)
    const emptyOther: Source = { id: "empty-other", title: "빈 저장소", tree: [], missing: true }
    const allEmptySources = [emptyHub, emptyOther]
    const allEmptySections = [
      { sourceId: "collab-hub", title: "공동작업 허브", tree: [], unclassified: false, missing: true },
      { sourceId: "empty-other", title: "빈 저장소", tree: [], unclassified: false, missing: true },
    ]
    const htmlAllEmpty = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={allEmptySources}
        tabSections={allEmptySections}
        currentSource="collab-hub"
        currentPath=""
        viewMode="grid"
        folderData={{ entries: [], total: 0, truncated: false }}
      />,
    )
    assert.ok(htmlAllEmpty.includes("공동작업 허브"), "모든 소스가 비어 있을 때는 빈 소스가 유지되어야 한다")
    assert.ok(htmlAllEmpty.includes("빈 저장소"), "모든 소스가 비어 있을 때는 모든 빈 소스가 유지되어야 한다")
  })

  it("파일 노드에 한글 title이 있으면 파일명 대신 title을 표시하고 tooltip(title 속성)에 파일명을 포함한다", () => {
    const titledSources: Source[] = [
      {
        id: "adk",
        title: "ADK 문서",
        tree: [
          {
            name: "28-short-u-links.md",
            path: "developer/28-short-u-links.md",
            type: "file",
            kind: "doc",
            title: "사내 단축 URL 운영 가이드",
          },
          {
            name: "plain-doc.md",
            path: "developer/plain-doc.md",
            type: "file",
            kind: "doc",
          },
        ],
      },
    ]
    const titledSections = [
      {
        sourceId: "adk",
        title: "ADK 문서",
        tree: titledSources[0].tree,
        unclassified: false,
      },
    ]

    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={titledSources}
        tabSections={titledSections}
        currentSource="adk"
        currentPath="developer/28-short-u-links.md"
        viewMode="doc"
        docContent="# 사내 단축 URL 운영 가이드\n\n내용"
      />,
    )

    assert.ok(html.includes(">사내 단축 URL 운영 가이드<"), "트리 파일 행에 한글 title이 렌더링되어야 한다")
    assert.ok(
      html.includes('title="사내 단축 URL 운영 가이드 (28-short-u-links.md)"'),
      "title HTML 속성에 한글 제목과 영문 파일명이 함께 포함되어야 한다",
    )
    assert.ok(
      html.includes('title="plain-doc.md"'),
      "title이 없는 파일은 title HTML 속성에 파일명이 포함되어야 한다",
    )
  })

  it("PNG 직접 경로(트리 누락 또는 stale kind=doc)는 /api/portal/doc·/text를 호출하지 않고 이미지 뷰어(<img>)로 렌더한다", async () => {
    const calledUrls: string[] = []
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calledUrls.push(url)
      if (url.includes("/api/portal/folder?source=adk&path=assets%2Fshot.png")) {
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 })
      }
      if (url.includes("/api/portal/folder?source=adk&path=assets")) {
        return new Response(
          JSON.stringify({
            entries: [{ name: "shot.png", path: "assets/shot.png", type: "file", kind: "image", size: 4096 }],
          }),
          { status: 200 },
        )
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    // 1) 트리에 없는 직접 경로 /docs?...&path=assets/shot.png
    const missingTreeState = await loadDocsViewState({
      tab: "common",
      source: "adk",
      path: "assets/shot.png",
      sources: dummySources,
      fetchFn: fakeFetch,
    })
    assert.equal(missingTreeState.viewMode, "file")
    assert.equal(missingTreeState.fileData?.kind, "image")
    assert.equal(
      calledUrls.some((u) => u.includes("/api/portal/doc") || u.includes("/api/portal/text")),
      false,
      "PNG 열기에서 /api/portal/doc 또는 /api/portal/text를 절대 호출하면 안 된다",
    )

    // 2) 트리 노드에 stale kind="doc"이 들어있더라도 PNG는 절대 /api/portal/doc을 호출하지 않는다
    const staleSources: Source[] = [
      {
        id: "adk",
        title: "ADK 문서",
        tree: [{ name: "broken.png", path: "assets/broken.png", type: "file", kind: "doc" }],
      },
    ]
    const staleUrls: string[] = []
    const staleState = await loadDocsViewState({
      tab: "common",
      source: "adk",
      path: "assets/broken.png",
      sources: staleSources,
      fetchFn: (async (input: string | URL | Request) => {
        staleUrls.push(String(input))
        throw new Error(`unexpected fetch: ${String(input)}`)
      }) as typeof fetch,
    })
    assert.equal(staleState.viewMode, "file")
    assert.equal(staleState.fileData?.kind, "image")
    assert.equal(staleUrls.length, 0)

    // 3) DocsView에 실수로 viewMode="doc"이 전달되어도 PNG 경로면 FileView(<img>)로 렌더한다
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="assets/shot.png"
        viewMode="doc"
        docContent="PNG binary garbage"
      />,
    )
    assert.ok(html.includes('<img '), "PNG 경로는 <img> 태그로 렌더되어야 한다")
    assert.ok(
      html.includes('src="/api/portal/asset?source=adk&amp;path=assets%2Fshot.png"'),
      "PNG 이미지는 /api/portal/asset 경로를 사용해야 한다",
    )
    assert.ok(!html.includes("PNG binary garbage"), "바이너리 텍스트가 마크다운으로 노출되면 안 된다")
  })

  it("PDF 뷰어는 과도한 본문 패딩(p-6 sm:p-8)과 고정 높이(h-[750px]) 없이 전체 너비·뷰포트 높이로 렌더한다", () => {
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="reports/manual.pdf"
        viewMode="file"
        fileData={{ kind: "pdf", size: 123456 }}
      />,
    )

    assert.ok(
      html.includes('data-testid="docs-main-article" class="flex-1 min-w-0 w-full rounded-lg border border-neutral-800 bg-neutral-950 p-2 sm:p-3"'),
      "PDF 보기에서는 article 외부 여백을 p-2 sm:p-3으로 최소화해야 한다",
    )
    assert.ok(html.includes('data-testid="pdf-viewer-container"'))
    assert.ok(html.includes('data-testid="pdf-viewer-object"'))
    assert.ok(html.includes("h-[calc(100dvh-11rem)]"), "PDF object는 뷰포트 기반 동적 높이를 사용해야 한다")
    assert.ok(!html.includes("h-[750px]"), "고정 750px 높이는 제거되어야 한다")

    // 검색 중 또는 포털 로딩 중에는 PDF 경로여도 기본 article 패딩(p-6 sm:p-8)을 유지한다
    const searchingHtml = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="reports/manual.pdf"
        viewMode="file"
        fileData={{ kind: "pdf", size: 123456 }}
        searching={true}
        queryInput="manual"
        hits={[]}
      />,
    )
    assert.ok(
      searchingHtml.includes('data-testid="docs-main-article" class="flex-1 min-w-0 w-full rounded-lg border border-neutral-800 bg-neutral-950 p-6 sm:p-8"'),
      "검색 중에는 기본 p-6 sm:p-8 패딩을 유지해야 한다",
    )

    const loadingHtml = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="reports/manual.pdf"
        viewMode="file"
        fileData={{ kind: "pdf", size: 123456 }}
        portalStatus="loading"
      />,
    )
    assert.ok(
      loadingHtml.includes('data-testid="docs-main-article" class="flex-1 min-w-0 w-full rounded-lg border border-neutral-800 bg-neutral-950 p-6 sm:p-8"'),
      "로딩 중에는 기본 p-6 sm:p-8 패딩을 유지해야 한다",
    )
  })

  it("빈 마크다운 문서(docContent === '')에서도 상단 DocBreadcrumb과 제목이 유지된다", () => {
    const html = renderToStaticMarkup(
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="common/empty.md"
        viewMode="doc"
        docContent=""
      />,
    )
    assert.ok(html.includes('data-testid="doc-breadcrumb"'), "빈 문서에서도 DocBreadcrumb이 렌더되어야 한다")
    assert.ok(html.includes(">empty<"), "빈 문서에서도 제목이 렌더되어야 한다")
  })
})
