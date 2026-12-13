#!/usr/bin/env node
"use strict";
/**
 * agy PreToolUse adapter — maps agy tool calls onto all 5 hard-block policy
 * classes and answers with strict protojson (exit 0 always).
 *
 * Why this exists: agy launches global hooks with cwd = <HOME>/.gemini/config
 * (not the project), so every payload's `cwd` is validated first: the adapter
 * `process.chdir()`s into it, walks up via `findProjectRoot(payload.cwd)` to
 * locate `<repo>/config/tier-profile.json`, and sets `CLAUDE_PROJECT_DIR` (+
 * `NAIA_GATE_CWD_ONLY=1`) before any policy runs.
 *
 * Tool mapping (matcher "*", unknown tools with shell/script/code fields included):
 *   run_command (+exec/shell/bash variants) -> CommandLine|Command|Cmd|Shell
 *   manage_task (Action=send_input -> Input)
 *   notebook_execution (Code)
 *     => destructive-git, catastrophic-delete, git-push, email-send, pr-guard,
 *        remote-identity-gate, commit-secret-gate, gcs-guard,
 *        protected-path-command, guard-runpod-create, deploy-guard (async plan gate)
 *   write_file / edit_file -> Path|TargetFile (+edits/patch)
 *     => protected-path-guard, prod-gateway-guard (reads pass)
 *   invoke_subagent (+task/spawn variants) -> delegation (guard-modes tracked)
 *   run_workflow -> Script (inline, max 2MB) | ScriptPath (read, max 2MB)
 *     => classified as a shell command
 *   web_fetch / read_url_content -> url|uri => web-fetch guard
 *   anything else -> allow (cannot classify; no extra keys emitted)
 *
 * Guard modes come from tier-profile.json harness.guard_modes (never from
 * config/deploy-gate.json). Every BLOCK appends one JSONL line to the block
 * telemetry file.
 */

const cp = require("node:child_process");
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
const TASK_MANAGE_TOOLS = new Set(["manage_task"]);
const NOTEBOOK_TOOLS = new Set(["notebook_execution"]);

const SHELL_FIELDS = ["CommandLine", "commandLine", "Command", "command", "Cmd", "cmd", "Shell", "shell", "ScriptText", "scriptText"];
const PATH_FIELDS = ["Path", "path", "TargetFile", "targetFile", "target_file", "FilePath", "filePath", "file_path", "filename", "Filename"];

const SECRET_DIFF_PATTERNS = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bghp_[A-Za-z0-9]{36}\b/,
	/\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
	/\bsk-[A-Za-z0-9]{20,}\b/,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
];
const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.pem|id_(?:rsa|ed25519)|[^/]*credentials[^/]*\.json)$/i;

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

/**
 * Walk up from `startDir` to find the nearest git / ADK project root
 * (preferring config/tier-profile.json or .git). Falls back to `path.resolve(startDir)`.
 */
function findProjectRoot(startDir) {
	const resolved = path.resolve(startDir);
	let cur = resolved;
	let fallbackGit = null;
	for (let i = 0; i < 32; i++) {
		if (fs.existsSync(path.join(cur, "config", "tier-profile.json"))) return cur;
		if (!fallbackGit && (fs.existsSync(path.join(cur, ".git")) || fs.existsSync(path.join(cur, ".claude")))) {
			fallbackGit = cur;
		}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return fallbackGit || resolved;
}

function loadPolicies() {
	const policies = path.join(CODE_ROOT, ".agents", "hooks", "policies");
	const core = path.join(CODE_ROOT, ".agents", "hooks", "core");
	const runpodPath = path.join(CODE_ROOT, "templates", "claude-user-profile", "hooks", "guard-runpod-create.cjs");
	return {
		bashGit: require(path.join(policies, "bash-git.cjs")),
		bashExternal: require(path.join(policies, "bash-external.cjs")),
		bashDeploy: require(path.join(policies, "bash-deploy.cjs")),
		editPolicy: require(path.join(policies, "edit.js")),
		protectedPaths: require(path.join(policies, "protected-paths.js")),
		webFetch: require(path.join(policies, "web-fetch.js")),
		remoteIdentity: require(path.join(core, "remote-identity.js")),
		guardModes: require(path.join(core, "guard-modes.cjs")),
		guardRunpod: fs.existsSync(runpodPath) ? require(runpodPath) : null,
		gcsGuardScript: path.join(CODE_ROOT, ".claude", "hooks", "gcs-guard.js"),
	};
}

/** Class 1: GCS guard — fast-path skips non-GCS commands with zero spawns. */
function checkGcsGuard(command, data, P) {
	if (!/\b(?:gcloud|gsutil|rclone)\b/.test(command)) return null;
	if (!P.gcsGuardScript || !fs.existsSync(P.gcsGuardScript)) return null;
	const res = cp.spawnSync(process.execPath, [P.gcsGuardScript], {
		input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: data.cwd }),
		cwd: data.cwd,
		env: { ...process.env, CLAUDE_PROJECT_DIR: data.projectRoot || data.cwd },
		encoding: "utf8",
		timeout: 5000,
	});
	const out = String(res.stdout || "").trim();
	if (!out) return null;
	try {
		const parsed = JSON.parse(out);
		if (parsed && (parsed.decision === "block" || parsed.decision === "deny")) {
			return { reason: parsed.reason || "[GCS Guard] Blocked." };
		}
	} catch {
		return { reason: "[GCS Guard] Invalid guard response (fail-closed)." };
	}
	return null;
}

