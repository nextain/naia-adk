#!/usr/bin/env node
/**
 * Remote Identity Gate (PreToolUse on Bash).
 *
 * Blocks pushes, remote rewiring, clones and public repository creation that
 * contradict the workspace index (which repository lives at which path, and
 * whether it is private). Logic lives in .agents/hooks/core/remote-identity.js
 * so every host (Claude, Codex, pi) enforces the same rule.
 */
"use strict";

const fs = require("fs");
const path = require("path");
let isShellTool;
try {
	({ isShellTool } = require("./tool-names.js"));
} catch {
	isShellTool = (name) => ["bash", "shell_command", "exec_command", "run_terminal_command"].includes(
		String(name || "").split(/(?:[.:/]|__)/).pop().toLowerCase(),
	);
}
const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const roleMode = fs.existsSync(path.join(projectDir, ".naia-role.json"));
let core;
try {
	core = require("../../.agents/hooks/core/remote-identity.js");
} catch {
	process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] Remote identity policy module is unavailable (fail-closed)." }));
	process.exit(0);
}

function evaluateProfile(command, cwd, env = process.env) {
	const effectiveProjectDir = env.CLAUDE_PROJECT_DIR || process.cwd();
	const isRoleMode = fs.existsSync(path.join(effectiveProjectDir, ".naia-role.json"));
	const explicitRoot = env.NAIA_ADK_ROOT;
	if (!isRoleMode) {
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
		// Mirror the core's last-effective-option and case handling exactly.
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
	const root = path.resolve(explicitRoot || effectiveProjectDir);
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
	// Keep git's real target directory. Only approval records for public gh
	// operations belong to the shared ADK root, not to a role folder.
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
	if (!isShellTool(data.tool_name || "")) process.exit(0);
	const command = data.tool_input?.command || "";
	const baseCwd = data.cwd || process.cwd();
	const workdir = typeof data.tool_input?.workdir === "string" && data.tool_input.workdir.trim()
		? data.tool_input.workdir.trim()
		: "";
	const effectiveCwd = workdir ? path.resolve(baseCwd, workdir) : baseCwd;
	let result = null;
	try { result = evaluateProfile(command, effectiveCwd, process.env); }
	catch {
		result = { decision: "block", reason: "[Harness] ADK identity policy could not be verified (fail-closed)." };
	}
	if (result) process.stdout.write(JSON.stringify(result));
	process.exit(0);
}

main().catch(() => {
	process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] ADK identity policy failed unexpectedly (fail-closed)." }));
	process.exit(0);
});
