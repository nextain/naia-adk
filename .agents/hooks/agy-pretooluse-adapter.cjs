#!/usr/bin/env node
"use strict";
/**
 * agy PreToolUse adapter — maps agy tool calls onto the 5 hard-block policy
 * classes and answers with strict protojson (exit 0 always).
 *
 * Why this exists: agy launches global hooks with cwd = <HOME>/.gemini/config
 * (not the project), so every payload's `cwd` is validated first: the adapter
 * `process.chdir()`s into it and sets `CLAUDE_PROJECT_DIR` (+
 * `NAIA_GATE_CWD_ONLY=1`) before any policy runs. There is NO env-var result
 * dedup (`NAIA_GATE_EVALUATED_*`): when the global pinned dispatcher owns
 * enforcement (`NAIA_AGY_GLOBAL_PIN=1`), this adapter defers (allow) instead
 * of caching verdicts.
 *
 * Tool mapping (matcher "*", unknown tools with shell/script/code fields included):
 *   run_command (+exec/shell/bash variants) -> CommandLine|Command|Cmd|Shell
 *     => destructive-git, git-push, email-send (patched mail classifier),
 *        pr-guard, protected-path-command, deploy-guard (async plan gate)
 *   write_file / edit_file -> Path|TargetFile (+edits/patch)
 *     => protected-path writes/copies (reads pass)
 *   invoke_subagent (+task/spawn variants) -> delegation (guard-modes tracked)
 *   run_workflow -> Script (inline, max 2MB) | ScriptPath (read, max 2MB)
 *     => classified as a shell command
 *   web_fetch / read_url_content -> url|uri => web-fetch guard
 *   anything else -> allow (cannot classify; no extra keys emitted)
 *
 * Guard modes come from tier-profile.json harness.guard_modes (never from
 * config/deploy-gate.json). A disabled guard is skipped; unknown hook-less
 * tools pass. Every BLOCK appends one JSONL line to the block telemetry file.
 */

const fs = require("node:fs");
const path = require("node:path");

const CODE_ROOT = path.resolve(__dirname, "..", "..");
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;

const SHELL_TOOLS = new Set(["run_command", "exec", "exec_command", "shell", "shell_command", "bash", "run_shell_command", "send_command_input"]);
const WRITE_TOOLS = new Set(["write_file", "create_file", "save_file"]);
const EDIT_TOOLS = new Set(["edit_file", "update_file", "replace_file_content", "multi_replace_file_content", "apply_patch"]);
const SUBAGENT_TOOLS = new Set(["invoke_subagent", "spawn_agent", "subagent_spawn", "task", "agent"]);
const WORKFLOW_TOOLS = new Set(["run_workflow", "workflow", "execute_workflow"]);
const WEB_TOOLS = new Set(["web_fetch", "read_url_content", "fetch_url"]);
const READ_TOOLS = new Set(["read_file", "read", "glob", "grep", "ls", "search"]);

const SHELL_FIELDS = ["CommandLine", "commandLine", "Command", "command", "Cmd", "cmd", "Shell", "shell", "ScriptText", "scriptText"];
const PATH_FIELDS = ["Path", "path", "TargetFile", "targetFile", "target_file", "FilePath", "filePath", "file_path", "filename", "Filename"];

function deny(reason) {
	return { decision: "deny", reason: String(reason || "[agy-gate] Blocked (fail-closed).") };
}

function allow() {
	return { decision: "allow" };
}

function emit(text) {
	process.stdout.write(`${JSON.stringify(text)}\n`);
}

function firstString(obj, fields) {
	if (!obj || typeof obj !== "object") return "";
	for (const f of fields) {
		const v = obj[f];
		if (typeof v === "string" && v.trim()) return v;
	}
	return "";
}

function toolInput(payload) {
	if (!payload || typeof payload !== "object") return {};
	const c = payload.tool_input ?? payload.input ?? payload.parameters ?? payload.args ?? {};
	return c && typeof c === "object" ? c : {};
}

function toolName(payload) {
	const direct = payload.tool ?? payload.tool_name ?? payload.name ?? "";
	if (typeof direct === "string" && direct.trim()) return direct.trim();
	const fn = payload.function;
	if (fn && typeof fn === "object" && typeof fn.name === "string" && fn.name.trim()) return fn.name.trim();
	return "";
}

