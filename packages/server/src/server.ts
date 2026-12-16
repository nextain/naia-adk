import Fastify, { FastifyInstance } from "fastify"
import path from "node:path"
import cors from "@fastify/cors"
import websocket from "@fastify/websocket"
import { messengerDbPath } from "./decisions-service.js"
import { workspaceRoutes } from "./routes/workspace.js"
import { skillRoutes } from "./routes/skills.js"
import { watchRoutes } from "./routes/watch.js"
import { portalRoutes } from "./routes/portal.js"
import { portalPublishRoutes } from "./routes/portal-publish.js"
import type { PublishFault } from "./publish-store.js"
import { loadInstanceConfig } from "./instance-config.js"
import { portalMessengerRoutes, messengerEnabled, type MessengerOptions } from "./routes/portal-messenger.js"
import { createPairingContext, extPairingRoutes, type MutablePairingContext } from "./messenger-pairing.js"
import { portalTeamsRoutes } from "./routes/portal-teams.js"
import { portalHtmlPreviewRoutes } from "./routes/portal-html-preview.js"
import {
  validateHost,
  validatePath,
  writeProxySecret,
  evaluateTrust,
  formatTrustLog,
  TrustDecision,
} from "./security.js"
import type { FolderCheckContext } from "./view-folders.js"
import type { DocSyncOptions, DocSyncService } from "./doc-sync.js"

export interface ServerConfig {
  root: string
  port: number
  host: string
  folderCheckContext?: FolderCheckContext
  beforeRenameHook?: () => Promise<void> | void
  beforeAssetWriteHook?: () => Promise<void> | void
  publishFault?: PublishFault
  messenger?: MessengerOptions
  docSync?: DocSyncService
  docSyncOptions?: DocSyncOptions
  /** Shared personal schedule directory for calendar feeds and the messenger alarm watcher. */
  personalScheduleDir?: string
  /** Delegation allowlist (`agentRole -> owner account keys`) for `/schedule/personal`. */
  personalScheduleDelegates?: Record<string, string[]>
  /** Append-only JSONL audit file for `/schedule/personal` delegation. */
  personalScheduleAuditFile?: string
  /** Storage dir for internal HTML previews (`/api/portal/previews`). */
  previewsDir?: string
}

export function getExpectedPort(app: FastifyInstance, configPort: number): number {
  const addr = app.server.address()
  if (addr && typeof addr === "object" && "port" in addr && addr.port > 0) {
    return addr.port
  }
  return configPort
}

