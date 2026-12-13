import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SWITCH = path.join(HERE, 'tier-switch.mjs');
const ROLE_WAKE = path.join(HERE, 'role-wake.mjs');
const NOW = '2026-01-10T00:00:00Z';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'tier-switch-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'live');
  for (const sub of ['', 'alpha', 'jun', 'dsk']) fs.mkdirSync(path.join(root, 'wake', sub), { recursive: true });
  // Stub tier2.sh: records the isolation env, then answers the t3 line.
  const tier2 = path.join(dir, 'tier2-stub.sh');
  fs.writeFileSync(tier2, `#!/usr/bin/env bash
set -u
echo "ROLE_START_DRY=\${ROLE_START_DRY:-} TIER_PROFILE=$TIER_PROFILE TIER3_STATE_DIR=$TIER3_STATE_DIR TIER3_FALLBACK_DIR=$TIER3_FALLBACK_DIR TIER3_AGY_ACCOUNT_DIR=$TIER3_AGY_ACCOUNT_DIR TIER3_WAKE_DIR=$TIER3_WAKE_DIR ARGS=$*" >> "$TIER_SWITCH_MARKER"
[ "\${ROLE_START_DRY:-}" = 1 ] || exit 9
case "$TIER3_STATE_DIR $TIER3_FALLBACK_DIR $TIER3_AGY_ACCOUNT_DIR $TIER3_WAKE_DIR" in *minho-kit*|*role-limit-check*|*tier3-*) exit 8;; esac
[ "$1" = t3 ] || exit 7
echo "agy gemini-xhigh high $2"
`);
  fs.chmodSync(tier2, 0o755);
  // Stub prompt checker: fails only when the test arms it.
  const prompt = path.join(dir, 'prompt-check-stub.py');
  fs.writeFileSync(prompt, '#!/usr/bin/env python3\nimport os, sys\nsys.exit(1 if os.environ.get("TIER_SWITCH_PROMPT_FAIL") == "1" else 0)\n');
  fs.chmodSync(prompt, 0o755);
  // Stub idle probe: exit status follows the test env.
  const probe = path.join(dir, 'idle-probe-stub.sh');
  fs.writeFileSync(probe, '#!/usr/bin/env bash\nexit ${TIER_SWITCH_PROBE_STATUS:-0}\n');
  fs.chmodSync(probe, 0o755);
  const waitScript = path.join(dir, 'kit', 'wait.sh');
  fs.mkdirSync(path.dirname(waitScript), { recursive: true });
  fs.writeFileSync(waitScript, '#!/bin/sh\n');

  const roleBody = (tool, extra = {}) => ({
    names: ['Role'], user: 'svc',
    find: { type: 'pane', pane_id: 'w1:p9', cwd: '/srv/x' },
    tool, tools: [tool, tool === 'agy' ? 'muse' : 'agy'],
    wake_subdir: 'zz', restart_cmd: `touch ${dir}/restarted-zz`,
    wait: { script: waitScript, mode: 'nudge' },
    ...extra,
  });
  const profile = {
    schema: 'tier-profile/v1',
    priority: ['agy', 'muse'],
    worker_steps: {
      analysis: { tier: 2, candidate: 'agy-neon-medium', design_clean_review: { default_candidate: 'agy-neon-high', critical_candidate: 'agy-neon-xhigh' } },
      review: { tier: 2, candidate: 'agy-neon-medium', candidates: ['agy-neon-medium', 'muse'] },
      implementation: { tier: 2, candidate: 'muse' },
      role_overrides: { alpha: { analysis: { tier: 2, candidate: 'agy-neon-medium' } } },
    },
    tiers: {
      2: {
        candidates: [
          { id: 'agy-neon-medium', cli: 'agy', model: 'gemini-4-neon-medium', session_id_source: 'output', session_resume_argv: ['--resume', '{session_id}'], usage_argv: ['--output-format', 'json'] },
          { id: 'agy-opus-medium', cli: 'agy', model: 'claude-opus-5-5-medium', session_id_source: 'output', session_resume_argv: ['--resume', '{session_id}'], usage_argv: ['--output-format', 'json'] },
          { id: 'agy-neon-high', cli: 'agy', model: 'gemini-4-neon-high', session_id_source: 'output', session_resume_argv: ['--resume', '{session_id}'], usage_argv: ['--output-format', 'json'] },
          { id: 'agy-neon-xhigh', cli: 'agy', model: 'gemini-4-neon-xhigh', session_id_source: 'output', session_resume_argv: ['--resume', '{session_id}'], usage_argv: ['--output-format', 'json'] },
          { id: 'muse', cli: 'muse', model: 'muse-spark-1.3' },
        ],
        review_policy: { cross_model: 'agy-neon-medium', cross_models: ['agy-neon-medium'] },
      },
      3: {
        candidates: [
          { id: 'agy-neon-high-t3', cli: 'agy', model: 'gemini-4-neon-high', effort: 'high' },
          { id: 'agy-opus-high-t3', cli: 'agy', model: 'claude-opus-5-5-high', effort: 'high' },
          { id: 'muse-final', cli: 'muse', model: 'muse-spark-1.3', effort: 'xhigh', fresh_session: true },
        ],
        fallback: { chain: ['agy-neon-high-t3', 'muse-final'] },
        role_preferences: { minho: 'agy-neon-high-t3', alpha: 'agy-neon-high-t3', jun: 'agy-neon-high-t3' },
      },
    },
    switch_config: {
      managed_roles: ['minho', 'alpha', 'jun'],
      role_wake_file: path.join(dir, 'role-wake.json'),
      agent_roles_file: path.join(dir, 'agent-roles.json'),
      role_wake_script: ROLE_WAKE,
      tier2_script: tier2,
      prompt_check_script: prompt,
      activation_lock: path.join(dir, 'locks', 'activation.lock'),
      backup_keep: 3,
      idle_probe: [probe, '{role}'],
    },
    switch_presets: {
      agy: {
        tier3_candidate_id: 'agy-neon-high-t3', fallback_chain: ['agy-neon-high-t3', 'muse-final'],
        tool: 'agy', tools: ['agy', 'muse'], priority: ['agy', 'muse'],
        tier2: { analysis: 'agy-neon-medium', review: 'agy-neon-medium', review_fallback: ['muse'], implementation: 'muse', design_clean_review: { default_candidate: 'agy-neon-high', critical_candidate: 'agy-neon-xhigh' } },
      },
      muse: {
        tier3_candidate_id: 'muse-final', fallback_chain: ['muse-final'],
        tool: 'muse', tools: ['muse', 'agy'], priority: ['muse', 'agy'],
        tier2: { analysis: 'muse', review: 'muse', review_fallback: ['muse'], implementation: 'muse', design_clean_review: { default_candidate: 'muse', critical_candidate: 'muse' } },
      },
      opus: {
        tier3_candidate_id: 'agy-opus-high-t3', fallback_chain: ['agy-opus-high-t3', 'muse-final'],
        tool: 'agy', tools: ['agy', 'muse'], priority: ['agy', 'muse'],
        tier2: { analysis: 'agy-opus-medium', review: 'agy-opus-medium', review_fallback: ['muse'], implementation: 'muse', design_clean_review: { default_candidate: 'agy-neon-high', critical_candidate: 'agy-neon-xhigh' } },
      },
    },
  };
  const roleWake = {
    schema_version: 1, root, wake_root: 'wake', state_dir: path.join(dir, 'state'),
    pane: { kind: 'herdr', bin: '/opt/herdr' },
    roles: {
      minho: roleBody('agy', { names: ['Minho'], bot_id: '100000000000000011', find: { type: 'pane', pane_id: 'w1:p1', cwd: '/srv/minho' }, wake_subdir: '', restart_cmd: `touch ${dir}/restarted-minho`, default_resume: 'sess-minho', status: 'live' }),
      alpha: roleBody('agy', { names: ['Alpha'], bot_id: '100000000000000012', find: { type: 'pane', pane_id: 'w1:p2', cwd: '/srv/alpha' }, wake_subdir: 'alpha', restart_cmd: `touch ${dir}/restarted-alpha`, default_resume: 'sess-alpha', status: 'live' }),
      jun: roleBody('agy', { names: ['Jun'], bot_id: '100000000000000013', find: { type: 'pane', pane_id: 'w1:p3', cwd: '/srv/jun' }, wake_subdir: 'jun', restart_cmd: `touch ${dir}/restarted-jun`, default_resume: 'sess-jun', status: 'paused' }),
      dsk: roleBody('opencode', { names: ['Dsk'], bot_id: '100000000000000014', find: { type: 'pane', pane_id: 'w1:p4', cwd: '/srv/dsk' }, wake_subdir: 'dsk', restart_cmd: `touch ${dir}/restarted-dsk`, tools: ['opencode'] }),
    },
  };
  const agentRoles = {
    roles: {
      minho: { tool: 'agy', tool_chain: ['agy', 'muse'], default_resume: 'sess-minho', restart_cmd: `touch ${dir}/restarted-minho`, status: 'live' },
      alpha: { tool: 'agy', tool_chain: ['agy', 'muse'], default_resume: 'sess-alpha', restart_cmd: `touch ${dir}/restarted-alpha`, status: 'live' },
      jun: { tool: 'agy', tool_chain: ['agy', 'muse'], default_resume: 'sess-jun', restart_cmd: `touch ${dir}/restarted-jun`, status: 'paused' },
      dsk: { tool: 'opencode', tool_chain: ['opencode'], restart_cmd: `touch ${dir}/restarted-dsk` },
    },
  };
  const profilePath = path.join(dir, 'tier-profile.json');
  fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2));
  fs.writeFileSync(path.join(dir, 'role-wake.json'), JSON.stringify(roleWake, null, 2));
  fs.writeFileSync(path.join(dir, 'agent-roles.json'), JSON.stringify(agentRoles, null, 2));
  const marker = path.join(dir, 'tier2-marker.log');
  fs.writeFileSync(marker, '');
  return { dir, profilePath, marker };
}

