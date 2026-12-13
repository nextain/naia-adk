# Harness Hook Audit Log (2026-03-20..2026-07-31) — ARCHIVED
#
# Moved from `.agents/context/harness.yaml` (`existing_hooks:`) by P5 Commit 1
# (DESIGN-v3 §4.1/§5.3). Dated per-hook H1–H4 audit verdicts; no longer the
# live contract. Live session resolution now lives in `harness.yaml`
# (`session_resolution:`), which matches
# `.agents/hooks/core/session-contract.js` `resolveSessionContract`.
# `cascade_check` is RETIRED (advisory PostToolUse spawn; unwired in P5 Commit 3;
# cascade guidance lives in `agents-rules.json` `cascadeRules`).
# `resolution_order` below describes the pre-P5 progress-file/session-map model
# and is SUPERSEDED by `harness.yaml` `session_resolution.resolution_order`.

# ─── Retroactive Verification of Existing Hooks ───────────────

existing_hooks:
  destructive_git_guard:
    file: ".claude/hooks/destructive-git-guard.js"
    type: PreToolUse
    H1: "PASS — strips quoted strings before regex match"
    H2: "PASS — requires user confirmation (process constraint)"
    H3: "PASS — PreToolUse, fires before git command"
    H4: "PASS — paired with: 'ask user first'"
    verified_date: "2026-03-20"

  design_doc_guard:
    file: ".claude/hooks/design-doc-guard.js"
    type: PreToolUse
    H1: "PASS — regex requires /design/ as directory component (not filename). src/design-notes.md passes; design/README.md blocks (correct)."
    H2: "PASS — blocks before edit, requires surfacing to user (process constraint)"
    H3: "PASS — PreToolUse, fires before Edit|Write"
    H4: "PASS — paired with: escalation_path in agents-rules.json"
    H5: "PASS — permission_model defined in agents-rules.json"
    H6: "PASS — escalation_path covers both build-phase and review-phase discovery"
    verified_date: "2026-03-21"

  pr_guard:
    file: ".claude/hooks/pr-guard.js"
    type: PreToolUse
    H1: "PASS — regex (?:^|[;&|])\\s*gh\\s+pr\\s+create\\b catches real commands and chained (cd proj && gh pr create) but NOT text inside echo args or --body content. Verified T6-T10 (5/5)."
    H2: "PASS — root cause: maintainer should commit directly"
    H3: "PASS — PreToolUse"
    H4: "PASS — paired with: commit directly to main"
    verified_date: "2026-03-22"
    test_run: "2026-03-22 — T6,T7,T8,T9,T10: 5/5 PASS"

  commit_guard:
    file: ".claude/hooks/commit-guard.js"
    type: PreToolUse
    H1: "PASS — regex (?:^|[;&|])\\s*git\\s+commit\\b catches real commands and chained (git add && git commit) but NOT git commit inside echo args. Missing progress file → silent pass. Verified T1-T5 (5/5)."
    H2: "PASS — blocks the git commit itself before it runs (PreToolUse). Root cause: IDD phases enforce quality gates."
    H3: "PASS — PreToolUse. Upgraded from PostToolUse (2026-03-22) to block before commit executes."
    H4: "PASS — reason message lists remaining phases, guiding next steps."
    verified_date: "2026-03-22"
    test_run: "2026-03-22 — T1,T2,T3,T4,T5: 5/5 PASS"

  cascade_check:
    file: ".claude/hooks/cascade-check.js"
    type: PostToolUse
    H1: "PASS — path regex requires exact directory components (e.g. .agents/context/*.yaml). Unrelated edits pass silently."
    H2: "INFO — PostToolUse is advisory (reminder), not blocking. Mirror updates are AI responsibility, not automated. Acceptable: mirrors are human-readable, not machine-critical."
    H3: "PASS — PostToolUse is appropriate for advisory cascades (no irreversible action to prevent)."
    H4: "PASS — message specifies exactly which mirrors to update."
    verified_date: "2026-03-22"

  session_inject:
    file: ".claude/hooks/session-inject.js"
    type: UserPromptSubmit
    H1: "PASS — no-op if progress directory is missing, empty, or has no binding for the current session. Unbound state is internal and never exposed on every user prompt."
    H2: "PASS — anti-compact mechanism: injects session state on every prompt so context compression cannot erase active issue/phase."
    H3: "PASS — UserPromptSubmit is the correct event (fires before AI processes the prompt)."
    H4: "PASS — bound-session output is advisory context, not a constraint. Unbound mutation safety is enforced separately at PreToolUse by session-contract-gate, which allows progress binding writes and read-only inspection."
    verified_date: "2026-07-31"
    resolution_order:
      - "P0: progress file with `session_id` field == current session_id (most authoritative — survives session-map corruption)"
      - "P1: .session-map.json[session_id] → progress file path"
      - "(no auto-bind: if neither matches, exit silently — never guess and never expose internal state to the user)"
    active_definition: "mtime within 24h AND current_phase != 'close' (used only by explicit /harness status, not injected on UserPromptSubmit)"
    opt_out:
      env: "CLAUDE_HARNESS in {off, 0, false, no}"
      file: "<resolved project root or any ancestor>/.codex/no-harness, .claude/no-harness, or .pi/no-harness (presence = opt-out, any content; inherited by descendants)"
    explicit_control: ".claude/commands/harness.md → /harness <status|off|on|bind|unbind>"
    notes:
      - "2026-04-26: P2-singleton auto-binding REMOVED. In multi-session workflows, the previous behavior silently bound new sessions to whatever single active progress file existed, causing cross-session context drift."
      - "2026-04-26: session-map writes are now atomic (tmp + rename) to prevent race-condition corruption when multiple sessions update concurrently."
      - "2026-04-26: AI receives an explicit nudge to write `session_id` into the progress file when bound via P1, strengthening the P0 anchor for resilience."
      - "2026-07-31: unbound UserPromptSubmit exits silently. Binding guidance is available through explicit /harness status, while session-contract-gate preserves mutation safety at the action boundary."

  host_permission_boundary:
    rule: "Repository hooks and messenger child profiles must use no-prompt execution (`approval_policy=never` for Codex, `dontAsk`/plan for Claude). A host Codex sandbox escalation prompt is a separate platform control and cannot be disabled by repository code."
    operator_behavior: "Prefer in-sandbox commands, reuse narrowly approved command prefixes, and batch any unavoidable host escalation into one explicit final verification step. Never describe a host approval prompt as fixed by a child approval profile."
    regression_evidence:
      - ".agents/skills/manage-discord-sessions/tests/discord-gateway.test.mjs — stale managed profiles are replaced by current no-prompt profiles"
      - ".agents/skills/manage-discord-sessions/tests/backend-runner.test.mjs — child command construction pins approval_policy=never and rejects approval UI output"

  deploy_guard:
    file: ".claude/hooks/deploy-guard.js"
    type: PreToolUse
    H1: "PASS — strips quoted strings, skips echo/printf. Verified via test-deploy-guard.cjs."
    H2: "PASS — root cause: AI deploying to prod without approval"
    H3: "PASS — PreToolUse, fires before deploy command"
    H4: "PASS — paired with: approval system (.claude/deploy/approvals.json)"
    coverage: "vercel --prod, gcloud run deploy, gcloud app deploy, gcloud builds submit, gcloud run services update/replace, docker push (GCP registries)"
    verified_date: "2026-04-05"

  git_push_guard:
    file: ".claude/hooks/git-push-guard.js"
    type: PreToolUse
    H1: "PENDING"
    H2: "PASS — blocks force pushes and remote-ref deletion; ordinary non-force, non-deleting pushes are allowed by this guard."
    H3: "PASS — PreToolUse, fires before git push"
    H4: "PASS — destructive remote-ref operations are blocked before execution; session-contract policy still governs remote effects."
    verified_date: "2026-04-05"
  subagent_spawn_guard: "Caps concurrently running subagents via .claude/allow-subagents (maxConcurrent, memory-scaled auto cap, and MemAvailable floor), releasing on PostToolUse/PostToolUseFailure/SubagentStop or 30m stale timeout (docs/guides/claude-user-profile.md)."
