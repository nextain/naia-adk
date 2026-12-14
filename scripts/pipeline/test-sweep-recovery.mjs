import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ackFail } from './pipeline-ack-fail.mjs';
import { evaluateBrowserEvidence } from './browser-ut-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sh = (script, args = [], env = {}) => execFileSync('bash', [path.join(HERE, script), ...args], {
  encoding: 'utf8',
  env: { ...process.env, NAIA_NO_SYSTEMD: '1', ...env },
});
const shFails = (script, args = [], env = {}) => {
  try {
    sh(script, args, env);
    return { failed: false, output: '' };
  } catch (e) {
    return { failed: true, output: `${e.stdout ?? ''}${e.stderr ?? ''}`, status: e.status };
  }
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-sh-'));

// ---------------------------------------------------------------------------
// Manifest: exactly the 15 upstream files, shell entrypoints executable
// ---------------------------------------------------------------------------

test('scripts/pipeline/ holds exactly the 15-file upstream engine', () => {
  const expected = [
    'pipeline-core.mjs', 'fetch-origin-context.mjs', 'new-task.sh', 'fix-round.sh',
    'chain-next.sh', 'review-spawn.sh', 'new-task-v2-sweep.sh', 'sweep.sh', 'tier2.sh',
    'r429.sh', 'pipeline-ack-fail.mjs', 'deploy-stage.sh', 'browser-ut-gate.mjs',
    'install-release.sh', 'README.md',
  ].sort();
  const actual = fs.readdirSync(HERE).filter((f) => !/^test-.*\.mjs$/.test(f) && !f.endsWith('.test.mjs')).sort();
  assert.deepEqual(actual, expected);
  const index = execFileSync('git', ['ls-files', '-s', 'scripts/pipeline'], { encoding: 'utf8', cwd: path.join(HERE, '..', '..') });
  for (const s of ['new-task.sh', 'fix-round.sh', 'chain-next.sh', 'review-spawn.sh', 'new-task-v2-sweep.sh', 'sweep.sh', 'tier2.sh', 'r429.sh', 'deploy-stage.sh', 'install-release.sh']) {
    const line = index.split('\n').find((l) => l.endsWith(`\tscripts/pipeline/${s}`));
    assert.ok(line?.startsWith('100755'), `${s} must be committed executable`);
  }
});

// ---------------------------------------------------------------------------
// r429.sh pre-check
// ---------------------------------------------------------------------------

test('r429.sh detects rate limits before any .done read', () => {
  const dir = tmp();
  assert.notEqual(shFails('r429.sh', ['is', dir]).failed, false); // missing dir -> nonzero, no match
  fs.writeFileSync(path.join(dir, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(dir, 'out.log'), 'all good\n');
  assert.throws(() => sh('r429.sh', ['is', dir])); // exit 1: not rate limited
  fs.writeFileSync(path.join(dir, 'out.log'), 'HTTP 429 Too Many Requests\n');
  assert.equal(sh('r429.sh', ['is', dir]).trim(), `rate_limited: ${dir}`);
  fs.writeFileSync(path.join(dir, 'out.log'), 'rate_limit_exceeded, retry later\n');
  sh('r429.sh', ['is', dir]);
});

// ---------------------------------------------------------------------------
// new-task.sh submit / reject
// ---------------------------------------------------------------------------

test('new-task.sh submits deterministically and rejects bad briefs', () => {
  const dir = tmp();
  const brief = path.join(dir, 'b.md');
  fs.writeFileSync(brief, 'format: v2\nstage: design\norigin: ax:1\nrole: editor\ncard_id: card-9\nimportance: normal\ntitle: t\n');
  const out1 = sh('new-task.sh', ['--brief', brief, '--work-root', dir]);
  const id1 = /work_id=(\S+)/.exec(out1)[1];
  assert.match(id1, /^w-editor-work-[0-9a-f]{16}$/);
  const out2 = sh('new-task.sh', ['--brief', brief, '--work-root', dir]);
  assert.ok(out2.includes(`work_id=${id1}`), 'same brief reuses the same work id');
  assert.equal(fs.readdirSync(path.join(dir, 'inbox-v2', 'wait-v2')).length, 1);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, id1, '.launch', 'meta.json'), 'utf8'));
  assert.equal(meta.schema, 2);

  const bad = path.join(dir, 'bad.md');
  fs.writeFileSync(bad, 'format: v2\norigin: ax:1\n');
  const r = shFails('new-task.sh', ['--brief', bad, '--work-root', dir]);
  assert.equal(r.failed, true);
  assert.match(r.output, /blocked/);
  assert.equal(fs.readdirSync(path.join(dir, 'inbox', 'rejected')).length, 2); // brief + .why
});

