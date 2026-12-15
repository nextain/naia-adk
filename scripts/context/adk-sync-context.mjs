#!/usr/bin/env node
/**
 * Single-command context synchronizer.
 *
 * Orchestrates `codemap-gen` and `doc-search index` into `<out-dir>`
 * (default `.agents/cache/context`) and writes `context-manifest.json`.
 *
 * Usage:
 *   node scripts/context/adk-sync-context.mjs [--root <dir>] [--out-dir <dir>] [--check] [--json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { generateCodemap, renderCodemapMarkdown } from './codemap-gen.mjs';
import { collectMarkdownFiles, indexDocs } from './doc-search.mjs';

const DEFAULT_OUT_DIR_REL = '.agents/cache/context';

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function resolveOutDir(rootDir, outDirOpt) {
  if (!outDirOpt) return path.resolve(rootDir, DEFAULT_OUT_DIR_REL);
  return path.isAbsolute(outDirOpt) ? outDirOpt : path.resolve(rootDir, outDirOpt);
}

export function syncContext(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const outDir = resolveOutDir(rootDir, options.outDir);

  fs.mkdirSync(outDir, { recursive: true });

  const codemap = generateCodemap(rootDir, { includeTests: Boolean(options.includeTests) });
  const codemapJsonText = `${JSON.stringify(codemap, null, 2)}\n`;
  const codemapMdText = renderCodemapMarkdown(codemap);

  const codemapJsonPath = path.join(outDir, 'codemap.json');
  const codemapMdPath = path.join(outDir, 'codemap.md');
  const docDbPath = path.join(outDir, 'doc-search.sqlite');
  const manifestPath = path.join(outDir, 'context-manifest.json');

  fs.writeFileSync(codemapJsonPath, codemapJsonText, 'utf8');
  fs.writeFileSync(codemapMdPath, codemapMdText, 'utf8');

  const docResult = indexDocs({
    root: rootDir,
    dbPath: docDbPath,
    dirs: options.dirs || null,
  });

  const manifest = {
    schema: 1,
    codemap_sha256: sha256Hex(codemapJsonText),
    codemap_md_sha256: sha256Hex(codemapMdText),
    module_count: codemap.module_count,
    doc_count: docResult.total,
    files: {
      codemap_json: 'codemap.json',
      codemap_md: 'codemap.md',
      doc_search_db: 'doc-search.sqlite',
    },
    generated_at: new Date().toISOString(),
  };

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    root: rootDir,
    outDir,
    manifestPath,
    manifest,
    docIndex: docResult,
  };
}

export function checkContextFreshness(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const outDir = resolveOutDir(rootDir, options.outDir);

  const codemapJsonPath = path.join(outDir, 'codemap.json');
  const codemapMdPath = path.join(outDir, 'codemap.md');
  const docDbPath = path.join(outDir, 'doc-search.sqlite');
  const manifestPath = path.join(outDir, 'context-manifest.json');

  const reasons = [];

  for (const [label, filePath] of [
    ['manifest', manifestPath],
    ['codemap.json', codemapJsonPath],
    ['codemap.md', codemapMdPath],
    ['doc-search.sqlite', docDbPath],
  ]) {
    if (!fs.existsSync(filePath)) {
      reasons.push(`missing ${label}: ${filePath}`);
    }
  }

  if (reasons.length > 0) {
    return { fresh: false, root: rootDir, outDir, reasons };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    reasons.push('invalid JSON in context-manifest.json');
    return { fresh: false, root: rootDir, outDir, reasons };
  }

  if (manifest.schema !== 1) {
    reasons.push(`unexpected manifest schema: ${manifest.schema}`);
  }

  const codemap = generateCodemap(rootDir, { includeTests: Boolean(options.includeTests) });
  const expectedJson = `${JSON.stringify(codemap, null, 2)}\n`;
  const expectedMd = renderCodemapMarkdown(codemap);
  const expectedJsonSha = sha256Hex(expectedJson);

  const actualJson = fs.readFileSync(codemapJsonPath, 'utf8');
  const actualMd = fs.readFileSync(codemapMdPath, 'utf8');

  if (actualJson !== expectedJson) {
    reasons.push('codemap.json is stale');
  }
  if (manifest.codemap_sha256 !== expectedJsonSha) {
    reasons.push('manifest codemap_sha256 does not match current codemap');
  }
  if (actualMd !== expectedMd) {
    reasons.push('codemap.md is stale');
  }

  const currentDocs = collectMarkdownFiles(rootDir, options.dirs || null);
  const db = new DatabaseSync(docDbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT rel_path, sha256 FROM docs_meta').all();
    const indexedMap = new Map(rows.map((r) => [r.rel_path, r.sha256]));

    if (manifest.doc_count !== currentDocs.length) {
      reasons.push(`manifest doc_count (${manifest.doc_count}) != disk doc count (${currentDocs.length})`);
    }
    if (indexedMap.size !== currentDocs.length) {
      reasons.push(`doc index count (${indexedMap.size}) != disk doc count (${currentDocs.length})`);
    }

    for (const { full, rel } of currentDocs) {
      const expectedDigest = indexedMap.get(rel);
      if (!expectedDigest) {
        reasons.push(`unindexed markdown file: ${rel}`);
        continue;
      }
      const actualDigest = sha256Hex(fs.readFileSync(full, 'utf8'));
      if (actualDigest !== expectedDigest) {
        reasons.push(`stale markdown index entry: ${rel}`);
      }
    }
  } catch (err) {
    reasons.push(`failed to read doc-search.sqlite: ${err.message}`);
  } finally {
    db.close();
  }

  return {
    fresh: reasons.length === 0,
    root: rootDir,
    outDir,
    manifest,
    reasons,
  };
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    outDir: null,
    check: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--check') opts.check = true;
    else if (arg === '--json') opts.json = true;
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.check) {
    const res = checkContextFreshness({ root: opts.root, outDir: opts.outDir });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.fresh) {
      console.log(`PASS: context artifacts are fresh in ${res.outDir}`);
    } else {
      console.error(`FAIL: context artifacts are stale in ${res.outDir}:`);
      for (const r of res.reasons) console.error(`  - ${r}`);
    }
    process.exit(res.fresh ? 0 : 1);
  }

  const res = syncContext({ root: opts.root, outDir: opts.outDir });
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `OK: synced context to ${res.outDir} (modules: ${res.manifest.module_count}, docs: ${res.manifest.doc_count})`
    );
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
