#!/usr/bin/env node
// tier-switch <role|all> <preset> — universal tool/model switcher (DESIGN-v3 §1).
//
// Reads switch_config / switch_presets from tier-profile.json (no new config
// file), then atomically syncs 3 files:
//   tier-profile.json  role_preferences[role] (+ preset.tier2 globals on `all`)
//   role-wake.json     roles[role].tool === tools[0]
//   agent-roles.json   roles[role].tool === tool_chain[0]
// Zero hardcoded model IDs, role names, or host paths: every path comes from
// switch_config, every name from the profile or argv.
//
// Modes: --config-only (default) only rewrites config; --restart additionally
// reboots live+idle roles via their own restart_cmd (paused roles are skipped,
// busy roles abort with exit 75).
//
// Verification gates (any failure -> byte-identical rollback, exit 1):
//   (a) node <role_wake_script> validate --config <role_wake_file>
//   (b) built-in 3-file cross check (managed roles incl. paused)
//   (c) ROLE_START_DRY=1 + 4 isolated envs + TIER_PROFILE=<profile> bash <tier2_script> t3 <role>
//   (d) python3 -I <prompt_check_script> --all
//
// Exit codes: 0 ok / no-op / restart-skipped, 1 gate failure (rolled back),
// 2 usage or config error (nothing written), 75 lock contention or busy role.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const fail = (message, code = 2) => { process.stderr.write(`tier-switch: ${message}\n`); process.exit(code); };
const say = message => process.stdout.write(`${message}\n`);

const utcStamp = (date = new Date()) => date.toISOString().replace(/[-:.TZ]/g, '');

