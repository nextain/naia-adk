---
name: verify-product-preservation
description: Verifies against a baseline revision and preservation contract that existing product routes, entrypoints, navigation, user journeys, and operational surfaces remain intact after feature additions. Must be used after feature additions, integrations, or refactors on existing projects, and before planning/integration reviews and releases.
---

# Product Preservation Verification

## Purpose

Verifies the following through actual reachability rather than mere file existence:

1. Authority separation between original requests and derived requirements
2. Comparison of pre-change product surfaces against current product surfaces
3. Detection of unapproved replacement, removal, or hiding
4. Blocking false-positive tests and review-only deployments

## Required Inputs

- `preservation.baseline_ref`: the immutable pre-change commit/tree
- Original request source artifact or governed request-contract bundle
- Request contract containing top-level `preservation.version`, `preservation.baseline_ref`, `preservation.intent`, `preservation.surfaces`, and `preservation.vendor_sources`
- Preservation adapter that independently derives the full surface exact-set from the immutable baseline and runs before/current capability probes
- Allowlisted trusted adapter-runner receipt signing runner/command/exit/result/subject after actual entry execution
- Vendor origin repository identity, immutable commit/tree, and origin tree digest attestation
- For each surface: `id`, `directive_id`, `kind`, `locator`, `disposition`, `baseline_paths`, `current_paths`, `baseline_evidence_id`, `current_evidence_id`
- Current change ref, plus review results from the 4 planning roles and 4 new integration roles

`disposition` must be one of the schema lowercase values: `preserve|extend|replace|remove|disable|redirect|migrate`.
`preservation.intent` must be one of `add|integrate|extend|modify|migrate|replace|remove`.
`replace|remove|disable|redirect|migrate` require both an `expected_diff_digest` matching the actual surface diff and a valid `authority_id`.

## Workflow

### 1. Validate Inputs and Baseline Revision

```bash
git cat-file -e <preservation.baseline_ref>^{commit}
git status --short
```

PASS:

- The baseline revision exists as an immutable Git object.
- Original request source, preservation contract, and current ref are all identified.
- External sources distinguish the digest computed from the attested origin repository+commit/tree from any modified version.

FAIL:

- Uses only an AI summary or mutable issue body as original-request authority.
- Leaves an external vendor import and rewrite in a single new-file state so the diff against the original cannot be reproduced.
- Claims to prove vendor origin using only URL/commit formatting and a local subtree digest.

### 2. Validate Surface and Authority Completeness

Have the project adapter independently derive the full surface exact-set from the immutable baseline without consulting the preservation contract, and verify that this set matches the contract surface set exactly:

- UI routes, navigation, entries, and user journeys (where applicable)
- APIs, CLI commands, library exports, and data/schema contracts
- Background jobs, package/deployment targets, and operations/recovery/handoff paths
- N/A rationale for inapplicable kinds

PASS: Every surface in the adapter-derived exact-set has a lowercase `disposition`, baseline/current paths, and trusted-runner evidence IDs.

FAIL:

- Any surface is missing.
- A subset selected by the contract author is reused as the baseline inventory.
- `replace|remove|disable|redirect|migrate` lacks an `authority_id` pointing to exact user authority or an `expected_diff_digest` pinning the actual change.
- An AI-authored REQ, issue comment, or summary is used as user approval.

### 3. Detect Structural and Functional Deletion

```bash
git diff --name-status <preservation.baseline_ref>...HEAD
git diff --summary <preservation.baseline_ref>...HEAD
git diff <preservation.baseline_ref>...HEAD -- . ':!*.lock'
```

Record any of the following as a CRITICAL preservation finding:

- Deletions, large-scale truncation, root redirects, or route shadowing
- Removal of existing navigation or entry script links
- Features whose files remain but are unreachable through normal paths
- Handing off a separate app URL as the primary URL in place of the existing site
- Rewriting a vendor original without a separate baseline

An unapproved item is a veto on a single finding and cannot be dismissed by consensus vote.

### 4. Execute Before/After Probes

Run the capability probes referenced by each surface's `baseline_evidence_id` and `current_evidence_id` on the baseline and current versions respectively via an allowlisted trusted adapter runner. `baseline_paths` and `current_paths` must match actual workspace paths, and `current_paths` must not be empty unless `disposition` is `remove`.
Each probe JSON referenced by an evidence `locator` and `digest` must contain `version: 1`, matching `surface_id`, `phase: baseline|current`, `subject_digest` of the actual surface file set, boolean `reachable`, deduplicated string `capabilities`, and `execution.runner/executed_at/command_digest/result_digest`. Baseline probes read from the `baseline_ref` Git object rather than the current working directory.
An agent authoring probe JSON directly or merely matching fields/digests of an existing JSON is FAIL.
The receipt must sign the runner executable digest, actual command, exit code, result digest, and subject digest. The adapter must execute the real entry appropriate to the surface kind: for web surfaces, compare routes, navigation, completion states, console errors, and desktop/mobile views via a real server and browser; for API, CLI, library, schema, job, and operations surfaces, verify observed results via actual invocation, import, validation, or job entry execution.

