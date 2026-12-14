import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseBrief,
  parseVerdict,
  adjudicateDesignVerdict,
  checkR2Scope,
  reviewDirName,
  parseReviewDir,
  maxDesignRounds,
  evaluateDesignLoop,
  freezeSnapshot,
  sha256Hex,
  computeOriginSha256,
  fingerprintInternal,
  computeDesignSha256,
  checkDesignBinding,
  receiptKey,
  atomicTempName,
  atomicWriteJson,
  withLock,
  validateDeployRequest,
  sanitizeData,
  loadAliases,
  normalizeVerdictValue,
  ATOMIC_TEMP_MAX_BYTES,
} from './pipeline-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-core-'));

// ---------------------------------------------------------------------------
// Brief parsing: format v2, 4 stages, rejections
// ---------------------------------------------------------------------------

test('parseBrief accepts all four stages with required headers', () => {
  const base = 'format: v2\norigin: ax:123\nrole: editor\ncard_id: card-1\n';
  assert.equal(parseBrief(`${base}stage: design\nimportance: high\n`).ok, true);
  assert.equal(parseBrief(`${base}stage: impl\ndesign: origin-9\n`).ok, true);
  assert.equal(parseBrief(`${base}stage: fix\nanalysis: worked at 1.0, broke at 1.1\n`).ok, true);
  const deploy = parseBrief(
    `${base}stage: deploy\nenv: prod\ncommit: ${'a'.repeat(40)}\nsource_work: w-1\nrunner: main\nplan_id: p\nstep_id: s\napproval_code: c\n`,
  );
  assert.equal(deploy.ok, true);
  assert.equal(deploy.brief.commit, 'a'.repeat(40));
});

test('parseBrief rejects missing v2/stage/origin and stage extras', () => {
  assert.equal(parseBrief('stage: design\norigin: x\nimportance: normal\n').ok, false);
  assert.equal(parseBrief('format: v2\norigin: x\n').ok, false);
  assert.equal(parseBrief('format: v2\nstage: design\n').ok, false);
  assert.equal(parseBrief('format: v2\nstage: design\norigin: x\n').ok, false);
  assert.equal(parseBrief('format: v2\nstage: impl\norigin: x\n').ok, false);
  assert.equal(parseBrief('format: v2\nstage: fix\norigin: x\n').ok, false);
  const badCommit = parseBrief(
    'format: v2\nstage: deploy\norigin: x\nenv: prod\ncommit: short\nsource_work: w\nrunner: r\nplan_id: p\nstep_id: s\napproval_code: c\n',
  );
  assert.equal(badCommit.ok, false);
});

// ---------------------------------------------------------------------------
// Aliases: external JSON only, engine sources stay ASCII/English
// ---------------------------------------------------------------------------

test('localized aliases load ONLY from NAIA_PIPELINE_ALIASES_FILE', () => {
  const dir = tmp();
  const aliasPath = path.join(dir, 'aliases.json');
  // Korean strings below are written with escapes so sources stay ASCII.
  const aliases = {
    headers: { stage: ['\uB2E8\uACC4'], format: ['\uD615\uC2DD'] },
    verdict_pass: ['PASS'],
    verdict_fail: ['FAIL'],
    blocker: ['BLOCKER'],
    impl_note: ['IMPL_NOTE'],
  };
  fs.writeFileSync(aliasPath, JSON.stringify(aliases));
  const loaded = loadAliases(aliasPath);
  assert.deepEqual(loaded.headers.stage, ['\uB2E8\uACC4']);
  assert.equal(normalizeVerdictValue('PASS', loaded), 'PASS');
  // Without the file, only canonical English tokens are accepted.
  const empty = loadAliases(path.join(dir, 'missing.json'));
  assert.deepEqual(empty.verdict_pass, []);
  const brief = parseBrief('\uD615\uC2DD: v2\n\uB2E8\uACC4: design\norigin: x\nimportance: normal\n', { aliases: empty });
  assert.equal(brief.ok, false);
  const brief2 = parseBrief('\uD615\uC2DD: v2\n\uB2E8\uACC4: design\norigin: x\nimportance: normal\n', { aliases: loaded });
  assert.equal(brief2.ok, true);
  assert.equal(brief2.brief.stage, 'design');
});

test('engine sources are ASCII-only English (no hardcoded localized strings)', () => {
  for (const f of fs.readdirSync(HERE)) {
    if (f.endsWith('.test.mjs')) continue;
    const body = fs.readFileSync(path.join(HERE, f), 'utf8');
    assert.ok(!/[^\x00-\x7F]/.test(body), `${f} must be ASCII-only`);
  }
});

