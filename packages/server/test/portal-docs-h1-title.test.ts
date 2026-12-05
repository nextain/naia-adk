import { describe, it, expect, afterEach, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

vi.mock("web-push", () => ({
  default: {},
  setVapidDetails: () => {},
  sendNotification: async () => {},
}))

import * as portalMod from "../src/routes/portal.js"

const tmpDirs: string[] = []

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "portal-docs-h1-title-"))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("portal docs H1 / frontmatter title extraction", () => {
  it("extracts Korean H1 title for English markdown filename in buildTree()", () => {
    const dir = makeTmpDir()
    fs.writeFileSync(
      path.join(dir, "28-short-u-links.md"),
      "# 사내 단축 URL 운영 가이드\n\n본문 내용입니다.\n",
      "utf8",
    )

    const tree = portalMod.buildTree(dir, "")
    const node = tree.find((n) => n.name === "28-short-u-links.md")
    expect(node).toBeDefined()
    expect(node?.title).toBe("사내 단축 URL 운영 가이드")
  })

  it("prefers YAML frontmatter title over body H1 heading", () => {
    const dir = makeTmpDir()
    fs.writeFileSync(
      path.join(dir, "deploy-approval.md"),
      [
        "---",
        'title: "배포 승인 절차"',
        "owner: ops",
        "---",
        "",
        "# 영문/다른 본문 제목",
        "",
        "내용",
      ].join("\n"),
      "utf8",
    )

    const tree = portalMod.buildTree(dir, "")
    const node = tree.find((n) => n.name === "deploy-approval.md")
    expect(node).toBeDefined()
    expect(node?.title).toBe("배포 승인 절차")
  })

  it("returns undefined title for markdown without H1 and for non-doc files (.png, .txt)", () => {
    const dir = makeTmpDir()
    fs.writeFileSync(path.join(dir, "no-heading.md"), "일반 본문만 있는 문서입니다.\n## 소제목만 있음\n", "utf8")
    fs.writeFileSync(path.join(dir, "notes.txt"), "# 텍스트 파일의 샵 줄\n", "utf8")
    fs.writeFileSync(path.join(dir, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    const tree = portalMod.buildTree(dir, "")
    const noHeading = tree.find((n) => n.name === "no-heading.md")
    const txtNode = tree.find((n) => n.name === "notes.txt")
    const pngNode = tree.find((n) => n.name === "diagram.png")

    expect(noHeading).toBeDefined()
    expect(noHeading?.title).toBeUndefined()
    expect(txtNode).toBeDefined()
    expect(txtNode?.title).toBeUndefined()
    expect(pngNode).toBeDefined()
    expect(pngNode?.title).toBeUndefined()
  })

  it("strips inline markdown formatting (backticks, bold, links) and trims to 120 chars", () => {
    const extract = (portalMod as unknown as {
      extractMarkdownTitleFromBuffer?: (text: string) => string | undefined
    }).extractMarkdownTitleFromBuffer
    expect(typeof extract).toBe("function")

    const cleaned = extract!("# **`portal.ts`** [단축 링크](https://example.com) 운영 가이드\n")
    expect(cleaned).toBe("portal.ts 단축 링크 운영 가이드")

    const longHeading = `# ${"가".repeat(150)}\n`
    const trimmed = extract!(longHeading)
    expect(trimmed).toBeDefined()
    expect(trimmed!.length).toBeLessThanOrEqual(120)
  })

  it("reads at most 2,048 bytes and never throws on unreadable/missing files", () => {
    const readTitle = (portalMod as unknown as {
      readMarkdownTitle?: (realPath: string) => string | undefined
    }).readMarkdownTitle
    expect(typeof readTitle).toBe("function")

    const dir = makeTmpDir()
    const lateH1Path = path.join(dir, "late-h1.md")
    fs.writeFileSync(lateH1Path, `${"a".repeat(2500)}\n# 2048바이트 이후 제목\n`, "utf8")
    expect(readTitle!(lateH1Path)).toBeUndefined()

    expect(readTitle!(path.join(dir, "does-not-exist.md"))).toBeUndefined()
  })
})
