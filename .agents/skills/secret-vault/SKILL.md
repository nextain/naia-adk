---
name: secret-vault
description: Always use when unlocking, editing, re-locking, or syncing an age-encrypted secret vault (`key.age` + plaintext `key/`). Triggers on requests like decrypting key files in `data-private`, adding keys and re-encrypting, checking whether all keys are backed up, sharing keys to another machine, troubleshooting garbled decryption output, or `key.age` unlock/lock. Because passphrases must be entered interactively by a human, Claude must never execute decryption/encryption commands directly—instruct the user to run them in their own real terminal window (Claude Code's `!` lacks a TTY and cannot prompt for passphrases). `status` and `sync` require no passphrase and may be run directly by Claude.
license: Apache-2.0
metadata:
  vault-scheme: "age scrypt (passphrase)"
---

# Secret Vault (age)

## Purpose

Manage a secret vault pattern that avoids tracking plaintext secrets in git by archiving a single directory (`key/`) into a tarball and encrypting it with an **age passphrase (scrypt)** into one committed file (`key.age`). Safely supports repeated unlock -> add/edit keys -> re-lock cycles.

> **Target**: The `data-private` submodule is the standard consumer. Reusable in any repo following the same pattern (`key.age` + gitignored `key/`).

## Core Contracts (Mandatory)

1. **Never commit plaintext.** Keeping only `key/` in `.gitignore` ensures safety.
   Never write decrypted output to **other filenames** such as `key.plain` or `api-key.md`—they bypass `.gitignore` and risk committing plaintext secrets. Always extract strictly into `key/`.
2. **Passphrases must be entered by a human on a real TTY.** Claude must never ask for, receive, or type the passphrase (prevents log/process exposure). Warning: Claude Code's `!` execution has **no real TTY**, so `age` cannot read the passphrase (`/dev/tty is not available`).
   Instruct the user to run passphrase-requiring commands (unlock/lock/verify) **directly in their own terminal window** (not via `!`). Only passphrase-free checks can be run non-interactively.
3. **Only `key.age` is committed.** Verify with `git status` after locking.

## Prerequisites (if `age` is not installed, one-time)

On immutable OSes (e.g., Bazzite) where system `age` is absent, install it in your home directory:

```bash
go install filippo.io/age/cmd/age@latest    # installs to Go bin directory
# or: cargo install rage (Rust-compatible age implementation; use `rage -d`)
```

Add the Go bin directory to `PATH` so `age` works directly in the examples below:
`export PATH="$(go env GOBIN 2>/dev/null || echo "$(go env GOPATH)/bin"):$PATH"`.
If not on `PATH`, invoke `age` using its full Go bin path.

## Command Summary (`scripts/vault.sh`)

| Command | Passphrase | Purpose |
|---------|------------|---------|
| `init` | No | Initialize vault structure in a new repo (`.gitignore` + `key/`) |
| `status` | No | Check backup staleness: leftover temp files, plaintext newer than vault, uncommitted/unpushed changes. **Start here when asked "Are all keys backed up?"** |
| `sync [msg]` | No | Commit `key.age` only + `pull --rebase` + `push` (aborts if plaintext is staged) |
| `unlock` / `list` | Yes | Extract / list archive contents |
| `verify` | Yes | List files with modification timestamps — verify `lock` captured the latest plaintext |
| `lock` | Yes | Re-encrypt + verify by test-decrypting before replacing `key.age` |

Claude should proceed in order: `status` -> (prompt user to `lock` if needed) -> `sync`.

## Workflow

### Step 0 — Initialize Vault in a New Repo (`init`, one-time)

Works identically for personal or organization repos:

```bash
bash <skill>/scripts/vault.sh init   # adds key/ to .gitignore and creates key/
# place secrets in key/ -> user runs lock -> sync
```

Override file/directory names via environment variables: `VAULT=secrets.age PLAIN_DIR=secrets`.

### Step 1 — Unlock

`key.age` is an **encrypted tar archive** containing multiple files. Dumping it directly to the terminal looks "garbled" because it is binary—this is normal. Always pipe into `tar x` or write to a file.

Instruct the user to run in their own terminal:

```bash
! age -d key.age | tar x        # restores plaintext key/ directory (gitignored)
```

Or via the helper script:

```bash
! bash <skill>/scripts/vault.sh unlock
```

To preview contents without extracting: `! age -d key.age | tar t`

### Step 2 — Add / Edit Keys

Add or edit files inside `key/` using your editor. Follow existing naming conventions (`*-key.env`, `*.env.local`, `*.txt`, certificate subfolders, etc.).

### Step 3 — Re-lock

Archive and re-encrypt `key/` to replace `key.age`. To keep the same password, **enter the same passphrase** when prompted (`age` prompts twice for confirmation).

```bash
! bash <skill>/scripts/vault.sh lock
# internal: tar c key | age -p -a > tmp -> test-decrypt verification -> replaces key.age only on success
```

Manual equivalent without the script:

```bash
! tar c key | age -p -a > key.age.new \
  && age -d key.age.new | tar t >/dev/null \
  && mv key.age.new key.age        # replace only after verification succeeds
```

### Step 4 — Commit & Online Backup (`sync`)

No passphrase required — Claude can run this directly:

```bash
bash <skill>/scripts/vault.sh sync "chore(vault): update <added-key>"
# internal: stages/commits key.age only (aborts if other files are staged) -> pull --rebase -> push
```

Manual equivalent: `git add key.age && git commit && git pull --rebase && git push`.
If another machine pushed first, `rebase` resolves it automatically (no conflict with non-vault files; if `key.age` itself diverged on both sides, re-lock from the authoritative plaintext copy).

### Step 5 — Verify (`status` / `verify`)

- `vault.sh status` (no passphrase): checks leftover temp files, plaintext newer than `key.age`, uncommitted changes, and unpushed commits.
- If a `lock` may have been interrupted, have the user run `vault.sh verify` to inspect per-file modification timestamps and confirm the latest edits are inside the vault.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Decrypted file looks garbled in editor | Opened a binary tar archive as text | Inspect with `tar tf <file>`, extract properly with `tar x` |
| `refusing to output binary to the terminal` | `age` blocks binary stdout to a TTY | Pipe to `\| tar x` or redirect with `> <file>` |
| `too many INPUT arguments` | Extra tokens after redirect (e.g., `> tar x key/`) parsed as `age` args | Use a pipe (`\| tar x`). Only one filename may follow `>` |
| `key.age` truncated to 0 bytes (working tree) | Bad redirect overwrote the source file | If uncommitted, restore HEAD with `git restore key.age` (plaintext `key/` is untouched, so no data loss) |
| Plaintext appears in `git status` | Saved outside `key/` | Delete the stray file and use only gitignored `key/` |
| `key.age.new` or `.vault.*.age` left at 0 bytes | `lock` was aborted at the passphrase prompt | Delete leftover temp files. **`key.age` may still hold older contents** — check timestamps with `verify` and re-lock if needed |
| Push fails with `[rejected] (fetch first)` | Another machine/clone pushed first | `sync` handles this automatically (`pull --rebase` then push); no conflict with non-vault commits |

## Key Files

| File | Purpose |
|------|---------|
| `scripts/vault.sh` | Wrapper for `unlock` / `list` / `lock` / `status` / `sync` / `verify` (interactive passphrase) |
| `<repo>/key.age` | The sole committed encrypted file (`age` scrypt) |
| `<repo>/key/` | Decrypted plaintext directory — must be in `.gitignore`, never commit |

## Notes

- This skill exists identically in **naia-adk (base SoT)** and **alpha-adk**. When updating rules, edit in base (`naia-adk`) and propagate to forks.
- The vault uses `age` passphrase (scrypt), not public-key recipients. Lost passphrases cannot be recovered—store them safely.

## Windows PowerShell recovery

Do **not** use `age -d key.age | tar x` in Windows PowerShell. Native-command piping can corrupt the binary TAR stream. Write the decrypted TAR directly to a temporary file with `age -o`, then extract only the required files.

For the Discord runtime, run this in the user's own interactive PowerShell terminal so `age` can ask for the passphrase:

```powershell
cd D:\alpha-adk\data-private
age -d -o key.discord-recovery.tar key.age
tar.exe -xf key.discord-recovery.tar key/discord.env key/discord-alpha.env
Remove-Item -LiteralPath .\key.discord-recovery.tar
```

The full archive may contain historical filenames that Windows cannot create; do not extract it wholesale when only Discord credentials are needed. Confirm that both `key/discord.env` and `key/discord-alpha.env` exist before starting the runtime. Never print their values.
