import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  FAIL_WAKE_RE,
  WORK_WAKE_RE,
  isReservedLedgerStem,
  isWorkEventTerminal,
  loadWorkLedgers,
  buildDiscordMessageUrl,
  formatDateInTimeZone,
  isSubagentWorkLedgerItem,
  parseActiveSubagents,
  parseHostStats,
  parseSubscription,
  parseSubscriptions,
  parseSystemdProbeOk,
  parseThresholds,
  parseWorkerUnits,
  projectPublicLedgerItem,
} from "../work-ledger.js"
import { canCloseAsDone, requiresReviewVerdict, inferWorkLedgerCardKind } from "../work-ledger-write.js"

describe("work-ledger core loader", () => {
  it("never bypasses review gating for review_gated_worker or explicit require_review", () => {
    const gated = { id: "w-gated", status: "open", card_kind: "review_gated_worker", require_review: true }
    expect(inferWorkLedgerCardKind(gated)).toBe("task_worker")
    expect(requiresReviewVerdict(gated)).toBe(true)
    expect(canCloseAsDone(gated, null)).toMatchObject({ ok: false, code: "REVIEW_REQUIRED" })
    expect(canCloseAsDone({ id: "w-gated-default", status: "open", card_kind: "review_gated_worker" }, null))
      .toMatchObject({ ok: false, code: "REVIEW_REQUIRED" })
    expect(canCloseAsDone({ id: "manual-require-review", status: "open", card_kind: "manual", require_review: true }, null))
      .toMatchObject({ ok: false, code: "REVIEW_REQUIRED" })
  })
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "core-work-ledger-"))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it("returns configured: false when neither config/work-ledger.json nor env vars exist", async () => {
    const res = await loadWorkLedgers(tempDir, { env: {} })
    expect(res.configured).toBe(false)
    expect(res.available).toBe(false)
    expect(res.items).toEqual([])
    expect(res.summary.todoCount).toBe(0)
  })

  it("loads configured roles and discovered ledger files, sorts overdue first, and builds Discord URLs", async () => {
    const now = Date.parse("2026-11-18T06:00:00Z")
    fs.mkdirSync(path.join(tempDir, "config"), { recursive: true })
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })

    fs.writeFileSync(
      path.join(tempDir, "config/work-ledger.json"),
      JSON.stringify({
        version: 1,
        provider: { type: "discord", guild_id: "777888999" },
        roles: [{ role: "minho", direct_channels: ["dm-1"] }],
      }),
    )

    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/minho.json"),
      JSON.stringify({
        version: 1,
        role: "minho",
        report: { every_min: 60, channel: "c1", last_msg_id: null, last_at: null },
        items: [
          {
            id: "upcoming",
            title: "앞으로 할 일",
            from: { channel: "ch-1", msg_id: "111", quote: "" },
            due: "2026-11-18T12:00:00Z",
            status: "open",
            worker: null,
            checked_at: null,
            note: "",
          },
          {
            id: "overdue-minho",
            title: "기한 넘긴 일",
            from: { channel: "dm-1", msg_id: "222", quote: "" },
            due: "2026-11-17T12:00:00Z",
            status: "waiting_human",
            worker: null,
            checked_at: null,
            note: "답변 대기",
          },
          {
            id: "done-item",
            title: "완료된 일",
            from: { channel: "ch-1", msg_id: "self-1", quote: "" },
            due: "2026-11-16T12:00:00Z",
            status: "done",
            worker: { name: "w1", result: "docs/guides/out.md", done_file: "w1.done" },
            result: "https://example.org/reviewed-result",
            checked_at: "2026-11-17T01:00:00Z",
            note: "",
          },
        ],
      }),
    )

    // Role present in ledger directory even when watcher config only lists minho
    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/jina.json"),
      JSON.stringify({
        version: 1,
        role: "jina",
        report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
        items: [
          {
            id: "overdue-jina",
            title: "지나 긴급 카드",
            from: { channel: "ch-2", msg_id: "333", quote: "" },
            due: "2026-11-16T09:00:00Z",
            status: "open",
            worker: null,
            checked_at: null,
            note: "",
          },
        ],
      }),
    )

    // Non-role state file must be ignored
    fs.writeFileSync(path.join(tempDir, ".agents/work/ledger/watch-state.json"), JSON.stringify({ version: 1 }))

    const res = await loadWorkLedgers(tempDir, { env: {}, now })
    expect(res.configured).toBe(true)
    expect(res.available).toBe(true)
    expect(res.roles).toEqual(["jina", "minho"])
    expect(res.summary).toEqual({
      total: 4,
      todoCount: 3,
      waiting: 0,
      open: 2,
      in_progress: 0,
      waiting_human: 1,
      escalated_human: 0,
      interrupted: 0,
      review_pending: 0,
      done: 1,
      dropped: 0,
      overdue: 2,
      processing: 0,
      byGroup: {
        minho: { total: 3, inProgress: 2, pending: 0, interrupted: 0, done: 1 },
        jina: { total: 1, inProgress: 1, pending: 0, interrupted: 0, done: 0 },
      },
    })

    // Overdue active items sorted by earliest due first
    expect(res.items.map((i) => i.id)).toEqual(["overdue-jina", "overdue-minho", "upcoming", "done-item"])
    expect(res.items[0].sourceUrl).toBe("https://discord.com/channels/777888999/ch-2/333")
    expect(res.items[1].sourceUrl).toBe("https://discord.com/channels/@me/dm-1/222")
    expect(res.items[3].sourceUrl).toBeNull()
    expect(res.items[3].rawResults).toEqual(["https://example.org/reviewed-result", "docs/guides/out.md"])
  })

  it("supports external kit config via NAIA_WORK_LEDGER_CONFIG + NAIA_WORK_LEDGER_ROOT + NAIA_DISCORD_GUILD_ID", async () => {
    const kitDir = path.join(tempDir, "kit")
    const wsDir = path.join(tempDir, "ws")
    const adkDir = path.join(tempDir, "adk")
    fs.mkdirSync(kitDir, { recursive: true })
    fs.mkdirSync(path.join(wsDir, ".agents/work/ledger"), { recursive: true })
    fs.mkdirSync(adkDir, { recursive: true })

    const kitCfg = path.join(kitDir, "work-ledger.json")
    fs.writeFileSync(kitCfg, JSON.stringify({ version: 1, provider: { type: "discord" }, roles: [{ role: "alpha" }] }))
    fs.writeFileSync(
      path.join(wsDir, ".agents/work/ledger/alpha.json"),
      JSON.stringify({
        version: 1,
        role: "alpha",
        report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
        items: [
          {
            id: "a1",
            title: "알파 작업",
            from: { channel: "ch-a", msg_id: "9001", quote: "" },
            due: "2026-11-18T00:00:00Z",
            status: "open",
            worker: null,
            checked_at: null,
            note: "",
          },
        ],
      }),
    )

    const res = await loadWorkLedgers(adkDir, {
      env: {
        NAIA_WORK_LEDGER_CONFIG: kitCfg,
        NAIA_WORK_LEDGER_ROOT: wsDir,
        NAIA_DISCORD_GUILD_ID: "445566",
      },
      now: Date.parse("2026-11-18T05:00:00Z"),
    })
    expect(res.configured).toBe(true)
    expect(res.available).toBe(true)
    expect(res.items).toHaveLength(1)
    expect(res.items[0].sourceUrl).toBe("https://discord.com/channels/445566/ch-a/9001")
  })

  it("formats dates in Asia/Seoul correctly across UTC midnight", () => {
    expect(formatDateInTimeZone("2026-11-18T16:00:00Z", "Asia/Seoul")).toBe("2026-11-19")
    expect(formatDateInTimeZone("2026-11-18T14:59:59Z", "Asia/Seoul")).toBe("2026-11-18")
    expect(buildDiscordMessageUrl(null, "123", "456")).toBeNull()
  })

  it("infers legacy worker kinds only from worker.name", () => {
    const legacy = { id: "w-task-1", status: "open", current_attempt_id: "a1" }
    expect(requiresReviewVerdict(legacy)).toBe(false)
    expect(requiresReviewVerdict({ ...legacy, worker: { name: "w-task-1" } })).toBe(true)
    expect(requiresReviewVerdict({ ...legacy, worker: { name: "w-rv-task-1" } })).toBe(false)
    expect(canCloseAsDone(legacy, null)).toMatchObject({ ok: true })
    const gated = { ...legacy, worker: { name: "w-task-1" }, role: "jina", completion_scope: "full" }
    expect(canCloseAsDone(gated, { verdict: "FAIL", role: "jina", card_id: gated.id, attempt_id: "a1", scope_mode: "full", reviewed_sha: "abc", origin_sha256: "def", verified_at: "now" })).toMatchObject({ ok: false, code: "REVIEW_REQUIRED" })
    expect(canCloseAsDone({ ...gated, role: "jina" }, { role: "jina", card_id: gated.id, attempt_id: "a1", scope_mode: "full", reviewed_sha: "abc", origin_sha256: "def", verified_at: "now" })).toEqual({ ok: true })
    expect(canCloseAsDone({ ...gated, role: "jina", current_attempt_id: undefined }, { role: "jina", card_id: gated.id, scope_mode: "full", reviewed_sha: "abc", origin_sha256: "def", verified_at: "now" })).toMatchObject({ ok: false, code: "REVIEW_REQUIRED" })
    expect(requiresReviewVerdict({ ...legacy, require_review: false })).toBe(false)
    expect(requiresReviewVerdict({ ...legacy, id: "w-rv-task-1" })).toBe(false)
  })

  it("counts processing items (open with worker) and exposes publication.max_subagents", async () => {
    const now = Date.parse("2026-11-18T06:00:00Z")
    fs.mkdirSync(path.join(tempDir, "config"), { recursive: true })
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, "config/work-ledger.json"),
      JSON.stringify({
        version: 1,
        provider: { type: "discord", guild_id: "111" },
        roles: [{ role: "alpha" }],
      }),
    )
    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/alpha.json"),
      JSON.stringify({
        version: 1,
        role: "alpha",
        publication: { max_subagents: 4 },
        items: [
          {
            id: "p1",
            title: "구동 중",
            from: { channel: "c", msg_id: "1", quote: "" },
            due: "2026-11-18T12:00:00Z",
            status: "open",
            worker: { name: "w1" },
            checked_at: null,
            note: "step 1",
          },
          {
            id: "o1",
            title: "대기 단위업무",
            from: { channel: "c", msg_id: "2", quote: "" },
            due: "2026-11-18T12:00:00Z",
            status: "open",
            worker: null,
            checked_at: null,
            note: "",
          },
          {
            id: "d1",
            title: "끝난 구동",
            from: { channel: "c", msg_id: "3", quote: "" },
            due: "2026-11-16T12:00:00Z",
            status: "done",
            worker: { name: "w9" },
            checked_at: "2026-11-17T01:00:00Z",
            note: "",
          },
        ],
      }),
    )
    const res = await loadWorkLedgers(tempDir, { env: {}, now })
    expect(res.summary.processing).toBe(1)
    expect(res.maxSubagents).toBe(4)
  })

  it("ignores non-positive publication.max_subagents (null, no hardcoding)", async () => {
    const now = Date.parse("2026-11-18T06:00:00Z")
    fs.mkdirSync(path.join(tempDir, "config"), { recursive: true })
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, "config/work-ledger.json"),
      JSON.stringify({
        version: 1,
        provider: { type: "discord", guild_id: "111" },
        roles: [{ role: "alpha" }],
      }),
    )
    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/alpha.json"),
      JSON.stringify({
        version: 1,
        role: "alpha",
        publication: { max_subagents: 0 },
        items: [
          {
            id: "o1",
            title: "대기 단위업무",
            from: { channel: "c", msg_id: "1", quote: "" },
            due: "2026-11-18T12:00:00Z",
            status: "open",
            worker: null,
            checked_at: null,
            note: "",
          },
        ],
      }),
    )
    const res = await loadWorkLedgers(tempDir, { env: {}, now })
    expect(res.summary.processing).toBe(0)
    expect(res.maxSubagents).toBeNull()
  })

  it("classifies subagent/worker items via isSubagentWorkLedgerItem and anchors round prefixes to title start", () => {
    expect(isSubagentWorkLedgerItem({ id: "t1", title: "대표 승인 요청", isSubagent: true })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "t2", title: "대표 승인 요청", workerName: "w-1" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "t3", title: "대표 승인 요청", parentId: "epic-1" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "t4", title: "일꾼: 내부 수집 정리" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "t5", title: "[subagent] log scan" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "t6", title: "회차 3: 내부 수집 정리" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "t7", title: "[2회차] 중간 집계" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "worker-42", title: "일반 제목" })).toBe(true)
    expect(isSubagentWorkLedgerItem({ id: "w2_task", title: "일반 제목" })).toBe(true)

    // Mid-title round numbers and normal top-level items must NOT be classified as subagents
    expect(isSubagentWorkLedgerItem({ id: "t8", title: "11월 2회차 정산 승인 요청" })).toBe(false)
    expect(isSubagentWorkLedgerItem({ id: "t9", title: "3분기 예산안 최종 승인" })).toBe(false)
  })

  it("normalizes subagent metadata, parentId, humanAction, and extended evidence links in loadWorkLedgers", async () => {
    const now = Date.parse("2026-11-18T06:00:00Z")
    fs.mkdirSync(path.join(tempDir, "config"), { recursive: true })
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, "config/work-ledger.json"),
      JSON.stringify({
        version: 1,
        provider: { type: "discord", guild_id: "111" },
        roles: [{ role: "minho" }],
      }),
    )
    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/minho.json"),
      JSON.stringify({
        version: 1,
        role: "minho",
        items: [
          {
            id: "top-approval",
            title: "11월 2회차 정산 승인 요청",
            from: { channel: "c1", msg_id: "101", quote: "원글" },
            due: "2026-11-19T00:00:00Z",
            status: "waiting_human",
            worker: null,
            approval_reason: "정산서 금액 확인 및 최종 승인 필요",
            doc: "docs/guides/settlement.md",
            approvalUrl: "https://example.org/approve/2",
            links: [
              "docs/guides/extra.md",
              { href: "https://example.org/detail" },
            ],
            checked_at: null,
            note: "일반 메모",
          },
          {
            id: "child-subtask",
            title: "내부 하위 정리",
            from: { channel: "c1", msg_id: "102", quote: "" },
            due: "2026-11-19T00:00:00Z",
            status: "waiting_human",
            worker: null,
            kind: "subtask",
            parent_id: "top-approval",
            drive: { result_file: "docs/guides/sub.md" },
            checked_at: null,
            note: "",
          },
        ],
      }),
    )

    const res = await loadWorkLedgers(tempDir, { env: {}, now })
    const byId = new Map(res.items.map((i) => [i.id, i]))

    const top = byId.get("top-approval")
    expect(top).toBeDefined()
    expect(top?.isSubagent).toBeUndefined()
    expect(top?.parentId).toBeUndefined()
    expect(top?.humanAction).toBe("정산서 금액 확인 및 최종 승인 필요")
    expect(top?.rawResults).toEqual([
      "docs/guides/settlement.md",
      "https://example.org/approve/2",
      "docs/guides/extra.md",
      "https://example.org/detail",
    ])

    const child = byId.get("child-subtask")
    expect(child).toBeDefined()
    expect(child?.isSubagent).toBe(true)
    expect(child?.parentId).toBe("top-approval")
    expect(child?.rawResults).toEqual(["docs/guides/sub.md"])
  })

  it("normalizes optional group_id from group_id or group field (trimmed, null when omitted)", async () => {
    fs.mkdirSync(path.join(tempDir, "config"), { recursive: true })
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, "config/work-ledger.json"),
      JSON.stringify({
        version: 1,
        provider: { type: "discord", guild_id: "111" },
        roles: [{ role: "minho" }],
      }),
    )
    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/minho.json"),
      JSON.stringify({
        version: 1,
        role: "minho",
        items: [
          {
            id: "with-group-id",
            title: "개발 작업",
            status: "open",
            group_id: "  dev  ",
          },
          {
            id: "with-group-alias",
            title: "마케팅 작업",
            status: "open",
            group: " marketing-ops ",
          },
          {
            id: "without-group",
            title: "미지정 작업",
            status: "open",
          },
        ],
      }),
    )

    const res = await loadWorkLedgers(tempDir, { env: {}, now: Date.parse("2026-12-06T00:00:00Z") })
    const byId = new Map(res.items.map((i) => [i.id, i]))
    expect(byId.get("with-group-id")?.group_id).toBe("dev")
    expect(byId.get("with-group-alias")?.group_id).toBe("marketing-ops")
    expect(byId.get("without-group")?.group_id).toBeNull()
  })
})

