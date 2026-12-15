import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import {
  agyModelGroupToProvider,
  buildRuntimeStatusPayload,
  canonicalWorkerSlot,
  collectHostStats,
  parseAgyUsageOutput,
  parseCliArgs,
  parseProviderCommand,
  parseSystemctlShowBlocks,
  readWorkerLaunchMeta,
  parseSystemctlUnits,
  resolvePrimaryProviderFromTierProfile,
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

  it("parses multi-group agy usage TSV output with reset timestamps into subscriptions[] and primary subscription", () => {
    const nowIso = "2026-12-15T02:00:00.000Z"
    const stdout = [
      "Model Group\tQuota\tValue\tReset At",
      "Gemini Models\tWeekly Limit Remaining\t63%\t2026-12-22T00:00:00Z",
      "Gemini Models\tFive Hour Limit Remaining\t91%\t2026-12-15T07:00:00Z",
      "Claude and GPT models\tWeekly Limit Remaining\t80%\t2026-12-21T12:00:00Z",
      "Claude and GPT models\tFive Hour Limit Remaining\t95%\t2026-12-15T06:00:00Z",
    ].join("\n")

    const sub = parseAgyUsageOutput(stdout, nowIso)
    assert.equal(sub.provider, "agy-gemini")
    assert.equal(sub.muse_window_pct, 9)
    assert.equal(sub.muse_weekly_pct, 37)
    assert.equal(sub.remaining_window_pct, 91)
    assert.equal(sub.remaining_weekly_pct, 63)
    assert.equal(sub.window_reset_at, "2026-12-15T07:00:00Z")
    assert.equal(sub.weekly_reset_at, "2026-12-22T00:00:00Z")
    assert.equal(sub.stale, false)
    assert.equal(sub.reason, null)
    assert.equal(sub.observed_at, nowIso)
    assert.deepEqual(sub.subscriptions, [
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
        observed_at: nowIso,
      },
      {
        provider: "agy-claude",
        model_group: "Claude and GPT models",
        window_used_pct: 5,
        weekly_used_pct: 20,
        remaining_window_pct: 95,
        remaining_weekly_pct: 80,
        window_reset_at: "2026-12-15T06:00:00Z",
        weekly_reset_at: "2026-12-21T12:00:00Z",
        stale: false,
        reason: null,
        observed_at: nowIso,
      },
    ])

    // Explicit primaryProvider selects Claude and GPT models as primary while preserving all subscriptions[]
    const claudePrimary = parseAgyUsageOutput(stdout, nowIso, { primaryProvider: "agy-claude" })
    assert.equal(claudePrimary.provider, "agy-claude")
    assert.equal(claudePrimary.muse_window_pct, 5)
    assert.equal(claudePrimary.muse_weekly_pct, 20)
    assert.equal(claudePrimary.window_reset_at, "2026-12-15T06:00:00Z")
    assert.equal(claudePrimary.weekly_reset_at, "2026-12-21T12:00:00Z")
    assert.equal(claudePrimary.subscriptions.length, 2)

    assert.equal(agyModelGroupToProvider("Gemini Models"), "agy-gemini")
    assert.equal(agyModelGroupToProvider("Claude and GPT models"), "agy-claude")
    assert.equal(agyModelGroupToProvider("Other Models"), "agy-other-models")

    const bad = parseAgyUsageOutput("unparseable text", nowIso)
    assert.equal(bad.stale, true)
    assert.equal(bad.reason, "parse_failed")
    assert.equal(bad.muse_window_pct, null)
    assert.deepEqual(bad.subscriptions, [])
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
        teamSlug: "acme-team",
        nowIso,
      })

      assert.equal(payload.team_slug, "acme-team")
      assert.equal(payload.active_subagents, 2)
      assert.equal(payload.max_subagents, 12)
      assert.equal(payload.worker_units.length, 2)
      assert.equal(payload.active_subagents_detail.length, 2)
      assert.deepEqual(payload.host, host)
      assert.deepEqual(payload.host_stats, host)
      const { subscriptions: expectedSubs, ...expectedPrimarySub } = subscription
      assert.deepEqual(payload.subscription, expectedPrimarySub)
      assert.deepEqual(payload.subscriptions, expectedSubs)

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
        "--team-slug", "team-alpha",
        "--tier-profile", path.join(tmpDir, "tier-profile.json"),
        "--once",
      ])
      assert.equal(cli.output, outPath)
      assert.equal(cli.workRoot, tmpDir)
      assert.equal(cli.maxSubagents, 16)
      assert.equal(cli.providerCmd, "agy usage")
      assert.equal(cli.cacheTtlSec, 90)
      assert.equal(cli.teamSlug, "team-alpha")
      assert.equal(cli.tierProfile, path.join(tmpDir, "tier-profile.json"))
      assert.equal(cli.once, true)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("resolves primary provider from tier-profile.json tiers['3']", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-tier-profile-"))
    try {
      const claudeProfile = path.join(tmpDir, "tier-claude.json")
      fs.writeFileSync(
        claudeProfile,
        JSON.stringify({
          schema: "tier-profile/v1",
          tiers: {
            "3": {
              candidates: [
                { id: "agy-neon-high-t3", cli: "agy", model: "gemini-4-neon-high" },
                { id: "agy-opus-high-t3", cli: "agy", model: "claude-opus-5-5-high" },
              ],
              fallback: { chain: ["agy-opus-high-t3", "agy-neon-high-t3"] },
            },
          },
        }),
      )
      assert.equal(resolvePrimaryProviderFromTierProfile(claudeProfile), "agy-claude")

      const geminiProfile = path.join(tmpDir, "tier-gemini.json")
      fs.writeFileSync(
        geminiProfile,
        JSON.stringify({
          schema: "tier-profile/v1",
          tiers: {
            "3": {
              candidates: [
                { id: "agy-neon-high-t3", cli: "agy", model: "gemini-4-neon-high" },
              ],
            },
          },
        }),
      )
      assert.equal(resolvePrimaryProviderFromTierProfile(geminiProfile), "agy-gemini")
      assert.equal(resolvePrimaryProviderFromTierProfile(path.join(tmpDir, "missing.json")), null)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("collects OS-neutral host stats using fs.statfsSync() and falls back to os.totalmem/freemem", () => {
    const nowIso = "2026-12-15T02:20:00.000Z"

    // Real fs.statfsSync() smoke test on current host
    const realStats = collectHostStats(nowIso)
    assert.ok(realStats.cpu.cores >= 1)
    assert.ok(realStats.ram.total_mb > 0)
    assert.ok(realStats.disks.length >= 1)
    assert.ok(realStats.disks[0].total_gb > 0)

    // Simulated Windows host (no /proc/meminfo, C:\ mount via statfsSync)
    const winStats = collectHostStats(nowIso, {
      platform: "win32",
      mounts: ["C:\\"],
      cpus: () => [{}, {}, {}, {}],
      loadavg: () => [0, 0, 0],
      totalmem: () => 16 * 1024 * 1024 * 1024,
      freemem: () => 4 * 1024 * 1024 * 1024,
      readFileSync: () => {
        throw new Error("should not read /proc/meminfo on win32")
      },
      statfsSync: (mount) => {
        assert.equal(mount, "C:\\")
        return { bsize: 4096, blocks: 256 * 1024 * 1024, bfree: 64 * 1024 * 1024 }
      },
    })
    assert.equal(winStats.cpu.cores, 4)
    assert.equal(winStats.ram.total_mb, 16384)
    assert.equal(winStats.ram.avail_mb, 4096)
    assert.equal(winStats.ram.used_mb, 12288)
    assert.equal(winStats.ram.pct, 75)
    assert.deepEqual(winStats.disks, [
      { mount: "C:\\", total_gb: 1024, used_gb: 768, pct: 75 },
    ])

    // Simulated POSIX host with /data mount present
    const posixStats = collectHostStats(nowIso, {
      platform: "darwin",
      workRoot: "/srv/work",
      existsSync: (p) => p === "/data",
      cpus: () => [{}, {}],
      loadavg: () => [1.0, 0.5, 0.2],
      totalmem: () => 8 * 1024 * 1024 * 1024,
      freemem: () => 2 * 1024 * 1024 * 1024,
      statfsSync: (mount) => ({
        bsize: 4096,
        blocks: mount === "/data" ? 128 * 1024 * 1024 : 64 * 1024 * 1024,
        bfree: mount === "/data" ? 64 * 1024 * 1024 : 16 * 1024 * 1024,
      }),
    })
    assert.deepEqual(posixStats.disks, [
      { mount: "/", total_gb: 256, used_gb: 192, pct: 75 },
      { mount: "/data", total_gb: 512, used_gb: 256, pct: 50 },
    ])
  })

  it("hardens --provider-cmd parsing, writeJsonAtomic symlinks, and readWorkerLaunchMeta symlinks", () => {
    // 1. parseProviderCommand rejects shell metacharacters and unbalanced quotes
    assert.deepEqual(parseProviderCommand("agy usage"), { file: "agy", args: ["usage"] })
    assert.deepEqual(parseProviderCommand('"/usr/bin/my cli" --json'), { file: "/usr/bin/my cli", args: ["--json"] })
    assert.throws(() => parseProviderCommand("agy usage; id"), /metacharacters/i)
    assert.throws(() => parseProviderCommand("agy usage | cat"), /metacharacters/i)
    assert.throws(() => parseProviderCommand("agy $(whoami)"), /metacharacters/i)
    assert.throws(() => parseProviderCommand("agy 'unterminated"), /unbalanced/i)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-collector-sec-"))
    try {
      // 2. writeJsonAtomic refuses symlink target and symlink parent dir
      const victim = path.join(tmpDir, "victim.txt")
      fs.writeFileSync(victim, "keep-me", "utf8")
      const linkTarget = path.join(tmpDir, "runtime-status.json")
      fs.symlinkSync(victim, linkTarget)
      assert.throws(() => writeJsonAtomic(linkTarget, { ok: true }), /symlink/i)
      assert.equal(fs.readFileSync(victim, "utf8"), "keep-me")

      const realDir = path.join(tmpDir, "real-dir")
      fs.mkdirSync(realDir)
      const linkDir = path.join(tmpDir, "link-dir")
      fs.symlinkSync(realDir, linkDir)
      assert.throws(() => writeJsonAtomic(path.join(linkDir, "out.json"), { ok: true }), /symlink/i)

      // 3. readWorkerLaunchMeta refuses symlink meta.json and path traversal
      const workRoot = path.join(tmpDir, "work")
      const outside = path.join(tmpDir, "outside.json")
      fs.writeFileSync(outside, JSON.stringify({ role: "evil", title: "escaped" }), "utf8")
      const launchDir = path.join(workRoot, "w-alpha-link", ".launch")
      fs.mkdirSync(launchDir, { recursive: true })
      fs.symlinkSync(outside, path.join(launchDir, "meta.json"))
      assert.equal(readWorkerLaunchMeta(workRoot, "naia-pipeline-w-w-alpha-link"), null)
      assert.equal(readWorkerLaunchMeta(workRoot, "naia-pipeline-w-../../etc"), null)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
