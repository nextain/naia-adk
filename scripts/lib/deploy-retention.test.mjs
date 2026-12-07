import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  GIB,
  getDiskFreeBytes,
  assertMinDiskFree,
} from './disk-free.mjs';
import {
  pruneDeployBackups,
  pruneDeployTmp,
  pruneDeployArtifacts,
} from './deploy-retention.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts/deploy-retention.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setMtime(targetPath, epochSec) {
  const d = new Date(epochSec * 1000);
  fs.utimesSync(targetPath, d, d);
}

test('getDiskFreeBytes uses statfsSync and returns available bytes for existing ancestor', () => {
  const dir = makeTempDir('disk-free-test-');
  try {
    const nonExistentChild = path.join(dir, 'nested', 'future-deploy');
    let queriedPath = null;
    const fakeStatfs = (p) => {
      queriedPath = p;
      return { bavail: 1024, bsize: 4096, blocks: 2048 };
    };
    const bytes = getDiskFreeBytes(nonExistentChild, { statfsSyncImpl: fakeStatfs });
    assert.equal(bytes, 1024 * 4096);
    assert.equal(queriedPath, dir);

    // Real statfsSync smoke check
    const realBytes = getDiskFreeBytes(dir);
    assert.equal(typeof realBytes, 'number');
    assert.ok(realBytes > 0, 'real free bytes should be positive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assertMinDiskFree throws ENOSPC_GUARD when below threshold and passes when above', () => {
  const dir = makeTempDir('disk-guard-test-');
  try {
    const tenGibStatfs = () => ({ bavail: 10 * 1024 * 1024, bsize: 1024, blocks: 20 * 1024 * 1024 });
    assert.throws(
      () => assertMinDiskFree(dir, 15, { statfsSyncImpl: tenGibStatfs }),
      (err) => {
        assert.equal(err.code, 'ENOSPC_GUARD');
        assert.match(err.message, /ENOSPC_GUARD/);
        assert.equal(err.minGib, 15);
        assert.equal(err.freeBytes, 10 * GIB);
        return true;
      },
    );

    const twentyGibStatfs = () => ({ bavail: 20 * 1024 * 1024, bsize: 1024, blocks: 40 * 1024 * 1024 });
    const res = assertMinDiskFree(dir, 15, { statfsSyncImpl: twentyGibStatfs });
    assert.equal(res.ok, true);
    assert.equal(res.freeBytes, 20 * GIB);
    assert.equal(res.minGib, 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneDeployBackups keeps newest N backups, removes older ones, preserves non-matching and blocks symlinks', () => {
  const root = makeTempDir('deploy-backups-test-');
  const outside = makeTempDir('deploy-outside-test-');
  try {
    const names = [
      'backup-deploy-20261201T000000Z-a',
      'backup-deploy-20261202T000000Z-b',
      'backup-deploy-20261203T000000Z-c',
      'backup-deploy-20261204T000000Z-d',
      'backup-deploy-20261205T000000Z-e',
      'backup-deploy-20261206T000000Z-f',
    ];
    names.forEach((name, idx) => {
      const p = path.join(root, name);
      fs.mkdirSync(p);
      fs.writeFileSync(path.join(p, 'marker.txt'), name);
      setMtime(p, 1_700_000_000 + idx * 1000);
    });

    // Non-matching files and directories that MUST be 100% preserved
    fs.mkdirSync(path.join(root, 'api'));
    fs.writeFileSync(path.join(root, 'api', 'index.js'), 'live');
    fs.mkdirSync(path.join(root, 'dash'));
    fs.writeFileSync(path.join(root, 'notes.txt'), 'keep');
    fs.mkdirSync(path.join(root, 'backup-other-1'));

    // Empty incoming-* dir should be pruned; non-empty incoming-* should be preserved
    fs.mkdirSync(path.join(root, 'incoming-deploy-20261201T000000Z-empty'));
    fs.mkdirSync(path.join(root, 'incoming-deploy-20261206T000000Z-active'));
    fs.writeFileSync(path.join(root, 'incoming-deploy-20261206T000000Z-active', 'file'), 'busy');

    // Symlink masquerading as backup-deploy-* must NEVER be followed or deleted
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'do-not-delete');
    const symlinkPath = path.join(root, 'backup-deploy-20261101T000000Z-symlink');
    fs.symlinkSync(outside, symlinkPath);

    // Dry-run first: nothing changes
    const dryRes = pruneDeployBackups({ backupRoot: root, keepBackups: 3, dryRun: true });
    assert.equal(dryRes.kept.length, 3);
    assert.equal(dryRes.wouldRemove.length, 3);
    assert.equal(dryRes.removed.length, 0);
    assert.equal(fs.existsSync(path.join(root, names[0])), true);
    assert.equal(fs.existsSync(path.join(root, 'incoming-deploy-20261201T000000Z-empty')), true);

    // Real prune
    const res = pruneDeployBackups({ backupRoot: root, keepBackups: 3, dryRun: false });
    assert.equal(res.kept.length, 3);
    assert.equal(res.removed.length, 3);

    // Oldest 3 removed
    for (const oldName of names.slice(0, 3)) {
      assert.equal(fs.existsSync(path.join(root, oldName)), false, `${oldName} should be removed`);
    }
    // Newest 3 preserved
    for (const newName of names.slice(3)) {
      assert.equal(fs.existsSync(path.join(root, newName)), true, `${newName} should be kept`);
    }
    // Non-matching 100% preserved
    assert.equal(fs.existsSync(path.join(root, 'api', 'index.js')), true);
    assert.equal(fs.existsSync(path.join(root, 'dash')), true);
    assert.equal(fs.existsSync(path.join(root, 'notes.txt')), true);
    assert.equal(fs.existsSync(path.join(root, 'backup-other-1')), true);
    // Empty incoming-* removed, non-empty incoming-* preserved
    assert.equal(fs.existsSync(path.join(root, 'incoming-deploy-20261201T000000Z-empty')), false);
    assert.equal(fs.existsSync(path.join(root, 'incoming-deploy-20261206T000000Z-active', 'file')), true);
    // Symlink target untouched and symlink itself skipped
    assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true);
    assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true);
    assert.ok(res.skipped.some((s) => s.name === 'backup-deploy-20261101T000000Z-symlink' && s.reason === 'symlink'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('pruneDeployTmp removes build subdirs from completed deploy-* while keeping logs, currentRun, and latest failed', () => {
  const tmpRoot = makeTempDir('deploy-tmp-test-');
  try {
    const runs = [
      { name: 'deploy-20261201T000000Z-oldok', status: 'SUCCESS', mtime: 1_700_000_000 },
      { name: 'deploy-20261202T000000Z-oldfail', status: 'ROLLED_BACK', mtime: 1_700_001_000 },
      { name: 'deploy-20261203T000000Z-newfail', status: 'ROLLED_BACK', mtime: 1_700_002_000 },
      { name: 'deploy-20261204T000000Z-current', status: null, mtime: 1_700_003_000 },
    ];
    for (const r of runs) {
      const runDir = path.join(tmpRoot, r.name);
      fs.mkdirSync(runDir);
      for (const sub of ['source', 'stage', 'pnpm-store', 'cache']) {
        fs.mkdirSync(path.join(runDir, sub));
        fs.writeFileSync(path.join(runDir, sub, 'artifact.bin'), 'data');
      }
      fs.writeFileSync(path.join(runDir, 'deploy.log'), 'log');
      fs.writeFileSync(path.join(runDir, 'manifest.txt'), 'manifest');
      if (r.status) fs.writeFileSync(path.join(runDir, 'status'), `${r.status}\n`);
      setMtime(runDir, r.mtime);
    }
    fs.mkdirSync(path.join(tmpRoot, 'incoming-20261201-empty'));
    fs.writeFileSync(path.join(tmpRoot, 'ax-portal-deploy.lock'), '');

    const currentRunPath = path.join(tmpRoot, 'deploy-20261204T000000Z-current');
    const res = pruneDeployTmp({
      tmpRoot,
      currentRun: currentRunPath,
      keepFailed: 1,
      dryRun: false,
    });

    // oldok: build subdirs removed, logs kept
    for (const sub of ['source', 'stage', 'pnpm-store', 'cache']) {
      assert.equal(fs.existsSync(path.join(tmpRoot, 'deploy-20261201T000000Z-oldok', sub)), false);
      assert.equal(fs.existsSync(path.join(tmpRoot, 'deploy-20261202T000000Z-oldfail', sub)), false);
      // latest failed preserved (keepFailed: 1)
      assert.equal(fs.existsSync(path.join(tmpRoot, 'deploy-20261203T000000Z-newfail', sub)), true);
      // currentRun preserved
      assert.equal(fs.existsSync(path.join(currentRunPath, sub)), true);
    }
    assert.equal(fs.existsSync(path.join(tmpRoot, 'deploy-20261201T000000Z-oldok', 'deploy.log')), true);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'deploy-20261201T000000Z-oldok', 'manifest.txt')), true);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'incoming-20261201-empty')), false);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'ax-portal-deploy.lock')), true);
    assert.equal(res.removedSubdirs.length, 8);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deploy-retention CLI --preflight exits non-zero when threshold exceeded and --prune works end-to-end', () => {
  const root = makeTempDir('deploy-cli-test-');
  const tmpRoot = path.join(root, 'tmp');
  const backupRoot = path.join(root, 'portal');
  fs.mkdirSync(tmpRoot);
  fs.mkdirSync(backupRoot);
  try {
    // Preflight with impossibly high threshold must exit non-zero with ENOSPC_GUARD
    const failRes = spawnSync(process.execPath, [CLI_PATH, '--preflight', '--path', root, '--min-gib', '9999999'], {
      encoding: 'utf8',
    });
    assert.notEqual(failRes.status, 0);
    assert.match(failRes.stderr + failRes.stdout, /ENOSPC_GUARD/);

    // Preflight with 0 GiB must exit 0
    const passRes = spawnSync(process.execPath, [CLI_PATH, '--preflight', '--path', root, '--min-gib', '0'], {
      encoding: 'utf8',
    });
    assert.equal(passRes.status, 0);

    // Prune CLI with 6 backups and --keep-backups 3
    for (let i = 1; i <= 6; i++) {
      const b = path.join(backupRoot, `backup-deploy-2026120${i}T000000Z-id${i}`);
      fs.mkdirSync(b);
      setMtime(b, 1_700_000_000 + i * 100);
    }
    const pruneRes = spawnSync(
      process.execPath,
      [CLI_PATH, '--prune', '--tmp-root', tmpRoot, '--backup-root', backupRoot, '--keep-backups', '3'],
      { encoding: 'utf8' },
    );
    assert.equal(pruneRes.status, 0, pruneRes.stderr);
    const remaining = fs.readdirSync(backupRoot).filter((n) => n.startsWith('backup-deploy-')).sort();
    assert.deepEqual(remaining, [
      'backup-deploy-20261204T000000Z-id4',
      'backup-deploy-20261205T000000Z-id5',
      'backup-deploy-20261206T000000Z-id6',
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneDeployArtifacts combines tmp and backup pruning cleanly', () => {
  const root = makeTempDir('deploy-combined-test-');
  try {
    const res = pruneDeployArtifacts({ tmpRoot: path.join(root, 'missing-tmp'), backupRoot: path.join(root, 'missing-bk'), keepBackups: 3, dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(res.backups.removed.length, 0);
    assert.equal(res.tmp.removedSubdirs.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
