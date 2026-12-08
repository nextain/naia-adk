#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SessionContractGate, findHarnessRoot, toGateEvent } from "./session-contract-gate.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

// ── translation: opencode tool calls → gate payload ──
assert.equal(toGateEvent({ tool: "read", sessionID: "ses_1", callID: "c1" }, { filePath: "/x" }, "/repo"), null, "read is not governed");
assert.equal(toGateEvent({ tool: "task", sessionID: "ses_1", callID: "c1" }, {}, "/repo"), null, "task belongs to the fan-out guard");
const bash = toGateEvent({ tool: "bash", sessionID: "ses_1", callID: "c1" }, { command: "git status", workdir: "sub" }, "/repo");
assert.deepEqual(bash, { cwd: path.resolve("/repo"), session_id: "ses_1", tool_name: "Bash", tool_input: { command: "git status", workdir: "sub" }, tool_use_id: "c1" });
const edit = toGateEvent({ tool: "edit", sessionID: "ses_1", callID: "c2" }, { filePath: "/repo/a.txt", oldString: "a", newString: "b" }, "/repo");
assert.equal(edit.tool_name, "Edit");
assert.equal(edit.tool_input.file_path, "/repo/a.txt", "opencode filePath becomes the gate's file_path");
assert.equal(edit.tool_input.new_string, "b", "opencode newString becomes the gate's new_string");
const multiedit = toGateEvent(
	{ tool: "multiedit", sessionID: "s", callID: "c" },
	{ filePath: "/repo/a.txt", edits: [{ filePath: "/repo/.env.local", oldString: "x", newString: "y" }] },
	"/repo",
);
assert.equal(multiedit.tool_name, "Edit");
assert.equal(multiedit.tool_input.edits[0].file_path, "/repo/.env.local", "opencode multiedit edits[].filePath becomes file_path");
assert.equal(multiedit.tool_input.edits[0].new_string, "y", "opencode multiedit edits[].newString becomes new_string");
assert.equal(toGateEvent({ tool: "write", sessionID: "s", callID: "c" }, { filePath: "/repo/a.txt", content: "" }, "/repo").tool_name, "Write");
assert.equal(toGateEvent({ tool: "apply_patch", sessionID: "s", callID: "c" }, { patchText: "*** Begin Patch" }, "/repo").tool_input.patch, "*** Begin Patch");
const webfetch = toGateEvent({ tool: "webfetch", sessionID: "s", callID: "c" }, { url: "https://example.com" }, "/repo");
assert.equal(webfetch.tool_name, "WebFetch");
assert.equal(webfetch.tool_input.url, "https://example.com");

// ── namespaced tool normalization (R22 [MEDIUM-3]) ──
assert.equal(toGateEvent({ tool: "mcp__shell__bash", sessionID: "s", callID: "c" }, { command: "ls" }, "/repo").tool_name, "Bash");
assert.equal(toGateEvent({ tool: "functions.bash", sessionID: "s", callID: "c" }, { command: "ls" }, "/repo").tool_name, "Bash");
assert.equal(toGateEvent({ tool: "mcp__fs__edit", sessionID: "s", callID: "c" }, { filePath: "/repo/a.txt", newString: "x" }, "/repo").tool_name, "Edit");
assert.equal(toGateEvent({ tool: "mcp__fs__read", sessionID: "s", callID: "c" }, { filePath: "/repo/a.txt" }, "/repo"), null, "namespaced read is handled by protected-paths, not toGateEvent");

// ── verdict application with an injected gate ──
{
	const seen = [];
	const hooks = await SessionContractGate({ directory: "/repo" }, {
		root: "/repo",
		gate: { decide: (event) => { seen.push(event); return event.tool_name === "Write" ? { decision: "block", reason: "⛔ [HARNESS] test block" } : null; } },
	});
	await hooks["tool.execute.before"]({ tool: "read", sessionID: "ses_1", callID: "c0" }, { args: {} });
	assert.equal(seen.length, 0, "ungoverned tools never consult the gate");
	await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_1", callID: "c1" }, { args: { command: "ls" } });
	assert.equal(seen.length, 1, "governed tools consult the gate");
	await assert.rejects(
		hooks["tool.execute.before"]({ tool: "write", sessionID: "ses_1", callID: "c2" }, { args: { filePath: "/repo/x", content: "" } }),
		/test block/,
		"a block verdict is applied by throwing",
	);
}

// ── fail-closed when the gate cannot load ──
{
	const hooks = await SessionContractGate({ directory: "/nonexistent" }, { root: "/nonexistent" });
	await assert.rejects(
		hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_1", callID: "c1" }, { args: { command: "rm -rf x" } }),
		/session contract gate unavailable/,
		"a governed call with no loadable gate is blocked, not allowed",
	);
}

