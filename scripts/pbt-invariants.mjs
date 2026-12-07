/**
 * Layer A — Deterministic Property-Based Testing (PBT) Standard & Core-Module Invariants.
 *
 * Combines seeded Mulberry32 PRNG utilities with direct invocations of real
 * naia-adk core modules (R3-H2):
 *   - scripts/work-ledger/ledger.mjs (TerminalCardMonotonic)
 *   - scripts/work-ledger/worker-run.mjs (NoDuplicateActiveWorker)
 *   - scripts/lib/stalled-cards-ledger.mjs (escalated_human parsing & sibling open preservation)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  main as ledgerMain,
  readLedger,
  ledgerPath,
  isWorkerItem,
} from "./work-ledger/ledger.mjs";
import { startWorkerRun } from "./work-ledger/worker-run.mjs";
import {
  validateRoleJsonLedger,
  collectRoleCards,
} from "./lib/stalled-cards-ledger.mjs";

export function createRng(seed = 0x20261201) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SENSITIVE_PATTERNS = [
  /(^|\/)\.env(\.|\/|$)/i,
  /(^|\/)AGENTS\.md(\/|$)/i,
  /(^|\/)naia-settings(\/|$)/i,
  /(^|\/)\.git(\/|$)/i,
];

export function sanitizeWorkspacePath(rawPath, allowedPrefixes = ["work/", "projects/"]) {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) {
    return { allowed: false, reason: "invalid_input" };
  }
  const normalized = rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+workspace\//i, "")
    .replace(/^\/+/, "");
  const parts = [];
  for (const seg of normalized.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      return { allowed: false, reason: "path_traversal" };
    }
    parts.push(seg);
  }
  const clean = parts.join("/");
  if (!clean) return { allowed: false, reason: "empty_path" };
  if (SENSITIVE_PATTERNS.some((re) => re.test(clean))) {
    return { allowed: false, reason: "sensitive_target" };
  }
  if (!allowedPrefixes.some((p) => clean.startsWith(p))) {
    return { allowed: false, reason: "outside_allowed_prefix" };
  }
  return { allowed: true, path: clean };
}

export class CreditLedger {
  constructor(initialBalance = 0) {
    this.balance = Math.max(0, Math.round(initialBalance * 100) / 100);
    this.seenKeys = new Set();
  }
  debit(amount, idempotencyKey) {
    const amt = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(amt) || amt < 0) return { ok: false, reason: "invalid_amount" };
    if (idempotencyKey && this.seenKeys.has(idempotencyKey)) {
      return { ok: true, deduplicated: true, balance: this.balance };
    }
    if (amt > this.balance) return { ok: false, reason: "insufficient_balance", balance: this.balance };
    this.balance = Math.round((this.balance - amt) * 100) / 100;
    if (idempotencyKey) this.seenKeys.add(idempotencyKey);
    return { ok: true, deduplicated: false, balance: this.balance };
  }
  credit(amount) {
    const amt = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(amt) || amt < 0) return { ok: false, reason: "invalid_amount" };
    this.balance = Math.round((this.balance + amt) * 100) / 100;
    return { ok: true, balance: this.balance };
  }
}

const TERMINAL_CARD_STATES = new Set(["done", "dropped", "closed"]);

export function transitionCardStatus(currentStatus, nextStatus) {
  if (TERMINAL_CARD_STATES.has(currentStatus)) {
    return currentStatus; // Terminal states are strictly monotonic and never revert.
  }
  return nextStatus;
}

export function filterItems(items, query) {
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...items];
  return items.filter((item) => {
    const hay = `${item.title || ""} ${item.tags || ""}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

/**
 * Seeded Property-Based Test directly exercising real naia-adk core modules:
 *   1. NoDuplicateActiveWorker via scripts/work-ledger/worker-run.mjs (startWorkerRun)
 *   2. TerminalCardMonotonic via scripts/work-ledger/ledger.mjs (main)
 *   3. escalated_human parsing & sibling open preservation via scripts/lib/stalled-cards-ledger.mjs
 */
