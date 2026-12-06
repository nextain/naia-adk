import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Nav } from "./Nav"

describe("Nav 미니멀 상단 바 + 설정 드로어", () => {
  it("기본 렌더링 시 대화 텍스트와 상단 중복 큰 탭을 노출하지 않고 설정 버튼을 렌더링한다", () => {
    const html = renderToStaticMarkup(
      <Nav initialTheme="dark" hasBoard={true} hasMessenger={true} workspaceDisplayName="Sample Workspace" />,
    )
    assert.match(html, /<a[^>]*href="\/messages"[^>]*>Sample Workspace<\/a>/)
    assert.ok(!html.includes(">대화<"), "상단 바에 대화 탭 텍스트가 노출되면 안 된다")
    for (const tabId of ["messages", "schedule", "decisions", "work", "docs", "ax-messenger"]) {
      assert.ok(!html.includes(`data-testid="nav-tab-${tabId}"`), `상단 바에 nav-tab-${tabId}가 노출되면 안 된다`)
    }
    assert.ok(html.includes('data-testid="nav-settings-btn"'), "우측 상단 설정 버튼이 있어야 한다")
    assert.ok(!html.includes('data-testid="nav-settings-menu"'), "초기 닫힘 상태에서는 설정 메뉴가 DOM에 없어야 한다")
  })

  it("설정 메뉴가 열리면 화면 설정(언어·테마·글자 크기), 페이지 바로가기, 개발자 도구를 렌더링한다", () => {
    const html = renderToStaticMarkup(
      <Nav
        initialTheme="dark"
        hasBoard={true}
        hasMessenger={true}
        hasAxMessenger={true}
        initialSettingsOpen={true}
        workspaceDisplayName="Sample Workspace"
      />,
    )
    assert.ok(html.includes('data-testid="nav-settings-menu"'))
    assert.ok(html.includes('data-testid="locale-switcher"'))
    assert.ok(html.includes('data-testid="theme-btn-light"'))
    assert.ok(html.includes('data-testid="theme-btn-dark"'))
    assert.ok(html.includes('data-testid="theme-btn-system"'))
    assert.ok(html.includes('data-testid="font-size-dec"'))
    assert.ok(html.includes('data-testid="font-size-select"'))
    assert.ok(html.includes('data-testid="font-size-inc"'))
    for (const href of ["/messages/groups", "/docs", "/schedule", "/decisions", "/work", "/ax/messenger", "/", "/workspace", "/settings"]) {
      assert.ok(html.includes(`href="${href}"`), `설정 메뉴에 ${href} 링크가 포함되어야 한다`)
    }
  })

  it("/messages 경로에서는 전역 상단 <nav>를 렌더링하지 않고 비-메신저 경로에서는 유지한다", () => {
    const msgHtml = renderToStaticMarkup(
      <Nav initialTheme="dark" hasBoard={true} hasMessenger={true} pathnameOverride="/messages" />,
    )
    assert.equal(msgHtml, "", "/messages에서는 Nav가 null을 반환해야 한다")

    const subMsgHtml = renderToStaticMarkup(
      <Nav initialTheme="dark" hasBoard={true} hasMessenger={true} pathnameOverride="/messages/general" />,
    )
    assert.equal(subMsgHtml, "", "/messages/* 하위 경로에서도 Nav가 null을 반환해야 한다")

    for (const path of ["/docs", "/overview", "/settings"]) {
      const otherHtml = renderToStaticMarkup(
        <Nav initialTheme="dark" hasBoard={true} hasMessenger={true} pathnameOverride={path} />,
      )
      assert.ok(otherHtml.includes("<nav"), `${path}에서는 기존 미니멀 <nav>를 유지해야 한다`)
    }
  })
})
