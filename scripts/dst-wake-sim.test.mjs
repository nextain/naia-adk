import test from "node:test";
import assert from "node:assert/strict";
import { runWakeQueueSimulation, runCoreWakeSimulation } from "./dst-wake-sim.mjs";

test("Layer D DST: 1,000 seeded simulations complete with 0 deadlocks, 0 lost wakes, 0 lock leaks", () => {
  const runs = Number(process.env.DST_RUNS || 1000);
  for (let seed = 1; seed <= runs; seed++) {
    const r = runWakeQueueSimulation({ seed, steps: 150, faultRate: 0.2 });
    assert.equal(r.deadlockDetected, false, `SEED=${seed} deadlock detected`);
    assert.equal(r.lostWakeCount, 0, `SEED=${seed} lost wakes=${r.lostWakeCount}`);
    assert.equal(r.prematureIdleParkCount, 0, `SEED=${seed} premature idle park`);
    assert.equal(r.lockLeaked, false, `SEED=${seed} lock leaked`);
  }
});

test("Layer D DST: identical SEED produces byte-for-byte deterministic outcomes", () => {
  const a = runWakeQueueSimulation({ seed: 424242, steps: 200, faultRate: 0.25 });
  const b = runWakeQueueSimulation({ seed: 424242, steps: 200, faultRate: 0.25 });
  assert.deepEqual(a, b);
});

test("Layer D Core DST (R3-H2): real role-wake.mjs deliver() enforces determinism, deferred exit 75 non-blocking, and dead-letter quarantine", () => {
  const a = runCoreWakeSimulation({ seed: 20261207, maxRetryAttempts: 3, wakeCount: 6 });
  const b = runCoreWakeSimulation({ seed: 20261207, maxRetryAttempts: 3, wakeCount: 6 });
  assert.deepEqual(a, b, "same seed must produce identical real role-wake outcomes");
  assert.equal(a.holBlocked, false, "deferred exit 75 head item must not block subsequent wakes");
  assert.ok(a.deferredObserved >= 1, "expected at least one deferred exit 75 event");
  assert.ok(a.deliveredAfterDeferred >= 1, "expected subsequent wake delivered in same run as deferred exit 75");
  assert.ok(a.deadlettered >= 1, "expected poison-pill wake quarantined to deadletter at maxRetryAttempts");
  assert.equal(a.deadletterFilesCount, a.deadlettered, "deadletter directory must contain quarantined artifacts");
  assert.equal(a.remainingPoisonFailures, 0, "quarantined poison-pill must be removed from active failures");
});