test('verdict alias spelling is honored when the alias file provides it', () => {
  const loaded = { headers: {}, verdict_pass: ['\uD615\uC2DD_PASS'], verdict_fail: [], blocker: [], impl_note: [] };
  assert.equal(normalizeVerdictValue('\uD615\uC2DD_PASS', loaded), 'PASS');
  assert.equal(normalizeVerdictValue('PASS', loaded), 'PASS');
});

// ---------------------------------------------------------------------------
// Verdict parsing + CEO loop-breaker 1 (BLOCKER / IMPL_NOTE split)
// ---------------------------------------------------------------------------

test('parseVerdict reads first-line verdict plus BLOCKER/IMPL_NOTE tags', () => {
  const parsed = parseVerdict('verdict: FAIL\n- [BLOCKER] breaks the deploy boundary\n- [IMPL_NOTE] rename a helper\n');
  assert.equal(parsed.verdict, 'FAIL');
  assert.equal(parsed.blockers.length, 1);
  assert.equal(parsed.implNotes.length, 1);
});

test('design FAIL requires a BLOCKER; zero BLOCKER becomes PASS with forwarding', () => {
  const onlyNotes = parseVerdict('verdict: FAIL\n- [IMPL_NOTE] reorder branches\n- [IMPL_NOTE] add a test\n');
  const adjudicated = adjudicateDesignVerdict(onlyNotes);
  assert.equal(adjudicated.verdict, 'PASS');
  assert.equal(adjudicated.forwardedNotes.length, 2);
  assert.equal(adjudicated.reason, 'no_blocker');
  const withBlocker = parseVerdict('verdict: FAIL\n- [BLOCKER] auth bypass\n- [IMPL_NOTE] rename\n');
  const adjudicated2 = adjudicateDesignVerdict(withBlocker);
  assert.equal(adjudicated2.verdict, 'FAIL');
  assert.equal(adjudicated2.blockers.length, 1);
  assert.equal(adjudicated2.forwardedNotes.length, 1);
});

test('design adjudication fails closed when the verdict is missing', () => {
  assert.equal(adjudicateDesignVerdict({ verdict: null, blockers: [], implNotes: [] }).verdict, 'FAIL');
});

// ---------------------------------------------------------------------------
// CEO loop-breaker 3: round-2 scope lock
// ---------------------------------------------------------------------------

test('r2 FAIL is limited to in-scope BLOCKERs; novelty is demoted', () => {
  const scoped = checkR2Scope({
    r1FixConsistent: true,
    findings: [
      { id: 'b1', severity: 'BLOCKER', inR1Scope: true },
      { id: 'b2', severity: 'BLOCKER', inR1Scope: false },
      { id: 'n1', severity: 'IMPL_NOTE', inR1Scope: false },
    ],
  });
  assert.equal(scoped.verdict, 'FAIL');
  assert.equal(scoped.blockers.length, 1);
  assert.equal(scoped.blockers[0].id, 'b1');
  assert.equal(scoped.demoted.length, 1);
  assert.equal(scoped.demoted[0].id, 'b2');

  const clean = checkR2Scope({
    r1FixConsistent: true,
    findings: [{ id: 'b9', severity: 'BLOCKER', inR1Scope: false }],
  });
  assert.equal(clean.verdict, 'PASS');
  assert.equal(clean.demoted.length, 1);

  const inconsistent = checkR2Scope({ r1FixConsistent: false, findings: [] });
  assert.equal(inconsistent.verdict, 'FAIL');
  const inconsistentWithBlocker = checkR2Scope({ r1FixConsistent: false, findings: [{ id: 'b3', severity: 'BLOCKER', inR1Scope: true }] });
  assert.deepEqual(inconsistentWithBlocker.blockers.map((f) => f.id), ['b3']);
});

// ---------------------------------------------------------------------------
// Review tracking: rv-*-g<gen>-r<1|2>-a<att>
// ---------------------------------------------------------------------------

test('review directory names round-trip deterministically', () => {
  assert.equal(reviewDirName('brief-x', 2, 1, 3), 'rv-brief-x-g2-r1-a3');
  assert.deepEqual(parseReviewDir('rv-brief-x-g2-r1-a3'), { slug: 'brief-x', generation: 2, round: 1, attempt: 3 });
  assert.equal(parseReviewDir('rv-brief-x-g2-r3-a1'), null);
  assert.equal(parseReviewDir('random-dir'), null);
});

