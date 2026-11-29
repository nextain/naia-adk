---
name: project-migration
description: >
  Migrate an existing project or directory by either (A) extracting it into its own
  canonical GitHub repository + submodule structure (extract), or (B) incrementally
  applying naia-template-project's self-trust harness standard to existing code (harden).
  Built-in push-first -> re-clone pattern avoids in-place submodule conversion risks
  (.git corruption) and handles Windows locks, gitignore force-add, and bash path pitfalls.
  Always use when asked to "extract project to separate repo", "register as submodule",
  "convert existing directory to repo", or "apply/migrate harness".
argument-hint: "[target-path] [extract|harden]"
---

# project-migration

## Purpose

Migrate an existing project or directory into the standard structure. Two modes:

- **Mode A — extract**: Extract a workspace subdirectory into its **own canonical GitHub repository** and remount it as a **submodule** in its original location.
- **Mode B — harden**: Incrementally introduce the self-trust harness used by [[project-create]] (F12/F13 structural enforcement hooks, SDLC gates, CI, multi-tool mirrors) into an existing project.

Both modes can be combined (harden first → then extract).

**Core Principles (Lessons from production — never violate)**
1. **push-first**: Push the canonical repository to GitHub before touching local files. Once the remote is the SoT, any local mishap can be recovered without data loss.
2. **No in-place conversion**: Never convert an existing directory into a submodule in place. Push first, then **delete locally → re-clone via `git submodule add`**. (In-place attempts caused empty/corrupted `.git` directories due to rename/lock failures.)
3. **force-add convention**: If `projects/` is ignored by `.gitignore`, use `git submodule add --force` + a `!path` marker (for documentation). When a parent directory is ignored, `!` does not actually re-include it — it is a documentation marker only; tracking is handled by `--force`.
4. **AI never bypasses external new-repo push guards**: If the mass-export guard blocks a push, present the command to the user and ask them to run it directly.

## Mode A — extract (Canonical Repo + Submodule)

### A0 — Pre-flight Check (read-only, GATE)
- Confirm target directory path, new repo name (`<owner>/<name>`), and visibility.
- Check whether the target is **tracked** by the parent repo: `git ls-files <path> | head`.
  - If tracked: first run `git rm -r --cached <path>` in the parent and commit (prepares gitlink transition).
  - If ignored (e.g., `projects/`): proceed as-is, and use `--force` later.
- **[GATE]** Report the plan and wait for approval.

### A1 — Give Target Independent History + Push (Secure Canonical Copy)
```bash
cd <path>
git init -b main            # skip if already a repo
git add -A && git commit -m "feat: initial extraction of <name>"
```
Remote creation + push must be run **directly by the user** (mass-export guard):
```
!cd /d/<...>/<path> && gh repo create <owner>/<name> --<visibility> --source=. --remote=origin --push
```
> On Windows, `!` invokes bash → backslash paths (`D:\...`) break due to escaping. Use **forward slashes** (`/d/...`).
> In PowerShell, use `;` instead of `&&`.

Confirm push succeeded (`main -> main`). **From this point on, the canonical copy is safe on the remote.**

### A2 — Delete Locally → Re-clone as Submodule (No In-Place Conversion)
From the parent workspace root:
```bash
rm -rf <path>     # or in PowerShell: Remove-Item -LiteralPath <path> -Recurse -Force
```
> **Handling locks**: If `Permission denied`/`access rights` occurs, a shell whose cwd is inside that directory (e.g., a session that ran `!cd` into it) or an IDE is holding a lock. Move the shell elsewhere (`!cd /d/<repo-root>`) or close the IDE folder, then retry. Deleting locally is safe because the canonical copy is on the remote.

```bash
git submodule add --force <repo-url> <path>     # --force if under an ignored path
```
Verify that the re-cloned `<path>` HEAD matches the pushed commit:
```bash
git -C <path> rev-parse HEAD     # must match the pushed commit hash
```

