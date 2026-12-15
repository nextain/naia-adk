**English** | [한국어](ARCHITECTURE.ko.md)

# Naia ADK Architecture

This document defines the canonical architecture of `naia-adk`: how **Specification-Driven Development (SDD)** along the time axis intersects with **Domain-Driven Design (DDD)** bounded contexts along the structural axis, how blind adversarial reviews and `Spec-back` loops converge safely, how `/work` ledger and cross-channel visibility work, and how the public OSS core stays strictly isolated from instance-local state.

See [PRINCIPLES.md](PRINCIPLES.md) for the engineering governance principles that motivate these mechanisms.

---

## 1. SDD (Time) × DDD (Structure) Orthogonal Context Map

`naia-adk` separates **when** an artifact advances (SDD lifecycle stages) from **who** owns its state and invariants (DDD bounded contexts).

```mermaid
flowchart LR
  subgraph SDD["SDD Lifecycle (Time Axis)"]
    direction LR
    O["ORIGIN.md<br/>origin_sha256"] --> D["stage: design<br/>format: v2 brief + design_sha256"]
    D --> I["stage: impl / fix<br/>blind review + receipts"]
    I --> P["stage: deploy<br/>dev/prod gate + live approval"]
    I -. "failures/ + Spec-back" .-> D
  end

  subgraph DDD["DDD Bounded Contexts (Structural Axis)"]
    direction TB
    CORE["packages/core<br/>Domain types & schemas"]
    SRV["packages/server<br/>Fastify API & WS portal"]
    DASH["packages/dashboard<br/>Next.js UI & WorkerPanel"]
    MSG["packages/ax-messenger<br/>Cross-channel adapter"]
    PIPE["scripts/pipeline<br/>SDD engine & receipts"]
    CTX["scripts/context<br/>Minimal-token atom routing"]
    INV["scripts/invariants<br/>Static & OSS boundary gates"]
    TEL["scripts/telemetry<br/>Usage, quota & health"]
    HOOK["`.agents/hooks`<br/>PreToolUse & policy guards"]
  end

  O --> PIPE
  D --> PIPE
  I --> HOOK
  I --> INV
  P --> PIPE
  PIPE --> SRV
  MSG --> SRV
  CORE --> SRV
  SRV --> DASH
  CTX --> HOOK
  TEL --> DASH
```

### Bounded Context Artifact Ownership Matrix

| Bounded Context | Owned State & Artifacts | Primary Interfaces | SDD Lifecycle Stages |
|---|---|---|---|
| `packages/core` | Canonical workspace types, disclosure levels, manifest/contract schemas | Shared TypeScript/ESM exports consumed by server, dashboard, and scripts | `ORIGIN`, `design`, `impl`/`fix` |
| `packages/server` | Portal API state, skill catalog projection, read-only workspace/ledger views | Fastify HTTP (`/api/workspace`, `/api/skills`, `/api/portal`, `/api/portal/messenger/timeline`), WebSocket (`/api/ws`) | `design`, `impl`/`fix`, `deploy` |
| `packages/dashboard` | Operator UI state, `/docs` & `/work` views, 3-layer `WorkerPanel` composition | Next.js App Router UI, `/api/portal` proxy, local UI preference keys | `ORIGIN`, `design`, `impl`/`fix`, `deploy` |
| `packages/ax-messenger` | Cross-channel message normalization, channel ACL projection, thread sync | Messenger ingest/dispatch adapters, portal timeline feed | `ORIGIN`, `impl`/`fix`, `deploy` |
| `scripts/pipeline` | `ORIGIN.md` snapshots, `format: v2` briefs, review dirs (`rv-*`), canonical receipts (`rcpt-<24 hex>.json`), `failures/` | `pipeline-core.mjs`, `fetch-origin-context.mjs`, `new-task.sh`, `review-spawn.sh`, `fix-round.sh`, `deploy-stage.sh` | `ORIGIN` → `design` → `impl`/`fix` → `deploy` |
| `scripts/context` | Context atom routing metadata, token-budget views (`scripts/ctx-load.mjs`, `.agents/context/.ctx-index.json`) | Deterministic CLI (`list`, `get`, `match`) and hook-injected atom selection | `ORIGIN`, `design`, `impl`/`fix` |
| `scripts/invariants` | OSS boundary rules, readiness gates, schema/contract validators (`check-oss-boundary.mjs`, `oss-readiness.mjs`) | Fail-closed CLI verifiers run pre-review, pre-merge, and in CI | `design`, `impl`/`fix`, `deploy` |
| `scripts/telemetry` | Session health probes, quota/cost signals, disk GC & usage summaries | Read-only collectors (`session-health.mjs`, `codex-cost-watchdog.mjs`, `codex-quota-signal.py`) | `impl`/`fix`, `deploy` |
| `.agents/hooks` | Tool-agnostic PreToolUse adapters, behavior registry, policy classifiers (`mail-command-classifier.cjs`) | PreToolUse / session-contract / outbound-mail deterministic guards (fail-closed) | `design`, `impl`/`fix`, `deploy` |

---

## 2. Blind Adversarial Review Mode & `failures/` / `Spec-back` Loop

