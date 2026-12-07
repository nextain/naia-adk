import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

import { startWorkerRun, reconcileWorkerRuns } from "../scripts/work-ledger/worker-run.mjs";
import { main as ledgerMain, readLedger } from "../scripts/work-ledger/ledger.mjs";
import { runHealth } from "../scripts/session-health.mjs";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const LEDGER_CLI = path.join(REPO_ROOT, "scripts", "work-ledger", "ledger.mjs");
const WORKER_RUN_CLI = path.join(REPO_ROOT, "scripts", "work-ledger", "worker-run.mjs");
const BEH_STOP_HOOK = path.join(REPO_ROOT, ".claude", "hooks", "beh-stop.js");
const CODEX_SESSION_GATE = path.join(REPO_ROOT, ".codex", "hooks", "session-contract-gate.cjs");
const OPENCODE_SESSION_GATE = path.join(REPO_ROOT, ".opencode", "plugins", "session-contract-gate.js");
const SUBAGENT_MODEL_GUARD = path.join(REPO_ROOT, "templates", "claude-user-profile", "hooks", "subagent-model-guard.cjs");
const CHECK_SKILLS_INDEX_CLI = path.join(REPO_ROOT, "scripts", "check-skills-index.mjs");
const CHECK_CONTEXT_BUDGET_CLI = path.join(REPO_ROOT, "scripts", "check-context-budget.mjs");
const USER_PROFILE_CLI = path.join(REPO_ROOT, "scripts", "adk-user-profile.mjs");

const CLEAN_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CLEAN_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of CLEAN_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runNode(scriptPath, args = [], opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  // Clear NODE_TEST_CONTEXT so child CLIs behave like real production processes.
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    input: opts.input,
    encoding: "utf8",
    env,
    timeout: opts.timeout || 20_000,
  });
}

function makeFakeSystemd() {
  const units = new Map();
  const runner = async (command, args) => {
    if (command === "systemd-run") {
      const unitArg = args.find((a) => a.startsWith("--unit="));
      const unit = unitArg ? unitArg.slice("--unit=".length) : "adk-worker-test.service";
      const fullUnit = unit.endsWith(".service") ? unit : `${unit}.service`;
      units.set(fullUnit, {
        LoadState: "loaded",
        ActiveState: "active",
        SubState: "running",
        Result: "success",
        ExecMainPID: "99999",
        ExecMainStatus: "0",
      });
      return "";
    }
    if (command === "systemctl") {
      const showIdx = args.indexOf("show");
      if (showIdx >= 0) {
        const unit = args[showIdx + 1];
        const info = units.get(unit) || {
          LoadState: "not-found",
          ActiveState: "inactive",
          SubState: "dead",
          Result: "success",
          ExecMainPID: "0",
          ExecMainStatus: "0",
        };
        return Object.entries(info)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n") + "\n";
      }
      return "";
    }
    throw new Error(`unexpected runner command: ${command}`);
  };
  return { units, runner };
}

// ============================================================================
// E2E-1a: Ledger CLI add metadata persistence + wait transition + monotonic guard
// ============================================================================
test("E2E-1a: ledger CLI persists add metadata, transitions to waiting_human, and rejects wait on terminal card", async () => {
  const root = makeTempDir("adk-e2e-1a-");
  const dueIso = new Date(Date.now() + 2 * 3600_000).toISOString();
  const sha = "a".repeat(64);

  // Add dependency card first
  const depRes = runNode(LEDGER_CLI, [
    "add",
    "--root", root,
    "--role", "worker-a",
    "--id", "card-dep-1",
    "--title", "Dependency card",
    "--due", dueIso,
    "--channel", "ch-100",
    "--msg-id", "self-dep-1",
  ]);
  assert.equal(depRes.status, 0, depRes.stderr);

  // Add main card with full overhaul metadata
  fs.writeFileSync(path.join(root, "ADR-001"), "# ADR-001\n");
  const addRes = runNode(LEDGER_CLI, [
    "add",
    "--root", root,
    "--role", "worker-a",
    "--id", "card-meta-1",
    "--title", "Overhaul metadata card",
    "--due", dueIso,
    "--channel", "ch-100",
    "--msg-id", "self-meta-1",
    "--required-skills", "skill-alpha,skill-beta",
    "--verification-tier", "T2",
    "--depends-on", "card-dep-1",
    "--basis", "ADR-001",
    "--origin-sha256", sha,
  ]);
  assert.equal(addRes.status, 0, addRes.stderr);

  const ledgerFile = path.join(root, ".agents", "work", "ledger", "worker-a.json");
  const ledgerAfterAdd = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  const card = ledgerAfterAdd.items.find((i) => i.id === "card-meta-1");
  assert.ok(card, "card-meta-1 should exist in persisted ledger");
  assert.deepEqual(card.required_skills, ["skill-alpha", "skill-beta"]);
  assert.equal(card.verification_tier, "T2");
  assert.deepEqual(card.depends_on, ["card-dep-1"]);
  assert.equal(card.basis, "ADR-001");
  assert.equal(card.origin_sha256, sha);

  // Transition card-meta-1 to waiting_human
  const waitRes = runNode(LEDGER_CLI, [
    "wait",
    "card-meta-1",
    "--root", root,
    "--role", "worker-a",
    "--reason", "awaiting external sign-off",
  ]);
  assert.equal(waitRes.status, 0, waitRes.stderr);

  const ledgerAfterWait = JSON.parse(fs.readFileSync(ledgerFile, "utf8"));
  const waitingCard = ledgerAfterWait.items.find((i) => i.id === "card-meta-1");
  assert.equal(waitingCard.status, "waiting_human");
  assert.ok(
    Array.isArray(waitingCard.events) &&
      waitingCard.events.some((e) => e.type === "ledger.wait" && e.reason === "awaiting external sign-off"),
    "wait event with reason should be recorded",
  );

  // Close card-dep-1 then verify wait rejects terminal card
  const proofFile = path.join(root, "dep-proof.md");
  fs.writeFileSync(proofFile, "done proof\n");
  const doneRes = runNode(LEDGER_CLI, [
    "done",
    "card-dep-1",
    "--root", root,
    "--role", "worker-a",
    "--result", proofFile,
  ]);
  assert.equal(doneRes.status, 0, doneRes.stderr);

  const badWaitRes = runNode(LEDGER_CLI, [
    "wait",
    "card-dep-1",
    "--root", root,
    "--role", "worker-a",
    "--reason", "should fail",
  ]);
  assert.notEqual(badWaitRes.status, 0, "wait on terminal done card must fail");
  assert.match(badWaitRes.stderr, /ERR_TERMINAL_CARD_MONOTONIC/);
});

