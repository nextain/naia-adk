import fs from 'node:fs';
import path from 'node:path';

export const BACKUP_PREFIX = 'backup-deploy-';
export const DEPLOY_RUN_PREFIX = 'deploy-';
export const INCOMING_PREFIX = 'incoming-';
export const DEPLOY_EPHEMERAL_SUBDIRS = ['source', 'stage', 'pnpm-store', 'cache'];

function isSafeEntryName(name, prefix) {
  if (typeof name !== 'string' || !name.startsWith(prefix)) return false;
  if (name.length <= prefix.length) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    return false;
  }
  return true;
}

function isInsideRoot(realRoot, candidatePath) {
  const normalized = path.resolve(candidatePath);
  return (
    path.dirname(normalized) === realRoot &&
    normalized.startsWith(`${realRoot}${path.sep}`)
  );
}

function inspectChildDir(realRoot, name, prefix) {
  if (!isSafeEntryName(name, prefix)) {
    return { kind: 'ignore' };
  }
  const fullPath = path.join(realRoot, name);
  if (!isInsideRoot(realRoot, fullPath)) {
    return { kind: 'skip', name, path: fullPath, reason: 'path-escape' };
  }
  let lst;
  try {
    lst = fs.lstatSync(fullPath);
  } catch (err) {
    return { kind: 'skip', name, path: fullPath, reason: `lstat-failed:${err.code || err.message}` };
  }
  if (lst.isSymbolicLink()) {
    return { kind: 'skip', name, path: fullPath, reason: 'symlink' };
  }
  if (!lst.isDirectory()) {
    return { kind: 'skip', name, path: fullPath, reason: 'not-directory' };
  }
  return {
    kind: 'dir',
    name,
    path: fullPath,
    mtimeMs: lst.mtimeMs,
  };
}

function pruneEmptyIncomingDirs(realRoot, { dryRun = false, currentRunName = null } = {}) {
  const removed = [];
  const wouldRemove = [];
  const skipped = [];
  const warnings = [];

  let entries;
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) {
    warnings.push(`readdir failed (${realRoot}): ${err.message}`);
    return { removed, wouldRemove, skipped, warnings };
  }

  for (const ent of entries) {
    const inspected = inspectChildDir(realRoot, ent.name, INCOMING_PREFIX);
    if (inspected.kind === 'ignore') continue;
    if (inspected.kind === 'skip') {
      skipped.push({ name: inspected.name, path: inspected.path, reason: inspected.reason });
      if (inspected.reason === 'symlink' || inspected.reason === 'path-escape') {
        warnings.push(`blocked unsafe incoming entry (${inspected.reason}): ${inspected.path}`);
      }
      continue;
    }
    if (currentRunName && inspected.name === `incoming-${currentRunName}`) {
      skipped.push({ name: inspected.name, path: inspected.path, reason: 'current-run' });
      continue;
    }
    let children;
    try {
      children = fs.readdirSync(inspected.path);
    } catch (err) {
      warnings.push(`readdir failed (${inspected.path}): ${err.message}`);
      continue;
    }
    if (children.length > 0) {
      skipped.push({ name: inspected.name, path: inspected.path, reason: 'non-empty' });
      continue;
    }
    if (dryRun) {
      wouldRemove.push(inspected.path);
    } else {
      try {
        fs.rmdirSync(inspected.path);
        removed.push(inspected.path);
      } catch (err) {
        warnings.push(`rmdir failed (${inspected.path}): ${err.message}`);
      }
    }
  }

  return { removed, wouldRemove, skipped, warnings };
}

/**
 * Keep the newest `keepBackups` `backup-deploy-*` directories in `backupRoot`
 * and safely remove older ones. Also removes empty `incoming-*` directories.
 * Rejects symlinks and path-traversal entries; never touches non-matching files.
 */
