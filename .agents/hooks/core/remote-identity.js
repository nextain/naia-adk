"use strict";
/**
 * Remote identity gate — core logic shared by the Claude, Codex and pi hooks.
 *
 * Why this exists (2026-09-09 incident): the workspace index catalogued
 * `projects/naia-comm` as the PRIVATE repository `nextain/naia-comm`. A Codex
 * session, after a context compaction erased the fact it had already verified,
 * reconstructed the PUBLIC repository `nextain/naia-comm-public` at that exact
 * path, added it as `origin`, and later pushed seven hours of work to the public
 * `main`. Nothing deterministic compared the checkout's remote with the index,
 * and nothing compared the remote's visibility with the catalogued visibility.
 * The public-release policy existed only as prose.
 *
 * What it checks (default allow; only hard-to-reverse boundaries are gated):
 *
 *  1. Identity: when the command's repository is catalogued in the workspace
 *     index (project-index.yaml `submodules.<name>.path` / `repo`, or
 *     agents-rules.json `local_projects`/`submodules` `entry_point` / `repo`),
 *     the remote it pushes to / adds / sets must name the catalogued
 *     `owner/repo`. A mismatch is blocked outright: the right fix is to change
 *     the index or the remote deliberately, not to approve the push.
 *  2. Visibility escalation: a checkout catalogued `visibility: private` may
 *     not push to a remote that GitHub reports as PUBLIC.
 *  3. Public creation / exposure: `gh repo create --public`, `gh repo edit
 *     --visibility public`, and `git clone`/`git remote` that would place a
 *     *different* repository at a catalogued path need a recorded, single-use,
 *     expiring approval (same shape as the force-push approval).
 *
 * Uncatalogued checkouts (worktrees, tmp clones) are left alone except for
 * rule 3, which is about the public action itself, not the path.
 *
 * This gate is NOT switched off by the `no-harness` marker: that marker relaxes
 * session-contract friction, and this gate belongs to the same class as the
 * force-push and destructive-git guards, which stay on in recovery mode.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const APPROVAL_RELATIVE = path.join(".agents", "work", "public-repository-approval.json");
const AUDIT_RELATIVE = path.join(".agents", "work", "public-repository-audit.jsonl");
const CACHE_RELATIVE = path.join(".agents", "harness", "remote-visibility-cache.json");
const MAX_APPROVAL_MINUTES = 30;
const VISIBILITY_TTL_MS = 30 * 60 * 1000;
const GH_TIMEOUT_MS = 8000;

/* ----------------------------------------------------------------------- */
/* Shell parsing (kept local so the core has no dependency on a host dir).   */

function isPureEchoOrPrintf(text) {
	const src = String(text || "");
	let stripped = "";
	let inSingle = false;
	let ansiSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (inSingle) {
			if (ansiSingle) {
				if (escaped) {
					escaped = false;
					continue;
				}
				if (ch === "\\") {
					escaped = true;
					continue;
				}
			}
			if (ch === "'") {
				inSingle = false;
				ansiSingle = false;
				stripped += "''";
			}
			continue;
		}
		if (inDouble) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === "`" || (ch === "$" && src[i + 1] === "(")) {
				return false;
			}
			if (ch === '"') {
				inDouble = false;
				stripped += '""';
			}
			continue;
		}
		if (escaped) {
			escaped = false;
			stripped += " ";
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "$" && src[i + 1] === "'") {
			inSingle = true;
			ansiSingle = true;
			i++;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			ansiSingle = false;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "`" || (ch === "$" && src[i + 1] === "(") || ((ch === "<" || ch === ">") && src[i + 1] === "(")) {
			return false;
		}
		if (ch === "|" || ch === ";" || ch === "&" || ch === "\r" || ch === "\n") {
			return false;
		}
		if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]))) {
			break;
		}
		stripped += ch;
	}
	if (inSingle || inDouble) return false;
	return /^\s*(?:echo|printf)\s/.test(stripped);
}

function decodeAnsiCEscape(src, idx) {
	// idx points at the character immediately after '\'
	const ch = src[idx];
	if (ch === undefined) return { text: "\\", next: idx };
	switch (ch) {
		case "a": return { text: "\x07", next: idx + 1 };
		case "b": return { text: "\b", next: idx + 1 };
		case "e":
		case "E": return { text: "\x1b", next: idx + 1 };
		case "f": return { text: "\f", next: idx + 1 };
		case "n": return { text: "\n", next: idx + 1 };
		case "r": return { text: "\r", next: idx + 1 };
		case "t": return { text: "\t", next: idx + 1 };
		case "v": return { text: "\v", next: idx + 1 };
		case "\\": return { text: "\\", next: idx + 1 };
		case "'": return { text: "'", next: idx + 1 };
		case '"': return { text: '"', next: idx + 1 };
		case "?": return { text: "?", next: idx + 1 };
		case "x": {
			const m = src.slice(idx + 1, idx + 3).match(/^[0-9a-fA-F]{1,2}/);
			if (m) return { text: String.fromCharCode(parseInt(m[0], 16)), next: idx + 1 + m[0].length };
			return { text: "\\x", next: idx + 1 };
		}
		case "u": {
			const m = src.slice(idx + 1, idx + 5).match(/^[0-9a-fA-F]{1,4}/);
			if (m) return { text: String.fromCodePoint(parseInt(m[0], 16)), next: idx + 1 + m[0].length };
			return { text: "\\u", next: idx + 1 };
		}
		case "U": {
			const m = src.slice(idx + 1, idx + 9).match(/^[0-9a-fA-F]{1,8}/);
			if (m) {
				const cp = parseInt(m[0], 16);
				if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), next: idx + 1 + m[0].length };
			}
			return { text: "\\U", next: idx + 1 };
		}
		case "c": {
			const nextCh = src[idx + 1];
			if (nextCh !== undefined) return { text: String.fromCharCode(nextCh.toUpperCase().charCodeAt(0) ^ 64), next: idx + 2 };
			return { text: "\\c", next: idx + 1 };
		}
		default: {
			if (ch >= "0" && ch <= "7") {
				const m = src.slice(idx, idx + 3).match(/^[0-7]{1,3}/);
				if (m) return { text: String.fromCharCode(parseInt(m[0], 8) & 0xff), next: idx + m[0].length };
			}
			return { text: `\\${ch}`, next: idx + 1 };
		}
	}
}

function readDollarParen(src, startIdx) {
	// startIdx points at '$' of '$('
	let depth = 1;
	let i = startIdx + 2;
	let q = null;
	let esc = false;
	while (i < src.length && depth > 0) {
		const ch = src[i];
		if (esc) { esc = false; i++; continue; }
		if (q === "'") {
			if (ch === "'") q = null;
			i++;
			continue;
		}
		if (q === "$'") {
			if (ch === "\\") { esc = true; i++; continue; }
			if (ch === "'") q = null;
			i++;
			continue;
		}
		if (q === '"') {
			if (ch === "\\") { esc = true; i++; continue; }
			if (ch === '"') q = null;
			i++;
			continue;
		}
		if (ch === "\\") { esc = true; i++; continue; }
		if (ch === "$" && src[i + 1] === "'") { q = "$'"; i += 2; continue; }
		if (ch === "'" || ch === '"') { q = ch; i++; continue; }
		if (ch === "(") depth++;
		else if (ch === ")") depth--;
		i++;
	}
	if (depth === 0) return { inner: src.slice(startIdx + 2, i - 1), next: i };
	return { inner: src.slice(startIdx + 2), next: src.length };
}

function readBacktick(src, startIdx, inDouble = false) {
	// startIdx points at opening '`'
	let i = startIdx + 1;
	let inner = "";
	while (i < src.length) {
		const ch = src[i];
		if (ch === "\\") {
			const nextCh = src[i + 1];
			if (nextCh === "`" || nextCh === "$" || nextCh === "\\" || (inDouble && nextCh === '"')) {
				inner += nextCh;
				i += 2;
				continue;
			}
		}
		if (ch === "`") return { inner, next: i + 1 };
		inner += ch;
		i++;
	}
	return { inner, next: src.length };
}

function extractHeredocSubstitutions(body) {
	const subs = [];
	const src = String(body || "");
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "\\") {
			const nextCh = src[i + 1];
			if (nextCh === "$" || nextCh === "`" || nextCh === "\\" || nextCh === "\n") {
				i++;
				continue;
			}
		}
		if (ch === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
			const { inner, next } = readDollarParen(src, i);
			if (inner.trim()) subs.push(inner);
			i = next - 1;
			continue;
		}
		if (ch === "`") {
			const { inner, next } = readBacktick(src, i, false);
			if (inner.trim()) subs.push(inner);
			i = next - 1;
			continue;
		}
	}
	return subs;
}

const RAW_REDIR_PREFIX = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/;

function shellClausesDetailed(command, depth = 0) {
	if (depth > 5) return [];
	const src = String(command || "");
	const clauses = [];
	const subClauses = [];
	let tokens = [], tokensQ = [], tokensRQ = [], token = "", hasToken = false, tokenQuoted = false, tokenRedirOpQuoted = false, quote = null, escaped = false;
	const flushToken = () => {
		if (token || hasToken) {
			tokens.push(token);
			tokensQ.push(tokenQuoted);
			tokensRQ.push(tokenRedirOpQuoted);
		}
		token = "";
		hasToken = false;
		tokenQuoted = false;
		tokenRedirOpQuoted = false;
	};
	const flushClause = (sep = "") => {
		flushToken();
		if (tokens.length || sep === "(" || sep === ")") {
			Object.defineProperty(tokens, "quoted", { value: tokensQ, enumerable: false, writable: true, configurable: true });
			Object.defineProperty(tokens, "redirOpQuoted", { value: tokensRQ, enumerable: false, writable: true, configurable: true });
			clauses.push({ tokens, sep });
		}
		tokens = [];
		tokensQ = [];
		tokensRQ = [];
	};
	for (let i = 0; i < src.length; i++) {
		const char = src[i];
		if (quote === "$'") {
			if (char === "\\") {
				const dec = decodeAnsiCEscape(src, i + 1);
				token += dec.text;
				i = dec.next - 1;
				continue;
			}
			if (char === "'") { quote = null; continue; }
			token += char;
			continue;
		}
		if (quote === "'") {
			if (char === "'") quote = null;
			else token += char;
			continue;
		}
		if (quote === '"') {
			if (escaped) {
				if (char === "$" || char === "`" || char === '"' || char === "\\" || char === "\n") {
					if (char !== "\n") token += char;
				} else {
					token += "\\" + char;
				}
				escaped = false;
				continue;
			}
			if (char === "\\") { escaped = true; continue; }
			if (char === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
				const { inner, next } = readDollarParen(src, i);
				if (inner.trim()) {
					subClauses.push({ tokens: [], sep: "(" });
					subClauses.push(...shellClausesDetailed(inner, depth + 1));
					subClauses.push({ tokens: [], sep: ")" });
				}
				i = next - 1;
				continue;
			}
			if (char === "`") {
				const { inner, next } = readBacktick(src, i, true);
				if (inner.trim()) {
					subClauses.push({ tokens: [], sep: "(" });
					subClauses.push(...shellClausesDetailed(inner, depth + 1));
					subClauses.push({ tokens: [], sep: ")" });
				}
				i = next - 1;
				continue;
			}
			if (char === '"') quote = null;
			else token += char;
			continue;
		}
		if (escaped) {
			if (char !== "\n") {
				if (!RAW_REDIR_PREFIX.test(token)) tokenRedirOpQuoted = true;
				token += char; hasToken = true; tokenQuoted = true;
			}
			escaped = false;
			continue;
		}
		if (char === "\\") { escaped = true; continue; }
		if (char === "#" && !token) {
			const nl = src.indexOf("\n", i);
			if (nl < 0) break;
			i = nl - 1;
			continue;
		}
		if (char === "$" && src[i + 1] === "'") { if (!RAW_REDIR_PREFIX.test(token)) tokenRedirOpQuoted = true; quote = "$'"; hasToken = true; tokenQuoted = true; i++; continue; }
		if (char === "$" && src[i + 1] === "(" && src[i + 2] !== "(") {
			const { inner, next } = readDollarParen(src, i);
			if (inner.trim()) {
				subClauses.push({ tokens: [], sep: "(" });
				subClauses.push(...shellClausesDetailed(inner, depth + 1));
				subClauses.push({ tokens: [], sep: ")" });
			}
			i = next - 1;
			continue;
		}
		if (char === "`") {
			const { inner, next } = readBacktick(src, i, false);
			if (inner.trim()) {
				subClauses.push({ tokens: [], sep: "(" });
				subClauses.push(...shellClausesDetailed(inner, depth + 1));
				subClauses.push({ tokens: [], sep: ")" });
			}
			i = next - 1;
			continue;
		}
		if (char === "'" || char === '"') { if (!RAW_REDIR_PREFIX.test(token)) tokenRedirOpQuoted = true; quote = char; hasToken = true; tokenQuoted = true; continue; }
		if (char === "|" && src[i + 1] === "|") { flushClause("||"); i++; continue; }
		if (char === "|" && src[i + 1] === "&") { flushClause("|&"); i++; continue; }
		if (char === "&" && src[i + 1] === "&") { flushClause("&&"); i++; continue; }
		if (char === "&" && (/[<>]$/.test(token) || src[i + 1] === ">")) { token += char; continue; }
		if (/[;&|()\r\n]/.test(char)) { flushClause(char); continue; }
		if (/\s/.test(char)) { flushToken(); continue; }
		token += char;
	}
	if (escaped) token += "\\";
	flushClause("");
	return [...clauses, ...subClauses];
}

