#!/usr/bin/env node
/**
 * adk-disk-gc.mjs — Shared ADK automatic disk garbage collector.
 *
 * Zero external dependencies (Node.js ESM).
 * All paths and thresholds are configurable via CLI flags or environment variables
 * (no instance-specific hardcoded paths).
 *
 * Stages:
 *   Stage 1 (always safe): Completed workdirs (.done exists, mtime > 6h, not active)
 *     -> remove rebuildable cache dirs (node_modules, target, .next, .venv, __pycache__)
 *        without descending into .git.
 *   Stage 2 (when dataPath free < 150 GiB): Completed workdirs (.done exists, mtime > 72h, not active)
 *     -> remove tree/ working copy ONLY (preserving RESULT.md, PLAN.md, logs, .done, etc.),
 *        oldest-first until dataPath free >= 200 GiB.
 *   Stage 2b (emergency, after Stage 1 + Stage 2):
 *     - Stage 2b-cache (dataPath free < 100 GiB): completed workdirs (> 1h) cache dirs
 *       (+ dist, .vite, .turbo).
 *     - Stage 2b-superseded (dataPath free < 100 GiB): completed review trees (rv-<id>/tree, > 15m),
 *       superseded -fx1/-fx2 trees (> 30m), completed baseline/mutation dirs (> 2h).
 *     - Stage 2b-tree (dataPath free < 80 GiB): completed workdirs (> 24h) tree/ oldest-first
 *       until dataPath free >= 150 GiB.
 *   Stage 3 (when rootPath free < criticalGib, default 40 GiB):
 *     - If --backup-root or --tmp-root is provided, run deploy-retention pruning.
 *     - If podman exists (and --skip-podman is not set), run podman image/volume prune -f.
 *     - If rootPath free remains < alertGib (default 35 GiB):
 *         - On --dry-run: print stdout report only without touching gc.log or sending alerts.
 *         - On real run: send alert via --notify-cmd or scripts/notify.mjs and exit with code 2.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GIB, getDiskSpaceStats } from './lib/disk-free.mjs';
import { pruneDeployArtifacts } from './lib/deploy-retention.mjs';
import { createNotifier } from './notify.mjs';

const STAGE1_MIN_AGE_MS = 6 * 3600 * 1000;
const STAGE2_MIN_AGE_MS = 72 * 3600 * 1000;
const STAGE2_TRIGGER_GIB = 150;
const STAGE2_TARGET_GIB = 200;
const STAGE2B_CACHE_MIN_AGE_MS = 1 * 3600 * 1000;
const STAGE2B_CACHE_TRIGGER_GIB = 100;
const STAGE2B_TREE_MIN_AGE_MS = 24 * 3600 * 1000;
const STAGE2B_TREE_TRIGGER_GIB = 80;
const STAGE2B_TREE_TARGET_GIB = 150;
const DEFAULT_CRITICAL_GIB = 40;
const DEFAULT_ALERT_GIB = 35;

const CACHE_DIR_NAMES = new Set([
  'node_modules',
  'target',
  '.next',
  '.venv',
  '__pycache__',
]);

const STAGE2B_CACHE_DIR_NAMES = new Set([
  ...CACHE_DIR_NAMES,
  'dist',
  '.vite',
  '.turbo',
]);

const MAX_WALK_DEPTH = 4;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

function acquireLock(cacheDir, lockFile) {
  fs.mkdirSync(cacheDir, { recursive: true });
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const content = fs.readFileSync(lockFile, 'utf8').trim().split(/\s+/);
      const pid = Number(content[0]);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          // Stale lock
        }
      }
    } catch {
      // Unreadable lock, treat as stale
    }
    try {
      fs.unlinkSync(lockFile);
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
      fs.closeSync(fd);
      return true;
    } catch {
      return false;
    }
  }
}

function releaseLock(lockFile) {
  try {
    fs.unlinkSync(lockFile);
  } catch {
    // ignore
  }
}

function buildWorkRootPattern(workRoot) {
  const roots = new Set([path.resolve(workRoot)]);
  try {
    roots.add(fs.realpathSync(workRoot));
  } catch {
    // ignore
  }
  const alts = [...roots].map((r) => escapeRegex(r.replace(/\/+$/, ''))).join('|');
  return new RegExp(`(?:${alts})\\/([A-Za-z0-9._-]+)`, 'g');
}

function collectActiveWorkdirs({ workRoot, progressRoot, warnings }) {
  const active = new Set();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const dbusAddr = process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`;
  const sysEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: runtimeDir,
    DBUS_SESSION_BUS_ADDRESS: dbusAddr,
  };
  const workPathRe = buildWorkRootPattern(workRoot);

  let systemdOk = false;
  try {
    const out = execFileSync(
      'systemctl',
      [
        '--user',
        'list-units',
        '--all',
        '--state=running,activating',
        '--no-legend',
        '--no-pager',
        '--full',
        'q-*',
        'w-*',
        'rv-*',
      ],
      { encoding: 'utf8', env: sysEnv, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    systemdOk = true;
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const unit = trimmed.split(/\s+/)[0];
      for (const prefix of ['q-', 'w-']) {
        if (unit.startsWith(prefix)) {
          const stripped = unit.slice(prefix.length).replace(/\.(service|scope)$/, '');
          if (stripped) active.add(stripped);
        }
      }
      if (unit.startsWith('rv-')) {
        const stripped = unit.replace(/\.(service|scope)$/, '');
        if (stripped) active.add(stripped);
      }
      for (const m of trimmed.matchAll(workPathRe)) {
        if (m[1]) active.add(m[1]);
      }
    }
  } catch (err) {
    warnings.push(`systemctl --user failed: ${err.message.split('\n')[0]}`);
  }

  let psOk = false;
  try {
    const psOut = execFileSync('ps', ['-eo', 'args='], {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    psOk = true;
    for (const m of psOut.matchAll(workPathRe)) {
      if (m[1]) active.add(m[1]);
    }
  } catch (err) {
    warnings.push(`ps failed: ${err.message.split('\n')[0]}`);
  }

  // Protect workdirs pinned in deploy-plan.json gates if progressRoot is configured
  if (progressRoot) {
    try {
      if (fs.existsSync(progressRoot)) {
        for (const entry of fs.readdirSync(progressRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const planPath = path.join(progressRoot, entry.name, 'gates', 'deploy-plan.json');
          if (!fs.existsSync(planPath)) continue;
          try {
            const content = fs.readFileSync(planPath, 'utf8');
            for (const m of content.matchAll(workPathRe)) {
              if (m[1]) active.add(m[1]);
            }
          } catch {
            // ignore unreadable deploy-plan.json
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // Protect existing workdirs referenced in pending inbox/*.md briefs
  try {
    const inboxDir = path.join(workRoot, 'inbox');
    if (fs.existsSync(inboxDir) && fs.existsSync(workRoot)) {
      const existingDirs = new Set(
        fs
          .readdirSync(workRoot, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
          .map((e) => e.name),
      );
      for (const ent of fs.readdirSync(inboxDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        try {
          const content = fs.readFileSync(path.join(inboxDir, ent.name), 'utf8');
          for (const dirName of existingDirs) {
            if (content.includes(dirName)) active.add(dirName);
          }
        } catch {
          // ignore unreadable brief
        }
      }
    }
  } catch {
    // ignore
  }

  return { active, systemdOk, psOk };
}

function measureDirsBytes(paths) {
  const sizes = new Map();
  if (paths.length === 0) return sizes;

  const BATCH = 100;
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    let stdout = '';
    try {
      stdout = execFileSync('du', ['-sk', '--', ...batch], {
        encoding: 'utf8',
        timeout: 120000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (err) {
      stdout = err.stdout ? String(err.stdout) : '';
    }
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      const tabIdx = line.indexOf('\t');
      if (tabIdx === -1) continue;
      const kb = Number(line.slice(0, tabIdx).trim());
      const p = line.slice(tabIdx + 1);
      if (Number.isFinite(kb)) {
        sizes.set(p, kb * 1024);
      }
    }
  }
  return sizes;
}

function findCacheDirsInWorkdir(workdirPath, cacheDirNames = CACHE_DIR_NAMES) {
  const found = [];
  const stack = [{ dir: workdirPath, depth: 0 }];

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth >= MAX_WALK_DEPTH) continue;

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const name = ent.name;
      if (name === '.git') continue;

      const full = path.join(dir, name);
      if (cacheDirNames.has(name)) {
        found.push(full);
      } else {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }

  return found;
}

function isProtectedWorkdir(name, activeSet) {
  if (activeSet.has(name)) return true;
  if (name.startsWith('rv-')) {
    for (const a of activeSet) {
      if (name.startsWith(`rv-${a}-`)) return true;
    }
  }
  return false;
}

function scanCompletedWorkdirs(workRoot, activeSet, nowMs) {
  const completed = [];
  if (!workRoot || !fs.existsSync(workRoot)) return completed;

  let entries;
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch {
    return completed;
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const name = ent.name;
    if (name.startsWith('.')) continue;
    if (isProtectedWorkdir(name, activeSet)) continue;

    const fullPath = path.join(workRoot, name);
    const donePath = path.join(fullPath, '.done');
    let doneStat;
    try {
      doneStat = fs.statSync(donePath);
    } catch {
      continue;
    }

    const ageMs = nowMs - doneStat.mtimeMs;
    completed.push({
      name,
      path: fullPath,
      doneMtimeMs: doneStat.mtimeMs,
      ageMs,
    });
  }

  return completed;
}

function findPodman() {
  for (const p of ['/usr/bin/podman', '/usr/local/bin/podman']) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const out = execFileSync('which', ['podman'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return out;
  } catch {
    // not found
  }
  return null;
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

  let lockHeld = false;
  if (!dryRun) {
    if (!acquireLock(cacheDir, lockFile)) {
      const skipped = {
        ts: startedAt,
        dry_run: false,
        skipped: true,
        reason: 'another adk-disk-gc instance holds lock',
      };
      return { exitCode: 0, summary: skipped };
    }
    lockHeld = true;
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

    // Stage 1: Always safe — cache dirs in completed workdirs (mtime > 6h)
    const stage1Workdirs = completed.filter((w) => w.ageMs > STAGE1_MIN_AGE_MS);
    const stage1Candidates = [];
    for (const w of stage1Workdirs) {
      for (const d of findCacheDirsInWorkdir(w.path)) stage1Candidates.push(d);
    }

    let stage1Removed = 0;
    let stage1Failed = 0;
    let stage1EstBytes = 0;

    if (dryRun) {
      const sizes = measureDirsBytes(stage1Candidates);
      for (const p of stage1Candidates) stage1EstBytes += sizes.get(p) || 0;
    } else if (stage1Candidates.length > 0) {
      const dataBeforeS1 = getSpace(dataPath).freeBytes;
      for (const p of stage1Candidates) {
        try {
          fs.rmSync(p, { recursive: true, force: true });
          stage1Removed++;
        } catch (err) {
          stage1Failed++;
          warnings.push(`stage1 rm failed (${p}): ${err.message}`);
        }
      }
      const dataAfterS1 = getSpace(dataPath).freeBytes;
      stage1EstBytes = Math.max(0, dataAfterS1 - dataBeforeS1);
    }

    // Stage 2: When dataPath free < 150 GiB — remove tree/ from completed (>72h)
    const midData = getSpace(dataPath);
    const effectiveDataFreeBytes = dryRun
      ? midData.freeBytes + stage1EstBytes
      : midData.freeBytes;
    const effectiveDataFreeGib = effectiveDataFreeBytes / GIB;

    let stage2Triggered = false;
    let stage2EligibleTotal = 0;
    let stage2CandidateCount = 0;
    let stage2Removed = 0;
    let stage2Failed = 0;
    let stage2EstBytes = 0;
    const stage2SelectedTrees = new Set();

    if (effectiveDataFreeGib < STAGE2_TRIGGER_GIB) {
      stage2Triggered = true;
      const stage2Workdirs = completed
        .filter((w) => w.ageMs > STAGE2_MIN_AGE_MS)
        .sort((a, b) => a.doneMtimeMs - b.doneMtimeMs);

      const treePaths = [];
      for (const w of stage2Workdirs) {
        const treePath = path.join(w.path, 'tree');
        try {
          if (fs.lstatSync(treePath).isDirectory()) treePaths.push(treePath);
        } catch {
          // no tree/
        }
      }
      stage2EligibleTotal = treePaths.length;

      if (dryRun) {
        let simFreeBytes = effectiveDataFreeBytes;
        const targetBytes = STAGE2_TARGET_GIB * GIB;
        const BATCH = 20;
        for (let i = 0; i < treePaths.length && simFreeBytes < targetBytes; i += BATCH) {
          const batch = treePaths.slice(i, i + BATCH);
          const sizes = measureDirsBytes(batch);
          for (const tp of batch) {
            if (simFreeBytes >= targetBytes) break;
            const sz = sizes.get(tp) || 0;
            stage2CandidateCount++;
            stage2EstBytes += sz;
            simFreeBytes += sz;
            stage2SelectedTrees.add(tp);
          }
        }
      } else {
        const dataBeforeS2 = getSpace(dataPath).freeBytes;
        for (const tp of treePaths) {
          if (getSpace(dataPath).freeBytes / GIB >= STAGE2_TARGET_GIB) break;
          stage2CandidateCount++;
          try {
            fs.rmSync(tp, { recursive: true, force: true });
            stage2Removed++;
            stage2SelectedTrees.add(tp);
          } catch (err) {
            stage2Failed++;
            warnings.push(`stage2 rm failed (${tp}): ${err.message}`);
          }
        }
        const dataAfterS2 = getSpace(dataPath).freeBytes;
        stage2EstBytes = Math.max(0, dataAfterS2 - dataBeforeS2);
      }
    }

    // Stage 2b (emergency)
    const afterS2Data = getSpace(dataPath);
    const effectiveAfterS2Bytes = dryRun
      ? effectiveDataFreeBytes + stage2EstBytes
      : afterS2Data.freeBytes;
    const effectiveAfterS2Gib = effectiveAfterS2Bytes / GIB;

    let stage2bCacheTriggered = false;
    let stage2bCacheWorkdirsEligible = 0;
    const stage2bCacheCandidates = [];
    let stage2bCacheRemoved = 0;
    let stage2bCacheFailed = 0;
    let stage2bCacheEstBytes = 0;

    if (effectiveAfterS2Gib < STAGE2B_CACHE_TRIGGER_GIB) {
      stage2bCacheTriggered = true;
      const stage1CandidateSet = new Set(stage1Candidates);
      const stage2bCacheWorkdirs = completed.filter((w) => w.ageMs > STAGE2B_CACHE_MIN_AGE_MS);
      stage2bCacheWorkdirsEligible = stage2bCacheWorkdirs.length;
      for (const w of stage2bCacheWorkdirs) {
        const treePath = path.join(w.path, 'tree');
        for (const d of findCacheDirsInWorkdir(w.path, STAGE2B_CACHE_DIR_NAMES)) {
          if (dryRun) {
            if (stage1CandidateSet.has(d)) continue;
            if (
              stage2SelectedTrees.has(treePath) &&
              (d === treePath || d.startsWith(`${treePath}${path.sep}`))
            ) {
              continue;
            }
          }
          stage2bCacheCandidates.push(d);
        }
      }

      if (dryRun) {
        const sizes = measureDirsBytes(stage2bCacheCandidates);
        for (const p of stage2bCacheCandidates) stage2bCacheEstBytes += sizes.get(p) || 0;
      } else if (stage2bCacheCandidates.length > 0) {
        const dataBeforeS2bC = getSpace(dataPath).freeBytes;
        for (const p of stage2bCacheCandidates) {
          try {
            fs.rmSync(p, { recursive: true, force: true });
            stage2bCacheRemoved++;
          } catch (err) {
            stage2bCacheFailed++;
            warnings.push(`stage2b-cache rm failed (${p}): ${err.message}`);
          }
        }
        const dataAfterS2bC = getSpace(dataPath).freeBytes;
        stage2bCacheEstBytes = Math.max(0, dataAfterS2bC - dataBeforeS2bC);
      }
    }

    let stage2bSupTriggered = false;
    const stage2bSupCandidates = [];
    let stage2bSupRemoved = 0;
    let stage2bSupFailed = 0;
    let stage2bSupEstBytes = 0;

    if (effectiveAfterS2Gib < STAGE2B_CACHE_TRIGGER_GIB) {
      stage2bSupTriggered = true;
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
            stage2bSupCandidates.push(treePath);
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
            if (nowMs - supStat.ctimeMs > 5 * 60 * 1000) {
              stage2bSupCandidates.push(treePath);
            }
          } catch {
            // ignore
          }
        }
        if (w.ageMs > 2 * 3600 * 1000) {
          for (const sub of ['baseline', 'mutation']) {
            const sp = path.join(w.path, sub);
            if (fs.existsSync(sp)) stage2bSupCandidates.push(sp);
          }
        }
      }
      if (dryRun) {
        const sizes = measureDirsBytes(stage2bSupCandidates);
        for (const p of stage2bSupCandidates) stage2bSupEstBytes += sizes.get(p) || 0;
      } else if (stage2bSupCandidates.length > 0) {
        const dataBeforeSup = getSpace(dataPath).freeBytes;
        for (const p of stage2bSupCandidates) {
          try {
            fs.rmSync(p, { recursive: true, force: true });
            stage2bSupRemoved++;
          } catch (err) {
            stage2bSupFailed++;
            warnings.push(`stage2b-superseded rm failed (${p}): ${err.message}`);
          }
        }
        const dataAfterSup = getSpace(dataPath).freeBytes;
        stage2bSupEstBytes = Math.max(0, dataAfterSup - dataBeforeSup);
      }
    }

    const afterS2bCacheData = getSpace(dataPath);
    const effectiveAfterS2bCacheBytes = dryRun
      ? effectiveAfterS2Bytes + stage2bCacheEstBytes + stage2bSupEstBytes
      : afterS2bCacheData.freeBytes;
    const effectiveAfterS2bCacheGib = effectiveAfterS2bCacheBytes / GIB;

    let stage2bTreeTriggered = false;
    let stage2bTreeEligibleTotal = 0;
    let stage2bTreeCandidateCount = 0;
    let stage2bTreeRemoved = 0;
    let stage2bTreeFailed = 0;
    let stage2bTreeEstBytes = 0;

    if (effectiveAfterS2bCacheGib < STAGE2B_TREE_TRIGGER_GIB) {
      stage2bTreeTriggered = true;
      const stage2bTreeWorkdirs = completed
        .filter((w) => w.ageMs > STAGE2B_TREE_MIN_AGE_MS)
        .sort((a, b) => a.doneMtimeMs - b.doneMtimeMs);

      const treePaths2b = [];
      for (const w of stage2bTreeWorkdirs) {
        const treePath = path.join(w.path, 'tree');
        if (stage2SelectedTrees.has(treePath)) continue;
        try {
          if (fs.lstatSync(treePath).isDirectory()) treePaths2b.push(treePath);
        } catch {
          // no tree/
        }
      }
      stage2bTreeEligibleTotal = treePaths2b.length;

      if (dryRun) {
        let simFreeBytes = effectiveAfterS2bCacheBytes;
        const targetBytes = STAGE2B_TREE_TARGET_GIB * GIB;
        const BATCH = 20;
        for (let i = 0; i < treePaths2b.length && simFreeBytes < targetBytes; i += BATCH) {
          const batch = treePaths2b.slice(i, i + BATCH);
          const sizes = measureDirsBytes(batch);
          for (const tp of batch) {
            if (simFreeBytes >= targetBytes) break;
            const sz = sizes.get(tp) || 0;
            stage2bTreeCandidateCount++;
            stage2bTreeEstBytes += sz;
            simFreeBytes += sz;
          }
        }
      } else {
        const dataBeforeS2bT = getSpace(dataPath).freeBytes;
        for (const tp of treePaths2b) {
          if (getSpace(dataPath).freeBytes / GIB >= STAGE2B_TREE_TARGET_GIB) break;
          stage2bTreeCandidateCount++;
          try {
            fs.rmSync(tp, { recursive: true, force: true });
            stage2bTreeRemoved++;
          } catch (err) {
            stage2bTreeFailed++;
            warnings.push(`stage2b-tree rm failed (${tp}): ${err.message}`);
          }
        }
        const dataAfterS2bT = getSpace(dataPath).freeBytes;
        stage2bTreeEstBytes = Math.max(0, dataAfterS2bT - dataBeforeS2bT);
      }
    }

    // Stage 3: When rootPath free < criticalGib — deploy retention + podman prune
    const midRoot = getSpace(rootPath);
    let stage3Triggered = false;
    let stage3PodmanFound = false;
    let stage3DeployRetention = null;
    const stage3Actions = [];

    if (midRoot.freeGib < criticalGib) {
      stage3Triggered = true;

      if (backupRoot || tmpRoot) {
        stage3DeployRetention = pruneDeployArtifacts({
          tmpRoot,
          backupRoot,
          keepBackups,
          keepFailed,
          dryRun,
        });
        warnings.push(...stage3DeployRetention.warnings);
        if (dryRun) {
          stage3Actions.push(
            `would prune deploy artifacts: backups=${stage3DeployRetention.backups.wouldRemove.length}, tmp_subdirs=${stage3DeployRetention.tmp.wouldRemoveSubdirs.length}`,
          );
        } else {
          stage3Actions.push(
            `pruned deploy artifacts: backups=${stage3DeployRetention.backups.removed.length}, tmp_subdirs=${stage3DeployRetention.tmp.removedSubdirs.length}`,
          );
        }
      }

      if (!skipPodman) {
        const podmanBin = findPodman();
        if (podmanBin) {
          stage3PodmanFound = true;
          if (dryRun) {
            stage3Actions.push('would run: podman image prune -f');
            stage3Actions.push('would run: podman volume prune -f');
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
                stage3Actions.push(`podman ${args.join(' ')}: ok`);
              } catch (err) {
                const msg = `podman ${args.join(' ')} failed: ${err.message.split('\n')[0]}`;
                stage3Actions.push(msg);
                warnings.push(msg);
              }
            }
          }
        } else {
          stage3Actions.push('podman not found');
        }
      }
    }

    const afterRoot = getSpace(rootPath);
    const afterData = getSpace(dataPath);

    let alertTriggered = false;
    let alertResult = null;
    let exitCode = 0;

    if (afterRoot.freeGib < alertGib) {
      alertTriggered = true;
      const alertMessage = `CRITICAL: ${rootPath} free space remains ${afterRoot.freeGib} GiB (< ${alertGib} GiB) on ${os.hostname()} after adk-disk-gc`;
      warnings.push(alertMessage);

      if (!dryRun) {
        exitCode = 2;
      }
    }

    const summary = {
      ts: startedAt,
      finished_at: new Date().toISOString(),
      host: os.hostname(),
      dry_run: dryRun,
      active_workdirs_protected: active.size,
      completed_workdirs_scanned: completed.length,
      thresholds: {
        critical_gib: criticalGib,
        alert_gib: alertGib,
      },
      before: {
        root_free_gb: beforeRoot.freeGib,
        data_free_gb: beforeData.freeGib,
      },
      after: {
        root_free_gb: afterRoot.freeGib,
        data_free_gb: afterData.freeGib,
      },
      stage1: {
        workdirs_eligible: stage1Workdirs.length,
        candidates: stage1Candidates.length,
        removed: stage1Removed,
        failed: stage1Failed,
        estimated_reclaim_bytes: stage1EstBytes,
        estimated_reclaim_gb: Number((stage1EstBytes / GIB).toFixed(2)),
      },
      stage2: {
        triggered: stage2Triggered,
        eligible_trees_total: stage2EligibleTotal,
        candidates_needed: stage2CandidateCount,
        removed: stage2Removed,
        failed: stage2Failed,
        estimated_reclaim_bytes: stage2EstBytes,
        estimated_reclaim_gb: Number((stage2EstBytes / GIB).toFixed(2)),
      },
      stage2b: {
        superseded: {
          triggered: stage2bSupTriggered,
          candidates: stage2bSupCandidates.length,
          removed: stage2bSupRemoved,
          failed: stage2bSupFailed,
          estimated_reclaim_bytes: stage2bSupEstBytes,
          estimated_reclaim_gb: Number((stage2bSupEstBytes / GIB).toFixed(2)),
        },
        cache: {
          triggered: stage2bCacheTriggered,
          workdirs_eligible: stage2bCacheWorkdirsEligible,
          candidates: stage2bCacheCandidates.length,
          removed: stage2bCacheRemoved,
          failed: stage2bCacheFailed,
          estimated_reclaim_bytes: stage2bCacheEstBytes,
          estimated_reclaim_gb: Number((stage2bCacheEstBytes / GIB).toFixed(2)),
        },
        tree: {
          triggered: stage2bTreeTriggered,
          eligible_trees_total: stage2bTreeEligibleTotal,
          candidates_needed: stage2bTreeCandidateCount,
          removed: stage2bTreeRemoved,
          failed: stage2bTreeFailed,
          estimated_reclaim_bytes: stage2bTreeEstBytes,
          estimated_reclaim_gb: Number((stage2bTreeEstBytes / GIB).toFixed(2)),
        },
      },
      stage3: {
        triggered: stage3Triggered,
        podman_found: stage3PodmanFound,
        deploy_retention: stage3DeployRetention,
        actions: stage3Actions,
      },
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
    if (lockHeld) releaseLock(lockFile);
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
