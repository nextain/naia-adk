---
name: workspace-start
description: Always use first when a human starts working in this workspace. On prompts like "let's start", "start today's work", "set up", "onboarding", "open the dashboard", "pull latest", or the first task request of a session, the AI handles company linking, pulling latest changes, and starting the dashboard automatically, then reports the URL. Never make the human type commands.
argument-hint: "[company-docs-repo-url]"
---

# Workspace Start

## Purpose

The human works by talking with the AI. Setup, pulling the latest content, and launching the dashboard are handled by the AI. This skill defines that exact sequence. At the end, the human receives only a single browser URL and the first document to read.

## Sequence

### 1. Verify Top-Level Directory

Confirm that the current directory contains `AGENTS.md` and `package.json`, and that `package.json` defines an `adk:setup` script. If launched from inside `projects/`, tell the human in one line to restart from the top-level workspace directory.

### 2. Check Required Tools

Check `git --version`, `node -v` (22+), and `pnpm -v` (9+). Run each of the three commands separately—do not chain them with `&&` or append anything else, because `.claude/settings.json` pre-approves them only in this exact form. If anything is missing, state what needs to be installed and ask the human for permission before running any install command. Never install anything on the system without explicit human approval.

### 3. Connect Company Repository

If no `data-company/*/adk-company.json` exists, company docs have not been fetched yet. Check for the file using the Glob tool, not a shell command.

1. Ask the human for the company documentation repository URL (skip if already provided as an argument).
2. Run `pnpm install`.
3. Run `pnpm adk:setup -- --company <url>`.
4. If cloning/fetching fails (e.g., missing permissions), report the one-line error along with whom to ask and what permission is needed.

### 4. Pull Latest

If the company repository is already connected, run `pnpm adk:setup -- --pull`. If any repo is skipped due to local modifications, briefly report the repo name and reason. Never force-reset or overwrite skipped repositories.

### 5. Launch Dashboard

1. Run `curl -sI http://localhost:3142/docs` to check whether `/docs` responds.
2. If it responds, verify that the running dashboard belongs to this workspace (another folder's dashboard may be occupying the same port):
   1. Run `pwd -P` to get the real path of the current directory.
   2. Compare it against the `root` field returned by `curl -s http://localhost:3142/api/portal/workspace`.
   3. If that response is not JSON (older version or a different program), compare against `root` from `curl -s http://localhost:3141/api/health`.
   4. If it matches, the dashboard is already running—do not start a second instance.
   5. If it does not match or cannot be verified, do not start a new instance and do not stop the existing one. Inform the human in one line, e.g.: "Port 3142 is running a dashboard from another workspace (`<root>`). I left it running—please close it first if you want to view this workspace's dashboard."
3. If it does not respond, run `./start.sh` (or `start.bat` on Windows) in the background from the top-level directory. Do not append `&` or output redirection—use the tool's native background execution feature.
4. Wait up to 1 minute for `/docs` to respond, then verify workspace ownership using step 2.
5. If another program occupies port 3141 or 3142, do not kill it. Run `ss -ltnpH "sport = :<port>"` and simply report which program is using the port.

### 6. Report to the Human

Report only three concise items (if step 5 found another workspace's dashboard, replace the URL with that one-line notice):

- Dashboard URL `http://localhost:3142/docs`, noting that progress can be viewed under the "Tasks" tab.
- For first-time users, the first document to read: the first file alphabetically inside the first folder listed in `adk-company.json`'s `docs.include`, reported by its exact filename.
- "What would you like to work on?"

Do not dump command lists or verbose setup logs.

## Pre-Approved Commands

To avoid prompting the human under default permissions, `.claude/settings.json` pre-approves only these exact command shapes. Use them verbatim when performing these checks:

- `git --version`, `node -v`, `pnpm -v`, `pwd -P`
- `pnpm install`
- `pnpm adk:setup -- --company <url>`, `pnpm adk:setup -- --pull`
- `./start.sh`
- `curl -sI http://localhost:3142/docs`
- `curl -s http://localhost:3142/api/portal/workspace`, `curl -s http://localhost:3141/api/health`
- `ss -ltnpH "sport = :<port>"`

## Working Model Afterward

- Tasks requested verbally by the human are executed by the AI following company procedures. Work for other machines or other AIs is placed into the task queue.
- When a human decision is needed, the AI documents it and requests confirmation. Requests appear in the "Needs Review" section of the Tasks tab.
