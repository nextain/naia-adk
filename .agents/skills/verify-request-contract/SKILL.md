---
name: verify-request-contract
description: Deterministically verifies original request integrity and the session-binding harness, including original text hash chains, full scope tracking, signing authority, 2x Clean binding, and Claude Code/Codex registration and parity. Must be used after modifying request-contract or session-inject core/adapters, configs, schemas, or review-pass, and before Review/Post-test Review and commits.
---

# Request Contract Integrity Verification

Execute the steps below in exact order. Do not report PASS if any step fails.

## Workflow

1. Check syntax for the core modules and both adapters.

```bash
node -c .agents/hooks/core/request-contract.js
node -c .agents/hooks/core/request-contract-adapter.js
node -c .agents/hooks/core/request-contract-review-runner.js
node -c .agents/hooks/core/harness-core.js
node -c .agents/hooks/core/session-contract.js
node -c .claude/hooks/request-contract.js
node -c .claude/hooks/session-inject.js
node -c .claude/hooks/session-contract-gate.js
node -c .codex/hooks/request-contract.cjs
node -c .codex/hooks/session-inject.cjs
node -c .codex/hooks/session-contract-gate.cjs
node -c scripts/request-contract.cjs
node -c scripts/request-contract-review-runner.cjs
node -c scripts/validate-request-contract-requirements.cjs
node -c scripts/request-contract-review-scope.cjs
node -c scripts/request-contract-review-transcript.cjs
node -c scripts/issue-review-receipt.cjs
node -c scripts/validate-requirement-evidence-levels.cjs
```

2. Run the full fault-injection test suite.

```bash
node scripts/run-request-contract-tests.cjs
```

PASS criteria: exit code 0 and the last line contains `request-contract orchestrator: PASS`. The orchestrator verifies full persisted lifecycle parity of both actual native adapter processes using cumulative fault fixtures and a second process that shares no in-memory state. Checks include:

- Concurrent global lineage succession and cross-bound source/destination chain quarantine
- Original text preservation for rejected prompt envelopes and duplicate runtime binding blocks
- Exact-partition obligation atoms from the original request and 7 per-atom edges connecting target, criterion, REQ, UC, UC-test, FE, and FE-test to implementation and evidence
- Source tampering, omission, reclassification, and standalone lifecycle state/baseline tampering
- Recursive Git-tree clean genesis and modify->revert->re-modify occurrences
- Missing or mismatched native stdin events and Claude/Codex `apply_patch` preflight parity
- Native `PreCompact` completion evaluation, compaction blocking, proof generation, and `PostCompact` proof/workspace re-verification
- Full trace tombstone immutability and exact authority source/tombstone/change mapping
- Reactivation of terminated directives and rejection of partial target/criterion deletion
- Per-operation metadata ownership and single mixed pending transaction
- Autonomous non-terminal state transitions, authority challenge, counter, and replay
- Tracking of HEAD, index, recursive submodule actual bytes, and repository-wide changes
- Complete opaque relation mapping across current and past scope-versions
- Absence of original text, paths, locators, summaries, and digests in reviewer stdout
- Reviewer PID+kernel identity distinct from the writer host
- Core-issued run ID and fixed finding codes matching the verdict
- One-shot live-runner provenance identical to actual reviewer stdout
- Runner-fixed timestamps and non-reflection of rejected output
- Digest-verified anonymous reviewer+bundle descriptor snapshot and actual PID/network/repository/home bubblewrap isolation
- Dual signing of config-pinned attestor snapshot digest and review payload digest
- Rejection of direct review JSON submission, rejection of post-issuance drift submission, and pre-completion tampering re-verification
- Review-bound completion proof and rejection of forged success compaction
- Manifest/bundle tampering and rejection of global ID reuse after compaction
- Crash recovery for bind, review, resume, and session
- Session-owned lease Stop recovery and review blocking while a lease is active
- Identical-failure Stop limit, terminal lock, and non-sensitive compaction of randomized retry-pinned receipts

Before starting, the orchestrator validates RCI-001 through RCI-011 files and the index for ID, status, title, original-request directive linkage, acceptance criteria, and existing code/test trace paths, and verifies that 4-stage review evidence is a **receipt rather than free-form text**. A receipt must actually exist, have a Clean verdict with 0 findings from the minimum required number of distinct reviewers for that stage, preserve each reviewer's verbatim transcript and match the receipt's claims when re-hashed and re-parsed from those bytes, list only requirements the reviewer explicitly marked COVERED, and match the `scope_digest` of the tree reviewed. If two distinct receipts rely on the same transcript, they are rejected as reusing one round twice. Negative tests always run on synthetic fixtures so regressions are caught regardless of receipt store state.