describe("work-ledger worker panel projection", () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "core-work-ledger-panel-"))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  function writeLedger(role: string, publication: unknown) {
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, `.agents/work/ledger/${role}.json`),
      JSON.stringify({ version: 1, role, publication, items: [] }),
    )
  }

  const panelPublication = () => ({
    max_subagents: 24,
    active_subagents: 7,
    workers: [
      { unit: "w-minho-dash", owner_role: "minho", description: "run.sh", started_at: "2026-12-11T02:00:00Z", cpu_pct: 12.5, mem_mb: 800 },
      { unit: "q-jina-e2e", owner_role: "jina", description: "", started_at: "n/a", cpu_pct: null, mem_mb: null },
      { unit: "w-minho-dash", owner_role: "minho", description: "dup", started_at: null, cpu_pct: 1, mem_mb: 1 },
      { unit: "", owner_role: "minho", description: "bad", started_at: null, cpu_pct: 1, mem_mb: 1 },
      { unit: "w-bad-role", owner_role: "no such role!", description: "bad", started_at: null, cpu_pct: -1, mem_mb: -2 },
    ],
    host: {
      cpu: { cores: 16, load1: 2.5, load5: 1.5, busy_pct: 60 },
      ram: { total_mb: 8000, used_mb: 6000, avail_mb: 2000, pct: 75 },
      disks: [
        { mount: "/", total_gb: 100, used_gb: 80, pct: 80 },
        { mount: "", total_gb: 1, used_gb: 1, pct: 101 },
      ],
      observed_at: "2026-12-11T02:10:00Z",
    },
    subscription: { muse_window_pct: 6, muse_weekly_pct: 20, stale: false, reason: null, observed_at: "2026-12-11T02:10:00Z" },
    thresholds: { cpu_pct: 80, ram_pct: 85, disk_pct: 90, sub_pct: 101, stale_after_sec: 600 },
  })

  it("parses worker units with validation and per-unit dedupe", () => {
    const units = parseWorkerUnits(panelPublication())
    expect(units.map((u) => u.unit)).toEqual(["w-minho-dash", "q-jina-e2e"])
    expect(units[0]).toEqual({ unit: "w-minho-dash", role: "minho", description: "run.sh", startedAt: "2026-12-11T02:00:00Z", cpuPct: 12.5, memMb: 800 })
    expect(units[1].description).toBe("q-jina-e2e")
    expect(units[1].startedAt).toBeNull()
    expect(parseWorkerUnits({})).toEqual([])
    expect(parseWorkerUnits(null)).toEqual([])
  })

  it("parses host, subscription, and thresholds with invalid values dropped", () => {
    const host = parseHostStats(panelPublication())
    expect(host?.cpu).toEqual({ cores: 16, load1: 2.5, load5: 1.5, busyPct: 60 })
    expect(host?.ram.pct).toBe(75)
    expect(host?.disks).toEqual([{ mount: "/", totalGb: 100, usedGb: 80, pct: 80 }])
    expect(parseHostStats({})).toBeNull()
    const sub = parseSubscription(panelPublication())
    expect(sub).toEqual({ museWindowPct: 6, museWeeklyPct: 20, stale: false, reason: null, observedAt: "2026-12-11T02:10:00Z" })
    expect(parseSubscription({ subscription: { muse_window_pct: 150 } })?.museWindowPct).toBeNull()
    expect(parseSubscription({})).toBeNull()
    expect(parseThresholds(panelPublication())).toEqual({ cpuPct: 80, ramPct: 85, diskPct: 90, subPct: null, staleAfterSec: 600 })
    expect(parseThresholds(null)).toEqual({ cpuPct: null, ramPct: null, diskPct: null, subPct: null, staleAfterSec: null })
    expect(parseThresholds({ thresholds: { stale_after_sec: -3 } }).staleAfterSec).toBeNull()
    expect(parseActiveSubagents(panelPublication())).toBe(7)
    expect(parseActiveSubagents({ active_subagents: -1 })).toBeNull()
    expect(parseActiveSubagents({ active_subagents: 2.5 })).toBeNull()
    expect(parseActiveSubagents({})).toBeNull()
    expect(parseActiveSubagents(null)).toBeNull()
  })

  it("supports legacy host_stats alias and multi-provider subscription fields with generic window_pct/weekly_pct fallback", () => {
    const legacyHost = parseHostStats({
      host_stats: {
        cpu: { cores: 8, load1: 1.2, load5: 0.9, busy_pct: 42 },
        ram: { total_mb: 16384, used_mb: 8192, avail_mb: 8192, pct: 50 },
        disks: [{ mount: "/", total_gb: 200, used_gb: 100, pct: 50 }],
        observed_at: "2026-12-15T02:00:00Z",
      },
    })
    expect(legacyHost).toEqual({
      cpu: { cores: 8, load1: 1.2, load5: 0.9, busyPct: 42 },
      ram: { totalMb: 16384, usedMb: 8192, availMb: 8192, pct: 50 },
      disks: [{ mount: "/", totalGb: 200, usedGb: 100, pct: 50 }],
      observedAt: "2026-12-15T02:00:00Z",
    })

    const multiSub = parseSubscription({
      subscription: {
        provider: "agy-gemini",
        window_pct: 9,
        weekly_pct: 37,
        remaining_window_pct: 91,
        remaining_weekly_pct: 63,
        stale: false,
        reason: null,
        observed_at: "2026-12-15T02:00:00Z",
      },
    })
    expect(multiSub).toEqual({
      provider: "agy-gemini",
      museWindowPct: 9,
      museWeeklyPct: 37,
      remainingWindowPct: 91,
      remainingWeeklyPct: 63,
      stale: false,
      reason: null,
      observedAt: "2026-12-15T02:00:00Z",
    })

    // Out-of-range remaining pcts become null
    const badRemaining = parseSubscription({
      subscription: {
        provider: "codex",
        muse_window_pct: 12,
        muse_weekly_pct: 44,
        remaining_window_pct: -5,
        remaining_weekly_pct: 120,
      },
    })
    expect(badRemaining?.provider).toBe("codex")
    expect(badRemaining?.remainingWindowPct).toBeNull()
    expect(badRemaining?.remainingWeeklyPct).toBeNull()
  })

  it("aggregates panel fields across role files with unit dedupe", async () => {
    writeLedger("jina", panelPublication())
    writeLedger("minho", panelPublication())
    const res = await loadWorkLedgers(tempDir, {
      env: { NAIA_WORK_LEDGER_DIR: path.join(tempDir, ".agents/work/ledger") },
      now: Date.parse("2026-12-11T03:00:00Z"),
    })
    expect(res.configured).toBe(true)
    expect(res.workerUnits.map((u) => u.unit)).toEqual(["q-jina-e2e", "w-minho-dash"])
    expect(res.hostStats?.cpu.busyPct).toBe(60)
    expect(res.subscription?.museWeeklyPct).toBe(20)
    expect(res.thresholds).toEqual({ cpuPct: 80, ramPct: 85, diskPct: 90, subPct: null, staleAfterSec: 600 })
    expect(res.maxSubagents).toBe(24)
    expect(res.activeSubagents).toBe(7)
  })

  it("runtime-status snapshot overrides role publication and preserves zero", async () => {
    fs.mkdirSync(path.join(tempDir, "config"), { recursive: true })
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(path.join(tempDir, "config/work-ledger.json"), JSON.stringify({ version: 1, roles: [{ role: "runtime-status" }, { role: "alpha" }] }))
    fs.writeFileSync(path.join(tempDir, ".agents/work/ledger/alpha.json"), JSON.stringify({ version: 1, role: "alpha", items: [], publication: { active_subagents: 8, max_subagents: 10, systemd_probe_ok: true } }))
    fs.writeFileSync(path.join(tempDir, ".agents/work/ledger/runtime-status.json"), JSON.stringify({ active_subagents: 0, max_subagents: 24, systemd_probe_ok: false }))
    const res = await loadWorkLedgers(tempDir, { env: { NAIA_WORK_LEDGER_DIR: path.join(tempDir, ".agents/work/ledger") } })
    expect(res.roles).toEqual(["alpha"])
    expect(res.activeSubagents).toBe(0)
    expect(res.maxSubagents).toBe(24)
    expect(res.systemdProbeOk).toBe(false)
  })

  it("parses subscriptions[] with snake_case and camelCase keys, preserves reset timestamps, and synthesizes legacy subscription when absent", async () => {
    const parsed = parseSubscriptions({
      subscriptions: [
        {
          provider: "agy-claude",
          model_group: "Claude and GPT models",
          window_used_pct: 5,
          weekly_used_pct: 20,
          remaining_window_pct: 95,
          remaining_weekly_pct: 80,
          window_reset_at: "2026-12-15T06:00:00Z",
          weekly_reset_at: "2026-12-22T00:00:00Z",
          stale: true,
          reason: "cached",
          observed_at: "2026-12-15T02:00:00Z",
        },
        {
          provider: "agy-gemini",
          modelGroup: "Gemini Models",
          windowUsedPct: 9,
          weeklyUsedPct: 37,
          windowRemainingPct: 91,
          weeklyRemainingPct: 63,
          windowResetAt: "2026-12-15T07:00:00Z",
          weeklyResetAt: "2026-12-22T00:00:00Z",
          stale: false,
          reason: null,
          observedAt: "2026-12-15T02:00:00Z",
        },
        { provider: "", window_used_pct: 10 }, // invalid: empty provider skipped
      ],
    })
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toEqual({
      provider: "agy-claude",
      modelGroup: "Claude and GPT models",
      windowUsedPct: 5,
      weeklyUsedPct: 20,
      windowRemainingPct: 95,
      weeklyRemainingPct: 80,
      windowResetAt: "2026-12-15T06:00:00Z",
      weeklyResetAt: "2026-12-22T00:00:00Z",
      stale: true,
      reason: "cached",
      observedAt: "2026-12-15T02:00:00Z",
    })
    expect(parsed[1]).toEqual({
      provider: "agy-gemini",
      modelGroup: "Gemini Models",
      windowUsedPct: 9,
      weeklyUsedPct: 37,
      windowRemainingPct: 91,
      weeklyRemainingPct: 63,
      windowResetAt: "2026-12-15T07:00:00Z",
      weeklyResetAt: "2026-12-22T00:00:00Z",
      stale: false,
      reason: null,
      observedAt: "2026-12-15T02:00:00Z",
    })

    // Preserves optional windowResetAt / weeklyResetAt on legacy subscription
    const withResets = parseSubscription({
      subscription: {
        provider: "agy-gemini",
        muse_window_pct: 9,
        muse_weekly_pct: 37,
        remaining_window_pct: 91,
        remaining_weekly_pct: 63,
        window_reset_at: "2026-12-15T07:00:00Z",
        weekly_reset_at: "2026-12-22T00:00:00Z",
        stale: false,
        reason: null,
        observed_at: "2026-12-15T02:00:00Z",
      },
    })
    expect(withResets?.windowResetAt).toBe("2026-12-15T07:00:00Z")
    expect(withResets?.weeklyResetAt).toBe("2026-12-22T00:00:00Z")

    // When subscriptions[] is present and subscription is absent, synthesize from first non-stale entry
    fs.mkdirSync(path.join(tempDir, ".agents/work/ledger"), { recursive: true })
    fs.writeFileSync(
      path.join(tempDir, ".agents/work/ledger/runtime-status.json"),
      JSON.stringify({
        subscriptions: [
          {
            provider: "agy-claude",
            model_group: "Claude and GPT models",
            window_used_pct: 5,
            weekly_used_pct: 20,
            remaining_window_pct: 95,
            remaining_weekly_pct: 80,
            stale: true,
            reason: "stale_cache",
            observed_at: "2026-12-15T01:00:00Z",
          },
          {
            provider: "agy-gemini",
            model_group: "Gemini Models",
            window_used_pct: 9,
            weekly_used_pct: 37,
            remaining_window_pct: 91,
            remaining_weekly_pct: 63,
            window_reset_at: "2026-12-15T07:00:00Z",
            weekly_reset_at: "2026-12-22T00:00:00Z",
            stale: false,
            reason: null,
            observed_at: "2026-12-15T02:00:00Z",
          },
        ],
      }),
    )
    const res = await loadWorkLedgers(tempDir, { env: { NAIA_WORK_LEDGER_DIR: path.join(tempDir, ".agents/work/ledger") } })
    expect(res.subscriptions).toHaveLength(2)
    expect(res.subscription).toEqual({
      provider: "agy-gemini",
      museWindowPct: 9,
      museWeeklyPct: 37,
      remainingWindowPct: 91,
      remainingWeeklyPct: 63,
      windowResetAt: "2026-12-15T07:00:00Z",
      weeklyResetAt: "2026-12-22T00:00:00Z",
      stale: false,
      reason: null,
      observedAt: "2026-12-15T02:00:00Z",
    })

    // When all entries are stale, synthesize from the first entry
    const allStale = parseSubscription({
      subscriptions: [
        { provider: "codex", window_used_pct: 50, weekly_used_pct: 60, stale: true, reason: "timeout", observed_at: "2026-12-15T01:00:00Z" },
      ],
    })
    expect(allStale?.provider).toBe("codex")
    expect(allStale?.stale).toBe(true)
    expect(allStale?.museWindowPct).toBe(50)
  })
})

