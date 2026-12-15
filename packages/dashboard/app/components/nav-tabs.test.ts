import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { DEV_NAV_LINKS, isMessagesPath, isTopNavTabActive, mainClassForPath, settingsMenuNavLinks, TOP_NAV_TABS, visibleTopNavTabs } from "./nav-tabs.ts"

describe("위 탭", () => {
  it("서버가 메신저를 껐다고 할 때만 대화 탭을 숨긴다", () => {
    assert.deepEqual(visibleTopNavTabs(true).map((t) => t.id), ["messages", "schedule", "decisions", "work", "docs"])
    assert.deepEqual(visibleTopNavTabs(null).map((t) => t.id), ["messages", "schedule", "decisions", "work", "docs"])
    assert.deepEqual(visibleTopNavTabs(false).map((t) => t.id), ["schedule", "decisions", "work", "docs"])
  })
  it("일정 탭은 일정 경로와 하위 경로에서만 켜진다", () => {
    const schedule = TOP_NAV_TABS.find((t) => t.id === "schedule")!
    assert.equal(schedule.href, "/schedule")
    assert.ok(isTopNavTabActive(schedule, "/schedule"))
    assert.ok(isTopNavTabActive(schedule, "/schedule/details"))
    assert.ok(!isTopNavTabActive(schedule, "/schedule-personal"))
  })
  it("결정 탭은 결정 경로와 하위 경로에서만 켜진다", () => {
    const decisions = TOP_NAV_TABS.find((t) => t.id === "decisions")!
    assert.equal(decisions.label, "결정")
    assert.equal(decisions.href, "/decisions")
    assert.ok(isTopNavTabActive(decisions, "/decisions"))
    assert.ok(isTopNavTabActive(decisions, "/decisions/history"))
    assert.ok(!isTopNavTabActive(decisions, "/decisionsx"))
  })
  it("/messages 아래에서 대화 탭이 켜지고 본문은 꽉 찬다", () => {
    const messages = TOP_NAV_TABS.find((t) => t.id === "messages")!
    assert.ok(isTopNavTabActive(messages, "/messages/work"))
    assert.ok(!isTopNavTabActive(messages, "/messagesx"))
    assert.ok(isMessagesPath("/messages") && !isMessagesPath("/docs"))
    assert.equal(mainClassForPath("/messages/work"), "w-full")
    assert.equal(mainClassForPath("/schedule"), "max-w-7xl mx-auto px-6 py-8")
  })
  it("/docs와 하위 경로는 max-w-7xl 제한 없이 가로 전체 폭을 사용한다", () => {
    assert.equal(mainClassForPath("/docs"), "w-full px-4 sm:px-6 py-6")
    assert.equal(mainClassForPath("/docs/developer/guide"), "w-full px-4 sm:px-6 py-6")
    assert.ok(!mainClassForPath("/docs").includes("max-w-7xl"))
    assert.equal(mainClassForPath("/docs-other"), "max-w-7xl mx-auto px-6 py-8")
    assert.equal(mainClassForPath("/decisions"), "max-w-7xl mx-auto px-6 py-8")
    assert.equal(mainClassForPath("/work"), "max-w-7xl mx-auto px-6 py-8")
    assert.equal(mainClassForPath(null), "max-w-7xl mx-auto px-6 py-8")
  })
  it("상단 내비게이션과 개발자 바에는 /skills 링크를 노출하지 않는다", () => {
    assert.ok(!TOP_NAV_TABS.some((t) => t.href === "/skills"))
    assert.ok(Array.isArray(DEV_NAV_LINKS) && DEV_NAV_LINKS.length > 0)
    assert.ok(!DEV_NAV_LINKS.some((l) => l.href === "/skills"))
    assert.ok(DEV_NAV_LINKS.some((l) => l.href === "/settings"))
    const navSrc = readFileSync(new URL("./Nav.tsx", import.meta.url), "utf8")
    assert.ok(!navSrc.includes('href="/skills"'), "Nav.tsx must not render a direct /skills link in the top bar")
  })
  it("settingsMenuNavLinks는 그룹·문서·일정·결정·작업과 조건부 Matrix 대화 링크를 반환한다", () => {
    const koLinks = settingsMenuNavLinks(true, false, "ko")
    assert.deepEqual(
      koLinks.map((l) => [l.id, l.href, l.label]),
      [
        ["groups", "/messages/groups", "그룹 관리"],
        ["docs", "/docs", "문서"],
        ["schedule", "/schedule", "일정"],
        ["decisions", "/decisions", "결정"],
        ["work", "/work", "작업"],
        ["external-agents", "/settings/external-agents", "외부 에이전트"],
      ],
    )
    const withAx = settingsMenuNavLinks(false, true, "en")
    assert.deepEqual(
      withAx.map((l) => [l.id, l.href, l.label, Boolean(l.disabled)]),
      [
        ["groups", "/messages/groups", "Groups", false],
        ["docs", "/docs", "Docs", false],
        ["schedule", "/schedule", "Schedule", false],
        ["decisions", "/decisions", "Decisions", false],
        ["work", "/work", "Work", true],
        ["external-agents", "/settings/external-agents", "External Agents", false],
        ["ax-messenger", "/ax/messenger", "Matrix Chat", false],
      ],
    )
  })
})
