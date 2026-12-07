// Safe remark plugin that converts only standalone `<br>`, `<br/>`, `<br />` HTML nodes
// in mdast into `{ type: "break" }` nodes without enabling `rehype-raw`.
// `code`, `inlineCode`, and all non-`<br>` HTML tags remain untouched.

interface MdastNode {
  type: string
  value?: unknown
  children?: MdastNode[]
}

const SAFE_BR_RE = /^<br\s*\/?>$/i

function transform(node: MdastNode): void {
  if (node.type === "code" || node.type === "inlineCode") return
  if (!Array.isArray(node.children)) return

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]
    if (!child || typeof child !== "object") continue
    if (child.type === "html" && typeof child.value === "string" && SAFE_BR_RE.test(child.value.trim())) {
      node.children[i] = { type: "break" }
    } else {
      transform(child)
    }
  }
}

export function remarkSafeBr() {
  return (tree: MdastNode) => {
    transform(tree)
  }
}
