**English** | [한국어](PRINCIPLES.ko.md)

# Naia ADK Engineering Governance Principles

This document is the canonical engineering governance specification for `naia-adk`. It defines the invariants that govern how AI agents, deterministic hooks, review loops, and human operators collaborate in a shared repository.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the structural context map and artifact ownership model.

---

## 1. The 6 Foundational Principles

### 1.1 Trust Processes, Not LLMs
LLM outputs are probabilistic; safety and correctness must be deterministic. Never rely on prompt compliance alone for security boundaries, release readiness, or policy enforcement. Every critical rule must be backed by executable code: pre-tool-use hooks, schema validators, cryptographic hash bindings (`origin_sha256`, `design_sha256`), and fail-closed verification gates.

### 1.2 Software Engineering Rigor & Shared Visibility
AI-authored work follows the same engineering bar as human-authored work: explicit specifications (`ORIGIN.md`, `format: v2` briefs), atomic state transitions, reproducible tests, and a single source of truth for execution state. Humans and agents must observe the same live ledger, timeline, and verification receipts rather than fragmented chat transcripts.

### 1.3 Unified OSS-Clean Harness System
One upstream harness governs all supported agent runtimes and forks. Upstream `naia-adk` stays strictly public and portable: zero hardcoded host paths, zero private organization rosters, zero real account/channel IDs, and zero secrets. Instance-local configuration is injected exclusively via environment variables and external config files (`TIER_PROFILE_FILE`, `NAIA_PIPELINE_ALIASES_FILE`, `NAIA_WORK_LEDGER_DIR`).

### 1.4 ACL-Isolated Minimal-Token LLM Knowledge
Context is a security boundary and a finite budget. Load only the minimum context atoms required for the active tool, file path, or task via deterministic routing (`scripts/ctx-load.mjs`). Enforce disclosure levels (`public`, `controlled`, `internal`, `confidential`) and channel/role ACLs before data enters an agent prompt or API response.

### 1.5 Human Accountability & Autonomous Boundary
Agents own bounded, reversible execution; humans own irreversible accountability. Routine local edits, tests, builds, and deterministic verification run autonomously inside repository boundaries. Irreversible external or privileged actions stop at explicit, cryptographically verifiable approval gates.

### 1.6 Session/Model Independence & Cost Control
No workflow may hardcode a single vendor, model ID, or interactive session as a permanent dependency. Model selection is profile-driven (`tier-profile.json`), cross-family review prevents single-model blind spots, and deterministic loop-breakers, quota guards, and disk/token budgets prevent runaway spend.

---

## 2. Mandatory Post-Integration Final Adversarial Audit

Passing per-task or per-batch reviews is necessary but not sufficient for multi-batch or large-change integrations.

- **When required:** After merging multiple parallel tracks/batches or any large cross-cutting change, and **before** production deployment.
- **Who audits:** An independent **cross-family model** (a different model family from the primary implementer) running in adversarial mode.
- **Audit scope:**
  1. **Origin conformance:** Verify the integrated tree against `ORIGIN.md` and the original scope contract (no silent drops, no unrequested scope creep).
  2. **Principle conformance:** Verify compliance with all 6 Foundational Principles above, including OSS boundary hygiene (`check-oss-boundary.mjs`, `oss-readiness.mjs`).
  3. **Cross-batch seam & security defects:** Inspect boundaries between independently developed tracks—shared schemas, hook ordering, lock/file contention, ACL enforcement, and redaction.
- **Exit gate:** **0 `BLOCKER` findings required.** Any blocker halts integration/release until fixed and re-verified.

---

## 3. Transitional vs. Permanent HITL (Human-in-the-Loop)

Human attention is scarce and must be reserved for true accountability, not permanent babysitting. `naia-adk` distinguishes two classes of HITL gates:

