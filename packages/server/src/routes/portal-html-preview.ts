import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  PortalRbacError,
  verifiedAgentRoleFromRequest,
  verifiedHumanAccountFromRequest,
} from "../portal-rbac.js"

export interface HtmlPreviewRouteOptions {
  messengerTokensFile?: string
  previewsDir?: string
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/

const PREVIEW_CSP =
  "sandbox allow-scripts allow-modals allow-popups; default-src 'none'; " +
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; " +
  "font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net; " +
  "img-src data: blob: https:; media-src data: https:; " +
  "script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"

const INDEX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'"

function resolvePreviewsDir(app: any, opts?: HtmlPreviewRouteOptions): string {
  if (opts?.previewsDir) return opts.previewsDir
  if (process.env.NAIA_HTML_PREVIEWS_DIR) return process.env.NAIA_HTML_PREVIEWS_DIR
  const root = typeof app?.adkRoot === "string" && app.adkRoot ? app.adkRoot : process.cwd()
  const base = process.env.STATE_DIRECTORY || process.env.HOME || path.join(root, ".agents", "state")
  return path.join(base, "html-previews")
}

function realBaseDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

function insideBase(baseReal: string, target: string): string | null {
  const resolved = path.resolve(target)
  if (resolved === baseReal || resolved.startsWith(baseReal + path.sep)) return resolved
  return null
}

function slugDir(baseReal: string, slug: string): string | null {
  return insideBase(baseReal, path.join(baseReal, slug))
}

function resolveCaller(req: FastifyRequest, tokensFile?: string): string | null {
  const human = verifiedHumanAccountFromRequest(req)
  if (human) return `human:${human}`
  if (req.headers["x-ax-agent-token"] !== undefined) {
    const role = verifiedAgentRoleFromRequest(req, tokensFile)
    if (role) return `agent:${role}`
    return null
  }
  return null
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function atomicWriteFile(filePath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`
  fs.writeFileSync(tmp, data)
  try {
    fs.renameSync(tmp, filePath)
  } catch {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw new Error("atomic write failed")
  }
}

interface PreviewMeta {
  slug: string
  title: string
  author: string
  bytes: number
  sha256: string
  updatedAt: string
}

function readMetaIfValid(baseReal: string, slug: string): PreviewMeta | null {
  const dir = slugDir(baseReal, slug)
  if (!dir) return null
  try {
    const st = fs.lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return null
    if (fs.realpathSync(dir) !== dir) return null
  } catch {
    return null
  }
  const metaPath = path.join(dir, "meta.json")
  try {
    const st = fs.lstatSync(metaPath)
    if (!st.isFile() || st.isSymbolicLink()) return null
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<PreviewMeta>
    if (
      typeof parsed.slug !== "string" ||
      parsed.slug !== slug ||
      typeof parsed.title !== "string" ||
      typeof parsed.author !== "string" ||
      typeof parsed.bytes !== "number" ||
      typeof parsed.sha256 !== "string" ||
      typeof parsed.updatedAt !== "string"
    ) {
      return null
    }
    return parsed as PreviewMeta
  } catch {
    return null
  }
}

export const portalHtmlPreviewRoutes: FastifyPluginCallback<HtmlPreviewRouteOptions> = (app, opts, done) => {
  const previewsDir = () => resolvePreviewsDir(app, opts)

  const authenticate = (req: FastifyRequest, reply: FastifyReply): string | null => {
    try {
      const caller = resolveCaller(req, opts?.messengerTokensFile)
      if (!caller) {
        reply.code(401).send({ error: "Unauthorized" })
        return null
      }
      return caller
    } catch (err) {
      if (err instanceof PortalRbacError) {
        reply.code(err.statusCode).send({ error: err.message })
        return null
      }
      throw err
    }
  }

  app.post("/", { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const caller = authenticate(req, reply)
    if (!caller) return
    const body = (req.body ?? {}) as Record<string, unknown>
    const { slug, title, html } = body as { slug?: unknown; title?: unknown; html?: unknown }
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
      return reply.code(400).send({ error: "Invalid slug" })
    }
    if (typeof html !== "string" || html.trim().length === 0) {
      return reply.code(400).send({ error: "Invalid html" })
    }
    if (Buffer.byteLength(html, "utf8") > 15 * 1024 * 1024) {
      return reply.code(400).send({ error: "HTML too large" })
    }
    const cleanTitle =
      typeof title === "string" && title.trim()
        ? title.trim().slice(0, 200)
        : slug
    let baseReal: string
    try {
      baseReal = realBaseDir(previewsDir())
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    const dir = slugDir(baseReal, slug)
    if (!dir) return reply.code(400).send({ error: "Invalid slug" })
    try {
      const dirSt = fs.existsSync(dir) ? fs.lstatSync(dir) : null
      if (dirSt && dirSt.isSymbolicLink()) {
        return reply.code(400).send({ error: "Invalid slug" })
      }
      fs.mkdirSync(dir, { recursive: true })
      if (fs.realpathSync(dir) !== dir) {
        return reply.code(400).send({ error: "Invalid slug" })
      }
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    const bytes = Buffer.byteLength(html, "utf8")
    const sha256 = crypto.createHash("sha256").update(html, "utf8").digest("hex")
    const updatedAt = new Date().toISOString()
    const meta: PreviewMeta = { slug, title: cleanTitle, author: caller, bytes, sha256, updatedAt }
    try {
      atomicWriteFile(path.join(dir, "index.html"), html)
      atomicWriteFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2))
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    return reply.code(200).send({
      ok: true,
      slug,
      title: cleanTitle,
      author: caller,
      bytes,
      sha256,
      updatedAt,
      path: `/preview/${slug}`,
      url: `https://ax.nextain.io/preview/${slug}`,
    })
  })

  app.get("/", async (req, reply) => {
    const caller = authenticate(req, reply)
    if (!caller) return
    let baseReal: string
    try {
      baseReal = realBaseDir(previewsDir())
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    let names: string[] = []
    try {
      names = fs.readdirSync(baseReal)
    } catch {
      names = []
    }
    const previews: PreviewMeta[] = []
    for (const name of names) {
      if (!SLUG_RE.test(name)) continue
      const meta = readMetaIfValid(baseReal, name)
      if (meta) previews.push(meta)
    }
    previews.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    const query = (req.query ?? {}) as Record<string, unknown>
    const wantsJson = query.format === "json" || !String(req.headers.accept || "").includes("text/html")
    if (!wantsJson) {
      const items = previews
        .map((p) => {
          const kb = (p.bytes / 1024).toFixed(1)
          return (
            `<li><a href="/preview/${escapeHtml(p.slug)}">${escapeHtml(p.title)}</a> ` +
            `<span>/preview/${escapeHtml(p.slug)} · ${escapeHtml(p.author)} · ${escapeHtml(p.updatedAt)} · ${escapeHtml(kb)} KB</span></li>`
          )
        })
        .join("\n")
      const page =
        `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">` +
        `<title>HTML 미리보기</title></head><body>` +
        `<h1>HTML 미리보기</h1>` +
        (previews.length === 0 ? `<p>등록된 미리보기가 없습니다.</p>` : `<ul>\n${items}\n</ul>`) +
        `</body></html>`
      return reply
        .code(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", INDEX_CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-store")
        .send(page)
    }
    return reply.code(200).send({ ok: true, previews })
  })

  app.get("/:slug", async (req, reply) => {
    const caller = authenticate(req, reply)
    if (!caller) return
    const { slug } = req.params as { slug: string }
    if (!SLUG_RE.test(slug)) return reply.code(400).send({ error: "Invalid slug" })
    let baseReal: string
    try {
      baseReal = realBaseDir(previewsDir())
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    const dir = slugDir(baseReal, slug)
    if (!dir) return reply.code(400).send({ error: "Invalid slug" })
    const filePath = path.join(dir, "index.html")
    let realFile: string
    try {
      const st = fs.lstatSync(filePath)
      if (!st.isFile() || st.isSymbolicLink()) return reply.code(404).send({ error: "Not found" })
      realFile = fs.realpathSync(filePath)
      if (realFile !== filePath) return reply.code(404).send({ error: "Not found" })
    } catch {
      return reply.code(404).send({ error: "Not found" })
    }
    let html: string
    try {
      html = fs.readFileSync(realFile, "utf8")
    } catch {
      return reply.code(404).send({ error: "Not found" })
    }
    return reply
      .code(200)
      .header("Content-Type", "text/html; charset=utf-8")
      .header("Content-Security-Policy", PREVIEW_CSP)
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("Cache-Control", "private, no-store")
      .send(html)
  })

  app.delete("/:slug", async (req, reply) => {
    const caller = authenticate(req, reply)
    if (!caller) return
    const { slug } = req.params as { slug: string }
    if (!SLUG_RE.test(slug)) return reply.code(400).send({ error: "Invalid slug" })
    let baseReal: string
    try {
      baseReal = realBaseDir(previewsDir())
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    const dir = slugDir(baseReal, slug)
    if (!dir) return reply.code(400).send({ error: "Invalid slug" })
    let exists = false
    try {
      const st = fs.lstatSync(dir)
      exists = st.isDirectory() && !st.isSymbolicLink() && fs.realpathSync(dir) === dir
      if (st.isSymbolicLink() || fs.realpathSync(dir) !== dir) {
        return reply.code(400).send({ error: "Invalid slug" })
      }
    } catch {
      exists = false
    }
    if (!exists) return reply.code(404).send({ error: "Not found" })
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      return reply.code(503).send({ error: "Preview store unavailable" })
    }
    return reply.code(200).send({ ok: true, deleted: slug })
  })

  done()
}
