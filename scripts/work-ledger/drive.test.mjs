import './drive-execution.cases.mjs';
import './drive-recovery.cases.mjs';

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { driveConfig, launchPlan, start, tick, verifiedDriveResult } from "./drive.mjs";
import { main as ledgerMain } from "./ledger.mjs";

test("launchPlan passes --preflight-base, --verification-tier, and --required-skills to worker-run.mjs start", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "drive-launch-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "config"), { recursive: true });
  await writeFile(
    path.join(root, "config", "profile.json"),
    JSON.stringify({
      tiers: {
        2: {
          candidates: [
            { id: "c1", cli: "echo", model: "m1", family: "f1", result_mode: "stdout", argv: ["{cli}", "{model}"] },
          ],
        },
      },
      worker_steps: { implementation: { tier: 2, candidate: "c1" } },
    }),
  );
  const config = {
    tier_profile: "config/profile.json",
    roles: [{ role: "alpha", wake_dir: path.join(root, "wake") }],
    drive: { enabled: true, worker: { cwd: "." } },
  };
  const cfg = driveConfig(config);
  const item = {
    id: "card-plan-1",
    title: "Plan test",
    preflight_base: "origin/main",
    verification_tier: "T3",
    required_skills: ["review-pass", "short-link"],
    drive: {
      prompt: path.join(root, "prompt.md"),
      result_file: path.join(root, "out.md"),
      model: "m1",
      profiled: true,
      registered_at: "2026-12-07T00:00:00Z",
      run: null,
      closed: null,
      alerts: {},
    },
  };

  const plan = launchPlan(root, config, cfg, "alpha", item, path.join(root, "config", "work-ledger.json"));
  const idx = (flag) => plan.command.indexOf(flag);
  assert.ok(idx("--preflight-base") >= 0);
  assert.equal(plan.command[idx("--preflight-base") + 1], "origin/main");
  assert.ok(idx("--verification-tier") >= 0);
  assert.equal(plan.command[idx("--verification-tier") + 1], "T3");
  assert.ok(idx("--required-skills") >= 0);
  assert.equal(plan.command[idx("--required-skills") + 1], "review-pass,short-link");
});

test("verifiedDriveResult calls review-preflight when preflight_base is set and fails closed on NOT_CLEAN or error", () => {
  const calls = [];
  const item = {
    id: "card-pf-1",
    preflight_base: "origin/main",
    drive: {
      cwd: ".",
      result_file: "/tmp/out.md",
      run: { worker_id: "w-1" },
    },
  };
  const ledger = {
    items: [
      item,
      {
        id: "w-1",
        kind: "worker",
        parent: "card-pf-1",
        result: "/tmp/out.md",
        cwd: "/tmp/work",
        status: "done",
        exit: 0,
        profile_started_at: "2026-12-07T00:00:00Z",
      },
    ],
  };

  const clean = verifiedDriveResult(item, ledger, {
    root: "/tmp/work",
    preflightRunner: (dir, base) => {
      calls.push([dir, base]);
      return { verdict: "CLEAN" };
    },
  });
  assert.equal(clean, true);
  assert.deepEqual(calls, [["/tmp/work", "origin/main"]]);

  const notClean = verifiedDriveResult(item, ledger, {
    root: "/tmp/work",
    preflightRunner: () => ({ verdict: "NOT_CLEAN" }),
  });
  assert.equal(notClean, false);

  const errored = verifiedDriveResult(item, ledger, {
    root: "/tmp/work",
    preflightRunner: () => { throw new Error("git failed"); },
  });
  assert.equal(errored, false);
});

test("verifiedDriveResult fails closed when verification_tier is set and worker.postwork_gate is missing", () => {
  const item = {
    id: "card-tier-1",
    verification_tier: "T2",
    drive: {
      cwd: ".",
      result_file: "/tmp/out.md",
      run: { worker_id: "w-tier-1" },
    },
  };
  const worker = {
    id: "w-tier-1",
    kind: "worker",
    parent: "card-tier-1",
    result: "/tmp/out.md",
    cwd: "/tmp/work",
    status: "done",
    exit: 0,
    profile_started_at: "2026-12-07T00:00:00Z",
  };
  const ledger = { items: [item, worker] };

  assert.equal(verifiedDriveResult(item, ledger, { root: "/tmp/work" }), false);

  worker.postwork_gate = { passed: false, reason: "postwork-verification-missing" };
  assert.equal(verifiedDriveResult(item, ledger, { root: "/tmp/work" }), false);

  worker.postwork_gate = { passed: true, verification_tier: "T2" };
  assert.equal(verifiedDriveResult(item, ledger, { root: "/tmp/work" }), true);
});

