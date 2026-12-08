import path from "node:path"

export interface CompanyDocsConfig {
  include?: string[]
}

export interface CompanyRepoDocsConfig {
  title?: string
  include?: string[]
}

export interface CompanyRepoConfig {
  id: string
  path: string
  remote: string
  docs?: CompanyRepoDocsConfig
}

export interface CompanyBoardConfig {
  repo: string
  script: string
  port: number
}

export type CompanyTemplate = "solo" | "startup" | "agency" | "custom"
export type CompanyUnitKind = "personal" | "base" | "department" | "platform"
export type CompanyUnitVisibility = "open" | "restricted"
export type ApprovalPolicyMode = "require_approval" | "inherit"

export interface UnitDocBinding {
  source: string
  path: string
}

export interface UnitApprovalPolicy {
  externalSend?: ApprovalPolicyMode
  prodDeploy?: ApprovalPolicyMode
  customGates?: string[]
}

export interface CompanyUnitConfig {
  id: string
  label: string | { ko: string; en: string }
  kind: CompanyUnitKind
  groupHandle?: string
  roles?: string[]
  docs?: UnitDocBinding[]
  skills?: string[]
  approvalPolicy?: UnitApprovalPolicy
  visibility?: CompanyUnitVisibility
  defaultChannels?: string[]
}

export interface ResolvedUnitSkillsAndPolicy {
  skills: string[]
  approvalPolicy: {
    externalSend: ApprovalPolicyMode
    prodDeploy: ApprovalPolicyMode
    customGates: string[]
  }
}

export interface CompanyMessengerConfig {
  assistantRoleId?: string
}

export interface CompanyConfig {
  schemaVersion: 1
  title: string
  template?: CompanyTemplate
  docs?: CompanyDocsConfig
  repos?: CompanyRepoConfig[]
  board?: CompanyBoardConfig
  units?: CompanyUnitConfig[]
  messenger?: CompanyMessengerConfig
}

export const COMPANY_CONFIG_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "ADK Company Configuration",
  type: "object",
  required: ["schemaVersion", "title"],
  properties: {
    schemaVersion: { type: "integer", const: 1, description: "Schema version, must be 1" },
    title: { type: "string", description: "Display title for the company documentation source" },
    docs: {
      type: "object",
      description: "Documentation visibility configuration",
      properties: {
        include: {
          type: "array",
          items: { type: "string" },
          description: "List of directory names relative to company repository root to show in dashboard",
        },
      },
    },
    repos: {
      type: "array",
      description: "Company project repositories to clone and expose",
      items: {
        type: "object",
        required: ["id", "path", "remote"],
        properties: {
          id: { type: "string", description: "Unique identifier for the repository" },
          path: {
            type: "string",
            description: "Relative path from ADK root under projects/ or data-company/ without '..'",
          },
          remote: { type: "string", description: "Git clone remote URL" },
          docs: {
            type: "object",
            properties: {
              title: { type: "string", description: "Display title for repository docs" },
              include: {
                type: "array",
                items: { type: "string" },
                description: "List of directory names relative to repository root to show in dashboard",
              },
            },
          },
        },
      },
    },
    board: {
      type: "object",
      description: "Optional company work board server configuration",
      required: ["repo", "script", "port"],
      properties: {
        repo: { type: "string", description: "Target repository ID from repos list" },
        script: { type: "string", description: "Relative script path within the target repository" },
        port: { type: "integer", minimum: 1, maximum: 65535, description: "Listening port number" },
      },
    },
    template: {
      type: "string",
      enum: ["solo", "startup", "agency", "custom"],
      description: "Optional organization template preset",
    },
    units: {
      type: "array",
      description: "Unified organization, docs, skills, and approval policy units",
      items: {
        type: "object",
        required: ["id", "label", "kind"],
        properties: {
          id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
          label: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                required: ["ko", "en"],
                properties: {
                  ko: { type: "string" },
                  en: { type: "string" },
                },
              },
            ],
          },
          kind: { type: "string", enum: ["personal", "base", "department", "platform"] },
          roles: { type: "array", items: { type: "string" } },
          docs: {
            type: "array",
            items: {
              type: "object",
              required: ["source", "path"],
              properties: {
                source: { type: "string" },
                path: { type: "string" },
              },
            },
          },
          skills: { type: "array", items: { type: "string" } },
          approvalPolicy: {
            type: "object",
            properties: {
              externalSend: { type: "string", enum: ["require_approval", "inherit"] },
              prodDeploy: { type: "string", enum: ["require_approval", "inherit"] },
              customGates: { type: "array", items: { type: "string" } },
            },
          },
          visibility: { type: "string", enum: ["open", "restricted"] },
          defaultChannels: { type: "array", items: { type: "string" } },
        },
      },
    },
    messenger: {
      type: "object",
      description: "Optional messenger configuration for this tenant",
      properties: {
        assistantRoleId: {
          type: "string",
          pattern: "^[a-z][a-z0-9_-]{0,63}$",
          description: "Optional dedicated assistant role ID pinned in messenger",
        },
      },
    },
  },
} as const

