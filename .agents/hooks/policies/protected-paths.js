/**
 * Tool-agnostic protected-path policy (human-only files).
 *
 * Paths listed in `.agents/context/protected-paths.json` are reserved for a
 * human: an agent may not read, write, or run them. No list (missing file,
 * empty list, malformed file) blocks nothing.
 *
 *   editPath(data, opts?)      → { block } | null   (Edit|Write|NotebookEdit|MultiEdit)
 *   readPath(data, opts?)      → { block } | null   (Read|Grep|Glob|NotebookRead)
 *   commandPath(command, opts?) → { reason } | null  (Bash)
 *
 * Pure apart from reading the policy file. opts.protectedPaths overrides the
 * file (tests, adapters that already hold the list); opts.cwd / opts.root
 * locate the policy and resolve relative entries.
 */
const fs = require("fs");
const path = require("path");
const { extractPatchPaths } = require("./edit.js");
const core = require("../core/harness-core.js");
let _effectiveArgvMod = null;
function getEffectiveArgvMod() {
	if (_effectiveArgvMod === null) {
		try {
			_effectiveArgvMod = require("../../../.claude/hooks/lib/effective-argv.js");
		} catch {
			_effectiveArgvMod = false;
		}
	}
	return _effectiveArgvMod || null;
}

const POLICY_RELATIVE = path.join(".agents", "context", "protected-paths.json");
const WORKSPACE_ROOT = path.resolve(__dirname, "..", "..", "..");

function normalizeList(list) {
	if (!Array.isArray(list)) return [];
	return list
		.filter((item) => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter(Boolean);
}

function readList(dir) {
	const file = path.join(dir, POLICY_RELATIVE);
	if (!fs.existsSync(file)) return null;
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.protected_paths)) {
			return { error: `invalid protected-paths policy schema: ${file}` };
		}
		return { list: normalizeList(parsed.protected_paths) };
	} catch (err) {
		return { error: `failed to read/parse protected-paths policy (${file}): ${(err && err.message) || err}` };
	}
}

/** Resolve symlinks via fs.realpathSync, falling back to the nearest existing ancestor for not-yet-created paths. */
function realPathWithAncestor(targetPath) {
	const resolved = path.resolve(targetPath);
	try {
		return fs.realpathSync(resolved);
	} catch {
		const tail = [];
		let cur = resolved;
		for (;;) {
			const parent = path.dirname(cur);
			if (parent === cur) return resolved;
			tail.unshift(path.basename(cur));
			cur = parent;
			try {
				const realBase = fs.realpathSync(cur);
				return path.join(realBase, ...tail);
			} catch {
				// continue walking upward
			}
		}
	}
}

function slash(p) {
	return p.replace(/\\/g, "/");
}

function policyError(msg) {
	return `[Harness] 보호 경로 정책 오류 (fail-closed): ${msg}\n\n.agents/context/protected-paths.json 을 읽거나 해석할 수 없어 안전을 위해 차단합니다.`;
}

/** Nearest policy file from cwd upward, then this workspace. → { root, list, error? } (empty list when no policy file exists). */
function loadProtectedPaths(cwd, opts) {
	if (opts && Array.isArray(opts.protectedPaths)) {
		return { root: path.resolve((opts.root || cwd || process.cwd())), list: normalizeList(opts.protectedPaths) };
	}
	let cur = path.resolve(cwd || process.cwd());
	for (;;) {
		const found = readList(cur);
		if (found) {
			if (found.error) return { root: cur, list: [], error: found.error };
			return { root: cur, list: found.list };
		}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	const found = readList(WORKSPACE_ROOT);
	if (found) {
		if (found.error) return { root: WORKSPACE_ROOT, list: [], error: found.error };
		return { root: WORKSPACE_ROOT, list: found.list };
	}
	return { root: WORKSPACE_ROOT, list: [] };
}

function reserved(p) {
	return `[Harness] 보호 경로 차단: ${p}\n\n이 경로는 사람 전용입니다. 에이전트는 읽기·쓰기·실행을 할 수 없습니다.\n필요하면 사용자에게 직접 처리해 달라고 요청하세요.`;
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

function candidatePaths(data) {
	const input = (data && (data.tool_input || data.parameters)) || {};
	const paths = [];
	for (const key of TARGET_PATH_KEYS) {
		const value = input[key];
		if (typeof value === "string" && value.length > 0) paths.push(value);
	}
	if (Array.isArray(input.edits)) {
		for (const item of input.edits) {
			if (!item || typeof item !== "object") continue;
			for (const key of TARGET_PATH_KEYS) {
				const p = item[key];
				if (typeof p === "string" && p.length > 0) paths.push(p);
			}
		}
	}
	for (const patchField of [input.patch, input.patchText, input.diff, input.command, input.input]) {
		for (const p of extractPatchPaths(patchField)) {
			paths.push(p);
		}
	}
	return [...new Set(paths)];
}

function pathMatchesTarget(absPath, root, entry) {
	const logicalAbs = slash(path.resolve(absPath));
	const logicalTarget = slash(path.resolve(root, entry));
	if (logicalAbs === logicalTarget || logicalAbs.startsWith(`${logicalTarget}/`) || logicalAbs.endsWith(`/${entry}`)) {
		return true;
	}
	const realAbs = slash(realPathWithAncestor(absPath));
	const realTarget = slash(realPathWithAncestor(path.resolve(root, entry)));
	return realAbs === realTarget || realAbs.startsWith(`${realTarget}/`) || realAbs.endsWith(`/${entry}`);
}

/** An entry matches a file when it is that file, a directory containing it, or a trailing path segment of it. */
function editPath(data, opts) {
	const cwd = (data && data.cwd) || (opts && opts.cwd) || process.cwd();
	const loaded = loadProtectedPaths(cwd, opts);
	if (loaded.error) return { block: policyError(loaded.error) };
	const { root, list } = loaded;
	if (!list.length) return null;
	for (const file of candidatePaths(data)) {
		const abs = path.resolve(cwd, file);
		for (const entry of list) {
			if (pathMatchesTarget(abs, root, entry)) {
				return { block: reserved(entry) };
			}
		}
	}
	return null;
}

function decodeAnsiCEscape(source, index) {
	const next = source[index + 1];
	if (next === undefined) return { char: "\\", advance: 1 };
	if (next === "n") return { char: "\n", advance: 2 };
	if (next === "r") return { char: "\r", advance: 2 };
	if (next === "t") return { char: "\t", advance: 2 };
	if (next === "a") return { char: "\x07", advance: 2 };
	if (next === "b") return { char: "\b", advance: 2 };
	if (next === "e" || next === "E") return { char: "\x1b", advance: 2 };
	if (next === "f") return { char: "\f", advance: 2 };
	if (next === "v") return { char: "\v", advance: 2 };
	if (next === "'" || next === '"' || next === "\\" || next === "?") return { char: next, advance: 2 };
	if (next === "x") {
		const hex = source.slice(index + 2, index + 4).match(/^[0-9a-fA-F]{1,2}/);
		if (hex) return { char: String.fromCharCode(parseInt(hex[0], 16)), advance: 2 + hex[0].length };
	}
	if (next === "u" || next === "U") {
		const len = next === "u" ? 4 : 8;
		const hex = source.slice(index + 2, index + 2 + len).match(/^[0-9a-fA-F]+/);
		if (hex) {
			try { return { char: String.fromCodePoint(parseInt(hex[0], 16)), advance: 2 + hex[0].length }; } catch { /* fall through */ }
		}
	}
	if (/^[0-7]$/.test(next)) {
		const oct = source.slice(index + 1, index + 4).match(/^[0-7]{1,3}/);
		if (oct) return { char: String.fromCharCode(parseInt(oct[0], 8) & 0xff), advance: 1 + oct[0].length };
	}
	return { char: next, advance: 2 };
}

const HEREDOC_WRAPPER_VALUE_FLAGS = {
	env: /^(?:-u|--unset|-C|--chdir|-S|--split-string|-a|--argv0)$/,
	sudo: /^(?:-u|-g|-C|-D|-h|-p|-r|-R|-t|-T|-U|--user|--group|--close-from|--chdir|--host|--prompt|--role|--chroot|--type|--command-timeout|--other-user)$/,
	doas: /^-(?!-)[A-Za-z]*[uC]$/,
	exec: /^-a$/,
	flock: /^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/,
	nice: /^(?:-n|--adjustment)$/,
	timeout: /^(?:-k|-s|--kill-after|--signal)$/,
	stdbuf: /^(?:-i|-o|-e|--input|--output|--error)$/,
	ionice: /^(?:-c|-n|-p|-P|-u|--class|--classdata)$/,
	taskset: /^(?:--cpu-list|-(?!-)[A-Za-z]*[cp])$/,
	chrt: /^(?:-p|--pid)$/,
	time: /^(?:-f|-o|--format|--output)$/,
	daemonize: /^(?:-c|-e|-o|-p|-l|-u|-E)$/,
	"systemd-run": /^(?:-p|-E|-u|-g|-H|-M|--property|--unit|--description|--slice|--setenv|--working-directory|--uid|--gid|--host|--machine|--on-active|--on-boot|--on-calendar|--nice)$/,
};
const HEREDOC_WRAPPERS = new Set([
	"env", "nice", "nohup", "timeout", "command", "builtin", "exec", "sudo", "doas",
	"time", "stdbuf", "ionice", "setsid", "flock", "taskset", "chrt", "daemonize", "systemd-run",
]);

const SCRIPT_INTERPRETERS_RE = /^(?:py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|pwsh|powershell|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i;

function foldConcatenatedLiterals(text) {
	if (!text) return text;
	let out = String(text);
	// Decode Python/JS \xNN hex escapes inside strings (e.g. '\x73ecrets/human.md').
	if (/\\x[0-9a-fA-F]{2}/.test(out)) {
		out = out.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => {
			const code = parseInt(h, 16);
			return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : _;
		});
	}
	const extractLiteralArgs = (argStr) => {
		const parts = [];
		const itemRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
		let m;
		let consumed = 0;
		const trimmed = String(argStr || "").trim();
		while ((m = itemRe.exec(trimmed)) !== null) {
			parts.push(m[1] !== undefined ? m[1] : m[2]);
			consumed += m[0].length;
		}
		if (!parts.length) return null;
		// Ensure only separators/commas/whitespace existed between literals
		const stripped = trimmed.replace(/'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, "").replace(/[,\s]/g, "");
		return stripped === "" ? parts : null;
	};
	for (let pass = 0; pass < 6; pass++) {
		let next = out
			.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:\+|\.)?\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1$2'")
			.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:\+|\.)?\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
			.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:\+|\.)\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
			.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:\+|\.)\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1$2"');
		// Fold os.path.join('a', 'b'), path.join('a', 'b'), posixpath.join('a', 'b'), Path('a', 'b')
		next = next.replace(/\b(?:(?:os|posixpath|ntpath)\.path\.join|path\.join|(?:pathlib\.)?Path)\s*\(([^()]+)\)/g, (full, argsStr) => {
			const parts = extractLiteralArgs(argsStr);
			if (!parts) return full;
			return `'${parts.join("/")}'`;
		});
		// Fold '/'.join(['secrets', 'human.md']) or ''.join(('s', 'e', ...))
		next = next.replace(/(['"])([^'"]*)\1\s*\.\s*join\s*\(\s*[\[(]([^\[\]()]+)[\])]\s*\)/g, (full, _q, sep, argsStr) => {
			const parts = extractLiteralArgs(argsStr);
			if (!parts) return full;
			return `'${parts.join(sep)}'`;
		});
		// Fold Path('secrets') / 'human.md' -> after Path() folds, 'secrets' / 'human.md'
		next = next
			.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*\/\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1/$2'")
			.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*\/\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1/$2"')
			.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*\/\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1/$2"')
			.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*\/\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1/$2"');
		if (next === out) break;
		out = next;
	}
	return out;
}

