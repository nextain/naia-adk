#!/usr/bin/env node
/**
 * Verify `.agents/context/skills-index.yaml` has no ghost entries whose
 * skill directory does not exist under `.agents/skills/`.
 * Exits 0 when 0 ghosts are found; exits 1 on ghost entries or read errors.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function parseSkillsIndex(yamlText) {
  const names = [];
  let inSkills = false;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    if (!inSkills) {
      if (/^skills:\s*(?:#.*)?$/.test(rawLine)) inSkills = true;
      continue;
    }
    if (/^[a-zA-Z0-9_-]+:/.test(rawLine)) break;
    const match = /^  ([a-zA-Z0-9][a-zA-Z0-9_-]*):\s*(?:\{\}\s*)?(?:#.*)?$/.exec(rawLine);
    if (match) names.push(match[1]);
  }
  return names;
}

export function checkSkillsIndex({
  root = DEFAULT_ROOT,
  indexPath = path.join(root, '.agents', 'context', 'skills-index.yaml'),
  skillsDir = path.join(root, '.agents', 'skills'),
} = {}) {
  const yamlText = fs.readFileSync(indexPath, 'utf8');
  const indexed = parseSkillsIndex(yamlText);
  const actualDirs = new Set(
    fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => ent.name),
  );
  const ghosts = indexed.filter((name) => !actualDirs.has(name));
  const indexedSet = new Set(indexed);
  const unindexed = [...actualDirs].filter((name) => !indexedSet.has(name)).sort();
  return { ok: ghosts.length === 0, indexed, ghosts, unindexed };
}

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && argv[i + 1]) {
      root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--json') {
      json = true;
    }
  }
  return { root, json };
}

function main() {
  const { root, json } = parseArgs(process.argv.slice(2));
  const result = checkSkillsIndex({ root });
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (result.ok) {
    process.stdout.write(`OK: ${result.indexed.length} indexed skills, 0 ghosts\n`);
  } else {
    process.stderr.write(
      `FAIL: ${result.ghosts.length} ghost skill(s) in .agents/context/skills-index.yaml: ${result.ghosts.join(', ')}\n`,
    );
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`ERROR: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
