/**
 * adk-disk-gc-stages.mjs — Stage 1, Stage 2, Stage 2b, and Stage 3
 * execution helpers for adk-disk-gc.mjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { GIB } from './disk-free.mjs';
import { pruneDeployArtifacts } from './deploy-retention.mjs';
import {
  STAGE2B_CACHE_DIR_NAMES,
  findCacheDirsInWorkdir,
  findPodman,
  measureDirsBytes,
} from './adk-disk-gc-scan.mjs';

export const STAGE1_MIN_AGE_MS = 6 * 3600 * 1000;
export const STAGE2_MIN_AGE_MS = 72 * 3600 * 1000;
export const STAGE2_TRIGGER_GIB = 150;
export const STAGE2_TARGET_GIB = 200;
export const STAGE2B_CACHE_MIN_AGE_MS = 1 * 3600 * 1000;
export const STAGE2B_CACHE_TRIGGER_GIB = 100;
export const STAGE2B_TREE_MIN_AGE_MS = 24 * 3600 * 1000;
export const STAGE2B_TREE_TRIGGER_GIB = 80;
export const STAGE2B_TREE_TARGET_GIB = 150;

function removeCandidates({ candidates, dryRun, dataPath, getSpace, label, warnings }) {
  let removed = 0;
  let failed = 0;
  let estBytes = 0;

  if (dryRun) {
    const sizes = measureDirsBytes(candidates);
    for (const p of candidates) estBytes += sizes.get(p) || 0;
  } else if (candidates.length > 0) {
    const before = getSpace(dataPath).freeBytes;
    for (const p of candidates) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
        removed++;
      } catch (err) {
        failed++;
        warnings.push(`${label} rm failed (${p}): ${err.message}`);
      }
    }
    const after = getSpace(dataPath).freeBytes;
    estBytes = Math.max(0, after - before);
  }

  return { removed, failed, estBytes };
}

function pruneTreesUntilTarget({
  treePaths,
  dryRun,
  startFreeBytes,
  targetGib,
  dataPath,
  getSpace,
  label,
  warnings,
  selectedOut,
}) {
  let candidateCount = 0;
  let removed = 0;
  let failed = 0;
  let estBytes = 0;

  if (dryRun) {
    let simFreeBytes = startFreeBytes;
    const targetBytes = targetGib * GIB;
    const BATCH = 20;
    for (let i = 0; i < treePaths.length && simFreeBytes < targetBytes; i += BATCH) {
      const batch = treePaths.slice(i, i + BATCH);
      const sizes = measureDirsBytes(batch);
      for (const tp of batch) {
        if (simFreeBytes >= targetBytes) break;
        const sz = sizes.get(tp) || 0;
        candidateCount++;
        estBytes += sz;
        simFreeBytes += sz;
        if (selectedOut) selectedOut.add(tp);
      }
    }
  } else {
    const before = getSpace(dataPath).freeBytes;
    for (const tp of treePaths) {
      if (getSpace(dataPath).freeBytes / GIB >= targetGib) break;
      candidateCount++;
      try {
        fs.rmSync(tp, { recursive: true, force: true });
        removed++;
        if (selectedOut) selectedOut.add(tp);
      } catch (err) {
        failed++;
        warnings.push(`${label} rm failed (${tp}): ${err.message}`);
      }
    }
    const after = getSpace(dataPath).freeBytes;
    estBytes = Math.max(0, after - before);
  }

  return { candidateCount, removed, failed, estBytes };
}

export function runStage1({ completed, dryRun, dataPath, getSpace, warnings }) {
  const workdirs = completed.filter((w) => w.ageMs > STAGE1_MIN_AGE_MS);
  const candidates = [];
  for (const w of workdirs) {
    for (const d of findCacheDirsInWorkdir(w.path)) candidates.push(d);
  }
  const { removed, failed, estBytes } = removeCandidates({
    candidates,
    dryRun,
    dataPath,
    getSpace,
    label: 'stage1',
    warnings,
  });
  return {
    candidates,
    estBytes,
    report: {
      workdirs_eligible: workdirs.length,
      candidates: candidates.length,
      removed,
      failed,
      estimated_reclaim_bytes: estBytes,
      estimated_reclaim_gb: Number((estBytes / GIB).toFixed(2)),
    },
  };
}

export function runStage2({ completed, effectiveDataFreeBytes, dryRun, dataPath, getSpace, warnings }) {
  const selectedTrees = new Set();
  const effectiveDataFreeGib = effectiveDataFreeBytes / GIB;
  let triggered = false;
  let eligibleTotal = 0;
  let outcome = { candidateCount: 0, removed: 0, failed: 0, estBytes: 0 };

  if (effectiveDataFreeGib < STAGE2_TRIGGER_GIB) {
    triggered = true;
    const workdirs = completed
      .filter((w) => w.ageMs > STAGE2_MIN_AGE_MS)
      .sort((a, b) => a.doneMtimeMs - b.doneMtimeMs);
    const treePaths = [];
    for (const w of workdirs) {
      const treePath = path.join(w.path, 'tree');
      try {
        if (fs.lstatSync(treePath).isDirectory()) treePaths.push(treePath);
      } catch {
        // no tree/
      }
    }
    eligibleTotal = treePaths.length;
    outcome = pruneTreesUntilTarget({
      treePaths,
      dryRun,
      startFreeBytes: effectiveDataFreeBytes,
      targetGib: STAGE2_TARGET_GIB,
      dataPath,
      getSpace,
      label: 'stage2',
      warnings,
      selectedOut: selectedTrees,
    });
  }

  return {
    selectedTrees,
    estBytes: outcome.estBytes,
    report: {
      triggered,
      eligible_trees_total: eligibleTotal,
      candidates_needed: outcome.candidateCount,
      removed: outcome.removed,
      failed: outcome.failed,
      estimated_reclaim_bytes: outcome.estBytes,
      estimated_reclaim_gb: Number((outcome.estBytes / GIB).toFixed(2)),
    },
  };
}

export function runStage2b({
  completed,
  workRoot,
  nowMs,
  effectiveAfterS2Bytes,
  stage1Candidates,
  stage2SelectedTrees,
  dryRun,
  dataPath,
  getSpace,
  warnings,
}) {
  const effectiveAfterS2Gib = effectiveAfterS2Bytes / GIB;

  let cacheTriggered = false;
  let cacheWorkdirsEligible = 0;
  const cacheCandidates = [];
  let cacheOutcome = { removed: 0, failed: 0, estBytes: 0 };

  if (effectiveAfterS2Gib < STAGE2B_CACHE_TRIGGER_GIB) {
    cacheTriggered = true;
    const stage1Set = new Set(stage1Candidates);
    const cacheWorkdirs = completed.filter((w) => w.ageMs > STAGE2B_CACHE_MIN_AGE_MS);
    cacheWorkdirsEligible = cacheWorkdirs.length;
    for (const w of cacheWorkdirs) {
      const treePath = path.join(w.path, 'tree');
      for (const d of findCacheDirsInWorkdir(w.path, STAGE2B_CACHE_DIR_NAMES)) {
        if (dryRun) {
          if (stage1Set.has(d)) continue;
          if (
            stage2SelectedTrees.has(treePath) &&
            (d === treePath || d.startsWith(`${treePath}${path.sep}`))
          ) {
            continue;
          }
        }
        cacheCandidates.push(d);
      }
    }
    cacheOutcome = removeCandidates({
      candidates: cacheCandidates,
      dryRun,
      dataPath,
      getSpace,
      label: 'stage2b-cache',
      warnings,
    });
  }

  let supTriggered = false;
  const supCandidates = [];
  let supOutcome = { removed: 0, failed: 0, estBytes: 0 };

  if (effectiveAfterS2Gib < STAGE2B_CACHE_TRIGGER_GIB) {
    supTriggered = true;
    let allDirNames = new Set();
    try {
      allDirNames = new Set(fs.readdirSync(workRoot));
    } catch {
      // ignore
    }
    for (const w of completed) {
      const treePath = path.join(w.path, 'tree');
      if (w.name.startsWith('rv-')) {
        if (w.ageMs > 15 * 60 * 1000 && fs.existsSync(treePath)) {
          supCandidates.push(treePath);
        }
        continue;
      }
      let supName = null;
      if (allDirNames.has(`${w.name}-fx1`)) supName = `${w.name}-fx1`;
      else if (w.name.endsWith('-fx1') && allDirNames.has(`${w.name.slice(0, -4)}-fx2`)) {
        supName = `${w.name.slice(0, -4)}-fx2`;
      }
      if (supName && w.ageMs > 30 * 60 * 1000 && fs.existsSync(treePath)) {
        try {
          const supStat = fs.statSync(path.join(workRoot, supName));
          if (nowMs - supStat.ctimeMs > 5 * 60 * 1000) supCandidates.push(treePath);
        } catch {
          // ignore
        }
      }
      if (w.ageMs > 2 * 3600 * 1000) {
        for (const sub of ['baseline', 'mutation']) {
          const sp = path.join(w.path, sub);
          if (fs.existsSync(sp)) supCandidates.push(sp);
        }
      }
    }
    supOutcome = removeCandidates({
      candidates: supCandidates,
      dryRun,
      dataPath,
      getSpace,
      label: 'stage2b-superseded',
      warnings,
    });
  }

  const afterCacheData = getSpace(dataPath);
  const effectiveAfterCacheBytes = dryRun
    ? effectiveAfterS2Bytes + cacheOutcome.estBytes + supOutcome.estBytes
    : afterCacheData.freeBytes;
  const effectiveAfterCacheGib = effectiveAfterCacheBytes / GIB;

  let treeTriggered = false;
  let treeEligibleTotal = 0;
  let treeOutcome = { candidateCount: 0, removed: 0, failed: 0, estBytes: 0 };

  if (effectiveAfterCacheGib < STAGE2B_TREE_TRIGGER_GIB) {
    treeTriggered = true;
    const treeWorkdirs = completed
      .filter((w) => w.ageMs > STAGE2B_TREE_MIN_AGE_MS)
      .sort((a, b) => a.doneMtimeMs - b.doneMtimeMs);
    const treePaths = [];
    for (const w of treeWorkdirs) {
      const treePath = path.join(w.path, 'tree');
      if (stage2SelectedTrees.has(treePath)) continue;
      try {
        if (fs.lstatSync(treePath).isDirectory()) treePaths.push(treePath);
      } catch {
        // no tree/
      }
    }
    treeEligibleTotal = treePaths.length;
    treeOutcome = pruneTreesUntilTarget({
      treePaths,
      dryRun,
      startFreeBytes: effectiveAfterCacheBytes,
      targetGib: STAGE2B_TREE_TARGET_GIB,
      dataPath,
      getSpace,
      label: 'stage2b-tree',
      warnings,
    });
  }

  return {
    superseded: {
      triggered: supTriggered,
      candidates: supCandidates.length,
      removed: supOutcome.removed,
      failed: supOutcome.failed,
      estimated_reclaim_bytes: supOutcome.estBytes,
      estimated_reclaim_gb: Number((supOutcome.estBytes / GIB).toFixed(2)),
    },
    cache: {
      triggered: cacheTriggered,
      workdirs_eligible: cacheWorkdirsEligible,
      candidates: cacheCandidates.length,
      removed: cacheOutcome.removed,
      failed: cacheOutcome.failed,
      estimated_reclaim_bytes: cacheOutcome.estBytes,
      estimated_reclaim_gb: Number((cacheOutcome.estBytes / GIB).toFixed(2)),
    },
    tree: {
      triggered: treeTriggered,
      eligible_trees_total: treeEligibleTotal,
      candidates_needed: treeOutcome.candidateCount,
      removed: treeOutcome.removed,
      failed: treeOutcome.failed,
      estimated_reclaim_bytes: treeOutcome.estBytes,
      estimated_reclaim_gb: Number((treeOutcome.estBytes / GIB).toFixed(2)),
    },
  };
}

export function runStage3({
  midRootFreeGib,
  criticalGib,
  backupRoot,
  tmpRoot,
  keepBackups,
  keepFailed,
  skipPodman,
  dryRun,
  warnings,
}) {
  let triggered = false;
  let podmanFound = false;
  let deployRetention = null;
  const actions = [];

  if (midRootFreeGib < criticalGib) {
    triggered = true;

    if (backupRoot || tmpRoot) {
      deployRetention = pruneDeployArtifacts({
        tmpRoot,
        backupRoot,
        keepBackups,
        keepFailed,
        dryRun,
      });
      warnings.push(...deployRetention.warnings);
      if (dryRun) {
        actions.push(
          `would prune deploy artifacts: backups=${deployRetention.backups.wouldRemove.length}, tmp_subdirs=${deployRetention.tmp.wouldRemoveSubdirs.length}`,
        );
      } else {
        actions.push(
          `pruned deploy artifacts: backups=${deployRetention.backups.removed.length}, tmp_subdirs=${deployRetention.tmp.removedSubdirs.length}`,
        );
      }
    }

    if (!skipPodman) {
      const podmanBin = findPodman();
      if (podmanBin) {
        podmanFound = true;
        if (dryRun) {
          actions.push('would run: podman image prune -f');
          actions.push('would run: podman volume prune -f');
        } else {
          for (const args of [
            ['image', 'prune', '-f'],
            ['volume', 'prune', '-f'],
          ]) {
            try {
              execFileSync(podmanBin, args, {
                encoding: 'utf8',
                timeout: 120000,
                stdio: ['ignore', 'pipe', 'pipe'],
              });
              actions.push(`podman ${args.join(' ')}: ok`);
            } catch (err) {
              const msg = `podman ${args.join(' ')} failed: ${err.message.split('\n')[0]}`;
              actions.push(msg);
              warnings.push(msg);
            }
          }
        }
      } else {
        actions.push('podman not found');
      }
    }
  }

  return {
    triggered,
    podman_found: podmanFound,
    deploy_retention: deployRetention,
    actions,
  };
}