function resolveCommand(input) {
	const direct = firstString(input, SHELL_FIELDS);
	if (direct) return direct;
	const nested = input && typeof input === "object" ? input.command : null;
	if (nested && typeof nested === "object") {
		const inner = firstString(nested, SHELL_FIELDS);
		if (inner) return inner;
	}
	return "";
}

function normalizedPath(input) {
	return firstString(input, PATH_FIELDS);
}

function loadPolicies() {
	const policies = path.join(CODE_ROOT, ".agents", "hooks", "policies");
	const core = path.join(CODE_ROOT, ".agents", "hooks", "core");
	return {
		bashGit: require(path.join(policies, "bash-git.cjs")),
		bashExternal: require(path.join(policies, "bash-external.cjs")),
		bashDeploy: require(path.join(policies, "bash-deploy.cjs")),
		protectedPaths: require(path.join(policies, "protected-paths.js")),
		webFetch: require(path.join(policies, "web-fetch.js")),
		guardModes: require(path.join(core, "guard-modes.cjs")),
	};
}

async function classifyShellCommand(command, data, P, modes) {
	const { bashGit, bashExternal, bashDeploy, protectedPaths, guardModes } = P;
	const checks = [
		["destructive-git-guard", () => bashGit.destructiveGit(command, data)],
		["git-push-guard", () => bashGit.gitPush(command, { cwd: data.cwd, tool_input: data.tool_input })],
		["email-send-guard", () => bashExternal.emailSend(command, data)],
		["pr-guard", () => (typeof bashExternal.prGuard === "function" ? bashExternal.prGuard(command, data) : null)],
		["protected-path-command-guard", () => protectedPaths.commandPath(command, { cwd: data.cwd })],
	];
	for (const [guard, run] of checks) {
		if (!guardModes.isGuardEnabled(guard, modes)) continue;
		let res = null;
		try { res = run(); } catch (e) { return deny(`[agy-gate] ${guard} policy error (fail-closed): ${e?.message || e}`); }
		if (res && res.reason) return { guard, reason: res.reason };
	}
	if (guardModes.isGuardEnabled("deploy-guard", modes)) {
		let res = null;
		try {
			const deployDir = path.resolve(data.projectRoot || data.cwd, ".claude", "deploy");
			res = await bashDeploy.deploy(command, { cwd: data.cwd, tool_input: data.tool_input, session_id: data.sessionId, transcript_path: data.transcriptPath }, { deployDir });
		} catch (e) { return deny(`[agy-gate] deploy-guard policy error (fail-closed): ${e?.message || e}`); }
		if (res && res.reason) return { guard: "deploy-guard", reason: res.reason };
		if (res && res.__asyncRequired) return deny("[agy-gate] deploy-guard needs async plan evaluation which is unavailable here (fail-closed).");
	}
	return null;
}