test('new-task JSON serialization preserves escaped titles and rejects traversal roles', () => {
  const dir = tmp();
  const brief = path.join(dir, 'escaped.md');
  const title = 'quote " and slash \\ ok';
  fs.writeFileSync(brief, 'format: v2\nstage: design\norigin: ax:1\nrole: editor\ncard_id: card-escape\nimportance: normal\ntitle: ' + title + '\n');
  const out = sh('new-task.sh', ['--brief', brief, '--work-root', dir, '--dry-run']);
  const workId = /work_id=(\S+)/.exec(out)[1];
  const meta = JSON.parse(fs.readFileSync(path.join(dir, workId, '.launch', 'meta.json'), 'utf8'));
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, 'inbox-v2', 'wait-v2', `${workId}.json`), 'utf8'));
  assert.equal(meta.title, title);
  assert.equal(envelope.w_attempt, 'w1');
  const malicious = path.join(dir, 'traversal.md');
  fs.writeFileSync(malicious, 'format: v2\nstage: design\norigin: x\nrole: ../../escape\ncard_id: x\nimportance: normal\n');
  assert.equal(shFails('new-task.sh', ['--brief', malicious, '--work-root', dir]).failed, true);
  assert.equal(fs.existsSync(path.join(path.dirname(dir), 'escape')), false);
});

// ---------------------------------------------------------------------------
// fix-round.sh deterministic -fxN recovery
// ---------------------------------------------------------------------------

test('fix-round.sh derives -fxN deterministically and reuses in-flight envelopes', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'wait-v2'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'started'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'failed'), { recursive: true });
  const parent = path.join(dir, 'w-editor-abc');
  fs.mkdirSync(parent, { recursive: true });
  const plan1 = sh('fix-round.sh', ['--parent-work', parent, '--role', 'editor', '--work-root', dir, '--plan']);
  assert.match(plan1, /child_fx=1/);
  assert.match(plan1, /branch=fresh-register/);
  const childId = /child_work_id=(\S+)/.exec(plan1)[1];
  assert.match(childId, /^w-editor-fx1-[0-9a-f]{16}$/);
  const fx1dir = path.join(dir, childId);
  fs.mkdirSync(fx1dir, { recursive: true });
  const plan2 = sh('fix-round.sh', ['--parent-work', fx1dir, '--role', 'editor', '--work-root', dir, '--plan']);
  assert.match(plan2, /child_fx=2/);
  // Real run registers once, then reuses without duplicates.
  sh('fix-round.sh', ['--parent-work', parent, '--role', 'editor', '--work-root', dir]);
  assert.ok(fs.existsSync(path.join(dir, 'inbox-v2', 'wait-v2', `${childId}.json`)));
  const reuse = sh('fix-round.sh', ['--parent-work', parent, '--role', 'editor', '--work-root', dir]);
  assert.match(reuse, /branch=inflight-reuse/);
  assert.equal(fs.readdirSync(path.join(dir, 'inbox-v2', 'wait-v2')).length, 1);
  // A failed child is preserved, never re-registered.
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'failed', `${childId}.json`), '{}');
  fs.rmSync(path.join(dir, 'inbox-v2', 'wait-v2', `${childId}.json`));
  const kept = sh('fix-round.sh', ['--parent-work', parent, '--role', 'editor', '--work-root', dir]);
  assert.match(kept, /branch=terminal-preserved/);
  assert.ok(!fs.existsSync(path.join(dir, 'inbox-v2', 'wait-v2', `${childId}.json`)));
});

// ---------------------------------------------------------------------------
// 5-state classification (new-task-v2-sweep.sh classify)
// ---------------------------------------------------------------------------

