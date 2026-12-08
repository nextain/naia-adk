"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const DEFAULT_ARTIFACT_EXTENSIONS = [
	".nva",
	".exe",
	".msi",
	".dmg",
	".AppImage",
	".apk",
	".vrm",
];

const DEFAULT_ARTIFACT_SCRIPT_DIRS = [
	"naia-labs/avatar",
	"naia-labs/**/service",
	"scripts/build*",
];

const ARTIFACT_DRIFT_MESSAGE =
	"커밋 안 된 대본으로 산출물을 만들 수 없습니다. 공통 코드에 고쳐 가지에 커밋하고 PR 로 올린 뒤 실행하세요.";

function normalizeExtensions(list) {
	if (!Array.isArray(list) || list.length === 0) return null;
	const out = list
		.filter((item) => typeof item === "string" && item.trim().length > 0)
		.map((item) => {
			const trimmed = item.trim();
			return (trimmed.startsWith(".") ? trimmed : `.${trimmed}`).toLowerCase();
		});
	return out.length > 0 ? out : null;
}

function normalizeDirPatterns(list) {
	if (!Array.isArray(list) || list.length === 0) return [];
	return list
		.filter((item) => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
		.filter(Boolean);
}

function readDriftConfigObjectFromDir(dir) {
	if (!dir) return null;
	const driftJsonPath = path.join(dir, ".agents", "context", "drift-guard.json");
	if (fs.existsSync(driftJsonPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(driftJsonPath, "utf8"));
			if (parsed && typeof parsed === "object") return parsed;
		} catch {
			/* ignore malformed json and fall through */
		}
	}
	for (const rulesFile of ["agents-rules.json", "agents-rules-detail.json"]) {
		const rulesPath = path.join(dir, ".agents", "context", rulesFile);
		if (!fs.existsSync(rulesPath)) continue;
		try {
			const parsed = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
			const dg = parsed?.conventions?.drift_guard || parsed?.drift_guard;
			if (dg && typeof dg === "object") return dg;
			if (parsed?.artifact_extensions || parsed?.artifact_script_dirs) return parsed;
		} catch {
			/* ignore */
		}
	}
	return null;
}

function readDriftConfigFromRoot(dir) {
	const cfg = readDriftConfigObjectFromDir(dir);
	if (!cfg) return null;
	return normalizeExtensions(cfg.artifact_extensions);
}