### A3 — gitignore Marker + Parent Commit
If the parent `.gitignore` ignores the parent directory (e.g., `projects/`), add a marker documenting the intent:
```
projects/
!projects/<name>        # documentation marker (actual tracking is handled by the submodule gitlink)
```
Commit in the parent repo (related files only — exclude unrelated WIP):
```bash
git add .gitignore .gitmodules <path>      # if adding <path> fails due to ignore rules, verify it is already staged and omit it
git commit -m "chore(projects): register <name> as submodule"
```
> If `git add <path>` aborts the **entire command** with a `paths are ignored` error,
> the gitlink is already staged from `submodule add --force`. Omit `<path>` and stage only the other files.

### A4 — Verify & Report
```bash
git diff --cached --stat              # .gitmodules + gitlink(mode 160000) + .gitignore
git submodule status <path>           # verify registration
```
Report: repo URL, gitlink hash, and parent commit hash.

## Mode B — harden (Incremental Self-Trust Harness Adoption)

### B0 — Current-State Scan (GATE)
- Collect the existing root directory/file list and run a **two-way diff against the standard (F12/F13)**:
  - (a) Present in the project **but not in the standard** → classify disposition in B1
  - (b) Present in the standard **but missing in the project** → **backfill** targets
- **Security scan first**: Check whether keys, tokens, secrets, or personal data exist in tracked paths (B1 security quarantine). Preventing leaks is top priority.
- **[GATE]** Report the disposition table (item × disposition) + backfill list + security findings + hooks/CI to be introduced, and **wait for approval**. No enforcement before approval.

### B1 — ⚠️ Root Item Disposition (Prevent Deletion & Leaks)
> `structure-guard` / `enforce-root-structure.sh --fix` **deletes unregistered root files/directories**.
> Before turning on the harness, dispose of all non-standard items and backfill missing standard items.
> Missed disposition = accidental deletion / unhandled security item = data leak.
> ⚠️ Note: `enforce` **skips gitignored root items** (the structural standard governs only the *tracked* tree — preventing accidental deletion of local caches, `*.db`, or quarantined files on disk). Thus at-risk targets are **tracked or non-gitignored** unregistered root items. Already-gitignored local artifacts will not be touched by `enforce` (just confirm they are untracked).

**B1.0 — Dynamically Compute & Seed Missing Assets (Do Not Hardcode a Fixed List — Varies by Project)**
> The essence of harden is **"fill in what exists in the standard but is missing from the target"**. Targets include not just F12/F13, but the entire harness asset set (hooks, scripts, CI, tests, docs, rules keys, etc.), which **varies by project**.
> Therefore, **do not hardcode a backfill list in this skill. Always compute it by diffing the template against the target.**

