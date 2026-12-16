import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  checkDependencies,
  isAfterV2Cutover,
  evaluateDiffPolicy,
  upsertWorkLedgerCard,
  closeWorkLedgerCard,
  truncLedgerNote,
  receiptKey,
  writeVerifiedReceipt,
  atomicTempName,
  atomicWriteJson,
  withLock,
  inspectRunnerCommand,
  validateDeployRequest,
  verifyLiveDeployApproval,
  sanitizeData,
  sanitizeString,
  loadAliases,
  normalizeVerdictValue,
  buildReviewPrompt,
  createSpecBack,
  ATOMIC_TEMP_MAX_BYTES,
} from './pipeline-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_BIN = path.join(HERE, 'pipeline-core.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-core-'));

// ---------------------------------------------------------------------------
// Brief parsing: format v2, 4 stages, rejections
// ---------------------------------------------------------------------------

test('parseBrief accepts all four stages with required headers', () => {
  const base = 'format: v2\norigin: ax:123\nrole: editor\ncard_id: card-1\n';
  assert.equal(parseBrief(`${base}stage: design\nimportance: high\n`).ok, true);
  assert.equal(parseBrief(`${base}stage: impl\ndesign: origin-9\n`).ok, true);
  assert.equal(parseBrief(`${base}stage: fix\nanalysis: worked at 1.0, broke at 1.1\n`).ok, true);
  const deployProd = parseBrief(
    `${base}stage: deploy\nenv: prod\ncommit: ${'a'.repeat(40)}\nsource_work: w-1\nrunner: main\nplan_id: p\nstep_id: s\napproval_code: c\n`,
  );
  assert.equal(deployProd.ok, true);
  assert.equal(deployProd.brief.commit, 'a'.repeat(40));
  const deployDev = parseBrief(
    `${base}stage: deploy\nenv: dev\ncommit: ${'a'.repeat(40)}\nsource_work: w-1\nrunner: dev-main\n`,
  );
  assert.equal(deployDev.ok, true);
  assert.equal(deployDev.brief.env, 'dev');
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
// Hash bindings: design_sha256 / origin_sha256 / checkDependencies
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

test('checkDependencies revokes .latest-pass-pointer.json atomically on design mutation', () => {
  const dir = tmp();
  const passFile = path.join(dir, '.design-clean-pass.json');
  fs.writeFileSync(passFile, '{}');
  atomicWriteJson(path.join(dir, '.latest-pass-pointer.json'), {
    status: 'active',
    design_sha256: 'a'.repeat(64),
    origin_sha256: 'b'.repeat(64),
    pass_file: passFile,
  });
  assert.equal(checkDependencies({ designWorkDir: dir, liveDesignSha256: 'a'.repeat(64), liveOriginSha256: 'b'.repeat(64) }).ok, true);
  const res = checkDependencies({ designWorkDir: dir, liveDesignSha256: 'c'.repeat(64), liveOriginSha256: 'b'.repeat(64) });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'revoked');
  const updated = JSON.parse(fs.readFileSync(path.join(dir, '.latest-pass-pointer.json'), 'utf8'));
  assert.equal(updated.status, 'revoked');
  assert.equal(updated.reason, 'design_mutated_after_pass');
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
// Receipts: fixed-length rcpt-<sha24>.json, disjoint, short temps, schema 2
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

test('writeVerifiedReceipt writes canonical schema-2 PASS receipt and refuses FAIL', () => {
  const ledger = tmp();
  const res = writeVerifiedReceipt({
    ledgerDir: ledger,
    role: 'editor',
    cardId: 'card-42',
    attemptId: 'w1',
    reviewedSha: 'a'.repeat(40),
    originSha256: 'b'.repeat(64),
    scopeMode: 'full',
    verdict: 'PASS',
  });
  assert.equal(res.path, path.join(ledger, 'receipts', 'editor', receiptKey('editor', 'card-42', 'w1')));
  assert.equal(fs.statSync(res.path).mode & 0o777, 0o660);
  const saved = JSON.parse(fs.readFileSync(res.path, 'utf8'));
  assert.equal(saved.schema, 2);
  assert.equal(saved.verdict, 'PASS');
  assert.equal(saved.card_id, 'card-42');
  assert.equal(saved.attempt_id, 'w1');
  assert.ok(Date.parse(saved.verified_at) > 0);

  assert.throws(
    () => writeVerifiedReceipt({
      ledgerDir: ledger,
      role: 'editor',
      cardId: 'card-42',
      attemptId: 'w2',
      reviewedSha: 'a'.repeat(40),
      originSha256: 'b'.repeat(64),
      verdict: 'FAIL',
    }),
    (e) => e?.code === 'RECEIPT_NOT_PASS',
  );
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
// Deploy validation: dev+prod env binding, wrapper-proof runner check,
// canonical source_work receipt binding, live AX approval verification
// ---------------------------------------------------------------------------

const RUNNERS = {
  main: { allowed_env: 'prod', target: '/srv/app', cmd: ['/opt/deploy/bin/release'] },
  devapp: { allowed_env: 'dev', target: '/srv/dev', cmd: ['/opt/deploy/bin/release-dev'] },
};
const COMMIT = 'b'.repeat(40);
const goodBrief = { env: 'prod', commit: COMMIT, source_work: 'w-card-1', runner: 'main', plan_id: 'p', step_id: 's', approval_code: 'c' };
const goodReceipt = { schema: 2, card_id: 'w-card-1', reviewed_sha: COMMIT, verdict: 'PASS', verdict_first_line: 'verdict: PASS' };
const goodApproval = { env: 'prod', runner: 'main', commit: COMMIT, plan_id: 'p', step_id: 's', approval_code: 'c' };

test('deploy gate allows valid dev and prod deploys and rejects every mismatch/wrapper trick', () => {
  assert.equal(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval, liveApprovalVerified: true }).ok, true);
  // R2-2: env: prod MUST fail closed with APPROVAL_UNVERIFIED when liveApprovalVerified !== true.
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval }).code, /APPROVAL_UNVERIFIED/);
  // Spec P1-1.4: valid env: dev deploy passes without prod approval when runner allowed_env === 'dev'.
  assert.equal(validateDeployRequest({
    brief: { env: 'dev', commit: COMMIT, source_work: 'w-card-1', runner: 'devapp' },
    runners: RUNNERS,
    sourceReceipt: goodReceipt,
    approval: null,
  }).ok, true);
  // Env mismatch (dev brief against prod runner, or unknown env).
  assert.match(validateDeployRequest({ brief: { ...goodBrief, env: 'dev' }, runners: RUNNERS, sourceReceipt: goodReceipt, approval: null }).code, /RUNNER_ENV_MISMATCH/);
  assert.match(validateDeployRequest({ brief: { ...goodBrief, env: 'staging' }, runners: { main: { allowed_env: 'staging', cmd: ['/opt/deploy/bin/release'] } }, sourceReceipt: goodReceipt, approval: goodApproval, liveApprovalVerified: true }).code, /RUNNER_ENV_MISMATCH/);
  assert.match(validateDeployRequest({ brief: { ...goodBrief, runner: 'ghost' }, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval, liveApprovalVerified: true }).code, /RUNNER_NOT_REGISTERED/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: { ...goodReceipt, reviewed_sha: 'c'.repeat(40) }, approval: goodApproval, liveApprovalVerified: true }).code, /SOURCE_COMMIT_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: { ...goodReceipt, card_id: 'other-card' }, approval: goodApproval, liveApprovalVerified: true }).code, /SOURCE_WORK_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: { reviewed_sha: COMMIT, verdict_first_line: 'verdict: PASS' }, approval: goodApproval, liveApprovalVerified: true }).code, /SOURCE_WORK_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: { ...goodReceipt, verdict: 'FAIL' }, approval: goodApproval, liveApprovalVerified: true }).code, /SOURCE_NOT_PASS/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: null, liveApprovalVerified: true }).code, /approval_required/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: { ...goodApproval, commit: 'c'.repeat(40) }, liveApprovalVerified: true }).code, /APPROVAL_COMMIT_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: { ...goodApproval, plan_id: 'wrong' }, liveApprovalVerified: true }).code, /APPROVAL_COMMIT_MISMATCH/);
  assert.match(validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval, liveApprovalVerified: false }).code, /APPROVAL_STALE_OR_INVALIDATED/);

  // Wrapper tricks & allowlist enforcement.
  for (const badCmd of [
    ['/usr/bin/id'],
    ['sudo', '-n', '/bin/cat'],
    ['/usr/bin/env', 'true'],
    ['/usr/bin/env', 'FOO=1', '/bin/false'],
    ['nohup', 'printf', 'SUCCESS'],
    ['/bin/sh', '-c', 'echo SUCCESS'],
  ]) {
    assert.equal(inspectRunnerCommand(badCmd).ok, false, `must reject ${badCmd.join(' ')}`);
    assert.match(
      validateDeployRequest({ brief: goodBrief, runners: { main: { ...RUNNERS.main, cmd: badCmd } }, sourceReceipt: goodReceipt, approval: goodApproval, liveApprovalVerified: true }).code,
      /INVALID_DEPLOY_RUNNER/,
    );
  }
  assert.match(
    validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval, allowedRunners: ['other-runner'], liveApprovalVerified: true }).code,
    /RUNNER_NOT_ALLOWED/,
  );
  assert.equal(
    validateDeployRequest({ brief: goodBrief, runners: RUNNERS, sourceReceipt: goodReceipt, approval: goodApproval, allowedRunners: ['main'], liveApprovalVerified: true }).ok,
    true,
  );
});