function shellClauses(command) {
	return shellClausesDetailed(command).filter((c) => c.tokens.length > 0).map((c) => c.tokens);
}

function combineChdir(base, next) {
	if (!next) return base || null;
	if (!base) return next;
	return path.isAbsolute(next) ? next : path.join(base, next);
}

const SHELL_RUNNER_RE = /(?:^|[\\/])(?:sh|bash|dash|zsh|ksh|ash|rbash|fish)(?:\.exe)?$/i;
const PWSH_RUNNER_RE = /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i;
const PWSH_ENC_FLAG_RE = /^-(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|ec|e)(?:[:=]([\s\S]*))?$/i;
const PWSH_CMD_FLAG_RE = /^-(?:command|comman|comma|comm|com|co|c)(?:[:=]([\s\S]*))?$/i;
const SCRIPT_VAL_OPTS = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);

function extractScriptCommandArgs(tokens, startIdx) {
	const cmds = [];
	for (let k = startIdx; k < tokens.length; k++) {
		const fl = tokens[k];
		if (fl === "--") break;
		if (fl === "-t" || fl === "--timing") continue;
		if (SCRIPT_VAL_OPTS.has(fl)) { k++; continue; }
		if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(fl)) continue;
		if (fl === "--command") {
			if (k + 1 < tokens.length) {
				const val = tokens[++k];
				if (val) cmds.push(val);
			}
			continue;
		}
		if (fl.startsWith("--command=")) {
			const val = fl.slice("--command=".length);
			if (val) cmds.push(val);
			continue;
		}
		if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
			for (let pos = 1; pos < fl.length; pos++) {
				const ch = fl[pos];
				if (ch === "c") {
					const attached = fl.slice(pos + 1);
					const val = attached || (k + 1 < tokens.length ? tokens[++k] : "");
					if (val) cmds.push(val);
					break;
				}
				if (ch === "t") break;
				if ("oOBTEIm".includes(ch)) {
					if (pos + 1 >= fl.length) k++;
					break;
				}
			}
		}
	}
	return cmds;
}

function extractScriptCommandArg(tokens, startIdx) {
	const cmds = extractScriptCommandArgs(tokens, startIdx);
	return cmds.length ? cmds[cmds.length - 1] : null;
}

const {
	PASSTHROUGH_PIPE_FILTERS,
	NODE_VALUE_FLAGS,
	parseNpmRunner,
	readPreloadScriptBody,
	extractRubyInterpolations,
	stripScriptComments,
	unescapePrintfText,
	formatPrintfPayload,
	extractMutatingFilterPayload,
	relocateLeadingRedirections,
	stripRedirections,
	unwrapPipeStageTokens,
	readShellInputFile,
	extractInputRedirsFromTokens,
	extractFilterFileOperands,
	parsePnpmYarnRunner,
	createShellRubyEnvState,
	deriveChildRubyEnvState,
	updateShellRubyEnv,
	resolveClauseRubyEnv,
	extractPythonFStringExprs,
	extractJsTemplateExprs,
	extractQuotedStringLiterals,
	applyCompoundIsolationScopes,
	peelPythonTaskRunner,
} = require("./pipe-payload-helpers.cjs");

function extractPipeProducerPayload(tokens, baseDir = null, incomingPipe = null) {
	if (!tokens || !tokens.length) return null;
	const cleanTokens = unwrapPipeStageTokens(stripRedirections(tokens));
	if (!cleanTokens.length) return null;
	const head = path.basename(cleanTokens[0] || "").toLowerCase();
	if (head === "echo") {
		let idx = 1;
		let interpretEscapes = false;
		while (idx < cleanTokens.length && /^-[neE]+$/.test(cleanTokens[idx])) {
			if (cleanTokens[idx].includes("e")) interpretEscapes = true;
			if (cleanTokens[idx].includes("E")) interpretEscapes = false;
			idx++;
		}
		const raw = cleanTokens.slice(idx).join(" ");
		return interpretEscapes ? unescapePrintfText(raw) : raw;
	}
	if (head === "printf") {
		return formatPrintfPayload(cleanTokens);
	}
	if (head === "cat") {
		const chunks = extractInputRedirsFromTokens(tokens, [], baseDir || process.cwd());
		let sawDashStdin = false;
		let afterDash = false;
		for (let idx = 1; idx < cleanTokens.length; idx++) {
			const tok = cleanTokens[idx];
			if (!afterDash && tok === "--") { afterDash = true; continue; }
			if (!afterDash && tok.startsWith("-") && tok !== "-") continue;
			if (tok === "-") { sawDashStdin = true; continue; }
			const body = readShellInputFile(tok, [], baseDir || process.cwd());
			if (body) chunks.push(body);
		}
		if (sawDashStdin && incomingPipe) chunks.unshift(incomingPipe);
		return chunks.length ? chunks.join("\n") : null;
	}
	if (/^(?:head|tail|grep|egrep|fgrep|sort|uniq)$/.test(head)) {
		const chunks = [
			...extractInputRedirsFromTokens(tokens, [], baseDir || process.cwd()),
			...extractFilterFileOperands(head, cleanTokens).map((f) => readShellInputFile(f, [], baseDir || process.cwd())).filter(Boolean),
		];
		if (incomingPipe) chunks.push(incomingPipe);
		return chunks.length ? chunks.join("\n") : null;
	}
	return null;
}

const UV_GLOBAL_VAL_OPTS = new Set([
	"--directory", "--project", "--cache-dir", "--python-preference", "--python-fetch",
	"--config-file", "--color", "--allow-insecure-host",
]);
const UV_RUN_VAL_OPTS = new Set([
	"--from", "--with", "--with-editable", "--with-requirements", "--python", "-p",
	"--directory", "--project", "--index", "--default-index", "--extra-index-url",
	"--find-links", "-f", "--env-file", "--index-url", "-i", "--index-strategy",
	"--keyring-provider", "--resolution", "--prerelease", "--fork-strategy",
	"--exclude-newer", "--config-setting", "-C", "--extra", "--group", "--only-group",
	"--no-group", "--package", "--refresh-package", "--reinstall-package",
	"--upgrade-package", "-P", "--no-build-package", "--no-binary-package",
	"--cache-dir", "--config-file", "--color", "--allow-insecure-host",
	"--python-preference", "--python-fetch", "--link-mode",
]);
const POETRY_VAL_OPTS = new Set(["-C", "--directory", "-P", "--project"]);

function collectClausesWithChdir(command, inheritedChdir = null, depth = 0, baseCwd = null, inheritedRubyEnv = null) {
	return collectClausesWithChdirImpl(command, inheritedChdir, depth, baseCwd, inheritedRubyEnv);
}

