import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

export const ERR_LEDGER_LOCK_TIMEOUT = "ERR_LEDGER_LOCK_TIMEOUT"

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

export async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await (await open(temporary, "wx", 0o600)).close()
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`)
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
  }
}