export async function createServer(config: ServerConfig) {
  const app = Fastify({
    logger: {
      redact: {
        paths: ["req.headers['x-pairing-claim-secret']", "req.headers['x-ax-agent-token']"],
        censor: "[REDACTED]",
      },
      serializers: {
        req(request) {
          const rawUrl = typeof request.url === "string" ? request.url : ""
          const safeUrl = rawUrl
            .replace(/(\/api\/ext\/pair\/)[^/?#]+/i, "$1[REDACTED]")
            .replace(/([?&]token=)[^&#]*/i, "$1[REDACTED]")
          return {
            method: request.method,
            url: safeUrl,
            host: request.headers?.host,
            remoteAddress: request.ip,
          }
        },
      },
    },
  })

  // End long-lived SSE responses before Fastify waits for HTTP connections.
  const close = app.close.bind(app)
  app.close = ((...args: any[]) => {
    app.server.emit("messengerShutdown")
    return (close as any)(...args)
  }) as typeof app.close

  // CORS 끔
  await app.register(cors, { origin: false })
  await app.register(websocket)

  const docsReadOnly = loadInstanceConfig(config.root).docsReadOnly

  app.decorate("adkRoot", config.root)
  app.decorate("proxySecret", null as string | null)
  app.decorate("folderCheckContext", config.folderCheckContext ?? null)
  app.decorateRequest("trust", null as TrustDecision | null)

  // 요청 보호 검사 (Host 검사, 경로 탈출 검사, 믿음 판정)
  app.addHook("onRequest", async (request, reply) => {
    // 1. Host 검사: 127.0.0.1, localhost, [::1]과 자기 포트가 아니면 421
    const expectedPort = getExpectedPort(app, config.port)
    if (!validateHost(request.headers.host, expectedPort)) {
      reply.code(421).send({ error: "Misdirected Request" })
      return
    }

    // 2. 경로 탈출 검사: request.raw.url 경로 부분에 '.', '..' 조각, %2e, %2f, %5c, 역슬래시가 있으면 400
    if (!validatePath(request.raw.url)) {
      reply.code(400).send({ error: "Invalid path" })
      return
    }

    // 읽기 전용 인스턴스에서는 게시 요청·승인을 포함해 모든 쓰기 동사를 막는다.
    if (docsReadOnly && !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())) {
      reply.code(403).send({ error: "Forbidden" })
      return
    }

    // 3. 믿음 판정
    const proxySecret = (app as any).proxySecret as string | null
    const trust = evaluateTrust(request.headers, proxySecret)
    ;(request as any).trust = trust

    // 4. 한 줄 판정 로그
    const rawLocal = Array.isArray(request.headers["x-naia-local"])
      ? request.headers["x-naia-local"][0]
      : request.headers["x-naia-local"]
    const rawOriginOk = Array.isArray(request.headers["x-naia-origin-ok"])
      ? request.headers["x-naia-origin-ok"][0]
      : request.headers["x-naia-origin-ok"]
    const localStr = rawLocal ?? "none"
    const originOkStr = rawOriginOk ?? ""
    const logLine = `${formatTrustLog(trust)}·local ${localStr}·origin-ok ${originOkStr}`
    console.log(logLine)
    request.log.info(logLine)
  })

  // listen 성공 시 프록시 비밀 값 생성 및 저장
  app.addHook("onListen", async () => {
    const actualPort = getExpectedPort(app, config.port)
    if (actualPort > 0 && !(app as any).proxySecret) {
      const { secret } = writeProxySecret(actualPort)
      ;(app as any).proxySecret = secret
    }
  })

  app.register(workspaceRoutes, { prefix: "/api/workspace" })
  app.register(skillRoutes, { prefix: "/api/skills" })
  // /api/files 라우트 등록 제거됨
  app.register(watchRoutes, { prefix: "/api/ws" })
  // Shared with the messenger plugin, which turns it off when its DB or spool cannot be created.
  const messengerStatus = { enabled: messengerEnabled() }
  const personalScheduleDir = config.personalScheduleDir ?? config.messenger?.personalScheduleDir
  // Effective messenger DB path, resolved once: explicit `messenger.dbPath`
  // wins, otherwise the env/default resolver. Both portal route trees and
  // `collectDecisions` healing read this same path, so a custom dbPath is
  // never silently replaced by the default location.
  const configuredDbPath = config.messenger?.dbPath
  const resolvedMessengerDbPath =
    typeof configuredDbPath === "string" && configuredDbPath
      ? path.isAbsolute(configuredDbPath) ? configuredDbPath : path.join(config.root, configuredDbPath)
      : messengerDbPath(config.root)
  app.register(portalRoutes, {
    prefix: "/api/portal",
    beforeRename: config.beforeRenameHook,
    beforeAssetWrite: config.beforeAssetWriteHook,
    messengerStatus,
    messengerDbPath: resolvedMessengerDbPath,
    messengerTokensFile: config.messenger?.tokensFile,
    personalScheduleDir,
    personalScheduleDelegates: config.personalScheduleDelegates,
    personalScheduleAuditFile: config.personalScheduleAuditFile,
    postGuard: config.messenger?.postGuard,
    docSync: config.docSync,
    docSyncOptions: config.docSyncOptions,
  })
  app.register(portalPublishRoutes, {
    prefix: "/api/portal/publish",
    fault: config.publishFault,
    messengerDbPath: resolvedMessengerDbPath,
    messengerTokensFile: config.messenger?.tokensFile,
  })
  app.register(portalTeamsRoutes, { prefix: "/api/portal/teams", dbPath: resolvedMessengerDbPath, adkRoot: config.root, messengerStatus })
  app.register(portalHtmlPreviewRoutes, {
    prefix: "/api/portal/previews",
    messengerTokensFile: config.messenger?.tokensFile,
    previewsDir: config.previewsDir,
  })

  if (messengerStatus.enabled) {
    const pairingContext = createPairingContext({
      now: config.messenger?.now,
      perIpLimitPerMin: config.messenger?.pairingPerIpLimitPerMin,
      perSecretLimitPerMin: config.messenger?.pairingPerSecretLimitPerMin,
    }) as MutablePairingContext
    app.register(portalMessengerRoutes, {
      prefix: "/api/portal/messenger",
      ...config.messenger,
      personalScheduleDir,
      adkRoot: config.root,
      dbPath: resolvedMessengerDbPath,
      status: messengerStatus,
      pairingContext,
    })
    app.register(extPairingRoutes, {
      prefix: "/api/ext/pair",
      context: pairingContext,
    })
  }

  app.get("/api/health", async () => ({
    ok: true,
    status: "ok",
    root: config.root,
    timestamp: new Date().toISOString(),
  }))

  return app
}

/**
 * fd of a port inherited through systemd socket activation, or null to listen on the configured port.
 * sd_listen_fds rules: trust it only when LISTEN_PID is this process; fds start at 3; accept exactly one.
 * The tsx CLI spawns a child that reuses fd 3, so run with the `node --import tsx` loader to inherit it.
 */
export function inheritedSocketFd(env: NodeJS.ProcessEnv = process.env, pid: number = process.pid): number | null {
  if (env.LISTEN_FDS === undefined || env.LISTEN_PID !== String(pid)) return null
  if (env.LISTEN_FDS !== "1") throw new Error(`Expected one inherited socket, got LISTEN_FDS=${env.LISTEN_FDS}`)
  return 3
}

export async function startServer(config: ServerConfig) {
  const app = await createServer(config)
  const fd = inheritedSocketFd()
  await app.listen(fd === null ? { port: config.port, host: config.host } : ({ fd } as any))
  return app
}