test('verifyLiveDeployApproval validates live AX form and rejects edited/deleted/mismatched forms', async () => {
  const body = `Deploy prod plan p step s commit ${COMMIT}`;
  const validForm = {
    id: 'msg-form-1',
    body,
    deleted_at: null,
    edited_at: null,
    edit_version: 0,
    approval: {
      status: 'approved',
      plan_code: 'p',
      step_code: 's',
      approved_body_sha256: sha256Hex(body),
      decision_method: 'code',
      decision_message_id: 'msg-dec-1',
    },
  };
  const validDecision = { id: 'msg-dec-1', body: 'p s', deleted_at: null, edited_at: null, edit_version: 0 };

  const ok = await verifyLiveDeployApproval({
    apiBase: 'https://ax.test/api',
    token: 'tok',
    brief: goodBrief,
    approval: { ...goodApproval, form_message_id: 'msg-form-1' },
    fetchImpl: async (url, opts) => {
      assert.equal(opts.headers['x-ax-agent-token'], 'tok');
      if (String(url).endsWith('/messages/msg-form-1')) return { ok: true, json: async () => validForm };
      if (String(url).endsWith('/messages/msg-dec-1')) return { ok: true, json: async () => validDecision };
      return { ok: false, status: 404 };
    },
  });
  assert.equal(ok.ok, true);

  const edited = await verifyLiveDeployApproval({
    apiBase: 'https://ax.test/api',
    token: 'tok',
    brief: goodBrief,
    approval: { ...goodApproval, form_message_id: 'msg-form-1' },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ...validForm, edit_version: 1 }) }),
  });
  assert.equal(edited.ok, false);
  assert.match(edited.code, /APPROVAL_STALE_OR_INVALIDATED/);

  const missingFormId = await verifyLiveDeployApproval({
    apiBase: 'https://ax.test/api',
    token: 'tok',
    brief: goodBrief,
    approval: goodApproval,
    fetchImpl: async () => ({ ok: true, json: async () => validForm }),
  });
  assert.equal(missingFormId.ok, false);
  assert.match(missingFormId.code, /APPROVAL_UNVERIFIED/);
});

