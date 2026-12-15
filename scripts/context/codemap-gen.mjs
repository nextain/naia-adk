#!/usr/bin/env node
/**
 * Deterministic, dependency-free ESM codemap generator.
 *
 * Scans workspace directories (`packages/<pkg>/src`, `scripts/`, `.agents/hooks/policies/`)
 * and emits sorted JSON + compact Markdown suitable for low-token LLM context loading.
 *
 * Usage:
 *   node scripts/context/codemap-gen.mjs [--root <dir>] [--out-json <file>] [--out-md <file>] [--check] [--include-tests]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.next',
  '.git',
  '.turbo',
  'coverage',
  'build',
  'out',
  '__tests__',
  'fixtures',
]);

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isTestFileName(relPath) {
  const base = path.posix.basename(relPath);
  return (
    /\.test\.[^/]+$/i.test(base) ||
    /\.spec\.[^/]+$/i.test(base) ||
    /^test-/i.test(base) ||
    /^test_/i.test(base) ||
    /\/(?:__tests__|test|tests|fixtures)\//.test(`/${relPath}`)
  );
}

function collectScanRoots(rootDir) {
  const roots = [];
  const packagesDir = path.join(rootDir, 'packages');
  if (fs.existsSync(packagesDir) && fs.statSync(packagesDir).isDirectory()) {
    const pkgEntries = fs.readdirSync(packagesDir, { withFileTypes: true });
    for (const entry of pkgEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const srcDir = path.join(packagesDir, entry.name, 'src');
      if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
        roots.push(srcDir);
      }
    }
  }

  for (const rel of ['scripts', '.agents/hooks/policies']) {
    const candidate = path.join(rootDir, rel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      roots.push(candidate);
    }
  }

  roots.sort(asciiCompare);
  return roots;
}

function walkSourceFiles(rootDir, dir, includeTests, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => asciiCompare(a.name, b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (!includeTests && (entry.name === 'test' || entry.name === 'tests')) continue;
      walkSourceFiles(rootDir, full, includeTests, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(ext)) continue;
      const rel = toPosix(path.relative(rootDir, full));
      if (!includeTests && isTestFileName(rel)) continue;
      out.push({ full, rel });
    }
  }
}

export function extractModuleMetadata(relPath, content) {
  const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const exportSet = new Set();
  const importSet = new Set();

  // ESM named declarations: export [default] [async] function|class|const|let|var|type|interface|enum <name>
  const esmDeclRe =
    /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let m;
  while ((m = esmDeclRe.exec(content)) !== null) {
    exportSet.add(m[1]);
  }

  // ESM export list: export { a, b as c }
  const esmListRe = /^\s*export\s*\{([^}]+)\}/gm;
  while ((m = esmListRe.exec(content)) !== null) {
    const items = m[1].split(',');
    for (const rawItem of items) {
      const item = rawItem.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').trim();
      if (!item) continue;
      const asMatch = item.match(/^(?:type\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (asMatch) {
        exportSet.add(asMatch[1]);
      } else {
        const plainMatch = item.match(/^(?:type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)$/);
        if (plainMatch) exportSet.add(plainMatch[1]);
      }
    }
  }

  // CommonJS: module.exports = { a, b }
  const cjsObjRe = /module\.exports\s*=\s*\{([\s\S]*?)\}/g;
  while ((m = cjsObjRe.exec(content)) !== null) {
    const body = m[1];
    const keyRe = /(?:^|,)\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=:|\s*(?:,|$))/gm;
    let km;
    while ((km = keyRe.exec(body)) !== null) {
      exportSet.add(km[1]);
    }
  }

  // CommonJS: module.exports.foo = ... or exports.foo = ...
  const cjsPropRe = /^\s*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm;
  while ((m = cjsPropRe.exec(content)) !== null) {
    exportSet.add(m[1]);
  }

  // CommonJS: module.exports = function foo(...) / class Foo / identifier
  const cjsDefaultRe = /^\s*module\.exports\s*=\s*(?:(?:async\s+)?function\*?\s+|class\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\b/gm;
  while ((m = cjsDefaultRe.exec(content)) !== null) {
    if (m[1] !== 'require') exportSet.add(m[1]);
  }

  // Local relative imports: import ... from './...', export ... from './...', import './...'
  const esmImportRe = /(?:^|[\s;])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/gm;
  while ((m = esmImportRe.exec(content)) !== null) {
    importSet.add(m[1]);
  }

  // Dynamic import('./...') and CommonJS require('./...')
  const callImportRe = /\b(?:require|import)\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;
  while ((m = callImportRe.exec(content)) !== null) {
    importSet.add(m[1]);
  }

  return {
    path: relPath,
    lines,
    exports: [...exportSet].sort(asciiCompare),
    imports: [...importSet].sort(asciiCompare),
  };
}

export function generateCodemap(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const includeTests = Boolean(options.includeTests);
  const scanRoots = collectScanRoots(resolvedRoot);
  const files = [];

  for (const dir of scanRoots) {
    walkSourceFiles(resolvedRoot, dir, includeTests, files);
  }

  files.sort((a, b) => asciiCompare(a.rel, b.rel));

  const seen = new Set();
  const modules = [];
  let totalLines = 0;

  for (const { full, rel } of files) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const meta = extractModuleMetadata(rel, content);
    totalLines += meta.lines;
    modules.push(meta);
  }

  return {
    schema: 1,
    module_count: modules.length,
    total_lines: totalLines,
    modules,
  };
}

function groupKeyForPath(relPath) {
  const parts = relPath.split('/');
  if (parts[0] === 'packages' && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}/${parts[2]}`;
  }
  if (parts[0] === '.agents' && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}/${parts[2]}`;
  }
  if (parts[0] === 'scripts' && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] || '.';
}

export function renderCodemapMarkdown(codemap) {
  const lines = [
    '# Workspace Codemap',
    '',
    `- Modules: ${codemap.module_count}`,
    `- Total lines: ${codemap.total_lines}`,
    '',
  ];

  const groups = new Map();
  for (const mod of codemap.modules) {
    const key = groupKeyForPath(mod.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(mod);
  }

  const sortedGroups = [...groups.keys()].sort(asciiCompare);
  for (const group of sortedGroups) {
    lines.push(`## ${group}`, '');
    const mods = groups.get(group);
    for (const mod of mods) {
      const expStr = mod.exports.length > 0 ? ` | exports: ${mod.exports.join(', ')}` : '';
      const impStr = mod.imports.length > 0 ? ` | imports: ${mod.imports.join(', ')}` : '';
      lines.push(`- \`${mod.path}\` (${mod.lines}L)${expStr}${impStr}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    outJson: null,
    outMd: null,
    check: false,
    includeTests: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (arg === '--out-json' && argv[i + 1]) opts.outJson = argv[++i];
    else if (arg === '--out-md' && argv[i + 1]) opts.outMd = argv[++i];
    else if (arg === '--check') opts.check = true;
    else if (arg === '--include-tests') opts.includeTests = true;
  }
  return opts;
}

function resolveOutPath(rootDir, target) {
  if (!target) return null;
  return path.isAbsolute(target) ? target : path.resolve(rootDir, target);
}

function checkFileMatches(filePath, expected) {
  if (!fs.existsSync(filePath)) {
    return { ok: false, reason: `missing: ${filePath}` };
  }
  const actual = fs.readFileSync(filePath, 'utf8');
  if (actual !== expected) {
    return { ok: false, reason: `stale: ${filePath}` };
  }
  return { ok: true };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const codemap = generateCodemap(opts.root, { includeTests: opts.includeTests });
  const jsonText = `${JSON.stringify(codemap, null, 2)}\n`;
  const mdText = renderCodemapMarkdown(codemap);

  const outJsonPath = resolveOutPath(opts.root, opts.outJson);
  const outMdPath = resolveOutPath(opts.root, opts.outMd);

  if (opts.check) {
    const targets = [];
    if (outJsonPath) targets.push(['json', outJsonPath, jsonText]);
    if (outMdPath) targets.push(['md', outMdPath, mdText]);
    if (targets.length === 0) {
      console.error('FAIL: --check requires at least one of --out-json or --out-md');
      process.exit(1);
    }
    const failures = [];
    for (const [, filePath, expected] of targets) {
      const res = checkFileMatches(filePath, expected);
      if (!res.ok) failures.push(res.reason);
    }
    if (failures.length > 0) {
      for (const f of failures) console.error(`FAIL: codemap ${f}`);
      process.exit(1);
    }
    console.log(`PASS: codemap up to date (${codemap.module_count} modules, ${codemap.total_lines} lines)`);
    process.exit(0);
  }

  if (outJsonPath) {
    fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
    fs.writeFileSync(outJsonPath, jsonText, 'utf8');
  }
  if (outMdPath) {
    fs.mkdirSync(path.dirname(outMdPath), { recursive: true });
    fs.writeFileSync(outMdPath, mdText, 'utf8');
  }

  if (!outJsonPath && !outMdPath) {
    process.stdout.write(mdText);
  } else {
    console.log(`OK: generated codemap (${codemap.module_count} modules, ${codemap.total_lines} lines)`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
