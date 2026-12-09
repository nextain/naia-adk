import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { createServer } from "../src/server.js"
import { MessengerStore } from "../src/messenger-store.js"
import { hashBytes, type PublishDescriptor } from "../src/publish-bundle.js"
import { PUBLISH_FIXTURE_TARGETS_JSON, SITE_ALPHA, SITE_BETA } from "./publish-fixtures.js"

const secret = "publish-test-proxy-secret"
const actor = "test-gate:owner"
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")
const sourceId = "company:testco"
const docPath = "finance/payroll.md"
const base = { host: "localhost:3175", "x-naia-proxy-secret": secret, "x-naia-peer": "127.0.0.1", "x-naia-local": "1", "x-naia-origin-ok": "1", "x-naia-actor-id": actor, "x-naia-actor-verified": "1", "x-naia-gate-verified": "1" }
const as = (account: string) => ({ ...base, "x-ax-account-key": account })

// 제한 단위(finance) 문서를 게시·승인한 뒤 게시 설정이 사라지거나 깨져도, 보관판·상태·처리 기록은 비멤버에게 열리지 않는다(실패 닫힘).
describe("게시 RBAC 실패 닫힘 — 설정이 없을 때의 읽기 경로", () => {
  let directory: string, root: string, state: string
  let app: Awaited<ReturnType<typeof createServer>>
  let descriptor: PublishDescriptor
  const descriptorFile = () => path.join(state, "descriptors", "fin-post.json")
  const url = (suffix: string) => `/api/portal/publish/${suffix}`

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "publish-rbac-"))
    root = path.join(directory, "workspace")
    state = path.join(directory, "state")
    const companyDir = path.join(root, "data-company", "testco")
    fs.mkdirSync(path.join(companyDir, "finance/assets"), { recursive: true })
    fs.mkdirSync(path.join(state, "descriptors"), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(companyDir, "adk-company.json"), JSON.stringify({
      schemaVersion: 1, title: "TestCo", docs: { include: ["finance"] },
      units: [{ id: "admin-finance", label: { ko: "재무", en: "Finance" }, kind: "department", visibility: "restricted", groupHandle: "finance-team", docs: [{ source: "company", path: "finance/" }] }],
    }))
    fs.writeFileSync(path.join(companyDir, docPath), "안내\n\n## 본문\n\n# 급여 제목\n\n급여 비밀 본문\n![그림](assets/hero.png)\n\n---\n\n## 근거표\n내부\n")
    fs.writeFileSync(path.join(companyDir, "finance/assets/hero.png"), png)
    const dbPath = path.join(root, "data-company", "messenger", "messenger.db")
    const prev = process.env.NAIA_ADMIN_ACCOUNTS
    process.env.NAIA_ADMIN_ACCOUNTS = "cfo"
    const store = new MessengerStore(dbPath)
    try {
      store.createGroup({ handle: "finance-team", name: "재무팀", has_docs_box: true, visibility: "restricted", members: [{ member_id: "cfo", member_kind: "human" }] }, { id: "cfo", kind: "human" })
    } finally {
      store.close()
      if (prev === undefined) delete process.env.NAIA_ADMIN_ACCOUNTS
      else process.env.NAIA_ADMIN_ACCOUNTS = prev
    }
    const keys = crypto.generateKeyPairSync("ed25519")
    const keyFile = path.join(directory, "signing.pem")
    fs.writeFileSync(keyFile, keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })
    vi.stubEnv("PUBLISH_STATE_DIR", state)
    vi.stubEnv("XDG_RUNTIME_DIR", path.join(directory, "runtime"))
    vi.stubEnv("PUBLISH_GATEWAY_SCOPE", "test-gate")
    vi.stubEnv("PUBLISH_GATEWAY_OVERWRITE_CONFIRMED", "1")
    vi.stubEnv("PUBLISH_APPROVER_IDS", actor)
    vi.stubEnv("PUBLISH_SIGNING_KEY_FILE", keyFile)
    vi.stubEnv("PUBLISH_SIGNING_KEY_ID", "test-key")
    vi.stubEnv("PUBLISH_PUBLIC_KEYS", JSON.stringify({ "test-key": keys.publicKey.export({ type: "spki", format: "pem" }).toString() }))
    vi.stubEnv("NAIA_PUBLISH_TARGETS_JSON", PUBLISH_FIXTURE_TARGETS_JSON)
    descriptor = { source: sourceId, path: docPath, slug: "fin-post", body_selector: { start_heading: "## 본문", end_heading: "## 근거표", separator: "---" }, frontmatter: { kind: "post", slug: "fin-post", title: "급여 게시", summary: "요약", date: "2030-11-04T20:00+09:00", targets: [SITE_ALPHA, SITE_BETA], languages: { [SITE_ALPHA]: ["ko", "en"], [SITE_BETA]: ["ko", "en"] }, hero: "assets/hero.png", site_beta_category: "beta-a" }, asset_roots: ["assets"], asset_path_map: {}, media_map: { ko: { ready: true, hero: "assets/hero.png", body_images: ["assets/hero.png"] }, en: { ready: false } } } as PublishDescriptor
    fs.writeFileSync(descriptorFile(), JSON.stringify(descriptor))
    app = await createServer({ root, port: 3175, host: "127.0.0.1", messenger: { dbPath } })
    ;(app as any).proxySecret = secret
  })
  afterEach(async () => { vi.restoreAllMocks(); await app?.close(); vi.unstubAllEnvs(); fs.rmSync(directory, { recursive: true, force: true }) })

  const approveAsMember = async () => {
    const review = await app.inject({ method: "POST", url: url("fin-post/request-review"), headers: { ...as("cfo"), "idempotency-key": "r1" }, payload: { saved_revision: hashBytes(fs.readFileSync(path.join(root, "data-company/testco", docPath))) } })
    expect(review.statusCode, review.body).toBe(201)
    const r = review.json()
    const view = await app.inject({ url: url(`fin-post/preview?${new URLSearchParams({ review_id: r.review_id, revision_id: r.revision_id })}`), headers: as("cfo") })
    expect(view.statusCode, view.body).toBe(200)
    const v = view.json()
    const approved = await app.inject({ method: "POST", url: url("fin-post/approve"), headers: { ...as("cfo"), "idempotency-key": "a1" }, payload: { review_id: r.review_id, revision_id: r.revision_id, saved_revision: v.saved_revision, preview_hash: v.preview_hash } })
    expect(approved.statusCode, approved.body).toBe(201)
    const a = approved.json()
    return { revision: r.revision_id as string, operation: a.operation_id as string, asset: v.assets[0].sha256 as string }
  }

  const breakers: Record<string, () => void> = {
    "설정 삭제": () => fs.rmSync(descriptorFile()),
    "JSON 파손": () => fs.writeFileSync(descriptorFile(), "{broken"),
    "slug 불일치": () => fs.writeFileSync(descriptorFile(), JSON.stringify({ ...descriptor, slug: "other-post" })),
    "형식 오류": () => fs.writeFileSync(descriptorFile(), JSON.stringify({ ...descriptor, path: 7 })),
  }
  for (const [label, breakIt] of Object.entries(breakers)) {
    it(`${label}: 비멤버는 revisions·status·operations·assets 를 열 수 없고 멤버는 열린다`, async () => {
      const ids = await approveAsMember()
      breakIt()
      const reads = [
        url(`fin-post/revisions/${ids.revision}`),
        url("fin-post/status"),
        url(`operations/${ids.operation}`),
        url(`fin-post/revisions/${ids.revision}/assets/${ids.asset}`),
      ]
      for (const read of reads) {
        const denied = await app.inject({ url: read, headers: as("outsider") })
        expect([403, 404], `${read} → ${denied.statusCode} ${denied.body.slice(0, 200)}`).toContain(denied.statusCode)
        expect(denied.body).not.toContain("급여 비밀 본문")
      }
      const member = await app.inject({ url: url(`fin-post/revisions/${ids.revision}`), headers: as("cfo") })
      expect(member.statusCode, member.body).toBe(200)
      const op = await app.inject({ url: url(`operations/${ids.operation}`), headers: as("cfo") })
      expect(op.statusCode, op.body).toBe(200)
    })
  }

  it("설정 경로를 제한 없는 곳으로 고쳐 써도 과거 제한 승인판은 비멤버에게 닫힌다(내주는 판 기준)", async () => {
    const ids = await approveAsMember()
    fs.mkdirSync(path.join(root, "docs/open"), { recursive: true })
    fs.writeFileSync(path.join(root, "docs/open/x.md"), "# x\n")
    fs.writeFileSync(descriptorFile(), JSON.stringify({ ...descriptor, source: "adk", path: "open/x.md" }))
    for (const read of [url(`fin-post/revisions/${ids.revision}`), url("fin-post/status"), url(`operations/${ids.operation}`)]) {
      const denied = await app.inject({ url: read, headers: as("outsider") })
      expect([403, 404], `${read} → ${denied.statusCode}`).toContain(denied.statusCode)
    }
  })
})
