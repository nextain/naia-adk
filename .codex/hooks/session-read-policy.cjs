const fs = require("node:fs");
const path = require("node:path");
const sessionContract = require("../../.agents/hooks/core/session-contract.js");

const SAFE_READ_COMMANDS = [
	/^(?:get-content|gc|get-childitem|gci|dir|ls|get-item|gi|get-filehash|test-path|resolve-path)\b/i,
	/^(?:select-string|select-object|sort-object|where-object|measure-object)\b/i,
	/^(?:rg|grep|cat|head|tail|wc|pwd|stat|readlink|env)\b/i,
	/^git\s+(?:status|diff|log|show|ls-files|check-ignore|rev-parse)\b/i,
	/^git\s+remote(?:\s+(?:-v|--verbose))*\s*$|^git\s+remote\s+(?:show|get-url)\b/i,
	/^git\s+branch(?:\s+(?:--show-current|--list|-l|--all|-a|--remotes|-r|-v|-vv))*\s*$/i,
	/^git\s+submodule\s+status\b/i,
];

// These forms must never be rescued by an exact allowed_shell_commands match.
const NESTED_RUNTIME = /(?:^|[\s;&|()])(?:claude(?:-code)?|codex(?:-cli)?|gemini(?:-cli)?|opencode(?:-ai)?|open-code)(?=\s|$|["'])|@(?:anthropic-ai\/claude-code|google\/gemini-cli|openai\/codex(?:-cli)?|opencode-ai)(?=\s|$|["'])/i;
const DYNAMIC_SHELL = [
	/\$\(|`/,
	/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/,
	/(?:^|[;&|]\s*)[A-Za-z_][A-Za-z0-9_]*\s*=/,
	/\b(?:eval|xargs)\b/i,
	/\b(?:sh|bash|rbash|zsh|dash|ksh|fish|ash)\s+(?:(?:-[A-Za-z0-9]+|--[A-Za-z0-9_-]+(?:=\S+)?)\s+)*(?:-[A-Za-z]*c|--command|--execute)\b/i,
	/\b(?:node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?|perl(?:\d+(?:\.\d+)*)?|ruby(?:\d+(?:\.\d+)*)?|pwsh|powershell)(?:\.exe)?\s+(?:(?:-[rCIMmFK]\s*(?:\\.|[^\s"'\\]|"[^"]*"|'[^']*')+|--(?:require|import|loader|experimental-loader|conditions|env-file|env-file-if-exists|redirect-warnings|diagnostic-dir|title|max-old-space-size|input-type)(?:\s+|=)(?:\\.|[^\s"'\\]|"[^"]*"|'[^']*')+|-[A-Za-z]+|--[A-Za-z0-9_-]+(?:=(?:\\.|[^\s"'\\]|"[^"]*"|'[^']*')+)?)\s+)*(?:(?:-[A-Za-z]*e|-p|--eval|--print|--execute|--command|-[A-Za-z]*Command)\b|-[A-Za-z]*c\S*)/i,
	/\b[pP][hH][pP](?:\d+(?:\.\d+)*)?(?:\.[eE][xX][eE])?\s+(?:(?:-[A-CDG-QT-Zabeg-qsu-y]*[cdzSt]\s*(?:\\.|[^\s"'\\]|"[^"]*"|'[^']*')+|--(?:php-ini|define|zend-extension|server|docroot)(?:\s+|=)(?:\\.|[^\s"'\\]|"[^"]*"|'[^']*')+|-[A-CDG-QT-Zabeg-qsu-y]+|--(?!(?:run|file|process-begin|process-code|process-file|process-end)\b)[A-Za-z0-9_-]+(?:=(?:\\.|[^\s"'\\]|"[^"]*"|'[^']*')+)?)\s+)*(?:-[A-CDG-QT-Zabeg-qsu-y]*[rBREfF]\S*|--(?:run|file|process-begin|process-code|process-file|process-end)(?:\b|=))/,
	/\\(?:[0-7]{1,3}|x[0-9a-f]{2})/i,
];
const SHELL_INTERPRETERS = new Set(["sh", "bash", "rbash", "zsh", "dash", "ksh", "fish", "ash"]);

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

function isShellCommentStart(text, index) {
	if (text[index] !== "#") return false;
	if (index === 0) return true;
	return /[\s;&|()\n\r]/.test(text[index - 1]);
}

function shellTokens(source) {
	const text = String(source || "");
	const tokens = [];
	let current = "";
	let hasToken = false;
	for (let i = 0; i < text.length; ) {
		const ch = text[i];
		if (isShellCommentStart(text, i)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			const nl = text.indexOf("\n", i);
			i = nl < 0 ? text.length : nl;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			i += 1;
			continue;
		}
		if (ch === "$" && text[i + 1] === "'") {
			hasToken = true;
			i += 2;
			while (i < text.length && text[i] !== "'") {
				if (text[i] === "\\") {
					const decoded = decodeAnsiCEscape(text, i);
					current += decoded.char;
					i += decoded.advance;
					continue;
				}
				current += text[i];
				i += 1;
			}
			if (text[i] === "'") i += 1;
			continue;
		}
		if (ch === "'") {
			hasToken = true;
			i += 1;
			while (i < text.length && text[i] !== "'") {
				current += text[i];
				i += 1;
			}
			if (text[i] === "'") i += 1;
			continue;
		}
		if (ch === '"') {
			hasToken = true;
			i += 1;
			while (i < text.length && text[i] !== '"') {
				if (text[i] === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
					i += text[i + 1] === "\r" ? 3 : 2;
					continue;
				}
				if (text[i] === "\\" && i + 1 < text.length && /["\\$`]/.test(text[i + 1])) {
					current += text[i + 1];
					i += 2;
					continue;
				}
				current += text[i];
				i += 1;
			}
			if (text[i] === '"') i += 1;
			continue;
		}
		if (ch === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
			i += text[i + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			hasToken = true;
			current += text[i + 1];
			i += 2;
			continue;
		}
		hasToken = true;
		current += ch;
		i += 1;
	}
	if (hasToken) tokens.push(current);
	return tokens;
}

