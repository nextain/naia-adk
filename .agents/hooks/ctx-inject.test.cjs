#!/usr/bin/env node
/**
 * ctx-inject.test.cjs — P5 Commit 3 risk-based tests (T1/T5/T12/T19/T20).
 *
 * Covers `.claude/hooks/ctx-inject.js` (Claude/Muse PreToolUse +
 * UserPromptSubmit), `.agents/hooks/agy-ctx-inject.mjs` (run from
 * cwd=.agents/), and the `session-inject.js` per-turn delta + `no-harness`
 * opt-out + `post-compact-context.js` ledger reset at the hook-envelope level.
 * Core matcher/dedup invariants live in `scripts/ctx-load.test.mjs` and
 * `.agents/hooks/core/harness-session-inject.test.js`.
 *
 * T1  Negative: malformed stdin, unknown event, empty stdin, `..` traversal.
 * T5  Dedup: same PreToolUse trigger x5 in one session injects once.
 * T12 Compatibility: identical atom IDs across Claude hook, `ctx-core`
 *     direct match, and agy queue+flush — incl. `read_file` (Muse native
 *     passthrough -> `Read`) and `multi_edit` (-> `MultiEdit`).
 * T19 Delta `session-inject`: unbound prompt turn 1 emits, repeat is silent,
 *     post-compact re-emits, empty prompt + opt-out stay silent.
 * T20 Antigravity: PreToolUse queues + returns {}, PreInvocation flushes a
 *     strict `injectSteps` envelope (no `additionalContext`/`BeforeAgent`).
 */

"use strict";

const assert = require("assert");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { test, after } = require("node:test");

const repoRoot = path.resolve(__dirname, "..", "..");
const ctxInjectHook = path.join(repoRoot, ".claude", "hooks", "ctx-inject.js");
const ctxIndexRebuildHook = path.join(repoRoot, ".claude", "hooks", "ctx-index-rebuild.js");
const sessionInjectHook = path.join(repoRoot, ".claude", "hooks", "session-inject.js");
const codexSessionInjectHook = path.join(repoRoot, ".codex", "hooks", "session-inject.cjs");
const postCompactHook = path.join(repoRoot, ".claude", "hooks", "post-compact-context.js");
const agyCwd = path.join(repoRoot, ".agents");
const agyHook = "./hooks/agy-ctx-inject.mjs";
const ctxCore = require(path.join(repoRoot, ".agents", "hooks", "core", "ctx-core.cjs"));

const EDIT_PATH = ".agents/context/agents-rules.json";
const PROMPT_TDD = "unit test design edge cases TDD regression review";

let seq = 0;
const sessionIds = [];
function sid(tag) {
  seq += 1;
  const id = `ctx-inject-test-${process.pid}-${Date.now()}-${tag}-${seq}`;
  sessionIds.push(id);
  return id;
}

after(() => {
  for (const id of sessionIds) {
    try {
      ctxCore.resetSessionLedgers({ repoRoot, sessionId: id });
    } catch {
      /* best-effort */
    }
  }
});

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith("NAIA_CTX_") || key.startsWith("NAIA_SESSION_INJECT")) delete env[key];
  }
  env.NAIA_CTX_DYNAMIC = "on";
  return env;
}

function runNode(script, input, opts = {}) {
  return spawnSync(process.execPath, [script], {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    timeout: 15000,
    env: cleanEnv(opts.env),
  });
}

function runClaude(input, extraEnv) {
  return runNode(ctxInjectHook, input, { env: extraEnv });
}

function runAgy(event, input, extraEnv) {
  const res = spawnSync(process.execPath, [agyHook, event], {
    cwd: agyCwd,
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    timeout: 15000,
    env: cleanEnv(extraEnv),
  });
  return res;
}

