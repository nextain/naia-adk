import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  DocBreadcrumb,
  getAncestorFolderPaths,
  getParentFolderPath,
} from "./DocBreadcrumb.tsx"
import { DocsView, type Source } from "./DocsView.tsx"
import { I18nProvider } from "../i18n/provider.tsx"
import { isSafeVisibleText } from "./kinds.ts"
import { sectionsForTab } from "./tabs.ts"

type ReactEl = React.ReactElement<Record<string, unknown>>

function collectElements(node: React.ReactNode, out: ReactEl[] = []): ReactEl[] {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  if (React.isValidElement(node)) {
    const el = node as ReactEl
    out.push(el)
    if (el.props?.children) collectElements(el.props.children as React.ReactNode, out)
  }
  return out
}

function renderTree(el: ReactEl): ReactEl[] {
  const fn = el.type as (props: Record<string, unknown>) => React.ReactNode
  return collectElements(fn(el.props))
}

function extractTextNodes(html: string): string[] {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .split(/\s+/)
    .filter(Boolean)
}

describe("DocBreadcrumb 순수 경로 도우미", () => {
  it("getParentFolderPath: 중첩/루트 직속/빈 경로를 정확히 계산한다", () => {
    assert.equal(getParentFolderPath("a/b/c.md"), "a/b")
    assert.equal(getParentFolderPath("developer/guide.md"), "developer")
    assert.equal(getParentFolderPath("index.md"), "")
    assert.equal(getParentFolderPath(""), null)
  })

  it("getAncestorFolderPaths: 폴더 경로의 모든 조상 폴더 목록을 순서대로 반환한다", () => {
    assert.deepEqual(getAncestorFolderPaths("a/b/c"), ["a", "a/b", "a/b/c"])
    assert.deepEqual(getAncestorFolderPaths("developer"), ["developer"])
    assert.deepEqual(getAncestorFolderPaths(""), [])
  })
})

