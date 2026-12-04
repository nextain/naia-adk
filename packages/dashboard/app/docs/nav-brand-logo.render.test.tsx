import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Nav, resolveBrandLogoUrl } from "../components/Nav"

describe("Nav 멀티테넌트 브랜드 로고 렌더", () => {
  it("brandLogo 미전달 시 기존 workspaceDisplayName 텍스트를 렌더링한다", () => {
    const html = renderToStaticMarkup(
      <Nav initialTheme="dark" workspaceDisplayName="Sample Workspace" />,
    )
    assert.match(html, />Sample Workspace<\/a>/)
    assert.doesNotMatch(html, /<img\b/)
  })

  it("brandLogo가 null이거나 빈 객체면 기존 workspaceDisplayName 텍스트를 렌더링한다", () => {
    const htmlNull = renderToStaticMarkup(
      <Nav initialTheme="light" workspaceDisplayName="Sample Workspace" brandLogo={null} />,
    )
    assert.match(htmlNull, />Sample Workspace<\/a>/)
    assert.doesNotMatch(htmlNull, /<img\b/)

    const htmlEmpty = renderToStaticMarkup(
      <Nav initialTheme="light" workspaceDisplayName="Sample Workspace" brandLogo={{}} />,
    )
    assert.match(htmlEmpty, />Sample Workspace<\/a>/)
    assert.doesNotMatch(htmlEmpty, /<img\b/)
  })

  it("brandLogo 전달 시 현재 테마에 맞는 <img>(alt=workspaceDisplayName)를 렌더링한다", () => {
    const logo = {
      lightUrl: "/api/portal/brand-logo/light",
      darkUrl: "/api/portal/brand-logo/dark",
    }

    const lightHtml = renderToStaticMarkup(
      <Nav initialTheme="light" workspaceDisplayName="Sample Workspace" brandLogo={logo} />,
    )
    assert.match(lightHtml, /<img[^>]*src="\/api\/portal\/brand-logo\/light"/)
    assert.match(lightHtml, /<img[^>]*alt="Sample Workspace"/)
    assert.match(lightHtml, /<img[^>]*class="[^"]*h-6[^"]*w-auto[^"]*max-w-\[140px\][^"]*object-contain[^"]*"/)

    const darkHtml = renderToStaticMarkup(
      <Nav initialTheme="dark" workspaceDisplayName="Sample Workspace" brandLogo={logo} />,
    )
    assert.match(darkHtml, /<img[^>]*src="\/api\/portal\/brand-logo\/dark"/)
    assert.match(darkHtml, /<img[^>]*alt="Sample Workspace"/)
  })

  it("단일 variant만 존재할 때 반대 테마에서도 존재하는 로고 URL로 폴백한다", () => {
    const lightOnly = { lightUrl: "/api/portal/brand-logo/light" }
    const darkHtml = renderToStaticMarkup(
      <Nav initialTheme="dark" workspaceDisplayName="Sample Workspace" brandLogo={lightOnly} />,
    )
    assert.match(darkHtml, /<img[^>]*src="\/api\/portal\/brand-logo\/light"/)

    assert.equal(resolveBrandLogoUrl({ darkUrl: "/api/portal/brand-logo/dark" }, "light"), "/api/portal/brand-logo/dark")
    assert.equal(resolveBrandLogoUrl({ lightUrl: "  " }, "light"), null)
  })
})