function claudeIds(stdout) {
  const envelope = JSON.parse(stdout);
  assert.ok(envelope.hookSpecificOutput, "missing hookSpecificOutput");
  const ctx = envelope.hookSpecificOutput.additionalContext;
  assert.ok(typeof ctx === "string" && ctx.startsWith("[adk-ctx]"), "missing [adk-ctx] prefix");
  return JSON.parse(ctx.slice("[adk-ctx]".length)).atoms.map((a) => a.id);
}

function agyIds(stdout) {
  const envelope = JSON.parse(stdout);
  assert.deepEqual(Object.keys(envelope).sort(), ["injectSteps"], "agy envelope must be exactly {injectSteps}");
  assert.equal(envelope.injectSteps.length, 1);
  const inner = envelope.injectSteps[0].systemMessage;
  assert.deepEqual(Object.keys(inner), ["systemMessage"], "inner envelope must be exactly {systemMessage}");
  assert.ok(inner.systemMessage.startsWith("[adk-ctx]"), "missing [adk-ctx] prefix");
  assert.ok(!stdout.includes("additionalContext"), "agy output must not contain additionalContext");
  assert.ok(!stdout.includes("BeforeAgent"), "agy output must not contain BeforeAgent");
  return JSON.parse(inner.systemMessage.slice("[adk-ctx]".length)).atoms.map((a) => a.id);
}

/* ---------------- T1: negative / fail-open ---------------- */

test("T1 ctx-inject: malformed stdin exits 0 with empty stdout", () => {
  const res = runClaude("not json{{{");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "");
});

test("T1 ctx-inject: unknown event exits 0 with empty stdout", () => {
  const res = runClaude({ hook_event_name: "Stop", cwd: repoRoot, session_id: sid("t1") });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "");
});

test("T1 ctx-inject: empty stdin exits 0 with empty stdout", () => {
  const res = runClaude("");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "");
});

