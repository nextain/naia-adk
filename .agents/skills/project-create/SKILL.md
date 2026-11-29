---
name: project-create
description: >
  Scaffold a new project (project ADK) from the unified naia-adk v0.2.0 auto-scaffolder
  (adk-scaffold-project.mjs) and template-project (AI self-trust harness base), automatically
  generating the PC->SP/UC->RQ->FE->[UT->IT->E2E]->QC spec chain, requirements traceability
  matrix, D47 debug logger, and interactive Mermaid studio viewer, then creating the canonical
  GitHub repo and registering links/submodules. Always use when asked to create a new project,
  scaffold a new repo, bootstrap a project, or start from template-project.
argument-hint: "[project-name] [one-line-description]"
---

# project-create (naia-adk v0.2.0 Unified Project ADK Scaffolding)

## Purpose

Combine `naia-adk` v0.2.0's **`scripts/adk-scaffold-project.mjs`** (`templates/project-skeleton/`) with `nextain/naia-template-project` (self-trust harness base) to **automatically scaffold a standards-compliant `project` ADK in a single command**.
Instead of hand-authoring spec docs, servers, or loggers, deterministically generate:
- `adk.json` (`kind: "project"`, `adk_version: "0.2.0"`, required `owner` and `responsible_human`, isolated `keys/`)
- `docs/specs/00-USER-REQUESTS-traceability.ko.md` plus the 9 standard spec documents covering `PC -> SP/UC -> RQ -> FE -> [UT -> IT -> E2E] -> QC` and the architecture/concepts guide read after `PC` (`08-AC-architecture-concepts.ko.md`)
- `scripts/validate-spec-chain.mjs` (deterministic validator for bidirectional requirement/spec/test/QC traceability and internal Markdown link integrity)
- `src/debug-logger.mjs` (ring buffer `MAX=200`, global `error`/`unhandledrejection` capture, `window.__DEBUG__` API — D47 principle)
- `scripts/dev-server.mjs` + `scripts/lib/mermaid-viewer-client.mjs` (`/docs` + `/play` integrated studio server with `wirePanZoom` mouse-wheel zoom/drag pan, `+`/`-`/`100%`/`fullscreen` toolbar, and `openMermaidModal` fullscreen modal with `Esc` close)

**Core Principles**
- Never hand-create the spec chain (`PC->SP/UC->RQ->FE->QC`), traceability matrix, debug logger, or Mermaid viewer—always generate them with **`adk-scaffold-project.mjs`**.
- Every ADK must define `owner` and `responsible_human` (empty `responsible_human` fails immediately).
- Keep `keys/` strictly isolated inside its owning ADK—never symlink or git-sync it.
- Creation is only complete after both `validate-spec-chain.mjs` and `adk-link.mjs --check` pass (no AI self-declaration).

## Inputs (Collect Before GATE)

| Field | Description | Default |
|-------|-------------|---------|
| `name` | Repo/project name (kebab-case recommended) | (required) |
| `description` | One-line description (populates `{{PROJECT_DESCRIPTION}}`) | (required) |
| `owner` | Owning org or user identifier (`nextain`, `alice`, etc.) | `nextain` |
| `responsible_human` | Responsible human identifier (**fails if empty — required**) | `alice` |
| `visibility` | `private` \| `public` | `private` |
| `repo_type` | `workspace_adk` \| `runtime_library` \| `app_os` | `app_os` |
| `target` | `standalone` (independent repo only) \| `submodule` \| `adk-link` (relative symlink) | `adk-link` |

**[GATE]** Populate the table above, show it to the user for confirmation, and proceed only after approval.

## Workflow

### Step 1 — Auto-Generate Project ADK Skeleton via `adk-scaffold-project.mjs` (Required)

Generate `adk.json`, `docs/specs/` (`00-USER-REQUESTS-traceability.ko.md` + `PC/AC/SP/UC/RQ/FE/UT-IT-E2E/QC`), `scripts/validate-spec-chain.mjs`, `src/debug-logger.mjs`, `scripts/dev-server.mjs`, and `scripts/lib/mermaid-viewer-client.mjs` in one command instead of manual creation:

```bash
node projects/naia-adk/scripts/adk-scaffold-project.mjs \
  --target <target-dir> \
  --name "<name>" \
  --owner "<owner>" \
  --responsible "<responsible_human>" \
  --description "<description>"
```

> When running from inside the `naia-adk` root, invoke `node scripts/adk-scaffold-project.mjs ...`.

### Step 2 — (Optional) Combine with `naia-template-project` Harness Hooks

Only when the full 115 self-trust harness hooks are also needed: clone `naia-template-project` first, then run Step 1's `adk-scaffold-project.mjs` on top to layer `adk.json`, `docs/specs/`, `src/debug-logger.mjs`, `scripts/dev-server.mjs`, `scripts/lib/mermaid-viewer-client.mjs`, and `scripts/validate-spec-chain.mjs`:

```bash
git clone https://github.com/nextain/naia-template-project.git <target-dir>
rm -rf <target-dir>/.git
node <skill-dir>/scripts/scaffold.mjs --root <target-dir> --name "<name>" --description "<description>"
mv -f <target-dir>/README.template.md <target-dir>/README.md
rm -rf <target-dir>/about-docs
node projects/naia-adk/scripts/adk-scaffold-project.mjs \
  --target <target-dir> --name "<name>" --owner "<owner>" --responsible "<responsible_human>" --description "<description>"
```

### Step 3 — Link ADK Locally via Relative Symlink (`adk-link.mjs`)

To attach the new project ADK to a user ADK or org ADK on the same machine, use the relative symlink tool (never symlinks `keys/`):

```bash
node projects/naia-adk/scripts/adk-link.mjs --link \
  --from <user-or-org-adk-dir> \
  --to <target-dir>
```

### Step 4 — Deterministic Verification (Automated, All Must Pass)

Immediately after scaffolding, run the spec-chain/traceability/link/logger/Mermaid validator and ADK integrity check:

```bash
# 1. Validate spec chain (PC->SP/UC->RQ->FE->UT/IT/E2E->QC), Markdown links, debug logger, and Mermaid module
node <target-dir>/scripts/validate-spec-chain.mjs

# 2. Validate ADK manifest (owner, responsible_human), relative symlinks, and keys/ isolation
node projects/naia-adk/scripts/adk-link.mjs --check <target-dir>
```

**Verification Report Format:**
```
PASS ADK manifest: kind=project, owner=<owner>, responsible_human=<responsible_human>, keys_isolated=true
PASS Spec-chain traceability: 00-USER-REQUESTS + PC->SP/UC->RQ->FE->UT/IT/E2E->QC bidirectional check passed
PASS Markdown links: 0 broken internal links
PASS Debug logger & Mermaid viewer: src/debug-logger.mjs (MAX=200) & scripts/lib/mermaid-viewer-client.mjs verified
```

### Step 5 — Initial Commit & External Push (If Requested)

```bash
cd <target-dir> && git init -b main
git add -A && git commit -m "feat: initialize <name> — naia-adk v0.2.0 project ADK scaffold"
```

Because a mass-export guard may block pushing a new external repo, provide the command for the user to run directly:
```bash
!cd <target-dir> && gh repo create <owner>/<name> --<visibility> --source=. --remote=origin --push
```

## Key Files

| File | Purpose |
|------|---------|
| `projects/naia-adk/scripts/adk-scaffold-project.mjs` | Auto-scaffolding CLI for new `project` ADKs (`adk.json`, `docs/specs/`, logger, studio server, validator) |
| `projects/naia-adk/templates/project-skeleton/` | Canonical project ADK skeleton template directory |
| `projects/naia-adk/scripts/adk-link.mjs` | Manifest validator (`--validate`), relative symlink linker (`--link`), and key-isolation/owner checker (`--check`) across all 4 ADK kinds (`user`/`agent`/`project`/`org`) |
| `projects/naia-adk/schemas/adk-manifest.schema.json` | Unified `adk.json` v0.2.0 JSON schema |
