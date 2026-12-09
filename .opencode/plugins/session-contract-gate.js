/**
 * Session contract gate — opencode adapter.
 *
 * opencode has no hook registry of its own; a project plugin under
 * `.opencode/plugins/` is the only place a tool call can be intercepted
 * before it runs. This plugin is that interception. It does no policy work
 * itself: every governed call is translated into the payload the shared
 * gate already understands (`.codex/hooks/session-contract-gate.cjs`,
 * `decide()`) and its verdict is applied by throwing, which is how an
 * opencode plugin blocks a tool.
 *
 * What is governed: `bash`, `edit`, `multiedit`, `write`, `apply_patch`, `webfetch`.
 * Read-only local tools (`read`, `glob`, `grep`, `notebookread`) are checked
 * against protected-paths before returning. `task` is handled by the worker
 * fan-out guard, not here.
 *
 * Compaction: opencode announces a finished compaction through
 * `experimental.compaction.autocontinue`. The session baseline epoch is
 * bumped there so a bound session re-reads its baseline before mutating
 * again — the same rule the Claude Code PostCompact adapter enforces.
 *
 * Fail-closed: a governed call whose gate cannot be loaded is blocked with
 * the load error, never silently allowed.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

const GATE_RELATIVE = path.join(".codex", "hooks", "session-contract-gate.cjs");
const BASELINE_RELATIVE = path.join(".agents", "harness", "session-baseline.cjs");
const CONTRACT_CORE_RELATIVE = path.join(".agents", "hooks", "core", "session-contract.js");
const PROTECTED_PATHS_RELATIVE = path.join(".agents", "hooks", "policies", "protected-paths.js");
const REMOTE_IDENTITY_RELATIVE = path.join(".agents", "hooks", "core", "remote-identity.js");
const OPENCODE_READ_TOOLS = { read: "Read", notebookread: "NotebookRead", grep: "Grep", glob: "Glob", list: "Glob" };

/** Walk up from `directory` to the installed harness root. */
export function findHarnessRoot(directory) {
	let current = path.resolve(directory || process.cwd());
	const stop = path.parse(current).root;
	while (true) {
		if (fs.existsSync(path.join(current, GATE_RELATIVE))) return current;
		if (current === stop) return null;
		current = path.dirname(current);
	}
}

function extractFilePath(obj) {
	if (!obj || typeof obj !== "object") return undefined;
	return obj.filePath ?? obj.file_path ?? obj.path ?? obj.target_file ?? obj.filepath ?? obj.file ?? obj.filename ?? obj.notebook_path;
}

function normalizeOpencodeToolName(tool) {
	return String(tool || "").trim().toLowerCase().split(/(?:[.:/]|__)/).pop() || "";
}

/**
 * Translate an opencode tool call into the gate's payload.
 * Returns null for tools the gate does not govern.
 */
export function toGateEvent(input, args, directory) {
	const tool = normalizeOpencodeToolName(input?.tool);
	const a = args && typeof args === "object" ? args : {};
	let toolName = null;
	let toolInput = null;
	if (tool === "bash" || tool === "shell_command" || tool === "exec_command" || tool === "run_terminal_command") {
		toolName = "Bash";
		toolInput = { command: a.command ?? a.cmd, ...(a.workdir ? { workdir: a.workdir } : {}) };
	} else if (tool === "edit" || tool === "multiedit" || tool === "search_replace") {
		toolName = "Edit";
		const normalizedNewString = a.new_string ?? a.newString ?? a.newText;
		const edits = Array.isArray(a.edits)
			? a.edits.map((item) => {
				if (!item || typeof item !== "object") return item;
				const itemPath = item.file_path ?? item.filePath ?? item.path ?? item.target_file ?? item.filepath ?? item.file ?? item.filename ?? item.notebook_path;
				const itemNewString = item.new_string ?? item.newString ?? item.newText;
				return {
					...item,
					...(itemPath !== undefined ? { file_path: itemPath } : {}),
					...(itemNewString !== undefined ? { new_string: itemNewString } : {}),
				};
			})
			: undefined;
		toolInput = {
			...a,
			file_path: extractFilePath(a),
			...(normalizedNewString !== undefined ? { new_string: normalizedNewString } : {}),
			...(edits ? { edits } : {}),
		};
	} else if (tool === "write") {
		toolName = "Write";
		toolInput = { ...a, file_path: extractFilePath(a) };
	} else if (tool === "notebookedit") {
		toolName = "NotebookEdit";
		const nbPath = a.notebook_path ?? extractFilePath(a);
		const newSource = a.new_source ?? a.newSource ?? a.content;
		toolInput = {
			...a,
			...(nbPath !== undefined ? { notebook_path: nbPath, file_path: nbPath } : {}),
			...(newSource !== undefined ? { new_source: newSource } : {}),
		};
	} else if (tool === "apply_patch") {
		toolName = "apply_patch";
		toolInput = { ...a, patch: a.patchText ?? a.patch ?? a.input };
	} else if (tool === "webfetch" || tool === "web_fetch" || /__web_?fetch$/i.test(tool)) {
		toolName = "WebFetch";
		toolInput = { ...a, url: a.url ?? a.uri ?? "" };
	} else {
		return null;
	}
	return {
		cwd: path.resolve(directory || process.cwd()),
		session_id: input?.sessionID || null,
		tool_name: toolName,
		tool_input: toolInput,
		tool_use_id: input?.callID || null,
	};
}

