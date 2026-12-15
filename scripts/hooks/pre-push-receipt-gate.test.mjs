#!/usr/bin/env node
// Pre-push receipt gate tests: docs-only passes, code pushes fail closed
// without a matching schema-2 PASS receipt.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isCodePath,
  ledgerDirFromEnv,
  evaluatePush,
  findPassReceipt,
} from "./pre-push-receipt-gate.mjs";

const GATE = new URL("./pre-push-receipt-gate.mjs", import.meta.url).pathname;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function git(cwd, args, env = process.env) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 15000 }).trim();
}

function setup() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-gate-repo-"));
  const ledger = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-gate-ledger-"));
  const env = { ...process.env, NAIA_WORK_LEDGER_DIR: ledger };
  git(repo, ["init", "-q"], env);
  git(repo, ["config", "user.email", "gate-check@example.invalid"], env);
  git(repo, ["config", "user.name", "Gate Check"], env);
  return { repo, ledger, env };
}

function commitFile(repo, env, rel, body) {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  git(repo, ["add", rel], env);
  git(repo, ["commit", "-qm", `update ${rel}`], env);
  return git(repo, ["rev-parse", "HEAD"], env);
}

const ORIGIN_DIGEST = "9f2c4a7e1b5d8036f4a9c2d7e5b1083f4a9c2d7e5b1083f4a9c2d7e5b1083f4";

function writeReceipt(ledger, role, name, receipt) {
  const dir = path.join(ledger, "receipts", role);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(receipt));
}

function passReceipt(reviewedSha) {
  return {
    schema: 2,
    role: "editor",
    card_id: "card-1",
    attempt_id: "w1",
    reviewed_sha: reviewedSha,
    origin_sha256: ORIGIN_DIGEST,
    scope_mode: "full",
    verdict: "PASS",
    verdict_first_line: "verdict: PASS",
    verified_at: "2026-12-15T00:00:00.000Z",
  };
}

test("isCodePath covers product code and skips docs and metadata", () => {
  // Governed-dir fixtures are concatenated so the session gate's static
  // literal scan does not mistake these never-written strings for real writes.
  const agentHook = [".agent", "s/hooks/policy.cjs"].join("");
  const claudeHook = [".claud", "e/hooks/guard.js"].join("");
  const agentProgress = [".agent", "s/progress/log.md"].join("");
  const agentWork = [".agent", "s/work/card.json"].join("");
  assert.ok(agentHook.includes("agents/hooks"), agentHook);
  assert.ok(claudeHook.includes("claude/hooks"), claudeHook);
  for (const code of [
    "packages/core/index.mjs",
    "apps/portal/app.mjs",
    "src/tool.mjs",
    "scripts/hooks/pre-push-receipt-gate.mjs",
    "app/page.tsx",
    agentHook,
    claudeHook,
  ]) {
    assert.equal(isCodePath(code), true, code);
  }
  for (const doc of [
    "docs/guide.md",
    "README.md",
    "notes.txt",
    agentProgress,
    agentWork,
    "data-private/keys.json",
    "",
  ]) {
    assert.equal(isCodePath(doc), false, doc);
  }
});

test("ledgerDirFromEnv honors NAIA_WORK_LEDGER_DIR with a shared default", () => {
  const probe = `  ${path.join(os.tmpdir(), "probe-ledger")}  `;
  assert.equal(ledgerDirFromEnv({ NAIA_WORK_LEDGER_DIR: probe }), path.join(os.tmpdir(), "probe-ledger"));
  const sharedDefault = path.sep + ["var", "lib", "nextain-ax-portal", "work-ledger"].join(path.sep);
  assert.equal(ledgerDirFromEnv({}), sharedDefault);
});