function parseArgs(argv) {
  const out = { profile: null, configOnly: false, restart: false, locked: false, target: null, preset: null };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') { out.profile = argv[i += 1] ?? null; continue; }
    if (arg.startsWith('--profile=')) { out.profile = arg.slice('--profile='.length); continue; }
    if (arg === '--config-only') { out.configOnly = true; continue; }
    if (arg === '--restart') { out.restart = true; continue; }
    if (arg === '--_locked') { out.locked = true; continue; }
    if (arg.startsWith('--')) fail(`unknown flag ${arg}`);
    rest.push(arg);
  }
  if (rest.length !== 2) fail('usage: tier-switch.mjs [--profile file] [--config-only|--restart] <role|all> <preset>');
  [out.target, out.preset] = rest;
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`cannot read ${file}: ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

function fsyncFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWrite(file, text) {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.tier-switch-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(temp, text);
  fsyncFile(temp);
  fs.renameSync(temp, file);
}

function runGate(command, args, env, label) {
  const result = spawnSync(command, args, { encoding: 'utf8', env });
  if ((result.status ?? 1) !== 0) {
    const detail = String(result.stderr || result.stdout || result.error || 'exit ' + String(result.status)).trim().split('\n')[0];
    return `${label} failed: ${detail}`.slice(0, 400);
  }
  return null;
}

function candidateById(profile, id) {
  const list = profile?.tiers?.['3']?.candidates;
  if (!Array.isArray(list)) return null;
  return list.find(entry => entry && (entry.id ?? entry.cli) === id) ?? null;
}

function tier2CandidateById(profile, id) {
  const list = profile?.tiers?.['2']?.candidates;
  if (!Array.isArray(list)) return null;
  return list.find(entry => entry && (entry.id ?? entry.cli) === id) ?? null;
}

// Step-1 validations: everything here fails BEFORE any backup/write (exit 2).
function validatePlan(profile, presetName, target) {
  const config = profile?.switch_config;
  if (!config || typeof config !== 'object') fail('tier-profile.json has no switch_config object');
  for (const key of ['managed_roles', 'role_wake_file', 'agent_roles_file', 'role_wake_script', 'tier2_script', 'prompt_check_script', 'activation_lock']) {
    if (config[key] === undefined || config[key] === null || config[key] === '') fail(`switch_config.${key} is missing`);
  }
  if (config.fallback_dir !== undefined && (typeof config.fallback_dir !== 'string' || !config.fallback_dir)) {
    fail('switch_config.fallback_dir must be a non-empty path when set');
  }
  if (!Array.isArray(config.managed_roles) || !config.managed_roles.length) fail('switch_config.managed_roles must be a non-empty array');
  const presets = profile?.switch_presets;
  if (!presets || typeof presets !== 'object') fail('tier-profile.json has no switch_presets object');
  const preset = presets[presetName];
  if (!preset || typeof preset !== 'object') fail(`unknown preset ${presetName}`);
  if (!Array.isArray(preset.tools) || !preset.tools.length || preset.tools.some(t => typeof t !== 'string' || !t)) fail(`preset ${presetName}: tools must be a non-empty string array`);
  if (preset.tool !== preset.tools[0]) fail(`preset ${presetName}: tool must equal tools[0]`);
  if (typeof preset.tier3_candidate_id !== 'string' || !preset.tier3_candidate_id) fail(`preset ${presetName}: tier3_candidate_id is missing`);
  const chain = [preset.tier3_candidate_id, ...(preset.fallback_chain ?? [])];
  for (const id of chain) {
    const candidate = candidateById(profile, id);
    if (!candidate) fail(`preset ${presetName}: tiers["3"] candidate ${id} does not exist`);
    if ('roles' in candidate) fail(`preset ${presetName}: candidate ${id} must omit roles (wildcard)`);
    if (candidate.cli !== 'agy' && candidate.fresh_session !== true) fail(`preset ${presetName}: non-agy candidate ${id} must set fresh_session: true`);
  }
  const isAll = target === 'all';
  const targets = isAll ? [...config.managed_roles] : [target];
  if (!isAll && !config.managed_roles.includes(target)) fail(`role ${target} is not in switch_config.managed_roles`, 2);
  if (isAll && preset.tier2) {
    const t2 = preset.tier2;
    for (const key of ['analysis', 'review', 'implementation']) {
      if (t2[key] !== undefined && !tier2CandidateById(profile, t2[key])) fail(`preset ${presetName}: tiers["2"] candidate ${t2[key]} does not exist`);
    }
    for (const id of t2.review_fallback ?? []) {
      if (!tier2CandidateById(profile, id)) fail(`preset ${presetName}: tiers["2"] candidate ${id} does not exist`);
    }
    for (const key of ['default_candidate', 'critical_candidate']) {
      const id = t2.design_clean_review?.[key];
      if (id !== undefined && !tier2CandidateById(profile, id)) fail(`preset ${presetName}: tiers["2"] candidate ${id} does not exist`);
    }
    if (t2.analysis && !Array.isArray(tier2CandidateById(profile, t2.analysis)?.session_resume_argv)) {
      say(`tier-switch: warning: analysis candidate ${t2.analysis} has no session_resume_argv; resume may start cold`);
    }
  }
  return { config, preset, targets, isAll };
}

// Desired-state computation on clones. Returns { profile, roleWake, agentRoles }
// with ONLY the documented keys changed; every other key (incl. default_resume
// values that stay valid, restart_cmd, _why notes) is preserved byte-for-byte.
function computeDesired(profileDoc, roleWakeDoc, agentRolesDoc, preset, targets, isAll) {
  const profile = structuredClone(profileDoc);
  const roleWake = structuredClone(roleWakeDoc);
  const agentRoles = structuredClone(agentRolesDoc);
  if (profile.tiers?.['3']) {
    if (profile.tiers['3'].role_preferences == null || typeof profile.tiers['3'].role_preferences !== 'object') {
      profile.tiers['3'].role_preferences = {};
    }
    for (const role of targets) profile.tiers['3'].role_preferences[role] = preset.tier3_candidate_id;
  }
  if (isAll) {
    if (Array.isArray(preset.priority)) profile.priority = [...preset.priority];
    else profile.priority = [...preset.tools];
    if (profile.tiers?.['3']?.fallback && Array.isArray(preset.fallback_chain)) {
      profile.tiers['3'].fallback.chain = [...preset.fallback_chain];
    }
    const t2 = preset.tier2;
    if (t2 && profile.worker_steps) {
      if (t2.analysis !== undefined && profile.worker_steps.analysis) {
        profile.worker_steps.analysis.candidate = t2.analysis;
      }
      if (t2.design_clean_review && profile.worker_steps.analysis) {
        profile.worker_steps.analysis.design_clean_review = { ...t2.design_clean_review };
      }
      if (t2.review !== undefined && profile.worker_steps.review) {
        profile.worker_steps.review.candidate = t2.review;
        profile.worker_steps.review.candidates = [t2.review, ...(t2.review_fallback ?? [])];
      }
      if (t2.implementation !== undefined && profile.worker_steps.implementation) {
        profile.worker_steps.implementation.candidate = t2.implementation;
      }
      const overrides = profile.worker_steps.role_overrides;
      if (overrides && typeof overrides === 'object') {
        for (const key of Object.keys(overrides)) {
          if (overrides[key]?.analysis && t2.analysis !== undefined) overrides[key].analysis.candidate = t2.analysis;
        }
      }
    }
    if (t2?.review !== undefined && profile.tiers?.['2']?.review_policy && typeof profile.tiers['2'].review_policy === 'object') {
      const policy = profile.tiers['2'].review_policy;
      if ('cross_model' in policy) policy.cross_model = t2.review;
      if (Array.isArray(policy.cross_models)) policy.cross_models = [t2.review, ...(t2.review_fallback ?? [])];
    }
  }
  for (const role of targets) {
    const rw = roleWake.roles?.[role];
    if (!rw || typeof rw !== 'object') fail(`role ${role} is missing from role-wake.json roles`);
    const prevTool = rw.tool;
    rw.tool = preset.tool;
    rw.tools = [...preset.tools];
    // M1: a tool change drops the stale resume id to "" (never null/deleted);
    // the same tool keeps its session, and a missing key normalizes to "".
    if (prevTool !== preset.tool || typeof rw.default_resume !== 'string') rw.default_resume = '';
    const ar = agentRoles.roles?.[role];
    if (!ar || typeof ar !== 'object') fail(`role ${role} is missing from agent-roles.json roles`);
    const prevArTool = ar.tool;
    ar.tool = preset.tool;
    ar.tool_chain = [...preset.tools];
    if (Array.isArray(ar.tools)) ar.tools = [...preset.tools];
    if (prevArTool !== preset.tool || typeof ar.default_resume !== 'string') ar.default_resume = '';
  }
  return { profile, roleWake, agentRoles };
}

// Gate (b): per-role 3-file cross check over every managed role that has a
// preference (paused roles included). Missing entries fail closed. A managed
// role without a preference still has its own agent-roles tool chain checked.
function crossCheck(profile, roleWake, agentRoles, managedRoles) {
  const prefs = profile?.tiers?.['3']?.role_preferences ?? {};
  for (const role of managedRoles) {
    const pref = prefs[role];
    if (pref === undefined) {
      const ar = agentRoles?.roles?.[role];
      if (!ar || typeof ar !== 'object') return `role ${role}: missing from agent-roles.json roles`;
      if (ar.tool !== ar.tool_chain?.[0]) return `role ${role}: agent-roles.json tool is ${JSON.stringify(ar.tool)}, want tool_chain[0] ${JSON.stringify(ar.tool_chain?.[0])}`;
      continue;
    }
    const candidate = candidateById(profile, pref);
    if (!candidate) return `role ${role}: preference ${pref} is not a tiers["3"] candidate`;
    const rw = roleWake?.roles?.[role];
    const ar = agentRoles?.roles?.[role];
    if (!rw || typeof rw !== 'object') return `role ${role}: missing from role-wake.json roles`;
    if (!ar || typeof ar !== 'object') return `role ${role}: missing from agent-roles.json roles`;
    const want = candidate.cli;
    const chain = [
      ['role-wake.json tool', rw.tool],
      ['role-wake.json tools[0]', rw.tools?.[0]],
      ['agent-roles.json tool', ar.tool],
      ['agent-roles.json tool_chain[0]', ar.tool_chain?.[0]],
    ];
    for (const [where, got] of chain) {
      if (got !== want) return `role ${role}: ${where} is ${JSON.stringify(got)}, want ${JSON.stringify(want)} (candidate ${pref})`;
    }
  }
  return null;
}

function backupFiles(files, keep) {
  const stamp = utcStamp();
  const backups = files.map(file => {
    const backup = `${file}.bak-ts-${stamp}`;
    fs.copyFileSync(file, backup);
    return { file, backup };
  });
  for (const { file } of backups) {
    const dir = path.dirname(file);
    const base = `${path.basename(file)}.bak-ts-`;
    const olds = fs.readdirSync(dir).filter(name => name.startsWith(base)).sort();
    while (olds.length > keep) fs.rmSync(path.join(dir, olds.shift()), { force: true });
  }
  return backups;
}

function restoreFiles(backups) {
  // Atomic rollback: a crash or concurrent reader must never observe a
  // truncated file, so restore via temp + fsync + rename, never in place.
  for (const { file, backup } of backups) {
    const temp = path.join(path.dirname(file), `.tier-switch-restore-${process.pid}-${Date.now()}.tmp`);
    fs.copyFileSync(backup, temp);
    fsyncFile(temp);
    fs.renameSync(temp, file);
  }
}

function withActivationLock(lockPath, argv) {
  if (process.env.TIER_SWITCH_LOCK_HELD === '1') return;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const fd = fs.openSync(lockPath, 'a');
  fs.closeSync(fd);
  const child = spawnSync('flock', ['-n', '-E', '75', lockPath, process.execPath, argv[0], ...argv.slice(1), '--_locked'], {
    stdio: 'inherit',
    env: { ...process.env, TIER_SWITCH_LOCK_HELD: '1' },
  });
  if (child.error) fail(`flock is required for activation.lock: ${String(child.error.message).split('\n')[0]}`);
  process.exit(child.status ?? 1);
}

function runGates(config, profilePath, targets) {
  const roleWakeFile = config.role_wake_file;
  const errors = [];
  const gateA = runGate(process.execPath, [config.role_wake_script, 'validate', '--config', roleWakeFile], process.env, 'role-wake validate');
  if (gateA) errors.push(gateA);
  const cross = crossCheck(readJson(profilePath), readJson(roleWakeFile), readJson(config.agent_roles_file), config.managed_roles);
  if (cross) errors.push(`3-file cross check: ${cross}`);
  for (const role of targets) {
    const iso = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-switch-t3-'));
    const gateEnv = {
      ...process.env,
      ROLE_START_DRY: '1',
      TIER_PROFILE: profilePath,
      TIER3_STATE_DIR: path.join(iso, 'state'),
      TIER3_FALLBACK_DIR: path.join(iso, 'fb'),
      TIER3_AGY_ACCOUNT_DIR: path.join(iso, 'acc'),
      TIER3_WAKE_DIR: path.join(iso, 'wake'),
    };
    const gateC = runGate('bash', [config.tier2_script, 't3', role], gateEnv, `tier2 t3 ${role} (isolated dry-run)`);
    fs.rmSync(iso, { recursive: true, force: true });
    if (gateC) errors.push(gateC);
  }
  const gateD = runGate('python3', ['-I', config.prompt_check_script, '--all'], process.env, 'role-prompt-check --all');
  if (gateD) errors.push(gateD);
  return errors;
}

function restartRoles(config, agentRoles, roleWake, targets) {
  // All-or-nothing: probe every live target (and verify every restart_cmd)
  // BEFORE restarting any role, so a busy role aborts with exit 75 and zero
  // partial restarts.
  const live = [];
  for (const role of targets) {
    const arStatus = agentRoles?.roles?.[role]?.status ?? 'live';
    const rwStatus = roleWake?.roles?.[role]?.status ?? 'live';
    if (arStatus !== 'live' || rwStatus !== 'live') {
      say(`tier-switch: skip restart of paused role ${role}`);
      continue;
    }
    live.push(role);
  }
  const commands = new Map();
  for (const role of live) {
    const probe = config.idle_probe;
    let idle = false;
    if (Array.isArray(probe) && probe.length) {
      const expanded = probe.map(part => String(part).replaceAll('{role}', role));
      const result = spawnSync(expanded[0], expanded.slice(1), { encoding: 'utf8' });
      idle = (result.status ?? 1) === 0;
    } else if (process.env.TIER_SWITCH_ASSUME_IDLE === '1') {
      idle = true;
    }
    if (!idle) {
      say(`tier-switch: role ${role} is busy (or no idle probe passed); refusing restart`);
      process.exit(75);
    }
    const cmd = agentRoles?.roles?.[role]?.restart_cmd;
    if (typeof cmd !== 'string' || !cmd.trim()) fail(`role ${role} has no restart_cmd in agent-roles.json`);
    commands.set(role, cmd);
  }
  let restarted = 0;
  for (const role of live) {
    const cmd = commands.get(role);
    say(`tier-switch: restarting ${role}: ${cmd}`);
    const result = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', stdio: 'inherit' });
    if ((result.status ?? 1) !== 0) fail(`restart_cmd for ${role} exited ${result.status}`);
    restarted += 1;
  }
  return restarted;
}

function main(argv = process.argv.slice(1)) {
  const opts = parseArgs(argv.slice(1));
  const profilePath = path.resolve(opts.profile ?? process.env.TIER_PROFILE ?? fail('missing --profile and TIER_PROFILE'));
  const profileDoc = readJson(profilePath);
  const { config, preset, targets, isAll } = validatePlan(profileDoc, opts.preset, opts.target);
  const roleWakePath = path.resolve(config.role_wake_file);
  const agentRolesPath = path.resolve(config.agent_roles_file);
  const roleWakeDoc = readJson(roleWakePath);
  const agentRolesDoc = readJson(agentRolesPath);

  const desired = computeDesired(profileDoc, roleWakeDoc, agentRolesDoc, preset, targets, isAll);
  const unchanged =
    JSON.stringify(desired.profile) === JSON.stringify(profileDoc) &&
    JSON.stringify(desired.roleWake) === JSON.stringify(roleWakeDoc) &&
    JSON.stringify(desired.agentRoles) === JSON.stringify(agentRolesDoc);
  const shouldRestart = opts.restart || (!opts.configOnly && process.env.TIER_SWITCH_RESTART === '1');
  if (unchanged && !shouldRestart) {
    say(`tier-switch: no-op: ${opts.target} already on preset ${opts.preset}`);
    return 0;
  }

  withActivationLock(path.resolve(config.activation_lock), argv);
  let backups = null;
  if (unchanged) {
    // Already on target but asked to restart: config writes, backups, and gates
    // are all no-ops, so skip straight to the restart under the same lock.
    say(`tier-switch: already on preset ${opts.preset}, restarting ${opts.target}`);
  } else {
    const keep = Number.isInteger(config.backup_keep) && config.backup_keep > 0 ? config.backup_keep : 3;
    backups = backupFiles([profilePath, roleWakePath, agentRolesPath], keep);
    try {
      atomicWrite(profilePath, `${JSON.stringify(desired.profile, null, 2)}\n`);
      atomicWrite(roleWakePath, `${JSON.stringify(desired.roleWake, null, 2)}\n`);
      atomicWrite(agentRolesPath, `${JSON.stringify(desired.agentRoles, null, 2)}\n`);
    } catch (error) {
      restoreFiles(backups);
      fail(`write failed, rolled back: ${String(error?.message ?? error).split('\n')[0]}`, 1);
    }
    const errors = runGates(config, profilePath, targets);
    if (errors.length) {
      restoreFiles(backups);
      for (const error of errors) process.stderr.write(`tier-switch: ${error}\n`);
      process.stderr.write('tier-switch: gates failed, rolled back to backups\n');
      process.exit(1);
    }
    say(`tier-switch: ${opts.target} -> ${opts.preset} (${targets.join(',')})`);
  }

  // DESIGN-v3 §1.3 D-2: switching to a non-muse preset removes the
  // tier3-fallback marker the fallback runtime may have left for the role.
  // The directory comes only from switch_config.fallback_dir (never
  // hardcoded); when it is unset this step is a no-op.
  if (config.fallback_dir && preset.tool !== 'muse') {
    const dir = path.resolve(config.fallback_dir);
    let cleared = 0;
    try {
      for (const role of targets) {
        const marker = path.join(dir, `${role}.muse`);
        if (fs.existsSync(marker)) {
          fs.rmSync(marker);
          cleared += 1;
        }
      }
    } catch (error) {
      if (backups) restoreFiles(backups);
      fail(`fallback marker cleanup failed, rolled back: ${String(error?.message ?? error).split('\n')[0]}`, 1);
    }
    if (cleared) say(`tier-switch: cleared ${cleared} tier3-fallback marker(s) in ${dir}`);
  }

  if (shouldRestart) {
    const restarted = restartRoles(config, desired.agentRoles, desired.roleWake, targets);
    const recheck = runGate(process.execPath, [config.role_wake_script, 'validate', '--config', roleWakePath], process.env, 'post-restart role-wake validate');
    if (recheck) fail(recheck, 1);
    say(`tier-switch: restarted ${restarted}/${targets.length} role(s), 0-turn delivery check passed`);
  }
  return 0;
}

const direct = (() => { try { return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname); } catch { return false; } })();
if (direct) {
  try { process.exitCode = main(); } catch (error) {
    if (process.exitCode) { /* already set */ } else { process.stderr.write(`tier-switch: ${String(error?.message ?? error).split('\n')[0]}\n`); process.exitCode = 2; }
  }
}

export { parseArgs, validatePlan, computeDesired, crossCheck, runGates };
