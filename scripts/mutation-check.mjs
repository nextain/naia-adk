#!/usr/bin/env node
/**
 * Layer A — Lightweight Diff-Scoped Mutation Kill Verifier.
 *
 * Applies deterministic single-site operator mutations to a target source file
 * inside an isolated temporary workspace copy (never leaving dirty mutations in
 * the caller's tree), executes the provided test command, and asserts that the
 * test suite kills at least `--min-score`% of mutants (preventing phantom coverage).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const OPERATORS = [
  { name: "strict-eq-to-neq", from: "===", to: "!==" },
  { name: "strict-neq-to-eq", from: "!==", to: "===" },
  { name: "gte-to-lt", from: ">=", to: "<" },
  { name: "lte-to-gt", from: "<=", to: ">" },
  { name: "and-to-or", from: "&&", to: "||" },
  { name: "or-to-and", from: "||", to: "&&" },
];

export function generateMutants(source, maxMutants = 12) {
  const lines = source.split("\n");
  const mutants = [];
  for (let i = 0; i < lines.length && mutants.length < maxMutants; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("import ") || trimmed.startsWith("export const ")) {
      continue;
    }
    for (const op of OPERATORS) {
      const idx = line.indexOf(op.from);
      if (idx === -1) continue;
      // Avoid mutating regex literals or comments on the same line
      const commentIdx = line.indexOf("//");
      if (commentIdx !== -1 && idx > commentIdx) continue;
      const mutatedLine = line.slice(0, idx) + op.to + line.slice(idx + op.from.length);
      const nextLines = [...lines];
      nextLines[i] = mutatedLine;
      mutants.push({
        line: i + 1,
        operator: op.name,
        before: trimmed.slice(0, 80),
        after: mutatedLine.trim().slice(0, 80),
        content: nextLines.join("\n"),
      });
      break;
    }
  }
  return mutants;
}

export function runMutationCheck({ filePath, testCmd, rootDir = process.cwd(), maxMutants = 10, minScore = 80 }) {
  const absRoot = path.resolve(rootDir);
  const absFile = path.resolve(absRoot, filePath);
  const relFile = path.relative(absRoot, absFile);
  if (!fs.existsSync(absFile)) {
    throw new Error(`Target file not found: ${absFile}`);
  }
  const original = fs.readFileSync(absFile, "utf8");
  const mutants = generateMutants(original, maxMutants);
  if (mutants.length === 0) {
    return { total: 0, killed: 0, survived: [], score: 100, pass: true };
  }

  // Run mutations in an isolated temp copy of the target file's sibling directory tree (scripts/)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "adk-mut-"));
  const topDir = relFile.split(path.sep)[0];
  try {
    fs.cpSync(path.join(absRoot, topDir), path.join(tmpRoot, topDir), { recursive: true });
    if (fs.existsSync(path.join(absRoot, "package.json"))) {
      fs.copyFileSync(path.join(absRoot, "package.json"), path.join(tmpRoot, "package.json"));
    }
    const targetInTmp = path.join(tmpRoot, relFile);

    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;

    // Baseline must pass first
    const baseRun = spawnSync("bash", ["-lc", testCmd], { cwd: tmpRoot, env: childEnv, encoding: "utf8", timeout: 30000 });
    if (baseRun.status !== 0) {
      throw new Error(`Baseline test command failed (exit=${baseRun.status}): ${(baseRun.stderr || baseRun.stdout || "").slice(0, 300)}`);
    }

    let killed = 0;
    const survived = [];
    for (const m of mutants) {
      fs.writeFileSync(targetInTmp, m.content, "utf8");
      const r = spawnSync("bash", ["-lc", testCmd], { cwd: tmpRoot, env: childEnv, encoding: "utf8", timeout: 20000 });
      if (r.status !== 0) {
        killed++;
      } else {
        survived.push({ line: m.line, operator: m.operator, before: m.before, after: m.after });
      }
    }
    const score = Math.round((killed / mutants.length) * 1000) / 10;
    return { total: mutants.length, killed, survived, score, pass: score >= minScore };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  const opts = { maxMutants: 10, minScore: 80, rootDir: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") opts.filePath = argv[++i];
    else if (argv[i] === "--test") opts.testCmd = argv[++i];
    else if (argv[i] === "--root") opts.rootDir = argv[++i];
    else if (argv[i] === "--max-mutants") opts.maxMutants = Number(argv[++i]);
    else if (argv[i] === "--min-score") opts.minScore = Number(argv[++i]);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts.filePath || !opts.testCmd) {
    console.error("Usage: node scripts/mutation-check.mjs --file <path> --test <cmd> [--max-mutants 10] [--min-score 80]");
    process.exit(2);
  }
  const result = runMutationCheck(opts);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
}
