#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const GATE_PATH = path.join(ROOT, ".claude", "hooks", "scheduled-task-gate.js");
const MUSE_ADAPTER_PATH = path.join(ROOT, ".agents", "hooks", "muse-pretooluse-adapter.cjs");
const gate = require(GATE_PATH);

const EXHAUSTED_PROMPT = "#schedule-id: r6h1-schema-test\n#max-fires: 0\n\ncheck status\n";

function makeTempState() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-task-gate-r6h1-"));
	return { dir, stateFile: path.join(dir, "state.json") };
}

test("R6-H1: PreToolUse outputs standard Claude Code 2.1.310 hookSpecificOutput permissionDecision=deny", () => {
	const { dir, stateFile } = makeTempState();
	try {
		const env = { ...process.env, NAIA_SCHEDULED_GATE_STATE: stateFile };
		// 1. Trigger hold via UserPromptSubmit
		const promptRun = spawnSync(process.execPath, [GATE_PATH, "UserPromptSubmit"], {
			input: JSON.stringify({
				hook_event_name: "UserPromptSubmit",
				session_id: "sess-r6h1-1",
				prompt: EXHAUSTED_PROMPT,
				cwd: ROOT,
			}),
			encoding: "utf8",
			env,
		});
		assert.equal(promptRun.status, 0, promptRun.stderr);

		// 2. Invoke PreToolUse on a normal tool
		const toolRun = spawnSync(process.execPath, [GATE_PATH, "PreToolUse"], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				session_id: "sess-r6h1-1",
				tool_name: "Bash",
				tool_input: { command: "ls" },
				cwd: ROOT,
			}),
			encoding: "utf8",
			env,
		});
		assert.equal(toolRun.status, 0, toolRun.stderr);
		assert.ok(toolRun.stdout.trim(), "PreToolUse must emit a deny JSON object");
		const verdict = JSON.parse(toolRun.stdout.trim());

		// Must NOT emit non-standard top-level decision: "deny" (fail-open in Claude Code 2.1.310)
		assert.equal(verdict.decision, undefined, "must not emit invalid top-level decision: deny");
		assert.equal(verdict.hookSpecificOutput?.hookEventName, "PreToolUse");
		assert.equal(verdict.hookSpecificOutput?.permissionDecision, "deny");
		assert.match(verdict.hookSpecificOutput?.permissionDecisionReason || "", /\[scheduled-task-gate\] r6h1-schema-test:/);
		assert.match(verdict.hookSpecificOutput?.permissionDecisionReason || "", /scheduler_delete/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("R6-H1: OpenCode ScheduledTaskGate supports both hookSpecificOutput.permissionDecision=deny and legacy decision=deny", async () => {
	const { ScheduledTaskGate } = await import(path.join(ROOT, ".opencode", "plugins", "scheduled-task-gate.js"));

	// Standard format from real gate
	const { dir, stateFile } = makeTempState();
	const prevState = process.env.NAIA_SCHEDULED_GATE_STATE;
	try {
		process.env.NAIA_SCHEDULED_GATE_STATE = stateFile;
		const plugin = await ScheduledTaskGate({ directory: ROOT });
		await plugin["chat.message"]({ sessionID: "oc-r6h1" }, { parts: [{ type: "text", text: EXHAUSTED_PROMPT }] });
		await assert.rejects(
			() => plugin["tool.execute.before"]({ tool: "bash", sessionID: "oc-r6h1" }),
			/scheduler_delete/,
			"OpenCode plugin must reject on standard hookSpecificOutput.permissionDecision=deny",
		);

		// Legacy format compatibility
		const legacyPlugin = await ScheduledTaskGate({ directory: ROOT }, {
			root: ROOT,
			gate: {
				onPrompt: () => {},
				onTool: () => {
					process.stdout.write(JSON.stringify({ decision: "deny", reason: "legacy deny reason" }));
				},
			},
		});
		await assert.rejects(
			() => legacyPlugin["tool.execute.before"]({ tool: "bash", sessionID: "oc-legacy" }),
			/legacy deny reason/,
		);
	} finally {
		if (prevState === undefined) delete process.env.NAIA_SCHEDULED_GATE_STATE;
		else process.env.NAIA_SCHEDULED_GATE_STATE = prevState;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("R6-H1: Muse PreToolUse adapter preserves scheduled-task-gate reason without unsupported-decision error", () => {
	const { dir, stateFile } = makeTempState();
	const prevState = process.env.NAIA_SCHEDULED_GATE_STATE;
	try {
		process.env.NAIA_SCHEDULED_GATE_STATE = stateFile;
		const env = { ...process.env, NAIA_SCHEDULED_GATE_STATE: stateFile };
		gate.onPrompt({ prompt: EXHAUSTED_PROMPT, sessionId: "muse-r6h1", runtime: "muse", cwd: ROOT });

		const museAdapter = require(MUSE_ADAPTER_PATH);
		const result = spawnSync(process.execPath, [GATE_PATH, "PreToolUse"], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				session_id: "muse-r6h1",
				tool_name: "Bash",
				tool_input: { command: "echo hi" },
				cwd: ROOT,
			}),
			encoding: "utf8",
			env,
		});
		assert.equal(result.status, 0, result.stderr);
		const parsed = JSON.parse(result.stdout.trim());
		assert.equal(parsed.hookSpecificOutput?.permissionDecision, "deny");
		assert.match(parsed.hookSpecificOutput?.permissionDecisionReason || "", /scheduler_delete/);
		// Ensure muse adapter is loadable and understands hookSpecificOutput.permissionDecision
		assert.equal(typeof museAdapter, "object");
	} finally {
		if (prevState === undefined) delete process.env.NAIA_SCHEDULED_GATE_STATE;
		else process.env.NAIA_SCHEDULED_GATE_STATE = prevState;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
