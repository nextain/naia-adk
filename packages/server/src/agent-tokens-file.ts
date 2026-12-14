import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { withFileLock } from "./file-lock.js"
import type { AgentTokenScope } from "./messenger-store.js"

const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const AGENT_ROLE_RE = /^[a-z][a-z0-9_-]{0,63}$/

function tokenFailure(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 401 })
}

function validChannelId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128 && !/[\x00-\x1f\x7f]/.test(value)
}

export interface ParsedAgentToken {
  role: string
  scope?: AgentTokenScope
}

// Scoped external agent tokens (NAIA_MESSENGER_AGENT_TOKENS_FILE). A digest maps to either a
// legacy role-name string or an extended object { role, allowedChannels?, minCreatedAt?,
// external?, rateLimitPerMin? }. Every malformed entry fails closed with 401.
export function parseAgentTokenEntry(raw: unknown): ParsedAgentToken {
  if (typeof raw === "string") {
    if (!AGENT_ROLE_RE.test(raw)) throw tokenFailure("Invalid agent token")
    return { role: raw }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw tokenFailure("Invalid agent token")
  const entry = raw as Record<string, unknown>
  if (typeof entry.role !== "string" || !AGENT_ROLE_RE.test(entry.role)) throw tokenFailure("Invalid agent token")
  const scope: AgentTokenScope = {}
  if (entry.external !== undefined) {
    if (typeof entry.external !== "boolean") throw tokenFailure("Invalid agent token")
    scope.external = entry.external
  }
  if (entry.allowedChannels !== undefined) {
    if (!Array.isArray(entry.allowedChannels) || !entry.allowedChannels.every(validChannelId)) {
      throw tokenFailure("Invalid agent token")
    }
    scope.allowedChannels = new Set((entry.allowedChannels as string[]).map((channel) => String(channel)))
  } else if (scope.external === true) {
    throw tokenFailure("Invalid agent token")
  }
  if (entry.minCreatedAt !== undefined && entry.minCreatedAt !== null) {
    if (typeof entry.minCreatedAt !== "number" || !Number.isSafeInteger(entry.minCreatedAt) || entry.minCreatedAt < 0) {
      throw tokenFailure("Invalid agent token")
    }
    scope.minCreatedAt = entry.minCreatedAt
  }
  if (entry.rateLimitPerMin !== undefined && entry.rateLimitPerMin !== null) {
    if (typeof entry.rateLimitPerMin !== "number" || !Number.isSafeInteger(entry.rateLimitPerMin) || entry.rateLimitPerMin < 1 || entry.rateLimitPerMin > 10000) {
      throw tokenFailure("Invalid agent token")
    }
    scope.rateLimitPerMin = entry.rateLimitPerMin
  }
  return Object.keys(scope).length ? { role: entry.role as string, scope } : { role: entry.role as string }
}

export interface ScopedAgentTokenEntry {
  role: string
  external: true
  allowedChannels: string[]
  minCreatedAt: number
  rateLimitPerMin: number
}

export interface ListedScopedAgentToken {
  hashPrefix: string
  role: string
  external: boolean
  allowedChannels: string[]
  minCreatedAt: number | null
  rateLimitPerMin: number | null
}

function validateTokensMap(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Agent tokens file must be a JSON object")
  }
  const obj = raw as Record<string, unknown>
  for (const [key, value] of Object.entries(obj)) {
    if (!SHA256_HEX_RE.test(key)) {
      throw new Error(`Invalid token digest key in agent tokens file: ${key.slice(0, 12)}`)
    }
    parseAgentTokenEntry(value)
  }
  return obj
}

function readExistingTokensFile(tokensFile: string): Record<string, unknown> {
  let rawText: string
  try {
    rawText = fs.readFileSync(tokensFile, "utf8")
  } catch (error: any) {
    if (error?.code === "ENOENT") return {}
    throw error
  }
  if (!rawText.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error: any) {
    throw new Error(`Corrupt agent tokens file JSON: ${error?.message ?? error}`)
  }
  return validateTokensMap(parsed)
}

