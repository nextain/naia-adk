import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { I18nProvider } from "../i18n/provider"
import {
  DEFAULT_WORKSPACE_SCHEDULE_LAYERS,
  WORKSPACE_SCHEDULE_LAYERS_STORAGE_KEY,
  WorkspaceDrawer,
  classifyWorkspaceScheduleKind,
  filterAndSortWorkspaceSchedule,
  filterWorkspaceScheduleByLayers,
  normalizeWorkspaceScheduleLayers,
  readStoredWorkspaceScheduleLayers,
  writeStoredWorkspaceScheduleLayers,
  type WorkspaceScheduleItem,
} from "./WorkspaceDrawer"

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
  }
}

const personal = (id: string, title: string): WorkspaceScheduleItem => ({
  id,
  title,
  startDate: "2026-12-06",
  layer: "personal",
})
const milestone = (id: string, title: string): WorkspaceScheduleItem => ({
  id,
  title,
  startDate: "2026-12-06",
  kind: "milestone",
})
const agent = (id: string, title: string): WorkspaceScheduleItem => ({
  id,
  title,
  startDate: "2026-12-06",
  layer: "agent",
})
const company = (id: string, title: string): WorkspaceScheduleItem => ({
  id,
  title,
  startDate: "2026-12-06",
  category: "company",
})

const mixed: WorkspaceScheduleItem[] = [
  company("c1", "전사 워크숍"),
  personal("p1", "치과 검진"),
  agent("a1", "에이전트 야간 점검"),
  milestone("m1", "v2 출시 마일스톤"),
]