test('MAX_DESIGN_ROUNDS defaults to 3 and honors NAIA_MAX_DESIGN_ROUNDS', () => {
  delete process.env.NAIA_MAX_DESIGN_ROUNDS;
  assert.equal(maxDesignRounds(), 3);
  process.env.NAIA_MAX_DESIGN_ROUNDS = '5';
  assert.equal(maxDesignRounds(), 5);
  process.env.NAIA_MAX_DESIGN_ROUNDS = 'nope';
  assert.equal(maxDesignRounds(), 3);
  delete process.env.NAIA_MAX_DESIGN_ROUNDS;
});

test('generation cap escalates with state design_loop_capped', () => {
  const capped = evaluateDesignLoop({ generation: 4, maxRounds: 3, implNotes: ['a', 'b'] });
  assert.equal(capped.decision, 'escalate');
  assert.equal(capped.state, 'design_loop_capped');
  assert.deepEqual(capped.forwardedNotes, ['a', 'b']);
  assert.match(capped.summary, /escalate to owner/);
  const ok = evaluateDesignLoop({ generation: 2, maxRounds: 3 });
  assert.equal(ok.decision, 'continue');
});

test('diminishing returns (<= 2 residuals twice) escalate without new rounds', () => {
  const capped = evaluateDesignLoop({ generation: 2, maxRounds: 3, recentResidualCounts: [2, 1] });
  assert.equal(capped.decision, 'escalate');
  assert.equal(capped.state, 'design_loop_capped');
  assert.equal(capped.reason, 'diminishing_returns');
  const active = evaluateDesignLoop({ generation: 2, maxRounds: 3, recentResidualCounts: [5, 1] });
  assert.equal(active.decision, 'continue');
});

test('freezeSnapshot locks the design snapshot read-only (0555/0444)', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), 'design');
  fs.writeFileSync(path.join(dir, 'sub', 'b.md'), 'more');
  const frozen = freezeSnapshot(dir);
  assert.equal(frozen.dirMode, 0o555);
  assert.equal((fs.statSync(dir).mode & 0o777), 0o555);
  assert.equal((fs.statSync(path.join(dir, 'a.md')).mode & 0o777), 0o444);
  fs.chmodSync(path.join(dir, 'a.md'), 0o644);
  fs.chmodSync(path.join(dir, 'sub', 'b.md'), 0o644);
  fs.chmodSync(path.join(dir, 'sub'), 0o755);
  fs.chmodSync(dir, 0o755);
});

// ---------------------------------------------------------------------------
// Hash bindings: design_sha256 / origin_sha256
// ---------------------------------------------------------------------------

test('unrelated code is outside the design hash; design edits revoke PASS', () => {
  const origin = computeOriginSha256('canonical origin doc');
  const design = computeDesignSha256({ originSha256: origin, designDocs: [{ relpath: 'd.md', bytes: 'v1' }], resultMd: 'result: done' });
  assert.equal(checkDesignBinding({
    storedDesignSha256: design, storedOriginSha256: origin,
    liveDesignSha256: design, liveOriginSha256: origin,
  }).status, 'active');
  const changed = computeDesignSha256({ originSha256: origin, designDocs: [{ relpath: 'd.md', bytes: 'v2' }], resultMd: 'result: done' });
  const revoked = checkDesignBinding({
    storedDesignSha256: design, storedOriginSha256: origin,
    liveDesignSha256: changed, liveOriginSha256: origin,
  });
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.reason, 'design_mutated_after_pass');
  const originMoved = checkDesignBinding({
    storedDesignSha256: design, storedOriginSha256: origin,
    liveDesignSha256: design, liveOriginSha256: '0'.repeat(64),
  });
  assert.equal(originMoved.reason, 'origin_mutated_after_pass');
});

test('internal fingerprint is hash-only and order-stable', () => {
  const a = fingerprintInternal({ rawBriefBytes: 'brief', basisFiles: [{ relpath: 'b.md', bytes: 'x' }, { relpath: 'a.md', bytes: 'y' }] });
  const b = fingerprintInternal({ rawBriefBytes: 'brief', basisFiles: [{ relpath: 'a.md', bytes: 'y' }, { relpath: 'b.md', bytes: 'x' }] });
  assert.equal(a.origin_sha256, b.origin_sha256);
  assert.equal(a.brief_raw_sha256.length, 64);
  const c = fingerprintInternal({ rawBriefBytes: 'brief-CHANGED', basisFiles: [{ relpath: 'a.md', bytes: 'y' }] });
  assert.notEqual(a.origin_sha256, c.origin_sha256);
  assert.equal(sha256Hex('abc').length, 64);
});

// ---------------------------------------------------------------------------
// Receipts: fixed-length rcpt-<sha24>.json, disjoint, short temps
// ---------------------------------------------------------------------------

