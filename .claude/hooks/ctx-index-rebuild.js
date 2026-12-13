#!/usr/bin/env node
/**
 * ctx-index-rebuild.js — PostToolUse hook (Edit|MultiEdit|Write|apply_patch)
 *
 * When any `.agents/context/atoms/*.json`, `.agents/context/atoms.fork/*.json`,
 * or `.agents/context/*.yaml` file is written, rebuilds the deterministic
 * compiled index `.agents/context/.ctx-index.json` via `ctx-core.cjs`.
 *
 * Fail-open: any error (bad stdin, unknown tool, unresolved root) exits 0
 * with empty stdout so the hook never blocks the editing session.
 */

const fs = require("fs");
const path = require("path");

const ALLOWED_TOOLS = new Set(["Edit", "MultiEdit", "Write", "apply_patch"]);
const CTX_WRITE_RE = /\.agents\/context\/(?:atoms\/[^/]+\.json|atoms\.fork\/[^/]+\.json|[^/]+\.yaml)$/;

let ctxCore = null;
try {
  ctxCore = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "ctx-core.cjs"));
} catch {
  try {
    ctxCore = require(path.join(__dirname, "ctx-core.cjs"));
  } catch {
    ctxCore = null;
  }
}

function deriveRepoRoot(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return null;
  const normalized = filePath.replace(/\\/g, "/");
  const marker = "/.agents/context/";
  const idx = normalized.lastIndexOf(marker);
  if (idx > 0) {
    const candidate = normalized.slice(0, idx) || "/";
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* fall through to cwd fallback */
    }
  }
  try {
    if (normalized.startsWith(".agents/context/")) return process.cwd();
  } catch {
    /* ignore */
  }
  return process.cwd();
}

async function main() {
  let input = "";
  try {
    for await (const chunk of process.stdin) input += chunk;
  } catch {
    process.exit(0);
  }

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    process.exit(0);
  }

  const toolName = data.tool_name || data.tool || "";
  const filePath = data.tool_input?.file_path || data.parameters?.file_path || data.file_path || "";

  if (!ALLOWED_TOOLS.has(toolName)) process.exit(0);

  const normalized = String(filePath).replace(/\\/g, "/");
  if (!normalized || !CTX_WRITE_RE.test(normalized)) process.exit(0);

  try {
    if (!ctxCore) process.exit(0);
    const repoRoot = deriveRepoRoot(String(filePath));
    if (!repoRoot) process.exit(0);
    ctxCore.buildIndex(repoRoot);
  } catch {
    /* fail-open */
  }
  process.exit(0);
}

main().catch(() => process.exit(0));