PASS:

- `preserve`: observable existing behavior is identical.
- `extend`: existing behavior is preserved and only new behavior is added.
- `replace|remove|disable|redirect|migrate`: the approval scope of `authority_id` and `expected_diff_digest` exactly match the actual surface diff.
- All `vendor_sources` have `disposition: import|preserve`, exact directive/authority, attested origin repository identity and immutable commit/tree, and a digest computed from the origin tree. `import` is absent from baseline and matches attested origin/current digest; `preserve` has identical origin/baseline/current. The current runtime's ref-format plus local-digest check alone is insufficient.

### 5. Inspect Tests for False Positives

Read modified tests alongside baseline regression tests.

FAIL signals:

- Asserts the absence of existing entries, scripts, or routes without approval.
- Completes only the new URL without checking the existing portal, navigation, or handoff.
- Passes via mocks or direct API calls without exercising real user paths.
- Substitutes a high count of passing tests for preservation evidence.

### 6. Determine Delivery State

| Condition | Result |
|-----------|--------|
| planningx4, integrationx4, exact baseline inventory, trusted probe receipts, vendor-origin attestation, authority, and project external-side-effect gate are all implemented and current/CLEAN | `RELEASE_ELIGIBLE` |
| Any item is missing, unimplemented (PENDING), failed, vetoed, or NOT_CLEAN | `REVIEW_ONLY` |

A `REVIEW_ONLY` checkpoint permits only local commits. Pushing to a remote review branch is forbidden until an exact signed checkpoint-publication operation is implemented and verified. Merge, deploy, release, issue close, and completion claims are failures. Built-in release-command regexes are auxiliary detection only; the project adapter must strictly declare and block all external side effects.

### 7. Discord session orchestration regression

When the changed paths include `.agents/skills/manage-discord-sessions/**`,
`naia-settings/messenger-sessions/config.example.json`, or
`scripts/run-discord-session-tests.cjs`, or
`scripts/validate-requirement-evidence-levels.cjs`, or
the `test:discord-sessions` package script, or
`docs/design/discord-session-observability.md`, or
`docs/design/discord-unattended-supervision-plan.md`, run:

```bash
pnpm test:discord-sessions
rg -n 'approvalPolicy|permissionProfileEpoch|noProgressInterventionSeconds|operatorResponseSeconds|foreignAgentSupervision|conversationCoordinator' \
  naia-settings/messenger-sessions/config.example.json \
  .agents/skills/manage-discord-sessions/helper/{discord-config,discord-router,backend-runner,backend-child-environment,backend-owned-process,service,systemd,cutover-bundle,cutover-artifact-lock,cutover-artifacts,cutover-canary,cutover-managed-runtime,cutover-rollback,artifact-operation-lock-holder,service-manager,service-manager-shared,service-manager-launcher,service-manager-linux,service-manager-windows,service-cutover-controller,store,store-database,store-reader,store-conversation-writer,store-job-writer,store-event-writer,token-owner-lock}.mjs
```

PASS:

- The deterministic suite proves stale permission-profile replacement,
  no-prompt approval rejection, no-progress intervention, operator-channel
  response handoff, and explicit child workspace binding.
- The test runner prints the canonical absolute repository root, exact Git
  revision, Node executable, and temporary-filesystem inode availability before
  running; it fails before the suite when isolated fixtures cannot be created.
- `logs --follow` replays and tails the durable SQLite ledger, `monitor` keeps
  active and recent terminal work visible per named instance, and generation-bound
  owner-only control receipts distinguish direct cancellation from
  `cancel_and_queue_replacement` restart/amend semantics.
- Fixture evidence cannot satisfy an installed-runtime claim. A pending live
  receipt has a null path until an installed canary actually creates it.
- Config, helper, requirements, design, and the user skill name the same
  execution-profile and watchdog contract.
- The external supervisor is a separate OS-scheduled one-shot, never an
  interactive model loop; coordinator activation and legacy recovery fail
  closed; stale Gateway or child evidence cannot be called healthy.
- The Linux managed service binds bot-token ownership to a kernel `flock`
  outside any per-unit `RuntimeDirectory`; process death releases ownership.
- Watchdog and supervisor hot paths project at most 256 nonterminal jobs oldest
  first, use aggregate counts for the full active set, and fail unattended
  health closed with `operational_jobs_truncated` when work exceeds the bound.
- Managed systemd service and supervisor launches require explicit mode and
  complete immutable-artifact markers before config reads, token ownership, or
  observation. Missing markers cannot silently select direct mode.