describe("work-ledger stage A extensions", () => {
  it("reserves runtime-status and watch-state stems", () => {
    expect(isReservedLedgerStem("runtime-status")).toBe(true)
    expect(isReservedLedgerStem("watch-state")).toBe(true)
    expect(isReservedLedgerStem("minho")).toBe(false)
    expect(isReservedLedgerStem("receipts")).toBe(true)
  })

  it("matches only strict work/fail wake file names", () => {
    expect(WORK_WAKE_RE.test("20261214000000000-work-625cd9eb6ae09e31-route-jina.md")).toBe(true)
    expect(WORK_WAKE_RE.test("20261214000000000-pf-625cd9eb6ae09e31-route-jina.md")).toBe(false)
    expect(WORK_WAKE_RE.test("anything-work-xyz-route-jina.md")).toBe(false)
    expect(WORK_WAKE_RE.test("20261214000000000-work-625CD9EB6AE09E31-route-jina.md")).toBe(false)
    expect(FAIL_WAKE_RE.test("20261214000000000-pf-625cd9eb6ae09e31-route-jina.md")).toBe(true)
    expect(FAIL_WAKE_RE.test("20261214000000000-work-625cd9eb6ae09e31-route-jina.md")).toBe(false)
    expect(FAIL_WAKE_RE.test("x-pf-625cd9eb6ae09e31-route-jina.md")).toBe(false)
  })

  it("judges work events terminal without NaN expiry", () => {
    const now = Date.parse("2026-12-14T00:00:00Z")
    expect(isWorkEventTerminal(null, "work-abc", now)).toBe(true)
    expect(isWorkEventTerminal({ status: "done", created_at: "2026-12-13T00:00:00Z" }, "work-abc", now)).toBe(true)
    expect(isWorkEventTerminal({ status: "dropped", created_at: "2026-12-13T00:00:00Z" }, "work-abc", now)).toBe(true)
    expect(isWorkEventTerminal(
      { status: "open", created_at: "2026-12-13T00:00:00Z", wake_receipts: { "work-abc": {} } },
      "work-abc",
      now,
    )).toBe(true)
    // ISO created_at 36 days ago is terminal; 1 day ago is not; garbage never NaN-crashes.
    expect(isWorkEventTerminal({ status: "open", created_at: "2026-11-08T00:00:00Z" }, "work-abc", now)).toBe(true)
    expect(isWorkEventTerminal({ status: "open", created_at: "2026-12-13T00:00:00Z" }, "work-abc", now)).toBe(false)
    expect(isWorkEventTerminal({ status: "open", created_at: "not-a-date" }, "work-abc", now)).toBe(false)
    expect(isWorkEventTerminal({ status: "open" }, "work-abc", now)).toBe(false)
  })

  it("projects DM-safe public fields only", () => {
    const item = {
      id: "c1",
      role: "minho",
      title: "t",
      status: "open",
      due: null,
      dueMs: null,
      overdue: false,
      isTodo: true,
      createdAt: "2026-12-13T00:00:00Z",
      checkedAt: null,
      note: "secret note",
      channel: "ch-1",
      msgId: "123",
      quote: "private quote",
      sourceUrl: null,
      rawResults: ["out.md"],
      workerName: null,
      hasDrive: false,
      scheduleType: "once",
      scheduleScope: "personal",
      recurrence: null,
      nextRunAt: null,
      lastRunAt: null,
      runCount: 0,
      runHistory: [],
    } as const
    const pub = projectPublicLedgerItem(item as never)
    expect(pub).toEqual({
      id: "c1",
      role: "minho",
      title: "t",
      status: "open",
      due: null,
      overdue: false,
      createdAt: "2026-12-13T00:00:00Z",
      checkedAt: null,
      channel: "ch-1",
      sourceUrl: null,
      rawResults: ["out.md"],
      workerName: null,
    })
    expect(JSON.stringify(pub)).not.toContain("secret")
    expect(JSON.stringify(pub)).not.toContain("private")
    expect(JSON.stringify(pub)).not.toContain("123")
  })

  it("preserves active_subagents 0 and parses systemd_probe_ok", () => {
    expect(parseActiveSubagents({ active_subagents: 0 })).toBe(0)
    expect(parseActiveSubagents(0)).toBe(0)
    expect(parseSystemdProbeOk({ systemd_probe_ok: false })).toBe(false)
    expect(parseSystemdProbeOk({ systemd_probe_ok: true })).toBe(true)
    expect(parseSystemdProbeOk({})).toBeNull()
  })

  it("parses extended worker unit fields", () => {
    const [unit] = parseWorkerUnits({
      worker_units: [{
        unit: "w-minho-1",
        role: "minho",
        title: "Dash",
        stage: "impl",
        doc_url: "https://example.org/d",
        origin_url: "https://example.org/o",
        card_id: "c1",
        parent_card_id: "p0",
      }],
    })
    expect(unit.title).toBe("Dash")
    expect(unit.stage).toBe("impl")
    expect(unit.docUrl).toBe("https://example.org/d")
    expect(unit.originUrl).toBe("https://example.org/o")
    expect(unit.cardId).toBe("c1")
    expect(unit.parentCardId).toBe("p0")
  })
})