// ---------------------------------------------------------------------------
// Redaction: zero secret bytes in artifacts
// ---------------------------------------------------------------------------

test('sanitizeData removes key-based secrets and scrubs free-text values', () => {
  const secretVal = 'test-proxy-secret-aaaabbbbccccdddd';
  const doc = {
    headers: { 'x-naia-proxy-secret': secretVal, 'x-ax-agent-token': 'agt-secret-9999', other: 'keep' },
    body: `call with bearer ${secretVal} now`,
    nested: [{ token: secretVal }],
  };
  const clean = sanitizeData(doc, [secretVal]);
  const text = JSON.stringify(clean);
  assert.ok(!text.includes(secretVal), 'no secret bytes may survive');
  assert.ok(!text.includes('aaaabbbbccccdddd'), 'no secret fragment may survive');
  assert.ok(!text.includes('agt-secret-9999'), 'x-ax-agent-token must be redacted');
  assert.equal(clean.headers.other, 'keep');
  assert.equal(clean.nested[0].token, '[REDACTED]');
});

test('sanitizeString removes inline proxy secret, api_key, password, secret, token, auth, and cookie headers', () => {
  assert.equal(
    sanitizeString('x-naia-proxy-secret: abcdef123456 api_key=secret987654'),
    'x-naia-proxy-secret: [REDACTED] api_key=[REDACTED]',
  );
  const sample = [
    'password=myPass123 secret=topSecret456 token=tokValue789',
    'x-ax-agent-token: agt-secret-1111',
    'authorization: Bearer eyJhbGciOiJIUzI1NiJ9',
    'cookie: sid=xyz123; csrf=abc456',
  ].join('\n');
  const clean = sanitizeString(sample);
  for (const leak of ['myPass123', 'topSecret456', 'tokValue789', 'agt-secret-1111', 'eyJhbGciOiJIUzI1NiJ9', 'xyz123', 'abc456']) {
    assert.ok(!clean.includes(leak), `leaked ${leak} in ${clean}`);
  }
});

// ---------------------------------------------------------------------------
// CLI entrypoint subcommands
// ---------------------------------------------------------------------------

test('pipeline-core.mjs CLI exposes all core subcommands cleanly', () => {
  const dir = tmp();
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, 'format: v2\nstage: design\norigin: ax:1\nimportance: normal\npassword=leak12345\n');
  const parsed = JSON.parse(execFileSync(process.execPath, [CORE_BIN, 'parse-brief', '--file', briefPath], { encoding: 'utf8' }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.brief.stage, 'design');

  const sanOut = path.join(dir, 'san.md');
  execFileSync(process.execPath, [CORE_BIN, 'sanitize', '--in', briefPath, '--out', sanOut]);
  assert.ok(!fs.readFileSync(sanOut, 'utf8').includes('leak12345'));

  const revPath = path.join(dir, 'rev.md');
  fs.writeFileSync(revPath, 'verdict: FAIL\n- [IMPL_NOTE] tidy variable name\n');
  const v = JSON.parse(execFileSync(process.execPath, [CORE_BIN, 'verdict', '--file', revPath], { encoding: 'utf8' }));
  assert.equal(v.verdict, 'FAIL');
  const adj = JSON.parse(execFileSync(process.execPath, [CORE_BIN, 'adjudicate-design', '--file', revPath], { encoding: 'utf8' }));
  assert.equal(adj.verdict, 'PASS');

  const r2Path = path.join(dir, 'r2.json');
  fs.writeFileSync(r2Path, JSON.stringify({ r1FixConsistent: true, findings: [{ id: 'f1', severity: 'BLOCKER', inR1Scope: false }] }));
  const r2 = JSON.parse(execFileSync(process.execPath, [CORE_BIN, 'check-r2-scope', '--file', r2Path], { encoding: 'utf8' }));
  assert.equal(r2.verdict, 'PASS');

  const loop = JSON.parse(execFileSync(process.execPath, [CORE_BIN, 'evaluate-design-loop', '--gen', '4', '--max-rounds', '3'], { encoding: 'utf8' }));
  assert.equal(loop.decision, 'escalate');

  const ledger = path.join(dir, 'ledger');
  const rcpt = JSON.parse(execFileSync(process.execPath, [
    CORE_BIN, 'write-receipt',
    '--ledger-dir', ledger,
    '--role', 'editor',
    '--card-id', 'c-1',
    '--attempt-id', 'w1',
    '--reviewed-sha', 'a'.repeat(40),
    '--origin-sha256', 'b'.repeat(64),
  ], { encoding: 'utf8' }));
  assert.equal(rcpt.ok, true);
  assert.ok(fs.existsSync(rcpt.path));

  const snap = path.join(dir, 'snap');
  fs.mkdirSync(snap);
  fs.writeFileSync(path.join(snap, 'doc.md'), 'frozen');
  const frz = JSON.parse(execFileSync(process.execPath, [CORE_BIN, 'snapshot-freeze', '--dir', snap], { encoding: 'utf8' }));
  assert.equal(frz.dirMode, 0o555);
  fs.chmodSync(snap, 0o755);
  fs.chmodSync(path.join(snap, 'doc.md'), 0o644);
});