/**
 * Identify an interpreter's inline program option without trying to parse the
 * inline shell language. Long options and quoted executable paths must not
 * turn a destructive shell program into an ordinary routine command.
 */
function inlineShellExecutionSingle(statement) {
	const tokens = shellTokens(statement);
	if (tokens.length === 0) return false;
	let index = 0;
	let guard = 0;
	while (index < tokens.length && guard++ < 16) {
		const cur = String(tokens[index] || "").replace(/^['"]|['"]$/g, "");
		if (cur === "(" || cur === "{" || cur === "!" || cur === "then" || cur === "do" || cur === "else" || cur === "elif") {
			index += 1;
			continue;
		}
		if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(cur)) {
			index += 2;
			continue;
		}
		if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)[^\s;|&]+$/.test(cur)) {
			index += 1;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cur)) {
			index += 1;
			continue;
		}
		const base = path.basename(cur).replace(/\.(exe|cmd)$/i, "").toLowerCase();
		if (base === "command" || base === "builtin" || base === "nohup" || base === "setsid") {
			index += 1;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
			}
			continue;
		}
		if (base === "exec") {
			index += 1;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
				if (/^-[cl]*a$/.test(fl) && index < tokens.length) index += 1;
			}
			continue;
		}
		if (base === "chrt") {
			index += 1;
			let chrtPid = false;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
				if (fl === "-p" || fl === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(fl)) chrtPid = true;
				if (/^(?:-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(fl) && index < tokens.length) index += 1;
			}
			if (!chrtPid && index < tokens.length && /^-?\d+$/.test(String(tokens[index] || ""))) index += 1;
			continue;
		}
		if (base === "taskset") {
			index += 1;
			let hasCpuList = false;
			let pidMode = false;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
				if (fl === "-p" || fl === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(fl)) pidMode = true;
				if ((fl === "-c" || fl === "--cpu-list") && index < tokens.length) { hasCpuList = true; index += 1; continue; }
				if (fl.startsWith("--cpu-list=")) { hasCpuList = true; continue; }
				const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (shortC) {
					hasCpuList = true;
					if (!shortC[1] && index < tokens.length) index += 1;
					continue;
				}
			}
			if (!pidMode && !hasCpuList && index < tokens.length) index += 1;
			continue;
		}
		if (base === "ionice") {
			index += 1;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
				if (/^(?:-c|-n|-p|-P|-u|--class|--classdata|--pid|--pgid|--uid)$/.test(fl) && index < tokens.length) index += 1;
			}
			continue;
		}
		if (base === "nice" || base === "stdbuf" || base === "timeout" || base === "time") {
			index += 1;
			const valRe = base === "nice"
				? /^(?:-n|--adjustment)$/
				: base === "stdbuf"
					? /^(?:-i|-o|-e|--input|--output|--error)$/
					: base === "timeout"
						? /^(?:-k|-s|--kill-after|--signal)$/
						: /^(?:-f|-o|--format|--output)$/;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
				if (valRe.test(fl) && index < tokens.length) index += 1;
			}
			if (base === "timeout" && index < tokens.length && /^\d/.test(String(tokens[index] || ""))) index += 1;
			continue;
		}
		if (base === "uvx") {
			index += 1;
			while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
				const fl = String(tokens[index] || "");
				index += 1;
				if (fl === "--") break;
				if (/^(?:--from|--with|--with-editable|--with-requirements|--constraints|-c|--overrides|--build-constraints|-b|--python|-p|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--index-strategy|--keyring-provider|--link-mode|--directory|--project|--package|-P|--refresh-package|--reinstall-package|--upgrade-package|--no-build-package|--no-binary-package|--cache-dir|--config-file|--env-file|--index-url|-i|--default-index|--index|--extra-index-url|--find-links|-f|--extra|--group|--only-group|--no-group|--config-setting|--config-settings-package|--python-preference|--python-fetch|--color|--allow-insecure-host|-C)$/.test(fl) && index < tokens.length) index += 1;
			}
			continue;
		}
		if (base === "uv" || base === "poetry" || base === "pdm" || base === "hatch" || base === "rye" || base === "pipenv") {
			let k = index + 1;
			while (k < tokens.length && String(tokens[k] || "").startsWith("-")) {
				const fl = String(tokens[k] || "");
				if (fl === "--") { k = tokens.length; break; }
				if ((/^(?:--directory|--project|--cache-dir|--config-file|--python|-p|--resolution|--link-mode|--python-preference|--python-fetch|--color|--allow-insecure-host|--refresh-package|--reinstall-package|--upgrade-package|-P|--package|-c|--config|--venv|-e|--env|--data-dir|--pyproject|--env-file|--pypi-mirror)$/.test(fl) || (base === "poetry" && fl === "-C")) && k + 1 < tokens.length) { k += 2; continue; }
				k += 1;
			}
			if (k < tokens.length && String(tokens[k] || "").replace(/^['"]|['"]$/g, "") === "run") {
				index = k + 1;
				while (index < tokens.length && String(tokens[index] || "").startsWith("-")) {
					const fl = String(tokens[index] || "");
					if (fl === "--") { index += 1; break; }
					if (/^(?:--from|--with|--with-editable|--with-requirements|--constraints|-c|--overrides|--build-constraints|-b|--python|-p|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--index-strategy|--keyring-provider|--link-mode|--directory|--project|--package|-P|--refresh-package|--reinstall-package|--upgrade-package|--no-build-package|--no-binary-package|--cache-dir|--config-file|--env-file|--index-url|-i|--default-index|--index|--extra-index-url|--find-links|-f|--extra|--group|--only-group|--no-group|--config-setting|--config-settings-package|--python-preference|--python-fetch|--color|--allow-insecure-host|-C|--config|--venv|-e|--env|--data-dir|--pyproject|--pypi-mirror)$/.test(fl) && index + 1 < tokens.length) { index += 2; continue; }
					index += 1;
				}
				if (base === "hatch" && index < tokens.length) {
					const cleaned = String(tokens[index] || "").replace(/^['"]|['"]$/g, "");
					const hm = !/^[A-Za-z]:[\\/]/.test(cleaned) ? cleaned.match(/^[A-Za-z0-9._+-]+:(.+)$/) : null;
					if (hm && hm[1]) tokens[index] = hm[1];
				}
				continue;
			}
		}
		if (base === "env") {
			index += 1;
			while (index < tokens.length) {
				const fl = String(tokens[index] || "");
				if (fl === "--") { index += 1; break; }
				const splitM = fl.match(/^(?:-(?!-)[A-Za-z0]*?S([\s\S]*)|--split-string(?:=([\s\S]*))?)$/);
				if (splitM) {
					const inline = splitM[1] || splitM[2] || "";
					const splitStr = inline || (index + 1 < tokens.length ? String(tokens[index + 1] || "") : "");
					const consumed = inline ? 1 : (index + 1 < tokens.length ? 2 : 1);
					const expanded = splitStr ? shellTokens(splitStr) : [];
					tokens.splice(index, consumed, ...expanded);
					continue;
				}
				if ((fl === "-u" || fl === "--unset" || fl === "-C" || fl === "--chdir" || fl === "-a" || fl === "--argv0") && index + 1 < tokens.length) {
					index += 2;
					continue;
				}
				if (fl.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) {
					index += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (base === "sudo") {
			index += 1;
			while (index < tokens.length) {
				const fl = String(tokens[index] || "");
				if (fl === "--") { index += 1; break; }
				if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) { index += 1; continue; }
				if (!fl.startsWith("-")) break;
				if (/^--(?:user|group|close-from|chdir|host|prompt|role|type|other-user|command-timeout|chroot)$/.test(fl)) {
					index += index + 1 < tokens.length ? 2 : 1;
					continue;
				}
				if (fl.startsWith("--")) { index += 1; continue; }
				let takesNext = false;
				for (let pos = 1; pos < fl.length; pos += 1) {
					if (/[ugCDhprtTUR]/.test(fl[pos])) {
						if (pos + 1 >= fl.length && index + 1 < tokens.length) takesNext = true;
						break;
					}
				}
				index += takesNext ? 2 : 1;
			}
			continue;
		}
		break;
	}
	if (index >= tokens.length) return false;
	const head = path.basename(String(tokens[index] || "").replace(/^['"]|['"]$/g, "")).replace(/\.(exe|cmd)$/i, "").toLowerCase();
	if (!SHELL_INTERPRETERS.has(head)) return false;
	for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
		const rawOpt = String(tokens[cursor] || "");
		if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(rawOpt)) { cursor += 1; continue; }
		if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)[^\s;|&]+$/.test(rawOpt)) continue;
		const option = rawOpt.toLowerCase();
		if (option === "--") break;
		if (option === "-o" || option === "+o" || option === "--rcfile" || option === "--init-file") { cursor += 1; continue; }
		if (option.startsWith("--rcfile=") || option.startsWith("--init-file=")) continue;
		if (option === "--command" || option === "--execute" || option.startsWith("--command=") || option.startsWith("--execute=")) return true;
		if (/^-[^-]*c(?:$|=)/.test(option)) return true;
		if (!option.startsWith("-") && !option.startsWith("+")) break;
	}
	return false;
}

function inlineShellExecution(command) {
	const stmts = splitStatements(command);
	if (stmts.length <= 1) return inlineShellExecutionSingle(command);
	return stmts.some((stmt) => inlineShellExecutionSingle(stmt));
}

function normalizedGitReadStatement(statement) {
	const scoped = String(statement || "").match(/^[gG][iI][tT]\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)+([\s\S]+)$/);
	return scoped ? `git ${scoped[1]}` : statement;
}

function trustedSessionParserCommand(command, cwd) {
	const tokens = shellTokens(command);
	if (tokens.length < 2 || !/^node(?:\.exe)?$/i.test(tokens[0])) return false;
	const projectRoot = sessionContract.findProjectRoot(cwd);
	if (!projectRoot) return false;
	const expected = path.join(projectRoot, ".agents", "skills", "session-resume", "parse-session.js");
	let script = path.resolve(cwd, tokens[1]);
	try { script = fs.realpathSync(script); } catch { return false; }
	let canonicalExpected = expected;
	try { canonicalExpected = fs.realpathSync(expected); } catch { return false; }
	if (script !== canonicalExpected) return false;

	let targetCount = 0;
	for (let index = 2; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === "--list") continue;
		if (token === "--out") return false;
		if (["--tool", "--cwd", "--last"].includes(token)) {
			const value = tokens[++index];
			if (!value || value.startsWith("--")) return false;
			if (token === "--tool" && !["auto", "claude", "codex", "opencode"].includes(value)) return false;
			if (token === "--last" && !/^[1-9][0-9]*$/.test(value)) return false;
			continue;
		}
		if (token.startsWith("--") || ++targetCount > 1) return false;
	}
	return targetCount === 1 || tokens.includes("--list");
}

function trustedPowerShellReadBatch(command) {
	const source = String(command || "").trim();
	if (!source || /[><`|&]|\$\(|\b(?:set-content|add-content|out-file|tee|new-item|remove-item|move-item|copy-item|rename-item|invoke-expression|invoke-command|start-process|invoke-restmethod|invoke-webrequest|iex|icm|saps|start|irm|iwr|sal|sp|sc|ac|ni|ri|mi|cpi|rni)\b/i.test(source)) return false;
	const match = source.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*@\(([^)]*)\)\s*;\s*foreach\s*\(\s*\$([A-Za-z_][A-Za-z0-9_]*)\s+in\s+\$\1\s*\)\s*\{([\s\S]*)\}\s*$/i);
	if (!match) return false;
	const entries = match[2].split(",").map((value) => value.trim()).filter(Boolean);
	if (entries.length === 0 || entries.some((value) => !/^(?:'[^']+'|"[^"]+")$/.test(value))) return false;
	const iterator = match[3].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const body = match[4].trim();
	if (/[\r\n]/.test(body)) return false;
	const read = new RegExp(`^(?:Write-Output\\s+(?:'[^'\\r\\n]*'|"[^"\\r\\n]*")\\s*;\\s*)?(?:Get-Content|Test-Path|Get-Item|Get-ChildItem|Select-String)\\s+(?=[^;{}|&\\r\\n]*-(?:LiteralPath|Path)\\s+\\$${iterator}(?:\\s|$))[^;{}|&\\r\\n]+(?:\\s*;)?$`, "i");
	return read.test(body);
}

function splitStatements(source) {
	const statements = [];
	let current = "";
	let quote = null;
	const text = String(source || "");
	for (let i = 0; i < text.length; i += 1) {
		const character = text[i];
		if (quote) {
			current += character;
			if ((quote === '"' || quote === "$'") && character === "\\" && i + 1 < text.length) {
				current += text[++i];
				continue;
			}
			if ((quote === "$'" && character === "'") || character === quote) quote = null;
			continue;
		}
		if (isShellCommentStart(text, i)) {
			const nl = text.indexOf("\n", i);
			i = (nl < 0 ? text.length : nl) - 1;
			continue;
		}
		if (character === "\\" && i + 1 < text.length) {
			current += character + text[++i];
			continue;
		}
		if (character === "$" && text[i + 1] === "'") {
			quote = "$'";
			current += "$'";
			i += 1;
			continue;
		}
		if (character === '"' || character === "'") { quote = character; current += character; continue; }
		// &&, ||, and newlines join statements; a chain of reads is still a read.
		if (character === ";" || character === "|" || character === "&" || character === "\n" || character === "\r") { statements.push(current); current = ""; continue; }
		current += character;
	}
	statements.push(current);
	return statements.map((statement) => statement.trim()).filter(Boolean);
}

function statementHasRgPre(statement) {
	const tokens = shellTokens(statement);
	if (tokens.length === 0) return false;
	let index = 0;
	while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
	const head = path.basename(String(tokens[index] || "").replace(/^['"]|['"]$/g, "")).replace(/\.(exe|cmd)$/i, "").toLowerCase();
	if (head !== "rg") return false;
	for (let i = index + 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "").toLowerCase();
		if (tok === "--") break;
		if (tok === "--pre" || tok.startsWith("--pre=")) return true;
	}
	return false;
}

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
	"-C",
	"--namespace",
	"--super-prefix",
]);

function unsafeGitConfigFlag(statement) {
	const tokens = shellTokens(statement);
	if (tokens.length === 0) return false;
	let index = 0;
	while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1;
	const head = path.basename(String(tokens[index] || "").replace(/^['"]|['"]$/g, "")).replace(/\.(exe|cmd)$/i, "").toLowerCase();
	if (head !== "git") return false;
	for (let i = index + 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "");
		if (tok === "--") break;
		if (
			tok === "-c" ||
			/^-c.+/.test(tok) ||
			tok === "--config-env" ||
			tok.startsWith("--config-env=") ||
			tok === "--exec-path" ||
			tok.startsWith("--exec-path=") ||
			tok === "--git-dir" ||
			tok.startsWith("--git-dir=")
		) {
			return true;
		}
		if (tok === "--work-tree") {
			const wt = String(tokens[i + 1] || "");
			if (!wt || path.isAbsolute(wt) || wt.includes("..")) return true;
			i += 1;
			continue;
		}
		if (tok.startsWith("--work-tree=")) {
			const wt = tok.slice("--work-tree=".length);
			if (!wt || path.isAbsolute(wt) || wt.includes("..")) return true;
			continue;
		}
		if (GIT_GLOBAL_VALUE_OPTIONS.has(tok)) {
			i += 1;
			continue;
		}
		if (tok.startsWith("-")) continue;
		break;
	}
	return false;
}

function wrappedEnvironmentCommand(statement) {
	const tokens = shellTokens(statement);
	const head = path.basename(String(tokens[0] || ""));
	if (!/^env(?:\.exe|\.cmd)?$/i.test(head)) return false;
	return tokens.slice(1).some((token) =>
		/^-S|^--split-string(?:=|$)/.test(token) ||
		(!token.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)),
	);
}

function hasUnquotedParen(source) {
	const text = String(source || "");
	let quote = null;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote) {
			if ((quote === '"' || quote === "$'") && ch === "\\" && i + 1 < text.length) { i += 1; continue; }
			if ((quote === "$'" && ch === "'") || ch === quote) quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) { i += 1; continue; }
		if (ch === "$" && text[i + 1] === "'") { quote = "$'"; i += 1; continue; }
		if (ch === "'" || ch === '"') { quote = ch; continue; }
		if (ch === "(" || ch === ")") return true;
	}
	return false;
}

function statementHasMutatingOutputOrGitFlag(statement) {
	const tokens = shellTokens(statement);
	if (tokens.length === 0) return false;
	let index = 0;
	while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
		if (/^GIT_EXTERNAL_DIFF=/i.test(tokens[index])) return true;
		index += 1;
	}
	const head = path.basename(String(tokens[index] || "").replace(/^['"]|['"]$/g, "")).replace(/\.(exe|cmd)$/i, "").toLowerCase();
	let gitSub = "";
	for (let i = index + 1; i < tokens.length; i += 1) {
		const tok = String(tokens[i] || "");
		if (tok === "--") break;
		const low = tok.toLowerCase();
		if (low === "--output" || low.startsWith("--output=") || low === "-o") return true;
		if (head === "git") {
			if (!gitSub && !tok.startsWith("-")) {
				gitSub = low;
				continue;
			}
			if (low === "--ext-diff" || low === "--textconv" || low === "--no-index") return true;
			if (low.startsWith("-o") && low.length > 2 && !low.startsWith("--")) return true;
			if (gitSub === "branch" && (/^-(?:d|D|m|M|c|C|f)$/.test(tok) || /^(?:--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream)(?:=|$)/.test(low))) {
				return true;
			}
			if (gitSub === "remote" && /^(?:add|remove|rm|rename|set-head|set-branches|set-url|prune|update)$/.test(low)) {
				return true;
			}
		}
	}
	return false;
}

function readOnlyShell(command, cwd = process.cwd()) {
	const source = String(command || "").trim();
	if (!source) return true;
	if (trustedPowerShellReadBatch(source)) return true;
	if (
		/[><`]/.test(source) ||
		/\$\(/.test(source) ||
		hasUnquotedParen(source) ||
		/&&|\|\|/.test(source) ||
		/\[[^\]\s]+\]::/.test(source) ||
		/(?:^|\s)(?:--output(?:=|\s)|-o(?:\s|$))/i.test(source) ||
		executableReadCommand(source) ||
		/\b(?:set-content|add-content|out-file|tee|new-item|remove-item|move-item|copy-item|rename-item|invoke-expression|invoke-command|start-process|invoke-restmethod|invoke-webrequest)\b/i.test(source) ||
		/(?:^|[\s;|&(])(?:iex|icm|saps|ri|ni|mi|cpi|rni|sc|ac|iwr|irm)(?=$|[\s;|&)])/i.test(source) ||
		/\bgit\s+branch\b[^;\n]*(?:\s-(?:d|D|m|M|c|C|f)\b|--delete\b|--move\b|--copy\b|--force\b|--set-upstream-to\b|--unset-upstream\b)/i.test(source) ||
		/\bgit\s+remote\s+(?:add|remove|rm|rename|set-head|set-branches|set-url|prune|update)\b/i.test(source) ||
		/\bgit\b[^;\n]*(?:^|\s)--ext-diff(?=$|\s)/i.test(source) ||
		/\bGIT_EXTERNAL_DIFF\s*=/.test(source)
	) return false;
	const statements = splitStatements(source);
	return statements.length > 0 && statements.every((statement) => {
		if (trustedSessionParserCommand(statement, cwd)) return true;
		if (wrappedEnvironmentCommand(statement)) return false;
		if (unsafeGitConfigFlag(statement)) return false;
		if (statementHasMutatingOutputOrGitFlag(statement)) return false;
		const normalized = normalizedGitReadStatement(statement);
		if (/\bgit\s+remote\s+(?:add|remove|rm|rename|set-head|set-branches|set-url|prune|update)\b/i.test(normalized)) return false;
		if (/^(?:select-object|sort-object|where-object|measure-object)\b/i.test(normalized) && /[{}]/.test(normalized)) return false;
		return SAFE_READ_COMMANDS.some((pattern) => pattern.test(normalized));
	});
}

function explicitlyScopedRead(command, cwd) {
	const source = String(command || "").trim();

	const flattenScoped = (value) => {
		const raw = String(value)
			.replace(/\\/g, "/")
			.replace(/^\/([a-zA-Z])\//, (match, drive) => `${drive.toLowerCase()}:/`)
			.replace(/^([a-zA-Z]):\//, (match, drive) => `${drive.toLowerCase()}:/`);
		const driveMatch = raw.match(/^([a-z]:)(\/.*)$/);
		const normalized = driveMatch
			? `${driveMatch[1]}${path.posix.normalize(driveMatch[2])}`
			: path.posix.normalize(raw);
		return normalized.replace(/\/+$/, "").toLowerCase();
	};
	const resolveRealIfExists = (dirPath) => {
		const raw = String(dirPath || "");
		if (!raw) return raw;
		try {
			if (fs.existsSync(raw)) return fs.realpathSync(raw);
		} catch { /* fall back to lexical normalization */ }
		return raw;
	};
	const isInsideGoverned = (dirPath, governed) => {
		const flat = flattenScoped(resolveRealIfExists(dirPath));
		return flat === governed || flat.startsWith(`${governed}/`);
	};
	const gitCDirsOf = (stmt) => {
		const toks = shellTokens(stmt);
		if (!toks.length || path.basename(toks[0]).replace(/\.(exe|cmd)$/i, "").toLowerCase() !== "git") return null;
		const dirs = [];
		const valOpts = new Set(["-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]);
		for (let i = 1; i < toks.length; i += 1) {
			const t = toks[i];
			if (t === "-C") {
				if (i + 1 >= toks.length) return { invalid: true, dirs };
				dirs.push(toks[++i]);
				continue;
			}
			if (/^-C.+$/.test(t)) {
				dirs.push(t.slice(2));
				continue;
			}
			if (valOpts.has(t)) { i += 1; continue; }
			if (t.startsWith("-")) continue;
			break;
		}
		return { invalid: false, dirs };
	};

	// 선행 cd 갈래는 readOnlyShell 관문보다 먼저 본다. `cd` 자체는 읽기 명령으로
	// 분류되지 않아서, 합쳐 놓은 문장 전체를 먼저 재면 이 형태가 늘 탈락한다.
	const statements = splitStatements(source).map((value) => value.trim()).filter(Boolean);
	if (statements.length > 1) {
		const [first, ...rest] = statements;
		const enter = first.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/i);
		const target = enter ? (enter[1] || enter[2] || enter[3]) : null;
		if (target && (path.posix.isAbsolute(target) || path.win32.isAbsolute(target))) {
			const governed = flattenScoped(resolveRealIfExists(cwd || "."));
			if (isInsideGoverned(target, governed) && rest.every((statement) => {
				if (/^cd(?:\s|$)/i.test(statement)) return false;
				if (!readOnlyShell(statement, cwd)) return false;
				const gitC = gitCDirsOf(statement);
				if (gitC) {
					if (gitC.invalid) return false;
					let curDir = target;
					for (const dir of gitC.dirs) {
						curDir = (path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir))
							? dir
							: path.posix.join(curDir.replace(/\\/g, "/"), dir.replace(/\\/g, "/"));
						if (!isInsideGoverned(curDir, governed)) return false;
					}
				}
				return true;
			})) return true;
		}
	}

	if (!readOnlyShell(source, cwd)) return false;
	if (statements.length > 0 && statements.every((stmt) => {
		const gitC = gitCDirsOf(stmt);
		if (!gitC || gitC.invalid || gitC.dirs.length === 0) return false;
		const firstDir = gitC.dirs[0];
		if (!path.posix.isAbsolute(firstDir) && !path.win32.isAbsolute(firstDir)) return false;
		if (!cwd) return true;
		const governed = flattenScoped(resolveRealIfExists(cwd));
		let curDir = firstDir;
		if (!isInsideGoverned(curDir, governed)) return false;
		for (let i = 1; i < gitC.dirs.length; i += 1) {
			const dir = gitC.dirs[i];
			curDir = (path.posix.isAbsolute(dir) || path.win32.isAbsolute(dir))
				? dir
				: path.posix.join(curDir.replace(/\\/g, "/"), dir.replace(/\\/g, "/"));
			if (!isInsideGoverned(curDir, governed)) return false;
		}
		return true;
	})) return true;

	// A host may ignore the requested tool workdir. Native PowerShell reads can
	// still be trusted when the command itself pins its source with an absolute
	// -Path/-LiteralPath value. Keep this deliberately narrower than
	// readOnlyShell: positional or relative paths must not rescue a mismatch.
	if (/[;&\r\n]/.test(source)) return false;
	const firstStatement = source.split("|", 1)[0].trim();
	const tokens = shellTokens(firstStatement);
	if (!/^(?:get-content|get-childitem|get-item|get-filehash|test-path|resolve-path)$/i.test(tokens[0] || "")) return false;
	const pathFlag = tokens.findIndex((token) => /^(?:-literalpath|-path)$/i.test(token));
	if (pathFlag < 0 || pathFlag + 1 >= tokens.length) return false;
	const target = tokens[pathFlag + 1];
	return path.posix.isAbsolute(target) || path.win32.isAbsolute(target);
}

function requestedWorkdirIssue(toolInput, cwd) {
	if (!Object.hasOwn(toolInput || {}, "workdir")) return null;
	if (typeof toolInput.workdir !== "string" || !toolInput.workdir.trim()) return "invalid";
	let requested;
	let actual = path.resolve(cwd);
	try {
		requested = fs.realpathSync(path.resolve(cwd, toolInput.workdir));
		actual = fs.realpathSync(actual);
		if (!fs.statSync(requested).isDirectory()) return "invalid";
	} catch {
		return "invalid";
	}
	return requested === actual ? null : "mismatch";
}

function pythonInlineCodeCommand(source) {
	const transparentWrappers = new Set(["env", "command", "exec", "builtin", "nohup", "nice", "time", "timeout", "sudo", "doas", "stdbuf", "ionice", "setsid"]);
	const wrapperValOpts = {
		env: new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]),
		nice: new Set(["-n", "--adjustment"]),
		timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
		sudo: new Set(["-u", "--user", "-U", "--other-user", "-g", "--group", "-C", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-R", "--chroot"]),
		doas: new Set(["-u", "-C"]),
		stdbuf: new Set(["-i", "-o", "-e"]),
		ionice: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]),
	};
	for (const statement of splitStatements(source)) {
		const tokens = shellTokens(statement);
		let i = 0;
		while (i < tokens.length) {
			const rawTok = String(tokens[i] || "").replace(/^['"]|['"]$/g, "");
			if (!rawTok || rawTok === "(" || rawTok === "{" || rawTok === "!" || rawTok === "then" || rawTok === "do" || rawTok === "else" || rawTok === "elif") {
				i += 1;
				continue;
			}
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTok)) {
				i += 1;
				continue;
			}
			if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(rawTok)) {
				i += 2;
				continue;
			}
			if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<).+$/.test(rawTok)) {
				i += 1;
				continue;
			}
			const base = path.basename(rawTok).toLowerCase();
			if (transparentWrappers.has(base)) {
				const valOpts = wrapperValOpts[base];
				i += 1;
				while (i < tokens.length) {
					const fl = String(tokens[i] || "");
					if (fl === "--") { i += 1; break; }
					if ((base === "env" || base === "sudo") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) { i += 1; continue; }
					if (base === "env") {
						let splitStr = null;
						let consume = 0;
						if ((fl === "-S" || fl === "--split-string") && i + 1 < tokens.length) {
							splitStr = String(tokens[i + 1] || "");
							consume = 2;
						} else if (fl.startsWith("--split-string=")) {
							splitStr = fl.slice("--split-string=".length);
							consume = 1;
						} else {
							const shortS = fl.match(/^-(?!-)[A-Za-z0]*S([\s\S]*)$/);
							if (shortS) {
								if (shortS[1]) {
									splitStr = shortS[1];
									consume = 1;
								} else if (i + 1 < tokens.length) {
									splitStr = String(tokens[i + 1] || "");
									consume = 2;
								}
							}
						}
						if (splitStr !== null) {
							const expanded = shellTokens(splitStr);
							tokens.splice(i, consume, ...expanded);
							continue;
						}
					}
					if (base === "timeout" && !fl.startsWith("-") && /^\d/.test(fl)) { i += 1; break; }
					if (!fl.startsWith("-")) break;
					if ((base === "sudo" || base === "doas") && !fl.startsWith("--") && fl.length > 1) {
						const valChars = base === "sudo" ? /[ugCDhprtTUR]/ : /[uC]/;
						let takesNext = false;
						for (let pos = 1; pos < fl.length; pos += 1) {
							if (valChars.test(fl[pos])) {
								if (pos + 1 >= fl.length && i + 1 < tokens.length) takesNext = true;
								break;
							}
						}
						i += takesNext ? 2 : 1;
						continue;
					}
					if (base === "exec" && /^-[cl]*a$/.test(fl) && i + 1 < tokens.length) { i += 2; continue; }
					if (valOpts && valOpts.has(fl) && i + 1 < tokens.length) { i += 2; continue; }
					i += 1;
				}
				continue;
			}
			if (base === "chrt") {
				i += 1;
				let chrtPid = false;
				while (i < tokens.length && String(tokens[i] || "").startsWith("-")) {
					const fl = String(tokens[i] || "");
					i += 1;
					if (fl === "--") break;
					if (fl === "-p" || fl === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(fl)) chrtPid = true;
					if (/^(?:-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(fl) && i < tokens.length) i += 1;
				}
				if (!chrtPid && i < tokens.length && /^-?\d+$/.test(String(tokens[i] || ""))) i += 1;
				continue;
			}
			if (base === "taskset") {
				i += 1;
				let hasCpuList = false;
				let pidMode = false;
				while (i < tokens.length && String(tokens[i] || "").startsWith("-")) {
					const fl = String(tokens[i] || "");
					i += 1;
					if (fl === "--") break;
					if (fl === "-p" || fl === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(fl)) pidMode = true;
					if ((fl === "-c" || fl === "--cpu-list") && i < tokens.length) { hasCpuList = true; i += 1; continue; }
					if (fl.startsWith("--cpu-list=")) { hasCpuList = true; continue; }
					const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
					if (shortC) {
						hasCpuList = true;
						if (!shortC[1] && i < tokens.length) i += 1;
						continue;
					}
				}
				if (!pidMode && !hasCpuList && i < tokens.length) i += 1;
				continue;
			}
			if (base === "uvx") {
				i += 1;
				while (i < tokens.length && String(tokens[i] || "").startsWith("-")) {
					const fl = String(tokens[i] || "");
					if (fl === "--") { i += 1; break; }
					if (/^(?:--from|--with|--with-editable|--with-requirements|--constraints|-c|--overrides|--build-constraints|-b|--python|-p|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--index-strategy|--keyring-provider|--link-mode|--directory|--project|--package|-P|--refresh-package|--reinstall-package|--upgrade-package|--no-build-package|--no-binary-package|--cache-dir|--config-file|--env-file|--index-url|-i|--default-index|--index|--extra-index-url|--find-links|-f|--extra|--group|--only-group|--no-group|--config-setting|--config-settings-package|--python-preference|--python-fetch|--color|--allow-insecure-host|-C)$/.test(fl) && i + 1 < tokens.length) { i += 2; continue; }
					i += 1;
				}
				continue;
			}
			if (base === "uv" || base === "poetry" || base === "pdm" || base === "hatch" || base === "rye" || base === "pipenv") {
				let k = i + 1;
				while (k < tokens.length && String(tokens[k] || "").startsWith("-")) {
					const fl = String(tokens[k] || "");
					if (fl === "--") { k = tokens.length; break; }
					if ((/^(?:--directory|--project|--cache-dir|--config-file|--python|-p|--resolution|--link-mode|--python-preference|--python-fetch|--color|--allow-insecure-host|--refresh-package|--reinstall-package|--upgrade-package|-P|--package|-c|--config|--venv|-e|--env|--data-dir|--pyproject|--env-file|--pypi-mirror)$/.test(fl) || (base === "poetry" && fl === "-C")) && k + 1 < tokens.length) { k += 2; continue; }
					k += 1;
				}
				if (k < tokens.length && String(tokens[k] || "").replace(/^['"]|['"]$/g, "") === "run") {
					i = k + 1;
					while (i < tokens.length && String(tokens[i] || "").startsWith("-")) {
						const fl = String(tokens[i] || "");
						if (fl === "--") { i += 1; break; }
						if (/^(?:--from|--with|--with-editable|--with-requirements|--constraints|-c|--overrides|--build-constraints|-b|--python|-p|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--index-strategy|--keyring-provider|--link-mode|--directory|--project|--package|-P|--refresh-package|--reinstall-package|--upgrade-package|--no-build-package|--no-binary-package|--cache-dir|--config-file|--env-file|--index-url|-i|--default-index|--index|--extra-index-url|--find-links|-f|--extra|--group|--only-group|--no-group|--config-setting|--config-settings-package|--python-preference|--python-fetch|--color|--allow-insecure-host|-C|--config|--venv|-e|--env|--data-dir|--pyproject|--pypi-mirror)$/.test(fl) && i + 1 < tokens.length) { i += 2; continue; }
						i += 1;
					}
					if (base === "hatch" && i < tokens.length) {
						const cleaned = String(tokens[i] || "").replace(/^['"]|['"]$/g, "");
						const hm = !/^[A-Za-z]:[\\/]/.test(cleaned) ? cleaned.match(/^[A-Za-z0-9._+-]+:(.+)$/) : null;
						if (hm && hm[1]) tokens[i] = hm[1];
					}
					continue;
				}
			}
			break;
		}
		if (i >= tokens.length) continue;
		const head = path.basename(String(tokens[i] || "").replace(/^['"]|['"]$/g, ""));
		if (!/^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) continue;
		for (let k = i + 1; k < tokens.length; k += 1) {
			const tok = String(tokens[k] || "");
			if (tok === "--") break;
			if (tok === "--check-hash-based-pycs") { k += 1; continue; }
			if (tok.startsWith("--check-hash-based-pycs=")) continue;
			if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(tok)) continue;
			if (tok === "--command") return true;
			if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
				let stopPy = false;
				for (let pos = 1; pos < tok.length; pos += 1) {
					const ch = tok[pos];
					if (ch === "W" || ch === "X" || ch === "Q") {
						if (pos + 1 >= tok.length && k + 1 < tokens.length) k += 1;
						break;
					}
					if (ch === "c") return true;
					if (ch === "m") {
						stopPy = true;
						break;
					}
				}
				if (stopPy) break;
				continue;
			}
			if (!tok.startsWith("-")) break;
		}
	}
	return false;
}

function unsafeShellCommand(command) {
	const source = String(command || "").trim();
	return inlineShellExecution(source) || pythonInlineCodeCommand(source) || NESTED_RUNTIME.test(source) || DYNAMIC_SHELL.some((pattern) => pattern.test(source));
}

function nestedModelRuntimeCommand(command) {
	const source = String(command || "").trim();
	if (!source) return false;
	const dequoted = source.replace(/\\(.)/gs, "$1").replace(/["']/g, "");
	const provider = /(?:^|[\s"'=;|&\\/])(?:codex|claude|opencode|gemini)(?:\.exe)?(?=$|[\s"';|&])/iu;
	return provider.test(source) || provider.test(dequoted);
}

function executableReadCommand(command) {
	const source = String(command || "");
	if (/\brg\b[^;|\n]*(?:^|\s)--pre(?:=|\s|$)/i.test(source)) return true;
	return splitStatements(source).some((statement) => statementHasRgPre(statement));
}

module.exports = {
	decodeAnsiCEscape,
	executableReadCommand,
	explicitlyScopedRead,
	nestedModelRuntimeCommand,
	normalizedGitReadStatement,
	readOnlyShell,
	requestedWorkdirIssue,
	shellTokens,
	wrappedEnvironmentCommand,
	trustedSessionParserCommand,
	inlineShellExecution,
	trustedPowerShellReadBatch,
	unsafeGitConfigFlag,
	unsafeShellCommand,
};