function collectClausesWithChdirImpl(command, inheritedChdir = null, depth = 0, baseCwd = null, inheritedRubyEnv = null, outState = null) {
	if (depth > 4) return [{ tokens: [], chdir: inheritedChdir, depthExceeded: true }];
	const out = [];
	const chdirStack = [];
	let dirStack = outState?.dirStack ? [...outState.dirStack] : [];
	let currentChdir = inheritedChdir;
	let prevChdir = outState?.hasPrevDir ? outState.prevDir : null;
	let hasPrevChdir = Boolean(outState?.hasPrevDir);
	const rubyEnvState = createShellRubyEnvState(inheritedRubyEnv);
	const detailed = shellClausesDetailed(command);
	const compoundRanges = applyCompoundIsolationScopes(detailed, {
		getTokens: (d) => d.tokens,
		isPipedIn: (idx) => idx > 0 && (detailed[idx - 1].sep === "|" || detailed[idx - 1].sep === "|&"),
		isPipedOutOrBg: (idx) => detailed[idx].sep === "|" || detailed[idx].sep === "|&" || detailed[idx].sep === "&",
	});
	const compoundStartCounts = new Map();
	const compoundEndCounts = new Map();
	for (const r of compoundRanges) {
		compoundStartCounts.set(r.startIdx, (compoundStartCounts.get(r.startIdx) || 0) + 1);
		compoundEndCounts.set(r.endIdx, (compoundEndCounts.get(r.endIdx) || 0) + 1);
	}
	let pendingPipePayload = null;
	const quoteShell = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
	const resolveBaseDir = (ch) => (ch ? path.resolve(baseCwd || process.cwd(), ch) : (baseCwd || process.cwd()));
	const unwrapCd = (list) => {
		let k = 0;
		const q = Array.isArray(list.quoted) ? list.quoted : null;
		while (k < list.length) {
			const rawTok = String(list[k] || "");
			if (!q?.[k] && (rawTok === "then" || rawTok === "else" || rawTok === "elif" || rawTok === "do" || rawTok === "!" || rawTok === "{" || rawTok === "}")) { k++; continue; }
			if (!q?.[k] && rawTok === "time") {
				k++;
				while (k < list.length && !q?.[k] && (list[k] === "-p" || list[k] === "--")) k++;
				continue;
			}
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTok)) { k++; continue; }
			const h = path.basename(rawTok).toLowerCase();
			if (h === "builtin") {
				k++;
				if (list[k] === "--") k++;
				continue;
			}
			if (h === "command") {
				k++;
				while (k < list.length && String(list[k] || "").startsWith("-")) {
					const fl = String(list[k] || "");
					k++;
					if (fl === "--") break;
					if (/^-[A-Za-z]*[vV]/.test(fl)) return null;
				}
				continue;
			}
			break;
		}
		return k < list.length ? list.slice(k) : null;
	};
	for (let ci = 0; ci < detailed.length; ci++) {
		const { tokens: rawTokens, sep } = detailed[ci];
		const cStarts = compoundStartCounts.get(ci) || 0;
		for (let cs = 0; cs < cStarts; cs++) {
			chdirStack.push({ dir: currentChdir, stack: [...dirStack], prevDir: prevChdir, hasPrevDir: hasPrevChdir });
		}
		const popCompoundEnds = () => {
			const cEnds = compoundEndCounts.get(ci) || 0;
			for (let ce = 0; ce < cEnds; ce++) {
				if (chdirStack.length) {
					const prev = chdirStack.pop();
					currentChdir = prev.dir;
					dirStack = prev.stack;
					prevChdir = prev.prevDir;
					hasPrevChdir = prev.hasPrevDir;
				}
			}
		};
		const prevSep = ci > 0 ? detailed[ci - 1].sep : "";
		const inPipelineOrBg = sep === "|" || sep === "|&" || prevSep === "|" || prevSep === "|&" || sep === "&";
		const tokens = relocateLeadingRedirections(rawTokens);
		const incomingPipe = pendingPipePayload;
		pendingPipePayload = null;
		if (!tokens.length) {
			if (sep === "(") chdirStack.push({ dir: currentChdir, stack: [...dirStack], prevDir: prevChdir, hasPrevDir: hasPrevChdir });
			else if (sep === ")" && chdirStack.length) {
				const prev = chdirStack.pop();
				currentChdir = prev.dir;
				dirStack = prev.stack;
				prevChdir = prev.prevDir;
				hasPrevChdir = prev.hasPrevDir;
			}
			popCompoundEnds();
			continue;
		}
		updateShellRubyEnv(tokens, rubyEnvState);
		const clauseRubyEnv = deriveChildRubyEnvState(tokens, tokens.length, rubyEnvState);
		const collectClausesWithChdir = (cmd, ch, d, cwd) => collectClausesWithChdirImpl(cmd, ch, d, cwd, clauseRubyEnv);
		const cdToks = unwrapCd(tokens);
		const cdHead = cdToks ? cdToks[0] : "";
		if (cdHead === "cd" || cdHead === "pushd") {
			if (!inPipelineOrBg) {
				let target = null;
				for (let k = 1; k < cdToks.length; k++) {
					if (cdToks[k] === "--") { target = cdToks[k + 1] || null; break; }
					if (cdToks[k].startsWith("-") && cdToks[k] !== "-") continue;
					target = cdToks[k];
					break;
				}
				if (target === "-") {
					if (hasPrevChdir) {
						if (cdHead === "pushd") dirStack.push(currentChdir);
						const next = prevChdir;
						prevChdir = currentChdir;
						currentChdir = next;
					}
				} else {
					if (cdHead === "pushd") dirStack.push(currentChdir);
					if (target) {
						prevChdir = currentChdir;
						hasPrevChdir = true;
						currentChdir = combineChdir(currentChdir, target.replace(/^~(?=$|\/)/, process.env.HOME || "~"));
					} else if (cdHead === "cd") {
						prevChdir = currentChdir;
						hasPrevChdir = true;
						currentChdir = process.env.HOME || "~";
					}
				}
			}
			if (sep === "(") chdirStack.push({ dir: currentChdir, stack: [...dirStack], prevDir: prevChdir, hasPrevDir: hasPrevChdir });
			else if (sep === ")" && chdirStack.length) {
				const prev = chdirStack.pop();
				currentChdir = prev.dir;
				dirStack = prev.stack;
				prevChdir = prev.prevDir;
				hasPrevChdir = prev.hasPrevDir;
			}
			popCompoundEnds();
			continue;
		}
		if (cdHead === "popd") {
			if (!inPipelineOrBg && dirStack.length > 0) {
				prevChdir = currentChdir;
				hasPrevChdir = true;
				currentChdir = dirStack.pop();
			}
			if (sep === "(") chdirStack.push({ dir: currentChdir, stack: [...dirStack], prevDir: prevChdir, hasPrevDir: hasPrevChdir });
			else if (sep === ")" && chdirStack.length) {
				const prev = chdirStack.pop();
				currentChdir = prev.dir;
				dirStack = prev.stack;
				prevChdir = prev.prevDir;
				hasPrevChdir = prev.hasPrevDir;
			}
			popCompoundEnds();
			continue;
		}
		let clauseChdir = currentChdir;
		let unwrappedShell = false;
		for (let i = 0; i < tokens.length; i++) {
			const head = path.basename(tokens[i] || "").toLowerCase();
			if (head === "env") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if ((fl === "-C" || fl === "--chdir") && k + 1 < tokens.length) {
						clauseChdir = combineChdir(clauseChdir, tokens[++k]);
						continue;
					}
					if (fl.startsWith("-C") && fl.length > 2) {
						clauseChdir = combineChdir(clauseChdir, fl.slice(2));
						continue;
					}
					if (fl.startsWith("--chdir=")) {
						clauseChdir = combineChdir(clauseChdir, fl.slice("--chdir=".length));
						continue;
					}
					if ((fl === "-S" || fl === "--split-string" || /^-(?!-)[A-Za-z0]*S$/.test(fl)) && k + 1 < tokens.length) {
						const splitPayload = tokens[++k];
						if (splitPayload) out.push(...collectClausesWithChdir(splitPayload, clauseChdir, depth + 1, baseCwd));
						continue;
					}
					if (fl.startsWith("--split-string=")) {
						const splitPayload = fl.slice("--split-string=".length);
						if (splitPayload) out.push(...collectClausesWithChdir(splitPayload, clauseChdir, depth + 1, baseCwd));
						continue;
					}
					const gluedSplit = fl.match(/^-(?!-)[A-Za-z0]*S([\s\S]+)$/);
					if (gluedSplit) {
						out.push(...collectClausesWithChdir(gluedSplit[1], clauseChdir, depth + 1, baseCwd));
						continue;
					}
					if (/^(?:-u|--unset|-a|--argv0)$/.test(fl)) { k++; continue; }
					if (!fl.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
				}
			} else if (head === "uv" || head === "uvx" || head === "poetry") {
				const globalOpts = (head === "uv" || head === "uvx") ? UV_GLOBAL_VAL_OPTS : POETRY_VAL_OPTS;
				const runOpts = (head === "uv" || head === "uvx") ? UV_RUN_VAL_OPTS : POETRY_VAL_OPTS;
				let k = i + 1;
				let uvChdir = clauseChdir;
				let enterRun = head === "uvx";
				if (!enterRun) {
					while (k < tokens.length) {
						const fl = tokens[k];
						if (fl === "--") { k = tokens.length; break; }
						if (!fl.startsWith("-")) break;
						if ((fl === "--directory" || (head === "poetry" && fl === "-C")) && k + 1 < tokens.length) {
							uvChdir = combineChdir(uvChdir, tokens[++k]);
							k++;
							continue;
						}
						if (fl.startsWith("--directory=")) {
							uvChdir = combineChdir(uvChdir, fl.slice("--directory=".length));
							k++;
							continue;
						}
						if (head === "poetry" && fl.startsWith("-C") && fl.length > 2) {
							uvChdir = combineChdir(uvChdir, fl.slice(2));
							k++;
							continue;
						}
						if (globalOpts.has(fl) && k + 1 < tokens.length) { k += 2; continue; }
						k++;
					}
					if (k < tokens.length && tokens[k] === "run") {
						k++;
						enterRun = true;
					}
				}
				if (enterRun) {
					let rest = null;
					while (k < tokens.length) {
						const fl = tokens[k];
						if (fl === "--") { k++; break; }
						if (!fl.startsWith("-")) break;
						if ((fl === "--directory" || (head === "poetry" && fl === "-C")) && k + 1 < tokens.length) {
							uvChdir = combineChdir(uvChdir, tokens[++k]);
							k++;
							continue;
						}
						if (fl.startsWith("--directory=")) {
							uvChdir = combineChdir(uvChdir, fl.slice("--directory=".length));
							k++;
							continue;
						}
						if (head === "poetry" && fl.startsWith("-C") && fl.length > 2) {
							uvChdir = combineChdir(uvChdir, fl.slice(2));
							k++;
							continue;
						}
						if (head === "uv") {
							if ((fl === "--script" || fl === "--gui-script") && k + 1 < tokens.length) {
								rest = ["python3", tokens[k + 1], ...tokens.slice(k + 2)];
								break;
							}
							if (fl.startsWith("--script=") || fl.startsWith("--gui-script=")) {
								const target = fl.slice(fl.indexOf("=") + 1);
								if (target) { rest = ["python3", target, ...tokens.slice(k + 1)]; break; }
							}
							if ((fl === "-m" || fl === "--module") && k + 1 < tokens.length) {
								rest = ["python3", "-m", tokens[k + 1], ...tokens.slice(k + 2)];
								break;
							}
							if (fl.startsWith("--module=")) {
								const target = fl.slice("--module=".length);
								if (target) { rest = ["python3", "-m", target, ...tokens.slice(k + 1)]; break; }
							}
							if (fl.startsWith("-m") && fl.length > 2) {
								rest = ["python3", "-m", fl.slice(2), ...tokens.slice(k + 1)];
								break;
							}
						}
						if ((runOpts.has(fl) || /^(?:--constraints|-c|--overrides|--build-constraints|-b|--exclude-newer-package|--config-settings-package)$/.test(fl)) && k + 1 < tokens.length) { k += 2; continue; }
						k++;
					}
					if (!rest) rest = tokens.slice(k);
					clauseChdir = uvChdir;
					if (rest.length) {
						out.push(...collectClausesWithChdir(rest.map(quoteShell).join(" "), uvChdir, depth + 1, baseCwd));
					}
					break;
				}
			} else if (head === "pdm" || head === "hatch" || head === "rye" || head === "pipenv") {
				const parsed = peelPythonTaskRunner(head, tokens, i + 1);
				if (parsed && parsed.isRun) {
					let runnerChdir = clauseChdir;
					for (const cd of parsed.chdirs) runnerChdir = combineChdir(runnerChdir, cd);
					clauseChdir = runnerChdir;
					if (parsed.nextIdx < tokens.length) {
						if (parsed.headOverride) tokens[parsed.nextIdx] = parsed.headOverride;
						i = parsed.nextIdx - 1;
						continue;
					}
					break;
				}
			} else if (head === "npx" || head === "bunx" || head === "pnpx" || head === "npm") {
				const parsed = parseNpmRunner(tokens, i + 1, head === "npm");
				if (parsed.isExec) {
					if (parsed.callCmd !== null) {
						out.push(...collectClausesWithChdir(parsed.callCmd, clauseChdir, depth + 1, baseCwd));
						break;
					}
					if (parsed.nextIdx < tokens.length) {
						out.push(...collectClausesWithChdir(tokens.slice(parsed.nextIdx).map(quoteShell).join(" "), clauseChdir, depth + 1, baseCwd));
						break;
					}
				}
			} else if (head === "pnpm" || head === "yarn") {
				const parsed = parsePnpmYarnRunner(tokens, i + 1, false);
				let pkgChdir = clauseChdir;
				for (const d of parsed.chdirs) pkgChdir = combineChdir(pkgChdir, d);
				clauseChdir = pkgChdir;
				if (parsed.isExec && parsed.shellCmd !== null) {
					out.push(...collectClausesWithChdir(parsed.shellCmd, pkgChdir, depth + 1, baseCwd));
					break;
				}
				if (parsed.isExec && parsed.nextIdx < tokens.length) {
					out.push(...collectClausesWithChdir(tokens.slice(parsed.nextIdx).map(quoteShell).join(" "), pkgChdir, depth + 1, baseCwd));
					break;
				}
			} else if (head === "sudo") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if ((fl === "-D" || fl === "--chdir") && k + 1 < tokens.length) {
						clauseChdir = combineChdir(clauseChdir, tokens[++k]);
						continue;
					}
					if (fl.startsWith("--chdir=")) {
						clauseChdir = combineChdir(clauseChdir, fl.slice("--chdir=".length));
						continue;
					}
					if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)$/.test(fl)) { k++; continue; }
					if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)=/.test(fl)) continue;
					if (fl.startsWith("--")) continue;
					if (fl.startsWith("-") && fl.length > 1) {
						for (let j = 1; j < fl.length; j++) {
							const ch = fl[j];
							if (ch === "D") {
								const val = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : "");
								if (val) clauseChdir = combineChdir(clauseChdir, val);
								break;
							}
							if ("RTtChruUgp".includes(ch)) {
								if (j + 1 >= fl.length && k + 1 < tokens.length) k++;
								break;
							}
						}
						continue;
					}
					if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
				}
			} else if (head === "eval") {
				const evalToks = tokens[i + 1] === "--" ? tokens.slice(i + 2) : tokens.slice(i + 1);
				const evalPayload = evalToks.join(" ");
				if (evalPayload.trim()) {
					const evalState = { dir: currentChdir, dirStack: [...dirStack], prevDir: prevChdir, hasPrevDir: hasPrevChdir };
					out.push(...collectClausesWithChdirImpl(evalPayload, clauseChdir, depth + 1, baseCwd, clauseRubyEnv, evalState));
					if (clauseChdir === currentChdir && !inPipelineOrBg) {
						currentChdir = evalState.dir;
						dirStack = evalState.dirStack;
						prevChdir = evalState.prevDir;
						hasPrevChdir = evalState.hasPrevDir;
					}
				}
				break;
			} else if (head === "flock") {
				let afterDash = false;
				let sawLockfile = false;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (!afterDash && fl === "--") { afterDash = true; continue; }
					if (!afterDash && fl.startsWith("-")) {
						if (/^(?:-w|--timeout|--wait|-E|--conflict-exit-code)$/.test(fl)) { k++; continue; }
						if (/^--(?:timeout|wait|conflict-exit-code)=/.test(fl)) continue;
						const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
						if (shortC) {
							const cmdStr = shortC[1] || (k + 1 < tokens.length ? tokens[k + 1] : "");
							if (cmdStr) out.push(...collectClausesWithChdir(cmdStr, clauseChdir, depth + 1, baseCwd));
							break;
						}
						if (fl === "--command" && k + 1 < tokens.length) {
							out.push(...collectClausesWithChdir(tokens[k + 1], clauseChdir, depth + 1, baseCwd));
							break;
						}
						if (fl.startsWith("--command=")) {
							out.push(...collectClausesWithChdir(fl.slice("--command=".length), clauseChdir, depth + 1, baseCwd));
							break;
						}
						continue;
					}
					if (!sawLockfile) {
						sawLockfile = true;
						continue;
					}
					const wrappedTokens = tokens.slice(k);
					if (wrappedTokens.length) {
						out.push(...collectClausesWithChdir(wrappedTokens.map(quoteShell).join(" "), clauseChdir, depth + 1, baseCwd));
					}
					break;
				}
				break;
			} else if (head === "script") {
				const cmds = extractScriptCommandArgs(tokens, i + 1);
				if (cmds.length > 0) {
					for (const cmdStr of cmds) {
						out.push(...collectClausesWithChdir(cmdStr, clauseChdir, depth + 1, baseCwd));
					}
				} else {
					for (let k = i + 1; k < tokens.length; k++) {
						const fl = tokens[k];
						if (tokens.redirOpQuoted && tokens.redirOpQuoted[k]) continue;
						if (/^\d*<<<$/.test(fl) && k + 1 < tokens.length) {
							out.push(...collectClausesWithChdir(tokens[++k], clauseChdir, depth + 1, baseCwd));
							continue;
						}
						const gluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
						if (gluedHere) {
							out.push(...collectClausesWithChdir(gluedHere[1], clauseChdir, depth + 1, baseCwd));
							continue;
						}
						let inFile = null;
						if (/^\d*<$/.test(fl) && k + 1 < tokens.length) {
							inFile = tokens[++k];
						} else {
							const gluedIn = fl.match(/^\d*<(?![<&(>])(.+)$/);
							if (gluedIn) inFile = gluedIn[1];
						}
						if (inFile && !/[$`]/.test(inFile)) {
							try {
								const resolved = path.resolve(resolveBaseDir(clauseChdir), inFile);
								const st = fs.statSync(resolved);
								if (st.isFile() && st.size > 0 && st.size <= 262144) {
									const body = fs.readFileSync(resolved, "utf8");
									if (body.trim()) out.push(...collectClausesWithChdir(body, clauseChdir, depth + 1, baseCwd));
								}
							} catch {}
						}
					}
					if (incomingPipe) {
						out.push(...collectClausesWithChdir(incomingPipe, clauseChdir, depth + 1, baseCwd));
					}
				}
				break;
			} else if (/^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
				let codeStr = null;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (!codeStr && k + 1 < tokens.length) {
							const body = readShellInputFile(tokens[k + 1], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) codeStr = body;
						}
						break;
					}
					if (fl === "--check-hash-based-pycs") { k++; continue; }
					if (fl.startsWith("--check-hash-based-pycs=")) continue;
					if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(fl)) continue;
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
					if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
						let stopPy = false;
						for (let pos = 1; pos < fl.length; pos++) {
							const ch = fl[pos];
							if (ch === "W" || ch === "X" || ch === "Q") {
								if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
								break;
							}
							if (ch === "c") {
								const attached = fl.slice(pos + 1);
								codeStr = attached || (k + 1 < tokens.length ? tokens[k + 1] : null);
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
					if (!fl.startsWith("-")) {
						const body = readShellInputFile(fl, clauseChdir ? [clauseChdir] : [], baseCwd);
						if (body) codeStr = body;
						break;
					}
				}
				if (codeStr) {
					const extracted = extractScriptHeredocCommands(codeStr);
					if (extracted) out.push(...collectClausesWithChdir(extracted, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (/^(?:node(?:\d+(?:\.\d+)*)?|nodejs|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) {
				const snippets = [];
				let sawInlineOrScript = false;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (!sawInlineOrScript && k + 1 < tokens.length) {
							const body = readShellInputFile(tokens[k + 1], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) snippets.push(body);
						}
						break;
					}
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
					if (/^(?:-r|--require|--import|--loader|--experimental-loader|--preload)$/.test(fl) && k + 1 < tokens.length) {
						const reqBody = readPreloadScriptBody(tokens[++k], clauseChdir ? [clauseChdir] : [], baseCwd, readShellInputFile);
						if (reqBody) snippets.push(reqBody);
						continue;
					}
					if (/^(?:--require|--import|--loader|--experimental-loader|--preload)=/.test(fl)) {
						const reqBody = readPreloadScriptBody(fl.slice(fl.indexOf("=") + 1), clauseChdir ? [clauseChdir] : [], baseCwd, readShellInputFile);
						if (reqBody) snippets.push(reqBody);
						continue;
					}
					if (NODE_VALUE_FLAGS.has(fl)) {
						k++;
						continue;
					}
					if (fl === "-e" || fl === "--eval" || fl === "-p" || fl === "--print") {
						if (k + 1 < tokens.length) snippets.push(tokens[++k]);
						sawInlineOrScript = true;
						continue;
					}
					if (fl.startsWith("--eval=")) {
						snippets.push(fl.slice("--eval=".length));
						sawInlineOrScript = true;
						continue;
					}
					if (fl.startsWith("--print=")) {
						snippets.push(fl.slice("--print=".length));
						sawInlineOrScript = true;
						continue;
					}
					const shortE = fl.match(/^-(?!-)[A-Za-df-oq-z]*[ep]+([\s\S]*)$/);
					if (shortE) {
						const codePart = shortE[1] || (k + 1 < tokens.length ? tokens[++k] : null);
						if (codePart) snippets.push(codePart);
						sawInlineOrScript = true;
						continue;
					}
					if (!fl.startsWith("-")) {
						if (!sawInlineOrScript) {
							const body = readShellInputFile(fl, clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) snippets.push(body);
						}
						break;
					}
				}
				if (snippets.length) {
					const extracted = extractScriptHeredocCommands(snippets.join("\n"), { lang: "js" });
					if (extracted) out.push(...collectClausesWithChdir(extracted, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (/^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
				const snippets = [];
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (k + 1 < tokens.length) {
							const body = readShellInputFile(tokens[k + 1], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) snippets.push(body);
						}
						break;
					}
					if (/^--(?:run|process-begin|process-code|process-end)$/.test(fl) && k + 1 < tokens.length) {
						snippets.push(tokens[++k]);
						continue;
					}
					const codeEq = fl.match(/^--(?:run|process-begin|process-code|process-end)=([\s\S]*)$/);
					if (codeEq) { snippets.push(codeEq[1]); continue; }
					if (/^--(?:file|process-file)$/.test(fl) && k + 1 < tokens.length) {
						const body = readShellInputFile(tokens[++k], clauseChdir ? [clauseChdir] : [], baseCwd);
						if (body) snippets.push(body);
						continue;
					}
					const fileEq = fl.match(/^--(?:file|process-file)=([\s\S]+)$/);
					if (fileEq) {
						const body = readShellInputFile(fileEq[1], clauseChdir ? [clauseChdir] : [], baseCwd);
						if (body) snippets.push(body);
						continue;
					}
					if (/^--(?:php-ini|define|zend-extension|server|docroot)$/.test(fl) && k + 1 < tokens.length) { k++; continue; }
					if (fl.startsWith("--")) continue;
					if (fl.startsWith("-") && fl.length > 1) {
						for (let pos = 1; pos < fl.length; pos++) {
							const ch = fl[pos];
							if (ch === "r" || ch === "B" || ch === "R" || ch === "E") {
								const attached = fl.slice(pos + 1);
								if (attached) snippets.push(attached);
								else if (k + 1 < tokens.length) snippets.push(tokens[++k]);
								break;
							}
							if (ch === "f" || ch === "F") {
								const attached = fl.slice(pos + 1);
								const target = attached || (k + 1 < tokens.length ? tokens[++k] : "");
								if (target) {
									const body = readShellInputFile(target, clauseChdir ? [clauseChdir] : [], baseCwd);
									if (body) snippets.push(body);
								}
								break;
							}
							if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t") {
								if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
								break;
							}
						}
						continue;
					}
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
					if (!fl.startsWith("-")) {
						const body = readShellInputFile(fl, clauseChdir ? [clauseChdir] : [], baseCwd);
						if (body) snippets.push(body);
						break;
					}
				}
				if (snippets.length) {
					const extracted = extractScriptHeredocCommands(snippets.join("\n"));
					if (extracted) out.push(...collectClausesWithChdir(extracted, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (/^(?:ruby|perl)(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
				const isRubyHead = /^ruby/i.test(head);
				const snippets = [];
				const rubyIncludeDirs = [];
				const rubyReqArgs = [];
				if (isRubyHead) {
					const rubyEnv = resolveClauseRubyEnv(tokens, i, rubyEnvState);
					rubyIncludeDirs.push(...rubyEnv.includeDirs);
					rubyReqArgs.push(...rubyEnv.reqArgs);
				}
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (!snippets.length && k + 1 < tokens.length) {
							const body = readShellInputFile(tokens[k + 1], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) snippets.push(body);
						}
						break;
					}
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
					if (/^--(?:encoding|external-encoding|internal-encoding)$/.test(fl) && k + 1 < tokens.length) { k++; continue; }
					if (fl.startsWith("--")) continue;
					if (fl.startsWith("-") && fl.length > 1) {
						for (let pos = 1; pos < fl.length; pos++) {
							const ch = fl[pos];
							if (ch === "e" || (!isRubyHead && ch === "E")) {
								const attached = fl.slice(pos + 1);
								if (attached) snippets.push(attached);
								else if (k + 1 < tokens.length) snippets.push(tokens[++k]);
								break;
							}
							if (isRubyHead) {
								if (ch === "C") {
									const dirArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
									if (dirArg) clauseChdir = clauseChdir ? path.resolve(clauseChdir, dirArg) : dirArg;
									break;
								}
								if (ch === "r") {
									const reqArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
									if (reqArg) rubyReqArgs.push(reqArg);
									break;
								}
								if (ch === "I") {
									const incArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
									for (const d of String(incArg || "").split(path.delimiter)) {
										if (d.trim()) rubyIncludeDirs.push(d.trim());
									}
									break;
								}
								if ("EFKx".includes(ch)) {
									if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
									break;
								}
							} else {
								if ("IMm".includes(ch)) {
									if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
									break;
								}
								if ("CDx".includes(ch)) break;
							}
						}
						continue;
					}
					if (!snippets.length) {
						const body = readShellInputFile(fl, clauseChdir ? [clauseChdir] : [], baseCwd);
						if (body) snippets.push(body);
						break;
					}
				}
				for (const reqArg of rubyReqArgs) {
					const reqBody = readPreloadScriptBody(reqArg, clauseChdir ? [clauseChdir] : [], baseCwd, readShellInputFile, [".rb"], rubyIncludeDirs);
					if (reqBody) snippets.push(reqBody);
				}
				if (snippets.length) {
					const extracted = extractScriptHeredocCommands(snippets.join("\n"), { lang: isRubyHead ? "ruby" : "hash" });
					if (extracted) out.push(...collectClausesWithChdir(extracted, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (/^deno(?:\.exe)?$/i.test(head)) {
				let codeStr = null;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (!codeStr && k + 1 < tokens.length) {
							const body = readShellInputFile(tokens[k + 1], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) codeStr = body;
						}
						break;
					}
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
					if (fl === "eval") {
						let evalIdx = k + 1;
						while (evalIdx < tokens.length) {
							const evTok = tokens[evalIdx];
							if (evTok === "--") { evalIdx += 1; break; }
							if (!/^--?[a-zA-Z]/.test(evTok)) break;
							if (/^(?:--ext|--import-map|--config|-c|--lock|--preload|--conditions|--env-file|--location|--cert|--seed|--log-level|-L|--v8-flags|--permission-set|-P)$/.test(evTok) && evalIdx + 1 < tokens.length) {
								evalIdx += 2;
							} else {
								evalIdx += 1;
							}
						}
						if (evalIdx < tokens.length) codeStr = tokens[evalIdx];
						break;
					}
					if (fl === "run") {
						let runIdx = k + 1;
						while (runIdx < tokens.length) {
							const rTok = tokens[runIdx];
							if (rTok === "--") { runIdx += 1; break; }
							if (!/^--?[a-zA-Z]/.test(rTok)) break;
							if (/^(?:--ext|--import-map|--config|-c|--lock|--preload|--conditions|--env-file|--location|--cert|--seed|--log-level|-L|--v8-flags|--permission-set|-P)$/.test(rTok) && runIdx + 1 < tokens.length) {
								runIdx += 2;
							} else {
								runIdx += 1;
							}
						}
						if (runIdx < tokens.length) {
							const body = readShellInputFile(tokens[runIdx], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) codeStr = body;
						}
						break;
					}
					if (!fl.startsWith("-")) {
						const body = readShellInputFile(fl, clauseChdir ? [clauseChdir] : [], baseCwd);
						if (body) codeStr = body;
						break;
					}
				}
				if (codeStr) {
					const extracted = extractScriptHeredocCommands(codeStr);
					if (extracted) out.push(...collectClausesWithChdir(extracted, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (/^bun(?:\.exe)?$/i.test(head)) {
				const snippets = [];
				let sawInlineOrScript = false;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (!sawInlineOrScript && k + 1 < tokens.length) {
							const body = readShellInputFile(tokens[k + 1], clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) snippets.push(body);
						}
						break;
					}
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
					if (/^\d*(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
					if (/^(?:--preload|-r)$/.test(fl) && k + 1 < tokens.length) {
						const reqBody = readPreloadScriptBody(tokens[++k], clauseChdir ? [clauseChdir] : [], baseCwd, readShellInputFile);
						if (reqBody) snippets.push(reqBody);
						continue;
					}
					if (fl.startsWith("--preload=")) {
						const reqBody = readPreloadScriptBody(fl.slice("--preload=".length), clauseChdir ? [clauseChdir] : [], baseCwd, readShellInputFile);
						if (reqBody) snippets.push(reqBody);
						continue;
					}
					if (fl === "--cwd" && k + 1 < tokens.length) {
						const dirArg = tokens[++k];
						if (dirArg) clauseChdir = clauseChdir ? path.resolve(clauseChdir, dirArg) : dirArg;
						continue;
					}
					if (fl.startsWith("--cwd=")) {
						const dirArg = fl.slice("--cwd=".length);
						if (dirArg) clauseChdir = clauseChdir ? path.resolve(clauseChdir, dirArg) : dirArg;
						continue;
					}
					if (/^(?:--config|-c|--env-file|--conditions|--tsconfig-override|--define|-d|--loader|--port|--user-agent|--origin)$/.test(fl)) {
						k++;
						continue;
					}
					if (fl === "-e" || fl === "--eval" || fl === "-p" || fl === "--print") {
						if (k + 1 < tokens.length) snippets.push(tokens[++k]);
						sawInlineOrScript = true;
						continue;
					}
					if (fl.startsWith("--eval=")) {
						snippets.push(fl.slice("--eval=".length));
						sawInlineOrScript = true;
						continue;
					}
					if (fl.startsWith("--print=")) {
						snippets.push(fl.slice("--print=".length));
						sawInlineOrScript = true;
						continue;
					}
					const shortE = fl.match(/^-(?!-)[A-Za-df-oq-z]*[ep]+([\s\S]*)$/);
					if (shortE) {
						const codePart = shortE[1] || (k + 1 < tokens.length ? tokens[++k] : null);
						if (codePart) snippets.push(codePart);
						sawInlineOrScript = true;
						continue;
					}
					if (fl === "run") continue;
					if (!fl.startsWith("-")) {
						if (!sawInlineOrScript) {
							const body = readShellInputFile(fl, clauseChdir ? [clauseChdir] : [], baseCwd);
							if (body) snippets.push(body);
						}
						break;
					}
				}
				if (snippets.length) {
					const extracted = extractScriptHeredocCommands(snippets.join("\n"), { lang: "js" });
					if (extracted) out.push(...collectClausesWithChdir(extracted, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (head === "su" || head === "runuser") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (k + 1 < tokens.length && !tokens[k + 1].startsWith("-")) {
							out.push(...collectClausesWithChdir(tokens.slice(k + 1).map(quoteShell).join(" "), clauseChdir, depth + 1, baseCwd));
							break;
						}
						continue;
					}
					if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(fl)) { k++; continue; }
					if ((fl === "--command" || fl === "--session-command") && k + 1 < tokens.length) {
						out.push(...collectClausesWithChdir(tokens[k + 1], clauseChdir, depth + 1, baseCwd));
						break;
					}
					if (fl.startsWith("--command=") || fl.startsWith("--session-command=")) {
						out.push(...collectClausesWithChdir(fl.slice(fl.indexOf("=") + 1), clauseChdir, depth + 1, baseCwd));
						break;
					}
					const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
					if (shortC) {
						const cmdStr = shortC[1] || (k + 1 < tokens.length ? tokens[k + 1] : "");
						if (cmdStr) out.push(...collectClausesWithChdir(cmdStr, clauseChdir, depth + 1, baseCwd));
						break;
					}
				}
				break;
			} else if (head === "xargs" && incomingPipe) {
				let replStr = null;
				let cmdIdx = tokens.length;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") { cmdIdx = k + 1; break; }
					if (fl === "-I" && k + 1 < tokens.length) { replStr = tokens[++k]; continue; }
					if (fl.startsWith("-I") && fl.length > 2) { replStr = fl.slice(2); continue; }
					if (fl.startsWith("--replace=")) { replStr = fl.slice("--replace=".length); continue; }
					if (fl === "--replace" || fl === "-i") { replStr = "{}"; continue; }
					if (/^(?:-a|-d|-E|-L|-n|-P|-s|--arg-file|--delimiter|--eof|--max-lines|--max-args|--max-procs|--max-chars|--process-slot-var)$/.test(fl)) { k++; continue; }
					if (fl.startsWith("-")) continue;
					cmdIdx = k;
					break;
				}
				const cmdTokens = tokens.slice(cmdIdx);
				if (cmdTokens.length) {
					const substituted = replStr
						? cmdTokens.map((tok) => tok.split(replStr).join(incomingPipe))
						: cmdTokens;
					out.push(...collectClausesWithChdir(substituted.map(quoteShell).join(" "), clauseChdir, depth + 1, baseCwd));
					if (cmdTokens.some((tok) => SHELL_RUNNER_RE.test(tok) || PWSH_RUNNER_RE.test(tok))) {
						out.push(...collectClausesWithChdir(incomingPipe, clauseChdir, depth + 1, baseCwd));
					}
				} else {
					out.push(...collectClausesWithChdir(incomingPipe, clauseChdir, depth + 1, baseCwd));
				}
				break;
			} else if (head === "start-stop-daemon") {
				let ssdDir = clauseChdir;
				let ssdExec = null;
				let dashIdx = -1;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") { dashIdx = k; break; }
					if ((fl === "-d" || fl === "--chdir") && k + 1 < tokens.length) { ssdDir = combineChdir(ssdDir, tokens[++k]); continue; }
					if (fl.startsWith("-d") && fl.length > 2) { ssdDir = combineChdir(ssdDir, fl.slice(2)); continue; }
					if (fl.startsWith("--chdir=")) { ssdDir = combineChdir(ssdDir, fl.slice("--chdir=".length)); continue; }
					if ((fl === "-x" || fl === "--exec" || fl === "-a" || fl === "--startas") && k + 1 < tokens.length) { ssdExec = tokens[++k]; continue; }
					if ((fl.startsWith("-x") || fl.startsWith("-a")) && fl.length > 2) { ssdExec = fl.slice(2); continue; }
					if (fl.startsWith("--exec=") || fl.startsWith("--startas=")) { ssdExec = fl.slice(fl.indexOf("=") + 1); continue; }
					if (/^(?:-p|--pidfile|-n|--name|-u|--user|-g|--group|-c|--chuid|-r|--chroot|-N|--nicelevel|-P|--procsched|-I|--iosched|-k|--umask|-O|--output|-s|--signal|-R|--retry)$/.test(fl)) { k++; continue; }
				}
				const extraArgs = dashIdx >= 0 ? tokens.slice(dashIdx + 1) : [];
				if (ssdExec) {
					const innerTokens = [ssdExec, ...extraArgs];
					out.push(...collectClausesWithChdir(innerTokens.map(quoteShell).join(" "), ssdDir, depth + 1, baseCwd));
				} else if (extraArgs.length) {
					out.push(...collectClausesWithChdir(extraArgs.map(quoteShell).join(" "), ssdDir, depth + 1, baseCwd));
				}
				clauseChdir = ssdDir;
				break;
			} else if (PWSH_RUNNER_RE.test(tokens[i])) {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					const encM = fl.match(PWSH_ENC_FLAG_RE);
					if (encM) {
						const b64 = encM[1] !== undefined ? encM[1] : (k + 1 < tokens.length ? tokens[k + 1] : "");
						if (b64) {
							try {
								const decoded = Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf16le");
								if (decoded.trim()) out.push(...collectClausesWithChdir(decoded, clauseChdir, depth + 1, baseCwd));
							} catch {}
						}
						unwrappedShell = true;
						break;
					}
					const cmdM = fl.match(PWSH_CMD_FLAG_RE);
					if (cmdM) {
						const payload = cmdM[1] !== undefined
							? [cmdM[1], ...tokens.slice(k + 1)].join(" ")
							: (k + 1 < tokens.length ? tokens.slice(k + 1).join(" ") : "");
						if (payload.trim()) out.push(...collectClausesWithChdir(payload, clauseChdir, depth + 1, baseCwd));
						unwrappedShell = true;
						break;
					}
				}
				break;
			}
			if (SHELL_RUNNER_RE.test(tokens[i])) {
				let afterDashDash = false;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					const isQuotedRedir = Boolean(tokens.redirOpQuoted && tokens.redirOpQuoted[k]);
					if (!isQuotedRedir && /^\d*<<<$/.test(fl) && k + 1 < tokens.length) {
						out.push(...collectClausesWithChdir(tokens[k + 1], clauseChdir, depth + 1, baseCwd));
						unwrappedShell = true;
						k++;
						continue;
					}
					const gluedHere = !isQuotedRedir ? fl.match(/^\d*<<<([\s\S]+)$/) : null;
					if (gluedHere) {
						out.push(...collectClausesWithChdir(gluedHere[1], clauseChdir, depth + 1, baseCwd));
						unwrappedShell = true;
						continue;
					}
					let inFile = null;
					if (!isQuotedRedir) {
						if (/^\d*<$/.test(fl) && k + 1 < tokens.length) {
							inFile = tokens[++k];
						} else {
							const gluedIn = fl.match(/^\d*<(?![<&(>])(.+)$/);
							if (gluedIn) inFile = gluedIn[1];
						}
					}
					if (inFile && !/[$`]/.test(inFile)) {
						try {
							const resolved = path.resolve(resolveBaseDir(clauseChdir), inFile);
							const st = fs.statSync(resolved);
							if (st.isFile() && st.size > 0 && st.size <= 262144) {
								const body = fs.readFileSync(resolved, "utf8");
								if (body.trim()) out.push(...collectClausesWithChdir(body, clauseChdir, depth + 1, baseCwd));
								unwrappedShell = true;
							}
						} catch {}
						continue;
					}
					if (fl === "--") { afterDashDash = true; continue; }
					if (afterDashDash) continue;
					if (/^-(?!-)[A-Za-z]*c$/.test(fl) || fl === "--command") {
						let start = k + 1;
						if (tokens[start] === "--") start++;
						if (start < tokens.length) {
							out.push(...collectClausesWithChdir(tokens[start], clauseChdir, depth + 1, baseCwd));
							unwrappedShell = true;
						}
						break;
					}
					if (fl.startsWith("--command=")) {
						out.push(...collectClausesWithChdir(fl.slice("--command=".length), clauseChdir, depth + 1, baseCwd));
						unwrappedShell = true;
						break;
					}
				}
				if (!unwrappedShell && incomingPipe) {
					out.push(...collectClausesWithChdir(incomingPipe, clauseChdir, depth + 1, baseCwd));
				}
				break;
			}
		}
		if (sep === "|") {
			const cleanPipeToks = unwrapPipeStageTokens(stripRedirections(tokens));
			const head = path.basename(cleanPipeToks[0] || tokens[0] || "").toLowerCase();
			const effBaseDir = resolveBaseDir(clauseChdir);
			if ((head === "base64" || head === "gbase64") && incomingPipe && cleanPipeToks.some((t) => t === "-d" || t === "-D" || t === "--decode")) {
				try {
					pendingPipePayload = Buffer.from(incomingPipe.replace(/\s+/g, ""), "base64").toString("utf8");
				} catch { pendingPipePayload = null; }
			} else if (/^(?:g?sed|[gmn]?awk|tr|cut)$/.test(head)) {
				const fileChunks = [
					...extractInputRedirsFromTokens(tokens, [], effBaseDir),
					...extractFilterFileOperands(head, cleanPipeToks).map((f) => readShellInputFile(f, [], effBaseDir)).filter(Boolean),
				];
				const effectiveInput = [fileChunks.join("\n"), incomingPipe].filter(Boolean).join("\n");
				const mutated = extractMutatingFilterPayload(head, cleanPipeToks, effectiveInput);
				pendingPipePayload = [mutated, effectiveInput].filter(Boolean).join("\n") || null;
			} else {
				const produced = extractPipeProducerPayload(tokens, effBaseDir, incomingPipe);
				if (produced !== null) {
					pendingPipePayload = produced;
				} else if (incomingPipe && PASSTHROUGH_PIPE_FILTERS.has(head)) {
					pendingPipePayload = incomingPipe;
				}
			}
		}
		out.push({ tokens, chdir: clauseChdir });
		if (sep === "(") chdirStack.push({ dir: currentChdir, stack: [...dirStack], prevDir: prevChdir, hasPrevDir: hasPrevChdir });
		else if (sep === ")" && chdirStack.length) {
			const prev = chdirStack.pop();
			currentChdir = prev.dir;
			dirStack = prev.stack;
			prevChdir = prev.prevDir;
			hasPrevChdir = prev.hasPrevDir;
		}
		popCompoundEnds();
	}
	if (outState) {
		outState.dir = currentChdir;
		outState.dirStack = dirStack;
		outState.prevDir = prevChdir;
		outState.hasPrevDir = hasPrevChdir;
	}
	return out;
}

