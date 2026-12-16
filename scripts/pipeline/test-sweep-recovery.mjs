import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import { ackFail, resolveLedgerDir } from './pipeline-ack-fail.mjs';
import { evaluateBrowserEvidence } from './browser-ut-gate.mjs';
import { receiptKey, sha256Hex, writeVerifiedReceipt, DEFAULT_WORK_LEDGER_DIR } from './pipeline-core.mjs';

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
const shAsync = async (script, args = [], env = {}) => {
  const { stdout } = await execFileAsync('bash', [path.join(HERE, script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, NAIA_NO_SYSTEMD: '1', ...env },
  });
  return stdout;
};
const shFailsAsync = async (script, args = [], env = {}) => {
  try {
    await shAsync(script, args, env);
    return { failed: false, output: '' };
  } catch (e) {
    return { failed: true, output: `${e.stdout ?? ''}${e.stderr ?? ''}`, status: e.code };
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
  assert.notEqual(shFails('r429.sh', ['is', dir]).failed, false);
  fs.writeFileSync(path.join(dir, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(dir, 'out.log'), 'all good\n');
  assert.throws(() => sh('r429.sh', ['is', dir]));
  fs.writeFileSync(path.join(dir, 'out.log'), 'HTTP 429 Too Many Requests\n');
  assert.equal(sh('r429.sh', ['is', dir]).trim(), `rate_limited: ${dir}`);
  fs.writeFileSync(path.join(dir, 'out.log'), 'rate_limit_exceeded, retry later\n');
  sh('r429.sh', ['is', dir]);
});

test('r429.sh ignores timestamps, line numbers, filenames, OPFS errors, and stale prior attempts', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, '.done'), 'exit 0 attempt=w2\n');
  // Benign lines that used to false-positive on bare `429` / `rate-limit` / `quota exceeded`
  fs.writeFileSync(path.join(dir, 'out.log'), [
    'created_at: 1796453474297',
    'packages/shell/src/components/ChatArea.tsx:2429: const deadline = Date.now();',
    'packages/shell/src/lib/avatar/nva-gesture-rate-limiter.ts:24: // cooldown',
    'packages/shell/src/lib/web-runtime/__tests__/agent-bridge.test.ts:954: new Error("OPFS quota exceeded")',
    '2026-12-15T01:42:07.054429Z ERROR codex_core::tools::router: error=apply_patch verification failed',
    'packages/api/src/rate-limit.ts:12: throw new Error("HTTP 429 Too Many Requests");',
  ].join('\n') + '\n');
  assert.throws(() => sh('r429.sh', ['is', dir]), 'benign timestamps/line numbers/filenames/code-grep hits must NOT trigger r429');

  // Stale 429 in accumulated out.log must NOT poison clean retry attempt w2 when out.w2.log exists
  fs.writeFileSync(path.join(dir, 'out.log'), 'HTTP 429 Too Many Requests\n');
  fs.writeFileSync(path.join(dir, 'out.w2.log'), 'attempt w2 completed cleanly\n');
  assert.throws(() => sh('r429.sh', ['is', dir]), 'clean out.w2.log must override stale 429 in out.log');

  // Real 429 in current attempt out.w2.log MUST trigger
  fs.writeFileSync(path.join(dir, 'out.w2.log'), 'status: 429\n');
  assert.equal(sh('r429.sh', ['is', dir]).trim(), `rate_limited: ${dir}`);
});

// ---------------------------------------------------------------------------
// new-task.sh: submit, --inbox, sanitized rejection, full meta, run.sh, ledger
// ---------------------------------------------------------------------------

test('new-task.sh submits deterministically, generates executable run.sh, full meta.json, and sanitizes rejected briefs', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const brief = path.join(dir, 'b.md');
  fs.writeFileSync(brief, [
    'format: v2',
    'stage: design',
    'origin: ax:ch-1:01M9ABC',
    'role: editor',
    'card_id: card-9',
    'importance: high',
    'priority: p1',
    'parent_card_id: card-parent',
    'design_ref: design-ref-1',
    'doc_url: https://example.test/d/abc',
    'origin_url: https://example.test/m/01M9ABC',
    'ledger_source_id: ax:ch-1:01M9ABC',
    'title: t',
    '',
    'Body with secret=myTopSecret999',
  ].join('\n'));
  const out1 = sh('new-task.sh', ['--brief', brief, '--work-root', dir], { NAIA_WORK_LEDGER_DIR: ledgerDir });
  const id1 = /work_id=(\S+)/.exec(out1)[1];
  assert.match(id1, /^w-editor-work-[0-9a-f]{16}$/);
  const out2 = sh('new-task.sh', ['--brief', brief, '--work-root', dir], { NAIA_WORK_LEDGER_DIR: ledgerDir });
  assert.ok(out2.includes(`work_id=${id1}`), 'same brief reuses the same work id');
  assert.equal(fs.readdirSync(path.join(dir, 'inbox-v2', 'wait-v2')).length, 1);

  const meta = JSON.parse(fs.readFileSync(path.join(dir, id1, '.launch', 'meta.json'), 'utf8'));
  assert.equal(meta.schema, 2);
  assert.equal(meta.importance, 'high');
  assert.equal(meta.priority, 'p1');
  assert.equal(meta.parent_card_id, 'card-parent');
  assert.equal(meta.design_ref, 'design-ref-1');
  assert.equal(meta.doc_url, 'https://example.test/d/abc');
  assert.equal(meta.origin_url, 'https://example.test/m/01M9ABC');
  assert.deepEqual(meta.origin, { kind: 'ax', channel: 'ch-1', msg_id: '01M9ABC' });
  assert.equal(meta.ledger_source_id, 'ax:ch-1:01M9ABC');
  assert.equal(meta.card_id, 'card-9');
  assert.equal(meta.attempt_id, 'w1');

  // Saved brief must be sanitized.
  assert.ok(!fs.readFileSync(path.join(dir, id1, '.launch', 'brief'), 'utf8').includes('myTopSecret999'));

  // Executable run.sh must exist and work end-to-end.
  const runSh = path.join(dir, id1, 'run.sh');
  assert.ok(fs.existsSync(runSh));
  assert.ok((fs.statSync(runSh).mode & 0o111) !== 0, 'run.sh must be executable');
  execFileSync('/bin/bash', [runSh], { env: { ...process.env, NAIA_W_ATTEMPT: 'w1' } });
  const entered = JSON.parse(fs.readFileSync(path.join(dir, id1, '.w-entered.json'), 'utf8'));
  assert.equal(entered.attempt_id, 'w1');
  assert.match(fs.readFileSync(path.join(dir, id1, '.done'), 'utf8'), /^exit 0 attempt=w1$/m);

  // Canonical /work ledger card must be registered with task_worker + require_review + current_attempt_id.
  const ledger = JSON.parse(fs.readFileSync(path.join(ledgerDir, 'editor.json'), 'utf8'));
  const card = ledger.items.find((c) => c.id === 'card-9');
  assert.ok(card, 'ledger card must be created');
  assert.equal(card.card_kind, 'task_worker');
  assert.equal(card.require_review, true);
  assert.equal(card.current_attempt_id, 'w1');

  // Rejected brief must be sanitized before landing in inbox/rejected/.
  const bad = path.join(dir, 'bad.md');
  fs.writeFileSync(bad, 'format: v2\norigin: ax:1\npassword=leakedSecret888\n');
  const r = shFails('new-task.sh', ['--brief', bad, '--work-root', dir]);
  assert.equal(r.failed, true);
  assert.match(r.output, /blocked/);
  assert.equal(fs.readdirSync(path.join(dir, 'inbox', 'rejected')).length, 2);
  const rejectedCopy = fs.readFileSync(path.join(dir, 'inbox', 'rejected', 'bad.md'), 'utf8');
  assert.ok(!rejectedCopy.includes('leakedSecret888'), 'rejected brief must be sanitized');
});

test('new-task.sh --inbox scans inbox and processes valid/rejected briefs without exit 2', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inbox', 'good.md'), 'format: v2\nstage: design\norigin: internal\nrole: editor\ncard_id: c-inbox\nimportance: normal\n');
  fs.writeFileSync(path.join(dir, 'inbox', 'bad.md'), 'format: v2\norigin: internal\ntoken=rawLeak777\n');
  const ledgerDir = path.join(dir, 'ledger');
  const out = sh('new-task.sh', ['--inbox', '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run']);
  assert.match(out, /result: done mode=inbox processed=1 rejected=1/);
  assert.equal(fs.readdirSync(path.join(dir, 'inbox-v2', 'wait-v2')).length, 1);
  assert.ok(!fs.readFileSync(path.join(dir, 'inbox', 'rejected', 'bad.md'), 'utf8').includes('rawLeak777'));
});