// ---------------------------------------------------------------------------
// R2-1: upsertWorkLedgerCard schema + shared lock + core & ledger.mjs compat
// ---------------------------------------------------------------------------

test('upsertWorkLedgerCard uses shared .lock and writes schema accepted by both ledger.mjs and @naia-adk/core loadWorkLedgers (R2-1)', async () => {
  const { validateLedger } = await import('../work-ledger/ledger.mjs');
  const root = tmp();
  const ledgerDir = path.join(root, '.agents', 'work', 'ledger');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'work-ledger.json'), JSON.stringify({
    version: 1,
    roles: [{ role: 'alpha', report: { every_min: 30, channel: '' } }],
  }));

  // 1. Initialize missing alpha.json via upsertWorkLedgerCard.
  const first = await upsertWorkLedgerCard({
    ledgerDir,
    role: 'alpha',
    cardId: 'card-r2-1',
    attemptId: 'w1',
    title: 'Pipeline task card',
    stage: 'impl',
    workId: 'w-alpha-work-0001',
    workDir: path.join(root, 'w-alpha-work-0001'),
  });
  const ledgerFile = path.join(ledgerDir, 'alpha.json');
  assert.equal(first.ledgerPath, ledgerFile);
  assert.ok(fs.existsSync(`${ledgerFile}.lock`), 'must use shared ${ledgerPath}.lock');
  assert.equal(fs.existsSync(`${ledgerFile}.pipeline.lock`), false, 'must NOT create .pipeline.lock');

  const raw1 = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  assert.equal(raw1.version, 1);
  assert.equal(raw1.role, 'alpha');
  assert.equal(typeof raw1.report, 'object');
  assert.equal(raw1.items.length, 1);
  assert.equal(raw1.items[0].schedule_type, 'undecided');
  assert.equal(raw1.items[0].due, null);
  assert.equal(raw1.items[0].card_kind, 'task_worker');
  assert.equal(raw1.items[0].require_review, true);
  assert.equal(raw1.items[0].current_attempt_id, 'w1');
  assert.equal(raw1.items[0].status, 'in_progress');
  assert.ok(Date.parse(raw1.items[0].created_at) > 0);
  assert.ok(Date.parse(raw1.items[0].updated_at) > 0);

  // Verify ledger.mjs validateLedger accepts it with 0 errors.
  assert.doesNotThrow(() => validateLedger(raw1, 'alpha'));

  // Verify @naia-adk/core loadWorkLedgers accepts it with 0 warnings.
  const repoRoot = path.resolve(HERE, '..', '..');
  const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
  const coreOut = execFileSync(tsxBin, [
    '-e',
    `import { loadWorkLedgers } from './packages/core/src/work-ledger.ts';
     (async () => {
       const res = await loadWorkLedgers(process.argv[1], { env: { NAIA_WORK_LEDGER_DIR: process.argv[2] } });
       console.log(JSON.stringify({ warnings: res.warnings, items: res.items.map(i => ({ id: i.id, status: i.status, scheduleType: i.scheduleType })) }));
     })();`,
    root,
    ledgerDir,
  ], { cwd: repoRoot, encoding: 'utf8' });
  const loaded1 = JSON.parse(coreOut);
  assert.deepEqual(loaded1.warnings, [], 'loadWorkLedgers must report 0 warnings');
  assert.equal(loaded1.items.length, 1);
  assert.equal(loaded1.items[0].id, 'card-r2-1');
  assert.equal(loaded1.items[0].status, 'in_progress');
  assert.equal(loaded1.items[0].scheduleType, 'undecided');

  // 2. Update existing valid ledger (bump attempt to w2) and re-validate both consumers.
  await upsertWorkLedgerCard({
    ledgerDir,
    role: 'alpha',
    cardId: 'card-r2-1',
    attemptId: 'w2',
    stage: 'impl',
  });
  const raw2 = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  assert.equal(raw2.items[0].current_attempt_id, 'w2');
  assert.doesNotThrow(() => validateLedger(raw2, 'alpha'));

  const coreOut2 = execFileSync(tsxBin, [
    '-e',
    `import { loadWorkLedgers } from './packages/core/src/work-ledger.ts';
     (async () => {
       const res = await loadWorkLedgers(process.argv[1], { env: { NAIA_WORK_LEDGER_DIR: process.argv[2] } });
       console.log(JSON.stringify({ warnings: res.warnings, count: res.items.length }));
     })();`,
    root,
    ledgerDir,
  ], { cwd: repoRoot, encoding: 'utf8' });
  const loaded2 = JSON.parse(coreOut2);
  assert.deepEqual(loaded2.warnings, []);
  assert.equal(loaded2.count, 1);
});

