---
name: manage-skills
description: Analyzes session changes to detect verify-* skill drift and automatically creates/updates verification skills. Must be used during the issue-driven-development Sync phase, after introducing new patterns/rules, or when checking verification skill coverage before a PR. Invoke with /manage-skills.
disable-model-invocation: true
argument-hint: "[optional: specific skill name or focus area]"
---

> **[Workspace Rule]** When this skill edits/writes `CLAUDE.md`, the `sync-entry-points.js` hook automatically synchronizes `AGENTS.md` and `GEMINI.md`. There is no need to update `AGENTS.md`/`GEMINI.md` manually.

# Session-Based Skill Maintenance

## Purpose

Analyzes changes made in the current session to detect and fix drift in verification skills:

1. **Missing coverage** — changed files not referenced by any verify skill
2. **Invalid references** — skills referencing deleted or moved files
3. **Missing checks** — new patterns/rules not covered by existing checks
4. **Stale values** — configuration values or detection commands that no longer match

## When to Run

- **At every feature development Sync phase** — automatically invoked by the `issue-driven-development.yaml` workflow (always runs unconditionally)
- After implementing a feature that introduces new patterns or rules
- When you modify an existing verify skill and want to check consistency
- Before a PR, to confirm verify skills cover the changed areas
- When a verification run missed an expected issue
- Periodically to keep skills aligned with codebase evolution

## Registered Verification Skills

| Skill | Description | Covered File Patterns |
|-------|-------------|-----------------------|
| `verify-contract-conformance` | Declared contract vs. implementation symbol drift | `scripts/conform/**`, `docs/contracts/**` |
| `verify-request-contract` | Original request source -> evidence, authority, review, session binding, dual-client parity | `.agents/hooks/core/{request-contract*,beh-*,harness-core.js,harness-session-inject.test.js}`, `.agents/context/{request-contract.json,harness.yaml,project-index.yaml,skills-index.yaml,complexity-waivers.json}`, `.agents/requirements/{RCI-*.yaml,_index.yaml,sources/**}`, `.claude/{beh-*,hooks/{request-contract.js,session-inject.js},hooks/beh-*,hooks/e2e/*.sh,hooks/test/**,settings.json,skills/verify-request-contract}`, `.codex/**`, `scripts/{*request-contract*,run-native-harness-tests.cjs}`, `packages/artifacts-spec/**`, `.agents/skills/{manage-skills,review-pass,verify-implementation,verify-request-contract}/**`, `.users/{context/{harness,request-contract}.md,skills/verify-request-contract/**}`, `{AGENTS,CLAUDE,GEMINI}.md`, `package.json`, `.gitignore`, `.gitattributes` |
| `verify-benchmark-contract` | Benchmark schema, provider receipts, HMAC/DPAPI journal, analysis evidence | `packages/benchmark-contract/**`, `.agents/context/development-model-routing.yaml`, `.users/context/{development-model-routing.md,en/development-model-routing.md}` |
| `verify-product-preservation` | Existing product surfaces, original request authority, baseline version, review/deploy status | `.agents/workflows/issue-driven-development.yaml`, `.agents/requirements/{_template.yaml,**}`, `.agents/skills/{review-pass,verify-implementation,manage-skills,verify-product-preservation,manage-discord-sessions}/**`, `.agents/context/{harness.yaml,skills-index.yaml}`, `.users/{context/{harness,request-contract}.md,skills-list.md,skills/{verify-product-preservation,manage-discord-sessions}/**}`, `.claude/skills/verify-*`, `{AGENTS,CLAUDE,GEMINI}.md`, `naia-settings/{README.md,messenger-sessions/config.example.json}`, `docs/design/discord-*.md`, project-adapter-declared surfaces/tests/vendor/CI |

## Transcription verification

Verify the transcription module and output formats with
`node --test .agents/skills/transcribe/scripts/transcribe.test.mjs`.
Check its index/catalogue entries and relative Claude pointer, then run `bash .agents/skills/manage-skills/scripts/validate-skill-frontmatter.sh`
and `node .claude/hooks/sync-entry-points.js --check` for registration changes.
The runtime configuration `config/transcribe.json` stays instance-local.