test("verifiedDriveResult evaluates structured verification evidence for unprofiled T2 driven cards", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "drive-unprofiled-t2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resultFile = path.join(root, "out.md");
  const item = {
    id: "card-unprofiled-t2",
    verification_tier: "T2",
    drive: {
      cwd: ".",
      result_file: resultFile,
      run: null,
    },
  };
  const ledger = { items: [item] };

  // Missing result file fails closed
  assert.equal(verifiedDriveResult(item, ledger, { root }), false);

  // Result without structured verification evidence fails closed
  await writeFile(resultFile, "Completed work.\n## Verification\n- looks good\n");
  assert.equal(verifiedDriveResult(item, ledger, { root }), false);

  // Result with JSON receipt missing commit_sha fails closed
  await writeFile(resultFile, '```json\n{"command":"echo fake","exit_code":0}\n```\n');
  assert.equal(verifiedDriveResult(item, ledger, { root }), false);

  // Result with valid structured receipt passes
  await writeFile(resultFile, 'Done.\n```json\n{"command":"node --test","exit_code":0,"commit_sha":"726ebdc9"}\n```\n');
  assert.equal(verifiedDriveResult(item, ledger, { root }), true);
});

test("drive start and tick refuse launching card with unfinished depends_on or invalid basis", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "drive-dep-basis-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "config"), { recursive: true });
  await mkdir(path.join(root, "wake"), { recursive: true });
  const promptFile = path.join(root, "prompt.md");
  await writeFile(promptFile, "do work\n");

  const config = {
    roles: [{ role: "alpha", wake_dir: path.join(root, "wake") }],
    drive: {
      enabled: true,
      worker: {
        command: [process.execPath, "-e", "process.exit(0)"],
        models: ["m1"],
        cwd: ".",
      },
    },
  };
  const configPath = path.join(root, "config", "work-ledger.json");
  await writeFile(configPath, JSON.stringify(config));

  const pastDue = "2026-11-01T00:00:00Z";
  const now = Date.parse("2026-11-08T00:00:00Z");

  // Unfinished dependency blocks start and tick
  await ledgerMain(
    ["add", "--root", root, "--role", "alpha", "--id", "dep-open", "--title", "Open dep", "--due", pastDue, "--channel", "100", "--msg-id", "self-d1"],
    { now },
  );
  await ledgerMain(
    [
      "add", "--root", root, "--role", "alpha", "--id", "blocked-dep",
      "--title", "Blocked by dep", "--due", pastDue, "--channel", "100", "--msg-id", "self-d2",
      "--depends-on", "dep-open",
      "--prompt", promptFile, "--result-file", path.join(root, "out-dep.md"), "--model", "m1",
    ],
    { now },
  );
  await ledgerMain(
    [
      "add", "--root", root, "--role", "alpha", "--id", "bad-basis-url",
      "--title", "URL-only basis", "--due", pastDue, "--channel", "100", "--msg-id", "self-b1",
      "--prompt", promptFile, "--result-file", path.join(root, "out-url.md"), "--model", "m1",
    ],
    { now },
  );
  await ledgerMain(
    [
      "add", "--root", root, "--role", "alpha", "--id", "bad-basis-missing",
      "--title", "Unreadable local basis", "--due", pastDue, "--channel", "100", "--msg-id", "self-b2",
      "--prompt", promptFile, "--result-file", path.join(root, "out-missing.md"), "--model", "m1",
    ],
    { now },
  );

  // Direct start() rejects each with the exact error code
  const { changeLedger, readLedger } = await import("./ledger.mjs");
  await changeLedger(root, "alpha", (l) => {
    l.items.find((i) => i.id === "bad-basis-url").basis = "https://example.com/spec";
    l.items.find((i) => i.id === "bad-basis-missing").basis = "docs/does-not-exist.md";
  });
  const ledger = await readLedger(root, "alpha");
  await assert.rejects(
    start({ root, config, configPath, role: "alpha", item: ledger.items.find((i) => i.id === "blocked-dep"), ledger, now, freeGb: async () => 50 }),
    (err) => err?.code === "ERR_UNFINISHED_DEPENDENCIES",
  );
  await assert.rejects(
    start({ root, config, configPath, role: "alpha", item: ledger.items.find((i) => i.id === "bad-basis-url"), ledger, now, freeGb: async () => 50 }),
    (err) => err?.code === "ERR_INVALID_BASIS",
  );
  await assert.rejects(
    start({ root, config, configPath, role: "alpha", item: ledger.items.find((i) => i.id === "bad-basis-missing"), ledger, now, freeGb: async () => 50 }),
    (err) => err?.code === "ERR_INVALID_BASIS",
  );

  // tick() refuses to launch any of the 3 cards and emits launch-failed alerts
  const res = await tick({ root, config, configPath, now, freeGb: async () => 50 });
  assert.equal(res.launched.length, 0);
  const failedIds = res.alerts.filter((a) => a.reason === "launch-failed").map((a) => a.id).sort();
  assert.deepEqual(failedIds, ["bad-basis-missing", "bad-basis-url", "blocked-dep"]);
});
