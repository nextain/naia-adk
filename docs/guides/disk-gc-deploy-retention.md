# Disk Free Guard, Deploy Artifact Retention, and Shared Disk GC

This guide documents the shared disk protection and garbage-collection modules in `naia-adk`:

- `scripts/lib/disk-free.mjs` — Platform-independent `fs.statfsSync`-based free-space inspection and `ENOSPC_GUARD` preflight assertion.
- `scripts/lib/deploy-retention.mjs` & `scripts/deploy-retention.mjs` — Preflight disk-space gate and safe post-deploy cleanup for temporary build stages and backup directories.
- `scripts/adk-disk-gc.mjs` — Shared multi-stage automatic disk garbage collector with Stage 3 deploy retention and unresolved critical-space alert escalation.

## 1. Preflight Disk Guard (`scripts/lib/disk-free.mjs`)

- `getDiskFreeBytes(targetPath, options?)`: Walks up to the nearest existing ancestor of `targetPath` and computes `bavail * bsize` via `fs.statfsSync` (no external `df` parsing).
- `assertMinDiskFree(targetPath, minGib = 15, options?)`: Throws an `Error` with `err.code = 'ENOSPC_GUARD'` when free space is below `minGib` GiB.

CLI usage:

```bash
node scripts/deploy-retention.mjs --preflight --path / --min-gib 15
```

Exit codes: `0` (sufficient space), `2` (`ENOSPC_GUARD` threshold breach), `1` (usage/other error).

## 2. Deploy Artifact Retention (`scripts/deploy-retention.mjs`)

```bash
node scripts/deploy-retention.mjs --prune \
  --tmp-root /path/to/deploy/tmp \
  --backup-root /path/to/portal \
  --keep-backups 3 \
  --keep-failed 1 \
  --current-run /path/to/deploy/tmp/deploy-20261207T000000Z-abc123 \
  [--dry-run]
```

Safety guarantees:

- Strict prefix validation (`backup-deploy-`, `deploy-`, `incoming-`); non-matching directories and files are untouched.
- Symlinks and path-escape entries are blocked and reported in `skipped` / `warnings` without dereferencing or deleting targets.
- Inside completed `deploy-*` directories, only rebuildable build subdirectories (`source`, `stage`, `pnpm-store`, `cache`) are removed; logs and manifests (`deploy.log`, `manifest.txt`, `status`) remain intact.
- Only empty `incoming-*` directories are removed.

## 3. Shared Disk GC & Alert Escalation (`scripts/adk-disk-gc.mjs`)

All paths and thresholds are configurable via CLI flags or environment variables (`ADK_WORK_ROOT`, `ADK_DATA_PATH`, `ADK_ROOT_PATH`, `ADK_DISK_GC_CACHE_DIR`, `ADK_DEPLOY_BACKUP_ROOT`, `ADK_DEPLOY_TMP_ROOT`, `ADK_DISK_GC_CRITICAL_GIB`, `ADK_DISK_GC_ALERT_GIB`, `ADK_DISK_GC_NOTIFY_CMD`, `ADK_DISK_GC_NOTIFY_CONFIG`).

- **Stage 3 (`rootPath` free < `--critical-gib`, default `40`)**: Runs deploy artifact retention (when `--backup-root`/`--tmp-root` are provided) and `podman image/volume prune -f` (unless `--skip-podman`).
- **Unresolved Alert (`rootPath` free < `--alert-gib`, default `35` after GC)**:
  - `--dry-run`: Prints stdout report only without modifying files, creating/appending `gc.log`, or dispatching external alerts (`exit 0`).
  - Real run: Dispatches an alert via `--notify-cmd` or `scripts/notify.mjs` and exits with code **`2`** so cron/systemd immediately surfaces the failure.

## 4. Regression Tests

```bash
node --test scripts/lib/deploy-retention.test.mjs scripts/adk-disk-gc.test.mjs
```
