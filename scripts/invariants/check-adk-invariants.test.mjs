import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInvariants } from './check-adk-invariants.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(__dirname, 'check-adk-invariants.mjs');

const REQUIRED_PIPELINE_SCRIPTS = [
  'new-task.sh',
  'chain-next.sh',
  'fix-round.sh',
  'review-spawn.sh',
  'tier2.sh',
  'deploy-stage.sh',
  'new-task-v2-sweep.sh',
  'install-release.sh',
];

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function createCleanFixture() {
  const root = makeTempDir('adk-inv-');
  writeRel(
    root,
    '.agents/hooks/policies/bash-external.cjs',
    'const { classifyMailCommand } = require("./mail-command-classifier.cjs");\nfunction run(cmd) { return classifyMailCommand(cmd); }\nmodule.exports = { run };\n'
  );
  writeRel(
    root,
    '.agents/hooks/policies/mail-command-classifier.cjs',
    'const APPROVAL_FLAGS = new Set(["--ax", "--discord", "--receipt"]);\nmodule.exports = { APPROVAL_FLAGS };\n'
  );
  for (const name of REQUIRED_PIPELINE_SCRIPTS) {
    writeRel(
      root,
      `scripts/pipeline/${name}`,
      '#!/usr/bin/env bash\nset -euo pipefail\nSCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"\necho "$SCRIPT_FILE"\n'
    );
  }
  writeRel(root, 'README.md', '# Clean Fixture\n');
  return root;
}

function runCli(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout ? String(err.stdout) : '',
      stderr: err.stderr ? String(err.stderr) : '',
    };
  }
}

test('real repository passes all Tier 1 invariants cleanly (exit 0)', () => {
  const res = runInvariants(REPO_ROOT);
  assert.equal(res.passed, true, `Expected 0 Tier 1 blocks, got: ${JSON.stringify(res.tier1)}`);
  assert.equal(res.tier1.length, 0);

  const cli = runCli(['--root', REPO_ROOT, '--json'], REPO_ROOT);
  assert.equal(cli.status, 0);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.passed, true);
  assert.equal(parsed.tier1.length, 0);
});

