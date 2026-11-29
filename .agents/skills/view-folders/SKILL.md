---
name: view-folders
description: Attaches or detaches external data folders as sources on the workspace dashboard. Always use on requests like "show this folder on the dashboard", "remove data folder", "register data folder", or "view folders".
---

# view-folders

## Purpose

Register or unregister external data folders as read-only sources (`data:<id>`) in the workspace dashboard's document view.
Configuration is stored locally in `<workspace-root>/.agents/work/view-folders.json` and is not committed to the repository.

## CLI Tool

Use the `node scripts/view-folders.mjs` script (supports the common flag `--root <workspace-root>`).

### 1. List Registered Folders
```bash
node scripts/view-folders.mjs list
```
Displays registered data folders (`id`, label, path, and tab).

### 2. Add a Folder
```bash
node scripts/view-folders.mjs add --id <id> --label <label> --path <path> [--tab <common|brand|developer>]
```
- `--id`: lowercase letters, digits, and hyphens (`-`), 1-40 characters. Must be unique. (Becomes source id `data:<id>`.)
- `--label`: Display name shown in the dashboard tree.
- `--path`: Absolute path or a path starting with `~/`.
- `--tab`: `common` | `brand` | `developer` (default: `common`).

**Safety Rules (Prohibitions 1-3):**
- Prohibition 1: Home directory, workspace root, temp directory (`os.tmpdir()`), XDG runtime directory, secret-value directories, and any parent of those (such as `/`) are rejected.
- Prohibition 2: Folders without a marker file (`.naia-view`) must resolve to a real path inside the home directory with no hidden path segments (such as `.local` or `.ssh`). The marker file is placed by the folder owner, never created by this tool.
- Prohibition 3: Paths containing segments named `data-private`, `.git`, or `node_modules` are rejected.
- On add, top-level entry names are printed so you can verify what is being attached.

### 3. Remove a Folder
```bash
node scripts/view-folders.mjs remove --id <id>
```
Removes the data folder with the given `id` from the list. Files inside the folder are not deleted.
