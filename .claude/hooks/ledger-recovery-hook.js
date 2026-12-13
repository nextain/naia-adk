#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { buildLedgerRecoverySnippet } = require(
  path.join(__dirname, "..", "..", ".agents", "hooks", "core", "ledger-recovery.cjs"),
);

function readStdinSafe() {
  try {
    if (process.stdin.isTTY) return {};
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function main() {
  try {
    const input = readStdinSafe();
    const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
    const sessionId = typeof input.session_id === "string" ? input.session_id : undefined;
    const eventName =
      typeof input.hook_event_name === "string" && input.hook_event_name
        ? input.hook_event_name
        : process.argv[2] || "SessionStart";

    const snippet = buildLedgerRecoverySnippet({
      cwd,
      sessionId,
      env: process.env,
    });
    if (!snippet || !snippet.text) return;

    if (eventName === "PostCompact") {
      process.stdout.write(JSON.stringify({ additionalContext: snippet.text }));
    } else {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: snippet.text,
          },
        }),
      );
    }
  } catch {
    // fail-open: never block SessionStart or PostCompact
  }
}

if (require.main === module) {
  main();
}

module.exports = { main };
