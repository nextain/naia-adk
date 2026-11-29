---
name: verify-contract-conformance
description: Deterministically detects drift between declared contracts (API/interfaces) and code implementations. Catches signature-drift, contract-only (unimplemented), and code-only (undocumented) mismatches to block "false successes" where gates pass while diverging from the contract. Must be used after feature implementation, before PRs, during migrations, and at issue-driven-development Review/Post-test stages. Invoked via /verify-contract-conformance.
disable-model-invocation: true
argument-hint: "[optional: contract file path]"
metadata:
  family: verify
  judge: deterministic
---

# Contract-to-Code Conformance Verification

## Purpose

Compares the symbol table of a declared **contract** (interface/header/specification) against the actual **code** symbol table and reports mismatches using a **deterministic algorithm**. Catches "false successes" where surface tests pass while contract and code silently diverge.

Three drift types:
- **signature-drift** — same symbol name exists on both sides, but the *type-level* signature differs.
- **contract-only** — declared in the contract but missing from code (unimplemented).
- **code-only** — present in code but missing from the contract (undocumented).

Judgment is a pure function, not an LLM (generation != grading). Parameter names and whitespace are not part of the signature and are **not** drift; only types, `const` qualifiers, return types, and parameter counts constitute drift. Anchoring the reference (contract) in determinism outside the AI loop yields falsifiable signals even with a weak checker.

## When to Run

- **At every Review and Post-test Review stage** — automatically invoked by `verify-implementation`.
- After feature implementation, before PRs, and as a **cleanse-scan gate** during migrations (legacy -> template).

## Workflow

### Step 1: Extract Contract and Code Symbol Tables
- Contract = extract `{name, sig}` from interface specifications (`docs/contracts/*`, `*.h`, interface/type declarations).
- Code = extract `{name, sig}` from actual implementation headers/sources.
- Determine paths from the argument or project configuration. If extraction fails, report to the user and stop.

### Step 2: Deterministic Drift Detection
- Run `drift_set_typelevel(contract, code)` from `scripts/conform/oracle.py` (`contract`/`code` = `[{"name":..., "sig":...}]`).
- Returns `{symbol_name: drift_type}` (empty map if no drift).

### Step 3: Report
- 0 drift = PASS.
- Drift present = present each symbol, drift type, and evidence in a table. **Do not auto-fix** — reconciliation (register in contract / implement / narrow contract) is a human decision.

```markdown
## Contract Conformance Verification
| Symbol | Drift | Contract | Code |
|--------|-------|----------|------|
| scene_handle_key | signature-drift | int(int) | GameKey(GameKey) |
| scenario_load | contract-only | declared | (unimplemented) |
| battle_begin | code-only | (none) | void(Battle*) |
-> Reconciliation decision is a user gate.
```

## Exceptions (False Positive Prevention)
- Differing only in parameter **names** (`keycode` -> `key`) = conformant; do not report.
- Differing only in **whitespace/formatting** = conformant; do not report.
- `typedef` aliases (`uint32_t` vs `unsigned int`) = currently out of scope (requires a type table) — note separately.
- Semantic/behavioral conformance (matching signature but wrong implementation) is out of scope for this skill — handled by runtime tests (E2E) and `review-pass` (multi-AI). Conformance is a *cheap first-line deterministic net*.

## Key Files
| File | Purpose |
|------|---------|
| `scripts/conform/oracle.py` | Deterministic drift detection (`drift_set_typelevel`) |
| `scripts/conform/evaluator.py` | Drift map grading (for self-verification / regression tests) |
| `scripts/conform/selftest_conform.py` | Model-independent self-proof (type rules + real cases) |

## Notes
- Anchor philosophy: pin the reference (contract) deterministically outside the AI loop so signals remain falsifiable even with a weak checker.
- Model-agnostic: the oracle is a pure function (stdlib only) and behaves identically for any target model.
- `selftest_conform.py` reproduces real verified drift cases (1 signature + 6 contract-only + 8 code-only) without an LLM — used as a regression guard.
