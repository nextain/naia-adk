---
name: verify-build
description: "Runs the project build command to verify there are no compile or type-check errors. Must be run after completing the build phase and before opening a PR."
disable-model-invocation: true
---

# Build Verification

## Purpose

Verifies that the codebase passes build, compilation, and type-checking without errors.

## Workflow

### Step 1: Detect Project Type

Determine the project type from the current directory structure:

| File | Project Type | Build Command |
|------|--------------|---------------|
| `package.json` + `tsconfig.json` | Node.js + TypeScript | `pnpm exec tsc --noEmit` |
| `package.json` (with build script) | Node.js | `pnpm build` |
| `Cargo.toml` | Rust | `cargo build` |
| `pyproject.toml` / `setup.py` | Python | `python -m py_compile <changed_files>` |

### Step 2: Run Build

Execute the detected command. Exit code `0` = PASS, non-zero = FAIL.

For Tauri projects (`naia-os`):
1. `cd shell && pnpm exec tsc --noEmit`
2. `cd shell && pnpm build`

### Step 3: Report Results

- **PASS**: Build succeeded (exit code 0)
- **FAIL**: Include error output on build failure

## Exceptions

- If `node_modules/` is missing: run `pnpm install` first, then build
- WSL/Linux-only build targets are skipped on Windows (controlled via environment variable)

## PASS/FAIL Criteria

| Condition | Result |
|-----------|--------|
| Exit code 0, no errors | PASS |
| Non-zero exit code | FAIL |
| Type errors present | FAIL |