// ============================================================================
// E2E-1b: worker-run.mjs real foreground execution injecting LEDGER_REQUIRED_SKILLS
// ============================================================================
test("E2E-1b: worker-run CLI foreground execution injects LEDGER_REQUIRED_SKILLS and [Required Skills] prompt context", async () => {
  const root = makeTempDir("adk-e2e-1b-");
  const dueIso = new Date(Date.now() + 2 * 3600_000).toISOString();

  fs.mkdirSync(path.join(root, ".agents", "context"), { recursive: true });
  fs.mkdirSync(path.join(root, ".agents", "skills", "e2e-skill"), { recursive: true });
  fs.mkdirSync(path.join(root, "config"), { recursive: true });

  fs.writeFileSync(
    path.join(root, ".agents", "skills", "e2e-skill", "SKILL.md"),
    "---\nname: e2e-skill\ndescription: synthetic skill\n---\n# e2e-skill\n",
  );
  fs.writeFileSync(
    path.join(root, ".agents", "context", "skills-index.yaml"),
    "skills:\n  e2e-skill:\n    trigger: e2e\n    what: synthetic e2e skill\n",
  );

  const captureCli = path.join(root, "capture-cli.cjs");
  fs.writeFileSync(
    captureCli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ stdin, envSkills: process.env.LEDGER_REQUIRED_SKILLS || "" }) + "\\n");
