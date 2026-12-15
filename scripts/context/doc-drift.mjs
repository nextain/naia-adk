#!/usr/bin/env node
/**
 * Deterministic documentation drift checker.
 *
 * Checks Markdown files for:
 *   1. Broken relative file/doc links (`[text](./foo.md)`, `[text](../bar.ts#L10)`).
 *   2. Backticked repo file paths (`packages/...`, `scripts/...`, `.agents/...`) that no longer exist.
 *   3. Optional `--codemap <file>` freshness check.
 *
 * Default exits 0 (advisory); `--strict` exits 1 when findings > 0.
 *
 * Usage:
 *   node scripts/context/doc-drift.mjs [--root <dir>] [--docs <glob/dirs>] [--codemap <file>] [--json] [--strict]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCodemap, renderCodemapMarkdown } from './codemap-gen.mjs';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.turbo',
  'coverage',
  'build',
  'out',
  'data-private',
  'data-company',
]);

const SKIP_REL_PREFIXES = ['.agents/cache/', '.agents/progress/'];

const IGNORED_LINK_SCHEME_RE = /^(?:https?:|mailto:|tel:|data:|javascript:|conversation:|file:|vscode:|#)/i;
const PLACEHOLDER_RE = /<[^>]+>|\*|\.\.\.|\b(?:foo|bar|baz|example|placeholder|your[-_]|sample|dummy)\b|YYYY|NNNN|\$\{|\{[^}]+\}/i;

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function walkMarkdownFiles(rootDir, currentDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => asciiCompare(a.name, b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    const rel = toPosix(path.relative(rootDir, full));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (SKIP_REL_PREFIXES.some((prefix) => rel === prefix.slice(0, -1) || rel.startsWith(prefix))) {
        continue;
      }
      walkMarkdownFiles(rootDir, full, out);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      out.push({ full, rel });
    }
  }
}

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__GLOBSTAR__/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function collectDocTargets(rootDir, docsSpec) {
  const resolvedRoot = path.resolve(rootDir);
  const found = [];

  if (!docsSpec || docsSpec.length === 0) {
    walkMarkdownFiles(resolvedRoot, resolvedRoot, found);
  } else {
    const entries = Array.isArray(docsSpec)
      ? docsSpec
      : String(docsSpec)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);

    let allCached = null;
    for (const entry of entries) {
      if (entry.includes('*')) {
        if (!allCached) {
          allCached = [];
          walkMarkdownFiles(resolvedRoot, resolvedRoot, allCached);
        }
        const re = globToRegex(entry.replace(/^\.\//, ''));
        for (const item of allCached) {
          if (re.test(item.rel)) found.push(item);
        }
        continue;
      }

      const target = path.isAbsolute(entry) ? entry : path.resolve(resolvedRoot, entry);
      if (!fs.existsSync(target)) continue;
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        walkMarkdownFiles(resolvedRoot, target, found);
      } else if (stat.isFile() && /\.md$/i.test(target)) {
        found.push({ full: target, rel: toPosix(path.relative(resolvedRoot, target)) });
      }
    }
  }

  found.sort((a, b) => asciiCompare(a.rel, b.rel));
  const seen = new Set();
  return found.filter((item) => {
    if (seen.has(item.rel)) return false;
    seen.add(item.rel);
    return true;
  });
}

function cleanLinkTarget(rawTarget) {
  let target = rawTarget.trim();
  if (target.startsWith('<') && target.endsWith('>')) {
    target = target.slice(1, -1).trim();
  }
  // Strip optional markdown title: (./foo.md "title")
  const spaceIdx = target.search(/\s+['"(]/);
  if (spaceIdx !== -1) {
    target = target.slice(0, spaceIdx).trim();
  }
  return target;
}

function safeDecodeUri(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function checkDocDrift(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const files = collectDocTargets(rootDir, options.docs);
  const findings = [];

  for (const { full, rel } of files) {
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    const fileDir = path.dirname(full);
    let inFence = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^(`{3,}|~{3,})/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      // 1. Markdown links [text](target)
      const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
      let m;
      while ((m = linkRe.exec(line)) !== null) {
        const cleaned = cleanLinkTarget(m[1]);
        if (!cleaned || IGNORED_LINK_SCHEME_RE.test(cleaned)) continue;
        if (cleaned.startsWith('/')) continue; // web routes or absolute POSIX paths
        if (PLACEHOLDER_RE.test(cleaned)) continue;

        const pathOnly = safeDecodeUri(cleaned.split('#')[0].split('?')[0]);
        if (!pathOnly) continue;

        const resolved = path.resolve(fileDir, pathOnly);
        if (!fs.existsSync(resolved)) {
          findings.push({
            type: 'broken_link',
            file: rel,
            line: i + 1,
            target: cleaned,
            message: `Broken relative link "${cleaned}"`,
          });
        }
      }

      // 2. Backticked repo file paths (`packages/...`, `scripts/...`, `.agents/...`)
      const codeSpanRe = /`([^`\r\n]+)`/g;
      while ((m = codeSpanRe.exec(line)) !== null) {
        const span = m[1].trim();
        if (!span || /\s/.test(span)) continue;
        const normalized = span.replace(/^\.\//, '');
        if (!/^(?:packages|scripts|\.agents)\/[A-Za-z0-9._/@#-]+(?::\d+)?$/.test(normalized)) {
          continue;
        }
        if (PLACEHOLDER_RE.test(normalized)) continue;

        const pathOnly = normalized.split('#')[0].replace(/:\d+(?::\d+)?$/, '').replace(/\/+$/, '');
        if (!pathOnly) continue;
        // Skip runtime cache/progress paths that are generated on demand
        if (pathOnly.startsWith('.agents/cache') || pathOnly.startsWith('.agents/progress')) {
          continue;
        }

        const resolved = path.resolve(rootDir, pathOnly);
        if (!fs.existsSync(resolved)) {
          findings.push({
            type: 'missing_code_path',
            file: rel,
            line: i + 1,
            target: span,
            message: `Referenced repo path "${span}" does not exist`,
          });
        }
      }
    }
  }

  // 3. Optional codemap freshness check
  if (options.codemap) {
    const codemapPath = path.isAbsolute(options.codemap)
      ? options.codemap
      : path.resolve(rootDir, options.codemap);
    const codemapRel = toPosix(path.relative(rootDir, codemapPath));
    const codemap = generateCodemap(rootDir);
    const expected = /\.json$/i.test(codemapPath)
      ? `${JSON.stringify(codemap, null, 2)}\n`
      : renderCodemapMarkdown(codemap);

    if (!fs.existsSync(codemapPath)) {
      findings.push({
        type: 'codemap_stale',
        file: codemapRel,
        line: 0,
        target: codemapRel,
        message: `Codemap file is missing: ${codemapRel}`,
      });
    } else {
      const actual = fs.readFileSync(codemapPath, 'utf8');
      if (actual !== expected) {
        findings.push({
          type: 'codemap_stale',
          file: codemapRel,
          line: 0,
          target: codemapRel,
          message: `Codemap file is stale: ${codemapRel}`,
        });
      }
    }
  }

  const counts = {
    broken_link: 0,
    missing_code_path: 0,
    codemap_stale: 0,
  };
  for (const f of findings) {
    if (Object.prototype.hasOwnProperty.call(counts, f.type)) {
      counts[f.type] += 1;
    }
  }

  return {
    root: rootDir,
    scannedFiles: files.length,
    totalFindings: findings.length,
    counts,
    findings,
  };
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    docs: null,
    codemap: null,
    json: false,
    strict: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (arg === '--docs' && argv[i + 1]) opts.docs = argv[++i];
    else if (arg === '--codemap' && argv[i + 1]) opts.codemap = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = checkDocDrift(opts);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.totalFindings === 0) {
    console.log(`PASS: doc-drift checked ${result.scannedFiles} markdown file(s), 0 findings`);
  } else {
    const label = opts.strict ? 'FAIL' : 'WARN';
    console.log(
      `${label}: doc-drift found ${result.totalFindings} issue(s) across ${result.scannedFiles} markdown file(s) ` +
        `(broken_link=${result.counts.broken_link}, missing_code_path=${result.counts.missing_code_path}, codemap_stale=${result.counts.codemap_stale})`
    );
    for (const f of result.findings.slice(0, 50)) {
      const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
      console.log(`  [${f.type}] ${loc} — ${f.message}`);
    }
    if (result.findings.length > 50) {
      console.log(`  ... and ${result.findings.length - 50} more`);
    }
  }

  process.exit(opts.strict && result.totalFindings > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
