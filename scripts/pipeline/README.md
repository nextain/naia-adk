# Upstream Pipeline Engine (`scripts/pipeline/`)

OSS-clean, English-default, single upstream pipeline engine (Stage A).
All prompts, verdicts, and result markers are English by default:
`result: done|failed|blocked`, `verdict: PASS|FAIL`.

Localized spellings (for example Korean brief headers or verdict aliases)
are never hardcoded here. They load only from an optional external JSON
file pointed to by `NAIA_PIPELINE_ALIASES_FILE` (see "Aliases" below).

## File manifest (15 files)

| File | Role |
|---|---|
| `pipeline-core.mjs` | Brief parsing, verdict parsing, BLOCKER/IMPL_NOTE adjudication, design loop state machine, hash bindings, receipts, deploy validation, redaction |
| `fetch-origin-context.mjs` | Reply-chain + saturated thread collection, ORIGIN docs, origin_sha256, /me 404 classification |
| `new-task.sh` | Validate one v2 brief and submit it (`inbox-v2/wait-v2/`) |
| `fix-round.sh` | Open the deterministic child fix round (`-fxN`, reuse/preserve/register) |
| `chain-next.sh` | q unit: 429 pre-check, then r1/r2 review chain |
| `review-spawn.sh` | Run one deterministic review attempt (`rv-<slug>-g<gen>-r<1|2>-a<att>`) |
| `new-task-v2-sweep.sh` | 5-state sweeper (NOT_SUBMITTED/STARTING/RUNNING/DONE/FAILED) + 3-step failure finalization |
| `sweep.sh` | Read-only v2 chain watcher (`chain_broken` alerts) |
| `tier2.sh` | Worker/reviewer candidate picker (config-file driven) |
| `r429.sh` | Shared rate-limit pre-check (`r429.sh is <workdir>`) |
| `pipeline-ack-fail.mjs` | Idempotent session ACK for failure wakes (`0660`, `existing` on replay) |
| `deploy-stage.sh` | Commit-only deploy gate (`dev` + `prod`, allowlist, canonical receipt, live approval) + runner invocation |
| `browser-ut-gate.mjs` | Login real-browser UT gate (rejects 401 / grep-only proofs) |
| `install-release.sh` | Atomic release install with v1 rollback |
| `README.md` | This file |

## Core contracts

- **Brief (format v2):** headers `format: v2`, `stage: design|impl|fix|deploy`,
  `origin: <source>`, plus stage extras (`importance`, `design`, `analysis`,
  or deploy fields). Missing headers are rejected with a `.why` file.
- **Design review:** `verdict: FAIL` only for `BLOCKER` findings
  (architecture contradiction, security/ACL breach, data loss, impossible
  runtime boundary, external contract conflict). `IMPL_NOTE` findings never
  block; with zero blockers the verdict is `PASS` and notes are forwarded.
- **Loop breakers:** `MAX_DESIGN_ROUNDS` (default 3, env
  `NAIA_MAX_DESIGN_ROUNDS`) and the diminishing-returns rule (two rounds at
  `<= 2` residuals) escalate to the owner with `state: design_loop_capped`
  instead of looping. Round 2 FAILs only on in-scope blockers.
- **Hashes:** `origin_sha256` binds the origin doc; `design_sha256` binds
  `(origin_sha256, design docs, RESULT.md)`. Unrelated code commits keep PASS;
  design/origin edits revoke it.
- **Receipts:** `rcpt-<24 hex>.json` (34 bytes final, `<= 80` byte temp files),
  disjoint per `(role, card_id, attempt)`.
- **Deploy:** `env: dev|prod`, 40-hex commit, wrapper-proof runner allowlist
  (`NAIA_DEPLOY_ALLOWED_RUNNERS`), canonical `source_work` PASS receipt, and
  live AX approval verification for `env: prod` - checked before the runner
  is invoked.
- **Redaction:** `sanitizeData()` runs before every write (ORIGIN docs,
  envelopes, briefs, prompts, state files, logs).

## Aliases

Set `NAIA_PIPELINE_ALIASES_FILE` to a JSON file such as:

```json
{
  "headers": { "format": ["fmt"], "stage": ["phase"] },
  "verdict_pass": ["PASS"],
  "verdict_fail": ["FAIL"],
  "blocker": ["BLOCKER"],
  "impl_note": ["IMPL_NOTE"]
}
```

When the variable is unset, only the canonical English tokens are accepted.

## Verification

```sh
node --test scripts/pipeline/test-*.mjs
node scripts/check-oss-boundary.mjs
node scripts/oss-readiness.mjs .
```

## Environment variables

`NAIA_PIPELINE_ALIASES_FILE`, `NAIA_MAX_DESIGN_ROUNDS`,
`NAIA_WORK_LEDGER_DIR`, `NAIA_WAKE_DIR`, `NAIA_NO_SYSTEMD`,
`NAIA_REVIEW_CMD`, `NAIA_ORIGIN_API_BASE`, `TIER_PROFILE_FILE`, `TIER_N`,
`SYSTEMCTL_STUB_FILE` (tests only), `NAIA_CRASH_AFTER_STEP` (tests only).