function stubEnv(dir, entries) {
  const stub = path.join(dir, 'ctl.stub');
  fs.writeFileSync(stub, `${Object.entries(entries).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  return stub;
}

test('classifier covers NOT_SUBMITTED, STARTING, RUNNING, DONE, FAILED', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-editor-work-aaaabbbbccccdddd');
  fs.mkdirSync(W, { recursive: true });
  const attempt = 'w-attempt-1';
  const unit = 'naia-w-1';
  let stub = stubEnv(dir, { [unit]: 'not-found:inactive:naia-pipeline' });
  const cls = (extra = []) => sh('new-task-v2-sweep.sh', ['classify', '--workdir', W, '--attempt', attempt, '--kind', 'w', '--unit', unit, ...extra], { SYSTEMCTL_STUB_FILE: stub }).trim();
  assert.equal(cls(), 'state=NOT_SUBMITTED');

  stub = stubEnv(dir, { [unit]: `loaded:active:naia-pipeline attempt_id=${attempt} kind=w` });
  assert.equal(cls(), 'state=STARTING');
  fs.writeFileSync(path.join(W, '.w-entered.json'), JSON.stringify({ attempt_id: attempt, unit, pid: 1 }));
  assert.equal(cls(), 'state=RUNNING');

  fs.writeFileSync(path.join(W, '.done'), `exit 0 attempt=${attempt}\n`);
  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  assert.equal(cls(), 'state=SUCCEEDED');

  fs.writeFileSync(path.join(W, 'out.log'), '429 Too Many Requests\n');
  assert.equal(cls(), 'state=FAILED reason=rate_limit_429');

  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  fs.writeFileSync(path.join(W, '.done'), `exit 2 attempt=${attempt}\n`);
  assert.equal(cls(), 'state=FAILED reason=abnormal_exit');

  fs.rmSync(path.join(W, '.done'));
  stub = stubEnv(dir, { [unit]: 'not-found:inactive:gone' });
  assert.equal(cls(), 'state=FAILED reason=unit_vanished_after_entry');
});

test('classifier handles the q unit lifecycle', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-editor-work-1111222233334444');
  fs.mkdirSync(W, { recursive: true });
  const attempt = 'q-attempt-7';
  const unit = 'naia-q-7';
  const stub = stubEnv(dir, { [unit]: `loaded:active:naia-pipeline attempt_id=${attempt} kind=q` });
  const cls = () => sh('new-task-v2-sweep.sh', ['classify', '--workdir', W, '--attempt', attempt, '--kind', 'q', '--unit', unit], { SYSTEMCTL_STUB_FILE: stub }).trim();
  assert.equal(cls(), 'state=STARTING');
  fs.writeFileSync(path.join(W, '.q-entered.json'), JSON.stringify({ attempt_id: attempt }));
  assert.equal(cls(), 'state=RUNNING');
  fs.writeFileSync(path.join(W, '.review-chain.done'), JSON.stringify({ attempt_id: attempt, verdict: 'PASS' }));
  assert.equal(cls(), 'state=SUCCEEDED');
});

test('classifier matches attempt_id as a whole token', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-exact');
  fs.mkdirSync(W);
  const unit = 'naia-exact';
  const stub = stubEnv(dir, { [unit]: 'loaded:active:naia-pipeline attempt_id=w10 role=editor kind=w' });
  const out = sh('new-task-v2-sweep.sh', ['classify', '--workdir', W, '--attempt', 'w1', '--kind', 'w', '--unit', unit], { SYSTEMCTL_STUB_FILE: stub });
  assert.equal(out.trim(), 'state=UNKNOWN reason=unmatched');
});

test('unit query invokes the user systemd manager', () => {
  const dir = tmp();
  const capture = path.join(dir, 'systemctl-args');
  const stub = path.join(dir, 'systemctl');
  const script = "#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" > \"" + capture + "\"\nprintf 'loaded\\nactive\\ndesc\\n'\n";
  fs.writeFileSync(stub, script);
  fs.chmodSync(stub, 0o755);
  const W = path.join(dir, 'work');
  fs.mkdirSync(W);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  execFileSync('bash', [path.join(HERE, 'new-task-v2-sweep.sh'), 'classify', '--workdir', W, '--attempt', 'w1', '--kind', 'w', '--unit', 'unit-x'], { encoding: 'utf8', env });
  assert.match(fs.readFileSync(capture, 'utf8'), /^--user show unit-x/);
});

// ---------------------------------------------------------------------------
// 3-step failure finalization: SIGKILL recovery posts exactly once
// ---------------------------------------------------------------------------

test('failure finalization is crash-safe and publishes exactly one wake', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-editor-work-9999888877776666');
  fs.mkdirSync(path.join(W), { recursive: true });
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'wait-v2'), { recursive: true });
  const workId = 'w-editor-work-9999888877776666';
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'wait-v2', `${workId}.json`), JSON.stringify({ work_id: workId }));
  const env = { NAIA_WAKE_DIR: path.join(dir, 'wake'), NAIA_WORK_LEDGER_DIR: path.join(dir, 'ledger') };
  const fin = (extra = {}) => sh('new-task-v2-sweep.sh', ['finalize', '--workdir', W, '--role', 'editor', '--work-id', workId, '--reason', 'unit_failed'], { ...env, ...extra });
  const wakeCount = () => (fs.existsSync(env.NAIA_WAKE_DIR) ? fs.readdirSync(env.NAIA_WAKE_DIR).filter((f) => !f.startsWith('.')).length : 0);

  assert.throws(() => fin({ NAIA_CRASH_AFTER_STEP: '1' }));
  let terminal = JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(terminal.status, 'failed');
  assert.equal(terminal.finalization_done, false);
  assert.equal(wakeCount(), 0);

  assert.throws(() => fin({ NAIA_CRASH_AFTER_STEP: '2' }));
  assert.ok(fs.existsSync(path.join(dir, 'inbox-v2', 'failed', `${workId}.json`)));

  assert.throws(() => fin({ NAIA_CRASH_AFTER_STEP: '3' }));
  const wakesAfterCrash = fs.readdirSync(env.NAIA_WAKE_DIR).filter((f) => !f.startsWith('.'));
  assert.equal(wakesAfterCrash.length, 1);
  assert.match(wakesAfterCrash[0], /^\d{17}-pf-[0-9a-f]{16}-route-editor\.md$/);
  assert.match(fs.readFileSync(path.join(env.NAIA_WAKE_DIR, wakesAfterCrash[0]), 'utf8'), /^\[PIPELINE_FAILED\] work_id=/);

  const done = fin();
  assert.match(done, new RegExp(`fail_wake_key=${terminal.fail_wake_key}`));
  terminal = JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(terminal.finalization_done, true);
  // Replay after completion publishes zero duplicates.
  fin();
  assert.equal(wakeCount(), 1);
});

// ---------------------------------------------------------------------------
// Sweep loop: submit, success terminal, bounded retry, exhaustion finalize
// ---------------------------------------------------------------------------

test('sweep loop drives submit, success, retry, and exhaustion', () => {
  const dir = tmp();
  const inbox = path.join(dir, 'inbox-v2', 'wait-v2');
  fs.mkdirSync(inbox, { recursive: true });
  const mkWork = (id) => {
    const W = path.join(dir, id);
    fs.mkdirSync(W, { recursive: true });
    return W;
  };
  const mkEnv = (id, W, extra = {}) => {
    fs.writeFileSync(path.join(inbox, `${id}.json`), JSON.stringify({ schema: 2, work_id: id, role: 'editor', stage: 'impl', work_dir: W, ...extra }));
  };
  const ids = ['w-editor-fresh-0000000000000001', 'w-editor-bothok-0000000000000002', 'w-editor-retry-0000000000000003', 'w-editor-doomed-0000000000000004'];
  const stubEntries = {};
  for (const id of ids) {
    stubEntries[`naia-pipeline-w-${id}`] = 'not-found:inactive:gone';
    stubEntries[`naia-pipeline-q-${id}`] = 'not-found:inactive:gone';
  }
  const stub = stubEnv(dir, stubEntries);
  const env = { SYSTEMCTL_STUB_FILE: stub, NAIA_WAKE_DIR: path.join(dir, 'wake'), NAIA_WORK_LEDGER_DIR: path.join(dir, 'ledger') };
  const sweep = () => sh('new-task-v2-sweep.sh', ['sweep', '--work-root', dir], env);

  // 1. Fresh envelope: NOT_SUBMITTED on both sides -> w submit recorded.
  const W1 = mkWork('w-editor-fresh-0000000000000001');
  mkEnv('w-editor-fresh-0000000000000001', W1);
  let out = sweep();
  assert.match(out, /w=state=NOT_SUBMITTED/);
  assert.ok(fs.existsSync(path.join(W1, '.submit-pending')));

  // 2. Both sides succeeded -> terminal done.
  const W2 = mkWork('w-editor-bothok-0000000000000002');
  fs.writeFileSync(path.join(W2, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(W2, '.review-chain.done'), JSON.stringify({ attempt_id: 'q1' }));
  mkEnv('w-editor-bothok-0000000000000002', W2);
  out = sweep();
  assert.match(out, /finalized=1/);
  const term2 = JSON.parse(fs.readFileSync(path.join(W2, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(term2.status, 'done');
  assert.equal(term2.finalization_done, true);

  // 3. One failure with budget left -> attempt bumped, w side reset.
  const W3 = mkWork('w-editor-retry-0000000000000003');
  fs.writeFileSync(path.join(W3, '.done'), 'exit 2 attempt=w1\n');
  mkEnv('w-editor-retry-0000000000000003', W3, { w_failures: 1 });
  out = sweep();
  assert.match(out, /w=state=FAILED reason=abnormal_exit/);
  const env3 = JSON.parse(fs.readFileSync(path.join(inbox, 'w-editor-retry-0000000000000003.json'), 'utf8'));
  assert.equal(env3.w_failures, 2);
  assert.equal(env3.w_attempt, 'w3');
  assert.ok(!fs.existsSync(path.join(W3, '.done')), 'retry resets the failed w side');

  // 4. Exhausted budget -> 3-step failure finalization, exactly one wake.
  const W4 = mkWork('w-editor-doomed-0000000000000004');
  fs.writeFileSync(path.join(W4, '.done'), 'exit 2 attempt=w4\n');
  mkEnv('w-editor-doomed-0000000000000004', W4, { w_failures: 3, w_attempt: 'w4' });
  out = sweep();
  assert.match(out, /fail_wake_key=pf-[0-9a-f]{16}/);
  const term4 = JSON.parse(fs.readFileSync(path.join(W4, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(term4.finalization_done, true);
  assert.equal(fs.readdirSync(env.NAIA_WAKE_DIR).filter((f) => !f.startsWith('.')).length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'inbox-v2', 'failed', 'w-editor-doomed-0000000000000004.json')));
});

test('sweep recovers incomplete failed terminals without resubmitting units', () => {
  const dir = tmp();
  const id = 'w-editor-recover-failed-0000000000000001';
  const W = path.join(dir, id);
  fs.mkdirSync(W, { recursive: true });
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'failed'), { recursive: true });
  fs.writeFileSync(path.join(W, '.pipeline-terminal.json'), JSON.stringify({ status: 'failed', finalization_done: false }));
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'failed', `${id}.json`), JSON.stringify({ work_id: id, role: 'editor', work_dir: W }));
  const out = sh('new-task-v2-sweep.sh', ['sweep', '--work-root', dir], { NAIA_WAKE_DIR: path.join(dir, 'wake') });
  assert.match(out, /fail_wake_key=/);
  assert.equal(fs.existsSync(path.join(W, '.submit-pending')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8')).finalization_done, true);
});

test('standalone finalization leaves finalization_done false without failed envelope', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-no-envelope');
  fs.mkdirSync(W, { recursive: true });
  sh('new-task-v2-sweep.sh', ['finalize', '--workdir', W, '--role', 'editor', '--work-id', 'w-no-envelope'], { NAIA_WAKE_DIR: path.join(dir, 'wake') });
  assert.equal(JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8')).finalization_done, false);
});

// ---------------------------------------------------------------------------
// pipeline-ack-fail.mjs: atomic 0660 ACK, idempotent replay
// ---------------------------------------------------------------------------

test('pipeline-ack-fail writes 0660 ACK once and replays as existing', () => {
  const dir = tmp();
  const key = `pf-${'a'.repeat(16)}`;
  const file = `20261214000000000-${key}-route-editor.md`;
  const first = ackFail({ ledgerDir: dir, role: 'editor', failWakeKey: key, failWakeFile: file, workId: 'w-1' });
  assert.equal(first.status, 'recorded');
  const ackPath = path.join(dir, 'wake-received', 'editor', `${key}.acked.json`);
  assert.equal((fs.statSync(ackPath).mode & 0o777), 0o660);
  const second = ackFail({ ledgerDir: dir, role: 'editor', failWakeKey: key, failWakeFile: file, workId: 'w-1' });
  assert.equal(second.status, 'existing');
  assert.throws(() => ackFail({ ledgerDir: dir, role: 'editor', failWakeKey: 'bogus', failWakeFile: file, workId: 'w-1' }), (e) => e?.code === 'ACK_INVALID_KEY');
  const cli = execFileSync('/usr/bin/node', [path.join(HERE, 'pipeline-ack-fail.mjs'), 'editor', key, '--file', file, '--work', 'w-1', '--ledger-dir', dir], { encoding: 'utf8', env: process.env });
  assert.match(cli, /status=existing/);
});

// ---------------------------------------------------------------------------
// sweep.sh v2: English verdicts, aliases, rv tracking, chain_broken
// ---------------------------------------------------------------------------

test('sweep.sh v2 reads verdicts and flags design r1-without-r2', () => {
  const dir = tmp();
  const mk = (name, stage, resultLine) => {
    const d = path.join(dir, name);
    fs.mkdirSync(path.join(d, '.launch'), { recursive: true });
    fs.writeFileSync(path.join(d, '.launch', 'meta.json'), JSON.stringify({ stage }));
    fs.writeFileSync(path.join(d, 'RESULT.md'), `${resultLine}\n`);
    return d;
  };
  mk('w-done-1', 'impl', 'result: done');
  const r1only = mk('w-design-1', 'design', 'result: partial(r1)');
  fs.mkdirSync(path.join(r1only, 'rv-w-design-1-g1-r1-a1'), { recursive: true });
  fs.writeFileSync(path.join(r1only, 'rv-w-design-1-g1-r1-a1', 'review.md'), 'verdict: PASS\n- [IMPL_NOTE] x\n');
  const full = mk('w-design-2', 'design', 'result: partial(r2)');
  for (const r of ['rv-w-design-2-g1-r1-a1', 'rv-w-design-2-g1-r2-a1']) fs.mkdirSync(path.join(dir, r), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rv-w-design-2-g1-r1-a1', 'review.md'), 'verdict: PASS\n');
  fs.writeFileSync(path.join(dir, 'rv-w-design-2-g1-r2-a1', 'review.md'), 'verdict: PASS\n');
  const term = mk('w-failed-9', 'impl', 'result: failed');
  fs.writeFileSync(path.join(term, '.pipeline-terminal.json'), JSON.stringify({ status: 'failed', finalization_done: false }));

  const out = sh('sweep.sh', ['--dry', dir]);
  assert.match(out, /alert=chain_broken dir=.*w-design-1/);
  assert.match(out, /alert=failed dir=.*w-failed-9/);
  assert.ok(!out.includes('w-design-2'), 'complete r1+r2 design must not alert');
  assert.ok(!out.includes('w-done-1'), 'done work must not alert');
});

test('sweep.sh v2 honors NAIA_PIPELINE_ALIASES_FILE result spellings', () => {
  const dir = tmp();
  const aliasPath = path.join(dir, 'aliases.json');
  const doneAlias = '\uC644\uB8CC';
  fs.writeFileSync(aliasPath, JSON.stringify({ result_done: [`\uACB0\uACFC: ${doneAlias}`] }));
  const d = path.join(dir, 'w-alias-1');
  fs.mkdirSync(path.join(d, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d, '.launch', 'meta.json'), JSON.stringify({ stage: 'impl' }));
  fs.writeFileSync(path.join(d, 'RESULT.md'), `\uACB0\uACFC: ${doneAlias}\n`, 'utf8');
  const out = sh('sweep.sh', ['--dry', dir], { NAIA_PIPELINE_ALIASES_FILE: aliasPath });
  assert.match(out, /alerts=0/);
});

test('sweep.sh does not classify verdict: FAIL as PASS from aliases', () => {
  const dir = tmp();
  const aliases = path.join(dir, 'aliases.json');
  fs.writeFileSync(aliases, JSON.stringify({ verdict_pass: ['verdict: PASS'], verdict_fail: ['verdict: FAIL'], blocker: ['BLOCKER'], impl_note: ['IMPL_NOTE'], headers: { verdict: ['verdict'] } }));
  const d = path.join(dir, 'w-design-alias');
  fs.mkdirSync(path.join(d, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  const review = path.join(dir, 'rv-w-design-alias-g1-r1-a1');
  fs.mkdirSync(review);
  fs.writeFileSync(path.join(review, 'review.md'), 'verdict: FAIL\n');
  const out = sh('sweep.sh', ['--dry', dir], { NAIA_PIPELINE_ALIASES_FILE: aliases });
  assert.match(out, /alerts=0/);
  assert.ok(!out.includes('chain_broken'), 'verdict_fail alias must not count as a PASS');
});

test('sweep.sh reports PASS aliases containing ERE metacharacters literally', () => {
  const dir = tmp();
  const aliases = path.join(dir, 'aliases.json');
  fs.writeFileSync(aliases, JSON.stringify({ verdict_pass: ['verdict: P.ASS'] }));
  const d = path.join(dir, 'w-design-meta');
  fs.mkdirSync(path.join(d, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  const review = path.join(dir, 'rv-w-design-meta-g1-r1-a1');
  fs.mkdirSync(review);
  fs.writeFileSync(path.join(review, 'review.md'), 'verdict: P.ASS\n');
  const out = sh('sweep.sh', ['--dry', dir], { NAIA_PIPELINE_ALIASES_FILE: aliases });
  assert.match(out, /chain_broken/);

  fs.writeFileSync(path.join(review, 'review.md'), 'verdict: PXASS\n');
  const wildcardOut = sh('sweep.sh', ['--dry', dir], { NAIA_PIPELINE_ALIASES_FILE: aliases });
  assert.doesNotMatch(wildcardOut, /chain_broken/);
});

test('sweep.sh requires r2 PASS for the generation with r1 PASS', () => {
  const dir = tmp();
  const d = path.join(dir, 'w-design-generations');
  fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(d, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  const g1r1 = path.join(dir, 'rv-w-design-generations-g1-r1-a1');
  const g1r2 = path.join(dir, 'rv-w-design-generations-g1-r2-a1');
  const g2r1 = path.join(dir, 'rv-w-design-generations-g2-r1-a1');
  fs.mkdirSync(g1r1, { recursive: true });
  fs.mkdirSync(g1r2, { recursive: true });
  fs.mkdirSync(g2r1, { recursive: true });
  for (const p of [g1r1, g1r2, g2r1]) fs.writeFileSync(path.join(p, 'review.md'), 'verdict: PASS\n');
  const out = sh('sweep.sh', ['--dry', dir]);
  assert.match(out, /chain_broken/);
  const spaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe sweep space '));
  const spaceWork = path.join(spaceRoot, 'w-design-spaces');
  fs.mkdirSync(path.join(spaceWork, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(spaceWork, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  const spaceR1 = path.join(spaceRoot, 'rv-w-design-spaces-g1-r1-a1');
  fs.mkdirSync(spaceR1);
  fs.writeFileSync(path.join(spaceR1, 'review.md'), 'verdict: PASS\n');
  assert.match(sh('sweep.sh', ['--dry', spaceRoot]), /chain_broken/);
});

test('sweep.sh only accepts r2 PASS from the same generation as r1 PASS', () => {
  const dir = tmp();
  const d = path.join(dir, 'w-design-generation');
  fs.mkdirSync(path.join(d, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  const r1 = path.join(dir, 'rv-w-design-generation-g2-r1-a1');
  const r2 = path.join(dir, 'rv-w-design-generation-g3-r2-a1');
  fs.mkdirSync(r1); fs.mkdirSync(r2);
  fs.writeFileSync(path.join(r1, 'review.md'), 'verdict: PASS\n');
  fs.writeFileSync(path.join(r2, 'review.md'), 'verdict: PASS\n');
  assert.match(sh('sweep.sh', ['--dry', dir]), /chain_broken/);
});

// ---------------------------------------------------------------------------
// browser-ut-gate.mjs: login browser only
// ---------------------------------------------------------------------------

test('browser gate rejects 401, grep-only, and missing evidence', () => {
  assert.equal(evaluateBrowserEvidence({ statusCodes: [200], execLog: 'ran 12 steps', screenshots: ['a.png'] }).verdict, 'PASS');
  const unauth = evaluateBrowserEvidence({ statusCodes: [401], execLog: 'ran', screenshots: ['a.png'] });
  assert.equal(unauth.verdict, 'FAIL');
  const grep = evaluateBrowserEvidence({ statusCodes: [200], execLog: 'bundle contains Login', screenshots: ['a.png'], jsBundleGrepOnly: true });
  assert.equal(grep.verdict, 'FAIL');
  const missing = evaluateBrowserEvidence({ statusCodes: [200], execLog: '', screenshots: [] });
  assert.equal(missing.verdict, 'FAIL');
  assert.ok(missing.reasons.length >= 2);
  const dir = tmp();
  const ev = path.join(dir, 'ev.json');
  fs.writeFileSync(ev, JSON.stringify({ statusCodes: [200], execLog: 'ok', screenshots: ['s.png'] }));
  const cli = execFileSync('/usr/bin/node', [path.join(HERE, 'browser-ut-gate.mjs'), '--evidence', ev], { encoding: 'utf8' });
  assert.match(cli, /verdict: PASS/);
});

// ---------------------------------------------------------------------------
// deploy-stage.sh: prod only, commit-bound, approval-bound, zero dev calls
// ---------------------------------------------------------------------------

function deployFixtures(dir, { env = 'prod', commit = 'd'.repeat(40), markerTouch = true } = {}) {
  const runner = path.join(dir, 'runner.sh');
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "SUCCESS commit=${commit}"\n${markerTouch ? `touch "${dir}/runner-called"` : ''}\n`);
  fs.chmodSync(runner, 0o755);
  const runners = path.join(dir, 'runners.json');
  fs.writeFileSync(runners, JSON.stringify({ main: { allowed_env: 'prod', target: '/srv/app', cmd: [runner] } }));
  const brief = path.join(dir, 'brief.md');
  let body = `format: v2\nstage: deploy\norigin: internal\nrole: editor\ncard_id: c1\nenv: ${env}\ncommit: ${commit}\nsource_work: w-1\nrunner: main\n`;
  if (env === 'prod') body += 'plan_id: p\nstep_id: s\napproval_code: a\n';
  fs.writeFileSync(brief, body);
  return { runner, runners, brief };
}