test("T1 ctx-inject: traversal path is ignored", () => {
  const res = runClaude({
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: sid("t1"),
    tool_name: "",
    tool_input: { file_path: "../../etc/passwd" },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "");
});

test("T1 agy: malformed stdin, unknown event, SessionStart, PostToolUse return {}", () => {
  for (const [event, input] of [
    ["PreToolUse", "bad{{{"],
    ["BeforeAgent", { cwd: repoRoot, sessionId: sid("t1") }],
    ["SessionStart", { cwd: repoRoot, sessionId: sid("t1") }],
    ["PostToolUse", { cwd: repoRoot, sessionId: sid("t1") }],
  ]) {
    const res = runAgy(event, input);
    assert.equal(res.status, 0, `${event}: ${res.stderr}`);
    assert.equal(res.stdout, "{}", `${event} must return exactly {}`);
  }
});

/* ---------------- T5: per-session dedup ---------------- */

test("T5 ctx-inject: same PreToolUse trigger five times injects once", () => {
  const id = sid("t5");
  const input = {
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: id,
    tool_name: "Edit",
    tool_input: { file_path: EDIT_PATH },
  };
  const seen = [];
  for (let n = 0; n < 5; n += 1) {
    const res = runClaude(input);
    assert.equal(res.status, 0, `call ${n}: ${res.stderr}`);
    seen.push(res.stdout);
  }
  // Call 0 injects the matched atom (ctx-authoring); calls 1-4 are silent (dedup).
  assert.deepEqual(claudeIds(seen[0]), ["ctx-authoring"]);
  for (let n = 1; n < 5; n += 1) {
    assert.equal(seen[n], "", `call ${n} must be silent (dedup)`);
  }
});

/* ---------------- T12: cross-CLI compatibility ---------------- */

test("T12 identical atom IDs: Claude hook vs ctx-core direct match", () => {
  const id = sid("t12");
  const res = runClaude({
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: id,
    tool_name: "Edit",
    tool_input: { file_path: EDIT_PATH },
  });
  assert.equal(res.status, 0, res.stderr);
  const viaHook = claudeIds(res.stdout);
  const direct = ctxCore
    .matchAtoms({ repoRoot, tool: "Edit", path: EDIT_PATH, noDedup: true })
    .atoms.map((a) => a.id);
  assert.deepEqual(viaHook, direct);
  assert.deepEqual(viaHook, ["ctx-authoring"]);
});

test("T12 read_file (Muse passthrough) canonicalizes to Read with identical IDs", () => {
  const a = runClaude({
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: sid("t12a"),
    tool_name: "read_file",
    tool_input: { file_path: EDIT_PATH },
  });
  const b = runClaude({
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: sid("t12b"),
    tool_name: "Read",
    tool_input: { file_path: EDIT_PATH },
  });
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.deepEqual(claudeIds(a.stdout), claudeIds(b.stdout));
  assert.ok(claudeIds(a.stdout).length > 0, "path signal must match atoms");
});

test("T12 multi_edit canonicalizes to MultiEdit with identical IDs", () => {
  const a = runClaude({
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: sid("t12c"),
    tool_name: "multi_edit",
    tool_input: { file_path: EDIT_PATH },
  });
  const b = runClaude({
    hook_event_name: "PreToolUse",
    cwd: repoRoot,
    session_id: sid("t12d"),
    tool_name: "MultiEdit",
    tool_input: { file_path: EDIT_PATH },
  });
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.deepEqual(claudeIds(a.stdout), claudeIds(b.stdout));
});

test("T12 agy queue+flush from cwd=.agents/ matches Claude hook IDs", () => {
  const id = sid("t12agy");
  const queued = runAgy("PreToolUse", {
    cwd: repoRoot,
    sessionId: id,
    tool: "edit_file",
    file_path: EDIT_PATH,
  });
  assert.equal(queued.status, 0, queued.stderr);
  assert.equal(queued.stdout, "{}", "PreToolUse must return {} and only queue");
  const flushed = runAgy("PreInvocation", { cwd: repoRoot, sessionId: id, invocationNum: 1 });
  assert.equal(flushed.status, 0, flushed.stderr);
  const hookIds = claudeIds(
    runClaude({
      hook_event_name: "PreToolUse",
      cwd: repoRoot,
      session_id: sid("t12ref"),
      tool_name: "Edit",
      tool_input: { file_path: EDIT_PATH },
    }).stdout,
  );
  assert.deepEqual(agyIds(flushed.stdout), hookIds);
});

test("T12 agy multi_edit queues path-matched IDs (tool signal absent)", () => {
  const id = sid("t12agym");
  const queued = runAgy("PreToolUse", {
    cwd: repoRoot,
    sessionId: id,
    tool: "multi_edit",
    file_path: EDIT_PATH,
  });
  assert.equal(queued.stdout, "{}");
  const flushed = runAgy("PreInvocation", { cwd: repoRoot, sessionId: id, invocationNum: 1 });
  // No atom lists MultiEdit in when.tools, so only the path signal matches
  // (ctx-authoring); hook-level multi_edit and MultiEdit agree (see above).
  assert.deepEqual(agyIds(flushed.stdout), ["ctx-authoring"]);
});

/* ---------------- T19: session-inject delta (hook level) ---------------- */

test("T19 session-inject: unbound prompt turn 1 emits, repeat is silent", () => {
  const id = sid("t19");
  const input = { cwd: repoRoot, session_id: id, prompt: PROMPT_TDD };
  const first = runNode(sessionInjectHook, input);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes("[adk-ctx]"), "turn 1 must inject dynamic atoms");
  assert.ok(claudeIds(first.stdout).includes("test-design"));
  const second = runNode(sessionInjectHook, input);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, "", "repeat prompt must be silent (dedup)");
});

