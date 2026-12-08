import type { FastifyInstance, FastifyPluginCallback } from "fastify"
import {
  loadProjectIndex,
  loadAgentsRules,
  getWorkspaceMeta,
  classifySubmodules,
  buildFileTree,
  resolveIndexPresence,
  inspectWorkspaceSettings,
  saveWorkspaceDisplayName,
  DisplayNameError,
} from "@naia-adk/core"

export const workspaceRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const root = (app as FastifyInstance & { adkRoot: string }).adkRoot

  app.get("/meta", async () => {
    const meta = getWorkspaceMeta(root)
    const rules = loadAgentsRules(root)
    return { meta, rules: rules ? Object.keys(rules as Record<string, unknown>) : [] }
  })

  app.get("/settings", async () => {
    const snap = inspectWorkspaceSettings(root)
    if (snap.displayNameSource === "default") {
      const brand = process.env.NAIA_TEAM_BRAND_TITLE?.trim()
      return { ...snap, workspaceDisplayName: brand || "NAIA Team" }
    }
    return snap
  })

  app.patch("/settings/display-name", async (req, reply) => {
    const trust = (req as any).trust
    if (trust?.trusted !== true || trust?.originOk !== true) {
      return reply.code(403).send({ error: "Forbidden" })
    }
    const body = req.body as { displayName?: unknown } | null
    if (!body || typeof body !== "object" || typeof body.displayName !== "string") {
      return reply.code(400).send({ error: "displayName (string) required" })
    }
    try {
      const r = saveWorkspaceDisplayName(root, body.displayName)
      return { workspaceDisplayName: r.workspaceDisplayName, displayNameSource: r.displayNameSource }
    } catch (e) {
      if (e instanceof DisplayNameError && e.code === "invalid") {
        return reply.code(400).send({ error: e.message })
      }
      if (e instanceof DisplayNameError && e.code === "unsafe-path") {
        return reply.code(403).send({ error: "Forbidden" })
      }
      return reply.code(500).send({ error: "Failed to save display name" })
    }
  })

  app.get("/index", async () => {
    const index = loadProjectIndex(root)
    if (!index) return { error: "No project-index.yaml found" }
    // Stamp on-disk presence so the dashboard distinguishes declared vs present
    // (upstream issue #11). Additive — existing yaml keys are preserved.
    return resolveIndexPresence(root, index)
  })

  app.get("/tree", async (req) => {
    const query = req.query as { path?: string; depth?: string }
    const dirPath = query.path || ""
    const depth = parseInt(query.depth || "2", 10)
    const index = loadProjectIndex(root)
    const categories = index ? classifySubmodules(index) : new Map()

    const tree = buildFileTree(root, dirPath, depth)
    return { tree, categories: Object.fromEntries(categories) }
  })

  app.get("/classify", async () => {
    const index = loadProjectIndex(root)
    if (!index) return { error: "No project-index.yaml found" }
    const categories = classifySubmodules(index)
    return Object.fromEntries(categories)
  })

  done()
}