Issue a receipt upon completing a review round:

```bash
node scripts/issue-review-receipt.cjs <review-id> "$(date -Iseconds)" <tool>:<model>=<log> ...
```

Provide reviewers with the output of `node scripts/request-contract-review-scope.cjs` and the full path list from `--list` in their prompt. Instruct them to record the digest under `### Scope Digest` and list every `--list` path and every RCI requirement path individually without abbreviation under `### Files Read`. The issuer rejects the receipt if any path is missing. The issuer also binds the path, type, size, and SHA-256 list of every working-tree object provided for review into the receipt; symlinks hash both the link path and the in-repo target bytes, while external targets are rejected. `Files Read` is the reviewer's reading attestation and does not mechanically prove actual cognitive inspection. In an opt-in runtime this attestation can be signed, whereas a plain Git receipt can be forged by the author. Modifying the current working tree or new source ledger moves the digest and resets the Clean streak.

3. Cross-check Claude Code and Codex lifecycle registrations.

```powershell
node -e "const core=require('./.agents/hooks/core/request-contract.js'); for(const [client,version] of [['claude','2.1.207'],['codex','0.144.1']]){if(!core.clientRegistrySupports(process.cwd(),client))throw new Error(client+': lifecycle registry mismatch');core.assertSupportedClient(process.cwd(),client,version)}"
```

4. Validate JSON syntax for schemas and examples, and verify the package index.

```powershell
pnpm --filter @naia-adk/artifacts-spec test
node packages/artifacts-spec/test/validate-request-contract.cjs
node -e "const fs=require('fs');if(fs.readdirSync('packages/artifacts-spec/schemas').filter(x=>x.endsWith('.schema.json')).length!==16)process.exit(1)"
```

Examples must pass not only AJV structural validation but also the runtime validator with pinned evidence, exact source/scope/presentation digests, and test public-key authority receipts. All negative tests for source, evidence, and signature drift must be rejected.

5. Check registration drift and mirrors.

```powershell
node .claude/hooks/sync-entry-points.js --check
node .claude/hooks/test/run-sync-entry-points-test.cjs
node -e "const fs=require('fs');const a=fs.readFileSync('.agents/skills/verify-request-contract/SKILL.md'),u=fs.readFileSync('.users/skills/verify-request-contract/SKILL.md');if(!a.equals(u)||fs.readFileSync('.claude/skills/verify-request-contract','utf8').trim()!=='../../.agents/skills/verify-request-contract')process.exit(1)"
git check-ignore .agents/harness/units/probe .agents/harness/quarantine/probe .agents/harness/receipts-v2/probe .agents/harness/claims/probe .agents/harness/locks/probe .claude/git-push-approved.marker
```

6. Run existing harness regression tests.

```powershell
node .agents/hooks/core/harness-session-inject.test.js
node .agents/hooks/core/session-contract.test.js
node .codex/hooks/test-session-contract-gate.cjs
node .agents/skills/review-pass/test-context-output-lenses.cjs
node .agents/skills/review-pass/test-output-boundary.cjs
node .codex/hooks/test-hook-registration.cjs
pnpm run test:harness-native
```

Linux CI separately runs `bash .claude/hooks/e2e/run.sh` and `bash .claude/hooks/e2e/scenario.sh`. Do not reuse this Linux evidence as a Windows pass; Windows does not require WSL, Cygwin, MSYS2, Linux VMs, or containers.

7. Run the executable complexity preflight gate and bypass negative tests for `review-pass`.

```powershell
node --test .agents/skills/review-pass/tests/measure-complexity.test.mjs
```

PASS criteria: repository sub-scope/single-file narrowing, deleted waiver targets, Git type-change symlinks, forged dates, permanent waivers, hash drift, and oversized single-line code are all rejected, and the executable preflight returns `NOT_CLEAN` for unwaived blocking results.

## PASS / FAIL

| Verdict | Criteria |
|---|---|
| PASS | Steps 1-6 all exit with code 0, both clients share all 7 lifecycle events, and all fault-injection tests pass |
| FAIL | Any command fails, registration is missing, mirrors diverge, or any source/authority/review bypass case is allowed |

