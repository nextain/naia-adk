/**
 * adk-disk-gc-scan.mjs — Workdir scanning, active-process protection,
 * cache directory discovery, and directory byte measurement helpers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const CACHE_DIR_NAMES = new Set([
  'node_modules',
  'target',
  '.next',
  '.venv',
  '__pycache__',
]);

export const STAGE2B_CACHE_DIR_NAMES = new Set([
  ...CACHE_DIR_NAMES,
  'dist',
  '.vite',
  '.turbo',
]);

export const MAX_WALK_DEPTH = 4;

export function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildWorkRootPattern(workRoot) {
  const roots = new Set([path.resolve(workRoot)]);
  try {
    roots.add(fs.realpathSync(workRoot));
  } catch {
    // ignore
  }
  const alts = [...roots].map((r) => escapeRegex(r.replace(/\/+$/, ''))).join('|');
  return new RegExp(`(?:${alts})\\/([A-Za-z0-9._-]+)`, 'g');
}

export function collectActiveWorkdirs({ workRoot, progressRoot, warnings }) {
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

export function measureDirsBytes(paths) {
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

export function findCacheDirsInWorkdir(workdirPath, cacheDirNames = CACHE_DIR_NAMES) {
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

export function isProtectedWorkdir(name, activeSet) {
  if (activeSet.has(name)) return true;
  if (name.startsWith('rv-')) {
    for (const a of activeSet) {
      if (name.startsWith(`rv-${a}-`)) return true;
    }
  }
  return false;
}

export function scanCompletedWorkdirs(workRoot, activeSet, nowMs) {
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

export function findPodman() {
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