**Missing = (Template standard assets) − (What the target already has).** Compute dynamically via git tree set difference:
```bash
# Compare a temp-cloned template ($TPL) and target ($TGT) by git file tree
comm -23 <(cd "$TPL" && git ls-files | sort) <(cd "$TGT" && git ls-files | sort)
#   -> items only in template = missing (backfill) candidates. Results vary per project.
```
Classify this diff into the **5 dispositions** (mostly "backfill"; exclude/ask only when clearly unnecessary for the target's nature).
Copy missing files, but for **config files that already exist in the target (`agents-rules.json`, etc.), perform a key-level union merge** (never overwrite — compute via key diff rather than a fixed key list):
```python
tgt = json.load(open(target_rules)); tpl = json.load(open(tpl_rules))
for k in tpl:                        # iterate all standard template keys (no hardcoding)
    if k not in tgt: tgt[k] = tpl[k]    # seed only keys missing from target; preserve existing target values
```
> Result: 100% of target-specific content is preserved + standard skeleton (F12/F13/`forbidden_actions`/`self_trust_config`, etc.) is seeded.
> F12/F13 are seeded with template defaults → then apply the "unique registration" and "align" items from the B1 disposition table on top.
> **Verification**: Diff before and after seeding to confirm every pre-existing target key is preserved.

**6 Dispositions** — classify every item exhaustively and mutually exclusively into one of the following:

| Disposition | When | Action | Auto / Ask |
|-------------|------|--------|------------|
| **Backfill** | Required standard element **missing** from the project (`src/`, `LICENSE`, multi-tool mirrors, etc.) | Create/copy standard asset | **Auto** (mandated by standard) |
| **Align** | Same meaning as standard, only name/location differs (`benchmarks`→`benchmark`, `tests`→`src/test`) | `git mv` + update code path references | **Propose & get user approval** (no auto `mv` — build/history risk; non-standard naming may be intentional) |
| **Register Unique** | Not in standard, but essential project-specific asset (`data/`, `_imports/`, research outputs) | Add to `agents-rules.json` F12/F13 + document rationale in `note` | **Auto** if obvious, **Ask** if ambiguous |
| **Untrack** | Artifacts/caches that should not be tracked (`ckpts/`, `*.npy`, `node_modules`) | Add to `.gitignore` (+ register unique if needed) | **Auto** |
| **Security Quarantine** ★ | Keys, tokens, secrets, personal data (voice/face, etc.) | **Must exist only in a gitignored location**. If tracked, immediately `git rm --cached` + add to `.gitignore` and move to standard secrets location (`data-private/`, itself gitignored). **If already pushed, purge history (`filter-repo`) + force push** | **Always report to user** (leaks require user decision & gate) |
| **Hold Quarantine** ★ | **Suspected abandoned** gray-area assets — unlinked from build (0 workspace/root references) + stalled commits (abandoned after 1–2 commits), e.g., old AI scaffolds/remnants that are **awkward to either delete or keep right now** | `node scripts/quarantine.mjs add <path> --reason "…" [--retention <months>]` → move to `quarantine/<name>/` (`git rm --cached` = preserves history & disk) + record policy in `MANIFEST.json` (tracked). Cron auto-compresses on expiry; deletion is user-gated | **User disposition** (retention & compression chosen at quarantine time; escape hatch when forcing a binary keep/delete risks misjudgment) |

**Disposition Principles**:
- **Always backfill what is missing** — defined by the standard, not arbitrary judgment; backfill automatically.
- **Ask the user only when a decision is genuinely ambiguous** — AI handles obvious cases (backfill, untrack, clear unique registrations) and gates only ambiguous ones (all alignments, unclear unique registrations). *Do not ask about every single item.*
- **Propose alignments, execute only after approval** — unilateral `git mv` on an existing project risks data loss or broken builds. "Recommend alignment, but respect project intent." (When torn between align vs. register unique, prefer align — matching standard names keeps template tests consistent.)
- **Security quarantine always takes top priority and must be reported** — standard location for sensitive data = `data-private/` (gitignored) or an external secret manager. If keys/PII are found in tracked paths, quarantine them before any other disposition.
- **Use hold quarantine only for "suspected abandoned" assets** — verify with objective signals (unlinked from build = 0 workspace/root refs, stalled commits = `git log --oneline -- <path>` stops after 1–2 commits, placeholder markers). **AI must never declare code "dead" and delete it** (cannot delete what it didn't create). Quarantine is non-destructive (preserves history and disk), making it a safe default — when uncertain between align, register unique, and remove, quarantine it and hand disposition to the user. cf. [[feedback_training_stop_is_user_gated]] (stop/removal = user-gated).
- **Granularity**: If unsure whether to dispose of a directory as a whole or split by file — when a directory mixes categories (e.g., unique assets + secrets), **dispose at the file level**.

**Fixed Rules for Specific Items** (do not ask every time — already decided):

| Item | Rule |
|------|------|
| `LICENSE` | **Always backfill** (required regardless of visibility — absence creates legal ambiguity). Content: public = Apache-2.0 / **private = proprietary (All Rights Reserved, `<Organization>`)** / before patent filing, use proprietary even if private (open-sourcing decided after PoC/patent). |
| `package.json` | **Backfill when adopting harness** — even if the target is Python or another non-Node language, **the self-trust harness (`src/test/*.test.mjs`, `scripts/ci-verify-*.mjs`) runs on Node**, so `package.json` is required for execution and CI. Saying "no Node code so unnecessary" is wrong. |
| Multi-tool mirrors (`OPENCODE.md`, `CODEX.md`, etc.) | **Backfill** — generated from `AGENTS.md` SoT via `sync-harness-mirrors.sh` (B3). |
| `benchmarks`→`benchmark`, `tests`→`src/test` | **Align** (standard names). Accompany with code path reference updates. |
| `data/`, `_imports/`, research outputs | **Register Unique** (F12). Project assets legitimately outside the standard. |
| `ckpts/`, large `*.npy`/models | **Untrack** (+ register in F12 if needed to prevent deletion). |
| Suspected abandoned scaffolds (unlinked from build + stalled commits + placeholders) | **Hold Quarantine** (`quarantine.mjs add`). Neither delete nor absorb into the standard; record policy and defer to user disposition. |

> ⚠️ Complete all dispositions (including backfill and security quarantine) **before running enforcement (`--fix`)**.
> Recommended order: Security Quarantine → Backfill → Align (after approval) → Register Unique → Untrack (security first).

### B2 — Copy Harness Assets (Advisory Mode)
> ⚠️ **Canonical freshness (prevent stale clones — production finding)**: `harden` must pull the **latest canonical** template.
> If the template has **unpushed local improvements** (new tests, F12 entries, rules, etc.), cloning from `origin` fetches an older version and `harden` **misses those improvements** (surfacing during verification as "why is this test missing?").
> Therefore, do **one of two things**:
> 1. **Push local template improvements to `origin` first**, then clone; or
> 2. Instead of cloning, use the **local authoritative copy** (e.g., `alpha-adk` submodule `projects/naia-template-project` with the working-tree improvements) as `$TPL`.
> Before starting, run `git -C <template-local> status` to check for unpushed/uncommitted improvements.

Fetch the canonical template (do not hardcode absolute paths — use a `mktemp` variable). **After verifying freshness**:
```bash
# (A) If origin is up to date: clone
TPL="$(mktemp -d)"; git clone --depth 1 https://github.com/nextain/naia-template-project.git "$TPL"
# (B) If local has unpushed improvements: use that local canonical copy as $TPL (instead of clone)
#     TPL=<path to local authoritative template copy>
TGT=<target project root>
```
**Copy targets = B1.0 diff (missing assets)** — copy the `comm -23` output rather than a fixed list:
```bash
comm -23 <(cd "$TPL" && git ls-files|sort) <(cd "$TGT" && git ls-files|sort) \
  | while read f; do mkdir -p "$TGT/$(dirname "$f")"; cp "$TPL/$f" "$TGT/$f"; done
```
> Typical missing assets (illustrative examples — actual list is determined by the diff): self-trust hooks (`charter`/`structure`/`sdlc-gate`/`completion-evidence-guard`/`quarantine-notice` + `lib/self-trust-core`),
> `scripts/ci-verify-*`, `enforce-root-structure.sh`, `sync-harness-mirrors.sh`, `check-doc-graph.mjs`, `mirror-translate.mjs`, `gen-lists.mjs`, `verify-watch.sh` (periodic verification runner), `quarantine.mjs` (hold quarantine),
> `quarantine/{MANIFEST.json,README.md}` (quarantine policy seed), `.github/workflows/`, `src/test/*.test.mjs`, `docs/{README,project-structure,threat-model,llm-roles}`.
> ⚠️ **Exclude from copy (base-only, not payload)**: `README.md` (base intro), `about-docs/` (meta docs for the standard itself), `README.template.md`.
>   If the target has no `README.md`, substitute the base `README.template.md` as `README.md`. If it already has one, **preserve the existing `README.md`** (do not overwrite).
> For **config files that already exist in the target (`agents-rules.json`, etc.), do not overwrite — apply B1.0 union merge**.

Run in **advisory** mode first (check only, without `--fix`) and report violations. Switch to enforcement only after checks pass and the user approves.

### B3 — Update Docs & Context + Standardize Mirrors
> **If you changed the structure, you must also update the docs for the migration to be complete.** If the updated structure (renames, backfills, unique registrations, untracking) disagrees with the existing `README`, entry (`AGENTS.md`), or context files, the migration is incomplete. (E.g., docs still mentioning old `benchmarks/`, `tests/`, or "License TBD" contradict reality.)

**B3.1 — Update existing docs/context to match the new structure** (*before* generating mirrors, starting from the SoT):
- Align the structure/directory tree, License, and harness entries in the entry SoT (`AGENTS.md`) with the **harden result** (aligned names, backfilled assets, registered unique dirs, actual `LICENSE`).
- Apply the same updates to `README*`, `.agents/context/project-index.yaml`, and any other docs referencing structure.
- **Make hold-quarantined items visible to context** — include a `quarantine/MANIFEST.json` pointer in `project-index.yaml` so future sessions know backup assets exist (already included in the template standard). Quarantined assets disappear from git tracking via `git rm --cached`, while the tracked manifest preserves the record of their existence.
- Verify: `grep` for pre-alignment names (`benchmarks`/`tests`, etc.) and stale "TBD" phrases returns 0 matches.

**B3.1b — `docs/README.md` Hub (Prevent Orphaned Docs)**: Every **curated document (undated reference doc) under `docs/` must be reachable from `docs/README.md`** (enforced by `check-doc-graph`). Create the hub if missing.
- Place dated work logs (`*-YYYY-MM-DD.md`, review/progress notes) in `docs/progress/` so they fall under the **directory exemption** (`--exempt progress`). ⚠️ Do not exempt by filename date — curated docs that happen to contain a date in their filename must not be exempted, so exemption is strictly **directory-based**.
- Verify: `node scripts/check-doc-graph.mjs docs README.md --exempt progress` → 0 orphans.

**B3.2 — Mirror Generation + Scope**: Using `AGENTS.md` as SoT, run `bash scripts/sync-harness-mirrors.sh` to generate CLAUDE/GEMINI/OPENCODE/CODEX (multi-tool mirrors — includes backfilling `OPENCODE.md`/`CODEX.md` per standard F13).
- `.agents → .users` context mirror scope = **only `yaml/yml/md` under `.agents/context/**`**.
  `.json` policy/state files (`agents-rules.json`, `process-status.json` = charter) are **excluded from mirroring** — having a small model translate charter JSON risks distorting control structures (`BLOCK`/`ACTIVE`) and semantics (silent pollution). The human-readable face of the charter is the entry Markdown (`AGENTS.md`, etc., already human-readable).
- `.agents/reviews/**` and `.agents/progress/**` (ephemeral AI working outputs) are also excluded from mirroring.
See [[repo-structure-standard.yaml]] for mirror patterns by `repo_type`.
> Mirror consistency is verified by `m13-mirror.test.mjs` in B4. Missed doc updates are caught by B4 ③ (structure/doc-graph) and manual `grep`.

### B4 — Final Verification = Phase 1: Run Detection Scripts **Manually** → 0 Drift (All Must Pass)
`harden` is only "done" when **all 4 axes below are green**. Never run only a subset and declare completion.
> Migration has **2 phases**. **Phase 1 (here, manual)**: run detection scripts manually to surface all drift → a large model fixes issues with cross-checking → 0 violations. **Phase 2 (B5)**: once clean, enable periodic background verification.

**① Harness unit tests** (`src/test/*.test.mjs` — run each file directly, NOT `node --test`):
```bash
fail=0; for t in src/test/*.test.mjs; do node "$t" || fail=1; done; [ $fail -eq 0 ] && echo "✓ tests"
```
**② All CI gates** — the exact verifiers enforced by CI (`self-trust-gates.yml`); verify locally too:
```bash
# Against the list of changed files (FILES) — exact same verifiers called by the CI workflow
node scripts/ci-verify-structure.mjs "${FILES[@]}"
node scripts/ci-verify-sdlc.mjs "${FILES[@]}"
node scripts/ci-verify-charter.mjs "${FILES[@]}"
git log -1 --format=%B | node scripts/ci-verify-completion.mjs "${FILES[@]}"
```
**③ Structure + Doc Graph + Mirrors + Missing-Asset Recheck** (backfill completeness + B3 doc/mirror updates):
```bash
bash scripts/enforce-root-structure.sh                 # 0 root structure violations (check-only, no deletion)
node scripts/check-doc-graph.mjs docs README.md --exempt progress   # 0 orphaned docs / broken links
# 0 stale context mirrors (scope = context yaml/md; json = charter excluded):
for f in $(find .agents/context -type f \( -name '*.yaml' -o -name '*.yml' -o -name '*.md' \)); do
  node scripts/mirror-translate.mjs "$f" --check; done   # all must be up-to-date
comm -23 <(cd "$TPL" && git ls-files|sort) <(git ls-files|sort)   # remaining missing after backfill = 0 (only documented exceptions)
grep -rnE "<pre-align-name>|TBD|TODO structure" AGENTS.md README* .agents/context/ docs/ 2>/dev/null   # 0 stale structure references
```
> Run all of the above in one shot: `bash scripts/verify-watch.sh once` (reuses the Phase 2 runner for Phase 1 detection — must exit 0).
**④ Zero Data Loss / Zero Leak Verification** (safety — highest priority):
```bash
git ls-files | grep -icE '\.env$|secret|key|<pii-pattern>'   # tracked secrets = 0
# Compare against pre-harden asset inventory — confirm code/data file count did not drop (excluding alignment renames)
```
> Failure on any of the 4 axes = `harden` **incomplete**. All 4 must pass before enforcement (`--fix`) and push.
> Mirrors (B3) are verified by `m13-mirror.test.mjs` in ① (`AGENTS` = `CLAUDE` = `GEMINI`… match).

### B5 — Post-Migration = Phase 2: Enable Periodic Background Verification
Turn this on *only after* achieving 0 drift in Phase 1 (B4). Having tools without wiring them lets drift accumulate again.
```bash
bash scripts/verify-watch.sh accept     # accept current (clean) state as baseline -> report only new deltas afterward
bash scripts/verify-watch.sh start      # background sleep-loop (flock deduplication, PID, log rotation)
# To persist across reboots (recommended persistent option):
bash scripts/verify-watch.sh cron       # add the printed crontab line via crontab -e (sleep-loop dies on reboot)
```
**Invariants (Immutable)**:
- **Automate detection and reporting only.** Never auto-fix — small models or automated fixes break consistency due to lost context. When new drift is detected, a **human or large-model session** fixes it with cross-checking.
- The runner invokes `enforce` **without `--fix` (read-only only)** — `rm -rf` never runs in the background.
- **Cron also handles the hold-quarantine lifecycle** — the runner calls `quarantine.mjs check`. Expired items (past `review_by`) are **auto-compressed only (`tar.gz`, non-destructive)** and flagged as `pending_notice`; they are **never auto-deleted**. Pending items are surfaced on the **first session start** by the `SessionStart` hook (`quarantine-notice.js`) → AI asks an **authorized user whether to delete, extend, or restore** → `quarantine.mjs purge` runs only after approval. (No background auto-deletion + destructive actions are human-gated.)
- Reports cover **only deltas (new issues) vs. baseline** → prevents alert fatigue; identical violations are not logged repeatedly.
- Visible channel = `.agents/work/verify-status.txt` (latest snapshot, overwritten). Checked by humans and at session start.
- ⚠️ **Gated items** such as phase entry or `active_phase` transitions are **flagged only** by the runner — never decided autonomously (user-gated).

## Key Files

| File | Purpose |
|------|---------|
| `nextain/naia-template-project` (GitHub) | Source of harden assets (temp-cloned in B2) |
| `.agents/context/repo-structure-standard.yaml` | `repo_type` → mirror/structure SoT |
| `<parent>/.gitmodules` | Submodule registration result |
| `<parent>/.gitignore` | Location of force-add marker |

## Notes

- `extract` and [[project-create]] Step 6 share the same "register submodule" sub-procedure.
- Stacking migration commits while behind/ahead of upstream complicates later merges — sync upstream first whenever possible.
- If the parent itself is a submodule (e.g., `naia-adk` inside `alpha-adk`), `.git` is a gitfile and the real gitdir lives at `<super>/.git/modules/...`. Use `git rev-parse --git-dir` to locate the modules path.
- Skills representation model: skills are NOT mirrored per-item into `.users/`. SoT = `.agents/skills/`; the human-facing view is a **single index** at `.users/skills-list.md`. After editing this file, regenerate the index with `node scripts/gen-lists.mjs skills`.
