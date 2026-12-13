# Naia ADK

Public, forkable governance baseline for solo-developer AI infrastructure. Individuals fork directly; organizations keep a separate organization-family fork. Two possible lineages, not one required chain.

## Repository Index

- Evidence-first review: `docs/guides/evidence-first-review.md`, `docs/guides/evidence-first-review.en.md`
- Engineering playbooks: `docs/guides/engineering-playbooks.md`, `docs/guides/engineering-playbooks.en.md`
- PQC-first development security policy: `docs/guides/pqc-security-policy.md`, `docs/guides/pqc-security-policy.en.md`

## Mandatory Reads

Read these before acting in this repository. Pull any other atom on demand with node scripts/ctx-load.mjs list, get <id>, or match.

1. `.agents/context/atoms/boot-core.json`
2. `.agents/context/project-index.yaml`

## Context Routing

Load only the atoms matched for the current tool, path, or prompt via `scripts/ctx-load.mjs`. Before acting inside a nested project, read that project's own entrypoint; a parent workspace never substitutes for nested rules.

Durable repository rules belong in `.agents/context/`; per-work evidence and handoff state belong in `.agents/progress/`.

## Session Boundaries

These shared entrypoints are repository indexes. They hold no work goal, issue state, plan, claim, or artifact wording.

An unbound session may edit ordinary reversible files inside its resolved project boundary and run routine local commands such as inspection, tests, builds, and non-destructive git work. Governance files, these shared entrypoints, deletion, destructive or remote commands, and external effects need one explicit local contract in `.agents/session-contracts/`.

## Safety Boundaries

Follow `.agents/context/atoms/boot-core.json` for authorization, destructive actions, external communication, secrets, validation, and lifecycle rules. Concurrent contracts must declare non-overlapping `target_ownership` paths.

## Mirrors

`AGENTS.md` is canonical and stays under 2,800 bytes. `CLAUDE.md` and `GEMINI.md` are the one-line import `@AGENTS.md`, so tools that attach both files do not pay for the text twice. Validate with `node .claude/hooks/sync-entry-points.js --check`.