`,
    { mode: 0o700 },
  );

  fs.writeFileSync(
    path.join(root, "config", "profile.json"),
    JSON.stringify({
      tiers: {
        2: {
          candidates: [
            { id: "cap", cli: captureCli, model: "m-test", family: "f-test", result_mode: "stdout", argv: ["{cli}", "{model}"] },
          ],
        },
      },
      worker_steps: { implementation: { tier: 2, candidate: "cap" } },
    }),
  );
  fs.writeFileSync(
    path.join(root, "config", "work-ledger.json"),
    JSON.stringify({ tier_profile: "config/profile.json", roles: [{ role: "worker-a" }] }),
  );

  const addRes = runNode(LEDGER_CLI, [
    "add",
    "--root", root,
    "--role", "worker-a",
    "--id", "card-skill-parent",
    "--title", "Parent with required skill",
    "--due", dueIso,
    "--channel", "ch-100",
    "--msg-id", "self-skill-1",
    "--required-skills", "e2e-skill",
  ]);
  assert.equal(addRes.status, 0, addRes.stderr);

  const promptFile = path.join(root, "task-prompt.md");
  fs.writeFileSync(promptFile, "Execute E2E verification task.\n");
  const resultFile = path.join(root, "results", "skill-capture.json");

  const workerRes = runNode(WORKER_RUN_CLI, [
    "start",
    "--root", root,
    "--role", "worker-a",
    "--parent", "card-skill-parent",
    "--name", "e2e-skill-worker",
    "--prompt", promptFile,
    "--result", resultFile,
    "--foreground",
  ]);
  assert.equal(workerRes.status, 0, workerRes.stderr);

  const parsedRun = JSON.parse(workerRes.stdout.trim());
  assert.equal(parsedRun.status, "done");

  const captured = JSON.parse(fs.readFileSync(resultFile, "utf8"));
  assert.equal(captured.envSkills, "e2e-skill");
  assert.match(captured.stdin, /\[Required Skills\]/);
  assert.match(captured.stdin, /e2e-skill/);
  assert.match(captured.stdin, /Execute E2E verification task\./);
});

// ============================================================================
// E2E-1c: Postwork-Gate fail-closed on T2 without structured receipt, PASS with receipt
// ============================================================================
test("E2E-1c: finishWorkerRun CLI and reconcileWorkerRuns enforce T2 structured verification receipt", async () => {
  const root = makeTempDir("adk-e2e-1c-");
  const now = Date.parse("2026-11-18T10:00:00Z");
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.mkdirSync(path.join(root, "results"), { recursive: true });
  const config = { roles: [{ role: "worker-a" }] };
  fs.writeFileSync(path.join(root, "config", "work-ledger.json"), JSON.stringify(config));

  const fake = makeFakeSystemd();

  // Part 1: Real subprocess worker-run.mjs finish
  const resNoReceipt = path.join(root, "results", "t2-missing-receipt.md");
  const resWithReceipt = path.join(root, "results", "t2-with-receipt.md");

  await startWorkerRun(
    { root, role: "worker-a", name: "t2-fail", id: "w-t2-fail", result: resNoReceipt, "verification-tier": "T2" },
    ["codex", "exec"],
    { runner: fake.runner, now },
  );
  await startWorkerRun(
    { root, role: "worker-a", name: "t2-pass", id: "w-t2-pass", result: resWithReceipt, "verification-tier": "T2" },
    ["codex", "exec"],
    { runner: fake.runner, now },
  );

  fs.writeFileSync(resNoReceipt, "Completed implementation.\n## Verification\n- looks fine\n");
  fs.writeFileSync(
    resWithReceipt,
    'Completed implementation.\n\n```json\n{"command": "node --test", "exit_code": 0, "sha": "abc1234"}\n```\n',
  );

  const finishFail = runNode(WORKER_RUN_CLI, [
    "finish",
    "--root", root,
    "--role", "worker-a",
    "--id", "w-t2-fail",
    "--exit", "0",
  ]);
  assert.equal(finishFail.status, 0, finishFail.stderr);
  const failOut = JSON.parse(finishFail.stdout.trim());
  assert.equal(failOut.status, "failed");
  assert.equal(failOut.reason, "postwork-verification-missing");
  assert.equal(failOut.postwork_gate?.passed, false);

  const finishPass = runNode(WORKER_RUN_CLI, [
    "finish",
    "--root", root,
    "--role", "worker-a",
    "--id", "w-t2-pass",
    "--exit", "0",
  ]);
  assert.equal(finishPass.status, 0, finishPass.stderr);
  const passOut = JSON.parse(finishPass.stdout.trim());
  assert.equal(passOut.status, "done");
  assert.equal(passOut.postwork_gate?.passed, true);
  assert.equal(passOut.postwork_gate?.verification_tier, "T2");

  // Part 2: reconcileWorkerRuns enforces the same T2 receipt gate
  const recBadRes = path.join(root, "results", "rec-t2-bad.md");
  const recGoodRes = path.join(root, "results", "rec-t2-good.md");
  const wRecBad = await startWorkerRun(
    { root, role: "worker-a", name: "rec-bad", id: "w-rec-t2-bad", result: recBadRes, "verification-tier": "T2" },
    ["codex", "exec"],
    { runner: fake.runner, now },
  );
  const wRecGood = await startWorkerRun(
    { root, role: "worker-a", name: "rec-good", id: "w-rec-t2-good", result: recGoodRes, "verification-tier": "T2" },
    ["codex", "exec"],
    { runner: fake.runner, now },
  );
  fs.writeFileSync(recBadRes, "Done without structured evidence.\n");
  fs.writeFileSync(recGoodRes, "Done.\n- command: `pnpm test`\n- exit_code: 0\n- sha: deadbeef\n");
  for (const unit of [wRecBad.unit, wRecGood.unit]) {
    fake.units.set(unit, {
      LoadState: "loaded",
      ActiveState: "inactive",
      SubState: "dead",
      Result: "success",
      ExecMainPID: "0",
      ExecMainStatus: "0",
    });
  }

  const rec = await reconcileWorkerRuns({
    root,
    config,
    runner: fake.runner,
    pidProbe: () => false,
    now: now + 60_000,
  });
  assert.equal(rec.closed.length, 2);

  const ledger = await readLedger(root, "worker-a");
  const recBad = ledger.items.find((i) => i.id === "w-rec-t2-bad");
  const recGood = ledger.items.find((i) => i.id === "w-rec-t2-good");
  assert.equal(recBad.status, "failed");
  assert.equal(recBad.reason, "postwork-verification-missing");
  assert.equal(recGood.status, "done");
  assert.equal(recGood.postwork_gate?.passed, true);
});

// ============================================================================
// E2E-1d: Parent done / confirm --as done blocked by unfinished child; drop records notify_pending
// ============================================================================
test("E2E-1d: parent done & confirm --as done block on unfinished children; drop records unfinished_children and notify_pending", async () => {
  const root = makeTempDir("adk-e2e-1d-");
  const dueIso = new Date(Date.now() + 2 * 3600_000).toISOString();
  const resFile = path.join(root, "result.md");
  fs.writeFileSync(resFile, "completed\n");

  // 1) Normal parent + child
  assert.equal(
    runNode(LEDGER_CLI, [
      "add", "--root", root, "--role", "worker-a", "--id", "parent-normal",
      "--title", "Normal parent", "--due", dueIso, "--channel", "ch-1", "--msg-id", "self-p1",
    ]).status,
    0,
  );
  assert.equal(
    runNode(LEDGER_CLI, [
      "add", "--root", root, "--role", "worker-a", "--id", "child-normal", "--parent", "parent-normal",
      "--title", "Open child", "--due", dueIso, "--channel", "ch-1", "--msg-id", "self-c1",
    ]).status,
    0,
  );

  const blockedDone = runNode(LEDGER_CLI, [
    "done", "parent-normal", "--root", root, "--role", "worker-a", "--result", resFile,
  ]);
  assert.notEqual(blockedDone.status, 0, "done on parent with open child must fail");
  assert.match(blockedDone.stderr, /ERR_UNFINISHED_CHILDREN/);

  // Complete child, then parent done succeeds
  assert.equal(
    runNode(LEDGER_CLI, ["done", "child-normal", "--root", root, "--role", "worker-a", "--result", resFile]).status,
    0,
  );
  const okDone = runNode(LEDGER_CLI, [
    "done", "parent-normal", "--root", root, "--role", "worker-a", "--result", resFile,
  ]);
  assert.equal(okDone.status, 0, okDone.stderr);

  // 2) Driven parent + child -> confirm --as done blocked until child completes
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.mkdirSync(path.join(root, "wake"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config", "work-ledger.json"),
    JSON.stringify({
      provider: { type: "discord", token_env: "TEST_TOKEN" },
      roles: [{ role: "worker-a", humans: ["900"], wake_dir: path.join(root, "wake") }],
      drive: {
        enabled: true,
        owner_ids: ["900"],
        models: ["m-test"],
        worker: { command: [process.execPath, "-e", "process.exit(0)"] },
      },
    }),
  );
  const instrFile = path.join(root, "instruction.md");
  fs.writeFileSync(instrFile, "# Driven instruction\nRun task.\n");
  const addDriven = runNode(LEDGER_CLI, [
    "add", "--root", root, "--role", "worker-a", "--id", "parent-driven",
    "--title", "Driven parent", "--due", dueIso, "--channel", "100", "--msg-id", "self-p2",
    "--prompt", instrFile, "--result-file", path.join(root, "driven-out.md"), "--model", "m-test",
  ]);
  assert.equal(addDriven.status, 0, addDriven.stderr);
  assert.equal(
    runNode(LEDGER_CLI, [
      "add", "--root", root, "--role", "worker-a", "--id", "child-driven", "--parent", "parent-driven",
      "--title", "Driven child", "--due", dueIso, "--channel", "100", "--msg-id", "self-c2",
    ]).status,
    0,
  );

  const mockConfirmFetch = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    text: async () => "",
    json: async () => ({ id: "601", author: { id: "900" }, content: "parent-driven 완료 확인" }),
  });

  await assert.rejects(
    ledgerMain(
      ["confirm", "parent-driven", "--root", root, "--role", "worker-a", "--as", "done", "--channel", "100", "--msg-id", "601"],
      { fetchImpl: mockConfirmFetch, env: { TEST_TOKEN: "tok" }, sleep: async () => {} },
    ),
    (err) => err?.code === "ERR_UNFINISHED_CHILDREN" && err.message.includes("child-driven(open)"),
  );

  assert.equal(
    runNode(LEDGER_CLI, ["done", "child-driven", "--root", root, "--role", "worker-a", "--result", resFile]).status,
    0,
  );
  await ledgerMain(
    ["confirm", "parent-driven", "--root", root, "--role", "worker-a", "--as", "done", "--channel", "100", "--msg-id", "601"],
    { fetchImpl: mockConfirmFetch, env: { TEST_TOKEN: "tok" }, sleep: async () => {} },
  );
  const confirmedParent = (await readLedger(root, "worker-a")).items.find((i) => i.id === "parent-driven");
  assert.equal(confirmedParent.status, "done");

  // 3) Parent drop with open child -> includes unfinished_children and records notify_pending (unconfigured notifier)
  assert.equal(
    runNode(LEDGER_CLI, [
      "add", "--root", root, "--role", "worker-a", "--id", "parent-drop",
      "--title", "Droppable parent", "--due", dueIso, "--channel", "ch-1", "--msg-id", "self-p3",
    ]).status,
    0,
  );
  assert.equal(
    runNode(LEDGER_CLI, [
      "add", "--root", root, "--role", "worker-a", "--id", "child-drop", "--parent", "parent-drop",
      "--title", "Unfinished child on drop", "--due", dueIso, "--channel", "ch-1", "--msg-id", "self-c3",
    ]).status,
    0,
  );

  const dropRes = runNode(LEDGER_CLI, [
    "drop", "parent-drop", "--root", root, "--role", "worker-a", "--reason", "superseded by new scope",
  ]);
  assert.equal(dropRes.status, 0, dropRes.stderr);

  const ledger = await readLedger(root, "worker-a");
  const droppedParent = ledger.items.find((i) => i.id === "parent-drop");
  assert.equal(droppedParent.status, "dropped");
  assert.ok(Array.isArray(droppedParent.notify_pending) && droppedParent.notify_pending.length >= 1, "notify_pending must be recorded when notifier is unconfigured");
  const dropPending = droppedParent.notify_pending.find((entry) => entry.type === "ledger.drop");
  assert.ok(dropPending, "ledger.drop notify_pending entry should exist");
  assert.deepEqual(dropPending.event?.unfinished_children, ["child-drop(open)"]);
});

// ============================================================================
// E2E-2: Stop-Readiness Real Subprocess (.claude/hooks/beh-stop.js)
// ============================================================================
test("E2E-2: beh-stop.js enforces central NAIA_ADK_ROOT ledger readiness and fails closed on corrupt/malformed inputs", () => {
  const roleCwd = makeTempDir("adk-e2e-2-role-");
  const adkRoot = makeTempDir("adk-e2e-2-adk-");
  const sid = "e2e-stop-readiness-session";

  // Set up role workspace with .claude/beh-on, disposed progress, and .naia-role.json
  fs.mkdirSync(path.join(roleCwd, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(roleCwd, ".claude", "beh-on"), "");
  fs.writeFileSync(path.join(roleCwd, ".naia-role.json"), JSON.stringify({ role: "worker-a" }));
  fs.mkdirSync(path.join(roleCwd, ".agents", "progress"), { recursive: true });
  fs.writeFileSync(
    path.join(roleCwd, ".agents", "progress", "task.json"),
    JSON.stringify({ session_id: sid, current_phase: "build", scope_items: [{ id: "s1", state: "deferred", milestones: [] }] }),
  );

  // Set up central ADK root ledger directory with watch-state.json + role ledger
  const centralLedgerDir = path.join(adkRoot, ".agents", "work", "ledger");
  fs.mkdirSync(centralLedgerDir, { recursive: true });
  fs.writeFileSync(path.join(centralLedgerDir, "watch-state.json"), JSON.stringify({ lastCheck: "2026-12-01T00:00:00Z" }));
  const roleLedgerPath = path.join(centralLedgerDir, "worker-a.json");
  fs.writeFileSync(
    roleLedgerPath,
    JSON.stringify({ version: 1, role: "worker-a", items: [{ id: "c-open", status: "open" }] }),
  );

  const env = { NAIA_ADK_ROOT: adkRoot };

  // 1) Open card in central ledger -> blocks
  const openRes = runNode(BEH_STOP_HOOK, [], {
    cwd: roleCwd,
    env,
    input: JSON.stringify({ cwd: roleCwd, session_id: sid, hook_event_name: "Stop" }),
  });
  assert.equal(openRes.status, 0, openRes.stderr);
  const openJson = JSON.parse(openRes.stdout.trim());
  assert.equal(openJson.decision, "block");
  assert.match(openJson.reason, /1 open ledger item still pending/);

  // 2) All cards closed + watch-state.json present -> allows (no deadlock!)
  fs.writeFileSync(
    roleLedgerPath,
    JSON.stringify({ version: 1, role: "worker-a", items: [{ id: "c-open", status: "done" }] }),
  );
  const allowRes = runNode(BEH_STOP_HOOK, [], {
    cwd: roleCwd,
    env,
    input: JSON.stringify({ cwd: roleCwd, session_id: sid, hook_event_name: "Stop" }),
  });
  assert.equal(allowRes.status, 0, allowRes.stderr);
  assert.equal(allowRes.stdout.trim(), "", "closed ledger with watch-state.json must allow stop");

  // 3) Corrupt ledger JSON -> blocks (fail-closed)
  fs.writeFileSync(roleLedgerPath, "{ corrupt-json");
  const corruptRes = runNode(BEH_STOP_HOOK, [], {
    cwd: roleCwd,
    env,
    input: JSON.stringify({ cwd: roleCwd, session_id: sid, hook_event_name: "Stop" }),
  });
  assert.equal(corruptRes.status, 0, corruptRes.stderr);
  const corruptJson = JSON.parse(corruptRes.stdout.trim());
  assert.equal(corruptJson.decision, "block");
  assert.match(corruptJson.reason, /corrupt|unreadable/i);

  // Restore valid closed ledger for next checks
  fs.writeFileSync(roleLedgerPath, JSON.stringify({ version: 1, role: "worker-a", items: [{ id: "c-open", status: "done" }] }));

  // 4) Malformed stop_readiness_policy -> blocks (fail-closed)
  const badPolicyRes = runNode(BEH_STOP_HOOK, [], {
    cwd: roleCwd,
    env,
    input: JSON.stringify({
      cwd: roleCwd,
      session_id: sid,
      hook_event_name: "Stop",
      stop_readiness_policy: { schemaVersion: 999, check_open_ledger: "invalid" },
    }),
  });
  assert.equal(badPolicyRes.status, 0, badPolicyRes.stderr);
  const badPolicyJson = JSON.parse(badPolicyRes.stdout.trim());
  assert.equal(badPolicyJson.decision, "block");
  assert.match(badPolicyJson.reason, /fail-closed|STOP-READINESS/i);

  // 5) Malformed stdin JSON with BEH enabled -> blocks (fail-closed)
  const badStdinRes = runNode(BEH_STOP_HOOK, [], {
    cwd: roleCwd,
    env,
    input: "{ not valid json",
  });
  assert.equal(badStdinRes.status, 0, badStdinRes.stderr);
  const badStdinJson = JSON.parse(badStdinRes.stdout.trim());
  assert.equal(badStdinJson.decision, "block");
  assert.match(badStdinJson.reason, /malformed Stop hook stdin JSON/i);
});

// ============================================================================
// E2E-3: Cross-Runtime Policy Parity Real Subprocess (Codex + OpenCode)
// ============================================================================
test("E2E-3: Codex session-contract-gate subprocess and OpenCode plugin deny prod deploys and file:// WebFetch identically", async () => {
  const ws = makeTempDir("adk-e2e-3-ws-");
  fs.mkdirSync(path.join(ws, ".agents", "context"), { recursive: true });
  fs.mkdirSync(path.join(ws, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".agents", "context", "agents-rules.json"), "{}");
  fs.writeFileSync(path.join(ws, ".codex", "hooks.json"), "{}");
  fs.writeFileSync(path.join(ws, "deploy-prod.sh"), "#!/usr/bin/env bash\necho prod deploy\n");

  const deployCommands = [
    "fly deploy",
    "wrangler deploy",
    "kubectl apply -f prod.yaml",
    "gcloud run jobs deploy nightly-job",
    "ssh prod-host systemctl restart app",
    "bash ./deploy-prod.sh",
  ];

  const env = {
    ADK_PROJECT_ROOT: "",
    CLAUDE_PROJECT_DIR: "",
    NAIA_ADK_ROOT: "",
    AI_HARNESS: "",
    CLAUDE_HARNESS: "",
    CODEX_HARNESS: "",
  };

  // Codex real subprocess checks (cwd = REPO_ROOT to satisfy installed_project_root invariant without mutating repo)
  for (const command of deployCommands) {
    const res = runNode(CODEX_SESSION_GATE, [], {
      cwd: REPO_ROOT,
      env,
      input: JSON.stringify({
        cwd: REPO_ROOT,
        session_id: "ses-e2e-3",
        tool_name: "Bash",
        tool_input: { command },
      }),
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.trim().length > 0, `expected block output for: ${command}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.decision, "block", `codex gate must block: ${command}`);
    assert.match(parsed.reason, /\[Harness\]/i, `codex deploy-guard reason expected for: ${command}`);
  }

  // Codex WebFetch file:///etc/passwd real subprocess check
  const webFetchRes = runNode(CODEX_SESSION_GATE, [], {
    cwd: REPO_ROOT,
    env,
    input: JSON.stringify({
      cwd: REPO_ROOT,
      session_id: "ses-e2e-3",
      tool_name: "WebFetch",
      tool_input: { url: "file:///etc/passwd" },
    }),
  });
  assert.equal(webFetchRes.status, 0, webFetchRes.stderr);
  const webFetchOut = JSON.parse(webFetchRes.stdout.trim());
  assert.equal(webFetchOut.decision, "block", "codex gate must block WebFetch file:///etc/passwd");
  assert.match(webFetchOut.reason, /WebFetch/i);

  // OpenCode plugin parity checks
  const sessionContractGate = require(CODEX_SESSION_GATE);
  const { SessionContractGate } = await import(pathToFileURL(OPENCODE_SESSION_GATE).href);
  const hooks = await SessionContractGate(
    { directory: ws },
    {
      root: REPO_ROOT,
      gate: sessionContractGate,
      env: { ...process.env, ...env },
      dependencies: { resolveHookProjectRoot: () => ws },
    },
  );

  for (const command of deployCommands) {
    await assert.rejects(
      hooks["tool.execute.before"](
        { tool: "bash", sessionID: "ses-e2e-3", callID: `call-${command.slice(0, 8)}` },
        { args: { command } },
      ),
      /\[Harness\]/i,
      `opencode plugin must deny prod deploy: ${command}`,
    );
  }

  await assert.rejects(
    hooks["tool.execute.before"](
      { tool: "webfetch", sessionID: "ses-e2e-3", callID: "call-webfetch" },
      { args: { url: "file:///etc/passwd" } },
    ),
    /WebFetch/i,
    "opencode plugin must deny webfetch file:///etc/passwd",
  );
});

