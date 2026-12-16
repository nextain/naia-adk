#!/usr/bin/env node
/**
 * ax-preview.mjs — 사내 공용 HTML 미리보기 CLI (`ax.nextain.io/preview/<slug>`)
 *
 * 순수 Node.js ESM, 외부 의존성 없음.
 *
 *   publish <slug> <html-file> [--title "..."] [--api-base <url>] [--no-inline]
 *   list [--api-base <url>]
 *   delete <slug> [--api-base <url>]
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/

const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
}

function isExternalRef(ref) {
  if (!ref || typeof ref !== "string") return true
  const lower = ref.trim().toLowerCase()
  return (
    lower === "" ||
    lower.startsWith("http:") ||
    lower.startsWith("https:") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("//") ||
    lower.startsWith("#")
  )
}

function stripQuerySuffix(ref) {
  const hashIdx = ref.indexOf("#")
  const queryIdx = ref.indexOf("?")
  let cut = ref.length
  if (hashIdx >= 0) cut = Math.min(cut, hashIdx)
  if (queryIdx >= 0) cut = Math.min(cut, queryIdx)
  return { filePart: ref.slice(0, cut), suffix: ref.slice(cut) }
}

function resolveLocalAsset(baseDir, ref) {
  const { filePart, suffix } = stripQuerySuffix(ref.trim())
  if (!filePart || path.isAbsolute(filePart)) return { skipped: true, suffix }
  const abs = path.resolve(baseDir, filePart)
  const rel = path.relative(path.resolve(baseDir), abs)
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Asset escapes HTML directory: ${ref}`)
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`Asset not found: ${ref}`)
  }
  return { abs, suffix }
}

function mimeFor(filePath) {
  return IMAGE_MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream"
}

function inlineCssUrls(css, cssDir) {
  return css.replace(/url\(\s*(["']?)([^"'()]+)\1\s*\)/g, (whole, quote, ref) => {
    const trimmed = String(ref).trim()
    if (isExternalRef(trimmed)) return whole
    const { filePart } = stripQuerySuffix(trimmed)
    if (!filePart || path.isAbsolute(filePart)) return whole
    const abs = path.resolve(cssDir, filePart)
    const rel = path.relative(path.resolve(cssDir), abs)
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`CSS asset escapes directory: ${trimmed}`)
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return whole
    const data = fs.readFileSync(abs)
    return `url(data:${mimeFor(abs)};base64,${data.toString("base64")})`
  })
}

/**
 * HTML 안의 로컬 상대 자산(`<img src>`, `<link rel="stylesheet">`)을
 * data URI / 인라인 `<style>` 로 넣어 단일 파일 HTML 로 만든다.
 * `http(s):`·`data:`·`//` 참조는 그대로 두고, `..` 탈출·없는 파일은 던진다.
 */