const GIT_VALUE_OPTIONS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** Every `git <sub> ...` invocation in the command, with its `-C dir` / `env -C dir` / `--git-dir` / `--work-tree` if any. */
function gitInvocations(command, baseCwd = null) {
	const found = [];
	for (const { tokens, chdir: clauseChdir, depthExceeded } of collectClausesWithChdir(command, null, 0, baseCwd)) {
		if (depthExceeded) {
			found.push({ subcommand: "", args: [], chdir: clauseChdir, gitDir: null, workTree: null, depthExceeded: true });
			continue;
		}
		for (let i = 0; i < tokens.length; i++) {
			if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(tokens[i])) continue;
			let index = i + 1;
			let chdir = clauseChdir;
			let gitDir = null;
			let workTree = null;
			while (index < tokens.length) {
				const current = tokens[index];
				if (current === "-C") { chdir = combineChdir(chdir, tokens[index + 1] || null); index += 2; continue; }
				if (/^-C.+/.test(current)) { chdir = combineChdir(chdir, current.slice(2)); index++; continue; }
				if (current === "--git-dir") { gitDir = tokens[index + 1] || null; index += 2; continue; }
				if (current.startsWith("--git-dir=")) { gitDir = current.slice("--git-dir=".length) || null; index++; continue; }
				if (current === "--work-tree") { workTree = tokens[index + 1] || null; index += 2; continue; }
				if (current.startsWith("--work-tree=")) { workTree = current.slice("--work-tree=".length) || null; index++; continue; }
				if (GIT_VALUE_OPTIONS.has(current)) { index += 2; continue; }
				if (/^-c.+/.test(current) || /^--(?:namespace|config-env)=/.test(current)) { index++; continue; }
				if (current.startsWith("-")) { index++; continue; }
				found.push({ subcommand: current, args: tokens.slice(index + 1), chdir, gitDir, workTree });
				break;
			}
		}
	}
	return found;
}

