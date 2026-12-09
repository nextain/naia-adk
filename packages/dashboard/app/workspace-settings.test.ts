import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { DEFAULT_DISPLAY_NAME, getWorkspaceDisplayName, loadWorkspaceSettingsSnapshot } from "./workspace-settings.ts"

function mk(adk?: unknown): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "dash-ws-"))
  if (adk !== undefined) fs.writeFileSync(path.join(d, "adk.json"), JSON.stringify(adk))
  return d
}
const offline = (async () => { throw new Error("down") }) as unknown as typeof fetch

describe("dashboard fallback display name", () => {
  it("rejects control characters and >80 chars like core normalize (#2)", () => {
    assert.equal(getWorkspaceDisplayName(mk({ name: "a\nb" })), DEFAULT_DISPLAY_NAME)
    assert.equal(getWorkspaceDisplayName(mk({ name: "a\0b" })), DEFAULT_DISPLAY_NAME)
    assert.equal(getWorkspaceDisplayName(mk({ name: "x".repeat(81) })), DEFAULT_DISPLAY_NAME)
    assert.equal(getWorkspaceDisplayName(mk({ name: "  Ok  " })), "Ok")
  })
  it("offline snapshot reports source default when adk.json name absent (#3)", async () => {
    const s = await loadWorkspaceSettingsSnapshot(offline, mk())
    assert.equal(s.workspaceDisplayName, DEFAULT_DISPLAY_NAME)
    assert.equal(s.displayNameSource, "default")
    assert.equal(s.displayNameEditable, false)
    const t = await loadWorkspaceSettingsSnapshot(offline, mk({ name: "Team" }))
    assert.equal(t.displayNameSource, "adk-json")
    assert.equal(t.workspaceDisplayName, "Team")
  })
})