- A first install remains possible, but replacing an existing registration
  requires an active rollback bundle that verifies the installed source,
  deployed candidate, and separate clean candidate controller.
- Until Windows versioned cutover exists, first install rejects either a main
  service or supervisor registration before creating launchers.
- The one-time legacy adoption path accepts only the exact prior generated unit
  bytes and binds them before replacement; malformed config cannot disable
  status/stop/disable, and explicit artifact pruning retains the installed
  runtime plus active rollback bundle.
- Rollback materializes the prior Git revision, preserves prior registration
  state, validates the preserved config with that source runtime's actual
  loader, and checks idle/schema both before and after stop. Canary continuation
  requires exact candidate/target runtime, completed delivery, one confirmed
  acknowledgement, fresh healthy supervisor evidence, exact service generations,
  and host-recomputed schema-v2 instance, agent/workspace, context,
  participant-authority, config, and read-only access evidence.
- Entry-point mirrors and the workflow contain internal checkpoints rather
  than unconditional user-approval gates.

FAIL:

- Historical child command options are launched after a profile change.
- `suspected_stalled` remains only a displayed value with no bounded owner
  action, or a Discord job can execute without a channel response handoff.
- A helper trusts an ambient workdir instead of binding the requested child
  workspace explicitly.
- A Windows supervisor silently falls back to an unsupervised polling loop, or
  status claims foreign collaboration-agent lifecycle supervision.
- A canary can continue with missing/stale supervisor evidence, a nonterminal
  job, an unconfirmed delivery, a mismatched runtime, fabricated execution
  binding, or an acknowledgement miss.
- Historical-only attention permanently vetoes a new healthy canary, or a
  minute observer scans and projects all terminal job rows.
- A minute path scans an unbounded active set or silently omits active overflow,
  or Windows first install mutates launchers while a supervisor-only residue
  exists.

## Output

```markdown
| Surface | Baseline | Disposition | Current probe | Authority | Result |
|---------|----------|-------------|---------------|-----------|--------|
| route:home | PASS | preserve | PASS | N/A | PASS |
| route:legacy | PASS | remove | FAIL | missing | VETO |

Review: CLEAN | NOT_CLEAN
Delivery: RELEASE_ELIGIBLE | REVIEW_ONLY
```

## Exceptions

- Greenfield surfaces are explicitly unsupported in the current runtime/schema and are blocked with `preservation_inventory_invalid`. They are not accepted as exceptions until a per-surface absent-baseline contract and negative tests are implemented.
- File moves where existing URLs, navigation, and journeys remain identical and probes pass.
- Generated artifacts or lock files that do not act as product surfaces, contracts, test baselines, or release configurations.

## Current Implementation Boundaries

- The runtime records per-stage and per-role evidence-view digests, seals planningx4 before the first mutation, and requires fresh integrationx4 reviews on the current work revision after implementation changes.
- **PENDING:** Probe JSON shape/digest checks are not trusted execution receipts.
- **PENDING:** Vendor `source_ref` formatting and local tree digests are not named origin tree attestations.
- **PENDING:** Built-in release regexes do not enumerate all external side effects.
- **PENDING:** Planning inventory and post-implementation signed completion inventory are not yet separated, so the actual change lifecycle cannot be used as release proof.
- **PENDING:** Selected incident directives do not substitute for full initial directive and amendment history. A separate incident-history artifact and comparison/convergence receipt are required.

Therefore, even when the current preservation review is CLEAN, the runtime records only `REVIEW_ONLY` and blocks Stop success proofs and all shell/publication actions.

Until the items above are implemented and adversarially tested, this skill cannot return `RELEASE_ELIGIBLE`.

## Related Files

| File | Purpose |
|------|---------|
| `.agents/workflows/issue-driven-development.yaml` | Baseline, preservation, and delivery gates |
| `.agents/skills/review-pass/SKILL.md` | Role-separated review and preservation veto |
| `.agents/requirements/_template.yaml` | Defaults for source authority and preservation trace |
| `.agents/skills/verify-implementation/SKILL.md` | Unified verification registration |
| `.agents/skills/manage-skills/SKILL.md` | Role-based verification coverage registration |
| `.agents/skills/manage-discord-sessions/` | Discord execution profile, watchdog, and deterministic regressions |
| `scripts/run-discord-session-tests.cjs` | Canonical path/revision/runtime and temporary inode preflight for the full Discord suite |
| `scripts/validate-requirement-evidence-levels.cjs` | Source-obligation and fixture-versus-installed-runtime evidence gate |
| `package.json` | Canonical Discord test runner entrypoint |
| `naia-settings/messenger-sessions/config.example.json` | Operator-visible execution and watchdog defaults |
| `docs/design/discord-session-observability.md` | Discord session design contract |
| `docs/design/discord-unattended-supervision-plan.md` | Unattended supervision, no-prompt, and complexity contract |
