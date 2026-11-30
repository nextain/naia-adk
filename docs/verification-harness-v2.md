# ADK Verification Harness v2

A deterministic 4-layer verification harness + anti-premature-idle checklist guard designed to replace LLM self-grading with mechanical counterexamples.

## Layers

1. **Layer A — Property-Based Testing (`scripts/pbt-invariants.mjs`, `scripts/pbt-invariants.test.mjs`)**
   - Seed-reproducible (`SEED=<uint32>`) property checks for 5 canonical invariants:
     - `NoPathTraversal` (workspace normalization + sensitive target blocking)
     - `Roundtrip` (lossless envelope serialization)
     - `Idempotence` (idempotency-key deduplication + terminal card stability)
     - `MonotonicNonNegative` (non-negative balances + monotonic terminal status)
     - `Metamorphic` (token-order/case/whitespace search equivalence)
2. **Layer B — Formal State-Machine Models (`specs/quint/*.qnt`, `scripts/verify-quint.sh`)**
   - `adk_ledger_gate.qnt`: Brief -> Worker -> Review -> Ledger invariants
   - `ui_tab_settle.qnt`: Background fetch must never mutate active tab / cause remount livelock
   - `billing_idempotency.qnt`: Non-negative credit balance, idempotent debit, upload-before-commit
   - `non_reentrant_lock.qnt`: Non-reentrant Web Locks deadlock prevention & TTS turn completion
3. **Layer C — Live-Browser Livelock Gate (`scripts/verify-ui-settle.py`)**
   - Playwright `MutationObserver` settle gate asserting bounded DOM mutations and 0 page errors.
4. **Layer D — Deterministic Simulation Testing (`scripts/dst-wake-sim.mjs`, `scripts/dst-wake-sim.test.mjs`)**
   - Seeded virtual clock + fault-injection simulator running 1,000 randomized wake-queue and non-reentrant lock traces (`0` deadlocks, `0` lost wakes, `0` lock leaks).
5. **Anti-Premature-Idle Checklist Guard (`scripts/lib/idle-stuck-context.mjs`)**
   - Extracts card status, `RESULT.md` first line, and remaining `- [ ]` / `## Remaining` items so stalled-agent alerts never hide unexecuted checklist work behind generic wait messages.

## Running

```bash
npm run test:verification-harness
npm run verify:quint
```