test("T19 session-inject: post-compact reset re-emits exactly once", () => {
  const id = sid("t19c");
  const input = { cwd: repoRoot, session_id: id, prompt: PROMPT_TDD };
  assert.ok(runNode(sessionInjectHook, input).stdout.includes("[adk-ctx]"));
  assert.equal(runNode(sessionInjectHook, input).stdout, "");
  const pcc = runNode(postCompactHook, { session_id: id, cwd: repoRoot });
  assert.equal(pcc.status, 0, pcc.stderr);
  assert.ok(JSON.parse(pcc.stdout).additionalContext.includes("boot-core.json"));
  const afterCompact = runNode(sessionInjectHook, input);
  assert.ok(afterCompact.stdout.includes("[adk-ctx]"), "post-compact must re-inject once");
  assert.equal(runNode(sessionInjectHook, input).stdout, "", "then silent again");
});

test("T19 session-inject: empty prompt and CLAUDE_HARNESS=off stay silent", () => {
  const id = sid("t19s");
  const empty = runNode(sessionInjectHook, { cwd: repoRoot, session_id: id });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "", "empty prompt on unbound session must be silent");
  const off = runNode(
    sessionInjectHook,
    { cwd: repoRoot, session_id: sid("t19o"), prompt: PROMPT_TDD },
    { env: { CLAUDE_HARNESS: "off" } },
  );
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, "", "CLAUDE_HARNESS=off must be silent");
});