## Workflow

### Step 1: Analyze Session Changes

Collect all files modified in the current session:

```bash
# Uncommitted changes
git diff HEAD --name-only

# Commits on the current branch (if branched from main)
git log --oneline main..HEAD 2>/dev/null

# All changes since branching from main
git diff main...HEAD --name-only 2>/dev/null
```

Combine into a deduplicated list. If an optional argument specifies a skill name or area, filter to relevant files only.

**Display:** Group files by top-level directory (first 1-2 path segments):

```markdown
## Session Changes Detected

**N files changed in this session:**

| Directory | Files |
|-----------|-------|
| src/components | `Button.tsx`, `Modal.tsx` |
| src/server | `router.ts`, `handler.ts` |
| tests | `api.test.ts` |
| (root) | `package.json`, `.eslintrc.js` |
```

### Step 2: Map Changed Files to Registered Skills

Build a file-to-skill mapping referencing the skills listed in **Registered Verification Skills** above.

Classify each file's **role** first, not just its path. The following roles are always subject to verification regardless of file count or extension:

- `requirement_authority`: original request, REQ, approval, tombstone, scope decisions
- `product_surface`: route, root, navigation, entry, public/admin/ops URL, handoff URL
- `regression_oracle`: test, fixture, snapshot, expected-output
- `source_import`: vendor/third-party source, provenance, pristine baseline
- `release_control`: CI/CD, deploy workflow, container, environment gate
- `documentation_contract`: docs in README/AGENTS/design defining user behavior, deployment, or completion criteria

Even unchanged files must be included as affected surfaces if broken route/navigation links render them unreachable. Never judge feature deletion solely from `git diff --name-only`.

#### Sub-step 2a: Inspect Registered Skills

Read each skill's name and covered file patterns from the **Registered Verification Skills** table.

If there are 0 registered skills, jump directly to Step 4 (CREATE vs. UPDATE decision). All changed files are treated as "UNCOVERED".

If there is 1 or more registered skills, read each skill's `.agents/skills/verify-<name>/SKILL.md` and extract additional file path patterns from:

1. **Related Files** section — parse the table to extract file paths and glob patterns
2. **Workflow** section — extract file paths from grep/glob/read commands

#### Sub-step 2b: Match Changed Files to Skills

For each changed file collected in Step 1, compare it against registered skill patterns. A file matches a skill when:

- It matches the skill's covered file patterns
- It is located inside a directory referenced by the skill
- It matches a regex/string pattern used in the skill's detection commands
- It performs one of the roles above and the change alters semantics, reachability, or release outcomes

#### Sub-step 2c: Display Mapping

```markdown
### File -> Skill Mapping

| Skill | Trigger Files (Changed Files) | Action |
|-------|-------------------------------|--------|
| verify-api | `router.ts`, `handler.ts` | CHECK |
| verify-ui | `Button.tsx` | CHECK |
| (no skill) | `package.json`, `.eslintrc.js` | UNCOVERED |
```

### Step 3: Coverage Gap Analysis for Affected Skills

For each AFFECTED skill (skills with matched changed files), read the full `SKILL.md` and check:

1. **Missing file references** — are changed files relevant to this skill's domain missing from the Related Files section?
2. **Stale detection commands** — do the skill's grep/glob patterns still match the current file structure? Test by running a sample command.
3. **Uncovered new patterns** — read the changed files to identify new rules, configurations, or patterns not checked by the skill. Check for:
   - New type definitions, enum variants, or exported symbols
   - New registrations or configurations
   - New file naming or directory conventions
4. **Dangling references to deleted files** — do any files in the skill's Related Files no longer exist in the codebase?
5. **Changed values** — have specific values checked by the skill (identifiers, config keys, type names) changed in modified files?

Record each gap found:

```markdown
| Skill | Gap Type | Details |
|-------|----------|---------|
| verify-api | Missing file | `src/server/newHandler.ts` is missing from Related Files |
| verify-ui | New pattern | New component uses an unchecked convention |
| verify-test | Stale value | Test runner pattern in config file changed |
```

