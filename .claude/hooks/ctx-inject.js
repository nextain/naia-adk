#!/usr/bin/env node
/**
 * ctx-inject.js — Cross-CLI dynamic context injector (PreToolUse + UserPromptSubmit).
 *
 * P5 Commit 3. Thin CJS hook: reads the Claude/Muse hook stdin JSON, matches
 * `.agents/context/atoms/*.json` via the canonical zero-dep
 * `.agents/hooks/core/ctx-core.cjs`, and emits unseen atoms as append-only
 * `additionalContext`. Fail-open: any error (bad stdin, unknown event,
 * missing index, opt-out) exits 0 with empty stdout so the session never blocks.
 *
 * Events:
 *   UserPromptSubmit — matches `data.prompt` (prompt routing).
 *   PreToolUse       — matches `tool_name` (+ `tool_input.file_path` /
 *                      `tool_input.command`) after `canonicalToolName`
 *                      normalization (`read_file` -> `Read`, etc.).
 *
 * Guards (checked before matching):
 *   NAIA_CTX_DYNAMIC=off|shadow handled inside ctx-core (empty emit).
 *   CLAUDE_HARNESS in {off,0,false,no} or <cwd>/.claude/no-harness -> silent.
 *
 * Output envelope (Claude/Muse aggregated by muse-pretooluse-adapter.cjs):
 *   {"hookSpecificOutput":{"hookEventName":"<Event>","additionalContext":"[adk-ctx]..."}}
 */

"use strict";

const fs = require("fs");
const path = require("path");

let ctxCore = null;
try {
  ctxCore = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "ctx-core.cjs"));
} catch {
  ctxCore = null;
}

const HARNESS_OFF = new Set(["off", "0", "false", "no"]);

function readStdin() {
  return new Promise((resolve) => {
    try {
      if (process.stdin.isTTY) return resolve("");
      let input = "";
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          process.stdin.pause();
        } catch {
          /* ignore */
        }
        resolve(input);
      };
      const timer = setTimeout(finish, 1500);
      if (typeof timer.unref === "function") timer.unref();
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        input += chunk;
      });
      process.stdin.on("end", finish);
      process.stdin.on("error", finish);
      process.stdin.resume();
    } catch {
      resolve("");
    }
  });
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function main() {
  if (!ctxCore) process.exit(0);

  const raw = await readStdin();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    process.exit(0);
  }
  if (!data || typeof data !== "object") process.exit(0);

  const event = nonEmptyString(data.hook_event_name) || nonEmptyString(data.hookEventName) || "";
  if (event !== "PreToolUse" && event !== "UserPromptSubmit") process.exit(0);

  const cwd =
    nonEmptyString(data.cwd) || nonEmptyString(data.workspace_path) || process.cwd();

  // Opt-out FIRST: explicit harness kill-switch or repo marker -> silent.
  try {
    if (HARNESS_OFF.has(String(process.env.CLAUDE_HARNESS || "").trim().toLowerCase())) {
      process.exit(0);
    }
    if (fs.existsSync(path.join(cwd, ".claude", "no-harness"))) process.exit(0);
  } catch {
    /* fail-open: fall through to matching (core re-checks env) */
  }

  const sessionId = nonEmptyString(data.session_id) || nonEmptyString(data.sessionId);
  const agentId = nonEmptyString(data.agent_id) || nonEmptyString(data.agentId);

  let match = null;
  try {
    if (event === "UserPromptSubmit") {
      const prompt = nonEmptyString(data.prompt);
      if (!prompt) process.exit(0);
      match = ctxCore.matchAtoms({ repoRoot: cwd, sessionId, agentId, prompt });
    } else {
      const toolInput =
        (data.tool_input && typeof data.tool_input === "object" ? data.tool_input : null) ||
        (data.toolInput && typeof data.toolInput === "object" ? data.toolInput : null) ||
        {};
      const tool = nonEmptyString(data.tool_name) || nonEmptyString(data.tool) || "";
      const filePath =
        nonEmptyString(toolInput.file_path) ||
        nonEmptyString(toolInput.filePath) ||
        nonEmptyString(data.file_path) ||
        nonEmptyString(data.filePath) ||
        "";
      const cmd =
        nonEmptyString(toolInput.command) ||
        nonEmptyString(toolInput.cmd) ||
        nonEmptyString(data.command) ||
        "";
      if (!tool && !filePath && !cmd) process.exit(0);
      match = ctxCore.matchAtoms({ repoRoot: cwd, sessionId, agentId, tool, path: filePath, cmd });
    }
  } catch {
    process.exit(0);
  }

  if (!match || typeof match.text !== "string" || match.text.length === 0) process.exit(0);

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: event, additionalContext: match.text },
    }),
  );
  process.exit(0);
}

main().catch(() => process.exit(0));