describe("Workspace 일정 층 기본값 (개인일정만 ON)", () => {
  it("기본 층은 개인만 ON, 마일스톤+에이전트+그룹 OFF 이다", () => {
    assert.deepEqual(DEFAULT_WORKSPACE_SCHEDULE_LAYERS, {
      personal: true,
      milestone: false,
      agent: false,
      group: false,
    })
  })

  it("저장소가 비었거나 깨지면 기본 층으로 돌아가고 SSR 에서도 예외 없이 동작한다", () => {
    assert.deepEqual(readStoredWorkspaceScheduleLayers(memoryStorage()), DEFAULT_WORKSPACE_SCHEDULE_LAYERS)
    assert.deepEqual(readStoredWorkspaceScheduleLayers(null), DEFAULT_WORKSPACE_SCHEDULE_LAYERS)
    const throwing = {
      getItem: () => {
        throw new Error("storage disabled")
      },
      setItem: () => {
        throw new Error("storage disabled")
      },
    }
    assert.deepEqual(readStoredWorkspaceScheduleLayers(throwing), DEFAULT_WORKSPACE_SCHEDULE_LAYERS)
    assert.doesNotThrow(() =>
      writeStoredWorkspaceScheduleLayers({ personal: false, milestone: false, agent: true, group: true }, throwing),
    )
  })

  it("수동 토글은 버전 키에 저장되고 다시 읽힌다", () => {
    const store = memoryStorage()
    writeStoredWorkspaceScheduleLayers({ personal: true, milestone: false, agent: true, group: false }, store)
    assert.equal(store.getItem(WORKSPACE_SCHEDULE_LAYERS_STORAGE_KEY), JSON.stringify({ personal: true, milestone: false, agent: true, group: false }))
    assert.deepEqual(readStoredWorkspaceScheduleLayers(store), {
      personal: true,
      milestone: false,
      agent: true,
      group: false,
    })
  })

  it("classifyWorkspaceScheduleKind 는 개인·마일스톤·에이전트·회사(그룹)를 구분한다", () => {
    assert.equal(classifyWorkspaceScheduleKind(personal("p", "t")), "personal")
    assert.equal(classifyWorkspaceScheduleKind(milestone("m", "t")), "milestone")
    assert.equal(classifyWorkspaceScheduleKind(agent("a", "t")), "agent")
    assert.equal(classifyWorkspaceScheduleKind(company("c", "t")), "company")
  })

  it("normalize 는 빠진 키를 기본값으로 채운다", () => {
    assert.deepEqual(normalizeWorkspaceScheduleLayers({ personal: false }), {
      personal: false,
      milestone: false,
      agent: false,
      group: false,
    })
    assert.deepEqual(normalizeWorkspaceScheduleLayers(null), DEFAULT_WORKSPACE_SCHEDULE_LAYERS)
  })

  it("기본 층에서는 개인만 보이고 마일스톤·에이전트·회사(그룹)는 숨겨진다", () => {
    const visible = filterWorkspaceScheduleByLayers(mixed)
    assert.deepEqual(
      visible.map((x) => x.id),
      ["p1"],
    )
  })

  it("에이전트·그룹·마일스톤·개인 토글 ON/OFF 가 즉시 반영된다", () => {
    assert.deepEqual(
      filterWorkspaceScheduleByLayers(mixed, { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS, agent: true }).map((x) => x.id),
      ["p1", "a1"],
    )
    assert.deepEqual(
      filterWorkspaceScheduleByLayers(mixed, { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS, group: true }).map((x) => x.id),
      ["p1", "c1"],
    )
    assert.deepEqual(
      filterWorkspaceScheduleByLayers(mixed, { ...DEFAULT_WORKSPACE_SCHEDULE_LAYERS, milestone: true }).map((x) => x.id),
      ["p1", "m1"],
    )
    assert.deepEqual(
      filterWorkspaceScheduleByLayers(mixed, { personal: false, milestone: false, agent: true, group: true }).map(
        (x) => x.id,
      ),
      ["a1", "c1"],
    )
    assert.deepEqual(
      filterWorkspaceScheduleByLayers(mixed, { personal: true, milestone: true, agent: true, group: true }).map(
        (x) => x.id,
      ),
      ["p1", "a1", "m1", "c1"],
    )
    assert.deepEqual(filterWorkspaceScheduleByLayers(mixed, { personal: false, milestone: false, agent: false, group: false }), [])
  })

  it("기존 filterAndSortWorkspaceSchedule(\"all\") 호환이 유지된다", () => {
    assert.deepEqual(
      filterAndSortWorkspaceSchedule(mixed, "all").map((x) => x.id),
      ["p1", "a1", "m1", "c1"],
    )
    assert.deepEqual(
      filterAndSortWorkspaceSchedule(mixed, "personal").map((x) => x.id),
      ["p1"],
    )
  })

  it("SSR 첫 렌더는 개인 칩만 ON, 마일스톤·에이전트+그룹 OFF, 전체 OFF 이고 마일스톤·회사 항목이 숨겨진다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialSelectedCalDate="2026-12-06"
          initialData={{ schedule: mixed }}
        />
      </I18nProvider>,
    )
    assert.ok(html.includes('data-testid="workspace-schedule-filter"'), "filter container must render")
    assert.ok(html.includes('data-testid="workspace-schedule-filter-milestone"'), "milestone chip must render")
    assert.match(html, /data-testid="workspace-schedule-filter-personal"[^>]*aria-pressed="true"/)
    assert.match(html, /data-testid="workspace-schedule-filter-milestone"[^>]*aria-pressed="false"/)
    assert.match(html, /data-testid="workspace-schedule-filter-agent"[^>]*aria-pressed="false"/)
    assert.match(html, /data-testid="workspace-schedule-filter-group"[^>]*aria-pressed="false"/)
    assert.match(html, /data-testid="workspace-schedule-filter-all"[^>]*aria-pressed="false"/)
    assert.ok(html.includes("치과 검진"), "personal item must render by default")
    assert.ok(!html.includes("v2 출시 마일스톤"), "milestone item must be hidden by default")
    assert.ok(!html.includes("전사 워크숍"), "company item must be hidden by default")
    assert.ok(!html.includes("에이전트 야간 점검"), "agent item must be hidden by default")
  })

  it("initialScheduleLayers 전체 ON 이면 네 항목이 모두 보인다", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="ko">
        <WorkspaceDrawer
          tab="schedule"
          onTabChange={() => {}}
          onClose={() => {}}
          initialSelectedCalDate="2026-12-06"
          initialScheduleLayers={{ personal: true, milestone: true, agent: true, group: true }}
          initialData={{ schedule: mixed }}
        />
      </I18nProvider>,
    )
    assert.match(html, /data-testid="workspace-schedule-filter-all"[^>]*aria-pressed="true"/)
    for (const title of ["치과 검진", "v2 출시 마일스톤", "전사 워크숍", "에이전트 야간 점검"]) {
      assert.ok(html.includes(title), `${title} must render when all layers are ON`)
    }
  })
})