export async function runCoreLedgerInvariants({ seed = 0x20261207, trials = 10 } = {}) {
  const rng = createRng(seed);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-pbt-core-"));
  const role = "pbt-worker";
  const cfgPath = path.join(tmpRoot, "work-ledger.json");
  const wakeDir = path.join(tmpRoot, "wake");
  fs.mkdirSync(wakeDir, { recursive: true });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      roles: [{ role, wake_dir: wakeDir, channels: [], human_ids: [] }],
    }),
    "utf8",
  );

  let duplicateWorkerRejected = 0;
  let maxConcurrentActiveWorkers = 0;
  let terminalTransitionsBlocked = 0;
  let terminalReversions = 0;
  let escalatedHumanParsed = 0;
  let escalatedHumanErrors = 0;
  const failures = [];

  const stubRunner = (cmd, args) => {
    if (cmd === "systemd-run") return { status: 0, stdout: "", stderr: "" };
    if (cmd === "systemctl") {
      if (args.includes("show")) {
        return {
          status: 0,
          stdout: "ActiveState=active\nSubState=running\nMainPID=42424\nResult=success\nExecMainStatus=0\n",
          stderr: "",
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  try {
    const baseMs = Date.parse("2026-12-07T00:00:00Z");

    for (let i = 0; i < trials; i++) {
      const nowMs = baseMs + i * 60_000;
      const dueIso = new Date(nowMs + 3_600_000).toISOString();

      // --- Invariant 1: NoDuplicateActiveWorker (real worker-run.mjs) ---
      const parentId = `pbt-dup-${seed}-${i}`;
      await ledgerMain(
        [
          "add",
          "--root", tmpRoot,
          "--config", cfgPath,
          "--role", role,
          "--id", parentId,
          "--title", `PBT duplicate worker card ${i}`,
          "--due", dueIso,
          "--channel", "pbt-sim",
          "--msg-id", `self-dup-${seed}-${i}`,
        ],
        { now: nowMs, runner: stubRunner },
      );

      const w1 = `w1-${seed}-${i}`;
      const w2 = `w2-${seed}-${i}`;
      const res1 = path.join(tmpRoot, "results", `${w1}.md`);
      const res2 = path.join(tmpRoot, "results", `${w2}.md`);
      fs.mkdirSync(path.dirname(res1), { recursive: true });
      await startWorkerRun(
        {
          root: tmpRoot,
          config: cfgPath,
          role,
          name: `pbt-w1-${i}`,
          id: w1,
          parent: parentId,
          result: res1,
        },
        ["echo", `worker-${i}`],
        { now: nowMs + 1000, runner: stubRunner },
      );

      let dupErr = null;
      try {
        await startWorkerRun(
          {
            root: tmpRoot,
            config: cfgPath,
            role,
            name: `pbt-w2-${i}`,
            id: w2,
            parent: parentId,
            result: res2,
          },
          ["echo", `dup-worker-${i}`],
          { now: nowMs + 2000, runner: stubRunner },
        );
      } catch (err) {
        dupErr = err;
      }

      if (dupErr && dupErr.code === "ERR_DUPLICATE_ACTIVE_WORKER") {
        duplicateWorkerRejected += 1;
      } else {
        failures.push(`trial=${i}: duplicate active worker was not rejected with ERR_DUPLICATE_ACTIVE_WORKER (err=${dupErr?.message ?? "none"})`);
      }

      const afterDup = await readLedger(tmpRoot, role);
      const activeForParent = afterDup.items.filter(
        (item) => isWorkerItem(item) && item.parent === parentId && item.status === "running",
      ).length;
      if (activeForParent > maxConcurrentActiveWorkers) {
        maxConcurrentActiveWorkers = activeForParent;
      }
      if (activeForParent > 1) {
        failures.push(`trial=${i}: parent ${parentId} has ${activeForParent} concurrent running workers`);
      }

      // --- Invariant 2: TerminalCardMonotonic (real ledger.mjs) ---
      const termId = `pbt-term-${seed}-${i}`;
      await ledgerMain(
        [
          "add",
          "--root", tmpRoot,
          "--config", cfgPath,
          "--role", role,
          "--id", termId,
          "--title", `PBT terminal monotonic card ${i}`,
          "--due", dueIso,
          "--channel", "pbt-sim",
          "--msg-id", `self-term-${seed}-${i}`,
        ],
        { now: nowMs, runner: stubRunner },
      );

      const closeAsDone = rng() < 0.5;
      const terminalStatus = closeAsDone ? "done" : "dropped";
      const doneResultFile = path.join(tmpRoot, "results", `done-${seed}-${i}.md`);
      fs.writeFileSync(doneResultFile, `result for ${termId}\n`, "utf8");
      if (closeAsDone) {
        await ledgerMain(
          ["done", "--root", tmpRoot, "--config", cfgPath, "--role", role, "--id", termId, "--result", doneResultFile],
          { now: nowMs + 3000, runner: stubRunner },
        );
      } else {
        await ledgerMain(
          ["drop", "--root", tmpRoot, "--config", cfgPath, "--role", role, "--id", termId, "--reason", `cancel-${i}`],
          { now: nowMs + 3000, runner: stubRunner },
        );
      }

      // Attempt opposite terminal transition + due update on closed card
      const oppositeCmd = closeAsDone ? "drop" : "done";
      const oppositeArgs = closeAsDone
        ? ["drop", "--root", tmpRoot, "--config", cfgPath, "--role", role, "--id", termId, "--reason", "flip"]
        : ["done", "--root", tmpRoot, "--config", cfgPath, "--role", role, "--id", termId, "--result", doneResultFile];
      let flipErr = null;
      try {
        await ledgerMain(oppositeArgs, { now: nowMs + 4000, runner: stubRunner });
      } catch (err) {
        flipErr = err;
      }
      if (flipErr && flipErr.code === "ERR_TERMINAL_CARD_MONOTONIC") {
        terminalTransitionsBlocked += 1;
      } else {
        failures.push(`trial=${i}: ${terminalStatus}->${oppositeCmd} was not blocked with ERR_TERMINAL_CARD_MONOTONIC`);
      }

      let dueErr = null;
      try {
        await ledgerMain(
          [
            "due",
            "--root", tmpRoot,
            "--config", cfgPath,
            "--role", role,
            "--id", termId,
            "--reason", "reopen-attempt",
            "--due", new Date(nowMs + 7_200_000).toISOString(),
          ],
          { now: nowMs + 5000, runner: stubRunner },
        );
      } catch (err) {
        dueErr = err;
      }
      if (!dueErr) {
        failures.push(`trial=${i}: due on terminal card ${termId} unexpectedly succeeded`);
      }

      const afterTerm = await readLedger(tmpRoot, role);
      const termCard = afterTerm.items.find((item) => item.id === termId);
      if (!termCard || termCard.status !== terminalStatus) {
        terminalReversions += 1;
        failures.push(`trial=${i}: terminal card ${termId} reverted from ${terminalStatus} to ${termCard?.status}`);
      }

      // --- Invariant 3: escalated_human parsing & sibling open preservation (real stalled-cards-ledger.mjs) ---
      const parseRole = `pbt-parse-${i}`;
      const parseLedgerFile = ledgerPath(tmpRoot, parseRole);
      fs.mkdirSync(path.dirname(parseLedgerFile), { recursive: true });
      const statusPool = ["open", "waiting_human", "escalated_human", "done", "dropped"];
      const itemCount = 3 + Math.floor(rng() * 5);
      const items = [
        {
          id: `esc-${i}`,
          title: `Escalated card ${i}`,
          status: "escalated_human",
          created_at: new Date(nowMs - 600_000).toISOString(),
          checked_at: new Date(nowMs - 300_000).toISOString(),
        },
        {
          id: `open-sib-${i}`,
          title: `Open sibling card ${i}`,
          status: "open",
          created_at: new Date(nowMs - 600_000).toISOString(),
          checked_at: new Date(nowMs - 300_000).toISOString(),
        },
      ];
      for (let j = 0; j < itemCount; j++) {
        items.push({
          id: `rand-${i}-${j}`,
          title: `Random card ${i}-${j}`,
          status: statusPool[Math.floor(rng() * statusPool.length)],
          created_at: new Date(nowMs - 500_000).toISOString(),
          checked_at: new Date(nowMs - 200_000).toISOString(),
        });
      }
      const expectedOpenCount = items.filter((it) => it.status === "open").length;
      const doc = { version: 1, role: parseRole, items };
      fs.writeFileSync(parseLedgerFile, JSON.stringify(doc), "utf8");

      try {
        validateRoleJsonLedger(doc, parseRole);
        const collected = await collectRoleCards({
          config: { workLedgerDir: path.dirname(parseLedgerFile) },
          role: { id: parseRole, ledgerFile: parseLedgerFile, wakeDir },
          meta: { root: tmpRoot, config: { roles: [] } },
          now: nowMs,
        });
        const collectedOpen = collected.cards.filter((c) => c.status === "open").length;
        if (!collected.ledgerKnown || collected.errors.length > 0 || collectedOpen !== expectedOpenCount) {
          escalatedHumanErrors += 1;
          failures.push(
            `trial=${i}: collectRoleCards mismatch ledgerKnown=${collected.ledgerKnown} errors=${JSON.stringify(collected.errors)} open=${collectedOpen}/${expectedOpenCount}`,
          );
        } else {
          escalatedHumanParsed += 1;
        }
      } catch (err) {
        escalatedHumanErrors += 1;
        failures.push(`trial=${i}: escalated_human validation threw: ${err.message}`);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  return {
    ok: failures.length === 0,
    seed,
    trials,
    duplicateWorkerRejected,
    maxConcurrentActiveWorkers,
    terminalTransitionsBlocked,
    terminalReversions,
    escalatedHumanParsed,
    escalatedHumanErrors,
    failures,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const seed = Number(process.env.SEED || 0x20261207);
  const trials = Number(process.env.PBT_CORE_TRIALS || 12);
  const report = await runCoreLedgerInvariants({ seed, trials });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}
