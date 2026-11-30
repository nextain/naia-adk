import test from "node:test";
import assert from "node:assert/strict";
import { runWakeQueueSimulation } from "./dst-wake-sim.mjs";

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
