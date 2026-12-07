import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runWatch, progressMsOf, activityMsOf, classifyItem } from "./goal-stall-watch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, "goal-stall-watch.mjs");
const NOW = Date.parse("2030-06-01T12:00:00Z");

async function setupFixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "goal-stall-watch-"));
  const ledgerDir = path.join(dir, "ledger");
  const wakeDir = path.join(dir, "wake");
  const stateFile = path.join(dir, "state.json");
  await mkdir(ledgerDir, { recursive: true });
  await mkdir(wakeDir, { recursive: true });
  return { dir, ledgerDir, wakeDir, stateFile };
}

test("goal-stall-watch: progressMsOf vs activityMsOf separates churn from real progress", () => {
  const item = {
    id: "g-1",
    status: "open",
    created_at: "2030-06-01T06:00:00Z",
    updated_at: "2030-06-01T11:55:00Z",
    checked_at: "2030-06-01T11:58:00Z",
  };
  assert.equal(progressMsOf(item), Date.parse("2030-06-01T06:00:00Z"));
  assert.equal(activityMsOf(item), Date.parse("2030-06-01T11:58:00Z"));
});

test("goal-stall-watch: escalated_human with future recheck_at is waiting, expired recheck_at is recheck_due", () => {
  const futureWait = classifyItem(
    { id: "w-1", status: "escalated_human", recheck_at: "2030-06-01T15:00:00Z" },
    "worker-a",
    NOW,
  );
  assert.equal(futureWait.kind, "waiting");

  const dueWait = classifyItem(
    { id: "w-2", status: "escalated_human", recheck_at: "2030-06-01T11:00:00Z" },
    "worker-a",
    NOW,
  );
  assert.equal(dueWait.kind, "recheck_due");
});

test("goal-stall-watch: --dry-run previews without writing wakes or notifying, while enforce mode writes wakes, notifies, and returns structured actions", async () => {
  const { ledgerDir, wakeDir, stateFile } = await setupFixture();
  await writeFile(
    path.join(ledgerDir, "worker-a.json"),
    JSON.stringify({
      version: 1,
      role: "worker-a",
      report: { every_min: 60, channel: "100", last_msg_id: null, last_at: null },
      items: [
        {
          id: "stalled-goal-1",
          title: "Stalled goal",
          status: "open",
          created_at: "2030-06-01T06:00:00Z",
          updated_at: "2030-06-01T11:55:00Z",
        },
      ],
    }),
  );

  const notifiedDry = [];
  const dryRes = await runWatch({
    ledgerDir,
    wakeDir,
    stateFile,
    nowMs: NOW,
    dryRun: true,
    escalationRole: "coordinator",
    notifier: async (event) => notifiedDry.push(event),
  });
  assert.equal(dryRes.mode, "dry-run");
  assert.equal(dryRes.enforced, false);
  assert.equal(dryRes.stalls.length, 1);
  assert.equal(dryRes.filesWritten, 0);
  assert.equal(notifiedDry.length, 0);
  assert.equal((await readdir(wakeDir)).length, 0);

  const notifiedEnforce = [];
  const enforceRes = await runWatch({
    ledgerDir,
    wakeDir,
    stateFile,
    nowMs: NOW,
    enforce: true,
    escalationRole: "coordinator",
    notifier: async (event) => notifiedEnforce.push(event),
  });
  assert.equal(enforceRes.mode, "enforce");
  assert.equal(enforceRes.enforced, true);
  assert.equal(enforceRes.blocked, true);
  assert.equal(enforceRes.stalls.length, 1);
  assert.ok(enforceRes.filesWritten >= 1);
  assert.ok(notifiedEnforce.length >= 1);
  assert.ok(Array.isArray(enforceRes.actions) && enforceRes.actions.length >= 1);
  assert.ok((await readdir(wakeDir)).length >= 1);
});

test("goal-stall-watch CLI: --enforce exits non-zero (1) when stalls exist and 0 when clear", async () => {
  const { ledgerDir, wakeDir, stateFile } = await setupFixture();
  await writeFile(
    path.join(ledgerDir, "worker-a.json"),
    JSON.stringify({
      version: 1,
      role: "worker-a",
      report: { every_min: 60, channel: "100", last_msg_id: null, last_at: null },
      items: [
        {
          id: "stalled-cli-1",
          title: "CLI stalled goal",
          status: "open",
          created_at: "2030-06-01T05:00:00Z",
        },
      ],
    }),
  );

  let exitCode = 0;
  let stdout = "";
  try {
    stdout = execFileSync(
      process.execPath,
      [CLI_PATH, "--enforce", "--ledger-dir", ledgerDir, "--wake-dir", wakeDir, "--state", stateFile, "--now", String(NOW)],
      { encoding: "utf8" },
    );
  } catch (err) {
    exitCode = err.status;
    stdout = err.stdout || "";
  }
  assert.equal(exitCode, 1);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.mode, "enforce");
  assert.equal(parsed.blocked, true);
  assert.equal(parsed.stalls.length, 1);
});
