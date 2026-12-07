import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runDiskGc } from './adk-disk-gc.mjs';
import { acquirePidLockSync } from './lib/pid-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GC_CLI = path.join(__dirname, 'adk-disk-gc.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setMtime(targetPath, epochSec) {
  const d = new Date(epochSec * 1000);
  fs.utimesSync(targetPath, d, d);
}

test('adk-disk-gc Stage 3 prunes deploy backups/tmp, calls alert hook, and returns exitCode 2 when unresolved < alertGib', async () => {
  const root = makeTempDir('adk-gc-alert-');
  const workRoot = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const backupRoot = path.join(root, 'portal');
  const tmpRoot = path.join(root, 'dash-tmp');
  fs.mkdirSync(workRoot);
  fs.mkdirSync(backupRoot);
  fs.mkdirSync(tmpRoot);

  try {
    // 6 backup-deploy-* dirs
    for (let i = 1; i <= 6; i++) {
      const b = path.join(backupRoot, `backup-deploy-2026120${i}T000000Z-r${i}`);
      fs.mkdirSync(b);
      setMtime(b, 1_700_000_000 + i * 100);
    }
    // 1 completed deploy-* dir with stage/
    const dep = path.join(tmpRoot, 'deploy-20261201T000000Z-r1');
    fs.mkdirSync(path.join(dep, 'stage'), { recursive: true });
    fs.writeFileSync(path.join(dep, 'status'), 'SUCCESS\n');

    const alerts = [];
    // Simulate 25 GiB free on root (< 40G critical, < 35G alert) and 300 GiB on data
    const fakeStatfs = (p) => {
      if (p === workRoot) {
        return { bavail: 300 * 1024 * 1024, bsize: 1024, blocks: 500 * 1024 * 1024 };
      }
      return { bavail: 25 * 1024 * 1024, bsize: 1024, blocks: 250 * 1024 * 1024 };
    };

    const result = await runDiskGc({
      workRoot,
      dataPath: workRoot,
      rootPath: root,
      cacheDir,
      backupRoot,
      tmpRoot,
      keepBackups: 3,
      criticalGib: 40,
      alertGib: 35,
      dryRun: false,
      skipPodman: true,
      statfsSyncImpl: fakeStatfs,
      notifyImpl: async (payload) => {
        alerts.push(payload);
        return { ok: true, channel: 'mock' };
      },
      collectActiveImpl: () => ({ active: new Set(), systemdOk: true, psOk: true }),
    });

    assert.equal(result.exitCode, 2, 'must return non-zero exit code 2 when unresolved < alertGib');
    assert.equal(result.summary.stage3.triggered, true);
    assert.equal(result.summary.stage3.deploy_retention.backups.removed.length, 3);
    assert.equal(result.summary.stage3.deploy_retention.tmp.removedSubdirs.length, 1);
    assert.equal(alerts.length, 1, 'alert hook must be called once');
    assert.match(alerts[0].message, /CRITICAL/);
    assert.equal(fs.existsSync(path.join(cacheDir, 'gc.log')), true, 'real run writes gc.log');

    const remainingBackups = fs.readdirSync(backupRoot).filter((n) => n.startsWith('backup-deploy-')).sort();
    assert.equal(remainingBackups.length, 3);
    assert.equal(fs.existsSync(path.join(dep, 'stage')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adk-disk-gc --dry-run does not modify any files or write/pollute gc.log', async () => {
  const root = makeTempDir('adk-gc-dryrun-');
  const workRoot = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const backupRoot = path.join(root, 'portal');
  const tmpRoot = path.join(root, 'dash-tmp');
  fs.mkdirSync(workRoot);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(backupRoot);
  fs.mkdirSync(tmpRoot);

  try {
    const gcLog = path.join(cacheDir, 'gc.log');
    fs.writeFileSync(gcLog, '{"existing":true}\n');

    for (let i = 1; i <= 5; i++) {
      const b = path.join(backupRoot, `backup-deploy-2026120${i}T000000Z-d${i}`);
      fs.mkdirSync(b);
      setMtime(b, 1_700_000_000 + i * 100);
    }

    const alerts = [];
    const fakeStatfs = () => ({ bavail: 20 * 1024 * 1024, bsize: 1024, blocks: 250 * 1024 * 1024 });

    const result = await runDiskGc({
      workRoot,
      dataPath: workRoot,
      rootPath: root,
      cacheDir,
      backupRoot,
      tmpRoot,
      keepBackups: 3,
      criticalGib: 40,
      alertGib: 35,
      dryRun: true,
      skipPodman: true,
      statfsSyncImpl: fakeStatfs,
      notifyImpl: async (payload) => {
        alerts.push(payload);
        return { ok: true };
      },
      collectActiveImpl: () => ({ active: new Set(), systemdOk: true, psOk: true }),
    });

    assert.equal(result.exitCode, 0);
    assert.equal(alerts.length, 0, 'dry-run must not send external alerts');
    assert.equal(fs.readFileSync(gcLog, 'utf8'), '{"existing":true}\n', 'dry-run must not pollute gc.log');
    assert.equal(fs.readdirSync(backupRoot).length, 5, 'dry-run must not delete backups');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adk-disk-gc CLI exits 2 and invokes --notify-cmd when unresolved < --alert-gib; --dry-run touches nothing', () => {
  const root = makeTempDir('adk-gc-cli-');
  const workRoot = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const backupRoot = path.join(root, 'portal');
  const alertOut = path.join(root, 'alert-hook-called.txt');
  const notifyScript = path.join(root, 'notify-hook.mjs');
  fs.mkdirSync(workRoot);
  fs.mkdirSync(backupRoot);

  try {
    fs.writeFileSync(
      notifyScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(alertOut)}, process.env.ADK_DISK_GC_ALERT_MESSAGE || 'called');\n`,
    );

    for (let i = 1; i <= 5; i++) {
      const b = path.join(backupRoot, `backup-deploy-2026120${i}T000000Z-c${i}`);
      fs.mkdirSync(b);
      setMtime(b, 1_700_000_000 + i * 100);
    }

    // Dry-run CLI: gc.log should not even be created, backups untouched, hook not called
    const dryCli = spawnSync(
      process.execPath,
      [
        GC_CLI,
        '--dry-run',
        '--skip-podman',
        '--work-root', workRoot,
        '--data-path', workRoot,
        '--root-path', root,
        '--cache-dir', cacheDir,
        '--backup-root', backupRoot,
        '--keep-backups', '3',
        '--critical-gib', '9999999',
        '--alert-gib', '9999999',
        '--notify-cmd', `${process.execPath} ${notifyScript}`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(dryCli.status, 0, dryCli.stderr);
    assert.equal(fs.existsSync(path.join(cacheDir, 'gc.log')), false, 'dry-run must not create gc.log');
    assert.equal(fs.existsSync(alertOut), false, 'dry-run must not invoke notify-cmd');
    assert.equal(fs.readdirSync(backupRoot).length, 5);

    // Real CLI: prunes to 3 backups, calls notify-cmd, writes gc.log, exits 2
    const realCli = spawnSync(
      process.execPath,
      [
        GC_CLI,
        '--skip-podman',
        '--work-root', workRoot,
        '--data-path', workRoot,
        '--root-path', root,
        '--cache-dir', cacheDir,
        '--backup-root', backupRoot,
        '--keep-backups', '3',
        '--critical-gib', '9999999',
        '--alert-gib', '9999999',
        '--notify-cmd', `${process.execPath} ${notifyScript}`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(realCli.status, 2, `expected exit 2, got ${realCli.status}: ${realCli.stderr}`);
    assert.equal(fs.existsSync(path.join(cacheDir, 'gc.log')), true, 'real run must write gc.log');
    assert.equal(fs.existsSync(alertOut), true, 'real run must invoke --notify-cmd');
    assert.match(fs.readFileSync(alertOut, 'utf8'), /CRITICAL/);
    assert.equal(fs.readdirSync(backupRoot).length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adk-disk-gc exits 0 without alert when root free >= alertGib and prunes Stage 1 cache in completed workdirs only', async () => {
  const root = makeTempDir('adk-gc-ok-');
  const workRoot = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(workRoot);

  try {
    // Completed workdir (> 6h old) with node_modules
    const doneWork = path.join(workRoot, 'task-done-1');
    fs.mkdirSync(path.join(doneWork, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(doneWork, 'node_modules', 'pkg.js'), 'x');
    const doneMarker = path.join(doneWork, '.done');
    fs.writeFileSync(doneMarker, 'ok\n');
    const eightHoursAgo = Math.floor(Date.now() / 1000) - 8 * 3600;
    setMtime(doneMarker, eightHoursAgo);

    // Active (protected) workdir with .done and node_modules
    const activeWork = path.join(workRoot, 'task-active-1');
    fs.mkdirSync(path.join(activeWork, 'node_modules'), { recursive: true });
    const activeDone = path.join(activeWork, '.done');
    fs.writeFileSync(activeDone, 'ok\n');
    setMtime(activeDone, eightHoursAgo);

    const alerts = [];
    const plentyStatfs = () => ({ bavail: 300 * 1024 * 1024, bsize: 1024, blocks: 500 * 1024 * 1024 });

    const result = await runDiskGc({
      workRoot,
      dataPath: workRoot,
      rootPath: root,
      cacheDir,
      criticalGib: 40,
      alertGib: 35,
      dryRun: false,
      skipPodman: true,
      statfsSyncImpl: plentyStatfs,
      notifyImpl: async (payload) => {
        alerts.push(payload);
        return { ok: true };
      },
      collectActiveImpl: () => ({ active: new Set(['task-active-1']), systemdOk: true, psOk: true }),
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.summary.alert_triggered, false);
    assert.equal(alerts.length, 0);
    assert.equal(fs.existsSync(path.join(doneWork, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(activeWork, 'node_modules')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adk-disk-gc uses shared pid-lock.mjs to skip on live lock and quarantine-recover stale dead-PID lock', async () => {
  const root = makeTempDir('adk-gc-pidlock-');
  const workRoot = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const lockFile = path.join(cacheDir, 'gc.lock');
  fs.mkdirSync(workRoot);
  fs.mkdirSync(cacheDir);

  try {
    const plentyStatfs = () => ({ bavail: 300 * 1024 * 1024, bsize: 1024, blocks: 500 * 1024 * 1024 });

    // 1. Live lock held via shared pid-lock.mjs -> adk-disk-gc skips cleanly
    const liveLock = acquirePidLockSync(lockFile);
    try {
      const skipped = await runDiskGc({
        workRoot,
        dataPath: workRoot,
        rootPath: root,
        cacheDir,
        dryRun: false,
        skipPodman: true,
        statfsSyncImpl: plentyStatfs,
        collectActiveImpl: () => ({ active: new Set(), systemdOk: true, psOk: true }),
      });
      assert.equal(skipped.exitCode, 0);
      assert.equal(skipped.summary.skipped, true);
      assert.match(skipped.summary.reason, /holds lock/);
    } finally {
      liveLock.release();
    }

    // 2. Stale dead-PID lock -> shared pid-lock.mjs recovers and records .recovered-locks/recovery.jsonl
    fs.writeFileSync(lockFile, `${JSON.stringify({ pid: 999999999, started: Date.now() - 60_000 })}\n`);
    const recovered = await runDiskGc({
      workRoot,
      dataPath: workRoot,
      rootPath: root,
      cacheDir,
      dryRun: false,
      skipPodman: true,
      statfsSyncImpl: plentyStatfs,
      collectActiveImpl: () => ({ active: new Set(), systemdOk: true, psOk: true }),
    });
    assert.equal(recovered.exitCode, 0);
    assert.equal(Boolean(recovered.summary.skipped), false);
    assert.equal(fs.existsSync(lockFile), false, 'lock must be released after run');
    const recoveryLog = path.join(cacheDir, '.recovered-locks', 'recovery.jsonl');
    assert.equal(fs.existsSync(recoveryLog), true, 'pid-lock.mjs must record stale lock recovery');
    assert.match(fs.readFileSync(recoveryLog, 'utf8'), /"deadPid":999999999/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
