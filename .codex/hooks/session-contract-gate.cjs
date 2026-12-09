#!/usr/bin/env node
/**
 * Host-neutral lightweight session contract mutation gate.
 * Progress and Markdown session-id strings are diagnostics, not authority.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const sessionContract = require("../../.agents/hooks/core/session-contract.js");
const harnessSwitch = require("../../.agents/hooks/core/harness-switch.js");
// Baseline gate helper. A broken helper must not silently disable the gate:
// when a contract declares a baseline and this module is missing, the gate
// fails closed with an explicit message instead of pretending nothing is due.
let sessionBaseline = null;
try { sessionBaseline = require("../../.agents/harness/session-baseline.cjs"); } catch { sessionBaseline = null; }
const sessionRecovery = require("../../.agents/harness/session-contract-recovery.cjs");
const bashPolicies = require("../../.agents/hooks/policies/bash.js");
const editPolicies = require("../../.agents/hooks/policies/edit.js");
const protectedPaths = require("../../.agents/hooks/policies/protected-paths.js");
const { checkWebFetchGuard } = require("../../.agents/hooks/policies/web-fetch.js");
const { spawnSync } = require("node:child_process");
const {
	decodeAnsiCEscape,
	executableReadCommand,
	explicitlyScopedRead,
	nestedModelRuntimeCommand,
	readOnlyShell,
	requestedWorkdirIssue,
	shellTokens,
	trustedSessionParserCommand,
	unsafeGitConfigFlag,
	unsafeShellCommand,
} = require("./session-read-policy.cjs");
const { routineAllowance, routineRefusedSubcommands, routineMutationRefused } = require("./routine-policy.cjs");
let effectiveArgvLib = null;
try { effectiveArgvLib = require("../../.claude/hooks/lib/effective-argv.js"); } catch { effectiveArgvLib = null; }
let planWriteTargetsLib = null;
try { planWriteTargetsLib = require("../../.claude/hooks/lib/plan-review-write-targets.js"); } catch { planWriteTargetsLib = null; }

const HARNESS_OFF = new Set(["off", "0", "false", "no"]);
const HARNESS_ENV_VARS = ["AI_HARNESS", "CLAUDE_HARNESS", "CODEX_HARNESS"];
const HARNESS_CONFIG_DIRS = [".claude", ".codex", ".pi"];
const ENTRY_POINTS = new Set(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);

function normalizedToolName(name) {
	const leaf = String(name || "").split(/(?:[.:/]|__)/).pop().toLowerCase();
	// `run_terminal_command` and `search_replace` are Grok Build's names for Bash and Edit/Write.
	if (["bash", "shell_command", "exec_command", "run_terminal_command"].includes(leaf)) return "shell";
	if (["write", "edit", "multiedit", "notebookedit", "apply_patch", "search_replace"].includes(leaf)) return "file-mutation";
	if (leaf === "web_fetch" || leaf === "webfetch" || /__web_?fetch$/.test(leaf)) return "webfetch";
	return leaf;
}

function patchTargets(toolInput) {
	return editPolicies.extractPatchPaths(patchSource(toolInput));
}

function rawToolName(name) {
	return String(name || "").split(/(?:[.:/]|__)/).pop().toLowerCase();
}

function safeJson(value) {
	try { return JSON.parse(String(value)); } catch { return null; }
}

function patchSource(toolInput) {
	return [toolInput?.patch, toolInput?.patchText, toolInput?.diff, toolInput?.command, toolInput?.input]
		.filter((v) => typeof v === "string" && v.length > 0)
		.join("\n");
}

function reconstructSingleFilePatch(toolInput, cwd) {
	const source = patchSource(toolInput).replace(/\r\n/g, "\n");
	const lines = source.split("\n");
	if (lines[0] !== "*** Begin Patch" || !lines.includes("*** End Patch")) return null;
	const headers = lines
		.map((line, index) => ({ line, index }))
		.filter(({ line }) => /^\*\*\* (?:Add|Update|Delete) File:/.test(line));
	if (headers.length !== 1 || lines.some((line) => line.startsWith("*** Move to:"))) return null;
	const header = headers[0];
	const match = header.line.match(/^\*\*\* (Add|Update|Delete) File:\s+(.+?)\s*$/);
	if (!match || match[1] === "Delete") return null;
	const filePath = match[2];
	const end = lines.indexOf("*** End Patch", header.index + 1);
	if (end < 0 || lines.slice(end + 1).some((line) => line.trim())) return null;
	const body = lines.slice(header.index + 1, end);

	if (match[1] === "Add") {
		if (body.some((line) => !line.startsWith("+"))) return null;
		return { filePath, content: `${body.map((line) => line.slice(1)).join("\n")}\n` };
	}

	let existing;
	try { existing = fs.readFileSync(path.resolve(cwd, filePath), "utf8"); } catch { return null; }
	let current = existing.replace(/\r\n/g, "\n").split("\n");
	if (current.at(-1) === "") current.pop();
	let cursor = 0;
	let index = 0;
	let sawHunk = false;
	while (index < body.length) {
		if (!body[index].startsWith("@@")) return null;
		sawHunk = true;
		index += 1;
		const oldLines = [];
		const newLines = [];
		while (index < body.length && !body[index].startsWith("@@")) {
			const line = body[index++];
			if (line === "\\ No newline at end of file") continue;
			if (!/^[ +\-]/.test(line)) return null;
			if (line[0] !== "+") oldLines.push(line.slice(1));
			if (line[0] !== "-") newLines.push(line.slice(1));
		}
		if (oldLines.length === 0) return null;
		let found = -1;
		for (let candidate = cursor; candidate <= current.length - oldLines.length; candidate += 1) {
			if (oldLines.every((line, offset) => current[candidate + offset] === line)) {
				if (found !== -1) return null;
				found = candidate;
			}
		}
		if (found === -1) return null;
		current.splice(found, oldLines.length, ...newLines);
		cursor = found + newLines.length;
	}
	if (!sawHunk) return null;
	return { filePath, content: `${current.join("\n")}\n` };
}

function readJsonFile(filePath) {
	try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return null; }
}

function sameJson(left, right) {
	return JSON.stringify(sessionContract.stableValue(left)) === JSON.stringify(sessionContract.stableValue(right));
}

function stateTarget(filePath, cwd) {
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!projectRoot || !filePath) return null;
	const target = path.resolve(cwd, String(filePath));
	const contractsDir = path.join(projectRoot, ".agents", "session-contracts");
	const progressDir = path.join(projectRoot, ".agents", "progress");
	if (sessionContract.inside(contractsDir, target) && path.dirname(target) === contractsDir) {
		if (path.basename(target) === ".session-map.json") return { kind: "registry", projectRoot, target, contractsDir, progressDir };
		if (path.basename(target).endsWith(".json") && !["schema.json"].includes(path.basename(target))) return { kind: "contract", projectRoot, target, contractsDir, progressDir };
	}
	if (sessionContract.inside(progressDir, target) && path.dirname(target) === progressDir && path.basename(target).endsWith(".json")) {
		return { kind: "progress", projectRoot, target, contractsDir, progressDir };
	}
	return null;
}

function contractBindsSession(contract, sessionId) {
	return sessionContract.validateContractShape(contract) === null &&
		contract.contract_digest === sessionContract.contractDigest(contract) &&
		contract.session_bindings.filter((binding) => binding.session_id === sessionId && binding.contract_digest === contract.contract_digest).length === 1;
}

function contractByIdentity(contractsDir, contractId, digest, sessionId) {
	let names = [];
	try { names = fs.readdirSync(contractsDir); } catch { return null; }
	for (const name of names) {
		if (!name.endsWith(".json") || name.startsWith(".") || name === "schema.json") continue;
		const filePath = path.join(contractsDir, name);
		const contract = readJsonFile(filePath);
		if (contract?.id === contractId && contract.contract_digest === digest && contractBindsSession(contract, sessionId)) return { contract, filePath };
	}
	return null;
}

function bootstrapWriteAllowed(toolName, toolInput, cwd, sessionId, boundResolution = null) {
	if (rawToolName(toolName) !== "write") return false;
	const targetInfo = stateTarget(toolInput?.file_path || toolInput?.path, cwd);
	const next = safeJson(toolInput?.content);
	if (!targetInfo || !next || typeof next !== "object" || Array.isArray(next)) return false;
	if (boundResolution && boundResolution.status === sessionContract.STATES.BOUND) {
		if (targetInfo.kind !== "progress") return false;
		if (!boundResolution.contract || next.contract_id !== boundResolution.contract.id || next.contract_digest !== boundResolution.contract.contract_digest) {
			return false;
		}
		const boundProgressPath = path.resolve(boundResolution.projectRoot || targetInfo.projectRoot, boundResolution.contract.progress_file);
		if (boundProgressPath !== targetInfo.target) return false;
	}
	const existing = readJsonFile(targetInfo.target);

	if (targetInfo.kind === "contract") {
		if (!contractBindsSession(next, sessionId)) return false;
		if (existing) {
			if (!contractBindsSession(existing, sessionId) || existing.id !== next.id) return false;
			const existingPeers = existing.session_bindings.map((binding) => binding.session_id).filter((id) => id !== sessionId).sort();
			const nextPeers = next.session_bindings.map((binding) => binding.session_id).filter((id) => id !== sessionId).sort();
			if (!sameJson(existingPeers, nextPeers)) return false;
			if (existingPeers.length > 0 && !sameJson(existing, next)) return false;
		}
		return true;
	}

	if (targetInfo.kind === "progress") {
		if (typeof next.contract_id !== "string" || !/^[a-f0-9]{64}$/.test(next.contract_digest || "")) return false;
		const owner = contractByIdentity(targetInfo.contractsDir, next.contract_id, next.contract_digest, sessionId);
		if (!owner) return false;
		const expectedPath = path.resolve(targetInfo.projectRoot, owner.contract.progress_file);
		if (expectedPath !== targetInfo.target) return false;
		if (existing && !contractByIdentity(targetInfo.contractsDir, existing.contract_id, existing.contract_digest, sessionId)) return false;
		if (sessionContract.validateOrchestratorFallbackEvidence(owner.contract, next)) return false;
		return true;
	}

	if (targetInfo.kind === "registry") {
		if (next.schema_version !== "1.0" || !next.bindings || typeof next.bindings !== "object" || Array.isArray(next.bindings)) return false;
		const pointer = next.bindings[sessionId];
		if (!pointer || typeof pointer.contract_path !== "string" || typeof pointer.contract_id !== "string" || !/^[a-f0-9]{64}$/.test(pointer.contract_digest || "")) return false;
		const contractPath = path.resolve(targetInfo.projectRoot, pointer.contract_path);
		if (!sessionContract.inside(targetInfo.contractsDir, contractPath) || path.dirname(contractPath) !== targetInfo.contractsDir) return false;
		const contract = readJsonFile(contractPath);
		if (!contract || contract.id !== pointer.contract_id || contract.contract_digest !== pointer.contract_digest || !contractBindsSession(contract, sessionId)) return false;
		const progress = readJsonFile(path.resolve(targetInfo.projectRoot, contract.progress_file));
		if (!progress || progress.contract_id !== contract.id || progress.contract_digest !== contract.contract_digest) return false;
		if (!existing && Object.keys(next.bindings).some((boundSession) => boundSession !== sessionId)) return false;
		if (existing?.bindings) {
			for (const boundSession of Object.keys(next.bindings)) {
				if (boundSession !== sessionId && !Object.hasOwn(existing.bindings, boundSession)) return false;
			}
			for (const [boundSession, oldPointer] of Object.entries(existing.bindings)) {
				if (boundSession !== sessionId && !sameJson(next.bindings[boundSession], oldPointer)) return false;
			}
			if (existing.bindings[sessionId]) {
				const old = existing.bindings[sessionId];
				if (!contractByIdentity(targetInfo.contractsDir, old.contract_id, old.contract_digest, sessionId)) return false;
			}
		}
		return true;
	}
	return false;
}

function bootstrapMutationAllowed(toolName, toolInput, cwd, sessionId, boundResolution = null) {
	if (rawToolName(toolName) === "write") return bootstrapWriteAllowed(toolName, toolInput, cwd, sessionId, boundResolution);
	if (rawToolName(toolName) !== "apply_patch") return false;
	const reconstructed = reconstructSingleFilePatch(toolInput, cwd);
	if (!reconstructed) return false;
	return bootstrapWriteAllowed("Write", {
		file_path: reconstructed.filePath,
		content: reconstructed.content,
	}, cwd, sessionId, boundResolution);
}

function entrypointTarget(filePath, cwd) {
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!projectRoot || !filePath) return false;
	const target = path.resolve(cwd, String(filePath));
	return path.dirname(target) === projectRoot && ENTRY_POINTS.has(path.basename(target));
}

function entrypointMutationOutsideHelper(toolName, toolInput, cwd) {
	const normalized = normalizedToolName(toolName);
	if (normalized === "file-mutation") {
		return fileMutationTargets(toolInput).some((target) => entrypointTarget(target, cwd));
	}
	if (normalized !== "shell") return false;
	const command = String(toolInput?.command ?? toolInput?.cmd ?? "").trim();
	if (readOnlyShell(command, cwd)) return false;
	const dedicatedHelper = /^node\s+(?:"[^"]*\/\.claude\/hooks\/sync-entry-points\.js"|(?:[^\s"']*\/)?\.claude\/hooks\/sync-entry-points\.js)\s+--apply\s+(?:"[^"]+"|'[^']+'|\S+)\s*$/;
	if (dedicatedHelper.test(command)) return false;
	const unwrappedStmts = collectUnwrappedStatements(command);
	const downloadHitsEntrypoint = unwrappedStmts.some(({ tokens, chdirs = [] }) => {
		if (!tokens.length) return false;
		const head = commandHead(tokens[0]);
		if (head !== "curl" && head !== "wget") return false;
		const stmtCwd = resolveChdirsCwd(cwd, chdirs);
		return parseDownloadOutputTargets(head, tokens.slice(1)).some((target) => entrypointTarget(target, stmtCwd));
	});
	if (downloadHitsEntrypoint) return true;
	const wrapperOutputHitsEntrypoint = unwrappedStmts.some((stmt) => {
		const { wrapperOutputs = [] } = stmt;
		if (wrapperOutputs.some((w) => entrypointTarget(w.target, resolveChdirsCwd(cwd, w.chdirs || [])))) return true;
		return statementMutationTargets(stmt).some((target) => entrypointTarget(target, cwd));
	});
	if (wrapperOutputHitsEntrypoint) return true;
	const mentionsEntry = [...ENTRY_POINTS].some((name) =>
		new RegExp(`(?:^|[\\s/\\\\'\">|&])+${name.replace(".", "\\.")}(?:$|[\\s\\\\'\">|&;]+)`).test(command),
	);
	// A redirection writes only when it lands in a file. `2>&1` and `2>/dev/null`
	// write nothing, so the parser decides instead of any `>` character.
	const hasUnresolved = unwrappedStmts.some((s) => s.unresolved);
	const hasWrapperOutputs = unwrappedStmts.some((s) => Array.isArray(s.wrapperOutputs) && s.wrapperOutputs.length > 0);
	const mutates = hasUnresolved || hasWrapperOutputs || shellRedirectionTargets(command).length > 0 || unwrappedStmts.some((s) => shellRedirectionTargets(s.raw).length > 0) || /\b(?:sed|perl(?:\d+(?:\.\d+)*)?|ruby(?:\d+(?:\.\d+)*)?|awk|gawk|mawk|nawk|py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?|node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?|php(?:\d+(?:\.\d+)*)?|cp|mv|install|touch|truncate|rm|tee|script|time|daemonize|set-content|add-content|clear-content|out-file|copy-item|move-item|remove-item|rename-item)\b/i.test(command);
	return mentionsEntry && mutates;
}

const TARGET_PATH_KEYS = [
	"file_path",
	"filePath",
	"path",
	"target_file",
	"filepath",
	"file",
	"filename",
	"notebook_path",
];

function fileMutationTargets(toolInput) {
	const targets = [];
	if (toolInput && typeof toolInput === "object") {
		for (const key of TARGET_PATH_KEYS) {
			const p = toolInput[key];
			if (typeof p === "string" && p.length > 0) targets.push(p);
		}
		if (Array.isArray(toolInput.edits)) {
			for (const item of toolInput.edits) {
				if (!item || typeof item !== "object") continue;
				for (const key of TARGET_PATH_KEYS) {
					const p = item[key];
					if (typeof p === "string" && p.length > 0) targets.push(p);
				}
			}
		}
	}
	for (const target of patchTargets(toolInput)) {
		targets.push(target);
	}
	return [...new Set(targets)];
}

/**
 * Paths whose contents decide what any session is allowed to do. An unbound
 * session must never be able to widen its own authority, so these stay behind a
 * contract even though ordinary project files no longer do.
 */
function governedTarget(target, projectRoot) {
	const relative = path.relative(projectRoot, target).replaceAll("\\", "/");
	if (relative === ".agents" || relative.startsWith(".agents/")) return true;
	return HARNESS_CONFIG_DIRS.some((dir) => relative === dir || relative.startsWith(dir + "/"));
}

const REVIEW_INVOKER = /(?:^|\/)(?:\.agents\/)?skills\/review-pass\/scripts\/invoke-reviewer\.mjs$/;

