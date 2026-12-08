import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  safeDisplayName,
  saveWorkspaceDisplayName,
  getWorkspaceSettingsSnapshot,
} from "../workspace-settings.js"

let tmp: string
let root: string
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ws-settings-"))
  root = path.join(tmp, "root")
  fs.mkdirSync(root)
  fs.writeFileSync(
    path.join(root, "adk.json"),
    JSON.stringify({ id: "x", name: "Base Name", extra: { a: 1 } }, null, 2),
  )
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe("safeDisplayName read priority", () => {
  it("falls back to adk.json name, then default", () => {
    expect(safeDisplayName(root, { env: {} })).toBe("Base Name")
    fs.rmSync(path.join(root, "adk.json"))
    expect(safeDisplayName(root, { env: {} })).toBe("NAIA Team")
  })
  it("env beats adk.json; override file beats env", () => {
    const env = { NAIA_ADK_DISPLAY_NAME: "Env Name" }
    expect(safeDisplayName(root, { env })).toBe("Env Name")
    const overrideFile = path.join(tmp, "ov.json")
    fs.writeFileSync(overrideFile, JSON.stringify({ displayName: "Override Name" }))
    expect(safeDisplayName(root, { env, overrideFile })).toBe("Override Name")
  })
  it("invalid override value is ignored", () => {
    const overrideFile = path.join(tmp, "ov.json")
    fs.writeFileSync(overrideFile, JSON.stringify({ displayName: "  " }))
    expect(safeDisplayName(root, { env: {}, overrideFile })).toBe("Base Name")
  })
  it("snapshot exposes source and editable", () => {
    expect(getWorkspaceSettingsSnapshot(root, { env: {} })).toMatchObject({
      workspaceDisplayName: "Base Name",
      displayNameSource: "adk-json",
      displayNameEditable: true,
    })
    expect(
      getWorkspaceSettingsSnapshot(root, { env: { NAIA_ADK_DISPLAY_NAME: "E" } }),
    ).toMatchObject({ displayNameSource: "env", displayNameEditable: false })
    fs.rmSync(path.join(root, "adk.json"))
    expect(getWorkspaceSettingsSnapshot(root, { env: {} })).toMatchObject({
      displayNameSource: "default",
      workspaceDisplayName: "NAIA Team",
    })
    const overrideFile = path.join(tmp, "ov.json")
    fs.writeFileSync(overrideFile, JSON.stringify({ displayName: "O" }))
    expect(getWorkspaceSettingsSnapshot(root, { env: {}, overrideFile })).toMatchObject({
      displayNameSource: "override-file",
      displayNameEditable: true,
    })
  })
})

describe("saveWorkspaceDisplayName", () => {
  it("updates adk.json name preserving other fields (trimmed)", () => {
    const r = saveWorkspaceDisplayName(root, "  New Name  ", { env: {} })
    expect(r).toEqual({ workspaceDisplayName: "New Name", displayNameSource: "adk-json" })
    const j = JSON.parse(fs.readFileSync(path.join(root, "adk.json"), "utf-8"))
    expect(j).toEqual({ id: "x", name: "New Name", extra: { a: 1 } })
    expect(fs.readdirSync(root).filter((f) => f.includes(".tmp"))).toEqual([])
  })
  it("writes override file when configured via env or opts, leaving adk.json alone", () => {
    const overrideFile = path.join(tmp, "ov.json")
    const before = fs.readFileSync(path.join(root, "adk.json"), "utf-8")
    const r = saveWorkspaceDisplayName(root, "Ov", {
      env: { NAIA_WORKSPACE_SETTINGS_OVERRIDE_FILE: overrideFile },
    })
    expect(r.displayNameSource).toBe("override-file")
    expect(JSON.parse(fs.readFileSync(overrideFile, "utf-8"))).toEqual({ displayName: "Ov" })
    expect(fs.readFileSync(path.join(root, "adk.json"), "utf-8")).toBe(before)
    saveWorkspaceDisplayName(root, "Ov2", { env: {}, overrideFile })
    expect(JSON.parse(fs.readFileSync(overrideFile, "utf-8"))).toEqual({ displayName: "Ov2" })
    expect([0o640, 0o644]).toContain(fs.statSync(overrideFile).mode & 0o777)
  })
  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["NUL", "a\0b"],
    ["CR", "a\rb"],
    ["LF", "a\nb"],
    ["too long", "x".repeat(81)],
    ["non-string", 42 as unknown as string],
  ])("rejects %s", (_n, v) => {
    const before = fs.readFileSync(path.join(root, "adk.json"), "utf-8")
    expect(() => saveWorkspaceDisplayName(root, v, { env: {} })).toThrow()
    expect(fs.readFileSync(path.join(root, "adk.json"), "utf-8")).toBe(before)
  })
  it("accepts exactly 80 chars", () => {
    expect(saveWorkspaceDisplayName(root, "x".repeat(80), { env: {} }).workspaceDisplayName).toHaveLength(80)
  })
  it("rejects adk.json symlink escaping root", () => {
    const outside = path.join(tmp, "outside.json")
    fs.writeFileSync(outside, JSON.stringify({ name: "Outside" }))
    fs.rmSync(path.join(root, "adk.json"))
    fs.symlinkSync(outside, path.join(root, "adk.json"))
    expect(() => saveWorkspaceDisplayName(root, "Hack", { env: {} })).toThrow()
    expect(JSON.parse(fs.readFileSync(outside, "utf-8")).name).toBe("Outside")
  })
  it("rejects symlinked override file", () => {
    const real = path.join(tmp, "real.json")
    fs.writeFileSync(real, "{}")
    const link = path.join(tmp, "ov.json")
    fs.symlinkSync(real, link)
    expect(() => saveWorkspaceDisplayName(root, "Hack", { env: {}, overrideFile: link })).toThrow()
    expect(fs.readFileSync(real, "utf-8")).toBe("{}")
  })
})

describe("malformed override file signal (#4)", () => {
  it("warns when a configured override file exists but cannot be parsed, and still falls through", () => {
    const overrideFile = path.join(tmp, "bad.json")
    fs.writeFileSync(overrideFile, "{not json")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(safeDisplayName(root, { env: {}, overrideFile })).toBe("Base Name")
      expect(warn).toHaveBeenCalled()
      expect(String(warn.mock.calls[0][0])).toContain("override")
    } finally {
      warn.mockRestore()
    }
  })
  it("does not warn when the override file is simply absent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      safeDisplayName(root, { env: {}, overrideFile: path.join(tmp, "missing.json") })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
