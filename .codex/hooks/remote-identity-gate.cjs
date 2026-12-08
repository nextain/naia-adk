#!/usr/bin/env node
/**
 * Remote Identity Gate for Codex hosts (PreToolUse on shell tools).
 * Same core and fail-closed roleMode semantics as .claude/hooks/remote-identity-gate.js.
 * Not disabled by .codex/no-harness: it guards a hard-to-reverse boundary (public
 * exposure, pushing to a repository other than the catalogued one), like the
 * force-push and destructive-git guards.
 */
"use strict";

const fs = require("fs");
const path = require("path");

let core;
try {
	core = require("../../.agents/hooks/core/remote-identity.js");
} catch {
	process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] Remote identity policy module is unavailable (fail-closed)." }));
	process.exit(0);
}

const SHELL_TOOL_NAMES = new Set(["shell", "shell_command", "bash", "exec", "exec_command", "local_shell", "container.exec", "run_terminal_command"]);

function normalizedToolLeaf(name) {
	return String(name || "").trim().split(/(?:[.:/]|__)/).pop().toLowerCase();
}

function commandFrom(toolInput) {
	if (!toolInput || typeof toolInput !== "object") return "";
	if (typeof toolInput.command === "string") return toolInput.command;
	if (Array.isArray(toolInput.command)) return toolInput.command.join(" ");
	if (typeof toolInput.cmd === "string") return toolInput.cmd;
	if (typeof toolInput.input === "string") return toolInput.input;
	return "";
}

function evaluateProfile(command, cwd, env = process.env) {
	const projectDir = env.CLAUDE_PROJECT_DIR || cwd || process.cwd();
	const roleMode = fs.existsSync(path.join(projectDir, ".naia-role.json"));
	const explicitRoot = env.NAIA_ADK_ROOT;
	if (!roleMode) {
		const localVerdict = core.evaluate({ command, cwd });
		if (localVerdict) return localVerdict;
		if (explicitRoot && !core.workspaceRoot(cwd)) {
			const adkRoot = path.resolve(explicitRoot);
			const deps = { catalogue: core.loadCatalogue(adkRoot) };
			return core.evaluate({ command, cwd, deps });
		}
		return null;
	}
	const text = core.stripHeredocs(command);
	if (core.isPureEchoOrPrintf(text)) return null;
	const git = core.gitInvocations(text, cwd).filter((inv) =>
		inv.depthExceeded ||
		["push", "clone"].includes(inv.subcommand) ||
		(inv.subcommand === "remote" && ["add", "set-url"].includes(inv.args.filter((arg) => !arg.startsWith("-"))[0])));
	if (git.some((inv) => inv.depthExceeded)) {
		return { decision: "block", reason: "⛔ [HARNESS: REMOTE IDENTITY] Command nesting depth exceeded (depth > 4); refusing to evaluate (fail-closed)." };
	}
	const publicOps = core.ghRepoInvocations(text, cwd).filter((inv) => {
		if (inv.subcommand === "create") return core.isPublicFlag ? core.isPublicFlag(inv.args) : inv.args.includes("--public");
		if (inv.subcommand !== "edit") return false;
		let value = null;
		for (let k = 0; k < inv.args.length; k++) {
			const arg = inv.args[k];
			if (arg === "--") break;
			if (arg === "--visibility" && k + 1 < inv.args.length) {
				value = inv.args[++k];
			} else if (arg.startsWith("--visibility=")) {
				value = arg.slice("--visibility=".length);
			}
		}
		return String(value || "").toLowerCase() === "public";
	});
	if (!git.length && !publicOps.length) return null;
	const root = path.resolve(explicitRoot || projectDir);
	try {
		const index = fs.readFileSync(path.join(root, ".agents", "context", "project-index.yaml"), "utf8");
		if (!/^submodules:/m.test(index)) throw new Error("invalid workspace index");
		const rules = JSON.parse(fs.readFileSync(path.join(root, ".agents", "context", "agents-rules.json"), "utf8"));
		if (!rules || typeof rules !== "object" || Array.isArray(rules)) throw new Error("invalid rules");
	} catch {
		return { decision: "block", reason: "[Harness] Remote operation refused: ADK identity policy is missing or invalid (fail-closed)." };
	}
	const deps = { catalogue: core.loadCatalogue(root) };
	const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
	const base = path.resolve(cwd || process.cwd());
	for (const inv of git) {
		const dir = inv.chdir ? path.resolve(base, inv.chdir) : base;
		const gitFlags = ["-C", dir];
		if (inv.gitDir) gitFlags.push("--git-dir", path.resolve(dir, inv.gitDir));
		if (inv.workTree) gitFlags.push("--work-tree", path.resolve(dir, inv.workTree));
		const isolated = ["git", ...gitFlags, inv.subcommand, ...inv.args].map(quote).join(" ");
		const originalDecision = core.evaluate({ command: isolated, cwd: base });
		if (originalDecision) return originalDecision;
		const localDecision = core.evaluate({ command: isolated, cwd: dir });
		if (localDecision) return localDecision;
		const decision = core.evaluate({ command: isolated, cwd: root, deps });
		if (decision) return decision;
	}
	for (const inv of publicOps) {
		const isolated = ["gh", "repo", inv.subcommand, ...inv.args].map(quote).join(" ");
		const decision = core.evaluate({ command: isolated, cwd: root, deps });
		if (decision) return decision;
	}
	return null;
}

async function main() {
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	let data;
	try {
		data = JSON.parse(input);
	} catch {
		process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] Remote identity input could not be parsed (fail-closed)." }));
		process.exit(0);
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] Remote identity input is invalid (fail-closed)." }));
		process.exit(0);
	}
	const name = String(data.tool_name || "").trim().toLowerCase();
	const leaf = normalizedToolLeaf(name);
	if (!SHELL_TOOL_NAMES.has(name) && !SHELL_TOOL_NAMES.has(leaf) && !/shell|exec|bash/.test(leaf)) process.exit(0);
	const command = commandFrom(data.tool_input);
	const baseCwd = data.cwd || process.cwd();
	const workdir = typeof data.tool_input?.workdir === "string" && data.tool_input.workdir.trim()
		? data.tool_input.workdir.trim()
		: "";
	const effectiveCwd = workdir ? path.resolve(baseCwd, workdir) : baseCwd;
	const evalEnv = process.env.CLAUDE_PROJECT_DIR ? process.env : { ...process.env, CLAUDE_PROJECT_DIR: baseCwd };
	let result = null;
	try {
		result = evaluateProfile(command, effectiveCwd, evalEnv);
	} catch {
		result = { decision: "block", reason: "[Harness] ADK identity policy could not be verified (fail-closed)." };
	}
	if (result) process.stdout.write(JSON.stringify(result));
	process.exit(0);
}

if (require.main === module) {
	main().catch(() => {
		process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] ADK identity policy failed unexpectedly (fail-closed)." }));
		process.exit(0);
	});
}

module.exports = { commandFrom, evaluateProfile };
