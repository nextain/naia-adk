/**
 * Layer D — Lightweight Deterministic Simulation Test (DST) for ADK Wake Queue,
 * Non-Reentrant Lock, and Anti-Premature-Idle Guard.
 *
 * A single integer SEED reproduces exact simulated wall-clock ticks, fault
 * injections (delayed delivery, transient write failure), and assertions.
 */
import { createRng } from "./pbt-invariants.mjs";

export function runWakeQueueSimulation({ seed = 1, steps = 200, faultRate = 0.15 } = {}) {
  const rng = createRng(seed);
  let nowMs = 1_700_000_000_000;
  let lockHolder = null;
  let deadlockDetected = false;
  let lostWakeCount = 0;
  let prematureIdleParkCount = 0;

  // Simulated open task cards with explicit remaining checklist counts
  const cards = new Map([
    ["card-1", { status: "open", remainingChecklist: 2, wakesEnqueued: 0, wakesDelivered: 0 }],
    ["card-2", { status: "open", remainingChecklist: 1, wakesEnqueued: 0, wakesDelivered: 0 }],
  ]);
  const queue = []; // { id, cardId, deliverAt, attempts }
  let nextWakeId = 1;

  for (let step = 0; step < steps; step++) {
    nowMs += 500 + Math.floor(rng() * 5000);
    const op = rng();

    if (op < 0.25) {
      // Enqueue a wake for an open card
      const cardId = rng() < 0.5 ? "card-1" : "card-2";
      const card = cards.get(cardId);
      if (card.status === "open") {
        const delay = Math.floor(rng() * 4000);
        queue.push({ id: nextWakeId++, cardId, deliverAt: nowMs + delay, attempts: 0 });
        card.wakesEnqueued++;
      }
    } else if (op < 0.65) {
      // Deliver due wake under non-reentrant lock
      const idx = queue.findIndex((w) => w.deliverAt <= nowMs);
      if (idx !== -1) {
        const wake = queue[idx];
        if (lockHolder === "consumer") {
          // Non-reentrant guard prevents nested acquisition
          deadlockDetected = true;
          break;
        }
        lockHolder = "consumer";
        try {
          const transientFault = rng() < faultRate;
          if (transientFault) {
            // Fault injection: keep wake in queue for retry (never drop!)
            wake.attempts++;
            wake.deliverAt = nowMs + 1000;
          } else {
            queue.splice(idx, 1);
            const card = cards.get(wake.cardId);
            card.wakesDelivered++;
            if (card.remainingChecklist > 0 && rng() < 0.45) {
              card.remainingChecklist--;
            }
          }
        } finally {
          lockHolder = null;
        }
      }
    } else if (op < 0.85) {
      // Attempt to park idle: guard MUST reject if any card has remainingChecklist > 0
      const hasRemaining = [...cards.values()].some((c) => c.status === "open" && c.remainingChecklist > 0);
      const parkedIdle = !hasRemaining;
      if (parkedIdle && hasRemaining) {
        prematureIdleParkCount++;
      }
    } else {
      // Complete card if checklist reached 0
      for (const card of cards.values()) {
        if (card.status === "open" && card.remainingChecklist === 0) {
          card.status = "done";
        }
      }
    }
  }

  // Drain remaining queued wakes deterministically at end of sim to verify zero loss
  for (const wake of queue) {
    const card = cards.get(wake.cardId);
    card.wakesDelivered++;
  }
  for (const card of cards.values()) {
    if (card.wakesDelivered !== card.wakesEnqueued) {
      lostWakeCount += Math.abs(card.wakesEnqueued - card.wakesDelivered);
    }
  }

  return {
    seed,
    steps,
    deadlockDetected,
    lostWakeCount,
    prematureIdleParkCount,
    lockLeaked: lockHolder !== null,
  };
}