export function pruneDeployBackups({
  backupRoot,
  keepBackups = 3,
  currentRun = null,
  dryRun = false,
} = {}) {
  const keepCount = Number(keepBackups);
  if (!Number.isInteger(keepCount) || keepCount < 0) {
    throw new RangeError(`keepBackups must be a non-negative integer, got: ${keepBackups}`);
  }

  const result = {
    backupRoot: backupRoot || null,
    keepBackups: keepCount,
    dryRun: Boolean(dryRun),
    kept: [],
    removed: [],
    wouldRemove: [],
    emptyIncomingRemoved: [],
    emptyIncomingWouldRemove: [],
    skipped: [],
    warnings: [],
  };

  if (!backupRoot || !fs.existsSync(backupRoot)) {
    return result;
  }

  const realRoot = fs.realpathSync(backupRoot);
  const currentRunName = currentRun ? path.basename(String(currentRun)) : null;

  let entries;
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) {
    result.warnings.push(`readdir failed (${realRoot}): ${err.message}`);
    return result;
  }

  const backups = [];
  for (const ent of entries) {
    const inspected = inspectChildDir(realRoot, ent.name, BACKUP_PREFIX);
    if (inspected.kind === 'ignore') continue;
    if (inspected.kind === 'skip') {
      result.skipped.push({ name: inspected.name, path: inspected.path, reason: inspected.reason });
      if (inspected.reason === 'symlink' || inspected.reason === 'path-escape') {
        result.warnings.push(`blocked unsafe backup entry (${inspected.reason}): ${inspected.path}`);
      }
      continue;
    }
    backups.push(inspected);
  }

  // Sort newest-first (by mtimeMs descending, tie-break by name descending)
  backups.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  const kept = backups.slice(0, keepCount);
  const expired = backups.slice(keepCount);

  result.kept = kept.map((entry) => entry.path);

  for (const entry of expired) {
    if (currentRunName && entry.name === `backup-${currentRunName}`) {
      result.kept.push(entry.path);
      result.skipped.push({ name: entry.name, path: entry.path, reason: 'current-run' });
      continue;
    }
    if (dryRun) {
      result.wouldRemove.push(entry.path);
    } else {
      try {
        fs.rmSync(entry.path, { recursive: true, force: true });
        result.removed.push(entry.path);
      } catch (err) {
        result.warnings.push(`rm failed (${entry.path}): ${err.message}`);
      }
    }
  }

  const incoming = pruneEmptyIncomingDirs(realRoot, { dryRun, currentRunName });
  result.emptyIncomingRemoved.push(...incoming.removed);
  result.emptyIncomingWouldRemove.push(...incoming.wouldRemove);
  result.skipped.push(...incoming.skipped);
  result.warnings.push(...incoming.warnings);

  return result;
}