test('new-task.sh NAIA_PREFLIGHT_GUARD=1 rejects dirty workspace and missing browser_ut before worker spawn', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'clean\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  const mkBrief = (name, extra = []) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, [
      'format: v2',
      'stage: impl',
      'origin: internal',
      'role: editor',
      `card_id: ${name.replace(/\.md$/, '')}`,
      'design: origin-9',
      `repo_dir: ${repo}`,
      ...extra,
      '',
      'body',
    ].join('\n'));
    return p;
  };
  const wDirs = () => fs.readdirSync(dir).filter((f) => f.startsWith('w-'));
  const waitCount = () => fs.existsSync(path.join(dir, 'inbox-v2', 'wait-v2'))
    ? fs.readdirSync(path.join(dir, 'inbox-v2', 'wait-v2')).length : 0;

  // Guard off: dirty workspace is still accepted (existing behavior preserved).
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{}\n');
  const offOut = sh('new-task.sh', ['--brief', mkBrief('pre-off.md'), '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], {});
  assert.match(offOut, /NOT_SUBMITTED/);

  // Guard on + dirty: rejected before any work state exists.
  const beforeW = wDirs();
  const beforeWait = waitCount();
  const dirty = shFails('new-task.sh', ['--brief', mkBrief('pre-dirty.md'), '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], { NAIA_PREFLIGHT_GUARD: '1' });
  assert.equal(dirty.failed, true);
  assert.match(dirty.output, /dirty_workspace_preflight/);
  assert.match(dirty.output, /\.claude/);
  assert.deepEqual(wDirs().filter((f) => !beforeW.includes(f)), [], 'no work dir may be created for a preflight rejection');
  assert.equal(waitCount(), beforeWait, 'no wait-v2 envelope may be published for a preflight rejection');

  // Guard on + dirty + NAIA_ALLOW_DIRTY_ENQUEUE=1: bypass accepted.
  const allowOut = sh('new-task.sh', ['--brief', mkBrief('pre-allow.md'), '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], { NAIA_PREFLIGHT_GUARD: '1', NAIA_ALLOW_DIRTY_ENQUEUE: '1' });
  assert.match(allowOut, /NOT_SUBMITTED/);

  // Guard on + clean repo: accepted.
  fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
  const cleanOut = sh('new-task.sh', ['--brief', mkBrief('pre-clean.md'), '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], { NAIA_PREFLIGHT_GUARD: '1' });
  assert.match(cleanOut, /NOT_SUBMITTED/);

  // Guard on + ui_changed=true without browser_ut: rejected before worker spawn.
  const ui = shFails('new-task.sh', ['--brief', mkBrief('pre-ui.md', ['ui_changed: true']), '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], { NAIA_PREFLIGHT_GUARD: '1' });
  assert.equal(ui.failed, true);
  assert.match(ui.output, /browser_ut_preflight_missing/);

  // Guard on + ui_changed=true with browser_ut=true and evidence: accepted.
  const uiOk = sh('new-task.sh', ['--brief', mkBrief('pre-uiok.md', ['ui_changed: true', 'browser_ut: true', 'browser_ut_evidence: /tmp/e.json']), '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], { NAIA_PREFLIGHT_GUARD: '1' });
  assert.match(uiOk, /NOT_SUBMITTED/);
});

test('new-task JSON serialization preserves escaped titles and rejects traversal roles', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const brief = path.join(dir, 'escaped.md');
  const title = 'quote " and slash \\ ok';
  fs.writeFileSync(brief, `format: v2\nstage: design\norigin: ax:1\nrole: editor\ncard_id: card-escape\nimportance: normal\ntitle: ${title}\n`);
  const out = sh('new-task.sh', ['--brief', brief, '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run']);
  const workId = /work_id=(\S+)/.exec(out)[1];
  const meta = JSON.parse(fs.readFileSync(path.join(dir, workId, '.launch', 'meta.json'), 'utf8'));
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, 'inbox-v2', 'wait-v2', `${workId}.json`), 'utf8'));
  assert.equal(meta.title, title);
  assert.equal(meta.ledger_dir, ledgerDir);
  assert.equal(envelope.ledger_dir, ledgerDir);
  assert.equal(envelope.w_attempt, 'w1');
  const malicious = path.join(dir, 'traversal.md');
  fs.writeFileSync(malicious, 'format: v2\nstage: design\norigin: x\nrole: ../../escape\ncard_id: x\nimportance: normal\n');
  assert.equal(shFails('new-task.sh', ['--brief', malicious, '--work-root', dir, '--ledger-dir', ledgerDir]).failed, true);
  assert.equal(fs.existsSync(path.join(path.dirname(dir), 'escape')), false);
});

// ---------------------------------------------------------------------------
// fix-round.sh: creates CHILD_DIR before wait-v2 + atomic .review-chain.done with attempt_id
// ---------------------------------------------------------------------------

test('fix-round.sh creates child dir before envelope and writes attempt_id in .review-chain.done', () => {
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

  // Real run registers once: CHILD_DIR and run.sh are created, .review-chain.done has attempt_id.
  sh('fix-round.sh', ['--parent-work', parent, '--role', 'editor', '--work-root', dir, '--q-attempt', 'q1']);
  assert.ok(fs.existsSync(fx1dir), 'child work dir must exist so sweep never skips it');
  assert.ok(fs.existsSync(path.join(fx1dir, 'run.sh')));
  assert.ok(fs.existsSync(path.join(dir, 'inbox-v2', 'wait-v2', `${childId}.json`)));
  const chainDone = JSON.parse(fs.readFileSync(path.join(parent, '.review-chain.done'), 'utf8'));
  assert.equal(chainDone.attempt_id, 'q1');
  assert.equal(chainDone.child_work_id, childId);

  // Classifier recognizes parent q as SUCCEEDED cleanly (no deadlock!).
  const stub = stubEnv(dir, { 'naia-q-parent': 'loaded:inactive:naia-pipeline attempt_id=q1 kind=q' });
  const cls = sh('new-task-v2-sweep.sh', ['classify', '--workdir', parent, '--attempt', 'q1', '--kind', 'q', '--unit', 'naia-q-parent'], { SYSTEMCTL_STUB_FILE: stub }).trim();
  assert.equal(cls, 'state=SUCCEEDED');

  const plan2 = sh('fix-round.sh', ['--parent-work', fx1dir, '--role', 'editor', '--work-root', dir, '--plan']);
  assert.match(plan2, /child_fx=2/);

  const reuse = sh('fix-round.sh', ['--parent-work', parent, '--role', 'editor', '--work-root', dir]);
  assert.match(reuse, /branch=inflight-reuse/);
  assert.equal(fs.readdirSync(path.join(dir, 'inbox-v2', 'wait-v2')).length, 1);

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

test('classifier covers NOT_SUBMITTED, STARTING, RUNNING, DONE, FAILED and enforces word-boundary + .w-entered.json', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-editor-work-aaaabbbbccccdddd');
  fs.mkdirSync(W, { recursive: true });
  const attempt = 'w-attempt-1';
  const unit = 'naia-w-1';
  let stub = stubEnv(dir, { [unit]: 'not-found:inactive:naia-pipeline' });
  const cls = (extra = []) => sh('new-task-v2-sweep.sh', ['classify', '--workdir', W, '--attempt', attempt, '--kind', 'w', '--unit', unit, ...extra], { SYSTEMCTL_STUB_FILE: stub }).trim();
  assert.equal(cls(), 'state=NOT_SUBMITTED');

  // Stale .done WITHOUT .w-entered.json must NOT be accepted as SUCCEEDED.
  fs.writeFileSync(path.join(W, '.done'), `exit 0 attempt=${attempt}\n`);
  assert.notEqual(cls(), 'state=SUCCEEDED');
  fs.rmSync(path.join(W, '.done'));

  stub = stubEnv(dir, { [unit]: `loaded:active:naia-pipeline attempt_id=${attempt} kind=w` });
  assert.equal(cls(), 'state=STARTING');
  fs.writeFileSync(path.join(W, '.w-entered.json'), JSON.stringify({ attempt_id: attempt, unit, pid: 1 }));
  assert.equal(cls(), 'state=RUNNING');

  // exit 01 must NOT match ^exit 0 word boundary!
  fs.writeFileSync(path.join(W, '.done'), `exit 01 attempt=${attempt}\n`);
  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  assert.equal(cls(), 'state=FAILED reason=abnormal_exit');

  fs.writeFileSync(path.join(W, '.done'), `exit 0 attempt=${attempt}\n`);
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

test('classifier handles q unit lifecycle, NOT_SUBMITTED branch, and .q-waiting.json', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-editor-work-1111222233334444');
  fs.mkdirSync(W, { recursive: true });
  const attempt = 'q-attempt-7';
  const unit = 'naia-q-7';
  let stub = stubEnv(dir, { [unit]: 'not-found:inactive:gone' });
  const cls = () => sh('new-task-v2-sweep.sh', ['classify', '--workdir', W, '--attempt', attempt, '--kind', 'q', '--unit', unit], { SYSTEMCTL_STUB_FILE: stub }).trim();
  assert.equal(cls(), 'state=NOT_SUBMITTED');

  stub = stubEnv(dir, { [unit]: `loaded:active:naia-pipeline attempt_id=${attempt} kind=q` });
  assert.equal(cls(), 'state=STARTING');
  fs.writeFileSync(path.join(W, '.q-entered.json'), JSON.stringify({ attempt_id: attempt }));
  assert.equal(cls(), 'state=RUNNING');

  // Explicit .q-waiting.json prevents misclassification as FAILED(unit_inactive).
  stub = stubEnv(dir, { [unit]: `loaded:inactive:naia-pipeline attempt_id=${attempt} kind=q` });
  fs.writeFileSync(path.join(W, '.q-waiting.json'), JSON.stringify({ schema: 2, attempt_id: attempt, reason: 'rate_limit_429' }));
  assert.equal(cls(), 'state=WAITING reason=rate_limit_429');

  fs.rmSync(path.join(W, '.q-waiting.json'));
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

test('unit query invokes the user systemd manager and parses Key=Value regardless of systemd property order', () => {
  const dir = tmp();
  const capture = path.join(dir, 'systemctl-args');
  const stub = path.join(dir, 'systemctl');
  // Real systemd outputs Description before LoadState and ActiveState, and Description may contain colons
  const script = `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${capture}"\nif [[ "$*" == *"unit-running"* ]]; then\n  printf 'Description=naia-pipeline attempt_id=w1 role=editor kind=w: extra\\nLoadState=loaded\\nActiveState=active\\n'\nelse\n  printf 'Description=unit-x.service\\nLoadState=not-found\\nActiveState=inactive\\n'\nfi\n`;
  fs.writeFileSync(stub, script);
  fs.chmodSync(stub, 0o755);
  const W = path.join(dir, 'work');
  fs.mkdirSync(W);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const notSub = execFileSync('bash', [path.join(HERE, 'new-task-v2-sweep.sh'), 'classify', '--workdir', W, '--attempt', 'w1', '--kind', 'q', '--unit', 'unit-x'], { encoding: 'utf8', env });
  assert.match(fs.readFileSync(capture, 'utf8'), /^--user show unit-x/);
  assert.doesNotMatch(fs.readFileSync(capture, 'utf8'), /--value/);
  assert.equal(notSub.trim(), 'state=NOT_SUBMITTED');
  const starting = execFileSync('bash', [path.join(HERE, 'new-task-v2-sweep.sh'), 'classify', '--workdir', W, '--attempt', 'w1', '--kind', 'w', '--unit', 'unit-running'], { encoding: 'utf8', env });
  assert.equal(starting.trim(), 'state=STARTING');
  fs.writeFileSync(path.join(W, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  const running = execFileSync('bash', [path.join(HERE, 'new-task-v2-sweep.sh'), 'classify', '--workdir', W, '--attempt', 'w1', '--kind', 'w', '--unit', 'unit-running'], { encoding: 'utf8', env });
  assert.equal(running.trim(), 'state=RUNNING');
});

// ---------------------------------------------------------------------------
// 3-step failure finalization: SIGKILL recovery + per-role wake dir
// ---------------------------------------------------------------------------

test('failure finalization is crash-safe, supports per-role wake dirs, and publishes exactly one wake', () => {
  const dir = tmp();
  const W = path.join(dir, 'w-editor-work-9999888877776666');
  fs.mkdirSync(path.join(W), { recursive: true });
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'wait-v2'), { recursive: true });
  const workId = 'w-editor-work-9999888877776666';
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'wait-v2', `${workId}.json`), JSON.stringify({ work_id: workId }));
  const wakeRoot = path.join(dir, 'wakes');
  const roleWakeDir = path.join(wakeRoot, 'editor');
  const env = { NAIA_WAKE_ROOT: wakeRoot, NAIA_WORK_LEDGER_DIR: path.join(dir, 'ledger') };
  const fin = (extra = {}) => sh('new-task-v2-sweep.sh', ['finalize', '--workdir', W, '--role', 'editor', '--work-id', workId, '--reason', 'unit_failed'], { ...env, ...extra });
  const wakeCount = () => (fs.existsSync(roleWakeDir) ? fs.readdirSync(roleWakeDir).filter((f) => !f.startsWith('.')).length : 0);

  assert.throws(() => fin({ NAIA_CRASH_AFTER_STEP: '1' }));
  let terminal = JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(terminal.status, 'failed');
  assert.equal(terminal.finalization_done, false);
  assert.equal(wakeCount(), 0);

  assert.throws(() => fin({ NAIA_CRASH_AFTER_STEP: '2' }));
  assert.ok(fs.existsSync(path.join(dir, 'inbox-v2', 'failed', `${workId}.json`)));

  assert.throws(() => fin({ NAIA_CRASH_AFTER_STEP: '3' }));
  const wakesAfterCrash = fs.readdirSync(roleWakeDir).filter((f) => !f.startsWith('.'));
  assert.equal(wakesAfterCrash.length, 1);
  assert.match(wakesAfterCrash[0], /^\d{17}-pf-[0-9a-f]{16}-route-editor\.md$/);
  assert.match(fs.readFileSync(path.join(roleWakeDir, wakesAfterCrash[0]), 'utf8'), /^\[PIPELINE_FAILED\] work_id=/);

  const done = fin();
  assert.match(done, new RegExp(`fail_wake_key=${terminal.fail_wake_key}`));
  terminal = JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(terminal.finalization_done, true);
  fin();
  assert.equal(wakeCount(), 1);
});

// ---------------------------------------------------------------------------
// Sweep loop: submit, wait-v2->started transition, success, retry, exhaustion
// ---------------------------------------------------------------------------

test('sweep loop drives submit, wait-v2->started transition, success, retry, and exhaustion', () => {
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

  // 2. Both sides succeeded -> envelope moves wait-v2 -> started, .launch/dispatched & terminal done written.
  const W2 = mkWork('w-editor-bothok-0000000000000002');
  fs.writeFileSync(path.join(W2, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(W2, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(W2, '.review-chain.done'), JSON.stringify({ attempt_id: 'q1' }));
  mkEnv('w-editor-bothok-0000000000000002', W2);
  out = sweep();
  assert.match(out, /finalized=1/);
  assert.ok(fs.existsSync(path.join(dir, 'inbox-v2', 'started', 'w-editor-bothok-0000000000000002.json')));
  assert.ok(!fs.existsSync(path.join(inbox, 'w-editor-bothok-0000000000000002.json')));
  assert.ok(fs.existsSync(path.join(W2, '.launch', 'dispatched')));
  const term2 = JSON.parse(fs.readFileSync(path.join(W2, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(term2.status, 'done');
  assert.equal(term2.finalization_done, true);

  // 3. One failure with budget left -> attempt bumped atomically, dispatch-failures logged, w side reset.
  const W3 = mkWork('w-editor-retry-0000000000000003');
  fs.writeFileSync(path.join(W3, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(W3, '.done'), 'exit 2 attempt=w1\n');
  mkEnv('w-editor-retry-0000000000000003', W3, { w_failures: 1 });
  out = sweep();
  assert.match(out, /w=state=FAILED reason=abnormal_exit/);
  const env3 = JSON.parse(fs.readFileSync(path.join(inbox, 'w-editor-retry-0000000000000003.json'), 'utf8'));
  assert.equal(env3.w_failures, 2);
  assert.equal(env3.w_attempt, 'w3');
  assert.ok(!fs.existsSync(path.join(W3, '.done')), 'retry resets the failed w side');
  assert.ok(fs.existsSync(path.join(W3, '.dispatch-failures.jsonl')));

  // 4. Exhausted budget -> 3-step failure finalization, exactly one wake.
  const W4 = mkWork('w-editor-doomed-0000000000000004');
  fs.writeFileSync(path.join(W4, '.w-entered.json'), JSON.stringify({ attempt_id: 'w4' }));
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
// pipeline-ack-fail.mjs: atomic 0660 ACK, idempotent replay, canonical default dir
// ---------------------------------------------------------------------------

test('pipeline-ack-fail writes 0660 ACK once, replays as existing, and aligns default ledger dir', () => {
  const prev = process.env.NAIA_WORK_LEDGER_DIR;
  delete process.env.NAIA_WORK_LEDGER_DIR;
  assert.equal(resolveLedgerDir(), DEFAULT_WORK_LEDGER_DIR);
  if (prev !== undefined) process.env.NAIA_WORK_LEDGER_DIR = prev;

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
// sweep.sh v2: English verdicts, aliases, latest gN only, anchored regex, verified handoff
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

test('sweep.sh checks latest generation only, anchors verdict_pass, and verifies child handoff exists', () => {
  const dir = tmp();
  // Superseded g1 (missing r2) must NOT alert when latest g2 has both r1 PASS and r2 PASS.
  const d1 = path.join(dir, 'w-design-superseded');
  fs.mkdirSync(path.join(d1, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d1, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  for (const rv of ['rv-w-design-superseded-g1-r1-a1', 'rv-w-design-superseded-g2-r1-a1', 'rv-w-design-superseded-g2-r2-a1']) {
    fs.mkdirSync(path.join(dir, rv), { recursive: true });
    fs.writeFileSync(path.join(dir, rv, 'review.md'), 'verdict: PASS\n');
  }
  assert.match(sh('sweep.sh', ['--dry', dir]), /alerts=0/);

  // Anchored verdict_pass: "not verdict: PASS" must NOT trigger r1 PASS.
  const d2 = path.join(dir, 'w-design-anchored');
  fs.mkdirSync(path.join(d2, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d2, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  fs.mkdirSync(path.join(dir, 'rv-w-design-anchored-g1-r1-a1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rv-w-design-anchored-g1-r1-a1', 'review.md'), 'not verdict: PASS\n');
  assert.match(sh('sweep.sh', ['--dry', dir]), /alerts=0/);

  // Dangling .child-fix-envelope.json (target does NOT exist) must still alert chain_broken!
  const d3 = path.join(dir, 'w-design-dangling');
  fs.mkdirSync(path.join(d3, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(d3, '.launch', 'meta.json'), JSON.stringify({ stage: 'design' }));
  fs.mkdirSync(path.join(dir, 'rv-w-design-dangling-g1-r1-a1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rv-w-design-dangling-g1-r1-a1', 'review.md'), 'verdict: PASS\n');
  fs.writeFileSync(path.join(d3, '.child-fix-envelope.json'), JSON.stringify({ child_work_id: 'w-editor-fx1-missing', child_dir: path.join(dir, 'w-editor-fx1-missing') }));
  assert.match(sh('sweep.sh', ['--dry', dir]), /alert=chain_broken dir=.*w-design-dangling/);

  // Once the child envelope actually exists in wait-v2/, handoff is valid and alert clears.
  fs.mkdirSync(path.join(dir, 'inbox-v2', 'wait-v2'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'wait-v2', 'w-editor-fx1-missing.json'), '{}');
  assert.match(sh('sweep.sh', ['--dry', dir]), /alerts=0/);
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
// deploy-stage.sh: dev + prod, canonical receipt binding, live approval, allowlist
// ---------------------------------------------------------------------------

function deployFixtures(dir, { env = 'prod', allowedEnv = 'prod', commit = 'd'.repeat(40), markerTouch = true, sourceWork = 'w-1' } = {}) {
  const runner = path.join(dir, 'runner.sh');
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "SUCCESS commit=${commit}"\n${markerTouch ? `touch "${dir}/runner-called"` : ''}\n`);
  fs.chmodSync(runner, 0o755);
  const runners = path.join(dir, 'runners.json');
  fs.writeFileSync(runners, JSON.stringify({ main: { allowed_env: allowedEnv, target: '/srv/app', cmd: [runner] } }));
  const brief = path.join(dir, 'brief.md');
  let body = `format: v2\nstage: deploy\norigin: internal\nrole: editor\ncard_id: c1\nenv: ${env}\ncommit: ${commit}\nsource_work: ${sourceWork}\nrunner: main\n`;
  if (env === 'prod') body += 'plan_id: p\nstep_id: s\napproval_code: a\n';
  fs.writeFileSync(brief, body);
  return { runner, runners, brief };
}

test('deploy-stage ships valid dev and prod with canonical receipt and live approval verification', async () => {
  const commit = 'd'.repeat(40);
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const { runners, brief } = deployFixtures(dir, { env: 'prod', allowedEnv: 'prod', commit, sourceWork: 'w-1' });
  writeVerifiedReceipt({
    ledgerDir,
    role: 'editor',
    cardId: 'w-1',
    attemptId: 'w1',
    reviewedSha: commit,
    originSha256: 'e'.repeat(64),
    verdict: 'PASS',
  });

  // Live AX approval mock server.
  const formBody = `Approve prod deploy plan p step s commit ${commit}`;
  let formEditVersion = 0;
  const server = http.createServer((req, res) => {
    if (req.headers['x-ax-agent-token'] !== 'ap-tok') {
      res.writeHead(403); res.end('{}'); return;
    }
    if (req.url === '/messages/form-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'form-1',
        body: formBody,
        deleted_at: null,
        edited_at: null,
        edit_version: formEditVersion,
        approval: {
          status: 'approved',
          plan_code: 'p',
          step_code: 's',
          approved_body_sha256: sha256Hex(formBody),
          decision_method: 'button',
        },
      }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const approval = path.join(dir, 'approval.json');
    fs.writeFileSync(approval, JSON.stringify({
      env: 'prod', runner: 'main', commit, plan_id: 'p', step_id: 's', approval_code: 'a', form_message_id: 'form-1',
    }));
    const W = path.join(dir, 'w-deploy-1');
    fs.mkdirSync(W);
    const out = await shAsync('deploy-stage.sh', [
      '--brief', brief, '--runners', runners, '--ledger-dir', ledgerDir, '--role', 'editor', '--attempt', 'w1',
      '--approval', approval, '--approval-api-url', `http://127.0.0.1:${port}`, '--approval-token', 'ap-tok',
      '--allowed-runners', 'main', '--workdir', W,
    ]);
    assert.match(out, /result: done env=prod/);
    assert.ok(fs.existsSync(path.join(dir, 'runner-called')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(W, '.deploy-receipt.json'), 'utf8')).deployed_commit, commit);

    // Mutate live approval -> deploy-stage MUST fail closed without running runner!
    formEditVersion = 1;
    fs.rmSync(path.join(dir, 'runner-called'));
    const stale = await shFailsAsync('deploy-stage.sh', [
      '--brief', brief, '--runners', runners, '--ledger-dir', ledgerDir, '--role', 'editor', '--attempt', 'w1',
      '--approval', approval, '--approval-api-url', `http://127.0.0.1:${port}`, '--approval-token', 'ap-tok',
      '--workdir', W,
    ]);
    assert.equal(stale.failed, true);
    assert.match(stale.output, /APPROVAL_STALE_OR_INVALIDATED/);
    assert.equal(fs.existsSync(path.join(dir, 'runner-called')), false);

    // Forged non-canonical receipt path in prod when ledger-dir is provided -> rejected!
    const forgedReceipt = path.join(dir, 'forged.json');
    fs.writeFileSync(forgedReceipt, JSON.stringify({ schema: 2, card_id: 'w-1', reviewed_sha: commit, verdict: 'PASS' }));
    formEditVersion = 0;
    const forged = await shFailsAsync('deploy-stage.sh', [
      '--brief', brief, '--runners', runners, '--receipt', forgedReceipt, '--ledger-dir', ledgerDir, '--role', 'editor', '--attempt', 'w1',
      '--approval', approval, '--workdir', W,
    ]);
    assert.equal(forged.failed, true);
    assert.match(forged.output, /NON_CANONICAL_RECEIPT_PATH/);
  } finally {
    server.close();
  }

  // Valid env: dev deploy succeeds when runner allowed_env === 'dev' (no prod approval required).
  const dirDev = tmp();
  const devCommit = 'e'.repeat(40);
  const devFix = deployFixtures(dirDev, { env: 'dev', allowedEnv: 'dev', commit: devCommit, sourceWork: 'w-dev-1' });
  const devReceipt = path.join(dirDev, 'receipt.json');
  fs.writeFileSync(devReceipt, JSON.stringify({ schema: 2, card_id: 'w-dev-1', reviewed_sha: devCommit, verdict: 'PASS' }));
  const WDev = path.join(dirDev, 'w-deploy-dev');
  fs.mkdirSync(WDev);
  const devOut = sh('deploy-stage.sh', ['--brief', devFix.brief, '--runners', devFix.runners, '--receipt', devReceipt, '--workdir', WDev]);
  assert.match(devOut, /result: done env=dev/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(WDev, '.deploy-receipt.json'), 'utf8')).env, 'dev');

  // env: dev brief against prod runner MUST fail RUNNER_ENV_MISMATCH with zero runner calls.
  const dirMismatch = tmp();
  const bad = deployFixtures(dirMismatch, { env: 'dev', allowedEnv: 'prod', commit: 'f'.repeat(40) });
  const receipt2 = path.join(dirMismatch, 'receipt.json');
  fs.writeFileSync(receipt2, JSON.stringify({ schema: 2, card_id: 'w-1', reviewed_sha: 'f'.repeat(40), verdict: 'PASS' }));
  const W2 = path.join(dirMismatch, 'w-deploy-2');
  fs.mkdirSync(W2);
  const r = shFails('deploy-stage.sh', ['--brief', bad.brief, '--runners', bad.runners, '--receipt', receipt2, '--workdir', W2]);
  assert.equal(r.failed, true);
  assert.match(r.output, /RUNNER_ENV_MISMATCH/);
  assert.ok(!fs.existsSync(path.join(dirMismatch, 'runner-called')));
});

// ---------------------------------------------------------------------------
// chain-next + review-spawn: r429 first, non-zero RC fail closed, shared receipt
// ---------------------------------------------------------------------------

test('chain-next pre-checks 429, writes .q-waiting.json, publishes shared receipt on PASS, and fails closed on non-zero reviewer RC', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const mkReviewer = (verdict, exitCode = 0, body = '- [IMPL_NOTE] note') => {
    const p = path.join(dir, `reviewer-${verdict}-${exitCode}-${Math.random().toString(36).slice(2)}.sh`);
    fs.writeFileSync(p, `#!/usr/bin/env bash\necho "verdict: ${verdict}"\necho "${body}"\nexit ${exitCode}\n`);
    fs.chmodSync(p, 0o755);
    return p;
  };
  const W = path.join(dir, 'w-chain-1');
  fs.mkdirSync(path.join(W, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(W, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-chain-1', attempt_id: 'w1', stage: 'impl',
  }));
  fs.writeFileSync(path.join(W, 'out.log'), '429 slow down\n');
  fs.writeFileSync(path.join(W, '.done'), 'exit 0 attempt=w1\n');
  const blocked = sh('chain-next.sh', [W], { NAIA_REVIEW_CMD: mkReviewer('PASS'), NAIA_Q_ATTEMPT: 'q1' });
  assert.match(blocked, /rate_limit_429/);
  assert.ok(!fs.existsSync(path.join(dir, 'rv-w-chain-1-g1-r1-a1')), 'no review opens while rate limited');
  const waitMarker = JSON.parse(fs.readFileSync(path.join(W, '.q-waiting.json'), 'utf8'));
  assert.equal(waitMarker.reason, 'rate_limit_429');
  assert.equal(waitMarker.attempt_id, 'q1');

  // When w succeeds, chain-next runs r1+r2 and publishes canonical schema-2 shared receipt!
  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  const done = sh('chain-next.sh', [W], {
    NAIA_REVIEW_CMD: mkReviewer('PASS'),
    NAIA_WORK_LEDGER_DIR: ledgerDir,
    NAIA_REVIEWED_SHA: 'a'.repeat(40),
    NAIA_ORIGIN_SHA: 'b'.repeat(64),
  });
  assert.match(done, /result: done verdict=PASS/);
  assert.equal(fs.existsSync(path.join(W, '.q-waiting.json')), false);
  const chain = JSON.parse(fs.readFileSync(path.join(W, '.review-chain.done'), 'utf8'));
  assert.equal(chain.verdict, 'PASS');
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'rv-w-chain-1-g1-r1-a1', '.receipt.json'), 'utf8'));
  assert.equal(receipt.verdict_first_line, 'verdict: PASS');

  const sharedPath = path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-chain-1', 'w1'));
  assert.ok(fs.existsSync(sharedPath), 'canonical shared receipt must be written on final PASS');
  const shared = JSON.parse(fs.readFileSync(sharedPath, 'utf8'));
  assert.equal(shared.schema, 2);
  assert.equal(shared.verdict, 'PASS');
  assert.equal(shared.card_id, 'card-chain-1');
  assert.equal(shared.attempt_id, 'w1');
  assert.equal(shared.reviewed_sha, 'a'.repeat(40));
  assert.equal(shared.origin_sha256, 'b'.repeat(64));

  // Non-zero reviewer exit code even with stdout "verdict: PASS" MUST FAIL CLOSED!
  const WCrash = path.join(dir, 'w-chain-crash');
  fs.mkdirSync(path.join(WCrash, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WCrash, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-crash', attempt_id: 'w1', stage: 'impl',
  }));
  const crashRes = shFails('review-spawn.sh', [
    '--slug', 'w-chain-crash', '--gen', '1', '--round', '2', '--attempt', '1',
    '--work-root', dir, '--work-dir', WCrash, '--write-shared-receipt',
    '--reviewer-cmd', mkReviewer('PASS', 7),
  ], { NAIA_WORK_LEDGER_DIR: ledgerDir });
  assert.equal(crashRes.failed, true);
  assert.match(crashRes.output, /REVIEWER_NONZERO_EXIT/);
  const crashRcpt = JSON.parse(fs.readFileSync(path.join(dir, 'rv-w-chain-crash-g1-r2-a1', '.receipt.json'), 'utf8'));
  assert.equal(crashRcpt.verdict, 'FAIL');
  assert.equal(crashRcpt.verdict_first_line, 'verdict: FAIL');
  assert.equal(crashRcpt.reviewer_exit, 7);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-crash', 'w1'))), false);

  const W2 = path.join(dir, 'w-chain-2');
  fs.mkdirSync(W2, { recursive: true });
  fs.writeFileSync(path.join(W2, 'out.log'), 'ok\n');
  fs.writeFileSync(path.join(W2, '.done'), 'exit 0 attempt=w1\n');
  const failed = shFails('chain-next.sh', [W2], { NAIA_REVIEW_CMD: mkReviewer('FAIL') });
  assert.equal(failed.failed, true);
  assert.match(failed.output, /stage=r1/);
});

test('chain-next NAIA_ECONOMY_MODE=1 skips r2 on clean small r1 PASS with a valid schema-2 shared receipt', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const initRepo = (name, extraLines) => {
    const repo = path.join(dir, name);
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repo });
    const baseRef = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(repo, 'change.txt'), `${extraLines}\n`);
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'change'], { cwd: repo });
    return { repo, baseRef };
  };
  const reviewer = path.join(dir, 'reviewer.sh');
  fs.writeFileSync(reviewer, '#!/usr/bin/env bash\necho "verdict: PASS"\necho "- [IMPL_NOTE] small note"\n');
  fs.chmodSync(reviewer, 0o755);
  const mkWork = (slug, card, metaExtra = {}) => {
    const W = path.join(dir, slug);
    fs.mkdirSync(path.join(W, '.launch'), { recursive: true });
    fs.writeFileSync(path.join(W, '.launch', 'meta.json'), JSON.stringify({
      schema: 2, role: 'editor', card_id: card, attempt_id: 'w1', stage: 'impl', ...metaExtra,
    }));
    fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
    fs.writeFileSync(path.join(W, '.done'), 'exit 0 attempt=w1\n');
    return W;
  };
  const baseEnv = {
    NAIA_REVIEW_CMD: reviewer,
    NAIA_WORK_LEDGER_DIR: ledgerDir,
    NAIA_REVIEWED_SHA: 'a'.repeat(40),
    NAIA_ORIGIN_SHA: 'b'.repeat(64),
    NAIA_ECONOMY_MODE: '1',
  };

  // Positive: small diff (3 insertions) + 0 blockers -> r2 skipped.
  const small = initRepo('repo-small', 'l1\nl2\nl3');
  const W = mkWork('w-eco-1', 'card-eco-1', { ledger_dir: ledgerDir, repo_dir: small.repo, base_ref: small.baseRef });
  const out = sh('chain-next.sh', [W], baseEnv);
  assert.match(out, /result: done verdict=PASS economy_r2_skipped=1/);
  assert.equal(fs.existsSync(path.join(dir, 'rv-w-eco-1-g1-r2-a1')), false, 'r2 must not run in economy mode');
  assert.ok(fs.existsSync(path.join(dir, 'rv-w-eco-1-g1-r1-a1', '.r1-findings.json')), 'r1 findings must exist');
  const chain = JSON.parse(fs.readFileSync(path.join(W, '.review-chain.done'), 'utf8'));
  assert.equal(chain.schema, 2);
  assert.equal(chain.verdict, 'PASS');
  assert.equal(chain.r1_dir, path.join(dir, 'rv-w-eco-1-g1-r1-a1'));
  assert.equal(chain.r2_dir, null);
  assert.equal(chain.r2_skipped, true);
  assert.equal(chain.economy_mode, true);
  const sharedPath = path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-eco-1', 'w1'));
  assert.ok(fs.existsSync(sharedPath), 'canonical shared PASS receipt must be published from r1');
  const shared = JSON.parse(fs.readFileSync(sharedPath, 'utf8'));
  assert.equal(shared.schema, 2);
  assert.equal(shared.verdict, 'PASS');
  assert.equal(shared.reviewed_sha, 'a'.repeat(40));
  assert.equal(shared.origin_sha256, 'b'.repeat(64));

  // Negative 1: diff > 250 lines still runs full r2.
  const big = initRepo('repo-big', Array.from({ length: 300 }, (_, i) => `line-${i}`).join('\n'));
  const WBig = mkWork('w-eco-big', 'card-eco-big', { ledger_dir: ledgerDir, repo_dir: big.repo, base_ref: big.baseRef });
  const outBig = sh('chain-next.sh', [WBig], baseEnv);
  assert.match(outBig, /result: done verdict=PASS/);
  assert.equal(outBig.includes('economy_r2_skipped'), false, 'large diff must not skip r2');
  assert.ok(fs.existsSync(path.join(dir, 'rv-w-eco-big-g1-r2-a1')), 'r2 must run when diff exceeds the economy cap');

  // Negative 2: NAIA_REVIEW_UPGRADED=1 still runs full r2.
  const WUp = mkWork('w-eco-up', 'card-eco-up', { ledger_dir: ledgerDir, repo_dir: small.repo, base_ref: small.baseRef });
  const outUp = sh('chain-next.sh', [WUp], { ...baseEnv, NAIA_REVIEW_UPGRADED: '1' });
  assert.match(outUp, /result: done verdict=PASS/);
  assert.equal(outUp.includes('economy_r2_skipped'), false, 'upgraded review must not skip r2');
  assert.ok(fs.existsSync(path.join(dir, 'rv-w-eco-up-g1-r2-a1')), 'r2 must run when review was upgraded');

  // Negative 3: ui_changed=true still runs full r2 (browser-UT gate stays on the r1+r2 path).
  const evPath = path.join(dir, 'ut-evidence.json');
  fs.writeFileSync(evPath, JSON.stringify({ statusCodes: [200], execLog: 'clicked through tabs', screenshots: ['s1.png'] }));
  const WUi = mkWork('w-eco-ui', 'card-eco-ui', {
    ledger_dir: ledgerDir, repo_dir: small.repo, base_ref: small.baseRef,
    ui_changed: true, browser_ut: true, browser_ut_evidence: evPath,
  });
  const outUi = sh('chain-next.sh', [WUi], baseEnv);
  assert.match(outUi, /result: done verdict=PASS/);
  assert.equal(outUi.includes('economy_r2_skipped'), false, 'UI changes must not skip r2');
  assert.ok(fs.existsSync(path.join(dir, 'rv-w-eco-ui-g1-r2-a1')), 'r2 must run for UI changes');
});

test('chain-next reviewer command parsing does not expand workspace globs', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const W = path.join(dir, 'w-glob');
  fs.mkdirSync(path.join(W, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(W, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-glob', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl',
  }));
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
// R2-2 exact Google R2 repro: env: prod fails closed when env vars unset
// ---------------------------------------------------------------------------

test('deploy-stage.sh env: prod fails closed on Google R2 repro (unset env vars + forged receipt/approval) without executing runner (R2-2)', () => {
  const commit = 'd'.repeat(40);
  const dir = tmp();
  const { runners, brief } = deployFixtures(dir, { env: 'prod', allowedEnv: 'prod', commit, sourceWork: 'w-1' });
  const forgedReceipt = path.join(dir, 'forged-receipt.json');
  fs.writeFileSync(forgedReceipt, JSON.stringify({ schema: 2, card_id: 'w-1', reviewed_sha: commit, verdict: 'PASS' }));
  const forgedApproval = path.join(dir, 'forged-approval.json');
  fs.writeFileSync(forgedApproval, JSON.stringify({
    env: 'prod', runner: 'main', commit, plan_id: 'p', step_id: 's', approval_code: 'a',
  }));
  const W = path.join(dir, 'work');
  fs.mkdirSync(W);

  // Exact Google R2 repro: NAIA_WORK_LEDGER_DIR, NAIA_MESSENGER_URL, NAIA_MESSENGER_TOKEN unset.
  const cleanEnv = {
    NAIA_WORK_LEDGER_DIR: '',
    NAIA_MESSENGER_URL: '',
    NAIA_MESSENGER_TOKEN: '',
  };
  const repro = shFails('deploy-stage.sh', [
    '--brief', brief, '--runners', runners, '--receipt', forgedReceipt, '--approval', forgedApproval, '--workdir', W,
  ], cleanEnv);
  assert.equal(repro.failed, true, 'prod deploy with forged receipt and unset env vars MUST fail closed');
  assert.match(repro.output, /NON_CANONICAL_RECEIPT_PATH/);
  assert.equal(fs.existsSync(path.join(dir, 'runner-called')), false, 'runner MUST NOT execute');

  // Even with valid canonical receipt and ledger-dir/role, unset NAIA_MESSENGER_URL MUST fail APPROVAL_UNVERIFIED!
  const ledgerDir = path.join(dir, 'ledger');
  writeVerifiedReceipt({
    ledgerDir,
    role: 'editor',
    cardId: 'w-1',
    attemptId: 'w1',
    reviewedSha: commit,
    originSha256: 'e'.repeat(64),
    verdict: 'PASS',
  });
  const unverified = shFails('deploy-stage.sh', [
    '--brief', brief, '--runners', runners, '--ledger-dir', ledgerDir, '--role', 'editor', '--attempt', 'w1',
    '--approval', forgedApproval, '--workdir', W,
  ], cleanEnv);
  assert.equal(unverified.failed, true, 'prod deploy without live approval URL MUST fail closed');
  assert.match(unverified.output, /APPROVAL_UNVERIFIED/);
  assert.equal(fs.existsSync(path.join(dir, 'runner-called')), false, 'runner MUST NOT execute');
});

// ---------------------------------------------------------------------------
// OpenAI R2 CRITICAL #1 + R2-1: canonical ledger propagation & fail-closed
// ---------------------------------------------------------------------------

test('canonical ledger_dir propagates from new-task.sh -> sweep retry -> chain-next -> review-spawn and fails closed on registration/receipt failure', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'canonical-ledger');
  const brief = path.join(dir, 'brief.md');
  fs.writeFileSync(brief, [
    'format: v2',
    'stage: design',
    'origin: internal',
    'origin_kind: internal',
    'role: editor',
    'card_id: card-prop-1',
    'importance: normal',
    'title: Propagated task',
    '',
    'Implement feature cleanly.',
  ].join('\n'));

  // 1. Submit via --ledger-dir (with NAIA_WORK_LEDGER_DIR unset!).
  const out = sh('new-task.sh', ['--brief', brief, '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], {
    NAIA_WORK_LEDGER_DIR: '',
  });
  const workId = /work_id=(\S+)/.exec(out)[1];
  const W = path.join(dir, workId);

  // Verify meta.json has ledger_dir, role, card_id, attempt_id AND .origin-verified.json was generated!
  const meta = JSON.parse(fs.readFileSync(path.join(W, '.launch', 'meta.json'), 'utf8'));
  assert.equal(meta.ledger_dir, ledgerDir);
  assert.equal(meta.role, 'editor');
  assert.equal(meta.card_id, 'card-prop-1');
  assert.equal(meta.attempt_id, 'w1');
  const originVerified = JSON.parse(fs.readFileSync(path.join(W, '.origin-verified.json'), 'utf8'));
  assert.match(originVerified.origin_sha256, /^[0-9a-f]{64}$/);

  // 2. Simulate w failure & sweep retry WITHOUT NAIA_WORK_LEDGER_DIR in env:
  // sweep must read ledger_dir from meta.json and bump card current_attempt_id to w2!
  fs.writeFileSync(path.join(W, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(W, '.done'), 'exit 2 attempt=w1\n');
  const stub = stubEnv(dir, {
    [`naia-pipeline-w-${workId}`]: 'not-found:inactive:gone',
    [`naia-pipeline-q-${workId}`]: 'not-found:inactive:gone',
  });
  sh('new-task-v2-sweep.sh', ['sweep', '--work-root', dir], {
    SYSTEMCTL_STUB_FILE: stub,
    NAIA_WORK_LEDGER_DIR: '',
  });
  const ledgerAfterRetry = JSON.parse(fs.readFileSync(path.join(ledgerDir, 'editor.json'), 'utf8'));
  assert.equal(ledgerAfterRetry.version, 1);
  assert.equal(ledgerAfterRetry.items[0].current_attempt_id, 'w2');
  const metaAfterRetry = JSON.parse(fs.readFileSync(path.join(W, '.launch', 'meta.json'), 'utf8'));
  assert.equal(metaAfterRetry.attempt_id, 'w2');

  // 3. Simulate w2 success & run chain-next.sh WITHOUT NAIA_WORK_LEDGER_DIR in env:
  // chain-next must pass --ledger-dir, --role, --card-id, --card-attempt-id AND --r2-findings to review-spawn!
  fs.writeFileSync(path.join(W, '.w-entered.json'), JSON.stringify({ attempt_id: 'w2' }));
  fs.writeFileSync(path.join(W, '.done'), 'exit 0 attempt=w2\n');
  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');
  const reviewer = path.join(dir, 'rev-pass.sh');
  fs.writeFileSync(reviewer, '#!/usr/bin/env bash\necho "verdict: PASS"\necho "- [IMPL_NOTE] clean"\n');
  fs.chmodSync(reviewer, 0o755);
  const chainOut = sh('chain-next.sh', [W], {
    NAIA_REVIEW_CMD: reviewer,
    NAIA_WORK_LEDGER_DIR: '',
    NAIA_REVIEWED_SHA: 'c'.repeat(40),
  });
  assert.match(chainOut, /result: done verdict=PASS/);

  // Canonical receipt MUST be published for (editor, card-prop-1, w2) with REAL origin_sha256 (NOT "unknown")!
  const rcptPath = path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-prop-1', 'w2'));
  assert.ok(fs.existsSync(rcptPath), 'canonical receipt must exist for updated attempt w2');
  const rcpt = JSON.parse(fs.readFileSync(rcptPath, 'utf8'));
  assert.equal(rcpt.schema, 2);
  assert.equal(rcpt.verdict, 'PASS');
  assert.equal(rcpt.attempt_id, 'w2');
  assert.equal(rcpt.origin_sha256, originVerified.origin_sha256);
  assert.notEqual(rcpt.origin_sha256, 'unknown');

  // Round 2 receipt must record r2_scope_checked: true (proving --r2-findings propagated live!).
  const r2Rcpt = JSON.parse(fs.readFileSync(path.join(dir, `rv-${workId}-g1-r2-a1`, '.receipt.json'), 'utf8'));
  assert.equal(r2Rcpt.r2_scope_checked, true);

  // 4. Fail closed if canonical card registration fails (ledgerDir path blocked by regular file).
  const blockerFile = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blockerFile, 'x');
  const regFail = shFails('new-task.sh', ['--brief', brief, '--work-root', path.join(dir, 'wroot-fail'), '--ledger-dir', blockerFile, '--dry-run'], {
    NAIA_WORK_LEDGER_DIR: '',
  });
  assert.equal(regFail.failed, true);
  assert.match(regFail.output, /LEDGER_CARD_REGISTER_FAILED/);

  // 5. Fail closed if review-spawn final PASS has missing ledger context (no role/card_id).
  const WNoCtx = path.join(dir, 'w-no-ctx');
  fs.mkdirSync(WNoCtx, { recursive: true });
  const noCtx = shFails('review-spawn.sh', [
    '--slug', 'w-no-ctx', '--gen', '1', '--round', '2', '--attempt', '1',
    '--work-root', dir, '--work-dir', WNoCtx, '--ledger-dir', ledgerDir,
    '--write-shared-receipt', '--reviewer-cmd', reviewer,
  ]);
  assert.equal(noCtx.failed, true);
  assert.match(noCtx.output, /RECEIPT_CONTEXT_MISSING/);
});

// ---------------------------------------------------------------------------
// R2-8: wired deterministic gates (check-deps + snapshot-freeze, diff policy,
// browser-ut-gate, and live r2-findings scope lock)
// ---------------------------------------------------------------------------

test('new-task.sh wires check-deps + snapshot-freeze for stage: impl and honors NAIA_PIPELINE_V2_CUTOVER_ISO (R2-8)', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const designDir = path.join(dir, 'w-design-dep');
  fs.mkdirSync(designDir, { recursive: true });
  const originSha = 'a'.repeat(64);
  fs.writeFileSync(path.join(designDir, '.origin-verified.json'), JSON.stringify({ origin_sha256: originSha }));
  fs.writeFileSync(path.join(designDir, 'SPEC.md'), 'design v1\n');
  fs.writeFileSync(path.join(designDir, 'RESULT.md'), 'result: done\n');
  const passFile = path.join(designDir, '.design-clean-pass.json');
  fs.writeFileSync(passFile, '{}');
  // Compute exact design_sha256 using pipeline-core helper via node.
  const designSha = execFileSync(process.execPath, [
    '-e',
    `import('./scripts/pipeline/pipeline-core.mjs').then(m => {
       const d = m.computeLiveDesignDigests(process.argv[1]);
       process.stdout.write(d.liveDesignSha256);
     })`,
    designDir,
  ], { cwd: path.resolve(HERE, '..', '..'), encoding: 'utf8' });
  fs.writeFileSync(path.join(designDir, '.latest-pass-pointer.json'), JSON.stringify({
    status: 'active',
    design_sha256: designSha,
    origin_sha256: originSha,
    pass_file: passFile,
  }));

  const implBrief = path.join(dir, 'impl.md');
  fs.writeFileSync(implBrief, [
    'format: v2',
    'stage: impl',
    'origin: internal',
    'origin_kind: internal',
    'role: editor',
    'card_id: card-impl-1',
    `design: w-design-dep`,
    `depends_on: w-design-dep`,
    'title: Impl from design',
  ].join('\n'));

  const okOut = sh('new-task.sh', ['--brief', implBrief, '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run']);
  const implId = /work_id=(\S+)/.exec(okOut)[1];
  const snapDir = path.join(dir, implId, 'design-snapshot');
  assert.ok(fs.existsSync(snapDir), 'design-snapshot must be created');
  assert.equal((fs.statSync(snapDir).mode & 0o777), 0o555, 'design-snapshot dir must be frozen 0555');
  assert.equal((fs.statSync(path.join(snapDir, 'SPEC.md')).mode & 0o777), 0o444, 'snapshot file must be frozen 0444');
  // Restore write bits for temp cleanup hygiene.
  fs.chmodSync(snapDir, 0o755);
  for (const f of fs.readdirSync(snapDir)) fs.chmodSync(path.join(snapDir, f), 0o644);

  // Mutate design doc after pass -> check-deps MUST fail closed and revoke pointer!
  fs.writeFileSync(path.join(designDir, 'SPEC.md'), 'design v2 TAMPERED\n');
  const implBrief2 = path.join(dir, 'impl2.md');
  fs.writeFileSync(implBrief2, [
    'format: v2',
    'stage: impl',
    'origin: internal',
    'role: editor',
    'card_id: card-impl-2',
    'design: w-design-dep',
    'depends_on: w-design-dep',
    'created_at: 2026-12-14T12:00:00Z',
  ].join('\n'));
  const failDep = shFails('new-task.sh', ['--brief', implBrief2, '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], {
    NAIA_PIPELINE_V2_CUTOVER_ISO: '2026-12-01T00:00:00Z',
  });
  assert.equal(failDep.failed, true);
  assert.match(failDep.output, /DEP_CHECK_FAILED/);
  const revokedPtr = JSON.parse(fs.readFileSync(path.join(designDir, '.latest-pass-pointer.json'), 'utf8'));
  assert.equal(revokedPtr.status, 'revoked');

  // Pre-cutover timestamp is exempt when NAIA_PIPELINE_V2_CUTOVER_ISO is later.
  const preBrief = path.join(dir, 'impl-pre.md');
  fs.writeFileSync(preBrief, [
    'format: v2',
    'stage: impl',
    'origin: internal',
    'role: editor',
    'card_id: card-impl-pre',
    'design: w-design-dep',
    'depends_on: w-design-dep',
    'created_at: 2026-01-01T00:00:00Z',
  ].join('\n'));
  const preOut = sh('new-task.sh', ['--brief', preBrief, '--work-root', dir, '--ledger-dir', ledgerDir, '--dry-run'], {
    NAIA_PIPELINE_V2_CUTOVER_ISO: '2026-12-01T00:00:00Z',
  });
  assert.match(preOut, /result: done/);
});

test('chain-next.sh wires diff policy, browser-ut-gate, and live r2-findings scope lock (R2-8)', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  const passReviewer = path.join(dir, 'rev-pass.sh');
  fs.writeFileSync(passReviewer, '#!/usr/bin/env bash\necho "verdict: PASS"\n');
  fs.chmodSync(passReviewer, 0o755);

  // 1. UI changed without browser UT evidence -> MUST FAIL CLOSED with NO shared PASS receipt!
  const WUi = path.join(dir, 'w-ui-1');
  fs.mkdirSync(path.join(WUi, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WUi, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-ui-1', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl', ui_changed: true,
  }));
  fs.writeFileSync(path.join(WUi, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WUi, 'out.log'), 'ok\n');
  const uiNoEv = shFails('chain-next.sh', [WUi], { NAIA_REVIEW_CMD: passReviewer });
  assert.equal(uiNoEv.failed, true);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-ui-1', 'w1'))), false);

  // 401 browser evidence -> MUST FAIL CLOSED!
  fs.writeFileSync(path.join(WUi, 'browser-ut-evidence.json'), JSON.stringify({
    statusCodes: [401], execLog: 'login failed', screenshots: ['s.png'],
  }));
  const ui401 = shFails('chain-next.sh', [WUi], { NAIA_REVIEW_CMD: passReviewer });
  assert.equal(ui401.failed, true);
  assert.equal(fs.existsSync(path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-ui-1', 'w1'))), false);

  // Valid logged-in browser evidence -> PASSES and publishes canonical receipt!
  fs.writeFileSync(path.join(WUi, 'browser-ut-evidence.json'), JSON.stringify({
    statusCodes: [200], execLog: 'logged in and verified UI', screenshots: ['ok.png'],
  }));
  const uiOk = sh('chain-next.sh', [WUi], { NAIA_REVIEW_CMD: passReviewer });
  assert.match(uiOk, /result: done verdict=PASS/);
  assert.ok(fs.existsSync(path.join(ledgerDir, 'receipts', 'editor', receiptKey('editor', 'card-ui-1', 'w1'))));
  const uiR2Rcpt = JSON.parse(fs.readFileSync(path.join(dir, 'rv-w-ui-1-g1-r2-a1', '.receipt.json'), 'utf8'));
  assert.equal(uiR2Rcpt.browser_ut_checked, true);

  // 2. Dirty git repo + stage: fix protected path -> chain-next fails closed before review!
  const repo = tmp();
  const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(repo, 'packages', 'server'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'server', 'app.ts'), 'export const a = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'packages', 'server', 'app.ts'), 'export const a = 2;\n');
  git(['add', '.']);
  git(['commit', '-m', 'touch server']);

  const WFix = path.join(dir, 'w-fix-prot');
  fs.mkdirSync(path.join(WFix, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WFix, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-fix-prot', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'fix', repo_dir: repo,
  }));
  fs.writeFileSync(path.join(WFix, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WFix, 'out.log'), 'ok\n');
  const fixProt = shFails('chain-next.sh', [WFix], { NAIA_REVIEW_CMD: passReviewer });
  assert.equal(fixProt.failed, true);
  assert.match(fixProt.output, /FIX_PROTECTED_PATH/);

  // Dirty workspace fails DIRTY_WORKSPACE!
  fs.writeFileSync(path.join(repo, 'dirty.tmp'), 'x\n');
  const WDirty = path.join(dir, 'w-dirty');
  fs.mkdirSync(path.join(WDirty, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WDirty, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-dirty', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl', repo_dir: repo,
  }));
  fs.writeFileSync(path.join(WDirty, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WDirty, 'out.log'), 'ok\n');
  const dirtyFail = shFails('chain-next.sh', [WDirty], { NAIA_REVIEW_CMD: passReviewer });
  assert.equal(dirtyFail.failed, true);
  assert.match(dirtyFail.output, /DIRTY_WORKSPACE/);

  // 3. Round 2 --r2-findings live scope lock: novel R2 BLOCKER not in R1 scope is demoted to PASS!
  const WR2 = path.join(dir, 'w-r2-scope');
  fs.mkdirSync(path.join(WR2, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WR2, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-r2-scope', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl',
  }));
  fs.writeFileSync(path.join(WR2, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WR2, 'out.log'), 'ok\n');
  const r2NovelReviewer = path.join(dir, 'rev-r2-novel.sh');
  fs.writeFileSync(r2NovelReviewer, [
    '#!/usr/bin/env bash',
    'if [[ "$2" == *-r1-* ]]; then',
    '  echo "verdict: PASS"',
    'else',
    '  echo "verdict: FAIL"',
    '  echo "- [BLOCKER] novel speculative issue not in r1"',
    'fi',
  ].join('\n'));
  fs.chmodSync(r2NovelReviewer, 0o755);
  const r2Demoted = sh('chain-next.sh', [WR2], { NAIA_REVIEW_CMD: r2NovelReviewer });
  assert.match(r2Demoted, /result: done verdict=PASS/);
  const r2ScopeRcpt = JSON.parse(fs.readFileSync(path.join(dir, 'rv-w-r2-scope-g1-r2-a1', '.receipt.json'), 'utf8'));
  assert.equal(r2ScopeRcpt.r2_scope_checked, true);
  assert.equal(r2ScopeRcpt.reason, 'r2_locked');
});

test('chain-next verdict FAIL writes .review-verdict-fail.json and sweep finalizes immediately without q2 retry', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const W = path.join(dir, 'w-editor-verdict-fail');
  fs.mkdirSync(path.join(W, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(W, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-vfail', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl',
  }));
  fs.writeFileSync(path.join(W, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(W, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(W, 'out.log'), 'ok\n');

  const failReviewer = path.join(dir, 'rev-fail.sh');
  fs.writeFileSync(failReviewer, '#!/usr/bin/env bash\necho "verdict: FAIL"\necho "- [BLOCKER] real defect"\n');
  fs.chmodSync(failReviewer, 0o755);

  const res = shFails('chain-next.sh', [W, '--attempt', 'q1'], { NAIA_REVIEW_CMD: failReviewer });
  assert.equal(res.failed, true);
  assert.match(res.output, /result: failed stage=r1 verdict=FAIL/);
  const marker = JSON.parse(fs.readFileSync(path.join(W, '.review-verdict-fail.json'), 'utf8'));
  assert.equal(marker.attempt_id, 'q1');
  assert.equal(marker.stage, 'r1');
  assert.equal(marker.reason, 'review_verdict_fail');

  // Sweep classify returns review_verdict_fail and sweep immediately finalizes with 0 retries (no q2)
  const stub = stubEnv(dir, {
    'naia-pipeline-w-w-editor-verdict-fail': 'not-found:inactive:',
    'naia-pipeline-q-w-editor-verdict-fail': 'loaded:failed:naia-pipeline attempt_id=q1 role=editor kind=q',
  });
  const cls = sh('new-task-v2-sweep.sh', ['classify', '--workdir', W, '--attempt', 'q1', '--kind', 'q', '--unit', 'naia-pipeline-q-w-editor-verdict-fail'], { SYSTEMCTL_STUB_FILE: stub });
  assert.equal(cls.trim(), 'state=FAILED reason=review_verdict_fail');

  fs.mkdirSync(path.join(dir, 'inbox-v2', 'started'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'started', 'w-editor-verdict-fail.json'), JSON.stringify({
    schema: 2, work_id: 'w-editor-verdict-fail', role: 'editor', card_id: 'card-vfail',
    ledger_dir: ledgerDir, stage: 'impl', work_dir: W, w_attempt: 'w1', q_attempt: 'q1', w_failures: 0, q_failures: 0,
  }));
  const swept = sh('new-task-v2-sweep.sh', ['sweep', '--work-root', dir, '--once'], {
    SYSTEMCTL_STUB_FILE: stub,
    NAIA_NO_SYSTEMD: '1',
    NAIA_WAKE_ROOT: path.join(dir, 'wake'),
  });
  assert.match(swept, /finalized=1/);
  const term = JSON.parse(fs.readFileSync(path.join(W, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(term.reason, 'review_verdict_fail');
  assert.equal(fs.existsSync(path.join(dir, 'inbox-v2', 'failed', 'w-editor-verdict-fail.json')), true);
  const envAfter = JSON.parse(fs.readFileSync(path.join(dir, 'inbox-v2', 'failed', 'w-editor-verdict-fail.json'), 'utf8'));
  assert.equal(envAfter.q_failures, 0, 'verdict FAIL must NOT burn q retries');
  assert.equal(envAfter.q_attempt, 'q1', 'must NOT bump to q2');
});

test('chain-next browser-ut gate failures write .review-verdict-fail.json and sweep finalizes without q2 retry; transient reviewer crash remains retryable', () => {
  const dir = tmp();
  const ledgerDir = path.join(dir, 'ledger');
  fs.mkdirSync(ledgerDir, { recursive: true });

  const passReviewer = path.join(dir, 'rev-pass.sh');
  fs.writeFileSync(passReviewer, '#!/usr/bin/env bash\necho "verdict: PASS"\n');
  fs.chmodSync(passReviewer, 0o755);

  const crashReviewer = path.join(dir, 'rev-crash.sh');
  fs.writeFileSync(crashReviewer, '#!/usr/bin/env bash\necho "temporary 503" >&2\nexit 1\n');
  fs.chmodSync(crashReviewer, 0o755);

  // Case 1: BROWSER_UT_EVIDENCE_MISSING -> writes deterministic fail marker & sweep finalizes on q1
  const WMiss = path.join(dir, 'w-editor-but-missing');
  fs.mkdirSync(path.join(WMiss, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WMiss, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-but-miss', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl', ui_changed: true,
  }));
  fs.writeFileSync(path.join(WMiss, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WMiss, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(WMiss, 'out.log'), 'ok\n');

  const missRes = shFails('chain-next.sh', [WMiss], { NAIA_REVIEW_CMD: passReviewer, NAIA_Q_ATTEMPT: 'q1' });
  assert.equal(missRes.failed, true);
  assert.match(missRes.output, /result: failed stage=r2 reason=BROWSER_UT_EVIDENCE_MISSING/);
  const missMarker = JSON.parse(fs.readFileSync(path.join(WMiss, '.review-verdict-fail.json'), 'utf8'));
  assert.equal(missMarker.attempt_id, 'q1');
  assert.equal(missMarker.stage, 'r2');
  assert.equal(missMarker.reason, 'browser_ut_evidence_missing');

  // Case 2: BROWSER_UT_GATE_FAILED (401 evidence) -> writes deterministic fail marker & sweep finalizes on q1 with 0 retries
  const WGate = path.join(dir, 'w-editor-but-gate');
  fs.mkdirSync(path.join(WGate, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WGate, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-but-gate', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl', ui_changed: true,
  }));
  fs.writeFileSync(path.join(WGate, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WGate, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(WGate, 'out.log'), 'ok\n');
  fs.writeFileSync(path.join(WGate, 'browser-ut-evidence.json'), JSON.stringify({
    statusCodes: [401], execLog: 'auth redirect', screenshots: ['a.png'],
  }));

  const gateRes = shFails('chain-next.sh', [WGate], { NAIA_REVIEW_CMD: passReviewer, NAIA_Q_ATTEMPT: 'q1' });
  assert.equal(gateRes.failed, true);
  assert.match(gateRes.output, /result: failed stage=r2 reason=BROWSER_UT_GATE_FAILED/);
  const gateMarker = JSON.parse(fs.readFileSync(path.join(WGate, '.review-verdict-fail.json'), 'utf8'));
  assert.equal(gateMarker.reason, 'browser_ut_gate_failed');

  const stub = stubEnv(dir, {
    'naia-pipeline-w-w-editor-but-gate': 'not-found:inactive:',
    'naia-pipeline-q-w-editor-but-gate': 'loaded:failed:naia-pipeline attempt_id=q1 role=editor kind=q',
  });
  const cls = sh('new-task-v2-sweep.sh', ['classify', '--workdir', WGate, '--attempt', 'q1', '--kind', 'q', '--unit', 'naia-pipeline-q-w-editor-but-gate'], { SYSTEMCTL_STUB_FILE: stub });
  assert.equal(cls.trim(), 'state=FAILED reason=browser_ut_gate_failed');

  fs.mkdirSync(path.join(dir, 'inbox-v2', 'started'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inbox-v2', 'started', 'w-editor-but-gate.json'), JSON.stringify({
    schema: 2, work_id: 'w-editor-but-gate', role: 'editor', card_id: 'card-but-gate',
    ledger_dir: ledgerDir, stage: 'impl', work_dir: WGate, w_attempt: 'w1', q_attempt: 'q1', w_failures: 0, q_failures: 0,
  }));
  const swept = sh('new-task-v2-sweep.sh', ['sweep', '--work-root', dir, '--once'], {
    SYSTEMCTL_STUB_FILE: stub,
    NAIA_NO_SYSTEMD: '1',
    NAIA_WAKE_ROOT: path.join(dir, 'wake'),
  });
  assert.match(swept, /finalized=1/);
  const term = JSON.parse(fs.readFileSync(path.join(WGate, '.pipeline-terminal.json'), 'utf8'));
  assert.equal(term.reason, 'browser_ut_gate_failed');
  const envAfter = JSON.parse(fs.readFileSync(path.join(dir, 'inbox-v2', 'failed', 'w-editor-but-gate.json'), 'utf8'));
  assert.equal(envAfter.q_failures, 0, 'browser_ut_gate_failed must NOT burn q retries');
  assert.equal(envAfter.q_attempt, 'q1', 'must NOT bump to q2');

  // Case 3: Transient reviewer nonzero exit must NOT write .review-verdict-fail.json (stays retryable)
  const WCrash = path.join(dir, 'w-editor-rev-crash');
  fs.mkdirSync(path.join(WCrash, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(WCrash, '.launch', 'meta.json'), JSON.stringify({
    schema: 2, role: 'editor', card_id: 'card-rev-crash', attempt_id: 'w1', ledger_dir: ledgerDir, stage: 'impl',
  }));
  fs.writeFileSync(path.join(WCrash, '.done'), 'exit 0 attempt=w1\n');
  fs.writeFileSync(path.join(WCrash, '.w-entered.json'), JSON.stringify({ attempt_id: 'w1' }));
  fs.writeFileSync(path.join(WCrash, 'out.log'), 'ok\n');

  const crashRes = shFails('chain-next.sh', [WCrash], { NAIA_REVIEW_CMD: crashReviewer, NAIA_Q_ATTEMPT: 'q1' });
  assert.equal(crashRes.failed, true);
  assert.equal(fs.existsSync(path.join(WCrash, '.review-verdict-fail.json')), false, 'transient reviewer crash must stay retryable');
});

// ---------------------------------------------------------------------------
// tier2.sh: config-driven picks, worker_steps fail-closed, cross-family check
// ---------------------------------------------------------------------------

test('tier2.sh picks from worker_steps, fails closed on unknown step, and enforces cross-family review', () => {
  const dir = tmp();
  const profile = path.join(dir, 'tier-profile.json');
  fs.writeFileSync(profile, JSON.stringify({
    worker_steps: {
      design: { candidates: ['worker-a'] },
    },
    tiers: { 2: { candidates: [
      { id: 'worker-a', cli: 'cli-a', model: 'm-a', effort: 'high', weight: 1, family: 'fam-a' },
      { id: 'reviewer-b', cli: 'cli-b', model: 'm-b', effort: 'high', weight: 1, family: 'fam-b' },
    ] } },
  }));
  const env = { TIER_PROFILE_FILE: profile, TIER_N: '2' };
  const names = sh('tier2.sh', ['names'], env).trim().split('\n').sort();
  assert.deepEqual(names, ['reviewer-b', 'worker-a']);
  assert.equal(sh('tier2.sh', ['pick', '--phase', 'design', '--mode', 'pinned', 'editor'], env).trim(), 'worker-a');
  // Unknown worker step MUST fail closed with exit 2 (never silently fall back to tiers).
  const unknownStep = shFails('tier2.sh', ['pick', '--phase', 'nonexistent', 'editor'], env);
  assert.equal(unknownStep.failed, true);
  assert.equal(unknownStep.status, 2);
  assert.match(unknownStep.output, /UNKNOWN_WORKER_STEP/);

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
