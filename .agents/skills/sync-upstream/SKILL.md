---
name: sync-upstream
description: Upstream synchronization for the ADK fork chain. Keeps all forks below naia-adk (top-level) regularly synced via proper `git merge upstream/main`, preventing chain rot (divergence) caused by selective cherry-picks. Use on requests like "upstream sync", "sync fork", "pull from naia-adk", or "sync-upstream". Covers drift detection (behind count / stale merge-base) -> fetch -> merge -> version stamp.
argument-hint: "[--merge] [--remote URL]"
---

# Sync Upstream

## Purpose

Maintain hygiene across the ADK fork chain. Sync regularly using **proper `git merge upstream/main`** instead of selective cherry-picks, preventing months of sync debt from accumulating into massive merge conflicts (chain rot).

## Fork Chain (Top -> Bottom)

```
naia-adk            <- general/personal base (top-level, upstream_repo: null)
  └─ naia-business-adk   <- company layer
       └─ nextain-adk     <- naia-corp org
            └─ <member>-adk <- individual member instance
```
`naia-corp-adk` branches from `naia-business-adk`. **Each fork syncs only from its immediate parent** (no skip-hopping — e.g., `nextain-adk` syncs from `business-adk`, not directly from `naia-adk`).

## Version / Sync SoT

- `VERSION` (root) — current ADK version (semver). Updated to match upstream on sync.
- `.agents/upstream-sync.yaml` — sync baseline. Each fork records its `upstream_repo` plus last synced commit and date. Used as the baseline for drift detection.

## Core Script

```bash
# Drift report only (no changes) — checks behind count, merge-base age, and version diff
node .agents/skills/sync-upstream/sync-upstream.js

# Actual sync: fetch + merge + version stamp
node .agents/skills/sync-upstream/sync-upstream.js --merge

# If upstream remote is missing, auto-configured from declared upstream_repo.
# Force a specific remote: --remote https://github.com/nextain/naia-adk.git
```

Output is ASCII-safe. The script reads `upstream_repo` from `.agents/upstream-sync.yaml` to determine the target. The top-level repo (`naia-adk`, `upstream_repo: null`) is a no-op.

## Workflow

### Step 1: Drift Report

Run `sync-upstream.js` (no arguments) to inspect current hygiene:
- `behind` commit count — `0` means already up to date.
- `merge-base` date — an old date indicates accumulated sync debt.
- `version drift` — local `VERSION` vs. upstream `VERSION`.

If `behind` is large or `merge-base` is several weeks old, proceed to Step 2.

### Step 2: Fetch + Merge

Run with `--merge`. If there are no conflicts, the version stamp is applied automatically.

### Step 3: Conflict Resolution Policy (upstream-structure-first)

When conflicts occur, **adopt structural improvements from upstream first** and **preserve only fork-specific layer additions**:

| Category | Policy |
|----------|--------|
| SoT structural files (context lessons/harness/gstack, hooks, settings) | **Take upstream** (newer design takes precedence) |
| Entrypoint docs (`AGENTS`/`CLAUDE`/`GEMINI`/`README`) | Upstream content + fork identity (name, scope, fork-chain) |
| `.gitignore` | Union of both sides |
| Fork-specific features (company RBAC, business skills, etc.) | **Preserve** (usually non-conflicting new files, included automatically) |

Key rule: if a difference in the fork is an outdated old version, take upstream; if it is a genuine layer addition, preserve it. When unsure, check `git log` to see whether the diff is a selective-sync remnant or original fork work.

### Step 4: Version Stamp + Push

On a clean merge, the script updates `VERSION` and `.agents/upstream-sync.yaml` (`upstream_commit`, `last_synced_at`, `adk_version`). Review the changes, then run `git push origin main`.

### Step 5: Cascade Downward

Once this fork is synced, **the fork one level below** runs `sync-upstream` against this fork (`business-adk` done -> `nextain-adk` syncs `business-adk` -> `alpha-adk` syncs `nextain-adk` ...).

## When to Sync

- Meaningful upstream changes land (new skills/context, hook improvements)
- `behind` reaches 20+ commits or `merge-base` is 2+ weeks old
- Periodic hygiene check (e.g., monthly)

## Key Files

| File | Purpose |
|------|---------|
| `sync-upstream.js` | Drift report + fetch/merge + version stamp (Node.js, zero external dependencies) |
| `VERSION` | ADK version (semver) |
| `.agents/upstream-sync.yaml` | Sync baseline SoT |

## Notes

- Selective cherry-picks are not forbidden — urgent single-commit backports are fine. However, they **do not replace regular full merges**. Relying only on cherry-picks freezes the merge-base and builds up debt (which this skill prevents).
- No skip-hopping: `nextain-adk` pulls from `business-adk`, not `naia-adk`.
- Requires Node.js 18+.