test('deploy-stage ships prod on READY and never invokes runners otherwise', () => {
  const commit = 'd'.repeat(40);
  const dir = tmp();
  const { runners, brief } = deployFixtures(dir);
  const receipt = path.join(dir, 'receipt.json');
  fs.writeFileSync(receipt, JSON.stringify({ reviewed_sha: commit, verdict_first_line: 'verdict: PASS' }));
  const approval = path.join(dir, 'approval.json');
  fs.writeFileSync(approval, JSON.stringify({ env: 'prod', runner: 'main', commit, plan_id: 'p', step_id: 's', approval_code: 'a' }));
  const W = path.join(dir, 'w-deploy-1');
  fs.mkdirSync(W);
  const out = sh('deploy-stage.sh', ['--brief', brief, '--runners', runners, '--receipt', receipt, '--approval', approval, '--workdir', W]);
  assert.match(out, /result: done env=prod/);
  assert.ok(fs.existsSync(path.join(dir, 'runner-called')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(W, '.deploy-receipt.json'), 'utf8')).deployed_commit, commit);

  const dir2 = tmp();
  const bad = deployFixtures(dir2, { env: 'dev', commit: 'e'.repeat(40) });
  const receipt2 = path.join(dir2, 'receipt.json');
  fs.writeFileSync(receipt2, JSON.stringify({ reviewed_sha: 'e'.repeat(40), verdict_first_line: 'verdict: PASS' }));
  const nullApproval = path.join(dir2, 'null.json');
  fs.writeFileSync(nullApproval, 'null');
  const W2 = path.join(dir2, 'w-deploy-2');
  fs.mkdirSync(W2);
  const r = shFails('deploy-stage.sh', ['--brief', bad.brief, '--runners', bad.runners, '--receipt', receipt2, '--approval', nullApproval, '--workdir', W2]);
  // No approval file also exists; env gate must fire first with zero runner calls.
  assert.equal(r.failed, true);
  assert.match(r.output, /RUNNER_ENV_MISMATCH/);
  assert.ok(!fs.existsSync(path.join(dir2, 'runner-called')), 'dev brief must never invoke the runner');
});

