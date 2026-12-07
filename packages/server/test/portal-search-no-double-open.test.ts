import { describe, it, expect, vi, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildTree } from "../src/routes/portal.js"

describe("portal buildTree skipTitles regression (no double-open in /api/portal/search)", () => {
  let tempDir: string

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "portal-skiptitles-"))
    fs.writeFileSync(path.join(tempDir, "guide.md"), "# Portal Search Guide\n\nBody text\n", "utf-8")
    fs.mkdirSync(path.join(tempDir, "nested"), { recursive: true })
    fs.writeFileSync(path.join(tempDir, "nested", "deep.md"), "# Deep Doc\n\nDetails\n", "utf-8")
  })

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it("reads markdown H1 titles by default", () => {
    const tree = buildTree(tempDir, "")
    const guide = tree.find((n) => n.name === "guide.md")
    expect(guide?.title).toBe("Portal Search Guide")
  })

  it("performs zero fs.openSync calls on markdown files when skipTitles is true", () => {
    const origOpenSync = fs.openSync
    const opened: string[] = []
    const spy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      if (typeof p === "string" && p.endsWith(".md")) opened.push(p)
      return origOpenSync(p, flags, mode)
    })
    try {
      const tree = (buildTree as (base: string, rel: string, opts?: { skipTitles?: boolean }) => ReturnType<typeof buildTree>)(
        tempDir,
        "",
        { skipTitles: true },
      )
      expect(opened).toEqual([])
      const guide = tree.find((n) => n.name === "guide.md")
      expect(guide).toBeDefined()
      expect(guide?.title).toBeUndefined()
      const nested = tree.find((n) => n.name === "nested")
      expect(nested?.children?.find((n) => n.name === "deep.md")).toBeDefined()
      expect(nested?.children?.find((n) => n.name === "deep.md")?.title).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })
})