function loadArtifactExtensions(cwd, opts) {
	if (opts && Array.isArray(opts.artifactExtensions)) {
		const custom = normalizeExtensions(opts.artifactExtensions);
		if (custom) return custom;
	}
	let cur = path.resolve(cwd || process.cwd());
	while (cur) {
		const found = readDriftConfigFromRoot(cur);
		if (found) return found;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	const wsRoot = path.resolve(__dirname, "..", "..", "..");
	const wsFound = readDriftConfigFromRoot(wsRoot);
	if (wsFound) return wsFound;
	return DEFAULT_ARTIFACT_EXTENSIONS.map((e) => e.toLowerCase());
}

function loadArtifactScriptDirs(cwd, opts, extraRoots = []) {
	const merged = new Set(normalizeDirPatterns(DEFAULT_ARTIFACT_SCRIPT_DIRS));
	if (opts && Array.isArray(opts.artifactScriptDirs)) {
		for (const p of normalizeDirPatterns(opts.artifactScriptDirs)) merged.add(p);
	}
	const searchDirs = [];
	const pushHierarchy = (startDir) => {
		if (!startDir) return;
		let cur = path.resolve(startDir);
		while (cur) {
			if (!searchDirs.includes(cur)) searchDirs.push(cur);
			const parent = path.dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
	};
	pushHierarchy(cwd || process.cwd());
	for (const r of extraRoots) pushHierarchy(r);
	const wsRoot = path.resolve(__dirname, "..", "..", "..");
	if (!searchDirs.includes(wsRoot)) searchDirs.push(wsRoot);

	for (const d of searchDirs) {
		const cfg = readDriftConfigObjectFromDir(d);
		if (!cfg) continue;
		const patterns = normalizeDirPatterns(cfg.artifact_script_dirs || cfg.artifact_producer_dirs);
		for (const p of patterns) merged.add(p);
	}
	return [...merged];
}

function matchesArtifactScriptPattern(relPath, pattern) {
	if (!relPath || !pattern) return false;
	const normPath = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
	const normPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
	if (!normPath || !normPat) return false;
	if (normPath.startsWith("..")) return false;

	// Convert glob pattern into regex:
	// /**/ matches "/" or "/any/nested/"
	const DOUBLE_STAR_SLASH = "\x00DOUBLE_STAR_SLASH\x00";
	const DOUBLE_STAR = "\x00DOUBLE_STAR\x00";
	const SINGLE_STAR = "\x00SINGLE_STAR\x00";
	const QUESTION = "\x00QUESTION\x00";

	const regexBody = normPat
		.replace(/\/\*\*\//g, DOUBLE_STAR_SLASH)
		.replace(/\*\*/g, DOUBLE_STAR)
		.replace(/\*/g, SINGLE_STAR)
		.replace(/\?/g, QUESTION)
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replaceAll(DOUBLE_STAR_SLASH, "(?:/|/.+/)")
		.replaceAll(DOUBLE_STAR, ".*")
		.replaceAll(SINGLE_STAR, "[^/]*")
		.replaceAll(QUESTION, "[^/]");

	const re = new RegExp(`(?:^|/)${regexBody}(?:/.*|$)`, "i");
	return re.test(normPath);
}

function isArtifactProducerScript(scriptArg, effectiveCwd, checkResult, dirPatterns) {
	if (!Array.isArray(dirPatterns) || dirPatterns.length === 0) return false;
	const candidates = [];
	if (checkResult && checkResult.relPosix) {
		candidates.push(checkResult.relPosix);
	}
	if (checkResult && checkResult.absScript && effectiveCwd) {
		const relToCwd = path.relative(effectiveCwd, checkResult.absScript).replace(/\\/g, "/");
		if (relToCwd && !relToCwd.startsWith("..") && !path.isAbsolute(relToCwd)) {
			candidates.push(relToCwd);
		}
	}
	if (scriptArg && typeof scriptArg === "string") {
		const normArg = scriptArg.replace(/\\/g, "/").replace(/^\.\//, "");
		if (normArg && !normArg.startsWith("/") && !normArg.startsWith("..")) {
			candidates.push(normArg);
		}
	}
	for (const candidate of candidates) {
		for (const pattern of dirPatterns) {
			if (matchesArtifactScriptPattern(candidate, pattern)) {
				return true;
			}
		}
	}
	return false;
}

function splitShellSegments(command) {
	const segments = [];
	let current = "";
	let quote = null;
	const pendingHeredocs = [];
	const parenStack = [];
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			current += ch;
			if (ch === "\\" && (quote === '"' || quote === "$'") && i + 1 < command.length) {
				current += command[++i];
			} else if ((quote === "$'" && ch === "'") || ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === "\\" && (command[i + 1] === "\n" || (command[i + 1] === "\r" && command[i + 2] === "\n"))) {
			i += command[i + 1] === "\r" ? 2 : 1;
			continue;
		}
		if (ch === "#" && (i === 0 || /[\s;&|()\n\r]/.test(command[i - 1]))) {
			const nl = command.indexOf("\n", i);
			i = (nl < 0 ? command.length : nl) - 1;
			continue;
		}
		if (ch === "$" && command[i + 1] === "'") {
			quote = "$'";
			current += "$'";
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		if (ch === "$" && command[i + 1] === "(" && command[i + 2] === "(") {
			parenStack.push("arith");
			current += "$((";
			i += 2;
			continue;
		}
		if (ch === "(" && command[i + 1] === "(") {
			parenStack.push("arith");
			current += "((";
			i += 1;
			continue;
		}
		if (ch === "(" && parenStack.length > 0) {
			parenStack.push("paren");
			current += ch;
			continue;
		}
		if (ch === ")" && parenStack.length > 0) {
			const top = parenStack.pop();
			if (top === "arith" && command[i + 1] === ")") {
				current += "))";
				i += 1;
				continue;
			}
			current += ch;
			continue;
		}
		if (!parenStack.includes("arith") && ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<" && command[i - 1] !== "<") {
			const hd = core.parseShellHeredocStart(command, i);
			if (hd) {
				pendingHeredocs.push({ ...hd, segIdx: segments.length });
				current += command.slice(i, hd.end);
				i = hd.end - 1;
				continue;
			}
		}
		if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
			segments.push({ text: current, sep: ch + ch, heredocs: [] });
			current = "";
			i++;
			continue;
		}
		if (ch === "\n") {
			segments.push({ text: current, sep: ch, heredocs: [] });
			current = "";
			if (pendingHeredocs.length > 0) {
				let cursor = i + 1;
				while (pendingHeredocs.length > 0 && cursor < command.length) {
					const hd = pendingHeredocs.shift();
					const bodyLines = [];
					while (cursor < command.length) {
						const nl = command.indexOf("\n", cursor);
						const lineEnd = nl < 0 ? command.length : nl;
						let line = command.slice(cursor, lineEnd);
						if (line.endsWith("\r")) line = line.slice(0, -1);
						cursor = nl < 0 ? command.length : nl + 1;
						const normalized = hd.stripTabs ? line.replace(/^\t+/, "") : line;
						if (normalized === hd.delim) break;
						bodyLines.push(normalized);
					}
					const body = bodyLines.join("\n");
					if (body && segments[hd.segIdx]) {
						segments[hd.segIdx].heredocs.push(body);
					}
				}
				i = cursor - 1;
			}
			continue;
		}
		if (ch === ";" || ch === "|") {
			segments.push({ text: current, sep: ch, heredocs: [] });
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim().length > 0) segments.push({ text: current, sep: "", heredocs: [] });
	return segments;
}

const RAW_REDIR_PREFIX = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)/;

function tokenizeSegment(segmentText) {
	const tokens = [];
	const quoted = [];
	const redirOpQuoted = [];
	let cur = "";
	let hasToken = false;
	let tokQuoted = false;
	let tokRedirOpQuoted = false;
	let quote = null;
	for (let i = 0; i < segmentText.length; i++) {
		const ch = segmentText[i];
		if (quote === "$'") {
			hasToken = true;
			if (ch === "\\") {
				const decoded = core.decodeAnsiCEscape(segmentText, i);
				cur += decoded.char;
				i += decoded.advance - 1;
			} else if (ch === "'") {
				quote = null;
			} else {
				cur += ch;
			}
			continue;
		}
		if (quote) {
			hasToken = true;
			if (ch === "\\" && quote === '"' && (segmentText[i + 1] === "\n" || (segmentText[i + 1] === "\r" && segmentText[i + 2] === "\n"))) {
				i += segmentText[i + 1] === "\r" ? 2 : 1;
			} else if (ch === "\\" && quote === '"' && i + 1 < segmentText.length) {
				const next = segmentText[i + 1];
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					cur += next;
					i++;
				} else {
					cur += ch;
				}
			} else if (ch === quote) {
				quote = null;
			} else {
				cur += ch;
			}
			continue;
		}
		if (ch === "\\" && (segmentText[i + 1] === "\n" || (segmentText[i + 1] === "\r" && segmentText[i + 2] === "\n"))) {
			i += segmentText[i + 1] === "\r" ? 2 : 1;
			continue;
		}
		if (ch === "#" && !hasToken) {
			const nl = segmentText.indexOf("\n", i);
			i = (nl < 0 ? segmentText.length : nl) - 1;
			continue;
		}
		if (ch === "$" && segmentText[i + 1] === "'") {
			if (!RAW_REDIR_PREFIX.test(cur)) tokRedirOpQuoted = true;
			quote = "$'";
			hasToken = true;
			tokQuoted = true;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			if (!RAW_REDIR_PREFIX.test(cur)) tokRedirOpQuoted = true;
			quote = ch;
			hasToken = true;
			tokQuoted = true;
			continue;
		}
		if (ch === "\\" && i + 1 < segmentText.length) {
			if (!RAW_REDIR_PREFIX.test(cur)) tokRedirOpQuoted = true;
			cur += segmentText[++i];
			hasToken = true;
			tokQuoted = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (cur.length > 0 || hasToken) {
				tokens.push(cur);
				quoted.push(tokQuoted);
				redirOpQuoted.push(tokRedirOpQuoted);
				cur = "";
			}
			hasToken = false;
			tokQuoted = false;
			tokRedirOpQuoted = false;
			continue;
		}
		cur += ch;
		hasToken = true;
	}
	if (cur.length > 0 || hasToken) {
		tokens.push(cur);
		quoted.push(tokQuoted);
		redirOpQuoted.push(tokRedirOpQuoted);
	}
	Object.defineProperty(tokens, "quoted", { value: quoted, enumerable: false, writable: true, configurable: true });
	Object.defineProperty(tokens, "redirOpQuoted", { value: redirOpQuoted, enumerable: false, writable: true, configurable: true });
	return tokens;
}

function unwrapGroupingTokens(rawTokens) {
	const tokens = [...rawTokens];
	const quoted = Array.isArray(rawTokens.quoted) ? [...rawTokens.quoted] : tokens.map(() => false);
	const redirOpQuoted = Array.isArray(rawTokens.redirOpQuoted) ? [...rawTokens.redirOpQuoted] : [...quoted];
	let openParens = 0;
	let closeParens = 0;

	const shiftTok = () => { tokens.shift(); quoted.shift(); redirOpQuoted.shift(); };
	const popTok = () => { tokens.pop(); quoted.pop(); redirOpQuoted.pop(); };

	while (tokens.length > 0) {
		if (quoted[0]) break;
		const first = tokens[0];
		if (first === "(" || first === "{") {
			if (first === "(") openParens++;
			shiftTok();
			continue;
		}
		if (first === ")" || first === "}" || first === ";") {
			if (first === ")") closeParens++;
			shiftTok();
			continue;
		}
		if (first.startsWith("(")) {
			const m = first.match(/^\(+/);
			if (m) openParens += m[0].length;
			tokens[0] = first.replace(/^\(+/, "");
			if (!tokens[0]) shiftTok();
			continue;
		}
		if (first.startsWith("{") && first !== "{}" && !first.startsWith("${")) {
			tokens[0] = first.replace(/^\{+/, "");
			if (!tokens[0]) shiftTok();
			continue;
		}
		break;
	}

	while (tokens.length > 0) {
		if (quoted[tokens.length - 1]) break;
		const last = tokens[tokens.length - 1];
		if (last === ")" || last === "}" || last === ";") {
			if (last === ")") closeParens++;
			popTok();
			continue;
		}
		if (
			/[;)\}]+$/.test(last) &&
			last !== "{}" &&
			!last.endsWith("{}") &&
			!/\$\{[^}]*\}$/.test(last) &&
			!/\(\d+\)$/.test(last)
		) {
			const parenMatches = last.match(/\)+$/);
			if (parenMatches) closeParens += parenMatches[0].length;
			tokens[tokens.length - 1] = last.replace(/[;)\}]+$/, "");
			if (!tokens[tokens.length - 1]) popTok();
			continue;
		}
		break;
	}

	Object.defineProperty(tokens, "quoted", { value: quoted, enumerable: false, writable: true, configurable: true });
	Object.defineProperty(tokens, "redirOpQuoted", { value: redirOpQuoted, enumerable: false, writable: true, configurable: true });
	return { tokens, openParens, closeParens };
}