const VALID_TEMPLATES = new Set<string>(["solo", "startup", "agency", "custom"])
const VALID_UNIT_KINDS = new Set<string>(["personal", "base", "department", "platform"])
const VALID_UNIT_VISIBILITIES = new Set<string>(["open", "restricted"])
const VALID_APPROVAL_MODES = new Set<string>(["require_approval", "inherit"])
const UNIT_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,31}$/
const MESSENGER_ROLE_ID_REGEX = /^[a-z][a-z0-9_-]{0,63}$/

function isAllowedUnitDocSource(source: string, repoIds: Set<string>): boolean {
  if (source === "adk" || source === "company") return true
  if (source.startsWith("company:") && source.length > "company:".length) return true
  return repoIds.has(source)
}

function isValidUnitDocPath(docPath: string): boolean {
  if (docPath === "") return true
  if (docPath.includes("\\") || docPath.startsWith("/") || path.isAbsolute(docPath)) return false
  if (docPath.split("/").includes("..")) return false
  return true
}

export function validateCompanyConfig(
  raw: unknown,
): { valid: true; data: CompanyConfig } | { valid: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { valid: false, error: "adk-company.json: must be a JSON object" }
  }

  const obj = raw as Record<string, unknown>

  if (obj.schemaVersion !== 1) {
    return { valid: false, error: "adk-company.json: schemaVersion must be 1" }
  }

  if (typeof obj.title !== "string" || obj.title.trim() === "") {
    return { valid: false, error: "adk-company.json: title must be a non-empty string" }
  }

  if (obj.docs !== undefined) {
    if (typeof obj.docs !== "object" || obj.docs === null || Array.isArray(obj.docs)) {
      return { valid: false, error: "adk-company.json: docs must be an object" }
    }
    const docsObj = obj.docs as Record<string, unknown>
    if (docsObj.include !== undefined) {
      if (!Array.isArray(docsObj.include)) {
        return { valid: false, error: "adk-company.json: docs.include must be an array of strings" }
      }
      for (let i = 0; i < docsObj.include.length; i++) {
        const item = docsObj.include[i]
        if (typeof item !== "string" || item.trim() === "") {
          return { valid: false, error: `adk-company.json: docs.include[${i}] must be a non-empty string` }
        }
        const norm = item.replace(/\\/g, "/")
        if (norm.split("/").includes("..") || path.isAbsolute(item) || norm.startsWith("/")) {
          return { valid: false, error: `adk-company.json: docs.include[${i}] must not contain '..' or absolute paths` }
        }
      }
    }
  }

  const repoIds = new Set<string>()
  if (obj.repos !== undefined) {
    if (!Array.isArray(obj.repos)) {
      return { valid: false, error: "adk-company.json: repos must be an array" }
    }
    for (let i = 0; i < obj.repos.length; i++) {
      const repo = obj.repos[i]
      if (typeof repo !== "object" || repo === null || Array.isArray(repo)) {
        return { valid: false, error: `adk-company.json: repos[${i}] must be an object` }
      }
      const r = repo as Record<string, unknown>
      if (typeof r.id !== "string" || r.id.trim() === "") {
        return { valid: false, error: `adk-company.json: repos[${i}].id must be a non-empty string` }
      }
      repoIds.add(r.id)

      if (typeof r.remote !== "string" || r.remote.trim() === "") {
        return { valid: false, error: `adk-company.json: repos[${i}].remote must be a non-empty string` }
      }

      if (typeof r.path !== "string" || r.path.trim() === "") {
        return { valid: false, error: `adk-company.json: repos[${i}].path must be a non-empty string` }
      }

      const pNorm = r.path.replace(/\\/g, "/")
      const isAbsolute = path.isAbsolute(r.path) || pNorm.startsWith("/") || /^[a-zA-Z]:/.test(pNorm)
      const hasDotDot = pNorm.split("/").includes("..")
      const isAllowedPrefix = pNorm.startsWith("projects/") || pNorm.startsWith("data-company/")

      if (isAbsolute || hasDotDot || !isAllowedPrefix) {
        return {
          valid: false,
          error: `adk-company.json: repos[${i}].path must be under projects/ or data-company/ without '..'`,
        }
      }

      if (r.docs !== undefined) {
        if (typeof r.docs !== "object" || r.docs === null || Array.isArray(r.docs)) {
          return { valid: false, error: `adk-company.json: repos[${i}].docs must be an object` }
        }
        const rDocs = r.docs as Record<string, unknown>
        if (rDocs.title !== undefined && typeof rDocs.title !== "string") {
          return { valid: false, error: `adk-company.json: repos[${i}].docs.title must be a string` }
        }
        if (rDocs.include !== undefined) {
          if (!Array.isArray(rDocs.include)) {
            return { valid: false, error: `adk-company.json: repos[${i}].docs.include must be an array of strings` }
          }
          for (let j = 0; j < rDocs.include.length; j++) {
            const inc = rDocs.include[j]
            if (typeof inc !== "string" || inc.trim() === "") {
              return { valid: false, error: `adk-company.json: repos[${i}].docs.include[${j}] must be a non-empty string` }
            }
            const norm = inc.replace(/\\/g, "/")
            if (norm.split("/").includes("..") || path.isAbsolute(inc) || norm.startsWith("/")) {
              return { valid: false, error: `adk-company.json: repos[${i}].docs.include[${j}] must not contain '..' or absolute paths` }
            }
          }
        }
      }
    }
  }

  if (obj.board !== undefined) {
    if (typeof obj.board !== "object" || obj.board === null || Array.isArray(obj.board)) {
      return { valid: false, error: "adk-company.json: board must be an object" }
    }
    const b = obj.board as Record<string, unknown>
    if (typeof b.repo !== "string" || b.repo.trim() === "") {
      return { valid: false, error: "adk-company.json: board.repo must be a non-empty string" }
    }
    if (!repoIds.has(b.repo)) {
      return { valid: false, error: `adk-company.json: board.repo '${b.repo}' not found in repos` }
    }
    if (typeof b.script !== "string" || b.script.trim() === "") {
      return { valid: false, error: "adk-company.json: board.script must be a non-empty string" }
    }
    const scriptNorm = b.script.replace(/\\/g, "/")
    if (scriptNorm.split("/").includes("..") || path.isAbsolute(b.script) || scriptNorm.startsWith("/")) {
      return { valid: false, error: "adk-company.json: board.script must not contain '..' or absolute paths" }
    }
    if (
      typeof b.port !== "number" ||
      !Number.isInteger(b.port) ||
      b.port < 1 ||
      b.port > 65535
    ) {
      return { valid: false, error: "adk-company.json: board.port must be a valid port number (1-65535)" }
    }
  }

  if (obj.template !== undefined) {
    if (typeof obj.template !== "string" || !VALID_TEMPLATES.has(obj.template)) {
      return {
        valid: false,
        error: "adk-company.json: template must be one of solo, startup, agency, custom",
      }
    }
  }

  if (obj.units !== undefined) {
    if (!Array.isArray(obj.units)) {
      return { valid: false, error: "adk-company.json: units must be an array" }
    }
    const unitIds = new Set<string>()
    for (let i = 0; i < obj.units.length; i++) {
      const unit = obj.units[i]
      if (typeof unit !== "object" || unit === null || Array.isArray(unit)) {
        return { valid: false, error: `adk-company.json: units[${i}] must be an object` }
      }
      const u = unit as Record<string, unknown>
      if (typeof u.id !== "string" || !UNIT_ID_REGEX.test(u.id)) {
        return {
          valid: false,
          error: `adk-company.json: units[${i}].id must match /^[a-z0-9][a-z0-9-]{0,31}$/`,
        }
      }
      if (unitIds.has(u.id)) {
        return { valid: false, error: `adk-company.json: duplicate unit id '${u.id}'` }
      }
      unitIds.add(u.id)

      if (typeof u.label === "string") {
        if (u.label.trim() === "") {
          return { valid: false, error: `adk-company.json: units[${i}].label must be a non-empty string` }
        }
      } else if (typeof u.label === "object" && u.label !== null && !Array.isArray(u.label)) {
        const lbl = u.label as Record<string, unknown>
        if (
          typeof lbl.ko !== "string" ||
          lbl.ko.trim() === "" ||
          typeof lbl.en !== "string" ||
          lbl.en.trim() === ""
        ) {
          return {
            valid: false,
            error: `adk-company.json: units[${i}].label must have non-empty ko and en strings`,
          }
        }
      } else {
        return {
          valid: false,
          error: `adk-company.json: units[${i}].label must be a string or { ko, en } object`,
        }
      }

      if (typeof u.kind !== "string" || !VALID_UNIT_KINDS.has(u.kind)) {
        return {
          valid: false,
          error: `adk-company.json: units[${i}].kind must be one of personal, base, department, platform`,
        }
      }

      if (u.roles !== undefined) {
        if (!Array.isArray(u.roles) || !u.roles.every((r) => typeof r === "string" && r.trim() !== "")) {
          return { valid: false, error: `adk-company.json: units[${i}].roles must be an array of non-empty strings` }
        }
      }

      if (u.docs !== undefined) {
        if (!Array.isArray(u.docs)) {
          return { valid: false, error: `adk-company.json: units[${i}].docs must be an array` }
        }
        for (let j = 0; j < u.docs.length; j++) {
          const d = u.docs[j]
          if (typeof d !== "object" || d === null || Array.isArray(d)) {
            return { valid: false, error: `adk-company.json: units[${i}].docs[${j}] must be an object` }
          }
          const doc = d as Record<string, unknown>
          if (typeof doc.source !== "string" || !isAllowedUnitDocSource(doc.source, repoIds)) {
            return {
              valid: false,
              error: `adk-company.json: units[${i}].docs[${j}].source '${String(doc.source)}' is not allowed`,
            }
          }
          if (typeof doc.path !== "string" || !isValidUnitDocPath(doc.path)) {
            return {
              valid: false,
              error: `adk-company.json: units[${i}].docs[${j}].path must be a relative path without '..', leading '/', or '\\'`,
            }
          }
        }
      }

      if (u.skills !== undefined) {
        if (!Array.isArray(u.skills) || !u.skills.every((s) => typeof s === "string" && s.trim() !== "")) {
          return { valid: false, error: `adk-company.json: units[${i}].skills must be an array of non-empty strings` }
        }
      }

      if (u.approvalPolicy !== undefined) {
        if (typeof u.approvalPolicy !== "object" || u.approvalPolicy === null || Array.isArray(u.approvalPolicy)) {
          return { valid: false, error: `adk-company.json: units[${i}].approvalPolicy must be an object` }
        }
        const ap = u.approvalPolicy as Record<string, unknown>
        if (
          ap.externalSend !== undefined &&
          (typeof ap.externalSend !== "string" || !VALID_APPROVAL_MODES.has(ap.externalSend))
        ) {
          return {
            valid: false,
            error: `adk-company.json: units[${i}].approvalPolicy.externalSend must be require_approval or inherit`,
          }
        }
        if (
          ap.prodDeploy !== undefined &&
          (typeof ap.prodDeploy !== "string" || !VALID_APPROVAL_MODES.has(ap.prodDeploy))
        ) {
          return {
            valid: false,
            error: `adk-company.json: units[${i}].approvalPolicy.prodDeploy must be require_approval or inherit`,
          }
        }
        if (ap.customGates !== undefined) {
          if (
            !Array.isArray(ap.customGates) ||
            !ap.customGates.every((g) => typeof g === "string" && g.trim() !== "")
          ) {
            return {
              valid: false,
              error: `adk-company.json: units[${i}].approvalPolicy.customGates must be an array of non-empty strings`,
            }
          }
        }
      }

      if (u.visibility !== undefined) {
        if (typeof u.visibility !== "string" || !VALID_UNIT_VISIBILITIES.has(u.visibility)) {
          return {
            valid: false,
            error: `adk-company.json: units[${i}].visibility must be open or restricted`,
          }
        }
      }

      if (u.defaultChannels !== undefined) {
        if (
          !Array.isArray(u.defaultChannels) ||
          !u.defaultChannels.every((c) => typeof c === "string" && c.trim() !== "")
        ) {
          return {
            valid: false,
            error: `adk-company.json: units[${i}].defaultChannels must be an array of non-empty strings`,
          }
        }
      }

      if (u.groupHandle !== undefined) {
        if (typeof u.groupHandle !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(u.groupHandle)) {
          return {
            valid: false,
            error: `adk-company.json: units[${i}].groupHandle must be 1-32 letters/digits/_/- without spaces or path characters`,
          }
        }
      }
    }
  }

  let normalizedMessenger: CompanyMessengerConfig | undefined
  if (obj.messenger !== undefined) {
    if (typeof obj.messenger !== "object" || obj.messenger === null || Array.isArray(obj.messenger)) {
      return { valid: false, error: "adk-company.json: messenger must be an object" }
    }
    const m = obj.messenger as Record<string, unknown>
    normalizedMessenger = {}
    if (m.assistantRoleId !== undefined) {
      if (typeof m.assistantRoleId !== "string") {
        return {
          valid: false,
          error: "adk-company.json: messenger.assistantRoleId must be a non-empty role ID matching /^[a-z][a-z0-9_-]{0,63}$/",
        }
      }
      const trimmed = m.assistantRoleId.trim()
      if (!trimmed || !MESSENGER_ROLE_ID_REGEX.test(trimmed)) {
        return {
          valid: false,
          error: "adk-company.json: messenger.assistantRoleId must match /^[a-z][a-z0-9_-]{0,63}$/",
        }
      }
      normalizedMessenger.assistantRoleId = trimmed
    }
  }

  const data: CompanyConfig = normalizedMessenger !== undefined
    ? { ...(obj as unknown as CompanyConfig), messenger: normalizedMessenger }
    : (obj as unknown as CompanyConfig)
  return { valid: true, data }
}