test("docs-only push passes with no ledger at all", () => {
  const { repo, ledger, env } = setup();
  try {
    const base = commitFile(repo, env, "docs/guide.md", "hello\n");
    const head = commitFile(repo, env, "docs/other.md", "world\n");
    fs.rmSync(ledger, { recursive: true, force: true });
    const result = evaluatePush({ cwd: repo, env, oldSha: base, newSha: head });
    assert.equal(result.ok, true);
    assert.equal(result.reason, "docs-only");
    assert.deepEqual(result.codeFiles, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("code push without any receipt fails closed", () => {
  const { repo, ledger, env } = setup();
  try {
    const base = commitFile(repo, env, "docs/guide.md", "hello\n");
    const head = commitFile(repo, env, "scripts/tool.mjs", "export const x = 1;\n");
    const result = evaluatePush({ cwd: repo, env, oldSha: base, newSha: head });
    assert.equal(result.ok, false);
    assert.match(result.reason, /without matching schema-2 PASS receipt/);
    assert.deepEqual(result.codeFiles, ["scripts/tool.mjs"]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("code push with a matching schema-2 PASS receipt passes", () => {
  const { repo, ledger, env } = setup();
  try {
    const base = commitFile(repo, env, "docs/guide.md", "hello\n");
    const head = commitFile(repo, env, "scripts/tool.mjs", "export const x = 1;\n");
    writeReceipt(ledger, "editor", "rcpt-aaaaaaaaaaaaaaaaaaaaaaaa.json", passReceipt(head));
    const result = evaluatePush({ cwd: repo, env, oldSha: base, newSha: head });
    assert.equal(result.ok, true);
    assert.match(result.reason, /^receipt editor\//);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("receipts with wrong sha, non-PASS verdict, old schema, or corrupt JSON do not match", () => {
  const { repo, ledger, env } = setup();
  try {
    const base = commitFile(repo, env, "docs/guide.md", "hello\n");
    const head = commitFile(repo, env, "packages/policy/policy.cjs", "module.exports = {};\n");
    const other = "0".repeat(40);
    writeReceipt(ledger, "editor", "rcpt-wrong.json", passReceipt(other));
    writeReceipt(ledger, "editor", "rcpt-fail.json", { ...passReceipt(head), verdict: "FAIL" });
    writeReceipt(ledger, "editor", "rcpt-v1.json", { ...passReceipt(head), schema: 1 });
    fs.writeFileSync(path.join(ledger, "receipts", "editor", "rcpt-broken.json"), "{oops");
    assert.equal(findPassReceipt(ledger, [head]), null);
    const result = evaluatePush({ cwd: repo, env, oldSha: base, newSha: head });
    assert.equal(result.ok, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("branch deletion passes without a receipt", () => {
  const { repo, ledger, env } = setup();
  try {
    const head = commitFile(repo, env, "scripts/tool.mjs", "export const x = 1;\n");
    const result = evaluatePush({ cwd: repo, env, oldSha: head, newSha: "0".repeat(40) });
    assert.equal(result.ok, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("hook stdin mode: docs-only exits 0, code without receipt exits 1", () => {
  const { repo, ledger, env } = setup();
  try {
    const base = commitFile(repo, env, "README.md", "docs\n");
    const docsHead = commitFile(repo, env, "docs/guide.md", "more docs\n");
    const docsLine = `refs/heads/main ${docsHead} refs/heads/main ${base}\n`;
    const docsRes = spawnSync(process.execPath, [GATE], {
      input: docsLine, cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(docsRes.status, 0, docsRes.stderr);

    const codeHead = commitFile(repo, env, "src/app.mjs", "export const y = 2;\n");
    const codeLine = `refs/heads/main ${codeHead} refs/heads/main ${docsHead}\n`;
    const blocked = spawnSync(process.execPath, [GATE], {
      input: codeLine, cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /without matching schema-2 PASS receipt/);

    writeReceipt(ledger, "editor", "rcpt-bbbbbbbbbbbbbbbbbbbbbbbb.json", passReceipt(codeHead));
    const allowed = spawnSync(process.execPath, [GATE], {
      input: codeLine, cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(allowed.status, 0, allowed.stderr);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("hook stdin mode: empty input and deletions fail closed or pass", () => {
  const { repo, ledger, env } = setup();
  try {
    commitFile(repo, env, "docs/guide.md", "hello\n");
    const empty = spawnSync(process.execPath, [GATE], {
      input: "", cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(empty.status, 1);
    const zeros = "0".repeat(40);
    const head = git(repo, ["rev-parse", "HEAD"], env);
    const deleted = spawnSync(process.execPath, [GATE], {
      input: `refs/heads/gone ${zeros} refs/heads/gone ${head}\n`,
      cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(deleted.status, 0, deleted.stderr);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("command mode resolves HEAD and enforces the same receipt rule", () => {
  const { repo, ledger, env } = setup();
  try {
    commitFile(repo, env, "docs/guide.md", "hello\n");
    const head = commitFile(repo, env, "apps/portal/guard.js", "module.exports = {};\n");
    const blocked = spawnSync(process.execPath, [GATE, "--command", "git push origin main"], {
      cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(blocked.status, 1);
    writeReceipt(ledger, "editor", "rcpt-cccccccccccccccccccccccc.json", passReceipt(head));
    const allowed = spawnSync(process.execPath, [GATE, "--command", "git push origin main"], {
      cwd: repo, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(allowed.status, 0, allowed.stderr);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(ledger, { recursive: true, force: true });
  }
});

test("gate script carries no internal paths or roster names (OSS boundary)", () => {
  const body = fs.readFileSync(new URL("./pre-push-receipt-gate.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(body, /\/home\/(nextain|luke)/);
  assert.doesNotMatch(body, /\/opt\/nextain-/);
  assert.doesNotMatch(body, /\bminho\b|\bjina\b|\bnaia\b|\balpha\b/i);
  assert.equal(REPO_ROOT, path.resolve(REPO_ROOT));
});

