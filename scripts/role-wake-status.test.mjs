import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadRegistry, inspect, compareViews, deliver, main } from './role-wake.mjs';

const NOW = Date.parse('2026-01-10T00:00:00Z');
const botA = '100000000000000001', botB = '100000000000000002', botC = '100000000000000003';

function setup(t, rolesPatch = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'role-wake-status-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'live');
  const waitScript = path.join(dir, 'kit', 'wait.sh');
  fs.mkdirSync(path.join(root, 'wake', 'role-b'), { recursive: true });
  fs.mkdirSync(path.join(root, 'wake', 'role-c'), { recursive: true });
  fs.mkdirSync(path.dirname(waitScript), { recursive: true });
  fs.writeFileSync(waitScript, '#!/bin/sh\n');
  const doc = {
    schema_version: 1, root, wake_root: 'wake', state_dir: path.join(dir, 'state'),
    pane: { kind: 'herdr', bin: '/opt/herdr' },
    roles: {
      // Live role: pane unreadable + shell-only foreground must be reported.
      'role-a': { names: ['Role A'], bot_id: botA, user: 'svc', find: { type: 'pane', pane_id: 'w1:p1', cwd: '/srv/a' }, tool: 'agy', tools: ['agy', 'muse'], wake_subdir: '', restart_cmd: 'cd /srv/a && start-a', wait: { script: waitScript, mode: 'nudge' } },
      // Paused role: pane gone, wait script missing, DM state missing — all skipped.
      'role-b': { names: ['Role B'], bot_id: botB, user: 'svc', find: { type: 'pane', pane_id: 'w1:p2', cwd: '/srv/b' }, tool: 'muse', tools: ['muse', 'agy'], wake_subdir: 'role-b', restart_cmd: 'cd /srv/b && start-b', status: 'paused', dm_channels: ['300000000000000001'], wait: { script: path.join(dir, 'kit', 'gone.sh'), mode: 'nudge' } },
      ...rolesPatch,
    },
    ...extra,
  };
  const file = path.join(dir, 'role-wake.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  const deps = {
    now: () => NOW,
    run: () => '',
    // Every pane is unreadable: the live role reports pane-unreadable, the paused one stays silent.
    paneProcesses: () => { throw new Error('no pane'); },
    processes: () => [],
    crontab: () => '',
  };
  return { dir, root, waitScript, doc, file, deps, load: () => loadRegistry(file) };
}

const codes = report => report.findings.map(finding => `${finding.code}:${finding.role ?? ''}`).sort();

test('status defaults to live, accepts paused, rejects anything else', t => {
  const f = setup(t);
  const byId = new Map(f.load().roles.map(role => [role.id, role]));
  assert.equal(byId.get('role-a').status, 'live');
  assert.equal(byId.get('role-b').status, 'paused');
  assert.throws(() => setup(t, { 'role-c': { names: ['C'], bot_id: botC, find: { type: 'pane', pane_id: 'w1:p3' }, tool: 'agy', wake_subdir: 'role-c', status: 'sleeping' } }).load(), /status must be "live" or "paused"/);
});

test('pause -> resume round-trip preserves pane/tool/cwd/restart_cmd and validates both ways', t => {
  const f = setup(t);
  const before = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(before.roles['role-b'].status, 'paused');
  f.load(); // validates while paused

  // Resume: drop the status key back to the live default without touching the body.
  const resumed = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  delete resumed.roles['role-b'].status;
  fs.writeFileSync(f.file, JSON.stringify(resumed));
  const registry = loadRegistry(f.file);
  const roleB = registry.roles.find(role => role.id === 'role-b');
  assert.equal(roleB.status, 'live');
  assert.equal(roleB.paneId, 'w1:p2');
  assert.equal(roleB.cwd, '/srv/b');
  assert.deepEqual(roleB.tools, ['muse', 'agy']);
  // Raw-body preservation: pausing never deleted anything, so the live body is byte-identical to the paused body minus the key.
  const after = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(after.roles['role-b'].find.pane_id, before.roles['role-b'].find.pane_id);
  assert.equal(after.roles['role-b'].restart_cmd, before.roles['role-b'].restart_cmd);
  assert.deepEqual(after.roles['role-b'].tools, before.roles['role-b'].tools);

  // Pause again via explicit key: validate passes, status reads back.
  const repaused = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  repaused.roles['role-b'].status = 'paused';
  fs.writeFileSync(f.file, JSON.stringify(repaused));
  assert.equal(loadRegistry(f.file).roles.find(role => role.id === 'role-b').status, 'paused');
});

test('inspect skips session/wait/DM errors for paused roles but keeps them for live roles', t => {
  const f = setup(t);
  const found = codes(inspect(f.load(), f.deps));
  // Live role-a: pane unreadable is an error (wait script exists, nudge, but pids unknown -> wait-unknown is skipped? no: paneProcesses throws -> pane-unreadable error).
  assert.ok(found.includes('pane-unreadable:role-a'), `expected pane-unreadable:role-a in ${found}`);
  // Paused role-b: pane, wait-script-missing, and DM staleness are all silent.
  assert.ok(!found.some(code => code.endsWith(':role-b')), `expected no role-b findings, got ${found}`);
});