// ============================================================================
// E2E-4: Subagent Model Guard Real Subprocess
// ============================================================================
test("E2E-4: subagent-model-guard.cjs enforces allowOverride=false default, rejects 0o660, and allows 0o600 with allowOverride=true", () => {
  const ws = makeTempDir("adk-e2e-4-ws-");
  const home = makeTempDir("adk-e2e-4-home-");
  const claudeDir = path.join(ws, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });

  const policyPath = path.join(claudeDir, "subagent-model-policy.json");
  const overridePath = path.join(claudeDir, "allow-upper-subagent-until");
  const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();

  const payload = JSON.stringify({
    cwd: ws,
    tool_name: "Agent",
    tool_input: {
      model: "opus",
      prompt: "상위 목표: verify guard\n막히면 올림: report immediately",
    },
  });

  // 1) Default allowOverride: false denies even valid 0o600 override file
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      allowedModels: ["haiku", "sonnet"],
      requireExplicitModel: true,
      requireBrief: true,
      overrideFile: "allow-upper-subagent-until",
      maxOverrideHours: 24,
    }),
    { mode: 0o600 },
  );
  fs.chmodSync(policyPath, 0o600);
  fs.writeFileSync(overridePath, `${futureIso}\n`, { mode: 0o600 });
  fs.chmodSync(overridePath, 0o600);

  const defaultRes = runNode(SUBAGENT_MODEL_GUARD, [], {
    cwd: ws,
    env: { HOME: home, NAIA_SUBAGENT_MODEL_POLICY: policyPath },
    input: payload,
  });
  assert.equal(defaultRes.status, 0, defaultRes.stderr);
  const defaultOut = JSON.parse(defaultRes.stdout.trim());
  assert.equal(defaultOut.decision, "block", "default allowOverride=false must deny upper model despite override file");

  // 2) allowOverride: true with group-writable 0o660 override file is rejected
  fs.writeFileSync(
    policyPath,
    JSON.stringify({
      allowedModels: ["haiku", "sonnet"],
      requireExplicitModel: true,
      requireBrief: true,
      overrideFile: "allow-upper-subagent-until",
      maxOverrideHours: 24,
      allowOverride: true,
    }),
    { mode: 0o600 },
  );
  fs.chmodSync(policyPath, 0o600);
  fs.chmodSync(overridePath, 0o660);

  const groupWritableRes = runNode(SUBAGENT_MODEL_GUARD, [], {
    cwd: ws,
    env: { HOME: home, NAIA_SUBAGENT_MODEL_POLICY: policyPath },
    input: payload,
  });
  assert.equal(groupWritableRes.status, 0, groupWritableRes.stderr);
  const groupWritableOut = JSON.parse(groupWritableRes.stdout.trim());
  assert.equal(groupWritableOut.decision, "block", "0o660 group-writable override file must be rejected");

  // 3) allowOverride: true with owner-only 0o600 override file passes
  fs.chmodSync(overridePath, 0o600);

  const allowedRes = runNode(SUBAGENT_MODEL_GUARD, [], {
    cwd: ws,
    env: { HOME: home, NAIA_SUBAGENT_MODEL_POLICY: policyPath },
    input: payload,
  });
  assert.equal(allowedRes.status, 0, allowedRes.stderr);
  assert.equal(allowedRes.stdout.trim(), "", "0o600 override with allowOverride=true must pass without block");
  assert.match(allowedRes.stderr, /긴급 예외 표지 활성/);
});