// ---------------------------------------------------------------------------
// Ledger close + note: upsert --note (300 chars), close-ledger-card done/dropped
// ---------------------------------------------------------------------------

test('upsert stores truncated note and close-ledger-card closes done/dropped (ledger-close)', async () => {
  const { validateLedger } = await import('../work-ledger/ledger.mjs');
  const ledgerDir = tmp();
  const longNote = `n: ${'x'.repeat(500)}`;
  assert.equal(truncLedgerNote(longNote).length, 300);
  assert.equal(truncLedgerNote('  hi  '), 'hi');

  await upsertWorkLedgerCard({
    ledgerDir, role: 'editor', cardId: 'card-note-1', note: longNote,
  });
  const ledgerFile = path.join(ledgerDir, 'editor.json');
  let raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  assert.equal(raw.items[0].note.length, 300);
  assert.doesNotThrow(() => validateLedger(raw, 'editor'));

  // Re-upsert without a note keeps the existing note.
  await upsertWorkLedgerCard({ ledgerDir, role: 'editor', cardId: 'card-note-1', attemptId: 'w2' });
  raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  assert.equal(raw.items[0].note.length, 300);

  // CLI close as done records closed_at and keeps the note.
  const doneOut = JSON.parse(execFileSync(process.execPath, [
    CORE_BIN, 'close-ledger-card',
    '--ledger-dir', ledgerDir, '--role', 'editor', '--card-id', 'card-note-1',
    '--status', 'done', '--work-dir', '/tmp/w-1',
  ], { encoding: 'utf8' }));
  assert.equal(doneOut.ok, true);
  assert.equal(doneOut.card.status, 'done');
  assert.ok(Date.parse(doneOut.card.closed_at) > 0);
  raw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  assert.equal(raw.items[0].status, 'done');
  assert.doesNotThrow(() => validateLedger(raw, 'editor'));

  // CLI close as dropped records the reason; bad status fails closed.
  await upsertWorkLedgerCard({ ledgerDir, role: 'editor', cardId: 'card-note-2' });
  const dropOut = JSON.parse(execFileSync(process.execPath, [
    CORE_BIN, 'close-ledger-card',
    '--ledger-dir', ledgerDir, '--role', 'editor', '--card-id', 'card-note-2',
    '--status', 'dropped', '--reason', 'w_retry_exhausted',
  ], { encoding: 'utf8' }));
  assert.equal(dropOut.card.status, 'dropped');
  assert.equal(dropOut.card.close_reason, 'w_retry_exhausted');
  assert.throws(() => execFileSync(process.execPath, [
    CORE_BIN, 'close-ledger-card',
    '--ledger-dir', ledgerDir, '--role', 'editor', '--card-id', 'card-note-2',
    '--status', 'bogus',
  ], { encoding: 'utf8' }));
  await assert.rejects(
    closeWorkLedgerCard({ ledgerDir, role: 'editor', cardId: 'card-missing', status: 'done' }),
    (e) => e?.code === 'LEDGER_CARD_NOT_FOUND',
  );
});

// ---------------------------------------------------------------------------
// R2-8: evaluateDiffPolicy (dirty, --no-renames, fix <=3 & protected, impl >=8)
// ---------------------------------------------------------------------------

test('evaluateDiffPolicy enforces dirty workspace, --no-renames, fix limits/protected paths, and impl >=8 upgrade (R2-8)', () => {
  // Pure mode checks.
  assert.equal(evaluateDiffPolicy({ stage: 'impl', dirty: true, changedFiles: ['a.js'] }).code, 'DIRTY_WORKSPACE');
  assert.equal(evaluateDiffPolicy({ stage: 'fix', changedFiles: ['a.js', 'b.js', 'c.js', 'd.js'] }).code, 'FIX_SCOPE_EXCEEDED');
  assert.equal(evaluateDiffPolicy({ stage: 'fix', changedFiles: ['packages/server/src/x.ts'] }).code, 'FIX_PROTECTED_PATH');
  assert.equal(evaluateDiffPolicy({ stage: 'fix', changedFiles: ['docs/a.md', 'docs/b.md'] }).ok, true);

  const eight = Array.from({ length: 8 }, (_, i) => `src/f${i}.js`);
  const upg = evaluateDiffPolicy({ stage: 'impl', changedFiles: eight });
  assert.equal(upg.ok, true);
  assert.equal(upg.upgraded, true);
  assert.ok(upg.upgradeReasons.includes('impl_files_gte_8'));

  // Cutover helper.
  assert.equal(isAfterV2Cutover('2026-01-01T00:00:00Z', { NAIA_PIPELINE_V2_CUTOVER_ISO: '2026-06-01T00:00:00Z' }), false);
  assert.equal(isAfterV2Cutover('2026-07-01T00:00:00Z', { NAIA_PIPELINE_V2_CUTOVER_ISO: '2026-06-01T00:00:00Z' }), true);

  // Live git repo: verify --no-renames catches renaming a protected file in stage: fix,
  // and dirty working tree triggers DIRTY_WORKSPACE.
  const repo = tmp();
  const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(repo, 'packages', 'server'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'server', 'secret.ts'), 'export const x = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  // Rename protected file to an innocent path: --no-renames MUST still report packages/server/secret.ts!
  git(['mv', 'packages/server/secret.ts', 'notes.txt']);
  git(['commit', '-m', 'rename']);
  const renameCheck = evaluateDiffPolicy({ repoDir: repo, baseRef: 'HEAD~1', stage: 'fix' });
  assert.equal(renameCheck.ok, false);
  assert.equal(renameCheck.code, 'FIX_PROTECTED_PATH');
  assert.ok(renameCheck.protectedHits.includes('packages/server/secret.ts'));

  // Dirty workspace MUST fail DIRTY_WORKSPACE.
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'dirty\n');
  const dirtyCheck = evaluateDiffPolicy({ repoDir: repo, stage: 'impl' });
  assert.equal(dirtyCheck.ok, false);
  assert.equal(dirtyCheck.code, 'DIRTY_WORKSPACE');
});

