import test from "node:test";
import assert from "node:assert/strict";
import {
  createRng,
  sanitizeWorkspacePath,
  CreditLedger,
  transitionCardStatus,
  filterItems,
  runCoreLedgerInvariants,
} from "./pbt-invariants.mjs";

const SEED = Number(process.env.SEED || 0x20261201);
const TRIALS = Number(process.env.PBT_TRIALS || 500);

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

test("PBT-1 NoPathTraversal: traversal & sensitive files are always blocked and safe paths allowed", () => {
  const rng = createRng(SEED);
  // Non-vacuous positive checks: legitimate workspace files must be allowed
  const ok1 = sanitizeWorkspacePath("/workspace/work/vibe/report.md");
  assert.equal(ok1.allowed, true);
  assert.equal(ok1.path, "work/vibe/report.md");
  const ok2 = sanitizeWorkspacePath("projects/./docs/note.md");
  assert.equal(ok2.allowed, true);
  assert.equal(ok2.path, "projects/docs/note.md");
  assert.equal(sanitizeWorkspacePath("work/../.env").allowed, false);
  assert.equal(sanitizeWorkspacePath(null).allowed, false);

  const prefixes = ["", "/", "/workspace/", "work/", "projects/", "work/vibe/", "projects/docs/"];
  const segments = ["..", "../..", ".env", ".env.local", "AGENTS.md", "naia-settings/config.json", ".git/HEAD", "report.md", "대시보드.html", "a\\..\\b"];
  for (let i = 0; i < TRIALS; i++) {
    const candidate = `${pick(rng, prefixes)}${pick(rng, segments)}/${pick(rng, segments)}`;
    const res = sanitizeWorkspacePath(candidate);
    if (res.allowed) {
      assert.ok(!res.path.includes(".."), `seed=${SEED} allowed traversal: ${candidate}`);
      assert.ok(!/(^|\/)(\.env|AGENTS\.md|naia-settings|\.git)/i.test(res.path), `seed=${SEED} allowed sensitive: ${candidate}`);
      assert.ok(res.path.startsWith("work/") || res.path.startsWith("projects/"));
    }
  }
});

test("PBT-2 Roundtrip: structured ledger envelope survives JSON serialize/parse lossless", () => {
  const rng = createRng(SEED + 1);
  const statuses = ["open", "in_progress", "waiting_human", "done", "dropped"];
  for (let i = 0; i < TRIALS; i++) {
    const envelope = {
      version: 1,
      role: `role_${i % 7}`,
      items: Array.from({ length: Math.floor(rng() * 6) }, (_, j) => ({
        id: `card-${i}-${j}`,
        title: `Task ${Math.floor(rng() * 10000)} 한글`,
        status: pick(rng, statuses),
        remaining: Math.floor(rng() * 4),
      })),
    };
    const parsed = JSON.parse(JSON.stringify(envelope));
    assert.deepEqual(parsed, envelope, `seed=${SEED + 1} roundtrip mismatch`);
  }
});

test("PBT-3 Idempotence: repeated idempotency-key debits & terminal transitions never double-apply", () => {
  const rng = createRng(SEED + 2);
  for (let i = 0; i < TRIALS; i++) {
    const initial = Math.floor(rng() * 1000) + 100;
    const ledger = new CreditLedger(initial);
    const amt = Math.floor(rng() * 50) + 1;
    const key = `idem-${i}`;
    assert.equal(ledger.debit(-5, `neg-${i}`).ok, false);
    assert.equal(ledger.credit(-5).ok, false);
    const first = ledger.debit(amt, key);
    assert.equal(first.ok, true);
    assert.equal(first.deduplicated, false);
    const afterFirst = ledger.balance;
    assert.equal(afterFirst, initial - amt);
    for (let retry = 0; retry < 4; retry++) {
      const again = ledger.debit(amt, key);
      assert.equal(again.deduplicated, true);
      assert.equal(ledger.balance, afterFirst);
    }
    assert.equal(transitionCardStatus("done", "open"), "done");
    assert.equal(transitionCardStatus("dropped", "in_progress"), "dropped");
  }
});

test("PBT-4 MonotonicNonNegative: balance never drops below 0 and terminal states never revert", () => {
  const rng = createRng(SEED + 3);
  const ledger = new CreditLedger(50);
  let status = "open";
  const allStatuses = ["open", "in_progress", "waiting_human", "done", "dropped"];
  let everTerminal = false;
  for (let i = 0; i < TRIALS; i++) {
    if (rng() < 0.7) {
      ledger.debit(rng() * 80, `k-${i}`);
    } else {
      ledger.credit(rng() * 40);
    }
    assert.ok(ledger.balance >= 0, `seed=${SEED + 3} negative balance: ${ledger.balance}`);
    status = transitionCardStatus(status, pick(rng, allStatuses));
    if (status === "done" || status === "dropped") everTerminal = true;
    if (everTerminal) {
      assert.ok(status === "done" || status === "dropped", `seed=${SEED + 3} terminal reverted to ${status}`);
    }
  }
});

test("PBT-5 Metamorphic: token-order, case, and whitespace perturbations return identical filtered sets", () => {
  const rng = createRng(SEED + 4);
  const vocab = ["alpha", "beta", "gamma", "delta", "webgpu", "studio", "quint", "opfs"];
  const items = Array.from({ length: 40 }, (_, i) => ({
    id: i,
    title: `${pick(rng, vocab)} ${pick(rng, vocab)}`,
    tags: `${pick(rng, vocab)} ${pick(rng, vocab)}`,
  }));
  // Non-vacuous filter checks: empty query returns all; non-existent token returns 0
  assert.equal(filterItems(items, "").length, items.length);
  assert.equal(filterItems(items, "nonexistent_token_xyz").length, 0);
  for (let i = 0; i < TRIALS; i++) {
    const t1 = pick(rng, vocab);
    const t2 = pick(rng, vocab);
    const r1 = filterItems(items, `${t1} ${t2}`).map((x) => x.id);
    const r2 = filterItems(items, `  ${t2.toUpperCase()}   ${t1.toUpperCase()}  `).map((x) => x.id);
    assert.deepEqual(r1, r2, `seed=${SEED + 4} metamorphic mismatch for ${t1}/${t2}`);
  }
});

test("PBT-6 Core Modules (R3-H2): real ledger.mjs, worker-run.mjs, and stalled-cards-ledger.mjs enforce invariants", async () => {
  const report = await runCoreLedgerInvariants({ seed: SEED, trials: 12 });
  assert.equal(report.ok, true, `core PBT failed: ${JSON.stringify(report)}`);
  assert.ok(report.duplicateWorkerRejected >= 1, "expected real duplicate active worker rejection");
  assert.equal(report.maxConcurrentActiveWorkers, 1, "active running workers per parent card must never exceed 1");
  assert.ok(report.terminalTransitionsBlocked >= 1, "expected real terminal card monotonic rejection");
  assert.equal(report.terminalReversions, 0, "terminal card must never revert or flip");
  assert.ok(report.escalatedHumanParsed >= 1, "expected real escalated_human parsing coverage");
  assert.equal(report.escalatedHumanErrors, 0, "escalated_human cards must not fail validation or drop sibling open cards");
});