function readRunStatus(runDir) {
  const statusPath = path.join(runDir, 'status');
  try {
    return fs.readFileSync(statusPath, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Prune ephemeral build subdirectories (`source`, `stage`, `pnpm-store`, `cache`)
 * inside `deploy-*` directories under `tmpRoot` while retaining logs/manifests.
 * Preserves `currentRun` and optionally the newest `keepFailed` non-SUCCESS runs.
 * Also removes empty `incoming-*` directories in `tmpRoot`.
 */
export function pruneDeployTmp({
  tmpRoot,
  currentRun = null,
  keepFailed = 0,
  dryRun = false,
} = {}) {
  const keepFailedCount = Number(keepFailed);
  if (!Number.isInteger(keepFailedCount) || keepFailedCount < 0) {
    throw new RangeError(`keepFailed must be a non-negative integer, got: ${keepFailed}`);
  }

  const result = {
    tmpRoot: tmpRoot || null,
    currentRun: currentRun || null,
    keepFailed: keepFailedCount,
    dryRun: Boolean(dryRun),
    preservedRuns: [],
    prunedRuns: [],
    removedSubdirs: [],
    wouldRemoveSubdirs: [],
    emptyIncomingRemoved: [],
    emptyIncomingWouldRemove: [],
    skipped: [],
    warnings: [],
  };

  if (!tmpRoot || !fs.existsSync(tmpRoot)) {
    return result;
  }

  const realRoot = fs.realpathSync(tmpRoot);
  let resolvedCurrentRun = null;
  let currentRunName = null;
  if (currentRun) {
    currentRunName = path.basename(String(currentRun));
    try {
      resolvedCurrentRun = fs.realpathSync(String(currentRun));
    } catch {
      resolvedCurrentRun = path.resolve(String(currentRun));
    }
  }

  let entries;
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) {
    result.warnings.push(`readdir failed (${realRoot}): ${err.message}`);
    return result;
  }

  const runs = [];
  for (const ent of entries) {
    const inspected = inspectChildDir(realRoot, ent.name, DEPLOY_RUN_PREFIX);
    if (inspected.kind === 'ignore') continue;
    if (inspected.kind === 'skip') {
      result.skipped.push({ name: inspected.name, path: inspected.path, reason: inspected.reason });
      if (inspected.reason === 'symlink' || inspected.reason === 'path-escape') {
        result.warnings.push(`blocked unsafe deploy entry (${inspected.reason}): ${inspected.path}`);
      }
      continue;
    }
    const status = readRunStatus(inspected.path);
    const isCurrent =
      (resolvedCurrentRun && inspected.path === resolvedCurrentRun) ||
      (currentRunName && inspected.name === currentRunName);
    runs.push({
      ...inspected,
      status,
      isCurrent: Boolean(isCurrent),
      isSuccess: status === 'SUCCESS',
    });
  }

  // Sort newest-first so we can identify the newest `keepFailed` non-SUCCESS runs
  runs.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

  let failedPreserved = 0;
  for (const run of runs) {
    if (run.isCurrent) {
      result.preservedRuns.push({ path: run.path, reason: 'current-run' });
      continue;
    }
    if (!run.isSuccess && failedPreserved < keepFailedCount) {
      failedPreserved++;
      result.preservedRuns.push({ path: run.path, reason: 'latest-failed' });
      continue;
    }

    let touchedRun = false;
    for (const sub of DEPLOY_EPHEMERAL_SUBDIRS) {
      const subPath = path.join(run.path, sub);
      if (!isInsideRoot(run.path, subPath)) {
        result.warnings.push(`blocked unsafe subdir path: ${subPath}`);
        continue;
      }
      let lst;
      try {
        lst = fs.lstatSync(subPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        result.skipped.push({ name: `${run.name}/${sub}`, path: subPath, reason: 'symlink' });
        result.warnings.push(`blocked symlink subdir: ${subPath}`);
        continue;
      }
      if (!lst.isDirectory()) {
        continue;
      }
      touchedRun = true;
      if (dryRun) {
        result.wouldRemoveSubdirs.push(subPath);
      } else {
        try {
          fs.rmSync(subPath, { recursive: true, force: true });
          result.removedSubdirs.push(subPath);
        } catch (err) {
          result.warnings.push(`rm failed (${subPath}): ${err.message}`);
        }
      }
    }
    if (touchedRun) {
      result.prunedRuns.push(run.path);
    }
  }

  const incoming = pruneEmptyIncomingDirs(realRoot, { dryRun, currentRunName });
  result.emptyIncomingRemoved.push(...incoming.removed);
  result.emptyIncomingWouldRemove.push(...incoming.wouldRemove);
  result.skipped.push(...incoming.skipped);
  result.warnings.push(...incoming.warnings);

  return result;
}

export function pruneDeployArtifacts({
  tmpRoot = null,
  backupRoot = null,
  keepBackups = 3,
  currentRun = null,
  keepFailed = 0,
  dryRun = false,
} = {}) {
  const tmp = pruneDeployTmp({ tmpRoot, currentRun, keepFailed, dryRun });
  const backups = pruneDeployBackups({ backupRoot, keepBackups, currentRun, dryRun });
  return {
    dryRun: Boolean(dryRun),
    tmp,
    backups,
    warnings: [...tmp.warnings, ...backups.warnings],
  };
}