async function evaluate(payload) {
	let P;
	try { P = loadPolicies(); } catch (e) {
		return deny(`[agy-gate] Policy modules unavailable (fail-closed): ${e?.message || e}`);
	}

	// Global pinned dispatcher precedence: defer instead of double-evaluating.
	if (process.env.NAIA_AGY_GLOBAL_PIN === "1") return allow();

	const cwd = payload && typeof payload.cwd === "string" ? payload.cwd : "";
	let projectRoot = "";
	try {
		if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) {
			return deny("[agy-gate] payload.cwd is missing or not a directory (fail-closed).");
		}
		process.chdir(cwd);
		projectRoot = path.resolve(cwd);
	} catch (e) {
		return deny(`[agy-gate] Cannot enter payload.cwd (fail-closed): ${e?.message || e}`);
	}
	process.env.CLAUDE_PROJECT_DIR = projectRoot;
	process.env.NAIA_GATE_CWD_ONLY = "1";

	const { modes } = P.guardModes.loadGuardModes(projectRoot);
	const input = toolInput(payload);
	const rawName = toolName(payload);
	const name = rawName.toLowerCase();
	const data = {
		cwd: projectRoot,
		projectRoot,
		tool_input: input,
		sessionId: payload.session_id || payload.sessionId || "",
		transcriptPath: payload.transcript_path || payload.transcriptPath || "",
	};

	const telemetry = (guard, reason) => {
		try { P.guardModes.emitBlockTelemetry({ guard, tool: rawName || name || "unknown", reason: String(reason).slice(0, 500) }); } catch {}
	};

	if (SHELL_TOOLS.has(name) || (!READ_TOOLS.has(name) && !WRITE_TOOLS.has(name) && !EDIT_TOOLS.has(name) && !SUBAGENT_TOOLS.has(name) && !WORKFLOW_TOOLS.has(name) && !WEB_TOOLS.has(name) && resolveCommand(input))) {
		const command = resolveCommand(input);
		if (!command) return allow();
		const hit = await classifyShellCommand(command, data, P, modes);
		if (hit && hit.reason) {
			telemetry(hit.guard || "run_command", hit.reason);
			return deny(hit.reason);
		}
		return allow();
	}

	if (WRITE_TOOLS.has(name) || EDIT_TOOLS.has(name)) {
		if (!P.guardModes.isGuardEnabled("protected-path-guard", modes)) return allow();
		const target = normalizedPath(input);
		const editData = { cwd: projectRoot, tool_input: { ...input, ...(target ? { file_path: target } : {}) } };
		let res = null;
		try { res = P.protectedPaths.editPath(editData); } catch (e) {
			return deny(`[agy-gate] protected-path-guard policy error (fail-closed): ${e?.message || e}`);
		}
		if (res && res.block) {
			telemetry("protected-path-guard", res.block);
			return deny(typeof res.block === "string" ? res.block : "[agy-gate] Protected path write blocked.");
		}
		return allow();
	}

	if (SUBAGENT_TOOLS.has(name)) {
		// Delegation is tracked via guard modes (subagent-spawn-guard, credit
		// class); no per-spawn policy module exists, so spawning itself passes
		// and the spawned work re-enters this gate per tool call.
		return allow();
	}

	if (WORKFLOW_TOOLS.has(name)) {
		const inline = firstString(input, ["Script", "script", "ScriptText", "scriptText", "Code", "code"]);
		const scriptPath = firstString(input, ["ScriptPath", "scriptPath", "script_path", "Workflow", "workflow"]);
		let text = inline;
		if (!text && scriptPath) {
			try {
				const abs = path.isAbsolute(scriptPath) ? scriptPath : path.resolve(projectRoot, scriptPath);
				const st = fs.statSync(abs);
				if (!st.isFile() || st.size > MAX_SCRIPT_BYTES) return deny("[agy-gate] workflow script is not a regular file or exceeds 2 MB (fail-closed).");
				text = fs.readFileSync(abs, "utf8");
			} catch (e) {
				return deny(`[agy-gate] Cannot read workflow script (fail-closed): ${e?.message || e}`);
			}
		}
		if (!text) return allow();
		if (Buffer.byteLength(text, "utf8") > MAX_SCRIPT_BYTES) return deny("[agy-gate] workflow script exceeds 2 MB (fail-closed).");
		const hit = await classifyShellCommand(text, { ...data, tool_input: { command: text } }, P, modes);
		if (hit && hit.reason) {
			telemetry(hit.guard || "run_workflow", hit.reason);
			return deny(hit.reason);
		}
		return allow();
	}

	if (WEB_TOOLS.has(name)) {
		if (!P.guardModes.isGuardEnabled("web-fetch-guard", modes)) return allow();
		let res = null;
		try { res = P.webFetch.checkWebFetchGuard(input, process.env); } catch (e) {
			return deny(`[agy-gate] web-fetch-guard policy error (fail-closed): ${e?.message || e}`);
		}
		if (res && res.reason) {
			telemetry("web-fetch-guard", res.reason);
			return deny(res.reason);
		}
		return allow();
	}

	return allow();
}

async function main() {
	let raw = "";
	try {
		for await (const chunk of process.stdin) raw += chunk;
	} catch {
		emit(deny("[agy-gate] Cannot read hook stdin (fail-closed)."));
		process.exit(0);
	}
	let payload = null;
	try {
		payload = JSON.parse(raw);
	} catch {
		emit(deny("[agy-gate] Hook payload is not JSON (fail-closed)."));
		process.exit(0);
	}
	try {
		emit(await evaluate(payload));
	} catch (e) {
		emit(deny(`[agy-gate] Unexpected adapter failure (fail-closed): ${e?.message || e}`));
	}
	process.exit(0);
}

if (require.main === module) {
	main();
}

module.exports = { evaluate, allow, deny, SHELL_TOOLS, WRITE_TOOLS, EDIT_TOOLS, SUBAGENT_TOOLS, WORKFLOW_TOOLS, WEB_TOOLS };
