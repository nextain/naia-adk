#!/usr/bin/env node
// Role wake single source. One instance file names the live workspace, the wake
// boxes and every role; delivery, consumer checks, the role-session table and
// wake-box retention all read that file. See docs/guides/role-wake-registry.md.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ledgerPath, readLedgerFileSync, resolveConfigPath, wakeHeader } from './work-ledger/ledger.mjs';
import {
  FAIL_WAKE_RE as SCRIPT_FAIL_WAKE_RE,
  WORK_WAKE_RE as SCRIPT_WORK_WAKE_RE,
  failWakeAckPathFor,
  isWorkEventTerminal as scriptIsWorkEventTerminal,
  parseFailWakeFile,
  parseWorkWakeFile,
  resolveWorkLedgerLocation,
  sharedWorkLedgerDir,
} from './work-ledger/ledger.mjs';

// Strict wake file names (single source: scripts/work-ledger/ledger.mjs).
export const WORK_WAKE_RE = SCRIPT_WORK_WAKE_RE;
export const FAIL_WAKE_RE = SCRIPT_FAIL_WAKE_RE;
export const isWorkWakeName = (name) => WORK_WAKE_RE.test(name ?? '');
export const isFailWakeName = (name) => FAIL_WAKE_RE.test(name ?? '');
export const workEventKeyOf = (name) => parseWorkWakeFile(name)?.eventKey ?? null;
export const failWakeKeyOf = (name) => parseFailWakeFile(name)?.failKey ?? null;
export { scriptIsWorkEventTerminal as isWorkEventTerminal };

const WORK_WAKE_COOLDOWN_MS = 60_000;
const WORK_WAKE_DEADLETTER_CAP_MS = 5 * 60_000;
const FAIL_WAKE_NUDGE = '[WAKE] check inbox via wait.sh';

// Session ACK for a pipeline-failure wake: only this file marks it delivered,
// regardless of elapsed time (no 35-day expiry, no 4-day sweep).
export function failWakeAckFile(roleId, failKey, env = process.env) {
  return failWakeAckPathFor(sharedWorkLedgerDir(env), roleId, failKey);
}

export function isFailWakeAcked(roleId, failKey, env = process.env) {
  if (!failKey) return false;
  try {
    return fs.statSync(failWakeAckFile(roleId, failKey, env)).isFile();
  } catch {
    return false;
  }
}

// The card a work wake belongs to: matched by `wake_pending.event_key` or a
// recorded `wake_receipts[event_key]`. A clean read with no card is distinct
// from unreadable configuration or ledger state.
export function findWorkWakeCard(registry, role, eventKey, env = process.env) {
  try {
    let file = role.ledger;
    if (!file) {
      const config = readJson(resolveConfigPath(registry.root));
      if (!config.roles?.some((entry) => entry.role === role.id)) return { status: "error", error: "role_missing" };
      file = ledgerPath(registry.root, role.id, env);
    }
    if (!file) return { status: "error", error: "ledger_path_missing" };
    const { items } = readLedgerFileSync(file, role.id);
    const card = items.find((item) => item.wake_pending?.event_key === eventKey || item.wake_receipts?.[eventKey] != null);
    return card ? { status: "found", card } : { status: "missing" };
  } catch (error) {
    return { status: "error", error: error?.code || "invalid_ledger" };
  }
}

export function isWorkWakeTerminal(registry, role, entry, now = Date.now(), env = process.env) {
  const eventKey = workEventKeyOf(entry.name);
  if (!eventKey) return true;
  const result = findWorkWakeCard(registry, role, eventKey, env);
  if (result.status === "error") return false;
  return scriptIsWorkEventTerminal(result.status === "found" ? result.card : null, eventKey, now);
}

// The wait shell counts as idle when its script is the live reader under the
// pane (its resting state), or when the pane cannot be inspected at all — the
// delivery layer still holds the nudge while the pane is busy.
export function waitShellIdle(registry, role, deps) {
  try {
    if (!role.wait?.script) return true;
    const foreground = deps.paneProcesses(registry.paneBin, role.paneId);
    const pids = foreground.map((proc) => proc.pid).filter(Number.isInteger);
    if (!pids.length) return true;
    const processes = deps.processes();
    return waitRunning(processes, role.wait.script, pids);
  } catch {
    return true;
  }
}

// Archive a settled wake next to its box; the delivery ledger keeps the receipt.
export function archiveWakeFile(entry) {
  const dir = path.join(path.dirname(entry.file), '.archived');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let target = path.join(dir, entry.name);
  for (let copy = 1; fs.existsSync(target); copy += 1) target = path.join(dir, `${entry.name.slice(0, -3)}.dup${copy}.md`);
  fs.renameSync(entry.file, target);
  return target;
}
import { activeMentionPolicy, readGatewayMention } from './lib/active-mention.mjs';
import { isCardEventWakeBody, isCardEventWakeName } from './work-ledger/card-wake.mjs';
import { validateWorkLedgerConfig } from '../packages/core/work-ledger-meta.mjs';
import { cardWatchRole, inspectOpenCardWatches } from './lib/open-card-watch.mjs';

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);
const WRAPPERS = new Set(['sudo', 'env', 'nice', 'setsid', 'stdbuf', 'timeout']);
const INTERPRETERS = new Set(['node', 'python3', 'python']);
const DEDICATED_CARD_WATCH_VIEWS = new Set(['ledger-watch', 'card-watch']);
const CARD_WATCH_VIEWS = new Set([...DEDICATED_CARD_WATCH_VIEWS, 'session-health']);
const VIEW_KINDS = new Set(['l4-roles', 'wake-routes', 'liveness', 'bot-mention-wake', ...CARD_WATCH_VIEWS]);
const DEFAULTS = { heartbeatMaxAge: 300, maxPerRun: 50, lagSeconds: 600, retryMaxSeconds: 300, maxRetryAttempts: 5, staleSubmissionSeconds: 300, deliveredDays: 3, maxBoxFiles: 500, repeatSeconds: 3600, dmBackupMaxAge: 900 };
// A role whose session is down fails every file; stop that role for the run after this many in a row.
const FAIL_STREAK = 3;
// One run is bounded by max_per_run and the command timeouts; a lock older than this has no running owner.
const LOCK_UNVERIFIED_MAX_MS = 30 * 60_000;
const SNOWFLAKE = /^\d{17,20}$/;
const wakeDigest = body => createHash('sha256').update(body).digest('hex');
const ROLE_ID = /^[a-zA-Z0-9_-]+$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(message); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const positive = (value, fallback, name) => value === undefined ? fallback : Number.isFinite(value) && value > 0 ? value : fail(`${name} must be a positive number`);

function atomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function loadRegistry(file) {
  const doc = readJson(file);
  if (!isObject(doc) || doc.schema_version !== 1) fail('schema_version must be 1');
  if (typeof doc.root !== 'string' || !path.isAbsolute(doc.root)) fail('root must be an absolute path');
  if (typeof doc.state_dir !== 'string' || !path.isAbsolute(doc.state_dir)) fail('state_dir must be an absolute path');
  const root = path.resolve(doc.root);
  const inRoot = (value, name) => {
    if (typeof value !== 'string' || !value) fail(`${name} must be a path`);
    const resolved = path.resolve(root, value);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) fail(`${name} must stay inside root`);
    return resolved;
  };
  const wakeRoot = inRoot(doc.wake_root, 'wake_root');
  const retiredRoots = (doc.retired_roots ?? []).map(value => typeof value === 'string' && path.isAbsolute(value) ? path.resolve(value) : fail('retired_roots must be absolute paths'));
  if (retiredRoots.some(value => value === root || root.startsWith(value + path.sep))) fail('root is inside a retired root');
  const delivery = doc.delivery === undefined ? null : {
    command: Array.isArray(doc.delivery?.command) && doc.delivery.command.length && doc.delivery.command.every(part => typeof part === 'string') ? doc.delivery.command : fail('delivery.command must be a string array'),
    workHeader: doc.delivery.workHeader === undefined ? false : typeof doc.delivery.workHeader === 'boolean' ? doc.delivery.workHeader : fail('delivery.workHeader must be a boolean'),
    busyProbe: doc.delivery.busy_probe === undefined ? null : Array.isArray(doc.delivery.busy_probe) && doc.delivery.busy_probe.length && doc.delivery.busy_probe.every(part => typeof part === 'string' && part) ? doc.delivery.busy_probe : fail('delivery.busy_probe must be a command array'),
    heartbeatMaxAge: positive(doc.delivery.heartbeat_max_age_seconds, DEFAULTS.heartbeatMaxAge, 'delivery.heartbeat_max_age_seconds'),
    maxPerRun: positive(doc.delivery.max_per_run, DEFAULTS.maxPerRun, 'delivery.max_per_run'),
    lagSeconds: positive(doc.delivery.lag_seconds, DEFAULTS.lagSeconds, 'delivery.lag_seconds'),
    retryMaxSeconds: positive(doc.delivery.retry_max_seconds, DEFAULTS.retryMaxSeconds, 'delivery.retry_max_seconds'),
    maxRetryAttempts: positive(doc.delivery.max_retry_attempts, DEFAULTS.maxRetryAttempts, 'delivery.max_retry_attempts'),
    staleSubmissionSeconds: positive(doc.delivery.stale_submission_seconds, DEFAULTS.staleSubmissionSeconds, 'delivery.stale_submission_seconds'),
    priorityUserIds: doc.delivery.priority_user_ids === undefined ? [] : Array.isArray(doc.delivery.priority_user_ids) && doc.delivery.priority_user_ids.every(id => typeof id === 'string' && SNOWFLAKE.test(id)) ? [...new Set(doc.delivery.priority_user_ids)] : fail('delivery.priority_user_ids must be an array of user ids'),
    batch: doc.delivery.batch === undefined ? false : typeof doc.delivery.batch === 'boolean' ? doc.delivery.batch : fail('delivery.batch must be a boolean'),
    baselineSeenFile: doc.delivery.baseline_seen_file === undefined ? null : typeof doc.delivery.baseline_seen_file === 'string' && path.isAbsolute(doc.delivery.baseline_seen_file) ? doc.delivery.baseline_seen_file : fail('delivery.baseline_seen_file must be an absolute path'),
  };
  if (delivery && !delivery.command.some(part => part.includes('{file}'))) fail('delivery.command needs a {file} placeholder');
  const retention = {
    deliveredDays: positive(doc.retention?.delivered_days, DEFAULTS.deliveredDays, 'retention.delivered_days'),
    maxBoxFiles: positive(doc.retention?.max_box_files, DEFAULTS.maxBoxFiles, 'retention.max_box_files'),
    archiveDir: inRoot(doc.retention?.archive_dir ?? `${doc.wake_root}-archive`, 'retention.archive_dir'),
  };
  if (retention.archiveDir === wakeRoot || retention.archiveDir.startsWith(wakeRoot + path.sep)) fail('retention.archive_dir must be outside wake_root');
  if (doc.role_views !== undefined && !Array.isArray(doc.role_views)) fail('role_views must be an array');
  const roleViews = (doc.role_views ?? []).map(view => {
    if (!isObject(view) || !VIEW_KINDS.has(view.kind) || typeof view.path !== 'string' || !path.isAbsolute(view.path)) fail('invalid role_views entry');
    if (view.roles !== undefined && (!Array.isArray(view.roles) || !view.roles.length || view.roles.some(id => typeof id !== 'string' || !id.trim()))) fail('role_views roles must be a non-empty string array');
    if (view.kind === 'ledger-watch' && view.root !== undefined && (typeof view.root !== 'string' || !path.isAbsolute(view.root))) fail('ledger-watch root must be an absolute path');
    return { kind: view.kind, path: view.path, roles: view.roles === undefined ? null : [...new Set(view.roles)], ...(view.kind === 'ledger-watch' && view.root && { root: view.root }) };
  });
  if (!isObject(doc.roles) || !Object.keys(doc.roles).length) fail('roles must be a non-empty object');
  const routeIds = Object.keys(doc.roles).sort((a, b) => b.length - a.length);
  const bots = new Set(), dirs = new Set(), panes = new Set();
  const roles = Object.entries(doc.roles).map(([id, role]) => {
    if (!ROLE_ID.test(id) || !isObject(role)) fail(`invalid role ${id}`);
    const tools = role.tools ?? (role.tool ? [role.tool] : []);
    if (!Array.isArray(tools) || !tools.length || tools.some(tool => typeof tool !== 'string' || !ROLE_ID.test(tool))) fail(`role ${id}: tools must list at least one tool`);
    if (role.tool !== undefined && role.tool !== tools[0]) fail(`role ${id}: tool must equal tools[0]`);
    // Single source of intended duty (2e4aa46e rv2b H1): "live" wakes, "paused"
    // only holds. The key is optional (absent = live) and pausing never deletes
    // the role body, so pause -> resume restores pane/tool/cwd/restart_cmd as-is.
    const status = role.status ?? 'live';
    if (status !== 'live' && status !== 'paused') fail(`role ${id}: status must be "live" or "paused"`);
    if (typeof role.wake_subdir !== 'string' || role.wake_subdir.includes('/') || role.wake_subdir.startsWith('.')) fail(`role ${id}: wake_subdir must be one folder name or ""`);
    const wakeDir = path.join(wakeRoot, role.wake_subdir);
    const paneId = role.find?.pane_id;
    if (typeof paneId !== 'string' || !paneId) fail(`role ${id}: find.pane_id is required`);
    if (role.bot_id !== undefined && !SNOWFLAKE.test(role.bot_id)) fail(`role ${id}: invalid bot_id`);
    if (dirs.has(wakeDir) || panes.has(paneId) || (role.bot_id && bots.has(role.bot_id))) fail(`role ${id}: duplicate wake_subdir, pane or bot_id`);
    dirs.add(wakeDir); panes.add(paneId); if (role.bot_id) bots.add(role.bot_id);
    // A box another account owns, outside root. `via` is the command prefix that can read it.
    const extraBoxes = (role.extra_boxes ?? []).map(box => {
      if (!isObject(box) || typeof box.path !== 'string' || !path.isAbsolute(box.path)) fail(`role ${id}: extra_boxes path must be absolute`);
      if (box.via !== undefined && !(Array.isArray(box.via) && box.via.length && box.via.every(part => typeof part === 'string' && part))) fail(`role ${id}: extra_boxes via must be a command prefix`);
      const dir = path.resolve(box.path);
      if (dirs.has(dir)) fail(`role ${id}: duplicate wake box ${dir}`);
      dirs.add(dir);
      return { dir, via: box.via ?? null };
    });
    const dmChannels = role.dm_channels ?? [];
    if (!Array.isArray(dmChannels) || dmChannels.some(channel => typeof channel !== 'string' || !SNOWFLAKE.test(channel))) fail(`role ${id}: dm_channels must be channel ids`);
    // A DM room known only by the person on the other side; the gateway tool finds the room.
    const dmUsers = role.dm_users ?? [];
    if (!Array.isArray(dmUsers) || dmUsers.some(user => typeof user !== 'string' || !SNOWFLAKE.test(user))) fail(`role ${id}: dm_users must be user ids`);
    let wait = null;
    if (role.wait !== undefined) {
      if (!isObject(role.wait) || typeof role.wait.script !== 'string' || !path.isAbsolute(role.wait.script)) fail(`role ${id}: wait.script must be an absolute path`);
      wait = { script: role.wait.script, mode: role.wait.mode ?? 'nudge' };
    }
    if (!wait && !delivery) fail(`role ${id}: no wake consumer (declare delivery or wait)`);
    const ledger = role.ledger === undefined ? null : typeof role.ledger === 'string' && role.ledger.trim() ? path.resolve(root, role.ledger) : fail(`role ${id}: ledger must be a path`);
    const verifySubmission = role.verify_submission ?? null;
    if (role.verify_submission !== undefined && (!delivery || !Array.isArray(verifySubmission) || !verifySubmission.length || !verifySubmission.every(part => typeof part === 'string' && part))) fail(`role ${id}: verify_submission requires delivery and a command array`);
    const activeMentions = role.active_mentions === undefined ? null : activeMentionPolicy(role.active_mentions);
    if (activeMentions && (!verifySubmission || !delivery?.priorityUserIds.length || !SNOWFLAKE.test(role.bot_id ?? ''))) fail(`role ${id}: active_mentions requires bot_id, priority_user_ids and verify_submission`);
    const routedWakeDir = wakeDir !== wakeRoot && routeIds.length > 1 && !extraBoxes.some(box => box.dir === wakeRoot) ? wakeRoot : null;
    return { id, names: Array.isArray(role.names) && role.names.length ? role.names : [id], botId: role.bot_id ?? null, user: role.user ?? null, paneId, cwd: role.find.cwd ?? null, tools, status, wakeSubdir: role.wake_subdir, wakeDir, extraBoxes, dmChannels, dmUsers, wait, ledger, routeIds, routedWakeDir, verifySubmission, activeMentions };
  });
  const paneBin = doc.pane?.bin;
  if (doc.pane?.kind !== 'herdr' || typeof paneBin !== 'string' || !path.isAbsolute(paneBin)) fail('pane must be {"kind":"herdr","bin":"/abs/path"}');
  const notify = doc.notify === undefined ? null : {
    command: Array.isArray(doc.notify?.command) && doc.notify.command.some(part => typeof part === 'string' && part.includes('{text}')) ? doc.notify.command : fail('notify.command needs a {text} placeholder'),
    repeatSeconds: positive(doc.notify.repeat_seconds, DEFAULTS.repeatSeconds, 'notify.repeat_seconds'),
  };
  const unitDirs = (doc.unit_dirs ?? []).map(value => typeof value === 'string' && path.isAbsolute(value) ? value : fail('unit_dirs must be absolute paths'));
  const dmBackupMaxAge = positive(doc.dm_backup?.max_age_seconds, DEFAULTS.dmBackupMaxAge, 'dm_backup.max_age_seconds');
  return { file: path.resolve(file), root, wakeRoot, stateDir: path.resolve(doc.state_dir), retiredRoots, unitDirs, paneBin, delivery, retention, roleViews, notify, dmBackupMaxAge, roles };
}

// Wake files of one role across its boxes, in arrival order (mtime, then name):
// box names mix clocks and free titles, so name order is not time order. A box
// that cannot be read is an error for the caller to report, never an empty box
// (`unreadable` lists those boxes). `key` is the ledger name: the bare file name
// in the role's own box, the full path elsewhere.
export function boxEntries(role, deps = defaultDeps()) {
  const entries = [], errors = [], unreadable = [];
  const missed = (dir, error) => { unreadable.push(dir); errors.push(`${dir}: ${error?.code === 'ENOENT' ? 'not found' : 'unreadable'}`); };
  const addressed = (name, routedOnly) => {
    if (!/-route-[a-zA-Z0-9_-]+\.md$/.test(name)) return !routedOnly;
    return role.routeIds.find(id => name.endsWith(`-route-${id}.md`)) === role.id;
  };
  const scan = (dir, box, routedOnly = false) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || !addressed(entry.name, routedOnly)) continue;
      const file = path.join(dir, entry.name);
      let mtimeMs;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch { continue; }
      entries.push({ key: dir === role.wakeDir ? entry.name : file, name: entry.name, file, mtimeMs, box });
    }
  };
  try { scan(role.wakeDir, null); } catch (error) { missed(role.wakeDir, error); }
  // The ledger watcher writes addressed wakes to the top level, even for roles
  // whose ordinary wake files live in their own subdirectory.
  if (role.routedWakeDir) {
    try { scan(role.routedWakeDir, null, true); } catch (error) { missed(role.routedWakeDir, error); }
  }
  for (const box of role.extraBoxes) {
    try {
      if (box.via) {
        const [command, ...prefix] = box.via;
        const listing = deps.run(command, [...prefix, 'find', box.dir, '-maxdepth', '1', '-type', 'f', '-name', '*.md', '-printf', '%T@\\t%f\\n']);
        for (const line of listing.split('\n')) {
          const match = /^(\d+(?:\.\d+)?)\t(.+\.md)$/.exec(line);
          if (match && addressed(match[2], false)) entries.push({ key: path.join(box.dir, match[2]), name: match[2], file: path.join(box.dir, match[2]), mtimeMs: Number(match[1]) * 1000, box });
        }
      } else {
        scan(box.dir, box);
      }
    } catch (error) { missed(box.dir, error); }
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { entries, errors, unreadable };
}

// The words that name what a process runs: the command after wrappers, and for a
// shell or interpreter the script it was given. Arguments of any other program
// (`vim claude.log`) say nothing about the program.
function programWords(argv) {
  const words = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    const base = path.basename(word).replace(/^-/, '');
    if (!base) continue;
    if (WRAPPERS.has(base)) {
      // Skip the wrapper's own options, `VAR=value` and numeric operands; `sudo -iu <user>` takes a value.
      while (index + 1 < argv.length && (argv[index + 1].startsWith('-') || /^\w+=/.test(argv[index + 1]) || /^\d+(\.\d+)?[smhd]?$/.test(argv[index + 1]))) {
        index += 1;
        if ((base === 'sudo' && /^-[a-zA-Z]*[ugCDhpRrTt]$/.test(argv[index])) || (base === 'env' && argv[index] === '-u')) index += 1;
      }
      continue;
    }
    words.push(base);
    if (SHELLS.has(base) || INTERPRETERS.has(base)) {
      const script = argv.slice(index + 1).find(next => !next.startsWith('-'));
      if (script) words.push(path.basename(script.trim().split(/\s+/)[0]));
    }
    break;
  }
  return words;
}

// A pane whose foreground is only a shell has no agent, whatever tool the registry names.
export function detectTool(processes, knownTools, allProcesses = null) {
  let sawProgram = false;
  const check = (proc, trackProgram) => {
    const argv = Array.isArray(proc.argv) && proc.argv.length ? proc.argv : String(proc.cmdline ?? proc.args ?? proc.name ?? '').split(/\s+/).filter(Boolean);
    const words = programWords(argv);
    for (const word of words) {
      const tool = knownTools.find(name => word === name || word.startsWith(`${name}-`) || word.startsWith(`${name}.`));
      if (tool) return tool;
    }
    if (trackProgram && words.some(word => !SHELLS.has(word) && !INTERPRETERS.has(word))) sawProgram = true;
    return null;
  };
  for (const proc of processes ?? []) {
    const tool = check(proc, true);
    if (tool) return { alive: true, tool };
  }
  if (Array.isArray(allProcesses) && allProcesses.length) {
    const byParent = new Map();
    for (const proc of allProcesses) {
      if (!Number.isInteger(proc.ppid)) continue;
      let list = byParent.get(proc.ppid);
      if (!list) { list = []; byParent.set(proc.ppid, list); }
      list.push(proc);
    }
    const queue = (processes ?? []).map(proc => proc.pid).filter(Number.isInteger);
    const seen = new Set(queue);
    while (queue.length) {
      const pid = queue.shift();
      for (const child of byParent.get(pid) ?? []) {
        if (!Number.isInteger(child.pid) || seen.has(child.pid)) continue;
        seen.add(child.pid);
        const tool = check(child, false);
        if (tool) return { alive: true, tool };
        queue.push(child.pid);
      }
    }
  }
  return sawProgram ? { alive: true, tool: 'unknown' } : { alive: false, tool: 'shell' };
}

