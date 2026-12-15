#!/usr/bin/env node
/**
 * Lightweight 2-tier ADK invariant checker.
 *
 * Tier 1 (4 narrow hard blocks -> exit 1):
 *   1. OSS_PRIVATE_LEAK
 *   2. PIPELINE_HARDCODED_MODEL
 *   3. HOOK_MAIL_BYPASS
 *   4. PIPELINE_CONTRACT_MISSING
 *
 * Tier 2 (advisory warnings -> exit 0, never blocks):
 *   - Oversized source files (> 1,500 lines in scripts/)
 *   - Doc-drift broken relative links count
 *   - Missing sibling test file for scripts in scripts/context/ & scripts/invariants/
 *
 * Usage:
 *   node scripts/invariants/check-adk-invariants.mjs [--root <dir>] [--json]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDocDrift } from '../context/doc-drift.mjs';

const requireModule = createRequire(import.meta.url);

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

const HARDCODED_MODEL_RE = /\b(?:gemini-[0-9]|gpt-[0-9]|claude-(?:opus|sonnet|haiku)|muse-)/i;

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.next',
  '.turbo',
  'coverage',
  'build',
  'out',
  'data-private',
  'keys',
]);

const SKIP_LEAK_FILES = new Set([
  'scripts/oss-readiness.mjs',
  'scripts/check-oss-boundary.mjs',
  'scripts/invariants/check-adk-invariants.mjs',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'Cargo.lock',
]);

const BINARY_EXT_RE =
  /\.(?:png|jpg|jpeg|gif|webp|ico|pdf|woff2?|ttf|eot|mp[34]|wav|zip|gz|tar|wasm|node|sqlite|db|lock)$/i;

const ALLOWLIST_RE =
  /(?:TEST_PLACEHOLDER_|example\.(?:com|org|net)|dummy|placeholder|redacted|fake|sample|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|<[A-Z0-9_-]+>)/i;

const LEAK_PATTERNS = [
  {
    kind: 'private-home-path',
    regex: /\/(?:var\/)?home\/(?!runner\b|user\b|node\b|ubuntu\b|example\b|developer\b|app\b|ci\b|agent\b|workspace\b)[a-z][a-z0-9_-]{1,}\//,
  },
  {
    kind: 'private-hostname-or-email',
    regex: /\b(?:[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net|https?:\/\/[a-z0-9][a-z0-9-]*\.[a-z0-9-]+\.run\.app|[a-z0-9._%+-]+@[a-z0-9.-]+\.(?:internal|corp\.local)|[a-z0-9-]+\.(?:internal|corp)\.local)\b/i,
  },
  {
    kind: 'raw-secret-token',
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|xoxb-[A-Za-z0-9-]{10,})\b/,
  },
];

const OVERSIZED_LINE_LIMIT = 1500;

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isTestFile(relPath) {
  const base = path.posix.basename(relPath);
  return (
    relPath.startsWith('tests/') ||
    relPath.includes('/tests/') ||
    relPath.includes('/test/') ||
    relPath.includes('/__tests__/') ||
    relPath.includes('/fixtures/') ||
    /\.test\.[^/]+$/i.test(base) ||
    /\.spec\.[^/]+$/i.test(base) ||
    /\.cases\.[^/]+$/i.test(base) ||
    /^test-/i.test(base) ||
    /^test_/i.test(base)
  );
}

function walkAllFiles(rootDir, currentDir, out) {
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
      if (rel === '.agents/cache' || rel.startsWith('.agents/cache/')) continue;
      walkAllFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function listCandidateFiles(rootDir) {
  const gitMarker = path.join(rootDir, '.git');
  if (fs.existsSync(gitMarker)) {
    try {
      const stdout = execFileSync('git', ['ls-files'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const files = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (files.length > 0) {
        files.sort(asciiCompare);
        return files;
      }
    } catch {
      // Fallback to directory walk
    }
  }
  const walked = [];
  walkAllFiles(rootDir, rootDir, walked);
  walked.sort(asciiCompare);
  return walked;
}

const TOKEN_DELIM_RE = /[\s"'`()[\]{},;]/;

function extractTokenSpan(line, start, end) {
  let lo = start;
  while (lo > 0 && !TOKEN_DELIM_RE.test(line[lo - 1])) lo -= 1;
  let hi = end;
  while (hi < line.length && !TOKEN_DELIM_RE.test(line[hi])) hi += 1;
  return line.slice(lo, hi);
}

function checkOssPrivateLeak(rootDir) {
  const findings = [];
  const files = listCandidateFiles(rootDir);

  for (const rel of files) {
    if (SKIP_LEAK_FILES.has(rel)) continue;
    if (BINARY_EXT_RE.test(rel)) continue;
    if (isTestFile(rel)) continue;

    const full = path.join(rootDir, rel);
    let stat;
    let content;
    try {
      stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 2_000_000) continue;
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      let reported = false;
      for (const { kind, regex } of LEAK_PATTERNS) {
        const globalRe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
        for (const m of line.matchAll(globalRe)) {
          const span = extractTokenSpan(line, m.index ?? 0, (m.index ?? 0) + m[0].length);
          if (ALLOWLIST_RE.test(span)) continue;
          findings.push({
            id: 'OSS_PRIVATE_LEAK',
            tier: 1,
            file: rel,
            line: i + 1,
            kind,
            message: `Potential private leak (${kind}) matched "${m[0].slice(0, 32)}"`,
          });
          reported = true;
          break;
        }
        if (reported) break;
      }
    }
  }

  return findings;
}

function stripShellComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function checkPipelineHardcodedModel(rootDir) {
  const findings = [];
  const pipelineDir = path.join(rootDir, 'scripts', 'pipeline');
  if (!fs.existsSync(pipelineDir) || !fs.statSync(pipelineDir).isDirectory()) {
    return findings;
  }

  const entries = fs
    .readdirSync(pipelineDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.sh'))
    .sort((a, b) => asciiCompare(a.name, b.name));

  for (const entry of entries) {
    const rel = `scripts/pipeline/${entry.name}`;
    const full = path.join(pipelineDir, entry.name);
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const code = stripShellComment(lines[i]).trim();
      if (!code) continue;
      const m = code.match(HARDCODED_MODEL_RE);
      if (m) {
        findings.push({
          id: 'PIPELINE_HARDCODED_MODEL',
          tier: 1,
          file: rel,
          line: i + 1,
          message: `Hardcoded LLM model name "${m[0]}" in pipeline script`,
        });
      }
    }
  }

  return findings;
}

function stripJsComments(source) {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += ' ';
        i += 1;
      } else if (ch === '\n') {
        out += '\n';
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inTemplate) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 1;
      } else if (ch === '`') {
        inTemplate = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += ' ';
      i += 1;
    } else if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += ' ';
      i += 1;
    } else {
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === '`') inTemplate = true;
      out += ch;
    }
  }
  return out;
}

function checkHookMailBypass(rootDir) {
  const findings = [];
  const policiesDir = path.join(rootDir, '.agents', 'hooks', 'policies');
  if (!fs.existsSync(policiesDir) || !fs.statSync(policiesDir).isDirectory()) {
    return findings;
  }

  const bashExternalPath = path.join(policiesDir, 'bash-external.cjs');
  if (fs.existsSync(bashExternalPath)) {
    const content = fs.readFileSync(bashExternalPath, 'utf8');
    const stripped = stripJsComments(content);
    if (!/\bclassifyMailCommand\s*\(/.test(stripped)) {
      findings.push({
        id: 'HOOK_MAIL_BYPASS',
        tier: 1,
        file: '.agents/hooks/policies/bash-external.cjs',
        line: 0,
        message: 'Missing active classifyMailCommand(...) call in bash-external.cjs',
      });
    }
  }

  const classifierPath = path.join(policiesDir, 'mail-command-classifier.cjs');
  if (fs.existsSync(classifierPath)) {
    const content = fs.readFileSync(classifierPath, 'utf8');
    const stripped = stripJsComments(content);
    const match = stripped.match(/\bAPPROVAL_FLAGS\s*=\s*(?:new\s+Set\s*\(\s*)?\[([\s\S]*?)\]/);
    let hasSessionFlag = Boolean(match && /['"]--session['"]/.test(match[1]));

    if (!hasSessionFlag) {
      try {
        const resolved = requireModule.resolve(classifierPath);
        delete requireModule.cache[resolved];
        const mod = requireModule(resolved);
        const exported = mod?.APPROVAL_FLAGS;
        if (exported && (Array.isArray(exported) || exported instanceof Set)) {
          for (const flag of exported) {
            if (flag === '--session') {
              hasSessionFlag = true;
              break;
            }
          }
        }
      } catch {
        // Fallback to static check when module cannot be loaded in isolation
      }
    }

    if (hasSessionFlag) {
      findings.push({
        id: 'HOOK_MAIL_BYPASS',
        tier: 1,
        file: '.agents/hooks/policies/mail-command-classifier.cjs',
        line: 0,
        message: 'Forbidden "--session" flag found in APPROVAL_FLAGS of mail-command-classifier.cjs',
      });
    }
  }

  return findings;
}

function checkPipelineContractMissing(rootDir) {
  const findings = [];
  const pipelineDir = path.join(rootDir, 'scripts', 'pipeline');
  if (!fs.existsSync(pipelineDir) || !fs.statSync(pipelineDir).isDirectory()) {
    return findings;
  }

  for (const name of REQUIRED_PIPELINE_SCRIPTS) {
    const rel = `scripts/pipeline/${name}`;
    const full = path.join(pipelineDir, name);
    if (!fs.existsSync(full)) {
      findings.push({
        id: 'PIPELINE_CONTRACT_MISSING',
        tier: 1,
        file: rel,
        line: 0,
        message: `Required pipeline script is missing: ${rel}`,
      });
      continue;
    }

    const content = fs.readFileSync(full, 'utf8');
    const missing = [];
    if (!/^\s*set\s+-euo\s+pipefail\b/m.test(content)) {
      missing.push('set -euo pipefail');
    }
    if (!/\brealpath\s+-e\b/.test(content)) {
      missing.push('realpath -e');
    }
    if (missing.length > 0) {
      findings.push({
        id: 'PIPELINE_CONTRACT_MISSING',
        tier: 1,
        file: rel,
        line: 0,
        message: `Pipeline script missing required contract element(s): ${missing.join(', ')}`,
      });
    }
  }

  return findings;
}

function checkTier2Advisory(rootDir) {
  const warnings = [];

  // 1. Oversized source files (> 1,500 lines in scripts/)
  const scriptsDir = path.join(rootDir, 'scripts');
  if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
    const scriptFiles = [];
    walkAllFiles(rootDir, scriptsDir, scriptFiles);
    for (const rel of scriptFiles) {
      if (isTestFile(rel)) continue;
      if (!/\.(?:js|mjs|cjs|ts|tsx|sh|py)$/i.test(rel)) continue;
      const full = path.join(rootDir, rel);
      let content;
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      if (lineCount > OVERSIZED_LINE_LIMIT) {
        warnings.push({
          id: 'OVERSIZED_SOURCE_FILE',
          tier: 2,
          file: rel,
          line: lineCount,
          message: `Source file has ${lineCount} lines (advisory threshold: ${OVERSIZED_LINE_LIMIT})`,
        });
      }
    }
  }

  // 2. Doc-drift broken links count
  const drift = checkDocDrift({ root: rootDir });
  if (drift.counts.broken_link > 0) {
    warnings.push({
      id: 'DOC_DRIFT_BROKEN_LINKS',
      tier: 2,
      file: '.',
      line: 0,
      count: drift.counts.broken_link,
      message: `doc-drift detected ${drift.counts.broken_link} broken relative link(s) across ${drift.scannedFiles} markdown file(s)`,
    });
  }

  // 3. Missing sibling test file for scripts in scripts/context/ & scripts/invariants/
  for (const dirRel of ['scripts/context', 'scripts/invariants']) {
    const dirFull = path.join(rootDir, dirRel);
    if (!fs.existsSync(dirFull) || !fs.statSync(dirFull).isDirectory()) continue;

    const entries = fs
      .readdirSync(dirFull, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(?:js|mjs|cjs|ts)$/i.test(e.name))
      .sort((a, b) => asciiCompare(a.name, b.name));

    const testFiles = entries.filter((e) => /\.test\.[^/]+$/i.test(e.name) || /^test-/i.test(e.name));
    const testContents = testFiles.map((e) => {
      try {
        return fs.readFileSync(path.join(dirFull, e.name), 'utf8');
      } catch {
        return '';
      }
    });

    const sourceFiles = entries.filter(
      (e) => !/\.test\.[^/]+$/i.test(e.name) && !/^test-/i.test(e.name)
    );

    for (const src of sourceFiles) {
      const stem = src.name.replace(/\.[^.]+$/, '');
      const hasDirectSibling = testFiles.some(
        (t) => t.name.startsWith(`${stem}.test.`) || t.name === `test-${src.name}`
      );
      const referencedByDirTest = testContents.some(
        (body) => body.includes(src.name) || body.includes(`./${stem}`)
      );

      if (!hasDirectSibling && !referencedByDirTest) {
        warnings.push({
          id: 'MISSING_SIBLING_TEST',
          tier: 2,
          file: `${dirRel}/${src.name}`,
          line: 0,
          message: `No sibling test file found for ${dirRel}/${src.name}`,
        });
      }
    }
  }

  return warnings;
}

export function runInvariants(rootDir = process.cwd()) {
  const resolvedRoot = path.resolve(rootDir);

  const tier1 = [
    ...checkOssPrivateLeak(resolvedRoot),
    ...checkPipelineHardcodedModel(resolvedRoot),
    ...checkHookMailBypass(resolvedRoot),
    ...checkPipelineContractMissing(resolvedRoot),
  ];

  const tier2 = checkTier2Advisory(resolvedRoot);

  return {
    root: resolvedRoot,
    passed: tier1.length === 0,
    tier1,
    tier2,
    summary: {
      tier1Count: tier1.length,
      tier2Count: tier2.length,
    },
  };
}

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (arg === '--json') opts.json = true;
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = runInvariants(opts.root);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.tier1.length === 0) {
      console.log(`PASS: Tier 1 invariants clean (0 hard blocks, ${result.tier2.length} Tier 2 advisory warning(s))`);
    } else {
      console.error(`FAIL: Tier 1 invariants found ${result.tier1.length} hard block(s):`);
      for (const f of result.tier1) {
        const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
        console.error(`  [${f.id}] ${loc} — ${f.message}`);
      }
    }

    if (result.tier2.length > 0) {
      console.log(`Advisory (Tier 2 — non-blocking):`);
      for (const w of result.tier2) {
        const loc = w.line > 0 ? `${w.file}:${w.line}` : w.file;
        console.log(`  [${w.id}] ${loc} — ${w.message}`);
      }
    }
  }

  process.exit(result.passed ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