Standard code review fails when reviewers anchor on the implementer's narrative instead of the actual artifact and specification. `naia-adk` enforces two structural safeguards:

### Blind Adversarial Review Mode
- **Withheld self-summary:** In blind review mode, the reviewer receives the immutable specification (`ORIGIN.md` + `origin_sha256`), the approved design (`design_sha256`), and the raw workspace diff/test evidence—while **withholding the builder's self-summary (`RESULT.md`)**.
- **Anti-confirmation-bias:** Because the reviewer cannot echo the builder's framing, missing requirements, silent fallbacks, and untested edge cases surface directly from the diff and runtime evidence.
- **Strict adjudication:** Reviewer findings are parsed by `parseVerdict` and adjudicated by `adjudicateDesignVerdict` (`BLOCKER` vs. non-blocking `IMPL_NOTE`), bounded by `MAX_DESIGN_ROUNDS = 3` and Round 2 scope lock (`checkR2Scope`).

### `failures/` & `Spec-back` Escalation Loop
Not every failure is a coding bug; some failures expose contradictory or underspecified requirements discovered during implementation or review.

1. **Failure capture (`failures/`):** When a run fails, times out, or hits an irreconcilable spec ambiguity, the sweeper/pipeline records a structured failure artifact under `failures/` with raw evidence, hash bindings, and reason codes (redacted via `sanitizeData()`).
2. **`Spec-back` transition:** Instead of letting an implementation worker guess or silently invent requirements, a spec-level defect escalates cleanly back to `stage: design` via `Spec-back`.
3. **Re-binding:** Once the design is updated and passes design review, a new `design_sha256` is computed and bound to the downstream `impl`/`fix` brief—invalidating stale approvals automatically.

---

## 3. Unified `/work` Ledger, Cross-Channel Timeline & Shared Visibility

Multi-agent operations break down when state is scattered across chat threads, terminal scrollback, and ad-hoc status files. `naia-adk` consolidates operational visibility around four invariants:

1. **Single-Source-of-Truth Role Ledger with Atomic Locking:**
   - Work cards, leases, handoffs, and verified receipts (`rcpt-<24 hex>.json`) live in a unified `/work` ledger (`scripts/work-ledger/` + `NAIA_WORK_LEDGER_DIR`).
   - All mutations execute under file locks (`withLock`) and atomic write-rename (`atomicWriteJson`, temp filenames `<= 80` bytes) so concurrent workers and watchers never observe torn JSON.
2. **`runtime-status.json` Separation:**
   - Ephemeral process heartbeats, PID/slot liveness, and host probe metrics are stored in `runtime-status.json` separately from durable work-card state.
   - Separating volatile runtime telemetry from durable ledger records prevents heartbeat churn from polluting card history or triggering spurious diff/reconcile conflicts.
3. **Cross-Channel ACL-Safe Timeline (`GET /api/portal/messenger/timeline`):**
   - Events from Discord, AX Messenger, and ledger transitions are projected into one chronological timeline served by `GET /api/portal/messenger/timeline`.
   - Channel and role ACLs plus secret redaction are enforced at the server boundary before any event reaches the dashboard or an agent prompt.
4. **3-Layer `WorkerPanel` Join:**
   - `packages/dashboard/app/messages/WorkerPanel.tsx` joins three independent signals into one operator view:
     1. **Ledger layer:** Assigned cards, active stages, and verified receipts from the `/work` ledger.
     2. **Runtime layer:** Live process/systemd probes and slot utilization from `runtime-status.json`.
     3. **Host & quota layer:** Host resource stats, subscription/tier thresholds, and concurrency caps (`maxSubagents`, `thresholds`).
   - Disagreement between layers (for example, a card marked active in the ledger with no live worker process) is surfaced visually rather than hidden.

---

## 4. Public OSS vs. Instance Boundary

Upstream `naia-adk` is a public Apache-2.0 repository. Private operational topology, organization rosters, host paths, channel IDs, and credentials **must never** enter tracked upstream files.

### Boundary Enforcement
- **Static & content gates:** Every change is verified by `node scripts/check-oss-boundary.mjs` (blocks internal host paths, roster hardcoding, internal org slugs, and real Discord snowflake IDs) and `node scripts/oss-readiness.mjs .` (blocks secrets, personal paths, PII, internal URLs/IPs, and tracked-but-ignored files).
- **Instance injection via environment variables:**

| Environment Variable | Purpose | OSS Default Behavior |
|---|---|---|
| `NAIA_PIPELINE_ALIASES_FILE` | Optional JSON file mapping localized brief headers and verdict tokens | Unset: only canonical English tokens (`format: v2`, `PASS`/`FAIL`, `BLOCKER`/`IMPL_NOTE`) |
| `TIER_PROFILE_FILE` | Path to instance-local model/CLI tier routing profile (`tier-profile.json`) | Unset: no hardcoded vendor/model defaults; fail-closed if missing when required |
| `NAIA_WORK_LEDGER_DIR` | Directory storing live `/work` ledger cards, locks, and verified receipts | Instance-local runtime path outside the upstream git tree |

### Quick Local Verification
Run the zero-dependency sandbox quickstart to validate the harness locally without touching global state or network resources:

```bash
node scripts/quickstart.mjs --demo
```
