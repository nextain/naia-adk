# Stage Profiles and Reviewer Roles

## Contents

- [Stage profiles](#1-stage-profiles-defaults-overridable-via-config)
- [Planning](#planning)
- [Development](#development)
- [Test](#test)
- [Integration](#integration)
- [Separated reviewer roles](#11-separated-reviewer-roles)

## 1. Stage Profiles (defaults, overridable via config)

Each lens includes actionable checks for headless reviewers.

The following lenses are mandatory at **every** stage and cannot be removed by
project overrides or `--light`:

1. `context_output_separation` (`FINDING-CONTEXT-OUTPUT-SEPARATION`) — Check every new code, UI, and document content unit against its source atoms. Background/reference/example/internal text needs explicit `derive`, `quote`, or `require` render authority; agent-workflow background/preconditions are never shipping content edges.
2. `audience_surface_fit` (`FINDING-AUDIENCE-SURFACE-FIT`) — Check that each output unit's kind, audience, and exposure match the actual consumer and surface. Correct text on the wrong audience surface is a finding.
3. `unjustified_product_surface` (`FINDING-UNJUSTIFIED-PRODUCT-SURFACE`) — Compare the baseline and current surface inventory. Do not flag unchanged baseline text, but flag each newly introduced public/product surface that lacks objective and content-source authority.

### planning
- **Reviewers**: 4 separated role executions (tool-independent; roles are not optional)
- **Convergence**: the general two-Clean floor plus one Clean first verdict from each of the four planning roles; any evidence change invalidates the affected stage (`--light` forbidden)
- **Round Cap & Handoff**: default 2–3 rounds, hard cap 5 rounds (extend past 5 only when a newly demonstrated `CRITICAL` architecture, security, contract, or schema defect is proven); immediately `FREEZE` at `0 CRITICAL` and 0 architecture/contract-level `HIGH` and hand off to implementation, cross-model code review (`evidence-first-review`), and regression tests
- **Arbiter**: none (CONTESTED → inline user prompt, loop resumes)
- **Lenses (with REQ-IDs)**:
  1. `source_fidelity` — Check: independently extract obligations from original source before seeing derived REQs; every human directive is covered and every derived REQ is entailed
  2. `design_coherence` — Check: no internal contradictions between sections; dependencies are identified; scope is bounded
  3. `feasibility` — Check: technical approach is realistic; no assumed-but-unverified capabilities; effort estimate matches scope
  4. `preservation_setup` — Check: baseline is immutable; every product surface has a disposition and probe; destructive dispositions carry exact user authority
  5. `architecture_fit` (`FINDING-ARCHITECTURE-FIT`) — Check against shared `.claude/hooks/lib/deploy-plan.js` (`architectureFitProblems`): the target (worker directive, PR description, or plan) states (a) `original_request` (최초 요구 원문, min 10 chars, non-template), (b) `parent_structure` (붙는 플랫폼·ADK·제품 상위 구조, min 8 chars, non-template, never only a single server/service key/file name), and (c) `acceptance_rationale` (상위 구조 수용 방식·기존 확장 또는 새 공통 층 근거, min 10 chars, non-template, not a one-off band-aid); if any field is missing, blank, `<...>` placeholder, narrow server/file-only, or the design drifts from the original request/parent structure, emit a blocking finding and `NOT_CLEAN` (`fit_is_sufficient: false`)
  6. `design_review_depth` — Check against `docs/guides/design-review-depth.md`: restrict blocking findings to In-Scope boundaries (architecture/module responsibilities, API/IPC/CLI contracts, security/auth/isolation/Origin-CORS, state/concurrency/idempotency invariants, storage schema/migration, preservation authority); defer Out-of-Scope items (line-number patch lists, UI/copy/naming details, local micro-refactors, unchanged-section re-audits) as non-blocking `[IMPL-NOTE]` entries; apply Anti-Bloat / simplification-first (`existing_first`, `architecture_fit_before_fix`, 1-line rationale if a new exception is unavoidable); enforce the 2–3 default / 5 max round cap
  7. `sc_screen_mockup` (`FINDING-SC-SCREEN-MOCKUP`) — For UI/SC tasks, block planning `FREEZE` until a markup-level clickable mockup has realistic copy/CTAs, works in a real browser at desktop (>=1280px) and mobile (390px), covers Default/populated, Empty, Loading/in-progress, and Error/permission-denied states, and has requester visual confirmation; pure backend/API/CLI/infra/data-migration work or one-line copy/bug fixes without layout/flow impact must state `UI/SC impact: none` (see `docs/guides/sc-screen-mockup-gate.md`).
- **Lenses (without REQ-IDs)**:
  1. `source_fidelity` — (same as above; source authority is required even without REQ-IDs)
  2. `design_coherence` — (same as above)
  3. `feasibility` — (same as above)
  4. `preservation_setup` — (same as above)
  5. `architecture_fit` — (same as above; mandatory before implementation even without REQ-IDs)
  6. `design_review_depth` — (same as above; mandatory before implementation even without REQ-IDs)
  7. `sc_screen_mockup` (`FINDING-SC-SCREEN-MOCKUP`) — (same blocking mockup, desktop/390px mobile, core-state, requester-confirmation, and explicit `UI/SC impact: none` exemption checks as above; see `docs/guides/sc-screen-mockup-gate.md`)

These lenses are checks distributed across the four canonical roles in section 1.1; they are not
replacement role names and must not be recorded as role coverage.

### development
- **Reviewers**: 3 (configurable)
- **Convergence**: 2 consecutive clean rounds (1 in --light)
- **Arbiter**: separate tool from reviewer set (configurable, must not be in reviewer pool)
- **Lenses (with REQ-IDs)**:
  1. `correctness` — Check: logic matches intent; null checks on external inputs; off-by-one in loops; error paths handled; no silent failures
  2. `completeness` — Check: all planned items implemented; all REQ-IDs have code mappings; no TODO stubs in production paths
  3. `consistency` — Check: naming matches project conventions; import paths correct; no conflicts with existing code; no unintended side effects
  4. `pattern_compliance` — Check: same patterns as similar files in project; not inventing novel approaches alone; read 2-3 similar files to compare
  5. `req_to_code` — Check: each REQ-ID maps to specific code (file + symbol); acceptance criteria traceable to implementation
  6. `structural_complexity` — Check: consume the deterministic complexity report; split new/expanded oversized files by cohesive responsibility; verify every complexity-waiver reason against actual code
  7. `architecture_fit` (`FINDING-ARCHITECTURE-FIT`) — Check against shared `.claude/hooks/lib/deploy-plan.js` (`architectureFitProblems`): directive/PR description/plan carries valid (a) `original_request`, (b) `parent_structure` (never a single server/service key/file name), and (c) `acceptance_rationale` (extension or new layer, not band-aid), and the code change follows that parent structure instead of symptom-patching one card/host/file; missing/blank/placeholder/narrow fields force `NOT_CLEAN` (`fit_is_sufficient: false`)
  8. `ui_level_review` (`FINDING-UI-LEVEL-REVIEW`) — Require real rendered browser screenshots at desktop (>=1280px) and mobile (390px) with 0 uncaught console/runtime errors; verify 1:1 information hierarchy, layout density, primary CTA, copy, and click-transition parity against the approved SC mockup, plus Default/populated, Empty, Loading/in-progress, and Error/permission-denied states with intact layout and controls, and independent inspection of rendered evidence. Code or unit tests alone cannot pass; missing evidence forces NOT_CLEAN. Exempt tasks require UI/SC impact: none.
- **Lenses (without REQ-IDs)**:
  1. `correctness` — (same as above)
  2. `completeness` — Check: all planned items implemented; no missing files; no TODO stubs
  3. `consistency` — (same as above)
  4. `pattern_compliance` — (same as above)
  5. `structural_complexity` — (same as above; deterministic preflight is mandatory without REQ-IDs too)
  6. `architecture_fit` — (same as above; mandatory without REQ-IDs too)
  7. `ui_level_review` (`FINDING-UI-LEVEL-REVIEW`) — Same blocking check: Desktop (>=1280px) and Mobile (390px) rendered evidence, approved SC mockup parity, all core states, intact layout and controls, and independent inspection of actual evidence; missing evidence forces NOT_CLEAN. Exempt tasks require UI/SC impact: none.

### test
- **Reviewers**: 2 (configurable)
- **Convergence**: 2 consecutive clean rounds (1 only in explicit non-governed `--light`)
- **Arbiter**: none (CONTESTED → inline user prompt, loop resumes)
- **Lenses (with REQ-IDs)**:
  1. `test_validity` — Check: tests import and call the changed code; assertions execute after the code under test runs; mocks don't replace the actual logic being tested
  2. `coverage` — Check: all REQ-IDs have corresponding test cases; negative cases exist; edge cases tested
  3. `assertion_quality` — Check: assertions check specific values not just "not null"; no assertions that always pass; error messages are meaningful
  4. `req_to_test` — Check: each REQ-ID maps to specific test file + test name; test names reflect the requirement
  5. `test_structure` — Check: oversized test files are split by behavior boundary so reviewers can trace import→call→assertion without loading unrelated scenarios; validate any waiver claim
- **Lenses (without REQ-IDs)**:
  1. `test_validity` — (same as above)
  2. `coverage` — Check: all changed code paths are tested; negative cases exist; edge cases tested
  3. `assertion_quality` — (same as above)
  4. `test_structure` — (same as above)

### integration
- **Reviewers**: 4 separated role executions (tool-independent; roles are not optional)
- **Convergence**: the general two-Clean floor plus four new integration role executions; planning receipts cannot be reused (`--light` forbidden)
- **Arbiter**: separate tool from reviewer set (configurable, must not be in reviewer pool)
- **Lenses (with REQ-IDs)**:
  1. `source_to_release` — Check: original source→REQ→plan→code→test→runtime→delivery state is complete, with no AI-derived authority substitution
  2. `cross_stage_consistency` — Check: plan description matches code; code matches tests; no contradictions between any two stages
  3. `baseline_preservation` — Check: every `preserve|extend` evidence pair matches baseline behavior; every `replace|remove|disable|redirect|migrate` has exact `authority_id`, matching `expected_diff_digest`, and valid current paths except for `remove`
  4. `authority_release` — Check: incident history is resolved, review evidence is current, and NOT CLEAN work is restricted to REVIEW_ONLY
  5. `complexity_release` — Check: no unwaived deterministic refactor requirement remains and every surviving waiver claim matches current hash-bound code
  6. `post_implementation_audit_loop` — Check: after merging all cards, independently cross-check original goal and frozen design against merged code, real CI workflows, permanent regression tests, non-test runtime callers (`> 0`), and `review-preflight`; classify every item honestly as `CLOSED` / `PARTIAL` (environment/host cutover only) / `OPEN` (core/CI/test/caller gap); if `OPEN > 0` or CI fails, issue and merge `FIX-N` cards and run a 2-clean re-audit before declaring completion
  7. `ui_level_review` (`FINDING-UI-LEVEL-REVIEW`) — Require real rendered browser screenshots at desktop (>=1280px) and mobile (390px) with 0 uncaught console/runtime errors; verify 1:1 information hierarchy, layout density, primary CTA, copy, and click-transition parity against the approved SC mockup, plus Default/populated, Empty, Loading/in-progress, and Error/permission-denied states with intact layout and controls, and independent inspection of rendered evidence. Code or unit tests alone cannot pass; missing evidence forces NOT_CLEAN. Exempt tasks require UI/SC impact: none.
- **Lenses (without REQ-IDs)**:
  1. `source_to_release` — (same as above; source authority is required even without REQ-IDs)
  2. `cross_stage_consistency` — (same as above)
  3. `baseline_preservation` — (same as above)
  4. `authority_release` — (same as above)
  5. `complexity_release` — (same as above)
  6. `post_implementation_audit_loop` — (same as above; zero-drift post-implementation audit is mandatory even without REQ-IDs)

Integration issues new stage-bound receipts for the same four canonical roles. Planning role
receipts do not count toward integration coverage.
  7. `ui_level_review` (`FINDING-UI-LEVEL-REVIEW`) — Same blocking check: Desktop (>=1280px) and Mobile (390px) rendered evidence, approved SC mockup parity, all core states, intact layout and controls, and independent inspection of actual evidence; missing evidence forces NOT_CLEAN. Exempt tasks require UI/SC impact: none.

### 1.1 Separated Reviewer Roles

Planning and integration use four evidence-separated roles. A role is an independently
launched execution, not a hardcoded provider name. Different providers or models are preferred,
but one configured adapter may run multiple roles only when every role has a distinct process,
context, execution ID, and first verdict. If fewer than four role executions complete, the stage
is `NOT_CLEAN` rather than gracefully degraded.

| Role | Evidence shown first | Evidence withheld until first verdict | Primary question |
|------|----------------------|--------------------------------------|------------------|
| `source_fidelity` | Exact original-source bundle and source authority | Derived REQs, plan, implementation summary | What did the user actually authorize, constrain, and preserve? |
| `baseline_preservation` | Baseline tree/runtime, project-adapter surface inventory, before probes | Current REQs and orchestrator conclusions | What existed and was reachable before the change? |
| `implementation_test` | Current code, tests, test output, current runtime probes | Other reviewers' findings | What changed, and do tests exercise the real product path? |
| `authority_release` | Source-to-REQ mapping, destructive approvals, incident history, review receipts, delivery state | Proposed completion wording | Is any derived interpretation acting as authority, and is release permitted? |

After each role produces its first independent verdict, the orchestrator performs a comparison
round using the four outputs. Never seed a role with another role's conclusion. The orchestrator
must construct four role-specific views and attest their included/withheld fields. The governed
runtime now binds role-specific view digests and planning/integration stages, and seals planning×4
before implementation mutation. **PENDING:** normalized cross-role comparison and convergence
receipts are not yet runtime-enforced, so preservation output remains `REVIEW_ONLY` until that and
the other pending release controls are complete.

---
