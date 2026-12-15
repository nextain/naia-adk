import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import {
  buildRuntimeStatusPayload,
  canonicalWorkerSlot,
  parseAgyUsageOutput,
  parseCliArgs,
  parseSystemctlShowBlocks,
  parseSystemctlUnits,
  writeJsonAtomic,
} from "./runtime-status-collector.mjs"

describe("runtime-status-collector", () => {
  it("discovers active/running worker units across prefixes and ignores unrelated/inactive units", () => {
    const stdout = [
      "  naia-pipeline-w-alpha-01.service loaded active running Alpha Pipeline Worker",
      "  naia-pipeline-q-beta-02.service  loaded active running Beta Queue Worker",
      "  adk-worker-gamma.service         loaded active running Gamma ADK Worker",
      "  w-alpha-01.service               loaded active running Legacy Alpha Wrapper",
      "  q-delta.scope                    loaded active running Delta Scope",
      "  w-stopped.service                loaded failed failed  Stopped Worker",
      "  sshd.service                     loaded active running OpenSSH Daemon",
      "  ● naia-pipeline-w-eps.service    loaded active activating Epsilon Starting",
    ].join("\n")

    const units = parseSystemctlUnits(stdout)
    assert.deepEqual(units, [
      "adk-worker-gamma.service",
      "naia-pipeline-q-beta-02.service",
      "naia-pipeline-w-alpha-01.service",
      "naia-pipeline-w-eps.service",
      "q-delta.scope",
      "w-alpha-01.service",
    ])
  })

  it("parses systemctl show Key=Value blocks regardless of property order", () => {
    const stdout = [
      "MainPID=4242",
      "MemoryCurrent=536870912",
      "Id=naia-pipeline-w-alpha-01.service",
      "ExecMainStartTimestamp=Tue 2026-12-15 01:30:00 UTC",
      "Description=Implement feature X",
      "",
      "Description=Queue worker",
      "Id=naia-pipeline-q-beta-02.service",
      "MemoryCurrent=[not set]",
      "MainPID=0",
      "ExecMainStartTimestamp=n/a",
    ].join("\n")

    const blocks = parseSystemctlShowBlocks(stdout)
    assert.equal(blocks.length, 2)
    assert.deepEqual(blocks[0], {
      id: "naia-pipeline-w-alpha-01.service",
      description: "Implement feature X",
      startedAt: "2026-12-15T01:30:00.000Z",
      memMb: 512,
      mainPid: 4242,
    })
    assert.deepEqual(blocks[1], {
      id: "naia-pipeline-q-beta-02.service",
      description: "Queue worker",
      startedAt: null,
      memMb: null,
      mainPid: null,
    })
  })

  it("parses agy usage TSV output into canonical subscription telemetry", () => {
    const nowIso = "2026-12-15T02:00:00.000Z"
    const stdout = [
      "Model Group\tQuota\tValue",
      "Gemini Models\tWeekly Limit Remaining\t63%",
      "Gemini Models\tFive Hour Limit Remaining\t91%",
      "Other Models\tWeekly Limit Remaining\t10%",
    ].join("\n")

    const sub = parseAgyUsageOutput(stdout, nowIso)
    assert.deepEqual(sub, {
      provider: "agy-gemini",
      muse_window_pct: 9,
      muse_weekly_pct: 37,
      remaining_window_pct: 91,
      remaining_weekly_pct: 63,
      stale: false,
      reason: null,
      observed_at: nowIso,
    })

    const bad = parseAgyUsageOutput("unparseable text", nowIso)
    assert.equal(bad.stale, true)
    assert.equal(bad.reason, "parse_failed")
    assert.equal(bad.muse_window_pct, null)
  })

  it("deduplicates paired naia-pipeline-w/q slots, enriches from .launch/meta.json, and emits both host and host_stats", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-collector-"))
    try {
      const metaDir = path.join(tmpDir, "alpha-01", ".launch")
      fs.mkdirSync(metaDir, { recursive: true })
      fs.writeFileSync(
        path.join(metaDir, "meta.json"),
        JSON.stringify({
          owner_role: "coder",
          stage: "impl",
          title: "Upgrade collector",
          doc_url: "/d/abc123",
          origin_url: "/messages?channel=ch-1&msg=m1",
          card_id: "card-101",
          parent_card_id: "card-100",
        }),
      )

      const nowIso = "2026-12-15T02:10:00.000Z"
      const host = {
        cpu: { cores: 8, load1: 1.5, load5: 1.1, busy_pct: 18.8 },
        ram: { total_mb: 16384, used_mb: 8192, avail_mb: 8192, pct: 50 },
        disks: [{ mount: "/", total_gb: 200, used_gb: 80, pct: 40 }],
        observed_at: nowIso,
      }
      const subscription = parseAgyUsageOutput(
        "Gemini Models\tWeekly Limit Remaining\t63%\nGemini Models\tFive Hour Limit Remaining\t91%\n",
        nowIso,
      )

      // Both naia-pipeline-w-alpha-01.service and w-alpha-01.service map to slot w-alpha-01
      assert.equal(canonicalWorkerSlot("naia-pipeline-w-alpha-01.service"), "w-alpha-01")
      assert.equal(canonicalWorkerSlot("w-alpha-01.service"), "w-alpha-01")

      const payload = buildRuntimeStatusPayload({
        units: [
          "naia-pipeline-w-alpha-01.service",
          "w-alpha-01.service",
          "naia-pipeline-q-reviewer-02.service",
          "q-reviewer-02.service",
        ],
        showBlocks: [
          {
            id: "naia-pipeline-w-alpha-01.service",
            description: "fallback desc",
            startedAt: "2026-12-15T01:45:00.000Z",
            memMb: 256,
            mainPid: 1111,
          },
          {
            id: "naia-pipeline-q-reviewer-02.service",
            description: "Review queue",
            startedAt: "2026-12-15T01:50:00.000Z",
            memMb: 128,
            mainPid: 2222,
          },
        ],
        workRoot: tmpDir,
        maxSubagents: 12,
        host,
        subscription,
        nowIso,
      })

      assert.equal(payload.active_subagents, 2)
      assert.equal(payload.max_subagents, 12)
      assert.equal(payload.worker_units.length, 2)
      assert.equal(payload.active_subagents_detail.length, 2)
      assert.deepEqual(payload.host, host)
      assert.deepEqual(payload.host_stats, host)
      assert.deepEqual(payload.subscription, subscription)

      const alpha = payload.worker_units.find((u) => u.unit === "naia-pipeline-w-alpha-01.service")
      assert.ok(alpha)
      assert.equal(alpha.role, "coder")
      assert.equal(alpha.owner_role, "coder")
      assert.equal(alpha.stage, "impl")
      assert.equal(alpha.title, "Upgrade collector")
      assert.equal(alpha.doc_url, "/d/abc123")
      assert.equal(alpha.origin_url, "/messages?channel=ch-1&msg=m1")
      assert.equal(alpha.card_id, "card-101")
      assert.equal(alpha.parent_card_id, "card-100")
      assert.equal(alpha.mem_mb, 256)

      const reviewer = payload.worker_units.find((u) => u.unit === "naia-pipeline-q-reviewer-02.service")
      assert.ok(reviewer)
      assert.equal(reviewer.role, "reviewer")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("writes runtime-status.json atomically with no leftover temp files and parses CLI flags", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-atomic-"))
    try {
      const outPath = path.join(tmpDir, "nested", "runtime-status.json")
      const payload = buildRuntimeStatusPayload({ maxSubagents: 6, nowIso: "2026-12-15T02:00:00.000Z" })
      writeJsonAtomic(outPath, payload)

      const files = fs.readdirSync(path.dirname(outPath))
      assert.deepEqual(files, ["runtime-status.json"])
      const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"))
      assert.equal(parsed.max_subagents, 6)
      assert.equal(parsed.active_subagents, 0)

      const cli = parseCliArgs([
        "--output", outPath,
        "--work-root", tmpDir,
        "--max-subagents", "16",
        "--provider-cmd", "agy usage",
        "--cache-file", path.join(tmpDir, "cache.json"),
        "--cache-ttl-sec", "90",
        "--once",
      ])
      assert.equal(cli.output, outPath)
      assert.equal(cli.workRoot, tmpDir)
      assert.equal(cli.maxSubagents, 16)
      assert.equal(cli.providerCmd, "agy usage")
      assert.equal(cli.cacheTtlSec, 90)
      assert.equal(cli.once, true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
