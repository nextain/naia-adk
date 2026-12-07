import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBundle, judge, sha256 } from './lib/audit-judge.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseTopLevelCiJobs(yaml) {
  const jobsIdx = yaml.indexOf('\njobs:\n');
  assert.ok(jobsIdx >= 0, 'ci.yml must have a jobs: section');
  const lines = yaml.slice(jobsIdx + 7).split('\n');
  const jobs = new Map();
  let current = null;
  for (const line of lines) {
    const m = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      jobs.set(current, []);
      continue;
    }
    if (current) jobs.get(current).push(line);
  }
  return new Map([...jobs.entries()].map(([k, v]) => [k, v.join('\n')]));
}

test('default Codex model is supported (no gpt-6.1-terra hardcoding)', async (t) => {
  for (const rel of ['scripts/doc-size-refactor.mjs', 'scripts/doc-size-refactor.test.mjs', 'scripts/lib/audit-judge.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(src.includes('gpt-6.1-terra'), false, `${rel} must not hardcode unsupported gpt-6.1-terra`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-judge-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runner = path.join(dir, 'fake-codex.cjs');
  const capture = path.join(dir, 'argv.json');
  const valid = { code: 'repeat-review', headline: '반복 검토 감지', facts: ['검토가 반복되었습니다.'], ask: '검토 방식을 확인하십시오.' };
  fs.writeFileSync(
    runner,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write(${JSON.stringify(JSON.stringify(valid))}));\n`,
    { mode: 0o700 },
  );
  const prompt = '신호를 판정하고 정해진 JSON만 출력한다.';
  const bundle = buildBundle({ signals: {}, firedCodes: ['repeat-review'], configHash: 'abcdef12', promptHash: sha256(prompt).slice(0, 8) });
  const res = await judge({ bundle, config: { judge: { runner: 'codex' } }, prompt, executable: runner });
  assert.equal(res.failed, false);
  const argv = JSON.parse(fs.readFileSync(capture, 'utf8'));
  const mIdx = argv.indexOf('-m');
  assert.ok(mIdx >= 0, 'codex runner must pass -m <model>');
  assert.notEqual(argv[mIdx + 1], 'gpt-6.1-terra');
  assert.equal(argv[mIdx + 1], 'gpt-5.6-luna');
});

test('ci.yml isolates E2E, native harness, registered gate, and verification harness from pnpm test job', () => {
  const yaml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const jobs = parseTopLevelCiJobs(yaml);

  const testJob = [...jobs.entries()].find(([, body]) => /run:\s*pnpm test\b/.test(body));
  assert.ok(testJob, 'ci.yml must have a job running pnpm test');
  const [testJobName, testJobBody] = testJob;

  const isolatedGates = [
    ['portal-http-contract-e2e', /portal-http-contract-e2e\.test\.ts/],
    ['test:harness-native', /pnpm test:harness-native/],
    ['test:registered-gate', /pnpm test:registered-gate/],
    ['test:verification-harness', /pnpm test:verification-harness/],
    ['check-guide-freshness', /check-guide-freshness\.mjs --sync-check/],
  ];

  for (const [label, pattern] of isolatedGates) {
    assert.equal(
      pattern.test(testJobBody),
      false,
      `${label} must not live inside the "${testJobName}" job where pnpm test failure skips it`,
    );
    const owner = [...jobs.entries()].find(([, body]) => pattern.test(body));
    assert.ok(owner, `${label} must still be wired in a dedicated CI job`);
    assert.equal(
      new RegExp(`needs:\\s*.*\\b${testJobName}\\b`).test(owner[1]),
      false,
      `${label} job "${owner[0]}" must not depend on "${testJobName}" via needs`,
    );
  }
});

test('ci.yml harness-gates runs all 7 regression tests and skills-index ghost check', () => {
  const yaml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const jobs = parseTopLevelCiJobs(yaml);
  const harnessGates = jobs.get('harness-gates');
  assert.ok(harnessGates, 'ci.yml must define a harness-gates job');

  // Collect all commands executed by harness-gates (expanding pnpm script references).
  const scripts = pkg.scripts || {};
  let expanded = harnessGates;
  for (const [name, cmd] of Object.entries(scripts)) {
    if (harnessGates.includes(`pnpm ${name}`) || harnessGates.includes(`pnpm run ${name}`)) {
      expanded += `\n${cmd}`;
    }
  }

  const requiredTests = [
    'tests/design-review-depth.test.mjs',
    'scripts/ci-gates-and-models.test.mjs',
    '.claude/hooks/test/beh-stop-readiness.test.cjs',
    '.agents/skills/review-pass/tests/invoke-reviewer-cli.test.mjs',
    'scripts/goal-stall-watch.test.mjs',
    'scripts/work-ledger/quint-invariants.test.mjs',
    'scripts/check-skills-index.test.mjs',
  ];
  for (const rel of requiredTests) {
    assert.ok(expanded.includes(rel), `harness-gates must execute ${rel}`);
  }
  assert.ok(expanded.includes('scripts/check-skills-index.mjs'), 'harness-gates must execute scripts/check-skills-index.mjs');
});