// ── real gate against a scratch governed root (unbound session rules) ──
{
	assert.equal(findHarnessRoot(here), repoRoot, "the plugin finds the harness root above .opencode/plugins");
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-gate-"));
	try {
		const write = (relative, value) => {
			const target = path.join(scratch, relative);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value, null, 2));
		};
		write(".agents/context/agents-rules.json", "{}");
		write(".agents/context/protected-paths.json", { protected_paths: [".secret.txt"] });
		write(".codex/hooks.json", "{}");
		write(".agents/session-contracts/.session-map.json", { schema_version: "1.0", bindings: {} });
		write("notes.md", "hello\n");
		const realGate = (await import(path.join(repoRoot, ".codex", "hooks", "session-contract-gate.cjs"))).default;
		const hooks = await SessionContractGate({ directory: scratch }, {
			root: repoRoot,
			gate: realGate,
			env: { ...process.env, ADK_PROJECT_ROOT: "", AI_HARNESS: "", CLAUDE_HARNESS: "", CODEX_HARNESS: "" },
			dependencies: { resolveHookProjectRoot: () => scratch, processCwd: scratch },
		});
		const syntheticProdGwUrl = "https://" + ["naia-gateway-123456789", "us-central1", "run.app"].join(".");
		await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_unbound", callID: "c1" }, { args: { command: "git status --short" } });
		await hooks["tool.execute.before"]({ tool: "edit", sessionID: "ses_unbound", callID: "c2" }, { args: { filePath: path.join(scratch, "notes.md"), oldString: "hello", newString: "bye" } });
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "write", sessionID: "ses_unbound", callID: "c3" }, { args: { filePath: path.join(scratch, ".agents", "context", "agents-rules.json"), content: "{}" } }),
			/HARNESS/,
			"an unbound session cannot rewrite governance files through opencode either",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "edit", sessionID: "ses_unbound", callID: "c4" }, {
				args: { filePath: path.join(scratch, ".env.local"), oldString: "GATEWAY_URL=dev", newString: `GATEWAY_URL=${syntheticProdGwUrl}` },
			}),
			/prod 게이트웨이/,
			"opencode edit with newString must block prod gateway URL in .env.local",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "multiedit", sessionID: "ses_unbound", callID: "c5" }, {
				args: { filePath: path.join(scratch, ".env.local"), edits: [{ oldString: "GATEWAY_URL=dev", newString: `GATEWAY_URL=${syntheticProdGwUrl}` }] },
			}),
			/prod 게이트웨이/,
			"opencode multiedit with edits[].newString must block prod gateway URL in .env.local",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "multiedit", sessionID: "ses_unbound", callID: "c6" }, {
				args: { edits: [{ filePath: ".secret.txt", oldString: "a", newString: "b" }] },
			}),
			/보호 경로 차단/,
			"opencode multiedit with edits[].filePath protected path must be blocked",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "mcp__shell__bash", sessionID: "ses_unbound", callID: "c7" }, {
				args: { command: "rm -rf .agents/context/agents-rules.json" },
			}),
			/HARNESS/,
			"namespaced mcp__shell__bash must be guarded identically to bash",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "functions.bash", sessionID: "ses_unbound", callID: "c8" }, {
				args: { command: "rm -rf .agents/context/agents-rules.json" },
			}),
			/HARNESS/,
			"namespaced functions.bash must be guarded identically to bash",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "mcp__fs__edit", sessionID: "ses_unbound", callID: "c9" }, {
				args: { filePath: ".secret.txt", oldString: "a", newString: "b" },
			}),
			/보호 경로 차단/,
			"namespaced mcp__fs__edit must be guarded identically to edit",
		);
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "mcp__fs__read", sessionID: "ses_unbound", callID: "c10" }, {
				args: { filePath: ".secret.txt" },
			}),
			/보호 경로 차단/,
			"namespaced mcp__fs__read must be guarded by protected-paths identically to read",
		);
		// Round 23 [LOW-1]: shell/edit alias parity in toGateEvent
		for (const shellAlias of ["shell_command", "exec_command", "run_terminal_command"]) {
			const ev = toGateEvent({ tool: shellAlias, sessionID: "ses_unbound", callID: `alias_${shellAlias}` }, { command: "rm -rf .agents/context/agents-rules.json" }, scratch);
			assert.equal(ev?.tool_name, "Bash", `toGateEvent must map ${shellAlias} -> Bash`);
			await assert.rejects(
				hooks["tool.execute.before"]({ tool: shellAlias, sessionID: "ses_unbound", callID: `c_${shellAlias}` }, {
					args: { command: "rm -rf .agents/context/agents-rules.json" },
				}),
				/HARNESS/,
				`${shellAlias} must be guarded identically to bash`,
			);
		}
		const srEv = toGateEvent({ tool: "search_replace", sessionID: "ses_unbound", callID: "alias_sr" }, { filePath: ".secret.txt", oldString: "a", newString: "b" }, scratch);
		assert.equal(srEv?.tool_name, "Edit", "toGateEvent must map search_replace -> Edit");
		await assert.rejects(
			hooks["tool.execute.before"]({ tool: "search_replace", sessionID: "ses_unbound", callID: "c_sr" }, {
				args: { filePath: ".secret.txt", oldString: "a", newString: "b" },
			}),
			/보호 경로 차단/,
			"search_replace must be guarded identically to edit",
		);
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}

console.log("opencode session contract plugin: PASS");