export function defaultDeps() {
  const run = (file, args, options = {}) => execFileSync(file, args, { encoding: 'utf8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  return {
    now: () => Date.now(),
    run,
    paneProcesses: (bin, paneId) => JSON.parse(run(bin, ['pane', 'process-info', '--pane', paneId])).result.process_info.foreground_processes,
    processes: () => run('ps', ['-ww', '-eo', 'pid=,ppid=,args=']).split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(match => ({ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] })),
    crontab: () => run('crontab', ['-l']),
  };
}

// Same rule as the existing pane liveness tool: a wait script counts only when the
// pane's agent started it; a leftover from a dead session has no reader. Without
// the pane's own pids that cannot be shown, so the answer is no.
export function waitRunning(processes, script, rootPids) {
  const byPid = new Map(processes.map(proc => [proc.pid, proc]));
  const roots = new Set(rootPids.filter(pid => byPid.has(pid)));
  return processes.some(proc => {
    const words = proc.args.split(/\s+/);
    if (!SHELLS.has(path.basename(words[0] ?? '').replace(/^-/, ''))) return false;
    const target = words.slice(1).find(word => !word.startsWith('-'));
    if (target !== script) return false;
    if (!roots.size) return false;
    for (let pid = proc.ppid, hops = 0; byPid.has(pid) && hops < 64; pid = byPid.get(pid).ppid, hops += 1) if (roots.has(pid)) return true;
    return false;
  });
}

const ledgerFile = (registry, role) => path.join(registry.stateDir, `delivered-${role.id}.jsonl`);
const heartbeatFile = registry => path.join(registry.stateDir, 'deliver-heartbeat.json');
export function readLedger(registry, role) {
  let text;
  try { text = fs.readFileSync(ledgerFile(registry, role), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const names = new Set();
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      names.add(entry.file);
      // Upgrade successful gateway/route receipts written before message ids
      // were stored. Baseline rows were never handed to a consumer.
      if (entry.status === 'delivered' && entry.message_id !== null) {
        const id = entry.message_id ?? messageIdOf(path.basename(entry.file), null);
        if (id) {
          names.add(`message:${id}`);
          if (/^[a-f0-9]{64}$/.test(entry.submission?.source_wake_sha256)) names.add(`presented-message:${id}:${entry.submission.source_wake_sha256}`);
          if (entry.submission?.gateway_only === true && /^[a-f0-9]{64}$/.test(entry.submission.gateway_wake_sha256)) names.add(`gateway-message:${id}:${entry.submission.gateway_wake_sha256}`);
        }
      }
    } catch { /* a torn last line is retried */ }
  }
  return names;
}

const failureFile = (registry, role) => path.join(registry.stateDir, `failed-${role.id}.json`);
export function readFailures(registry, role) {
  try { const doc = readJson(failureFile(registry, role)); return isObject(doc) ? doc : {}; } catch { return {}; }
}

// Start time of a process, so a recycled pid is not mistaken for the lock owner.
function processStart(pid) {
  try { const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null; } catch { return null; }
}

// A lock is stale when it names no process (empty or damaged file), a dead
// process, or a pid that now belongs to a process started at another time. A
// live pid whose start time cannot be compared (the lock does not carry one, or
// the process table cannot be read) holds the lock only while the lock is recent.
function lockIsStale(text, ageMs) {
  let owner = null;
  try { owner = JSON.parse(text); } catch { /* damaged */ }
  const pid = Number.isSafeInteger(owner) ? owner : owner?.pid;
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
  const start = processStart(pid);
  if (typeof owner?.start !== 'string' || start === null) return ageMs > LOCK_UNVERIFIED_MAX_MS;
  return start !== owner.start;
}

export function acquireLock(registry) {
  fs.mkdirSync(registry.stateDir, { recursive: true, mode: 0o700 });
  const lock = path.join(registry.stateDir, 'deliver.lock');
  const mine = JSON.stringify({ pid: process.pid, start: processStart(process.pid), at: new Date().toISOString() });
  const release = () => { try { if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true }); } catch { /* already gone */ } };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Written in full, then linked: the lock never exists half-written.
    const temp = `${lock}.${process.pid}.tmp`;
    fs.writeFileSync(temp, mine, { mode: 0o600 });
    try { fs.linkSync(temp, lock); return release; } catch (error) { if (error.code !== 'EEXIST') throw error; } finally { fs.rmSync(temp, { force: true }); }
    let text, ageMs;
    try { text = fs.readFileSync(lock, 'utf8'); ageMs = Date.now() - fs.statSync(lock).mtimeMs; } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!lockIsStale(text, ageMs)) return null;
    // Take the stale lock aside; if another run replaced it meanwhile, put that one back.
    const aside = `${lock}.stale.${process.pid}`;
    try { fs.renameSync(lock, aside); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const taken = fs.readFileSync(aside, 'utf8');
    if (taken !== text) { try { fs.linkSync(aside, lock); } catch { /* a newer lock exists */ } fs.rmSync(aside, { force: true }); return null; }
    fs.rmSync(aside, { force: true });
  }
  return null;
}

// The old deliverer's record (one delivered path per line), used once per role to
// take over without replaying what it delivered or swallowing what it did not.
function readSeenFile(file) {
  return new Set(fs.readFileSync(file, 'utf8').split('\n').map(line => line.trim()).filter(Boolean).map(line => path.resolve(line)));
}

function wakeSource(body, roleId) {
  const cardId = /^\[장부\] 접수한 작업: [^\r\n]*\r?\n작업카드: ([A-Za-z0-9][A-Za-z0-9_-]*)\r?\n/.exec(body)?.[1];
  if (cardId) return { cardId };
  const stalled = /^\[장부\] 멈춘 카드: [^\r\n]*\r?\n역할: ([^\r\n]+)\r?\n카드 id: ([A-Za-z0-9][A-Za-z0-9_-]*)\r?\n/.exec(body);
  if (stalled && stalled[1] === roleId) return { cardId: stalled[2] };
  const [, metadata] = /^# Discord wake\r?\n\r?\n([^]*?)(?:\r?\n\r?\n|$)/.exec(body) ?? [];
  if (!metadata) return {};
  const field = name => new RegExp(`^${name}: (.*)$`, 'm').exec(metadata)?.[1]?.trim();
  // Agent-request wakes use a synthetic Message ID for the delivery stage.
  const original = field('Original Message ID');
  const msgId = original ?? (field('Author') === 'agent-request-watch' ? null : field('Message ID'));
  if (!SNOWFLAKE.test(msgId ?? '')) return {};
  const channelField = field('Channel') ?? '';
  const channel = /\((\d{17,20})\)$/.exec(channelField)?.[1] ?? (SNOWFLAKE.test(channelField) ? channelField : undefined);
  return { channel, msgId };
}

