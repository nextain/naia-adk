#!/usr/bin/env node
/**
 * Pre-push receipt gate: standalone Git `pre-push` hook and agy adapter helper.
 *
 * Blocks code pushes without a matching canonical schema-2 PASS receipt in
 * `${NAIA_WORK_LEDGER_DIR}/receipts/*` (reviewed_sha must equal a pushed
 * commit). Docs-only pushes pass cleanly. Unknown push ranges fail closed.
 *
 * Product-code paths (repo-relative):
 *   packages/**, apps/**, src/**, scripts/**, app/**,
 *   .agents/hooks/**, .claude/hooks/**
 *
 * Usage as a Git hook (reads `<local ref> <local sha> <remote ref> <remote sha>`
 * lines on stdin, exit 0 = allow, exit 1 = block):
 *   node scripts/hooks/pre-push-receipt-gate.mjs
 *
 * Usage from the agy adapter (resolves the push range from git state):
 *   node scripts/hooks/pre-push-receipt-gate.mjs --command "git push origin main"
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const CODE_PATH_PREFIXES = [
  "packages/",
  "apps/",
  "src/",
  "scripts/",
  "app/",
  ".agents/hooks/",
  ".claude/hooks/",
];

export const DEFAULT_LEDGER_DIR = "/var/lib/nextain-ax-portal/work-ledger";
const ZERO_SHA_RE = /^0+$/;
const MAX_REV_LIST = 200;

/** Repo-relative code path? (forward slashes, no leading ./). */
export function isCodePath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized) return false;
  return CODE_PATH_PREFIXES.some(
    (prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix),
  );
}

