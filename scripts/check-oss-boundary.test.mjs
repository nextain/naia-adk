import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanContent, scanRepository } from './check-oss-boundary.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'check-oss-boundary.mjs');

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-boundary-test-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('check-oss-boundary', () => {
  it('detects internal host paths (/home/nextain, /home/luke, /var/home/luke)', () => {
    const violations = scanContent(
      '.agents/scripts/example.cjs',
      `const env = { HOME: "${['', 'home', 'nextain'].join('/')}", OTHER: "${['', 'var', 'home', 'luke', 'work'].join('/')}" };\n`,
    );
    assert.ok(violations.some((v) => v.rule === 'internal-host-path'));
    assert.ok(violations.length >= 2);
  });

  it('detects internal roster hardcoding, internal org identifiers, and lukeUserIds', () => {
    const cases = [
      ['scripts/scaffold.mjs', 'roles: [minho, jina, alpha, naia]\n'],
      ['scripts/scaffold.mjs', "readerInstance: 'minho',\n"],
      ['scripts/channel-roles-gen.mjs', "instance: 'onmam',\nlukeUserIds: [],\n"],
      ['scripts/watcher-unit-health.mjs', "export const DEFAULT_PATTERNS = ['naia-*', 'minho-*'];\n"],
      ['.agents/context/agents-rules.json', '"L2_conditional": "docs-nextain, docs-business"\n'],
      ['adk.json', '{\n  "owner": "nextain"\n}\n'],
    ];
    for (const [file, content] of cases) {
      const violations = scanContent(file, content);
      assert.ok(
        violations.length > 0,
        `Expected OSS boundary violation for ${file}: ${content.trim()}`,
      );
    }
  });

  it('detects internal product names in core source but not in test fixtures (P5 T15)', () => {
    for (const name of ['KsponSpeech', 'KEMDy20', 'Caretive', 'k-cursor', 'writing-style']) {
      const bad = scanContent('scripts/example.cjs', `const id = '${name}';\n`);
      assert.ok(
        bad.some((v) => v.rule === 'internal-product-name'),
        `Expected internal-product-name violation for ${name}`,
      );
    }
    const fixture = scanContent(
      'scripts/ctx-load.test.mjs',
      "const id = 'KsponSpeech';\n",
    );
    assert.equal(fixture.filter((v) => v.rule === 'internal-product-name').length, 0);
  });

  it('detects real Discord snowflake IDs while allowing clearly synthetic fixture IDs', () => {
    const bad = scanContent(
      '.claude/hooks/test/fixture.cjs',
      'const approverId = "865850174651498506";\nconst botId = "1559779745317789727";\n',
    );
    assert.ok(bad.some((v) => v.rule === 'real-discord-id'));

    const good = scanContent(
      '.claude/hooks/test/fixture.cjs',
      'const approverId = "900000000000000001";\nconst botId = "900000000000000002";\nconst ch = "1000000000000000001";\n',
    );
    assert.equal(good.length, 0, `Unexpected violations on synthetic IDs: ${JSON.stringify(good)}`);
  });

  it('exits non-zero via CLI on polluted temp repo and exits 0 on clean temp repo', () => {
    withTempRepo(
      {
        'adk.json': JSON.stringify({ id: 'sample', owner: 'community' }, null, 2) + '\n',
        'scripts/ok.mjs': 'import os from "node:os"; export const home = os.homedir();\n',
      },
      (cleanDir) => {
        const out = execFileSync(process.execPath, [CLI_PATH, '--root', cleanDir], { encoding: 'utf8' });
        assert.match(out, /PASS|0 violations/i);
      },
    );

    withTempRepo(
      {
        'scripts/bad.mjs': 'export const HOME = "/home/nextain";\n',
      },
      (badDir) => {
        assert.throws(
          () => execFileSync(process.execPath, [CLI_PATH, '--root', badDir], { encoding: 'utf8' }),
          (err) => err.status !== 0 && /internal-host-path/.test(`${err.stdout}${err.stderr}`),
        );
      },
    );
  });

  it('passes with 0 violations on the repository core itself', () => {
    const result = scanRepository(REPO_ROOT);
    assert.equal(
      result.violations.length,
      0,
      `Found OSS boundary violations in repo:\n${result.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.match}`).join('\n')}`,
    );
  });
});
