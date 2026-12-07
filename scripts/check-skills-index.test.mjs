#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'check-skills-index.mjs');

function runChecker(args = []) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('check-skills-index passes on live repository with 0 ghost entries', () => {
  const res = runChecker(['--root', REPO_ROOT]);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /0 ghosts/);
});

test('check-skills-index exits 1 and reports ghost entries in a fixture repo', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-index-ghost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, '.agents', 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.agents', 'skills', 'real-skill'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'skills', 'real-skill', 'SKILL.md'), '# real-skill\n');
  fs.writeFileSync(
    path.join(dir, '.agents', 'context', 'skills-index.yaml'),
    [
      'skills:',
      '  real-skill:',
      '    trigger: "real"',
      '    what: "exists"',
      '  ghost-skill:',
      '    trigger: "ghost"',
      '    what: "does not exist"',
      '',
    ].join('\n'),
  );

  const res = runChecker(['--root', dir]);
  assert.equal(res.status, 1, `expected exit 1 on ghost skill, got ${res.status}`);
  assert.match(res.stdout + res.stderr, /ghost-skill/);
});

test('check-skills-index exits 0 when all indexed skills exist in .agents/skills/', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-index-clean-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, '.agents', 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.agents', 'skills', 'alpha-skill'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'skills', 'alpha-skill', 'SKILL.md'), '# alpha-skill\n');
  fs.writeFileSync(
    path.join(dir, '.agents', 'context', 'skills-index.yaml'),
    ['skills:', '  alpha-skill:', '    trigger: "alpha"', '    what: "exists"', ''].join('\n'),
  );

  const res = runChecker(['--root', dir, '--json']);
  assert.equal(res.status, 0, `expected exit 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ghosts, []);
  assert.deepEqual(parsed.indexed, ['alpha-skill']);
});