describe("DocBreadcrumb 컴포넌트 렌더 및 상위 폴더 이동", () => {
  it("중첩 경로 문서(adk:a/b/c.md): 루트·a·b·c.md, aria-current='page', ↑ 상위 폴더 버튼, 오버플로 방지를 렌더한다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocBreadcrumb
          sourceId="adk"
          sourceTitle="ADK 문서"
          path="a/b/c.md"
          tab="developer"
        />
      </I18nProvider>,
    )

    assert.ok(html.includes('data-testid="doc-breadcrumb"'))
    assert.ok(html.includes('aria-label="문서 경로"'))
    assert.ok(html.includes('aria-current="page"'))
    assert.ok(html.includes(">ADK 문서<"))
    assert.ok(html.includes(">a<"))
    assert.ok(html.includes(">b<"))
    assert.ok(html.includes(">c.md<"))
    assert.ok(html.includes('data-testid="doc-breadcrumb-up"'))
    assert.ok(html.includes('aria-label="상위 폴더로 이동"'))
    assert.ok(html.includes('href="/docs?tab=developer&amp;source=adk&amp;path=a%2Fb"'))
    assert.ok(html.includes("min-w-0"))
    assert.ok(html.includes("truncate"))

    for (const text of extractTextNodes(html)) {
      assert.ok(isSafeVisibleText(text), `Unsafe text node: "${text}"`)
    }
  })

  it("영어 로캘(en)에서 aria-label이 영어로 렌더된다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <DocBreadcrumb
          sourceId="adk"
          sourceTitle="ADK Docs"
          path="developer/specs/guide.md"
          tab="developer"
        />
      </I18nProvider>,
    )

    assert.ok(html.includes('aria-label="Doc path"'))
    assert.ok(html.includes('aria-label="Go to parent folder"'))
    assert.ok(html.includes('aria-current="page"'))
  })

  it("상위 폴더 세그먼트와 ↑ 버튼 클릭 시 onSelectFolder와 onNavigate가 올바른 경로로 호출된다", () => {
    const selected: Array<{ sourceId: string; folderPath: string }> = []
    const navigated: string[] = []

    const elements = renderTree(
      <DocBreadcrumb
        sourceId="adk"
        sourceTitle="ADK 문서"
        path="a/b/c.md"
        tab="developer"
        onNavigate={(href) => {
          navigated.push(href)
          return true
        }}
        onSelectFolder={(sourceId, folderPath) => {
          selected.push({ sourceId, folderPath })
        }}
      />,
    )

    const upLink = elements.find((el) => el.props?.["data-testid"] === "doc-breadcrumb-up")
    assert.ok(upLink, "상위 폴더 ↑ 링크가 있어야 한다")
    const segRoot = elements.find((el) => el.props?.["data-testid"] === "doc-breadcrumb-crumb-0")
    const segA = elements.find((el) => el.props?.["data-testid"] === "doc-breadcrumb-crumb-1")
    const segB = elements.find((el) => el.props?.["data-testid"] === "doc-breadcrumb-crumb-2")
    assert.ok(segRoot && segA && segB, "루트·a·b 세그먼트 링크가 모두 있어야 한다")

    const fakeEvent = { preventDefault() {} }
    ;(upLink.props.onClick as (e: unknown) => void)(fakeEvent)
    ;(segA.props.onClick as (e: unknown) => void)(fakeEvent)
    ;(segRoot.props.onClick as (e: unknown) => void)(fakeEvent)

    assert.deepEqual(selected, [
      { sourceId: "adk", folderPath: "a/b" },
      { sourceId: "adk", folderPath: "a" },
      { sourceId: "adk", folderPath: "" },
    ])
    assert.deepEqual(navigated, [
      "/docs?tab=developer&source=adk&path=a%2Fb",
      "/docs?tab=developer&source=adk&path=a",
      "/docs?tab=developer&source=adk",
    ])
  })

  it("onNavigate가 false를 반환하면 preventDefault가 호출되고 onSelectFolder는 호출되지 않는다", () => {
    let calledSelect = false
    let prevented = false

    const elements = renderTree(
      <DocBreadcrumb
        sourceId="adk"
        sourceTitle="ADK 문서"
        path="a/b/c.md"
        tab="common"
        onNavigate={() => false}
        onSelectFolder={() => {
          calledSelect = true
        }}
      />,
    )

    const segA = elements.find((el) => el.props?.["data-testid"] === "doc-breadcrumb-crumb-1")
    assert.ok(segA)
    ;(segA.props.onClick as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {
        prevented = true
      },
    })

    assert.equal(prevented, true)
    assert.equal(calledSelect, false)
  })

  it("최상위(루트 직속) 문서(index.md)와 빈 경로에서도 깨지지 않고 올바르게 동작한다", () => {
    const htmlRootDoc = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocBreadcrumb
          sourceId="adk"
          sourceTitle="ADK 문서"
          path="index.md"
          tab="common"
        />
      </I18nProvider>,
    )

    assert.ok(htmlRootDoc.includes(">ADK 문서<"))
    assert.ok(htmlRootDoc.includes(">index.md<"))
    assert.ok(htmlRootDoc.includes('aria-current="page"'))
    assert.ok(htmlRootDoc.includes('data-testid="doc-breadcrumb-up"'))
    assert.ok(htmlRootDoc.includes('href="/docs?tab=common&amp;source=adk"'))

    const htmlEmpty = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocBreadcrumb
          sourceId="adk"
          sourceTitle="ADK 문서"
          path=""
          tab="common"
        />
      </I18nProvider>,
    )
    assert.ok(htmlEmpty.includes(">ADK 문서<"))
    assert.ok(htmlEmpty.includes('aria-current="page"'))
    assert.ok(!htmlEmpty.includes('data-testid="doc-breadcrumb-up"'))
  })
})

describe("DocsView 브레드크럼 통합 렌더", () => {
  const sources: Source[] = [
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
            {
              name: "specs",
              path: "developer/specs",
              type: "directory",
              children: [
                {
                  name: "design.md",
                  path: "developer/specs/design.md",
                  type: "file",
                  kind: "doc",
                },
              ],
            },
          ],
        },
      ],
    },
  ]
  const tabSections = sectionsForTab(sources, "developer")

  it("DocsView 문서 보기 상단에 DocBreadcrumb(상위 폴더 ↑ 포함)를 렌더한다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <DocsView
          activeTab="developer"
          sources={sources}
          tabSections={tabSections}
          currentSource="adk"
          currentPath="developer/specs/design.md"
          viewMode="doc"
          docContent="# 설계 문서\n\n본문입니다."
        />
      </I18nProvider>,
    )

    assert.ok(html.includes('data-testid="doc-breadcrumb"'))
    assert.ok(html.includes('data-testid="doc-breadcrumb-up"'))
    assert.ok(html.includes('aria-current="page"'))
    assert.ok(html.includes(">developer<"))
    assert.ok(html.includes(">specs<"))
    assert.ok(html.includes(">design.md<"))
    assert.ok(html.includes('data-tree-dir-path="developer"'))
    assert.ok(html.includes('data-tree-dir-path="developer/specs"'))
  })
})