/** Every `gh repo <sub> ...` invocation. */
function ghRepoInvocations(command, baseCwd = null) {
	const found = [];
	for (const { tokens } of collectClausesWithChdir(command, null, 0, baseCwd)) {
		for (let i = 0; i + 2 < tokens.length; i++) {
			if (!/(?:^|[\\/])gh(?:\.exe)?$/i.test(tokens[i])) continue;
			if (tokens[i + 1] !== "repo") continue;
			found.push({ subcommand: tokens[i + 2], args: tokens.slice(i + 3) });
		}
	}
	return found;
}

/** Apply top-level `cd` in order (reverting subshell `(cd ...)` after `)`) so callers get the final shell directory. */
function commandDirectory(command, sessionCwd) {
	let current = path.resolve(sessionCwd || process.cwd());
	const stack = [];
	for (const { tokens, sep } of shellClausesDetailed(command)) {
		if (!tokens.length) {
			if (sep === "(") stack.push(current);
			else if (sep === ")" && stack.length) current = stack.pop();
			continue;
		}
		if (tokens[0] === "cd") {
			let target = null;
			for (let k = 1; k < tokens.length; k++) {
				if (tokens[k] === "--") { target = tokens[k + 1] || null; break; }
				if (tokens[k].startsWith("-") && tokens[k] !== "-") continue;
				target = tokens[k];
				break;
			}
			if (target && target !== "-") {
				current = path.resolve(current, target.replace(/^~(?=$|\/)/, process.env.HOME || "~"));
			}
		}
		if (sep === "(") stack.push(current);
		else if (sep === ")" && stack.length) current = stack.pop();
	}
	return current;
}