On FAIL, fix the failing invariant and files, then re-run everything from step 1.

## Exceptions

- `enabled_by_default: false` is an intentional gradual rollout and is not a failure.
- Runtime instances under `.agents/harness/**` being gitignored is expected.
- The absence of a pinned public-key file upstream is expected. Production keys are supplied via downstream paths or environment variables.
- Absence of Claude CLI login is not treated as an adapter defect if native stdin replay passes, but the fact that live-client smoke tests were not executed must be reported.

## Related Files

| File | Purpose |
|---|---|
| `.agents/hooks/core/request-contract.js` | Tool-agnostic policy and state core |
| `.agents/hooks/core/request-contract-adapter.js` | Shared envelope conversion |
| `.agents/hooks/core/request-contract-review-runner.js` | Isolated execution and process evidence collection |
| `.agents/hooks/core/harness-core.js` | Tool-agnostic session binding and state injection core |
| `.agents/hooks/core/session-contract.js` | Lightweight contract shape, digest, registry, ownership, and project boundary resolver |
| `.agents/hooks/core/session-contract.test.js` | Concurrent A/B, duplicate, stale, ownership conflict, and parent/child isolation regressions |
| `.agents/hooks/core/harness-session-inject.test.js` | Unbound no-output, bound state injection, and mutation gate separation regressions |
| `.claude/hooks/request-contract.js` | Claude Code adapter |
| `.claude/hooks/session-inject.js` | Claude Code session state injection adapter |
| `.codex/hooks/request-contract.cjs` | Codex adapter |
| `.codex/hooks/session-inject.cjs` | Codex session state injection adapter |
| `.codex/hooks/session-contract-gate.cjs` | Unbound mutation block and read/bind allow gate |
| `.claude/hooks/session-contract-gate.js` | Claude Code host adapter for the same gate |
| `scripts/request-contract-review-runner.cjs` | Allowlisted reviewer + separate attestor runner |
| `.claude/settings.json` | Claude Code registration |
| `.codex/hooks.json` | Codex registration |
| `.agents/context/request-contract.json` | Product root, authority, and preservation policy |
| `.agents/context/harness.yaml` | Harness registry SoT |
| `.agents/context/complexity-waivers.json` | Complexity waivers bound to hash, line/byte caps, original user authority, and expiration |
| `.agents/requirements/sources/USR-*-code-complexity-*.json` | Original user authority artifacts for the complexity waiver policy |
| `.agents/requirements/RCI-*.yaml` | Request contract integrity requirements and per-stage review traces |
| `.agents/requirements/_index.yaml` | RCI ID, title, and status index |
| `.users/context/request-contract.md` | Downstream operations guide |
| `.agents/skills/review-pass/SKILL.md` | Full-bundle adversarial review protocol |
| `.agents/skills/review-pass/scripts/{review-preflight,measure-complexity}.mjs` | Repository-wide changed-complexity executable preflight gate |
| `packages/artifacts-spec/schemas/request-contract.schema.json` | Shared contract schema |
| `.claude/hooks/test/run-request-contract-test.js` | Deterministic fault-injection suite |
| `.claude/hooks/e2e/{run.sh,scenario.sh}` | Linux real-environment and full-scenario regressions |
| `scripts/run-request-contract-tests.cjs` | Sequential runner for the broad suite and memory-isolated parity suite |
| `scripts/validate-requirement-evidence-levels.cjs` | Verifies ledger-resolved source obligation completeness and installed-runtime evidence levels |
| `scripts/validate-request-contract-requirements.cjs` | Validates RCI requirements, index, existing traces, and binds 4-stage review evidence to receipts |
| `scripts/request-contract-review-scope.cjs` | Computes current full diff (staged/unstaged/new), feature paths, RCI traces, source ledger, and `scope_digest` |
| `scripts/request-contract-review-transcript.cjs` | Reviewer transcript parser; rejects truncation, contradictions, missing `Files Read` attestations, and inherited prompt templates from being read as Clean; reading attestations are accountable signed claims, not mechanical proof of cognition |
| `scripts/issue-review-receipt.cjs` | Issues receipts from transcripts without fabricating anything |
| `.agents/requirements/reviews/` | Receipts and verbatim reviewer transcripts (`logs/`); committed to git |
| `.gitignore` | Prevents committing private runtime units, bundles, claims, and locks |