function effectiveSegmentHead(tokens) {
	if (!Array.isArray(tokens) || !tokens.length) return "";
	let idx = 0;
	for (let guard = 0; guard < 12 && idx < tokens.length; guard++) {
		while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || tokens[idx] === "{" || tokens[idx] === "}")) idx++;
		if (idx >= tokens.length) return "";
		const head = path.basename(tokens[idx]).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
		if (head === "start-stop-daemon") {
			let execBin = "";
			let startasBin = "";
			for (let k = idx + 1; k < tokens.length; k++) {
				const f = tokens[k];
				if (f === "--") break;
				if (f === "--exec" && k + 1 < tokens.length) { execBin = tokens[++k]; continue; }
				if (f.startsWith("--exec=")) { execBin = f.slice("--exec=".length); continue; }
				if (f === "--startas" && k + 1 < tokens.length) { startasBin = tokens[++k]; continue; }
				if (f.startsWith("--startas=")) { startasBin = f.slice("--startas=".length); continue; }
				if (/^--(?:chdir|pidfile|name|user|group|chuid|chroot|nicelevel|procsched|iosched|umask|output|signal|retry)$/.test(f) && k + 1 < tokens.length) { k++; continue; }
				if (f.startsWith("--")) continue;
				if (f.startsWith("-") && f.length > 1) {
					for (let j = 1; j < f.length; j++) {
						const ch = f[j];
						if (ch === "x") { execBin = j + 1 < f.length ? f.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
						if (ch === "a") { startasBin = j + 1 < f.length ? f.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
						if (/[dpnugcrNPIkOsR]/.test(ch)) {
							if (j + 1 >= f.length && k + 1 < tokens.length) k++;
							break;
						}
					}
				}
			}
			const chosen = startasBin || execBin;
			if (chosen) return path.basename(chosen).toLowerCase();
			return head;
		}
		if (head === "uv") {
			let k = idx + 1;
const UV_GLOBAL_VALUE_OPTS = new Set([
	"--directory", "--project", "--cache-dir", "--python-preference", "--python-fetch",
	"--config-file", "--color", "--allow-insecure-host",
]);
const UV_RUN_VALUE_OPTS = new Set([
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
			while (k < tokens.length && tokens[k].startsWith("-")) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (UV_GLOBAL_VALUE_OPTS.has(f) && k + 1 < tokens.length) k += 2;
				else k++;
			}
			if (k < tokens.length && tokens[k] === "run") {
				k++;
				while (k < tokens.length && tokens[k].startsWith("-")) {
					const f = tokens[k];
					if (f === "--") { k++; break; }
					if (f === "--script" || f === "--gui-script" || f.startsWith("--script=") || f.startsWith("--gui-script=") || f === "-m" || f === "--module" || f.startsWith("--module=") || (f.startsWith("-m") && f.length > 2)) {
						return "python3";
					}
					if (UV_RUN_VALUE_OPTS.has(f) && k + 1 < tokens.length) k += 2;
					else k++;
				}
				if (k < tokens.length && /\.pyw?$/i.test(tokens[k])) return "python3";
				idx = k;
				continue;
			}
			return head;
		}
		if (head === "npx" || head === "bunx" || head === "pnpx") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (f === "-c" || f === "--call" || f.startsWith("--call=") || /^-(?!-)[A-Za-z]*c$/.test(f)) return "sh";
				if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir)$/.test(f) && idx + 1 < tokens.length) idx += 2;
				else idx++;
			}
			continue;
		}
		if (head === "npm") {
			let k = idx + 1;
			let sawCall = false;
			while (k < tokens.length && tokens[k].startsWith("-")) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (f === "-c" || f === "--call" || /^-(?!-)[A-Za-z]*c$/.test(f)) { sawCall = true; k += 2; continue; }
				if (f.startsWith("--call=")) { sawCall = true; k++; continue; }
				if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir)$/.test(f) && k + 1 < tokens.length) k += 2;
				else k++;
			}
			if (k < tokens.length && (tokens[k] === "exec" || tokens[k] === "x")) {
				idx = k + 1;
				while (idx < tokens.length && tokens[idx].startsWith("-")) {
					const f = tokens[idx];
					if (f === "--") { idx++; break; }
					if (f === "-c" || f === "--call" || f.startsWith("--call=") || /^-(?!-)[A-Za-z]*c$/.test(f)) return "sh";
					if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir)$/.test(f) && idx + 1 < tokens.length) idx += 2;
					else idx++;
				}
				if (sawCall) return "sh";
				continue;
			}
			return head;
		}
		if (head === "pnpm" || head === "yarn" || head === "poetry" || head === "pipenv") {
			let k = idx + 1;
			while (k < tokens.length && tokens[k].startsWith("-")) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (/^(?:-C|-F|--dir|--filter|--directory|--cwd|--python|-P|--project)$/.test(f) && k + 1 < tokens.length) k += 2;
				else k++;
			}
			if (k < tokens.length && ((head === "pnpm" || head === "yarn") ? (tokens[k] === "exec" || tokens[k] === "dlx") : tokens[k] === "run")) {
				idx = k + 1;
				while (idx < tokens.length && tokens[idx].startsWith("-")) {
					const f = tokens[idx];
					if (f === "--") { idx++; break; }
					if ((head === "pnpm" || head === "yarn") && (f === "-p" || f === "--package") && idx + 1 < tokens.length) idx += 2;
					else idx++;
				}
				continue;
			}
			return head;
		}
		if (!HEREDOC_WRAPPERS.has(head)) return head;
		idx++;
		const valRe = HEREDOC_WRAPPER_VALUE_FLAGS[head];
		let tasksetCpu = false;
		while (idx < tokens.length && tokens[idx].startsWith("-")) {
			const f = tokens[idx];
			if (f === "--") { idx++; break; }
			if (head === "taskset" && (f === "-c" || f === "--cpu-list" || /^--cpu-list=/.test(f) || /^-(?!-)[A-Za-bd-z]*c/.test(f))) {
				tasksetCpu = true;
			}
			if (valRe && valRe.test(f) && idx + 1 < tokens.length) idx += 2;
			else idx++;
		}
		if (head === "timeout" && idx < tokens.length) idx++;
		if (head === "flock" && idx < tokens.length) {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (valRe && valRe.test(f) && idx + 1 < tokens.length) idx += 2;
				else idx++;
			}
		}
		if (head === "taskset" && !tasksetCpu && idx < tokens.length) idx++;
		if (head === "env") {
			while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
		}
	}
	return idx < tokens.length ? path.basename(tokens[idx]).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase() : "";
}

