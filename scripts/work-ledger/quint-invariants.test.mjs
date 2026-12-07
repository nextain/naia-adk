import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { changeLedger, ledgerPath, main as ledgerMain, readLedger } from "./ledger.mjs";
import { startWorkerRun } from "./worker-run.mjs";
import * as drive from "./drive.mjs";

const NOW = Date.parse("2030-06-01T12:00:00Z");
const FUTURE = "2030-06-02T12:00:00Z";
const PAST = "2030-06-01T10:00:00Z";

async function makeWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), "quint-inv-"));
  await mkdir(path.join(root, "config"), { recursive: true });
  await mkdir(path.join(root, ".agents/work/ledger"), { recursive: true });
  await mkdir(path.join(root, ".agents/work/wake/worker-role"), { recursive: true });
  const config = {
    version: 1,
    drive: {
      enabled: true,
      min_free_gb: 0,
      worker: {
        command: [process.execPath, "-e", "process.exit(0)"],
        models: ["test-model"],
      },
    },
    roles: [
      {
        role: "worker-role",
        wake_dir: ".agents/work/wake/worker-role",
        report: { every_min: 60, channel: "100" },
      },
    ],
  };
  await writeFile(path.join(root, "config/work-ledger.json"), JSON.stringify(config, null, 2));
  return { root, config };
}

test("Quint #3 NoDuplicateActiveWorker: startWorkerRun blocks second running worker on same parent card", async () => {
  const { root } = await makeWorkspace();
  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "parent-card-1",
      "--title", "Parent task",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-1",
    ],
    { now: NOW },
  );

  // Seed an already running worker on parent-card-1.
  await changeLedger(root, "worker-role", (l) => {
    l.items.push({
      id: "w-active-1",
      kind: "worker",
      title: "first worker",
      name: "first worker",
      role: "worker-role",
      parent: "parent-card-1",
      unit: null,
      tool: "node",
      status: "running",
      started: new Date(NOW).toISOString(),
      ended: null,
      result: path.join(root, "r1.md"),
      exit: null,
      pid: process.pid,
      start_token: "tok-1",
      log: path.join(root, "w1.log"),
      cwd: root,
      reason: null,
      launch_pending: false,
      from: { channel: "100", msg_id: "-", quote: "" },
      due: FUTURE,
      created_at: new Date(NOW).toISOString(),
      worker: null,
      checked_at: null,
      note: "",
    });
  });

  await assert.rejects(
    startWorkerRun(
      {
        root,
        role: "worker-role",
        id: "w-active-2",
        name: "second worker",
        parent: "parent-card-1",
        result: path.join(root, "r2.md"),
        foreground: true,
      },
      [process.execPath, "-e", "process.exit(0)"],
      { clock: () => NOW + 1000 },
    ),
    (err) => err?.code === "ERR_DUPLICATE_ACTIVE_WORKER" && /ERR_DUPLICATE_ACTIVE_WORKER/.test(err.message),
  );
});

test("Quint #3 NoDuplicateActiveWorker: drive.start blocks when parent card already has a running worker", async () => {
  const { root, config } = await makeWorkspace();
  const promptFile = path.join(root, "prompt.md");
  const resultFile = path.join(root, "drive-result.md");
  await writeFile(promptFile, "do work\n");

  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "driven-card-1",
      "--title", "Driven task",
      "--due", PAST,
      "--channel", "100",
      "--msg-id", "self-2",
      "--prompt", promptFile,
      "--result-file", resultFile,
      "--model", "test-model",
    ],
    { now: NOW },
  );

  await changeLedger(root, "worker-role", (l) => {
    l.items.push({
      id: "w-running-existing",
      kind: "worker",
      title: "existing worker",
      name: "existing worker",
      role: "worker-role",
      parent: "driven-card-1",
      unit: null,
      tool: "node",
      status: "running",
      started: new Date(NOW).toISOString(),
      ended: null,
      result: path.join(root, "other-result.md"),
      exit: null,
      pid: process.pid,
      start_token: "tok-2",
      log: path.join(root, "w-existing.log"),
      cwd: root,
      reason: null,
      launch_pending: false,
      from: { channel: "100", msg_id: "-", quote: "" },
      due: FUTURE,
      created_at: new Date(NOW).toISOString(),
      worker: null,
      checked_at: null,
      note: "",
    });
  });

  const ledger = await readLedger(root, "worker-role");
  const card = ledger.items.find((i) => i.id === "driven-card-1");
  await assert.rejects(
    drive.start({ root, config, role: "worker-role", item: card, ledger, now: NOW, freeGb: async () => 100 }),
    (err) => err?.code === "ERR_DUPLICATE_ACTIVE_WORKER" && /ERR_DUPLICATE_ACTIVE_WORKER/.test(err.message),
  );

  // drive.tick must also not launch a duplicate worker.
  const tickOut = await drive.tick({ root, config, now: NOW, freeGb: async () => 100 });
  assert.deepEqual(tickOut.launched, []);
});