function reviewInvokerCommand(command, cwd) {
	const text = String(command || "");
	if (/[\r\n;&|<>\x60]|\$\(/.test(text)) return false;
	const tokens = shellTokens(text);
	if (tokens.length < 2) return false;
	const head = path.basename(String(tokens[0])).replace(/\.(exe|cmd)$/i, "");
	if (!/^(?:node(?:\d+(?:\.\d+)*)?|nodejs)$/i.test(head)) return false;
	const script = tokens[1];
	if (!script || !REVIEW_INVOKER.test(String(script).replace(/\\/g, "/"))) return false;
	const projectRoot = sessionContract.findProjectRoot(cwd);
	const resolved = path.resolve(cwd, String(script));
	return Boolean(projectRoot) && sessionContract.inside(projectRoot, resolved) && fs.existsSync(resolved);
}

/**
 * Shell grammar that is deliberately too ambiguous for the structural
 * routine policy. A contract can authorize an exact command, but the routine
 * carve-out must not grow into a shell parser for wrappers and control flow.
 */
function ambiguousShellWrapper(command) {
	const source = shellTextOutsideQuotes(command);
	if (/[(){}]/.test(source)) return true;
	if (/(?:^|[\s;&|])(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|time|exec|!)(?=\s|$)/i.test(source)) return true;
	return /(?:^|[\s;&|])\\[A-Za-z_./-]+(?:\s|$)/.test(source);
}

/**
 * Unified POSIX shell quote state stepper shared by all quote-aware scanners
 * in this gate. Handles ANSI-C `$'...'` with backslash escapes, double quotes
 * `"..."` with backslash escapes, single quotes `'...'` (no escapes), and
 * unquoted backslash escapes so `\"` or `\'` outside quotes never flip state.
 */
function stepShellQuoteState(source, index, quote) {
	const ch = source[index];
	if (quote) {
		if (quote === '"' && ch === "\\" && (source[index + 1] === "\n" || (source[index + 1] === "\r" && source[index + 2] === "\n"))) {
			return { kind: "line-continuation", quote, nextIndex: index + (source[index + 1] === "\r" ? 3 : 2) };
		}
		if ((quote === '"' || quote === "$'") && ch === "\\") {
			if (index + 1 < source.length) {
				return { kind: "quoted-escape", quote, nextIndex: index + 2, escapedChar: source[index + 1] };
			}
			return { kind: "quoted-escape", quote, nextIndex: index + 1, escapedChar: null };
		}
		if ((quote === "$'" && ch === "'") || ch === quote) {
			return { kind: "exit-quote", quote: null, nextIndex: index + 1 };
		}
		return { kind: "quoted-char", quote, nextIndex: index + 1 };
	}
	if (ch === "\\") {
		if (source[index + 1] === "\n" || (source[index + 1] === "\r" && source[index + 2] === "\n")) {
			return { kind: "line-continuation", quote: null, nextIndex: index + (source[index + 1] === "\r" ? 3 : 2) };
		}
		if (index + 1 < source.length) {
			return { kind: "unquoted-escape", quote: null, nextIndex: index + 2, escapedChar: source[index + 1] };
		}
		return { kind: "unquoted-escape", quote: null, nextIndex: index + 1, escapedChar: null };
	}
	if (ch === "$" && source[index + 1] === "'") {
		return { kind: "enter-quote", quote: "$'", nextIndex: index + 2 };
	}
	if (ch === "'" || ch === '"') {
		return { kind: "enter-quote", quote: ch, nextIndex: index + 1 };
	}
	return { kind: "unquoted-char", quote: null, nextIndex: index + 1 };
}

function isShellCommentStart(text, index) {
	if (text[index] !== "#") return false;
	if (index === 0) return true;
	return /[\s;&|()\n\r]/.test(text[index - 1]);
}

function parseHeredocStart(text, index) {
	if (text[index] !== "<" || text[index + 1] !== "<" || text[index + 2] === "<" || (index > 0 && text[index - 1] === "<")) return null;
	let cursor = index + 2;
	let stripTabs = false;
	if (text[cursor] === "-") {
		stripTabs = true;
		cursor += 1;
	}
	while (cursor < text.length) {
		if (text[cursor] === " " || text[cursor] === "\t") {
			cursor += 1;
			continue;
		}
		if (text[cursor] === "\\" && (text[cursor + 1] === "\n" || (text[cursor + 1] === "\r" && text[cursor + 2] === "\n"))) {
			cursor += text[cursor + 1] === "\r" ? 3 : 2;
			continue;
		}
		break;
	}
	let delim = "";
	let quoted = false;
	let sawQuote = false;
	while (cursor < text.length) {
		const ch = text[cursor];
		if (/[\s;&|<>()]/.test(ch)) break;
		if (ch === "\\" && (text[cursor + 1] === "\n" || (text[cursor + 1] === "\r" && text[cursor + 2] === "\n"))) {
			cursor += text[cursor + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (ch === "$" && text[cursor + 1] === "'") {
			quoted = true;
			sawQuote = true;
			cursor += 2;
			while (cursor < text.length && text[cursor] !== "'") {
				if (text[cursor] === "\\") {
					const decoded = decodeAnsiCEscape(text, cursor);
					delim += decoded.char;
					cursor += decoded.advance;
					continue;
				}
				delim += text[cursor];
				cursor += 1;
			}
			if (text[cursor] === "'") cursor += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quoted = true;
			sawQuote = true;
			const q = ch;
			cursor += 1;
			while (cursor < text.length && text[cursor] !== q) {
				if (q === '"' && text[cursor] === "\\" && (text[cursor + 1] === "\n" || (text[cursor + 1] === "\r" && text[cursor + 2] === "\n"))) {
					cursor += text[cursor + 1] === "\r" ? 3 : 2;
					continue;
				}
				if (q === '"' && text[cursor] === "\\" && cursor + 1 < text.length) {
					delim += text[cursor + 1];
					cursor += 2;
					continue;
				}
				delim += text[cursor];
				cursor += 1;
			}
			if (text[cursor] === q) cursor += 1;
			continue;
		}
		if (ch === "\\" && cursor + 1 < text.length) {
			quoted = true;
			sawQuote = true;
			delim += text[cursor + 1];
			cursor += 2;
			continue;
		}
		delim += ch;
		cursor += 1;
	}
	if (!delim && !sawQuote) return null;
	return { delim, stripTabs, quoted, end: cursor };
}

function consumeHeredocBodies(text, afterNewlineIndex, pendingHeredocs, onUnquotedBody, onAnyBody) {
	let cursor = afterNewlineIndex;
	while (pendingHeredocs.length > 0 && cursor < text.length) {
		const hd = pendingHeredocs.shift();
		const bodyLines = [];
		while (cursor < text.length) {
			const nl = text.indexOf("\n", cursor);
			const lineEnd = nl < 0 ? text.length : nl;
			let line = text.slice(cursor, lineEnd);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			cursor = nl < 0 ? text.length : nl + 1;
			const normalized = hd.stripTabs ? line.replace(/^\t+/, "") : line;
			if (normalized === hd.delim) break;
			bodyLines.push(normalized);
		}
		const body = bodyLines.join("\n");
		if (typeof onAnyBody === "function") {
			onAnyBody(body);
		}
		if (!hd.quoted && typeof onUnquotedBody === "function") {
			onUnquotedBody(body);
		}
	}
	return cursor;
}

function scanCommandSubstEnd(text, openParenIndex, initialArith = false) {
	let depth = 1;
	let j = openParenIndex + 1;
	let iq = null;
	let iAnsi = false;
	const pendingHeredocs = [];
	const caseStack = [];
	const parenStack = initialArith ? ["arith"] : [];
	let cmdPos = true;
	const CMD_POS_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
	while (j < text.length && depth > 0) {
		const c = text[j];
		if (iq) {
			if ((iq === '"' || iAnsi) && c === "\\" && j + 1 < text.length) {
				j += 2;
				continue;
			}
			if (iq === '"' && c === "$" && text[j + 1] === "(") {
				const end = scanCommandSubstEnd(text, j + 1, text[j + 2] === "(");
				if (end < 0) return -1;
				j = end + 1;
				continue;
			}
			if (iq === '"' && c === "`") {
				j += 1;
				while (j < text.length && text[j] !== "`") {
					if (text[j] === "\\" && j + 1 < text.length) j += 2;
					else j += 1;
				}
				if (j >= text.length) return -1;
				j += 1;
				continue;
			}
			if (c === iq) {
				iq = null;
				iAnsi = false;
			}
			j += 1;
			continue;
		}
		if (c === "\\" && (text[j + 1] === "\n" || (text[j + 1] === "\r" && text[j + 2] === "\n"))) {
			j += text[j + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (c === "\\" && j + 1 < text.length) {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			j += 2;
			continue;
		}
		if (isShellCommentStart(text, j)) {
			const nl = text.indexOf("\n", j);
			if (nl < 0) return -1;
			j = nl;
			continue;
		}
		if (!parenStack.includes("arith") && c === "<" && text[j + 1] === "<" && text[j + 2] !== "<" && text[j - 1] !== "<") {
			const hd = parseHeredocStart(text, j);
			if (hd) {
				pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs, quoted: hd.quoted });
				j = hd.end;
				continue;
			}
		}
		if (c === "\n") {
			j += 1;
			if (pendingHeredocs.length > 0) {
				j = consumeHeredocBodies(text, j, pendingHeredocs);
			}
			cmdPos = true;
			continue;
		}
		if (c === "$" && text[j + 1] === "'") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			iq = "'";
			iAnsi = true;
			j += 2;
			continue;
		}
		if (c === "'" || c === '"') {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			iq = c;
			iAnsi = false;
			j += 1;
			continue;
		}
		if (c === "`") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			j += 1;
			while (j < text.length && text[j] !== "`") {
				if (text[j] === "\\" && j + 1 < text.length) j += 2;
				else j += 1;
			}
			if (j >= text.length) return -1;
			j += 1;
			continue;
		}
		if (c === "$" && text[j + 1] === "(") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			const end = scanCommandSubstEnd(text, j + 1, text[j + 2] === "(");
			if (end < 0) return -1;
			j = end + 1;
			continue;
		}
		if (c === " " || c === "\t" || c === "\r") {
			j += 1;
			continue;
		}
		const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
		if (top && top.depth === depth && top.phase === "body" && c === ";" && (text[j + 1] === ";" || text[j + 1] === "&")) {
			j += text[j + 1] === ";" && text[j + 2] === "&" ? 3 : 2;
			top.phase = "pattern";
			top.patternParen = 0;
			top.patternStarted = false;
			cmdPos = true;
			continue;
		}
		if (c === ";" || c === "&" || c === "|") {
			if (top && top.depth === depth && top.phase === "pattern" && c === "|") {
				top.patternStarted = true;
				j += 1;
				continue;
			}
			cmdPos = true;
			j += 1;
			continue;
		}
		if (c === "(") {
			if (top && top.depth === depth && top.phase === "pattern") {
				if (top.patternStarted) top.patternParen += 1;
				else top.patternStarted = true;
				j += 1;
				continue;
			}
			if (text[j + 1] === "(" && !initialArith) {
				parenStack.push("arith");
				depth += 2;
				cmdPos = true;
				j += 2;
				continue;
			}
			parenStack.push("paren");
			depth += 1;
			cmdPos = true;
			j += 1;
			continue;
		}
		if (c === ")") {
			if (top && top.depth === depth && top.phase === "pattern") {
				if (top.patternParen > 0) {
					top.patternParen -= 1;
				} else {
					top.phase = "body";
					cmdPos = true;
				}
				j += 1;
				continue;
			}
			const pTop = parenStack.length ? parenStack[parenStack.length - 1] : null;
			if (pTop === "arith" && depth > 1) {
				parenStack.pop();
				if (text[j + 1] === ")") {
					depth -= 2;
					if (depth <= 0) return j + 1;
					cmdPos = false;
					j += 2;
					continue;
				}
				depth -= 1;
				if (depth <= 0) return j;
				cmdPos = false;
				j += 1;
				continue;
			}
			if (pTop === "paren") parenStack.pop();
			depth -= 1;
			if (depth === 0) return j;
			cmdPos = false;
			j += 1;
			continue;
		}
		if (/[A-Za-z_!{]/.test(c)) {
			let k = j + 1;
			while (k < text.length && !/[\s;&|<>()'"`\\]/.test(text[k])) k += 1;
			const word = text.slice(j, k);
			if (top && top.depth === depth) {
				if (top.phase === "head") {
					if (word === "in") {
						top.phase = "pattern";
						top.patternParen = 0;
						top.patternStarted = false;
					}
					j = k;
					continue;
				}
				if (top.phase === "pattern") {
					if (word === "esac" && !top.patternStarted) {
						caseStack.pop();
						cmdPos = true;
					} else {
						top.patternStarted = true;
					}
					j = k;
					continue;
				}
				if (top.phase === "body" && word === "esac" && cmdPos) {
					caseStack.pop();
					cmdPos = true;
					j = k;
					continue;
				}
			}
			if (word === "case" && cmdPos) {
				caseStack.push({ phase: "head", depth, patternParen: 0, patternStarted: false });
				cmdPos = false;
			} else if (CMD_POS_WORDS.has(word) && cmdPos) {
				cmdPos = true;
			} else {
				cmdPos = false;
			}
			j = k;
			continue;
		}
		if (top && top.depth === depth && top.phase === "pattern") {
			top.patternStarted = true;
		}
		cmdPos = false;
		j += 1;
	}
	return -1;
}

function extractUnquotedHeredocSubstitutions(body) {
	const text = String(body || "");
	const subs = [];
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "\\" && i + 1 < text.length) {
			i += 1;
			continue;
		}
		if (ch === "$" && text[i + 1] === "(" && text[i + 2] !== "(") {
			const end = scanCommandSubstEnd(text, i + 1);
			const inner = (end >= 0 ? text.slice(i + 2, end) : text.slice(i + 2)).trim();
			if (inner) subs.push(inner);
			i = end >= 0 ? end : text.length;
			continue;
		}
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			while (j < text.length && text[j] !== "`") {
				if (text[j] === "\\" && j + 1 < text.length && /[$`\\]/.test(text[j + 1])) {
					inner += text[j + 1];
					j += 2;
					continue;
				}
				inner += text[j];
				j += 1;
			}
			if (inner.trim()) subs.push(inner.trim());
			i = j;
		}
	}
	return subs;
}

/** Remove quoted data before checking shell control grammar. A search pattern
 * such as `handleRequest\\(` is an argument, not shell grouping syntax. */
function shellTextOutsideQuotes(command) {
	const text = String(command || "");
	let quote = null;
	let result = "";
	const pendingHeredocs = [];
	const parenStack = [];
	for (let i = 0; i < text.length; ) {
		if (!quote && isShellCommentStart(text, i)) {
			const nl = text.indexOf("\n", i);
			i = nl < 0 ? text.length : nl;
			continue;
		}
		if (quote !== "'" && text[i] === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
			parenStack.push("arith");
			result += quote ? "   " : "$((";
			i += 3;
			continue;
		}
		if (!quote && text[i] === "(" && text[i + 1] === "(") {
			parenStack.push("arith");
			result += "((";
			i += 2;
			continue;
		}
		if (!quote && text[i] === "(" && parenStack.length > 0) {
			parenStack.push("paren");
			result += "(";
			i += 1;
			continue;
		}
		if (!quote && text[i] === ")" && parenStack.length > 0) {
			const top = parenStack.pop();
			if (top === "arith" && text[i + 1] === ")") {
				result += "))";
				i += 2;
				continue;
			}
			result += ")";
			i += 1;
			continue;
		}
		if (!quote && !parenStack.includes("arith") && text[i] === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
			const hd = parseHeredocStart(text, i);
			if (hd) {
				pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs });
				result += text.slice(i, hd.end);
				i = hd.end;
				continue;
			}
		}
		const step = stepShellQuoteState(text, i, quote);
		quote = step.quote;
		if (step.kind === "line-continuation") {
			i = step.nextIndex;
			continue;
		}
		if (step.kind === "unquoted-char" && text[i] === "\n" && pendingHeredocs.length > 0) {
			result += "\n";
			i = consumeHeredocBodies(text, step.nextIndex, pendingHeredocs);
			continue;
		}
		if (step.kind === "unquoted-char") {
			result += text[i];
		} else if (step.kind === "unquoted-escape") {
			result += text.slice(i, step.nextIndex);
		} else {
			result += " ".repeat(step.nextIndex - i);
		}
		i = step.nextIndex;
	}
	return result;
}

/**
 * Resolve symlinks through the nearest existing ancestor, keeping any
 * not-yet-created tail as written.
 */
function physicalPath(target) {
	let ancestor = target;
	while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
	try { return path.join(fs.realpathSync(ancestor), path.relative(ancestor, target)); } catch { return target; }
}

/**
 * Refuse routine shell commands that write governance, host-policy, or shared
 * entrypoint files. Progress records remain ordinary work records; contract,
 * registry, context, and harness paths remain authority-bearing.
 */
function governanceWriteCommand(command, cwd, projectRoot) {
	if (readOnlyShell(command, cwd)) return false;
	// Keep the legacy all-argument scan alongside destination extraction. Some
	// mutating commands take a governed source or option path that is not their
	// final destination (for example cp --target-directory and multi-target sed).
	const targets = [
		...commandMutationTargets(command, cwd),
		...legacyGovernanceScanTargets(command),
	];
	for (const target of new Set(targets)) {
		if (!target) continue;
		const rawTarget = String(target).replace(/^(?:"|')|(?:"|')$/g, "");
		if (rawTarget.startsWith("~") || rawTarget.includes("$")) return true;
		let resolved;
		try { resolved = path.resolve(cwd, target); } catch { continue; }
		// A mutating command may cross into a sibling project or the parent
		// workspace. The routine allowance covers local work only, so any
		// destination outside the resolved project is contract-required.
		if (!sessionContract.inside(projectRoot, resolved)) return true;
		// An in-project symlink can still point outside the project, so the
		// destination is judged again where it physically lands.
		if (!sessionContract.inside(physicalPath(projectRoot), physicalPath(resolved))) return true;
		const state = stateTarget(resolved, cwd);
		if (state?.kind === "progress") continue;
		if (state || governedTarget(resolved, projectRoot)) return true;
		if (ENTRY_POINTS.has(path.basename(resolved)) && path.dirname(resolved) === projectRoot) return true;
	}
	return false;
}

const SCRIPT_INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "tsx", "ts-node", "ts-node-esm", "python", "python3", "py", "pypy", "pypy3", "perl", "ruby", "php", "pwsh", "powershell"]);
const VERSIONED_PYTHON_RE = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?$/i;
const VERSIONED_INTERP_RE = /^(?:py(?:thon|py)?|php|ruby|perl|node)(?:\d+(?:\.\d+)*)?$/i;
function isScriptInterpreter(head) {
	return SCRIPT_INTERPRETERS.has(head) || VERSIONED_INTERP_RE.test(head);
}
const AWK_HEADS = new Set(["awk", "gawk", "mawk", "nawk"]);
const MUTATING_HEADS = new Set(["cp", "copy", "mv", "move", "install", "ln", "sed", "touch", "mkdir", "rmdir", "rm", "truncate", "tee", "tar", "chmod", "chown", "chgrp", "setfacl", "patch", "script"]);
const GNU_TARGET_DIR_HEADS = new Set(["cp", "copy", "mv", "move", "install", "ln"]);

function parsePerlInPlace(tokens) {
	if (!Array.isArray(tokens) || tokens.length < 2) return { inPlace: false, targets: [] };
	const head = commandHead(tokens[0]);
	if (!/^(?:perl|ruby)(?:\d+(?:\.\d+)*)?$/i.test(head)) return { inPlace: false, targets: [] };
	let inPlace = false;
	let hasScriptFlag = false;
	let afterDoubleDash = false;
	const positionals = [];
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "");
		if (!afterDoubleDash) {
			if (tok === "--") { afterDoubleDash = true; continue; }
			if (tok.startsWith("--")) {
				if (["--encoding", "--external-encoding", "--internal-encoding"].includes(tok) && i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("-") && tok.length > 1) {
				for (let k = 1; k < tok.length; k += 1) {
					const ch = tok[k];
					if (ch === "e" || ch === "E") {
						hasScriptFlag = true;
						if (k === tok.length - 1 && i + 1 < tokens.length) i += 1;
						break;
					}
					if ("IMmFCxrK".includes(ch)) {
						if (k === tok.length - 1 && i + 1 < tokens.length) i += 1;
						break;
					}
					if (ch === "i") {
						inPlace = true;
						break;
					}
				}
				continue;
			}
		}
		if (tok) positionals.push(tok);
	}
	return { inPlace, targets: inPlace ? (hasScriptFlag ? positionals : positionals.slice(1)) : [] };
}

function parseAwkInPlace(tokens) {
	if (!Array.isArray(tokens) || tokens.length < 2) return { inPlace: false, targets: [] };
	const head = commandHead(tokens[0]);
	if (!AWK_HEADS.has(head)) return { inPlace: false, targets: [] };
	let inPlace = false;
	let hasFileFlag = false;
	let afterDoubleDash = false;
	const positionals = [];
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "");
		if (!afterDoubleDash) {
			if (tok === "--") { afterDoubleDash = true; continue; }
			if (tok === "-f" || tok === "--file" || tok === "-E" || tok === "--exec" || tok === "-e" || tok === "--source") {
				hasFileFlag = true;
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("--file=") || tok.startsWith("--exec=") || tok.startsWith("--source=") || /^-f.+/.test(tok) || /^-E.+/.test(tok) || /^-e.+/.test(tok)) {
				hasFileFlag = true;
				continue;
			}
			if (tok === "-i" || tok === "--include") {
				const val = i + 1 < tokens.length ? String(tokens[++i] || "") : "";
				if (/^inplace(?:$|\.)/i.test(val)) inPlace = true;
				continue;
			}
			if (tok.startsWith("--include=")) {
				if (/^inplace(?:$|\.)/i.test(tok.slice("--include=".length))) inPlace = true;
				continue;
			}
			if (/^-i.+/.test(tok)) {
				if (/^inplace(?:$|\.)/i.test(tok.slice(2))) inPlace = true;
				continue;
			}
			if (tok === "-l" || tok === "--load") {
				inPlace = true;
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("--load=") || /^-l.+/.test(tok)) {
				inPlace = true;
				continue;
			}
			if (tok === "-F" || tok === "-v" || tok === "--field-separator" || tok === "--assign") {
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("-")) continue;
		}
		if (tok) positionals.push(tok);
	}
	return { inPlace, targets: inPlace ? (hasFileFlag ? positionals : positionals.slice(1)) : [] };
}

function parseTarArgs(tokens) {
	const dirs = [];
	const files = [];
	const positionals = [];
	let isCreate = false;
	let isExtract = false;
	let isList = false;
	let afterDoubleDash = false;
	for (let i = 0; i < tokens.length; i += 1) {
		const token = String(tokens[i] || "").replace(/^(?:"|')|(?:"|')$/g, "");
		if (!afterDoubleDash) {
			if (token === "--") { afterDoubleDash = true; continue; }
			if (token === "-C" || token === "--directory" || /^-[A-Za-z]*C$/.test(token)) {
				if (/^-[A-Za-z]*x/.test(token)) isExtract = true;
				if (/^-[A-Za-z]*[cru]/.test(token)) isCreate = true;
				if (/^-[A-Za-z]*t/.test(token)) isList = true;
				if (i + 1 < tokens.length) {
					const next = String(tokens[++i] || "").replace(/^(?:"|')|(?:"|')$/g, "");
					if (next) dirs.push(next);
				}
				continue;
			}
			if (token.startsWith("--directory=")) {
				const dir = token.slice("--directory=".length).replace(/^(?:"|')|(?:"|')$/g, "");
				if (dir) dirs.push(dir);
				continue;
			}
			const bundledDir = token.match(/^-([A-BD-Za-eg-z]*)C(.+)$/);
			if (bundledDir) {
				const flags = bundledDir[1];
				if (flags.includes("x")) isExtract = true;
				if (/[cru]/.test(flags)) isCreate = true;
				if (flags.includes("t")) isList = true;
				const dir = bundledDir[2].replace(/^(?:"|')|(?:"|')$/g, "");
				if (dir) dirs.push(dir);
				continue;
			}
			if (token === "-f" || token === "--file" || /^-[A-Za-z]*f$/.test(token)) {
				if (/^-[A-Za-z]*x/.test(token)) isExtract = true;
				if (/^-[A-Za-z]*[cru]/.test(token)) isCreate = true;
				if (/^-[A-Za-z]*t/.test(token)) isList = true;
				if (i + 1 < tokens.length) {
					const next = String(tokens[++i] || "").replace(/^(?:"|')|(?:"|')$/g, "");
					if (next) files.push(next);
				}
				continue;
			}
			if (token.startsWith("--file=")) {
				const file = token.slice("--file=".length).replace(/^(?:"|')|(?:"|')$/g, "");
				if (file) files.push(file);
				continue;
			}
			const bundledFile = token.match(/^-([A-BD-Za-eg-z]*)f(.+)$/);
			if (bundledFile) {
				const flags = bundledFile[1];
				if (flags.includes("x")) isExtract = true;
				if (/[cru]/.test(flags)) isCreate = true;
				if (flags.includes("t")) isList = true;
				const file = bundledFile[2].replace(/^(?:"|')|(?:"|')$/g, "");
				if (file) files.push(file);
				continue;
			}
			if (token === "--extract" || token === "--get") { isExtract = true; continue; }
			if (token === "--create" || token === "--append" || token === "--update") { isCreate = true; continue; }
			if (token === "--list") { isList = true; continue; }
			if (token.startsWith("-") && !token.startsWith("--")) {
				if (token.includes("x")) isExtract = true;
				if (/[cru]/.test(token)) isCreate = true;
				if (token.includes("t")) isList = true;
				continue;
			}
			if (token.startsWith("--")) continue;
			if (i === 0 && /^[A-Za-z]+$/.test(token)) {
				if (token.includes("x")) isExtract = true;
				if (/[cru]/.test(token)) isCreate = true;
				if (token.includes("t")) isList = true;
				if (token.endsWith("f") && i + 1 < tokens.length) {
					const next = String(tokens[++i] || "").replace(/^(?:"|')|(?:"|')$/g, "");
					if (next) files.push(next);
				}
				continue;
			}
		}
		if (token) positionals.push(token);
	}
	return { dirs, files, positionals, isCreate, isExtract, isList };
}

const CURL_SHORT_VALUE_FLAGS = new Set(["H", "X", "d", "u", "A", "e", "b", "c", "F", "T", "w", "m", "K", "E", "x", "U", "r", "t", "z", "D", "C", "Q", "Y", "y", "P"]);
const WGET_SHORT_VALUE_FLAGS = new Set(["i", "B", "t", "w", "Q", "T", "U", "e", "l", "A", "R", "D", "I", "X"]);

function parseDownloadOutputTargets(head, args) {
	if (head !== "curl" && head !== "wget") return [];
	if (!Array.isArray(args) || args.length === 0) return [];
	const stripQuotes = (v) => String(v || "").replace(/^(?:"|')|(?:"|')$/g, "");
	const targets = [];
	const positionals = [];
	let outputDir = null;
	let remoteName = false;
	let hasOutputDoc = false;
	let isSpider = false;
	let afterDoubleDash = false;
	const pushTarget = (raw) => {
		const val = stripQuotes(raw);
		if (!val || val === "-" || nonFileSink(val)) return;
		targets.push(val);
	};

	for (let i = 0; i < args.length; i += 1) {
		const token = stripQuotes(args[i]);
		if (!token) continue;
		if (!afterDoubleDash) {
			if (token === "--") { afterDoubleDash = true; continue; }
			if (head === "curl") {
				if (token === "--output") {
					if (i + 1 < args.length) pushTarget(args[++i]);
					continue;
				}
				if (token.startsWith("--output=")) {
					pushTarget(token.slice("--output=".length));
					continue;
				}
				if (token === "--output-dir") {
					if (i + 1 < args.length) {
						const dir = stripQuotes(args[++i]);
						if (dir) { outputDir = dir; pushTarget(dir); }
					}
					continue;
				}
				if (token.startsWith("--output-dir=")) {
					const dir = stripQuotes(token.slice("--output-dir=".length));
					if (dir) { outputDir = dir; pushTarget(dir); }
					continue;
				}
				if (token === "--remote-name" || token === "--remote-name-all") {
					remoteName = true;
					continue;
				}
				if (token === "--url") {
					if (i + 1 < args.length) {
						const u = stripQuotes(args[++i]);
						if (u) positionals.push(u);
					}
					continue;
				}
				if (token.startsWith("--url=")) {
					const u = stripQuotes(token.slice("--url=".length));
					if (u) positionals.push(u);
					continue;
				}
				if (token.startsWith("--")) continue;
				if (token.startsWith("-") && token.length > 1) {
					const flags = token.slice(1);
					for (let k = 0; k < flags.length; k += 1) {
						const ch = flags[k];
						if (ch === "o") {
							if (k + 1 < flags.length) pushTarget(flags.slice(k + 1));
							else if (i + 1 < args.length) pushTarget(args[++i]);
							break;
						}
						if (ch === "O") {
							remoteName = true;
							continue;
						}
						if (CURL_SHORT_VALUE_FLAGS.has(ch)) {
							if (k + 1 >= flags.length && i + 1 < args.length) i += 1;
							break;
						}
					}
					continue;
				}
			} else if (head === "wget") {
				if (token === "--output-document") {
					hasOutputDoc = true;
					if (i + 1 < args.length) pushTarget(args[++i]);
					continue;
				}
				if (token.startsWith("--output-document=")) {
					hasOutputDoc = true;
					pushTarget(token.slice("--output-document=".length));
					continue;
				}
				if (token === "--spider") {
					isSpider = true;
					continue;
				}
				if (token === "--directory-prefix") {
					if (i + 1 < args.length) {
						const dir = stripQuotes(args[++i]);
						if (dir) { outputDir = dir; pushTarget(dir); }
					}
					continue;
				}
				if (token.startsWith("--directory-prefix=")) {
					const dir = stripQuotes(token.slice("--directory-prefix=".length));
					if (dir) { outputDir = dir; pushTarget(dir); }
					continue;
				}
				if (token.startsWith("--")) continue;
				if (token.startsWith("-") && token.length > 1) {
					const flags = token.slice(1);
					for (let k = 0; k < flags.length; k += 1) {
						const ch = flags[k];
						if (ch === "O" || ch === "o" || ch === "a") {
							if (ch === "O") hasOutputDoc = true;
							if (k + 1 < flags.length) pushTarget(flags.slice(k + 1));
							else if (i + 1 < args.length) pushTarget(args[++i]);
							break;
						}
						if (ch === "P") {
							const dir = k + 1 < flags.length ? stripQuotes(flags.slice(k + 1)) : (i + 1 < args.length ? stripQuotes(args[++i]) : "");
							if (dir) { outputDir = dir; pushTarget(dir); }
							break;
						}
						if (WGET_SHORT_VALUE_FLAGS.has(ch)) {
							if (k + 1 >= flags.length && i + 1 < args.length) i += 1;
							break;
						}
					}
					continue;
				}
			}
		}
		positionals.push(token);
	}

	if (head === "curl" && remoteName) {
		if (positionals.length === 0) {
			pushTarget(outputDir || ".");
		} else {
			for (const url of positionals) {
				const cleanUrl = url.split(/[?#]/)[0].replace(/\/+$/, "");
				const base = path.posix.basename(cleanUrl) || ".";
				pushTarget(outputDir ? path.join(outputDir, base) : base);
			}
		}
	}
	if (head === "wget" && !hasOutputDoc && !isSpider) {
		for (const url of positionals) {
			const noQuery = url.split(/[?#]/)[0];
			const urlPath = noQuery.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
			const base = (!urlPath || urlPath.endsWith("/"))
				? "index.html"
				: (path.posix.basename(urlPath) || "index.html");
			pushTarget(outputDir ? path.join(outputDir, base) : base);
		}
	}
	return targets;
}

const INLINE_SCRIPT_MUTATION_RE = /(?:(?<!\bFile)(?:\.|::)open\s*\(|(?:\(\s*)+\bopen\s*(?:\)\s*)+\()|=\s*(?:\(\s*)*open\b|\bopen\.__call__\b|\b(?:io\.)?FileIO\b|\b_io\b|\bfileinput\.(?:input|FileInput)\s*\([\s\S]*?\binplace\s*=\s*(?:True|1)\b|\bopen\s+(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*(?:['"][>+]|[\$@%\w]+)|\bsysopen\b|\bBun\.write\b|\bBun\.file\s*\([\s\S]*\.\s*(?:writer|delete|unlink)\b|\bPathname\b|\breadpipe\b|\bDeno\.(?:write|remove|mkdir|rename|copyFile|chmod|chown|truncate|symlink|link|open|create|Command)\b|\b(?:copy|fopen|link|move_uploaded_file)\s*\(|\bSplFileObject\b|\bSplFileInfo\b|->\s*openFile\s*\(|\b(?:writeFile|writeFileSync|writeTextFile|writeTextFileSync|appendFile|appendFileSync|createWriteStream|writeSync|write_text|write_bytes|writelines|symlink_to|hardlink_to|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|mkdir|mkdirSync|rename|renameSync|copyFile|copyFileSync|cpSync|chmod|chmodSync|chown|chownSync|truncate|truncateSync|symlink|symlinkSync|linkSync|file_put_contents|fwrite|fputs|touch|rmtree|makedirs|set-content|add-content|clear-content|out-file|tee-object|new-item|remove-item|move-item|copy-item|rename-item|invoke-expression|invoke-command|invoke-webrequest|invoke-restmethod|start-process)\b|\[[^\]\s]+\]::|\b(?:os\.(?:system|popen|remove|unlink|rename|replace|chmod|chown|mkdir|makedirs|rmdir|link|symlink|truncate)|shutil\.|pathlib\.|subprocess\.|child_process|execSync|spawnSync|execFile|shell_exec|passthru|proc_open|popen\s*\(|pcntl_exec\s*\(|system\s*\(|exec\s*\(|__import__|importlib|runpy)\b|\bfrom\s+subprocess\s+import\b|\b__dict__\s*\[|\bfrom\s+(?:builtins|io|_io|codecs|os|shutil|pathlib|subprocess)\s+import\s+[^\n;#]*\bas\b|\bfrom\s+os\s+import\s+[^\n;#]*\b(?:open|replace|remove|unlink|rename|mkdir|makedirs|chmod|chown|rmdir|link|symlink|truncate|system|popen)\b|\bfrom\s+shutil\s+import\s+[^\n;#]*\b(?:copy|copy2|copyfile|copytree|move|rmtree)\b|\bimport\s+(?:os|shutil|pathlib|subprocess|ctypes)\s+as\b|\bprocess\.(?:getBuiltinModule|binding)\b|=\s*(?:\(\s*)*require\b(?!\s*\()|\brequire\s*\(\s*(?:[^'"`\s)]|['"`][^'"`]*['"`]\s*(?!\)))|(?:\brequire\s*\(\s*['"`](?:node:)?fs(?:\/promises)?['"`]\s*\)|\bfrom\s+['"`](?:node:)?fs(?:\/promises)?['"`])[\s\S]*(?:\[|\bpromises\b)|\bimport\s*\(\s*(?:['"`](?:node:)?(?:fs(?:\/promises)?|child_process)['"`]|[^'"`\s)]|['"`][^'"`]*['"`]\s*(?!\)))|\bReflect\.(?:get|apply|construct)\s*\(|\bvars\s*\(\s*__builtins__\s*\)|\b__builtins__\s*\[|\bgetattr\s*\(|\bglobals\s*\(\s*\)\s*\[|(?:^|[\s'"`=:/\\])\.(?:agents|claude|codex|pi)(?:[\/\\'"`\s]|$)/i;
const BARE_OPEN_CALL_RE = /(?<![.\w:])open\s*\(/i;

function extractPythonFStringExprs(code, depth = 0) {
	if (depth > 8) return [];
	const src = String(code || "");
	const found = [];
	const matchFPrefix = (idx) => {
		if (idx > 0 && /[A-Za-z0-9_]/.test(src[idx - 1])) return -1;
		const ch = src[idx];
		if ((ch === "f" || ch === "F") && (src[idx + 1] === "'" || src[idx + 1] === '"')) return idx + 1;
		if (
			((ch === "f" || ch === "F") && (src[idx + 1] === "r" || src[idx + 1] === "R"))
			|| ((ch === "r" || ch === "R") && (src[idx + 1] === "f" || src[idx + 1] === "F"))
		) {
			if (src[idx + 2] === "'" || src[idx + 2] === '"') return idx + 2;
		}
		return -1;
	};
	const scanBraceExpr = (openBraceIdx, nestDepth) => {
		if (nestDepth > 12) return src.length - 1;
		const exprStart = openBraceIdx + 1;
		let bDepth = 1;
		let parenDepth = 0;
		let bracketDepth = 0;
		let inFormatSpec = false;
		let exprEnd = -1;
		let k = exprStart;
		let innerQ = "";
		for (; k < src.length && bDepth > 0; k++) {
			const kc = src[k];
			if (inFormatSpec) {
				if (kc === "{") {
					if (src[k + 1] === "{") { k++; continue; }
					k = scanBraceExpr(k, nestDepth + 1);
					continue;
				}
				if (kc === "}") {
					bDepth--;
					continue;
				}
				continue;
			}
			if (innerQ) {
				if (innerQ.length === 3) {
					if (kc === "\\" && k + 1 < src.length) { k++; continue; }
					if (src.slice(k, k + 3) === innerQ) { k += 2; innerQ = ""; }
					continue;
				}
				if (kc === "\\" && k + 1 < src.length) { k++; continue; }
				if (kc === innerQ) innerQ = "";
				continue;
			}
			if (kc === "#") {
				while (k + 1 < src.length && src[k + 1] !== "\n" && src[k + 1] !== "\r") k++;
				continue;
			}
			const nestedQPos = matchFPrefix(k);
			if (nestedQPos >= 0) {
				k = scanFString(nestedQPos, nestDepth + 1);
				continue;
			}
			if ((kc === "'" || kc === '"') && src.slice(k, k + 3) === kc.repeat(3)) {
				innerQ = kc.repeat(3);
				k += 2;
				continue;
			}
			if (kc === "'" || kc === '"') { innerQ = kc; continue; }
			if (kc === "(") { parenDepth++; continue; }
			if (kc === ")") { if (parenDepth > 0) parenDepth--; continue; }
			if (kc === "[") { bracketDepth++; continue; }
			if (kc === "]") { if (bracketDepth > 0) bracketDepth--; continue; }
			if (kc === ":" && bDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
				exprEnd = k;
				inFormatSpec = true;
				continue;
			}
			if (kc === "{") bDepth++;
			else if (kc === "}") bDepth--;
		}
		if (exprEnd < 0) exprEnd = bDepth === 0 ? k - 1 : k;
		const expr = src.slice(exprStart, exprEnd);
		if (expr) found.push(expr);
		return k - 1;
	};
	const scanFString = (startQuoteIdx, nestDepth = 0) => {
		if (nestDepth > 12) return src.length - 1;
		const q = src[startQuoteIdx];
		const isTriple = src.slice(startQuoteIdx, startQuoteIdx + 3) === q.repeat(3);
		const delim = isTriple ? q.repeat(3) : q;
		let j = startQuoteIdx + delim.length;
		for (; j < src.length; j++) {
			const c = src[j];
			if (c === "\\" && j + 1 < src.length && (src[j + 1] === "\\" || src[j + 1] === "'" || src[j + 1] === '"')) { j++; continue; }
			if (isTriple ? src.slice(j, j + 3) === delim : c === delim) {
				return isTriple ? j + 2 : j;
			}
			if (c === "{") {
				if (src[j + 1] === "{") { j++; continue; }
				j = scanBraceExpr(j, nestDepth + 1);
				continue;
			}
			if (c === "}" && src[j + 1] === "}") { j++; continue; }
		}
		return src.length - 1;
	};
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		const qPos = matchFPrefix(i);
		if (qPos >= 0) {
			i = scanFString(qPos, 0);
			continue;
		}
		if ((ch === "'" || ch === '"') && src.slice(i, i + 3) === ch.repeat(3)) {
			const delim = ch.repeat(3);
			i += 3;
			for (; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src.slice(i, i + 3) === delim) { i += 2; break; }
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === q) break;
			}
			continue;
		}
	}
	return found;
}

function hasPythonOpenWrite(code, depth = 0) {
	if (depth > 5) return false;
	const src = String(code || "");
	for (const expr of extractPythonFStringExprs(src, depth)) {
		if (hasPythonOpenWrite(expr, depth + 1)) return true;
	}
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if ((ch === "'" || ch === '"') && src.slice(i, i + 3) === ch.repeat(3)) {
			const delim = ch.repeat(3);
			i += 3;
			for (; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src.slice(i, i + 3) === delim) { i += 2; break; }
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === q) break;
			}
			continue;
		}
		if (ch === "o" && src.slice(i, i + 4) === "open"
			&& (i === 0 || !/[.\w:]/.test(src[i - 1]))
			&& (i + 4 >= src.length || !/\w/.test(src[i + 4]))) {
			let pos = i + 4;
			while (pos < src.length && /\s/.test(src[pos])) pos++;
			if (src[pos] !== "(") continue;
			let depth = 1;
			let endP = pos + 1;
			let qc = "";
			for (; endP < src.length && depth > 0; endP++) {
				const c = src[endP];
				if (qc) {
					if (qc.length === 3) {
						if (c === "\\" && endP + 1 < src.length) { endP++; continue; }
						if (src.slice(endP, endP + 3) === qc) { endP += 2; qc = ""; }
						continue;
					}
					if (c === "\\" && endP + 1 < src.length) { endP++; continue; }
					if (c === qc) qc = "";
					continue;
				}
				if (c === "#") {
					while (endP + 1 < src.length && src[endP + 1] !== "\n" && src[endP + 1] !== "\r") endP++;
					continue;
				}
				if ((c === "'" || c === '"') && src.slice(endP, endP + 3) === c.repeat(3)) {
					qc = c.repeat(3);
					endP += 2;
					continue;
				}
				if (c === "'" || c === '"') { qc = c; continue; }
				if (c === "(") depth++;
				else if (c === ")") depth--;
			}
			if (depth !== 0) return true;
			const argText = src.slice(pos + 1, endP - 1);
			const args = [];
			let cur = "";
			let sq = "";
			let d = 0;
			for (let ci = 0; ci < argText.length; ci++) {
				const c = argText[ci];
				if (sq) {
					if (sq.length === 3) {
						if (c === "\\" && ci + 1 < argText.length) { cur += c + argText[++ci]; continue; }
						if (argText.slice(ci, ci + 3) === sq) { cur += sq; ci += 2; sq = ""; continue; }
						cur += c;
						continue;
					}
					cur += c;
					if (c === "\\" && ci + 1 < argText.length) { cur += argText[++ci]; continue; }
					if (c === sq) sq = "";
					continue;
				}
				if (c === "#") {
					while (ci + 1 < argText.length && argText[ci + 1] !== "\n" && argText[ci + 1] !== "\r") ci++;
					continue;
				}
				if ((c === "'" || c === '"') && argText.slice(ci, ci + 3) === c.repeat(3)) {
					sq = c.repeat(3);
					cur += sq;
					ci += 2;
					continue;
				}
				if (c === "'" || c === '"') { sq = c; cur += c; continue; }
				if (c === "(" || c === "[" || c === "{") { d++; cur += c; continue; }
				if (c === ")" || c === "]" || c === "}") { d--; cur += c; continue; }
				if (c === "," && d === 0) { args.push(cur.trim()); cur = ""; continue; }
				cur += c;
			}
			if (cur.trim()) args.push(cur.trim());
			let posIdx = 0;
			for (const rawArg of args) {
				const trimmed = rawArg.trim();
				if (!trimmed) continue;
				if (trimmed.startsWith("*")) return true;
				const kwM = trimmed.match(/^([A-Za-z_]\w*)\s*=\s*([\s\S]+)$/);
				if (kwM) {
					const kName = kwM[1];
					const kVal = kwM[2].trim();
					if (kName === "opener") return true;
					if (kName === "mode") {
						const litM = kVal.match(/^(?:[rRuU])?(['"])([^'"]*)\1$/);
						if (!litM || !/^[rbtU]+$/.test(litM[2])) return true;
					}
					continue;
				}
				const curPos = posIdx++;
				if (curPos === 1) {
					const litM = trimmed.match(/^(?:[rRuU])?(['"])([^'"]*)\1$/);
					if (!litM || !/^[rbtU]+$/.test(litM[2])) return true;
				} else if (curPos >= 7) {
					return true;
				}
			}
			i = pos;
		}
	}
	return false;
}
const RUBY_UNQUOTED_MUTATION_RE = /(?:(?:::)|\b)File(?:\.|::)(?:write|binwrite|delete|unlink|rename|chmod|chown|truncate)\b|(?:(?:::)|\b)FileUtils(?:\.|::)(?:rm(?:_[rf]+|tree)?|remove(?:_dir|_entry(?:_secure)?|_file)?|rmdir|mv|move|cp(?:_r)?|copy(?:_entry|_file|_stream)?|install|ln(?:_sf?)?|symlink|link|mkdir(?:_p)?|mkpath|makedirs|touch|chmod(?:_R)?|chown(?:_R)?)\b|(?:(?:::)|\b)IO(?:\.|::)(?:write|binwrite|copy_stream|popen)\b|(?:(?:::)|\b)Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)\b|(?:(?:::)|\b)(?:Kernel(?:\.|::)(?:spawn|system|exec)|(?:Process|PTY)(?:\.|::)spawn)\b/i;
const RUBY_UNPAREN_EXEC_RE = /(?:^|[\s;|&({])(?:system|exec|spawn|readpipe)[ \t]+(?!\()[^\s;)}\]#]/i;
const LOCAL_SCRIPT_EXEC_RE = /\b(?:os\.(?:system|popen)|subprocess\.|child_process|execSync|spawnSync|execFile|shell_exec|passthru|proc_open|popen\s*\(|pcntl_exec\s*\(|system\s*\(|exec\s*\(|readpipe(?:\s*\(|\s+['"]))|(?:(?:::)|\b)Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)|(?:(?:::)|\b)(?:Kernel(?:\.|::)(?:spawn|system|exec)|(?:Process|PTY)(?:\.|::)spawn)(?:\s*\(|\s+[^\s;)}\]#])|(?:(?:::)|\b)IO(?:\.|::)popen(?:\s*\(|\s+['"])/i;

const RUBY_DELIM_PAIRS = { "(": ")", "[": "]", "{": "}", "<": ">" };

function skipRubyCharOrGlobal(src, idx) {
	const ch = src[idx];
	if (ch === "$" && idx + 1 < src.length) {
		if (/^['"\/`\\!@&+~=:;,.*?<>]/.test(src[idx + 1])) return idx + 1;
		return -1;
	}
	if (ch === "?" && idx + 1 < src.length) {
		if (idx > 0 && /[A-Za-z0-9_$\)\]\}]/.test(src[idx - 1])) return -1;
		const nxt = src[idx + 1];
		if (/\s/.test(nxt)) return -1;
		if (nxt === "\\") {
			if (idx + 2 >= src.length) return idx + 1;
			let j = idx + 2;
			while (j < src.length) {
				if ((src[j] === "C" || src[j] === "M") && src[j + 1] === "-") {
					j += 2;
					if (src[j] === "\\" && j + 1 < src.length) { j++; continue; }
					return j < src.length ? j : src.length - 1;
				}
				if (src[j] === "c" && j + 1 < src.length) {
					j += 1;
					if (src[j] === "\\" && j + 1 < src.length) { j++; continue; }
					return j < src.length ? j : src.length - 1;
				}
				break;
			}
			if (src[j] === "u" && src[j + 1] === "{") {
				const close = src.indexOf("}", j + 2);
				return close >= 0 ? close : src.length - 1;
			}
			if (src[j] === "x") {
				const xStart = j;
				while (j + 1 < src.length && j - xStart < 2 && /[0-9a-fA-F]/.test(src[j + 1])) j++;
				return j;
			}
			return j < src.length ? j : src.length - 1;
		}
		if (!/\w/.test(nxt) || idx + 2 >= src.length || !/\w/.test(src[idx + 2])) return idx + 1;
	}
	return -1;
}

function scanBalancedRubyInterp(src, startIdx) {
	// startIdx points at '{' of '#{'
	let depth = 1;
	let i = startIdx + 1;
	for (; i < src.length && depth > 0; i++) {
		const ch = src[i];
		if (ch === "\\" && i + 1 < src.length) { i++; continue; }
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) { i = rbEnd; continue; }
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) { i = pct.end; continue; }
		}
		if (ch === "/") {
			const reEnd = scanRubyRegexLiteral(src, i);
			if (reEnd !== null) { i = reEnd; continue; }
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (q === '"' && src[i] === "#" && src[i + 1] === "{") {
					const innerEnd = scanBalancedRubyInterp(src, i + 1);
					i = innerEnd;
					continue;
				}
				if (src[i] === q) break;
			}
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") depth--;
	}
	return i - 1;
}

function scanRubyPercentLiteral(src, idx) {
	if (src[idx] !== "%" || (idx > 0 && /[\w$\)\]"']/.test(src[idx - 1]))) return null;
	let type = "";
	let delimPos = idx + 1;
	let bareNonPaired = false;
	if (delimPos < src.length && "qQrRwWiIsx".includes(src[delimPos])) {
		type = src[delimPos];
		delimPos++;
	} else if (delimPos < src.length && RUBY_DELIM_PAIRS[src[delimPos]]) {
		type = "";
	} else if (delimPos < src.length && /[^\w\s\\]/.test(src[delimPos]) && src[delimPos] !== "=") {
		const oc = src[delimPos];
		if ((oc === "+" || oc === "-") && delimPos + 1 < src.length && /\d/.test(src[delimPos + 1])) return null;
		type = "";
		bareNonPaired = true;
	} else {
		return null;
	}
	if (delimPos >= src.length) return null;
	const open = src[delimPos];
	if (!RUBY_DELIM_PAIRS[open] && (!/[^\w\s\\]/.test(open) || open === "=")) return null;
	const close = RUBY_DELIM_PAIRS[open] || open;
	const paired = Boolean(RUBY_DELIM_PAIRS[open]);
	const interpolates = type === "" || "QrWIx".includes(type);
	const interps = [];
	let depth = 1;
	let j = delimPos + 1;
	let closed = false;
	for (; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (interpolates && ch === "#" && src[j + 1] === "{") {
			const endBrace = scanBalancedRubyInterp(src, j + 1);
			interps.push(src.slice(j + 2, endBrace));
			j = endBrace;
			continue;
		}
		if (paired && ch === open) { depth++; continue; }
		if (ch === close) { if (--depth === 0) { closed = true; break; } }
	}
	if (bareNonPaired && !closed) return null;
	return { end: j < src.length ? j : src.length - 1, type, interps };
}

function scanRubyRegexLiteral(src, idx, interpsOut = null) {
	if (src[idx] !== "/") return null;
	const next = src[idx + 1];
	if (!next || next === "/" || next === "*" || next === "=" || next === " " || next === "\t" || next === "\n" || next === "\r") return null;
	if (idx > 0 && /[A-Za-z0-9_$\)\]]/.test(src[idx - 1])) return null;
	let inClass = false;
	for (let j = idx + 1; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (ch === "#" && src[j + 1] === "{") {
			const endBrace = scanBalancedRubyInterp(src, j + 1);
			if (interpsOut) interpsOut.push(src.slice(j + 2, endBrace));
			j = endBrace;
			continue;
		}
		if (ch === "\n" || ch === "\r") return null;
		if (ch === "[") { inClass = true; continue; }
		if (ch === "]") { inClass = false; continue; }
		if (ch === "/" && !inClass) {
			while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
			return j;
		}
	}
	return null;
}

function extractRubyInterpolations(code, depth = 0) {
	if (depth > 5) return [];
	const src = String(code || "");
	const found = [];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) { i = rbEnd; continue; }
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) {
				for (const expr of pct.interps) {
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
				}
				i = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const reInterps = [];
			const reEnd = scanRubyRegexLiteral(src, i, reInterps);
			if (reEnd !== null) {
				for (const expr of reInterps) {
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
				}
				i = reEnd;
				continue;
			}
		}
		if (ch === "'") {
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === "'") break;
			}
			continue;
		}
		if (ch === '"') {
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === "#" && src[i + 1] === "{") {
					const endBrace = scanBalancedRubyInterp(src, i + 1);
					const expr = src.slice(i + 2, endBrace);
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
					i = endBrace;
					continue;
				}
				if (src[i] === '"') break;
			}
		}
	}
	return found;
}

function stripQuotedStringBodies(code, depth = 0) {
	const src = String(code || "");
	let out = "";
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) {
				out += '""';
				i = rbEnd;
				continue;
			}
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) {
				out += '""';
				if (depth < 5 && pct.interps.length) {
					for (const expr of pct.interps) out += " ; " + stripQuotedStringBodies(expr, depth + 1) + " ; ";
				}
				i = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const reEnd = scanRubyRegexLiteral(src, i);
			if (reEnd !== null) {
				out += "//";
				i = reEnd;
				continue;
			}
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			const interps = [];
			out += q;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (q === '"' && src[i] === "#" && src[i + 1] === "{") {
					const endBrace = scanBalancedRubyInterp(src, i + 1);
					interps.push(src.slice(i + 2, endBrace));
					i = endBrace;
					continue;
				}
				if (src[i] === q) { out += q; break; }
			}
			if (depth < 5 && interps.length) {
				for (const expr of interps) out += " ; " + stripQuotedStringBodies(expr, depth + 1) + " ; ";
			}
			continue;
		}
		out += ch;
	}
	return out;
}

function isRubyPosInsideQuote(src, targetPos) {
	for (let ci = 0; ci < targetPos && ci < src.length; ci++) {
		const ch = src[ci];
		if (ch === "#") {
			while (ci + 1 < src.length && src[ci + 1] !== "\n" && src[ci + 1] !== "\r") ci++;
			if (ci >= targetPos) return true;
			continue;
		}
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, ci);
			if (rbEnd >= 0) {
				if (targetPos <= rbEnd) return true;
				ci = rbEnd;
				continue;
			}
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, ci);
			if (pct) {
				if (targetPos <= pct.end) return true;
				ci = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const reEnd = scanRubyRegexLiteral(src, ci);
			if (reEnd !== null) {
				if (targetPos <= reEnd) return true;
				ci = reEnd;
				continue;
			}
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (ci++; ci < src.length; ci++) {
				if (src[ci] === "\\" && ci + 1 < src.length) { ci++; continue; }
				if (src[ci] === q) break;
			}
			if (ci >= targetPos) return true;
		}
	}
	return false;
}