function loadGate(root) {
	return require(path.join(root, GATE_RELATIVE));
}

/**
 * The plugin. `options` exists for tests: `gate` injects a decide(), `root`
 * pins the harness root instead of discovering it, and `env`/`dependencies`
 * are handed to decide() unchanged.
 */
export const SessionContractGate = async ({ directory }, options = {}) => {
	const root = options.root || findHarnessRoot(directory);
	return {
		"tool.execute.before": async (input, output) => {
			const toolLower = normalizeOpencodeToolName(input?.tool);
			if (OPENCODE_READ_TOOLS[toolLower]) {
				let pp = options.protectedPaths || null;
				if (!pp && root) {
					const ppPath = path.join(root, PROTECTED_PATHS_RELATIVE);
					if (fs.existsSync(ppPath)) {
						try { pp = require(ppPath); }
						catch (error) {
							throw new Error(`[HARNESS] protected-paths policy unavailable: ${error?.message || error}`);
						}
					}
				}
				if (pp) {
					const a = output?.args && typeof output.args === "object" ? output.args : {};
					const toolInput = { ...a, file_path: extractFilePath(a) };
					const cwd = path.resolve(directory || process.cwd());
					const hit = pp.readPath({ tool_name: OPENCODE_READ_TOOLS[toolLower], cwd, tool_input: toolInput }, { cwd });
					if (hit && hit.block) throw new Error(hit.block);
				}
				return;
			}
			const event = toGateEvent(input, output?.args, directory);
			if (!event) return;
			if (event.tool_name === "Bash") {
				const workdir = typeof event.tool_input?.workdir === "string" && event.tool_input.workdir.trim()
					? event.tool_input.workdir.trim()
					: "";
				const effectiveCwd = workdir ? path.resolve(event.cwd, workdir) : event.cwd;
				const cmdStr = String(event.tool_input?.command ?? "");
				if (options.remoteIdentity) {
					const riVerdict = options.remoteIdentity.evaluate({ command: cmdStr, cwd: effectiveCwd });
					if (riVerdict && riVerdict.decision === "block") {
						throw new Error(riVerdict.reason || "[HARNESS: REMOTE IDENTITY] blocked");
					}
				} else if (root) {
					const riGatePath = path.join(root, ".codex", "hooks", "remote-identity-gate.cjs");
					const riPath = path.join(root, REMOTE_IDENTITY_RELATIVE);
					const env = options.env || process.env;
					const evalEnv = {
						...env,
						CLAUDE_PROJECT_DIR: env.CLAUDE_PROJECT_DIR || event.cwd,
						...(env.NAIA_ADK_ROOT ? {} : { NAIA_ADK_ROOT: root }),
					};
					if (fs.existsSync(riGatePath)) {
						let riGate;
						try { riGate = require(riGatePath); }
						catch (error) {
							throw new Error(`[HARNESS: REMOTE IDENTITY] policy unavailable: ${error?.message || error}`);
						}
						const riVerdict = riGate.evaluateProfile(cmdStr, effectiveCwd, evalEnv);
						if (riVerdict && riVerdict.decision === "block") {
							throw new Error(riVerdict.reason || "[HARNESS: REMOTE IDENTITY] blocked");
						}
					} else if (fs.existsSync(riPath)) {
						let ri;
						try { ri = require(riPath); }
						catch (error) {
							throw new Error(`[HARNESS: REMOTE IDENTITY] policy unavailable: ${error?.message || error}`);
						}
						const riVerdict = ri.evaluate({ command: cmdStr, cwd: effectiveCwd });
						if (riVerdict && riVerdict.decision === "block") {
							throw new Error(riVerdict.reason || "[HARNESS: REMOTE IDENTITY] blocked");
						}
					}
				}
			}
			let gate;
			try {
				gate = options.gate || loadGate(root);
			} catch (error) {
				throw new Error(`[HARNESS] session contract gate unavailable: ${error?.message || error}`);
			}
			const gateEnv = {
				...(options.env || process.env),
				...((options.env || process.env).NAIA_ADK_ROOT ? {} : { NAIA_ADK_ROOT: root }),
			};
			const verdict = gate.decide(event, gateEnv, options.dependencies || {});
			if (verdict && verdict.decision === "block") throw new Error(verdict.reason || "[HARNESS] blocked");
		},
		"experimental.compaction.autocontinue": async (input) => {
			// Best-effort: the gate itself stays the enforcement. Only arm it
			// for a bound contract that declares a baseline.
			try {
				const sessionId = input?.sessionID;
				if (!sessionId || !root) return;
				const core = options.contractCore || require(path.join(root, CONTRACT_CORE_RELATIVE));
				const baseline = options.baseline || require(path.join(root, BASELINE_RELATIVE));
				const resolution = core.resolveSessionContract({ cwd: root, sessionId });
				if (resolution.status !== core.STATES.BOUND) return;
				if (!baseline.baselineOf(resolution.contract)) return;
				baseline.bumpEpoch(root, sessionId, "opencode_compaction");
			} catch { /* never break the host on a counter */ }
		},
	};
};