/** Split into shell segments of tokens (quotes removed; `;|&()` and newlines separate). */
function shellTokens(command) {
	const segments = [];
	let current = [];
	let currentQ = [];
	let currentRQ = [];
	let token = "";
	let hasToken = false;
	let tokenQuoted = false;
	let tokenRedirOpQuoted = false;
	const RAW_REDIR_PREFIX = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/;
	let quote = null;
	let lineStartIdx = 0;
	const pendingHeredocs = [];
	const parenStack = [];
	const pushToken = () => {
		if (hasToken) {
			current.push(token);
			currentQ.push(tokenQuoted);
			currentRQ.push(tokenRedirOpQuoted);
		}
		token = "";
		hasToken = false;
		tokenQuoted = false;
		tokenRedirOpQuoted = false;
	};
	const pushSegment = () => {
		pushToken();
		if (current.length) {
			Object.defineProperty(current, "quoted", { value: currentQ, enumerable: false, writable: true, configurable: true });
			Object.defineProperty(current, "redirOpQuoted", { value: currentRQ, enumerable: false, writable: true, configurable: true });
			segments.push(current);
		}
		current = [];
		currentQ = [];
		currentRQ = [];
	};
	const text = String(command ?? "");
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (quote === "$'") {
				if (ch === "'") quote = null;
				else if (ch === "\\") {
					const decoded = decodeAnsiCEscape(text, i);
					token += decoded.char;
					i += decoded.advance - 1;
				} else token += ch;
			} else {
				if (ch === quote) quote = null;
				else if (ch === "\\" && quote === '"' && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
					i += text[i + 1] === "\r" ? 2 : 1;
				} else if (ch === "\\" && quote === '"' && i + 1 < text.length && /[$`"\\]/.test(text[i + 1])) token += text[++i];
				else token += ch;
			}
			continue;
		}
		if (ch === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
			i += text[i + 1] === "\r" ? 2 : 1;
			continue;
		}
		if (ch === "#" && !hasToken) {
			pushToken();
			const nl = text.indexOf("\n", i);
			i = (nl < 0 ? text.length : nl) - 1;
			continue;
		}
		if (ch === "$" && text[i + 1] === "'") { if (!RAW_REDIR_PREFIX.test(token)) tokenRedirOpQuoted = true; quote = "$'"; hasToken = true; tokenQuoted = true; i++; continue; }
		if (ch === '"' || ch === "'") { if (!RAW_REDIR_PREFIX.test(token)) tokenRedirOpQuoted = true; quote = ch; hasToken = true; tokenQuoted = true; continue; }
		if (ch === "\\" && i + 1 < text.length) { if (!RAW_REDIR_PREFIX.test(token)) tokenRedirOpQuoted = true; token += text[++i]; hasToken = true; tokenQuoted = true; continue; }
		if (ch === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
			parenStack.push("arith");
			pushSegment();
			i += 2;
			continue;
		}
		if (ch === "(" && text[i + 1] === "(") {
			parenStack.push("arith");
			pushSegment();
			i += 1;
			continue;
		}
		if (ch === "(" && parenStack.length > 0) {
			parenStack.push("paren");
			pushSegment();
			continue;
		}
		if (ch === ")" && parenStack.length > 0) {
			const top = parenStack.pop();
			pushSegment();
			if (top === "arith" && text[i + 1] === ")") i += 1;
			continue;
		}
		if (!parenStack.includes("arith") && ch === "<" && text[i + 1] === "<" && text[i + 2] !== "<" && text[i - 1] !== "<") {
			const hd = core.parseShellHeredocStart(text, i);
			if (hd) {
				pendingHeredocs.push({ ...hd, segIdx: segments.length });
				pushToken();
				i = hd.end - 1;
				continue;
			}
		}
		if (ch === "\n") {
			pushSegment();
			const lineSegments = segments.slice(lineStartIdx);
			const isExecSegment = (seg) => {
				if (!seg) return false;
				const h = effectiveSegmentHead(seg);
				return SHELLS.has(h) || (h === "script" && !scriptHasCommandOption(seg)) || h === "at" || h === "batch" || h === "xargs" || SCRIPT_INTERPRETERS_RE.test(h);
			};
			if (pendingHeredocs.length > 0) {
				let cursor = i + 1;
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
					if (body) {
						const ownerSeg = segments[hd.segIdx];
						let targetSeg = isExecSegment(ownerSeg) ? ownerSeg : null;
						if (!targetSeg && ownerSeg) {
							const ownerHead = effectiveSegmentHead(ownerSeg);
							if (PASSTHROUGH_PIPE_FILTERS.has(ownerHead)) {
								targetSeg = segments.slice(hd.segIdx + 1).find(isExecSegment) || null;
							}
						}
						if (!targetSeg && !ownerSeg) {
							targetSeg = [...lineSegments].reverse().find(isExecSegment) || null;
						}
						if (targetSeg) {
							if (!targetSeg.heredocBodies) {
								Object.defineProperty(targetSeg, "heredocBodies", { value: [], enumerable: false });
							}
							targetSeg.heredocBodies.push(body);
						} else if (!hd.quoted && core.extractExecutableSubstitutions) {
							for (const sub of core.extractExecutableSubstitutions(`cat <<__HD__\n${body}\n__HD__`)) {
								segments.push(...shellTokens(sub));
							}
						}
					}
				}
				i = cursor - 1;
			}
			lineStartIdx = segments.length;
			continue;
		}
		if (ch === " " || ch === "\t") { pushToken(); continue; }
		if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "`") { pushSegment(); continue; }
		if (ch === "$" && text[i + 1] === "(") { pushSegment(); i++; continue; }
		token += ch;
		hasToken = true;
	}
	pushSegment();
	return segments;
}

/** Options whose value is human prose (commit/PR text), never a file operand. */
const PROSE_OPTION = /^(?:-m|--message|--body|--title|--subject|--notes|--description|--comment)(?:=|$)/;
const PROSE_COMMANDS = new Set(["echo", "printf"]);
const {
	PASSTHROUGH_PIPE_FILTERS,
	unescapePrintfText,
	formatPrintfPayload,
	extractMutatingFilterPayload,
	relocateLeadingRedirections: relocateRedirections,
	stripRedirections,
	unwrapPipeStageTokens,
	extractInputRedirsFromTokens,
	extractFilterFileOperands,
	readShellInputFile,
} = require("../core/pipe-payload-helpers.cjs");

function attachQuoted(arr, quoted, redirOpQuoted) {
	Object.defineProperty(arr, "quoted", { value: quoted, enumerable: false, writable: true, configurable: true });
	if (redirOpQuoted) {
		Object.defineProperty(arr, "redirOpQuoted", { value: redirOpQuoted, enumerable: false, writable: true, configurable: true });
	}
	return arr;
}

function stripBracesKeepQuotes(seg) {
	const srcQ = Array.isArray(seg.quoted) ? seg.quoted : [];
	const srcRQ = Array.isArray(seg.redirOpQuoted) ? seg.redirOpQuoted : srcQ;
	const out = [];
	const outQ = [];
	const outRQ = [];
	for (let i = 0; i < seg.length; i++) {
		if (!srcQ[i] && (seg[i] === "{" || seg[i] === "}")) continue;
		out.push(seg[i]);
		outQ.push(Boolean(srcQ[i]));
		outRQ.push(Boolean(srcRQ[i]));
	}
	return attachQuoted(out, outQ, outRQ);
}
const SHELLS = new Set(["sh", "bash", "rbash", "zsh", "dash", "ksh", "fish", "ash"]);
const CD_BLOCKED = /[$`~]/;

function scriptHasCommandOption(tokens) {
	if (!Array.isArray(tokens) || !tokens.length) return false;
	const scriptIdx = tokens.findIndex((t) => path.basename(String(t || "")).toLowerCase() === "script");
	if (scriptIdx < 0) return false;
	const valOpts = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);
	for (let k = scriptIdx + 1; k < tokens.length; k++) {
		const a = String(tokens[k] || "");
		if (a === "--") break;
		if (!a.startsWith("-") || a === "-") continue;
		if (a === "-t" || a === "--timing") continue;
		if (valOpts.has(a)) { k++; continue; }
		if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(a)) continue;
		if (a === "--command") return k + 1 < tokens.length && Boolean(tokens[k + 1]);
		if (a.startsWith("--command=")) return a.length > "--command=".length;
		if (!a.startsWith("--") && a.length > 1) {
			for (let pos = 1; pos < a.length; pos++) {
				const ch = a[pos];
				if (ch === "c") return pos + 1 < a.length || (k + 1 < tokens.length && Boolean(tokens[k + 1]));
				if (ch === "t") break;
				if ("oOBTEIm".includes(ch)) {
					if (pos + 1 >= a.length) k++;
					break;
				}
			}
		}
	}
	return false;
}

/**
 * Command structure: quoted free text (a commit message that mentions a path)
 * is replaced by a placeholder, except program text handed to a shell, which
 * is itself a command and stays visible.
 */
function structureText(command) {
	return shellTokens(command)
		.map((rawTokens) => {
			const tokens = relocateRedirections(rawTokens);
			return tokens.map((tok, i) => (/\s/.test(tok) && !isShellProgram(tokens, i) ? '"…"' : tok)).join(" ");
		})
		.join(" ; ");
}

/** Token i is the program text of `sh -c` / `bash -lc` / `eval` / `env -S` / `watch` / `script -c` / `flock -c` / `<<<`. */
function isShellProgram(tokens, i) {
	if (tokens[0] === "eval" && i >= 1) return true;
	let flagIdx = i - 1;
	while (flagIdx >= 0 && tokens[flagIdx] === "--") flagIdx--;
	const flag = tokens[flagIdx] || "";
	if (/^\d*<<<$/.test(tokens[i - 1] || "")) {
		return tokens.slice(0, i - 1).some((tok) => {
			const b = path.basename(tok).toLowerCase();
			return SHELLS.has(b) || (b === "script" && !scriptHasCommandOption(tokens)) || b === "at" || b === "batch";
		});
	}
	if (/^-(?!-)[A-Za-z]*c$/.test(flag) || flag === "--command" || flag === "--execute") {
		return tokens.slice(0, flagIdx).some((tok) => {
			const b = path.basename(tok).toLowerCase();
			return SHELLS.has(b) || b === "script" || b === "flock" || b === "su" || b === "runuser";
		});
	}
	if (/^-(?!-)[A-Za-z0]*?S$/.test(flag) || flag === "--split-string") {
		return tokens.slice(0, flagIdx).some((tok) => path.basename(tok).toLowerCase() === "env");
	}
	const watchIdx = tokens.findIndex((tok, idx) => idx < i && path.basename(tok).toLowerCase() === "watch");
	if (watchIdx >= 0) {
		const prev = tokens[i - 1] || "";
		if (!/^(?:-n|--interval|-q|--equexit)$/.test(prev) && !tokens[i].startsWith("-")) return true;
	}
	return false;
}

function underTarget(abs, target) {
	return abs === target || abs.startsWith(`${target}/`);
}

function matchesEntry(token, cwd, root, entry) {
	const slashed = token.replace(/\\/g, "/");
	if (slashed.includes(entry)) return true;
	// `--opt=value`, redirections, and unspaced pipes/operators keep operands between `=`, `<`, `>`, `|`, `;`, `&`.
	const operands = new Set([slashed, slashed.slice(slashed.search(/[=<>][^=<>]*$/) + 1)]);
	for (const part of slashed.split(/[=<>|;&(),'"]+$/)) {
		if (part) operands.add(part);
	}
	for (const part of slashed.split(/[=<>|;&(),'"]+/)) {
		if (part) operands.add(part);
	}
	for (const operand of operands) {
		if (!operand || operand.startsWith("-") || /[$`]/.test(operand)) continue;
		const abs = path.resolve(cwd, operand);
		if (pathMatchesTarget(abs, root, entry)) return true;
	}
	return false;
}

