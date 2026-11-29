# `work/` — Workspace General Documents & Session Materials

`work/` is the default workspace directory for non-project general business
documents, drafts, notes, and working session materials. Everything inside
`work/` is gitignored except this `README.md` (`work/*` + `!work/README.md` in
`.gitignore`), so you can store day-to-day documents here without committing
them to the ADK repository.

## Directory Roles

| Directory | Role | Committed? |
|-----------|------|------------|
| `work/` | Default directory for non-project general business documents, drafts, and session materials | Gitignored (except `work/README.md`) |
| `projects/` | Code and collaboration project repositories (submodules or local clones) | Gitignored (except `projects/README.md` and templates) |
| `docs/` | Canonical shared documentation for this repository | Tracked in git |
| `.agents/work/` | Internal agent runtime state, queues, and scratch receipts — never user-facing documents | Gitignored |
