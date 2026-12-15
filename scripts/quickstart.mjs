#!/usr/bin/env node
/**
 * Naia ADK 1-Line OSS Quickstart (`scripts/quickstart.mjs`)
 *
 * Zero-dependency ESM starter that:
 *   1. Verifies local prerequisites (Node >= 22, git).
 *   2. Scaffolds an isolated local sandbox workspace with:
 *      - `tier-profile.example.json`
 *      - `ORIGIN.md`
 *      - `brief.v2.md` (`format: v2`)
 *   3. Runs a fast (< 3s) offline dry-run smoke verification of:
 *      - `scripts/pipeline/pipeline-core.mjs`
 *      - `.agents/hooks/policies/mail-command-classifier.cjs`
 *      - `scripts/lib/tier-profile.cjs`
 *
 * Never modifies global config, never sends network traffic, 100% OSS-clean.
 *
 * Usage:
 *   node scripts/quickstart.mjs [--dir <target>] [--demo] [--check] [--json]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

export const MIN_NODE_MAJOR = 22;

export function parseArgs(argv) {
  const opts = {
    dir: null,
    demo: false,
    check: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--demo') {
      opts.demo = true;
    } else if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--dir requires a target directory path');
      }
      opts.dir = next;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      const val = arg.slice('--dir='.length);
      if (!val) throw new Error('--dir requires a non-empty target directory path');
      opts.dir = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function checkPrerequisites() {
  const nodeVersion = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split('.')[0], 10);
  if (!Number.isFinite(nodeMajor) || nodeMajor < MIN_NODE_MAJOR) {
    throw new Error(`Node >= ${MIN_NODE_MAJOR} is required (found v${nodeVersion})`);
  }

  let gitVersion = '';
  try {
    gitVersion = execFileSync('git', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    throw new Error(`git is required in PATH (${err instanceof Error ? err.message : String(err)})`);
  }

  return {
    node: `v${nodeVersion}`,
    nodeMajor,
    git: gitVersion,
  };
}

export function buildSampleArtifacts() {
  const tierProfile = {
    schema: 'tier-profile/v1',
    priority: ['1', '2'],
    tiers: {
      '1': {
        candidates: [
          { cli: 'example-cli', model: 'example-model-fast', effort: 'medium' },
        ],
      },
      '2': {
        max_parallel: 2,
        candidates: [
          {
            cli: 'example-cli',
            model: 'example-model-deep',
            effort: 'high',
            argv: ['{cli}', '--model', '{model}', '--effort', '{effort}', '--prompt', '{prompt_file}'],
          },
        ],
      },
    },
  };

  const originMd = [
    '# ORIGIN — Quickstart Sandbox Task',
    '',
    '- Scope: Verify deterministic SDD brief parsing, design verdict adjudication, and outbound mail guard.',
    '- Non-goals: No network calls, no production writes, no global state mutation.',
    '- Acceptance: All local smoke checks pass with 0 blockers.',
    '',
  ].join('\n');

  const briefMd = [
    'format: v2',
    'stage: design',
    'origin: ORIGIN.md',
    'importance: normal',
    '',
    '## Objective',
    'Validate that the local Naia ADK harness enforces deterministic brief parsing,',
    'BLOCKER vs. IMPL_NOTE adjudication, and fail-closed outbound mail classification.',
    '',
  ].join('\n');

  return {
    'tier-profile.example.json': `${JSON.stringify(tierProfile, null, 2)}\n`,
    'ORIGIN.md': originMd,
    'brief.v2.md': briefMd,
  };
}

export function scaffoldSandbox(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const artifacts = buildSampleArtifacts();
  const written = [];
  for (const [relName, content] of Object.entries(artifacts)) {
    const dest = path.join(targetDir, relName);
    fs.writeFileSync(dest, content, 'utf8');
    written.push(dest);
  }
  return { targetDir, artifacts, written };
}

export async function runSmokeVerification({ artifacts, targetDir = null }) {
  const pipelineUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts/pipeline/pipeline-core.mjs')).href;
  const pipeline = await import(pipelineUrl);
  const mailClassifier = require(path.join(REPO_ROOT, '.agents/hooks/policies/mail-command-classifier.cjs'));
  const tierProfileLib = require(path.join(REPO_ROOT, 'scripts/lib/tier-profile.cjs'));

  const checks = [];

  // 1. pipeline-core: parseBrief on format: v2 brief
  const parsedBrief = pipeline.parseBrief(artifacts['brief.v2.md']);
  if (!parsedBrief.ok || parsedBrief.brief?.format !== 'v2' || parsedBrief.brief?.stage !== 'design') {
    throw new Error(`pipeline-core parseBrief failed: ${JSON.stringify(parsedBrief)}`);
  }
  checks.push({
    name: 'pipeline-core:parseBrief',
    ok: true,
    detail: `format=${parsedBrief.brief.format} stage=${parsedBrief.brief.stage}`,
  });

  // 2. pipeline-core: origin_sha256 + BLOCKER/IMPL_NOTE adjudication + R2 scope lock
  const originSha = pipeline.computeOriginSha256(artifacts['ORIGIN.md']);
  if (!/^[0-9a-f]{64}$/.test(originSha)) {
    throw new Error(`pipeline-core computeOriginSha256 returned invalid hash: ${originSha}`);
  }
  const verdictWithOnlyNotes = pipeline.parseVerdict(
    'verdict: FAIL\n- [IMPL_NOTE] Prefer extracting helper function during impl.\n',
  );
  const adjudicated = pipeline.adjudicateDesignVerdict(verdictWithOnlyNotes);
  if (adjudicated.verdict !== pipeline.VERDICT_PASS || adjudicated.forwardedNotes.length !== 1) {
    throw new Error(`pipeline-core adjudicateDesignVerdict failed: ${JSON.stringify(adjudicated)}`);
  }
  const r2Check = pipeline.checkR2Scope({
    r1FixConsistent: true,
    findings: [{ id: 'speculative-1', severity: 'BLOCKER', inR1Scope: false }],
  });
  if (r2Check.verdict !== pipeline.VERDICT_PASS || r2Check.demoted.length !== 1) {
    throw new Error(`pipeline-core checkR2Scope failed: ${JSON.stringify(r2Check)}`);
  }
  checks.push({
    name: 'pipeline-core:adjudicate-and-r2-lock',
    ok: true,
    detail: `origin_sha256=${originSha.slice(0, 12)}... verdict=${adjudicated.verdict} r2_demoted=${r2Check.demoted.length}`,
  });

  // 3. mail-command-classifier: fail-closed block on unapproved outbound mail, allow read-only git
  const blockedSend = mailClassifier.classifyMailCommand('sendmail recipient@example.com < draft.txt');
  if (!blockedSend || !blockedSend.reason) {
    throw new Error('mail-command-classifier failed to block unapproved sendmail command');
  }
  const allowedRead = mailClassifier.classifyMailCommand('git status --short');
  if (allowedRead !== null) {
    throw new Error(`mail-command-classifier unexpectedly blocked safe command: ${JSON.stringify(allowedRead)}`);
  }
  checks.push({
    name: 'mail-command-classifier:policy-gate',
    ok: true,
    detail: 'unapproved sendmail blocked; safe git status allowed',
  });

  // 4. tier-profile: validate scaffolded tier-profile.example.json if written to disk
  if (targetDir) {
    const profilePath = path.join(targetDir, 'tier-profile.example.json');
    const loaded = tierProfileLib.loadTierProfileFile(profilePath);
    if (loaded.status !== 'ok') {
      throw new Error(`tier-profile validation failed: ${JSON.stringify(loaded)}`);
    }
    checks.push({
      name: 'tier-profile:schema-validation',
      ok: true,
      detail: `status=${loaded.status} priority=${loaded.priority.join(',')}`,
    });
  }

  return checks;
}

export async function runQuickstart(argv = process.argv.slice(2)) {
  const startedAt = Date.now();
  const opts = parseArgs(argv);

  if (opts.help) {
    return {
      help: true,
      usage: 'Usage: node scripts/quickstart.mjs [--dir <target>] [--demo] [--check] [--json]',
    };
  }

  const prereqs = checkPrerequisites();

  let targetDir = null;
  let tempDirCreated = false;
  let artifacts = buildSampleArtifacts();
  let written = [];

  try {
    if (!opts.check) {
      if (opts.dir) {
        targetDir = path.resolve(opts.dir);
      } else if (opts.demo) {
        targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naia-adk-demo-'));
        tempDirCreated = true;
      } else {
        targetDir = path.resolve(process.cwd(), '.naia-demo-workspace');
      }
      const scaffolded = scaffoldSandbox(targetDir);
      artifacts = scaffolded.artifacts;
      written = scaffolded.written;
    }

    const checks = await runSmokeVerification({ artifacts, targetDir });
    const elapsedMs = Date.now() - startedAt;

    return {
      ok: true,
      mode: opts.check ? 'check' : opts.demo ? 'demo' : 'scaffold',
      prereqs,
      sandboxDir: tempDirCreated ? '(ephemeral temp dir cleaned up)' : targetDir,
      artifacts: Object.keys(artifacts),
      writtenCount: written.length,
      checks,
      elapsedMs,
    };
  } finally {
    if (tempDirCreated && targetDir) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  }
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await runQuickstart(process.argv.slice(2));
    if (result.help) {
      console.log(result.usage);
      process.exit(0);
    }
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log('Naia ADK Quickstart — PASS');
    console.log(`  Prerequisites: Node ${result.prereqs.node}, ${result.prereqs.git}`);
    console.log(`  Mode:          ${result.mode}`);
    if (result.sandboxDir) {
      console.log(`  Sandbox:       ${result.sandboxDir}`);
    }
    console.log(`  Artifacts:     ${result.artifacts.join(', ')}`);
    for (const check of result.checks) {
      console.log(`  [PASS] ${check.name} (${check.detail})`);
    }
    console.log(`  Completed in ${result.elapsedMs}ms (offline, zero global changes).`);
  } catch (err) {
    console.error(`Naia ADK Quickstart — FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