test("T19 session-inject: .claude/no-harness marker stays silent", () => {
  const marker = path.join(repoRoot, ".claude", "no-harness");
  assert.ok(!fs.existsSync(marker), "precondition: no stray no-harness marker");
  fs.writeFileSync(marker, "");
  try {
    const res = runNode(sessionInjectHook, {
      cwd: repoRoot,
      session_id: sid("t19m"),
      prompt: PROMPT_TDD,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "", "no-harness marker must silence the hook");
  } finally {
    fs.rmSync(marker, { force: true });
  }
  assert.ok(!fs.existsSync(marker), "marker must be removed after the test");
});

/* ---------------- T20: antigravity ---------------- */

test("T20 agy PreToolUse returns {} and queues; PreInvocation flushes strict injectSteps", () => {
  const id = sid("t20");
  const queued = runAgy("PreToolUse", {
    cwd: repoRoot,
    sessionId: id,
    tool: "edit_file",
    file_path: EDIT_PATH,
  });
  assert.equal(queued.status, 0, queued.stderr);
  assert.equal(queued.stdout, "{}", "PreToolUse must return exactly {}");
  const flushed = runAgy("PreInvocation", { cwd: repoRoot, sessionId: id, invocationNum: 1 });
  assert.equal(flushed.status, 0, flushed.stderr);
  assert.deepEqual(agyIds(flushed.stdout), ["ctx-authoring"]);
  const again = runAgy("PreInvocation", { cwd: repoRoot, sessionId: id, invocationNum: 2 });
  assert.equal(again.stdout, "{}", "second flush must be empty (dedup)");
});

test("T20 agy PreInvocation invocationNum 0 matches lastUserInput", () => {
  const id = sid("t20zero");
  const res = runAgy("PreInvocation", {
    cwd: repoRoot,
    sessionId: id,
    invocationNum: 0,
    lastUserInput: PROMPT_TDD,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(agyIds(res.stdout).includes("test-design"));
});

test("T20 agy resolves repoRoot from workspacePaths and __dirname fallback", () => {
  const id = sid("t20root");
  const queued = runAgy("PreToolUse", {
    workspacePaths: [repoRoot],
    sessionId: id,
    tool: "edit_file",
    file_path: EDIT_PATH,
  });
  assert.equal(queued.stdout, "{}");
  const flushed = runAgy("PreInvocation", { sessionId: id, invocationNum: 1 });
  assert.equal(flushed.status, 0, flushed.stderr);
  assert.deepEqual(agyIds(flushed.stdout), ["ctx-authoring"]);
});

/* ---------------- PostToolUse: ctx-index-rebuild.js ---------------- */

test("ctx-index-rebuild.js rebuilds .ctx-index.json on Edit/MultiEdit/Write/apply_patch for atoms", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-rebuild-test-"));
  const atomsDir = path.join(scratch, ".agents", "context", "atoms");
  const indexPath = path.join(scratch, ".agents", "context", ".ctx-index.json");
  const atomPath = path.join(atomsDir, "sample-atom.json");
  fs.mkdirSync(atomsDir, { recursive: true });
  fs.writeFileSync(
    atomPath,
    JSON.stringify(
      {
        v: 1,
        id: "sample-atom",
        scope: "on_demand",
        pri: 70,
        enf: "none",
        tags: ["sample"],
        hint: "sample rebuild test atom",
        when: { kw: ["sample-rebuild"] },
        r: ["Sample rule for rebuild test."],
        refs: [],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  try {
    for (const toolName of ["Edit", "MultiEdit", "Write", "apply_patch"]) {
      fs.rmSync(indexPath, { force: true });
      assert.ok(!fs.existsSync(indexPath), `precondition: index absent before ${toolName}`);
      const res = runNode(ctxIndexRebuildHook, {
        hook_event_name: "PostToolUse",
        tool_name: toolName,
        tool_input: { file_path: atomPath },
      });
      assert.equal(res.status, 0, `${toolName}: ${res.stderr}`);
      assert.equal(res.stdout, "", `${toolName}: stdout must be empty`);
      assert.ok(fs.existsSync(indexPath), `${toolName}: .ctx-index.json must be rebuilt`);
      const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      assert.ok(
        index.atoms.some((a) => a.id === "sample-atom"),
        `${toolName}: rebuilt index must contain sample-atom`,
      );
    }

    // Unrelated file edit must NOT rebuild the index.
    fs.rmSync(indexPath, { force: true });
    const unrelated = runNode(ctxIndexRebuildHook, {
      hook_event_name: "PostToolUse",
      tool_name: "Edit",
      tool_input: { file_path: path.join(scratch, "src", "app.ts") },
    });
    assert.equal(unrelated.status, 0, unrelated.stderr);
    assert.ok(!fs.existsSync(indexPath), "unrelated file must not trigger index rebuild");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

/* ---------------- Codex UserPromptSubmit opt-out ---------------- */

test("codex session-inject UserPromptSubmit honors CODEX_HARNESS=off and .codex/no-harness", () => {
  // Control: without opt-out, matching prompt injects [adk-ctx].
  const control = runNode(codexSessionInjectHook, {
    hook_event_name: "UserPromptSubmit",
    cwd: repoRoot,
    session_id: sid("codex-ctrl"),
    prompt: PROMPT_TDD,
  });
  assert.equal(control.status, 0, control.stderr);
  assert.ok(control.stdout.includes("[adk-ctx]"), "control must inject dynamic atoms");

  // Env opt-out: CODEX_HARNESS=off stays silent.
  const envOff = runNode(
    codexSessionInjectHook,
    {
      hook_event_name: "UserPromptSubmit",
      cwd: repoRoot,
      session_id: sid("codex-envoff"),
      prompt: PROMPT_TDD,
    },
    { env: { CODEX_HARNESS: "off" } },
  );
  assert.equal(envOff.status, 0, envOff.stderr);
  assert.equal(envOff.stdout, "", "CODEX_HARNESS=off must silence UserPromptSubmit");

  // Marker opt-out: .codex/no-harness stays silent.
  const marker = path.join(repoRoot, ".codex", "no-harness");
  assert.ok(!fs.existsSync(marker), "precondition: no stray .codex/no-harness marker");
  fs.writeFileSync(marker, "");
  try {
    const markerOff = runNode(codexSessionInjectHook, {
      hook_event_name: "UserPromptSubmit",
      cwd: repoRoot,
      session_id: sid("codex-marker"),
      prompt: PROMPT_TDD,
    });
    assert.equal(markerOff.status, 0, markerOff.stderr);
    assert.equal(markerOff.stdout, "", ".codex/no-harness must silence UserPromptSubmit");
  } finally {
    fs.rmSync(marker, { force: true });
  }
  assert.ok(!fs.existsSync(marker), "marker must be removed after the test");
});