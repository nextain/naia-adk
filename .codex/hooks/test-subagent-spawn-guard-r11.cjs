#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const GUARD_PATH = path.join(ROOT, ".codex", "hooks", "subagent-spawn-guard.cjs");
const guard = require(GUARD_PATH);
const contracts = require(path.join(ROOT, ".agents", "hooks", "core", "session-contract.js"));

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "codex-spawn-r11h1-"));
try {
	// 1. Unbound spawn reserves slot keyed by tool_use_id and releases on PostToolUse / PostToolUseFailure / SubagentStop
	{
		const workRoot = path.join(tmpBase, "slot-release");
		fs.mkdirSync(path.join(workRoot, ".claude"), { recursive: true });
		fs.writeFileSync(path.join(workRoot, ".claude", "allow-subagents"), JSON.stringify({ maxConcurrent: 1 }));
		const sid = `r11-slot-${process.pid}-${Date.now()}`;
		const env = { ...process.env, ADK_PROJECT_ROOT: "", AI_HARNESS: "", CLAUDE_HARNESS: "", CODEX_HARNESS: "" };

		const runHook = (payload, extraArgs = []) => {
			const res = spawnSync(process.execPath, [GUARD_PATH, ...extraArgs], {
				input: JSON.stringify(payload),
				encoding: "utf8",
				cwd: workRoot,
				env,
			});
			assert.equal(res.status, 0, res.stderr);
			return res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
		};

		// First spawn succeeds and reserves slot for tool_use_id="call-1"
		const first = runHook({
			hook_event_name: "PreToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-1",
			tool_input: { message: "task 1", fork_context: false },
		});
		assert.equal(first, null, "first unbound spawn with maxConcurrent=1 must be allowed");

		// While call-1 is still active, second spawn must be blocked
		const blocked = runHook({
			hook_event_name: "PreToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-2",
			tool_input: { message: "task 2", fork_context: false },
		});
		assert.equal(blocked?.decision, "block", "second concurrent spawn must be blocked while slot is held");

		// PostToolUse (foreground completion) releases call-1 slot
		const post = runHook({
			hook_event_name: "PostToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-1",
			tool_input: { message: "task 1", fork_context: false },
			tool_response: { status: "completed" },
		});
		assert.equal(post, null, "PostToolUse for spawn_agent must not block");

		// Now call-2 must succeed because call-1 slot was released (no 30-min toolUseId: null leak!)
		const second = runHook({
			hook_event_name: "PreToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-2",
			tool_input: { message: "task 2", fork_context: false },
		});
		assert.equal(second, null, "second spawn must succeed after PostToolUse releases call-1 slot");

		// PostToolUseFailure releases call-2 slot
		const failed = runHook({
			hook_event_name: "PostToolUseFailure",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-2",
			tool_input: { message: "task 2", fork_context: false },
		});
		assert.equal(failed, null);

		// Async launch: PreToolUse call-3 -> PostToolUse binds agentId="agent-async-3" -> SubagentStop releases it
		const third = runHook({
			hook_event_name: "PreToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-3",
			tool_input: { message: "task 3", fork_context: false },
		});
		assert.equal(third, null, "third spawn must succeed after PostToolUseFailure released call-2");

		runHook({
			hook_event_name: "PostToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-3",
			tool_input: { message: "task 3", fork_context: false },
			tool_response: { status: "async_launched", agentId: "agent-async-3" },
		});

		const stillHeld = runHook({
			hook_event_name: "PreToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-4",
			tool_input: { message: "task 4", fork_context: false },
		});
		assert.equal(stillHeld?.decision, "block", "async launched slot must remain held until SubagentStop");

		const stopRes = runHook({
			hook_event_name: "SubagentStop",
			session_id: sid,
			cwd: workRoot,
			agent_id: "agent-async-3",
		});
		assert.equal(stopRes, null, "SubagentStop must not block");

		const fourth = runHook({
			hook_event_name: "PreToolUse",
			session_id: sid,
			cwd: workRoot,
			tool_name: "multi_agent_v1__spawn_agent",
			tool_use_id: "call-4",
			tool_input: { message: "task 4", fork_context: false },
		});
		assert.equal(fourth, null, "fourth spawn must succeed after SubagentStop releases async slot");
	}

	// 2. evaluateResult() respects harnessDisabled (CODEX_HARNESS=off and .codex/no-harness)
	{
		const noHarnessDir = path.join(tmpBase, "no-harness-dir");
		fs.mkdirSync(path.join(noHarnessDir, ".codex"), { recursive: true });
		fs.writeFileSync(path.join(noHarnessDir, ".codex", "no-harness"), "");

		const viaEnv = guard.evaluateResult({
			toolName: "multi_agent_v1__wait_agent",
			toolInput: { targets: ["child-1"] },
			toolResponse: { status: { "child-1": { completed: "plain text result" } }, timed_out: false },
			sessionId: "s-off",
			cwd: tmpBase,
			env: { CODEX_HARNESS: "off" },
		});
		assert.equal(viaEnv, null, "evaluateResult must return null when CODEX_HARNESS=off");

		const viaMarker = guard.evaluateResult({
			toolName: "multi_agent_v1__wait_agent",
			toolInput: { targets: ["child-1"] },
			toolResponse: { status: { "child-1": { completed: "plain text result" } }, timed_out: false },
			sessionId: "s-marker",
			cwd: noHarnessDir,
			env: {},
		});
		assert.equal(viaMarker, null, "evaluateResult must return null when .codex/no-harness exists");
	}

	// 3. evaluateResult() allows wait_agent completion in an unbound session (no deadlock)
	{
		const unboundDir = path.join(tmpBase, "unbound-wait");
		fs.mkdirSync(unboundDir, { recursive: true });

		for (const toolName of ["wait_agent", "multi_agent_v1__wait_agent"]) {
			const res = guard.evaluateResult({
				toolName,
				toolInput: { targets: ["child-unbound"] },
				toolResponse: { status: { "child-unbound": { completed: "unstructured worker summary" } }, timed_out: false },
				sessionId: "unbound-parent",
				cwd: unboundDir,
				env: {},
				contractLookup: () => ({ status: contracts.STATES.UNBOUND }),
			});
			assert.equal(res, null, `${toolName} in unbound session must return null instead of deadlocking`);
		}
	}

	// 4. .codex/hooks.json registers SubagentStop for subagent-spawn-guard.cjs
	{
		const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, ".codex", "hooks.json"), "utf8"));
		assert.ok(Array.isArray(hooksJson.hooks.SubagentStop), ".codex/hooks.json must register SubagentStop");
		const subagentStopHooks = hooksJson.hooks.SubagentStop.flatMap((e) => e.hooks || []);
		const guardStopHook = subagentStopHooks.find((h) => /subagent-spawn-guard\.cjs/.test(h.command || ""));
		assert.ok(guardStopHook, "SubagentStop must invoke subagent-spawn-guard.cjs");
	}

	console.log("test-subagent-spawn-guard-r11: PASS");
} finally {
	fs.rmSync(tmpBase, { recursive: true, force: true });
}