### Step 4: CREATE vs. UPDATE Decision

Apply the following decision tree:

```
For each uncovered file group:
    IF role is requirement_authority/product_surface/regression_oracle/source_import/release_control:
        -> Decision: UPDATE related existing skill or CREATE new verify skill (never exempt even a single file)
    IF files belong to an existing skill's domain:
        -> Decision: UPDATE existing skill (expand coverage)
    ELSE IF 3 or more related files share a common rule/pattern:
        -> Decision: CREATE new verify skill
    ELSE:
        -> Mark as "Exempt" (no skill needed)
```

Present the results to the user:

```markdown
### Proposed Actions

**Decision: UPDATE existing skills** (N)
- `verify-api` — add 2 missing file references, update detection pattern
- `verify-test` — update detection command for new config pattern

**Decision: CREATE new skills** (M)
- New skill needed — covers <pattern description> (X uncovered files)

**No action needed:**
- `package.json` — metadata-only change without altering runtime/deploy/product surface, exempt
- `README.md` — non-contract copy-only change without altering behavior/requirements/deploy/completion criteria, exempt
```

Confirm with the user via `AskUserQuestion`:
- Which existing skills to update
- Whether to create the proposed new skills
- Option to skip all

### Step 5: Update Existing Skills

For each skill the user approved for update, read the current `SKILL.md` and apply targeted edits:

**Rules:**
- **Add/modify only** — never remove existing checks that still work
- Add new file paths to the **Related Files** table
- Add new detection commands for patterns found in changed files
- Add new workflow steps or sub-steps for uncovered rules
- Remove references to files confirmed deleted from the codebase
- Update specific values (identifiers, config keys, type names) that changed

**Example — Adding a file to Related Files:**

```markdown
## Related Files

| File | Purpose |
|------|---------|
| ... existing entries ... |
| `src/server/newHandler.ts` | New request handler with input validation |
```

**Example — Adding a detection command:**

````markdown
### Step N: Verify New Pattern

**File:** `path/to/file.ts`

**Check:** Description of what to verify.

```bash
grep -n "pattern" path/to/file.ts
```

**Violation:** What an invalid case looks like.
````

### Step 6: Create New Skills

**Important:** When creating a new skill, always confirm the skill name with the user.

For each new skill to create:

1. **Explore** — read the related changed files to thoroughly understand the pattern

2. **Confirm skill name with the user** — use `AskUserQuestion` if the user did not specify a name in this request. A name explicitly provided by the user is considered approved:

   Present the pattern/domain the skill will cover and ask the user to provide or confirm the name.

   **Naming conventions:**
   - Must start with `verify-` (e.g., `verify-auth`, `verify-api`, `verify-caching`)
   - If the user provides a name without the `verify-` prefix, automatically prepend it and notify the user
   - Use kebab-case (e.g., `verify-error-handling`, not `verify_error_handling`)

3. **Create** — create `.agents/skills/verify-<name>/SKILL.md` following this template:

```yaml
---
name: verify-<name>
description: <one-line description>. Use after <trigger condition>.
---
```

Required sections:
- **Purpose** — 2-5 numbered verification categories
- **When to Run** — 3-5 trigger conditions
- **Related Files** — table of actual codebase file paths (verified with `ls`, no placeholders)
- **Workflow** — verification steps, each specifying:
  - Tool to use (Grep, Glob, Read, Bash)
  - Exact file path or pattern
  - PASS/FAIL criteria
  - Remediation steps on failure
- **Output Format** — markdown table for results
- **Exceptions** — at least 2-3 realistic "not a violation" cases

