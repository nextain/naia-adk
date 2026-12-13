// 문서 새로고침 단추·새 판 알림 렌더 시험 (DESIGN-v2 §3.5·§4.1)
// DocsView 에 onReloadDoc/hasNewVersion 동이 없으면 이 파일이 실패한다 (Test-First RED).
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DocsView, type Source } from "./DocsView.tsx"
import { I18nProvider } from "../i18n/provider.tsx"
import { sectionsForTab } from "./tabs.ts"

const dummySources: Source[] = [
  {
    id: "adk",
    title: "ADK 문서",
    tree: [{ name: "guide.md", path: "guide.md", type: "file", kind: "doc" }],
  },
]

const tabSections = sectionsForTab(dummySources, "common")
const noOp = () => {}

function renderDoc(overrides: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    <I18nProvider initialLocale="ko">
      <DocsView
        activeTab="common"
        sources={dummySources}
        tabSections={tabSections}
        currentSource="adk"
        currentPath="guide.md"
        viewMode="doc"
        docContent="# 옛 판\n\n본문입니다."
        docBaseHash={"a".repeat(64)}
        onReloadDoc={noOp}
        {...(overrides as object)}
      />
    </I18nProvider>,
  )
}

describe("문서 새로고침 렌더 (doc-reload)", () => {
  it("읽기 화면 머리글에 새로고침 단추가 있다", () => {
    const html = renderDoc()
    assert.ok(html.includes('data-testid="doc-reload-btn"'), "reload button missing")
    assert.ok(html.includes("새로 고침"))
  })

  it("onReloadDoc 이 없으면 단추가 나가지 않는다 (기존 단독 렌더 보호)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocsView
          activeTab="common"
          sources={dummySources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="guide.md"
          viewMode="doc"
          docContent="# 옛 판\n"
          docBaseHash={"a".repeat(64)}
        />
      </I18nProvider>,
    )
    assert.ok(!html.includes('data-testid="doc-reload-btn"'))
  })

  it("새 판이 있으면 본문 흐름 안에 알림이 뜨고 본문은 옛 판 그대로다", () => {
    const html = renderDoc({ hasNewVersion: true })
    assert.ok(html.includes('data-testid="doc-new-version-banner"'))
    assert.ok(html.includes("새 판이 있습니다"))
    assert.ok(html.includes("옛 판"))
    // 흐름 배치: 고정 배치(fixed/absolute)로 본문을 가리면 안 된다
    assert.ok(!html.includes("doc-new-version-banner\" style=\"position:fixed"))
  })

  it("편집 중에는 덮어쓰기 단추 없는 안내만 뜬다", () => {
    const html = renderDoc({
      hasNewVersion: true,
      isEditing: true,
      onStartEdit: noOp,
      onCancelEdit: noOp,
      onSaveDocSuccess: noOp,
    })
    assert.ok(html.includes('data-testid="doc-new-version-editing-notice"'))
    assert.ok(!html.includes('data-testid="doc-new-version-reload-btn"'))
  })

  it("게시 확인 중에는 새로고침 단추가 비활성화되고 알림은 읽기 전용이다", () => {
    const html = renderDoc({
      hasNewVersion: true,
      publishReview: <div>publish review</div>,
      onReloadDoc: noOp,
    })
    assert.ok(html.includes("게시 확인 화면을 닫은 뒤"))
    assert.ok(!html.includes('data-testid="doc-new-version-reload-btn"'))
  })

  it("새로고침 실패 줄은 본문을 가리지 않고 함께 보인다", () => {
    const html = renderDoc({ reloadError: "문서를 새로 고치지 못했습니다" })
    assert.ok(html.includes('data-testid="doc-reload-error"'))
    assert.ok(html.includes("문서를 새로 고치지 못했습니다"))
    assert.ok(html.includes("옛 판"))
  })

  it("영어 로케일에서도 단추·알림이 영어로 나간다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <DocsView
          activeTab="common"
          sources={dummySources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="guide.md"
          viewMode="doc"
          docContent="# old\n"
          docBaseHash={"a".repeat(64)}
          onReloadDoc={noOp}
          hasNewVersion
        />
      </I18nProvider>,
    )
    assert.ok(html.includes("Reload"))
    assert.ok(html.includes("New version available"))
  })
})
