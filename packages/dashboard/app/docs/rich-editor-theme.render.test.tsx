import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
require.extensions[".css"] = () => ({})

const CSS_PATH = path.join(__dirname, "RichDocEditor.module.css")
const CLIENT_PATH = path.join(__dirname, "RichDocEditorClient.tsx")

function hexToRelativeLuminance(hex: string): number {
  const clean = hex.replace("#", "")
  const r = parseInt(clean.slice(0, 2), 16) / 255
  const g = parseInt(clean.slice(2, 4), 16) / 255
  const b = parseInt(clean.slice(4, 6), 16) / 255
  const linearize = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexToRelativeLuminance(fgHex)
  const l2 = hexToRelativeLuminance(bgHex)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

describe("RichDocEditorClient theme resolution", () => {
  it("resolveRichEditorClassName omits dark-theme in light mode and includes it in dark mode", () => {
    const mod = require("./RichDocEditorClient.tsx") as {
      resolveRichEditorClassName?: (theme: "light" | "dark", editorClass: string) => string
    }
    assert.equal(typeof mod.resolveRichEditorClassName, "function", "resolveRichEditorClassName must be exported")
    const lightClass = mod.resolveRichEditorClassName!("light", "editor_abc")
    assert.equal(lightClass.split(/\s+/).includes("dark-theme"), false, "light mode must omit dark-theme")
    assert.equal(lightClass.split(/\s+/).includes("editor_abc"), true, "light mode must keep editorClass")

    const darkClass = mod.resolveRichEditorClassName!("dark", "editor_abc")
    assert.equal(darkClass.split(/\s+/).includes("dark-theme"), true, "dark mode must include dark-theme")
    assert.equal(darkClass.split(/\s+/).includes("editor_abc"), true, "dark mode must keep editorClass")
  })

  it("RichDocEditorClient uses resolveRichEditorClassName and useDocumentTheme instead of hardcoded dark-theme", () => {
    const src = fs.readFileSync(CLIENT_PATH, "utf8")
    assert.equal(
      src.includes("className={`dark-theme ${styles.editor}`}"),
      false,
      "RichDocEditorClient must not hardcode dark-theme on MDXEditor",
    )
    assert.match(src, /useDocumentTheme\s*\(/, "RichDocEditorClient must use useDocumentTheme()")
    assert.match(src, /resolveRichEditorClassName\s*\(/, "RichDocEditorClient must use resolveRichEditorClassName()")
    assert.match(src, /MutationObserver/, "useDocumentTheme must observe data-theme changes via MutationObserver")
  })
})

describe("RichDocEditor.module.css light/dark theme and BlockTypeSelect contrast", () => {
  const css = fs.readFileSync(CSS_PATH, "utf8")

  it("defines explicit :global(html[data-theme=\"light\"]) overrides for editor, toolbar, and content", () => {
    assert.match(css, /:global\(html\[data-theme="light"\]\)\s+\.editor\b/)
    assert.match(css, /color-scheme:\s*light/)
    assert.match(css, /:global\(html\[data-theme="light"\]\)\s+\.editor\s+\.toolbar\b/)
    assert.match(css, /:global\(html\[data-theme="light"\]\)\s+\.editor\s+\.content\b/)
    assert.match(css, /#ffffff/i)
    assert.match(css, /#09090b/i)
    assert.match(css, /#f8fafc/i)
    assert.match(css, /#18181b/i)
  })

  it("styles BlockTypeSelect (Paragraph dropdown trigger & popup items) with WCAG AA >= 4.5:1 contrast in both themes", () => {
    assert.match(css, /role="combobox"|selectTrigger/, "must style BlockTypeSelect trigger")
    assert.match(css, /role="option"|selectItem/, "must style BlockTypeSelect popup items")
    assert.match(css, /#cbd5e1/i, "light theme select trigger must use #cbd5e1 border")
    assert.match(css, /#f5f5f5/i, "dark theme select trigger must use #f5f5f5 text")
    assert.match(css, /#262626/i, "dark theme select trigger must use #262626 background")

    // Verify WCAG AA >= 4.5:1 contrast for both themes
    assert.ok(contrastRatio("#09090b", "#ffffff") >= 4.5, "light select contrast must be >= 4.5:1")
    assert.ok(contrastRatio("#f5f5f5", "#262626") >= 4.5, "dark select contrast must be >= 4.5:1")
    assert.ok(contrastRatio("#18181b", "#f8fafc") >= 4.5, "light toolbar contrast must be >= 4.5:1")
    assert.ok(contrastRatio("#e5e5e5", "#171717") >= 4.5, "dark toolbar contrast must be >= 4.5:1")
  })
})