// ---------------------------------------------------------------------------
// Stage B2: Blind Adversarial Review Mode + failures/ & Spec-back
// ---------------------------------------------------------------------------

test('parseBrief validates optional review_mode header and defaults to standard', () => {
  const def = parseBrief('format: v2\nstage: design\nimportance: normal\norigin: internal:t1\n\nBody\n');
  assert.equal(def.ok, true);
  assert.equal(def.brief.review_mode, 'standard');

  const blind = parseBrief('format: v2\nstage: impl\ndesign: d1\norigin: internal:t2\nreview_mode: blind\n\nBody\n');
  assert.equal(blind.ok, true);
  assert.equal(blind.brief.review_mode, 'blind');

  const bad = parseBrief('format: v2\nstage: design\nimportance: normal\norigin: internal:t3\nreview_mode: bogus\n\nBody\n');
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /review_mode/);
});

test('blind review mode withholds RESULT.md while standard mode includes it (unit + review-spawn.sh + new-task.sh)', () => {
  const root = tmp();
  const ledgerDir = path.join(root, 'ledger');
  const briefPath = path.join(root, 'blind-brief.md');
  fs.writeFileSync(briefPath, [
    'format: v2',
    'stage: design',
    'importance: normal',
    'origin: internal:blind-check-1',
    'role: alpha',
    'card_id: card-blind-1',
    'review_mode: blind',
    '',
    'Original user requirement: implement deterministic timeline.',
    '',
  ].join('\n'));

  // 1. new-task.sh persists review_mode: "blind" into .launch/meta.json
  const ntOut = execFileSync(path.join(HERE, 'new-task.sh'), [
    '--brief', briefPath,
    '--work-root', root,
    '--ledger-dir', ledgerDir,
    '--dry-run',
  ], { encoding: 'utf8', env: { ...process.env, NAIA_NO_SYSTEMD: '1' } });
  const workIdMatch = ntOut.match(/work_id=(\S+)/);
  assert.ok(workIdMatch, `expected work_id in new-task.sh output: ${ntOut}`);
  const workDir = path.join(root, workIdMatch[1]);
  const meta = JSON.parse(fs.readFileSync(path.join(workDir, '.launch', 'meta.json'), 'utf8'));
  assert.equal(meta.review_mode, 'blind');

  // Seed ORIGIN.md, ORIGIN-FULL.md, test.log, and RESULT.md with a unique sentinel.
  const builderSentinel = 'BUILDER_SELF_SUMMARY_SENTINEL_DO_NOT_LEAK_IN_BLIND_MODE';
  fs.writeFileSync(path.join(workDir, 'ORIGIN.md'), 'ORIGIN_SPEC_SENTINEL: must satisfy ACL\n');
  fs.writeFileSync(path.join(workDir, 'ORIGIN-FULL.md'), 'ORIGIN_FULL_SENTINEL: full thread context\n');
  fs.writeFileSync(path.join(workDir, 'test.log'), 'RAW_TEST_LOG_SENTINEL: 12 passed, 0 failed\n');
  fs.writeFileSync(path.join(workDir, 'RESULT.md'), `result: done\n\n${builderSentinel}\n`);

  // 2. Unit check on buildReviewPrompt: blind withholds RESULT.md; standard includes it.
  // Quota diet: ORIGIN-FULL.md is NOT inlined by default (on-disk reference only).
  const blindPrompt = buildReviewPrompt({ workDir, slug: 's1', gen: 1, round: 1, attempt: 1, reviewMode: 'blind' });
  assert.match(blindPrompt, /Review mode: BLIND \(builder RESULT\.md intentionally withheld; judge solely from ORIGIN, diff, and raw test evidence\)/);
  assert.match(blindPrompt, /ORIGIN_SPEC_SENTINEL/);
  assert.match(blindPrompt, /RAW_TEST_LOG_SENTINEL/);
  assert.equal(blindPrompt.includes(builderSentinel), false, 'blind mode MUST withhold RESULT.md content');
  assert.equal(blindPrompt.includes('ORIGIN_FULL_SENTINEL'), false, 'default prompt MUST NOT inline ORIGIN-FULL.md');
  assert.match(blindPrompt, /Full channel history on disk: .*ORIGIN-FULL\.md/);

  const stdPrompt = buildReviewPrompt({ workDir, slug: 's1', gen: 1, round: 1, attempt: 1, reviewMode: 'standard' });
  assert.match(stdPrompt, /Review mode: STANDARD/);
  assert.match(stdPrompt, /ORIGIN_SPEC_SENTINEL/);
  assert.equal(stdPrompt.includes(builderSentinel), true, 'standard mode MUST include RESULT.md content');
  assert.equal(stdPrompt.includes('ORIGIN_FULL_SENTINEL'), false, 'default prompt MUST NOT inline ORIGIN-FULL.md');
  assert.match(stdPrompt, /Full channel history on disk: .*ORIGIN-FULL\.md/);

  // 2b. Opt-in NAIA_REVIEW_INLINE_ORIGIN_FULL=1 restores full inline context.
  process.env.NAIA_REVIEW_INLINE_ORIGIN_FULL = '1';
  try {
    const inlineBlind = buildReviewPrompt({ workDir, slug: 's1', gen: 1, round: 1, attempt: 1, reviewMode: 'blind' });
    assert.match(inlineBlind, /ORIGIN_FULL_SENTINEL/);
    assert.equal(inlineBlind.includes('Full channel history on disk:'), false);
    const inlineStd = buildReviewPrompt({ workDir, slug: 's1', gen: 1, round: 1, attempt: 1, reviewMode: 'standard' });
    assert.match(inlineStd, /ORIGIN_FULL_SENTINEL/);
  } finally {
    delete process.env.NAIA_REVIEW_INLINE_ORIGIN_FULL;
  }

  // 2c. Inline ORIGIN.md is capped at 6144 bytes by default (env override respected).
  const bigOriginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-bigorigin-'));
  fs.writeFileSync(path.join(bigOriginDir, 'ORIGIN.md'), `SENTINEL_HEAD\n${'z'.repeat(9000)}\nSENTINEL_TAIL\n`);
  const cappedPrompt = buildReviewPrompt({ workDir: bigOriginDir, slug: 's1', gen: 1, round: 1, attempt: 1, reviewMode: 'standard' });
  assert.match(cappedPrompt, /SENTINEL_HEAD/);
  assert.equal(cappedPrompt.includes('SENTINEL_TAIL'), false, 'ORIGIN.md beyond 6144 bytes MUST be cut');
  process.env.NAIA_REVIEW_ORIGIN_MAX_BYTES = '20000';
  try {
    const widePrompt = buildReviewPrompt({ workDir: bigOriginDir, slug: 's1', gen: 1, round: 1, attempt: 1, reviewMode: 'standard' });
    assert.match(widePrompt, /SENTINEL_TAIL/);
  } finally {
    delete process.env.NAIA_REVIEW_ORIGIN_MAX_BYTES;
  }

  // 3. End-to-end review-spawn.sh: inherits review_mode=blind from meta.json AND supports --blind CLI flag.
  const fakeReviewer = path.join(root, 'fake-reviewer.sh');
  fs.writeFileSync(fakeReviewer, '#!/usr/bin/env bash\necho "verdict: PASS"\n', { mode: 0o755 });

  execFileSync(path.join(HERE, 'review-spawn.sh'), [
    '--slug', 'blind-meta',
    '--gen', '1',
    '--round', '1',
    '--attempt', '1',
    '--work-root', root,
    '--work-dir', workDir,
    '--reviewer-cmd', fakeReviewer,
  ], { encoding: 'utf8' });

  const rvBlindDir = path.join(root, 'rv-blind-meta-g1-r1-a1');
  const rvBlindPrompt = fs.readFileSync(path.join(rvBlindDir, 'review-prompt.md'), 'utf8');
  assert.match(rvBlindPrompt, /Review mode: BLIND \(builder RESULT\.md intentionally withheld; judge solely from ORIGIN, diff, and raw test evidence\)/);
  assert.equal(rvBlindPrompt.includes(builderSentinel), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(rvBlindDir, '.receipt.json'), 'utf8')).review_mode, 'blind');

  // Override meta.json to standard, then test both standard and explicit --blind CLI override.
  meta.review_mode = 'standard';
  fs.writeFileSync(path.join(workDir, '.launch', 'meta.json'), JSON.stringify(meta, null, 2));

  execFileSync(path.join(HERE, 'review-spawn.sh'), [
    '--slug', 'std-run',
    '--gen', '1',
    '--round', '1',
    '--attempt', '1',
    '--work-root', root,
    '--work-dir', workDir,
    '--reviewer-cmd', fakeReviewer,
  ], { encoding: 'utf8' });
  const rvStdPrompt = fs.readFileSync(path.join(root, 'rv-std-run-g1-r1-a1', 'review-prompt.md'), 'utf8');
  assert.equal(rvStdPrompt.includes(builderSentinel), true);

  execFileSync(path.join(HERE, 'review-spawn.sh'), [
    '--slug', 'cli-blind',
    '--gen', '1',
    '--round', '1',
    '--attempt', '1',
    '--work-root', root,
    '--work-dir', workDir,
    '--blind',
    '--reviewer-cmd', fakeReviewer,
  ], { encoding: 'utf8' });
  const rvCliBlindPrompt = fs.readFileSync(path.join(root, 'rv-cli-blind-g1-r1-a1', 'review-prompt.md'), 'utf8');
  assert.match(rvCliBlindPrompt, /Review mode: BLIND \(builder RESULT\.md intentionally withheld; judge solely from ORIGIN, diff, and raw test evidence\)/);
  assert.equal(rvCliBlindPrompt.includes(builderSentinel), false);
});