/** Class 4: Commit secret gate — fast-path skips non-commit commands with zero spawns. */
function checkCommitSecretGate(command, data) {
	if (!/\bgit\b[^\n]*\bcommit\b/.test(command)) return null;
	const cwd = data.cwd || process.cwd();
	try {
		const names = cp.execFileSync("git", ["diff", "--cached", "--name-only"], {
			cwd,
			encoding: "utf8",
			timeout: 3000,
			stdio: ["pipe", "pipe", "pipe"],
		}).split("\n").filter(Boolean);
		const secretFile = names.find((f) => SECRET_FILE_RE.test(f));
		if (secretFile) {
			return { reason: `[commit-secret-gate] Secret/credential file staged for commit: ${secretFile}` };
		}
		const diff = cp.execFileSync("git", ["diff", "--cached", "-U0"], {
			cwd,
			encoding: "utf8",
			timeout: 3000,
			maxBuffer: 4 * 1024 * 1024,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const addedLines = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n");
		for (const re of SECRET_DIFF_PATTERNS) {
			if (re.test(addedLines)) {
				return { reason: "[commit-secret-gate] Potential secret/token detected in staged git diff — commit blocked." };
			}
		}
	} catch {
		// Not a git repo or no staged diff — allow.
	}
	return null;
}

async function classifyShellCommand(command, data, P, modes) {
	const { bashGit, bashExternal, bashDeploy, protectedPaths, remoteIdentity, guardRunpod, guardModes } = P;
	const checks = [
		["destructive-git-guard", () => bashGit.destructiveGit(command, data)],
		["catastrophic-delete-guard", () => (typeof bashExternal.catastrophicDelete === "function" ? bashExternal.catastrophicDelete(command, data) : null)],
		["git-push-guard", () => bashGit.gitPush(command, { cwd: data.cwd, tool_input: data.tool_input })],
		["email-send-guard", () => bashExternal.emailSend(command, data)],
		["pr-guard", () => (typeof bashExternal.prGuard === "function" ? bashExternal.prGuard(command, data) : null)],
		["remote-identity-gate", () => {
			if (!remoteIdentity || typeof remoteIdentity.evaluate !== "function") return null;
			const v = remoteIdentity.evaluate({ command, cwd: data.cwd });
			return v && (v.decision === "block" || v.reason) ? { reason: v.reason || "[remote-identity-gate] Blocked." } : null;
		}],
		["commit-secret-gate", () => checkCommitSecretGate(command, data)],
		["gcs-guard", () => checkGcsGuard(command, data, P)],
		["protected-path-command-guard", () => protectedPaths.commandPath(command, { cwd: data.cwd })],
		["guard-runpod-create", () => {
			if (!guardRunpod || typeof guardRunpod.evaluate !== "function") return null;
			const reason = guardRunpod.evaluate(command);
			return reason ? { reason: `[guard-runpod-create] ${reason}` } : null;
		}],
	];
	for (const [guard, run] of checks) {
		if (!guardModes.isGuardEnabled(guard, modes)) continue;
		let res = null;
		try { res = run(); } catch (e) { return { guard, reason: `[agy-gate] ${guard} policy error (fail-closed): ${e?.message || e}` }; }
		if (res && res.reason) return { guard, reason: res.reason };
	}
	if (guardModes.isGuardEnabled("deploy-guard", modes)) {
		let res = null;
		try {
			const deployDir = path.resolve(data.projectRoot || data.cwd, ".claude", "deploy");
			res = await bashDeploy.deploy(command, { cwd: data.cwd, tool_input: data.tool_input, session_id: data.sessionId, transcript_path: data.transcriptPath }, { deployDir });
		} catch (e) { return { guard: "deploy-guard", reason: `[agy-gate] deploy-guard policy error (fail-closed): ${e?.message || e}` }; }
		if (res && res.reason) return { guard: "deploy-guard", reason: res.reason };
		if (res && res.__asyncRequired) return { guard: "deploy-guard", reason: "[agy-gate] deploy-guard needs async plan evaluation which is unavailable here (fail-closed)." };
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
	let resolvedCwd = "";
	let projectRoot = "";
	try {
		if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) {
			return deny("[agy-gate] payload.cwd is missing or not a directory (fail-closed).");
		}
		process.chdir(cwd);
		resolvedCwd = path.resolve(cwd);
		projectRoot = findProjectRoot(resolvedCwd);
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
		cwd: resolvedCwd,
		projectRoot,
		tool_input: input,
		sessionId: payload.session_id || payload.sessionId || "",
		transcriptPath: payload.transcript_path || payload.transcriptPath || "",
	};

	const telemetry = (guard, reason) => {
		try { P.guardModes.emitBlockTelemetry({ guard, tool: rawName || name || "unknown", reason: String(reason).slice(0, 500) }); } catch {}
	};

	if (TASK_MANAGE_TOOLS.has(name)) {
		const action = String(input.Action ?? input.action ?? "").toLowerCase();
		if (action === "send_input" || typeof input.Input === "string" || typeof input.input === "string") {
			const command = firstString(input, ["Input", "input", ...SHELL_FIELDS]);
			if (command) {
				const hit = await classifyShellCommand(command, { ...data, tool_input: { ...input, command } }, P, modes);
				if (hit && hit.reason) {
					telemetry(hit.guard || "manage_task", hit.reason);
					return deny(hit.reason);
				}
			}
		}
		return allow();
	}

	if (NOTEBOOK_TOOLS.has(name)) {
		const code = firstString(input, ["Code", "code", "Source", "source", ...SHELL_FIELDS]);
		if (code) {
			const hit = await classifyShellCommand(code, { ...data, tool_input: { ...input, command: code } }, P, modes);
			if (hit && hit.reason) {
				telemetry(hit.guard || "notebook_execution", hit.reason);
				return deny(hit.reason);
			}
		}
		return allow();
	}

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
		const target = normalizedPath(input);
		const content = firstString(input, ["Content", "content", "Replacement", "replacement", "new_string", "NewString"]);
		const editData = {
			cwd: resolvedCwd,
			tool_input: {
				...input,
				...(target ? { file_path: target } : {}),
				...(content ? { content, new_string: content } : {}),
			},
		};
		if (P.guardModes.isGuardEnabled("protected-path-guard", modes)) {
			let res = null;
			try { res = P.protectedPaths.editPath(editData); } catch (e) {
				return deny(`[agy-gate] protected-path-guard policy error (fail-closed): ${e?.message || e}`);
			}
			if (res && res.block) {
				telemetry("protected-path-guard", res.block);
				return deny(typeof res.block === "string" ? res.block : "[agy-gate] Protected path write blocked.");
			}
		}
		if (P.guardModes.isGuardEnabled("prod-gateway-guard", modes) && P.editPolicy && typeof P.editPolicy.prodGateway === "function") {
			let res = null;
			try { res = P.editPolicy.prodGateway(editData); } catch (e) {
				return deny(`[agy-gate] prod-gateway-guard policy error (fail-closed): ${e?.message || e}`);
			}
			if (res && (res.reason || res.block)) {
				const reason = res.reason || (typeof res.block === "string" ? res.block : "[agy-gate] Prod gateway write blocked.");
				telemetry("prod-gateway-guard", reason);
				return deny(reason);
			}
		}
		return allow();
	}

	if (SUBAGENT_TOOLS.has(name)) {
		return allow();
	}

	if (WORKFLOW_TOOLS.has(name)) {
		const inline = firstString(input, ["Script", "script", "ScriptText", "scriptText", "Code", "code"]);
		const scriptPath = firstString(input, ["ScriptPath", "scriptPath", "script_path", "Workflow", "workflow"]);
		let text = inline;
		if (!text && scriptPath) {
			try {
				const abs = path.isAbsolute(scriptPath) ? scriptPath : path.resolve(resolvedCwd, scriptPath);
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

module.exports = {
	evaluate,
	findProjectRoot,
	allow,
	deny,
	SHELL_TOOLS,
	WRITE_TOOLS,
	EDIT_TOOLS,
	SUBAGENT_TOOLS,
	WORKFLOW_TOOLS,
	WEB_TOOLS,
	TASK_MANAGE_TOOLS,
	NOTEBOOK_TOOLS,
};