4. **Update associated skill files** — after creating a new skill, always update the following 3 files:

   **4a. Update this file (`manage-skills/SKILL.md`):**
   - Add a new skill row to the **Registered Verification Skills** table
   - When adding the first skill, remove the "(No verification skills registered yet)" text and HTML comment and replace with the table
   - Format: `| verify-<name> | <description> | <covered file patterns> |`

   **4b. Update `verify-implementation/SKILL.md`:**
   - Add a new skill row to the **Target Skills to Run** table
   - When adding the first skill, remove the "(No verification skills registered yet)" text and HTML comment and replace with the table
   - Format: `| <number> | verify-<name> | <description> |`

   **4c. Update `CLAUDE.md`:**
   - Add a new skill row to the `## Skills` table
   - Format: `| verify-<name> | <one-line description> | Auto |`

### Step 7: Verification

After all edits:

1. Re-read every modified `SKILL.md` file
2. Check that markdown formatting is valid (no unclosed code blocks, consistent table columns)
3. Verify there are no broken file references — check existence for each path in Related Files:

```bash
ls <file-path> 2>/dev/null || echo "MISSING: <file-path>"
```

4. Dry-run one detection command from each updated skill to validate syntax
5. Confirm the **Registered Verification Skills** table and **Target Skills to Run** table are synchronized
6. Confirm the catalog set (actual `verify-*` directories, `.agents/context/skills-index.yaml`, `.users/skills-list.md`, `.claude/skills` pointers) is identical, and confirm the execution set (excluding `verify-implementation` itself) matches across both execution tables. Check per-item `.users/skills` mirrors separately only for mirrors explicitly required by the project.

### Step 8: Summary Report

Display the final report:

```markdown
## Session Skill Maintenance Report

### Changed Files Analyzed: N

### Updated Skills: X
- `verify-<name>`: Added N new checks, updated Related Files
- `verify-<name>`: Updated detection command for new pattern

### Created Skills: Y
- `verify-<name>`: Covers <pattern>

### Updated Associated Files:
- `manage-skills/SKILL.md`: Updated Registered Verification Skills table
- `verify-implementation/SKILL.md`: Updated Target Skills to Run table
- `CLAUDE.md`: Updated Skills table

### Unaffected Skills: Z
- (No relevant changes)

### Uncovered Changes (No Applicable Skill):
- `path/to/file` — Exempt (reason)
```

---

## Quality Criteria for Created/Updated Skills

Every created or updated skill must have:

- **Real codebase file paths** (verified with `ls`), not placeholders
- **Working detection commands** — real grep/glob patterns matching current files
- **PASS/FAIL criteria** — clear pass and fail conditions for each check
- **At least 2-3 realistic exceptions** — explanations of what is not a violation
- **Consistent format** — matches existing skills (frontmatter, section headers, table structure)

---

## Related Files

| File | Purpose |
|------|---------|
| `.agents/skills/verify-implementation/SKILL.md` | Integrated verification skill (this skill manages its target skill list) |
| `.agents/skills/manage-skills/SKILL.md` | This file itself (manages the registered verification skills list) |
| `CLAUDE.md` | Project instructions (this skill manages its Skills section) |

## Exceptions

The following are **not issues**:

1. **Lock/generated files without semantic roles** — only lock/auto-generated files such as `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock` that do not play requirement authority, product surface, regression oracle, source import, or release control roles are exempt
2. **One-off config changes without release/product roles** — simple version bumps in `package.json`/`Cargo.toml` or linter/formatter config changes are exempt only when they do not alter runtime, deployment, or product surfaces
3. **Non-contract documentation files** — plain descriptive docs that do not define behavior, requirements, deployment, or completion criteria are exempt; requirement/design/entry/release docs are not exempt
4. **Non-normative test data** — pure input data that does not define expected behavior, baselines, or approval state is exempt; fixtures/snapshots serving as regression oracles are not exempt
5. **Unaffected skills** — skills marked UNAFFECTED do not need review; in most sessions, most skills fall into this category
6. **Non-normative entry-point wording** — typo/phrasing edits in `CLAUDE.md` etc. are exempt only when they do not change rules, skill registration, authority, or release conditions
7. **Vendor caches excluded from execution** — caches not included in runtime/build and without provenance/baseline roles are exempt; integrated third-party sources are not exempt
8. **Cosmetic CI formatting changes** — only comments/formatting are exempt; CI/CD changes altering build/deploy/release gates, environments, or artifacts are not exempt