### Permanent HITL — The 5 Irreversible Accountability Boundaries
These five boundaries **never** graduate to autonomous execution and always require explicit human authorization (for example, live AX approval codes or interactive human terminal confirmation):

| # | Boundary | Examples |
|---|---|---|
| 1 | **Production deployment** | Deploying to `env: prod`, live schema migrations, release promotion |
| 2 | **External outbound communication** | Sending email/SMS, publishing public posts/PRs, contacting external parties |
| 3 | **Destructive deletion** | Permanent data removal, `rm -rf` outside sandboxes, force-pushing shared history |
| 4 | **Billing / cost commitment** | Paid cloud provisioning, API quota/tier purchases, financial transactions |
| 5 | **Privilege / permission mutation** | Granting IAM/ACL roles, rotating/exporting vault secrets, modifying governance/policy hooks |

### Transitional HITL — Graduating Checkpoints
When a new AI workflow, pipeline stage, or automation surface is introduced, a temporary human checkpoint may supervise it while failure modes are discovered.

- **Graduation rule:** Every transitional HITL gate must define concrete reliability criteria. Once failure modes are understood and encoded into deterministic code gates, automated tests, and invariant checks, the human checkpoint **graduates out** and is replaced by the deterministic gate.
- **Anti-pattern:** Keeping a human reviewer in the loop forever to catch mechanical defects (formatting, missing headers, secret leaks, broken imports) instead of writing a deterministic check.

---

## 4. Design Review Loop-Breakers

Unbounded review-revision cycles burn tokens and stall delivery without improving quality. Design reviews enforce three deterministic loop-breakers (implemented in `scripts/pipeline/pipeline-core.mjs`):

1. **Strict `BLOCKER` vs. `IMPL_NOTE` Separation:**
   - `verdict: FAIL` is permitted **only** when at least one `[BLOCKER]` finding is present (architecture contradiction, security/ACL breach, data loss risk, impossible runtime boundary, or external contract conflict).
   - `[IMPL_NOTE]` findings (code-level details, naming, local refactors) are non-blocking. With `0` blockers, adjudication forces `verdict: PASS` and forwards `IMPL_NOTE` items to the implementation checklist.
2. **Convergence Cap (`MAX_DESIGN_ROUNDS = 3`):**
   - A design review may not exceed `MAX_DESIGN_ROUNDS` (default `3`, configurable via `NAIA_MAX_DESIGN_ROUNDS`) or repeat two consecutive rounds with `<= 2` residual findings (diminishing returns).
   - Hitting the breaker halts autonomous looping and escalates cleanly to the owner with `state: design_loop_capped`.
3. **Round 2 Scope Lock (`checkR2Scope`):**
   - In Round 2 (`r2`), the reviewer may `FAIL` **only** on blockers within the Round 1 (`r1`) scope (an unresolved `r1` blocker or a consistency regression introduced by the `r1` fix).
   - Novel, out-of-scope speculative findings in `r2` are automatically demoted to `IMPL_NOTE` and cannot block convergence.

---

## 5. Absence ≠ Closure & Reported State ≠ Actual State

Two operational axioms govern all completion, handoff, and incident claims:

- **Absence ≠ Closure:** The absence of an error message, alert, or failure report is **not** proof of completion. Silent skips, swallowed exceptions, unexecuted tests, or missing receipts are treated as unverified (`fail-closed`), never as `PASS`.
- **Reported State ≠ Actual State:** A summary written by an agent (or a stale status badge) is a claim, not ground truth. Every completion claim requires:
  1. **Raw execution evidence:** Verbatim command output, exit codes, canonical receipts (`rcpt-<24 hex>.json`), or live-browser/API verification artifacts.
  2. **Clean workspace fingerprint:** Verified `git status` / diff state and cryptographic bindings (`origin_sha256`, `design_sha256`) matching the live workspace.
  3. **Independent verification:** Re-running deterministic checks against actual disk/runtime state rather than trusting prior summaries.
