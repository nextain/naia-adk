import './drive-execution.cases.mjs';
import './drive-recovery.cases.mjs';

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { driveConfig, launchPlan, verifiedDriveResult } from "./drive.mjs";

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
