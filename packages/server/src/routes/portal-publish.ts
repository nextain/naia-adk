import type { FastifyError, FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify"
import crypto from "node:crypto"
import { PublishService } from "../publish-service.js"
import { PublishError } from "../publish-bundle.js"
import { PublishIdentityError, requirePublishIdentity, requireApprover, requirePublishExportService, canApprove } from "../publish-identity.js"
import type { PublishFault } from "../publish-store.js"
import {
  loadCompanyUnitsFromRoot,
  mergePortalUnits,
  resolveEffectiveUnitsContext,
  isDocPathRestrictedForCaller,
  appendDocsRbacAuditLog,
  PortalRbacError,
} from "../portal-rbac.js"
import { resolveTeamContext, TeamContextError, type ResolvedTeamContext } from "../team-context.js"

interface PublishRouteOptions {
  fault?: PublishFault
  messengerDbPath?: string
  messengerTokensFile?: string
}

/**
 * 공개 모드 프록시가 붙인 표시. `portal.ts`의 `isPublicProxyRequest`와 같은 판정:
 * 대시보드는 공개 모드에서 검증한 메일만 `x-naia-user-email`로 넘기고,
 * 내부 모드에서는 이 머리글을 항상 지운다.
 */
function isPublicProxyRequest(request: FastifyRequest): boolean {
  const raw = request.headers["x-naia-user-email"]
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === "string" && first.trim() !== ""
}

// Control characters (C0 + DEL) are never valid in an idempotency key.
const CONTROL_CHARS = new RegExp("[\\x00-\\x1f\\x7f]")

export const portalPublishRoutes: FastifyPluginCallback<PublishRouteOptions> = (app, options, done) => {
  let service: PublishService | undefined
  const tenantServices = new Map<string, PublishService>()
  const getTeamCtx = (request: FastifyRequest): ResolvedTeamContext | null => {
    if ("publishTeamCtx" in (request as any)) return (request as any).publishTeamCtx ?? null
    const routeUrl = request.routeOptions?.url ?? ""
    const allowQueryFallback = routeUrl.includes("/assets/")
    const ctx = resolveTeamContext(request, {
      adkRoot: (app as any).adkRoot as string,
      dbPath: options.messengerDbPath,
      allowQueryFallback,
    })
    ;(request as any).publishTeamCtx = ctx
    return ctx
  }
  const getService = (request: FastifyRequest) => {
    const teamCtx = getTeamCtx(request)
    if (teamCtx) {
      let svc = tenantServices.get(teamCtx.teamSlug)
      if (!svc) {
        svc = new PublishService(
          teamCtx.tenantRoot,
          process.env,
          (app as any).folderCheckContext ?? undefined,
          options.fault,
          teamCtx.teamSlug,
        )
        tenantServices.set(teamCtx.teamSlug, svc)
      }
      return svc
    }
    return (service ??= new PublishService(
      (app as any).adkRoot,
      process.env,
      (app as any).folderCheckContext ?? undefined,
      options.fault,
    ))
  }
  const getUnitsAndRbac = (request: FastifyRequest) => {
    const teamCtx = getTeamCtx(request)
    const root = teamCtx?.tenantRoot ?? ((app as any).adkRoot as string)
    const teamSlug = teamCtx?.teamSlug ?? null
    const units = mergePortalUnits(loadCompanyUnitsFromRoot(root), options.messengerDbPath, teamSlug)
    const rbacCtx = resolveEffectiveUnitsContext(request, units, {
      dbPath: options.messengerDbPath,
      tokensFile: options.messengerTokensFile,
      teamSlug,
    })
    return { root, units, rbacCtx }
  }
  const assertPublishDocAllowed = (request: FastifyRequest, sourceId: string, docPath: string) => {
    const { root, units, rbacCtx } = getUnitsAndRbac(request)
    if (rbacCtx && units && isDocPathRestrictedForCaller(sourceId, docPath, units, rbacCtx.effectiveUnitIds)) {
      appendDocsRbacAuditLog(root, {
        action: "restricted_publish_denied",
        caller: rbacCtx.caller,
        source: sourceId,
        path: docPath,
        callerGroups: rbacCtx.callerGroups,
        agentGroups: rbacCtx.agentGroups,
      })
      throw new PublishError(404, "DOCUMENT_NOT_FOUND", "문서를 찾지 못했습니다")
    }
  }
  // 현재 설정의 경로와, 실제로 내주는 보관판(revisions)의 경로를 모두 검사한다.
  // 설정이 없거나 깨져도 보관판 경로로 닫힌다. 판 경로도 못 얻으면 서비스가 이전처럼 404/403 으로 답한다.
  const assertPublishSlugAllowed = (request: FastifyRequest, svc: PublishService, slug: string, revisions: unknown[] = []) => {
    const ref = svc.descriptorRef(slug)
    if (ref) assertPublishDocAllowed(request, ref.source, ref.path)
    for (const archived of svc.archivedRefs(slug, revisions)) assertPublishDocAllowed(request, archived.source, archived.path)
  }
  const sendError = (request: FastifyRequest, reply: FastifyReply, error: any) => {
    if (error instanceof TeamContextError) {
      const code =
        error.statusCode === 400
          ? "INVALID_TEAM"
          : error.statusCode === 401
            ? "UNAUTHORIZED"
            : error.statusCode === 403
              ? "TEAM_FORBIDDEN"
              : "TEAM_NOT_FOUND"
      return reply.code(error.statusCode).send({ ok: false, code, message: error.message, retryable: false, request_id: request.id ?? crypto.randomUUID(), operation_id: null, issues: [] })
    }
    if (error instanceof PortalRbacError) {
      return reply.code(error.statusCode).send({ ok: false, code: error.statusCode === 401 ? "UNAUTHORIZED" : "RBAC_UNAVAILABLE", message: error.message, retryable: error.statusCode >= 500, request_id: request.id ?? crypto.randomUUID(), operation_id: null, issues: [] })
    }
    const reportedStatus = typeof error.status === "number" ? error.status : typeof error.statusCode === "number" ? error.statusCode : 503
    const status = reportedStatus >= 400 && reportedStatus <= 599 ? reportedStatus : 503
    const safe = error instanceof PublishError || error.name === "PublishIdentityError"
    const code = safe ? error.code : "PUBLISH_UNAVAILABLE"
    return reply.code(status).send({ ok: false, code, message: safe ? error.message : "게시 확인 처리를 마치지 못했습니다", retryable: status >= 500, request_id: request.id ?? crypto.randomUUID(), operation_id: error.operation_id ?? null, issues: error.issues ?? (error.field ? [{ field: error.field }] : []) })
  }
  // 본문 파싱 실패도 게시 응답의 캐시·오류 계약을 따른다.
  // 공개 모드 프록시가 붙인 표시가 있으면 게시 API 전체를 거절한다(방어막).
  // 대시보드 공개 앞문이 인코딩 별칭까지 막지만, 직접 닿는 경우를 대비해
  // 내보내기 줄(export queue)까지 포함한 모든 게시 경로에서 fail closed.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store")
    if (isPublicProxyRequest(request)) {
      return sendError(request, reply, new PublishIdentityError(403, "publish_public_forbidden", "공개 경로에서는 게시 API를 사용할 수 없습니다."))
    }
    try {
      getTeamCtx(request)
    } catch (error: any) {
      return sendError(request, reply, error)
    }
  })
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    const failure = error.code?.startsWith("FST_ERR_CTP_")
      ? new PublishError(error.statusCode ?? 400, "REQUEST_INVALID", "요청 본문을 확인해 주세요")
      : error
    return sendError(request, reply, failure)
  })
  const approvalGate = async (request: FastifyRequest, reply: FastifyReply) => {
    if (process.env.PUBLISH_GATEWAY_OVERWRITE_CONFIRMED !== "1") {
      try { requireApprover("") } catch (error) { return sendError(request, reply, error) }
    }
  }
  const run = async (request: FastifyRequest, reply: FastifyReply, write: boolean, action: (service: PublishService, actor: string) => Promise<any>, approval = false) => {
    try {
      // 승인 권한은 원시 URL 표기와 무관하게 실제 선택된 처리기에서 검사한다.
      if (approval && process.env.PUBLISH_GATEWAY_OVERWRITE_CONFIRMED !== "1") requireApprover("")
      const actor = requirePublishIdentity(request, process.env, write)
      if (approval) requireApprover(actor)
      const result = await action(getService(request), actor)
      if (result && "status" in result && "body" in result) return reply.code(result.status).send(result.body)
      return reply.send(result)
    } catch (error: any) {
      return sendError(request, reply, error)
    }
  }
  const params = (request: FastifyRequest) => request.params as { slug: string; revision_id: string; asset_hash: string; operation_id: string }
  const body = (request: FastifyRequest, keys: string[]): any => {
    const value = request.body as any
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key)) || keys.some((key) => typeof value[key] !== "string" || !value[key])) throw new PublishError(400, "REQUEST_INVALID", "요청 값을 확인해 주세요")
    for (const key of keys) {
      const pattern = key === "review_id" ? /^review_[a-f0-9]{64}$/ : key === "revision_id" ? /^rev_[a-f0-9]{64}$/ : /^[a-f0-9]{64}$/
      if (!pattern.test(value[key])) throw new PublishError(400, "REQUEST_INVALID", "요청 지문을 확인해 주세요")
    }
    return value
  }
  const key = (request: FastifyRequest): string => {
    let count = 0
    for (let i = 0; i < request.raw.rawHeaders.length; i += 2) if (request.raw.rawHeaders[i].toLowerCase() === "idempotency-key") count++
    const value = request.headers["idempotency-key"]
    if (count !== 1 || typeof value !== "string") throw new PublishError(400, "IDEMPOTENCY_KEY_REQUIRED", "단일 멱등키가 필요합니다")
    return value
  }
  const exportKey = (request: FastifyRequest): string => {
    const value = key(request)
    if (!value || value.length > 200 || CONTROL_CHARS.test(value)) throw new PublishError(400, "REQUEST_INVALID", "멱등키를 확인해 주세요")
    return value
  }
  const exportStatus = (request: FastifyRequest): { state: "saved" | "published" | "failed"; failure_code?: string } => {
    const value = request.body as Record<string, unknown>
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((name) => !["state", "failure_code"].includes(name)) ||
        !["saved", "published", "failed"].includes(String(value.state))) throw new PublishError(400, "REQUEST_INVALID", "내보내기 상태를 확인해 주세요")
    if (value.state === "failed") {
      if (typeof value.failure_code !== "string" || !/^[A-Z0-9_]{1,64}$/.test(value.failure_code)) throw new PublishError(400, "REQUEST_INVALID", "실패 코드를 확인해 주세요")
      return { state: "failed", failure_code: value.failure_code }
    }
    if (value.failure_code !== undefined) throw new PublishError(400, "REQUEST_INVALID", "실패 코드는 실패 상태에서만 보낼 수 있습니다")
    return { state: value.state as "saved" | "published" }
  }
  const runExport = async (request: FastifyRequest, reply: FastifyReply, action: (service: PublishService) => Promise<any>) => {
    try {
      if (process.env.PUBLISH_GATEWAY_OVERWRITE_CONFIRMED !== "1") {
        throw new PublishIdentityError(403, "publish_gateway_unconfirmed", "게시 내보내기 기능이 아직 준비되지 않았습니다.")
      }
      requirePublishExportService(request, process.env)
      return reply.send(await action(getService(request)))
    } catch (error) {
      return sendError(request, reply, error)
    }
  }
  app.get("/document", (request, reply) => run(request, reply, false, (service) => {
    const query = request.query as Record<string, unknown>
    if (Object.keys(query).some((name) => name !== "source" && name !== "path") || typeof query.source !== "string" || !query.source || typeof query.path !== "string" || !query.path) throw new PublishError(400, "REQUEST_INVALID", "문서 출처와 경로를 확인해 주세요")
    assertPublishDocAllowed(request, query.source, query.path)
    return service.document(query.source, query.path)
  }))
  app.get("/review-todos", (request, reply) => run(request, reply, false, async (service, actor) => {
    try {
      const res = await service.todos(actor)
      const { units, rbacCtx } = getUnitsAndRbac(request)
      if (rbacCtx && units && Array.isArray(res.tasks)) {
        res.tasks = res.tasks.filter((task: any) => {
          const slug = typeof task?.slug === "string" ? task.slug : ""
          if (!slug) return false
          try {
            const { descriptor } = service.descriptor(slug)
            return !isDocPathRestrictedForCaller(descriptor.source, descriptor.path, units, rbacCtx.effectiveUnitIds)
          } catch {
            return false
          }
        })
      }
      return res
    } catch (error) {
      if (error instanceof PublishError || error instanceof PortalRbacError) throw error
      throw new PublishError(503, "REVIEW_TASK_READ_FAILED", "게시 확인 할 일을 불러오지 못했습니다")
    }
  }))
  app.get("/export-queue", (request, reply) => runExport(request, reply, (service) => {
    if (Object.keys(request.query as Record<string, unknown>).length) throw new PublishError(400, "REQUEST_INVALID", "내보내기 조회 조건을 확인해 주세요")
    return service.exportQueue()
  }))
  // 브라우저용 결과 어댑터. 서비스 토큰은 브라우저에 보내지 않고, 승인 권한만 UI 표시용으로 돌려준다.
  app.get("/results", (request, reply) => run(request, reply, false, async (service, actor) => {
    const queue = await service.exportQueue()
    const { units, rbacCtx } = getUnitsAndRbac(request)
    const revisions =
      rbacCtx && units && Array.isArray(queue.revisions)
        ? queue.revisions.filter((rev: any) => {
            const slug = typeof rev?.slug === "string" ? rev.slug : ""
            if (!slug) return false
            try {
              const { descriptor } = service.descriptor(slug)
              return !isDocPathRestrictedForCaller(descriptor.source, descriptor.path, units, rbacCtx.effectiveUnitIds)
            } catch {
              return false
            }
          })
        : queue.revisions
    return {
      ...queue,
      revisions,
      can_retry: canApprove(actor, process.env),
    }
  }))
  app.post("/export-queue/:slug/:revision_id/:site/:language/claim", (request, reply) => runExport(request, reply, (service) => {
    const params = request.params as { slug: string; revision_id: string; site: string; language: string }
    return service.claimExportCell(params.slug, params.revision_id, params.site, params.language, exportKey(request))
  }))
  app.post("/export-queue/:slug/:revision_id/:site/:language/retry", (request, reply) => runExport(request, reply, (service) => {
    const params = request.params as { slug: string; revision_id: string; site: string; language: string }
    return service.retryExportCell(params.slug, params.revision_id, params.site, params.language, exportKey(request))
  }))
  app.put("/export-queue/:slug/:revision_id/:site/:language/status", (request, reply) => runExport(request, reply, (service) => {
    const params = request.params as { slug: string; revision_id: string; site: string; language: string }
    const update = exportStatus(request)
    return service.updateExportCell(params.slug, params.revision_id, params.site, params.language, exportKey(request), update.state, update.failure_code)
  }))
  app.get("/operations/:operation_id", (request, reply) => run(request, reply, false, async (service, actor) => {
    const res = await service.operationStatus(actor, params(request).operation_id)
    const opSlug = typeof (res as any)?.scope?.slug === "string" ? (res as any).scope.slug : ""
    if (opSlug) {
      assertPublishSlugAllowed(request, service, opSlug, [(res as any)?.result?.revision_id])
    }
    return res
  }))
  app.get("/:slug/status", (request, reply) => run(request, reply, false, (service, actor) => {
    assertPublishSlugAllowed(request, service, params(request).slug)
    return service.status(actor, params(request).slug).then((res) => {
      // 설정이 없어도 내주는 승인판·현재판의 경로로 닫는다(status 는 승인 이력이 있으면 설정 없이도 200).
      assertPublishSlugAllowed(request, service, params(request).slug, [(res as any).approved_revision_id, (res as any).revision_id])
      return res
    })
  }))
  app.post("/:slug/request-review", (request, reply) => run(request, reply, true, (service, actor) => {
    assertPublishSlugAllowed(request, service, params(request).slug)
    return service.requestReview(actor, params(request).slug, key(request), body(request, ["saved_revision"]))
  }))
  app.get("/:slug/preview", (request, reply) => run(request, reply, false, (service, actor) => {
    assertPublishSlugAllowed(request, service, params(request).slug)
    const query = request.query as { review_id: string; revision_id: string }
    return service.preview(actor, params(request).slug, query.review_id, query.revision_id)
  }))
  app.post("/:slug/approve", { onRequest: approvalGate }, (request, reply) => run(request, reply, true, (service, actor) => {
    assertPublishSlugAllowed(request, service, params(request).slug)
    return service.approve(actor, params(request).slug, key(request), body(request, ["review_id", "revision_id", "saved_revision", "preview_hash"]))
  }, true))
  app.get("/:slug/revisions/:revision_id", (request, reply) => run(request, reply, false, (service) => {
    assertPublishSlugAllowed(request, service, params(request).slug, [params(request).revision_id])
    return service.approvedRevision(params(request).slug, params(request).revision_id)
  }))
  app.get("/:slug/revisions/:revision_id/assets/:asset_hash", (request, reply) => run(request, reply, false, async (service) => {
    const { slug, revision_id, asset_hash } = params(request)
    assertPublishSlugAllowed(request, service, slug, [revision_id])
    const { bytes, format } = await service.asset(slug, revision_id, asset_hash)
    reply.type(format === "jpg" ? "image/jpeg" : `image/${format}`).header("X-Content-Type-Options", "nosniff")
    return bytes
  }))
  done()
}