/**
 * Atomically read-modify-write NAIA_MESSENGER_AGENT_TOKENS_FILE under withFileLock:
 * - validates existing file fail-closed via JSON.parse + parseAgentTokenEntry
 * - applies mutator
 * - validates serialized output via JSON.parse round-trip + parseAgentTokenEntry
 * - writes temp file with mode 0600, fsyncs, and atomically renames into place
 */
export async function mutateAgentTokensFile<T = void>(
  tokensFile: string,
  mutator: (tokens: Record<string, unknown>) => T,
): Promise<T> {
  const resolved = path.resolve(tokensFile)
  return withFileLock(resolved, () => {
    const dir = path.dirname(resolved)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

    const tokens = readExistingTokensFile(resolved)
    const result = mutator(tokens)

    const serialized = `${JSON.stringify(tokens, null, 2)}\n`
    // Round-trip validation before touching the filesystem
    validateTokensMap(JSON.parse(serialized))

    const buf = Buffer.from(serialized, "utf8")
    const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
    let fd: number | null = null
    try {
      fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
      fs.writeFileSync(fd, buf)
      if (process.platform !== "win32") {
        fs.fchmodSync(fd, 0o600)
      }
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = null
      fs.renameSync(tmpPath, resolved)
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
      try {
        fs.unlinkSync(tmpPath)
      } catch {}
      throw error
    }
    return result
  })
}

export async function addScopedAgentToken(
  tokensFile: string,
  tokenHash: string,
  entry: ScopedAgentTokenEntry,
): Promise<void> {
  if (!SHA256_HEX_RE.test(tokenHash)) {
    throw new Error("Invalid SHA-256 token hash")
  }
  await mutateAgentTokensFile(tokensFile, (tokens) => {
    tokens[tokenHash] = {
      role: entry.role,
      external: true,
      allowedChannels: [...entry.allowedChannels],
      minCreatedAt: entry.minCreatedAt,
      rateLimitPerMin: entry.rateLimitPerMin,
    }
  })
}

export async function revokeAgentTokensByRole(
  tokensFile: string,
  roleId: string,
): Promise<number> {
  return mutateAgentTokensFile(tokensFile, (tokens) => {
    let removed = 0
    for (const [digest, value] of Object.entries(tokens)) {
      let parsed: ParsedAgentToken
      try {
        parsed = parseAgentTokenEntry(value)
      } catch {
        continue
      }
      if (parsed.role === roleId) {
        delete tokens[digest]
        removed += 1
      }
    }
    return removed
  })
}

export async function revokeAgentTokenByHashOrPrefix(
  tokensFile: string,
  hashOrPrefix: string,
): Promise<number> {
  const prefix = String(hashOrPrefix ?? "").trim().toLowerCase()
  if (!/^[a-f0-9]{8,64}$/.test(prefix)) {
    throw new Error("Invalid token hash prefix")
  }
  return mutateAgentTokensFile(tokensFile, (tokens) => {
    let removed = 0
    for (const digest of Object.keys(tokens)) {
      if (digest.startsWith(prefix)) {
        delete tokens[digest]
        removed += 1
      }
    }
    return removed
  })
}

/**
 * Lists active scoped external agent tokens by 12-char hash prefix.
 * NEVER exposes full hashes or raw tokens.
 */
export function listScopedAgentTokens(tokensFile: string): ListedScopedAgentToken[] {
  const tokens = readExistingTokensFile(path.resolve(tokensFile))
  const out: ListedScopedAgentToken[] = []
  for (const [digest, value] of Object.entries(tokens)) {
    const parsed = parseAgentTokenEntry(value)
    if (!parsed.scope?.external && !parsed.scope?.allowedChannels) continue
    out.push({
      hashPrefix: digest.slice(0, 12),
      role: parsed.role,
      external: Boolean(parsed.scope?.external),
      allowedChannels: parsed.scope?.allowedChannels ? [...parsed.scope.allowedChannels].sort() : [],
      minCreatedAt: typeof parsed.scope?.minCreatedAt === "number" ? parsed.scope.minCreatedAt : null,
      rateLimitPerMin: typeof parsed.scope?.rateLimitPerMin === "number" ? parsed.scope.rateLimitPerMin : null,
    })
  }
  return out
}