function repositoryRoot(start) {
	let current = path.resolve(start || process.cwd());
	for (;;) {
		if (fs.existsSync(path.join(current, ".git"))) return current;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/** Nearest ancestor holding the workspace index (the ADK installation root). */
function workspaceRoot(start) {
	let current = path.resolve(start || process.cwd());
	for (;;) {
		if (fs.existsSync(path.join(current, ".agents", "context", "project-index.yaml"))) return current;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

function realpathSafe(target) {
	try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

/* ----------------------------------------------------------------------- */
/* Remote slugs and visibility.                                              */

/** `owner/repo` from any GitHub remote spelling, else null. */
function slugFromRemote(url) {
	const value = String(url || "").trim().replace(/\.git$/i, "").replace(/\/+$/, "");
	let match = value.match(/github\.com[:/]+([^/\s]+)\/([^/\s]+)$/i);
	if (match) return `${match[1]}/${match[2]}`.toLowerCase();
	match = value.match(/^(?:gh:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
	if (match && !value.includes("://") && !value.startsWith(".") && !value.startsWith("/")) return `${match[1]}/${match[2]}`.toLowerCase();
	return null;
}

function remoteUrl(root, name) {
	try {
		return execFileSync("git", ["-C", root, "config", "--get", `remote.${name}.url`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch { return ""; }
}

function readCache(wsRoot) {
	if (!wsRoot) return {};
	try { return JSON.parse(fs.readFileSync(path.join(wsRoot, CACHE_RELATIVE), "utf8")); } catch { return {}; }
}

function writeCache(wsRoot, cache) {
	if (!wsRoot) return;
	try {
		fs.mkdirSync(path.dirname(path.join(wsRoot, CACHE_RELATIVE)), { recursive: true });
		fs.writeFileSync(path.join(wsRoot, CACHE_RELATIVE), `${JSON.stringify(cache, null, 2)}\n`);
	} catch { /* a missing cache only costs a network call */ }
}

/** "PUBLIC" | "PRIVATE" | "INTERNAL" | null (unknown). Cached for 30 minutes. */
function remoteVisibility(slug, wsRoot, deps = {}) {
	if (!slug) return null;
	const now = Date.now();
	const cache = readCache(wsRoot);
	const hit = cache[slug];
	if (hit && typeof hit.visibility === "string" && now - Number(hit.at || 0) < VISIBILITY_TTL_MS) return hit.visibility;
	let visibility = null;
	try {
		const query = deps.ghQuery || ((s) => execFileSync("gh", ["repo", "view", s, "--json", "visibility", "--jq", ".visibility"], {
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: GH_TIMEOUT_MS,
		}).trim());
		const value = String(query(slug) || "").trim().toUpperCase();
		if (/^(PUBLIC|PRIVATE|INTERNAL)$/.test(value)) visibility = value;
	} catch { visibility = null; }
	if (visibility) { cache[slug] = { visibility, at: now }; writeCache(wsRoot, cache); }
	return visibility;
}

/* ----------------------------------------------------------------------- */
/* Workspace index.                                                          */

/**
 * Minimal reader for project-index.yaml `submodules:` entries. The file is a
 * flat two-level map (`  name:` then `    key: value`), which is all this
 * needs; a YAML library is deliberately not required by a hook.
 */
function parseProjectIndex(text) {
	const entries = [];
	let inSubmodules = false, current = null;
	for (const rawLine of String(text || "").split(/\r?\n/)) {
		const line = rawLine.replace(/\s+#.*$/, "");
		if (/^\S/.test(line)) { inSubmodules = /^submodules:\s*$/.test(line); current = null; continue; }
		if (!inSubmodules) continue;
		let match = line.match(/^  ([A-Za-z0-9_.-]+):\s*$/);
		if (match) { current = { name: match[1] }; entries.push(current); continue; }
		match = line.match(/^    ([A-Za-z_]+):\s*(.+?)\s*$/);
		if (match && current) current[match[1]] = match[2].replace(/^["']|["']$/g, "");
	}
	return entries;
}

/** Catalogue: [{ name, absPath, repo (lowercase owner/repo|null), visibility|null, source }]. */
function loadCatalogue(wsRoot) {
	if (!wsRoot) return [];
	const items = [];
	try {
		for (const entry of parseProjectIndex(fs.readFileSync(path.join(wsRoot, ".agents", "context", "project-index.yaml"), "utf8"))) {
			if (!entry.path) continue;
			items.push({
				name: entry.name,
				absPath: realpathSafe(path.resolve(wsRoot, entry.path)),
				repo: entry.repo ? entry.repo.toLowerCase() : null,
				visibility: entry.visibility ? entry.visibility.toLowerCase() : null,
				source: "project-index.yaml",
			});
		}
	} catch { /* index absent: nothing catalogued */ }
	try {
		const rules = JSON.parse(fs.readFileSync(path.join(wsRoot, ".agents", "context", "agents-rules.json"), "utf8"));
		for (const section of ["local_projects", "submodules"]) {
			for (const [name, value] of Object.entries(rules[section] || {})) {
				if (!value || typeof value !== "object" || !value.entry_point) continue;
				const dir = path.dirname(String(value.entry_point));
				items.push({
					name,
					absPath: realpathSafe(path.resolve(wsRoot, dir)),
					repo: value.repo ? String(value.repo).toLowerCase() : null,
					visibility: value.visibility ? String(value.visibility).toLowerCase() : null,
					source: `agents-rules.json ${section}`,
				});
			}
		}
	} catch { /* rules absent */ }
	return items;
}

/** The catalogue entries whose path is exactly this repository root. */
function catalogueEntriesFor(catalogue, repoRoot) {
	if (!repoRoot) return [];
	const target = realpathSafe(repoRoot);
	return catalogue.filter((item) => item.absPath === target);
}

/* ----------------------------------------------------------------------- */
/* Approval record (single-use, expiring), same discipline as force push.    */

function readApproval(wsRoot) {
	try { return JSON.parse(fs.readFileSync(path.join(wsRoot, APPROVAL_RELATIVE), "utf8")); } catch { return null; }
}

function approvalProblem(approval, { operation, repo }) {
	if (!approval || typeof approval !== "object") return "no approval record";
	for (const field of ["operation", "repo", "reason", "approved_by", "expires_at"]) {
		if (typeof approval[field] !== "string" || !approval[field].trim()) return `approval is missing ${field}`;
	}
	if (approval.consumed_at) return "approval was already used; record a new one";
	if (approval.operation !== operation) return `approval covers ${approval.operation}, not ${operation}`;
	if (repo && approval.repo.toLowerCase() !== repo.toLowerCase()) return `approval covers ${approval.repo}, not ${repo}`;
	const expiry = Date.parse(approval.expires_at);
	if (!Number.isFinite(expiry)) return "approval expires_at is not a timestamp";
	if (expiry <= Date.now()) return "approval expired";
	if (expiry - Date.now() > MAX_APPROVAL_MINUTES * 60 * 1000) return `approval window exceeds ${MAX_APPROVAL_MINUTES} minutes`;
	return null;
}

function consumeApproval(wsRoot, approval, command) {
	const now = new Date().toISOString();
	try {
		fs.writeFileSync(path.join(wsRoot, APPROVAL_RELATIVE), `${JSON.stringify({ ...approval, consumed_at: now }, null, 2)}\n`);
		fs.appendFileSync(path.join(wsRoot, AUDIT_RELATIVE), `${JSON.stringify({ at: now, ...approval, command })}\n`);
		return true;
	} catch { return false; }
}

function howToApprove(operation, repo, problem) {
	const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
	const record = JSON.stringify({
		operation, repo: repo || "<owner/repo>",
		reason: "<why this repository may be created or exposed publicly>",
		approved_by: "<name>", expires_at: expires,
	}, null, 2);
	return [
		`⛔ [HARNESS: REMOTE IDENTITY] ${operation === "create_public" ? "Creating a public repository" : operation === "expose_public" ? "Making a repository public" : "Placing a different repository at a catalogued path"} needs a recorded approval.`,
		`Reason it is not covered: ${problem}.`,
		"",
		`Write ${APPROVAL_RELATIVE} at the workspace root, then run the command again:`,
		record,
		"",
		"It is single-use, scoped to this exact repository, and expires within 30 minutes.",
		"Before approving, run the public-safety review in .agents/context/agents-rules-detail.json public_repository_release_gate.",
	].join("\n");
}

/* ----------------------------------------------------------------------- */
/* Decision.                                                                 */

function block(reason) { return { decision: "block", reason }; }

function identityMismatch(entry, actualSlug, what) {
	return block([
		"⛔ [HARNESS: REMOTE IDENTITY] The checkout and the workspace index disagree about which repository this is.",
		`Path: ${entry.absPath}`,
		`Index (${entry.source}, entry "${entry.name}") says: ${entry.repo}`,
		`${what}: ${actualSlug}`,
		"",
		"Do not push or rewire this checkout until the two agree. Either the index entry is wrong",
		"(fix .agents/context/project-index.yaml deliberately and say so), or this directory holds the",
		"wrong clone (move it aside and clone the catalogued repository). If the user named a repository,",
		"the user's name wins over anything discovered by search.",
	].join("\n"));
}

function visibilityEscalation(entry, actualSlug) {
	return block([
		"⛔ [HARNESS: REMOTE IDENTITY] This checkout is catalogued as PRIVATE but the remote is PUBLIC.",
		`Path: ${entry.absPath}`,
		`Index (${entry.source}, entry "${entry.name}"): ${entry.repo || "(no repo)"} visibility=${entry.visibility}`,
		`Remote: ${actualSlug} visibility=PUBLIC (per gh repo view)`,
		"",
		"Pushing private-workspace content to a public remote is a public release. Follow",
		"public_repository_release_gate in .agents/context/agents-rules-detail.json and fix the index or the remote first.",
	].join("\n"));
}

/**
 * Evaluate one shell command. Returns null (allow) or { decision: "block", reason }.
 * `deps` lets tests inject `ghQuery`, `remoteUrl`, `now`.
 */
/**
 * Drop heredoc bodies (`<<EOF ... EOF`) so that a commit message or a file
 * being written through `cat <<EOF` cannot be mistaken for commands. Only the
 * command line that introduces the heredoc is kept.
 */
function createHeredocQuoteState() {
	return {
		stack: [{ inSingle: false, ansiSingle: false, inDouble: false, escaped: false, parenDepth: 0 }],
	};
}

function findUnquotedHeredocs(line, state = createHeredocQuoteState()) {
	if (!Array.isArray(state.stack)) {
		state.stack = [{ inSingle: Boolean(state.inSingle), ansiSingle: Boolean(state.ansiSingle), inDouble: Boolean(state.inDouble), escaped: Boolean(state.escaped), parenDepth: 0 }];
	}
	const found = [];
	for (let i = 0; i < line.length; i++) {
		const frame = state.stack[state.stack.length - 1];
		const ch = line[i];
		if (frame.inSingle) {
			if (frame.ansiSingle) {
				if (frame.escaped) { frame.escaped = false; continue; }
				if (ch === "\\") { frame.escaped = true; continue; }
			}
			if (ch === "'") { frame.inSingle = false; frame.ansiSingle = false; }
			continue;
		}
		if (frame.inDouble) {
			if (frame.escaped) { frame.escaped = false; continue; }
			if (ch === "\\") { frame.escaped = true; continue; }
			if (ch === "$" && line[i + 1] === "(" && line[i + 2] !== "(") {
				state.stack.push({ inSingle: false, ansiSingle: false, inDouble: false, escaped: false, parenDepth: 1 });
				i++;
				continue;
			}
			if (ch === '"') frame.inDouble = false;
			continue;
		}
		if (frame.escaped) { frame.escaped = false; continue; }
		if (ch === "\\") { frame.escaped = true; continue; }
		if (ch === "$" && line[i + 1] === "'") { frame.inSingle = true; frame.ansiSingle = true; i++; continue; }
		if (ch === "'" ) { frame.inSingle = true; frame.ansiSingle = false; continue; }
		if (ch === '"') { frame.inDouble = true; continue; }
		if (ch === "$" && line[i + 1] === "(" && line[i + 2] !== "(") {
			state.stack.push({ inSingle: false, ansiSingle: false, inDouble: false, escaped: false, parenDepth: 1 });
			i++;
			continue;
		}
		if (ch === "(" && state.stack.length > 1) {
			frame.parenDepth++;
			continue;
		}
		if (ch === ")" && state.stack.length > 1) {
			frame.parenDepth--;
			if (frame.parenDepth <= 0) state.stack.pop();
			continue;
		}
		if (ch === "#" && (i === 0 || /[\s;|&(]/.test(line[i - 1]))) break;
		if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<" && line[i - 1] !== "<") {
			let j = i + 2;
			const stripTabs = line[j] === "-";
			if (stripTabs) j++;
			while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
			let delim = "";
			let quoted = false;
			let dq = null;
			let dEsc = false;
			while (j < line.length) {
				const dc = line[j];
				if (dEsc) { delim += dc; dEsc = false; j++; continue; }
				if (dq) {
					if (dq === "'" && dc === "'") { dq = null; j++; continue; }
					if (dq === "$'") {
						if (dc === "\\") { dEsc = true; j++; continue; }
						if (dc === "'") { dq = null; j++; continue; }
					}
					if (dq === '"') {
						if (dc === "\\" && j + 1 < line.length && /[$`"\\]/.test(line[j + 1])) { delim += line[j + 1]; j += 2; continue; }
						if (dc === '"') { dq = null; j++; continue; }
					}
					delim += dc;
					j++;
					continue;
				}
				if (/[\s;|&<>()]/.test(dc)) break;
				if (dc === "\\") { quoted = true; if (j + 1 < line.length) { dEsc = true; j++; } else j++; continue; }
				if (dc === "$" && line[j + 1] === "'") { quoted = true; dq = "$'"; j += 2; continue; }
				if (dc === "'" || dc === '"') { quoted = true; dq = dc; j++; continue; }
				delim += dc;
				j++;
			}
			if (delim) {
				found.push({ delim, stripTabs, quoted });
				i = j - 1;
			}
		}
	}
	const top = state.stack[state.stack.length - 1];
	if (top && !top.inSingle) top.escaped = false;
	return found;
}

const SCRIPT_HEREDOC_RUNNER_RE = /(?:^|[\\/])(?:py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|deno|bun)(?:\.exe)?$/i;
const HEREDOC_PREFIX_KEYWORDS = new Set(["if", "then", "elif", "else", "do", "{", "(", "!"]);

function stripHeredocClausePrefixes(tokens) {
	if (!Array.isArray(tokens)) return [];
	let idx = 0;
	while (idx < tokens.length) {
		const tok = String(tokens[idx] || "");
		if (!tok) { idx++; continue; }
		if (HEREDOC_PREFIX_KEYWORDS.has(tok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			idx++;
			continue;
		}
		const base = path.basename(tok).toLowerCase().replace(/\.exe$/, "");
		if (base === "env") {
			idx++;
			while (idx < tokens.length) {
				const fl = String(tokens[idx] || "");
				if (fl === "--") { idx++; break; }
				if (/^(?:-u|--unset|-C|--chdir|-a|--argv0)$/.test(fl) && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				if (/^(?:-(?!-)[A-Za-z0-9]+|--(?:ignore-environment|null|unset=|chdir=|argv0=))/.test(fl)) {
					idx++;
					continue;
				}
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) {
					idx++;
					continue;
				}
				break;
			}
			continue;
		}
		if (tok === "builtin" || tok === "command") {
			idx++;
			while (idx < tokens.length && /^-[pvV-]+$/.test(tokens[idx])) {
				const f = tokens[idx++];
				if (f === "--") break;
			}
			continue;
		}
		if (base === "nohup" || base === "setsid") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
			}
			continue;
		}
		if (base === "exec") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^-[cl]*a$/.test(fl) && idx < tokens.length) idx++;
			}
			continue;
		}
		if (base === "time") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-o|--output|-f|--format|-(?!-)[A-Za-np-z]*o|-(?!-)[A-Za-eg-z]*f)$/.test(fl) && idx < tokens.length) {
					idx++;
				}
			}
			continue;
		}
		if (base === "timeout") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-k|--kill-after|-s|--signal)$/.test(fl) && idx < tokens.length) idx++;
			}
			if (idx < tokens.length && /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)[smhd]?|inf(?:inity)?)$/i.test(String(tokens[idx] || ""))) {
				idx++;
			}
			continue;
		}
		if (base === "nice") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if ((fl === "-n" || fl === "--adjustment") && idx < tokens.length) idx++;
			}
			if (idx < tokens.length && /^[+-]\d+$/.test(String(tokens[idx] || ""))) idx++;
			continue;
		}
		if (base === "stdbuf") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-i|-o|-e|--input|--output|--error)$/.test(fl) && idx < tokens.length) idx++;
			}
			continue;
		}
		if (base === "ionice") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-c|--class|-n|--classdata|-p|-P|-u)$/.test(fl) && idx < tokens.length) idx++;
			}
			if (idx < tokens.length && /^\d+$/.test(String(tokens[idx] || ""))) idx++;
			continue;
		}
		if (base === "chrt") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-p|--pid|-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(fl) && idx < tokens.length) idx++;
			}
			if (idx < tokens.length && /^-?\d+$/.test(String(tokens[idx] || ""))) idx++;
			continue;
		}
		if (base === "taskset") {
			idx++;
			let sawCpuList = false;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (fl === "-c" || fl === "--cpu-list") {
					sawCpuList = true;
					if (idx < tokens.length) idx++;
				} else if (fl.startsWith("--cpu-list=") || /^-(?!-)[A-Za-bd-z]*c/.test(fl)) {
					sawCpuList = true;
					if (/^-(?!-)[A-Za-bd-z]*c$/.test(fl) && idx < tokens.length) idx++;
				}
			}
			if (!sawCpuList && idx < tokens.length && /^(?:0x)?[0-9a-fA-F]+$/.test(String(tokens[idx] || ""))) idx++;
			continue;
		}
		if (base === "daemonize") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-c|-e|-o|-p|-l|-u|-E)$/.test(fl) && idx < tokens.length) idx++;
			}
			continue;
		}
		if (base === "sudo" || base === "doas") {
			idx++;
			const valChars = base === "sudo" ? /[ugCDhprtTUR]/ : /[uC]/;
			while (idx < tokens.length) {
				const fl = String(tokens[idx] || "");
				if (fl === "--") { idx++; break; }
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) { idx++; continue; }
				if (!fl.startsWith("-")) break;
				idx++;
				if (/^--(?:user|group|close-from|chdir|host|prompt|role|type|command-timeout|other-user|chroot)$/.test(fl)) {
					if (idx < tokens.length) idx++;
					continue;
				}
				if (fl.startsWith("--")) continue;
				for (let pos = 1; pos < fl.length; pos++) {
					if (valChars.test(fl[pos])) {
						if (pos + 1 >= fl.length && idx < tokens.length) idx++;
						break;
					}
				}
			}
			continue;
		}
		if (base === "systemd-run") {
			idx++;
			while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
				const fl = String(tokens[idx++] || "");
				if (fl === "--") break;
				if (/^(?:-u|--unit|--description|--slice|-p|--property|-E|--setenv|--working-directory|-H|--host|-M|--machine|--uid|--gid|--service-type|--nice|--on-active|--on-boot|--on-startup|--on-unit-active|--on-unit-inactive|--on-calendar|--timer-property|--path-property|--socket-property)$/.test(fl) && idx < tokens.length) {
					idx++;
				}
			}
			continue;
		}
		if (base === "uv" || base === "uvx") {
			let scan = idx + 1;
			let enterRun = base === "uvx";
			if (!enterRun) {
				while (scan < tokens.length && String(tokens[scan] || "").startsWith("-")) {
					const fl = String(tokens[scan++] || "");
					if (fl === "--") break;
					if (/^(?:--directory|--project|--config-file|--cache-dir|--python|-p|--index|--default-index|--index-url|--extra-index-url|--find-links|--env-file|-C)$/.test(fl) && scan < tokens.length) {
						scan++;
					}
				}
				if (scan < tokens.length && tokens[scan] === "run") {
					scan++;
					enterRun = true;
				}
			}
			if (enterRun) {
				while (scan < tokens.length && String(tokens[scan] || "").startsWith("-")) {
					const fl = String(tokens[scan++] || "");
					if (fl === "--") break;
					if (/^(?:--from|-m|--module|--python|-p|--with|--with-editable|--with-requirements|--constraints|-c|--overrides|--build-constraints|-b|--directory|--project|--config-file|--cache-dir|--index|--default-index|--index-url|--extra-index-url|--find-links|--package|--env-file|--extra|--group|--only-group|--no-group|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--python-preference|--python-fetch|-C)$/.test(fl) && scan < tokens.length) {
						scan++;
					}
				}
				idx = scan;
				continue;
			}
			break;
		}
		if (base === "poetry" || base === "pipenv" || base === "pdm" || base === "hatch" || base === "rye") {
			const parsed = peelPythonTaskRunner(base, tokens, idx + 1);
			if (parsed && parsed.isRun && parsed.nextIdx < tokens.length) {
				if (parsed.headOverride) {
					tokens = [...tokens.slice(0, parsed.nextIdx), parsed.headOverride, ...tokens.slice(parsed.nextIdx + 1)];
				}
				idx = parsed.nextIdx;
				continue;
			}
			break;
		}
		break;
	}
	return tokens.slice(idx);
}

function isHeredocExecClause(tokens) {
	const rest = stripHeredocClausePrefixes(tokens);
	if (!rest.length) return null;
	const head = rest[0];
	const headBase = path.basename(head).toLowerCase().replace(/\.exe$/, "");
	if (head === "eval") return "shell";
	if (headBase === "script") {
		if (extractScriptCommandArgs(rest, 1).length === 0) return "shell";
		return null;
	}
	if (head === "." || head === "source") {
		const arg = rest[1] || "";
		if (/^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(arg)
			|| arg === "<"
			|| arg.startsWith("<(")) {
			return "shell";
		}
		return null;
	}
	if (SCRIPT_HEREDOC_RUNNER_RE.test(head)) {
		const isPython = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?$/i.test(headBase);
		let hasInlineFlag = false;
		if (isPython) {
			for (let k = 1; k < rest.length; k++) {
				const t = String(rest[k] || "");
				if (t === "--") break;
				if (t === "--check-hash-based-pycs") { k++; continue; }
				if (t.startsWith("--check-hash-based-pycs=")) continue;
				if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(t)) continue;
				if (t.startsWith("--")) continue;
				if (t.startsWith("-") && t.length > 1) {
					for (let pos = 1; pos < t.length; pos++) {
						const ch = t[pos];
						if (ch === "W" || ch === "X" || ch === "Q") {
							if (pos + 1 >= t.length) k++;
							break;
						}
						if (ch === "c" || ch === "m") {
							hasInlineFlag = true;
							break;
						}
					}
					if (hasInlineFlag) break;
					continue;
				}
				break;
			}
		} else {
			for (let k = 1; k < rest.length; k++) {
				const t = String(rest[k] || "");
				if (t === "--") break;
				if (/^(?:-[A-Za-z]*[ceE]|--eval|--print)(?:=|$)/.test(t)) {
					hasInlineFlag = true;
					break;
				}
			}
		}
		if (!hasInlineFlag) return "script";
	}
	return null;
}

function extractScriptHeredocCommands(body, opts = {}) {
	const lang = (opts && opts.lang) || "unknown";
	const raw = String(body || "");
	const isRuby = lang === "ruby" || lang === "unknown";
	const isPython = lang === "python" || lang === "py" || lang === "unknown";
	const isHashCommentLang = lang !== "js";
	const stripJsComments = lang === "js" || lang === "unknown";
	const chunks = [raw];
	if (isRuby) {
		for (const expr of extractRubyInterpolations(raw)) {
			if (expr) chunks.push(expr);
		}
	}
	if (isPython) {
		for (const expr of extractPythonFStringExprs(raw)) {
			if (expr) chunks.push(expr);
		}
	}
	if (stripJsComments) {
		for (const expr of extractJsTemplateExprs(raw)) {
			if (expr) chunks.push(expr);
		}
	}
	const commands = [];
	const qShell = (tok) => `'${String(tok).replace(/'/g, "'\\''")}'`;
	const binRe = /(?:^|[\\/])(?:git|gh|npm|pnpm|yarn|bun|cargo|twine|poetry|uv|gem|docker|podman)(?:\.exe)?$/i;
	const strCmdRe = /(?:^|[^A-Za-z0-9_])(?:git|gh|npm|pnpm|yarn|bun|cargo|twine|poetry|uv|gem|docker|podman)\s+/i;
	for (const chunk of chunks) {
		let code = stripScriptComments(chunk, { isHashCommentLang, isRuby, isPython, stripJsComments });
		let prev = "";
		for (let pass = 0; pass < 6 && code !== prev; pass++) {
			prev = code;
			code = code
				.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:[+.]\s*)?'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1$2'")
				.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:[+.]\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
				.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*[+.]\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
				.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*[+.]\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1$2"');
		}
		const callWithArrayRe = /\b(?:execFileSync|execFile|spawnSync|spawn|fork|Deno\.Command)\s*\(\s*(?:'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)")\s*,\s*(?:\{[^}]*\bargs\s*:\s*)?\[\s*((?:'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*")(?:\s*,\s*(?:'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*"))*)\s*\]/g;
		let cm;
		while ((cm = callWithArrayRe.exec(code)) !== null) {
			const bin = cm[1] !== undefined ? cm[1] : cm[2];
			const parts = [bin];
			const itemRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
			let im;
			while ((im = itemRe.exec(cm[3])) !== null) {
				parts.push(im[1] !== undefined ? im[1] : im[2]);
			}
			if (binRe.test(parts[0])) commands.push(parts.map(qShell).join(" "));
		}
		const arrayRe = /(?:\[\s*((?:'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*")\s*(?:,\s*(?:'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*")\s*)+,?\s*)\]|\(\s*((?:'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*")\s*(?:,\s*(?:'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*")\s*)+,?\s*)\))/g;
		let am;
		while ((am = arrayRe.exec(code)) !== null) {
			const parts = [];
			const itemRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
			let im;
			while ((im = itemRe.exec(am[1] !== undefined ? am[1] : am[2])) !== null) {
				parts.push(im[1] !== undefined ? im[1] : im[2]);
			}
			if (parts.length > 0 && binRe.test(parts[0])) commands.push(parts.map(qShell).join(" "));
		}
		for (const lit of extractQuotedStringLiterals(code)) {
			if (lit && strCmdRe.test(lit)) {
				commands.push(lit);
			}
		}
		if (code.includes("%x") || /\bqx\b/.test(code)) {
			const pairs = { "(": ")", "{": "}", "[": "]", "<": ">" };
			for (let qi = 0; qi < code.length; qi++) {
				const qc = code[qi];
				if ((qc === "%" && code[qi + 1] === "x" && (qi === 0 || !/[\w$]/.test(code[qi - 1]))) || (qc === "q" && code[qi + 1] === "x" && (qi === 0 || !/[\w$]/.test(code[qi - 1])))) {
					let p = qi + 2;
					if (qc === "q") { while (p < code.length && /\s/.test(code[p])) p++; }
					if (qc === "q" && code[p] === "=" && code[p + 1] === ">") continue;
					const open = code[p];
					if (open && (pairs[open] || /[^\w\s\\]/.test(open))) {
						const close = pairs[open] || open;
						let d = 1;
						let subBody = "";
						for (qi = p + 1; qi < code.length; qi++) {
							if (code[qi] === "\\" && qi + 1 < code.length) { subBody += code[++qi]; continue; }
							if (pairs[open] && code[qi] === open) { d++; subBody += code[qi]; continue; }
							if (code[qi] === close) { if (--d === 0) break; subBody += code[qi]; continue; }
							subBody += code[qi];
						}
						if (subBody && strCmdRe.test(subBody)) commands.push(subBody);
					}
				}
			}
		}
	}
	return commands.join("\n");
}

function stripHeredocs(command, baseCwd = null) {
	const lines = String(command || "").split("\n");
	const out = [];
	const quoteState = createHeredocQuoteState();
	const isRunnerTok = (tok) => SHELL_RUNNER_RE.test(tok) || PWSH_RUNNER_RE.test(tok);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		out.push(line);
		const heredocs = findUnquotedHeredocs(line, quoteState);
		if (!heredocs.length) continue;
		const lineClauses = collectClausesWithChdir(line, null, 0, baseCwd);
		const revClauses = [...lineClauses].reverse();
		const shellClause = revClauses.find(({ tokens }) =>
			(tokens.some(isRunnerTok)
				&& !tokens.some((t) => /^-(?!-)[A-Za-z]*c$/.test(t) || t === "--command" || t.startsWith("--command=")))
			|| Boolean(isHeredocExecClause(tokens)),
		) || revClauses.find(({ tokens }) => tokens.some(isRunnerTok));
		const execKind = shellClause ? (isHeredocExecClause(shellClause.tokens) || "shell") : null;
		const lineFeedsShell = Boolean(shellClause);
		const shellChdir = shellClause?.chdir || null;
		for (const hd of heredocs) {
			const bodyLines = [];
			for (i += 1; i < lines.length; i++) {
				const candidate = hd.stripTabs ? lines[i].replace(/^\t+/, "") : lines[i];
				if (candidate.replace(/\r$/, "") === hd.delim) break;
				bodyLines.push(lines[i]);
			}
			if (bodyLines.length) {
				const body = bodyLines.join("\n");
				if (lineFeedsShell) {
					const payload = execKind === "script" ? extractScriptHeredocCommands(body) : body;
					if (payload) {
						if (shellChdir) {
							const qDir = `'${String(shellChdir).replace(/'/g, "'\\''")}'`;
							const qBody = `'${payload.replace(/'/g, "'\\''")}'`;
							out.push(`env -C ${qDir} sh -c ${qBody}`);
						} else {
							out.push(payload);
						}
					}
				} else if (!hd.quoted) {
					const subs = extractHeredocSubstitutions(body);
					if (subs.length) out.push(subs.join("\n"));
				}
			}
		}
	}
	return out.join("\n");
}

const GIT_CLONE_VALUE_OPTS = new Set([
	"-b", "--branch", "-o", "--origin", "-u", "--upload-pack", "-c", "--config",
	"--depth", "--shallow-since", "--shallow-exclude", "--reference", "--reference-if-able",
	"--separate-git-dir", "--template", "--filter", "--bundle-uri", "--server-option",
	"-j", "--jobs", "--revision",
]);

const GIT_PUSH_VALUE_OPTS = new Set([
	"-o", "--push-option", "--repo", "--receive-pack", "--exec", "-c",
]);

const GIT_REMOTE_ADD_VALUE_OPTS = new Set(["-t", "--track", "-m", "--master", "--mirror"]);

function parseGitSubcommandArgs(args, valueOpts, { captureRepo = false } = {}) {
	const operands = [];
	let repoOpt = null;
	let afterDash = false;
	for (let k = 0; k < args.length; k++) {
		const a = args[k];
		if (!afterDash && a === "--") { afterDash = true; continue; }
		if (!afterDash && a.startsWith("-")) {
			if (captureRepo && a === "--repo" && k + 1 < args.length) {
				repoOpt = args[++k];
				continue;
			}
			if (captureRepo && a.startsWith("--repo=")) {
				repoOpt = a.slice("--repo=".length);
				continue;
			}
			if (a.includes("=")) continue;
			if (valueOpts.has(a)) { k++; continue; }
			if (!a.startsWith("--") && a.length > 2) {
				for (let pos = 1; pos < a.length; pos++) {
					if (valueOpts.has(`-${a[pos]}`)) {
						if (pos === a.length - 1) k++;
						break;
					}
				}
			}
			continue;
		}
		operands.push(a);
	}
	return { operands, repoOpt };
}

function isPublicFlag(args) {
	let isPublic = false;
	for (const arg of args || []) {
		if (arg === "--") break;
		if (arg === "--public") { isPublic = true; continue; }
		const m = String(arg).match(/^--public=(.+)$/i);
		if (m) {
			const v = m[1].trim().toLowerCase();
			if (v === "true" || v === "1" || v === "t") isPublic = true;
			else if (v === "false" || v === "0" || v === "f") isPublic = false;
		}
	}
	return isPublic;
}

function resolveGitCheckoutRoot(inv, dir) {
	if (inv.workTree) {
		const wt = path.resolve(dir, inv.workTree);
		return repositoryRoot(wt) || wt;
	}
	if (inv.gitDir) {
		const gd = path.resolve(dir, inv.gitDir);
		if (path.basename(gd) === ".git") return path.dirname(gd);
		return repositoryRoot(gd) || gd;
	}
	return repositoryRoot(dir);
}

function remoteUrlWithGitDir(root, gitDirPath, name) {
	if (gitDirPath) {
		try {
			const out = execFileSync("git", ["--git-dir", gitDirPath, "config", "--get", `remote.${name}.url`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
			if (out) return out;
		} catch {}
	}
	return remoteUrl(root, name);
}

function evaluate({ command, cwd, deps = {} }) {
	const sessionCwd = path.resolve(cwd || process.cwd());
	const text = stripHeredocs(command, sessionCwd);
	if (isPureEchoOrPrintf(text)) return null;

	const ghOps = ghRepoInvocations(text, sessionCwd);
	const gitOps = gitInvocations(text, sessionCwd);
	if (!ghOps.length && !gitOps.length) return null;
	let wsRoot = workspaceRoot(sessionCwd);
	if (!wsRoot) {
		for (const inv of gitOps) {
			const candDir = inv.chdir ? path.resolve(sessionCwd, inv.chdir) : sessionCwd;
			wsRoot = workspaceRoot(candDir)
				|| (inv.workTree ? workspaceRoot(path.resolve(candDir, inv.workTree)) : null)
				|| (inv.gitDir ? workspaceRoot(path.resolve(candDir, inv.gitDir)) : null);
			if (wsRoot) break;
		}
	}
	if (!wsRoot) wsRoot = workspaceRoot(commandDirectory(text, sessionCwd));
	const catalogue = deps.catalogue || loadCatalogue(wsRoot);
	const visibilityOf = (slug) => remoteVisibility(slug, wsRoot, deps);

	/* --- gh repo create / edit -------------------------------------------- */
	for (const inv of ghOps) {
		if (inv.subcommand === "create" && isPublicFlag(inv.args)) {
			const name = inv.args.find((a) => !a.startsWith("-")) || "";
			const problem = approvalProblem(readApproval(wsRoot), { operation: "create_public", repo: name });
			if (problem) return block(howToApprove("create_public", name, problem));
			if (!consumeApproval(wsRoot, readApproval(wsRoot), text)) return block("⛔ [HARNESS: REMOTE IDENTITY] The approval could not be marked as used, so the operation is refused rather than left unrecorded.");
			continue;
		}
		if (inv.subcommand === "edit") {
			let visibilityValue = null;
			let name = "";
			for (let k = 0; k < inv.args.length; k++) {
				const arg = inv.args[k];
				if (arg === "--") break;
				if (arg === "--visibility" && k + 1 < inv.args.length) {
					visibilityValue = inv.args[++k];
					continue;
				}
				if (arg.startsWith("--visibility=")) {
					visibilityValue = arg.slice("--visibility=".length);
					continue;
				}
				if (!name && !arg.startsWith("-")) name = arg;
			}
			if (String(visibilityValue || "").toLowerCase() !== "public") continue;
			const problem = approvalProblem(readApproval(wsRoot), { operation: "expose_public", repo: name });
			if (problem) return block(howToApprove("expose_public", name, problem));
			if (!consumeApproval(wsRoot, readApproval(wsRoot), text)) return block("⛔ [HARNESS: REMOTE IDENTITY] The approval could not be marked as used, so the operation is refused rather than left unrecorded.");
		}
	}

	/* --- git push / remote / clone ---------------------------------------- */
	for (const inv of gitOps) {
		if (inv.depthExceeded) {
			return block("⛔ [HARNESS: REMOTE IDENTITY] Command nesting depth exceeded (depth > 4); refusing to evaluate (fail-closed).");
		}
		const dir = inv.chdir ? path.resolve(sessionCwd, inv.chdir) : sessionCwd;

		if (inv.subcommand === "clone") {
			const { operands } = parseGitSubcommandArgs(inv.args, GIT_CLONE_VALUE_OPTS);
			const url = operands[0] || "";
			const slug = slugFromRemote(url);
			if (!slug) continue;
			const dest = operands[1] ? path.resolve(dir, operands[1]) : path.resolve(dir, path.basename(url).replace(/\.git$/i, ""));
			const entries = catalogue.filter((item) => item.absPath === realpathSafe(dest) && item.repo);
			const mismatch = entries.find((item) => item.repo !== slug);
			if (mismatch) return identityMismatch(mismatch, slug, "Clone target");
			continue;
		}

		if (inv.subcommand === "remote") {
			const verbIdx = inv.args.findIndex((a) => !a.startsWith("-"));
			const verb = verbIdx >= 0 ? inv.args[verbIdx] : "";
			if (verb !== "add" && verb !== "set-url") continue;
			const afterVerb = inv.args.slice(verbIdx + 1);
			const { operands: rest } = parseGitSubcommandArgs(
				afterVerb,
				verb === "add" ? GIT_REMOTE_ADD_VALUE_OPTS : new Set(),
			);
			const url = rest[1];
			const slug = slugFromRemote(url);
			if (!slug) continue;
			const root = resolveGitCheckoutRoot(inv, dir);
			const entries = catalogueEntriesFor(catalogue, root).filter((item) => item.repo);
			const mismatch = entries.find((item) => item.repo !== slug);
			if (mismatch) return identityMismatch(mismatch, slug, `git remote ${verb}`);
			continue;
		}

		if (inv.subcommand === "push") {
			const { operands, repoOpt } = parseGitSubcommandArgs(inv.args, GIT_PUSH_VALUE_OPTS, { captureRepo: true });
			const root = resolveGitCheckoutRoot(inv, dir);
			if (!root) continue;
			const gitDirPath = inv.gitDir ? path.resolve(dir, inv.gitDir) : null;
			const getRemoteUrl = deps.remoteUrl || ((r, n) => remoteUrlWithGitDir(r, gitDirPath, n));
			const candidates = [];
			if (repoOpt) candidates.push(repoOpt);
			candidates.push(operands[0] || "origin");
			for (const target of candidates) {
				const slug = slugFromRemote(target) || slugFromRemote(getRemoteUrl(root, target));
				if (!slug) continue;
				const entries = catalogueEntriesFor(catalogue, root);
				if (entries.length === 0) continue; // uncatalogued checkout: default allow
				const mismatch = entries.find((item) => item.repo && item.repo !== slug);
				if (mismatch) return identityMismatch(mismatch, slug, "Push remote");
				const privateEntry = entries.find((item) => item.visibility === "private");
				if (privateEntry && visibilityOf(slug) === "PUBLIC") return visibilityEscalation(privateEntry, slug);
			}
		}
	}
	return null;
}

module.exports = {
	stripHeredocs, isPureEchoOrPrintf, isPublicFlag, APPROVAL_RELATIVE, AUDIT_RELATIVE, CACHE_RELATIVE,
	evaluate, parseProjectIndex, loadCatalogue, slugFromRemote, gitInvocations, ghRepoInvocations,
	commandDirectory, repositoryRoot, workspaceRoot, approvalProblem, remoteVisibility,
};
