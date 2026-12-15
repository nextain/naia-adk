**English** | [한국어](README.ko.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [Français](README.fr.md) | [Deutsch](README.de.md) | [Русский](README.ru.md) | [Español](README.es.md) | [العربية](README.ar.md) | [हिन्दी](README.hi.md) | [বাংলা](README.bn.md) | [Português](README.pt.md) | [Bahasa Indonesia](README.id.md) | [Tiếng Việt](README.vi.md)

# Naia ADK

**A pre-arranged workspace scaffold for AI coding agents to work in.**

When you use AI coding tools like Claude Code or Codex, every tool keeps its rule
files in a different place, and questions like "can this document be published?"
or "where do skills go?" get answered ad hoc. Naia ADK lays out that skeleton in
advance. Just as you set up a dev environment on a new laptop, it hands an AI
agent a tidy desk to start from. It also ships a dashboard so you can see the
workspace state at a glance.

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

## 1-Line Quickstart

Verify the local harness in under 3 seconds (offline, zero dependencies, zero global config changes):

```bash
node scripts/quickstart.mjs --demo
```

This checks prerequisites (`Node >= 22`, `git`), scaffolds an isolated sandbox (`tier-profile.example.json`, `ORIGIN.md`, `format: v2` brief), and runs deterministic smoke checks against `scripts/pipeline/pipeline-core.mjs` and `.agents/hooks/policies/mail-command-classifier.cjs`. Pass `--dir <path>` to keep the scaffolded sandbox on disk, or `--check` to verify without writing files.

**Canonical Governance & Architecture Docs:**
- [PRINCIPLES.md](PRINCIPLES.md) ([한국어](PRINCIPLES.ko.md)) — 6 foundational principles, mandatory post-integration adversarial audit, Permanent vs. Transitional HITL, design loop-breakers, and evidence axioms.
- [ARCHITECTURE.md](ARCHITECTURE.md) ([한국어](ARCHITECTURE.ko.md)) — SDD × DDD orthogonal context map, blind adversarial review & `Spec-back` loop, unified `/work` ledger & 3-layer `WorkerPanel`, and OSS vs. instance boundary.

## Up and running in 5 minutes

You need **Node 22+** and **pnpm 9+**.

```bash
pnpm install    # install workspace dependencies
pnpm dev        # run the API server (:3141) and dashboard (:3142) together
```

Open `http://localhost:3142` in your browser to see the dashboard. Three things
are visible right away:

- **Workspace** — projects and submodules, the file tree, and each item's
  disclosure level.
- **Skills catalog** — the list of skills registered in this workspace, and their
  content.
- **Settings / monitoring** — server config, client status, data directories.

The dashboard forwards only the docs view's `/api/portal` requests to the API server on port 3141. To run
just one of them, use `pnpm dev:server` (→ 3141) or `pnpm dev:dashboard`
(→ 3142). The launcher scripts `./start.sh` (Linux/macOS) and `start.bat`
(Windows) both run `pnpm dev`. The server CLI accepts `--port`, `--host`, and
`--root`; for example, point it at another workspace with
`pnpm serve -- --root /path/to/workspace`.

## What's inside

### The workspace scaffold

It gives an AI agent a set of directories with fixed places for everything, so it
can start working immediately. Rules and context live in `.agents/` (English,
JSON/YAML) as the single source of truth. Skills, data, general working
documents (`work/`), and project repositories (`projects/`) all have designated
locations, so the workspace looks the same no matter which tool opens it.

### Dashboard and API

A Next.js dashboard manages the workspace visually, backed by a Fastify API
server. The **Docs** (`/docs`) and **Work** tabs in the top navigation show shared
company documents and the collaboration board in one place, and
`pnpm adk:setup -- --company <repo-url>` sets up company docs and project
repositories in one step. For setup and usage details, see the
[Onboarding Guide](docs/guides/onboarding.en.md)
([한국어](docs/guides/onboarding.ko.md)).
See the [development documentation writing guide](docs/guides/dev-docs-writing.en.md)
for documenting architecture, contracts, and implementation evidence.
The API exposes workspace metadata (`/api/workspace`), the skill catalog
(`/api/skills`), the company docs portal (`/api/portal`), and a WebSocket that
streams file-change events (`/api/ws`). Thanks to this API, programs other than the
dashboard can reach the workspace too.

### Skill system

Repeated tasks are bundled into reusable skills. Each skill is defined by a single
`SKILL.md`, and the API server scans `skills/` to build the catalog. If even one
skill violates the format, the whole catalog throws an error (fail-closed): rather
than silently dropping the broken skill and serving the rest, the operator is made
to fix it on the spot. It's a deliberate choice to prevent shipping an
incomplete catalog by accident.

### What is in the skill tree today

The skills fall into four groups. So that a session does not have to reread
every `SKILL.md` to find out what exists, `.agents/context/skills-index.yaml`
carries one line per skill saying what it does and when to reach for it. The
list below is that index's table of contents.

**Documents and outward work** — things a person will read.
`doc-coauthoring` (specs and design documents), `proposal-writing`, `read-doc`,
`translate-doc`, `press-release`, `weekly-report`, `document-generation` (branded
PDFs and digital signatures), `copyright-reg` (copyright registration filings),
`patent-draft` and `patent-pipeline` (patent specifications), `youtube-upload`
(video and subtitles).

**Running the workspace** — the hands that touch the repository itself.
`project-create`, `project-migration`, `merge-worktree`, `migrate-ctx`,
`session-resume`, `sync-upstream` (upstream sync), `manage-skills`, and
`secret-vault` for the encrypted secret vault.

**Verification gates** — the places that ask for evidence instead of a claim.
`verify-implementation`, `verify-contract-conformance`,
`verify-request-contract`, `verify-product-preservation`,
`verify-benchmark-contract`, `verify-review-gate`, `verify-build` (does it
actually build), `verify-conflict-markers` (are conflict markers left behind),
`verify-i18n` and
`verify-hardcoded-strings` (are the strings where they belong), `webapp-testing`,
and `review-pass` for adversarial review.

**Operations and experiments** — work that reaches outside or handles models.
`manage-discord-sessions` for the Discord gateway, `channel-management`,
`service-management` (uptime, cost, incidents), `web-monitoring`, `email`, `sms`,
`upstream-pr-review` (a floor before anything goes to an OSS maintainer),
`payroll`, and `finetune-persona` for character LoRA training.

Start a new skill from `.agents/skills/SKILL_TEMPLATE.md`, and add its line to the index once
it exists. When the index drifts from the tree, the next session rebuilds a
skill it already had.

### Rules and minimum governance

Even a workspace you use alone needs some minimal rules the moment AI and
automation touch it. Naia ADK separates `read`, `write`, `execute`, and `publish`
as distinct concerns, and attaches a disclosure level to each document.
Hard-to-undo actions — production changes, secret handling, public-facing
claims — are split off from ordinary local edits and routed through approval
gates.

Disclosure has four levels. `public` is safe to ship as-is to a public site or
open-source repo; `controlled` can be shared externally after review; `internal`
stays inside the workspace; `confidential` covers sensitive material like
contracts, credentials, and personal data. Credentials usually live outside git,
but by level they are still `confidential`.

> **The session-contract gate is active in a marker-free checkout.** An unbound
> session may perform policy-approved routine local work such as inspection,
> `npm test`, builds, `mkdir`, and ordinary non-destructive Git stage/commit.
> Governance and host-policy files, shared entrypoints, session contracts and
> registry authority, deletion, destructive or remote commands, outbound effects,
> and production changes still require a contract. This is a repository-hook
> governance check; it is not an operating-system sandbox and does not guarantee
> commands launched outside the hooks. See `.agents/context/agents-rules.json` and
> `.agents/context/harness.yaml` for the policy. A `.codex/no-harness`,
> `.claude/no-harness`, or `.pi/no-harness` marker at the project root or any
> ancestor is inherited by descendant checkouts. This candidate connects the
> session-contract hook to Codex and Claude; it does not claim a Pi session-contract
> adapter.

### Where secrets live

You cannot commit API keys and certificates to git. But keeping them only on
each laptop means they vanish when the machine changes, and nobody can say who
holds what. Naia ADK threads that needle by committing **exactly one file**: the
folder of secrets, archived and encrypted. The decrypted contents are never seen
by git at all.

Concretely, the `key/` folder is tarred and encrypted with
[age](https://github.com/FiloSottile/age) into a single `key.age`. `key/` is in
`.gitignore`, so it cannot be committed by accident. The only thing that ever
lands in a commit is `key.age`.

A person types the passphrase. The AI neither receives it nor enters it on
anyone's behalf. So opening and sealing the vault happen in the user's own
terminal, while the checks and the backup — which need no passphrase — can be
delegated. That boundary is drawn command by command inside the skill.

```bash
bash .agents/skills/secret-vault/scripts/vault.sh init     # create a vault in a new repo
bash .agents/skills/secret-vault/scripts/vault.sh unlock   # open it (passphrase)
bash .agents/skills/secret-vault/scripts/vault.sh lock     # seal it again (passphrase)
bash .agents/skills/secret-vault/scripts/vault.sh status   # is the backup current?
bash .agents/skills/secret-vault/scripts/vault.sh sync     # commit key.age and push
```

`status` exists because the mistakes have a fixed shape. You add a key and
forget to seal it, or you seal it and forget to push, or a temporary file is
left behind. `status` looks for all three at once. When someone asks whether the
keys are backed up, answer with that command rather than from memory.

`lock` writes the new ciphertext, **decrypts it again to check**, and only then
replaces the old file — so a half-finished seal never leaves a broken vault.

The pattern's standard consumer is a private repository such as `data-private`,
but any repository with a `key.age` and a gitignored `key/` can use it. Override
`VAULT` and `PLAIN_DIR` to rename either side.

### LLM adapter (naia-anyllm)

For features that need to reach an LLM, the `naia-anyllm` adapter is built in. It
connects through the [any-llm](https://github.com/nextain/any-llm) gateway, or
directly to providers such as OpenAI, Anthropic, and Google. The default is a
Naia account: put a key issued at [naia.nextain.io](https://naia.nextain.io) in
the `NAIA_KEY` environment variable and you can use your account credits right
away. Without a key, it raises an error before any paid call. To switch providers
or models, copy
[`.agents/context/llm-config.yaml.example`](.agents/context/llm-config.yaml.example),
and keep API keys in environment variables or the operating system's keystore,
not in the config file. `naia-settings/llm.json` records only
`apiKeyRef: "NAIA_KEY"`, never the key value. If a personal fork needs long-term
backup, use the age-encrypted vault in `data-private/key/` (see
[`.env.example`](.env.example)).

For listing supported models and current prices, and for translating long PDFs,
use the `translate-doc` skill. Model and price lookups work without a key;
translation shows the estimated cost first and can resume from where it stopped.

## Why it's built this way

### The format is the contract

The heart of Naia ADK is not a particular tool but a **format**. The directory
layout (`.agents/`, `skills/`, `work/`, `projects/`, `data-*/`) and the file schemas
(`agents-rules.json`, `SKILL.md`) are a fixed agreement, and any tool that can
read that agreement can consume the same workspace. Claude Code, Codex, opencode,
naia-agent, agy, and muse each read the same workspace without embedding one
another's code.
So you can swap tools or mix several, and the workspace keeps working.

The rule enforcement itself is tool-agnostic too. A host-neutral core
(`.agents/hooks/core/`) and policies (`.agents/hooks/policies/`) drive both the
Claude Code hooks and the pi extension with the same rules.

### A personal base before it grows into a team

Naia ADK is strictly single-user, for personal use. Company org charts, tenant
rules, and delegated approval chains belong to a higher layer. What it does give
you is a single place to write down context discipline before the workspace grows
to team or company scale.

For team collaboration and shared knowledge, you can choose the optional
organization-family lineage represented by
[Naia Business ADK](https://nextain.io/adk). It adds asset, process, and
permission governance, team ownership, and delegated approvals.

### Fork lineages

Naia ADK is meant to be forked into your own workspace. Individuals may fork
`naia-adk` directly. An organization may choose a separate organization-family
lineage such as `naia-business-adk` for company and member workspaces. A single
fixed chain is not required for every user.

```
naia-adk                  ← public personal base (Apache 2.0)
  └── {user}-adk          ← direct personal fork

naia-business-adk         ← optional organization lineage
  └── {org}-adk            ← org fork: company data + business submodules
        └── {member}-adk    ← member workspace derived from the organization
```

Nextain's internal lineage is a separate operating example. A public user may
keep a direct personal fork and name it `{user}-adk` with the account name.

If you need a project/team baseline, you can choose
[naia-pj-adk](https://github.com/nextain/naia-pj-adk) as a separate baseline. PJ is
an adapter baseline for multi-project context drift, call cost, and Discord
operation boundaries. Personal-fork tailoring and team roles/working-hours rules
are separate concerns. Helping organize and trace that work is a design goal of
this structure, not a measured guarantee of cost savings or shorter work time. The
PJ baseline is not the parent repository of a personal fork. `naia-business-adk`,
for when you need organizational collaboration, is optional.

## Structure

The repository divides into runtime code (`packages/`), rules and context
(`.agents/`), skills (`skills/`, `.agents/skills/`), canonical documentation
(`docs/`), and the workspace/data directories each fork fills in.

| Directory | Purpose |
|-----------|---------|
| `.agents/` | Rules and context (English, JSON/YAML) — single source of truth |
| `.claude/` | Claude Code config, hooks, skill symlinks |
| `skills/` | Operational/runtime skills (served by the dashboard API) |
| `scripts/` | Utility scripts |
| `templates/` | Document templates |
| `docs/` | Canonical shared documentation, architecture docs, design specs |
| `packages/` | Runtime packages (pnpm workspace) |
| `config/` | Example worker-tier profiles and deploy config |

### Runtime packages (packages/, 12 of them)

Three are actual running programs; the rest are thin packages that define formats
and specs.

- `core` — the engine that parses the workspace and skills.
- `server` — the Fastify REST/WebSocket API.
- `dashboard` — the Next.js dashboard UI.
- `skill-spec` — the tool-agnostic skill format contract (`SkillDescriptor`,
  `SkillLoader`).
- `skills-builtin` — the generic skills catalog.
- `openclaw-compat` — a tool that migrates OpenClaw skills into the naia format.
- `persona` — the system-prompt convention spec.
- `process` — the workflow pattern spec (review → decide → execute, issue-driven
  development, and so on).
- `naia-anyllm` — the any-llm gateway / direct-provider LLM adapter.
- `artifacts-spec` — the standard schema for permission (RBAC) and development
  lifecycle (SDLC) artifacts. It defines 15 artifact types as JSON Schema and
  specifies, for each, whether the instance is git-tracked or session-scoped.
- `ax-messenger` — the Matrix messenger relay/admin package (AI relay, ledger,
  and providers over `matrix-js-sdk`).
- `benchmark-contract` — permanent benchmark and governance evidence contracts
  shared by `naia-adk` and `naia-agent`.

### Worker tiers and reviewer overrides

Roles and models are configured separately — no model version is baked into the
architecture.

- `config/tier-profile.example.json` (`tier-profile/v1`) is a model-agnostic
  4-tier worker profile. Tiers describe *roles* (light checks, design and
  implementation, role sessions, independent review); each tier's candidates
  bind a CLI and model separately, so swapping a model never changes the role
  structure.
- Approval-gate reviewer overrides live in the instance's
  `.claude/deploy/config.json` as `review_models` (reviewer id → exact model,
  minimum effort, runner). They apply only after `CFG-` approval; without an
  approved config the code defaults apply. Runners include `agy`, `muse`,
  `codex`, and `claude`. See the
  [approval plan gate guide](docs/guides/approval-plan-gate.en.md).
- `naia-settings/review.json` holds the cross-repo review panel and model tier
  policy consumed by the `review-pass` skill and `naia-agent`.

### Data directories (gitignored, filled per fork)

These directories never get committed (only their `README.md` files are tracked). Whoever forks the repo fills in their own data.

| Directory | Scope | Content |
|-----------|-------|---------|
| `data-company/` | Company | Company-wide docs, shared resources |
| `data-teams/` | Team | Team documents (strategy, accounting, etc.) |
| `data-private/` | Personal | Personal data, env files, private docs |
| `work/` | Workspace | Default folder for non-project general business documents, drafts, and session materials (distinct from `.agents/work/` internal runtime state) |
| `projects/` | Personal / Team | Code and collaboration project repositories (submodules/clones) |

### Two skill trees

Skills live in two places, consumed by different parties.

- `.agents/skills/` — AI-assist and workflow skills. Claude Code uses them via the
  `.claude/skills/` symlink. Includes review (`review-pass`), verification
  (`verify-implementation`), worktree merge (`merge-worktree`), document
  extraction (`read-doc`), business skills like patent/copyright/payroll, and
  others such as `finetune-persona`, `secret-vault`, and `youtube-upload`.
- `skills/` — operational/runtime skills. The API server scans
  `skills/**/SKILL.md` and serves them to the dashboard. These include email/SMS/
  notification sending, channel management, service and web monitoring, and
  document generation; `skills/business/` holds org skills such as
  `press-release`.

The most accurate list is the skill catalog in the dashboard. A text table is in
the [skill index](.agents/context/skills-index.yaml).

## Getting started

### Personal

1. Fork `naia-adk` into your own account (private if you can).
2. Clone it: `git clone https://github.com/YOUR-USER/your-adk.git && cd your-adk`
3. Add the upstream: `git remote add upstream https://github.com/nextain/naia-adk.git`
4. Create data directories: `mkdir -p data-private projects`
5. Add projects, configure `.agents/`, and start working.
6. If you use Naia account resources, set `NAIA_KEY` as an environment variable.
7. Sync periodically: `git fetch upstream && git merge upstream/main`

### Company

1. [Contact us](https://nextain.io/contact) for access to `naia-business-adk`.
2. Fork `naia-business-adk` privately into your org account, then clone it.
3. Add the upstream: `git remote add upstream https://github.com/nextain/naia-business-adk.git`
4. Fill in company data and project submodules: `mkdir -p data-company projects`,
   `git submodule add <repo> projects/<name>`
5. Each member forks the org ADK again as their personal workspace.

### Naia Shell integration (optional)

If you use the [Naia Shell](https://github.com/nextain/naia-shell) desktop & web app, point
its workspace path at your ADK directory. Skills and data are served over the API.

## Contributing

Write issues, PRs, and discussions in whatever language you're comfortable with;
AI mediates the communication. Just keep the git record (commits, context, shared
artifacts) in English. For the full process and rules, see
[CONTRIBUTING.md](CONTRIBUTING.md). Development defaults to issue-driven
development; the detailed flow lives in [AGENTS.md](AGENTS.md), the
[work index](.agents/context/ai-work-index.yaml), the
[skill index](.agents/context/skills-index.yaml), and
[`.agents/workflows/`](.agents/workflows/).

## Roadmap

The following is planned, not a feature that works today.

- **Knowledge atoms** — today's context is file-based, so finding one piece of
  information means loading the whole file and wasting tokens. The idea is to
  break context into the smallest meaningful units, link them with tags, and pull
  out only the exact piece you need. Access would go through the CLI or MCP so it
  stays tool-agnostic.

## License & Patent Notice

- **Code (`Apache-2.0`):** Licensed under the [Apache License 2.0 (`Apache-2.0`)](LICENSE). Free to use, modify, and distribute—including for commercial purposes, paid hosted or managed services (SaaS), and organizations of any size. Section 3 of the Apache License 2.0 includes a patent license for the code contained in this repository.
- **Patents:** [`PATENTS.md`](PATENTS.md) explains the claim boundary split, lists Nextain's patent applications, and grants an additional conditional patent covenant (beyond the scope already licensed under Section 3 of the Apache License 2.0) for individuals, non-profits, and conforming Naia ecosystem developers. That additional covenant does not cover practicing a Listed Patent through a method or module not contained in this repository in paid hosted services for third parties, closed/OEM products, or enterprise-wide deployments meeting or exceeding the revenue or seat thresholds in [`PATENTS.md`](PATENTS.md) Section 2; see [`PATENTS.md`](PATENTS.md) Sections 2 and 3.
- **Commercial:** [`LICENSE-COMMERCIAL.md`](LICENSE-COMMERCIAL.md) covers proprietary Nextain Tier-2 modules and cloud pipelines not published in this repository, commercial patent licenses for methods not contained here, and enterprise support and indemnification.
- **Contributing:** see [`CONTRIBUTING.md`](CONTRIBUTING.md). Pull requests are accepted under [`CLA.md`](CLA.md) (or [`CLA-CORPORATE.md`](CLA-CORPORATE.md) for corporate contributions).

## Naia Ecosystem

- **naia-shell** — [github.com/nextain/naia-shell](https://github.com/nextain/naia-shell) (desktop & web shell client)
- **naia-agent** — [github.com/nextain/naia-agent](https://github.com/nextain/naia-agent) (agent runtime & tool orchestration)
- **naia-memory** — [github.com/nextain/naia-memory](https://github.com/nextain/naia-memory) (persistent agent memory)
- **naia-kb-compiler** — [github.com/nextain/naia-kb-compiler](https://github.com/nextain/naia-kb-compiler) (knowledge-base compiler for structured context)
- **Nextain** — [nextain.io](https://nextain.io)
- **Naia** — [naia.nextain.io](https://naia.nextain.io)