test('receipt keys are 34B, disjoint per (role, card, attempt), temp-safe', () => {
  const longCard = `very-long-card-${'c'.repeat(256)}`;
  const k1 = receiptKey('editor', longCard, 'a1');
  const k2 = receiptKey('editor', longCard, 'a2');
  const k3 = receiptKey('reviewer', longCard, 'a1');
  for (const k of [k1, k2, k3]) {
    assert.equal(k.length, 34);
    assert.match(k, /^rcpt-[0-9a-f]{24}\.json$/);
  }
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);
  const temp = atomicTempName(`/tmp/ledger/receipts/editor/${k1}.json`);
  assert.ok(Buffer.byteLength(temp, 'utf8') <= ATOMIC_TEMP_MAX_BYTES);
  const dir = tmp();
  const p = path.join(dir, k1);
  atomicWriteJson(p, { role: 'editor' });
  assert.equal(fs.statSync(p).mode & 0o777, 0o660);
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')).role, 'editor');
});

test('withLock serializes writers and reports LOCK_BUSY on timeout', () => {
  const dir = tmp();
  const lock = path.join(dir, 'x.lock');
  const seen = withLock(lock, () => 42);
  assert.equal(seen, 42);
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  assert.throws(() => withLock(lock, () => 0, { timeoutMs: 120, pollMs: 10 }), (e) => e?.code === 'LOCK_BUSY');
  fs.rmdirSync(lock);
});

// ---------------------------------------------------------------------------
// Deploy validation: prod-only, commit-bound, approval-bound
// ---------------------------------------------------------------------------

const RUNNERS = { main: { allowed_env: 'prod', target: '/srv/app', cmd: ['/opt/deploy/bin/release'] } };
const COMMIT = 'b'.repeat(40);
const goodBrief = { env: 'prod', commit: COMMIT, runner: 'main', plan_id: 'p', step_id: 's', approval_code: 'c' };
const goodReceipt = { reviewed_sha: COMMIT, verdict_first_line: 'verdict: PASS' };
const goodApproval = { env: 'prod', runner: 'main', commit: COMMIT, plan_id: 'p', step_id: 's', approval_code: 'c' };

test('deploy gate dispatches prod only and rejects every mismatch first', () => {
  assert.equal(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval }).ok, true);
  assert.match(validateDeployRequest({ brief: { ...goodBrief, env: 'dev' }, runners: { main: { allowed_env: 'dev' } }, sourceReceipt: goodReceipt, approval: goodApproval }).code, /RUNNER_ENV_MISMATCH/);
  assert.match(validateDeployRequest({ brief: { ...goodBrief, runner: 'ghost' }, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval }).code, /RUNNER_NOT_REGISTERED/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: { reviewed_sha: 'c'.repeat(40) }, approval: goodApproval }).code, /SOURCE_COMMIT_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: null }).code, /approval_required/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: { ...goodApproval, commit: 'c'.repeat(40) } }).code, /APPROVAL_COMMIT_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: { reviewed_sha: COMMIT }, approval: goodApproval }).code, /SOURCE_NOT_PASS/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: { main: { ...RUNNERS.main, cmd: ['/usr/bin/id'] } }, sourceReceipt: goodReceipt, approval: goodApproval }).code, /INVALID_DEPLOY_RUNNER/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: { ...goodApproval, plan_id: 'wrong' } }).code, /APPROVAL_COMMIT_MISMATCH/);
});

// ---------------------------------------------------------------------------
// Redaction: zero secret bytes in artifacts
// ---------------------------------------------------------------------------

test('sanitizeData removes key-based secrets and scrubs free-text values', () => {
  const secretVal = 'test-proxy-secret-aaaabbbbccccdddd';
  const doc = {
    headers: { 'x-naia-proxy-secret': secretVal, other: 'keep' },
    body: `call with bearer ${secretVal} now`,
    nested: [{ token: secretVal }],
  };
  const clean = sanitizeData(doc, [secretVal]);
  const text = JSON.stringify(clean);
  assert.ok(!text.includes(secretVal), 'no secret bytes may survive');
  assert.ok(!text.includes('aaaabbbbccccdddd'), 'no secret fragment may survive');
  assert.equal(clean.headers.other, 'keep');
  assert.equal(clean.nested[0].token, '[REDACTED]');
});

test('sanitizeString removes inline proxy secret and api_key assignments', async () => {
  const { sanitizeString } = await import('./pipeline-core.mjs');
  const text = sanitizeString('x-naia-proxy-secret: abcdef123456 api_key=secret987654');
  assert.equal(text, 'x-naia-proxy-secret: [REDACTED] api_key=[REDACTED]');
});