function workLedgerFile(registry, role, env = process.env) {
  if (role.ledger) return role.ledger;
  let config;
  try { config = readJson(resolveConfigPath(registry.root)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (config.roles?.some(entry => entry.role === role.id)) return ledgerPath(registry.root, role.id, env);
  return null;
}

function workHeader(registry, role, readBody, now) {
  let items;
  try {
    const file = workLedgerFile(registry, role);
    if (!file) return null;
    ({ items } = readLedgerFileSync(file, role.id));
  } catch (error) {
    const reason = error instanceof SyntaxError ? '잘못된 JSON' : error.code ?? error.message;
    return `[장부 읽기 실패: ${reason.replace(/[\r\n]+/g, ' ')}]`;
  }
  return wakeHeader(items, wakeSource(readBody().toString('utf8'), role.id), now);
}

// Runs the delivery command on the original or on a private spool copy.
function handOver(registry, role, entry, deps, prepareSubmission) {
  let file = entry.file, spooled = null;
  let body;
  const readBody = () => {
    if (body) return body;
    if (entry.raw) return (body = entry.raw);
    if (entry.body !== undefined) return (body = Buffer.from(entry.body));
    if (!entry.box?.via) return (body = fs.readFileSync(entry.file));
    const [reader, ...prefix] = entry.box.via;
    return (body = Buffer.from(deps.run(reader, [...prefix, 'cat', entry.file], { encoding: 'buffer' })));
  };
  try {
    const sourceBody = () => entry.sourceBody ?? readBody();
    const header = registry.delivery.workHeader ? workHeader(registry, role, sourceBody, deps.now()) : null;
    const sourceFiles = Array.isArray(entry.sourceFiles) && entry.sourceFiles.length ? entry.sourceFiles : [entry.name];
    let env = {
      ...process.env,
      ADK_WAKE_AUTOMATED: '1',
      ADK_WAKE_ROLE: role.id,
      ADK_WAKE_PANE: role.paneId,
      ADK_WAKE_SOURCE_FILE: entry.sourceName ?? entry.name,
      ADK_WAKE_SOURCE_FILES: sourceFiles.join(','),
      ...(entry.sourceOrigin ? { ADK_WAKE_SOURCE_ORIGIN: entry.sourceOrigin } : {}),
    };
    if (header !== null || entry.box?.via || prepareSubmission) {
      const original = readBody();
      const payload = header === null ? original : Buffer.concat([Buffer.from(`${header}\n\n`), original]);
      spooled = path.join(registry.stateDir, 'spool', role.id, entry.name);
      fs.mkdirSync(path.dirname(spooled), { recursive: true, mode: 0o700 });
      fs.writeFileSync(spooled, payload, { mode: 0o600 });
      file = spooled;
      if (prepareSubmission) env = { ...env, ...prepareSubmission(payload, original) };
    }
    const [command, ...args] = registry.delivery.command.map(part => part.replaceAll('{role}', role.id).replaceAll('{file}', file));
    deps.run(command, args, { timeout: 60_000, env });
  } finally { if (spooled) fs.rmSync(spooled, { force: true }); }
}

function probeBusy(command, role, deps) {
  const [bin, ...args] = command.map(part => part.replaceAll('{role}', role.id).replaceAll('{pane}', role.paneId));
  try {
    const answer = deps.run(bin, args, { timeout: 5_000 }).trim();
    if (answer === 'busy') return true;
    if (answer === 'idle') return false;
  } catch { /* Delivery continues when the status cannot be read. */ }
  return null;
}

function submissionEnv(submission) {
  return { ...process.env, ADK_WAKE_ATTEMPT: submission.attempt, ADK_WAKE_PAYLOAD_SHA256: submission.sha256,
    ADK_WAKE_ROLE: submission.role, ADK_WAKE_PANE: submission.pane };
}

function readSubmission(file, role) {
  let value;
  try { value = readJson(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return validatePendingSubmission(value, role.id);
}

export function validatePendingSubmission(value, roleId) {
  if (value?.role !== roleId || typeof value.pane !== 'string' || !value.pane ||
      typeof value.attempt !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value.attempt) ||
      typeof value.sha256 !== 'string' || !/^[\da-f]{64}$/.test(value.sha256) ||
      !Array.isArray(value.keys) || !value.keys.length || !value.keys.every(key => typeof key === 'string' && key) ||
      !(value.messageId === null || SNOWFLAKE.test(value.messageId))) throw new Error(`Invalid pending submission for ${roleId}`);
  return value;
}

function submissionReceipt(answer, submission) {
  const ref = value => typeof value === 'string' && /^[\w:@+./-]{1,256}$/.test(value);
  if (answer?.attempt !== submission.attempt || answer.sha256 !== submission.sha256 || answer.role !== submission.role ||
      answer.pane !== submission.pane || !ref(answer.session) || !ref(answer.receipt) || !['accepted', 'rejected'].includes(answer.status)) return null;
  return { status: answer.status, attempt: submission.attempt, sha256: submission.sha256, role: submission.role,
    pane: submission.pane, session: answer.session, receipt: answer.receipt };
}

// Only the receiving adapter can distinguish a typed draft from a native
// accepted input, or establish that an attempt was definitively rejected.
function verifySubmission(role, submission, deps) {
  const [bin, ...args] = role.verifySubmission.map(part => part.replaceAll('{role}', role.id).replaceAll('{pane}', submission.pane));
  try {
    return submissionReceipt(JSON.parse(deps.run(bin, args, { env: submissionEnv(submission), timeout: 5_000 })), submission);
  } catch { /* A missing receipt, including on timeout, is still pending. */ }
  return null;
}

const boxMark = box => `box:${box.dir}`;
// Several wake files can name the same Discord message: a gateway relay plus
// a route relay (`<ts>-<id>-gw.md` and `<stamp>-<id>-route-<role>.md`), or
// another relay with a message id in its body. Ledger notices identify separate
// cards even when they share a source message. Files that share a message
// id go out as one handover while every member is still recorded, which keeps
// retention and replay protection working file by file.
const MERGE_MAX_CHARS = 32768;
export function messageIdOf(name, body) {
  if (/-ledger-/.test(name ?? '') || /^\[장부\]/m.test(body ?? '')) return null;
  if (/^Author: agent-request-watch\r?$/m.test(body ?? '')) return null;
  const fromName = /^\d+-(\d{17,20})-(?:gw|route-[A-Za-z0-9_-]+|ten-[A-Za-z0-9_-]+)\.md$/.exec(name ?? '');
  if (fromName) return fromName[1];
  return typeof body === 'string' ? wakeSource(body, null).msgId ?? null : null;
}
function readWakeBytes(entry, deps) {
  if (!entry.raw) {
    if (entry.box?.via) {
      const [command, ...prefix] = entry.box.via;
      entry.raw = Buffer.from(deps.run(command, [...prefix, 'cat', entry.file], { encoding: 'buffer' }));
    } else entry.raw = fs.readFileSync(entry.file);
  }
  return entry.raw;
}

function readWakeBody(entry, deps) {
  if (entry.body === undefined) entry.body = readWakeBytes(entry, deps).toString('utf8');
  return entry.body;
}

function priorityMessage(registry, role, entry, deps) {
  if (!registry.delivery.priorityUserIds.length) return null;
  const filename = /^\d+-(\d{17,20})-gw\.md$/.exec(entry.name);
  if (!filename) return null;
  let body;
  try { body = readWakeBody(entry, deps).replaceAll('\r\n', '\n'); } catch { return null; }
  if (!body.startsWith('# Discord wake\n\n') || /^\[장부\]/m.test(body)) return null;
  const end = body.indexOf('\n\n', '# Discord wake\n\n'.length);
  if (end < 0) return null;
  const fields = new Map();
  for (const line of body.slice('# Discord wake\n\n'.length, end).split('\n')) {
    const field = /^([^:]+): (.*)$/.exec(line);
    if (!field || fields.has(field[1])) return null;
    fields.set(field[1], field[2]);
  }
  const author = /\((\d{17,20})\)$/.exec(fields.get('Author') ?? '');
  const url = /^https:\/\/discord\.com\/channels\/(@me|\d{17,20})\/(\d{17,20})\/(\d{17,20})$/.exec(fields.get('URL') ?? '');
  if (!author || !registry.delivery.priorityUserIds.includes(author[1]) ||
      fields.get('Role') !== role.id || fields.get('Message ID') !== filename[1] || !url || url[3] !== filename[1]) return null;
  const directMessage = url[1] === '@me' && role.dmChannels.includes(url[2]);
  const explicitMention = url[1] !== '@me' && role.botId && new RegExp(`<@!?${role.botId}>`).test(body.slice(end + 2));
  return directMessage || explicitMention ? filename[1] : null;
}

export function mergeBodies(id, bodies) {
  const joined = bodies.join('\n\n---\n\n');
  const head = `[merged ${bodies.length} wakes — same message ${id}]\n`;
  if (head.length + joined.length <= MERGE_MAX_CHARS) return head + joined;
  throw new RangeError('Merged wake exceeds the delivery size limit');
}
// 2026-12-10 대표님 #사내-인프라 01M9E9XFD29VPBG6A9HEEPRYW0 "비용 폭주는 가능한 빠르게":
// one handover is one model turn over the whole session context, so the ordinary
// handovers waiting in one pass go in as a single input. Gateway-attested
// originals stay separate; bodies that do not fit wait for the next pass.
const batchHead = count => `[묶음 ${count}건 — 쌓인 깨움을 칸 입력 한 번으로 모음. 위에서부터 읽고 각 글은 그 글의 답글 명령으로 답할 것]\n`;
export function batchHandovers(handovers, deps, maxChars = MERGE_MAX_CHARS, skip = () => false) {
  const picked = [], bodies = [];
  let size = batchHead(handovers.length).length;
  for (const handover of handovers) {
    if (handover.origin || skip(handover)) continue;
    // Work and pipeline-failure wakes always go out individually: batching
    // them would mix their retry/nudge accounting with ordinary wakes.
    if (handover.members.some((member) => isWorkWakeName(member.name) || isFailWakeName(member.name))) continue;
    let body;
    try { body = handover.body ?? readWakeBody(handover.entry, deps); } catch { continue; }
    const cost = body.length + 32;
    if (size + cost > maxChars) { if (picked.length) break; continue; }
    picked.push(handover); bodies.push(body); size += cost;
  }
  if (picked.length < 2) return handovers;
  const batch = {
    members: picked.flatMap(handover => handover.members),
    body: batchHead(picked.length) + bodies.map((body, index) => `### ${index + 1}/${picked.length}\n${body}`).join('\n\n---\n\n'),
    sourceBody: bodies[0],
    messageId: null,
    messageIds: picked.flatMap(handover => handover.messageIds ?? (handover.messageId ? [handover.messageId] : [])),
    priorityId: picked.find(handover => handover.priorityId)?.priorityId ?? null,
    batched: picked.length,
  };
  const first = handovers.indexOf(picked[0]);
  const rest = handovers.filter(handover => !picked.includes(handover));
  rest.splice(first, 0, batch);
  handovers.splice(0, handovers.length, ...rest);
  return handovers;
}

function deliverRole(registry, role, deps, now, at, env) {
  const { entries, errors, unreadable } = boxEntries(role, deps);
  const append = (keys, status, messageId, submission, extra = {}) => {
    if (!keys.length) return;
    const rows = keys.map(file => ({ file, at, status,
      ...(messageId === undefined ? {} : { message_id: messageId }), ...(submission && { submission }), ...extra,
    }));
    const text = rows.map(row => `${JSON.stringify(row)}\n`).join('');
    fs.appendFileSync(ledgerFile(registry, role), text, { mode: 0o600 });
  };
  const error = errors.length ? { error: errors.join('; ') } : {};
  let seen = readLedger(registry, role);
  const submissionFile = path.join(registry.stateDir, 'submissions', `${role.id}.json`);
  const pendingSubmission = readSubmission(submissionFile, role);
  // Boxes looked at for the first time: the role's own box while it has no
  // ledger, an extra box until the ledger carries its mark. With the old
  // deliverer's record, only its listed paths count as acknowledged.
  // A box that cannot be read stays new.
  const firstLook = [];
  if (seen === null) {
    if (unreadable.includes(role.wakeDir)) return { delivered: 0, failed: 0, pending: 0, ...error };
    firstLook.push(null);
  }
  for (const box of role.extraBoxes) if (!seen?.has(boxMark(box)) && !unreadable.includes(box.dir)) firstLook.push(box);
  let baseline = null;
  if (firstLook.length) {
    const old = registry.delivery.baselineSeenFile ? readSeenFile(registry.delivery.baselineSeenFile) : null;
    // Durable card events are issued only once. Without a previous handoff
    // record they must be delivered even if the producer ran before first look.
    const known = entries.filter(entry => {
      if (!firstLook.includes(entry.box)) return false;
      if (pendingSubmission?.keys.includes(entry.key)) return false;
      if (old) return old.has(entry.file);
      // Unacknowledged work wakes and unacked failure wakes join the pending
      // queue on the very first scan (baseline=0, pending=1): only terminal
      // work events and acked failure wakes count as already seen.
      if (isWorkWakeName(entry.name)) {
        try { return isWorkWakeTerminal(registry, role, entry, now); }
        catch { return false; }
      }
      if (isFailWakeName(entry.name)) {
        try { return isFailWakeAcked(role.id, failWakeKeyOf(entry.name)); }
        catch { return false; }
      }
      if (!isCardEventWakeName(entry.name)) return true;
      try { return !isCardEventWakeBody(readWakeBody(entry, deps)); }
      catch { return false; } // Keep the possible one-shot pending until it can be read.
    });
    fs.writeFileSync(ledgerFile(registry, role), '', { flag: 'a', mode: 0o600 });
    append(known.map(entry => entry.key), 'baseline');
    append(firstLook.filter(Boolean).map(boxMark), 'box');
    baseline = known.length;
    seen = new Set([...(seen ?? []), ...known.map(entry => entry.key)]);
  }
  const messageKeyId = entry => {
    try {
      const id = messageIdOf(entry.name, readWakeBody(entry, deps));
      if (id) return id;
    } catch { /* unreadable here still gets its own delivery attempt */ }
    return null;
  };
  // Message receipts survive separate pump runs and late copies from another
  // relay, even after retention has archived the delivered originals.
  const messageMark = id => `message:${id}`;
  const gatewayDigests = new Map(), presentedDigests = new Map();
  for (const key of seen) {
    const match = /^(gateway|presented)-message:(\d{17,20}):([a-f0-9]{64})$/.exec(key);
    if (match) (match[1] === 'gateway' ? gatewayDigests : presentedDigests).set(match[2], match[3]);
  }
  const originFor = id => readGatewayMention(role.activeMentions, role.id, role.botId, registry.delivery.priorityUserIds, id);
  const closeCopies = () => {
    let closed = 0;
    for (const entry of entries) {
      if (seen.has(entry.key)) continue;
      const id = messageKeyId(entry);
      if (!id || !seen.has(messageMark(id))) continue;
      const acceptedDigest = gatewayDigests.get(id) ?? presentedDigests.get(id);
      const knownOrigin = gatewayDigests.get(id) ?? originFor(id)?.wake_sha256;
      let status = 'duplicate', extra = {};
      if (knownOrigin || acceptedDigest) {
        let body;
        try { body = readWakeBytes(entry, deps); } catch { continue; }
        const digest = wakeDigest(body);
        extra = { source_sha256: digest, gateway_wake_sha256: knownOrigin ?? null, accepted_source_sha256: acceptedDigest ?? null, related_receipt: messageMark(id) };
        if (digest !== acceptedDigest) {
          status = 'conflicting-copy';
          const archive = path.join('conflicting-copies', role.id, `${id}-${digest}.md`);
          atomic(path.join(registry.stateDir, archive), body);
          extra.source_archive = archive;
        }
      }
      append([entry.key], status, id, null, extra);
      seen.add(entry.key);
      closed++;
    }
    return closed;
  };
  const priorityFile = path.join(registry.stateDir, `priority-${role.id}.json`);
  let priorityStreak = 0;
  if (registry.delivery.priorityUserIds.length) {
    try { priorityStreak = readJson(priorityFile).streak; } catch { /* first priority pass */ }
    if (!Number.isSafeInteger(priorityStreak) || priorityStreak < 0) priorityStreak = 0;
  }
  const acknowledge = (keys, messageId, evidence) => {
    const freshKeys = keys.filter(key => !seen.has(key));
    append(freshKeys, 'delivered', messageId ?? null, evidence);
    for (const key of freshKeys) seen.add(key);
    if (messageId && !seen.has(messageMark(messageId))) {
      append([messageMark(messageId)], 'message');
      seen.add(messageMark(messageId));
    }
    return freshKeys.length > 0;
  };
  const markMessages = ids => {
    for (const id of ids ?? []) {
      if (seen.has(messageMark(id))) continue;
      append([messageMark(id)], 'message');
      seen.add(messageMark(id));
    }
  };
  const acceptSubmission = (submission, evidence, alreadySaved = false) => {
    // Keep the receiver's evidence until every original has its delivery receipt.
    if (!alreadySaved) atomic(submissionFile, JSON.stringify({ ...submission, confirmed: evidence }));
    const gateway = submission.gateway_only === true && submission.gateway_wake_sha256;
    const recorded = acknowledge(submission.keys, submission.messageId, { ...evidence,
      ...(submission.source_wake_sha256 && { source_wake_sha256: submission.source_wake_sha256 }),
      ...(gateway && { gateway_only: true, gateway_wake_sha256: gateway }) });
    markMessages(submission.messageIds);
    if (submission.source_wake_sha256) presentedDigests.set(submission.messageId, submission.source_wake_sha256);
    if (gateway) gatewayDigests.set(submission.messageId, gateway);
    // While this attempt is unresolved the role cannot present another input.
    // Reapply its absolute count on recovery if receipt bookkeeping was interrupted.
    if (registry.delivery.priorityUserIds.length && Number.isSafeInteger(submission.priorityStreakAfter) && submission.priorityStreakAfter >= 0) {
      priorityStreak = submission.priorityStreakAfter;
      atomic(priorityFile, JSON.stringify({ streak: priorityStreak }));
    }
    fs.unlinkSync(submissionFile);
    return recorded;
  };
  let recovered = 0;
  const before = readFailures(registry, role);
  if (pendingSubmission) {
    const confirmed = submissionReceipt(pendingSubmission.confirmed, pendingSubmission);
    const evidence = confirmed ?? (role.verifySubmission && verifySubmission(role, pendingSubmission, deps));
    if (!evidence) {
      const pendingAt = Date.parse(pendingSubmission.at ?? '');
      const staleByTtl = Number.isFinite(pendingAt) && now - pendingAt >= registry.delivery.staleSubmissionSeconds * 1000;
      const paneChanged = pendingSubmission.pane !== role.paneId;
      if (role.verifySubmission && (staleByTtl || paneChanged)) {
        const staleFile = path.join(registry.stateDir, 'submissions-stale', `${role.id}-${pendingSubmission.attempt}.json`);
        atomic(staleFile, JSON.stringify({ ...pendingSubmission, expired_at: at, reason: paneChanged ? 'pane_changed' : 'stale_ttl' }));
        try { fs.unlinkSync(submissionFile); } catch { /* already gone */ }
      } else {
        const remaining = new Set([...pendingSubmission.keys, ...entries.filter(entry => !seen.has(entry.key)).map(entry => entry.key)]);
        const failures = Object.fromEntries(Object.entries(before).filter(([key]) => remaining.has(key) && !pendingSubmission.keys.includes(key)));
        if (Object.keys(failures).length !== Object.keys(before).length) atomic(failureFile(registry, role), JSON.stringify(failures));
        return { ...(baseline === null ? {} : { baseline }), delivered: 0, failed: Object.keys(failures).length,
          pending: remaining.size, deferred: pendingSubmission.keys.length, ...error,
          ...(!role.verifySubmission && { error: [...errors, `Restore verify_submission to reconcile the pending input for ${role.id}`].join('; ') }) };
      }
    } else if (evidence.status === 'accepted') {
      const pendingEntry = pendingSubmission.keys
        .map(key => entries.find(entry => entry.key === key))
        .find(entry => entry && ((isWorkWakeName(entry.name) && !isWorkWakeTerminal(registry, role, entry, now, env)) ||
          (isFailWakeName(entry.name) && !isFailWakeAcked(role.id, failWakeKeyOf(entry.name)))));
      if (pendingEntry) {
        const entry = pendingEntry;
        const count = (before[entry.key]?.count ?? 0) + 1;
        before[entry.key] = { count, first: before[entry.key]?.first ?? at, last: at,
          next: now + Math.min(WORK_WAKE_DEADLETTER_CAP_MS / 1000, WORK_WAKE_COOLDOWN_MS / 1000 * 2 ** Math.min(count - 1, 20)) * 1000,
          retry_seq: count };
        atomic(failureFile(registry, role), JSON.stringify(before));
        try { fs.unlinkSync(submissionFile); } catch { /* already gone */ }
      } else if (acceptSubmission(pendingSubmission, evidence, Boolean(confirmed))) recovered = 1;
    } else fs.unlinkSync(submissionFile);
  }
  closeCopies();
  // Terminal work wakes and acked failure wakes leave the box here — whether
  // freshly scanned or delivered on an earlier pass — and are never
  // redelivered. The pump never archives anything else on this path.
  const settledKeys = new Set();
  for (const entry of entries) {
    if (entry.box?.via) continue;
    let extra = null;
    if (isWorkWakeName(entry.name)) {
      let terminal = false;
      try { terminal = isWorkWakeTerminal(registry, role, entry, now, env); } catch { terminal = false; }
      if (!terminal) continue;
      extra = { work_event: workEventKeyOf(entry.name) };
    } else if (isFailWakeName(entry.name)) {
      const failKey = failWakeKeyOf(entry.name);
      if (!failKey || !isFailWakeAcked(role.id, failKey)) continue;
      extra = { fail_wake: failKey };
    } else continue;
    let target = null;
    try { target = archiveWakeFile(entry); } catch { continue; }
    if (!target) continue;
    settledKeys.add(entry.key);
    if (!seen.has(entry.key)) {
      append([entry.key], 'delivered', null, null, { terminal: true, archived: target, ...extra });
      seen.add(entry.key);
    }
    // Settled keys never reach `fresh`, so the persisted failures below drop
    // them on their own; the loop only sees live handovers.
  }
  const fresh = entries.filter(entry => !seen.has(entry.key) && !settledKeys.has(entry.key));
  const failures = Object.fromEntries(Object.entries(before).filter(([key]) => fresh.some(entry => entry.key === key)));
  // New files first, then retries, fewest failures first: a file that keeps
  // failing never stands in front of the others. Later files may overtake it;
  // it is retried with backoff.
  const retries = fresh.filter(entry => failures[entry.key] && failures[entry.key].next <= now).sort((a, b) => failures[a.key].count - failures[b.key].count);
  const order = [...fresh.filter(entry => !failures[entry.key]), ...retries];
  const busy = order.length && registry.delivery.busyProbe ? { busy: probeBusy(registry.delivery.busyProbe, role, deps) } : {};
  const groups = [];
  {
    const byKey = new Map();
    for (const entry of order) {
      const id = messageKeyId(entry);
      const key = id === null ? `file:${entry.key}` : `msg:${id}`;
      let group = byKey.get(key);
      if (!group) { group = { id, members: [] }; byKey.set(key, group); groups.push(group); }
      group.members.push(entry);
    }
  }
  if (registry.delivery.priorityUserIds.length) {
    for (const group of groups) {
      group.origin = group.id && originFor(group.id);
      group.priorityId = group.origin?.message ?? group.members.map(member => priorityMessage(registry, role, member, deps)).find(Boolean) ?? null;
    }
    groups.sort((left, right) => {
      if (!left.priorityId) return right.priorityId ? 1 : 0;
      if (!right.priorityId) return -1;
      return BigInt(left.priorityId) > BigInt(right.priorityId) ? -1 : BigInt(left.priorityId) < BigInt(right.priorityId) ? 1 : 0;
    });
  }
  let deadlettered = 0;
  let delivered = recovered, filesDone = 0, deferred = 0, attempts = recovered, streak = 0;
  const quarantineDeadletter = (member, info) => {
    const safeName = member.name.replace(/[/\\]/g, '_');
    const deadDir = path.join(registry.stateDir, 'deadletter', role.id);
    fs.mkdirSync(deadDir, { recursive: true, mode: 0o700 });
    try { atomic(path.join(deadDir, safeName), readWakeBytes(member, deps)); } catch { /* unreadable source */ }
    atomic(path.join(deadDir, `${safeName}.deadletter.json`), JSON.stringify({ role: role.id, key: member.key, name: member.name, quarantined_at: at, ...info }));
    append([member.key], 'deadletter', null, null, { deadletter: info });
    seen.add(member.key);
    delete failures[member.key];
    deadlettered += 1;
    filesDone += 1;
  };
  const noteFailure = (member, deliveryError) => {
    const key = member.key;
    const count = (failures[key]?.count ?? 0) + 1;
    const exitCode = Number.isInteger(deliveryError?.status) ? deliveryError.status : null;
    const errCode = typeof deliveryError?.code === 'string' ? deliveryError.code : null;
    const rawStderr = typeof deliveryError?.stderr === 'string' ? deliveryError.stderr : Buffer.isBuffer(deliveryError?.stderr) ? deliveryError.stderr.toString('utf8') : '';
    const lastStderr = rawStderr.trim().slice(0, 500);
    const lastError = deliveryError ? String(deliveryError?.message ?? deliveryError).split('\n')[0].slice(0, 300) : '';
    const deterministic = exitCode === 2 || exitCode === 3;
    // Work and failure wakes are exempt from the deadletter quarantine and the
    // 4-day archive sweep: they stay pending with backoff capped at 5 minutes
    // (first retry after the 60s cooldown) until terminal/acked.
    const exempt = isWorkWakeName(member.name) || isFailWakeName(member.name);
    const record = {
      count,
      first: failures[key]?.first ?? at,
      last: at,
      next: now + Math.min(exempt ? WORK_WAKE_DEADLETTER_CAP_MS / 1000 : registry.delivery.retryMaxSeconds, WORK_WAKE_COOLDOWN_MS / 1000 * 2 ** Math.min(count - 1, 20)) * 1000,
      ...(exempt ? { retry_seq: count } : {}),
      ...(exitCode !== null && { last_status: exitCode }),
      ...(errCode && { last_code: errCode }),
      ...(lastStderr && { last_stderr: lastStderr }),
      ...(lastError && { last_error: lastError }),
      ...(deterministic && { deterministic: true }),
    };
    if (!exempt && count >= registry.delivery.maxRetryAttempts) {
      quarantineDeadletter(member, record);
    } else {
      failures[key] = record;
    }
  };
  const handovers = [];
  for (const group of groups) {
    const origin = group.origin;
    if (origin) {
      // Only bytes attested by the Gateway may stand for this Discord message.
      // Other copies stay pending until the authoritative submission is acknowledged.
      const matches = group.members.filter(member => {
        try { return wakeDigest(readWakeBytes(member, deps)) === origin.wake_sha256; } catch { return false; }
      });
      const original = matches.find(member => member.name.endsWith(`-${group.id}-gw.md`)) ?? matches[0];
      if (original) handovers.push({ members: [original], entry: original, messageId: group.id, priorityId: group.priorityId, origin });
      continue;
    }
    if (group.id === null || group.members.length < 2) {
      for (const member of group.members) handovers.push({ members: [member], entry: member, messageId: group.id, priorityId: group.priorityId });
      continue;
    }
    try {
      const bodies = group.members.map(member => readWakeBody(member, deps));
      const body = mergeBodies(group.id, bodies);
      const sourceBody = bodies.find(value => /^# Discord wake\r?\n/.test(value)) ?? bodies[0];
      handovers.push({ members: group.members, body, sourceBody, messageId: group.id, priorityId: group.priorityId });
    } catch {
      // Every original remains deliverable if merging is too large or unreadable.
      for (const member of group.members) handovers.push({ members: [member], entry: member, priorityId: group.priorityId });
    }
  }
  const splitFile = path.join(registry.stateDir, `batch-split-${role.id}.json`);
  const splitPass = fs.existsSync(splitFile);
  if (registry.delivery.batch && !splitPass) batchHandovers(handovers, deps, undefined, handover => handover.members.some(member => failures[member.key]));
  for (let index = 0; index < handovers.length; index += 1) {
    if (attempts >= registry.delivery.maxPerRun || streak >= FAIL_STREAK) break;
    if (registry.delivery.priorityUserIds.length && priorityStreak >= 3) {
      const regular = handovers.findIndex((handover, position) => position >= index && !handover.priorityId);
      if (regular > index) handovers.splice(index, 0, ...handovers.splice(regular, 1));
    }
    const handover = handovers[index];
    // A failure wake waits for its session ack: while the wait shell is not
    // reading, hold the nudge without consuming delivery budget.
    if (handover.members.length === 1 && handover.entry && !handover.origin
        && isFailWakeName(handover.members[0].name)
        && !isFailWakeAcked(role.id, failWakeKeyOf(handover.members[0].name))
        && !waitShellIdle(registry, role, deps)) {
      deferred += handover.members.length;
      continue;
    }
    attempts += 1;
    let ok = true, held = false, deliveryError = null, mergedFile = null, submission = null, evidence = null;
    const keys = handover.members.map(member => member.key);
    const singleWork = handover.members.length === 1 && handover.entry && !handover.origin
      ? (isWorkWakeName(handover.members[0].name) ? workEventKeyOf(handover.members[0].name) : null)
      : null;
    const singleFailUnacked = handover.members.length === 1 && handover.entry && !handover.origin
      && isFailWakeName(handover.members[0].name) && !isFailWakeAcked(role.id, failWakeKeyOf(handover.members[0].name));
    try {
      let entry = handover.entry;
      // Failure wakes never reach the pane as a body: only the lightweight
      // nudge goes out, and only the session ack file settles them.
      if (singleFailUnacked) entry = { ...entry, body: FAIL_WAKE_NUDGE, raw: null };
      if (!entry) {
        const dir = path.join(registry.stateDir, 'spool', role.id);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const primary = handover.members.find(member => /-gw\.md$/.test(member.name)) ?? handover.members[0];
        mergedFile = path.join(dir, `${primary.name.replace(/[/\\]/g, '_')}.merged.md`);
        fs.writeFileSync(mergedFile, handover.body, { mode: 0o600 });
        const sourceOrigin = handover.members.some(member => /-gw\.md$/.test(member.name)) ? 'gateway'
          : handover.members.some(member => /-route-/.test(member.name)) ? 'route' : 'merged';
        entry = { ...primary, file: mergedFile, box: null, raw: null, body: handover.body, sourceBody: handover.sourceBody,
          sourceName: primary.name, sourceFiles: handover.members.map(member => member.name), sourceOrigin };
      }
      const prepare = role.verifySubmission && ((payload, original) => {
        const gateway = handover.origin && wakeDigest(original) === handover.origin.wake_sha256;
        const attempt = { role: role.id, pane: role.paneId, attempt: randomUUID(), sha256: createHash('sha256').update(payload).digest('hex'),
          ...(role.activeMentions && handover.messageId && { source_wake_sha256: wakeDigest(original) }),
          ...(gateway && { gateway_only: true, gateway_wake_sha256: handover.origin.wake_sha256 }),
          keys, messageId: handover.messageId ?? null, ...(handover.messageIds?.length && { messageIds: handover.messageIds }), at,
          ...(registry.delivery.priorityUserIds.length && { priorityStreakAfter: handover.priorityId ? priorityStreak + 1 : 0 }) };
        atomic(submissionFile, JSON.stringify(attempt));
        submission = attempt;
        return submissionEnv(attempt);
      });
      // Every work-wake retry carries a unique delivery key so the receiver
      // can tell tries apart while the card's event key stays idempotent.
      let effectivePrepare = prepare;
      if (singleWork) {
        const retrySeq = (failures[handover.members[0].key]?.count ?? 0) + 1;
        const deliveryKey = `${singleWork}-try-${retrySeq}`;
        effectivePrepare = prepare
          ? (payload, original) => ({ ...prepare(payload, original), NAIA_WAKE_DELIVERY_KEY: deliveryKey })
          : () => ({ NAIA_WAKE_DELIVERY_KEY: deliveryKey });
      }
      if (singleFailUnacked) {
        const retrySeq = (failures[handover.members[0].key]?.count ?? 0) + 1;
        const deliveryKey = `${failWakeKeyOf(handover.members[0].name)}-try-${retrySeq}`;
        effectivePrepare = prepare
          ? (payload, original) => ({ ...prepare(payload, original), NAIA_WAKE_DELIVERY_KEY: deliveryKey })
          : () => ({ NAIA_WAKE_DELIVERY_KEY: deliveryKey });
      }
      // A failure nudge must travel as its own payload (never the failure
      // body): the empty prepare forces the spool write above.
      if (singleFailUnacked && !effectivePrepare) {
        const retrySeq = (failures[handover.members[0].key]?.count ?? 0) + 1;
        const deliveryKey = `${failWakeKeyOf(handover.members[0].name)}-try-${retrySeq}`;
        effectivePrepare = () => ({ NAIA_WAKE_DELIVERY_KEY: deliveryKey });
      }
      handOver(registry, role, entry, deps, effectivePrepare);
    } catch (error) {
      ok = false;
      deliveryError = error;
      held = error?.status === 75;
    } finally {
      if (mergedFile) fs.rmSync(mergedFile, { force: true });
    }
    if (submission) {
      evidence = verifySubmission(role, submission, deps);
      if (evidence?.status === 'accepted') ok = true;
      else if (deliveryError && deliveryError?.status !== 75) {
        held = false;
        ok = false;
        try { fs.unlinkSync(submissionFile); } catch { /* already gone */ }
      } else {
        held = !evidence || held || ok;
        ok = false;
        if (evidence) fs.unlinkSync(submissionFile); // Definitively rejected, safe to retry.
      }
    }
    if (ok) {
      // An accepted failure nudge still settles nothing: the wake stays
      // pending with backoff until the session ack file appears. The pump
      // never marks it delivered early and never archives it here.
      if (singleFailUnacked) {
        const fkey = handover.members[0].key;
        const fcount = (failures[fkey]?.count ?? 0) + 1;
        failures[fkey] = {
          count: fcount,
          first: failures[fkey]?.first ?? at,
          last: at,
          next: now + Math.min(WORK_WAKE_DEADLETTER_CAP_MS / 1000, WORK_WAKE_COOLDOWN_MS / 1000 * 2 ** Math.min(fcount - 1, 20)) * 1000,
          retry_seq: fcount,
        };
        if (submission) {
          try { fs.unlinkSync(submissionFile); } catch { /* already gone */ }
        }
        continue;
      }
      if (singleWork && !isWorkWakeTerminal(registry, role, handover.members[0], now, env)) {
        const key = handover.members[0].key;
        const count = (failures[key]?.count ?? 0) + 1;
        failures[key] = { count, first: failures[key]?.first ?? at, last: at,
          next: now + Math.min(WORK_WAKE_DEADLETTER_CAP_MS / 1000, WORK_WAKE_COOLDOWN_MS / 1000 * 2 ** Math.min(count - 1, 20)) * 1000,
          retry_seq: count };
        if (submission) { try { fs.unlinkSync(submissionFile); } catch { /* already gone */ } }
        continue;
      }
      if (submission) acceptSubmission(submission, evidence);
      else acknowledge(keys, handover.messageId);
      markMessages(handover.messageIds);
      for (const member of handover.members) delete failures[member.key];
      delivered += 1; filesDone += handover.members.length; streak = 0;
      if (!submission && registry.delivery.priorityUserIds.length) {
        priorityStreak = handover.priorityId ? priorityStreak + 1 : 0;
        atomic(priorityFile, JSON.stringify({ streak: priorityStreak }));
      }
    } else if (held) {
      for (const member of handover.members) delete failures[member.key];
      deferred += handover.members.length;
      // The consumer is waiting normally. Skip only this item unless an
      // unconfirmed submission file occupies the role's single verification slot.
      if (submission && fs.existsSync(submissionFile)) break;
      continue;
    } else {
      // A failed batch says nothing about which body is bad: send the next pass
      // one by one and count failures only against members sent alone.
      if (handover.batched) atomic(splitFile, JSON.stringify({ at }));
      else for (const member of handover.members) noteFailure(member, deliveryError);
      streak += 1;
    }
  }
  if (splitPass && attempts > 0) fs.rmSync(splitFile, { force: true });
  filesDone += closeCopies();
  for (const key of Object.keys(failures)) if (seen.has(key)) delete failures[key];
  if (JSON.stringify(failures) !== JSON.stringify(before)) atomic(failureFile(registry, role), JSON.stringify(failures));
  return { ...(baseline === null ? {} : { baseline }), delivered, failed: Object.keys(failures).length, pending: fresh.length - filesDone, ...(deferred ? { deferred } : {}), ...(deadlettered ? { deadlettered } : {}), ...error, ...busy };
}

// Hands each new wake file to the instance delivery command, in arrival order.
// First inspection records historical paths and queues unacknowledged card events.
// A failed file stays available for retry alongside other files and roles.
export function deliver(registry, deps = defaultDeps(), { only = null, env = process.env } = {}) {
  if (!registry.delivery) fail('delivery is not configured');
  const release = acquireLock(registry);
  if (!release) return { skipped: 'locked' };
  try {
    const now = deps.now();
    const at = new Date(now).toISOString();
    const summary = {};
    for (const role of registry.roles) {
      if (only && role.id !== only) continue;
      // A paused role never delivers: even a pre-existing backlog must not hit a
      // dead pane, record retry failures, or block heartbeat.ok_at (H4).
      if (role.status === 'paused') { summary[role.id] = { skipped: 'paused', delivered: 0, failed: 0, pending: 0 }; continue; }
      try { summary[role.id] = deliverRole(registry, role, deps, now, at, env); } catch (error) { summary[role.id] = { delivered: 0, failed: 0, pending: 0, aborted: true, error: String(error?.code ?? error?.message ?? error).split('\n')[0] }; }
    }
    if (!only) {
      // `at` says the runner is alive; `ok_at` moves only on a run with nothing failing.
      const clean = Object.values(summary).every(role => !role.failed && !role.error);
      let okAt = null;
      try { okAt = readJson(heartbeatFile(registry)).ok_at ?? null; } catch { /* first run */ }
      atomic(heartbeatFile(registry), JSON.stringify({ at, ok_at: clean ? at : okAt, roles: summary }));
    }
    return { at, roles: summary };
  } finally { release(); }
}

const VIEW_READERS = {
  'ledger-watch': doc => {
    const { roles } = validateWorkLedgerConfig(doc);
    if (!roles.length) fail('ledger-watch requires roles');
    return roles.map(entry => ({ id: entry.role }));
  },
  'card-watch': doc => [cardWatchRole(doc)],
  'l4-roles': doc => (doc.roles ?? []).map(role => ({ id: role.id, botId: role.botUserIds?.[0] })),
  'wake-routes': doc => Object.entries(doc.roles ?? {}).map(([id, role]) => ({ id, botId: role.bot_id, wakeSubdir: role.wake_subdir })),
  liveness: doc => Object.entries(doc.roles ?? {}).map(([id, role]) => ({ id, tool: role.tool, paneId: role.find?.pane_id })),
  'session-health': doc => (doc.roles ?? []).map(role => ({ id: role.id, botId: role.botId })),
  'bot-mention-wake': doc => (doc.roles ?? []).map(role => ({ id: role.id, botId: role.botUserId, dmChannels: role.dmChannelIds ?? [], dmUsers: role.dmUserIds ?? [] })),
};

// Other tools still keep their own role lists. Until each reads the registry, this
// names every list that disagrees with it.
export function compareViews(registry) {
  return inspectViews(registry).findings;
}

function inspectViews(registry, { checkOpenCards = false, now, env = process.env } = {}) {
  const findings = [];
  const registeredViews = [];
  const byId = new Map(registry.roles.map(role => [role.id, role]));
  for (const view of registry.roleViews) {
    const scoped = view.roles ? [...new Set(view.roles)] : null;
    for (const id of scoped ?? []) {
      if (!byId.has(id)) findings.push({ level: 'error', code: 'role-view-drift', role: id, detail: `${view.kind} ${view.path}: role in role_views is not in the registry` });
    }
    let rows;
    try {
      const config = readJson(view.path);
      rows = VIEW_READERS[view.kind](config);
      if (checkOpenCards && CARD_WATCH_VIEWS.has(view.kind)) registeredViews.push({ view, config });
    } catch (error) {
      findings.push({ level: 'error', code: 'role-view-missing', role: null, detail: `${view.kind} ${view.path}: ${error.code === 'ENOENT' ? 'file not found' : 'unreadable'}` });
      continue;
    }
    const seen = new Set();
    for (const row of rows) {
      seen.add(row.id);
      const role = byId.get(row.id);
      if (!role) { findings.push({ level: 'error', code: 'role-view-drift', role: row.id, detail: `${view.kind} ${view.path}: role is not in the registry` }); continue; }
      const diffs = [];
      if (row.botId && role.botId && row.botId !== role.botId) diffs.push('bot_id');
      if (row.wakeSubdir !== undefined && row.wakeSubdir !== role.wakeSubdir) diffs.push('wake_subdir');
      if (row.tool !== undefined && row.tool !== role.tools[0]) diffs.push('tool');
      if (row.paneId !== undefined && row.paneId !== role.paneId) diffs.push('pane_id');
      // Every DM room the registry wants backed up must be one the gateway tool catches up on.
      if (row.dmChannels !== undefined && role.dmChannels.some(channel => !row.dmChannels.includes(channel))) diffs.push('dm_channels');
      if (row.dmUsers !== undefined && role.dmUsers.some(user => !row.dmUsers.includes(user))) diffs.push('dm_users');
      if (diffs.length) findings.push({ level: 'error', code: 'role-view-drift', role: row.id, detail: `${view.kind} ${view.path}: ${diffs.join(', ')} differ` });
    }
    const expected = scoped ?? (DEDICATED_CARD_WATCH_VIEWS.has(view.kind) ? [] : byId.keys());
    for (const id of expected) {
      // A paused role may legitimately be absent from live views: holding is not drift.
      if (byId.has(id) && !seen.has(id) && byId.get(id).status !== 'paused') findings.push({ level: 'error', code: 'role-view-drift', role: id, detail: `${view.kind} ${view.path}: role is missing` });
    }
  }
  if (!checkOpenCards) return { findings };
  const { summary, findings: cardFindings } = inspectOpenCardWatches(registry, registeredViews, now, env);
  return { findings: findings.concat(cardFindings), openCardWatches: summary };
}

const mentions = (text, root) => new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`).test(text);
function retiredUse(registry, deps, processes) {
  const findings = [];
  if (!registry.retiredRoots.length) return findings;
  const hit = (where, text) => { for (const root of registry.retiredRoots) if (mentions(text, root)) findings.push({ level: 'error', code: 'retired-root-in-use', role: null, detail: `${where} uses ${root}` }); };
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name.endsWith('.d')) walk(full); continue; }
      if (!/\.(service|timer|conf|path|socket)$/.test(entry.name)) continue;
      try { hit(full, fs.readFileSync(full, 'utf8')); } catch { /* unreadable unit files are skipped */ }
    }
  };
  registry.unitDirs.forEach(walk);
  try { deps.crontab().split('\n').forEach((line, index) => { if (!line.trim().startsWith('#')) hit(`crontab line ${index + 1}`, line); }); } catch { /* no crontab */ }
  for (const proc of processes ?? []) hit(`process ${proc.pid}`, proc.args);
  return findings;
}

export function inspect(registry, deps = defaultDeps(), options) {
  const now = deps.now();
  let processes = null;
  try { processes = deps.processes(); } catch { /* reported per role below */ }
  const known = [...new Set([...registry.roles.flatMap(role => role.tools), 'claude', 'codex', 'opencode', 'agy', 'muse'])];
  let heartbeat = null, lastRun = {};
  try { const doc = readJson(heartbeatFile(registry)); heartbeat = Date.parse(doc.at); if (isObject(doc.roles)) lastRun = doc.roles; } catch { /* never ran */ }
  const views = inspectViews(registry, { ...options, now, env: options?.env ?? process.env });
  const findings = [...retiredUse(registry, deps, processes), ...views.findings];
  const add = (level, code, role, detail) => findings.push({ level, code, role, detail });
  if (registry.delivery && !(Number.isFinite(heartbeat) && now - heartbeat <= registry.delivery.heartbeatMaxAge * 1000)) add('error', 'delivery-stale', null, Number.isFinite(heartbeat) ? `last delivery run ${Math.round((now - heartbeat) / 1000)}s ago` : 'delivery has never run');
  const rows = registry.roles.map(role => {
    // A paused role is intentionally down: session/wait/DM errors are skipped so
    // pause -> resume never needs a config delete (2e4aa46e rv2b H1). Box and
    // delivery-ledger findings still apply — retention runs for paused roles too.
    const paused = role.status === 'paused';
    const row = { id: role.id, name: role.names[0], paneId: role.paneId, registeredTools: role.tools, alive: null, tool: null, wait: role.wait ? 'unknown' : 'none', box: 0, pending: null, oldestPendingMs: null, newestMs: null };
    let pids = [];
    try {
      const fg = deps.paneProcesses(registry.paneBin, role.paneId);
      Object.assign(row, detectTool(fg, known, processes));
      pids = fg.map(proc => proc.pid).filter(Number.isInteger);
    } catch { if (!paused) add('error', 'pane-unreadable', role.id, `pane ${role.paneId} could not be read`); }
    if (row.alive === false && !paused) add('error', 'session-down', role.id, `pane ${role.paneId} runs only a shell`);
    if (row.alive && !role.tools.includes(row.tool) && !paused) add('error', 'tool-drift', role.id, `pane runs ${row.tool}, registry allows ${role.tools.join(', ')}`);
    else if (row.alive && row.tool !== role.tools[0] && !paused) add('warn', 'tool-fallback', role.id, `pane runs ${row.tool}, first choice is ${role.tools[0]}`);
    if (role.wait) {
      // A `nudge` wait script is one the role depends on (it may be the only reader
      // of the box, or the role's channel poller), so its stop is an error even
      // when delivery runs, and so is not being able to tell. `observe` is recorded only.
      const waitLevel = role.wait.mode === 'nudge' ? 'error' : 'warn';
      if (!fs.existsSync(role.wait.script)) { row.wait = 'missing'; if (!paused) add('error', 'wait-script-missing', role.id, role.wait.script); }
      else if (!processes) { if (!paused) add(waitLevel, 'wait-unknown', role.id, 'process list could not be read'); }
      else if (!pids.length) { if (!paused) add(waitLevel, 'wait-unknown', role.id, `pane ${role.paneId} foreground pids could not be read`); }
      else if (waitRunning(processes, role.wait.script, pids)) row.wait = 'running';
      else { row.wait = 'down'; if (!paused) add(waitLevel, 'wait-down', role.id, `${role.wait.script} is not running under pane ${role.paneId}`); }
    }
    const { entries, errors } = boxEntries(role, deps);
    for (const detail of errors) add('error', 'box-unreadable', role.id, detail);
    row.box = errors.length && !entries.length ? null : entries.length;
    if (entries.length) row.newestMs = entries.at(-1).mtimeMs;
    if (entries.length > registry.retention.maxBoxFiles) add('warn', 'box-backlog', role.id, `${entries.length} files in ${role.wakeDir} (limit ${registry.retention.maxBoxFiles})`);
    if (registry.delivery) {
      // The heartbeat only says the runner ran; a role it could not work through is named here.
      if (lastRun[role.id]?.aborted) add('error', 'delivery-error', role.id, `last delivery run stopped on this role: ${String(lastRun[role.id].error ?? 'unknown')}`);
      const seen = readLedger(registry, role);
      if (seen) {
        const pending = entries.filter(entry => !seen.has(entry.key));
        row.pending = pending.length;
        if (pending.length) row.oldestPendingMs = pending[0].mtimeMs;
        if (row.oldestPendingMs && now - row.oldestPendingMs > registry.delivery.lagSeconds * 1000) add('error', 'delivery-lag', role.id, `${pending.length} undelivered, oldest ${Math.round((now - row.oldestPendingMs) / 60000)}m`);
        const failures = Object.entries(readFailures(registry, role)).filter(([key]) => pending.some(entry => entry.key === key));
        if (failures.length) add('error', 'delivery-failed', role.id, `${failures.length} file(s) failing, e.g. ${path.basename(failures[0][0])} (${failures[0][1].count} attempts)`);
        const deadDir = path.join(registry.stateDir, 'deadletter', role.id);
        let deadCount = 0;
        try { deadCount = fs.readdirSync(deadDir).filter(name => name.endsWith('.deadletter.json')).length; } catch { /* none */ }
        if (deadCount > 0) add('error', 'delivery-deadletter', role.id, `${deadCount} file(s) quarantined in ${deadDir}`);
      }
    }
    if (role.dmChannels.length || role.dmUsers.length) {
      // The gateway tool keeps its state in the role's box and records each DM room's last REST catch-up there.
      let rooms = {}, byUser = {};
      try { const state = readJson(path.join(role.wakeDir, '.bot-mention-wake-state.json')); rooms = state.dm ?? {}; byUser = state.dmUsers ?? {}; } catch { /* reported per room below */ }
      const wanted = new Set(role.dmChannels);
      for (const user of role.dmUsers) {
        if (SNOWFLAKE.test(byUser[user]?.channel ?? '')) wanted.add(byUser[user].channel);
        else if (!paused) add('error', 'dm-backup-stale', role.id, `DM room of user ${user} is not resolved${byUser[user]?.error ? `, last error ${String(byUser[user].error.status ?? 'unknown')}` : ''}`);
      }
      for (const channel of wanted) {
        const okAt = Date.parse(rooms[channel]?.okAt ?? '');
        if (Number.isFinite(okAt) && now - okAt <= registry.dmBackupMaxAge * 1000) continue;
        if (paused) continue;
        const why = rooms[channel]?.error ? `, last error ${String(rooms[channel].error.status ?? 'unknown')}` : '';
        add('error', 'dm-backup-stale', role.id, Number.isFinite(okAt) ? `DM room ${channel} last caught up ${Math.round((now - okAt) / 60000)}m ago${why}` : `DM room ${channel} has never been caught up${why}`);
      }
    }
    return row;
  });
  return { at: new Date(now).toISOString(), registry: registry.file, root: registry.root, rows, findings, ...(views.openCardWatches && { openCardWatches: views.openCardWatches }) };
}

// Checks, then restarts what this layer owns: a delivery run that stopped is run
// here once, so a dead timer does not strand every role. Pane restart and the
// in-session wait nudge stay with the pane liveness tool.
export function watch(registry, deps = defaultDeps(), { repair = false } = {}) {
  const options = { checkOpenCards: registry.roleViews.some(view => DEDICATED_CARD_WATCH_VIEWS.has(view.kind)) };
  let report = inspect(registry, deps, options);
  const actions = [];
  if (repair && report.findings.some(finding => finding.code === 'delivery-stale')) {
    const result = deliver(registry, deps);
    actions.push({ action: 'deliver', result });
    report = inspect(registry, deps, options);
  }
  const errors = report.findings.filter(finding => finding.level === 'error');
  if (repair && registry.notify && errors.length) {
    const stateFile = path.join(registry.stateDir, 'notified.json');
    let state = {};
    try { state = readJson(stateFile); } catch { /* first notice */ }
    const now = deps.now(), next = {};
    const due = [];
    for (const finding of errors) {
      const key = `${finding.code}:${finding.role ?? ''}:${finding.detail.replace(/\d+/g, '#')}`;
      next[key] = state[key] && now - state[key] < registry.notify.repeatSeconds * 1000 ? state[key] : (due.push(finding), now);
    }
    if (due.length) {
      const text = due.map(finding => `[role-wake] ${finding.code}${finding.role ? ` ${finding.role}` : ''}: ${finding.detail}`).join('\n');
      const [command, ...args] = registry.notify.command.map(part => part.replaceAll('{text}', text));
      try { deps.run(command, args, { timeout: 60_000 }); actions.push({ action: 'notify', count: due.length }); } catch { for (const key of Object.keys(next)) if (next[key] === now) delete next[key]; actions.push({ action: 'notify-failed', count: due.length }); }
    }
    atomic(stateFile, JSON.stringify(next));
  }
  return { ...report, actions };
}

// Retention: only files the delivery ledger records, older than delivered_days,
// move to archive_dir/<role>/<yyyymmdd>/. Nothing is deleted and undelivered files stay.
export function sweep(registry, deps = defaultDeps(), { apply = false } = {}) {
  const cutoff = deps.now() - registry.retention.deliveredDays * 86_400_000;
  const result = {};
  for (const role of registry.roles) {
    // One role's trouble (or one file's) must not stop the sweep of the rest.
    try {
      const seen = readLedger(registry, role);
      const { entries, errors } = boxEntries(role, deps);
      const own = entries.filter(entry => !entry.box);
      if (!seen) { result[role.id] = { skipped: 'no delivery ledger', kept: own.length }; continue; }
      let moved = 0, undelivered = 0, recent = 0, failed = 0;
      for (const entry of own) {
        if (!seen.has(entry.key)) { undelivered += 1; continue; }
        // Work wakes leave the box only once the event is terminal, and
        // failure wakes only once the session ack file exists — never on a
        // day-count sweep, regardless of age.
        if (isWorkWakeName(entry.name)) {
          let terminal = false;
          try { terminal = isWorkWakeTerminal(registry, role, entry, deps.now()); } catch { terminal = false; }
          if (!terminal) { undelivered += 1; continue; }
        } else if (isFailWakeName(entry.name)) {
          let acked = false;
          try { acked = isFailWakeAcked(role.id, failWakeKeyOf(entry.name)); } catch { acked = false; }
          if (!acked) { undelivered += 1; continue; }
        }
        if (entry.mtimeMs > cutoff) { recent += 1; continue; }
        if (apply) {
          try {
            const folder = path.join(registry.retention.archiveDir, role.wakeSubdir || '_top', new Date(entry.mtimeMs).toISOString().slice(0, 10).replaceAll('-', ''));
            fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
            // A name already archived keeps both files: the newcomer gets a numbered name.
            let target = path.join(folder, entry.name);
            for (let copy = 1; fs.existsSync(target); copy += 1) target = path.join(folder, `${entry.name.slice(0, -3)}.dup${copy}.md`);
            fs.renameSync(entry.file, target);
          } catch { failed += 1; continue; }
        }
        moved += 1;
      }
      // Extra boxes belong to another owner and are never swept.
      const external = entries.length - own.length;
      result[role.id] = { [apply ? 'moved' : 'would_move']: moved, undelivered, recent, ...(external ? { external } : {}), ...(failed ? { failed } : {}), ...(errors.length ? { error: errors.join('; ') } : {}) };
    } catch (error) { result[role.id] = { skipped: 'error', error: String(error?.code ?? error?.message ?? error).split('\n')[0] }; }
  }
  return { apply, archiveDir: registry.retention.archiveDir, roles: result };
}

const ago = (ms, now) => { if (!ms) return '-'; const minutes = Math.max(0, Math.round((now - ms) / 60000)); return minutes < 60 ? `${minutes}m` : minutes < 2880 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`; };
export function boardSection(report) {
  const now = Date.parse(report.at);
  const cell = value => String(value).replace(/[|\r\n]/g, ' ');
  const lines = ['| role | pane | session | tool (registered) | wait | box | undelivered | newest wake |', '|---|---|---|---|---|---|---|---|'];
  for (const row of report.rows) {
    const session = row.alive === null ? 'unreadable' : row.alive ? 'alive' : 'down';
    const pending = row.pending === null ? '-' : row.pending ? `${row.pending} (oldest ${ago(row.oldestPendingMs, now)})` : '0';
    lines.push(`| ${[`${row.name} (${row.id})`, row.paneId, session, `${row.tool ?? '-'} (${row.registeredTools.join(' > ')})`, row.wait, row.box ?? 'unreadable', pending, ago(row.newestMs, now)].map(cell).join(' | ')} |`);
  }
  lines.push('', `registry: ${report.registry} · root: ${report.root} · checked: ${report.at}`);
  if (report.openCardWatches) lines.push(`Registered watch configurations match ${report.openCardWatches.configured} of ${report.openCardWatches.open} open cards in readable owner ledgers.`);
  if (report.findings.length) lines.push('', ...report.findings.map(finding => `- ${finding.level} ${finding.code}${finding.role ? ` ${finding.role}` : ''}: ${cell(finding.detail)}`));
  return `${lines.join('\n')}\n`;
}

export function legacyView(registry, kind) {
  if (kind === 'l4-roles') return { schemaVersion: 1, roles: registry.roles.map(role => ({ id: role.id, names: role.names, wakeDir: path.relative(registry.root, role.wakeDir), ...(role.botId ? { botUserIds: [role.botId] } : {}) })) };
  if (kind === 'wake-routes') return { roles: Object.fromEntries(registry.roles.map(role => [role.id, { name: role.names[0], bot_id: role.botId, wake_subdir: role.wakeSubdir }])) };
  return fail(`no generated view for ${kind}`);
}

export function main(argv = process.argv.slice(2), env = process.env, deps = defaultDeps(), out = text => process.stdout.write(text)) {
  const [command, ...rest] = argv;
  const flag = name => rest.includes(name);
  const value = name => { const index = rest.indexOf(name); return index >= 0 ? rest[index + 1] : undefined; };
  const file = value('--config') ?? env.ADK_ROLE_WAKE_CONFIG ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../config/role-wake.json');
  const registry = loadRegistry(file);
  const print = data => out(`${JSON.stringify(data, null, 2)}\n`);
  if (command === 'validate') { print({ ok: true, root: registry.root, roles: registry.roles.map(role => role.id) }); return 0; }
  if (command === 'check' || command === 'watch') {
    const report = command === 'watch' ? watch(registry, deps, { repair: flag('--repair') }) : inspect(registry, deps, { checkOpenCards: true });
    if (flag('--json')) print(report); else out(boardSection(report));
    return report.findings.some(finding => finding.level === 'error') ? 1 : 0;
  }
  if (command === 'board') { out(boardSection(inspect(registry, deps))); return 0; }
  if (command === 'status') {
    const only = value('--role') ?? null;
    const rows = registry.roles.filter(role => only === null || role.id === only).map(role => ({ role: role.id, status: role.status, tool: role.tools[0], tools: role.tools }));
    if (only !== null && !rows.length) fail(`unknown role ${only}`);
    print(rows); return 0;
  }
  if (command === 'deliver') { const result = deliver(registry, deps, { only: value('--role') ?? null }); print(result); return Object.values(result.roles ?? {}).some(role => role.failed || role.error) ? 1 : 0; }
  if (command === 'sweep') { print(sweep(registry, deps, { apply: flag('--apply') })); return 0; }
  if (command === 'view') { print(legacyView(registry, value('--kind'))); return 0; }
  out('usage: role-wake.mjs <validate|status [--role id]|check|watch [--repair]|board|deliver [--role id]|sweep [--apply]|view --kind l4-roles|wake-routes> [--config file] [--json]\n');
  return 2;
}

const direct = (() => { try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (direct) {
  try { process.exitCode = main(); } catch (error) { process.stderr.write(`role-wake: ${String(error?.message ?? error).split('\n')[0]}\n`); process.exitCode = 2; }
}
