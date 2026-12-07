// Safe remark plugin that:
// 1. Converts standalone `<br>`, `<br/>`, `<br />` HTML nodes into `{ type: "break" }` without `rehype-raw`.
// 2. Trims unbalanced `)` and trailing CJK/Hangul particles from GFM autolink literals
//    (e.g. `(https://ax.nextain.io/d/4e3b56)과` -> link `https://ax.nextain.io/d/4e3b56` + text `)과`).
// `code`, `inlineCode`, explicit `[label](url)` links, and non-`<br>` HTML tags remain untouched.

interface MdastNode {
  type: string
  value?: unknown
  url?: unknown
  children?: MdastNode[]
}

const SAFE_BR_RE = /^<br\s*\/?>$/i
const URL_START_RE = /^https?:\/\//i
const CJK_CHAR_RE = /[\u1100-\u11ff\u3000-\u303f\u3040-\u30ff\u3130-\u318f\u4e00-\u9fff\uac00-\ud7af]/

function splitAutolinkBoundary(raw: string): { cleanUrl: string; trailing: string } | null {
  if (!URL_START_RE.test(raw)) return null
  let parenDepth = 0
  let cut = raw.length
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === "(") {
      parenDepth += 1
    } else if (ch === ")") {
      if (parenDepth === 0) {
        cut = i
        break
      }
      parenDepth -= 1
    } else if (CJK_CHAR_RE.test(ch)) {
      cut = i
      break
    }
  }
  while (cut > 0 && /[.,;:!?'"\]}>)]/.test(raw[cut - 1])) {
    if (raw[cut - 1] === ")") {
      const openCount = (raw.slice(0, cut).match(/\(/g) || []).length
      const closeCount = (raw.slice(0, cut).match(/\)/g) || []).length
      if (closeCount <= openCount) break
    }
    cut -= 1
  }
  if (cut >= raw.length || cut <= 8) return null
  const cleanUrl = raw.slice(0, cut)
  if (!URL_START_RE.test(cleanUrl)) return null
  return { cleanUrl, trailing: raw.slice(cut) }
}

function isAutolinkLiteral(node: MdastNode): string | null {
  if (node.type !== "link" || typeof node.url !== "string") return null
  if (!Array.isArray(node.children) || node.children.length !== 1) return null
  const only = node.children[0]
  if (!only || only.type !== "text" || typeof only.value !== "string") return null
  const text = only.value
  if (!URL_START_RE.test(text)) return null
  let decodedUrl = node.url
  try {
    decodedUrl = decodeURI(node.url)
  } catch {
    // keep raw url
  }
  if (node.url !== text && decodedUrl !== text) return null
  return text
}

function transform(node: MdastNode): void {
  if (node.type === "code" || node.type === "inlineCode") return
  if (!Array.isArray(node.children)) return

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]
    if (!child || typeof child !== "object") continue
    if (child.type === "html" && typeof child.value === "string" && SAFE_BR_RE.test(child.value.trim())) {
      node.children[i] = { type: "break" }
      continue
    }
    const autoText = isAutolinkLiteral(child)
    if (autoText) {
      const split = splitAutolinkBoundary(autoText)
      if (split) {
        child.url = split.cleanUrl
        child.children = [{ type: "text", value: split.cleanUrl }]
        node.children.splice(i + 1, 0, { type: "text", value: split.trailing })
        i += 1
        continue
      }
    }
    transform(child)
  }
}

export function remarkSafeBr() {
  return (tree: MdastNode) => {
    transform(tree)
  }
}
