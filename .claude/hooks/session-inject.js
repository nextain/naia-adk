#!/usr/bin/env node
/**
 * Session State Inject Hook (UserPromptSubmit) — Claude Code adapter.
 *
 * THIN ADAPTER. Session state lives in the tool-agnostic core:
 *   .agents/hooks/core/harness-core.js → buildSessionInject()
 * Dynamic atoms live in:
 *   .agents/hooks/core/ctx-core.cjs → filterSessionInjectDelta()/matchAtoms()
 * This file only: read Claude UserPromptSubmit stdin → opt-out check →
 * core call (with per-turn delta suppression) → prompt atom match →
 * wrap result in Claude's hookSpecificOutput envelope.
 * (G-OC01 part1, scope A — pure refactor, behavior byte-identical;
 *  P5 Commit 3 adds delta suppression + dynamic atoms, zero edits to
 *  harness-core.js buildSessionInject().)
 *
 * Resolution order, opt-out, progress schema: see harness-core.js.
 */

const fs = require("fs");
const path = require("path");
// Fail-safe: a missing/broken core must not error the session (preserve
// original silent exit-0 contract — this is an inject hook, never blocking).
let core;
try {
	core = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "harness-core.js"));
} catch {
	process.exit(0);
}
// Dynamic context core is optional: legacy checkouts without ctx-core.cjs
// keep the legacy emit-full behavior (fail-open).
let ctxCore = null;
try {
	ctxCore = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "ctx-core.cjs"));
} catch {
	ctxCore = null;
}

const HARNESS_OFF = new Set(["off", "0", "false", "no"]);

async function readStdin() {
	return new Promise((resolve) => {
		let input = "";
		try {
			if (process.stdin.isTTY) return resolve("");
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
			resolve(input);
		}
	});
}

function nonEmptyString(value) {
	return typeof value === "string" && value.length > 0 ? value : null;
}

async function main() {
	const input = await readStdin();

	let data = {};
	if (input) {
		try {
			const parsed = JSON.parse(input);
			if (parsed && typeof parsed === "object") data = parsed;
		} catch {
			// ignore parse errors
		}
	}

	const cwd = nonEmptyString(data.cwd) || process.cwd();
	const sessionId = nonEmptyString(data.session_id) || nonEmptyString(data.sessionId);

	// Opt-out FIRST — if opted out, exit 0 silently (preserves e2e/run.sh
	// opt-out contract: CLAUDE_HARNESS=off or <cwd>/.claude/no-harness).
	try {
		if (HARNESS_OFF.has(String(process.env.CLAUDE_HARNESS || "").trim().toLowerCase())) {
			process.exit(0);
		}
		if (fs.existsSync(path.join(cwd, ".claude", "no-harness"))) process.exit(0);
	} catch {
		/* fail-open: core re-checks opt-out below */
	}

	let result = null;
	try {
		result = core.buildSessionInject({ cwd, sessionId, hooksDir: __dirname });
	} catch {
		process.exit(0);
	}

	const parts = [];

	// Per-turn delta: emit full harness text on turn 1 / hash change
	// (phase/task/gate/contract delta) / UNACKED baseline, else suppress (0 B).
	// filterSessionInjectDelta also emits full when !sessionId or
	// NAIA_SESSION_INJECT_ALWAYS=1. Without ctx-core, emit full (legacy).
	if (result && typeof result.text === "string" && result.text) {
		let emitText = result.text;
		if (ctxCore && sessionId) {
			try {
				const delta = ctxCore.filterSessionInjectDelta({
					repoRoot: cwd,
					sessionId,
					text: result.text,
					env: process.env,
				});
				emitText = delta && !delta.emit ? "" : result.text;
			} catch {
				emitText = result.text;
			}
		}
		if (emitText) parts.push(emitText);
	}

	// Dynamic atoms from the user prompt. Empty/absent prompt emits nothing
	// (preserves harness-session-inject.test.js:186-192 silent unbound contract).
	const prompt = data.prompt;
	if (ctxCore && typeof prompt === "string" && prompt.length > 0) {
		try {
			const matched = ctxCore.matchAtoms({ repoRoot: cwd, sessionId, prompt });
			if (matched && matched.text) parts.push(matched.text);
		} catch {
			// ignore match errors
		}
	}

	if (parts.length === 0) process.exit(0);

	process.stdout.write(
		JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: parts.join("\n"),
			},
		}),
	);

	process.exit(0);
}

main().catch(() => process.exit(0));