test("Quint #4 TerminalCardMonotonic: drive.tick transitions unverified closed card to escalated_human instead of silently reopening to open", async () => {
  const { root, config } = await makeWorkspace();
  const promptFile = path.join(root, "prompt-term.md");
  const resultFile = path.join(root, "result-term.md");
  await writeFile(promptFile, "do work\n");

  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "term-card-1",
      "--title", "Terminal card",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-3",
      "--prompt", promptFile,
      "--result-file", resultFile,
      "--model", "test-model",
    ],
    { now: NOW },
  );

  await changeLedger(root, "worker-role", (l) => {
    l.items[0].status = "done";
  });

  const out = await drive.tick({ root, config, now: NOW, freeGb: async () => 100 });
  const after = (await readLedger(root, "worker-role")).items.find((i) => i.id === "term-card-1");
  assert.equal(after.status, "escalated_human");
  assert.notEqual(after.status, "open");
  assert.deepEqual(out.launched, []);
});

test("Quint #4 TerminalCardMonotonic: ledger.mjs rejects non-human done->dropped and dropped->done reversals", async () => {
  const { root } = await makeWorkspace();
  const resFile = path.join(root, "done-res.md");
  await writeFile(resFile, "completed\n");

  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "nonhuman-1",
      "--title", "Self card 1",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-4",
    ],
    { now: NOW },
  );
  await ledgerMain(
    ["done", "nonhuman-1", "--root", root, "--role", "worker-role", "--result", resFile],
    { now: NOW },
  );
  await assert.rejects(
    ledgerMain(
      ["drop", "nonhuman-1", "--root", root, "--role", "worker-role", "--reason", "try reverse"],
      { now: NOW },
    ),
    (err) => err?.code === "ERR_TERMINAL_CARD_MONOTONIC" && /ERR_TERMINAL_CARD_MONOTONIC/.test(err.message),
  );

  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "nonhuman-2",
      "--title", "Self card 2",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-5",
    ],
    { now: NOW },
  );
  await ledgerMain(
    ["drop", "nonhuman-2", "--root", root, "--role", "worker-role", "--reason", "cancelled"],
    { now: NOW },
  );
  await assert.rejects(
    ledgerMain(
      ["done", "nonhuman-2", "--root", root, "--role", "worker-role", "--result", resFile],
      { now: NOW },
    ),
    (err) => err?.code === "ERR_TERMINAL_CARD_MONOTONIC" && /ERR_TERMINAL_CARD_MONOTONIC/.test(err.message),
  );
});

test("ledger.mjs done blocks closing parent card when unfinished (open/running) child cards remain unless --force is passed", async () => {
  const { root } = await makeWorkspace();
  const resFile = path.join(root, "parent-res.md");
  await writeFile(resFile, "parent done\n");

  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "parent-2",
      "--title", "Parent with child",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-6",
    ],
    { now: NOW },
  );
  await ledgerMain(
    [
      "add",
      "--root", root,
      "--role", "worker-role",
      "--id", "child-open-1",
      "--parent", "parent-2",
      "--title", "Open child task",
      "--due", FUTURE,
      "--channel", "100",
      "--msg-id", "self-7",
    ],
    { now: NOW },
  );

  await assert.rejects(
    ledgerMain(
      ["done", "parent-2", "--root", root, "--role", "worker-role", "--result", resFile],
      { now: NOW },
    ),
    (err) => err?.code === "ERR_UNFINISHED_CHILDREN" && /child-open-1/.test(err.message),
  );

  // Parent remains open.
  const stillOpen = (await readLedger(root, "worker-role")).items.find((i) => i.id === "parent-2");
  assert.equal(stillOpen.status, "open");

  // With --force, closing is permitted.
  await ledgerMain(
    ["done", "parent-2", "--root", root, "--role", "worker-role", "--result", resFile, "--force"],
    { now: NOW },
  );
  const closed = (await readLedger(root, "worker-role")).items.find((i) => i.id === "parent-2");
  assert.equal(closed.status, "done");
});
