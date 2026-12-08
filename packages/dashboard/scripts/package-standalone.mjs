import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const __filename = fileURLToPath(import.meta.url)

/** Exclude test files when copying dashboard i18n runtime modules into standalone output. */
export function isPackageableI18nFile(name) {
  return (name.endsWith(".ts") || name.endsWith(".tsx")) && !/\.test\.tsx?$/.test(name)
}

export async function packageStandalone() {
  const dashboard = path.resolve(path.dirname(__filename), "..")
  const root = path.resolve(dashboard, "../..")
  const output = path.join(dashboard, ".next/standalone")
  const require = createRequire(import.meta.url)
  const { nodeFileTrace } = require("next/dist/compiled/@vercel/nft")
  const entries = [
    "ax-messenger-gateway.mjs",
    "messenger-gate.mjs",
    "host-guard.mjs",
    "gate-secret.mjs",
    "identity-header-guard.mjs",
    "short-links.mjs",
    "public-access.mjs",
    "frame-policy.mjs",
  ].map((name) => path.join(dashboard, name))
  entries.push(path.join(root, "packages/ax-messenger/dist/index.js"))
  const { fileList, warnings } = await nodeFileTrace(entries, { base: root, processCwd: dashboard })
  if (warnings.size) throw new AggregateError([...warnings], "Failed to trace standalone runtime dependencies")

  function ensureDirectory(directory) {
    const relative = path.relative(output, directory)
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Standalone path escapes output")
    let current = output
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part)
      if (!fs.lstatSync(current, { throwIfNoEntry: false })) fs.mkdirSync(current)
      const resolved = fs.realpathSync(current)
      if (resolved !== output && !resolved.startsWith(output + path.sep)) throw new Error(`Standalone path escapes output: ${relative}`)
    }
  }

  function copy(relative) {
    const source = path.join(root, relative)
    const target = path.join(output, relative)
    const parent = path.dirname(target)
    ensureDirectory(parent)
    const stat = fs.lstatSync(source)
    const existing = fs.lstatSync(target, { throwIfNoEntry: false })
    if (stat.isSymbolicLink()) {
      const link = fs.readlinkSync(source)
      if (path.isAbsolute(link)) throw new Error(`Absolute runtime link is not portable: ${relative}`)
      if (existing) {
        if (existing.isSymbolicLink() && fs.readlinkSync(target) === link) return
        fs.rmSync(target, { recursive: true, force: true })
      }
      fs.symlinkSync(link, target)
    } else if (stat.isFile()) {
      if (existing && !existing.isFile()) fs.rmSync(target, { recursive: true, force: true })
      fs.copyFileSync(source, target)
    }
  }

  for (const file of fileList) copy(file)
  // The custom Next server uses additional modules beyond Next's generated launcher.
  const nextPackage = fs.realpathSync(path.dirname(require.resolve("next/package.json")))
  const nextRelative = path.relative(root, nextPackage)
  if (nextRelative.startsWith("..") || path.isAbsolute(nextRelative)) throw new Error("Next runtime must be inside the workspace")
  const nextTarget = path.join(output, nextRelative)
  ensureDirectory(nextTarget)
  if (!fs.realpathSync(nextTarget).startsWith(output + path.sep)) throw new Error("Next output escapes standalone")
  fs.cpSync(nextPackage, nextTarget, { recursive: true, force: false })
  for (const file of ["server.mjs", "app/docs/tabs.ts"]) copy(path.relative(root, path.join(dashboard, file)))
  // Short-link tab rules run through the zero-dependency dashboard i18n helpers.
  for (const name of fs.readdirSync(path.join(dashboard, "app/i18n"))) {
    if (isPackageableI18nFile(name)) {
      copy(path.relative(root, path.join(dashboard, "app/i18n", name)))
    }
  }
  const standaloneDashboard = path.join(output, path.relative(root, dashboard))
  fs.cpSync(path.join(dashboard, ".next/static"), path.join(standaloneDashboard, ".next/static"), { recursive: true })
  const publicDir = path.join(dashboard, "public")
  if (fs.existsSync(publicDir)) fs.cpSync(publicDir, path.join(standaloneDashboard, "public"), { recursive: true })
  // Next's generated server bypasses the custom authentication and messenger routes.
  fs.copyFileSync(path.join(dashboard, "scripts/standalone-launcher.cjs"), path.join(standaloneDashboard, "server.js"))
}

const isMain = process.argv[1] && (
  path.resolve(process.argv[1]) === __filename ||
  (fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename))
)

if (isMain) {
  await packageStandalone()
}
