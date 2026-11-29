import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const dir = fileURLToPath(new URL(".", import.meta.url))
const FORBIDDEN = [
  /^next(\/|$)/,
  /^node:/,
  /^@mdxeditor(\/|$)/,
  /^lexical(\/|$)/,
  /^@lexical(\/|$)/,
  /^lucide-react(\/|$)/,
  /^@radix-ui(\/|$)/,
]

function sources(root: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, e.name)
    if (e.isDirectory()) out.push(...sources(p))
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

/** Follow relative imports so shared modules reached from embed are also checked. */
function specifiers(src: string): string[] {
  const re = /(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g
  const out: string[] = []
  for (let m; (m = re.exec(src)); ) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

describe("embed import boundary", () => {
  it("has embed sources", () => {
    assert.ok(sources(dir).length >= 4)
  })
  it("app/embed/** has no next/node/mdxeditor/lexical imports or :3141 fetch", () => {
    for (const file of sources(dir)) {
      const src = readFileSync(file, "utf8")
      for (const spec of specifiers(src)) {
        assert.ok(!FORBIDDEN.some((r) => r.test(spec)), `${file}: forbidden import ${spec}`)
      }
      assert.ok(!/:3141/.test(src), `${file}: hardcoded :3141`)
    }
  })
  it("transitive relative imports from embed stay Next-free", () => {
    const seen = new Set<string>()
    const walk = (file: string) => {
      if (seen.has(file)) return
      seen.add(file)
      const src = readFileSync(file, "utf8")
      for (const spec of specifiers(src)) {
        assert.ok(!FORBIDDEN.some((r) => r.test(spec)), `${file}: forbidden import ${spec}`)
        if (spec.startsWith(".")) {
          const target = join(file, "..", spec)
          for (const cand of [target, `${target}.ts`, `${target}.tsx`]) {
            try { readFileSync(cand); walk(cand); break } catch { /* try next */ }
          }
        }
      }
    }
    for (const f of sources(dir)) walk(f)
    assert.ok(seen.size > 4)
  })
})
