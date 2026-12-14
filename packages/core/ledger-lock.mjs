import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, chown, mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

export const ERR_LEDGER_LOCK_TIMEOUT = "ERR_LEDGER_LOCK_TIMEOUT"

let lockFileOpen = open
/** @param {typeof open | null} openImpl */
export function setLedgerLockOpenForTests(openImpl) {
  lockFileOpen = typeof openImpl === "function" ? openImpl : open
}

export class LedgerLockTimeoutError extends Error {
  code = ERR_LEDGER_LOCK_TIMEOUT
  file
  timeoutSec
  constructor(file, timeoutSec, diagnostic = "") {
    super(`Lock timed out after ${timeoutSec}s for ${file}${diagnostic ? `: ${diagnostic.trim()}` : ""}`)
    this.name = "LedgerLockTimeoutError"
    this.file = file
    this.timeoutSec = timeoutSec
  }
}

// Kernel flock locks survive stale lock files and release automatically after a crash.
// Each call spawns its own flock helper with an independent open file description, so
// kernel flock serializes both in-process and cross-process callers while honoring timeoutSec.
// The helper holds flock on `${file}.lock` (never unlinked!) until parent closes stdin.
export async function withLock(file, fn, options = {}) {
  const rawTimeout = options && typeof options.timeoutSec === "number" ? options.timeoutSec : 10
  const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(1, Math.floor(rawTimeout)) : 10
  const resolved = path.resolve(file)
  await mkdir(path.dirname(resolved), { recursive: true })
  const lockFile = `${resolved}.lock`
  const lockMode = resolveLedgerFileMode(options, options?.env ?? process.env)
  if (lockMode !== null) {
    const handle = await lockFileOpen(lockFile, "a", lockMode)
    try {
      const st = await handle.stat()
      if ((st.mode & 0o777) !== lockMode) {
        try {
          await handle.chmod(lockMode)
        } catch (error) {
          const current = await handle.stat()
          if (error?.code !== "EPERM" || (current.mode & 0o660) !== 0o660) throw error
        }
      }
    } finally { await handle.close() }
  }
  const child = spawn(
    "flock",
    [
      "--exclusive",
      "--timeout",
      String(timeoutSec),
      "-E",
      "75",
      lockFile,
      process.execPath,
      "-e",
      "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ pid: Number(process.argv[2]), helperPid: process.pid, started: Date.now() }) + '\\n'); process.stdout.write('locked\\n'); process.stdin.resume();",
      lockFile,
      String(process.pid),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  )
  child.stdin.on("error", () => {})
  let diagnostic = ""
  child.stderr.on("data", (data) => {
    diagnostic += data.toString()
  })
  let lockAcquired = false
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      if (code === 0) resolve()
      else if (code === 75 && !lockAcquired) {
        reject(new LedgerLockTimeoutError(resolved, timeoutSec, diagnostic))
      } else {
        reject(new Error(`Lock helper failed (${signal || code})${diagnostic ? `: ${diagnostic.trim()}` : ""}`))
      }
    })
  })
  finished.catch(() => {})
  await Promise.race([
    new Promise((resolve) =>
      child.stdout.once("data", () => {
        lockAcquired = true
        resolve()
      }),
    ),
    finished.then(() => {
      throw new Error(`Lock ended before acquisition${diagnostic ? `: ${diagnostic.trim()}` : ""}`)
    }),
  ])
  try {
    return await fn()
  } finally {
    if (!child.stdin.destroyed) child.stdin.end()
    await finished
  }
}

// rename() replaces the inode, so without this a file shared through a group (e.g. 660
// with another role account's group) would fall back to 0600 and the writer's group.
// A new file keeps 0600 (and the directory's group when it is setgid).
//
// 0660 is forced ONLY when the caller opts in explicitly (`options.mode`) or via
// `NAIA_WORK_LEDGER_FILE_MODE=0660`. Every other call preserves the existing
// behavior exactly (new file 0600, existing file keeps mode/gid), so
// `ledger-preserve-mode.test.mjs` stays green without the opt-in.
export function resolveLedgerFileMode(options = {}, env = process.env) {
  const raw = options?.mode ?? options?.fileMode ?? env?.NAIA_WORK_LEDGER_FILE_MODE
  if (raw === undefined || raw === null || raw === "") return null
  if (typeof raw === "number" && Number.isInteger(raw)) {
    if (raw === 0o660 || raw === 432) return 0o660
    return null
  }
  const text = String(raw).trim().toLowerCase()
  if (text === "0660" || text === "660" || text === "0o660") return 0o660
  return null
}

async function inheritFileAttributes(file, temporary, forcedMode = null) {
  const existing = await stat(file).catch((error) => {
    if (error.code === "ENOENT") return null
    throw error
  })
  if (!existing) {
    if (forcedMode !== null) await chmod(temporary, forcedMode)
    return
  }
  // Not a member of the group: keep the mode anyway.
  await chown(temporary, -1, existing.gid).catch(() => {})
  if (forcedMode !== null) await chmod(temporary, forcedMode)
  else await chmod(temporary, existing.mode & 0o7777)
}

export async function atomicJson(file, value, options = {}) {
  const forcedMode = resolveLedgerFileMode(options, options?.env ?? process.env)
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await (await open(temporary, "wx", 0o600)).close()
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`)
    await inheritFileAttributes(file, temporary, forcedMode)
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
  }
}
