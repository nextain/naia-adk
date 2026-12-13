// PostCompact / SessionStart hook: re-read project context — Claude Code adapter.
// THIN ADAPTER. Canonical message lives in the tool-agnostic core:
//   .agents/hooks/core/harness-core.js → compactReminderMessage()
// (harness-core.js compactReminderMessage is UNCHANGED in P5 Commit 3.)
// Generic for all naia-adk forks — subprojects add their own specifics.
// (G-OC01 part1, scope A — pure refactor, behavior byte-identical;
//  P5 Commit 3 adds a safe stdin read + session ledger reset so the next
//  prompt re-injects dynamic atoms exactly once.)
const path = require("path");
// Fail-safe: a missing/broken core must not error the session.
let core;
try {
  core = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "harness-core.js"));
} catch {
  process.exit(0);
}
// Dynamic context core is optional: without it, still emit the reminder.
let ctxCore = null;
try {
  ctxCore = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "ctx-core.cjs"));
} catch {
  ctxCore = null;
}

// Safe non-blocking stdin read: empty stdin / EOF resolves "" immediately
// (preserves e2e/run.sh:218 `fire post-compact-context ''`); a TTY or a pipe
// that never closes falls back after a short timeout instead of hanging.
function readStdinSafe() {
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
  const input = await readStdinSafe();
  if (ctxCore && input) {
    try {
      const data = JSON.parse(input);
      if (data && typeof data === "object") {
        const sessionId = nonEmptyString(data.session_id) || nonEmptyString(data.sessionId);
        if (sessionId) {
          const repoRoot = nonEmptyString(data.cwd) || process.cwd();
          const agentId = nonEmptyString(data.agent_id) || nonEmptyString(data.agentId);
          ctxCore.resetSessionLedgers({ repoRoot, sessionId, agentId });
        }
      }
    } catch {
      // fail-open: malformed stdin still emits the reminder
    }
  }

  console.log(JSON.stringify({
    additionalContext: core.compactReminderMessage(),
  }));
  process.exit(0);
}

main().catch(() => {
  try {
    console.log(JSON.stringify({
      additionalContext: core.compactReminderMessage(),
    }));
  } catch {
    /* fail-open */
  }
  process.exit(0);
});