// ============================================================================
// E2E-5: Context Budget optional_sets + Skills Index Parity Real CLI
// ============================================================================
test("E2E-5: check-skills-index and check-context-budget CLIs pass on repo and fail on over-budget optional_sets fixture", () => {
  // 1) Repo skills index parity
  const skillsRes = runNode(CHECK_SKILLS_INDEX_CLI, [], { cwd: REPO_ROOT });
  assert.equal(skillsRes.status, 0, skillsRes.stderr);
  assert.match(skillsRes.stdout, /35\s+skills|PASS/i);

  // 2) Repo context budget
  const budgetRes = runNode(CHECK_CONTEXT_BUDGET_CLI, [], { cwd: REPO_ROOT });
  assert.equal(budgetRes.status, 0, budgetRes.stderr);
  assert.match(budgetRes.stdout, /context budget: PASS/);

  // 3) Temp fixture where now/role.md exceeds optional_sets max_bytes_per_file
  const fixtureRoot = makeTempDir("adk-e2e-5-budget-");
  fs.mkdirSync(path.join(fixtureRoot, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, ".agents", "context"), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, "now"), { recursive: true });

  const copiedScript = path.join(fixtureRoot, "scripts", "check-context-budget.mjs");
  fs.copyFileSync(CHECK_CONTEXT_BUDGET_CLI, copiedScript);
  fs.writeFileSync(path.join(fixtureRoot, "AGENTS.md"), "# minimal\n");
  fs.writeFileSync(
    path.join(fixtureRoot, ".agents", "context", "context-budget.json"),
    JSON.stringify({
      sets: [{ name: "always", max_bytes: 1000, files: ["AGENTS.md"] }],
      optional_sets: [
        { name: "role-now", max_bytes: 500, max_bytes_per_file: 120, globs: ["now/*.md"] },
      ],
    }),
  );
  fs.writeFileSync(path.join(fixtureRoot, "now", "role.md"), "x".repeat(250));

  const failBudgetRes = runNode(copiedScript, [], { cwd: fixtureRoot });
  assert.notEqual(failBudgetRes.status, 0, "over-budget optional_sets file must exit non-zero");
  assert.match(failBudgetRes.stderr, /now\/role\.md.*max 120 per file/);
});

