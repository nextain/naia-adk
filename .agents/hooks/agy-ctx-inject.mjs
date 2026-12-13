#!/usr/bin/env node
/**
 * agy-ctx-inject.mjs — Antigravity dynamic context loader (ESM thin wrapper).
 *
 * P5 Commit 3. Commands run with cwd=.agents/ (see .agents/hooks.json
 * "ctx-dynamic-loader"); repoRoot resolves from input.cwd ||
 * input.workspacePaths?.[0] || path.resolve(__dirname, "../..").
 * Canonical matching lives in ../core/ctx-core.cjs (imported via
 * createRequire); this file only adapts the agy hook envelopes.
 *
 *   PreToolUse    — queue matched (unseen-filtered at flush) atom IDs into
 *                   the per-session ledger `pending` list; always return {}.
 *   PreInvocation — flush `pending` (+ match `lastUserInput` when
 *                   invocationNum === 0); return
 *                   {injectSteps:[{systemMessage:{systemMessage:"[adk-ctx]..."}}]}
 *                   or {} when empty.
 *   SessionStart / PostToolUse / unknown — return {}.
 *
 * Strict camelCase protojson: NO `BeforeAgent`, NO `additionalContext`.
 * Fail-open: any error exits 0 printing {}.
 */

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let ctxCore = null;
try {
  ctxCore = require("./core/ctx-core.cjs");
} catch {
  ctxCore = null;
}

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

function str(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function main() {
  const event = process.argv[2] || "";
  const raw = await readStdin();
  let input = {};
  try {
    if (raw) input = JSON.parse(raw) || {};
  } catch {
    input = {};
  }
  if (!input || typeof input !== "object") input = {};

  const out = (obj) => {
    process.stdout.write(JSON.stringify(obj));
    process.exit(0);
  };

  if (!ctxCore) out({});

  const repoRoot =
    str(input.cwd) ||
    (Array.isArray(input.workspacePaths) ? str(input.workspacePaths[0]) : null) ||
    path.resolve(__dirname, "../..");
  const sessionId = str(input.sessionId) || str(input.session_id);
  const agentId = str(input.agentId) || str(input.agent_id);

  try {
    if (event === "PreToolUse") {
      const toolInput =
        (input.toolInput && typeof input.toolInput === "object" ? input.toolInput : null) ||
        (input.tool_input && typeof input.tool_input === "object" ? input.tool_input : null) ||
        {};
      const tool =
        str(input.tool) || str(input.toolName) || str(input.tool_name) || "";
      const filePath =
        str(input.filePath) ||
        str(input.file_path) ||
        str(input.path) ||
        str(toolInput.file_path) ||
        str(toolInput.filePath) ||
        "";
      const cmd =
        str(input.command) || str(input.cmd) || str(toolInput.command) || str(toolInput.cmd) || "";
      const prompt = str(input.prompt) || "";
      if (!tool && !filePath && !cmd && !prompt) out({});
      // Peek without touching the seen ledger; queue IDs for PreInvocation.
      // Already-seen IDs are filtered at flush time.
      let ids = [];
      try {
        const peek = ctxCore.matchAtoms({
          repoRoot,
          sessionId,
          agentId,
          tool,
          path: filePath,
          cmd,
          prompt,
          noDedup: true,
        });
        if (peek && Array.isArray(peek.atoms)) ids = peek.atoms.map((a) => a.id);
      } catch {
        ids = [];
      }
      if (ids.length > 0 && sessionId) {
        try {
          ctxCore.queuePendingAtoms({ repoRoot, sessionId, agentId, ids });
        } catch {
          /* fail-open */
        }
      }
      out({});
    }

    if (event === "PreInvocation") {
      const invocationNum =
        num(input.invocationNum) ?? num(input.invocation_number) ?? num(input.invocationCount);
      const lastUserInput = str(input.lastUserInput) || str(input.last_user_input) || "";
      if (!sessionId) {
        // No session ledger: direct prompt match only (fail-open, no dedup).
        if (invocationNum === 0 && lastUserInput) {
          try {
            const direct = ctxCore.matchAtoms({ repoRoot, prompt: lastUserInput, noDedup: true });
            if (direct && direct.text) {
              out({ injectSteps: [{ systemMessage: { systemMessage: direct.text } }] });
            }
          } catch {
            /* fall through to {} */
          }
        }
        out({});
      }
      const extra = invocationNum === 0 && lastUserInput ? { prompt: lastUserInput } : {};
      let flushed = null;
      try {
        flushed = ctxCore.flushPendingAtoms({ repoRoot, sessionId, agentId, ...extra });
      } catch {
        flushed = null;
      }
      if (flushed && typeof flushed.text === "string" && flushed.text.length > 0) {
        out({ injectSteps: [{ systemMessage: { systemMessage: flushed.text } }] });
      }
      out({});
    }

    // SessionStart, PostToolUse, and unknown events carry no injection.
    out({});
  } catch {
    out({});
  }
}

main().catch(() => {
  try {
    process.stdout.write(JSON.stringify({}));
  } catch {
    /* ignore */
  }
  process.exit(0);
});