export function bundleLocalAssets(html, baseDir) {
  const root = path.resolve(baseDir)
  const withImages = String(html).replace(
    /<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1/gi,
    (tag, quote, src) => {
      if (isExternalRef(src)) return tag
      const resolved = resolveLocalAsset(root, src)
      if (resolved.skipped) return tag
      const ext = path.extname(resolved.abs).toLowerCase()
      if (!IMAGE_MIME[ext]) return tag
      const data = fs.readFileSync(resolved.abs)
      const inlined = `src=${quote}data:${IMAGE_MIME[ext]};base64,${data.toString("base64")}${quote}`
      const needle = `src=${quote}${src}${quote}`
      if (tag.includes(needle)) return tag.replace(needle, inlined)
      return tag.replace(/(^|\s)src\s*=\s*(["'])[\s\S]*?\2/, `$1${inlined}`)
    },
  )
  return withImages.replace(/<link\b[^>]*>/gi, (tag) => {
    const relMatch = /rel\s*=\s*(["'])(.*?)\1/i.exec(tag)
    if (!relMatch || !relMatch[2].toLowerCase().split(/\s+/).includes("stylesheet")) return tag
    const hrefMatch = /href\s*=\s*(["'])(.*?)\1/i.exec(tag)
    if (!hrefMatch || isExternalRef(hrefMatch[2])) return tag
    const resolved = resolveLocalAsset(root, hrefMatch[2])
    if (resolved.skipped) return tag
    if (path.extname(resolved.abs).toLowerCase() !== ".css") return tag
    const css = fs.readFileSync(resolved.abs, "utf8")
    return `<style>${inlineCssUrls(css, path.dirname(resolved.abs))}</style>`
  })
}

function readTokenFromEnvFile() {
  try {
    const envPath = path.join(os.homedir(), ".naia-messenger", "env")
    if (!fs.existsSync(envPath)) return undefined
    const lines = fs.readFileSync(envPath, "utf8").split("\n")
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue
      const idx = trimmed.indexOf("=")
      const key = trimmed.slice(0, idx).trim()
      let value = trimmed.slice(idx + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      if (
        (key === "AX_AGENT_TOKEN" || key === "NAIA_MESSENGER_TOKEN" || key === "AX_MESSENGER_TOKEN") &&
        value
      ) {
        return value
      }
    }
  } catch {
    // 없으면 조용히 넘어간다.
  }
  return undefined
}

export function resolveAgentToken(env = process.env) {
  return (
    env.AX_AGENT_TOKEN ||
    env.NAIA_MESSENGER_TOKEN ||
    env.AX_MESSENGER_TOKEN ||
    readTokenFromEnvFile()
  )
}

export function resolveApiBase(args, env = process.env) {
  const idx = args.indexOf("--api-base")
  if (idx >= 0 && args[idx + 1]) return args[idx + 1]
  return env.AX_API_BASE || "http://127.0.0.1:3141"
}

function flagValue(args, name) {
  const idx = args.indexOf(name)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return undefined
}

async function readJsonResponse(res) {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { _raw: text }
  }
}

function usage() {
  return [
    "사용법:",
    "  ax-preview.mjs publish <slug> <html-file> [--title \"...\"] [--api-base <url>] [--no-inline]",
    "  ax-preview.mjs list [--api-base <url>]",
    "  ax-preview.mjs delete <slug> [--api-base <url>]",
  ].join("\n")
}

async function cmdPublish(positional, args, env = process.env) {
  const [slug, htmlFile] = positional
  if (!slug || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug "${slug ?? ""}" (2-64자, 소문 영숫자·하이픈)`)
  }
  if (!htmlFile) throw new Error("HTML 파일을 지정해 주세요.")
  const absHtml = path.resolve(htmlFile)
  if (!fs.existsSync(absHtml) || !fs.statSync(absHtml).isFile()) {
    throw new Error(`HTML 파일을 찾지 못했습니다: ${htmlFile}`)
  }
  let html = fs.readFileSync(absHtml, "utf8")
  if (!args.includes("--no-inline")) {
    html = bundleLocalAssets(html, path.dirname(absHtml))
  }
  const title = flagValue(args, "--title") || slug
  const apiBase = resolveApiBase(args, env).replace(/\/+$/, "")
  const token = resolveAgentToken(env)
  if (!token) {
    throw new Error("에이전트 토큰이 없습니다 (AX_AGENT_TOKEN / NAIA_MESSENGER_TOKEN / AX_MESSENGER_TOKEN / ~/.naia-messenger/env)")
  }
  const postRes = await fetch(`${apiBase}/api/portal/previews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ax-agent-token": token },
    body: JSON.stringify({ slug, title, html }),
  })
  const posted = await readJsonResponse(postRes)
  if (postRes.status !== 200 || posted?.ok !== true) {
    throw new Error(`게시 실패 (HTTP ${postRes.status}): ${JSON.stringify(posted).slice(0, 500)}`)
  }
  const getRes = await fetch(`${apiBase}/api/portal/previews/${slug}`, {
    headers: { "x-ax-agent-token": token },
  })
  if (getRes.status !== 200) {
    throw new Error(`게시 확인 실패 (HTTP ${getRes.status})`)
  }
  await getRes.arrayBuffer()
  const url = posted.url || `https://ax.nextain.io/preview/${slug}`
  process.stdout.write(`${url}\n${posted.bytes ?? Buffer.byteLength(html, "utf8")} bytes\n`)
  return posted
}

async function cmdList(args, env = process.env) {
  const apiBase = resolveApiBase(args, env).replace(/\/+$/, "")
  const token = resolveAgentToken(env)
  if (!token) {
    throw new Error("에이전트 토큰이 없습니다 (AX_AGENT_TOKEN / NAIA_MESSENGER_TOKEN / AX_MESSENGER_TOKEN / ~/.naia-messenger/env)")
  }
  const res = await fetch(`${apiBase}/api/portal/previews?format=json`, {
    headers: { "x-ax-agent-token": token },
  })
  const body = await readJsonResponse(res)
  if (res.status !== 200 || body?.ok !== true) {
    throw new Error(`목록 조회 실패 (HTTP ${res.status}): ${JSON.stringify(body).slice(0, 500)}`)
  }
  const rows = Array.isArray(body.previews) ? body.previews : []
  if (rows.length === 0) {
    process.stdout.write("등록된 미리보기가 없습니다.\n")
    return body
  }
  const slugWidth = Math.max(4, ...rows.map((r) => String(r.slug ?? "").length))
  const lines = rows.map((r) => {
    const kb = (Number(r.bytes) / 1024).toFixed(1)
    return `${String(r.slug).padEnd(slugWidth)}  ${r.title ?? ""}  ${kb} KB  ${r.updatedAt ?? ""}`
  })
  process.stdout.write(`${lines.join("\n")}\n`)
  return body
}

async function cmdDelete(positional, args, env = process.env) {
  const [slug] = positional
  if (!slug || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug "${slug ?? ""}" (2-64자, 소문 영숫자·하이픈)`)
  }
  const apiBase = resolveApiBase(args, env).replace(/\/+$/, "")
  const token = resolveAgentToken(env)
  if (!token) {
    throw new Error("에이전트 토큰이 없습니다 (AX_AGENT_TOKEN / NAIA_MESSENGER_TOKEN / AX_MESSENGER_TOKEN / ~/.naia-messenger/env)")
  }
  const res = await fetch(`${apiBase}/api/portal/previews/${slug}`, {
    method: "DELETE",
    headers: { "x-ax-agent-token": token },
  })
  const body = await readJsonResponse(res)
  if (res.status !== 200 || body?.ok !== true) {
    throw new Error(`삭제 실패 (HTTP ${res.status}): ${JSON.stringify(body).slice(0, 500)}`)
  }
  process.stdout.write(`삭제됨: ${slug}\n`)
  return body
}

export function splitArgs(rest) {
  const positional = []
  const flags = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if ((a === "--title" || a === "--api-base") && i + 1 < rest.length) {
      flags.push(a, rest[i + 1])
      i++
    } else if (a === "--no-inline") {
      flags.push(a)
    } else if (a.startsWith("--")) {
      flags.push(a)
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [sub, ...rest] = argv
  const { positional, flags } = splitArgs(rest)
  if (sub === "publish") {
    await cmdPublish(positional, flags, env)
    return 0
  }
  if (sub === "list") {
    await cmdList(flags, env)
    return 0
  }
  if (sub === "delete") {
    await cmdDelete(positional, flags, env)
    return 0
  }
  process.stderr.write(`${usage()}\n`)
  return 2
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  main().then(
    (code) => process.exit(code ?? 0),
    (err) => {
      process.stderr.write(`오류: ${err?.message ?? err}\n`)
      process.exit(1)
    },
  )
}