// ============================================================================
// E2E-6: User Profile agy/opencode/all Real CLI
// ============================================================================
test("E2E-6: adk-user-profile CLI applies all targets, checks agy/opencode, detects tamper drift, and restores on re-apply", () => {
  const tempHome = makeTempDir("adk-e2e-6-home-");
  const geminiFile = path.join(tempHome, ".gemini", "GEMINI.md");
  const opencodeFile = path.join(tempHome, ".config", "opencode", "AGENTS.md");

  // Provide required cost-guard policy without placeholders so --target all succeeds
  fs.mkdirSync(path.join(tempHome, ".claude", "cost-guard"), { recursive: true });
  fs.writeFileSync(
    path.join(tempHome, ".claude", "cost-guard", "policy.json"),
    JSON.stringify({ configDir: path.join(tempHome, ".claude"), expectedEmail: "account@example.invalid" }),
  );

  // 1) apply --target all
  const applyRes = runNode(USER_PROFILE_CLI, [
    "apply",
    "--home", tempHome,
    "--adk-root", REPO_ROOT,
    "--instance-root", REPO_ROOT,
    "--target", "all",
  ]);
  assert.equal(applyRes.status, 0, applyRes.stderr);
  assert.ok(fs.existsSync(geminiFile), "GEMINI.md must be created for agy target");
  assert.ok(fs.existsSync(opencodeFile), "AGENTS.md must be created for opencode target");

  // 2) check --target agy & --target opencode pass
  const checkAgyOk = runNode(USER_PROFILE_CLI, [
    "check", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "agy",
  ]);
  assert.equal(checkAgyOk.status, 0, checkAgyOk.stderr);

  const checkOcOk = runNode(USER_PROFILE_CLI, [
    "check", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "opencode",
  ]);
  assert.equal(checkOcOk.status, 0, checkOcOk.stderr);

  // 3) Tamper both files -> check fails with drift
  fs.writeFileSync(geminiFile, "# tampered gemini profile\n");
  fs.writeFileSync(opencodeFile, "# tampered opencode profile\n");

  const checkAgyDrift = runNode(USER_PROFILE_CLI, [
    "check", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "agy",
  ]);
  assert.notEqual(checkAgyDrift.status, 0, "tampered GEMINI.md must fail check");

  const checkOcDrift = runNode(USER_PROFILE_CLI, [
    "check", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "opencode",
  ]);
  assert.notEqual(checkOcDrift.status, 0, "tampered opencode AGENTS.md must fail check");

  // 4) Re-apply restores cleanly and checks pass again
  const reapplyRes = runNode(USER_PROFILE_CLI, [
    "apply", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "all",
  ]);
  assert.equal(reapplyRes.status, 0, reapplyRes.stderr);

  assert.equal(
    runNode(USER_PROFILE_CLI, [
      "check", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "agy",
    ]).status,
    0,
  );
  assert.equal(
    runNode(USER_PROFILE_CLI, [
      "check", "--home", tempHome, "--adk-root", REPO_ROOT, "--instance-root", REPO_ROOT, "--target", "opencode",
    ]).status,
    0,
  );
});

