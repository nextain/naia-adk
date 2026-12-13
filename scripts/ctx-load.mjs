#!/usr/bin/env node
/**
 * ctx-load.mjs — thin ESM CLI over `.agents/hooks/core/ctx-core.cjs`.
 *
 * Usage:
 *   node scripts/ctx-load.mjs build [--root <dir>]
 *   node scripts/ctx-load.mjs validate [--root <dir>] [--check-index] [--json]
 *   node scripts/ctx-load.mjs list [--root <dir>] [--tag <t>] [--scope always|on_demand] [--json]
 *   node scripts/ctx-load.mjs get <id...> [--root <dir>] [--format compact|pretty]
 *   node scripts/ctx-load.mjs match [--root <dir>] [--path <p>] [--tool <t>] [--cmd <c>]
 *                              [--prompt <s>] [--task <k>] [--session <id>] [--agent <id>]
 *                              [--cap <bytes>] [--no-dedup]
 *
 * `match` is fail-open: it always exits 0 and prints the `[adk-ctx]...`
 * envelope or nothing.
 */

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ctxCore = require(path.join(here, "..", ".agents", "hooks", "core", "ctx-core.cjs"));

function usage(exitCode = 2) {
  process.stderr.write(
    [
      "Usage:",
      "  node scripts/ctx-load.mjs build [--root <dir>]",
      "  node scripts/ctx-load.mjs validate [--root <dir>] [--check-index] [--json]",
      "  node scripts/ctx-load.mjs list [--root <dir>] [--tag <t>] [--scope always|on_demand] [--json]",
      "  node scripts/ctx-load.mjs get <id...> [--root <dir>] [--format compact|pretty]",
      "  node scripts/ctx-load.mjs match [--root <dir>] [--path <p>] [--tool <t>] [--cmd <c>]",
      "                               [--prompt <s>] [--task <k>] [--session <id>] [--agent <id>]",
      "                               [--cap <bytes>] [--no-dedup]",
      "",
    ].join("\n"),
  );
  process.exit(exitCode);
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-dedup" || arg === "--check-index" || arg === "--json") {
      flags[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        process.stderr.write(`flag ${arg} requires a value\n`);
        usage();
      }
      flags[key] = value;
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function resolveRoot(flags) {
  return flags.root ? path.resolve(flags.root) : process.cwd();
}

function cmdBuild(flags) {
  const root = resolveRoot(flags);
  try {
    const res = ctxCore.buildIndex(root);
    process.stdout.write(`built ${res.path} (${res.count} atoms, ${res.bytes}B)\n`);
  } catch (err) {
    process.stderr.write(`build failed: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
}

function cmdValidate(flags) {
  const root = resolveRoot(flags);
  let result;
  try {
    result = ctxCore.validateAtoms(root, { checkIndex: Boolean(flags.checkIndex) });
  } catch (err) {
    process.stderr.write(`validate failed: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(result) + "\n");
  } else if (result.ok) {
    const suffix = flags.checkIndex ? " (index in sync)" : "";
    process.stdout.write(`ctx atoms OK${suffix}: ${root}\n`);
  } else {
    for (const err of result.errors) process.stderr.write(`error: ${err}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

function cmdList(flags) {
  const root = resolveRoot(flags);
  let atoms;
  try {
    atoms = ctxCore.listAtoms({ repoRoot: root, tag: flags.tag, scope: flags.scope });
  } catch (err) {
    process.stderr.write(`list failed: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(atoms) + "\n");
  } else {
    for (const a of atoms) {
      process.stdout.write(`${a.id} pri=${a.pri} scope=${a.scope} ${a.hint}\n`);
    }
  }
}

function cmdGet(positional, flags) {
  if (positional.length === 0) {
    process.stderr.write("get requires at least one <id>\n");
    usage();
  }
  const format = flags.format || "pretty";
  if (format !== "compact" && format !== "pretty") {
    process.stderr.write("--format must be compact|pretty\n");
    usage();
  }
  const root = resolveRoot(flags);
  let result;
  try {
    result = ctxCore.getAtoms({ repoRoot: root, ids: positional });
  } catch (err) {
    process.stderr.write(`get failed: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
  for (const atom of result.found) {
    process.stdout.write((format === "compact" ? JSON.stringify(atom) : JSON.stringify(atom, null, 2)) + "\n");
  }
  if (result.missing.length > 0) {
    for (const id of result.missing) process.stderr.write(`unknown atom id: ${id}\n`);
    process.exit(1);
  }
}

function cmdMatch(flags) {
  const root = resolveRoot(flags);
  let cap;
  if (flags.cap !== undefined) {
    cap = Number(flags.cap);
    if (!Number.isFinite(cap) || cap <= 0) {
      process.stderr.write("--cap must be a positive number of bytes\n");
      usage();
    }
    cap = Math.floor(cap);
  }
  // Fail-open: any error inside matchAtoms already yields an empty result.
  const result = ctxCore.matchAtoms({
    repoRoot: root,
    path: flags.path,
    tool: flags.tool,
    cmd: flags.cmd,
    prompt: flags.prompt,
    task: flags.task,
    sessionId: flags.session,
    agentId: flags.agent,
    cap,
    noDedup: Boolean(flags.noDedup),
    env: process.env,
  });
  if (result.text) process.stdout.write(result.text + "\n");
  process.exit(0);
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const [command, ...rest] = positional;
if (command === "build") cmdBuild(flags);
else if (command === "validate") cmdValidate(flags);
else if (command === "list") cmdList(flags);
else if (command === "get") cmdGet(rest, flags);
else if (command === "match") cmdMatch(flags);
else {
  if (command !== undefined) process.stderr.write(`unknown command: ${command}\n`);
  usage();
}