function run(t, f, args, env = {}) {
  try {
    const out = execFileSync(process.execPath, [SWITCH, '--profile', f.profilePath, ...args], {
      encoding: 'utf8',
      env: { ...process.env, TIER_SWITCH_MARKER: f.marker, ...env },
    });
    return { status: 0, out };
  } catch (error) {
    return { status: error.status ?? 1, out: String(error.stdout ?? '') + String(error.stderr ?? '') };
  }
}

const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const snap = f => [load(f.profilePath), load(path.join(f.dir, 'role-wake.json')), load(path.join(f.dir, 'agent-roles.json'))].map(doc => JSON.stringify(doc));
const rw = f => load(path.join(f.dir, 'role-wake.json'));
const ar = f => load(path.join(f.dir, 'agent-roles.json'));

test('single-role switch syncs 3 files, clears stale resume, leaves others alone', t => {
  const f = fixture(t);
  const r = run(t, f, ['alpha', 'muse']);
  assert.equal(r.status, 0, r.out);
  assert.equal(load(f.profilePath).tiers['3'].role_preferences.alpha, 'muse-final');
  assert.equal(load(f.profilePath).tiers['3'].role_preferences.minho, 'agy-neon-high-t3');
  assert.equal(rw(f).roles.alpha.tool, 'muse');
  assert.deepEqual(rw(f).roles.alpha.tools, ['muse', 'agy']);
  assert.equal(rw(f).roles.alpha.default_resume, '');
  assert.ok('default_resume' in rw(f).roles.alpha, 'never deleted, reset to empty string');
  assert.equal(ar(f).roles.alpha.tool, 'muse');
  assert.deepEqual(ar(f).roles.alpha.tool_chain, ['muse', 'agy']);
  assert.equal(ar(f).roles.alpha.default_resume, '');
  // Untouched roles keep tool, resume, and body.
  assert.equal(rw(f).roles.minho.tool, 'agy');
  assert.equal(rw(f).roles.minho.default_resume, 'sess-minho');
  assert.equal(ar(f).roles.minho.default_resume, 'sess-minho');
  // dsk is unmanaged: byte-identical everywhere.
  assert.equal(rw(f).roles.dsk.tool, 'opencode');
  assert.equal(ar(f).roles.dsk.tool, 'opencode');
  // Single-role switch does not touch tier2 globals.
  assert.equal(load(f.profilePath).worker_steps.analysis.candidate, 'agy-neon-medium');
  // tier2 stub ran once (alpha only) with full isolation.
  const lines = fs.readFileSync(f.marker, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /ROLE_START_DRY=1/);
  assert.match(lines[0], new RegExp(`TIER_PROFILE=${f.profilePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  for (const key of ['TIER3_STATE_DIR', 'TIER3_FALLBACK_DIR', 'TIER3_AGY_ACCOUNT_DIR', 'TIER3_WAKE_DIR']) {
    const value = (lines[0].match(new RegExp(`${key}=(\\S*)`)) ?? [])[1] ?? '';
    assert.ok(value.startsWith(os.tmpdir()), `${key}=${value} must stay inside the tmp isolation`);
  }
});

test('all switch syncs tier2 globals, preserves paused bodies, leaves dsk alone', t => {
  const f = fixture(t);
  const before = snap(f);
  const r = run(t, f, ['all', 'opus']);
  assert.equal(r.status, 0, r.out);
  const profile = load(f.profilePath);
  assert.deepEqual(profile.tiers['3'].role_preferences, { minho: 'agy-opus-high-t3', alpha: 'agy-opus-high-t3', jun: 'agy-opus-high-t3' });
  assert.deepEqual(profile.tiers['3'].fallback.chain, ['agy-opus-high-t3', 'muse-final']);
  assert.deepEqual(profile.priority, ['agy', 'muse']);
  assert.equal(profile.worker_steps.analysis.candidate, 'agy-opus-medium');
  assert.deepEqual(profile.worker_steps.analysis.design_clean_review, { default_candidate: 'agy-neon-high', critical_candidate: 'agy-neon-xhigh' });
  assert.equal(profile.worker_steps.review.candidate, 'agy-opus-medium');
  assert.deepEqual(profile.worker_steps.review.candidates, ['agy-opus-medium', 'muse']);
  assert.equal(profile.worker_steps.implementation.candidate, 'muse');
  assert.equal(profile.worker_steps.role_overrides.alpha.analysis.candidate, 'agy-opus-medium');
  assert.equal(profile.tiers['2'].review_policy.cross_model, 'agy-opus-medium');
  // Same tool (agy->agy): sessions survive.
  for (const role of ['minho', 'alpha', 'jun']) {
    assert.equal(rw(f).roles[role].tool, 'agy');
    assert.equal(rw(f).roles[role].default_resume, `sess-${role}`);
    assert.equal(ar(f).roles[role].default_resume, `sess-${role}`);
  }
  // Paused jun: prefs synced but duty and body preserved, never booted.
  assert.equal(rw(f).roles.jun.status, 'paused');
  assert.equal(ar(f).roles.jun.status, 'paused');
  assert.ok(rw(f).roles.jun.restart_cmd.includes('restarted-jun'));
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-jun')));
  assert.ok(!before.every((text, i) => text === snap(f)[i]), 'all switch must change something');
  // tier2 stub ran once per managed role, never for dsk.
  const lines = fs.readFileSync(f.marker, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 3, lines.join('\n'));
});

test('muse preset clears resume on tool change in both files', t => {
  const f = fixture(t);
  const r = run(t, f, ['all', 'muse']);
  assert.equal(r.status, 0, r.out);
  for (const role of ['minho', 'alpha', 'jun']) {
    assert.equal(rw(f).roles[role].default_resume, '');
    assert.equal(ar(f).roles[role].default_resume, '');
    assert.ok('default_resume' in rw(f).roles[role], 'never deleted, reset to empty string');
  }
});

test('unmanaged role and unknown preset/role fail closed with zero writes', t => {
  const f = fixture(t);
  const before = snap(f);
  for (const args of [['dsk', 'muse'], ['ghost', 'muse'], ['alpha', 'ghost']]) {
    const r = run(t, f, args);
    assert.equal(r.status, 2, `${args} -> ${r.out}`);
    assert.deepEqual(snap(f), before);
  }
  // A preset whose tool !== tools[0] fails before any write.
  const profile = load(f.profilePath);
  profile.switch_presets.broken = { ...profile.switch_presets.muse, tool: 'muse', tools: ['agy', 'muse'] };
  fs.writeFileSync(f.profilePath, JSON.stringify(profile, null, 2));
  const afterProfileEdit = snap(f);
  const r = run(t, f, ['alpha', 'broken']);
  assert.equal(r.status, 2, r.out);
  assert.deepEqual(snap(f), afterProfileEdit);
});

test('gate failure rolls back all 3 files byte-identically (exit 1)', t => {
  const f = fixture(t);
  const before = snap(f);
  const r = run(t, f, ['alpha', 'muse'], { TIER_SWITCH_PROMPT_FAIL: '1' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /rolled back/);
  assert.deepEqual(snap(f), before);
});

test('repeat switch is an idempotent no-op', t => {
  const f = fixture(t);
  assert.equal(run(t, f, ['alpha', 'muse']).status, 0);
  const afterFirst = snap(f);
  const r = run(t, f, ['alpha', 'muse']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no-op/);
  assert.deepEqual(snap(f), afterFirst);
  assert.equal(fs.readFileSync(f.marker, 'utf8').trim().split('\n').filter(Boolean).length, 1, 'no-op must not re-run gates');
});

test('--restart after --config-only reruns the restart instead of exiting no-op', t => {
  const f = fixture(t);
  const first = run(t, f, ['alpha', 'muse', '--config-only']);
  assert.equal(first.status, 0, first.out);
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-alpha')), 'config-only must not restart');
  const before = snap(f);
  const second = run(t, f, ['alpha', 'muse', '--restart'], { TIER_SWITCH_ASSUME_IDLE: '1' });
  assert.equal(second.status, 0, second.out);
  assert.match(second.out, /already on preset muse, restarting alpha/);
  assert.match(second.out, /restarted 1\/1/);
  assert.deepEqual(snap(f), before, 'restart-after-noop must not rewrite config');
  assert.ok(fs.existsSync(path.join(f.dir, 'restarted-alpha')), 'restart_cmd must run on the unchanged re-invocation');
  // And a plain re-invocation without --restart stays a no-op.
  const third = run(t, f, ['alpha', 'muse']);
  assert.equal(third.status, 0, third.out);
  assert.match(third.out, /no-op/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-minho')));
});

test('backup rotation keeps 3 generations', t => {
  const f = fixture(t);
  assert.equal(run(t, f, ['alpha', 'muse']).status, 0);
  assert.equal(run(t, f, ['alpha', 'agy']).status, 0);
  assert.equal(run(t, f, ['all', 'opus']).status, 0);
  assert.equal(run(t, f, ['all', 'muse']).status, 0);
  for (const name of ['tier-profile.json', 'role-wake.json', 'agent-roles.json']) {
    const olds = fs.readdirSync(f.dir).filter(n => n.startsWith(`${name}.bak-ts-`));
    assert.equal(olds.length, 3, `${name}: ${olds}`);
  }
});

test('lock contention exits 75 with zero writes', async t => {
  const f = fixture(t);
  const before = snap(f);
  const lock = load(f.profilePath).switch_config.activation_lock;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const holder = spawn('flock', [lock, 'sleep', '20'], { stdio: 'ignore' });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise(resolve => setTimeout(resolve, 300));
  const r = run(t, f, ['alpha', 'muse']);
  assert.equal(r.status, 75, r.out);
  assert.deepEqual(snap(f), before);
});



test('--restart skips paused roles, refuses busy ones, runs live ones', t => {
  const live = fixture(t);
  // Paused jun: config still syncs, restart skipped, exit 0.
  const r1 = run(t, live, ['jun', 'opus', '--restart'], { TIER_SWITCH_ASSUME_IDLE: '1' });
  assert.equal(r1.status, 0, r1.out);
  assert.match(r1.out, /skip restart of paused role jun/);
  assert.equal(load(live.profilePath).tiers['3'].role_preferences.jun, 'agy-opus-high-t3');
  assert.ok(!fs.existsSync(path.join(live.dir, 'restarted-jun')));
  // Busy alpha: exit 75, nothing restarted.
  const busy = fixture(t);
  const r2 = run(t, busy, ['alpha', 'muse', '--restart'], { TIER_SWITCH_PROBE_STATUS: '1' });
  assert.equal(r2.status, 75, r2.out);
  assert.ok(!fs.existsSync(path.join(busy.dir, 'restarted-alpha')));
  // Live idle alpha: restart_cmd runs, post-restart validate passes.
  const ok = fixture(t);
  const r3 = run(t, ok, ['alpha', 'muse', '--restart'], { TIER_SWITCH_ASSUME_IDLE: '1' });
  assert.equal(r3.status, 0, r3.out);
  assert.ok(fs.existsSync(path.join(ok.dir, 'restarted-alpha')), 'restart_cmd must run for live idle roles');
});

test('agy/opus switch clears tier3-fallback markers, muse switch keeps them', t => {
  const f = fixture(t);
  const profile = load(f.profilePath);
  const fb = path.join(f.dir, 'fb-markers');
  fs.mkdirSync(fb, { recursive: true });
  profile.switch_config.fallback_dir = fb;
  fs.writeFileSync(f.profilePath, JSON.stringify(profile, null, 2));
  fs.writeFileSync(path.join(fb, 'alpha.muse'), 'stale fallback');
  fs.writeFileSync(path.join(fb, 'minho.muse'), 'stale fallback');
  const r = run(t, f, ['alpha', 'opus']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /cleared 1 tier3-fallback marker/);
  assert.ok(!fs.existsSync(path.join(fb, 'alpha.muse')), 'opus switch clears the targeted role marker');
  assert.ok(fs.existsSync(path.join(fb, 'minho.muse')), 'untargeted roles keep their markers');
  // Switching back to muse preserves markers.
  fs.writeFileSync(path.join(fb, 'alpha.muse'), 'stale fallback');
  const r2 = run(t, f, ['alpha', 'muse']);
  assert.equal(r2.status, 0, r2.out);
  assert.ok(fs.existsSync(path.join(fb, 'alpha.muse')), 'muse switch keeps the marker');
  // Unset fallback_dir: old configs switch without touching anything.
  const bare = load(f.profilePath);
  delete bare.switch_config.fallback_dir;
  fs.writeFileSync(f.profilePath, JSON.stringify(bare, null, 2));
  const r3 = run(t, f, ['alpha', 'opus']);
  assert.equal(r3.status, 0, r3.out);
  assert.ok(fs.existsSync(path.join(fb, 'alpha.muse')), 'unset fallback_dir leaves markers alone');
});

test('validatePlan rejects roles-bearing candidates and non-agy candidates without fresh_session', t => {
  const f = fixture(t);
  const profile = load(f.profilePath);
  profile.tiers['3'].candidates.find(c => c.id === 'agy-neon-high-t3').roles = ['minho'];
  fs.writeFileSync(f.profilePath, JSON.stringify(profile, null, 2));
  const before = snap(f);
  const r = run(t, f, ['alpha', 'agy']);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /must omit roles/);
  assert.deepEqual(snap(f), before, 'wildcard violation fails before any write');

  const g = fixture(t);
  const profileG = load(g.profilePath);
  delete profileG.tiers['3'].candidates.find(c => c.id === 'muse-final').fresh_session;
  fs.writeFileSync(g.profilePath, JSON.stringify(profileG, null, 2));
  const beforeG = snap(g);
  const r2 = run(t, g, ['alpha', 'muse']);
  assert.equal(r2.status, 2, r2.out);
  assert.match(r2.out, /fresh_session/);
  assert.deepEqual(snap(g), beforeG, 'missing fresh_session fails before any write');
});

test('crossCheck verifies tool_chain even for roles without a preference', t => {
  // Consistent files pass with a preference missing.
  const f = fixture(t);
  const profile = load(f.profilePath);
  delete profile.tiers['3'].role_preferences.minho;
  fs.writeFileSync(f.profilePath, JSON.stringify(profile, null, 2));
  assert.equal(run(t, f, ['alpha', 'muse']).status, 0);

  // A drifted tool_chain with no preference fails the gate and rolls back.
  const g = fixture(t);
  const profileG = load(g.profilePath);
  delete profileG.tiers['3'].role_preferences.minho;
  fs.writeFileSync(g.profilePath, JSON.stringify(profileG, null, 2));
  const agentRolesPath = path.join(g.dir, 'agent-roles.json');
  const agentRoles = load(agentRolesPath);
  agentRoles.roles.minho.tool_chain = ['muse', 'agy'];
  fs.writeFileSync(agentRolesPath, JSON.stringify(agentRoles, null, 2));
  const beforeG = snap(g);
  const r2 = run(t, g, ['alpha', 'muse']);
  assert.equal(r2.status, 1, r2.out);
  assert.match(r2.out, /tool_chain/);
  assert.deepEqual(snap(g), beforeG, 'gate failure rolls back byte-identically');
});

test('--restart all probes every live target before restarting any (busy aborts with zero restarts)', t => {
  const f = fixture(t);
  const probe = load(f.profilePath).switch_config.idle_probe[0];
  fs.writeFileSync(probe, '#!/usr/bin/env bash\nif [ "$1" = alpha ]; then exit 1; fi\nexit 0\n');
  const r = run(t, f, ['all', 'muse', '--restart']);
  assert.equal(r.status, 75, r.out);
  assert.match(r.out, /role alpha is busy/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-minho')), 'idle minho must NOT restart before busy alpha aborts');
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-alpha')));
});

test('--restart all verifies every restart_cmd before restarting any', t => {
  const f = fixture(t);
  const agentRolesPath = path.join(f.dir, 'agent-roles.json');
  const agentRoles = load(agentRolesPath);
  delete agentRoles.roles.alpha.restart_cmd;
  fs.writeFileSync(agentRolesPath, JSON.stringify(agentRoles, null, 2));
  const r = run(t, f, ['all', 'muse', '--restart']);
  assert.equal(r.status, 2, r.out);
  assert.match(r.out, /no restart_cmd/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-minho')), 'no role restarts when one lacks restart_cmd');
  assert.ok(!fs.existsSync(path.join(f.dir, 'restarted-alpha')));
});
