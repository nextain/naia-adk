import path from "node:path"
import type { FastifyInstance, FastifyPluginCallback } from "fastify"
import chokidar, { type FSWatcher } from "chokidar"

const WS_OPEN = 1
const IGNORED_WATCH_RE = /(^|[\\/])(\.[^\\/]+|node_modules|\.next|\.git)([\\/]|$)/

export const watchRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const root = (app as FastifyInstance & { adkRoot: string }).adkRoot
  const watchers = new Map<string, FSWatcher>()

  app.get("/*", { websocket: true }, (socket, req) => {
    const watchPath = (req.params as { "*": string })["*"]
    const absPath = watchPath ? path.join(root, watchPath) : root

    const watcher = chokidar.watch(absPath, {
      ignored: (targetPath: string) => IGNORED_WATCH_RE.test(targetPath),
      persistent: true,
      ignoreInitial: true,
      depth: 3,
    })

    const key = `${Date.now()}-${Math.random()}`
    watchers.set(key, watcher)

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      watchers.delete(key)
      Promise.resolve(watcher.close()).catch((err) => {
        app.log.warn(err, "Failed to close file watcher")
      })
    }

    watcher.on("error", (err) => {
      app.log.error(err, "File watcher error")
    })

    watcher.on("all", (event, filePath) => {
      const openState = typeof (socket as any).OPEN === "number" ? (socket as any).OPEN : WS_OPEN
      if (socket.readyState !== openState) return
      try {
        socket.send(JSON.stringify({
          event,
          path: filePath.replace(root, "").replace(/\\/g, "/"),
          timestamp: new Date().toISOString(),
        }))
      } catch (err) {
        app.log.warn(err, "Watch websocket send failed")
        cleanup()
      }
    })

    socket.on("error", (err) => {
      app.log.warn(err, "Watch websocket error")
      cleanup()
    })

    socket.on("close", cleanup)
  })

  app.addHook("onClose", async () => {
    const active = Array.from(watchers.values())
    watchers.clear()
    await Promise.allSettled(active.map((w) => w.close()))
  })

  done()
}