export function resolveUnitSkillsAndPolicy(
  units: readonly CompanyUnitConfig[],
  unitId: string,
): ResolvedUnitSkillsAndPolicy {
  const baseUnits = units.filter((u) => u.kind === "base")
  const targetUnit = units.find((u) => u.id === unitId)

  const orderedUnits: CompanyUnitConfig[] = [...baseUnits]
  if (targetUnit && !baseUnits.some((b) => b.id === targetUnit.id)) {
    orderedUnits.push(targetUnit)
  }

  const skillSet = new Set<string>()
  const gateSet = new Set<string>()
  let externalSend: ApprovalPolicyMode = "inherit"
  let prodDeploy: ApprovalPolicyMode = "inherit"

  for (const unit of orderedUnits) {
    for (const skill of unit.skills ?? []) {
      skillSet.add(skill)
    }
    const ap = unit.approvalPolicy
    if (ap) {
      if (ap.externalSend === "require_approval") externalSend = "require_approval"
      if (ap.prodDeploy === "require_approval") prodDeploy = "require_approval"
      for (const gate of ap.customGates ?? []) {
        gateSet.add(gate)
      }
    }
  }

  return {
    skills: Array.from(skillSet),
    approvalPolicy: {
      externalSend,
      prodDeploy,
      customGates: Array.from(gateSet),
    },
  }
}

