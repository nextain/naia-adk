import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  decisionsAuditPath,
  assertDecisionAuditWritable,
  appendDecisionAudit,
  readAuditLog,
  collectDecisions,
  resolveDecisionItem,
  type DecisionAuditEntry,
} from "../src/decisions-service.js"
import { MessengerStore } from "../src/messenger-store.js"
import { createServer } from "../src/server.js"

const APPROVAL_BODY = [
  "1. 제목: [승인 요청] 감사 경로 분리 검증",
  "2. 요약: 읽기 전용 root에서도 승인 해결 가능해야 함",
  "3. 문서: https://docs.example.test/d/env123",
  "PLAN-ENVAAA STEP-ENVBBB",
].join("\n")

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSampleEntry(id: string): DecisionAuditEntry {
  return {
    at: "2026-12-04T07:30:00.000Z",
    id,
    decisionId: id,
    kind: "work",
    action: "acknowledge",
    outcome: "acknowledged",
    actor: "reviewer",
    via: "test",
    title: "샘플 항목",
    comment: null,
  }
}

describe("NAIA_DECISIONS_AUDIT_FILE env override", () => {
  const dirsToCleanup: string[] = []
  const readonlyDirs: string[] = []
  const prevAuditEnv = process.env.NAIA_DECISIONS_AUDIT_FILE

  afterEach(() => {
    if (prevAuditEnv === undefined) delete process.env.NAIA_DECISIONS_AUDIT_FILE
    else process.env.NAIA_DECISIONS_AUDIT_FILE = prevAuditEnv

    for (const dir of readonlyDirs.splice(0).reverse()) {
      try {
        fs.chmodSync(dir, 0o755)
      } catch {}
    }
    for (const dir of dirsToCleanup.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it("keeps default path under root when NAIA_DECISIONS_AUDIT_FILE is unset or empty", () => {
    const root = makeTempDir("adk-audit-default-")
    dirsToCleanup.push(root)

    const expected = path.join(root, ".agents", "work", "state", "decisions-audit.jsonl")
    expect(decisionsAuditPath(root, {})).toBe(expected)
    expect(decisionsAuditPath(root, { NAIA_DECISIONS_AUDIT_FILE: "" })).toBe(expected)
  })

  it("supports assertDecisionAuditWritable, appendDecisionAudit, and readAuditLog on a read-only root", async () => {
    const root = makeTempDir("adk-audit-ro-root-")
    const stateDir = makeTempDir("adk-audit-state-")
    dirsToCleanup.push(root, stateDir)

    fs.chmodSync(root, 0o555)
    readonlyDirs.push(root)

    const auditFile = path.join(stateDir, "nested", "decisions-audit.jsonl")
    const env = { NAIA_DECISIONS_AUDIT_FILE: auditFile }

    expect(decisionsAuditPath(root, env)).toBe(auditFile)
    expect(() => assertDecisionAuditWritable(root, env)).not.toThrow()

    const entry = makeSampleEntry("work:helper:ro-1")
    await appendDecisionAudit(root, entry, env)

    const entries = readAuditLog(root, env)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: "work:helper:ro-1", outcome: "acknowledged" })
    expect(fs.existsSync(auditFile)).toBe(true)
    expect(fs.existsSync(path.join(root, ".agents"))).toBe(false)
  })

  it("resolves work and approval items on a read-only root when NAIA_DECISIONS_AUDIT_FILE is configured", async () => {
    const root = makeTempDir("adk-audit-resolve-ro-")
    const writableDir = makeTempDir("adk-audit-writable-")
    dirsToCleanup.push(root, writableDir)

    // Prepare read-only work-ledger fixture under root before chmod 0o555.
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs", "plan.md"), "# 확인 문서\n", "utf-8")
    fs.mkdirSync(path.join(root, "config"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "config", "work-ledger.json"),
      JSON.stringify({ version: 1, provider: { type: "discord", guild_id: "1" }, roles: [{ role: "helper" }] }),
      "utf-8",
    )
    const ledgerDir = path.join(root, ".agents", "work", "ledger")
    fs.mkdirSync(ledgerDir, { recursive: true })
    fs.writeFileSync(
      path.join(ledgerDir, "helper.json"),
      JSON.stringify({
        version: 1,
        role: "helper",
        report: { every_min: 60, channel: "10", last_msg_id: null, last_at: null },
        publication: { max_subagents: 3 },
        items: [
          {
            id: "confirm-1",
            title: "읽기 전용 루트 확인 항목",
            from: { channel: "10", msg_id: "11", quote: "" },
            due: null,
            status: "waiting_human",
            worker: null,
            links: ["docs/plan.md"],
            checked_at: null,
            note: "확인 요청",
          },
        ],
      }),
      "utf-8",
    )

    // Prepare writable messenger DB outside read-only root.
    const dbPath = path.join(writableDir, "messenger.db")
    const store = new MessengerStore(dbPath)
    const msg = store.createMessage("업무-요청", { id: "boss", kind: "human" }, APPROVAL_BODY)
    store.close()

    for (const roDir of [path.join(root, ".agents", "work"), path.join(root, ".agents"), root]) {
      fs.chmodSync(roDir, 0o555)
      readonlyDirs.push(roDir)
    }

    const auditFile = path.join(writableDir, "decisions-audit.jsonl")
    const env = { NAIA_DECISIONS_AUDIT_FILE: auditFile, NAIA_MESSENGER_DB: dbPath }

    const resolvedWork = await resolveDecisionItem(root, "work:helper:confirm-1", {
      action: "acknowledge",
      actor: "reviewer",
      env,
      dbPath,
    })
    expect(resolvedWork.status).toBe("acknowledged")

    const resolvedApproval = await resolveDecisionItem(root, `approval:${msg.id}`, {
      action: "approve",
      code: "PLAN-ENVAAA STEP-ENVBBB",
      actor: "reviewer",
      actorKind: "human",
      env,
      dbPath,
    })
    expect(resolvedApproval.status).toBe("approved")

    const snap = await collectDecisions(root, { env, dbPath })
    expect(snap.pending.map((i) => i.id)).not.toContain("work:helper:confirm-1")
    expect(snap.pending.map((i) => i.id)).not.toContain(`approval:${msg.id}`)
    expect(snap.history.map((i) => i.id)).toContain("work:helper:confirm-1")
    expect(snap.history.map((i) => i.id)).toContain(`approval:${msg.id}`)
    expect(readAuditLog(root, env).map((e) => e.id)).toEqual(["work:helper:confirm-1", `approval:${msg.id}`])
    expect(fs.existsSync(path.join(root, ".agents", "work", "state"))).toBe(false)
  })

  it("handles POST /api/portal/decisions/:id/resolve with HTTP 200 on a read-only root via process.env.NAIA_DECISIONS_AUDIT_FILE", async () => {
    const root = makeTempDir("adk-audit-http-ro-")
    const writableDir = makeTempDir("adk-audit-http-state-")
    dirsToCleanup.push(root, writableDir)

    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs", "plan.md"), "# HTTP 확인 문서\n", "utf-8")
    fs.mkdirSync(path.join(root, "config"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "config", "work-ledger.json"),
      JSON.stringify({ version: 1, provider: { type: "discord", guild_id: "1" }, roles: [{ role: "helper" }] }),
      "utf-8",
    )
    const ledgerDir = path.join(root, ".agents", "work", "ledger")
    fs.mkdirSync(ledgerDir, { recursive: true })
    fs.writeFileSync(
      path.join(ledgerDir, "helper.json"),
      JSON.stringify({
        version: 1,
        role: "helper",
        report: { every_min: 60, channel: "10", last_msg_id: null, last_at: null },
        publication: { max_subagents: 3 },
        items: [
          {
            id: "http-confirm-1",
            title: "HTTP 확인 항목",
            from: { channel: "10", msg_id: "12", quote: "" },
            due: null,
            status: "waiting_human",
            worker: null,
            links: ["docs/plan.md"],
            checked_at: null,
            note: "HTTP 확인 요청",
          },
        ],
      }),
      "utf-8",
    )

    for (const roDir of [path.join(root, ".agents", "work"), path.join(root, ".agents"), root]) {
      fs.chmodSync(roDir, 0o555)
      readonlyDirs.push(roDir)
    }

    const auditFile = path.join(writableDir, "decisions-audit.jsonl")
    process.env.NAIA_DECISIONS_AUDIT_FILE = auditFile

    const secret = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
    const headers = {
      host: "localhost:3199",
      "x-naia-proxy-secret": secret,
      "x-naia-peer": "127.0.0.1",
      "x-naia-local": "127.0.0.1",
      "x-naia-origin-ok": "1",
      "content-type": "application/json",
    }
    const app = await createServer({
      root,
      port: 3199,
      host: "127.0.0.1",
      messenger: { dbPath: path.join(writableDir, "messenger.db") },
    })
    ;(app as any).proxySecret = secret
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/portal/decisions/work%3Ahelper%3Ahttp-confirm-1/resolve",
        headers,
        payload: JSON.stringify({ action: "acknowledge" }),
      })
      expect(res.statusCode).toBe(200)
      expect(JSON.parse(res.body)).toMatchObject({ ok: true, item: { id: "work:helper:http-confirm-1", status: "acknowledged" } })
      expect(fs.existsSync(auditFile)).toBe(true)
    } finally {
      await app.close()
    }
  })

  it("fails closed for relative, whitespace, traversal, directory, control-char, and symlink paths", async () => {
    const root = makeTempDir("adk-audit-invalid-root-")
    const scratch = makeTempDir("adk-audit-invalid-scratch-")
    dirsToCleanup.push(root, scratch)

    const realFile = path.join(scratch, "real.jsonl")
    fs.writeFileSync(realFile, "", "utf-8")
    const symlinkFile = path.join(scratch, "link.jsonl")
    fs.symlinkSync(realFile, symlinkFile)
    const danglingLink = path.join(scratch, "dangling.jsonl")
    fs.symlinkSync(path.join(scratch, "does-not-exist.jsonl"), danglingLink)

    const realDir = path.join(scratch, "real-dir")
    fs.mkdirSync(realDir)
    const symlinkDir = path.join(scratch, "link-dir")
    fs.symlinkSync(realDir, symlinkDir)

    const invalidValues = [
      "relative/decisions-audit.jsonl",
      "./decisions-audit.jsonl",
      "   ",
      "/tmp/a/../b/decisions-audit.jsonl",
      `${realDir}/`,
      realDir,
      "/",
      "/tmp/audit\0.jsonl",
      "/tmp/audit\n.jsonl",
      symlinkFile,
      danglingLink,
      path.join(symlinkDir, "decisions-audit.jsonl"),
      path.join(symlinkDir, "sub", "decisions-audit.jsonl"),
    ]

    for (const value of invalidValues) {
      const env = { NAIA_DECISIONS_AUDIT_FILE: value }
      expect(() => decisionsAuditPath(root, env), `decisionsAuditPath(${JSON.stringify(value)})`).toThrow()
      expect(() => assertDecisionAuditWritable(root, env), `assertDecisionAuditWritable(${JSON.stringify(value)})`).toThrow()
      expect(() => readAuditLog(root, env), `readAuditLog(${JSON.stringify(value)})`).toThrow()
      await expect(
        appendDecisionAudit(root, makeSampleEntry("work:helper:bad"), env),
        `appendDecisionAudit(${JSON.stringify(value)})`,
      ).rejects.toThrow()
    }
  })
})
