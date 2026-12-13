#!/usr/bin/env node

const path = require("path");
const core = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "harness-core.js"));
const contracts = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "session-contract.js"));
const contextBudget = require(path.join(__dirname, "context-budget-guard.cjs"));

async function readInput() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

async function main() {
  const input = await readInput();
  if (input.hook_event_name === "UserPromptSubmit") {
    const guard = contextBudget.evaluate({ sessionId: input.session_id, eventName: input.hook_event_name, prompt: input.prompt });
    if (guard) {
      process.stdout.write(JSON.stringify(guard));
      return;
    }
    // P5 Commit 3: dynamic context atoms matched from the user prompt
    // (alongside context-budget-guard.cjs). Fail-open: any error (missing
    // index, legacy checkout) emits nothing and exits 0. SessionStart and
    // PostCompact already supply the full, contract-bound workflow state;
    // re-injecting it on every prompt repeats stale context.
    try {
      const ctxCore = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "ctx-core.cjs"));
      const cwd = contracts.resolveHookProjectRoot(input.cwd || process.cwd(), process.env) || input.cwd || process.cwd();
      const matched = ctxCore.matchAtoms({
        repoRoot: cwd,
        sessionId: input.session_id || null,
        prompt: input.prompt,
      });
      if (matched && matched.text) {
        process.stdout.write(JSON.stringify({ systemMessage: matched.text }));
      }
    } catch {
      /* fail-open: prompt-match must never block the session */
    }
    return;
  }
  const cwd = contracts.resolveHookProjectRoot(input.cwd || process.cwd(), process.env) || input.cwd || process.cwd();
  const result = core.buildSessionInject({
    cwd,
    sessionId: input.session_id || null,
    hooksDir: __dirname,
    env: process.env,
    optOutEnvVar: "CODEX_HARNESS",
    hostConfigDir: ".codex",
  });
  if (result && result.text) {
    process.stdout.write(JSON.stringify({ systemMessage: result.text }));
	} else if (process.platform === "win32" && input.hook_event_name === "SessionStart") {
		process.stdout.write(JSON.stringify({
			systemMessage: "[HARNESS] Windows login shells may ignore the requested workdir. For shell reads and validation, use absolute paths rooted at the host-reported workspace; do not use relative paths as evidence that a prior file mutation succeeded or failed.",
		}));
  }
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({
    systemMessage: `[HARNESS] session injection failed: ${error.message}`,
  }));
});