function hasRubyFileOpenWrite(code, depth = 0) {
	const src = String(code || "");
	if (depth < 5) {
		for (const expr of extractRubyInterpolations(src)) {
			if (hasRubyFileOpenWrite(expr, depth + 1)) return true;
		}
	}
	const re = /(?:(?:::)|\b)File(?:\.|::)(?:open|new)(?=\s*\(|\s+[^\s;)}\]#])/g;
	let m;
	while ((m = re.exec(src)) !== null) {
		if (isRubyPosInsideQuote(src, m.index)) continue;
		let pos = m.index + m[0].length;
		while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos++;
		let argText = "";
		if (src[pos] === "(") {
			let depth = 1;
			let endP = pos + 1;
			let qc = "";
			for (; endP < src.length && depth > 0; endP++) {
				const ch = src[endP];
				if (qc) {
					if (ch === "\\" && endP + 1 < src.length) { endP++; continue; }
					if (ch === qc) qc = "";
					continue;
				}
				if (ch === "'" || ch === '"') { qc = ch; continue; }
				if (ch === "(") depth++;
				else if (ch === ")") depth--;
			}
			argText = src.slice(pos + 1, depth === 0 ? endP - 1 : endP);
		} else {
			let endP = pos;
			let qc = "";
			for (; endP < src.length; endP++) {
				const ch = src[endP];
				if (qc) {
					if (ch === "\\" && endP + 1 < src.length) { endP++; continue; }
					if (ch === qc) qc = "";
					continue;
				}
				if (ch === "'" || ch === '"') { qc = ch; continue; }
				if (ch === "\n" || ch === "\r" || ch === ";" || ch === "#") break;
			}
			argText = src.slice(pos, endP).replace(/\s+(?:do\b|\{).*$/, "").trim();
		}
		// Split top-level commas
		const args = [];
		let cur = "";
		let qc = "";
		let d = 0;
		for (let ci = 0; ci < argText.length; ci++) {
			const ch = argText[ci];
			if (qc) {
				cur += ch;
				if (ch === "\\" && ci + 1 < argText.length) { cur += argText[++ci]; continue; }
				if (ch === qc) qc = "";
				continue;
			}
			if (ch === "'" || ch === '"') { qc = ch; cur += ch; continue; }
			if (ch === "(" || ch === "[" || ch === "{") { d++; cur += ch; continue; }
			if (ch === ")" || ch === "]" || ch === "}") { d--; cur += ch; continue; }
			if (ch === "," && d === 0) { args.push(cur.trim()); cur = ""; continue; }
			cur += ch;
		}
		if (cur.trim()) args.push(cur.trim());
		if (args.length < 2) continue;
		const restArgs = args.slice(1).join(",");
		if (/\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|(?:File::(?:Constants::)?)?(?:WRONLY|RDWR|CREAT|TRUNC|APPEND))\b/.test(restArgs)) return true;
		const roConstRe = /^(?:(?:::)?File::(?:Constants::)?)?(?:RDONLY|BINARY|NONBLOCK|NOCTTY|SYNC|DSYNC|RSYNC)(?:\s*\|\s*(?:(?:::)?File::(?:Constants::)?)?(?:RDONLY|BINARY|NONBLOCK|NOCTTY|SYNC|DSYNC|RSYNC))*$/;
		const roKwRe = /^(?:(?:encoding|external_encoding|internal_encoding|autoclose|binmode|textmode|newline|universal_newline|crlf_newline|cr_newline|invalid|undef|replace|fallback|xml|perm)\s*:|(?::(?:encoding|external_encoding|internal_encoding|autoclose|binmode|textmode|newline|universal_newline|crlf_newline|cr_newline|invalid|undef|replace|fallback|xml|perm)|['"](?:encoding|external_encoding|internal_encoding|autoclose|binmode|textmode|newline|universal_newline|crlf_newline|cr_newline|invalid|undef|replace|fallback|xml|perm)['"])\s*=>)/;
		const zeroIntRe = /^0(?:[xXoObB]0+|_0+)*$/;
		const anyIntRe = /^(?:0[xXoObB][0-9a-fA-F_]+|\d[\d_]*)$/;
		let posIdx = 0;
		for (const rawArg of args.slice(1)) {
			const trimmed = rawArg.trim();
			if (!trimmed) continue;
			const modeKwM = trimmed.match(/^(?:(?:mode|flags)\s*[:=]\s*|(?::(?:mode|flags)|['"](?:mode|flags)['"])\s*=>\s*)([\s\S]+)$/);
			if (modeKwM) {
				const val = modeKwM[1].trim();
				const litM = val.match(/^(['"])([\s\S]*)\1$/);
				if (litM) {
					if (/[wax+c]/.test(litM[2])) return true;
					continue;
				}
				if (roConstRe.test(val) || /^(?:true|false|null|nil)$/i.test(val) || zeroIntRe.test(val)) continue;
				return true;
			}
			if (roKwRe.test(trimmed)) continue;
			const curPos = posIdx++;
			const litM = trimmed.match(/^(['"])([\s\S]*)\1$/);
			if (litM) {
				if (/[wax+c]/.test(litM[2])) return true;
				continue;
			}
			if (roConstRe.test(trimmed) || /^(?:true|false|null|nil)$/i.test(trimmed) || zeroIntRe.test(trimmed)) continue;
			if (curPos >= 1 && anyIntRe.test(trimmed)) continue;
			// Unresolved mode variable or numeric write flag (> 0) -> fail closed
			return true;
		}
	}
	return false;
}
const JS_FUNCTION_CTOR_RE = /(?:\bnew\s+)?(?:globalThis\s*\.\s*)?\bFunction\s*\(/;
const POWERSHELL_MUTATION_ALIAS_RE = /(?:^|[\s;|&({])(?:ri|clc|sc|ac|iwr|irm|saps|ni|cpi|mi|rni|del|rm|erase|rd|rmdir|iex|icm|tee)(?=$|[\s;|&)}])|(?<![=-])>>?(?!\s*&)|(?:^|[\s;|&({])(?:&|\.)\s*(?:\(|["'$])/i;

function hasUnquotedBacktick(code, depth = 0) {
	const src = String(code || "");
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "/" && src[i + 1] === "/") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end < 0 ? src.length : end + 1;
			continue;
		}
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) { i = rbEnd; continue; }
		}
		if (ch === "%" && src[i + 1] === "x" && (i === 0 || !/[\w$]/.test(src[i - 1])) && i + 2 < src.length && /[^\w\s\\]/.test(src[i + 2])) {
			return true;
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) {
				if (depth < 5) {
					for (const expr of pct.interps) {
						if (hasUnquotedBacktick(expr, depth + 1)) return true;
					}
				}
				i = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const reEnd = scanRubyRegexLiteral(src, i);
			if (reEnd !== null) { i = reEnd; continue; }
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (q === '"' && depth < 5 && src[i] === "#" && src[i + 1] === "{") {
					const endBrace = scanBalancedRubyInterp(src, i + 1);
					if (hasUnquotedBacktick(src.slice(i + 2, endBrace), depth + 1)) return true;
					i = endBrace;
					continue;
				}
				if (src[i] === q) break;
			}
			continue;
		}
		if (ch === "`") {
			let body = "";
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { body += src[++i]; continue; }
				if (src[i] === "`") {
					if (body.trim()) return true;
					break;
				}
				body += src[i];
			}
			continue;
		}
		if (ch === "%" && src[i + 1] === "x" && (i === 0 || !/[\w$]/.test(src[i - 1])) && i + 2 < src.length && /[^\w\s\\]/.test(src[i + 2])) {
			return true;
		}
		if (ch === "q" && src[i + 1] === "x" && (i === 0 || !/[\w$]/.test(src[i - 1]))) {
			let p = i + 2;
			while (p < src.length && /\s/.test(src[p])) p++;
			if (p < src.length && !(src[p] === "=" && src[p + 1] === ">") && /[^\w\s\\]/.test(src[p])) return true;
		}
	}
	return false;
}

function decodeDataUrlSnippet(value) {
	const raw = String(value || "").trim();
	if (!/^data:/i.test(raw)) return null;
	const comma = raw.indexOf(",");
	if (comma < 0) return { opaque: true, code: "" };
	const meta = raw.slice(5, comma).toLowerCase();
	const payload = raw.slice(comma + 1);
	try {
		if (/;base64(?:$|;)/.test(meta)) {
			const decoded = decodeURIComponent(payload).replace(/\s+/g, "");
			if (!/^[A-Za-z0-9+/]*={0,2}$/.test(decoded) || decoded.length % 4 === 1) {
				return { opaque: true, code: "" };
			}
			return { opaque: false, code: Buffer.from(decoded, "base64").toString("utf8") };
		}
		return { opaque: false, code: decodeURIComponent(payload) };
	} catch {
		return { opaque: true, code: "" };
	}
}

const NODE_LOADER_FLAGS = ["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"];
const NODE_LOADER_EQUALS_PREFIXES = ["--require=", "--import=", "--loader=", "--experimental-loader=", "--preload="];

function inlineScriptCode(tokens) {
	if (!Array.isArray(tokens) || tokens.length < 2) return null;
	const head = commandHead(tokens[0]);
	if (!isScriptInterpreter(head)) return null;
	const snippets = [];
	const rubyPreloads = [];
	const rubyIncludeDirs = [];
	let opaque = false;
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "");
		if (tok === "--") break;
		if (VERSIONED_PYTHON_RE.test(head)) {
			if (tok === "--check-hash-based-pycs") { if (i + 1 < tokens.length) i += 1; continue; }
			if (tok.startsWith("--check-hash-based-pycs=")) continue;
			if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(tok)) continue;
			if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
				let stopPy = false;
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if (ch === "W" || ch === "X" || ch === "Q") {
						if (pos + 1 >= tok.length && i + 1 < tokens.length) i += 1;
						break;
					}
					if (ch === "c") {
						const attached = tok.slice(pos + 1);
						if (attached) snippets.push(attached);
						else if (i + 1 < tokens.length) snippets.push(String(tokens[++i]));
						stopPy = true;
						break;
					}
					if (ch === "m") {
						stopPy = true;
						break;
					}
				}
				if (stopPy) break;
				continue;
			}
			if (!tok.startsWith("-")) break;
		} else if (/^(?:node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?)$/i.test(head)) {
			if (head === "deno" && tok === "eval") {
				let evalIdx = i + 1;
				while (evalIdx < tokens.length) {
					const evTok = String(tokens[evalIdx] || "");
					if (evTok === "--") { evalIdx += 1; break; }
					if (!/^--?[a-zA-Z]/.test(evTok)) break;
					if (evTok === "--preload") {
						if (evalIdx + 1 < tokens.length) {
							const dataUrl = decodeDataUrlSnippet(tokens[evalIdx + 1]);
							if (dataUrl) {
								if (dataUrl.opaque) opaque = true;
								else snippets.push(dataUrl.code);
							} else {
								opaque = true;
							}
						} else {
							opaque = true;
						}
						evalIdx += 2;
						continue;
					}
					if (evTok.startsWith("--preload=")) {
						const dataUrl = decodeDataUrlSnippet(evTok.slice("--preload=".length));
						if (dataUrl) {
							if (dataUrl.opaque) opaque = true;
							else snippets.push(dataUrl.code);
						} else {
							opaque = true;
						}
						evalIdx += 1;
						continue;
					}
					if (/^(?:--ext|--import-map|--config|-c|--lock|--cert|--env-file|--v8-flags|--location|--seed|--log-level|-L)$/.test(evTok)) {
						evalIdx += 2;
					} else {
						evalIdx += 1;
					}
				}
				if (evalIdx < tokens.length) snippets.push(String(tokens[evalIdx]));
				break;
			}
			if (tok === "-e" || tok === "--eval" || /^-[A-Za-z]*e$/.test(tok)) {
				if (i + 1 < tokens.length) snippets.push(String(tokens[++i]));
				continue;
			}
			if (tok === "-p" || tok === "--print" || /^-[A-Za-z]*p$/.test(tok)) {
				if (i + 1 < tokens.length && !/^--?[a-zA-Z]/.test(String(tokens[i + 1] || ""))) {
					snippets.push(String(tokens[++i]));
				}
				continue;
			}
			const nodeBundled = tok.match(/^-([A-Za-z]*?)[eE](.+)$/);
			if (nodeBundled) { snippets.push(nodeBundled[2]); continue; }
			if (tok.startsWith("--eval=")) { snippets.push(tok.slice("--eval=".length)); continue; }
			if (tok.startsWith("--print=")) { snippets.push(tok.slice("--print=".length)); continue; }
			const loaderPrefix = NODE_LOADER_EQUALS_PREFIXES.find((prefix) => tok.startsWith(prefix));
			if (loaderPrefix) {
				const dataUrl = decodeDataUrlSnippet(tok.slice(loaderPrefix.length));
				if (dataUrl) {
					if (dataUrl.opaque) opaque = true;
					else snippets.push(dataUrl.code);
				} else {
					opaque = true;
				}
				continue;
			}
			if (NODE_LOADER_FLAGS.includes(tok)) {
				if (i + 1 < tokens.length) {
					const dataUrl = decodeDataUrlSnippet(tokens[++i]);
					if (dataUrl) {
						if (dataUrl.opaque) opaque = true;
						else snippets.push(dataUrl.code);
					} else {
						opaque = true;
					}
				} else {
					opaque = true;
				}
				continue;
			}
			if ([
				"-C", "--conditions", "--env-file", "--env-file-if-exists",
				"--input-type", "--title", "--max-old-space-size", "--config", "-c",
				"--disable-warning", "--log-level", "-L",
			].includes(tok)) {
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
		} else if (/^ruby(?:\d+(?:\.\d+)*)?$/i.test(head)) {
			if (tok === "-r") {
				if (i + 1 < tokens.length) rubyPreloads.push({ file: String(tokens[++i]), includeDirs: [] });
				else opaque = true;
				continue;
			}
			if (tok === "-I") {
				if (i + 1 < tokens.length) {
					for (const d of String(tokens[++i]).split(path.delimiter)) {
						if (d.trim()) rubyIncludeDirs.push(d.trim());
					}
				}
				continue;
			}
			if ([
				"-C", "-F", "-K", "-E", "-x",
				"--encoding", "--external-encoding", "--internal-encoding",
			].includes(tok)) {
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if (ch === "r") {
						const attached = tok.slice(pos + 1);
						if (attached) rubyPreloads.push({ file: attached, includeDirs: [] });
						else if (i + 1 < tokens.length) rubyPreloads.push({ file: String(tokens[++i]), includeDirs: [] });
						else opaque = true;
						break;
					}
					if (ch === "I") {
						const attached = tok.slice(pos + 1);
						const rawInc = attached || (i + 1 < tokens.length ? String(tokens[++i]) : "");
						for (const d of rawInc.split(path.delimiter)) {
							if (d.trim()) rubyIncludeDirs.push(d.trim());
						}
						break;
					}
					if ("CFKxE".includes(ch)) {
						if (pos + 1 >= tok.length && i + 1 < tokens.length) i += 1;
						break;
					}
					if (ch === "e") {
						const attached = tok.slice(pos + 1);
						if (attached) snippets.push(attached);
						else if (i + 1 < tokens.length) snippets.push(String(tokens[++i]));
						break;
					}
				}
				continue;
			}
		} else if (/^perl(?:\d+(?:\.\d+)*)?$/i.test(head)) {
			if (["-I", "-F", "-M", "-m"].includes(tok)) {
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if ("IFMm".includes(ch)) {
						if (pos + 1 >= tok.length && i + 1 < tokens.length) i += 1;
						break;
					}
					if ("CDx".includes(ch)) break;
					if (ch === "e" || ch === "E") {
						const attached = tok.slice(pos + 1);
						if (attached) snippets.push(attached);
						else if (i + 1 < tokens.length) snippets.push(String(tokens[++i]));
						break;
					}
				}
				continue;
			}
		} else if (/^php(?:\d+(?:\.\d+)*)?$/i.test(head)) {
			if (/^--(?:run|process-begin|process-code|process-end)$/.test(tok)) {
				if (i + 1 < tokens.length) snippets.push(String(tokens[++i]));
				continue;
			}
			const phpLongEq = tok.match(/^--(?:run|process-begin|process-code|process-end)=([\s\S]*)$/);
			if (phpLongEq) { snippets.push(phpLongEq[1]); continue; }
			if (/^--(?:file|process-file|php-ini|define|zend-extension|server|docroot)$/.test(tok)) {
				if (i + 1 < tokens.length) i += 1;
				continue;
			}
			if (tok.startsWith("--")) continue;
			if (tok.startsWith("-") && tok.length > 1) {
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if (ch === "r" || ch === "R" || ch === "E" || ch === "B") {
						const attached = tok.slice(pos + 1);
						if (attached) snippets.push(attached);
						else if (i + 1 < tokens.length) snippets.push(String(tokens[++i]));
						break;
					}
					if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t" || ch === "f" || ch === "F") {
						if (pos + 1 >= tok.length && i + 1 < tokens.length) i += 1;
						break;
					}
				}
				continue;
			}
		} else if (head === "pwsh" || head === "powershell") {
			if (/^-(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|ec|e)(?:[:=].*)?$/i.test(tok)) {
				opaque = true;
				if (!/[:=]/.test(tok) && i + 1 < tokens.length) i += 1;
				continue;
			}
			const cmdM = tok.match(/^-(?:c|co|com|comm|comma|comman|command)(?:[:=]([\s\S]*))?$/i);
			if (cmdM) {
				const payload = cmdM[1] !== undefined
					? [cmdM[1], ...tokens.slice(i + 1)].join(" ")
					: (i + 1 < tokens.length ? tokens.slice(i + 1).join(" ") : "");
				if (payload.trim()) snippets.push(payload);
				break;
			}
			const fileM = tok.match(/^-(?:f|fi|fil|file)(?:[:=]([\s\S]*))?$/i);
			if (fileM) {
				const fileArg = fileM[1] !== undefined ? fileM[1] : (i + 1 < tokens.length ? tokens[i + 1] : "");
				if (fileArg === "-") opaque = true;
				break;
			}
		}
	}
	for (const pre of rubyPreloads) {
		pre.includeDirs = [...rubyIncludeDirs];
	}
	if (opaque) return { opaque: true, code: "", rubyPreloads };
	if (snippets.length > 0 || rubyPreloads.length > 0) {
		return { opaque: false, code: snippets.join("\n"), rubyPreloads };
	}
	return null;
}

function readLocalScriptForGate(fileSpec, baseDir, extraDirs = []) {
	if (!fileSpec || !baseDir) return null;
	const raw = String(fileSpec).replace(/^(?:"|')|(?:"|')$/g, "");
	if (!raw || raw === "-" || /[$`*?[\]]/.test(raw)) return null;
	const dirs = [baseDir, ...(Array.isArray(extraDirs) ? extraDirs.map((d) => path.resolve(baseDir, d)) : [])];
	for (const dir of dirs) {
		const base = path.resolve(dir, raw);
		const candidates = [base];
		if (!path.extname(base)) {
			candidates.push(`${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.ts`, `${base}.mts`, `${base}.cts`, `${base}.py`, `${base}.rb`, path.join(base, "index.js"), path.join(base, "index.mjs"), path.join(base, "index.cjs"));
		}
		for (const cand of candidates) {
			try {
				const stat = fs.statSync(cand);
				if (!stat.isFile() || stat.size > 512 * 1024) continue;
				return { resolved: cand, body: fs.readFileSync(cand, "utf8") };
			} catch {}
		}
	}
	return null;
}

function inspectLocalScriptExecution(tokens, baseCwd) {
	const empty = { targets: [], hasUnresolved: false, mutates: false };
	if (!Array.isArray(tokens) || tokens.length < 2 || !baseCwd) return empty;
	const head = commandHead(tokens[0]);
	if (!isScriptInterpreter(head)) return empty;
	const interp = effectiveArgvLib && typeof effectiveArgvLib.interpreterProgram === "function"
		? effectiveArgvLib.interpreterProgram(tokens, [])
		: null;
	if (!interp) return empty;
	const scriptWritesFn = planWriteTargetsLib && typeof planWriteTargetsLib.scriptWrites === "function"
		? planWriteTargetsLib.scriptWrites
		: null;
	const targets = [];
	let hasUnresolved = false;
	const isJsInterp = !interp.py && !interp.ps && /^(?:node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?)$/i.test(head);
	const isBacktickInterp = !interp.py && !interp.ps && !isJsInterp && /^(?:php|ruby|perl)(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
	const visited = new Set();

	const inspectBody = (body, fileBaseDir, depth = 0, isLocalFile = true) => {
		if (depth > 5) { hasUnresolved = true; return; }
		if (interp.ps) {
			if (INLINE_SCRIPT_MUTATION_RE.test(body) || POWERSHELL_MUTATION_ALIAS_RE.test(body)) {
				hasUnresolved = true;
			}
			return;
		}
		if (scriptWritesFn) {
			const sw = scriptWritesFn(body, { isJs: isJsInterp, backtickExec: isBacktickInterp });
			for (const w of sw.paths) targets.push(w);
			if (sw.hasUnresolvedWrite) hasUnresolved = true;
			if (isLocalFile) {
				const pyFExprs = interp.py ? extractPythonFStringExprs(body) : [];
				const unquotedBody = stripQuotedStringBodies(body) + (pyFExprs.length ? "\n" + pyFExprs.map((e) => stripQuotedStringBodies(e)).join("\n") : "");
				if (LOCAL_SCRIPT_EXEC_RE.test(unquotedBody) || (isBacktickInterp && RUBY_UNPAREN_EXEC_RE.test(unquotedBody)) || (isJsInterp && JS_FUNCTION_CTOR_RE.test(body)) || (isBacktickInterp && hasUnquotedBacktick(body))) {
					hasUnresolved = true;
				}
			} else if (isBacktickInterp) {
				const unquotedBody = stripQuotedStringBodies(body);
				if (/\b(?:shell_exec|passthru|proc_open|popen|pcntl_exec|system)\s*\(|(?:(?:::)|\b)Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)(?:\s*\(|\s+[^\s;)}\]#])|(?:(?:::)|\b)(?:Kernel(?:\.|::)(?:spawn|system|exec)|(?:Process|PTY)(?:\.|::)spawn)(?:\s*\(|\s+[^\s;)}\]#])|(?:(?:::)|\b)IO(?:\.|::)popen(?:\s*\(|\s+[^\s;)}\]#])/i.test(unquotedBody) || RUBY_UNPAREN_EXEC_RE.test(unquotedBody) || hasUnquotedBacktick(body)) {
					hasUnresolved = true;
				}
			}
		} else {
			const pyFExprs = interp.py ? extractPythonFStringExprs(body) : [];
			const fbBody = pyFExprs.length ? `${body}\n${pyFExprs.join("\n")}` : body;
			if (INLINE_SCRIPT_MUTATION_RE.test(fbBody) || (!interp.py && BARE_OPEN_CALL_RE.test(fbBody)) || (interp.py && hasPythonOpenWrite(fbBody)) || RUBY_UNQUOTED_MUTATION_RE.test(stripQuotedStringBodies(fbBody)) || hasRubyFileOpenWrite(fbBody) || (isBacktickInterp && RUBY_UNPAREN_EXEC_RE.test(stripQuotedStringBodies(fbBody))) || (isJsInterp && JS_FUNCTION_CTOR_RE.test(fbBody)) || (isBacktickInterp && hasUnquotedBacktick(fbBody))) {
				hasUnresolved = true;
			}
		}
		if (isJsInterp) {
			const relSpecs = new Set();
			let stripJsCommentsFn = null;
			try { ({ stripScriptComments: stripJsCommentsFn } = require("../../.agents/hooks/core/pipe-payload-helpers.cjs")); } catch {}
			const cleaned = typeof stripJsCommentsFn === "function"
				? stripJsCommentsFn(body, { stripJsComments: true })
				: String(body || "").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, "");
			if (/\bcreateRequire\b/.test(cleaned)) hasUnresolved = true;
			for (const m of cleaned.matchAll(/\brequire\s*\(\s*(['"`])(\.\.?\/[^'"`\r\n]+)\1\s*\)/g)) relSpecs.add(m[2]);
			for (const m of cleaned.matchAll(/\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?(['"`])(\.\.?\/[^'"`\r\n]+)\1/g)) relSpecs.add(m[2]);
			for (const m of cleaned.matchAll(/\bimport\s*\(\s*(['"`])(\.\.?\/[^'"`\r\n]+)\1\s*\)/g)) relSpecs.add(m[2]);
			for (const rel of relSpecs) {
				const loaded = readLocalScriptForGate(rel, fileBaseDir);
				if (!loaded) { hasUnresolved = true; continue; }
				if (visited.has(loaded.resolved)) continue;
				visited.add(loaded.resolved);
				inspectBody(loaded.body, path.dirname(loaded.resolved), depth + 1);
			}
		} else if (interp.py) {
			const relSpecs = new Set();
			const absSpecs = new Set();
			const cleaned = String(body || "").replace(/#[^\r\n]*/g, "");
			const addChain = (set, prefix, dotted) => {
				const parts = dotted.split(".").filter(Boolean);
				let acc = "";
				for (const part of parts) {
					acc = acc ? `${acc}/${part}` : part;
					set.add(`${prefix}${acc}.py`);
					set.add(`${prefix}${acc}/__init__.py`);
				}
			};
			for (const m of cleaned.matchAll(/(?:^|[;\r\n:])\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+(\([^)]+\)|[^\r\n;]+)/gm)) {
				const dots = m[1].length;
				const prefix = dots === 1 ? "./" : "../".repeat(dots - 1);
				const baseMod = m[2] || "";
				if (baseMod) addChain(relSpecs, prefix, baseMod);
				for (const item of m[3].replace(/[()]/g, "").split(",")) {
					const nm = item.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/);
					if (!nm) continue;
					addChain(relSpecs, prefix, baseMod ? `${baseMod}.${nm[1]}` : nm[1]);
				}
			}
			for (const m of cleaned.matchAll(/(?:^|[;\r\n:])\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(\([^)]+\)|[^\r\n;]+)/gm)) {
				const baseMod = m[1];
				addChain(absSpecs, "./", baseMod);
				for (const item of m[2].replace(/[()]/g, "").split(",")) {
					const nm = item.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/);
					if (!nm) continue;
					addChain(absSpecs, "./", `${baseMod}.${nm[1]}`);
				}
			}
			for (const m of cleaned.matchAll(/(?:^|[;\r\n:])\s*import\s+([^\r\n;]+)/gm)) {
				for (const item of m[1].split(",")) {
					const nm = item.trim().match(/^([A-Za-z_][A-Za-z0-9_.]*)/);
					if (nm) addChain(absSpecs, "./", nm[1]);
				}
			}
			const tryInspect = (spec, searchDir) => {
				const loaded = readLocalScriptForGate(spec, searchDir);
				if (!loaded || visited.has(loaded.resolved)) return;
				visited.add(loaded.resolved);
				inspectBody(loaded.body, path.dirname(loaded.resolved), depth + 1);
			};
			for (const spec of relSpecs) tryInspect(spec, fileBaseDir);
			for (const spec of absSpecs) {
				tryInspect(spec, fileBaseDir);
				if (baseCwd && baseCwd !== fileBaseDir) tryInspect(spec, baseCwd);
			}
		}
	};

	if (interp.py && interp.pyModule) {
		const parts = String(interp.pyModule).split(".").filter(Boolean);
		const modSpecs = [];
		let acc = "";
		for (const part of parts) {
			acc = acc ? `${acc}/${part}` : part;
			modSpecs.push(`./${acc}.py`, `./${acc}/__init__.py`);
		}
		if (acc) modSpecs.push(`./${acc}/__main__.py`);
		for (const spec of modSpecs) {
			const loaded = readLocalScriptForGate(spec, baseCwd);
			if (!loaded || visited.has(loaded.resolved)) continue;
			visited.add(loaded.resolved);
			inspectBody(loaded.body, path.dirname(loaded.resolved), 0);
		}
	}
	const interpFiles = Array.isArray(interp.files) && interp.files.length
		? interp.files
		: (interp.file ? [interp.file] : []);
	for (const fileSpec of interpFiles) {
		const loaded = readLocalScriptForGate(fileSpec, baseCwd);
		if (!loaded) {
			if (interp.ps) hasUnresolved = true;
			continue;
		}
		visited.add(loaded.resolved);
		inspectBody(loaded.body, path.dirname(loaded.resolved), 0);
	}
	if (!interpFiles.length && interp.text) {
		inspectBody(interp.text, baseCwd, 0, false);
	}
	const isRubyStdlib = effectiveArgvLib && typeof effectiveArgvLib.isRubyStdlibPreload === "function"
		? effectiveArgvLib.isRubyStdlibPreload
		: () => false;
	for (const preload of interp.preloads || []) {
		if (preload.file) {
			const loaded = readLocalScriptForGate(preload.file, baseCwd, preload.includeDirs);
			if (!loaded) {
				if (preload.ruby && isRubyStdlib(preload.file, preload.includeDirs)) continue;
				hasUnresolved = true;
				continue;
			}
			visited.add(loaded.resolved);
			inspectBody(loaded.body, path.dirname(loaded.resolved), 0);
		}
	}
	return { targets, hasUnresolved, mutates: hasUnresolved || targets.length > 0 };
}

function mutatingInlineScriptStatement(tokens, baseCwd = null) {
	const inline = inlineScriptCode(tokens);
	if (inline) {
		if (inline.opaque) return true;
		const head = commandHead(tokens[0]);
		const isPyHead = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
		const isBacktick = /^(?:php|ruby|perl)(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
		if (!baseCwd && Array.isArray(inline.rubyPreloads) && inline.rubyPreloads.length > 0) {
			const isRubyStdlib = effectiveArgvLib && typeof effectiveArgvLib.isRubyStdlibPreload === "function"
				? effectiveArgvLib.isRubyStdlibPreload
				: () => false;
			for (const pre of inline.rubyPreloads) {
				if (!isRubyStdlib(pre.file, pre.includeDirs)) return true;
			}
		}
		if (inline.code) {
			const unquotedCode = stripQuotedStringBodies(inline.code);
			if (INLINE_SCRIPT_MUTATION_RE.test(inline.code) || (!isPyHead && BARE_OPEN_CALL_RE.test(inline.code)) || (isPyHead && hasPythonOpenWrite(inline.code)) || RUBY_UNQUOTED_MUTATION_RE.test(unquotedCode) || hasRubyFileOpenWrite(inline.code)) return true;
			if (isBacktick && RUBY_UNPAREN_EXEC_RE.test(unquotedCode)) return true;
			if (/^(?:node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?)$/i.test(head) && (JS_FUNCTION_CTOR_RE.test(inline.code) || /\bcreateRequire\b/.test(inline.code))) return true;
			if ((head === "pwsh" || head === "powershell") && POWERSHELL_MUTATION_ALIAS_RE.test(inline.code)) return true;
			if (isBacktick && hasUnquotedBacktick(inline.code)) return true;
		}
	}
	if (baseCwd) {
		const localRes = inspectLocalScriptExecution(tokens, baseCwd);
		if (localRes.mutates) return true;
	}
	return false;
}

function parseGnuTargetDirectoryArgs(tokens) {
	const targetDirs = [];
	const positionals = [];
	let afterDoubleDash = false;
	for (let i = 0; i < tokens.length; i += 1) {
		const token = String(tokens[i] || "").replace(/^(?:"|')|(?:"|')$/g, "");
		if (!afterDoubleDash) {
			if (token === "--") { afterDoubleDash = true; continue; }
			if (token === "--target-directory" || /^-[A-Za-su-z]*t$/.test(token)) {
				if (i + 1 < tokens.length) {
					const next = String(tokens[++i] || "").replace(/^(?:"|')|(?:"|')$/g, "");
					if (next) targetDirs.push(next);
				}
				continue;
			}
			if (token.startsWith("--target-directory=")) {
				const dir = token.slice("--target-directory=".length).replace(/^(?:"|')|(?:"|')$/g, "");
				if (dir) targetDirs.push(dir);
				continue;
			}
			if (!token.startsWith("--")) {
				const attached = token.match(/^-[A-Za-su-z]*t(.+)$/);
				if (attached) {
					const dir = attached[1].replace(/^(?:"|')|(?:"|')$/g, "");
					if (dir) targetDirs.push(dir);
					continue;
				}
			}
			if (token.startsWith("-")) continue;
		}
		if (token) positionals.push(token);
	}
	return { targetDirs, positionals };
}

function applyChdirs(target, chdirs) {
	if (!target || !Array.isArray(chdirs) || chdirs.length === 0) return target;
	const raw = String(target).replace(/^(?:"|')|(?:"|')$/g, "");
	if (!raw || path.isAbsolute(raw)) return raw;
	let base = "";
	for (const d of chdirs) {
		const dir = String(d || "").replace(/^(?:"|')|(?:"|')$/g, "");
		if (!dir) continue;
		base = path.isAbsolute(dir) ? dir : (base ? path.join(base, dir) : dir);
	}
	return base ? path.join(base, raw) : raw;
}

function resolveChdirsCwd(cwd, chdirs) {
	if (!Array.isArray(chdirs) || chdirs.length === 0) return cwd;
	let current = cwd;
	for (const d of chdirs) {
		const dir = String(d || "").replace(/^(?:"|')|(?:"|')$/g, "");
		if (dir) current = path.resolve(current, dir);
	}
	return current;
}

/**
 * Preserve the old command-family scan over every argument while the newer
 * destination parser handles project-boundary details. This catches governed
 * source paths and option values that can still be written by a mutation.
 */
function legacyGovernanceScanTargets(command) {
	const allTargets = [];
	for (const stmt of collectUnwrappedStatements(command)) {
		const { raw, tokens, chdirs = [], redirChdirs = [], wrapperOutputs = [] } = stmt;
		const targets = shellRedirectionTargets(raw).map((t) => applyChdirs(t, redirChdirs));
		for (const w of wrapperOutputs) {
			if (w && w.target) targets.push(applyChdirs(w.target, w.chdirs || chdirs));
		}
		if (tokens.length === 0) {
			allTargets.push(...targets);
			continue;
		}
		const head = commandHead(tokens[0]);
		if (head === "curl" || head === "wget") {
			const dlTargets = parseDownloadOutputTargets(head, tokens.slice(1));
			for (const t of dlTargets) targets.push(applyChdirs(t, chdirs));
			allTargets.push(...targets);
			continue;
		}
		const perlIp = parsePerlInPlace(tokens);
		if (perlIp.inPlace) {
			for (const t of perlIp.targets) targets.push(applyChdirs(t, chdirs));
			allTargets.push(...targets);
			continue;
		}
		const awkIp = parseAwkInPlace(tokens);
		if (awkIp.inPlace) {
			for (const t of awkIp.targets) targets.push(applyChdirs(t, chdirs));
			allTargets.push(...targets);
			continue;
		}
		if (!MUTATING_HEADS.has(head)) {
			if (head === "git") {
				const gitTargets = statementMutationTargets(stmt);
				if (gitTargets.length === 0) {
					allTargets.push(...targets);
					continue;
				}
				allTargets.push(...targets, ...gitTargets);
				continue;
			}
			allTargets.push(...targets);
			continue;
		}
		if (head === "script") {
			allTargets.push(...statementMutationTargets(stmt));
			continue;
		}
		const argTargets = [...tokens.slice(1)];
		if (GNU_TARGET_DIR_HEADS.has(head)) {
			argTargets.push(...parseGnuTargetDirectoryArgs(tokens.slice(1)).targetDirs);
		} else if (head === "tar") {
			argTargets.push(...parseTarArgs(tokens.slice(1)).dirs);
		} else {
			for (const token of tokens.slice(1)) {
				const targetDirectory = String(token).match(/^--target-directory=(.+)$/);
				if (targetDirectory) argTargets.push(targetDirectory[1]);
			}
		}
		for (const t of argTargets) {
			if (t && !String(t).startsWith("-")) targets.push(applyChdirs(t, chdirs));
			else targets.push(t);
		}
		allTargets.push(...targets);
	}
	return allTargets;
}

/**
 * Output destinations that are not files. Sending output to the null device or
 * to a standard stream writes nothing a later call can read back, so a
 * redirection into one is not a write. Judged by what the destination is, not
 * by which commands happen to use it.
 */
const NON_FILE_SINK = /^(?:\/dev\/(?:null|stdout|stderr|fd\/[0-2])|nul|\$null)$/i;

function nonFileSink(target) {
	return NON_FILE_SINK.test(String(target || ""));
}

/**
 * Extract output-redirection paths without treating `>` inside quoted command
 * arguments as shell syntax. Keep this parser shared by both governance scans
 * so adjacent, spaced, quoted, and repeated redirects receive the same path
 * boundary check.
 */
function shellRedirectionTargets(statement) {
	const source = String(statement || "");
	const targets = [];
	const readWord = (start) => {
		let cursor = start;
		let value = "";
		while (cursor < source.length) {
			const character = source[cursor];
			if (/\s/.test(character) || ";|&<>".includes(character)) break;
			if (character === "$" && source[cursor + 1] === "'") {
				cursor += 2;
				while (cursor < source.length && source[cursor] !== "'") {
					if (source[cursor] === "\\") {
						const decoded = decodeAnsiCEscape(source, cursor);
						value += decoded.char;
						cursor += decoded.advance;
						continue;
					}
					value += source[cursor];
					cursor += 1;
				}
				if (source[cursor] === "'") cursor += 1;
				continue;
			}
			if (character === "'" || character === '"') {
				const quote = character;
				cursor += 1;
				while (cursor < source.length) {
					const quoted = source[cursor];
					if (quote === '"' && quoted === "\\" && (source[cursor + 1] === "\n" || (source[cursor + 1] === "\r" && source[cursor + 2] === "\n"))) {
						cursor += source[cursor + 1] === "\r" ? 3 : 2;
						continue;
					}
					if (quote === '"' && quoted === "\\" && cursor + 1 < source.length) {
						value += source[cursor + 1];
						cursor += 2;
						continue;
					}
					if (quoted === quote) {
						cursor += 1;
						break;
					}
					value += quoted;
					cursor += 1;
				}
				continue;
			}
			if (character === "\\" && (source[cursor + 1] === "\n" || (source[cursor + 1] === "\r" && source[cursor + 2] === "\n"))) {
				cursor += source[cursor + 1] === "\r" ? 3 : 2;
				continue;
			}
			if (character === "\\" && cursor + 1 < source.length) {
				value += source[cursor + 1];
				cursor += 2;
				continue;
			}
			value += character;
			cursor += 1;
		}
		return { value, end: cursor };
	};

	let quote = null;
	const pendingHeredocs = [];
	const parenStack = [];
	for (let index = 0; index < source.length; ) {
		if (!quote && isShellCommentStart(source, index)) {
			const nl = source.indexOf("\n", index);
			index = nl < 0 ? source.length : nl;
			continue;
		}
		if (quote !== "'" && source[index] === "$" && source[index + 1] === "(" && source[index + 2] === "(") {
			parenStack.push("arith");
			index += 3;
			continue;
		}
		if (!quote && source[index] === "(" && source[index + 1] === "(") {
			parenStack.push("arith");
			index += 2;
			continue;
		}
		if (!quote && source[index] === "(" && parenStack.length > 0) {
			parenStack.push("paren");
			index += 1;
			continue;
		}
		if (!quote && source[index] === ")" && parenStack.length > 0) {
			const top = parenStack.pop();
			index += top === "arith" && source[index + 1] === ")" ? 2 : 1;
			continue;
		}
		if (!quote && !parenStack.includes("arith") && source[index] === "<" && source[index + 1] === "<" && source[index + 2] !== "<" && source[index - 1] !== "<") {
			const hd = parseHeredocStart(source, index);
			if (hd) {
				pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs });
				index = hd.end;
				continue;
			}
		}
		const step = stepShellQuoteState(source, index, quote);
		quote = step.quote;
		if (step.kind === "unquoted-char" && source[index] === "\n" && pendingHeredocs.length > 0) {
			index = consumeHeredocBodies(source, step.nextIndex, pendingHeredocs);
			continue;
		}
		if (step.kind !== "unquoted-char" || source[index] !== ">") {
			index = step.nextIndex;
			continue;
		}
		if (source[index + 1] === "(") {
			index = step.nextIndex;
			continue;
		}
		let cursor = index + 1;
		if (source[cursor] === ">") cursor += 1;
		if (source[cursor] === "|") cursor += 1;
		let duplicateFd = false;
		if (source[cursor] === "&") {
			duplicateFd = true;
			cursor += 1;
		}
		while (cursor < source.length) {
			if (/\s/.test(source[cursor])) { cursor += 1; continue; }
			if (source[cursor] === "\\" && (source[cursor + 1] === "\n" || (source[cursor + 1] === "\r" && source[cursor + 2] === "\n"))) {
				cursor += source[cursor + 1] === "\r" ? 3 : 2;
				continue;
			}
			break;
		}
		const word = readWord(cursor);
		if (word.value && !(duplicateFd && /^\d+$/.test(word.value)) && !nonFileSink(word.value)) targets.push(word.value);
		index = word.end > index + 1 ? word.end : step.nextIndex;
	}
	return targets;
}

function positionalArguments(tokens) {
	return tokens.slice(1).filter((token) => token && token !== "--" && !token.startsWith("-"));
}

function statementMutationTargets({ raw, tokens, chdirs = [], redirChdirs = [], wrapperOutputs = [] }, baseCwd = null) {
	const targets = shellRedirectionTargets(raw).map((t) => applyChdirs(t, redirChdirs));
	for (const w of wrapperOutputs) {
		if (w && w.target) targets.push(applyChdirs(w.target, w.chdirs || chdirs));
	}
	if (tokens.length === 0) return targets;
	const head = commandHead(tokens[0]);
	const perlIp = parsePerlInPlace(tokens);
	if (perlIp.inPlace) return targets.concat(perlIp.targets.map((t) => applyChdirs(t, chdirs)));
	const awkIp = parseAwkInPlace(tokens);
	if (awkIp.inPlace) return targets.concat(awkIp.targets.map((t) => applyChdirs(t, chdirs)));
	if (isScriptInterpreter(head)) {
		if (baseCwd) {
			const stmtCwd = resolveChdirsCwd(baseCwd, chdirs);
			const localRes = inspectLocalScriptExecution(tokens, stmtCwd);
			for (const w of localRes.targets) targets.push(applyChdirs(w, chdirs));
			if (localRes.hasUnresolved) targets.push("$UNRESOLVED_SHELL_TARGET");
		}
		return targets;
	}
	if (head === "curl" || head === "wget") {
		const dlTargets = parseDownloadOutputTargets(head, tokens.slice(1));
		if (dlTargets.length > 0) return targets.concat(dlTargets.map((t) => applyChdirs(t, chdirs)));
		return targets;
	}
	if (MUTATING_HEADS.has(head)) {
		if (head === "patch") {
			return targets.concat(["$UNRESOLVED_SHELL_TARGET"]);
		}
		if (head === "script") {
			const out = [...targets];
			const args = tokens.slice(1);
			const logOutFlags = new Set(["--log-out", "--log-in", "--log-io", "--log-timing", "-O", "-I", "-B", "-T"]);
			const otherValFlags = new Set(["-c", "--command", "-E", "--echo", "-o", "--output-limit", "-m", "--logging-format"]);
			let afterDash = false;
			for (let idx = 0; idx < args.length; idx += 1) {
				const a = String(args[idx] || "");
				if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(a)) { idx += 1; continue; }
				if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<).+/.test(a)) continue;
				if (!afterDash && a === "--") { afterDash = true; continue; }
				if (!afterDash && a.startsWith("-")) {
					const eqIdx = a.indexOf("=");
					if (eqIdx > 0) {
						const k = a.slice(0, eqIdx);
						const v = a.slice(eqIdx + 1);
						if ((logOutFlags.has(k) || k === "--timing") && v && v !== "/dev/null") out.push(applyChdirs(v, chdirs));
						continue;
					}
					if (a === "-t" || a === "--timing") continue;
					if (logOutFlags.has(a)) {
						const v = args[++idx];
						if (v && v !== "/dev/null") out.push(applyChdirs(v, chdirs));
						continue;
					}
					if (otherValFlags.has(a)) {
						idx += 1;
						continue;
					}
					if (!a.startsWith("--") && a.length > 1) {
						for (let pos = 1; pos < a.length; pos += 1) {
							const ch = a[pos];
							if (ch === "t") {
								const v = pos + 1 < a.length ? a.slice(pos + 1) : "";
								if (v && v !== "/dev/null") out.push(applyChdirs(v, chdirs));
								break;
							}
							if ("OBTI".includes(ch)) {
								const v = pos + 1 < a.length ? a.slice(pos + 1) : args[++idx];
								if (v && v !== "/dev/null") out.push(applyChdirs(v, chdirs));
								break;
							}
							if ("cEom".includes(ch)) {
								if (pos + 1 >= a.length) idx += 1;
								break;
							}
						}
					}
					continue;
				}
				if (a && a !== "/dev/null") out.push(applyChdirs(a, chdirs));
			}
			return out;
		}
		if (head === "tar") {
			const { dirs, files, positionals, isCreate, isExtract } = parseTarArgs(tokens.slice(1));
			const out = [...targets];
			for (const dir of dirs) out.push(applyChdirs(dir, chdirs));
			if (isExtract || (!isCreate && dirs.length > 0)) {
				const effectiveChdirs = dirs.length > 0 ? [...chdirs, ...dirs] : chdirs;
				if (dirs.length === 0) out.push(applyChdirs(".", chdirs));
				for (const p of positionals) out.push(applyChdirs(p, effectiveChdirs));
			}
			if (isCreate) {
				for (const f of files) out.push(applyChdirs(f, chdirs));
			}
			return out;
		}
		if (GNU_TARGET_DIR_HEADS.has(head)) {
			const { targetDirs, positionals } = parseGnuTargetDirectoryArgs(tokens.slice(1));
			if (targetDirs.length > 0) {
				const out = targets.concat(targetDirs.map((dir) => applyChdirs(dir, chdirs)));
				for (const dir of targetDirs) {
					const resolvedDir = applyChdirs(dir, chdirs);
					for (const src of positionals) out.push(path.join(resolvedDir, path.basename(src)));
				}
				return out;
			}
			return targets.concat(positionals.slice(-1).map((t) => applyChdirs(t, chdirs)));
		}
		const positional = positionalArguments(tokens);
		if (head === "sed") return targets.concat(positional.slice(-1).map((t) => applyChdirs(t, chdirs)));
		return targets.concat(positional.map((t) => applyChdirs(t, chdirs)));
	}
	if (head === "git") {
		let index = 1;
		const gitChdirs = [...chdirs];
		const optionsWithValues = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]);
		while (index < tokens.length) {
			const token = String(tokens[index]);
			if (optionsWithValues.has(token)) {
				// `git -C <path> add …` mutates the repository rooted at <path>; keep
				// that path in the boundary check as well as the add operands.
				if (token === "-C" && tokens[index + 1]) {
					targets.push(applyChdirs(tokens[index + 1], gitChdirs));
					gitChdirs.push(tokens[index + 1]);
				}
				index += 2;
				continue;
			}
			if (/^-C.+$/.test(token)) {
				const dir = token.slice(2);
				targets.push(applyChdirs(dir, gitChdirs));
				gitChdirs.push(dir);
				index += 1;
				continue;
			}
			if (/^-c.+$/.test(token) || /^(?:--git-dir|--work-tree|--namespace|--exec-path|--super-prefix)=/.test(token)) { index += 1; continue; }
			if (token.startsWith("-")) { index += 1; continue; }
			break;
		}
		const subcommand = String(tokens[index] || "").toLowerCase();
		const subArgs = tokens.slice(index + 1);
		for (let k = 0; k < subArgs.length; k += 1) {
			const arg = String(subArgs[k] || "");
			if (arg === "--") break;
			if (arg === "--output" || arg === "-o") {
				const outFile = subArgs[k + 1];
				if (outFile && outFile !== "/dev/null") targets.push(applyChdirs(outFile, gitChdirs));
				k += 1;
				continue;
			}
			if (arg.toLowerCase().startsWith("--output=")) {
				const outFile = arg.slice("--output=".length);
				if (outFile && outFile !== "/dev/null") targets.push(applyChdirs(outFile, gitChdirs));
				continue;
			}
		}
		if (subcommand === "add" || subcommand === "stage") {
			return targets.concat(
				subArgs
					.filter((token) => token && token !== "--" && !token.startsWith("-"))
					.map((t) => applyChdirs(t, gitChdirs)),
			);
		}
	}
	return targets;
}

function commandMutationTargets(command, baseCwd = null) {
	const targets = [];
	for (const stmt of collectUnwrappedStatements(command)) {
		if (stmt.unresolved) targets.push("$UNRESOLVED_SHELL_TARGET");
		targets.push(...statementMutationTargets(stmt, baseCwd));
	}
	return targets;
}

/** Split shell statements while preserving separators inside quoted data, redirections, heredocs, and substitutions. */
function splitShellStatementsDetailed(source) {
	const text = String(source || "");
	const statements = [];
	let current = "";
	let currentPiped = false;
	const scopeGroups = [];
	let groupSeq = 0;
	const pushCurrent = (nextPiped = false) => {
		const trimmed = current.trim();
		const entry = trimmed ? { raw: trimmed, piped: currentPiped, background: false, scope: scopeGroups.join("."), heredocs: [] } : null;
		if (entry) statements.push(entry);
		current = "";
		currentPiped = nextPiped;
		return entry;
	};
	let quote = null;
	let ansiC = false;
	let parenDepth = 0;
	let inBacktick = false;
	let lastUnescapedRedir = null;
	const pendingHeredocs = [];
	const parenStack = [];
	for (let i = 0; i < text.length; i += 1) {
		const character = text[i];
		if (quote) {
			lastUnescapedRedir = null;
			if (quote === '"' && character === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
				i += text[i + 1] === "\r" ? 2 : 1;
				continue;
			}
			if (quote === '"' && character === "$" && text[i + 1] === "(") {
				const end = scanCommandSubstEnd(text, i + 1, text[i + 2] === "(");
				if (end >= 0) {
					current += text.slice(i, end + 1);
					i = end;
					continue;
				}
			}
			current += character;
			if ((quote === '"' || ansiC) && character === "\\" && i + 1 < text.length) {
				current += text[++i];
				continue;
			}
			if (character === quote) {
				quote = null;
				ansiC = false;
			}
			continue;
		}
		if (inBacktick) {
			lastUnescapedRedir = null;
			current += character;
			if (character === "\\" && i + 1 < text.length) {
				current += text[++i];
				continue;
			}
			if (character === "`") inBacktick = false;
			continue;
		}
		if (character === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
			i += text[i + 1] === "\r" ? 2 : 1;
			continue;
		}
		if (character === "\\" && i + 1 < text.length) {
			lastUnescapedRedir = null;
			current += character + text[++i];
			continue;
		}
		if (character === "$" && text[i + 1] === "'") {
			lastUnescapedRedir = null;
			quote = "'";
			ansiC = true;
			current += "$'";
			i += 1;
			continue;
		}
		if (character === '"' || character === "'") {
			lastUnescapedRedir = null;
			quote = character;
			ansiC = false;
			current += character;
			continue;
		}
		if (character === "`") {
			lastUnescapedRedir = null;
			inBacktick = true;
			current += character;
			continue;
		}
		if ((character === "$" || character === "<" || character === ">") && text[i + 1] === "(") {
			lastUnescapedRedir = null;
			const end = scanCommandSubstEnd(text, i + 1);
			if (end >= 0) {
				current += text.slice(i, end + 1);
				i = end;
				continue;
			}
			current += text.slice(i);
			i = text.length;
			continue;
		}
		if (isShellCommentStart(text, i)) {
			lastUnescapedRedir = null;
			const nl = text.indexOf("\n", i);
			i = (nl < 0 ? text.length : nl) - 1;
			continue;
		}
		if (character === "(" && text[i + 1] === "(") {
			lastUnescapedRedir = null;
			parenStack.push("arith");
			current += "((";
			i += 1;
			continue;
		}
		if (character === "(" && parenStack.length === 0) {
			if (current.length > 0 && !/[\s;&|(]$/.test(current)) {
				lastUnescapedRedir = null;
				parenStack.push("paren");
				current += character;
				continue;
			}
			lastUnescapedRedir = null;
			const preservePiped = currentPiped && !current.trim();
			pushCurrent(preservePiped);
			scopeGroups.push(++groupSeq);
			continue;
		}
		if (character === ")" && parenStack.length === 0) {
			lastUnescapedRedir = null;
			pushCurrent(false);
			scopeGroups.pop();
			continue;
		}
		if (character === "(" && parenStack.length > 0) {
			lastUnescapedRedir = null;
			parenStack.push("paren");
			current += character;
			continue;
		}
		if (character === ")" && parenStack.length > 0) {
			lastUnescapedRedir = null;
			const top = parenStack.pop();
			if (top === "arith" && text[i + 1] === ")") {
				current += "))";
				i += 1;
				continue;
			}
			current += character;
			continue;
		}
		if (!parenStack.includes("arith") && character === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
			const hd = parseHeredocStart(text, i);
			if (hd) {
				lastUnescapedRedir = null;
				pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs, quoted: hd.quoted });
				current += text.slice(i, hd.end);
				i = hd.end - 1;
				continue;
			}
		}
		if (character === "&") {
			if (lastUnescapedRedir === ">" || lastUnescapedRedir === "<") {
				current += character;
				lastUnescapedRedir = null;
				continue;
			}
			lastUnescapedRedir = null;
			if (text[i + 1] === "&") {
				pushCurrent(false);
				i += 1;
				continue;
			}
			if (text[i + 1] === ">") {
				current += "&>";
				i += 1;
				continue;
			}
			const bgEntry = pushCurrent(false);
			if (bgEntry) bgEntry.background = true;
			continue;
		}
		if (character === "|") {
			if (lastUnescapedRedir === ">") {
				current += character;
				lastUnescapedRedir = null;
				continue;
			}
			lastUnescapedRedir = null;
			if (text[i + 1] === "|") {
				pushCurrent(false);
				i += 1;
				continue;
			}
			if (text[i + 1] === "&") {
				pushCurrent(true);
				i += 1;
				continue;
			}
			pushCurrent(true);
			continue;
		}
		if (character === "\n") {
			lastUnescapedRedir = null;
			const ownerEntry = pushCurrent(false);
			if (pendingHeredocs.length > 0) {
				const heredocSubs = [];
				i = consumeHeredocBodies(text, i + 1, pendingHeredocs, (body) => {
					for (const sub of extractUnquotedHeredocSubstitutions(body)) {
						heredocSubs.push(...splitShellStatementsDetailed(sub));
					}
				}, (body) => {
					if (ownerEntry) ownerEntry.heredocs.push(body);
				}) - 1;
				for (const subStmt of heredocSubs) statements.push(subStmt);
			}
			continue;
		}
		if (character === ";") {
			lastUnescapedRedir = null;
			pushCurrent(false);
			continue;
		}
		if (character === ">") {
			lastUnescapedRedir = lastUnescapedRedir === ">" ? ">>" : ">";
		} else if (character === "<") {
			lastUnescapedRedir = "<";
		} else {
			lastUnescapedRedir = null;
		}
		current += character;
	}
	pushCurrent(false);
	return statements;
}

function splitShellStatements(source) {
	return splitShellStatementsDetailed(source).map((statement) => statement.raw);
}

/**
 * Extract `$(...)` and backtick command substitution bodies outside single quotes
 * so mutations hidden inside substitutions are inspected by the same policy.
 */
function extractCommandSubstitutions(source) {
	const text = String(source || "");
	const subs = [];
	let quote = null;
	let ansiC = false;
	const pendingHeredocs = [];
	const parenStack = [];
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote === "'") {
			if (ansiC && ch === "\\" && i + 1 < text.length) { i += 1; continue; }
			if (ch === "'") { quote = null; ansiC = false; }
			continue;
		}
		if (ch === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
			i += text[i + 1] === "\r" ? 2 : 1;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			i += 1;
			continue;
		}
		if (!quote && isShellCommentStart(text, i)) {
			const nl = text.indexOf("\n", i);
			i = (nl < 0 ? text.length : nl) - 1;
			continue;
		}
		if (ch === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
			parenStack.push("arith");
			i += 2;
			continue;
		}
		if (!quote && ch === "(" && text[i + 1] === "(") {
			parenStack.push("arith");
			i += 1;
			continue;
		}
		if (!quote && ch === "(" && parenStack.length > 0) {
			parenStack.push("paren");
			continue;
		}
		if (!quote && ch === ")" && parenStack.length > 0) {
			const top = parenStack.pop();
			if (top === "arith" && text[i + 1] === ")") i += 1;
			continue;
		}
		if (!quote && !parenStack.includes("arith") && ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
			const hd = parseHeredocStart(text, i);
			if (hd) {
				pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs, quoted: hd.quoted });
				i = hd.end - 1;
				continue;
			}
		}
		if (!quote && ch === "\n" && pendingHeredocs.length > 0) {
			i = consumeHeredocBodies(text, i + 1, pendingHeredocs, (body) => {
				for (const sub of extractUnquotedHeredocSubstitutions(body)) subs.push(sub);
			}) - 1;
			continue;
		}
		if (!quote && ch === "$" && text[i + 1] === "'") {
			quote = "'";
			ansiC = true;
			i += 1;
			continue;
		}
		if (!quote && ch === "'") {
			quote = "'";
			ansiC = false;
			continue;
		}
		if (ch === '"') {
			quote = quote === '"' ? null : '"';
			continue;
		}
		const isCmdSub = ch === "$" && text[i + 1] === "(" && text[i + 2] !== "(";
		const isProcSub = !quote && (ch === "<" || ch === ">") && text[i + 1] === "(";
		if (isCmdSub || isProcSub) {
			const end = scanCommandSubstEnd(text, i + 1);
			const inner = (end >= 0 ? text.slice(i + 2, end) : text.slice(i + 2)).trim();
			if (inner) subs.push(inner);
			i = end >= 0 ? end : text.length;
			continue;
		}
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			while (j < text.length && text[j] !== "`") {
				if (text[j] === "\\" && j + 1 < text.length && /[$`\\]/.test(text[j + 1])) {
					inner += text[j + 1];
					j += 2;
					continue;
				}
				inner += text[j];
				j += 1;
			}
			if (inner.trim()) subs.push(inner.trim());
			i = j;
		}
	}
	return subs;
}

const HTTP_WRITE_COMMAND = /\bcurl\b[^;&|\n]*(?:(?:-X\s*|--request(?:=|\s+))(?:POST|PUT|PATCH|DELETE)\b|-[dFT](?:\s*|(?=\S))|--(?:data(?:-ascii|-binary|-raw|-urlencode)?|form(?:-string)?|json|upload-file)(?:=|\s+))|\bwget\b[^;&|\n]*(?:--(?:post-data|post-file|body-data|body-file)(?:=|\s+)|--method(?:=|\s+)(?:POST|PUT|PATCH|DELETE)\b)/i;
const AWS_EFFECT_COMMAND = /(?:^|[;&|\n]\s*)aws\s+(?:s3\s+(?:cp|mv|rm|sync|mb|rb)\b|[\w-]+\s+(?:create|delete|put|update|run|terminate|start|stop|deploy|invoke|attach|detach|modify)-?)/i;

const DANGEROUS_INJECTION_ENV_VARS = new Set([
	"NODE_OPTIONS",
	"PYTHONSTARTUP",
	"PYTHONPATH",
	"RUBYOPT",
	"RUBYLIB",
	"PERL5OPT",
	"PERL5LIB",
	"PERL5DB",
	"BUN_OPTIONS",
	"DENO_ARGS",
	"BASH_ENV",
	"ENV",
	"LD_PRELOAD",
	"LD_AUDIT",
	"GIT_EXTERNAL_DIFF",
	"GIT_EXEC_PATH",
	"GIT_SSH_COMMAND",
	"GIT_SSH",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_SEQUENCE_EDITOR",
	"GIT_ASKPASS",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
	"GIT_INDEX_FILE",
	"GIT_DIR",
	"GIT_WORK_TREE",
]);

const ENV_DECLARE_HEADS = new Set(["export", "declare", "typeset"]);

const RUBY_STDLIB_PRELOAD_MODULES = new Set([
	"abbrev", "base64", "benchmark", "bigdecimal", "cgi", "csv", "date", "digest",
	"digest/md5", "digest/sha1", "digest/sha2", "English", "erb", "etc", "fcntl",
	"fileutils", "find", "forwardable", "io/console", "io/nonblock", "io/wait",
	"ipaddr", "json", "logger", "matrix", "minitest", "monitor", "net/http",
	"net/https", "observer", "open-uri", "open3", "openssl", "optparse", "ostruct",
	"pathname", "pp", "pstore", "psych", "pty", "racc", "rake", "rdoc", "readline",
	"resolv", "rexml", "rexml/document", "ripper", "rss", "rubygems", "scanf",
	"securerandom", "set", "shellwords", "singleton", "socket", "stringio", "strscan",
	"syslog", "tempfile", "time", "timeout", "tmpdir", "tsort", "uri", "weakref",
	"webrick", "yaml", "zlib",
]);

function isSafeRubyOptValue(rawValue) {
	const toks = shellTokens(rawValue);
	if (!toks.length) return true;
	for (let i = 0; i < toks.length; i++) {
		const tk = String(toks[i] || "");
		if (!tk) continue;
		if (tk === "-r" || tk === "--require") {
			const spec = String(toks[++i] || "");
			if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.endsWith(".rb") || /\\/.test(spec) || !RUBY_STDLIB_PRELOAD_MODULES.has(spec)) {
				return false;
			}
			continue;
		}
		if (tk.startsWith("--require=")) {
			const spec = tk.slice("--require=".length);
			if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.endsWith(".rb") || /\\/.test(spec) || !RUBY_STDLIB_PRELOAD_MODULES.has(spec)) {
				return false;
			}
			continue;
		}
		if (tk.startsWith("-r") && tk.length > 2) {
			const spec = tk.slice(2);
			if (spec.startsWith(".") || spec.startsWith("/") || spec.endsWith(".rb") || /\\/.test(spec) || !RUBY_STDLIB_PRELOAD_MODULES.has(spec)) {
				return false;
			}
			continue;
		}
		if (/^(?:-w|-W[012]?|-d|-v|-K\S*|-E\S*|--(?:encoding|external-encoding|internal-encoding|enable|disable)=[^;&|`$]+|--(?:enable|disable)-frozen-string-literal|--(?:yjit|rjit|mjit|jit|verbose|debug))$/.test(tk)) {
			continue;
		}
		return false;
	}
	return true;
}

function dangerousEnvInjection(envAssignments) {
	if (!Array.isArray(envAssignments) || envAssignments.length === 0) return false;
	for (const assignment of envAssignments) {
		const text = String(assignment || "");
		const eq = text.indexOf("=");
		if (eq <= 0) continue;
		const rawName = text.slice(0, eq);
		const name = (rawName.endsWith("+") ? rawName.slice(0, -1) : rawName).toUpperCase();
		if (!DANGEROUS_INJECTION_ENV_VARS.has(name)) continue;
		const rawValue = text.slice(eq + 1);
		const decodedTokens = shellTokens(rawValue);
		const value = (decodedTokens.length ? decodedTokens.join(" ") : rawValue).trim();
		if (!value) continue;
		if (/[$`]/.test(value)) return true;
		if (name === "NODE_OPTIONS") {
			if (/(?:^|\s)(?:--import|--loader|--experimental-loader|--require|-r|--preload|--eval|-e|--print|-p)(?:=|\s|$)|data:/i.test(value)) {
				return true;
			}
			continue;
		}
		if (name === "RUBYOPT") {
			if (isSafeRubyOptValue(value)) continue;
			return true;
		}
		return true;
	}
	return false;
}

function dangerousEnvBuiltinStatement(tokens) {
	if (!Array.isArray(tokens) || tokens.length === 0) return false;
	const head = commandHead(tokens[0]);
	if (tokens.length > 1 && ENV_DECLARE_HEADS.has(head) && dangerousEnvInjection(tokens.slice(1))) return true;
	if (head === "printf") {
		for (let i = 1; i < tokens.length; i += 1) {
			const tok = String(tokens[i] || "");
			if (tok === "--") break;
			if (tok === "-v" && tokens[i + 1]) {
				const varName = String(tokens[++i]).toUpperCase();
				if (DANGEROUS_INJECTION_ENV_VARS.has(varName)) return true;
				continue;
			}
			if (tok.startsWith("-v") && tok.length > 2) {
				const varName = tok.slice(2).toUpperCase();
				if (DANGEROUS_INJECTION_ENV_VARS.has(varName)) return true;
			}
		}
	}
	return false;
}

/**
 * Hard-to-undo shapes the deny lists miss: words spliced from quotes, request
 * bodies in attached or equals form, cloud CLI effects, writes that land
 * outside the project through ln, curl, wget or PowerShell, and a commit that
 * carries a deletion. These need a contract even under the default-allow policy.
 */
function routineEscapeRefused(command, cwd) {
	const policyCommand = shellPolicyCommand(joinQuoteSplicedWords(command));
	if (HTTP_WRITE_COMMAND.test(policyCommand) || AWS_EFFECT_COMMAND.test(policyCommand)) return true;
	if (
		/(?:^|[\s;|&])(?:foreach-object|where-object|%|\?)\s*\{/i.test(command) ||
		/\[\s*(?:System\.)?IO\.[A-Za-z0-9_.]+\s*\]::/i.test(command) ||
		/(?:^|[\s;|&(])(?:invoke-expression|iex|invoke-command|icm)(?=$|[\s;|&)])/i.test(command)
	) return true;
	const statementSets = policyCommand === command
		? [collectUnwrappedStatements(command)]
		: [collectUnwrappedStatements(command), collectUnwrappedStatements(policyCommand)];
	for (const statements of statementSets) {
		for (const { raw, tokens, unwrapped, chdirs = [], envAssignments = [], unresolved = false } of statements) {
			if (unresolved) return true;
			const stmtCwd = resolveChdirsCwd(cwd, chdirs);
			const outsideStmt = (target) => !ordinaryUnboundTarget(path.sep === "/" ? String(target).replace(/\\/g, "/") : target, stmtCwd);
			if (dangerousEnvInjection(envAssignments)) return true;
			if (dangerousEnvBuiltinStatement(tokens)) return true;
			if (executableReadCommand(unwrapped) || executableReadCommand(raw)) return true;
			if (unsafeGitConfigFlag(unwrapped) || unsafeGitConfigFlag(raw)) return true;
			if (HTTP_WRITE_COMMAND.test(unwrapped) || AWS_EFFECT_COMMAND.test(unwrapped)) return true;
			if (mutatingInlineScriptStatement(tokens, stmtCwd)) return true;
			if (parsePerlInPlace(tokens).inPlace || parseAwkInPlace(tokens).inPlace) return true;
			if (tokens.length > 0) {
				const stmtHead = commandHead(tokens[0]);
				if (stmtHead === "chmod" || stmtHead === "chown" || stmtHead === "chgrp" || stmtHead === "setfacl") return true;
				if (stmtHead === "git") {
					let gi = 1;
					let gitCwd = stmtCwd;
					const gitValOpts = new Set(["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]);
					while (gi < tokens.length && tokens[gi].startsWith("-")) {
						const gt = tokens[gi];
						if (gt === "-C" && tokens[gi + 1]) { gitCwd = path.resolve(gitCwd, tokens[gi + 1]); gi += 2; continue; }
						if (/^-C.+$/.test(gt)) { gitCwd = path.resolve(gitCwd, gt.slice(2)); gi += 1; continue; }
						if (gitValOpts.has(gt)) { gi += 2; continue; }
						gi += 1;
					}
					const gitSub = String(tokens[gi] || "").toLowerCase();
					if (gitSub === "rm" || gitSub === "mv" || gitSub === "apply") return true;
					if (gitSub === "switch" && tokens.slice(gi + 1).some((a) => a === "-f" || a === "--force" || a === "--discard-changes" || /^-(?!-)[A-Za-z]*f/.test(a))) return true;
					if (gitSub === "read-tree" && tokens.slice(gi + 1).some((a) => a === "--reset" || a === "-u" || /^-(?!-)[A-Za-z]*u/.test(a))) return true;
					if (gitSub === "add" || gitSub === "stage") {
						const addArgs = tokens.slice(gi + 1);
						const targets = [];
						let afterDd = false;
						for (const a of addArgs) {
							if (!afterDd && a === "--") { afterDd = true; continue; }
							if (!afterDd && a.startsWith("-")) {
								if (a === "-A" || a === "--all" || a === "-u" || a === "--update" || /^-(?!-)[A-Za-z]*[Au]/.test(a)) return true;
								continue;
							}
							targets.push(a);
						}
						if (targets.length === 0) return true;
						const projRoot = sessionContract.findProjectRoot(cwd);
						if (!projRoot) return true;
						const physRoot = physicalPath(projRoot);
						const govRoots = [
							path.join(physRoot, ".agents"),
							...HARNESS_CONFIG_DIRS.map((d) => path.join(physRoot, d)),
							...[...ENTRY_POINTS].map((f) => path.join(physRoot, f)),
						];
						for (const rawT of targets) {
							const cleaned = String(rawT || "").replace(/^(?:"|')|(?:"|')$/g, "");
							if (!cleaned || cleaned.startsWith(":") || /[*?[]/.test(cleaned)) return true;
							const resolvedT = path.resolve(gitCwd, cleaned);
							let ancestor = resolvedT;
							while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
							let physT;
							try { physT = path.join(fs.realpathSync(ancestor), path.relative(ancestor, resolvedT)); } catch { return true; }
							if (path.resolve(physT) === path.resolve(physRoot)) return true;
							if (govRoots.some((gov) => sessionContract.inside(physT, gov))) return true;
							if (!ordinaryUnboundTarget(rawT, gitCwd)) return true;
						}
					}
				}
			}
			if (tokens.length > 0 && commandHead(tokens[0]) === "tar") {
				const { dirs, files, isCreate, isExtract } = parseTarArgs(tokens.slice(1));
				if (dirs.some((dir) => outsideStmt(dir))) return true;
				if (isExtract && dirs.length === 0 && outsideStmt(".")) return true;
				if (isCreate && files.some((file) => outsideStmt(file))) return true;
			}
			if (tokens.length > 0 && commandHead(tokens[0]) === "ln") {
				const { targetDirs, positionals } = parseGnuTargetDirectoryArgs(tokens.slice(1));
				if (targetDirs.length > 0) {
					if (targetDirs.some((dir) => outsideStmt(dir))) return true;
				} else if (positionals.length >= 2 && outsideStmt(positionals.at(-1))) {
					return true;
				}
			}
			if (tokens.length > 0 && (commandHead(tokens[0]) === "curl" || commandHead(tokens[0]) === "wget")) {
				const dlTargets = parseDownloadOutputTargets(commandHead(tokens[0]), tokens.slice(1));
				if (dlTargets.some((target) => outsideStmt(target))) return true;
			}
			for (const source of [unwrapped, raw]) {
				for (const match of source.matchAll(/\bcurl\b[^;&|\n]*?\s(?:--output-dir(?:=|\s+)|--output(?:=|\s+)|-o(?:\s+|(?=\S)))("[^"]+"|'[^']+'|[^\s;&|]+)/gi)) {
					if (outsideStmt(match[1])) return true;
				}
				for (const match of source.matchAll(/\bwget\b[^;&|\n]*?\s(?:--output-document(?:=|\s+)|-O(?:\s+|(?=\S)))("[^"]+"|'[^']+'|[^\s;&|]+)/gi)) {
					if (match[1] !== "-" && outsideStmt(match[1])) return true;
				}
				for (const match of source.matchAll(/\b(set-content|add-content|out-file|new-item|copy-item|move-item)\b\s+([^;&|\n]+)/gi)) {
					const words = shellWords(match[2]);
					const named = match[2].match(/-(?:literalpath|filepath|path|destination)(?:\s+|=)("[^"]+"|'[^']+'|\S+)/i);
					const positional = words.filter((word, index) => !word.startsWith("-") && (index === 0 || !words[index - 1].startsWith("-")));
					const target = named?.[1] || (/^(?:copy|move)-item$/i.test(match[1]) ? positional.at(-1) : positional[0]);
					if (!target || outsideStmt(target)) return true;
				}
			}
			if (commitCarriesDeletion(unwrapped, stmtCwd)) return true;
		}
	}
	return false;
}

/**
 * Resolve quotes spliced into a word (`c"u"rl`, `r''m`, `.cod"ex"/x`) to the
 * word the shell will see, so the policy judges it instead of refusing it.
 */
function joinQuoteSplicedWords(command) {
	if (!hasShellWordQuoteSplice(command)) return command;
	return String(command).replace(/(?<=[^\s;&|<>(])(["'])([^"'\s;&|<>]*)\1|(["'])([^"'\s;&|<>]*)\3(?=[^\s;&|<>)])/g, "$2$4");
}

function commitCarriesDeletion(statement, cwd) {
	const rawTokens = Array.isArray(statement) ? statement : shellTokens(statement);
	const localChdirs = [];
	const words = unwrapStatement(rawTokens, null, localChdirs, null);
	if (path.basename(String(words[0] || "")).replace(/\\+/g, "").replace(/\.exe$/i, "").toLowerCase() !== "git") return false;
	let gitCwd = resolveChdirsCwd(cwd, localChdirs);
	let index = 1;
	const gitOptsWithValue = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "-c", "--config-env", "--exec-path", "--super-prefix"]);
	while (index < words.length && words[index].startsWith("-")) {
		const word = words[index];
		if (word === "-C" && words[index + 1]) {
			gitCwd = path.resolve(gitCwd, words[index + 1]);
			index += 2;
			continue;
		}
		if (/^-C.+$/.test(word)) {
			gitCwd = path.resolve(gitCwd, word.slice(2));
			index += 1;
			continue;
		}
		if (word === "--work-tree" && words[index + 1]) {
			gitCwd = path.resolve(gitCwd, words[index + 1]);
			index += 2;
			continue;
		}
		if (word.startsWith("--work-tree=")) {
			const wt = word.slice("--work-tree=".length);
			if (wt) gitCwd = path.resolve(gitCwd, wt);
			index += 1;
			continue;
		}
		if (gitOptsWithValue.has(word)) {
			index += 2;
			continue;
		}
		index += 1;
	}
	if (words[index] !== "commit") return false;
	const commitOptsWithValue = new Set([
		"-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message",
		"--fixup", "--squash", "-t", "--template", "--author", "--date", "--cleanup",
		"--trailer", "--pathspec-from-file",
	]);
	let commitAll = false;
	let pathspecFromFile = false;
	const pathspecs = [];
	let afterDoubleDash = false;
	for (let j = index + 1; j < words.length; j += 1) {
		const word = words[j];
		if (!afterDoubleDash) {
			if (word === "--") { afterDoubleDash = true; continue; }
			if (word === "--all" || /^-[A-Za-z]*a[A-Za-z]*$/.test(word)) {
				commitAll = true;
				if (/^-[A-Za-z]*[mFCc]$/.test(word)) j += 1;
				continue;
			}
			if (word === "--pathspec-from-file") { pathspecFromFile = true; j += 1; continue; }
			if (word.startsWith("--pathspec-from-file=")) { pathspecFromFile = true; continue; }
			if (commitOptsWithValue.has(word)) { j += 1; continue; }
			if (word.startsWith("-")) continue;
		}
		pathspecs.push(word);
	}
	try {
		if (execFileSync("git", ["diff", "--cached", "--diff-filter=D", "--name-only", "-z"], { cwd: gitCwd, encoding: "utf8" }).length > 0) return true;
		if (commitAll || pathspecFromFile) {
			if (execFileSync("git", ["ls-files", "--deleted", "-z"], { cwd: gitCwd, encoding: "utf8" }).length > 0) return true;
		} else if (pathspecs.length > 0) {
			if (execFileSync("git", ["ls-files", "--deleted", "-z", "--", ...pathspecs], { cwd: gitCwd, encoding: "utf8" }).length > 0) return true;
		}
	} catch {
		return false;
	}
	return false;
}

/**
 * Decide whether a shell call is an ordinary local operation under the
 * repository policy. Dynamic shell construction, nested model runtimes,
 * governance writes, destructive heads/subcommands, and contract-required
 * patterns remain refused. The policy is deliberately structural rather than
 * an unbounded exact-command allow-list, so project tests and builds work.
 */
function routineCommandAllowed(toolName, toolInput, cwd) {
	if (normalizedToolName(toolName) !== "shell") return false;
	const command = String(toolInput?.command ?? toolInput?.cmd ?? "").trim();
	if (!command) return false;
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!projectRoot) return false;
	// A rules file without a routine section means the project has not narrowed
	// anything: the built-in policy applies. Only a malformed policy denies.
	const allowance = routineAllowance(projectRoot) || { default: "allow" };
	if (allowance.default !== "allow") return false;
	if (reviewInvokerCommand(command, cwd)) return true;
	if (routineEscapeRefused(command, cwd)) return false;
	// Judge the command Bash will actually run as well: `r\m`, `c"u"rl` and
	// `.co\dex` must meet the same policy as their plain forms.
	const policyCommand = shellPolicyCommand(joinQuoteSplicedWords(command));
	if (policyCommand !== command && !routineCommandAllowed(toolName, { ...toolInput, command: policyCommand }, cwd)) return false;
	if (governanceWriteCommand(command, cwd, projectRoot)) return false;

	const patterns = [];
	for (const pattern of allowance.contract_required_patterns?.patterns || []) {
		try { patterns.push(new RegExp(pattern, "i")); } catch { /* an unparsable pattern refuses nothing */ }
	}
	if (patterns.some((expression) => expression.test(command))) return false;

	const policy = {
		patterns,
		refusedHeads: new Set(
			Object.entries(allowance.contract_required_heads || {})
				.filter(([key]) => key !== "_doc")
				.flatMap(([, value]) => (Array.isArray(value) ? value : []))
				.map((value) => String(value).toLowerCase()),
		),
		refusedSubcommands: routineRefusedSubcommands(allowance),
	};
	return !refusedStatement(command, policy);
}

/**
 * Judge one shell statement by the command it actually runs.
 *
 * The policy names the commands that are hard to undo. Everything that merely
 * moves such a command along the line — `VAR=1 cmd`, `env -i cmd`,
 * `timeout 600 cmd`, `nohup cmd`, `bash -c "cmd"` — used to be refused as
 * "ambiguous" or "hidden", which made ordinary work (`CUDA_VISIBLE_DEVICES=1
 * python …`, `timeout 900 npm test`) need a contract while adding no safety:
 * the real command is right there to read. So read it. Wrappers are peeled,
 * an inline `-c` program is judged by the same rule, and when the head truly
 * cannot be seen (substitution, eval, xargs, shell control flow) every token
 * is checked instead of refusing the whole line. What cannot be judged is
 * allowed: the harness exists to stop drift into irreversible actions, not
 * to out-guess a shell.
 */
const SHELL_INTERPRETERS = new Set(["sh", "bash", "rbash", "zsh", "dash", "ksh", "fish", "ash", "source", "."]);
const WRAPPER_HEADS = new Set([
	"command", "env", "chrt", "nice", "nohup", "stdbuf", "timeout", "ionice", "exec", "builtin", "time",
	"setsid", "busybox", "toybox", "sudo", "doas", "flock", "xargs", "systemd-run",
	"script", "watch", "daemonize", "start-stop-daemon", "taskset", "uv", "uvx", "poetry", "pipenv", "pdm", "hatch", "rye",
	"pipenv", "npx", "bunx", "pnpx", "pnpm", "yarn", "npm",
]);
const FAIL_CLOSED_LAUNCHERS = new Set(["tmux", "screen", "runuser"]);
const SHELL_RESERVED_TOKENS = new Set([
	"{", "}", "(", ")", "!", "if", "then", "else", "elif", "fi",
	"do", "done", "while", "until", "for", "case", "in", "esac",
]);
const PER_WRAPPER_VALUE_OPTS = {
	env: new Set(["-u", "-C", "-S", "-a", "--unset", "--chdir", "--split-string", "--argv0"]),
	timeout: new Set(["-k", "-s", "--kill-after", "--signal"]),
	nice: new Set(["-n", "--adjustment"]),
	ionice: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]),
	stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
	exec: new Set(["-a"]),
	time: new Set(["-f", "-o", "--format", "--output"]),
	flock: new Set(["-w", "-E", "-c", "--timeout", "--wait", "--conflict-exit-code", "--command"]),
	setsid: new Set(),
	xargs: new Set([
		"-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s",
		"--arg-file", "--delimiter", "--eof", "--replace", "--max-lines",
		"--max-args", "--max-procs", "--max-chars", "--process-slot-var",
	]),
	"systemd-run": new Set([
		"-p", "-E", "-u", "-g", "-H", "-M",
		"--property", "--unit", "--description", "--slice", "--setenv",
		"--working-directory", "--uid", "--gid", "--host", "--machine",
		"--service-type", "--timer-property", "--on-active", "--on-boot",
		"--on-startup", "--on-unit-active", "--on-unit-inactive",
		"--on-calendar", "--timer-accuracy", "--nice",
	]),
	command: new Set(),
	sudo: new Set([
		"-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-T", "-U", "-R", "-a", "-c",
		"--user", "--group", "--host", "--prompt", "--close-from", "--chdir",
		"--role", "--type", "--command-timeout", "--other-user", "--chroot",
	]),
	doas: new Set(["-u", "-C"]),
	chrt: new Set(["-T", "-P", "-D", "--sched-runtime", "--sched-period", "--sched-deadline"]),
	nohup: new Set(),
	builtin: new Set(),
	busybox: new Set(),
	toybox: new Set(),
	script: new Set(["-c", "--command", "-E", "--echo", "-B", "-I", "-O", "-T", "-o", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format"]),
	watch: new Set(["-n", "--interval", "-q", "--equexit"]),
	daemonize: new Set(["-c", "-e", "-o", "-p", "-l", "-u", "-E", "-a"]),
	"start-stop-daemon": new Set([
		"-x", "--exec", "-a", "--startas", "-p", "--pidfile", "-u", "--user",
		"-g", "--group", "-c", "--chuid", "-r", "--chroot", "-d", "--chdir",
		"-n", "--name", "-s", "--signal", "-R", "--retry", "-k", "--umask",
		"-N", "--nicelevel", "-P", "--procsched", "-I", "--iosched", "-O", "--output",
	]),
	taskset: new Set(["-c", "--cpu-list"]),
	at: new Set(["-f", "-q", "-t"]),
	batch: new Set(["-f", "-q", "-t"]),
};
const HIDDEN_HEAD = /\$\(|`|(?:^|[\s;&|])(?:eval|xargs)\b/i;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

function commandHead(token) {
	// `(rm x)`, `{ rm x; }`, `$(sudo reboot)` and `\rm` glue shell marks onto the word.
	const bare = String(token || "").replace(/^[$(`{\\]+|[)`}]+$/g, "");
	return path.basename(bare).replace(/\\+/g, "").replace(/\.(exe|cmd)$/i, "").toLowerCase();
}

function cleanStatementTokens(tokens) {
	const hasWatch = tokens.some((t) => commandHead(t) === "watch");
	const cleaned = tokens
		.map((token) => {
			let value = String(token || "");
			if (!hasWatch) value = value.replace(/;+$/, "");
			if (!value.includes("{")) value = value.replace(/}+$/, "");
			return value;
		})
		.filter(Boolean);
	while (cleaned.length && SHELL_RESERVED_TOKENS.has(cleaned[0])) cleaned.shift();
	while (cleaned.length && (cleaned[cleaned.length - 1] === "}" || cleaned[cleaned.length - 1] === ";")) {
		cleaned.pop();
	}
	return cleaned;
}

function wrapperFlagTakesValue(head, flag) {
	if (head === "doas" && /^-(?!-)[A-Za-z]*[uC]$/.test(flag)) return true;
	if (head === "exec" && /^-[cl]*a$/.test(flag)) return true;
	if (head === "chrt" && /^-(?!-)[A-Za-z]*[TPD]$/.test(flag)) return true;
	const opts = PER_WRAPPER_VALUE_OPTS[head];
	return Boolean(opts && opts.has(flag));
}

const UV_GLOBAL_VALUE_OPTS = new Set([
	"--directory", "--project", "--cache-dir", "--python-preference", "--python-fetch",
	"--config-file", "--color", "--allow-insecure-host",
]);
const UV_RUN_VALUE_OPTS = new Set([
	"--from", "--with", "--with-editable", "--with-requirements", "--constraints", "-c",
	"--overrides", "--build-constraints", "-b", "--python", "-p",
	"--directory", "--project", "--index", "--default-index", "--extra-index-url",
	"--find-links", "-f", "--env-file", "--index-url", "-i", "--index-strategy",
	"--keyring-provider", "--resolution", "--prerelease", "--fork-strategy",
	"--exclude-newer", "--exclude-newer-package", "--config-setting", "--config-settings-package",
	"-C", "--extra", "--group", "--only-group",
	"--no-group", "--package", "--refresh-package", "--reinstall-package",
	"--upgrade-package", "-P", "--no-build-package", "--no-binary-package",
	"--cache-dir", "--config-file", "--color", "--allow-insecure-host",
	"--python-preference", "--python-fetch", "--link-mode",
]);
const POETRY_VALUE_OPTS = new Set(["-C", "--directory", "-P", "--project"]);
const PDM_VALUE_OPTS = new Set(["-p", "--project", "-c", "--config", "--venv"]);
const HATCH_VALUE_OPTS = new Set(["-e", "--env", "-p", "--project", "--data-dir", "--cache-dir", "--config"]);
const RYE_VALUE_OPTS = new Set(["--pyproject", "--env-file"]);
const PIPENV_VALUE_OPTS = new Set(["--python", "--pypi-mirror"]);

function peelUvOrPoetryRun(head, args) {
	let idx = 0;
	const peeledChdirs = [];
	const globalValOpts = (head === "uv" || head === "uvx")
		? UV_GLOBAL_VALUE_OPTS
		: head === "pdm"
			? PDM_VALUE_OPTS
			: head === "hatch"
				? HATCH_VALUE_OPTS
				: head === "rye"
					? RYE_VALUE_OPTS
					: head === "pipenv"
						? PIPENV_VALUE_OPTS
						: POETRY_VALUE_OPTS;
	const runValOpts = (head === "uv" || head === "uvx")
		? UV_RUN_VALUE_OPTS
		: head === "pdm"
			? PDM_VALUE_OPTS
			: head === "hatch"
				? HATCH_VALUE_OPTS
				: head === "rye"
					? RYE_VALUE_OPTS
					: head === "pipenv"
						? PIPENV_VALUE_OPTS
						: POETRY_VALUE_OPTS;
	if (head !== "uvx") {
		while (idx < args.length) {
			const tok = String(args[idx] || "");
			if (tok === "--") return null;
			if (!tok.startsWith("-")) break;
			if ((tok === "--directory" || (head === "poetry" && tok === "-C") || (head === "pdm" && (tok === "-p" || tok === "--project"))) && idx + 1 < args.length) {
				peeledChdirs.push(String(args[idx + 1]));
				idx += 2;
				continue;
			}
			if (tok.startsWith("--directory=")) {
				peeledChdirs.push(tok.slice("--directory=".length));
				idx += 1;
				continue;
			}
			if (head === "pdm" && tok.startsWith("--project=")) {
				peeledChdirs.push(tok.slice("--project=".length));
				idx += 1;
				continue;
			}
			if (head === "poetry" && tok.startsWith("-C") && tok.length > 2) {
				peeledChdirs.push(tok.slice(2));
				idx += 1;
				continue;
			}
			if (globalValOpts.has(tok) && idx + 1 < args.length) {
				idx += 2;
				continue;
			}
			idx += 1;
		}
		if (idx >= args.length || String(args[idx] || "") !== "run") return null;
		idx += 1;
	}
	while (idx < args.length) {
		const tok = String(args[idx] || "");
		if (tok === "--") { idx += 1; break; }
		if (!tok.startsWith("-")) break;
		if ((tok === "--directory" || (head === "poetry" && tok === "-C") || (head === "pdm" && (tok === "-p" || tok === "--project"))) && idx + 1 < args.length) {
			peeledChdirs.push(String(args[idx + 1]));
			idx += 2;
			continue;
		}
		if (tok.startsWith("--directory=")) {
			peeledChdirs.push(tok.slice("--directory=".length));
			idx += 1;
			continue;
		}
		if (head === "pdm" && tok.startsWith("--project=")) {
			peeledChdirs.push(tok.slice("--project=".length));
			idx += 1;
			continue;
		}
		if (head === "poetry" && tok.startsWith("-C") && tok.length > 2) {
			peeledChdirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (head === "uv") {
			if ((tok === "--script" || tok === "--gui-script") && idx + 1 < args.length) {
				return { rest: ["python3", String(args[idx + 1]), ...args.slice(idx + 2)], chdirs: peeledChdirs };
			}
			if (tok.startsWith("--script=") || tok.startsWith("--gui-script=")) {
				const target = tok.slice(tok.indexOf("=") + 1);
				if (target) return { rest: ["python3", target, ...args.slice(idx + 1)], chdirs: peeledChdirs };
			}
			if ((tok === "-m" || tok === "--module") && idx + 1 < args.length) {
				return { rest: ["python3", "-m", String(args[idx + 1]), ...args.slice(idx + 2)], chdirs: peeledChdirs };
			}
			if (tok.startsWith("--module=")) {
				const target = tok.slice("--module=".length);
				if (target) return { rest: ["python3", "-m", target, ...args.slice(idx + 1)], chdirs: peeledChdirs };
			}
			if (tok.startsWith("-m") && tok.length > 2) {
				return { rest: ["python3", "-m", tok.slice(2), ...args.slice(idx + 1)], chdirs: peeledChdirs };
			}
		}
		if (runValOpts.has(tok) && idx + 1 < args.length) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	const rest = args.slice(idx);
	if (rest.length === 0) return null;
	if (head === "hatch" && !/^[A-Za-z]:[\\/]/.test(String(rest[0] || "")) && /^[A-Za-z0-9._+-]+:(.+)$/.test(String(rest[0] || ""))) {
		const m = String(rest[0]).match(/^[A-Za-z0-9._+-]+:(.+)$/);
		if (m && m[1]) rest[0] = m[1];
	}
	if (head === "uv" && /\.pyw?$/i.test(String(rest[0] || ""))) {
		return { rest: ["python3", ...rest], chdirs: peeledChdirs };
	}
	return { rest, chdirs: peeledChdirs };
}

const NPM_KNOWN_BOOL_FLAGS = new Set([
	"-y", "--yes", "--no", "-q", "--quiet", "-s", "--silent", "--verbose", "--timing",
	"-ws", "--workspaces", "--include-workspace-root", "--workspaces-update",
	"--ignore-scripts", "--offline", "--prefer-offline", "--prefer-online",
	"--dry-run", "--json", "--parseable", "--long", "-l",
	"--global", "-g", "--no-save", "--save", "--save-dev", "-D", "--save-prod", "-P",
	"--save-optional", "-O", "--save-exact", "-E", "--save-peer", "--save-bundle", "-B",
	"--force", "-f", "--foreground-scripts", "--legacy-peer-deps", "--strict-peer-deps",
	"--audit", "--fund", "--progress", "--unicode", "--color", "--if-present",
	"--install-links", "--package-lock", "--package-lock-only", "--shrinkwrap",
	"--strict-ssl", "--update-notifier", "--usage", "--all", "-a", "--bun",
	"--prefer-dedupe", "--global-style", "--legacy-bundling", "--bin-links",
	"--rebuild-bundle", "--read-only", "--engine-strict", "--frozen-lockfile",
	"--production", "--prod", "--dev", "--optional", "--peer", "--ignore-existing",
	"--help", "-h", "--version", "-v", "-d", "-dd", "-ddd",
]);
const NPM_KNOWN_VALUE_FLAGS = new Set([
	"-w", "-p", "-F", "-C",
	"--package", "--workspace", "--prefix", "--cache", "--userconfig", "--globalconfig",
	"--registry", "--tag", "--loglevel", "--shell", "--script-shell", "--omit", "--include",
	"--only", "--also",
	"--scope", "--otp", "--location", "--cpu", "--os", "--libc", "--fetch-retries",
	"--fetch-timeout", "--maxsockets", "--network-timeout", "--proxy", "--https-proxy",
	"--noproxy", "--ca", "--cafile", "--cert", "--key", "--local-address", "--umask",
	"--node-options", "--before", "--install-strategy", "--audit-level", "--cache-max",
	"--cache-min", "--viewer", "--editor", "--browser", "--init-module", "--cwd", "--dir",
	"--filter",
]);
const NPM_INTERP_HEAD_RE = /^(?:py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i;
const NPM_NON_VALUE_HEAD_RE = /^(?:x|py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|tsx|ts-node(?:-esm)?|bash|sh|zsh|dash|ksh|fish|ash|pwsh|powershell|git|env|sudo|su|doas|npx|npm|pnpm|pnpx|yarn|bunx|uv|uvx|pip|pipx|poetry|pipenv|cargo|go|make|just|ansible|ansible-playbook|exec|command|nohup|timeout|nice|setsid|tmux|screen|xargs|find|rm|shred|unlink|rmdir|truncate|mv|cp|chmod|chown|curl|wget|ssh|ssh-keygen|scp|rsync|tar|sed|awk|tee|dd|ln|mkdir|touch|cat|echo|printf|agy|claude|codex|opencode|pi|muse|gemini|goose|droid|grok|qwen|aider|cursor-agent|crush|kimi|gh|kubectl|gcloud|az|aws|vercel|wrangler|fly|flyctl|firebase|netlify|heroku|render|terraform|docker|podman|helm|railway|supabase|pulumi|serverless|sls|systemctl|service|crontab|at|batch)(?:\.exe)?$/i;
function isNpmValueFlag(tok, nextTok) {
	if (nextTok === undefined) return false;
	if (/^(?:-w|-p|-F|-C)$/.test(tok) || /^-(?!-)[A-Za-z]*p$/.test(tok)) return true;
	if (tok.startsWith("--") && !tok.includes("=")) {
		const nextStr = String(nextTok);
		if (tok === "--color") return /^(?:always|true|false)$/i.test(nextStr);
		if (NPM_KNOWN_BOOL_FLAGS.has(tok) || tok.startsWith("--no-")) return false;
		if (nextStr.startsWith("-")) return false;
		if (NPM_KNOWN_VALUE_FLAGS.has(tok)) return true;
		if (nextStr.includes("/") || nextStr.includes("\\")) return false;
		const nextBase = path.basename(nextStr).toLowerCase();
		if (NPM_NON_VALUE_HEAD_RE.test(nextBase)) return false;
		return true;
	}
	return false;
}
const PNPM_YARN_KNOWN_BOOL_FLAGS = new Set([
	"-r", "--recursive", "-w", "--workspace-root", "-s", "--silent", "-q", "--quiet",
	"--verbose", "--offline", "--prefer-offline", "--frozen-lockfile",
	"--ignore-scripts", "--ignore-engines", "--ignore-platform", "--ignore-optional",
	"--non-interactive", "--json", "--color", "--emoji", "--flat", "--force", "--har",
	"--link-duplicates", "--production", "--prod", "--dev", "--optional",
	"--shamefully-hoist", "--strict-peer-dependencies", "--use-stderr", "--stream",
	"--aggregate-output", "--parallel", "--shell-mode", "-c", "-y", "--yes",
	"--help", "-h", "--version", "-v",
]);
const PNPM_YARN_KNOWN_VALUE_FLAGS = new Set([
	"-F", "--filter", "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern",
	"-p", "--package", "--shell", "--store-dir", "--modules-folder", "--cache-folder",
	"--global-folder", "--global-dir", "--global-bin-dir", "--virtual-store-dir",
	"--state-dir", "--cache-dir", "--config", "--reporter", "--loglevel", "--registry",
	"--network-timeout", "--network-concurrency", "--mutex", "--proxy", "--https-proxy",
	"--cafile", "--workspace-concurrency", "--prefix", "--cache", "--userconfig", "--tag",
]);
function isPnpmYarnValueFlag(tok, nextTok, beforeSubcmd) {
	if (nextTok === undefined) return false;
	const nextStr = String(nextTok);
	if (nextStr.startsWith("-")) return false;
	if (beforeSubcmd && /^(?:exec|dlx|run)$/.test(nextStr)) return false;
	if (/^(?:-F|-p)$/.test(tok)) return true;
	if (tok.startsWith("--") && !tok.includes("=")) {
		if (PNPM_YARN_KNOWN_BOOL_FLAGS.has(tok) || tok.startsWith("--no-")) return false;
		if (PNPM_YARN_KNOWN_VALUE_FLAGS.has(tok)) return true;
		if (!beforeSubcmd) {
			if (nextStr.includes("/") || nextStr.includes("\\")) return false;
			const nextBase = path.basename(nextStr).toLowerCase();
			if (NPM_NON_VALUE_HEAD_RE.test(nextBase)) return false;
		}
		return true;
	}
	return false;
}
function parsePnpmYarnRunner(tokens, startIdx, allowRun = false) {
	const chdirs = [];
	let shellMode = false;
	let idx = startIdx;
	while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
		const tok = String(tokens[idx] || "");
		if (tok === "--") return { isExec: false, nextIdx: idx, chdirs, shellCmd: null };
		if ((tok === "-C" || tok === "--dir" || tok === "--cwd") && idx + 1 < tokens.length) {
			chdirs.push(String(tokens[idx + 1]));
			idx += 2;
			continue;
		}
		if (tok.startsWith("--dir=") || tok.startsWith("--cwd=")) {
			chdirs.push(tok.slice(tok.indexOf("=") + 1));
			idx += 1;
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			chdirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (tok === "-c" || tok === "--shell-mode" || tok === "--shell-mode=true" || /^-(?!-)[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
			shellMode = true;
			idx += 1;
			continue;
		}
		if (tok === "--no-shell-mode" || tok === "--shell-mode=false") {
			shellMode = false;
			idx += 1;
			continue;
		}
		if (isPnpmYarnValueFlag(tok, tokens[idx + 1], true)) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	if (idx >= tokens.length) return { isExec: false, nextIdx: idx, chdirs, shellCmd: null };
	const sub = String(tokens[idx] || "");
	const isExecSub = sub === "exec" || sub === "dlx" || (allowRun && sub === "run");
	if (!isExecSub) return { isExec: false, nextIdx: idx, chdirs, shellCmd: null };
	idx += 1;
	while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
		const tok = String(tokens[idx] || "");
		if (tok === "--") { idx += 1; break; }
		if ((tok === "-C" || tok === "--dir" || tok === "--cwd") && idx + 1 < tokens.length) {
			chdirs.push(String(tokens[idx + 1]));
			idx += 2;
			continue;
		}
		if (tok.startsWith("--dir=") || tok.startsWith("--cwd=")) {
			chdirs.push(tok.slice(tok.indexOf("=") + 1));
			idx += 1;
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			chdirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (sub === "exec" && (tok === "-c" || tok === "--shell-mode" || tok === "--shell-mode=true" || /^-(?!-)[A-Za-z]*c[A-Za-z]*$/.test(tok))) {
			shellMode = true;
			idx += 1;
			continue;
		}
		if (sub === "exec" && (tok === "--no-shell-mode" || tok === "--shell-mode=false")) {
			shellMode = false;
			idx += 1;
			continue;
		}
		if (isPnpmYarnValueFlag(tok, tokens[idx + 1], false)) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	const shellCmd = (sub === "exec" && shellMode && idx < tokens.length)
		? tokens.slice(idx).map((t) => String(t)).join(" ")
		: null;
	return { isExec: true, nextIdx: idx, chdirs, sub, shellCmd };
}
function scanNpmFlagLoop(tokens, startIdx) {
	let idx = startIdx;
	let callCmd = null;
	let sawDashDash = false;
	let sawPackageFlag = false;
	while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
		const tok = String(tokens[idx] || "");
		if (tok === "--") { idx += 1; sawDashDash = true; break; }
		if (tok === "-p" || tok === "--package" || tok.startsWith("--package=") || /^-(?!-)[A-Za-z]*p$/.test(tok)) {
			sawPackageFlag = true;
		}
		if ((tok === "-c" || tok === "--call" || /^-(?!-)[A-Za-z]*c$/.test(tok)) && idx + 1 < tokens.length) {
			callCmd = String(tokens[idx + 1] || "");
			idx += 2;
			continue;
		}
		if (tok.startsWith("--call=")) {
			callCmd = tok.slice("--call=".length);
			idx += 1;
			continue;
		}
		const eqCall = /^-(?!-)[A-Za-z]*c=([\s\S]*)$/.exec(tok);
		if (eqCall) {
			callCmd = eqCall[1];
			idx += 1;
			continue;
		}
		if (isNpmValueFlag(tok, tokens[idx + 1])) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	return { idx, callCmd, sawDashDash, sawPackageFlag };
}
function scanNpmPreDashDashCall(tokens, startIdx) {
	if (startIdx < tokens.length) {
		const firstBase = path.basename(String(tokens[startIdx] || "")).toLowerCase();
		if (NPM_INTERP_HEAD_RE.test(firstBase)) return null;
	}
	for (let k = startIdx; k < tokens.length; k++) {
		const tok = String(tokens[k] || "");
		if (tok === "--") break;
		if ((tok === "-c" || tok === "--call" || /^-(?!-)[A-Za-z]*c$/.test(tok)) && k + 1 < tokens.length) {
			return String(tokens[k + 1] || "");
		}
		if (tok.startsWith("--call=")) return tok.slice("--call=".length);
		const eqCall = /^-(?!-)[A-Za-z]*c=([\s\S]*)$/.exec(tok);
		if (eqCall) return eqCall[1];
		if (isNpmValueFlag(tok, tokens[k + 1])) { k += 1; continue; }
	}
	return null;
}
function parseNpmRunner(tokens, startIdx, isNpm) {
	const first = scanNpmFlagLoop(tokens, startIdx);
	let callCmd = first.callCmd;
	if (!isNpm) {
		if (callCmd === null && !first.sawDashDash && first.sawPackageFlag) callCmd = scanNpmPreDashDashCall(tokens, first.idx);
		return { isExec: true, nextIdx: first.idx, callCmd };
	}
	if (first.sawDashDash || first.idx >= tokens.length) return { isExec: false, nextIdx: first.idx, callCmd: null };
	const sub = String(tokens[first.idx] || "");
	if (sub !== "exec" && sub !== "x") return { isExec: false, nextIdx: first.idx, callCmd: null };
	const second = scanNpmFlagLoop(tokens, first.idx + 1);
	if (second.callCmd !== null) callCmd = second.callCmd;
	if (callCmd === null && !second.sawDashDash && (first.sawPackageFlag || second.sawPackageFlag)) callCmd = scanNpmPreDashDashCall(tokens, second.idx);
	return { isExec: true, nextIdx: second.idx, callCmd };
}

function peelPackageRunner(head, args) {
	const peeledChdirs = [];
	let idx = 0;
	if (head === "npx" || head === "bunx" || head === "pnpx" || head === "npm") {
		const parsed = parseNpmRunner(args, 0, head === "npm");
		if (!parsed.isExec) return null;
		if (parsed.callCmd !== null) return { rest: ["sh", "-c", parsed.callCmd], chdirs: peeledChdirs };
		if (parsed.nextIdx >= args.length || String(args[parsed.nextIdx] || "").startsWith("@")) return null;
		return { rest: args.slice(parsed.nextIdx), chdirs: peeledChdirs };
	}
	if (head === "pnpm" || head === "yarn") {
		const parsed = parsePnpmYarnRunner(args, 0, false);
		if (!parsed.isExec) return null;
		if (parsed.shellCmd !== null) return { rest: ["sh", "-c", parsed.shellCmd], chdirs: parsed.chdirs };
		if (parsed.nextIdx >= args.length || String(args[parsed.nextIdx] || "").startsWith("@")) return null;
		return { rest: args.slice(parsed.nextIdx), chdirs: parsed.chdirs };
	}
	if (head === "pipenv") {
		while (idx < args.length && String(args[idx] || "").startsWith("-")) {
			const tok = String(args[idx] || "");
			if (tok === "--") return null;
			if (tok === "--python" && idx + 1 < args.length) { idx += 2; continue; }
			idx += 1;
		}
		if (idx >= args.length || args[idx] !== "run") return null;
		idx += 1;
		while (idx < args.length && String(args[idx] || "").startsWith("-")) {
			const tok = String(args[idx] || "");
			if (tok === "--") { idx += 1; break; }
			idx += 1;
		}
		if (idx >= args.length || String(args[idx] || "").startsWith("@")) return null;
		return { rest: args.slice(idx), chdirs: peeledChdirs };
	}
	return null;
}

function relocateLeadingRedirections(tokens) {
	if (!Array.isArray(tokens) || tokens.length < 2) return tokens;
	const leading = [];
	let idx = 0;
	while (idx < tokens.length) {
		const tok = String(tokens[idx] || "");
		if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(tok)) {
			leading.push(tokens[idx]);
			if (idx + 1 < tokens.length) {
				leading.push(tokens[idx + 1]);
				idx += 2;
			} else {
				idx += 1;
			}
			continue;
		}
		if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<).+$/.test(tok)) {
			leading.push(tokens[idx]);
			idx += 1;
			continue;
		}
		break;
	}
	if (!leading.length || idx >= tokens.length) return tokens;
	return [...tokens.slice(idx), ...leading];
}

function unwrapStatement(tokens, peeledHeads = null, chdirs = null, envAssignments = null, meta = null) {
	let rest = cleanStatementTokens(tokens);
	let bareScript = false;
	for (let depth = 0; depth < 8 && rest.length; depth += 1) {
		rest = cleanStatementTokens(rest);
		const leadingRedirs = [];
		while (rest.length) {
			if (ASSIGNMENT.test(rest[0])) {
				const assignment = rest.shift();
				if (Array.isArray(envAssignments)) envAssignments.push(assignment);
				continue;
			}
			const tok0 = String(rest[0] || "");
			if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(tok0)) {
				leadingRedirs.push(rest.shift());
				if (rest.length) leadingRedirs.push(rest.shift());
				continue;
			}
			if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<).+$/.test(tok0)) {
				leadingRedirs.push(rest.shift());
				continue;
			}
			break;
		}
		if (leadingRedirs.length) rest.push(...leadingRedirs);
		if (!rest.length) break;
		const head = commandHead(rest[0]);
		if (!WRAPPER_HEADS.has(head)) break;
		if (head === "uv" || head === "uvx" || head === "poetry" || head === "pipenv" || head === "pdm" || head === "hatch" || head === "rye") {
			const peeled = peelUvOrPoetryRun(head, rest.slice(1));
			if (!peeled) { bareScript = true; break; }
			if (Array.isArray(peeledHeads)) peeledHeads.push(head);
			if (Array.isArray(chdirs)) chdirs.push(...peeled.chdirs);
			rest = peeled.rest;
			continue;
		}
		if (head === "npx" || head === "bunx" || head === "pnpx" || head === "pnpm" || head === "yarn" || head === "pipenv" || head === "npm") {
			const peeled = peelPackageRunner(head, rest.slice(1));
			if (!peeled) { bareScript = true; break; }
			if (Array.isArray(peeledHeads)) peeledHeads.push(head);
			if (Array.isArray(chdirs)) chdirs.push(...peeled.chdirs);
			rest = peeled.rest;
			continue;
		}
		const savedWrapperTokens = head === "script" ? rest.slice() : null;
		const scriptPrePositionals = [];
		const wrapperOutputsLen = (meta && Array.isArray(meta.wrapperOutputs)) ? meta.wrapperOutputs.length : 0;
		if (Array.isArray(peeledHeads)) peeledHeads.push(head);
		rest.shift();
		let flockCommandHandled = false;
		let scriptCommandHandled = false;
		let watchExec = false;
		if (head === "script") {
			const scriptLogFlags = new Set(["-O", "-I", "-B", "-T", "--log-out", "--log-in", "--log-io", "--log-timing"]);
			const pushScriptOut = (outTarget) => {
				if (outTarget && outTarget !== "/dev/null" && meta && Array.isArray(meta.wrapperOutputs)) {
					meta.wrapperOutputs.push({ target: outTarget, chdirs: Array.isArray(chdirs) ? [...chdirs] : [] });
				}
			};
			const scriptCmdArgs = [];
			let afterDash = false;
			while (rest.length) {
				const tok = rest.shift();
				if (!afterDash && tok === "--") { afterDash = true; continue; }
				if (!afterDash && tok.startsWith("-") && tok !== "-") {
					const eqIdx = tok.indexOf("=");
					if (eqIdx > 0 && (scriptLogFlags.has(tok.slice(0, eqIdx)) || tok.slice(0, eqIdx) === "--timing")) {
						pushScriptOut(tok.slice(eqIdx + 1));
						continue;
					}
					if (tok === "-t" || tok === "--timing") continue;
					if (tok === "-o" || tok === "--output-limit" || tok === "-m" || tok === "--logging-format" || tok === "-E" || tok === "--echo") {
						if (rest.length) rest.shift();
						continue;
					}
					if (/^--(?:output-limit|logging-format|echo)=/.test(tok)) continue;
					if (scriptLogFlags.has(tok)) {
						pushScriptOut(rest.shift());
						continue;
					}
					if (tok === "--command") {
						const v = rest.length ? rest.shift() : "";
						if (v) scriptCmdArgs.push(v);
						continue;
					}
					if (tok.startsWith("--command=")) {
						const v = tok.slice("--command=".length);
						if (v) scriptCmdArgs.push(v);
						continue;
					}
					if (!tok.startsWith("--") && tok.length > 1) {
						for (let pos = 1; pos < tok.length; pos += 1) {
							const ch = tok[pos];
							if (ch === "c") {
								const attached = tok.slice(pos + 1);
								const v = attached || (rest.length ? rest.shift() : "");
								if (v) scriptCmdArgs.push(v);
								break;
							}
							if ("OBTI".includes(ch)) {
								const attached = tok.slice(pos + 1);
								pushScriptOut(attached || (rest.length ? rest.shift() : ""));
								break;
							}
							if (ch === "t") {
								pushScriptOut(tok.slice(pos + 1));
								break;
							}
							if ("Eom".includes(ch)) {
								if (pos + 1 >= tok.length && rest.length) rest.shift();
								break;
							}
						}
					}
					continue;
				}
				scriptPrePositionals.push(tok);
			}
			if (scriptCmdArgs.length > 0) {
				scriptCommandHandled = true;
				for (const prePos of scriptPrePositionals) pushScriptOut(prePos);
				if (meta && Array.isArray(meta.subCommands)) {
					for (const cmdArg of scriptCmdArgs) meta.subCommands.push(cmdArg);
					rest = [];
				} else {
					rest = shellTokens(scriptCmdArgs[scriptCmdArgs.length - 1]);
				}
			}
		}
		while (head !== "script" && rest.length && (rest[0].startsWith("-") || ASSIGNMENT.test(rest[0]))) {
			const flag = rest.shift();
			if (flag === "--") break;
			if (ASSIGNMENT.test(flag)) {
				if (Array.isArray(envAssignments)) envAssignments.push(flag);
				continue;
			}
			if (head === "watch" && (flag === "-x" || flag === "--exec" || /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(flag))) {
				watchExec = true;
				continue;
			}
			if (head === "time") {
				if ((flag === "-o" || flag === "--output" || /^-(?!-)[A-Za-np-z]*o$/.test(flag)) && rest.length) {
					const outTarget = rest.shift();
					if (outTarget && outTarget !== "/dev/null" && meta && Array.isArray(meta.wrapperOutputs)) {
						meta.wrapperOutputs.push({ target: outTarget, chdirs: Array.isArray(chdirs) ? [...chdirs] : [] });
					}
					continue;
				}
				if (flag.startsWith("--output=")) {
					const outTarget = flag.slice("--output=".length);
					if (outTarget && outTarget !== "/dev/null" && meta && Array.isArray(meta.wrapperOutputs)) {
						meta.wrapperOutputs.push({ target: outTarget, chdirs: Array.isArray(chdirs) ? [...chdirs] : [] });
					}
					continue;
				}
				const timeBundledOut = flag.match(/^-(?!-)[A-Za-np-z]*o(.+)$/);
				if (timeBundledOut) {
					const outTarget = timeBundledOut[1];
					if (outTarget && outTarget !== "/dev/null" && meta && Array.isArray(meta.wrapperOutputs)) {
						meta.wrapperOutputs.push({ target: outTarget, chdirs: Array.isArray(chdirs) ? [...chdirs] : [] });
					}
					continue;
				}
				if ((flag === "-f" || flag === "--format" || /^-(?!-)[A-Za-eg-z]*f$/.test(flag)) && rest.length) {
					rest.shift();
					continue;
				}
			}
			if (head === "env") {
				if (flag === "-C" || flag === "--chdir") {
					const dirArg = rest.shift();
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
				if (flag.startsWith("--chdir=")) {
					const dirArg = flag.slice("--chdir=".length);
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
				if (flag.startsWith("-C") && flag.length > 2) {
					if (Array.isArray(chdirs)) chdirs.push(flag.slice(2));
					continue;
				}
				const envSplitMatch = flag.match(/^(?:-(?!-)[A-Za-z0]*?S([\s\S]*)|--split-string(?:=([\s\S]*))?)$/);
				if (envSplitMatch) {
					const inline = envSplitMatch[1] || envSplitMatch[2] || "";
					const splitArg = inline || rest.shift();
					if (splitArg) {
						if (meta && Array.isArray(meta.subCommands) && (splitShellStatements(splitArg).length > 1 || shellRedirectionTargets(splitArg).length > 0)) {
							meta.subCommands.push(splitArg);
						}
						rest.unshift(...shellTokens(splitArg));
					}
					continue;
				}
			}
			if (head === "sudo") {
				if (flag === "-D" || flag === "--chdir") {
					const dirArg = rest.shift();
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
				if (flag.startsWith("--chdir=")) {
					const dirArg = flag.slice("--chdir=".length);
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
				if (!flag.startsWith("--") && flag.length > 1) {
					let handled = false;
					for (let pos = 1; pos < flag.length; pos += 1) {
						const ch = flag[pos];
						if (ch === "D") {
							const dirArg = flag.slice(pos + 1) || rest.shift();
							if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
							handled = true;
							break;
						}
						if (/[ugChprtTUR]/.test(ch)) {
							if (pos + 1 >= flag.length && rest.length) rest.shift();
							handled = true;
							break;
						}
					}
					if (handled) continue;
				}
			}
			if (head === "doas") {
				if (!flag.startsWith("--") && flag.length > 1) {
					let handled = false;
					for (let pos = 1; pos < flag.length; pos += 1) {
						const ch = flag[pos];
						if (ch === "u" || ch === "C") {
							if (pos + 1 >= flag.length && rest.length) rest.shift();
							handled = true;
							break;
						}
					}
					if (handled) continue;
				}
			}
			if (head === "systemd-run") {
				if (flag === "-E" || flag === "--setenv") {
					const envArg = rest.shift();
					if (envArg && Array.isArray(envAssignments)) envAssignments.push(envArg);
					continue;
				}
				if (flag.startsWith("--setenv=")) {
					const envArg = flag.slice("--setenv=".length);
					if (envArg && Array.isArray(envAssignments)) envAssignments.push(envArg);
					continue;
				}
				if (flag === "--working-directory") {
					const dirArg = rest.shift();
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
				if (flag.startsWith("--working-directory=")) {
					const dirArg = flag.slice("--working-directory=".length);
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
			}
			if (head === "flock") {
				const flockShortCmd = flag.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (flockShortCmd || flag === "--command") {
					const cmdArg = (flockShortCmd && flockShortCmd[1]) ? flockShortCmd[1] : rest.shift();
					if (cmdArg) {
						if (meta && Array.isArray(meta.subCommands)) {
							meta.subCommands.push(cmdArg);
							rest = [];
						} else {
							rest = shellTokens(cmdArg);
						}
						flockCommandHandled = true;
					}
					break;
				}
				if (flag.startsWith("--command=")) {
					const cmdArg = flag.slice("--command=".length);
					if (cmdArg) {
						if (meta && Array.isArray(meta.subCommands)) {
							meta.subCommands.push(cmdArg);
							rest = [];
						} else {
							rest = shellTokens(cmdArg);
						}
						flockCommandHandled = true;
					}
					break;
				}
			}
			if (head === "daemonize") {
				if (flag === "-E" && rest.length) {
					const envArg = rest.shift();
					if (envArg && Array.isArray(envAssignments)) envAssignments.push(envArg);
					continue;
				}
				if (flag.startsWith("-E") && flag.length > 2) {
					if (Array.isArray(envAssignments)) envAssignments.push(flag.slice(2));
					continue;
				}
				if (flag === "-c" && rest.length) {
					const dirArg = rest.shift();
					if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
					continue;
				}
				if ((flag === "-o" || flag === "-e" || flag === "-l" || flag === "-p") && rest.length) {
					const outTarget = rest.shift();
					if (outTarget && outTarget !== "/dev/null" && meta && Array.isArray(meta.wrapperOutputs)) {
						meta.wrapperOutputs.push({ target: outTarget, chdirs: Array.isArray(chdirs) ? [...chdirs] : [] });
					}
					continue;
				}
				const dOutM = flag.match(/^-[oelp](.+)$/);
				if (dOutM) {
					const outTarget = dOutM[1];
					if (outTarget && outTarget !== "/dev/null" && meta && Array.isArray(meta.wrapperOutputs)) {
						meta.wrapperOutputs.push({ target: outTarget, chdirs: Array.isArray(chdirs) ? [...chdirs] : [] });
					}
					continue;
				}
			}
			if (head === "start-stop-daemon") {
				let execBin = "";
				let startasBin = "";
				let tail = [];
				const allFlags = [flag, ...rest];
				for (let k = 0; k < allFlags.length; k++) {
					const fl = allFlags[k];
					if (fl === "--") { tail = allFlags.slice(k + 1); break; }
					if (fl === "--exec" && k + 1 < allFlags.length) { execBin = allFlags[++k]; continue; }
					if (fl.startsWith("--exec=")) { execBin = fl.slice("--exec=".length); continue; }
					if (fl === "--startas" && k + 1 < allFlags.length) { startasBin = allFlags[++k]; continue; }
					if (fl.startsWith("--startas=")) { startasBin = fl.slice("--startas=".length); continue; }
					if (fl === "--chdir" && k + 1 < allFlags.length) {
						const dirArg = allFlags[++k];
						if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
						continue;
					}
					if (fl.startsWith("--chdir=")) {
						const dirArg = fl.slice("--chdir=".length);
						if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
						continue;
					}
					if (fl.startsWith("--") && wrapperFlagTakesValue("start-stop-daemon", fl) && k + 1 < allFlags.length) { k++; continue; }
					if (fl.startsWith("--")) continue;
					if (fl.startsWith("-") && fl.length > 1) {
						for (let j = 1; j < fl.length; j++) {
							const ch = fl[j];
							if (ch === "x") { execBin = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < allFlags.length ? allFlags[++k] : ""); break; }
							if (ch === "a") { startasBin = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < allFlags.length ? allFlags[++k] : ""); break; }
							if (ch === "d") {
								const dirArg = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < allFlags.length ? allFlags[++k] : "");
								if (dirArg && Array.isArray(chdirs)) chdirs.push(dirArg);
								break;
							}
							if (/[pnugcrNPIkOsR]/.test(ch)) {
								if (j + 1 >= fl.length && k + 1 < allFlags.length) k++;
								break;
							}
						}
					}
				}
				const primaryBin = startasBin || execBin;
				if (execBin && startasBin && execBin !== startasBin && meta && Array.isArray(meta.subCommands)) {
					meta.subCommands.push([execBin, ...tail].map((tok) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(tok) ? tok : `'${String(tok).replace(/'/g, `'\\''`)}'`)).join(" "));
				}
				rest = primaryBin ? [primaryBin, ...tail] : tail;
				break;
			}
			if (head === "taskset") {
				if (flag === "-c" || flag === "--cpu-list") {
					if (rest.length) rest.shift();
					flockCommandHandled = true; // mark cpu-list seen so we don't also shift positional mask
					continue;
				}
				if (flag.startsWith("--cpu-list=")) {
					flockCommandHandled = true;
					continue;
				}
				const tasksetShortC = flag.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (tasksetShortC) {
					if (!tasksetShortC[1] && rest.length) rest.shift();
					flockCommandHandled = true;
					continue;
				}
			}
			if (wrapperFlagTakesValue(head, flag) && rest.length) rest.shift();
		}
		if (head === "script" && !scriptCommandHandled && savedWrapperTokens) {
			// Bare `script <file>` / `script -f <file>` writes a typescript file rather than wrapping a `-c` command.
			// When stdin carries a heredoc (`<<`), here-string (`<<<`), input file (`<`), or pipe,
			// unwrap heredoc/here-string payloads for recursive inspection and fail closed on opaque `< file` / piped stdin.
			const hasHeredoc = Boolean(meta && Array.isArray(meta.heredocs) && meta.heredocs.length > 0);
			const hasUnresolvedHeredoc = !hasHeredoc && savedWrapperTokens.slice(1).some((tok) => /^(?:\d+|&)?<<-?/.test(String(tok || "")) && !/^(?:\d+|&)?<<</.test(String(tok || "")));
			const hasOpaqueStdin = Boolean(meta && meta.isPiped)
				|| hasUnresolvedHeredoc
				|| savedWrapperTokens.slice(1).some((tok) => /^(?:\d+|&)?<(?!<<?)/.test(String(tok || "")));
			const hasHereString = hereStringShellProgram(savedWrapperTokens) !== null;
			const isRedirOp = (tok) => /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(String(tok || ""));
			const isAnyRedir = (tok) => /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(String(tok || ""));
			const stripRedirs = (list) => {
				const out = [];
				for (let idx = 0; idx < list.length; idx += 1) {
					const t = String(list[idx] || "");
					if (isRedirOp(t)) { idx += 1; continue; }
					if (isAnyRedir(t)) continue;
					out.push(t);
				}
				return out;
			};
			const hasExplicitTarget = stripRedirs(scriptPrePositionals).some((p) => p && p !== "/dev/null")
				|| stripRedirs(rest).some((p) => p && p !== "/dev/null")
				|| (meta && Array.isArray(meta.wrapperOutputs) && meta.wrapperOutputs.length > wrapperOutputsLen);
			if (meta && Array.isArray(meta.wrapperOutputs)) meta.wrapperOutputs.length = wrapperOutputsLen;
			rest = savedWrapperTokens;
			if (!hasOpaqueStdin && (hasExplicitTarget || hasHeredoc || hasHereString)) {
				bareScript = true;
			}
			if (hasHeredoc && meta && Array.isArray(meta.subCommands)) {
				for (const hdBody of meta.heredocs) {
					if (String(hdBody || "").trim()) meta.subCommands.push(String(hdBody));
				}
			}
			break;
		}
		if (head === "watch" && !watchExec && rest.length > 0) {
			const joined = rest.join(" ");
			if (meta && Array.isArray(meta.subCommands)) {
				meta.subCommands.push(joined);
				if (rest.length === 1) {
					rest = [];
					break;
				}
			} else {
				rest = shellTokens(joined);
				break;
			}
			// Preserve multiple argv tokens directly so inner quotes (e.g. `watch -n 1 sh -c "fly deploy"`) are also checked.
			continue;
		}
		if (head === "flock" && !flockCommandHandled && rest.length > 1) {
			rest.shift(); // lock file or fd
			while (rest.length && rest[0].startsWith("-")) {
				const flag = rest.shift();
				if (flag === "--") break;
				const flockShortCmd = flag.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (flockShortCmd || flag === "--command") {
					const cmdArg = (flockShortCmd && flockShortCmd[1]) ? flockShortCmd[1] : rest.shift();
					if (cmdArg) {
						if (meta && Array.isArray(meta.subCommands)) {
							meta.subCommands.push(cmdArg);
							rest = [];
						} else {
							rest = shellTokens(cmdArg);
						}
					}
					break;
				}
				if (flag.startsWith("--command=")) {
					const cmdArg = flag.slice("--command=".length);
					if (cmdArg) {
						if (meta && Array.isArray(meta.subCommands)) {
							meta.subCommands.push(cmdArg);
							rest = [];
						} else {
							rest = shellTokens(cmdArg);
						}
					}
					break;
				}
				if (wrapperFlagTakesValue(head, flag) && rest.length) rest.shift();
			}
		}
		if (head === "taskset" && !flockCommandHandled && rest.length > 1) rest.shift();
		if (head === "timeout" && rest.length && /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)[smhd]?|inf(?:inity)?)$/i.test(rest[0])) rest.shift();
		if (head === "nice" && rest.length && /^[+-]\d+$/.test(rest[0])) rest.shift();
		if (head === "chrt" && rest.length && /^-?\d+(?:\.\d+)?[smhd]?$/i.test(rest[0])) rest.shift();
		if (head === "ionice" && rest.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(rest[0])) rest.shift();
	}
	const finalTokens = cleanStatementTokens(rest);
	if (meta && finalTokens.length > 0 && !bareScript && (WRAPPER_HEADS.has(commandHead(finalTokens[0])) || ASSIGNMENT.test(finalTokens[0]))) {
		meta.unresolved = true;
	}
	return finalTokens;
}

function shellReadsStdin(raw, tokens) {
	tokens = relocateLeadingRedirections(tokens);
	if (!tokens.length) return false;
	const head = commandHead(tokens[0]);
	if (!SHELL_INTERPRETERS.has(head) && head !== "at" && head !== "batch") return false;
	if (inlineShellProgram(tokens) !== null || hereStringShellProgram(tokens) !== null) return false;
	// `source <file>` / `. <file>` / `at ...` / `batch ...` execute arbitrary shell code from
	// stdin or a file that cannot be statically verified here — fail closed unless
	// a here-string payload was already extracted above for recursive inspection.
	if (head === "source" || head === "." || head === "at" || head === "batch") return true;
	// Heredoc attached to shell interpreter (e.g., `bash <<'EOF'`, `rbash <<-EOF`)
	if (/(?:^|[\s\d])<<-?\s*\S/.test(String(raw || ""))) return true;
	let hasScriptArg = false;
	for (let index = 1; index < tokens.length; index += 1) {
		const tok = String(tokens[index] || "");
		if (!tok) continue;
		if (tok === "--") {
			if (index + 1 < tokens.length) {
				const next = String(tokens[index + 1] || "");
				if (next === "-" || next === "/dev/stdin" || /^\/(?:dev\/fd|proc\/(?:self|thread-self)\/fd)\/0$/.test(next)) return true;
				hasScriptArg = true;
			}
			break;
		}
		if (tok === "-" || tok === "/dev/stdin" || /^\/(?:dev\/fd|proc\/(?:self|thread-self)\/fd)\/0$/.test(tok)) return true;
		if (/^(?:\d+|&)?(?:<<-|<<|<)/.test(tok)) return true;
		if (/^(?:\d+|&)?(?:>>|>\||>&|<>|>)$/.test(tok)) {
			index += 1;
			continue;
		}
		if (/^(?:\d+|&)?(?:>>|>\||>&|<>|>)/.test(tok)) continue;
		if (tok === "-o" || tok === "+o" || tok === "-O" || tok === "+O" || tok === "--rcfile" || tok === "--init-file") {
			index += 1;
			continue;
		}
		if (tok.startsWith("--")) continue;
		if (/^[-+][A-Za-z]+$/.test(tok)) {
			if (tok[0] === "-" && tok.slice(1).includes("s")) return true;
			if (/[oO]/.test(tok.slice(1))) index += (tok.slice(1).match(/[oO]/g) || []).length;
			continue;
		}
		hasScriptArg = true;
		break;
	}
	return !hasScriptArg;
}

function scriptInterpreterReadsStdin(raw, tokens) {
	tokens = relocateLeadingRedirections(tokens);
	if (!tokens.length) return false;
	const head = commandHead(tokens[0]);
	if (!isScriptInterpreter(head)) return false;
	if (inlineScriptCode(tokens) !== null) return false;
	// Heredoc or here-string attached directly to script interpreter (e.g. `ruby <<EOF`, `python3 <<'EOF'`, `node <<< '...'`)
	if (/(?:^|[\s\d])<<-?\s*\S/.test(String(raw || "")) || /(?:^|[\s\d])<<</.test(String(raw || ""))) return true;
	let hasScriptOrAction = false;
	for (let i = 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "");
		if (!tok) continue;
		if (tok === "--") {
			if (i + 1 < tokens.length) {
				const next = String(tokens[i + 1] || "");
				if (next === "-" || next === "/dev/stdin" || /^\/(?:dev|proc\/(?:self|thread-self))\/fd\/0$/.test(next)) return true;
				hasScriptOrAction = true;
			}
			break;
		}
		if (tok === "-" || tok === "/dev/stdin" || /^\/(?:dev|proc\/(?:self|thread-self))\/fd\/0$/.test(tok)) return true;
		if (/^(?:\d+|&)?(?:<<-|<<<|<<|<)/.test(tok)) return true;
		if (/^(?:\d+|&)?(?:>>|>\||>&|<>|>)$/.test(tok)) { i += 1; continue; }
		if (/^(?:\d+|&)?(?:>>|>\||>&|<>|>)/.test(tok)) continue;
		if (VERSIONED_PYTHON_RE.test(head)) {
			if (/^(?:-V|--version|-h|--help)$/.test(tok)) return false;
		} else if (/^(?:-v|-V|--version|-h|--help|-\?|--check)$/i.test(tok)) {
			return false;
		}
		if (VERSIONED_PYTHON_RE.test(head)) {
			if (tok === "--check-hash-based-pycs") { i += 1; continue; }
			if (tok.startsWith("--")) continue;
			if (tok.startsWith("-") && tok.length > 1) {
				if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(tok)) continue;
				let foundAction = false;
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if (ch === "W" || ch === "X" || ch === "Q") {
						if (pos + 1 >= tok.length) i += 1;
						break;
					}
					if (ch === "m" || ch === "c") {
						foundAction = true;
						break;
					}
				}
				if (foundAction) { hasScriptOrAction = true; break; }
				continue;
			}
			hasScriptOrAction = true;
			break;
		}
		if (/^(?:node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?)$/i.test(head)) {
			if (["-C", "--conditions", "--env-file", "--env-file-if-exists", "--input-type", "--title", "--max-old-space-size", "--config", "-c", "--disable-warning", "--log-level", "-L"].includes(tok)) {
				i += 1;
				continue;
			}
			if (tok.startsWith("-")) continue;
			hasScriptOrAction = true;
			break;
		}
		if (/^ruby(?:\d+(?:\.\d+)*)?$/i.test(head)) {
			if (["-r", "-I", "-C", "-F", "-K", "-E", "-x", "--encoding", "--external-encoding", "--internal-encoding"].includes(tok)) {
				i += 1;
				continue;
			}
			if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
				for (let pos = 1; pos < tok.length; pos += 1) {
					if ("rICFKxE".includes(tok[pos])) {
						if (pos + 1 >= tok.length) i += 1;
						break;
					}
				}
				continue;
			}
			if (tok.startsWith("-")) continue;
			hasScriptOrAction = true;
			break;
		}
		if (/^perl(?:\d+(?:\.\d+)*)?$/i.test(head)) {
			if (["-I", "-F", "-M", "-m"].includes(tok)) {
				i += 1;
				continue;
			}
			if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
				for (let pos = 1; pos < tok.length; pos += 1) {
					if ("IFMm".includes(tok[pos])) {
						if (pos + 1 >= tok.length) i += 1;
						break;
					}
					if ("CDx".includes(tok[pos])) break;
				}
				continue;
			}
			if (tok.startsWith("-")) continue;
			hasScriptOrAction = true;
			break;
		}
		if (/^php(?:\d+(?:\.\d+)*)?$/i.test(head)) {
			if (/^--(?:run|process-begin|process-code|process-end)(?:=|$)/.test(tok)) { hasScriptOrAction = true; break; }
			if (/^--(?:file|process-file)(?:=|$)/.test(tok)) {
				const eqIdx = tok.indexOf("=");
				const target = eqIdx >= 0 ? tok.slice(eqIdx + 1) : (i + 1 < tokens.length ? String(tokens[i + 1] || "") : "");
				if (target === "-" || target === "/dev/stdin" || /^\/(?:dev|proc\/(?:self|thread-self))\/fd\/0$/.test(target)) return true;
				hasScriptOrAction = true;
				break;
			}
			if (/^--(?:php-ini|define|zend-extension|server|docroot)$/.test(tok)) { i += 1; continue; }
			if (tok.startsWith("--")) continue;
			if (tok.startsWith("-") && tok.length > 1) {
				let foundAction = false;
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if (ch === "r" || ch === "R" || ch === "E" || ch === "B") {
						foundAction = true;
						break;
					}
					if (ch === "f" || ch === "F") {
						const attached = tok.slice(pos + 1);
						const target = attached || (i + 1 < tokens.length ? String(tokens[i + 1] || "") : "");
						if (target === "-" || target === "/dev/stdin" || /^\/(?:dev|proc\/(?:self|thread-self))\/fd\/0$/.test(target)) return true;
						foundAction = true;
						break;
					}
					if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t") {
						if (pos + 1 >= tok.length) i += 1;
						break;
					}
				}
				if (foundAction) { hasScriptOrAction = true; break; }
				continue;
			}
			hasScriptOrAction = true;
			break;
		}
		if (head === "pwsh" || head === "powershell") {
			const pwshStdinTargets = new Set(["-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0", "/proc/thread-self/fd/0"]);
			const pwshFileSep = tok.match(/^-(?:f|file)[:=](.+)$/i);
			if (pwshFileSep) {
				if (pwshStdinTargets.has(pwshFileSep[1])) return true;
				hasScriptOrAction = true;
				break;
			}
			if (/^-(?:f|file)$/i.test(tok)) {
				if (i + 1 < tokens.length && pwshStdinTargets.has(tokens[i + 1])) return true;
				hasScriptOrAction = true;
				break;
			}
			if (tok.startsWith("-")) continue;
			hasScriptOrAction = true;
			break;
		}
	}
	return !hasScriptOrAction;
}

function inlineShellProgram(tokens) {
	if (!tokens.length || !SHELL_INTERPRETERS.has(commandHead(tokens[0]))) return null;
	const unwrapJoinedEscapedQuotes = (parts) => {
		const joined = parts.join(" ");
		if (parts.length > 1 && ((joined.startsWith('"') && joined.endsWith('"')) || (joined.startsWith("'") && joined.endsWith("'"))) && shellTokens(joined).length === 1) {
			return joined.slice(1, -1);
		}
		return joined;
	};
	for (let index = 1; index < tokens.length; index += 1) {
		const token = String(tokens[index]);
		if (token === "--") break;
		const attached = token.match(/^--(?:command|execute)=(.*)$/);
		if (attached) return unwrapJoinedEscapedQuotes([attached[1], ...tokens.slice(index + 1)]);
		if (/^-[A-Za-z]*c[A-Za-z]*$/.test(token) || token === "--command" || token === "--execute") {
			let start = index + 1;
			while (start < tokens.length && tokens[start] === "--") start += 1;
			if (start >= tokens.length) return null;
			return unwrapJoinedEscapedQuotes(tokens.slice(start));
		}
	}
	return null;
}

function hereStringShellPrograms(tokens) {
	tokens = relocateLeadingRedirections(tokens);
	if (!tokens.length) return [];
	const head = commandHead(tokens[0]);
	if (!SHELL_INTERPRETERS.has(head) && head !== "at" && head !== "batch" && head !== "script") return [];
	const payloads = [];
	for (let index = 1; index < tokens.length; index += 1) {
		const token = String(tokens[index]);
		if (/^\d*<<<$/.test(token) && index + 1 < tokens.length) {
			payloads.push(String(tokens[++index]));
			continue;
		}
		const glued = token.match(/^\d*<<<([\s\S]+)$/);
		if (glued) payloads.push(glued[1]);
	}
	return payloads;
}

function hereStringShellProgram(tokens) {
	const payloads = hereStringShellPrograms(tokens);
	return payloads.length > 0 ? payloads[payloads.length - 1] : null;
}

/**
 * Recursively split a shell command into statements, peel transparent wrappers
 * (`env`, `VAR=1`, `command`, `nice`, `nohup`, `timeout`, `chrt`, `ionice`,
 * `exec`, `builtin`, `time`, `setsid`, `busybox`, `toybox`, `sudo`, `doas`,
 * `flock`, `xargs`, `systemd-run`), and expand inline `sh -c` / `bash -lc`,
 * `sh <<< ...`, `eval ...`, and `$(...)`/backtick substitutions up to bounded
 * depth so mutation/governance/routine checks inspect every effective command.
 */
function collectUnwrappedStatements(command, depth = 0, inheritedChdirs = [], outState = null) {
	const results = [];
	const scopeChdirs = new Map([["", [...inheritedChdirs]]]);
	const scopeDirStacks = new Map([["", outState?.dirStack ? outState.dirStack.map((d) => [...d]) : []]]);
	const scopePrevChdirs = new Map([["", outState?.prevChdirs ? [...outState.prevChdirs] : null]]);
	const chdirsForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopeChdirs.has(key)) return [...scopeChdirs.get(key)];
			const dot = key.lastIndexOf(".");
			if (dot < 0) return [...(scopeChdirs.get("") || [])];
			key = key.slice(0, dot);
		}
	};
	const prevChdirsForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopePrevChdirs.has(key)) {
				const v = scopePrevChdirs.get(key);
				return v ? [...v] : null;
			}
			const dot = key.lastIndexOf(".");
			if (dot < 0) {
				const v = scopePrevChdirs.get("");
				return v ? [...v] : null;
			}
			key = key.slice(0, dot);
		}
	};
	const stackForScope = (scope) => {
		const sKey = String(scope || "");
		if (scopeDirStacks.has(sKey)) return scopeDirStacks.get(sKey);
		let key = sKey;
		let parentStack = [];
		while (true) {
			const dot = key.lastIndexOf(".");
			if (dot < 0) { parentStack = scopeDirStacks.get("") || []; break; }
			key = key.slice(0, dot);
			if (scopeDirStacks.has(key)) { parentStack = scopeDirStacks.get(key); break; }
		}
		const copy = parentStack.map((d) => [...d]);
		scopeDirStacks.set(sKey, copy);
		return copy;
	};
	const stmts = splitShellStatementsDetailed(command);
	{
		const { applyCompoundIsolationScopes } = require("../../.agents/hooks/core/pipe-payload-helpers.cjs");
		applyCompoundIsolationScopes(stmts, {
			getTokens: (s) => shellTokens(s.raw),
			isPipedIn: (idx) => Boolean(stmts[idx]?.piped),
			isPipedOutOrBg: (idx) => Boolean(stmts[idx + 1]?.piped || stmts[idx]?.background),
			getScope: (s) => s.scope || "",
			setScope: (s, sc) => { s.scope = sc; },
		});
	}
	for (let stmtIdx = 0; stmtIdx < stmts.length; stmtIdx += 1) {
		const stmt = stmts[stmtIdx];
		const stmtScope = String(stmt.scope || "");
		const inPipelineOrBg = Boolean(stmt.piped || stmts[stmtIdx + 1]?.piped || stmt.background);
		const currentChdirs = chdirsForScope(stmtScope);
		const raw = stmt.raw;
		const wrapperHeads = [];
		const localChdirs = [];
		const envAssignments = [];
		const unwrapMeta = { unresolved: false, subCommands: [], wrapperOutputs: [], isPiped: stmt.piped, heredocs: stmt.heredocs };
		const tokens = unwrapStatement(shellTokens(raw), wrapperHeads, localChdirs, envAssignments, unwrapMeta);
		const chdirs = [...currentChdirs, ...localChdirs];
		const redirChdirs = [...currentChdirs];
		const chdir = chdirs.length ? applyChdirs(".", chdirs) : null;
		const unwrapped = tokens.join(" ");
		const head = tokens.length > 0 ? commandHead(tokens[0]) : "";
		const subs = extractCommandSubstitutions(raw);
		const program = tokens.length > 0 ? inlineShellProgram(tokens) : null;
		const herePrograms = tokens.length > 0 ? hereStringShellPrograms(tokens) : [];
		const evalBody = (tokens.length > 0 && head === "eval" && tokens.length > 1)
			? (tokens[1] === "--" ? tokens.slice(2) : tokens.slice(1)).join(" ").trim()
			: "";
		const xargsMutating = wrapperHeads.includes("xargs") && tokens.length > 0 && (
			MUTATING_HEADS.has(head) || head === "dd" || head === "rsync" || head === "curl" || head === "wget" ||
			head === "git" || isScriptInterpreter(head) || SHELL_INTERPRETERS.has(head)
		);
		const findExecOrWrite = head === "find" && tokens.slice(1).some((tok) =>
			/^(?:-exec|-execdir|-ok|-okdir|-fprint|-fprint0|-fprintf|-fls)$/.test(String(tok || "")),
		);
		const launcherBlocked = tokens.length > 0 && FAIL_CLOSED_LAUNCHERS.has(head);
		const depthExceeded = depth >= 4 && Boolean(subs.length > 0 || program || herePrograms.length > 0 || evalBody || unwrapMeta.subCommands.length > 0);
		const unresolved = unwrapMeta.unresolved || shellReadsStdin(raw, tokens) || scriptInterpreterReadsStdin(raw, tokens) || depthExceeded || xargsMutating || findExecOrWrite || launcherBlocked;
		const wrapperOutputs = unwrapMeta.wrapperOutputs.map((w) => ({
			target: w.target,
			chdirs: [...currentChdirs, ...(w.chdirs || [])],
		}));
		results.push({ raw, tokens, unwrapped, head, wrapperHeads, chdirs, redirChdirs, chdir, envAssignments, unresolved, wrapperOutputs });
		if (depth < 4) {
			for (const sub of subs) {
				results.push(...collectUnwrappedStatements(sub, depth + 1, currentChdirs));
			}
			for (const subCmd of unwrapMeta.subCommands) {
				results.push(...collectUnwrappedStatements(subCmd, depth + 1, chdirs));
			}
			if (program) {
				results.push(...collectUnwrappedStatements(program, depth + 1, chdirs));
			}
			for (const hereProgram of herePrograms) {
				results.push(...collectUnwrappedStatements(hereProgram, depth + 1, chdirs));
			}
			if (evalBody) {
				const evalState = { chdirs: [...currentChdirs], dirStack: stackForScope(stmtScope).map((d) => [...d]), prevChdirs: prevChdirsForScope(stmtScope) };
				results.push(...collectUnwrappedStatements(evalBody, depth + 1, chdirs, evalState));
				if (localChdirs.length === 0 && !inPipelineOrBg) {
					scopeChdirs.set(stmtScope, evalState.chdirs);
					scopeDirStacks.set(stmtScope, evalState.dirStack);
					scopePrevChdirs.set(stmtScope, evalState.prevChdirs);
				}
			}
		}
		if (tokens.length > 0 && localChdirs.length === 0 && !inPipelineOrBg) {
			const head = commandHead(tokens[0]);
			if (head === "cd" || head === "pushd") {
				let target = null;
				let afterDash = false;
				let sawDashTarget = false;
				for (let idx = 1; idx < tokens.length; idx += 1) {
					const tok = String(tokens[idx] || "");
					if (!afterDash && tok === "--") { afterDash = true; continue; }
					if (!afterDash && tok === "-") { sawDashTarget = true; break; }
					if (!afterDash && tok.startsWith("-")) continue;
					target = tok;
					break;
				}
				if (sawDashTarget) {
					const prev = prevChdirsForScope(stmtScope);
					if (prev !== null) {
						if (head === "pushd") stackForScope(stmtScope).push([...currentChdirs]);
						scopePrevChdirs.set(stmtScope, [...currentChdirs]);
						scopeChdirs.set(stmtScope, [...prev]);
					} else {
						if (head === "pushd") stackForScope(stmtScope).push([...currentChdirs]);
						scopePrevChdirs.set(stmtScope, [...currentChdirs]);
						scopeChdirs.set(stmtScope, [...currentChdirs, os.homedir()]);
					}
				} else {
					if (!target && head === "cd") {
						target = os.homedir();
					} else if (target === "~") {
						target = os.homedir();
					} else if (target && (target.startsWith("~/") || target.startsWith("~\\"))) {
						target = path.join(os.homedir(), target.slice(2));
					} else if (target && target.startsWith("~")) {
						target = os.homedir();
					} else if (target && target.includes("$")) {
						target = os.homedir();
					}
					if (target) {
						if (head === "pushd") stackForScope(stmtScope).push([...currentChdirs]);
						scopePrevChdirs.set(stmtScope, [...currentChdirs]);
						scopeChdirs.set(stmtScope, [...currentChdirs, target]);
					}
				}
			} else if (head === "popd") {
				const st = stackForScope(stmtScope);
				if (st.length > 0) {
					scopePrevChdirs.set(stmtScope, [...currentChdirs]);
					scopeChdirs.set(stmtScope, st.pop());
				}
			}
		}
	}
	if (outState) {
		outState.chdirs = chdirsForScope("");
		outState.dirStack = stackForScope("").map((d) => [...d]);
		outState.prevChdirs = prevChdirsForScope("");
	}
	return results;
}

function refusedSubcommandHit(head, rest, refusedSubcommands) {
	const subcommands = refusedSubcommands[head];
	if (!Array.isArray(subcommands)) return false;
	// -C and its value are position flags, not the subcommand.
	const positional = rest.filter((token, index, all) => token !== "-C" && all[index - 1] !== "-C" && !token.startsWith("-"));
	return positional.some((token) => subcommands.includes(token));
}

function refusedStatement(statement, policy) {
	const { refusedHeads, refusedSubcommands, patterns } = policy;
	for (const entry of collectUnwrappedStatements(statement)) {
		const { raw, tokens, unwrapped, wrapperHeads = [], unresolved = false } = entry;
		if (unresolved) return true;
		if (wrapperHeads.some((head) => refusedHeads.has(head))) return true;
		if (!tokens.length) continue;
		if (patterns.some((expression) => expression.test(unwrapped))) return true;
		if (routineMutationRefused(unwrapped)) return true;
		const head = commandHead(tokens[0]);
		if (refusedHeads.has(head)) return true;
		if (refusedSubcommandHit(head, tokens.slice(1), refusedSubcommands)) return true;
		if (HIDDEN_HEAD.test(raw) || ambiguousShellWrapper(raw)) {
			for (let index = 1; index < tokens.length; index += 1) {
				const candidate = commandHead(tokens[index]);
				if (refusedHeads.has(candidate)) return true;
				if (refusedSubcommandHit(candidate, tokens.slice(index + 1), refusedSubcommands)) return true;
				if (routineMutationRefused(tokens.slice(index).join(" "))) return true;
			}
		}
	}
	return false;
}

const SHELL_CONTRACT_REASON = "⛔ [HARNESS] 이 셸 명령은 계약 없이는 실행되지 않는 부류입니다: 되돌리기 어려운 명령(삭제·권한 상승·강제 갱신·배포·외부 전송·공개)이거나 governance·계약 파일을 셸로 고칩니다. 일상 명령(빌드·테스트·설치·commit·다른 모델 런타임 실행)은 계약 없이 통과합니다. 정말 필요하면 계약의 allowed_shell_commands 에 이 명령을 그대로 선언한 뒤 재시도하고, governance 파일은 파일 쓰기 도구로 고치세요.";

/**
 * What an unbound session may change without bootstrapping a contract.
 *
 * The previous carve-out allowed only new files under tmp/ or deliverables/.
 * Measured against a marker-free checkout that left ordinary work — a new
 * document, an edit to an existing file, anything inside a subproject — blocked,
 * which is why every session ended up running with the harness disabled
 * entirely. A guard nobody can work under is not enforcing anything.
 *
 * So ordinary project files are now editable while unbound, and the contract
 * requirement is kept for the operations that are actually dangerous or that
 * could escalate this session's own authority: deletion, entrypoints, and the
 * harness/governance directories.
 */
function unboundOrdinaryMutationAllowed(toolName, toolInput, cwd) {
	if (normalizedToolName(toolName) !== "file-mutation") return false;
	const raw = rawToolName(toolName);
	if (!new Set(["write", "edit", "multiedit", "notebookedit", "apply_patch", "search_replace"]).has(raw)) return false;
	// Deletion is not recoverable from the transcript; it keeps needing a contract.
	if (raw === "apply_patch") {
		const patchText = patchSource(toolInput);
		if (
			/^\*\*\* Delete File:/m.test(patchText) ||
			/^\+\+\+\s+"?\/dev\/null"?(?:\s|$)/m.test(patchText) ||
			/^deleted file mode\b/m.test(patchText)
		) return false;
	}
	const projectRoot = sessionContract.findProjectRoot(cwd);
	const targets = fileMutationTargets(toolInput);
	if (!projectRoot || targets.length === 0) return false;
	return targets.every((filePath) => ordinaryUnboundTarget(filePath, cwd));
}

function ordinaryUnboundTarget(filePath, cwd) {
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!projectRoot || !filePath) return false;
	const raw = String(filePath).replace(/^(?:"|')|(?:"|')$/g, "");
	if (raw.startsWith("~") || raw.includes("$")) return false;
	// A Windows-style absolute path on a POSIX host would be resolved as a
	// relative name inside the project, so it is refused outright. A POSIX
	// absolute path is the ordinary shape every Claude/opencode file tool sends
	// and is judged below by where it resolves — `path.win32.isAbsolute` used to
	// reject it too, which locked every unbound Linux session out of Edit/Write.
	if (path.sep !== "\\" && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw)) return false;
	let target = path.resolve(cwd, raw);
	let ancestor = target;
	while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
	try { target = path.join(fs.realpathSync(ancestor), path.relative(ancestor, target)); } catch { return false; }
	// Compare physical paths, then judge governance on the project-relative
	// path so a symlinked checkout location (/home -> /var/home) still works.
	const physicalRoot = physicalPath(projectRoot);
	if (!sessionContract.inside(physicalRoot, target)) return false;
	target = path.join(projectRoot, path.relative(physicalRoot, target));
	if (entrypointTarget(target, cwd) || stateTarget(target, cwd)) return false;
	return !governedTarget(target, projectRoot);
}

function shellWords(source) {
	return (String(source).match(/"[^"]*"|'[^']*'|[^\s;&|<>]+/g) || [])
		.map((word) => word.replace(/^(?:"|')|(?:"|')$/g, ""));
}

function hasUnquotedShellOperator(command) {
	const text = String(command || "");
	let quote = null;
	let trailingEscape = false;
	for (let index = 0; index < text.length; ) {
		const step = stepShellQuoteState(text, index, quote);
		quote = step.quote;
		if ((step.kind === "unquoted-escape" || step.kind === "quoted-escape") && step.escapedChar === null) {
			trailingEscape = true;
		}
		if (step.kind === "unquoted-char") {
			const character = text[index];
			if (";&|><`".includes(character) || (character === "$" && text[index + 1] === "(")) return true;
		}
		index = step.nextIndex;
	}
	return quote !== null || trailingEscape;
}

function hasShellWordQuoteSplice(command) {
	const text = String(command || "");
	let quote = null;
	let trailingEscape = false;
	for (let index = 0; index < text.length; ) {
		const step = stepShellQuoteState(text, index, quote);
		quote = step.quote;
		if ((step.kind === "unquoted-escape" || step.kind === "quoted-escape") && step.escapedChar === null) {
			trailingEscape = true;
		}
		if (step.kind === "enter-quote") {
			const previous = text[index - 1];
			if (previous && !/[\s=;&|><(]/.test(previous)) return true;
		} else if (step.kind === "exit-quote") {
			const next = text[step.nextIndex];
			if (next && !/[\s;&|><)]/.test(next)) return true;
		}
		index = step.nextIndex;
	}
	return quote !== null || trailingEscape;
}

function unescapePosixSegment(source) {
	let result = "";
	let quote = null;
	for (let index = 0; index < source.length; ) {
		const prevQuote = quote;
		const step = stepShellQuoteState(source, index, quote);
		quote = step.quote;
		if (step.kind === "line-continuation") {
			// POSIX line continuation (`\<newline>` outside single quotes) is removed completely.
		} else if (step.kind === "unquoted-escape" && step.escapedChar !== null) {
			if ("'\"\\<>|&;#".includes(step.escapedChar)) {
				result += source.slice(index, step.nextIndex);
			} else {
				result += step.escapedChar;
			}
		} else if (step.kind === "quoted-escape" && step.escapedChar !== null) {
			if (prevQuote === '"' && /[$`]/.test(step.escapedChar)) {
				result += step.escapedChar;
			} else {
				result += source.slice(index, step.nextIndex);
			}
		} else {
			result += source.slice(index, step.nextIndex);
		}
		index = step.nextIndex;
	}
	return result;
}

function shellPolicyCommand(command) {
	const source = String(command || "");
	// Backslash is a path separator rather than a word escape in native
	// PowerShell. Apply POSIX backslash unescaping per statement so a leading
	// powershell/pwsh segment does not disable unescaping on subsequent statements.
	let out = "";
	let segStart = 0;
	let quote = null;
	let lastUnescapedRedir = null;
	const pendingHeredocs = [];
	const parenStack = [];
	const flushSegment = (end) => {
		const segment = source.slice(segStart, end);
		if (!segment) return;
		if (/^\s*(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)(?:\s|$)/i.test(segment)) {
			out += segment;
		} else {
			out += unescapePosixSegment(segment);
		}
	};
	for (let index = 0; index < source.length; ) {
		if (!quote && isShellCommentStart(source, index)) {
			flushSegment(index);
			const nl = source.indexOf("\n", index);
			const end = nl < 0 ? source.length : nl;
			out += source.slice(index, end);
			segStart = end;
			index = end;
			lastUnescapedRedir = null;
			continue;
		}
		if (quote !== "'" && source[index] === "$" && source[index + 1] === "(" && source[index + 2] === "(") {
			parenStack.push("arith");
			index += 3;
			continue;
		}
		if (!quote && source[index] === "(" && source[index + 1] === "(") {
			parenStack.push("arith");
			index += 2;
			continue;
		}
		if (!quote && source[index] === "(" && parenStack.length > 0) {
			parenStack.push("paren");
			index += 1;
			continue;
		}
		if (!quote && source[index] === ")" && parenStack.length > 0) {
			const top = parenStack.pop();
			index += top === "arith" && source[index + 1] === ")" ? 2 : 1;
			continue;
		}
		if (!quote && !parenStack.includes("arith") && source[index] === "<" && source[index + 1] === "<" && source[index + 2] !== "<" && source[index - 1] !== "<") {
			const hd = parseHeredocStart(source, index);
			if (hd) {
				pendingHeredocs.push({ delim: hd.delim, stripTabs: hd.stripTabs });
				index = hd.end;
				lastUnescapedRedir = null;
				continue;
			}
		}
		const step = stepShellQuoteState(source, index, quote);
		quote = step.quote;
		if (step.kind === "unquoted-char" && source[index] === "\n" && pendingHeredocs.length > 0) {
			flushSegment(index);
			out += "\n";
			const afterBody = consumeHeredocBodies(source, step.nextIndex, pendingHeredocs);
			out += source.slice(step.nextIndex, afterBody);
			segStart = afterBody;
			index = afterBody;
			lastUnescapedRedir = null;
			continue;
		}
		if (step.kind === "unquoted-char" && ";\n|&".includes(source[index])) {
			const prev = source[index - 1];
			const next = source[index + 1];
			const isRedirOp = (source[index] === "|" && lastUnescapedRedir === ">")
				|| (source[index] === "&" && (lastUnescapedRedir === ">" || lastUnescapedRedir === "<" || (next === ">" && prev !== "&")));
			lastUnescapedRedir = null;
			if (!isRedirOp) {
				flushSegment(index);
				out += source[index];
				segStart = step.nextIndex;
			}
		} else if (step.kind === "unquoted-char" && source[index] === ">") {
			lastUnescapedRedir = lastUnescapedRedir === ">" ? ">>" : ">";
		} else if (step.kind === "unquoted-char" && source[index] === "<") {
			lastUnescapedRedir = "<";
		} else if (step.kind !== "line-continuation") {
			lastUnescapedRedir = null;
		}
		index = step.nextIndex;
	}
	flushSegment(source.length);
	return out;
}

function resolveGitTopLevel(gitCwd) {
	try {
		const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: gitCwd,
			encoding: "utf8",
		}).trim();
		if (top) return path.resolve(top);
	} catch {
		// Fall back to gitCwd if rev-parse is unavailable.
	}
	return gitCwd;
}

function unboundGitMutationAllowed(command, cwd) {
	const source = String(command || "").trim();
	if (!source || hasUnquotedShellOperator(source)) return false;
	const scoped = source.match(/^git\s+-C\s+("[^"]+"|'[^']+'|\S+)\s+(.+)$/i);
	const gitCwd = scoped
		? path.resolve(cwd, scoped[1].replace(/^(?:"|')|(?:"|')$/g, ""))
		: cwd;
	const gitSource = scoped ? `git ${scoped[2]}` : source;
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!projectRoot || !sessionContract.inside(projectRoot, gitCwd)) return false;
	if (path.resolve(sessionContract.findProjectRoot(gitCwd) || "") !== path.resolve(projectRoot)) return false;

	const add = gitSource.match(/^git\s+add\s+(.+)$/i);
	if (add) {
		const tokens = add[1].match(/"[^"]+"|'[^']+'|\S+/g) || [];
		const targets = tokens[0] === "--" ? tokens.slice(1) : tokens;
		if (targets.length === 0 || targets.some((target) => target.startsWith("-"))) return false;
		const physicalRoot = physicalPath(projectRoot);
		const governedRoots = [
			path.join(physicalRoot, ".agents"),
			...HARNESS_CONFIG_DIRS.map((d) => path.join(physicalRoot, d)),
			...[...ENTRY_POINTS].map((f) => path.join(physicalRoot, f)),
		];
		const containsGoverned = (rawTarget) => {
			const cleaned = String(rawTarget || "").replace(/^(?:"|')|(?:"|')$/g, "");
			if (!cleaned || cleaned.startsWith(":")) return true;
			const resolved = path.resolve(gitCwd, cleaned);
			let ancestor = resolved;
			while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
			let physical;
			try { physical = path.join(fs.realpathSync(ancestor), path.relative(ancestor, resolved)); } catch { return true; }
			if (path.resolve(physical) === path.resolve(physicalRoot)) return true;
			return governedRoots.some((gov) => sessionContract.inside(physical, gov));
		};
		return targets.every((target) => !containsGoverned(target) && ordinaryUnboundTarget(target, gitCwd));
	}

	if (!/^git\s+commit(?:\s+(?:-m\s+(?:"[^"]*"|'[^']*')|--message(?:=|\s+)(?:"[^"]*"|'[^']*')))+\s*$/i.test(gitSource)) return false;
	if (commitCarriesDeletion(gitSource, gitCwd)) return false;
	let staged = [];
	let stagedDeletions = [];
	try {
		staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], {
			cwd: gitCwd,
			encoding: "utf8",
		}).split("\0").filter(Boolean);
		stagedDeletions = execFileSync("git", ["diff", "--cached", "--diff-filter=D", "--name-only", "-z"], {
			cwd: gitCwd,
			encoding: "utf8",
		}).split("\0").filter(Boolean);
	} catch {
		return false;
	}
	const gitTopLevel = resolveGitTopLevel(gitCwd);
	return staged.length > 0 && stagedDeletions.length === 0 && staged.every((target) => ordinaryUnboundTarget(target, gitTopLevel));
}

/**
 * Shell equivalent of unboundOrdinaryMutationAllowed.
 *
 * Do not pre-enumerate every build and test command: that made a fresh clone
 * unusable and caused enforcement to ship disabled. Instead reject the narrow
 * classes that are irreversible, external, or can widen this session's own
 * authority, while leaving ordinary local project work available.
 */
function unboundOrdinaryShellAllowed(toolName, toolInput, cwd) {
	if (normalizedToolName(toolName) !== "shell") return false;
	const command = String(toolInput?.command ?? toolInput?.cmd ?? "").trim();
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!command || !projectRoot || unsafeShellCommand(command) || hasShellWordQuoteSplice(command)) return false;
	const policyCommand = shellPolicyCommand(command);
	if (unsafeShellCommand(policyCommand)) return false;
	if (/\.agents[\\/]harness[\\/]session-contract-recovery\.cjs\b/i.test(policyCommand)) return false;
	if (bashPolicies.destructiveGit(policyCommand, { cwd }) || bashPolicies.catastrophicDelete(policyCommand, { cwd }) || bashPolicies.gitPush(policyCommand, { cwd })) return false;
	// Parse a single local Git mutation before broad keyword guards inspect commit
	// message text. Chaining still fails inside unboundGitMutationAllowed.
	if (/^(?:git\s|git\s+-C\s)/i.test(command)) return unboundGitMutationAllowed(command, cwd);

	// Deletion remains contract-bound even when the target is inside the project.
	const DELETION_RE = /\b(?:rm|rmdir|unlink|shred|mv)\b|\b(?:remove-item|clear-content|move-item|rename-item)\b|\bgit\s+(?:clean|restore)\b/i;
	// Remote effects and local authority/ownership changes are never ordinary.
	const REMOTE_AUTH_RE = /\bgit\s+push\b|\b(?:npm|pnpm|yarn|bun)\s+publish\b|\b(?:chmod|chown|chgrp|setfacl)\b|\bgh\s+(?:api|issue|pr|release)\b/i;
	// Recognizable direct network writers and remote-control CLIs stay behind a
	// contract. Project scripts cannot be classified perfectly here, but common
	// direct escape hatches must not turn recovery mode into external authority.
	const NETWORK_WRITE_RE = /\b(?:ssh|scp|sftp|ftp|nc|ncat|telnet)\b|\brsync\b[^;&|\n]*(?:(?:\w+@)?[\w.-]+:|rsync:\/\/)|\bdocker\s+push\b/i;
	const CLOUD_CLI_RE = /\b(?:aws|gcloud|az|kubectl|helm|terraform|pulumi|vercel|flyctl)\b/i;
	const GOVERNED_MENTION_RE = /(?:^|[\s'"=:/\\])\.(?:agents|claude|codex|pi)(?:[\/\\]|\s|$)/i;
	const GOVERNED_MUTATION_RE = /[>]|\b(?:cp|mv|install|ln|touch|truncate|mkdir|tee|set-content|add-content|out-file|new-item|move-item|copy-item|rename-item)\b|\b(?:sed|perl(?:\d+(?:\.\d+)*)?|ruby(?:\d+(?:\.\d+)*)?)\b[^;&|\n]*\s-[A-Za-z0-9]*i|\b(?:awk|gawk|mawk|nawk)\b[^;&|\n]*\s(?:-i\s*inplace|--include(?:=|\s+)inplace)/i;

	if (DELETION_RE.test(policyCommand)) return false;
	if (REMOTE_AUTH_RE.test(policyCommand)) return false;
	if (NETWORK_WRITE_RE.test(policyCommand)) return false;
	if (HTTP_WRITE_COMMAND.test(policyCommand)) return false;
	if (CLOUD_CLI_RE.test(policyCommand)) return false;
	if (GOVERNED_MENTION_RE.test(policyCommand) && GOVERNED_MUTATION_RE.test(policyCommand)) return false;

	// Known path-taking shell primitives must keep their destinations inside the
	// resolved project across every unwrapped statement (including wrapper
	// prefixes like `env`, `VAR=1`, `command`, `timeout`, `nice`, `nohup` and
	// inline `sh -c`/`bash -c` scripts).
	for (const { raw, tokens, unwrapped, chdirs = [], redirChdirs = [], envAssignments = [], unresolved = false } of collectUnwrappedStatements(policyCommand)) {
		if (unresolved) return false;
		const stmtCwd = resolveChdirsCwd(cwd, chdirs);
		const redirCwd = resolveChdirsCwd(cwd, redirChdirs);
		if (dangerousEnvInjection(envAssignments)) return false;
		if (dangerousEnvBuiltinStatement(tokens)) return false;
		if (/\.agents[\\/]harness[\\/]session-contract-recovery\.cjs\b/i.test(unwrapped)) return false;
		if (bashPolicies.destructiveGit(unwrapped, { cwd: stmtCwd }) || bashPolicies.catastrophicDelete(unwrapped, { cwd: stmtCwd }) || bashPolicies.gitPush(unwrapped, { cwd: stmtCwd })) return false;
		if (DELETION_RE.test(unwrapped) || REMOTE_AUTH_RE.test(unwrapped) || NETWORK_WRITE_RE.test(unwrapped) || HTTP_WRITE_COMMAND.test(unwrapped) || CLOUD_CLI_RE.test(unwrapped)) return false;
		if (GOVERNED_MENTION_RE.test(unwrapped) && GOVERNED_MUTATION_RE.test(unwrapped)) return false;
		if (mutatingInlineScriptStatement(tokens, stmtCwd)) return false;
		if (parsePerlInPlace(tokens).inPlace || parseAwkInPlace(tokens).inPlace) return false;

		for (const redirectTarget of shellRedirectionTargets(raw)) {
			if (!ordinaryUnboundTarget(redirectTarget, redirCwd)) return false;
		}
		for (const source of [unwrapped, raw]) {
			for (const match of source.matchAll(/\bcurl\b[^;&|\n]*?\s(?:--output-dir(?:=|\s+)|--output(?:=|\s+)|-o(?:\s+|(?=\S)))("[^"]+"|'[^']+'|[^\s;&|]+)/gi)) {
				if (!ordinaryUnboundTarget(match[1], stmtCwd)) return false;
			}
			for (const match of source.matchAll(/\bwget\b[^;&|\n]*?\s(?:--output-document(?:=|\s+)|-O(?:\s+|(?=\S)))("[^"]+"|'[^']+'|[^\s;&|]+)/gi)) {
				if (!ordinaryUnboundTarget(match[1], stmtCwd)) return false;
			}
			for (const match of source.matchAll(/\b(set-content|add-content|out-file|new-item|copy-item)\b\s+([^;&|\n]+)/gi)) {
				const words = shellWords(match[2]);
				const named = match[2].match(/-(?:literalpath|filepath|path|destination)(?:\s+|=)("[^"]+"|'[^']+'|\S+)/i);
				const positional = words.filter((word, index) => !word.startsWith("-") && (index === 0 || !words[index - 1].startsWith("-")));
				const target = named?.[1] || (match[1].toLowerCase() === "copy-item" ? positional.at(-1) : positional[0]);
				if (!target || !ordinaryUnboundTarget(target, stmtCwd)) return false;
			}
		}

		if (tokens.length === 0) continue;
		const head = commandHead(tokens[0]);
		const args = tokens.slice(1);
		if (head === "mkdir" || head === "touch" || head === "truncate") {
			const targets = args.filter((token) => !token.startsWith("-"));
			if (targets.length === 0 || targets.some((target) => !ordinaryUnboundTarget(target, stmtCwd))) return false;
		} else if (head === "cp" || head === "install" || head === "ln") {
			const { targetDirs, positionals } = parseGnuTargetDirectoryArgs(args);
			if (targetDirs.length > 0) {
				if (positionals.length < 1 || targetDirs.some((dir) => !ordinaryUnboundTarget(dir, stmtCwd))) return false;
			} else {
				const destination = positionals.at(-1);
				if (positionals.length < 2 || !destination || !ordinaryUnboundTarget(destination, stmtCwd)) return false;
			}
		} else if (head === "sed" && args.some((token) => /^-i(?:\S*)$|^--in-place(?:=|$)/.test(token))) {
			const targets = positionalArguments(tokens);
			if (targets.length === 0 || !ordinaryUnboundTarget(targets.at(-1), stmtCwd)) return false;
		} else if (head === "rsync") {
			if (args.some((token) => /^--delete(?:=|$)/i.test(token))) return false;
			const targets = args.filter((token) => !token.startsWith("-"));
			if (targets.length < 2 || !ordinaryUnboundTarget(targets.at(-1), stmtCwd)) return false;
		} else if (head === "dd") {
			const output = args.find((token) => /^of=/i.test(token));
			if (!output || !ordinaryUnboundTarget(output.slice(3), stmtCwd)) return false;
		} else if (head === "tee") {
			const targets = args.filter((token) => !token.startsWith("-"));
			if (targets.length === 0 || targets.some((target) => !ordinaryUnboundTarget(target, stmtCwd))) return false;
		} else if (head === "tar") {
			const { dirs, files, isCreate, isExtract } = parseTarArgs(args);
			if (dirs.some((dir) => !ordinaryUnboundTarget(dir, stmtCwd))) return false;
			if (isExtract && dirs.length === 0 && !ordinaryUnboundTarget(".", stmtCwd)) return false;
			if (isCreate && files.some((file) => !ordinaryUnboundTarget(file, stmtCwd))) return false;
		} else if (head === "curl" || head === "wget") {
			const dlTargets = parseDownloadOutputTargets(head, args);
			if (dlTargets.some((target) => !ordinaryUnboundTarget(target, stmtCwd))) return false;
		} else if (head === "git") {
			let idx = 1;
			const optsWithVal = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]);
			while (idx < tokens.length) {
				const tok = String(tokens[idx]);
				if (tok === "-c" || tok.startsWith("-c=") || tok === "--config-env" || tok.startsWith("--config-env=")) return false;
				if (optsWithVal.has(tok)) { idx += 2; continue; }
				if (tok.startsWith("-")) { idx += 1; continue; }
				break;
			}
			const sub = String(tokens[idx] || "").toLowerCase();
			const sub2 = String(tokens[idx + 1] || "").toLowerCase();
			const isReadOnlyGit = ["status", "diff", "log", "show", "remote", "ls-files", "check-ignore", "rev-parse"].includes(sub)
				|| (sub === "submodule" && sub2 === "status");
			if (!isReadOnlyGit) return false;
		}
	}

	for (const match of policyCommand.matchAll(/(?:^|[^>])>{1,2}\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g)) {
		if (!/^(?:\/dev\/null|nul)$/i.test(match[1].replace(/^(?:"|')|(?:"|')$/g, "")) && !ordinaryUnboundTarget(match[1], cwd)) return false;
	}
	for (const match of policyCommand.matchAll(/(?:^|\s)(?:&>>|&>|>>&|>&|>\|)\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g)) {
		if (!/^(?:\/dev\/null|nul)$/i.test(match[1].replace(/^(?:"|')|(?:"|')$/g, "")) && !ordinaryUnboundTarget(match[1], cwd)) return false;
	}

	return true;
}

function contractPathMatches(pattern, relativePath) {
	const normalizedPattern = String(pattern).replaceAll("\\", "/").replace(/^\.\//, "");
	const normalizedPath = String(relativePath).replaceAll("\\", "/").replace(/^\.\//, "");
	if (normalizedPattern.endsWith("/**")) {
		const prefix = normalizedPattern.slice(0, -3).replace(/\/$/, "");
		return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`);
	}
	return normalizedPath === normalizedPattern;
}

function targetProjectRoot(target) {
	let probe = path.resolve(target);
	try {
		if (!fs.statSync(probe).isDirectory()) probe = path.dirname(probe);
	} catch {
		probe = path.dirname(probe);
	}
	return sessionContract.findProjectRoot(probe);
}

/**
 * A nested project (projects/<name>, its own .git) is part of the workspace
 * that installed the harness, not a separate authority. It was treated as one:
 * a parent contract could not reach into it even when it listed the exact
 * path, while an unbound session wrote the same file freely, so binding a
 * contract took permission away. What a nested project really can have is its
 * own active contract held by another live session; that, and only that, keeps
 * a parent contract out. Liveness that cannot be determined counts as held.
 */
function nestedForeignOwned(target, projectRoot, sessionId) {
	const nestedRoot = targetProjectRoot(target);
	if (!nestedRoot || path.resolve(nestedRoot) === path.resolve(projectRoot)) return false;
	const contractsDir = path.join(nestedRoot, ".agents", "session-contracts");
	let names = [];
	try { names = fs.readdirSync(contractsDir); } catch { return false; }
	const relative = path.relative(nestedRoot, target).replaceAll("\\", "/");
	for (const name of names) {
		if (!name.endsWith(".json") || name.startsWith(".") || name === "schema.json") continue;
		const contract = readJsonFile(path.join(contractsDir, name));
		if (!contract || contract.status !== "active" || !Array.isArray(contract.session_bindings)) continue;
		const holders = contract.session_bindings.map((binding) => binding?.session_id).filter(Boolean);
		if (holders.length === 0 || holders.includes(sessionId)) continue;
		if (!(contract.target_ownership || []).some((pattern) => contractPathMatches(pattern, relative))) continue;
		for (const holder of holders) {
			try {
				const lease = readJsonFile(path.join(contractsDir, ".recovery", "leases", `${holder}.json`));
				if (sessionRecovery.leaseFreshAndActive(nestedRoot, holder) ||
					sessionRecovery.recordedHostProcessLive(lease) ||
					sessionRecovery.sessionProcessLive(holder)) return true;
			} catch { return true; }
		}
	}
	return false;
}

function belongsToResolutionProject(resolution, target) {
	const sessionId = resolution.contract?.session_bindings?.[0]?.session_id || null;
	return !nestedForeignOwned(target, resolution.projectRoot, sessionId);
}

function contractAllowsTarget(resolution, filePath, cwd) {
	const target = path.resolve(cwd, String(filePath));
	if (!sessionContract.inside(resolution.projectRoot, target)) return false;
	if (!belongsToResolutionProject(resolution, target)) return false;
	if (!Array.isArray(resolution.contract?.allowed_paths) || !Array.isArray(resolution.contract?.target_ownership)) return false;
	const relative = path.relative(resolution.projectRoot, target).replaceAll("\\", "/");
	return [resolution.contract.allowed_paths, resolution.contract.target_ownership]
		.every((patterns) => patterns.some((pattern) => contractPathMatches(pattern, relative)));
}

function fallbackAllowsTarget(resolution, access, filePath, cwd) {
	if (!access?.active) return false;
	const target = path.resolve(cwd, String(filePath));
	if (!sessionContract.inside(resolution.projectRoot, target)) return false;
	if (!belongsToResolutionProject(resolution, target)) return false;
	const relative = path.relative(resolution.projectRoot, target).replaceAll("\\", "/");
	return access.allowedPaths.some((pattern) => contractPathMatches(pattern, relative));
}

function boundGitMutationAllowed(command, resolution, cwd) {
	const source = String(command || "").trim();
	if (!source || /[;&|><`\r\n]/.test(source) || /\$\(/.test(source)) return false;
	if (splitShellStatements(source).length !== 1) return false;
	const scoped = source.match(/^git\s+-C\s+("[^"]+"|'[^']+'|\S+)\s+(.+)$/i);
	const gitCwd = scoped
		? path.resolve(cwd, scoped[1].replace(/^(?:"|')|(?:"|')$/g, ""))
		: cwd;
	const gitSource = scoped ? `git ${scoped[2]}` : source;
	if (!sessionContract.inside(resolution.projectRoot, gitCwd)) return false;
	// A nested repository under the contract's root is part of the same
	// workspace; every staged or named target is still checked against the
	// contract below, including another session's hold on the nested repo.
	const gitProjectRoot = sessionContract.findProjectRoot(gitCwd);
	if (!gitProjectRoot || !sessionContract.inside(resolution.projectRoot, gitProjectRoot)) return false;

	const add = gitSource.match(/^git\s+add\s+(.+)$/i);
	if (add) {
		const tokens = add[1].match(/"[^"]+"|'[^']+'|\S+/g) || [];
		const targets = tokens[0] === "-u" ? tokens.slice(1) : tokens;
		if (targets.length === 0 || targets.some((target) => target.startsWith("-"))) return false;
		return targets.every((target) =>
			contractAllowsTarget(resolution, target.replace(/^(?:"|')|(?:"|')$/g, ""), gitCwd),
		);
	}
	const commitOnly = gitSource.match(
		/^git\s+commit\s+--only\s+(.+)\s+-m\s+(?:"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')$/i,
	);
	if (commitOnly) {
		const targets = commitOnly[1].match(/"[^"]+"|'[^']+'|\S+/g) || [];
		return targets.length > 0 && targets.every((target) =>
			contractAllowsTarget(resolution, target.replace(/^(?:"|')|(?:"|')$/g, ""), gitCwd),
		);
	}

	if (/^git\s+commit\s+-m\s+(?:"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')$/i.test(gitSource)) {
		let staged = [];
		try {
			staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], {
				cwd: gitCwd,
				encoding: "utf8",
			}).split("\0").filter(Boolean);
		} catch {
			return false;
		}
		const gitTopLevel = resolveGitTopLevel(gitCwd);
		return staged.length > 0 && staged.every((target) =>
			contractAllowsTarget(resolution, target, gitTopLevel),
		);
	}

	return /^git\s+push(?:\s+origin(?:\s+[A-Za-z0-9._\/-]+)?)?$/i.test(gitSource) &&
		!/(?:--force|-f\b|--delete)/i.test(gitSource);
}

function rebindCommandAllowed(toolName, toolInput, sessionId) {
	if (normalizedToolName(toolName) !== "shell") return false;
	const command = String(toolInput?.command ?? toolInput?.cmd ?? "").trim();
	// Every host's session id shape is accepted (OpenCode ses_…, Claude Code
	// UUID, Codex); the command still has to name this very session.
	return /^node\s+\.agents[\\/]session-contracts[\\/]rebind-session\.cjs\s+[A-Za-z0-9][A-Za-z0-9._-]{0,199}\s+[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(command) &&
		command.endsWith(` ${sessionId}`);
}

const BINDING_HELPER = /(?:^|[\s"'/\\])\.agents[\\/](?:harness[\\/]session-contract-recovery\.cjs|session-contracts[\\/]rebind-session\.cjs)(?=$|[\s"'])/;

function bindingHelperInvocation(command) {
	return BINDING_HELPER.test(String(command || ""));
}

function readStdin() {
	try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}

/**
 * The baseline ack/status commands are the door every baseline refusal
 * points at; like the reclaim command they must not need declaring in the
 * very contract whose gate is currently refusing.
 */
function baselineCommandAllowed(command, sessionId) {
	const source = String(command || "").trim();
	const match = source.match(/^node\s+["']?(?:\.\/)?\.agents[\\/]harness[\\/]session-baseline\.cjs["']?\s+(ack|status)\s+--session\s+([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/);
	return Boolean(match && match[2] === sessionId);
}

function reclaimCommandAllowed(command, sessionId) {
	const source = String(command || "").trim();
	const match = source.match(/^node\s+["']?(?:\.\/)?\.agents[\\/]harness[\\/]session-contract-recovery\.cjs["']?\s+reclaim\s+--contract\s+([A-Za-z0-9][A-Za-z0-9._-]{0,199})\s+--session\s+([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/);
	return Boolean(match && match[2] === sessionId);
}

/**
 * Recording an approval must not need the authority it is about to grant.
 *
 * A session that is stuck asks a third party — a human, a reviewer, a
 * supervising agent — to approve its recovery. If the shell policy blocks the
 * command that writes that approval, the only way out of a bad binding runs
 * through the binding itself, and an unattended runtime never gets out. The
 * helper validates the authority, scope and expiry on its own; the gate only
 * has to let it be called in exactly this shape.
 */
function approvalCommandAllowed(command) {
	const source = String(command || "").trim();
	if (!source || /[\r\n]/.test(source)) return false;
	if (hasUnquotedShellOperator(source)) return false;
	if (extractCommandSubstitutions(source).length > 0) return false;
	if (splitShellStatements(source).length !== 1) return false;
	const tokens = shellTokens(source);
	if (tokens.length < 11) return false;
	if (tokens[0] !== "node") return false;
	if (!/^(?:\.\/)?\.agents[\\/]harness[\\/]session-contract-recovery\.cjs$/.test(tokens[1])) return false;
	if (tokens[2] !== "approve") return false;
	if (tokens[3] !== "--contract" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(tokens[4])) return false;
	if (tokens[5] !== "--authority" || !/^[A-Za-z0-9_]+:[A-Za-z0-9._-]{1,199}$/.test(tokens[6])) return false;
	if (tokens[7] !== "--scope" || !/^[A-Za-z0-9_]{1,64}$/.test(tokens[8])) return false;
	if (tokens[9] !== "--reason") return false;
	const reason = tokens.slice(10).join(" ");
	if (!reason || reason.length > 500 || /`|\$\(/.test(reason)) return false;
	return true;
}

/**
 * Whether a shell command is trying to rewrite this session's own binding.
 *
 * Used only to answer better when refusing. The gate cannot verify the contents
 * of an arbitrary shell write, so it still refuses — but "declare it in
 * allowed_shell_commands" is not an exit when the file being written is the
 * contract that carries that list. The message has to name a door that opens.
 */
function touchesOwnBindingFiles(command) {
	const source = String(command || "");
	return /\.agents[\\/](?:session-contracts|progress)[\\/]/.test(source)
		|| /\.session-map\.json/.test(source);
}

const DEPLOY_POLICY_PATH = path.resolve(__dirname, "..", "..", ".agents", "hooks", "policies", "bash-deploy.cjs");
const DEPLOY_RUNNER = [
	'const fs = require("node:fs");',
	'const policy = require(process.argv[1]);',
	'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
	'Promise.resolve(policy.deploy(payload.command, payload.data, payload.opts)).then((res) => {',
	'  if (res && res.reason) process.stdout.write(JSON.stringify({ decision: "block", reason: res.reason }));',
	'}, (err) => {',
	'  process.stdout.write(JSON.stringify({ decision: "block", reason: "[Harness] Deployment policy error (fail-closed): " + (err && err.message || err) }));',
	'});',
].join(" ");
const GCS_CLI_COMMAND = /\b(gsutil|gcloud\s+(?:alpha\s+|beta\s+)?storage|rclone)\b/;
const GCS_VALID_RISK = new Set(["archive", "prod"]);

function checkDeployGuard(command, cwd, env = process.env, rootCwd = cwd) {
	const cmd = String(command || "");
	if (!cmd.trim()) return null;
	if (!fs.existsSync(DEPLOY_POLICY_PATH)) {
		return { reason: "[Harness] Deployment policy module is unavailable (fail-closed)." };
	}
	const configRoot = rootCwd || cwd;
	const roleMode = fs.existsSync(path.join(cwd, ".naia-role.json"))
		|| fs.existsSync(path.join(configRoot, ".naia-role.json"));
	const deployDir = roleMode && env.NAIA_ADK_ROOT
		? path.resolve(env.NAIA_ADK_ROOT, ".claude", "deploy")
		: path.resolve(__dirname, "..", "..", ".claude", "deploy");
	const hasCustomDeployEnv = ["DEPLOY_AUDIT_PATH", "DEPLOY_READINESS_ROOT", "DEPLOY_APPROVAL_STATE_DIR", "DEPLOY_GATE_CONFIG"].some(
		(k) => env[k] !== process.env[k],
	);
	if (!hasCustomDeployEnv) {
		const hadClaudeProjectDir = Object.prototype.hasOwnProperty.call(process.env, "CLAUDE_PROJECT_DIR");
		const prevClaudeProjectDir = process.env.CLAUDE_PROJECT_DIR;
		try {
			process.env.CLAUDE_PROJECT_DIR = configRoot;
			const deployPolicy = require(DEPLOY_POLICY_PATH);
			if (typeof deployPolicy.deploySync === "function") {
				const syncRes = deployPolicy.deploySync(cmd, { tool_name: "Bash", cwd, tool_input: { command: cmd } }, { deployDir });
				if (!syncRes || !syncRes.__asyncRequired) {
					if (syncRes && syncRes.reason) {
						const reason = syncRes.reason;
						if (reason.includes("따옴표가 닫히지 않은 명령") && /\\"/.test(cmd) && (cmd.match(/\\"/g) || []).length % 2 === 0) {
							const unescaped = cmd.replace(/\\"/g, '"');
							if (unescaped !== cmd) return checkDeployGuard(unescaped, cwd, env, rootCwd);
						}
						return { reason };
					}
					return null;
				}
			}
		} catch {
			// Fall back to isolated subprocess evaluation (fail-closed)
		} finally {
			if (hadClaudeProjectDir) process.env.CLAUDE_PROJECT_DIR = prevClaudeProjectDir;
			else delete process.env.CLAUDE_PROJECT_DIR;
		}
	}
	const spawnCwd = fs.existsSync(cwd) ? cwd : process.cwd();
	const res = spawnSync(process.execPath, ["-e", DEPLOY_RUNNER, DEPLOY_POLICY_PATH], {
		input: JSON.stringify({
			command: cmd,
			data: { tool_name: "Bash", cwd, tool_input: { command: cmd } },
			opts: { deployDir },
		}),
		cwd: spawnCwd,
		env: { ...env, CLAUDE_PROJECT_DIR: configRoot },
		encoding: "utf8",
		timeout: 10000,
	});
	if (res.error || res.status !== 0) {
		return { reason: "[Harness] Deployment policy could not be verified (fail-closed)." };
	}
	const out = String(res.stdout || "").trim();
	if (!out) {
		return null;
	}
	try {
		const parsed = JSON.parse(out);
		if (parsed && parsed.decision === "block") {
			const reason = parsed.reason || "[Harness] Deployment blocked (fail-closed).";
			if (reason.includes("따옴표가 닫히지 않은 명령") && /\\"/.test(cmd) && (cmd.match(/\\"/g) || []).length % 2 === 0) {
				const unescaped = cmd.replace(/\\"/g, '"');
				if (unescaped !== cmd) return checkDeployGuard(unescaped, cwd, env, rootCwd);
			}
			return { reason };
		}
		return null;
	} catch {
		return { reason: "[Harness] Deployment policy output invalid (fail-closed)." };
	}
}

function checkGcsGuard(command, cwd, env = process.env, rootCwd = cwd) {
	const cmd = String(command || "");
	if (!GCS_CLI_COMMAND.test(cmd)) return null;
	const configRoot = rootCwd || cwd;
	const roleMode = fs.existsSync(path.join(cwd, ".naia-role.json"))
		|| fs.existsSync(path.join(configRoot, ".naia-role.json"));
	const cwdHooksDir = path.resolve(cwd, ".claude", "hooks");
	const rootHooksDir = path.resolve(configRoot, ".claude", "hooks");
	const rootHasGcsConfig = fs.existsSync(path.join(rootHooksDir, "gcs-guard.config.json"))
		|| fs.existsSync(path.join(rootHooksDir, "gcs-guard.required"));
	const cwdHasGcsConfig = fs.existsSync(path.join(cwdHooksDir, "gcs-guard.config.json"))
		|| fs.existsSync(path.join(cwdHooksDir, "gcs-guard.required"));
	const hooksDir = roleMode && env.NAIA_ADK_ROOT
		? path.resolve(env.NAIA_ADK_ROOT, ".claude", "hooks")
		: (rootHasGcsConfig ? rootHooksDir : (cwdHasGcsConfig ? cwdHooksDir : rootHooksDir));
	const markerRequired = roleMode || fs.existsSync(path.join(hooksDir, "gcs-guard.required"));

	let raw = null;
	let parseError = false;
	let missing = false;
	try {
		raw = fs.readFileSync(path.join(hooksDir, "gcs-guard.config.json"), "utf8");
	} catch (e) {
		if (e && e.code === "ENOENT") missing = true;
		else parseError = true;
	}
	let cfg = null;
	if (raw !== null) {
		try { cfg = JSON.parse(raw); } catch { parseError = true; }
	}
	const buckets = cfg && cfg.buckets;
	const keys = buckets && typeof buckets === "object" ? Object.keys(buckets) : [];
	const validSchema = keys.length > 0 && keys.every((k) => GCS_VALID_RISK.has(buckets[k]));

	if (markerRequired && (missing || parseError || !validSchema)) {
		const why = missing ? "config 파일 없음(gcs-guard.config.json)"
			: parseError ? "config JSON 파손"
			: "config 비었거나 risk class 오타(archive|prod 만 허용)";
		return { reason: `[GCS Guard] 가드 설정 오류로 GCS 명령을 차단합니다 (fail-closed)\n사유: ${why}` };
	}

	const bucketPat = (names) => {
		if (!names.length) return null;
		const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
		return new RegExp(`(gs://|storage\\.googleapis\\.com/(storage/v1/b/)?|gcs:)(${alt})\\b`);
	};
	const allKeys = validSchema ? keys : [];
	const archiveKeys = validSchema ? keys.filter((k) => buckets[k] === "archive") : [];
	const prodPat = bucketPat(allKeys);
	const archivePat = bucketPat(archiveKeys);

	if (/gsutil\s+lifecycle\s+(set|del)\b/.test(cmd) || /gcloud\s+storage\s+buckets\s+update\s+.*--lifecycle/.test(cmd)) {
		return { reason: "[GCS Guard] Lifecycle Rule 변경 차단 — 버킷/규칙/이유 확인 필요." };
	}
	if (/gcloud\s+storage\s+rsync/.test(cmd) && /\s-n\b/.test(cmd) && !/--dry-run/.test(cmd)) {
		return { reason: "[GCS Guard] `gcloud storage rsync -n` 은 dry-run이 아닙니다 (`--dry-run` 사용 필요)." };
	}
	if (/gsutil\s+(-m\s+)?rewrite\s+(-[a-z]+\s+)*-s\s+\w+\s+.*\/\*\*/.test(cmd) || /gcloud\s+storage\s+objects\s+update\s+.*--storage-class.*--recursive/.test(cmd)) {
		return { reason: "[GCS Guard] 대량 storage class 변경 차단 — retrieval+early deletion fee." };
	}
	if (!validSchema) return null;
	if (prodPat && prodPat.test(cmd) && (/gcloud\s+storage\s+buckets\s+(add|remove)-iam-policy-binding/.test(cmd) || /gcloud\s+storage\s+buckets\s+set-iam-policy/.test(cmd) || /gsutil\s+iam\s+set/.test(cmd))) {
		return { reason: "[GCS Guard] 운영 버킷 IAM 변경 차단 — GCP 콘솔에서 직접 수행하세요." };
	}
	if (archivePat && archivePat.test(cmd) && /\b(cp|cat|rsync|copy|sync|mv|move|du)\b/.test(cmd)) {
		return { reason: "[GCS Guard] ARCHIVE 버킷 데이터 접근 차단 (retrieval 비용)." };
	}
	if (archivePat && archivePat.test(cmd) && /\bls\b/.test(cmd) && (/\s-[a-zA-Z]*r/.test(cmd) || /--recursive/.test(cmd) || /\*\*/.test(cmd))) {
		return { reason: "[GCS Guard] ARCHIVE 버킷 재귀 ls 차단 (Class B 비용)." };
	}
	if (prodPat && prodPat.test(cmd) && !/--dry-run/.test(cmd) && /(gcloud\s+(?:alpha\s+|beta\s+)?storage\s+(rsync|(cp|mv)\s+.*--recursive)|gsutil\s+(-m\s+)?(cp|rsync|mv)\s+(-[a-zA-Z]*\s+)*-r|rclone\s+(copy|sync|move))/.test(cmd)) {
		return { reason: "[GCS Guard] 운영 버킷 대량 transfer 확인 필요 — 대상/방향/예상비용 보고 후 확인." };
	}
	return null;
}

function decide(data = {}, env = process.env, dependencies = {}) {
	const resolveHookProjectRoot = dependencies.resolveHookProjectRoot || sessionContract.resolveHookProjectRoot;
	const resolveSessionContract = dependencies.resolveSessionContract || sessionContract.resolveSessionContract;
	const rawCwd = data.cwd || process.cwd();
	let projectRoot;
	try { projectRoot = resolveHookProjectRoot(rawCwd, env); }
	catch (error) { return { decision: "block", reason: `⛔ [HARNESS] ${error.code || "inherited_project_root_invalid"}` }; }
	const cwd = projectRoot && !sessionContract.inside(physicalPath(projectRoot), physicalPath(rawCwd))
		? projectRoot
		: rawCwd;
	const rootCwd = projectRoot || cwd;
	const sessionId = data.session_id || null;
	const toolName = data.tool_name || "";
	const toolInput = data.tool_input || {};
	const harnessOff = HARNESS_ENV_VARS.some((name) => HARNESS_OFF.has((env[name] || "").trim().toLowerCase()))
		|| Boolean(harnessSwitch.findHarnessMarker({ cwd: rootCwd, configDirs: HARNESS_CONFIG_DIRS }));
	const normTool = normalizedToolName(toolName);
	const rawCommand = String(toolInput.command ?? toolInput.cmd ?? "");
	const normalizedToolInput = normTool === "shell" && toolInput.command === undefined && toolInput.cmd !== undefined
		? { ...toolInput, command: rawCommand }
		: toolInput;
	let deferredDeployBlock = null;
	if (normTool === "shell") {
		const shellCmd = rawCommand;
		const shellData = { ...data, cwd, tool_input: normalizedToolInput };
		const isTrustedHarnessHelper = (sessionId && (
			rebindCommandAllowed(toolName, normalizedToolInput, sessionId)
			|| reclaimCommandAllowed(shellCmd, sessionId)
			|| baselineCommandAllowed(shellCmd, sessionId)
		))
			|| approvalCommandAllowed(shellCmd)
			|| reviewInvokerCommand(shellCmd, cwd)
			|| /^node\s+["']?(?:\.\/)?\.claude[\\/]hooks[\\/]sync-entry-points\.js["']?(?:\s+--[a-z0-9-]+|\s+[A-Za-z0-9._\\/-]+)+$/.test(shellCmd.trim());
		const effectiveRawCwd = (typeof normalizedToolInput.workdir === "string" && normalizedToolInput.workdir.trim())
			? path.resolve(rawCwd, normalizedToolInput.workdir.trim())
			: rawCwd;
		const deployHit = isTrustedHarnessHelper ? null : checkDeployGuard(shellCmd, effectiveRawCwd, env, rootCwd);
		const immediateDeployHit = deployHit && deployHit.reason && deployHit.reason.includes("기본 차단 목록으로 막습니다")
			? (deferredDeployBlock = { decision: "block", reason: deployHit.reason }, null)
			: deployHit;
		// Irreversible safety guards stay active even when *_HARNESS=off or no-harness is set,
		// matching standalone Claude hooks.
		const { workdir: _omittedWorkdir, ...toolInputWithoutWorkdir } = normalizedToolInput;
		const effectiveShellData = { ...shellData, cwd: effectiveRawCwd, tool_input: toolInputWithoutWorkdir };
		const irreversibleChecks = [
			protectedPaths.commandPath(shellCmd, { cwd: effectiveRawCwd }),
			bashPolicies.catastrophicDelete(shellCmd, { cwd: effectiveRawCwd, tool_input: toolInputWithoutWorkdir }),
			bashPolicies.destructiveGit(shellCmd, effectiveShellData),
			bashPolicies.gitPush(shellCmd, effectiveShellData),
			bashPolicies.emailSend(shellCmd, effectiveShellData),
			bashPolicies.prGuard(shellCmd, effectiveShellData),
			immediateDeployHit,
			checkGcsGuard(shellCmd, effectiveRawCwd, env, rootCwd),
		];
		for (const hit of irreversibleChecks) {
			if (hit && hit.reason) return { decision: "block", reason: hit.reason };
		}
		if (harnessOff) return deferredDeployBlock;
		const workflowChecks = [
			bashPolicies.detachedWorker(shellCmd, effectiveShellData, { env }),
			bashPolicies.commit(shellCmd, effectiveShellData),
			bashPolicies.uncommittedArtifact(shellCmd, effectiveShellData),
		];
		for (const hit of workflowChecks) {
			if (hit && hit.reason) return { decision: "block", reason: hit.reason };
		}
	} else if (normTool === "file-mutation") {
		const directProt = protectedPaths.editPath({ ...data, cwd, tool_input: toolInput }, { cwd });
		if (directProt && directProt.block) return { decision: "block", reason: directProt.block };
		const directProdGw = editPolicies.prodGateway({ ...data, cwd, tool_input: toolInput });
		if (directProdGw && directProdGw.block) return { decision: "block", reason: directProdGw.block };
		const patchBodyParts = [
			toolInput.content,
			toolInput.new_string,
			toolInput.newString,
			toolInput.newText,
			toolInput.new_str,
			toolInput.new_source,
			toolInput.patch,
			toolInput.patchText,
			toolInput.input,
			toolInput.command,
		].filter((v) => typeof v === "string" && v.length > 0);
		if (Array.isArray(toolInput.edits)) {
			for (const e of toolInput.edits) {
				if (!e || typeof e !== "object") continue;
				const v = e.new_string ?? e.newString ?? e.newText ?? e.new_str ?? e.new_source ?? e.content;
				if (typeof v === "string" && v.length > 0) patchBodyParts.push(v);
			}
		}
		const patchBody = patchBodyParts.join("\n");
		for (const target of fileMutationTargets(toolInput)) {
			const targetProt = protectedPaths.editPath({ cwd, tool_input: { file_path: target } }, { cwd });
			if (targetProt && targetProt.block) return { decision: "block", reason: targetProt.block };
			const targetProdGw = editPolicies.prodGateway({ cwd, tool_input: { file_path: target, patch: patchBody } });
			if (targetProdGw && targetProdGw.block) return { decision: "block", reason: targetProdGw.block };
		}
		if (harnessOff) return null;
		const claudeDesignUnlock = path.join(rootCwd, ".claude", "design-doc-unlock");
		const piDesignUnlock = path.join(rootCwd, ".pi", "design-doc-unlock");
		const designUnlockFile = dependencies.unlockFile
			|| (fs.existsSync(piDesignUnlock) ? piDesignUnlock : claudeDesignUnlock);
		const directDesign = editPolicies.designDoc({ ...data, cwd, tool_input: toolInput }, { unlockFile: designUnlockFile });
		if (directDesign && directDesign.block) return { decision: "block", reason: directDesign.block };
		for (const target of fileMutationTargets(toolInput)) {
			const resolvedTarget = path.resolve(cwd, target);
			const targetDesign = editPolicies.designDoc({ cwd, tool_input: { file_path: resolvedTarget } }, { unlockFile: designUnlockFile });
			if (targetDesign && targetDesign.block) return { decision: "block", reason: targetDesign.block };
		}
	} else if (normTool === "webfetch") {
		const fetchHit = checkWebFetchGuard(toolInput, env);
		if (fetchHit && fetchHit.reason) return { decision: "block", reason: fetchHit.reason };
		return null;
	} else if (normTool === "read" || normTool === "notebookread" || normTool === "grep" || normTool === "glob") {
		const readNameMap = { read: "Read", notebookread: "NotebookRead", grep: "Grep", glob: "Glob" };
		const readProt = protectedPaths.readPath({ tool_name: readNameMap[normTool], cwd, tool_input: toolInput }, { cwd });
		if (readProt && readProt.block) return { decision: "block", reason: readProt.block };
		return null;
	} else if (harnessOff) {
		return null;
	}
	if (!sessionContract.findProjectRoot(cwd)) {
		// cwd cannot be resolved to a governed project root (host-reported cwd
		// outside the repo, stale workdir, etc). Do not blanket-allow: an unbound
		// session's mutating command could still target a real project path.
		// Preserve the same read-only carve-out unbound sessions already get below.
		if (normalizedToolName(toolName) === "shell" && readOnlyShell(rawCommand, cwd)) return deferredDeployBlock;
		return {
			decision: "block",
			reason: "⛔ [HARNESS] 현재 workdir에서 프로젝트 루트를 확인할 수 없어 계약 범위를 검증할 수 없습니다. 읽기 전용 조사만 허용됩니다.",
		};
	}
	if (entrypointMutationOutsideHelper(toolName, normalizedToolInput, cwd)) {
		return {
			decision: "block",
			reason: "⛔ [HARNESS] 공유 진입점은 전용 validator를 거쳐야 합니다. 후보 파일을 만든 뒤 `node .claude/hooks/sync-entry-points.js --apply <candidate>`를 사용하세요.",
		};
	}
	if (sessionId && rebindCommandAllowed(toolName, normalizedToolInput, sessionId)) return null;
	if (sessionId && normalizedToolName(toolName) === "shell" && reclaimCommandAllowed(rawCommand, sessionId)) return null;
	if (sessionId && normalizedToolName(toolName) === "shell" && baselineCommandAllowed(rawCommand, sessionId)) return null;
	if (normalizedToolName(toolName) === "shell" && approvalCommandAllowed(rawCommand)) return null;
	// The binding helpers rewrite contract state, so they run only in the exact
	// shapes above and only for this session; any other spelling — another
	// session id, reordered flags, a joined command — is refused here rather
	// than admitted as an ordinary script run.
	if (normalizedToolName(toolName) === "shell" && bindingHelperInvocation(rawCommand)) {
		return {
			decision: "block",
			reason: `⛔ [HARNESS] 계약 회복 헬퍼는 현재 세션만 대상으로, 정확한 형태로만 실행됩니다: \`node .agents/harness/session-contract-recovery.cjs reclaim --contract <id> --session ${sessionId || "<session-id>"}\` · \`node .agents/session-contracts/rebind-session.cjs <id> ${sessionId || "<session-id>"}\`.`,
		};
	}
	// Launching another model runtime from the shell (`claude -p`, `opencode
	// run`, `codex exec`) is ordinary, reversible work: a runner test, a review,
	// a delegated job. It used to be refused outright in favour of a governed
	// spawn tool, which left unattended sessions unable to exercise their own
	// runners. The child's own hooks govern what the child does.
	if (normalizedToolName(toolName) === "shell" && (
		executableReadCommand(rawCommand) ||
		collectUnwrappedStatements(rawCommand).some(({ raw, unwrapped }) =>
			executableReadCommand(unwrapped) || executableReadCommand(raw),
		)
	)) {
		return {
			decision: "block",
			reason: "⛔ [HARNESS] 실행 가능한 read 전처리기는 mutation 및 중첩 런타임 우회가 가능하므로 사용할 수 없습니다.",
		};
	}
	const workdirIssue = requestedWorkdirIssue(toolInput, cwd);
	if (workdirIssue && !(workdirIssue === "mismatch" && normalizedToolName(toolName) === "shell" && explicitlyScopedRead(rawCommand, cwd))) {
		return {
			decision: "block",
			reason: workdirIssue === "invalid"
				? "⛔ [HARNESS] 요청한 workdir가 존재하는 디렉터리인지 검증할 수 없습니다."
				: "⛔ [HARNESS] 요청한 workdir와 훅이 검증한 실행 루트가 다릅니다. 런타임이 workdir를 무시할 수 있으므로 `git -C <절대경로> ...` 또는 PowerShell `Get-Content -LiteralPath <절대경로>`처럼 명령 자체에 대상을 고정하세요.",
		};
	}
	if (process.platform === "win32" && normalizedToolName(toolName) === "shell") {
		const executionRoot = sessionContract.findProjectRoot(dependencies.processCwd || process.cwd());
		const governedRoot = sessionContract.findProjectRoot(cwd);
		if (executionRoot && governedRoot && path.resolve(executionRoot) !== path.resolve(governedRoot) && !explicitlyScopedRead(rawCommand, governedRoot)) {
			return {
				decision: "block",
				reason: `⛔ [HARNESS] Windows login shell root mismatch: actual=${executionRoot}, governed=${governedRoot}. Use an absolute -Path/-LiteralPath read or git -C <absolute-path>; relative shell evidence is invalid.`,
			};
		}
	}

	const resolution = resolveSessionContract({ cwd: rootCwd, sessionId });
	// A derived worker already has a verified, parent-owned contract. An already-BOUND
	// session must never use bootstrap to create a new contract, rebind .session-map.json,
	// or bypass baseline/scope gates.
	if (resolution.status !== sessionContract.STATES.BOUND &&
		resolution.reason !== "derived_delegation_verified" &&
		bootstrapMutationAllowed(toolName, toolInput, cwd, sessionId)) return deferredDeployBlock;
	if (resolution.status !== sessionContract.STATES.BOUND && unboundOrdinaryMutationAllowed(toolName, toolInput, cwd)) return deferredDeployBlock;
	if (resolution.status !== sessionContract.STATES.BOUND &&
		resolution.reason !== "derived_delegation_verified" &&
		routineCommandAllowed(toolName, normalizedToolInput, cwd)) return deferredDeployBlock;
	if (resolution.status === sessionContract.STATES.BOUND) {
		if (resolution.derivedTask?.read_only === true) {
			if (normalizedToolName(toolName) === "file-mutation") {
				return { decision: "block", reason: "⛔ [HARNESS] 이 파생 워커 계약은 read_only이며 파일 변경을 허용하지 않습니다." };
			}
			if (normalizedToolName(toolName) === "shell" && !readOnlyShell(rawCommand, cwd)) {
				return { decision: "block", reason: "⛔ [HARNESS] 이 파생 워커 계약은 read_only이며 변경 가능 셸 명령을 허용하지 않습니다." };
			}
		}
		// Baseline gate: after compaction or session start (and, when the
		// contract sets reack_after_mutations, every N allowed mutations) a
		// bound session must re-read its declared baseline before mutating.
		// Read-only investigation and the ack command itself always pass —
		// the refusal names exactly one recoverable door.
		if (resolution.reason !== "derived_delegation_verified") {
			const baselineShell = normalizedToolName(toolName) === "shell" ? rawCommand.trim() : null;
			const baselineExempt = baselineShell !== null &&
				(readOnlyShell(baselineShell, cwd) || baselineCommandAllowed(baselineShell, sessionId));
			if (!baselineExempt) {
				const declared = resolution.contract.baseline &&
					Array.isArray(resolution.contract.baseline.required_reads) &&
					resolution.contract.baseline.required_reads.length > 0;
				if (declared && !sessionBaseline) {
					return { decision: "block", reason: "⛔ [HARNESS: BASELINE] 계약이 baseline 을 선언했지만 .agents/harness/session-baseline.cjs 헬퍼를 불러올 수 없습니다. 헬퍼를 복구한 뒤 재시도하세요." };
				}
				if (declared) {
					let gate = { required: true, acked: false, ackCommand: null };
					try { gate = sessionBaseline.gateStatus(resolution.projectRoot, sessionId, resolution.contract); } catch { /* unacked, fail-closed */ }
					if (gate.required && !gate.acked) {
						return {
							decision: "block",
							reason: (gate.reason === "contract_changed"
								? "⛔ [HARNESS: BASELINE] 계약이 마지막 ack 이후 바뀌었습니다(contract_digest 불일치) — 바뀐 계약의 baseline 을 다시 읽기 전에는 변경 작업이 차단됩니다. 정확히 실행: "
								: "⛔ [HARNESS: BASELINE] 컨텍스트 epoch " + (gate.epoch || "?") + " 미확인 — compaction/세션 시작 후 계약 baseline 재확인 전에는 변경 작업이 차단됩니다. 정확히 실행: ") + (gate.ackCommand || ("node .agents/harness/session-baseline.cjs ack --session " + sessionId)) + " (읽기 전용 조사는 허용됩니다)",
						};
					}
					if (gate.required && gate.acked) {
						try { sessionBaseline.noteMutation(resolution.projectRoot, sessionId, resolution.contract, data.tool_use_id || data.toolUseId || null); } catch { /* best-effort counter */ }
					}
				}
			}
			// After baseline is satisfied, a bound non-derived session may update its own
			// bound contract's progress file (e.g. valid orchestrator fallback evidence),
			// but never create a new contract or rebind .session-map.json.
			if (bootstrapMutationAllowed(toolName, toolInput, cwd, sessionId, resolution)) return deferredDeployBlock;
		}
		const directAccess = sessionContract.orchestratorFallbackAccess(resolution.contract, resolution.progress);
		if (normalizedToolName(toolName) === "file-mutation") {
			const targets = fileMutationTargets(toolInput);
			if (targets.length === 0) {
				return { decision: "block", reason: "⛔ [HARNESS] 파일 변경 대상을 결정할 수 없어 계약 경로 권한을 검증할 수 없습니다." };
			}
			const denied = targets.filter((target) => !contractAllowsTarget(resolution, target, cwd));
			if (denied.length > 0) {
				return { decision: "block", reason: `⛔ [HARNESS] 계약의 allowed_paths/target_ownership 밖 파일 변경: ${denied.join(", ")}` };
			}
			if (directAccess.required) {
				if (!directAccess.active) {
					return { decision: "block", reason: `⛔ [HARNESS] 오케스트레이터 직접 구현은 차단됩니다 (${directAccess.reason}). governed worker를 위임하거나 계약이 허용한 우회 증거를 기록하세요.` };
				}
				const fallbackDenied = targets.filter((target) => !fallbackAllowsTarget(resolution, directAccess, target, cwd));
				if (fallbackDenied.length > 0) {
					return { decision: "block", reason: `⛔ [HARNESS] 현재 task 직접 우회 범위 밖 파일 변경: ${fallbackDenied.join(", ")}` };
				}
			}
		}
		if (normalizedToolName(toolName) === "shell") {
			const command = rawCommand.trim();
			const readOnly = readOnlyShell(command, cwd);
			const gitIntegration = !readOnly && boundGitMutationAllowed(command, resolution, cwd);
			const trustedReview = reviewInvokerCommand(command, cwd);
			if (!readOnly && !trustedReview && governanceWriteCommand(command, cwd, resolution.projectRoot)) {
				return { decision: "block", reason: "⛔ [HARNESS] 셸 변경 대상이 현재 프로젝트의 계약 경계 밖이거나 거버넌스 경로입니다." };
			}
			if (!readOnly && directAccess.required && !gitIntegration) {
				if (!directAccess.active) {
					return { decision: "block", reason: `⛔ [HARNESS] 오케스트레이터 직접 실행은 차단됩니다 (${directAccess.reason}). 테스트·구현은 governed worker에 위임하세요.` };
				}
				if (!directAccess.exactValidators.includes(command)) {
					return { decision: "block", reason: "⛔ [HARNESS] 셸 명령이 현재 task 직접 우회의 exact_validators에 없습니다." };
				}
			}
			// A bound session is never narrower than an unbound one: whatever the
			// routine policy admits runs without being declared, as long as what it
			// writes stays inside the contract's paths. allowed_shell_commands only
			// adds the contract-required forms the contract deliberately authorizes.
			// A delegated worker stays narrowed to the validators its brief declared.
			// Git mutations keep going through boundGitMutationAllowed, which reads
			// the index to check what a commit actually carries.
			const routine = resolution.reason !== "derived_delegation_verified"
				&& !resolution.derivedTask
				&& !collectUnwrappedStatements(command).some((s) => s.head === "git")
				&& routineCommandAllowed(toolName, normalizedToolInput, cwd)
				&& commandMutationTargets(command, cwd).every((target) => contractAllowsTarget(resolution, target, cwd));
			if (!readOnly && !routine && !trustedReview &&
				!(resolution.contract.allowed_shell_commands || []).includes(command) &&
				!gitIntegration) {
				return {
					decision: "block",
					reason: touchesOwnBindingFiles(command)
						? "⛔ [HARNESS] 셸로는 자기 계약·progress·registry 를 고칠 수 없습니다. 게이트가 셸 명령의 결과를 확인할 수 없기 때문입니다. 파일 쓰기 도구(write/edit/apply_patch)로 같은 변경을 하면 계약↔progress↔registry 정합성을 검사한 뒤 통과합니다. 세션이 죽은 계약을 넘겨받아야 하면 `node .agents/harness/session-contract-recovery.cjs reclaim --contract <id> --session <현재 세션 id>` 를, 제3자 승인이 필요하면 같은 헬퍼의 approve 를 쓰십시오."
						: `${SHELL_CONTRACT_REASON} 계약 밖 경로를 고치는 셸 명령도 같은 이유로 막힙니다.`,
				};
			}
		}
		return deferredDeployBlock;
	}
	if (normalizedToolName(toolName) === "shell" && readOnlyShell(rawCommand, cwd)) return deferredDeployBlock;
	if (normalizedToolName(toolName) === "shell") {
		return {
			decision: "block",
			reason: touchesOwnBindingFiles(rawCommand)
				? "⛔ [HARNESS] 셸로는 계약·progress·registry 를 고칠 수 없습니다. 파일 쓰기 도구(write/edit/apply_patch)로 같은 변경을 하면 정합성을 검사한 뒤 통과합니다. 죽은 계약을 넘겨받으려면 `node .agents/harness/session-contract-recovery.cjs reclaim --contract <id> --session " + sessionId + "` 을, 재시작 뒤 자기 계약을 다시 잡으려면 `node .agents/session-contracts/rebind-session.cjs <id> " + sessionId + "` 을 쓰십시오."
				: SHELL_CONTRACT_REASON,
		};
	}
	const routinePolicy = routineAllowance(resolution.projectRoot);
	const routineMessage = routinePolicy?.default === "allow"
		? "현재 정책이 허용한 일상 로컬 작업은 계약 없이 수행할 수 있습니다."
		: "현재 정책은 일상 로컬 셸 작업에도 계약을 요구합니다.";

	return {
		decision: "block",
		reason: `⛔ [HARNESS] SESSION ${resolution.status} — ${resolution.reason}. 변경을 막습니다.\n` +
		"계약 없이 거버넌스·호스트 정책·공유 진입점·삭제·파괴적/원격·외부 작업은 허용되지 않습니다.\n" +
		routineMessage + "\n\n" +
		"결박 조건:\n" +
		`  1) .agents/session-contracts/.session-map.json에서 ${sessionId}를 정확히 한 active 계약에 결박\n` +
		"  2) registry digest, contract_digest, session_bindings[], progress contract reference를 일치\n" +
		"  3) 병렬 active 계약의 target_ownership 경로가 겹치지 않아야 함\n\n" +
		"계약/registry/progress 파일을 갱신하는 bootstrap 편집과 읽기 전용 조사는 허용됩니다.",
	};
}

function main() {
	const raw = readStdin();
	let data = {};
	try {
		data = JSON.parse(raw || "{}");
	} catch {
		process.stdout.write(JSON.stringify({
			decision: "block",
			reason: "[HARNESS] 세션 계약 관문 입력 JSON을 해석하지 못해 막습니다 (fail-closed).",
		}));
		return;
	}
	sessionRecovery.handleEvent("PreToolUse", raw, data.cwd || process.cwd());
	const output = decide(data);
	if (output) process.stdout.write(JSON.stringify(output));
}

if (require.main === module) {
	try {
		main();
	} catch (error) {
		process.stdout.write(JSON.stringify({
			decision: "block",
			reason: `[HARNESS] 세션 계약 관문 내부 오류로 막습니다 (fail-closed): ${error && error.message || error}`,
		}));
		process.exit(0);
	}
}
module.exports = { approvalCommandAllowed, collectUnwrappedStatements, routineAllowance, routineRefusedSubcommands, routineMutationRefused, governanceWriteCommand, shellRedirectionTargets, splitShellStatements, ambiguousShellWrapper, reviewInvokerCommand, routineCommandAllowed, baselineCommandAllowed, bootstrapMutationAllowed, bootstrapWriteAllowed, contractAllowsTarget, contractPathMatches, decide, entrypointMutationOutsideHelper, entrypointTarget, executableReadCommand, explicitlyScopedRead, fallbackAllowsTarget, fileMutationTargets, main, nestedModelRuntimeCommand, normalizedToolName, patchTargets, readOnlyShell, rebindCommandAllowed, reclaimCommandAllowed, reconstructSingleFilePatch, requestedWorkdirIssue, stateTarget, trustedSessionParserCommand, unboundOrdinaryMutationAllowed, unboundGitMutationAllowed, unboundOrdinaryShellAllowed };
