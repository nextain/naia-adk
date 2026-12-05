import assert from "node:assert/strict"
import { describe, it } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SettingsView, submitDisplayName } from "./settings-view.tsx"
import type { WorkspaceSettingsSnapshot } from "./settings-data.ts"
import { ko } from "../i18n/ko.ts"
import { en } from "../i18n/en.ts"

const snap: WorkspaceSettingsSnapshot = {
  workspaceDisplayName: "Team Space",
  displayNameSource: "adk-json",
  displayNameEditable: true,
  runners: [],
  tierProfile: {
    path: "config/tier-profile.json",
    sourcePath: "config/tier-profile.json",
    sourceKind: "workspace-default",
    examplePath: "config/tier-profile.example.json",
    exampleExists: false,
    status: "missing",
    priority: [],
    workerSteps: [],
    tiers: [],
  },
  reviewModels: {
    deployConfigPath: ".claude/deploy/config.json",
    deployConfigExists: false,
    reviewConfigPath: "naia-settings/review.json",
    reviewConfigExists: false,
    approvalGate: "CFG-",
    readOnly: true,
    overrideCount: 0,
    overrides: [],
    reviewerSlots: [],
    reviewerCount: 0,
    supportedRunners: [],
  },
  llm: {
    yamlPath: ".agents/context/llm-config.yaml",
    yamlExists: false,
    jsonPath: "naia-settings/llm.json",
    jsonExists: false,
    defaultProvider: "naia",
    gatewayUrlConfigured: false,
    providers: [],
    roleSlots: [],
  },
  configFiles: [],
}

describe("SettingsView workspace identity", () => {
  it("renders current name, source badge, input and save button (en)", () => {
    const html = renderToStaticMarkup(<SettingsView snapshot={snap} locale="en" />)
    assert.ok(html.includes("Team Space"))
    assert.ok(html.includes(en["settings.displayName.title"]))
    assert.ok(html.includes("adk-json"))
    assert.ok(html.includes('value="Team Space"'))
    assert.ok(html.includes(en["settings.displayName.save"]))
    assert.ok(html.includes('maxLength="80"') || html.includes('maxlength="80"'))
  })
  it("renders Korean labels", () => {
    const html = renderToStaticMarkup(<SettingsView snapshot={snap} locale="ko" />)
    assert.ok(html.includes(ko["settings.displayName.title"]))
    assert.notEqual(ko["settings.displayName.save"], en["settings.displayName.save"])
  })
  it("disables input when not editable", () => {
    const html = renderToStaticMarkup(
      <SettingsView snapshot={{ ...snap, displayNameSource: "env", displayNameEditable: false }} locale="en" />,
    )
    assert.ok(html.includes("disabled"))
    assert.ok(html.includes(en["settings.displayName.readOnly"]))
  })
  it("renders settings-skills-link to /skills in ko and en", () => {
    const koHtml = renderToStaticMarkup(<SettingsView snapshot={snap} locale="ko" />)
    assert.match(koHtml, /data-testid="settings-skills-link"/)
    assert.match(koHtml, /href="\/skills"/)
    assert.match(koHtml, /에이전트 스킬/)

    const enHtml = renderToStaticMarkup(<SettingsView snapshot={snap} locale="en" />)
    assert.match(enHtml, /data-testid="settings-skills-link"/)
    assert.match(enHtml, /href="\/skills"/)
    assert.match(enHtml, /Agent Skills/)
  })
})

describe("submitDisplayName interaction", () => {
  it("PATCHes the proxy route and reports success", async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ workspaceDisplayName: "N", displayNameSource: "adk-json" }), { status: 200 })
    }) as unknown as typeof fetch
    const r = await submitDisplayName(" N ", fetchImpl)
    assert.equal(calls[0].url, "/api/workspace/settings/display-name")
    assert.equal(calls[0].init.method, "PATCH")
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { displayName: "N" })
    assert.equal(r.ok, true)
  })
  it("reports error on 400/403/network failure", async () => {
    for (const status of [400, 403]) {
      const f = (async () => new Response("{}", { status })) as unknown as typeof fetch
      const r = await submitDisplayName("N", f)
      assert.equal(r.ok, false)
    }
    const boom = (async () => { throw new Error("net") }) as unknown as typeof fetch
    assert.equal((await submitDisplayName("N", boom)).ok, false)
    const never = (async () => { throw new Error("must not call") }) as unknown as typeof fetch
    assert.equal((await submitDisplayName("   ", never)).ok, false)
  })
})