export function ledgerDirFromEnv(env = process.env) {
  const override = typeof env?.NAIA_WORK_LEDGER_DIR === "string" ? env.NAIA_WORK_LEDGER_DIR.trim() : "";
  return override || DEFAULT_LEDGER_DIR;
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

/** Commits in (oldSha, newSha]; new branch (all-zero oldSha) diffs against the empty tree. */
export function pushedShas({ cwd, oldSha, newSha }) {
  const localNew = String(newSha || "");
  if (!localNew || ZERO_SHA_RE.test(localNew)) return [];
  if (!oldSha || ZERO_SHA_RE.test(String(oldSha))) {
    try {
      return git(["rev-list", localNew, "--not", "--all", "--max-count", String(MAX_REV_LIST)], cwd)
        .split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      return [localNew];
    }
  }
  try {
    return git(["rev-list", `${oldSha}..${localNew}`, "--max-count", String(MAX_REV_LIST)], cwd)
      .split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return [localNew];
  }
}

/** Changed repo-relative paths between oldSha and newSha; null when undeterminable (fail-closed). */
export function changedFiles({ cwd, oldSha, newSha }) {
  const localNew = String(newSha || "");
  if (!localNew || ZERO_SHA_RE.test(localNew)) return [];
  const old = String(oldSha || "");
  if (!old || ZERO_SHA_RE.test(old)) {
    // New branch (or unresolvable upstream, as in --command mode without a
    // tracking ref): every file in the tip counts as changed. `git ls-tree`
    // lists the tip tree directly, unlike `git diff` against the empty tree,
    // which needs an empty-tree object that fresh clones often lack (that
    // made --command mode fail closed even with a valid PASS receipt).
    try {
      return git(["ls-tree", "-r", "--name-only", localNew], cwd)
        .split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      return null;
    }
  }
  try {
    return git(["diff", "--name-only", old, localNew], cwd)
      .split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Evaluate one push range.
 * Returns { ok: true } for docs-only pushes (or branch deletions) and for code
 * pushes with a matching schema-2 PASS receipt; otherwise { ok: false, reason }.
 */
export function evaluatePush({ cwd, env = process.env, oldSha, newSha }) {
  const files = changedFiles({ cwd, oldSha, newSha });
  if (files === null) {
    return { ok: false, reason: "[receipt-push-gate] cannot determine pushed files (fail-closed).", codeFiles: [], files: [] };
  }
  const codeFiles = files.filter(isCodePath);
  if (codeFiles.length === 0) {
    return { ok: true, reason: "docs-only", codeFiles, files };
  }
  const shas = pushedShas({ cwd, oldSha, newSha });
  if (newSha && !ZERO_SHA_RE.test(String(newSha)) && !shas.includes(String(newSha))) {
    shas.push(String(newSha));
  }
  const match = findPassReceipt(ledgerDirFromEnv(env), shas);
  if (match) {
    return { ok: true, reason: `receipt ${match.role}/${match.file}`, codeFiles, files, match };
  }
  const shown = codeFiles.slice(0, 5).join(", ");
  return {
    ok: false,
    reason: `[receipt-push-gate] code push without matching schema-2 PASS receipt (reviewed_sha must equal a pushed commit): ${shown}${codeFiles.length > 5 ? ", ..." : ""}`,
    codeFiles,
    files,
  };
}

/** Resolve a `git push` command to { oldSha, newSha } from local git state. */
export function resolveCommandRange(command, cwd) {
  const text = String(command || "");
  const dryRun = /(^|\s)--dry-run(?=(\s|$|=))/.test(text);
  let newSha = "";
  try {
    newSha = git(["rev-parse", "HEAD"], cwd);
  } catch {
    return { oldSha: null, newSha: null, dryRun, error: "no HEAD" };
  }
  let oldSha = null;
  for (const args of [["rev-parse", "--verify", "@{upstream}"], ["rev-parse", "--verify", "@{u}"]]) {
    try {
      oldSha = git(args, cwd);
      break;
    } catch {
      oldSha = null;
    }
  }
  if (!oldSha) {
    try {
      const branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd);
      const remote = git(["config", `branch.${branch}.remote`], cwd);
      const merge = git(["config", `branch.${branch}.merge`], cwd);
      if (remote && merge) {
        const short = merge.replace(/^refs\/heads\//, "");
        oldSha = git(["rev-parse", "--verify", `${remote}/${short}`], cwd);
      }
    } catch {
      oldSha = null;
    }
  }
  return { oldSha: oldSha || "0".repeat(40), newSha, dryRun, error: null };
}

/** First canonical schema-2 PASS receipt whose reviewed_sha is in `shas`; null otherwise. */
export function findPassReceipt(ledgerDir, shas) {
  const wanted = new Set((shas || []).map(String).filter(Boolean));
  if (wanted.size === 0) return null;
  let roles = [];
  try {
    roles = fs.readdirSync(path.join(ledgerDir, "receipts"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const role of roles.sort()) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(ledgerDir, "receipts", role))
        .filter((name) => name.endsWith(".json")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      let receipt = null;
      try {
        receipt = JSON.parse(fs.readFileSync(path.join(ledgerDir, "receipts", role, file), "utf8"));
      } catch {
        continue;
      }
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) continue;
      if (receipt.schema !== 2) continue;
      if (String(receipt.verdict || "").toUpperCase() !== "PASS") continue;
      if (typeof receipt.reviewed_sha !== "string" || !wanted.has(receipt.reviewed_sha)) continue;
      return { role, file, receipt };
    }
  }
  return null;
}

function readStdin() {
  if (process.stdin.isTTY) return "";
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseHookLines(text) {
  const pushes = [];
  for (const line of String(text || "").split("\n")) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 4) continue;
    pushes.push({ localRef: parts[0], newSha: parts[1], remoteRef: parts[2], oldSha: parts[3] });
  }
  return pushes;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  const args = process.argv.slice(2);
  const commandIndex = args.indexOf("--command");
  const cwd = process.cwd();
  const env = process.env;
  let ranges = [];
  if (commandIndex >= 0) {
    const command = args[commandIndex + 1] || "";
    const range = resolveCommandRange(command, cwd);
    if (range.error || !range.newSha) {
      console.error(`[receipt-push-gate] cannot resolve push range (fail-closed): ${range.error || "unknown"}`);
      process.exit(1);
    }
    ranges = [{ oldSha: range.oldSha, newSha: range.newSha }];
  } else {
    const pushes = parseHookLines(readStdin());
    if (pushes.length === 0) {
      console.error("[receipt-push-gate] no push lines on stdin (fail-closed).");
      process.exit(1);
    }
    ranges = pushes
      .filter((push) => !ZERO_SHA_RE.test(push.newSha))
      .map((push) => ({ oldSha: push.oldSha, newSha: push.newSha }));
    if (ranges.length === 0) {
      process.exit(0);
    }
  }
  let blocked = null;
  for (const range of ranges) {
    const result = evaluatePush({ cwd, env, oldSha: range.oldSha, newSha: range.newSha });
    if (!result.ok) {
      blocked = result.reason;
      break;
    }
  }
  if (blocked) {
    console.error(blocked);
    process.exit(1);
  }
  process.exit(0);
}