test('spec-back writes sanitized failures/ archive and valid stage: design brief', () => {
  const root = tmp();
  const workDir = path.join(root, 'w-alpha-spec1');
  fs.mkdirSync(path.join(workDir, '.launch'), { recursive: true });
  fs.writeFileSync(path.join(workDir, '.launch', 'meta.json'), JSON.stringify({
    schema: 2,
    name: 'w-alpha-spec1',
    role: 'alpha',
    card_id: 'card-42',
    stage: 'impl',
    origin: { kind: 'ax', channel: 'work-requests', msg_id: 'msg-999' },
    ledger_source_id: 'ax:work-requests:msg-999',
  }, null, 2));
  const fakeOriginSha = sha256Hex('canonical-origin-doc');
  fs.writeFileSync(path.join(workDir, '.origin-verified.json'), JSON.stringify({
    origin_sha256: fakeOriginSha,
  }, null, 2));

  const secretReason = 'Spec ambiguity on ACL boundary; leaked token=super-secret-tok-9999 and Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abc';
  const cliOut = execFileSync(process.execPath, [
    CORE_BIN,
    'spec-back',
    '--work-dir', workDir,
    '--reason', secretReason,
    '--json',
  ], { encoding: 'utf8' });
  const parsedOut = JSON.parse(cliOut);
  assert.equal(parsedOut.ok, true);
  assert.equal(parsedOut.record.work_id, 'w-alpha-spec1');
  assert.equal(parsedOut.record.origin_sha256, fakeOriginSha);
  assert.equal(parsedOut.record.origin, 'ax:work-requests:msg-999');
  assert.match(parsedOut.record.spec_back_id, /^sb-\d{14}-[0-9a-f]{8}$/);

  // Verify JSON, Markdown, and spec-back-brief.md exist under <work-dir>/failures/ and have zero secret leaks.
  const jsonText = fs.readFileSync(parsedOut.paths.json, 'utf8');
  const mdText = fs.readFileSync(parsedOut.paths.md, 'utf8');
  const briefText = fs.readFileSync(parsedOut.paths.brief, 'utf8');

  for (const [label, text] of [['json', jsonText], ['md', mdText], ['brief', briefText]]) {
    assert.equal(text.includes('super-secret-tok-9999'), false, `${label} must redact inline token`);
    assert.equal(text.includes('eyJhbGciOiJIUzI1NiJ9abc'), false, `${label} must redact bearer token`);
    assert.match(text, /\[REDACTED\]/, `${label} must contain [REDACTED] marker`);
  }

  // Verify generated spec-back-brief.md is a valid stage: design v2 brief!
  const briefParsed = parseBrief(briefText);
  assert.equal(briefParsed.ok, true, `spec-back-brief.md must pass parseBrief: ${JSON.stringify(briefParsed.errors)}`);
  assert.equal(briefParsed.brief.stage, 'design');
  assert.equal(briefParsed.brief.importance, 'high');
  assert.equal(briefParsed.brief.origin, 'ax:work-requests:msg-999');

  // Verify custom --failures-dir and direct createSpecBack helper.
  const customDir = path.join(root, 'custom-failures');
  const direct = createSpecBack({
    workDir,
    reason: 'Ambiguous cursor contract; apiKey=val-api-1 access_key=val-acc-2 privateKey=val-priv-3',
    failuresDir: customDir,
    workId: 'w-custom-1',
    stage: 'fix',
    metadata: {
      apiKey: 'secret-apiKey-111',
      access_key: 'secret-access-222',
      privateKey: 'secret-private-333',
      signing_key: 'secret-signing-444',
      webhookSecret: 'secret-webhook-555',
      clientSecret: 'secret-client-666',
      refreshToken: 'secret-refresh-777',
      authToken: 'secret-auth-888',
      secretKey: 'secret-key-999',
      bearerToken: 'secret-bearer-000',
      nested: {
        accessKey: 'nested-access-aaa',
        private_key: 'nested-priv-bbb',
        safeField: 'keep-me-visible',
      },
    },
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.record.work_id, 'w-custom-1');
  assert.equal(direct.record.stage, 'fix');
  assert.equal(fs.existsSync(path.join(customDir, 'spec-back-brief.md')), true);
  assert.equal(direct.record.metadata.apiKey, '[REDACTED]');
  assert.equal(direct.record.metadata.access_key, '[REDACTED]');
  assert.equal(direct.record.metadata.privateKey, '[REDACTED]');
  assert.equal(direct.record.metadata.signing_key, '[REDACTED]');
  assert.equal(direct.record.metadata.webhookSecret, '[REDACTED]');
  assert.equal(direct.record.metadata.clientSecret, '[REDACTED]');
  assert.equal(direct.record.metadata.refreshToken, '[REDACTED]');
  assert.equal(direct.record.metadata.authToken, '[REDACTED]');
  assert.equal(direct.record.metadata.secretKey, '[REDACTED]');
  assert.equal(direct.record.metadata.bearerToken, '[REDACTED]');
  assert.equal(direct.record.metadata.nested.accessKey, '[REDACTED]');
  assert.equal(direct.record.metadata.nested.private_key, '[REDACTED]');
  assert.equal(direct.record.metadata.nested.safeField, 'keep-me-visible');

  const directJson = fs.readFileSync(direct.paths.json, 'utf8');
  const directMd = fs.readFileSync(direct.paths.md, 'utf8');
  for (const leaked of [
    'val-api-1',
    'val-acc-2',
    'val-priv-3',
    'secret-apiKey-111',
    'secret-access-222',
    'secret-private-333',
    'nested-access-aaa',
    'nested-priv-bbb',
  ]) {
    assert.equal(directJson.includes(leaked), false, `json must redact ${leaked}`);
    assert.equal(directMd.includes(leaked), false, `md must redact ${leaked}`);
  }
});
