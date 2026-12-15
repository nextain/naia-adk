import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"

export interface DocSyncOptions {
  triggerFile?: string
  resultFile?: string
  pollIntervalMs?: number
  timeoutMs?: number
  cooldownMs?: number
}

export type DocSyncResult =
  | { ok: true; status: "noop" | "synced" | "cooldown"; head: string | null; syncedAt: string | null; durationMs: number; cooldownRemainingMs: number }
  | { ok: false; status: "error" | "timeout"; error: string; head: null; syncedAt: null; durationMs: number; cooldownRemainingMs: number }

export interface DocSyncService {
  sync(): Promise<DocSyncResult>
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value || !/^\d+$/.test(value.trim())) return fallback
  const parsed = Number(value.trim())
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (!value || !/^\d+$/.test(value.trim())) return fallback
  const parsed = Number(value.trim())
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function configuredPath(value: string | undefined, name: string): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  if (!path.isAbsolute(trimmed)) throw new Error(`${name} must be an absolute path`)
  return path.resolve(trimmed)
}

async function assertSafeTarget(filePath: string): Promise<void> {
  try {
    const stat = await lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Unsafe docs sync path")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

async function atomicWrite(filePath: string, contents: string): Promise<void> {
  const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, contents, { encoding: "utf8", mode: 0o644, flag: "wx" })
    await rename(tempPath, filePath)
  } finally {
    await unlink(tempPath).catch(() => undefined)
  }
}

export function createDocSyncService(options: DocSyncOptions = {}): DocSyncService {
  const triggerFile = configuredPath(options.triggerFile ?? process.env.NAIA_DOCS_SYNC_TRIGGER_FILE, "triggerFile")
  const resultFile = configuredPath(options.resultFile ?? process.env.NAIA_DOCS_SYNC_RESULT_FILE ?? (triggerFile ? `${triggerFile}.result.json` : undefined), "resultFile")
  const pollIntervalMs = clamp(options.pollIntervalMs ?? 100, 1, 60_000)
  const configuredTimeout = options.timeoutMs ?? parsePositiveInt(process.env.NAIA_DOCS_SYNC_TIMEOUT_MS, 15_000)
  const timeoutMs = options.timeoutMs === undefined ? clamp(configuredTimeout, 500, 60_000) : Math.max(1, configuredTimeout)
  const rawCooldown = options.cooldownMs ?? parseNonNegativeInt(process.env.NAIA_DOCS_SYNC_COOLDOWN_MS, 3_000)
  const cooldownMs = clamp(rawCooldown, 0, 60_000)

  let inFlightPromise: Promise<DocSyncResult> | undefined
  let lastSuccessAt = 0
  let lastHead: string | null = null
  let lastSyncedAt: string | null = null

  const performSync = async (): Promise<DocSyncResult> => {
    if (!triggerFile) return { ok: true, status: "noop", head: null, syncedAt: null, durationMs: 0, cooldownRemainingMs: 0 }
    const startedAt = Date.now()
    const nonce = crypto.randomUUID()
    const resultPath = resultFile ?? `${triggerFile}.result.json`
    try {
      await mkdir(path.dirname(triggerFile), { recursive: true })
      await assertSafeTarget(triggerFile)
      // Result files are owned by the watcher. Create only the parent; never
      // follow an existing target when checking, reading, or replacing it.
      await mkdir(path.dirname(resultPath), { recursive: true })
      await assertSafeTarget(resultPath)
      await atomicWrite(triggerFile, JSON.stringify({ nonce, requestedAt: new Date().toISOString() }))
    } catch (error) {
      const safeError = error instanceof Error && error.message === "Unsafe docs sync path" ? error.message : "Docs sync trigger failed"
      return { ok: false, status: "error", error: safeError, head: null, syncedAt: null, durationMs: Date.now() - startedAt, cooldownRemainingMs: 0 }
    }

    const deadline = startedAt + timeoutMs
    while (Date.now() < deadline) {
      try {
        await assertSafeTarget(resultPath)
        const result = JSON.parse(await readFile(resultPath, "utf8")) as Record<string, unknown>
        if (result.nonce === nonce) {
          const durationMs = Date.now() - startedAt
          if (result.ok === true) {
            const syncedAt = typeof result.syncedAt === "string" ? result.syncedAt : new Date().toISOString()
            lastSuccessAt = Date.now()
            lastHead = typeof result.head === "string" ? result.head : null
            lastSyncedAt = syncedAt
            return { ok: true, status: "synced", head: lastHead, syncedAt, durationMs, cooldownRemainingMs: 0 }
          }
          if (result.ok === false) {
            const error = typeof result.error === "string" && result.error.length > 0 ? result.error.slice(0, 200) : "Docs sync failed"
            return { ok: false, status: "error", error, head: null, syncedAt: null, durationMs, cooldownRemainingMs: 0 }
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message === "Unsafe docs sync path") {
          return { ok: false, status: "error", error: error.message, head: null, syncedAt: null, durationMs: Date.now() - startedAt, cooldownRemainingMs: 0 }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))))
    }
    return { ok: false, status: "timeout", error: "Docs sync timed out", head: null, syncedAt: null, durationMs: Date.now() - startedAt, cooldownRemainingMs: 0 }
  }

  return {
    sync(): Promise<DocSyncResult> {
      if (inFlightPromise) return inFlightPromise
      if (lastSuccessAt > 0) {
        const cooldownRemainingMs = cooldownMs - (Date.now() - lastSuccessAt)
        if (cooldownRemainingMs > 0) {
          return Promise.resolve({ ok: true, status: "cooldown", head: lastHead, syncedAt: lastSyncedAt, durationMs: 0, cooldownRemainingMs })
        }
      }
      const promise = performSync()
      inFlightPromise = promise
      void promise.finally(() => { if (inFlightPromise === promise) inFlightPromise = undefined })
      return promise
    },
  }
}
