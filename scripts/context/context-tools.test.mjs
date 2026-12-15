import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { generateCodemap, renderCodemapMarkdown } from './codemap-gen.mjs';
import { getIndexStatus, indexDocs, sanitizeFtsQuery, searchDocs } from './doc-search.mjs';
import { checkContextFreshness, syncContext } from './adk-sync-context.mjs';
import { checkDocDrift } from './doc-drift.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODEMAP_CLI = path.join(__dirname, 'codemap-gen.mjs');
const DOC_SEARCH_CLI = path.join(__dirname, 'doc-search.mjs');
const SYNC_CLI = path.join(__dirname, 'adk-sync-context.mjs');
const DRIFT_CLI = path.join(__dirname, 'doc-drift.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function runCli(script, args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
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

test('codemap-gen: scans workspace dirs, extracts symbols/imports, skips tests by default, and supports --check', () => {
  const root = makeTempDir('adk-codemap-');
  try {
    writeRel(
      root,
      'packages/alpha/src/index.ts',
      [
        "import { helper } from './helper.js';",
        "import fs from 'node:fs';",
        'export interface Config { name: string; }',
        'export type Mode = "fast" | "safe";',
        'export async function runAlpha(cfg: Config) { return helper(cfg.name); }',
        'export class AlphaEngine {}',
        'export const VERSION = 1;',
      ].join('\n')
    );
    writeRel(
      root,
      'packages/alpha/src/helper.ts',
      'export function helper(x: string) { return x; }\n'
    );
    writeRel(
      root,
      'packages/alpha/src/helper.test.ts',
      'export function ignoredTestHelper() {}\n'
    );
    writeRel(
      root,
      'packages/alpha/src/node_modules/pkg/index.js',
      'export const shouldSkip = true;\n'
    );
    writeRel(
      root,
      '.agents/hooks/policies/guard.cjs',
      [
        "const local = require('./util.cjs');",
        'function checkGuard() { return local; }',
        'module.exports = { checkGuard };',
      ].join('\n')
    );
    writeRel(
      root,
      'scripts/demo.mjs',
      [
        "import './other.mjs';",
        'const internal = 1;',
        'export { internal as publicAlias };',
      ].join('\n')
    );
    writeRel(root, 'scripts/test-demo.mjs', 'export const skippedTest = true;\n');

    const map1 = generateCodemap(root);
    const map2 = generateCodemap(root);
    assert.deepEqual(map1, map2, 'codemap generation must be deterministic');
    assert.equal(map1.schema, 1);

    const paths = map1.modules.map((m) => m.path);
    assert.deepEqual(paths, [
      '.agents/hooks/policies/guard.cjs',
      'packages/alpha/src/helper.ts',
      'packages/alpha/src/index.ts',
      'scripts/demo.mjs',
    ]);

    const indexMod = map1.modules.find((m) => m.path === 'packages/alpha/src/index.ts');
    assert.deepEqual(indexMod.exports, ['AlphaEngine', 'Config', 'Mode', 'VERSION', 'runAlpha']);
    assert.deepEqual(indexMod.imports, ['./helper.js']);
    assert.equal(indexMod.lines, 7);

    const guardMod = map1.modules.find((m) => m.path === '.agents/hooks/policies/guard.cjs');
    assert.deepEqual(guardMod.exports, ['checkGuard']);
    assert.deepEqual(guardMod.imports, ['./util.cjs']);

    const demoMod = map1.modules.find((m) => m.path === 'scripts/demo.mjs');
    assert.deepEqual(demoMod.exports, ['publicAlias']);
    assert.deepEqual(demoMod.imports, ['./other.mjs']);

    const withTests = generateCodemap(root, { includeTests: true });
    assert.ok(withTests.modules.some((m) => m.path === 'packages/alpha/src/helper.test.ts'));
    assert.ok(withTests.modules.some((m) => m.path === 'scripts/test-demo.mjs'));

    const md = renderCodemapMarkdown(map1);
    assert.match(md, /# Workspace Codemap/);
    assert.match(md, /`packages\/alpha\/src\/index\.ts`/);
    assert.match(md, /exports: AlphaEngine, Config, Mode, VERSION, runAlpha/);

    // CLI write + --check fresh + --check stale
    const outJson = path.join(root, 'out', 'codemap.json');
    const outMd = path.join(root, 'out', 'codemap.md');
    const genRes = runCli(CODEMAP_CLI, ['--root', root, '--out-json', outJson, '--out-md', outMd], root);
    assert.equal(genRes.status, 0);

    const checkFresh = runCli(
      CODEMAP_CLI,
      ['--root', root, '--out-json', outJson, '--out-md', outMd, '--check'],
      root
    );
    assert.equal(checkFresh.status, 0);

    writeRel(root, 'scripts/demo.mjs', 'export const changed = 2;\n');
    const checkStale = runCli(
      CODEMAP_CLI,
      ['--root', root, '--out-json', outJson, '--out-md', outMd, '--check'],
      root
    );
    assert.notEqual(checkStale.status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doc-search: FTS5 supports Korean+English, punctuation sanitization, and incremental upsert/delete', () => {
  const root = makeTempDir('adk-docsearch-');
  try {
    // Sanitizer edge cases
    assert.equal(sanitizeFtsQuery('   '), '');
    assert.equal(sanitizeFtsQuery('--- ::: () ***'), '');
    assert.equal(sanitizeFtsQuery('stage-b1 한글-검색 "quoted"'), '"stage-b1" "한글-검색" """quoted"""');

    writeRel(
      root,
      'docs/guide-ko.md',
      [
        '# 컨텍스트 동기화 가이드',
        '',
        '## 로컬 검색 인덱스',
        'stage-b1 워크플로우는 SQLite FTS5를 사용하여 문서를 빠르게 검색합니다.',
        '관련 파일: scripts/context/doc-search.mjs',
      ].join('\n')
    );
    writeRel(
      root,
      'docs/architecture.md',
      [
        '# Architecture Overview',
        '',
        'The codemap-gen tool emits deterministic JSON and Markdown for low-token context loading.',
      ].join('\n')
    );
    writeRel(root, 'node_modules/ignored/README.md', '# Should Not Be Indexed\n');

    const dbPath = path.join(root, '.agents', 'cache', 'context', 'doc-search.sqlite');

    const idx1 = indexDocs({ root, dbPath });
    assert.equal(idx1.total, 2);
    assert.equal(idx1.indexed, 2);
    assert.equal(idx1.unchanged, 0);
    assert.equal(idx1.removed, 0);

    // Second run with no changes -> incremental skip
    const idx2 = indexDocs({ root, dbPath });
    assert.equal(idx2.total, 2);
    assert.equal(idx2.indexed, 0);
    assert.equal(idx2.unchanged, 2);
    assert.equal(idx2.removed, 0);

    // Korean search
    const koHits = searchDocs('컨텍스트 검색', { root, dbPath });
    assert.equal(koHits.length, 1);
    assert.equal(koHits[0].rel_path, 'docs/guide-ko.md');
    assert.equal(koHits[0].title, '컨텍스트 동기화 가이드');
    assert.equal(typeof koHits[0].score, 'number');

    // Hyphenated + punctuation query must not crash FTS5
    const punctHits = searchDocs('stage-b1 scripts/context/doc-search.mjs (SQLite)', { root, dbPath });
    assert.equal(punctHits.length, 1);
    assert.equal(punctHits[0].rel_path, 'docs/guide-ko.md');

    // English search
    const enHits = searchDocs('codemap-gen deterministic', { root, dbPath });
    assert.equal(enHits.length, 1);
    assert.equal(enHits[0].rel_path, 'docs/architecture.md');

    // Empty / punctuation-only search returns [] cleanly
    assert.deepEqual(searchDocs('--- *** ()', { root, dbPath }), []);

    // Delete one file and modify another -> incremental delete + update
    fs.unlinkSync(path.join(root, 'docs/architecture.md'));
    writeRel(root, 'docs/guide-ko.md', '# 컨텍스트 동기화 가이드\n\n업데이트된 본문: 새로운 키워드 quantum-index.\n');

    const idx3 = indexDocs({ root, dbPath });
    assert.equal(idx3.total, 1);
    assert.equal(idx3.indexed, 1);
    assert.equal(idx3.removed, 1);

    assert.equal(searchDocs('codemap-gen', { root, dbPath }).length, 0);
    assert.equal(searchDocs('quantum-index', { root, dbPath }).length, 1);

    const status = getIndexStatus({ root, dbPath });
    assert.equal(status.exists, true);
    assert.equal(status.docCount, 1);
    assert.ok(status.dbSizeBytes > 0);
    assert.ok(typeof status.lastUpdated === 'string');

    // CLI smoke check
    const cliStatus = runCli(DOC_SEARCH_CLI, ['status', '--db', dbPath, '--json'], root);
    assert.equal(cliStatus.status, 0);
    const parsed = JSON.parse(cliStatus.stdout);
    assert.equal(parsed.docCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('adk-sync-context: syncs codemap + fts5 + manifest and verifies --check without mutating', () => {
  const root = makeTempDir('adk-sync-');
  try {
    writeRel(root, 'scripts/tool.mjs', 'export function runTool() { return 42; }\n');
    writeRel(root, 'README.md', '# Demo Repo\n\nHello context sync.\n');

    const outDir = path.join(root, '.agents', 'cache', 'context');
    const syncRes = syncContext({ root, outDir });
    assert.equal(syncRes.manifest.schema, 1);
    assert.equal(syncRes.manifest.module_count, 1);
    assert.equal(syncRes.manifest.doc_count, 1);
    assert.match(syncRes.manifest.codemap_sha256, /^[a-f0-9]{64}$/);
    assert.ok(typeof syncRes.manifest.generated_at === 'string');

    const checkFresh = checkContextFreshness({ root, outDir });
    assert.equal(checkFresh.fresh, true);
    assert.deepEqual(checkFresh.reasons, []);

    const cliCheckFresh = runCli(SYNC_CLI, ['--root', root, '--out-dir', outDir, '--check', '--json'], root);
    assert.equal(cliCheckFresh.status, 0);
    assert.equal(JSON.parse(cliCheckFresh.stdout).fresh, true);

    // Mutate source + doc, verify --check fails WITHOUT rewriting manifest
    const manifestBefore = fs.readFileSync(path.join(outDir, 'context-manifest.json'), 'utf8');
    writeRel(root, 'scripts/tool.mjs', 'export function runTool() { return 99; }\nexport const extra = 1;\n');
    writeRel(root, 'README.md', '# Demo Repo\n\nUpdated body.\n');

    const cliCheckStale = runCli(SYNC_CLI, ['--root', root, '--out-dir', outDir, '--check', '--json'], root);
    assert.equal(cliCheckStale.status, 1);
    const stalePayload = JSON.parse(cliCheckStale.stdout);
    assert.equal(stalePayload.fresh, false);
    assert.ok(stalePayload.reasons.length >= 2);

    const manifestAfter = fs.readFileSync(path.join(outDir, 'context-manifest.json'), 'utf8');
    assert.equal(manifestAfter, manifestBefore, '--check must not mutate context-manifest.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doc-drift: detects broken relative links, missing backticked repo paths, codemap staleness, and honors --strict', () => {
  const root = makeTempDir('adk-drift-');
  try {
    writeRel(root, 'scripts/real.mjs', 'export const ok = true;\n');
    writeRel(root, 'docs/existing.md', '# Existing\n');
    writeRel(
      root,
      'docs/index.md',
      [
        '# Docs',
        '',
        'Valid link: [existing](./existing.md#top)',
        'External ignored: [web](https://example.com/nope) [mail](mailto:test@example.com) [conv](conversation://123) [anchor](#local)',
        'Broken link: [missing](./does-not-exist.md)',
        'Broken code link: [gone](../scripts/missing.mjs#L12)',
        'Valid backticked path: `scripts/real.mjs`',
        'Placeholder ignored: `scripts/<name>.mjs` `packages/*/src` `scripts/foo/bar.mjs`',
        'Missing backticked path: `scripts/deleted-tool.mjs`',
        '```md',
        '[ignored inside fence](./not-checked.md)',
        '`scripts/also-ignored-in-fence.mjs`',
        '```',
      ].join('\n')
    );

    const codemapPath = path.join(root, 'codemap.json');
    fs.writeFileSync(codemapPath, '{"stale": true}\n', 'utf8');

    const res = checkDocDrift({ root, docs: 'docs', codemap: codemapPath });
    assert.equal(res.scannedFiles, 2);
    assert.equal(res.counts.broken_link, 2);
    assert.equal(res.counts.missing_code_path, 1);
    assert.equal(res.counts.codemap_stale, 1);
    assert.equal(res.totalFindings, 4);

    // Default CLI exits 0 (advisory)
    const advisory = runCli(DRIFT_CLI, ['--root', root, '--docs', 'docs', '--json'], root);
    assert.equal(advisory.status, 0);
    assert.equal(JSON.parse(advisory.stdout).totalFindings, 3);

    // --strict exits 1 when findings > 0
    const strictFail = runCli(DRIFT_CLI, ['--root', root, '--docs', 'docs', '--strict'], root);
    assert.equal(strictFail.status, 1);

    // Clean doc passes --strict with exit 0
    const strictPass = runCli(DRIFT_CLI, ['--root', root, '--docs', 'docs/existing.md', '--strict'], root);
    assert.equal(strictPass.status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
