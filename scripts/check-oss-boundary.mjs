#!/usr/bin/env node
/**
 * OSS Boundary Checker (`scripts/check-oss-boundary.mjs`)
 *
 * Scans core repository sources to block re-introduction of:
 *   1. Internal host paths (`/home/nextain`, `/home/luke`, `/var/home/luke`, `/opt/nextain-`)
 *   2. Internal roster / org hardcoding (`[minho, jina, alpha, naia]`, `readerInstance: 'minho'`,
 *      `'minho-*'`, `instance: 'onmam'`, `lukeUserIds`, `docs-nextain`, root `adk.json` `"owner": "nextain"`,
 *      hardcoded multi-role internal roster tables in dashboard doc-owner/note-mentions)
 *   3. Real Discord snowflake IDs (known internal IDs or non-synthetic snowflakes in code/tests)
 *
 * Usage:
 *   node scripts/check-oss-boundary.mjs [--root <dir>] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'coverage',
  '.turbo',
  'out',
  'docs',
  'data-private',
  'keys',
]);

const SKIP_FILES = new Set([
  'scripts/check-oss-boundary.mjs',
  'scripts/check-oss-boundary.test.mjs',
  'scripts/oss-readiness.mjs',
  'scripts/oss-readiness.test.mjs',
  // Negative-assertion policy tests that intentionally list forbidden internal regex patterns
  'tests/pqc-security-policy.test.mjs',
  'tests/pstack-adoption.test.mjs',
  'CHANGELOG.md',
  'pnpm-lock.yaml',
  'package-lock.json',
]);

const SCAN_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.json',
  '.yaml',
  '.yml',
  '.sh',
]);

// Known real Discord snowflake IDs from internal environments (audit R2-H3)
const KNOWN_REAL_DISCORD_IDS = [
  '865850174651498506',
  '1559779745317789727',
  '1527145187342548992',
  '1560846231406649484',
  '1569941406775246969',
  '1569941520973439110',
  '1489632636879114344',
  '1560656838855360614',
  '1530479822185431070',
];

export const OSS_BOUNDARY_RULES = [
  {
    id: 'internal-host-path',
    description: 'Internal host home/ops path hardcoded in core source',
    regex: /\/(?:var\/)?home\/(?:nextain|luke)(?:\/|['"`\s,;)}\]]|$)|\/opt\/nextain-/g,
    skipTestFiles: false,
  },
  {
    id: 'internal-roster-hardcode',
    description: 'Hardcoded internal agent roster array or default readerInstance',
    regex: /\[\s*['"]?minho['"]?\s*,\s*['"]?jina['"]?\s*,\s*['"]?alpha['"]?|\breaderInstance\s*:\s*['"]minho['"]|\bDEFAULT_PATTERNS\s*=\s*\[[^\]]*['"]minho-\*['"]/g,
    skipTestFiles: false,
  },
  {
    id: 'internal-org-hardcode',
    description: 'Internal organization / operator identifier hardcoded in core source',
    regex: /\binstance\s*:\s*['"]onmam['"]|\blukeUserIds\b|\bdocs-nextain\b/g,
    skipTestFiles: true,
  },
  {
    id: 'root-manifest-internal-owner',
    description: 'Root adk.json contains internal organization owner',
    fileFilter: (relPath) => relPath === 'adk.json',
    regex: /"owner"\s*:\s*"nextain"/g,
    skipTestFiles: false,
  },
  {
    id: 'dashboard-roster-hardcode',
    description: 'Hardcoded internal roster in dashboard doc-owner or note-mentions',
    fileFilter: (relPath) =>
      relPath === 'packages/dashboard/app/docs/doc-owner.ts' ||
      relPath === 'packages/dashboard/app/docs/note-mentions.ts',
    regex: /\b(?:minho|jina)\b/g,
    skipTestFiles: false,
  },
  {
    id: 'real-discord-id',
    description: 'Real internal Discord snowflake ID in core source or test fixture',
    regex: new RegExp(`(?<!\\d)(?:${KNOWN_REAL_DISCORD_IDS.join('|')})(?!\\d)`, 'g'),
    skipTestFiles: false,
  },
  {
    id: 'internal-product-name',
    description: 'Internal/private product or code name leaked into core source (P5 T15)',
    regex: /\b(?:KsponSpeech|KEMDy20|Caretive|k-cursor|writing-style)\b/g,
    skipTestFiles: true,
  },
];

function isTestFile(relPath) {
  return (
    relPath.startsWith('tests/') ||
    relPath.includes('/test/') ||
    relPath.includes('.test.') ||
    relPath.includes('.cases.') ||
    relPath.includes('fixtures')
  );
}

export function scanContent(relPath, content) {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (SKIP_FILES.has(normalized)) return [];

  const violations = [];
  const lines = content.split(/\r?\n/);
  const fileIsTest = isTestFile(normalized);

  for (const rule of OSS_BOUNDARY_RULES) {
    if (rule.skipTestFiles && fileIsTest) continue;
    if (typeof rule.fileFilter === 'function' && !rule.fileFilter(normalized)) continue;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const re = new RegExp(rule.regex.source, rule.regex.flags);
      let match;
      while ((match = re.exec(line)) !== null) {
        violations.push({
          file: normalized,
          line: i + 1,
          rule: rule.id,
          description: rule.description,
          match: match[0],
        });
        if (match.index === re.lastIndex) re.lastIndex += 1;
      }
    }
  }
  return violations;
}

function walkFiles(rootDir, currentDir = rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!SCAN_EXTENSIONS.has(ext)) continue;
      if (SKIP_FILES.has(rel)) continue;
      out.push({ full, rel });
    }
  }
  return out;
}

export function scanRepository(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const files = walkFiles(resolvedRoot);
  const violations = [];
  for (const { full, rel } of files) {
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    violations.push(...scanContent(rel, content));
  }
  return {
    root: resolvedRoot,
    scannedFiles: files.length,
    violations,
  };
}

function parseArgs(argv) {
  const opts = {
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (a === '--json') opts.json = true;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const result = scanRepository(opts.root);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.violations.length === 0) {
    console.log(`PASS: OSS boundary check (${result.scannedFiles} files scanned, 0 violations)`);
  } else {
    console.error(`FAIL: OSS boundary check found ${result.violations.length} violation(s) in ${result.scannedFiles} files:`);
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.match} — ${v.description}`);
    }
  }
  process.exit(result.violations.length === 0 ? 0 : 1);
}