// ---------------------------------------------------------------------------
// chain-next + review-spawn: r429 first, then r1/r2, code propagation
// ---------------------------------------------------------------------------

test('chain-next pre-checks 429 and propagates review verdicts', () => {
  const dir = tmp();
  const mkReviewer = (verdict) => {
    const p = path.join(dir, `reviewer-${verdict}-${Math.random().toString(36).slice(2)}.sh`);
    fs.writeFileSync(p, `#!/usr/bin/env bash\necho "verdict: ${verdict}"\necho "- [IMPL_NOTE] note"\n`);
    fs.chmodSync(p, 0o755);
    return p;
  };
  const W = path.join(dir, 'w-chain-1');
  fs.mkdirSync(W, { recursive: true });
  fs.writeFileSync(path.join(W, 'out.log'), '429 slow down\n');
  fs.writeFileSync(path.join(W, '.done'), 'exit 0 attempt=q1\n');
  const blocked = sh('chain-next.sh', [W], { NAIA_REVIEW_CMD: mkReviewer('PASS') });
  assert.match(blocked, /rate_limit_429/);
  assert.ok(!fs.existsSync(path.join(dir, 'rv-w-chain-1-g1-r1-a1')), 'no review opens while rate limited');

  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  const done = sh('chain-next.sh', [W], { NAIA_REVIEW_CMD: mkReviewer('PASS') });
  assert.match(done, /result: done verdict=PASS/);
  const chain = JSON.parse(fs.readFileSync(path.join(W, '.review-chain.done'), 'utf8'));
  assert.equal(chain.verdict, 'PASS');
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'rv-w-chain-1-g1-r1-a1', '.receipt.json'), 'utf8'));
  assert.equal(receipt.verdict_first_line, 'verdict: PASS');

  const W2 = path.join(dir, 'w-chain-2');
  fs.mkdirSync(W2, { recursive: true });
  fs.writeFileSync(path.join(W2, 'out.log'), 'ok\n');
  fs.writeFileSync(path.join(W2, '.done'), 'exit 0 attempt=q1\n');
  const failed = shFails('chain-next.sh', [W2], { NAIA_REVIEW_CMD: mkReviewer('FAIL') });
  assert.equal(failed.failed, true);
  assert.match(failed.output, /stage=r1/);
});

