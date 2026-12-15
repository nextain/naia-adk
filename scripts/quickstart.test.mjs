import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const QUICKSTART_PATH = path.join(REPO_ROOT, 'scripts/quickstart.mjs');

function getRepoEntries() {
  return fs.readdirSync(REPO_ROOT).sort();
}

test('quickstart --demo runs smoke checks cleanly and leaves zero stray files in repo root', () => {
  const beforeEntries = getRepoEntries();

  const stdout = execFileSync(process.execPath, [QUICKSTART_PATH, '--demo', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 10000,
  });

  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'demo');
  assert.deepEqual(result.artifacts.sort(), ['ORIGIN.md', 'brief.v2.md', 'tier-profile.example.json']);
  assert.equal(result.writtenCount, 3);
  assert.ok(result.checks.length >= 4, 'expected at least 4 smoke checks');
  for (const check of result.checks) {
    assert.equal(check.ok, true, `expected check ${check.name} to pass`);
  }
  assert.ok(result.elapsedMs < 3000, `expected quickstart to finish in <3s, took ${result.elapsedMs}ms`);

  const afterEntries = getRepoEntries();
  assert.deepEqual(afterEntries, beforeEntries, 'quickstart --demo must leave zero stray files in repo root');
});

test('quickstart --demo --dir scaffolds expected artifacts on disk and validates them', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naia-quickstart-test-'));
  const targetDir = path.join(tmpDir, 'sandbox');
  const beforeEntries = getRepoEntries();

  try {
    const stdout = execFileSync(process.execPath, [QUICKSTART_PATH, '--demo', '--dir', targetDir, '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 10000,
    });

    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.sandboxDir, targetDir);

    const tierProfilePath = path.join(targetDir, 'tier-profile.example.json');
    const originPath = path.join(targetDir, 'ORIGIN.md');
    const briefPath = path.join(targetDir, 'brief.v2.md');

    assert.equal(fs.existsSync(tierProfilePath), true, 'tier-profile.example.json must exist');
    assert.equal(fs.existsSync(originPath), true, 'ORIGIN.md must exist');
    assert.equal(fs.existsSync(briefPath), true, 'brief.v2.md must exist');

    const parsedProfile = JSON.parse(fs.readFileSync(tierProfilePath, 'utf8'));
    assert.equal(parsedProfile.schema, 'tier-profile/v1');
    assert.match(fs.readFileSync(briefPath, 'utf8'), /^format: v2$/m);
    assert.match(fs.readFileSync(originPath, 'utf8'), /ORIGIN/);

    const afterEntries = getRepoEntries();
    assert.deepEqual(afterEntries, beforeEntries, 'repo root must remain untouched');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('quickstart --check verifies prerequisites and smoke checks without creating files', () => {
  const beforeEntries = getRepoEntries();

  const stdout = execFileSync(process.execPath, [QUICKSTART_PATH, '--check', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 10000,
  });

  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'check');
  assert.equal(result.writtenCount, 0);
  assert.equal(result.sandboxDir, null);
  assert.ok(result.checks.every((c) => c.ok));

  const afterEntries = getRepoEntries();
  assert.deepEqual(afterEntries, beforeEntries);
});