function expandShellVars(token, varMap) {
	if (!token || typeof token !== "string" || !token.includes("$") || !varMap || varMap.size === 0) {
		return token;
	}
	return token.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, g1, g2) => {
		const key = g1 || g2;
		return varMap.has(key) ? varMap.get(key) : m;
	});
}

function expandHomePath(p) {
	const home = process.env.HOME || process.env.USERPROFILE || "";
	if (!home) return p;
	if (p === "~") return home;
	if (p.startsWith("~/")) return path.join(home, p.slice(2));
	if (p.startsWith("$HOME/")) return path.join(home, p.slice(6));
	if (p.startsWith("${HOME}/")) return path.join(home, p.slice(8));
	return p;
}

function matchArtifactToken(token, artifactExts) {
	if (!token || typeof token !== "string") return null;
	const candidates = [token];
	const eqIdx = token.indexOf("=");
	if (eqIdx >= 0) candidates.push(token.slice(eqIdx + 1));
	const redirMatch = token.match(/^(?:\d*>>?|\&>>?)(.+)$/);
	if (redirMatch) candidates.push(redirMatch[1]);
	// Fold adjacent quoted string concatenations like `'out' + '.nva'` or `'o'+'ut'+'.nva'`
	// so inline scripts cannot split an artifact extension across string literals.
	let folded = token;
	for (let pass = 0; pass < 4; pass++) {
		const next = folded.replace(/(['"`])([^'"`]*?)\1\s*[+.]\s*(['"`])([^'"`]*?)\3/g, "'$2$4'");
		if (next === folded) break;
		folded = next;
	}
	const sources = folded !== token ? [token, folded] : [token];
	for (const src of sources) {
		for (const part of src.split(/[\s'"()`,;:=<>[\]{}|&]+/)) {
			if (part) candidates.push(part);
		}
	}

	for (const raw of candidates) {
		const cleaned = raw.replace(/^['"]+|['",;)]+$/g, "").trim();
		if (!cleaned) continue;
		const lower = cleaned.toLowerCase();
		for (const ext of artifactExts) {
			if (lower.length >= ext.length && lower.endsWith(ext)) {
				return cleaned;
			}
		}
	}
	// Also detect variable + bare extension concatenation (e.g. `name + '.nva'`, `$name . '.nva'`, or `` `${name}.nva` ``).
	const concatExtRe = /(?:\+\s*['"`]|\.\s*['"`]|`[^`]*\$\{[^}]+\})(\.[a-z0-9]+)/gi;
	let cm;
	while ((cm = concatExtRe.exec(token)) !== null) {
		const extLower = cm[1].toLowerCase();
		for (const ext of artifactExts) {
			if (extLower === ext) return `<concat>${ext}`;
		}
	}
	return null;
}


module.exports={DEFAULT_ARTIFACT_EXTENSIONS,DEFAULT_ARTIFACT_SCRIPT_DIRS,ARTIFACT_DRIFT_MESSAGE,loadArtifactExtensions,loadArtifactScriptDirs,isArtifactProducerScript,splitShellSegments,tokenizeSegment,unwrapGroupingTokens,expandShellVars,expandHomePath,matchArtifactToken};
