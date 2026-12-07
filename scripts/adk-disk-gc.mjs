#!/usr/bin/env node
/**
 * adk-disk-gc.mjs — Shared ADK automatic disk garbage collector.
 *
 * Zero external dependencies (Node.js ESM).
 * Uses shared scripts/lib/pid-lock.mjs for PID locking and stale-lock recovery.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GIB, getDiskSpaceStats } from './lib/disk-free.mjs';
import { acquirePidLockSync } from './lib/pid-lock.mjs';
import { collectActiveWorkdirs, scanCompletedWorkdirs } from './lib/adk-disk-gc-scan.mjs';
import { runStage1, runStage2, runStage2b, runStage3 } from './lib/adk-disk-gc-stages.mjs';
import { createNotifier } from './notify.mjs';

const DEFAULT_CRITICAL_GIB = 40;
const DEFAULT_ALERT_GIB = 35;

function formatGiB(bytes) {
  return `${(bytes / GIB).toFixed(2)} GiB`;
}

function usage() {
  console.log(
    [
      'Usage: adk-disk-gc.mjs [options]',
      '  --work-root <dir>       Completed workdirs root (env: ADK_WORK_ROOT)',
      '  --data-path <dir>       Data filesystem path for Stage 1/2/2b (env: ADK_DATA_PATH)',
      '  --root-path <dir>       Root filesystem path for Stage 3 (env: ADK_ROOT_PATH, default: /)',
      '  --cache-dir <dir>       Cache directory for gc.log/gc.lock (env: ADK_DISK_GC_CACHE_DIR)',
      '  --progress-root <dir>   Optional progress dir for deploy-plan.json protection (env: ADK_PROGRESS_ROOT)',
      '  --backup-root <dir>     Deploy backup root for Stage 3 retention (env: ADK_DEPLOY_BACKUP_ROOT)',
      '  --tmp-root <dir>        Deploy tmp root for Stage 3 retention (env: ADK_DEPLOY_TMP_ROOT)',
      '  --keep-backups <n>      Number of backup-deploy-* dirs to keep (default: 3)',
      '  --keep-failed <n>       Number of latest failed deploy-* dirs to keep (default: 1)',
      '  --critical-gib <n>      Stage 3 trigger threshold in GiB (default: 40)',
      '  --alert-gib <n>         Unresolved post-GC alert threshold in GiB (default: 35)',
      '  --notify-cmd <cmd>      Optional shell command to invoke on unresolved alert (env: ADK_DISK_GC_NOTIFY_CMD)',
      '  --notify-config <path>  Optional JSON config for scripts/notify.mjs (env: ADK_DISK_GC_NOTIFY_CONFIG)',
      '  --skip-podman           Skip podman image/volume prune in Stage 3',
      '  --dry-run               Report actions without modifying files or gc.log',
      '  --help                  Show this help',
    ].join('\n'),
  );
}

export function parseArgs(argv, env = process.env) {
  const defaultWorkRoot = env.ADK_WORK_ROOT || path.join(os.homedir(), 'work');
  const defaultCacheDir =
    env.ADK_DISK_GC_CACHE_DIR ||
    path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'adk-disk-gc');

  const opts = {
    workRoot: defaultWorkRoot,
    dataPath: env.ADK_DATA_PATH || null,
    rootPath: env.ADK_ROOT_PATH || '/',
    cacheDir: defaultCacheDir,
    progressRoot: env.ADK_PROGRESS_ROOT || null,
    backupRoot: env.ADK_DEPLOY_BACKUP_ROOT || null,
    tmpRoot: env.ADK_DEPLOY_TMP_ROOT || null,
    keepBackups: env.ADK_DEPLOY_KEEP_BACKUPS ? Number(env.ADK_DEPLOY_KEEP_BACKUPS) : 3,
    keepFailed: env.ADK_DEPLOY_KEEP_FAILED ? Number(env.ADK_DEPLOY_KEEP_FAILED) : 1,
    criticalGib: env.ADK_DISK_GC_CRITICAL_GIB ? Number(env.ADK_DISK_GC_CRITICAL_GIB) : DEFAULT_CRITICAL_GIB,
    alertGib: env.ADK_DISK_GC_ALERT_GIB ? Number(env.ADK_DISK_GC_ALERT_GIB) : DEFAULT_ALERT_GIB,
    notifyCmd: env.ADK_DISK_GC_NOTIFY_CMD || null,
    notifyConfig: env.ADK_DISK_GC_NOTIFY_CONFIG || null,
    skipPodman: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--skip-podman':
        opts.skipPodman = true;
        break;
      case '--work-root':
        opts.workRoot = argv[++i];
        break;
      case '--data-path':
        opts.dataPath = argv[++i];
        break;
      case '--root-path':
        opts.rootPath = argv[++i];
        break;
      case '--cache-dir':
        opts.cacheDir = argv[++i];
        break;
      case '--progress-root':
        opts.progressRoot = argv[++i];
        break;
      case '--backup-root':
        opts.backupRoot = argv[++i];
        break;
      case '--tmp-root':
        opts.tmpRoot = argv[++i];
        break;
      case '--keep-backups':
        opts.keepBackups = Number(argv[++i]);
        break;
      case '--keep-failed':
        opts.keepFailed = Number(argv[++i]);
        break;
      case '--critical-gib':
        opts.criticalGib = Number(argv[++i]);
        break;
      case '--alert-gib':
        opts.alertGib = Number(argv[++i]);
        break;
      case '--notify-cmd':
        opts.notifyCmd = argv[++i];
        break;
      case '--notify-config':
        opts.notifyConfig = argv[++i];
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.dataPath) {
    opts.dataPath = fs.existsSync(opts.workRoot) ? opts.workRoot : opts.rootPath;
  }

  return opts;
}

async function dispatchAlert({
  message,
  summary,
  notifyImpl,
  notifyCmd,
  notifyConfig,
  env = process.env,
}) {
  if (typeof notifyImpl === 'function') {
    return await notifyImpl({ message, summary });
  }

  if (notifyCmd) {
    execFileSync('sh', ['-c', notifyCmd], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...env,
        ADK_DISK_GC_ALERT_MESSAGE: message,
        ADK_DISK_GC_SUMMARY_JSON: JSON.stringify(summary),
      },
    });
    return { sent: true, transport: 'notify-cmd' };
  }

  if (notifyConfig && fs.existsSync(notifyConfig)) {
    const raw = JSON.parse(fs.readFileSync(notifyConfig, 'utf8'));
    const notifyOpts = raw.notify || raw;
    const token = raw.tokenEnv ? env[raw.tokenEnv] : env.DISCORD_BOT_TOKEN;
    const notifier = createNotifier(notifyOpts, { token, env });
    const receipt = await notifier.send({
      channelId: raw.channelId,
      stage: raw.stage || 'disk-gc',
      content: message,
    });
    return { sent: true, transport: notifier.kind, receipt };
  }

  const channel = env.ADK_DISK_GC_NOTIFY_CHANNEL;
  if (channel && env.NAIA_MESSENGER_URL && env.NAIA_MESSENGER_TOKEN) {
    const notifier = createNotifier({ kind: 'messenger', channel }, { env });
    const receipt = await notifier.send({ stage: 'disk-gc', content: message });
    return { sent: true, transport: 'messenger', receipt };
  }

  if (channel && env.DISCORD_BOT_TOKEN) {
    const notifier = createNotifier({ kind: 'discord' }, { token: env.DISCORD_BOT_TOKEN, env });
    const receipt = await notifier.send({ channelId: channel, content: message });
    return { sent: true, transport: 'discord', receipt };
  }

  return { sent: false, reason: 'no-notify-target-configured' };
}

export async function runDiskGc(options = {}) {
  const env = options.env || process.env;
  const workRoot = options.workRoot || env.ADK_WORK_ROOT || path.join(os.homedir(), 'work');
  const rootPath = options.rootPath || env.ADK_ROOT_PATH || '/';
  const dataPath = options.dataPath || env.ADK_DATA_PATH || (fs.existsSync(workRoot) ? workRoot : rootPath);
  const cacheDir =
    options.cacheDir ||
    env.ADK_DISK_GC_CACHE_DIR ||
    path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'adk-disk-gc');
  const progressRoot = options.progressRoot || env.ADK_PROGRESS_ROOT || null;
  const backupRoot = options.backupRoot || env.ADK_DEPLOY_BACKUP_ROOT || null;
  const tmpRoot = options.tmpRoot || env.ADK_DEPLOY_TMP_ROOT || null;
  const keepBackups = options.keepBackups ?? 3;
  const keepFailed = options.keepFailed ?? 1;
  const criticalGib = options.criticalGib ?? DEFAULT_CRITICAL_GIB;
  const alertGib = options.alertGib ?? DEFAULT_ALERT_GIB;
  const notifyCmd = options.notifyCmd || null;
  const notifyConfig = options.notifyConfig || null;
  const notifyImpl = options.notifyImpl || null;
  const skipPodman = Boolean(options.skipPodman);
  const dryRun = Boolean(options.dryRun);
  const statfsSyncImpl = options.statfsSyncImpl;
  const collectActiveImpl = options.collectActiveImpl;

  const logFile = path.join(cacheDir, 'gc.log');
  const lockFile = path.join(cacheDir, 'gc.lock');
  const startedAt = new Date().toISOString();
  const warnings = [];
  const getSpace = (target) => getDiskSpaceStats(target, { statfsSyncImpl });

  let lockHandle = null;
  if (!dryRun) {
    try {
      lockHandle = acquirePidLockSync(lockFile);
    } catch (err) {
      if (err?.code === 'EEXIST') {
        return {
          exitCode: 0,
          summary: {
            ts: startedAt,
            dry_run: false,
            skipped: true,
            reason: 'another adk-disk-gc instance holds lock',
          },
        };
      }
      throw err;
    }
  }

  try {
    const beforeRoot = getSpace(rootPath);
    const beforeData = getSpace(dataPath);
    const nowMs = Date.now();

    const { active, systemdOk, psOk } = collectActiveImpl
      ? collectActiveImpl({ workRoot, progressRoot, warnings })
      : collectActiveWorkdirs({ workRoot, progressRoot, warnings });

    if (!systemdOk && !psOk) {
      warnings.push('both systemctl and ps failed; aborting Stage 1 and Stage 2 for safety');
    }

    const completed = systemdOk || psOk ? scanCompletedWorkdirs(workRoot, active, nowMs) : [];

    const stage1 = runStage1({ completed, dryRun, dataPath, getSpace, warnings });
    const midData = getSpace(dataPath);
    const effectiveDataFreeBytes = dryRun ? midData.freeBytes + stage1.estBytes : midData.freeBytes;

    const stage2 = runStage2({ completed, effectiveDataFreeBytes, dryRun, dataPath, getSpace, warnings });
    const afterS2Data = getSpace(dataPath);
    const effectiveAfterS2Bytes = dryRun
      ? effectiveDataFreeBytes + stage2.estBytes
      : afterS2Data.freeBytes;

    const stage2b = runStage2b({
      completed,
      workRoot,
      nowMs,
      effectiveAfterS2Bytes,
      stage1Candidates: stage1.candidates,
      stage2SelectedTrees: stage2.selectedTrees,
      dryRun,
      dataPath,
      getSpace,
      warnings,
    });

    const stage3 = runStage3({
      midRootFreeGib: getSpace(rootPath).freeGib,
      criticalGib,
      backupRoot,
      tmpRoot,
      keepBackups,
      keepFailed,
      skipPodman,
      dryRun,
      warnings,
    });

    const afterRoot = getSpace(rootPath);
    const afterData = getSpace(dataPath);

    let alertTriggered = false;
    let alertResult = null;
    let exitCode = 0;

    if (afterRoot.freeGib < alertGib) {
      alertTriggered = true;
      warnings.push(
        `CRITICAL: ${rootPath} free space remains ${afterRoot.freeGib} GiB (< ${alertGib} GiB) on ${os.hostname()} after adk-disk-gc`,
      );
      if (!dryRun) exitCode = 2;
    }

    const summary = {
      ts: startedAt,
      finished_at: new Date().toISOString(),
      host: os.hostname(),
      dry_run: dryRun,
      active_workdirs_protected: active.size,
      completed_workdirs_scanned: completed.length,
      thresholds: { critical_gib: criticalGib, alert_gib: alertGib },
      before: { root_free_gb: beforeRoot.freeGib, data_free_gb: beforeData.freeGib },
      after: { root_free_gb: afterRoot.freeGib, data_free_gb: afterData.freeGib },
      stage1: stage1.report,
      stage2: stage2.report,
      stage2b,
      stage3,
      alert_triggered: alertTriggered,
      alert: null,
      warnings,
    };

    if (alertTriggered && !dryRun) {
      const alertMessage = warnings[warnings.length - 1];
      try {
        alertResult = await dispatchAlert({
          message: alertMessage,
          summary,
          notifyImpl,
          notifyCmd,
          notifyConfig,
          env,
        });
      } catch (err) {
        alertResult = { sent: false, error: err?.message || String(err) };
        warnings.push(`alert dispatch failed: ${alertResult.error}`);
      }
      summary.alert = alertResult;
    }

    if (!dryRun) {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.appendFileSync(logFile, `${JSON.stringify(summary)}\n`, 'utf8');
    }

    return { exitCode, summary };
  } finally {
    if (lockHandle) lockHandle.release();
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    usage();
    return 1;
  }

  if (opts.help) {
    usage();
    return 0;
  }

  const { exitCode, summary } = await runDiskGc(opts);

  if (opts.dryRun) {
    console.log(
      `[adk-disk-gc --dry-run] root free=${summary.before.root_free_gb}G, data free=${summary.before.data_free_gb}G, protected=${summary.active_workdirs_protected}`,
    );
    console.log(
      `  Stage 1 (cache dirs, >6h): candidates=${summary.stage1.candidates}, est=${formatGiB(summary.stage1.estimated_reclaim_bytes)}`,
    );
    console.log(
      `  Stage 2 (tree/, >72h): triggered=${summary.stage2.triggered}, eligible_total=${summary.stage2.eligible_trees_total}, needed=${summary.stage2.candidates_needed}`,
    );
    console.log(
      `  Stage 3 (root free<${opts.criticalGib}G): triggered=${summary.stage3.triggered}, actions=${JSON.stringify(summary.stage3.actions)}`,
    );
    if (summary.warnings.length > 0) {
      console.warn(`  Warnings: ${summary.warnings.join('; ')}`);
    }
  } else {
    console.log(JSON.stringify(summary));
    if (summary.warnings.length > 0) {
      console.error(`[adk-disk-gc warnings] ${summary.warnings.join('; ')}`);
    }
  }

  return exitCode;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runCli()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err?.stack || err?.message || String(err));
      process.exit(1);
    });
}