// ============================================================================
// E2E-7: Remote Heartbeat Session Health (alive, stale stopped, auth-expired)
// ============================================================================
test("E2E-7: session-health runHealth accurately classifies remote heartbeat states (alive, stopped, auth-expired)", async () => {
  const dir = makeTempDir("adk-e2e-7-health-");
  const repo = path.join(dir, "repo");
  const now = Date.parse("2030-01-01T12:00:00Z");

  await fsp.mkdir(path.join(repo, ".agents", "context"), { recursive: true });
  await fsp.mkdir(path.join(repo, ".claude"), { recursive: true });
  await fsp.writeFile(path.join(repo, "AGENTS.md"), "# baseline rules\n");
  await fsp.writeFile(path.join(repo, ".agents", "context", "agents-rules.json"), "{}");
  await fsp.writeFile(path.join(repo, ".claude", "settings.json"), '{"hooks":{}}');

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_AUTHOR_DATE: "2029-12-30T00:00:00Z",
    GIT_COMMITTER_DATE: "2029-12-30T00:00:00Z",
  };
  execFileSync("git", ["-C", repo, "init", "-q"], { env: gitEnv });
  execFileSync("git", ["-C", repo, "add", "."], { env: gitEnv });
  execFileSync("git", ["-C", repo, "commit", "-qm", "baseline"], { env: gitEnv });
  const baselineSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", env: gitEnv }).trim();

  // Write real temp heartbeat JSON files for all 3 states
  const hbAlive = path.join(dir, "hb-alive.json");
  const hbStale = path.join(dir, "hb-stale.json");
  const hbAuth = path.join(dir, "hb-auth.json");

  await fsp.writeFile(
    hbAlive,
    JSON.stringify({ alive: true, lastSeenAt: new Date(now - 5 * 60_000).toISOString(), host: "node-1" }),
  );
  await fsp.writeFile(
    hbStale,
    JSON.stringify({ alive: true, lastSeenAt: new Date(now - 45 * 60_000).toISOString(), host: "node-2" }),
  );
  await fsp.writeFile(
    hbAuth,
    JSON.stringify({ alive: true, lastSeenAt: new Date(now - 2 * 60_000).toISOString(), authExpired: true, host: "node-3" }),
  );

  const config = {
    stateFile: path.join(dir, "state.json"),
    reportFile: path.join(dir, "report.md"),
    baselineRepo: repo,
    baselineSha,
    watcherUnits: false,
    workWatch: false,
    roles: [
      {
        id: "role-alive",
        window: "remote-1",
        workspace: repo,
        adapter: { kind: "heartbeat", path: hbAlive, staleMinutes: 30 },
      },
      {
        id: "role-stale",
        window: "remote-2",
        workspace: repo,
        adapter: { kind: "remote", path: hbStale, staleMinutes: 30 },
      },
      {
        id: "role-auth",
        window: "remote-3",
        workspace: repo,
        adapter: { kind: "heartbeat", path: hbAuth, staleMinutes: 30 },
      },
    ],
  };

  const result = await runHealth(config, { now, log: () => {} });
  const byId = Object.fromEntries(result.rows.map((r) => [r.role ?? r.id, r]));

  assert.equal(byId["role-alive"].alive, "alive");
  assert.equal(byId["role-stale"].alive, "stopped");
  assert.equal(byId["role-auth"].alive, "auth-expired");
  assert.ok(fs.existsSync(config.reportFile), "session health report file should be written");
});
