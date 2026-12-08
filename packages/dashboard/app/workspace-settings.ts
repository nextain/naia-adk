import fs from "node:fs"
import path from "node:path"
import { apiBase } from "./api-base.ts"

export type DisplayNameSource = "override-file" | "env" | "adk-json" | "default"

export interface WorkspaceSettingsSnapshot {
  workspaceDisplayName: string
  displayNameSource: DisplayNameSource
  displayNameEditable: boolean
}

export const DEFAULT_DISPLAY_NAME =
  (typeof process !== "undefined" && process.env?.NAIA_TEAM_BRAND_TITLE?.trim()) || "NAIA Team"

/** Nearest ancestor of `start` containing adk.json (or `start` itself). */
export function resolveAdkWorkspaceRoot(start: string): string {
  let dir = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(dir, "adk.json"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return path.resolve(start)
    dir = parent
  }
}

/** Same rules as core normalize: no control line chars, trimmed 1..80. */
function normalizeName(value: unknown): string | null {
  if (typeof value !== "string" || /[\0\r\n]/.test(value)) return null
  const v = value.trim()
  return v.length >= 1 && v.length <= 80 ? v : null
}

function readAdkName(root: string): string | null {
  try {
    return normalizeName(JSON.parse(fs.readFileSync(path.join(root, "adk.json"), "utf-8"))?.name)
  } catch {
    return null
  }
}

export function getWorkspaceDisplayName(root: string): string {
  return readAdkName(root) ?? DEFAULT_DISPLAY_NAME
}

function isSnapshot(v: any): v is WorkspaceSettingsSnapshot {
  return (
    v &&
    typeof v.workspaceDisplayName === "string" &&
    v.workspaceDisplayName.length > 0 &&
    typeof v.displayNameSource === "string"
  )
}

/** Live API snapshot, falling back to the local adk.json of process.cwd(). */
export async function loadWorkspaceSettingsSnapshot(
  fetchImpl: typeof fetch = fetch,
  cwd: string = process.cwd(),
): Promise<WorkspaceSettingsSnapshot> {
  try {
    const res = await fetchImpl(`${apiBase()}/api/workspace/settings`, { cache: "no-store" })
    if (res.ok) {
      const data = await res.json()
      if (isSnapshot(data)) {
        return { ...data, displayNameEditable: data.displayNameEditable === true }
      }
    }
  } catch {}
  const local = readAdkName(resolveAdkWorkspaceRoot(cwd))
  return {
    workspaceDisplayName: local ?? DEFAULT_DISPLAY_NAME,
    displayNameSource: local ? "adk-json" : "default",
    displayNameEditable: false,
  }
}