export function resolveEffectiveUnitIds(params: {
  units: readonly CompanyUnitConfig[]
  callerGroupHandles: readonly string[]
  agentGroupHandles?: readonly string[]
  callerIsAdmin?: boolean
}): Set<string> {
  const norm = (g: string) => g.trim().normalize("NFC").toLowerCase()
  const callerSet = new Set(params.callerGroupHandles.map(norm).filter(Boolean))
  const hasAgent = params.agentGroupHandles !== undefined
  const effectiveGroups = hasAgent
    ? new Set(params.agentGroupHandles!.map(norm).filter((g) => g !== "" && callerSet.has(g)))
    : callerSet

  const allowed = new Set<string>()
  for (const unit of params.units) {
    if (unit.visibility !== "restricted") {
      allowed.add(unit.id)
      continue
    }
    const requiredHandle = norm(unit.groupHandle ?? unit.id)
    if (effectiveGroups.has(requiredHandle) || (params.callerIsAdmin === true && !hasAgent)) {
      allowed.add(unit.id)
    }
  }
  return allowed
}

export function isDocPathRestrictedForCaller(
  sourceId: string,
  docPath: string,
  units: readonly CompanyUnitConfig[],
  effectiveUnitIds: ReadonlySet<string>,
): boolean {
  const normDocPath = docPath.replace(/\\/g, "/").replace(/^\/+/, "").normalize("NFC").toLowerCase()
  for (const unit of units) {
    if (unit.visibility !== "restricted") continue
    if (effectiveUnitIds.has(unit.id)) continue
    if (!unit.docs || unit.docs.length === 0) continue

    for (const rule of unit.docs) {
      const sourceMatches =
        rule.source === sourceId || (rule.source === "company" && sourceId.startsWith("company:"))
      if (!sourceMatches) continue
      const rulePath = rule.path.replace(/\\/g, "/").replace(/^\/+/, "").normalize("NFC").toLowerCase()
      const cleanRulePath = rulePath.replace(/\/+$/, "")
      if (cleanRulePath === "") return true
      const cleanDocPath = normDocPath.replace(/\/+$/, "")
      if (cleanDocPath === cleanRulePath || cleanDocPath.startsWith(`${cleanRulePath}/`)) {
        return true
      }
    }
  }
  return false
}

export function parseCompanyConfig(
  rawJson: string,
): { valid: true; data: CompanyConfig } | { valid: false; error: string } {
  try {
    const parsed = JSON.parse(rawJson)
    return validateCompanyConfig(parsed)
  } catch (err) {
    return { valid: false, error: `adk-company.json: invalid JSON syntax (${(err as Error).message})` }
  }
}