test('inspect reports wait-down and dm-backup-stale only while live', t => {
  const live = setup(t, {}, {});
  // Flip role-b live with the same broken wait/DM setup: findings must appear.
  const raw = JSON.parse(fs.readFileSync(live.file, 'utf8'));
  delete raw.roles['role-b'].status;
  fs.writeFileSync(live.file, JSON.stringify(raw));
  const found = codes(inspect(loadRegistry(live.file), live.deps));
  assert.ok(found.includes('wait-script-missing:role-b'), `expected wait-script-missing:role-b in ${found}`);
  assert.ok(found.includes('dm-backup-stale:role-b'), `expected dm-backup-stale:role-b in ${found}`);
});

test('compareViews skips a paused role missing from a view but flags a live one', t => {
  const f = setup(t);
  // role-c is live and also missing from the view, so only role-c must drift.
  f.doc.roles['role-c'] = { names: ['C'], bot_id: botC, find: { type: 'pane', pane_id: 'w1:p3' }, tool: 'agy', wake_subdir: 'role-c', wait: { script: f.waitScript, mode: 'observe' } };
  const viewPath = path.join(f.dir, 'wake-routes.json');
  fs.writeFileSync(viewPath, JSON.stringify({ roles: { 'role-a': {} } }));
  f.doc.role_views = [{ kind: 'wake-routes', path: viewPath }];
  fs.writeFileSync(f.file, JSON.stringify(f.doc));
  const found = compareViews(f.load()).map(finding => `${finding.code}:${finding.role}`).sort();
  assert.ok(!found.includes('role-view-drift:role-b'), `paused role-b must not drift, got ${found}`);
  assert.ok(found.includes('role-view-drift:role-c'), `live role-c must drift, got ${found}`);
});

test('deliver skips paused roles: no pane hit, no failure, heartbeat stays clean', t => {
  const f = setup(t, {}, { delivery: { command: ['/opt/deliver', '{role}', '{file}'] } });
  const calls = [];
  const deps = { ...f.deps, run: (command, args) => { calls.push([command, ...args]); return ''; } };
  const registry = loadRegistry(f.file);
  // A stale backlog already sitting in the paused role's box (baselined, never delivered).
  fs.writeFileSync(path.join(f.root, 'wake', 'role-b', '20260109000000-stale-route-role-b.md'), 'stale backlog\n');
  deliver(registry, deps);
  // A fresh wake arrives for the live role while the paused backlog is still queued.
  fs.writeFileSync(path.join(f.root, 'wake', 'role-b', '20260109000001-more-route-role-b.md'), 'more backlog\n');
  fs.writeFileSync(path.join(f.root, 'wake', '20260110000000-fresh-route-role-a.md'), 'fresh wake\n');
  calls.length = 0;
  const result = deliver(registry, deps);
  assert.deepEqual(result.roles['role-b'], { skipped: 'paused', delivered: 0, failed: 0, pending: 0 });
  assert.ok(!calls.some(call => call.includes('role-b')), `paused role-b must never hit delivery, got ${JSON.stringify(calls)}`);
  assert.equal(result.roles['role-a'].delivered, 1);
  assert.ok(calls.some(call => call.includes('role-a')), 'live role-a must still deliver');
  // A skipped-paused entry carries no failure, so heartbeat.ok_at advances.
  const heartbeat = JSON.parse(fs.readFileSync(path.join(f.dir, 'state', 'deliver-heartbeat.json'), 'utf8'));
  assert.equal(heartbeat.ok_at, heartbeat.at);
  assert.equal(heartbeat.roles['role-b'].skipped, 'paused');
  // The paused backlog stays queued for the resume instead of failing out.
  assert.ok(fs.existsSync(path.join(f.root, 'wake', 'role-b', '20260109000000-stale-route-role-b.md')));
});

test('status command lists every role without touching checks', t => {
  const f = setup(t);
  let text = '';
  const code = main(['status', '--config', f.file], process.env, f.deps, chunk => { text += chunk; });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(text), [
    { role: 'role-a', status: 'live', tool: 'agy', tools: ['agy', 'muse'] },
    { role: 'role-b', status: 'paused', tool: 'muse', tools: ['muse', 'agy'] },
  ]);
  let single = '';
  assert.equal(main(['status', '--role', 'role-b', '--config', f.file], process.env, f.deps, chunk => { single += chunk; }), 0);
  assert.deepEqual(JSON.parse(single), [{ role: 'role-b', status: 'paused', tool: 'muse', tools: ['muse', 'agy'] }]);
  // Unknown roles fail the same way every other role-wake command fails (throw -> exit 2).
  assert.throws(() => main(['status', '--role', 'ghost', '--config', f.file], process.env, f.deps, () => {}), /unknown role ghost/);
});