test('chain-next reviewer command parsing does not expand workspace globs', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-glob');
  fs.mkdirSync(W, { recursive: true });
  fs.writeFileSync(path.join(W, '.done'), 'exit 0\n');
  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  const marker = path.join(dir, 'received-command');
  const reviewer = path.join(dir, 'reviewer.sh');
  fs.writeFileSync(reviewer, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${marker}"\necho 'verdict: PASS'\n`);
  fs.chmodSync(reviewer, 0o755);
  sh('chain-next.sh', [W], { NAIA_REVIEW_CMD: `${reviewer} *` });
  assert.match(fs.readFileSync(marker, 'utf8'), /^\* /);
});

// ---------------------------------------------------------------------------
// tier2.sh: config-driven picks, cross-family check
// ---------------------------------------------------------------------------

test('tier2.sh picks from config and enforces cross-family review', () => {
  const dir = tmp();
  const profile = path.join(dir, 'tier-profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    tiers: { 2: { candidates: [
      { id: 'worker-a', cli: 'cli-a', model: 'm-a', effort: 'high', weight: 1, family: 'fam-a' },
      { id: 'reviewer-b', cli: 'cli-b', model: 'm-b', effort: 'high', weight: 1, family: 'fam-b' },
    ] } },
  }));
  const env = { TIER_PROFILE_FILE: profile, TIER_N: '2' };
  const names = sh('tier2.sh', ['names'], env).trim().split('\n').sort();
  assert.deepEqual(names, ['reviewer-b', 'worker-a']);
  assert.equal(sh('tier2.sh', ['pick', '--mode', 'pinned', 'editor'], env).trim(), 'worker-a');
  assert.match(sh('tier2.sh', ['check-cross-family', 'worker-a', 'reviewer-b'], env), /cross-family/);
  assert.equal(shFails('tier2.sh', ['check-cross-family', 'worker-a', 'worker-a'], env).failed, true);
  assert.match(sh('tier2.sh', ['line', 'worker-a'], env), /tier2: cli=cli-a/);
  assert.equal(shFails('tier2.sh', ['pick', 'editor'], { ...env, TIER_PROFILE_FILE: path.join(dir, 'missing.json') }).failed, true);
});