test('Tier 1 OSS_PRIVATE_LEAK fires on private home paths, internal hostnames, and secret tokens while respecting allowlist', () => {
  const root = createCleanFixture();
  try {
    // Construct synthetic leak patterns dynamically so this test file stays 100% OSS-clean
    const fakeHome = ['/ho', 'me/alice', '/private/file.txt'].join('');
    const fakeGh = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
    const fakeSk = ['sk', '-proj-AbCdEfGhIjKlMnOpQrStUvWxYz012345'].join('');
    const fakeSlack = ['xoxb', '-1234567890-abcdef12345'].join('');
    const fakeTail = ['devbox.tail', 'ab12cd.ts.net'].join('');

    writeRel(
      root,
      'scripts/leak.mjs',
      [
        `const p = "${fakeHome}";`,
        `const g = "${fakeGh}";`,
        `const s = "${fakeSk}";`,
        `const x = "${fakeSlack}";`,
        `const h = "${fakeTail}";`,
        // Allowlisted token span must NOT trigger
        `const ok1 = "TEST_PLACEHOLDER_${fakeGh}";`,
        // Mixed placeholder + real leak on the SAME line MUST STILL trigger
        `const badMixed1 = "TEST_PLACEHOLDER_X ${fakeHome}";`,
        `const badMixed2 = "http://192.0.2.10/docs ${fakeGh}";`,
      ].join('\n')
    );
    // Test files must NOT trigger OSS_PRIVATE_LEAK
    writeRel(root, 'scripts/leak.test.mjs', `const ignored = "${fakeHome}";\n`);

    const res = runInvariants(root);
    assert.equal(res.passed, false);
    const leaks = res.tier1.filter((f) => f.id === 'OSS_PRIVATE_LEAK');
    assert.equal(leaks.length, 7, `Expected 7 leaks (5 direct + 2 mixed), got ${JSON.stringify(leaks)}`);

    const cli = runCli(['--root', root], root);
    assert.equal(cli.status, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Tier 1 PIPELINE_HARDCODED_MODEL fires on non-comment model names and ignores comments', () => {
  const root = createCleanFixture();
  try {
    writeRel(
      root,
      'scripts/pipeline/new-task.sh',
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'SCRIPT_FILE="$(realpath -e "${BASH_SOURCE[0]}")"',
        '# Comment mentioning gemini-2.5 and gpt-5 and claude-sonnet is allowed',
        'MODEL="claude-sonnet-4"',
        'echo "$SCRIPT_FILE $MODEL"',
      ].join('\n')
    );

    const res = runInvariants(root);
    assert.equal(res.passed, false);
    const hits = res.tier1.filter((f) => f.id === 'PIPELINE_HARDCODED_MODEL');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].file, 'scripts/pipeline/new-task.sh');
    assert.equal(hits[0].line, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Tier 1 HOOK_MAIL_BYPASS fires on missing classifyMailCommand or forbidden --session in APPROVAL_FLAGS', () => {
  const root = createCleanFixture();
  try {
    writeRel(root, '.agents/hooks/policies/bash-external.cjs', 'module.exports = {};\n');
    writeRel(
      root,
      '.agents/hooks/policies/mail-command-classifier.cjs',
      'const APPROVAL_FLAGS = new Set(["--ax", "--session"]);\n'
    );

    const res = runInvariants(root);
    assert.equal(res.passed, false);
    const hits = res.tier1.filter((f) => f.id === 'HOOK_MAIL_BYPASS');
    assert.equal(hits.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Tier 1 HOOK_MAIL_BYPASS catches commented classifyMailCommand and dynamically constructed --session in APPROVAL_FLAGS', () => {
  const root = createCleanFixture();
  try {
    writeRel(
      root,
      '.agents/hooks/policies/bash-external.cjs',
      '// classifyMailCommand(cmd)\n/* classifyMailCommand(cmd) */\nmodule.exports = {};\n'
    );
    writeRel(
      root,
      '.agents/hooks/policies/mail-command-classifier.cjs',
      'const flags = new Set(["--ax"]);\nflags.add("--" + "session");\nmodule.exports = { APPROVAL_FLAGS: [...flags] };\n'
    );

    const res = runInvariants(root);
    assert.equal(res.passed, false);
    const hits = res.tier1.filter((f) => f.id === 'HOOK_MAIL_BYPASS');
    assert.equal(hits.length, 2, `Expected 2 HOOK_MAIL_BYPASS findings, got ${JSON.stringify(hits)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Tier 1 PIPELINE_CONTRACT_MISSING fires when required script is missing or lacks set -euo pipefail / realpath -e', () => {
  const root = createCleanFixture();
  try {
    fs.unlinkSync(path.join(root, 'scripts/pipeline/install-release.sh'));
    writeRel(root, 'scripts/pipeline/tier2.sh', '#!/usr/bin/env bash\necho "no strict mode"\n');

    const res = runInvariants(root);
    assert.equal(res.passed, false);
    const hits = res.tier1.filter((f) => f.id === 'PIPELINE_CONTRACT_MISSING');
    assert.equal(hits.length, 2);
    assert.ok(hits.some((h) => h.file === 'scripts/pipeline/install-release.sh'));
    assert.ok(hits.some((h) => h.file === 'scripts/pipeline/tier2.sh'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Tier 2 advisory warnings never block (exit 0) for oversized files, doc-drift links, and missing sibling tests', () => {
  const root = createCleanFixture();
  try {
    const bigFile = Array.from({ length: 1505 }, (_, i) => `// line ${i + 1}`).join('\n');
    writeRel(root, 'scripts/huge.mjs', bigFile);
    writeRel(root, 'scripts/context/untested-tool.mjs', 'export const x = 1;\n');
    writeRel(root, 'docs/guide.md', '# Guide\n\nSee [broken](./missing-page.md).\n');

    const res = runInvariants(root);
    assert.equal(res.passed, true);
    assert.equal(res.tier1.length, 0);

    const ids = new Set(res.tier2.map((w) => w.id));
    assert.ok(ids.has('OVERSIZED_SOURCE_FILE'));
    assert.ok(ids.has('DOC_DRIFT_BROKEN_LINKS'));
    assert.ok(ids.has('MISSING_SIBLING_TEST'));

    const cli = runCli(['--root', root], root);
    assert.equal(cli.status, 0, 'Tier 2 warnings must exit 0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
