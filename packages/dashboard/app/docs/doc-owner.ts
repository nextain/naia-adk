import type { Locale } from "../i18n/types.ts"

export interface DocOwnerRoleLabel {
  ko: string
  en: string
}

export type DocOwnerRoleLabels = Record<string, string | DocOwnerRoleLabel>
export type DocOwnerPathRules = Record<string, string>

export interface ResolvedDocOwner {
  id: string
  label: string
  source: "frontmatter" | "path"
}

export interface ResolveDocOwnerInput {
  path?: string | null
  markdown?: string | null
  pathRules?: DocOwnerPathRules
  roleLabels?: DocOwnerRoleLabels
  locale?: Locale
}

const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/

function readEnvRolesRaw(env?: Record<string, string | undefined>): string {
  if (env) return String(env.NAIA_MESSENGER_ROLES ?? "").trim()
  if (typeof process !== "undefined" && process.env) {
    return String(process.env.NAIA_MESSENGER_ROLES ?? "").trim()
  }
  return ""
}

function capitalizeId(id: string): string {
  return id ? id[0].toUpperCase() + id.slice(1) : id
}

export const DEFAULT_DOC_OWNER_PATH_RULES: Readonly<DocOwnerPathRules> = Object.freeze({
  naia: "naia",
})

export const DEFAULT_DOC_OWNER_ROLE_LABELS: Readonly<DocOwnerRoleLabels> = Object.freeze({
  naia: { ko: "나이아", en: "Naia" },
})

export function parseDocOwnerConfigFromEnv(
  env?: Record<string, string | undefined>,
): { pathRules: DocOwnerPathRules; roleLabels: DocOwnerRoleLabels } {
  const raw = readEnvRolesRaw(env)
  if (!raw) {
    return {
      pathRules: { ...DEFAULT_DOC_OWNER_PATH_RULES },
      roleLabels: { ...DEFAULT_DOC_OWNER_ROLE_LABELS },
    }
  }
  const pathRules: DocOwnerPathRules = {}
  const roleLabels: DocOwnerRoleLabels = {}
  for (const part of raw.split(",")) {
    const [rawId, ...rest] = part.split(":")
    const id = rawId.trim().toLowerCase()
    if (!ROLE_ID_RE.test(id) || pathRules[id]) continue
    const label = rest.join(":").trim().slice(0, 40)
    pathRules[id] = id
    roleLabels[id] = {
      ko: label || id,
      en: capitalizeId(id),
    }
  }
  if (Object.keys(pathRules).length === 0) {
    return {
      pathRules: { ...DEFAULT_DOC_OWNER_PATH_RULES },
      roleLabels: { ...DEFAULT_DOC_OWNER_ROLE_LABELS },
    }
  }
  return { pathRules, roleLabels }
}

export function getDefaultDocOwnerPathRules(env?: Record<string, string | undefined>): DocOwnerPathRules {
  return parseDocOwnerConfigFromEnv(env).pathRules
}

export function getDefaultDocOwnerRoleLabels(env?: Record<string, string | undefined>): DocOwnerRoleLabels {
  return parseDocOwnerConfigFromEnv(env).roleLabels
}

const FRONTMATTER_KEYS = ["owner", "agent", "author"] as const

function parseFrontmatterOwner(markdown?: string | null): string | null {
  if (!markdown) return null
  const clean = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return null

  const fields = new Map<string, string>()
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const sep = line.indexOf(":")
    if (sep <= 0) continue
    const key = line.slice(0, sep).trim().toLowerCase()
    let val = line.slice(sep + 1).trim()
    if (!val) continue
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim()
    } else {
      const commentIdx = val.indexOf(" #")
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim()
    }
    if (!val || val.toLowerCase() === "null" || val === "~") continue
    if (!fields.has(key)) fields.set(key, val)
  }

  for (const key of FRONTMATTER_KEYS) {
    const val = fields.get(key)
    if (val) return val
  }
  return null
}

function normalizeOwnerId(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().toLowerCase()
}

function formatOwnerLabel(
  rawValue: string,
  normalizedId: string,
  roleLabels: DocOwnerRoleLabels,
  locale: Locale,
): string {
  const entry = roleLabels[normalizedId] ?? roleLabels[rawValue.trim()]
  if (typeof entry === "string" && entry.trim()) return entry.trim()
  if (entry && typeof entry === "object") {
    const localized = locale === "en" ? entry.en : entry.ko
    if (localized && localized.trim()) return localized.trim()
  }
  return rawValue.trim().replace(/^@+/, "").trim() || normalizedId
}

function resolveOwnerFromPath(
  docPath: string | null | undefined,
  pathRules: DocOwnerPathRules,
): string | null {
  if (!docPath) return null
  const normalized = docPath
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .replace(/\/+/g, "/")
    .trim()
  if (!normalized) return null

  const candidates = [normalized]
  if (normalized.startsWith("docs/common/")) {
    candidates.push(normalized.slice("docs/common/".length))
  }
  if (normalized.startsWith("common/")) {
    candidates.push(normalized.slice("common/".length))
  }
  if (normalized.startsWith("docs/")) {
    candidates.push(normalized.slice("docs/".length))
  }

  const sortedRules = Object.entries(pathRules)
    .map(([prefix, owner]) => [
      prefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase(),
      owner,
    ] as const)
    .filter(([prefix]) => prefix.length > 0)
    .sort((a, b) => b[0].length - a[0].length)

  for (const candidate of candidates) {
    const lower = candidate.toLowerCase()
    for (const [prefix, owner] of sortedRules) {
      if (lower === prefix || lower.startsWith(`${prefix}/`)) {
        const cleaned = owner.trim()
        return cleaned ? cleaned : null
      }
    }
  }
  return null
}

/**
 * 문서 담당 에이전트를 해석한다.
 * 1순위: YAML frontmatter (`owner` > `agent` > `author`)
 * 2순위: 경로 규칙 (`pathRules`, 기본값 + 테넌트 커스텀 병합)
 * 미지정 시 `null` 반환.
 */
export function resolveDocOwner({
  path,
  markdown,
  pathRules,
  roleLabels,
  locale = "ko",
}: ResolveDocOwnerInput): ResolvedDocOwner | null {
  const envDefaults = parseDocOwnerConfigFromEnv()
  const mergedLabels: DocOwnerRoleLabels = {
    ...envDefaults.roleLabels,
    ...(roleLabels ?? {}),
  }

  const frontmatterRaw = parseFrontmatterOwner(markdown)
  if (frontmatterRaw) {
    const id = normalizeOwnerId(frontmatterRaw)
    if (id) {
      return {
        id,
        label: formatOwnerLabel(frontmatterRaw, id, mergedLabels, locale),
        source: "frontmatter",
      }
    }
  }

  const mergedRules: DocOwnerPathRules = {
    ...envDefaults.pathRules,
    ...(pathRules ?? {}),
  }
  const pathRaw = resolveOwnerFromPath(path, mergedRules)
  if (pathRaw) {
    const id = normalizeOwnerId(pathRaw)
    if (id) {
      return {
        id,
        label: formatOwnerLabel(pathRaw, id, mergedLabels, locale),
        source: "path",
      }
    }
  }

  return null
}