/** → first protected entry the command touches, or null. cwd follows `cd` across segments. */
function scanCommand(command, cwd, root, list, depth) {
	if (depth > 4) return list.length > 0 ? "<nesting-depth-exceeded>" : null;
	let here = cwd;
	const dirStack = [];
	const segments = shellTokens(command);
	for (let segIdx = 0; segIdx < segments.length; segIdx++) {
		const tokens = relocateRedirections(segments[segIdx]);
		if (tokens[0] === "cd" || tokens[0] === "pushd") {
			let cdIdx = 1;
			while (cdIdx < tokens.length && (tokens[cdIdx] === "-P" || tokens[cdIdx] === "-L" || tokens[cdIdx] === "--")) {
				if (tokens[cdIdx] === "--") { cdIdx++; break; }
				cdIdx++;
			}
			const cdTarget = tokens[cdIdx];
			if (cdTarget && !CD_BLOCKED.test(cdTarget)) {
				const next = path.resolve(here, cdTarget);
				for (const entry of list) if (matchesEntry(cdTarget, here, root, entry)) return entry;
				if (tokens[0] === "pushd") dirStack.push(here);
				here = next;
				continue;
			}
		}
		if (tokens[0] === "popd") {
			if (dirStack.length > 0) here = dirStack.pop();
			continue;
		}
		const headBase = path.basename(tokens[0] || "").toLowerCase();
		let segHere = here;
		{
			let wIdx = 0;
			for (let guard = 0; guard < 12 && wIdx < tokens.length; guard++) {
				while (wIdx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[wIdx]) || tokens[wIdx] === "{" || tokens[wIdx] === "}")) wIdx++;
				if (wIdx >= tokens.length) break;
				const wh = path.basename(tokens[wIdx] || "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
				if (wh === "uv") {
					let k = wIdx + 1;
					while (k < tokens.length && tokens[k].startsWith("-")) {
						const a = tokens[k];
						if (a === "--") { k++; break; }
						let chdirVal = null;
						if (a === "--directory" && k + 1 < tokens.length) { chdirVal = tokens[++k]; k++; }
						else if (a.startsWith("--directory=")) { chdirVal = a.slice("--directory=".length); k++; }
						else if (/^(?:--project|--config-file|--cache-dir|--python-preference|--python-fetch|--color|--allow-insecure-host)$/.test(a) && k + 1 < tokens.length) { k += 2; }
						else { k++; }
						if (chdirVal && !CD_BLOCKED.test(chdirVal)) {
							for (const entry of list) if (matchesEntry(chdirVal, segHere, root, entry)) return entry;
							segHere = path.resolve(segHere, chdirVal);
						}
					}
					if (k < tokens.length && tokens[k] === "run") {
						k++;
						while (k < tokens.length && tokens[k].startsWith("-")) {
							const a = tokens[k];
							if (a === "--") { k++; break; }
							let chdirVal = null;
							if (a === "--directory" && k + 1 < tokens.length) { chdirVal = tokens[++k]; k++; }
							else if (a.startsWith("--directory=")) { chdirVal = a.slice("--directory=".length); k++; }
							else if (/^(?:-p|--python|--with|--with-editable|--with-requirements|--from|--project|--env-file|--group|--extra|-m|--module|--index|--default-index|--extra-index-url|--find-links|-f|--index-url|-i|--index-strategy|--keyring-provider|--resolution|--prerelease|--fork-strategy|--exclude-newer|--config-setting|-C|--only-group|--no-group|--package|--refresh-package|--reinstall-package|--upgrade-package|-P|--no-build-package|--no-binary-package|--cache-dir|--config-file|--color|--allow-insecure-host|--python-preference|--python-fetch|--link-mode)$/.test(a) && k + 1 < tokens.length) { k += 2; }
							else { k++; }
							if (chdirVal && !CD_BLOCKED.test(chdirVal)) {
								for (const entry of list) if (matchesEntry(chdirVal, segHere, root, entry)) return entry;
								segHere = path.resolve(segHere, chdirVal);
							}
						}
						wIdx = k;
						continue;
					}
					break;
				}
				if (wh === "npx" || wh === "bunx" || wh === "pnpx") {
					wIdx++;
					let callCmd = null;
					while (wIdx < tokens.length && tokens[wIdx].startsWith("-")) {
						const a = tokens[wIdx];
						if (a === "--") { wIdx++; break; }
						if ((a === "-c" || a === "--call" || /^-(?!-)[A-Za-z]*c$/.test(a)) && wIdx + 1 < tokens.length) {
							callCmd = tokens[wIdx + 1];
							wIdx += 2;
							continue;
						}
						if (a.startsWith("--call=")) {
							callCmd = a.slice("--call=".length);
							wIdx++;
							continue;
						}
						if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir)$/.test(a) && wIdx + 1 < tokens.length) wIdx += 2;
						else wIdx++;
					}
					if (callCmd !== null) {
						const hit = scanCommand(callCmd, segHere, root, list, depth + 1);
						if (hit) return hit;
						break;
					}
					continue;
				}
				if (wh === "npm") {
					let k = wIdx + 1;
					let callCmd = null;
					while (k < tokens.length && tokens[k].startsWith("-")) {
						const a = tokens[k];
						if (a === "--") { k++; break; }
						if ((a === "-c" || a === "--call" || /^-(?!-)[A-Za-z]*c$/.test(a)) && k + 1 < tokens.length) {
							callCmd = tokens[k + 1];
							k += 2;
							continue;
						}
						if (a.startsWith("--call=")) {
							callCmd = a.slice("--call=".length);
							k++;
							continue;
						}
						if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir)$/.test(a) && k + 1 < tokens.length) k += 2;
						else k++;
					}
					if (k < tokens.length && (tokens[k] === "exec" || tokens[k] === "x")) {
						wIdx = k + 1;
						while (wIdx < tokens.length && tokens[wIdx].startsWith("-")) {
							const a = tokens[wIdx];
							if (a === "--") { wIdx++; break; }
							if ((a === "-c" || a === "--call" || /^-(?!-)[A-Za-z]*c$/.test(a)) && wIdx + 1 < tokens.length) {
								callCmd = tokens[wIdx + 1];
								wIdx += 2;
								continue;
							}
							if (a.startsWith("--call=")) {
								callCmd = a.slice("--call=".length);
								wIdx++;
								continue;
							}
							if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir)$/.test(a) && wIdx + 1 < tokens.length) wIdx += 2;
							else wIdx++;
						}
						if (callCmd !== null) {
							const hit = scanCommand(callCmd, segHere, root, list, depth + 1);
							if (hit) return hit;
							break;
						}
						continue;
					}
					break;
				}
				if (wh === "pnpm" || wh === "yarn" || wh === "poetry" || wh === "pipenv") {
					let k = wIdx + 1;
					while (k < tokens.length && tokens[k].startsWith("-")) {
						const a = tokens[k];
						if (a === "--") { k++; break; }
						let chdirVal = null;
						if ((wh === "pnpm" || wh === "yarn" || wh === "poetry") && a === "-C" && k + 1 < tokens.length) { chdirVal = tokens[++k]; k++; }
						else if ((wh === "pnpm" || wh === "yarn" || wh === "poetry") && a.startsWith("-C") && a.length > 2) { chdirVal = a.slice(2); k++; }
						else if (wh === "pnpm" && (a === "--dir" || a === "--cwd") && k + 1 < tokens.length) { chdirVal = tokens[++k]; k++; }
						else if (wh === "pnpm" && (a.startsWith("--dir=") || a.startsWith("--cwd="))) { chdirVal = a.slice(a.indexOf("=") + 1); k++; }
						else if (wh === "yarn" && a === "--cwd" && k + 1 < tokens.length) { chdirVal = tokens[++k]; k++; }
						else if (wh === "yarn" && a.startsWith("--cwd=")) { chdirVal = a.slice("--cwd=".length); k++; }
						else if (wh === "poetry" && a === "--directory" && k + 1 < tokens.length) { chdirVal = tokens[++k]; k++; }
						else if (wh === "poetry" && a.startsWith("--directory=")) { chdirVal = a.slice("--directory=".length); k++; }
						else if (/^(?:-F|--filter|--python|-P|--project)$/.test(a) && k + 1 < tokens.length) { k += 2; }
						else { k++; }
						if (chdirVal && !CD_BLOCKED.test(chdirVal)) {
							for (const entry of list) if (matchesEntry(chdirVal, segHere, root, entry)) return entry;
							segHere = path.resolve(segHere, chdirVal);
						}
					}
					if (k < tokens.length && ((wh === "pnpm" || wh === "yarn") ? (tokens[k] === "exec" || tokens[k] === "dlx") : tokens[k] === "run")) {
						wIdx = k + 1;
						while (wIdx < tokens.length && tokens[wIdx].startsWith("-")) {
							const a = tokens[wIdx];
							if (a === "--") { wIdx++; break; }
							if ((wh === "pnpm" || wh === "yarn") && (a === "-p" || a === "--package") && wIdx + 1 < tokens.length) wIdx += 2;
							else wIdx++;
						}
						continue;
					}
					break;
				}
				if (!HEREDOC_WRAPPERS.has(wh) && wh !== "start-stop-daemon") break;
				wIdx++;
				const valRe = HEREDOC_WRAPPER_VALUE_FLAGS[wh];
				let tasksetCpu = false;
				while (wIdx < tokens.length && tokens[wIdx].startsWith("-")) {
					const a = tokens[wIdx];
					if (a === "--") { wIdx++; break; }
					let chdirVal = null;
					if (wh === "env") {
						if ((a === "-C" || a === "--chdir") && wIdx + 1 < tokens.length) { chdirVal = tokens[++wIdx]; wIdx++; }
						else if (a.startsWith("--chdir=")) { chdirVal = a.slice("--chdir=".length); wIdx++; }
						else if (a.startsWith("-C") && a.length > 2) { chdirVal = a.slice(2); wIdx++; }
						else if (valRe && valRe.test(a) && wIdx + 1 < tokens.length) { wIdx += 2; }
						else { wIdx++; }
					} else if (wh === "sudo") {
						if ((a === "-D" || a === "--chdir") && wIdx + 1 < tokens.length) { chdirVal = tokens[++wIdx]; wIdx++; }
						else if (a.startsWith("--chdir=")) { chdirVal = a.slice("--chdir=".length); wIdx++; }
						else if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)$/.test(a) && wIdx + 1 < tokens.length) { wIdx += 2; }
						else if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)=/.test(a)) { wIdx++; }
						else if (a.startsWith("--")) { wIdx++; }
						else if (a.startsWith("-") && a.length > 1) {
							let advance = 1;
							for (let j = 1; j < a.length; j++) {
								const ch = a[j];
								if (ch === "D") {
									if (j + 1 < a.length) chdirVal = a.slice(j + 1);
									else if (wIdx + 1 < tokens.length) { chdirVal = tokens[wIdx + 1]; advance = 2; }
									break;
								}
								if ("RTtChruUgp".includes(ch)) {
									if (j + 1 >= a.length && wIdx + 1 < tokens.length) advance = 2;
									break;
								}
							}
							wIdx += advance;
						} else { wIdx++; }
					} else if (wh === "daemonize") {
						if (a === "-c" && wIdx + 1 < tokens.length) { chdirVal = tokens[++wIdx]; wIdx++; }
						else if (a.startsWith("-c") && a.length > 2) { chdirVal = a.slice(2); wIdx++; }
						else if (valRe && valRe.test(a) && wIdx + 1 < tokens.length) { wIdx += 2; }
						else { wIdx++; }
					} else if (wh === "start-stop-daemon") {
						if (a === "--chdir" && wIdx + 1 < tokens.length) { chdirVal = tokens[++wIdx]; wIdx++; }
						else if (a.startsWith("--chdir=")) { chdirVal = a.slice("--chdir=".length); wIdx++; }
						else if (/^--(?:exec|startas|pidfile|name|user|group|chuid|chroot|nicelevel|procsched|iosched|umask|output|signal|retry)$/.test(a) && wIdx + 1 < tokens.length) { wIdx += 2; }
						else if (a.startsWith("--")) { wIdx++; }
						else if (a.startsWith("-") && a.length > 1) {
							let advance = 1;
							for (let j = 1; j < a.length; j++) {
								const ch = a[j];
								if (ch === "d") {
									if (j + 1 < a.length) chdirVal = a.slice(j + 1);
									else if (wIdx + 1 < tokens.length) { chdirVal = tokens[wIdx + 1]; advance = 2; }
									break;
								}
								if (/[xapnugcrNPIkOsR]/.test(ch)) {
									if (j + 1 >= a.length && wIdx + 1 < tokens.length) advance = 2;
									break;
								}
							}
							wIdx += advance;
						} else { wIdx++; }
					} else if (wh === "systemd-run") {
						if (a === "--working-directory" && wIdx + 1 < tokens.length) { chdirVal = tokens[++wIdx]; wIdx++; }
						else if (a.startsWith("--working-directory=")) { chdirVal = a.slice("--working-directory=".length); wIdx++; }
						else if ((a === "-p" || a === "--property") && wIdx + 1 < tokens.length) {
							const prop = tokens[++wIdx];
							if (prop.startsWith("WorkingDirectory=")) chdirVal = prop.slice("WorkingDirectory=".length);
							wIdx++;
						} else if (a.startsWith("--property=WorkingDirectory=")) { chdirVal = a.slice("--property=WorkingDirectory=".length); wIdx++; }
						else if (valRe && valRe.test(a) && wIdx + 1 < tokens.length) { wIdx += 2; }
						else { wIdx++; }
					} else {
						if (wh === "taskset" && (a === "-c" || a === "--cpu-list" || /^--cpu-list=/.test(a) || /^-(?!-)[A-Za-bd-z]*c/.test(a))) tasksetCpu = true;
						if (valRe && valRe.test(a) && wIdx + 1 < tokens.length) wIdx += 2;
						else wIdx++;
					}
					if (chdirVal && !CD_BLOCKED.test(chdirVal)) {
						for (const entry of list) if (matchesEntry(chdirVal, segHere, root, entry)) return entry;
						segHere = path.resolve(segHere, chdirVal);
					}
				}
				if (wh === "timeout" && wIdx < tokens.length) wIdx++;
				if (wh === "taskset" && !tasksetCpu && wIdx < tokens.length) wIdx++;
				if (wh === "env") {
					while (wIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[wIdx])) wIdx++;
				}
			}
		}
		const effHead = effectiveSegmentHead(tokens);
		const isScriptInterp = SCRIPT_INTERPRETERS_RE.test(effHead);
		if (Array.isArray(tokens.heredocBodies) && tokens.heredocBodies.length > 0) {
			for (const hdBody of tokens.heredocBodies) {
				const effectiveBody = isScriptInterp ? foldConcatenatedLiterals(hdBody) : hdBody;
				const hit = scanCommand(effectiveBody, segHere, root, list, depth + 1);
				if (hit) return hit;
			}
		}
		if (effHead === "pwsh" || effHead === "powershell") {
			for (let pi = 0; pi < tokens.length; pi++) {
				const pTok = tokens[pi];
				let b64 = "";
				const eqEnc = pTok.match(/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)[:=](.+)$/i);
				if (eqEnc) {
					b64 = eqEnc[1];
				} else if (/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i.test(pTok) && pi + 1 < tokens.length) {
					b64 = tokens[++pi];
				}
				if (b64) {
					try {
						const cleanB64 = b64.replace(/\s+/g, "");
						const decoded = Buffer.from(cleanB64, "base64").toString("utf16le").replace(/\0/g, "");
						if (decoded) {
							const hit = scanCommand(foldConcatenatedLiterals(decoded), segHere, root, list, depth + 1);
							if (hit) return hit;
						}
					} catch { /* ignore invalid base64 */ }
				}
			}
		}
		if ((SHELLS.has(effHead) || (effHead === "script" && !scriptHasCommandOption(tokens)) || effHead === "at" || effHead === "batch" || effHead === "xargs" || isScriptInterp) && segIdx > 0) {
			const readCatLocalFile = (fileArg) => {
				if (!fileArg || fileArg === "-" || fileArg === "/dev/null" || fileArg.startsWith("/dev/") || /[$`]/.test(fileArg)) return "";
				try {
					const resolved = path.resolve(segHere, fileArg);
					const st = fs.statSync(resolved);
					if (st.isFile() && st.size > 0 && st.size <= 262144) return fs.readFileSync(resolved, "utf8");
				} catch { /* ignore unreadable file */ }
				return "";
			};
			const resolvePipedPayloadFrom = (fromIdx) => {
				for (let p = fromIdx; p >= 0; p--) {
					const relocatedPrev = relocateRedirections(stripBracesKeepQuotes(segments[p]));
					const prevTokens = unwrapPipeStageTokens(stripRedirections(relocatedPrev));
					if (!prevTokens.length) continue;
					const prevHead = path.basename(prevTokens[0] || "").toLowerCase();
					if (PROSE_COMMANDS.has(prevHead)) {
						if (prevHead === "printf") return formatPrintfPayload(prevTokens);
						let eIdx = 1;
						let interpretEscapes = false;
						while (eIdx < prevTokens.length && /^-[neE]+$/.test(prevTokens[eIdx])) {
							if (prevTokens[eIdx].includes("e")) interpretEscapes = true;
							if (prevTokens[eIdx].includes("E")) interpretEscapes = false;
							eIdx++;
						}
						return prevTokens.slice(eIdx).map((t) => (interpretEscapes ? unescapePrintfText(t) : t)).join(" ");
					}
					if (prevHead === "cat") {
						const catChunks = extractInputRedirsFromTokens(relocatedPrev, [], segHere);
						let sawDashStdin = false;
						let afterDash = false;
						for (let k = 1; k < prevTokens.length; k++) {
							const tk = prevTokens[k];
							if (!afterDash && tk === "--") { afterDash = true; continue; }
							if (!afterDash && tk.startsWith("-") && tk !== "-") continue;
							if (tk === "-") { sawDashStdin = true; continue; }
							const body = readCatLocalFile(tk);
							if (body) catChunks.push(body);
						}
						if (sawDashStdin && p > 0) {
							const upstreamText = resolvePipedPayloadFrom(p - 1);
							if (upstreamText) catChunks.unshift(upstreamText);
						}
						if (catChunks.length > 0) return catChunks.join("\n");
						if (Array.isArray(segments[p].heredocBodies) && segments[p].heredocBodies.length > 0) {
							return segments[p].heredocBodies.join("\n");
						}
						continue;
					}
					if (/^(?:g?sed|[gmn]?awk|tr|cut)$/.test(prevHead)) {
						const fileChunks = [
							...extractInputRedirsFromTokens(relocatedPrev, [], segHere),
							...extractFilterFileOperands(prevHead, prevTokens).map((f) => readCatLocalFile(f)).filter(Boolean),
						];
						const upstreamText = p > 0 ? resolvePipedPayloadFrom(p - 1) : "";
						const effectiveInput = [fileChunks.join("\n"), upstreamText].filter(Boolean).join("\n");
						const mutated = extractMutatingFilterPayload(prevHead, prevTokens, effectiveInput);
						return [mutated, effectiveInput].filter(Boolean).join("\n");
					}
					if (/^(?:head|tail|grep|egrep|fgrep|sort|uniq)$/.test(prevHead)) {
						const fileChunks = [
							...extractInputRedirsFromTokens(relocatedPrev, [], segHere),
							...extractFilterFileOperands(prevHead, prevTokens).map((f) => readCatLocalFile(f)).filter(Boolean),
						];
						const upstreamText = p > 0 ? resolvePipedPayloadFrom(p - 1) : "";
						return [fileChunks.join("\n"), upstreamText].filter(Boolean).join("\n");
					}
					if (!PASSTHROUGH_PIPE_FILTERS.has(prevHead)) break;
				}
				return "";
			};
			const payload = resolvePipedPayloadFrom(segIdx - 1);
			if (payload) {
				if (effHead === "xargs") {
					const xIdx = tokens.findIndex((t) => path.basename(t).toLowerCase() === "xargs");
					let repl = null;
					let k = xIdx >= 0 ? xIdx + 1 : 1;
					while (k < tokens.length && tokens[k].startsWith("-")) {
						const fl = tokens[k];
						if (fl === "--") { k++; break; }
						if (fl === "-I" && k + 1 < tokens.length) { repl = tokens[k + 1]; k += 2; continue; }
						if (fl.startsWith("-I") && fl.length > 2) { repl = fl.slice(2); k++; continue; }
						if (fl === "--replace") { repl = "{}"; k++; continue; }
						if (fl.startsWith("--replace=")) { repl = fl.slice("--replace=".length) || "{}"; k++; continue; }
						if (/^(?:-a|-d|-E|-L|-n|-P|-s|--arg-file|--delimiter|--eof|--max-lines|--max-args|--max-procs|--max-chars|--process-slot-var)$/.test(fl)) { k += 2; continue; }
						k++;
					}
					const subCmd = tokens.slice(k);
					const quoteSh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
					const expandedCmd = subCmd.length > 0
						? (repl ? subCmd.map((t) => t.split(repl).join(payload)).map(quoteSh).join(" ") : `${subCmd.map(quoteSh).join(" ")} ${payload}`)
						: payload;
					const hit = scanCommand(expandedCmd, segHere, root, list, depth + 1);
					if (hit) return hit;
				} else {
					const effectivePayload = isScriptInterp ? foldConcatenatedLiterals(payload) : payload;
					const hit = scanCommand(effectivePayload, segHere, root, list, depth + 1);
					if (hit) return hit;
				}
			}
		}
		const isShellStdinReader = SHELLS.has(effHead) || (effHead === "script" && !scriptHasCommandOption(tokens)) || effHead === "at" || effHead === "batch" || isScriptInterp;
		if (isShellStdinReader) {
			const tokRQ = Array.isArray(tokens.redirOpQuoted) ? tokens.redirOpQuoted : (Array.isArray(tokens.quoted) ? tokens.quoted : []);
			for (let k = 0; k < tokens.length; k++) {
				if (tokRQ[k]) continue;
				let inFile = null;
				if (/^(?:0)?<$/.test(tokens[k]) && k + 1 < tokens.length) {
					inFile = tokens[++k];
				} else {
					const gluedIn = String(tokens[k] || "").match(/^(?:0)?<([^<>&(].*)$/);
					if (gluedIn) inFile = gluedIn[1];
				}
				if (inFile && inFile !== "-" && inFile !== "/dev/null" && !inFile.startsWith("/dev/") && !/[$`]/.test(inFile)) {
					try {
						const resolved = path.resolve(segHere, inFile);
						const st = fs.statSync(resolved);
						if (st.isFile() && st.size > 0 && st.size <= 262144) {
							const body = fs.readFileSync(resolved, "utf8");
							if (body.trim()) {
								const effectiveBody = isScriptInterp ? foldConcatenatedLiterals(body) : body;
								const hit = scanCommand(effectiveBody, segHere, root, list, depth + 1);
								if (hit) return hit;
							}
						}
					} catch { /* ignore unreadable file */ }
				}
			}
		}
		if (isScriptInterp && depth < 4) {
			const effMod = getEffectiveArgvMod();
			if (effMod && typeof effMod.interpreterProgram === "function") {
				const stageTokens = unwrapPipeStageTokens(stripRedirections(tokens));
				const interp = stageTokens.length >= 2 ? effMod.interpreterProgram(stageTokens, []) : null;
				if (interp) {
					const scriptFiles = [];
					if (Array.isArray(interp.files) && interp.files.length) scriptFiles.push(...interp.files);
					else if (interp.file) scriptFiles.push(interp.file);
					else if (interp.pyModule) {
						const modPath = String(interp.pyModule).replace(/\./g, "/");
						scriptFiles.push(`${modPath}.py`, `${modPath}/__main__.py`);
					}
					for (const pre of interp.preloads || []) {
						if (pre && pre.file) scriptFiles.push(pre.file);
					}
					for (const fileSpec of scriptFiles) {
						if (!fileSpec || fileSpec === "-" || fileSpec === "/dev/null" || fileSpec.startsWith("/dev/") || /[$`]/.test(fileSpec)) continue;
						try {
							const resolved = path.resolve(segHere, fileSpec);
							const st = fs.statSync(resolved);
							if (st.isFile() && st.size > 0 && st.size <= 262144) {
								const body = fs.readFileSync(resolved, "utf8");
								if (body.trim()) {
									const effectiveBody = foldConcatenatedLiterals(body);
									const hit = scanCommand(effectiveBody, segHere, root, list, depth + 1);
									if (hit) return hit;
									if (typeof effMod.spawnedCommands === "function") {
										for (const subCmd of effMod.spawnedCommands(effectiveBody, !!interp.py, segHere, !!interp.backtickExec)) {
											const subHit = scanCommand(subCmd, segHere, root, list, depth + 1);
											if (subHit) return subHit;
										}
									}
								}
							}
						} catch { /* ignore unreadable file */ }
					}
				}
			}
		}
		const prose = PROSE_COMMANDS.has(headBase);
		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i];
			const gluedHere = tok.match(/^\d*<<<([\s\S]+)$/);
			if (gluedHere) {
				const hit = scanCommand(gluedHere[1], segHere, root, list, depth + 1);
				if (hit) return hit;
				continue;
			}
			if (headBase === "env") {
				const envSplit = tok.match(/^(?:-(?!-)[A-Za-z0]*?S([\s\S]+)|--split-string=([\s\S]+))$/);
				if (envSplit) {
					const hit = scanCommand(envSplit[1] || envSplit[2], segHere, root, list, depth + 1);
					if (hit) return hit;
					continue;
				}
			}
			if (headBase === "script" || headBase === "flock" || headBase === "su" || headBase === "runuser") {
				const gluedCmd = tok.match(/^(?:-(?!-)[A-Za-bd-z]*c([\s\S]+)|--command=([\s\S]+)|--session-command=([\s\S]+))$/);
				if (gluedCmd) {
					const hit = scanCommand(gluedCmd[1] || gluedCmd[2] || gluedCmd[3], segHere, root, list, depth + 1);
					if (hit) return hit;
					continue;
				}
			}
			if (tok.includes("$(") || tok.includes("`")) {
				const readSubRe = /\$\(\s*<\s*(?:"([^"]+)"|'([^']+)'|([^)\s]+))\s*\)/g;
				let rm;
				while ((rm = readSubRe.exec(tok)) !== null) {
					const target = rm[1] || rm[2] || rm[3];
					if (target) {
						for (const entry of list) if (matchesEntry(target, segHere, root, entry)) return entry;
					}
				}
				if (core.extractExecutableSubstitutions) {
					for (const sub of core.extractExecutableSubstitutions(tok)) {
						const hit = scanCommand(sub, segHere, root, list, depth + 1);
						if (hit) return hit;
					}
				}
			}
			const spaced = /\s/.test(tok);
			if (isShellProgram(tokens, i)) {
				const hit = scanCommand(tok, segHere, root, list, depth + 1);
				if (hit) return hit;
				continue;
			}
			if (spaced && (prose || PROSE_OPTION.test(tokens[i - 1] || "") || /^--[a-z-]+=/.test(tok) && PROSE_OPTION.test(tok))) {
				continue;
			}
			const candidateTok = isScriptInterp ? foldConcatenatedLiterals(tok) : tok;
			for (const entry of list) if (matchesEntry(candidateTok, segHere, root, entry)) return entry;
		}
	}
	return null;
}

function commandPath(command, opts) {
	const cwd = path.resolve((opts && opts.cwd) || process.cwd());
	const loaded = loadProtectedPaths(cwd, opts);
	if (loaded.error) return { reason: policyError(loaded.error) };
	const { root, list } = loaded;
	if (!list.length) return null;
	const entry = scanCommand(command, cwd, root, list, 0);
	return entry ? { reason: reserved(entry) } : null;
}

const READ_TOOLS = new Set(["Read", "NotebookRead", "Grep", "Glob"]);

/**
 * Native read tools. Read/NotebookRead: the file. Grep/Glob: the search root,
 * and the pattern/glob when it names a protected file. A content-mode Grep
 * rooted above a protected entry would print its lines, so it is blocked too;
 * name-only modes and Glob over an ancestor reveal no content and stay open.
 */
function readPath(data, opts) {
	const tool = (data && data.tool_name) || "";
	if (!READ_TOOLS.has(tool)) return null;
	const cwd = path.resolve((data && data.cwd) || (opts && opts.cwd) || process.cwd());
	const loaded = loadProtectedPaths(cwd, opts);
	if (loaded.error) return { block: policyError(loaded.error) };
	const { root, list } = loaded;
	if (!list.length) return null;
	const input = (data && (data.tool_input || data.parameters)) || {};
	const targets = list.map((entry) => ({
		entry,
		target: slash(path.resolve(root, entry)),
		realTarget: slash(realPathWithAncestor(path.resolve(root, entry))),
	}));
	const hit = (abs) => {
		const logicalAbs = slash(path.resolve(abs));
		const realAbs = slash(realPathWithAncestor(abs));
		return targets.find(({ entry, target, realTarget }) =>
			underTarget(logicalAbs, target) || logicalAbs.endsWith(`/${entry}`) ||
			underTarget(realAbs, realTarget) || realAbs.endsWith(`/${entry}`));
	};
	if (tool === "Read" || tool === "NotebookRead") {
		for (const file of candidatePaths(data)) {
			const found = hit(path.resolve(cwd, file));
			if (found) return { block: reserved(found.entry) };
		}
		return null;
	}
	const base = path.resolve(cwd, typeof input.path === "string" && input.path ? input.path : ".");
	const inside = hit(base);
	if (inside) return { block: reserved(inside.entry) };
	// Glob's `pattern` and Grep's `glob` are file patterns; Grep's `pattern` is a regex over contents.
	const filePattern = tool === "Glob" ? input.pattern : input.glob;
	if (typeof filePattern === "string" && filePattern) {
		const text = filePattern.replace(/\\/g, "/");
		const named = targets.find(({ entry }) => text.includes(entry));
		if (named) return { block: reserved(named.entry) };
		const abs = path.resolve(base, text);
		const globbed = hit(slash(abs).replace(/[*?[{].*$/, "").replace(/\/$/, ""));
		if (globbed) return { block: reserved(globbed.entry) };
	}
	if (tool === "Grep" && (input.output_mode || "files_with_matches") === "content") {
		const logicalBase = slash(base);
		const realBase = slash(realPathWithAncestor(base));
		const above = targets.find(({ target, realTarget }) => underTarget(target, logicalBase) || underTarget(realTarget, realBase));
		if (above) return { block: reserved(above.entry) };
	}
	return null;
}

module.exports = { editPath, readPath, commandPath, loadProtectedPaths, realPathWithAncestor, structureText, POLICY_RELATIVE };