// ---------------------------------------------------------------------------
// install-release.sh: atomic install + v1 rollback
// ---------------------------------------------------------------------------

test('install-release installs atomically and rolls back to v1', () => {
  const dir = tmp();
  const rel1 = path.join(dir, 'rel-v1');
  fs.mkdirSync(rel1, { recursive: true });
  fs.writeFileSync(path.join(rel1, 'app.sh'), 'v1\n');
  const prefix = path.join(dir, 'prefix');
  const out1 = sh('install-release.sh', ['--release', rel1, '--prefix', prefix]);
  assert.match(out1, /action=install/);
  assert.equal(fs.readFileSync(path.join(prefix, 'current', 'app.sh'), 'utf8'), 'v1\n');
  const rel2 = path.join(dir, 'rel-v2');
  fs.mkdirSync(rel2, { recursive: true });
  fs.writeFileSync(path.join(rel2, 'app.sh'), 'v2\n');
  sh('install-release.sh', ['--release', rel2, '--prefix', prefix]);
  assert.equal(fs.readFileSync(path.join(prefix, 'current', 'app.sh'), 'utf8'), 'v2\n');
  const back = sh('install-release.sh', ['--rollback', '--prefix', prefix]);
  assert.match(back, /action=rollback/);
  assert.equal(fs.readFileSync(path.join(prefix, 'current', 'app.sh'), 'utf8'), 'v1\n');
});

test('install-release uses collision-resistant release paths and atomic current links', () => {
  const dir = tmp();
  const release = path.join(dir, 'release');
  fs.mkdirSync(release);
  fs.writeFileSync(path.join(release, 'app'), 'x');
  const prefix = path.join(dir, 'prefix');
  sh('install-release.sh', ['--release', release, '--prefix', prefix]);
  const current = fs.readlinkSync(path.join(prefix, 'current'));
  assert.match(current, /-[0-9]{8}T[0-9]{6}Z-[0-9]+$/);
  assert.equal(fs.readdirSync(prefix).some((name) => name.startsWith('.current.tmp.')), false);
});
