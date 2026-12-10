"use strict";
/**
 * What a shell clause actually runs (2026-09-25 harness audit, design review round 9 hole 2).
 *
 * The deploy classifier and the agent-run gate each recognised a command only at
 * the head of a clause after a fixed wrapper list, so `setsid`, `timeout -s KILL`,
 * `flock <file>`, `systemd-run`, `bash -c '…'`, `tmux new -d '…'` and
 * `script -qc '…'` hid the real command. Both now read clauses through this one
 * routine: wrappers (and their option values) are peeled off, and commands passed
 * as a string to a shell-like runner are parsed again.
 *
 * expandClause(tokens) -> [{ argv, assigns }]  (argv[0] is the real program)
 */

const path = require("path");
const { shellClauses: rawShellClauses, parseHeredocStart } = require("./git-command-parser.js");

// Keep shell data out of the command lexer. Quotes and substitutions remain
// lexical units; only substitutions inside [[...]]/case patterns execute.
function shellClauses(command) {
	const text = String(command);
	const cache = analysisCache?.clauses;
	if (!cache) return parseShellClauses(text);
	if (!cache.has(text)) cache.set(text, parseShellClauses(text));
	// Clauses are arrays with parser metadata; give callers independent copies.
	const copy = (array) => Object.assign(array.map((value) => Array.isArray(value) ? copy(value) : value),
		Object.fromEntries(Object.entries(array).filter(([key]) => !/^\d+$/.test(key)).map(([key, value]) => [key, Array.isArray(value) ? copy(value) : value])));
	return copy(cache.get(text));
}
function parseShellClauses(command) {
	const text = String(command), lex = [];
	if (!/\[\[|\bcase\b/.test(text)) return rawShellClauses(text);
	let i = 0;
	const heredocs = [];
	const parenStack = [];
	const wordEnd = (from, closing = "") => {
		let q = "", n = from;
		for (; n < text.length; n++) {
			const c = text[n];
			if (q === "$'") {
				if (c === "\\") { n++; continue; }
				if (c === "'") q = "";
				continue;
			}
			if (c === "\\" && q !== "'") { n++; continue; }
			if (q === "'") { if (c === q) q = ""; continue; }
			if (!q && closing && c === closing) return n;
			if (c === "`" || ((c === "$" || (!q && /[<>]/.test(c))) && text[n + 1] === "(")) {
				const end = wordEnd(n + (c === "`" ? 1 : 2), c === "`" ? "`" : ")");
				n = end; continue;
			}
			if (q) { if (c === q) q = ""; continue; }
			if (closing && c === closing) return n;
			if (c === "$" && text[n + 1] === "'") { q = "$'"; n++; continue; }
			if (c === "'" || c === '"') { q = c; continue; }
			if (closing && c === "(") { n = wordEnd(n + 1, ")"); continue; }
			if (!closing && /[\s;&|()]/.test(c)) break;
			if (!closing && c === "<" && text[n + 1] === "<" && text[n + 2] !== "<" && text[n - 1] !== "<") break;
		}
		return n;
	};
	while (i < text.length) {
		if (/\s/.test(text[i])) {
			if (text[i] === "\n") {
				lex.push({ start:i, end:i+1, value:"\n", op:true }); i++;
				while(heredocs.length) {
					const hd=heredocs.shift();
					while(i<text.length) {
						const end=text.indexOf("\n",i),stop=end<0?text.length:end,line=text.slice(i,stop);
						i=end<0?text.length:end+1;
						const noCr = line.endsWith("\r") ? line.slice(0, -1) : line;
						const bare = hd.strip ? noCr.replace(/^\t+/,"") : noCr;
						if (bare === hd.delim) break;
					}
				}
			} else i++;
			continue;
		}
		if (text[i] === "#") { const end = text.indexOf("\n", i); i = end < 0 ? text.length : end; continue; }
		const start = i;
		if (/[;&|()]/.test(text[i])) {
			if (text[i] === "(" && text[i + 1] === "(") {
				parenStack.push("arith");
				i += 2;
				lex.push({ start, end: i, value: "((", op: true });
				continue;
			}
			if (text[i] === "(") {
				parenStack.push("paren");
				i += 1;
				lex.push({ start, end: i, value: "(", op: true });
				continue;
			}
			if (text[i] === ")") {
				const pTop = parenStack.pop();
				if (pTop === "arith" && text[i + 1] === ")") {
					i += 2;
					lex.push({ start, end: i, value: "))", op: true });
					continue;
				}
				i += 1;
				lex.push({ start, end: i, value: ")", op: true });
				continue;
			}
			const m = text.slice(i).match(/^(?:;;&|;;|;&|&&|\|\||\|&|[;&|()])/)[0];
			i += m.length;
			lex.push({start,end:i,value:m,op:true});
		} else {
			let hdStart = i;
			while (hdStart < text.length && text[hdStart] >= "0" && text[hdStart] <= "9") hdStart++;
			const hd = !parenStack.includes("arith") ? parseHeredocStart(text, hdStart) : null;
			if (hd) {
				heredocs.push({ strip: hd.strip, delim: hd.delim });
				i = hd.end;
			} else {
				i = wordEnd(i);
			}
			if (i === start) i++;
			lex.push({start,end:i,value:text.slice(start,i),op:false});
		}
	}
	const spans = [], cases = [];
	const hide = (start,end) => {
		const fragment = text.slice(start,end);
		const subs = rawShellClauses(fragment).flatMap(c => c.subs || []);
		spans.push({start,end,replacement: subs.map(s => `\n: $( ${s} )\n`).join("") + "\n"});
	};
	let commandPosition = true;
	const findBracketClose = (openIdx) => {
		let b = openIdx + 1;
		if (b < text.length && (text[b] === "!" || text[b] === "^")) b++;
		if (b < text.length && text[b] === "]") b++;
		for (; b < text.length; b++) {
			const bc = text[b];
			if (bc === "\\" && b + 1 < text.length) { b++; continue; }
			if (bc === "[" && (text[b + 1] === ":" || text[b + 1] === "." || text[b + 1] === "=")) {
				const marker = text[b + 1];
				const closeClass = text.indexOf(marker + "]", b + 2);
				if (closeClass >= 0) { b = closeClass + 1; continue; }
			}
			if (bc === "]") return b;
		}
		return -1;
	};
	const patternEnd = (from) => {
		let q="", nested=0, first=true;
		for(let k=from;k<text.length;k++) {
			const c=text[k];
			if(q==="$'"){if(c==="\\"){k++;continue;}if(c==="'")q="";continue;}
			if(c==="\\"&&q!=="'"){k++;first=false;continue;}
			if(q){if(c===q)q="";continue;}
			if(c==="$"&&text[k+1]==="'"){q="$'";k++;first=false;continue;}
			if(c==="'"||c==='"'){q=c;first=false;continue;}
			if(c==="`"||((c==="$"||/[<>]/.test(c))&&text[k+1]==="(")){k=wordEnd(k+(c==="`"?1:2),c==="`"?"`":")");first=false;continue;}
			if(c==="#"&&(first||/\s/.test(text[k-1]))){const nl=text.indexOf("\n",k);k=nl<0?text.length:nl;continue;}
			if(c==="["){
				const closeB = findBracketClose(k);
				if (closeB >= 0) k = closeB;
				first=false;
				continue;
			}
			if(first&&/\s/.test(c))continue;
			if(c==="("){if(!first)nested++;first=false;continue;}
			if(c===")"){if(nested)nested--;else return k;}
			first=false;
		}
		return -1;
	};
	for (let n = 0; n < lex.length; n++) {
		const t = lex[n];
		const current = cases.at(-1);
		if (current?.phase === "head") {
			if (t.value === "in") { hide(current.start,t.end); current.phase = "pattern"; current.start = t.end; current.end=patternEnd(t.end); commandPosition = true; }
			continue;
		}
		if (current?.phase === "pattern") {
			if (t.value === "esac" && commandPosition) { hide(current.start,t.start); cases.pop(); commandPosition = true; continue; }
			if (t.value === ")" && t.start === current.end) { hide(current.start,t.end); current.phase = "body"; commandPosition = true; continue; }
			if (!t.op || t.value === "(") commandPosition = false;
			continue;
		}
		if (t.value === "[[" && commandPosition) {
			const end = lex.findIndex((v,k) => k > n && v.value === "]]");
			if (end < 0) break;
			hide(t.start,lex[end].end); n = end; commandPosition = false; continue;
		}
		if (t.value === "case" && commandPosition) { cases.push({phase:"head",start:t.start}); continue; }
		if (t.value === "esac" && current && commandPosition) { cases.pop(); commandPosition = true; continue; }
		if (current && /^(?:;;|;&|;;&)$/.test(t.value)) { current.phase = "pattern"; current.start = t.end; current.end=patternEnd(t.end); commandPosition = true; continue; }
		commandPosition = t.op || /^(?:if|then|elif|else|do|while|until|!|\{)$/.test(t.value);
	}
	if (!spans.length) return rawShellClauses(text);
	let clean = "", at = 0;
	for (const span of spans) { clean += text.slice(at,span.start) + span.replacement; at = span.end; }
	return rawShellClauses(clean + text.slice(at));
}

function shellState(inherited, dir) {
	const initial = {};
	return { dirKnown: true, dirStack: [], vars: {...initial}, exported: {...initial}, autoExport:false, uncertain:false,
		...inherited, dir: dir ?? inherited?.dir, dirStack: [...(inherited?.dirStack || [])], vars:{...(inherited ? inherited.vars : initial)}, exported:{...(inherited ? inherited.exported : initial)}, exportFlags:{...inherited?.exportFlags}, explicitExports:{...inherited?.explicitExports}, readonly:{...inherited?.readonly}, fds:new Map(inherited?.fds || []) };
}

// Every body entry uses this function: files, source, -c, stdin (heredoc,
// here-string, pipe/redirection), substitutions, subshells and generated code.
function shellBodyState(entry, kind = "exec") {
	const state = entry.shellState || entry;
	const child = shellState(state, entry.dir ?? state.dir);
	if (kind === "generated" && entry.generatedInline !== undefined) child.generatedInline = entry.generatedInline;
	const modes = {source:"shell",substitution:"shell",subshell:"shell",eval:"shell",exec:"environment",file:"environment",stdin:"environment",command:"environment",startup:"environment",generated:"environment",wrapper:"environment"};
	if (!Object.hasOwn(modes,kind)) child.uncertain=true;
	// Interpreter-derived commands may override their child's environment. The
	// string extractor cannot establish those options, so retain that uncertainty.
	if (kind === "generated" && /\b(?:env\s*[:=]|cwd\s*[:=]|chdir\s*\(|process\s*\.\s*env|(?:os\s*\.\s*)?environ\b)/.test(entry.bodyText || "")) child.uncertain=true;
	if (modes[kind] !== "shell") {
		child.vars = {...child.exported}; child.autoExport = false;
		child.exportFlags=Object.fromEntries(Object.entries(child.exported).map(([k,v])=>[k,v !== null])); child.readonly={};
		if (Object.hasOwn(child.exported,"PATH") && child.exported.PATH === null) child.uncertain=true;
	}
	for (const a of entry.prefixAssigns || []) {
		const at = a.indexOf("="),k=a.slice(0,at); child.vars[k] = a.slice(at+1); child.exported[k] = a.slice(at+1); child.exportFlags[k]=true;child.explicitExports[k]=true;
	}
	if (SHELLS.test(entry.argv?.[0] || "") && /^(?:file|stdin|command|startup)$/.test(kind)) {
		const inv=shellInvocation(entry.argv),end=inv.command>=0?inv.command:inv.script>=0?inv.script:entry.argv.length;
		for(let i=1;i<end;i++) {
			const opt=entry.argv[i];
			if (/^--(?:rcfile|init-file)$/.test(opt)) {i++;continue;}
			if(opt === "--posix") child.uncertain=true;
			if(!/^[-+][A-Za-z]+$/.test(opt))continue;
			if(opt.slice(1).includes("a"))child.autoExport=opt[0] === "-";
			if(/[oO]/.test(opt.slice(1))) {const value=entry.argv[++i];if(opt.includes("O")||value === "posix")child.uncertain=true;else if(value === "allexport")child.autoExport=opt[0] === "-";}
		}
	}
	return child;
}

function sourceTargetIndex(argv) {
	let i = 1;
	while (i < argv.length) {
		const r = redirectSpan(argv, i);
		if (r) { i += r; continue; }
		if (argv[i] === "--") { i++; break; }
		break;
	}
	return i < argv.length ? i : -1;
}

function updateShellState(words, state) {
	const name = /^[A-Za-z_]\w*$/;
	const value = (v) => v.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_,a,b) => shellValue(state,a || b));
	const assign = (w, exportIt = false) => {
		const at = w.indexOf("=");
		const isAppend = at > 0 && w[at - 1] === "+";
		const k = at < 0 ? w : (isAppend ? w.slice(0, at - 1) : w.slice(0, at));
		if (!name.test(k)) { state.uncertain = true; return; }
		if (at >= 0) {
			if (state.readonly[k]) state.uncertain = true;
			else if (isAppend) {
				const prev = Object.hasOwn(state.vars, k) ? state.vars[k] : process.env[k];
				const rhs = value(w.slice(at + 1));
				state.vars[k] = prev === "$unknown" ? "$unknown" : `${prev ?? ""}${rhs}`;
			} else {
				state.vars[k] = value(w.slice(at + 1));
			}
		}
		if (exportIt || state.autoExport || (state.exportFlags[k] ?? ((state.exported[k] != null) || Object.hasOwn(process.env, k)))) {
			state.exportFlags[k] = true;
			if (exportIt || state.autoExport) state.explicitExports[k] = true;
			state.exported[k] = Object.hasOwn(state.vars, k) ? state.vars[k] : process.env[k] ?? null;
		}
	};
	if (!words.length) return;
	// Shell builtins can assign values without a simple literal assignment. Keep
	// those values unknown instead of confusing them with an unset variable.
	const markUnknown = k => {
		if (!name.test(k)) return;
		state.vars[k] = "$unknown";
		if (state.exportFlags[k] || state.autoExport || state.exported[k] != null) state.exported[k] = "$unknown";
	};
	if (/^(?:read|mapfile|readarray)$/.test(words[0])) {
		for (const w of words.slice(1).filter(w => name.test(w))) markUnknown(w);
	} else if (words[0] === "printf" && words[1] === "-v") markUnknown(words[2] || "");
	const ASSIGN_OR_APPEND = /^[A-Za-z_]\w*\+?=/;
	if (words.every(w => ASSIGN.test(w) || ASSIGN_OR_APPEND.test(w))) { words.forEach(w => assign(w)); return; }
	const head = words[0];
	if (head === "set") {
		for (let i=1;i<words.length;i++) {
			const w=words[i]; if (w === "--" || !/^[-+]/.test(w)) break;
			if (/^[-+][A-Za-z]+$/.test(w)) {
				if (/[^aefhkmnptuvxBCEHPTso]/.test(w.slice(1))) state.uncertain=true;
				if (w.includes("a")) state.autoExport=w[0] === "-";
				if (w.includes("o")) { const opt=words[++i]; if (opt === "allexport") state.autoExport=w[0] === "-"; else if (!/^(?:errexit|nounset|pipefail|xtrace|verbose|noglob|noclobber|monitor|notify|hashall|braceexpand|history|histexpand|ignoreeof|interactive-comments|keyword|onecmd|physical|posix|privileged|vi|emacs)$/.test(opt || "")) state.uncertain=true; if (opt === "posix") state.uncertain=true; }
			} else state.uncertain=true;
		}
		return;
	}
	if (/^(?:alias|unalias|hash|enable|eval)$/.test(head) || (head === "shopt" && words.some(w=>/^(?:sourcepath|expand_aliases|lastpipe|extglob)$/.test(w)))) state.uncertain=true;
	if (!/^(?:export|declare|typeset|local|readonly|unset)$/.test(head)) return;
	let i=1, exportIt=head === "export", unexport=false, print=false, remove=head === "unset", functions=false, readonly=head === "readonly";
	for (;i<words.length && /^[-+]/.test(words[i]);i++) {
		const w=words[i]; if(w === "--") {i++;break;}
		const allowed = head === "unset" ? "fv" : head === "export" ? "fnp" : head === "readonly" ? "afp" : "aAfFgilnprtuxGI";
		if (!/^[-+][A-Za-z]+$/.test(w) || [...w.slice(1)].some(c => !allowed.includes(c))) state.uncertain=true;
		if (/[aAilntuI]/.test(w.slice(1)) && /^(?:declare|typeset|local)$/.test(head)) state.uncertain=true;
		if (w.includes("x")) { exportIt=w[0] === "-"; unexport=w[0] === "+"; }
		if (w.includes("r") && /^(?:declare|typeset|local)$/.test(head)) { if(w[0] === "+") state.uncertain=true; else readonly=true; }
		if (/[aA]/.test(w.slice(1)) && head === "readonly") state.uncertain=true;
		if (head === "export" && w.includes("n")) { exportIt=false; unexport=true; }
		if (w.includes("p")) print=true;
		if (/[fF]/.test(w.slice(1))) functions=true;
	}
	if (functions) { if(exportIt || unexport || remove) state.uncertain=true; return; }
	if (print && /^(?:declare|typeset|local)$/.test(head)) return;
	for (const w of words.slice(i)) {
		const rawK = w.split("=")[0];
		const k = !remove && rawK.endsWith("+") ? rawK.slice(0, -1) : rawK;
		if (!name.test(k)) { state.uncertain = true; continue; }
		if (remove) { if(state.readonly[k]) {state.uncertain=true;continue;} state.vars[k]=null;state.exported[k]=null;state.exportFlags[k]=false;state.explicitExports[k]=false; if(k === "PATH") state.uncertain=true; continue;}
		assign(w,exportIt);
		if (/^(?:declare|typeset|local)$/.test(head) && w.includes("=")) markUnknown(k);
		if(unexport) {state.exported[k]=null;state.exportFlags[k]=false;state.explicitExports[k]=false;} if(readonly) state.readonly[k]=true;
	}
}

function shellValue(state,k) { return Object.hasOwn(state.vars,k) ? state.vars[k] ?? "" : process.env[k] ?? "$unknown"; }

function sourceFile(word, dir, root, dirKnown = true, shellPath = process.env.PATH) {
	if (!word || /[$`]/.test(word)) return null;
	if (word.includes("/")) return resolvePathWord(word,dir,root,dirKnown);
	if (shellPath === undefined || /[$`]/.test(shellPath)) return null;
	for (const part of new Set(shellPath.split(":"))) {
		const base=resolvePathWord(part || ".",dir,root,dirKnown); if(!base) return null;
		const file=path.join(base,word);
		try { if(require("fs").statSync(file).isFile()) return file; } catch {}
	}
	return resolvePathWord(word,dir,root,dirKnown);
}

const MULTICALL_BINARIES = ["busybox", "toybox"];
const ARGV_WRAPPERS = new Set(["sudo", "doas", "nohup", "time", "env", "exec", "command", "stdbuf", "nice", "ionice", "setsid", "chronic", "caffeinate", "systemd-run", "xargs", "timeout", "flock", "unbuffer", "builtin", "taskset", "chrt", "daemonize", "start-stop-daemon", "uv", "uvx", "poetry", "pipenv", "pdm", "hatch", "rye", "npx", "bunx", "pnpx", "pnpm", "yarn", "npm", ...MULTICALL_BINARIES]);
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
	const chdirs = [];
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
				chdirs.push(String(args[idx + 1]));
				idx += 2;
				continue;
			}
			if (tok.startsWith("--directory=")) {
				chdirs.push(tok.slice("--directory=".length));
				idx += 1;
				continue;
			}
			if (head === "pdm" && tok.startsWith("--project=")) {
				chdirs.push(tok.slice("--project=".length));
				idx += 1;
				continue;
			}
			if (head === "poetry" && tok.startsWith("-C") && tok.length > 2) {
				chdirs.push(tok.slice(2));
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
			chdirs.push(String(args[idx + 1]));
			idx += 2;
			continue;
		}
		if (tok.startsWith("--directory=")) {
			chdirs.push(tok.slice("--directory=".length));
			idx += 1;
			continue;
		}
		if (head === "pdm" && tok.startsWith("--project=")) {
			chdirs.push(tok.slice("--project=".length));
			idx += 1;
			continue;
		}
		if (head === "poetry" && tok.startsWith("-C") && tok.length > 2) {
			chdirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (head === "uv") {
			if ((tok === "--script" || tok === "--gui-script") && idx + 1 < args.length) {
				return { rest: ["python3", String(args[idx + 1]), ...args.slice(idx + 2)], chdirs };
			}
			if (tok.startsWith("--script=") || tok.startsWith("--gui-script=")) {
				const target = tok.slice(tok.indexOf("=") + 1);
				if (target) return { rest: ["python3", target, ...args.slice(idx + 1)], chdirs };
			}
			if ((tok === "-m" || tok === "--module") && idx + 1 < args.length) {
				return { rest: ["python3", "-m", String(args[idx + 1]), ...args.slice(idx + 2)], chdirs };
			}
			if (tok.startsWith("--module=")) {
				const target = tok.slice("--module=".length);
				if (target) return { rest: ["python3", "-m", target, ...args.slice(idx + 1)], chdirs };
			}
			if (tok.startsWith("-m") && tok.length > 2) {
				return { rest: ["python3", "-m", tok.slice(2), ...args.slice(idx + 1)], chdirs };
			}
		}
		if (runValOpts.has(tok) && idx + 1 < args.length) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	const rest = sliceTokens(args, idx);
	if (rest.length === 0) return null;
	if (head === "hatch" && !/^[A-Za-z]:[\\/]/.test(String(rest[0] || "")) && /^[A-Za-z0-9._+-]+:(.+)$/.test(String(rest[0] || ""))) {
		const m = String(rest[0]).match(/^[A-Za-z0-9._+-]+:(.+)$/);
		if (m && m[1]) rest[0] = m[1];
	}
	if (head === "uv" && /\.pyw?$/i.test(String(rest[0] || ""))) {
		return { rest: ["python3", ...rest], chdirs };
	}
	return { rest, chdirs };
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
	const chdirs = [];
	let idx = 0;
	if (head === "npx" || head === "bunx" || head === "pnpx" || head === "npm") {
		const parsed = parseNpmRunner(args, 0, head === "npm");
		if (!parsed.isExec) return null;
		if (parsed.callCmd !== null) return { rest: ["sh", "-c", parsed.callCmd], chdirs };
		if (parsed.nextIdx >= args.length || String(args[parsed.nextIdx] || "").startsWith("@")) return null;
		return { rest: sliceTokens(args, parsed.nextIdx), chdirs };
	}
	if (head === "pnpm" || head === "yarn") {
		const parsed = parsePnpmYarnRunner(args, 0, false);
		if (!parsed.isExec) return null;
		if (parsed.shellCmd !== null) return { rest: ["sh", "-c", parsed.shellCmd], chdirs: parsed.chdirs };
		if (parsed.nextIdx >= args.length || String(args[parsed.nextIdx] || "").startsWith("@")) return null;
		return { rest: sliceTokens(args, parsed.nextIdx), chdirs: parsed.chdirs };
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
		return { rest: sliceTokens(args, idx), chdirs };
	}
	return null;
}
const VALUE_OPTS = {
	timeout: /^(?:-s|--signal|-k|--kill-after)$/,
	time: /^(?:-f|--format|-o|--output)$/,
	flock: /^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/,
	"systemd-run": /^(?:-u|--unit|-p|--property|-E|--setenv|-M|--machine|--slice|--description|--working-directory|-d|--uid|--gid|--nice|--on-calendar|--on-active)$/,
	sudo: /^(?:-u|--user|-U|--other-user|-g|--group|-C|--close-from|-D|--chdir|-h|--host|-p|--prompt|-r|--role|-R|--chroot|-t|--type|-T|--command-timeout)$/,
	doas: /^(?:-u|-C|-(?!-)[A-Za-z]*[uC])$/,
	nice: /^(?:-n|--adjustment)$/,
	ionice: /^(?:-c|-n|-p|-P|-u|--class|--classdata|--pid|--pgid|--uid)$/,
	stdbuf: /^(?:-i|-o|-e)$/,
	xargs: /^(?:-I|-L|-n|-P|-d|-s|-a|-E|--max-args|--max-procs|--delimiter|--arg-file)$/,
	env: /^(?:-u|--unset|-C|--chdir)$/,
	exec: /^-[cl]*a$/,
	chrt: /^(?:-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/,
	daemonize: /^(?:-c|-e|-o|-p|-l|-u|-E|-a)$/,
	"start-stop-daemon": /^(?:-x|--exec|-a|--startas|-p|--pidfile|-u|--user|-g|--group|-c|--chuid|-r|--chroot|-d|--chdir|-n|--name|-s|--signal|-R|--retry|-k|--umask|-N|--nicelevel|-P|--procsched|-I|--iosched|-O|--output)$/,
};
const SHELL_NAMES = ["bash", "rbash", "sh", "ash", "hush", "dash", "zsh", "ksh", "mksh", "pdksh", "oksh", "loksh", "yash", "posh", "fish"];
const SHELL_ALT = SHELL_NAMES.join("|");
const SHELLS = new RegExp(`(?:^|/)(?:${SHELL_ALT})$`);

/**
 * 셸을 부른 인자를 bash 문법대로 읽는다(설계 검수 14회차 1번: "bash -euo pipefail ./deploy.sh prod" 에서 pipefail 을 스크립트로,
 * "bash -e ./deploy.sh" 의 -e 를 node -e 같은 코드 옵션으로 읽어 두 관문이 스크립트를 보지 못했다). 네 곳이 이 한 곳을 쓴다.
 * -o·+o·-O·+O·--rcfile·--init-file 은 값을 받고, -c 가 있으면 첫 피연산자가 명령 글, 없으면 첫 피연산자가 스크립트다.
 * 리다이렉션(< f, 2>/dev/null)은 피연산자가 아니다. 돌려주는 값: { command, script, readsStdin } — command·script 는 argv 의 자리(없으면 -1),
 * readsStdin 은 -s 로 표준 입력을 프로그램으로 읽겠다고 밝힌 경우.
 */
// 리다이렉션은 한 부류다(설계 검수 15회차 1번: "bash << 'EOF'", "bash <<< '…'" 의 떨어진 대상을 스크립트로 읽었다).
// 연산자만 있는 낱말은 다음 낱말을 대상으로 먹고(2칸), 대상이 붙은 낱말은 1칸이다. <(…)·>(…) 는 리다이렉션이 아니라 파일 이름이다.
const REDIR_OP = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/;
const REDIR_GLUED = /^(?:\d+|&)?(?:<<<|<<-?|<>|<&|>&|>\||>>|>|<)(?!\()\S/;
function sliceTokens(arr, start = 0, end) {
	if (!Array.isArray(arr)) return [];
	const out = end === undefined ? arr.slice(start) : arr.slice(start, end);
	if (Array.isArray(arr.redirOpQuoted)) {
		out.redirOpQuoted = end === undefined ? arr.redirOpQuoted.slice(start) : arr.redirOpQuoted.slice(start, end);
	}
	return out;
}
function concatTokens(a, b) {
	const left = Array.isArray(a) ? a : [];
	const right = Array.isArray(b) ? b : [];
	const out = [...left, ...right];
	if (Array.isArray(left.redirOpQuoted) || Array.isArray(right.redirOpQuoted)) {
		const lq = Array.isArray(left.redirOpQuoted) ? left.redirOpQuoted : new Array(left.length).fill(false);
		const rq = Array.isArray(right.redirOpQuoted) ? right.redirOpQuoted : new Array(right.length).fill(false);
		out.redirOpQuoted = [...lq, ...rq];
	}
	return out;
}
function redirectSpan(tokens, i, redirOpQuoted) {
	const t = tokens[i];
	if (typeof t !== "string") return 0;
	const q = redirOpQuoted || (tokens && tokens.redirOpQuoted);
	if (q && q[i]) return 0;
	if (REDIR_OP.test(t)) return 2;
	return REDIR_GLUED.test(t) ? 1 : 0;
}

/** 낱말이 표준입력(`-`, `/dev/stdin`)이나 파일 설명자 경로(`/dev/fd/N`, `/proc/.../fd/N`)를 가리키는지 판별한다. */
function fdStdinSpec(word, dir, root = "", dirKnown = true) {
	if (typeof word !== "string" || !word) return null;
	if (word === "-") return { fd: 0, kind: "dash", token: word };
	const matchPath = (p) => {
		const norm = path.posix.normalize(p.replace(/\\/g, "/"));
		if (norm === "/dev/stdin") return { fd: 0, kind: "dev-stdin", token: word };
		let m = norm.match(/^\/dev\/fd\/(\d+)$/);
		if (m) return { fd: Number(m[1]), kind: "dev-fd", token: word };
		m = norm.match(/^\/proc\/(?:self|thread-self|\d+)\/fd\/(\d+)$/);
		if (m) return { fd: Number(m[1]), kind: "proc-fd", token: word };
		return null;
	};
	if (word.startsWith("/")) {
		const hit = matchPath(word);
		if (hit) return hit;
	}
	if (dir !== undefined) {
		const resolved = resolvePathWord(word, dir, root, dirKnown);
		if (resolved) {
			const hit = matchPath(resolved);
			if (hit) return hit;
		}
	}
	return null;
}

function shellInvocation(argv, opts = {}) {
	let c = false, s = false, n = false, i = 1;
	let stdinTok = null;
	for (; i < argv.length; i++) {
		const a = argv[i];
		const r = c ? 0 : redirectSpan(argv, i); // -c 뒤 글은 따옴표가 벗겨져 "<…" 로 시작할 수 있다
		if (r) { i += r - 1; continue; }
		if (a === "-") { s = true; stdinTok = "-"; i++; break; } // "bash -" 는 표준 입력에서 프로그램을 읽는다
		if (a === "--") { i++; break; }
		if (/^--(?:rcfile|init-file)$/.test(a)) { i++; continue; }
		if (a.startsWith("--")) continue;
		if (/^[-+][A-Za-z]+$/.test(a)) {
			const letters = a.slice(1);
			if (a[0] === "-" && letters.includes("c")) c = true;
			if (a[0] === "-" && letters.includes("s")) { s = true; stdinTok = stdinTok || a; }
			if (a[0] === "-" && letters.includes("n")) n = true; // -n 은 문법 검사만 하고 실행하지 않는다
			i += (letters.match(/[oO]/g) || []).length;
			continue;
		}
		break;
	}
	while (!c && i < argv.length && redirectSpan(argv, i)) i += redirectSpan(argv, i);
	const first = i < argv.length ? i : -1;
	if (n) return { command: -1, script: -1, readsStdin: false, noexec: true, stdinFd: null, fdToken: null };
	if (!c && !s && first >= 0) {
		const fdSpec = fdStdinSpec(argv[first], opts.dir, opts.root, opts.dirKnown);
		if (fdSpec) {
			return { command: -1, script: -1, readsStdin: true, stdinFd: fdSpec.fd, fdToken: argv[first] };
		}
	}
	return {
		command: c ? first : -1,
		script: c || s ? -1 : first,
		readsStdin: !c && s,
		stdinFd: !c && s ? 0 : null,
		fdToken: !c && s ? stdinTok : null,
	};
}
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.source ? /^[A-Za-z_][A-Za-z0-9_]*\+?=/ : /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_PROGRAM_VARIABLE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\}|[0-9]+|[@*?#$!])$/;

// 명령 앞에 올 수 있는 bash 예약어는 감싸개처럼 벗기고, 반복·분기의 머리와 닫는 말은 명령이 아니다(설계 검수 12회차 1번:
// "for s in …; do agy …; done", "if npm test; then deploy.sh prod; fi", "! agy …", "{ deploy.sh prod; }" 가 첫 낱말만 보는 관문을 지나갔다).
const RESERVED_LEAD = new Set(["!", "{", "if", "then", "elif", "else", "do", "while", "until"]);
const NOT_COMMAND = new Set(["for", "select", "case", "fi", "done", "esac", "}", "in", ";;"]);

/** 예약어를 벗긴 절. 명령이 아니면 null. */
function stripReserved(tokens) {
	let t = tokens;
	while (t.length && RESERVED_LEAD.has(t[0])) t = t.slice(1);
	if (t.length === 0 || NOT_COMMAND.has(t[0])) return null;
	return t;
}

function subsOf(clause, depth, assigns) {
	return (clause.subs || []).flatMap((sub) => nested(sub, depth, assigns));
}

/** 훅이 모르는 tmux 창 디렉터리로 옮겨 가는 글. 뒤의 상대 경로는 풀리지 않는다(cd "$(…)" 와 같다). */
const PANE_DIR = `cd "$(tmux display-message -p '#{pane_current_path}')" && `;
// PANE_DIR 이 만든 디렉터리 묻기 절은 훅이 지어낸 것이다. 섞인 절 규칙에 넣지 않는다(설계 검수 25회차 3번: 검수 받은 agy 를 창에서 돌리는 흐름이 늘 막혔다).
function paneProbe(argv) {
	return (argv || []).join(" ") === "tmux display-message -p #{pane_current_path}";
}
/** tmux 가 argv 로 받은 낱말을 셸 글로 다시 적는다. */
function tmuxQuote(t) { return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`; }

let nestedScopeSeq = 0;
function applyEaCompoundIsolationScopes(clauses) {
	if (!Array.isArray(clauses) || clauses.length === 0) return;
	const stack = [];
	const ranges = [];
	let cgSeq = 0;
	const openKind = (tok) => {
		if (tok === "{") return "brace";
		if (tok === "if") return "if";
		if (tok === "for" || tok === "while" || tok === "until" || tok === "select") return "loop";
		if (tok === "case") return "case";
		return "";
	};
	const closeKind = (tok) => {
		if (tok === "}") return "brace";
		if (tok === "fi") return "if";
		if (tok === "done") return "loop";
		if (tok === "esac") return "case";
		return "";
	};
	for (let idx = 0; idx < clauses.length; idx++) {
		const cl = clauses[idx];
		if (!Array.isArray(cl) || cl.length === 0) continue;
		const q = Array.isArray(cl.quoted) ? cl.quoted : [];
		const baseScope = String(cl.scope || "");
		let k = 0;
		while (k < cl.length) {
			if (q[k]) break;
			if (cl[k] === "!") {
				k++;
				continue;
			}
			if (cl[k] === "time") {
				k++;
				while (k < cl.length && !q[k] && (cl[k] === "-p" || cl[k] === "--")) k++;
				continue;
			}
			const ok = openKind(cl[k]);
			if (ok) {
				stack.push({ kind: ok, startIdx: idx, baseScope, pipedIn: Boolean(cl.piped) });
				k++;
				continue;
			}
			if (cl[k] === "then" || cl[k] === "else" || cl[k] === "elif" || cl[k] === "do") {
				k++;
				continue;
			}
			const ck = closeKind(cl[k]);
			if (ck) {
				for (let s = stack.length - 1; s >= 0; s--) {
					if (stack[s].kind === ck && stack[s].baseScope === baseScope) {
						const entry = stack.splice(s, 1)[0];
						const isolated = entry.pipedIn || Boolean(clauses[idx + 1]?.piped || cl.background);
						if (isolated) {
							ranges.push({ startIdx: entry.startIdx, endIdx: idx, baseScope, id: ++cgSeq });
						}
						break;
					}
				}
				k++;
				continue;
			}
			break;
		}
	}
	for (const r of ranges) {
		for (let j = r.startIdx; j <= r.endIdx; j++) {
			const cur = String(clauses[j].scope || "");
			if (cur === r.baseScope || (r.baseScope === "" && cur) || cur.startsWith(`${r.baseScope}.`)) {
				const suffix = `cg${r.id}`;
				clauses[j].scope = cur === r.baseScope
					? (r.baseScope ? `${r.baseScope}.${suffix}` : suffix)
					: (r.baseScope ? `${r.baseScope}.${suffix}${cur.slice(r.baseScope.length)}` : `${suffix}.${cur}`);
			}
		}
	}
}

function nested(str, depth, assigns, fromEval = false) {
	if (typeof str !== "string" || !str.trim()) return [];
	if (depth > 4) return [{ argv: ["<depth-exceeded>"], opaque: "중첩 깊이가 한도를 넘음(depth > 4)", raw: str, assigns: [], nested: true }];
	// 글로 넘긴 프로그램(bash -c, eval, tmux …)은 자기 셸에서 돈다. 그 안의 cd 는 밖으로 새지 않는다(설계 검수 18회차 2번).
	const nid = ++nestedScopeSeq;
	const clauses = shellClauses(str);
	applyEaCompoundIsolationScopes(clauses);
	const topKey = fromEval ? null : `top:${nid}`;
	const scopeFor = (c, idx) => {
		const isolated = Boolean(c.piped || clauses[idx + 1]?.piped || c.background);
		if (isolated) return { key: `iso:${nid}:${idx}`, parent: c.scope ? `sub:${nid}:${c.scope}` : topKey };
		if (c.scope) {
			const dot = c.scope.lastIndexOf(".");
			return { key: `sub:${nid}:${c.scope}`, parent: dot >= 0 ? `sub:${nid}:${c.scope.slice(0, dot)}` : topKey };
		}
		return { key: topKey, parent: null };
	};
	return clauses.flatMap((c, idx) => {
		const isolated = Boolean(c.piped || clauses[idx + 1]?.piped || c.background);
		const isDirectEvalTop = fromEval && !c.scope && !isolated;
		const { key: clauseKey, parent: clauseParent } = scopeFor(c, idx);
		const subItems = subsOf(c, depth + 1, assigns).map((x) => ({
			...x,
			nested: true,
			fromEval: false,
			nestedScope: x.nestedScope || `csub:${nid}:${idx}`,
			nestedParentScope: x.nestedScope ? (x.nestedParentScope ?? clauseKey) : clauseKey,
		}));
		const expItems = expandClause(c, depth + 1, assigns).map((x) => {
			const keepEval = Boolean(isDirectEvalTop && (!x.nested || x.fromEval));
			if (keepEval) {
				return { ...x, nested: true, fromEval: true };
			}
			if (x.nestedScope) {
				return {
					...x,
					nested: true,
					fromEval: false,
					nestedParentScope: x.nestedParentScope ?? clauseKey,
				};
			}
			return {
				...x,
				nested: true,
				fromEval: false,
				nestedScope: clauseKey || `iso:${nid}:${idx}`,
				nestedParentScope: clauseParent,
			};
		});
		return [...subItems, ...expItems];
	});
}

function expandClause(tokens, depth = 0, inherited = []) {
	const piped = !!tokens.piped;
	const heredocs = tokens.heredocs || [];
	const heredocFds = tokens.heredocFds || [];
	let t = sliceTokens(tokens, 0);
	const assigns = inherited.slice();
	const out = [];
	const moved = [];
	const movedQ = [];
	const envChdirs = [];
	const wrapperOutputs = [];
	const withOuterIo = (clauses) => {
		if (!clauses.length) return clauses;
		const mapped = clauses.map((c) => ({
			...c,
			...(envChdirs.length ? { envChdirs: [...envChdirs, ...(c.envChdirs || [])] } : {}),
			...(wrapperOutputs.length ? { wrapperOutputs: [...wrapperOutputs, ...(c.wrapperOutputs || [])] } : {}),
		}));
		const first = mapped[0];
		const movedArr = moved.length ? Object.assign(moved.slice(), { redirOpQuoted: movedQ.slice() }) : null;
		mapped[0] = {
			...first,
			argv: movedArr ? concatTokens(first.argv, movedArr) : first.argv,
			piped: first.piped || piped,
			heredocs: first.heredocs && first.heredocs.length ? first.heredocs : heredocs,
			heredocFds: first.heredocFds && first.heredocFds.length ? first.heredocFds : heredocFds,
		};
		return mapped;
	};
	let envProgramVariable = false;
	for (let guard = 0; guard < 20 && t.length; guard++) {
		if (RESERVED_LEAD.has(t[0])) { t = sliceTokens(t, 1); continue; }
		// 앞에 둔 리다이렉션("2>/dev/null agy …")은 명령 뒤로 옮긴다. 조회 판정이 대상 파일을 볼 수 있게 버리지 않는다.
		const r = redirectSpan(t, 0);
		if (r && t.length > r) {
			moved.push(...t.slice(0, r));
			movedQ.push(...(Array.isArray(t.redirOpQuoted) ? t.redirOpQuoted.slice(0, r) : new Array(r).fill(false)));
			t = sliceTokens(t, r);
			continue;
		}
		if (NOT_COMMAND.has(t[0])) return out;
		if (ASSIGN.test(t[0])) { assigns.push(t[0]); t = sliceTokens(t, 1); continue; }
		const w = path.basename(t[0]);
		if (!ARGV_WRAPPERS.has(w)) break;
		if (w === "uv" || w === "uvx" || w === "poetry" || w === "pipenv" || w === "pdm" || w === "hatch" || w === "rye") {
			const peeled = peelUvOrPoetryRun(w, sliceTokens(t, 1));
			if (!peeled) break;
			envChdirs.push(...peeled.chdirs);
			t = peeled.rest;
			continue;
		}
		if (w === "npx" || w === "bunx" || w === "pnpx" || w === "pnpm" || w === "yarn" || w === "pipenv" || w === "npm") {
			const peeled = peelPackageRunner(w, sliceTokens(t, 1));
			if (!peeled) break;
			envChdirs.push(...peeled.chdirs);
			t = peeled.rest;
			continue;
		}
		t = sliceTokens(t, 1);
		let tasksetCpuList = false;
		let tasksetPidMode = false;
		let chrtPidMode = false;
		while (t.length && t[0].startsWith("-")) {
			if (t[0] === "--") { t = sliceTokens(t, 1); break; }
			if (w === "chrt" && /^-\d+$/.test(t[0])) break;
			if (w === "command" && /^-[a-zA-Z]*[vV]/.test(t[0])) return out; // command -v 는 찾기만 하고 실행하지 않는다
			if (w === "chrt" && (t[0] === "-p" || t[0] === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(t[0]))) {
				chrtPidMode = true;
			}
			if (w === "taskset") {
				if (t[0] === "-p" || t[0] === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(t[0])) {
					tasksetPidMode = true;
				}
				if (t[0] === "-c" || t[0] === "--cpu-list") {
					tasksetCpuList = true;
					t = sliceTokens(t, 2);
					continue;
				}
				if (/^--cpu-list=/.test(t[0])) {
					tasksetCpuList = true;
					t = sliceTokens(t, 1);
					continue;
				}
				const shortC = t[0].match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (shortC) {
					tasksetCpuList = true;
					t = sliceTokens(t, shortC[1] ? 1 : 2);
					continue;
				}
				t = sliceTokens(t, 1);
				continue;
			}
			const flockShortC = w === "flock" ? t[0].match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/) : null;
			if (w === "flock" && (flockShortC || /^--command(?:=|$)/.test(t[0]))) {
				const cmdStr = flockShortC ? (flockShortC[1] || t[1]) : (t[0].includes("=") ? t[0].slice(t[0].indexOf("=") + 1) : t[1]);
				const restAfter = (flockShortC && flockShortC[1]) || t[0].includes("=") ? t.slice(1) : t.slice(2);
				return [...out, ...withOuterIo(nested(restAfter.length ? `${cmdStr} ${restAfter.map(quoteArg).join(" ")}` : cmdStr, depth, assigns))];
			}
			if (w === "time") {
				if ((t[0] === "-o" || t[0] === "--output" || /^-(?!-)[A-Za-np-z]*o$/.test(t[0])) && t[1] !== undefined) {
					if (t[1] && t[1] !== "/dev/null") wrapperOutputs.push(t[1]);
					t = sliceTokens(t, 2);
					continue;
				}
				if (t[0].startsWith("--output=")) {
					const v = t[0].slice("--output=".length);
					if (v && v !== "/dev/null") wrapperOutputs.push(v);
					t = sliceTokens(t, 1);
					continue;
				}
				const timeBundledOut = t[0].match(/^-(?!-)[A-Za-np-z]*o(.+)$/);
				if (timeBundledOut) {
					const v = timeBundledOut[1];
					if (v && v !== "/dev/null") wrapperOutputs.push(v);
					t = sliceTokens(t, 1);
					continue;
				}
				if ((t[0] === "-f" || t[0] === "--format" || /^-(?!-)[A-Za-eg-z]*f$/.test(t[0])) && t[1] !== undefined) {
					t = sliceTokens(t, 2);
					continue;
				}
			}
			if (w === "daemonize") {
				if ((t[0] === "-o" || t[0] === "-e" || t[0] === "-l" || t[0] === "-p") && t[1] !== undefined) {
					if (t[1] && t[1] !== "/dev/null") wrapperOutputs.push(t[1]);
					t = sliceTokens(t, 2);
					continue;
				}
				if (/^-[oelp].+$/.test(t[0])) {
					const v = t[0].slice(2);
					if (v && v !== "/dev/null") wrapperOutputs.push(v);
					t = sliceTokens(t, 1);
					continue;
				}
				if (t[0] === "-c" && t[1] !== undefined) {
					envChdirs.push(t[1]);
					t = sliceTokens(t, 2);
					continue;
				}
				if (t[0] === "-E" && t[1] !== undefined) {
					assigns.push(t[1]);
					t = sliceTokens(t, 2);
					continue;
				}
				if (t[0].startsWith("-E") && t[0].length > 2) {
					assigns.push(t[0].slice(2));
					t = sliceTokens(t, 1);
					continue;
				}
			}
			if (w === "start-stop-daemon") {
				let execBin = "";
				let startasBin = "";
				let tail = [];
				let k = 0;
				while (k < t.length) {
					const fl = t[k];
					if (fl === "--") { tail = sliceTokens(t, k + 1); break; }
					if (fl === "--exec" && k + 1 < t.length) { execBin = t[k + 1]; k += 2; continue; }
					if (fl.startsWith("--exec=")) { execBin = fl.slice("--exec=".length); k++; continue; }
					if (fl === "--startas" && k + 1 < t.length) { startasBin = t[k + 1]; k += 2; continue; }
					if (fl.startsWith("--startas=")) { startasBin = fl.slice("--startas=".length); k++; continue; }
					if (fl === "--chdir" && k + 1 < t.length) { envChdirs.push(t[k + 1]); k += 2; continue; }
					if (fl.startsWith("--chdir=")) { envChdirs.push(fl.slice("--chdir=".length)); k++; continue; }
					if (VALUE_OPTS["start-stop-daemon"].test(fl) && fl.startsWith("--") && k + 1 < t.length) { k += 2; continue; }
					if (fl.startsWith("--")) { k++; continue; }
					if (fl.startsWith("-") && fl.length > 1) {
						let advance = 1;
						for (let j = 1; j < fl.length; j++) {
							const ch = fl[j];
							if (ch === "x") {
								if (j + 1 < fl.length) execBin = fl.slice(j + 1);
								else if (k + 1 < t.length) { execBin = t[k + 1]; advance = 2; }
								break;
							}
							if (ch === "a") {
								if (j + 1 < fl.length) startasBin = fl.slice(j + 1);
								else if (k + 1 < t.length) { startasBin = t[k + 1]; advance = 2; }
								break;
							}
							if (ch === "d") {
								if (j + 1 < fl.length) envChdirs.push(fl.slice(j + 1));
								else if (k + 1 < t.length) { envChdirs.push(t[k + 1]); advance = 2; }
								break;
							}
							if (/[pnugcrNPIkOsR]/.test(ch)) {
								if (j + 1 >= fl.length && k + 1 < t.length) advance = 2;
								break;
							}
						}
						k += advance;
						continue;
					}
					k++;
				}
				const primaryBin = startasBin || execBin;
				if (execBin && startasBin && execBin !== startasBin) {
					out.push(...withOuterIo(nested([execBin, ...tail].map(quoteArg).join(" "), depth, assigns)));
				}
				t = primaryBin ? concatTokens([primaryBin], tail) : tail;
				break;
			}
			if (w === "sudo") {
				const fl = t[0];
				if ((fl === "-D" || fl === "--chdir") && t[1] !== undefined) {
					envChdirs.push(t[1]);
					t = sliceTokens(t, 2);
					continue;
				}
				if (fl.startsWith("--chdir=")) {
					envChdirs.push(fl.slice(8));
					t = sliceTokens(t, 1);
					continue;
				}
				if (/^--(?:chroot|command-timeout|role|type|close-from|host|user|other-user|group|prompt)$/.test(fl)) {
					t = sliceTokens(t, t[1] !== undefined ? 2 : 1);
					continue;
				}
				if (/^--(?:chroot|command-timeout|role|type|close-from|host|user|other-user|group|prompt)=/.test(fl)) {
					t = sliceTokens(t, 1);
					continue;
				}
				if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
					let advance = 1;
					for (let j = 1; j < fl.length; j++) {
						const ch = fl[j];
						if (ch === "D") {
							if (j + 1 < fl.length) {
								envChdirs.push(fl.slice(j + 1));
							} else if (t[1] !== undefined) {
								envChdirs.push(t[1]);
								advance = 2;
							}
							break;
						}
						if ("RTtChruUgp".includes(ch)) {
							if (j + 1 >= fl.length && t[1] !== undefined) advance = 2;
							break;
						}
					}
					t = sliceTokens(t, advance);
					continue;
				}
			}
			if (w === "doas") {
				const fl = t[0];
				if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
					let advance = 1;
					for (let j = 1; j < fl.length; j++) {
						const ch = fl[j];
						if (ch === "u" || ch === "C") {
							if (j + 1 >= fl.length && t[1] !== undefined) advance = 2;
							break;
						}
					}
					t = sliceTokens(t, advance);
					continue;
				}
			}
			if (w === "env") {
				if (t[0] === "-C" || t[0] === "--chdir") {
					if (t[1] !== undefined) envChdirs.push(t[1]);
					t = sliceTokens(t, 2);
					continue;
				}
				if (t[0].startsWith("-C") && t[0].length > 2) {
					envChdirs.push(t[0].slice(2));
					t = sliceTokens(t, 1);
					continue;
				}
				if (t[0].startsWith("--chdir=")) {
					envChdirs.push(t[0].slice(8));
					t = sliceTokens(t, 1);
					continue;
				}
				const envSplitMatch = t[0].match(/^(?:-[A-Za-z0]*S(.*)|--split-string(?:=(.*))?)$/);
				if (envSplitMatch) {
					const inline = envSplitMatch[1] || envSplitMatch[2] || "";
					const str = inline ? `${inline} ${t.slice(1).join(" ")}`.trim() : t.slice(1).join(" ");
					return [...out, ...withOuterIo(nested(str, depth, assigns))];
				}
			}
			t = sliceTokens(t, VALUE_OPTS[w] && VALUE_OPTS[w].test(t[0]) ? 2 : 1);
		}
		// timeout's first positional argument is always DURATION. It may be a variable or
		// another non-numeric value; treating it as argv[0] hides the real command.
		if (w === "timeout" && t.length) t = sliceTokens(t, 1);
		if (w === "chrt") {
			if (chrtPidMode) return out;
			if (t.length && /^-?\d+$/.test(String(t[0] || ""))) t = sliceTokens(t, 1); // positional priority
		}
		if (w === "taskset") {
			if (tasksetPidMode) return out;
			if (!tasksetCpuList && t.length) t = sliceTokens(t, 1); // positional hex CPU mask
		}
		if (w === "flock" && t.length) {
			t = sliceTokens(t, 1); // lock file or fd
			while (t.length && t[0].startsWith("-")) {
				const flockShortC2 = t[0].match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (flockShortC2 || /^--command(?:=|$)/.test(t[0])) {
					const cmdStr = flockShortC2 ? (flockShortC2[1] || t[1]) : (t[0].includes("=") ? t[0].slice(t[0].indexOf("=") + 1) : t[1]);
					const restAfter = (flockShortC2 && flockShortC2[1]) || t[0].includes("=") ? t.slice(1) : t.slice(2);
					return [...out, ...withOuterIo(nested(restAfter.length ? `${cmdStr} ${restAfter.map(quoteArg).join(" ")}` : cmdStr, depth, assigns))];
				}
				t = sliceTokens(t, VALUE_OPTS.flock.test(t[0]) ? 2 : 1);
			}
		}
		if (w === "env") {
			while (t.length && ASSIGN.test(t[0])) { assigns.push(t[0]); t = sliceTokens(t, 1); }
			// An unexpanded variable after env may be either an assignment or the program.
			// Keep it opaque; guessing would let the wrapper hide a command.
			envProgramVariable = ENV_PROGRAM_VARIABLE.test(t[0] || "");
		}
	}
	if (t.length === 0) return out;
	if (moved.length) t = concatTokens(t, Object.assign(moved.slice(), { redirOpQuoted: movedQ.slice() }));
	out.push({ argv: t, assigns, piped, heredocs, heredocFds, ...(envChdirs.length ? { envChdirs } : {}), ...(wrapperOutputs.length ? { wrapperOutputs } : {}), ...(envProgramVariable ? { envProgramVariable: true } : {}) });
	const head = path.basename(t[0]);
	const rest = t.slice(1);
	if (SHELLS.test(t[0])) {
		const c = shellInvocation(t).command;
		if (c >= 0) out.push(...nested(t[c], depth, assigns));
	} else if (head === "eval") {
		const evalArgs = rest[0] === "--" ? rest.slice(1) : rest;
		out.push(...nested(evalArgs.join(" "), depth, assigns, true));
	} else if (head === "su" || head === "script" || head === "runuser") {
		const scriptValOpts = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);
		let sawScriptCommand = false;
		for (let k = 0; k < rest.length; k++) {
			const a = rest[k];
			if (a === "--") {
				if (head === "script") break;
				if (k + 1 < rest.length && !rest[k + 1].startsWith("-")) {
					out.push(...nested(rest.slice(k + 1).map(quoteArg).join(" "), depth, assigns));
					break;
				}
				continue;
			}
			if (head === "script") {
				if (a === "-t" || a === "--timing") continue;
				if (scriptValOpts.has(a)) { k++; continue; }
				if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(a)) continue;
				if (a === "--command") {
					if (k + 1 < rest.length) {
						const cmdStr = rest[++k];
						if (cmdStr) {
							sawScriptCommand = true;
							out.push(...nested(cmdStr, depth, assigns));
						}
					}
					continue;
				}
				if (a.startsWith("--command=")) {
					const cmdStr = a.slice("--command=".length);
					if (cmdStr) {
						sawScriptCommand = true;
						out.push(...nested(cmdStr, depth, assigns));
					}
					continue;
				}
				if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
					for (let pos = 1; pos < a.length; pos++) {
						const ch = a[pos];
						if (ch === "c") {
							const attached = a.slice(pos + 1);
							const cmdStr = attached || (k + 1 < rest.length ? rest[++k] : "");
							if (cmdStr) {
								sawScriptCommand = true;
								out.push(...nested(cmdStr, depth, assigns));
							}
							break;
						}
						if (ch === "t") break;
						if ("oOBTEIm".includes(ch)) {
							if (pos + 1 >= a.length) k++;
							break;
						}
					}
				}
				continue;
			}
			if (a.startsWith("--command=") || a.startsWith("--session-command=")) {
				out.push(...nested(a.slice(a.indexOf("=") + 1), depth, assigns));
				break;
			}
			if (a === "--command" || a === "--session-command") {
				if (rest[k + 1] !== undefined) out.push(...nested(rest[k + 1], depth, assigns));
				break;
			}
			const shortC = a.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
			if (shortC) {
				const cmdStr = shortC[1] || rest[k + 1];
				if (cmdStr !== undefined) out.push(...nested(cmdStr, depth, assigns));
				break;
			}
			if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(a)) {
				k++;
			}
		}
		if (head === "script" && !sawScriptCommand) {
			for (let k = 0; k < rest.length; k++) {
				const a = rest[k];
				if (/^\d*<<<$/.test(a) && rest[k + 1] !== undefined) {
					out.push(...nested(rest[++k], depth, assigns));
				} else {
					const glued = a.match(/^\d*<<<([\s\S]+)$/);
					if (glued) out.push(...nested(glued[1], depth, assigns));
				}
			}
			for (const hd of heredocs) {
				if (typeof hd === "string" && hd.trim()) out.push(...nested(hd, depth, assigns));
			}
		}
	} else if (head === "at" || head === "batch") {
		for (let k = 0; k < rest.length; k++) {
			const a = rest[k];
			if (/^\d*<<<$/.test(a) && rest[k + 1] !== undefined) {
				out.push(...nested(rest[++k], depth, assigns));
			} else {
				const glued = a.match(/^\d*<<<([\s\S]+)$/);
				if (glued) out.push(...nested(glued[1], depth, assigns));
			}
		}
		for (const hd of heredocs) {
			if (typeof hd === "string" && hd.trim()) out.push(...nested(hd, depth, assigns));
		}
	} else if (head === "tmux") {
		// tmux 는 명령 뒤의 위치 인자를 셸 명령으로 돌린다(설계 검수 20회차 1번). 어느 옵션이 값을 받는지 짐작하지 않는다(21회차 2번).
		// 마지막 위치 인자는 셸 명령 글로, 옵션이 아닌 낱말에서 시작하는 뒤쪽 낱말들은 모두 argv 로 읽는다. 짐작으로 만든 절(guess)은
		// 에이전트·운영 관문만 보고, 섞인 절 규칙과 쓰기 판단에는 넣지 않는다(세션 이름 같은 값이 명령 자리에 오기 때문).
		let i = 0;
		while (i < rest.length && rest[i].startsWith("-")) {
			if (rest[i] === "-c" && rest[i + 1] !== undefined) out.push(...nested(rest[i + 1], depth, assigns));
			i += /^-[cfLST]$/.test(rest[i]) ? 2 : 1;
		}
		const paneNested = (text, d, a) => nested(PANE_DIR + text, d, a);
		// tmux 는 ; 로 여러 명령을 한 번에 받는다(new-session … \; send-keys …). 조각마다 따로 읽는다(설계 검수 26회차 2번).
		const segs = [[]];
		for (const w of rest.slice(i)) {
			if (w === ";" || w === "\\;") segs.push([]);
			else if (/[^\\];$/.test(w)) { segs[segs.length - 1].push(w.slice(0, -1)); segs.push([]); }
			else segs[segs.length - 1].push(w);
		}
		// tmux 는 모호하지 않은 앞머리(new-w, send-k)도 명령 이름으로 받는다.
		const TMUX_FULL = ["new-session", "new-window", "split-window", "respawn-pane", "respawn-window", "run-shell", "display-popup", "send-keys", "if-shell", "pipe-pane"];
		for (const seg of segs) {
			const full = seg[0] && seg[0].length >= 3 && !/^(?:new|neww|splitw|respawnp|respawnw|run|popup|send|if|pipep)$/.test(seg[0]) ? TMUX_FULL.filter((x) => x.startsWith(seg[0])) : [];
			if (full.length === 1) seg[0] = full[0];
			if (!/^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw|run-shell|run|display-popup|popup|send-keys|send|if-shell|if|pipe-pane|pipep)$/.test(seg[0] || "")) continue;
			let words = seg.slice(1);
			if (/^(?:send-keys|send)$/.test(seg[0])) {
				// 치는 글은 줄 끝 키(Enter, C-m, C-j, KPEnter)마다 한 줄씩 셸이 돌린다. -t·-T·-N 값은 글이 아니다(설계 검수 25회차 2번).
				// tmux 는 낱말들을 빈칸 없이 이어 친다. Space 키는 빈칸이다. -l 이면 키 이름도 글자 그대로다.
				// getopt 처럼 읽는다. 옵션은 첫 글 낱말 앞에만 오고, -- 는 옵션 끝이며, 값을 받는 글자(t, T, N, c)는 같은 낱말의 나머지나 다음 낱말을 값으로 받는다(설계 검수 26회차 1번).
				let literal = false;
				let k = 0;
				while (k < words.length) {
					const a = words[k];
					if (a === "--") { k++; break; }
					if (!/^-[A-Za-z]/.test(a)) break;
					for (let q = 1; q < a.length; q++) {
						if (a[q] === "l") literal = true;
						if (/[tTNc]/.test(a[q])) { if (q === a.length - 1) k++; break; }
					}
					k++;
				}
				const lines = [];
				let line = "";
				for (; k < words.length; k++) {
					const a = words[k];
					if (!literal && /^(?:enter|c-m|c-j|kpenter|\^m|\^j)$/i.test(a)) { lines.push(line); line = ""; continue; }
					if (!literal && /^space$/i.test(a)) { line += " "; continue; }
					if (!literal && /^(?:C-\S|M-\S|Escape|Tab|BSpace|KP\w+|F\d+|Up|Down|Left|Right|Home|End|PageUp|PageDown|PPage|NPage|Insert|Delete|DC|IC|BTab)$/i.test(a)) continue;
					line += a;
				}
				lines.push(line);
				for (const l of lines.flatMap((x) => x.split("\n"))) if (l.trim()) out.push(...paneNested(l, depth, assigns).map((x) => ({ ...x, guess: true })));
				words = [];
			}
			// 새 창·분할의 시작 디렉터리(-c dir)는 그 명령 글 앞의 cd 로 읽는다(설계 검수 22회차 2번).
			const cdir = /^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw)$/.test(seg[0]) ? words.findIndex((a, k) => a === "-c" && k + 1 < words.length - 1) : -1;
			// 이미 있는 창에 치는 글(send-keys)과 -c 없는 respawn, #{…} 형식의 -c 는 그 창의 디렉터리에서 돈다. 훅은 그 디렉터리를 모른다(설계 검수 24회차 3번).
			const paneRun = /^(?:send-keys|send|respawn-pane|respawnp|respawn-window|respawnw)$/.test(seg[0]);
			const startDir = cdir >= 0 && !words[cdir + 1].includes("#{") ? `cd '${words[cdir + 1].replace(/'/g, `'\\''`)}' && ` : cdir >= 0 || paneRun ? PANE_DIR : "";
			for (let j = 0; j < words.length; j++) {
				if (words[j].startsWith("-")) continue;
				// 마지막 낱말이 빈칸을 품은 셸 명령 글이면 짐작이 아니다. 쓰고 곧바로 실행하기, 섞인 절 규칙을 그대로 받는다(설계 검수 22회차 1번).
				// 한 낱말뿐인 마지막 값(세션 이름일 수 있음)만 짐작으로 둔다.
				if (j === words.length - 1) out.push(...nested(startDir + words[j], depth, assigns).map((x) => (/\s/.test(words[j].trim()) && !paneProbe(x.argv) ? x : { ...x, guess: true })));
				// 여러 낱말로 준 명령도 시작 디렉터리에서 돈다(설계 검수 23회차 2번: tmux new -c 작업트리 bash run.sh).
				else if (startDir) out.push(...nested(startDir + words.slice(j).map(tmuxQuote).join(" "), depth, assigns).map((x) => ({ ...x, guess: true })));
				else out.push(...expandClause(words.slice(j), depth + 1, assigns).map((x) => ({ ...x, guess: true })));
			}
		}
	} else if (head === "watch") {
		// watch without -x/--exec joins all positional tokens with spaces and passes them to `sh -c`.
		let i = 0;
		let watchExec = false;
		while (i < rest.length && rest[i].startsWith("-")) {
			if (rest[i] === "--") { i++; break; }
			if (rest[i] === "-x" || rest[i] === "--exec" || /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(rest[i])) {
				watchExec = true;
				i++;
				continue;
			}
			i += /^(?:-n|--interval|-q|--equexit)$/.test(rest[i]) ? 2 : 1;
		}
		const cmdTokens = rest.slice(i);
		if (cmdTokens.length > 0) {
			if (!watchExec) {
				out.push(...nested(cmdTokens.join(" "), depth, assigns));
				if (cmdTokens.length > 1) {
					out.push(...expandClause(cmdTokens, depth + 1, assigns));
				}
			} else {
				out.push(...expandClause(cmdTokens, depth + 1, assigns));
			}
		}
	} else if (head === "screen") {
		let i = 0;
		while (i < rest.length && rest[i].startsWith("-")) {
			if (rest[i] === "--") { i++; break; }
			i += (rest[i] === "-Logfile" || /^-(?!-)[A-Za-z]*[SctehsTpX]$/.test(rest[i])) ? 2 : 1;
		}
		if (i < rest.length) out.push(...expandClause(rest.slice(i), depth + 1, assigns));
	} else if (head === "find") {
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === "-exec" || rest[i] === "-execdir" || rest[i] === "-ok" || rest[i] === "-okdir") {
				const endIdx = rest.findIndex((tok, idx) => idx > i && (tok === ";" || tok === "\\;" || tok === "+"));
				const execArgv = rest.slice(i + 1, endIdx >= 0 ? endIdx : rest.length);
				if (execArgv.length) out.push(...expandClause(execArgv, depth + 1, assigns));
				if (endIdx >= 0) i = endIdx;
			}
		}
	}
	return out;
}

/**
 * The program a shell reads from stdin (design review round 11 hole 2: "bash <<'EOF'", "bash -s < f.sh",
 * "cat f.sh | bash" hid a deploy or agent run). undefined = the shell does not read a program from stdin
 * here (it runs -c text or a script file, or has no stdin source); null = it does, but the hook cannot read it.
 */
const READ_SUB = /^(?:\$\(\s*(?:cat\s+([^\s()<>|;&$`'"]+)|<\s*([^\s()<>|;&$`'"]+))\s*\)|`\s*cat\s+([^\s()<>|;&$`'"]+)\s*`|<\(\s*cat\s+([^\s()<>|;&$`'"]+)\s*\))$/;

function extractReadSubFile(word) {
	if (typeof word !== "string") return null;
	const m = word.match(READ_SUB);
	if (m) return { file: m[1] || m[2] || m[3] || m[4], isProcSub: word.startsWith("<(") };
	const proc = word.match(/^<\(\s*(?:cat(?:\s+--)?|<)\s+(?:'([^'$`\n]+)'|"([^"$`\n]+)"|([^\s()<>|;&$`'"]+))\s*\)$/);
	if (proc) return { file: proc[1] || proc[2] || proc[3], isProcSub: true };
	return null;
}

function readLocal(file, dir) {
	if (!file || /[$`*?]/.test(file)) return null;
	try {
		const p = path.resolve(dir || "/", file.replace(/^~(?=\/|$)/, require("os").homedir()));
		return readCachedText(p, 1024 * 1024, true);
	} catch {
		return null;
	}
}

function readInputFileWord(rawTarget, dir, root = "", dirKnown = true, written = null) {
	const sub = extractReadSubFile(rawTarget);
	if (sub) {
		const resolvedSub = resolvePathWord(sub.file, dir, root, dirKnown);
		if (!resolvedSub) return { ok: false, resolved: null, target: sub.file, reason: "unresolved-proc-sub" };
		return readInputFileWord(resolvedSub, "/", root, true, written);
	}
	if (!rawTarget || /^(?:\$\(|\`|<\(|>\()/.test(rawTarget) || /[*?]/.test(rawTarget)) {
		return { ok: false, resolved: null, target: rawTarget || "", reason: "dynamic-redirect" };
	}
	const resolved = resolvePathWord(rawTarget, dir, root, dirKnown);
	if (!resolved) return { ok: false, resolved: null, target: rawTarget, reason: "unresolved-redirect" };
	const fdSpec = fdStdinSpec(resolved, "/", root, true);
	if (fdSpec) return { ok: false, resolved, fdSpec, target: resolved, reason: "fd-target" };
	if (written && written.has(resolved)) {
		const val = written.get(resolved);
		if (val === null) return { ok: false, resolved, target: resolved, reason: "unknown-written-file" };
		return { ok: true, resolved, text: val };
	}
	const text = readLocal(resolved, "/");
	if (text === null) return { ok: false, resolved, target: resolved, reason: "unreadable-file" };
	return { ok: true, resolved, text };
}

function unescapeSimpleEscapes(s) {
	return s.replace(/\\(n|t|\\)/g, (_, k) => (k === "n" ? "\n" : k === "t" ? "\t" : "\\"));
}

const UNSAFE_PIPE_ESCAPE = /\\(?:x[0-9a-fA-F]|[0-7]{1,3}|u[0-9a-fA-F]|U[0-9a-fA-F]|c)/;

function formatPrintfPipe(args) {
	if (!args.length) return null;
	let i = 0;
	while (i < args.length && args[i] === "--") { i++; break; }
	if (args[i] === "-v" || /^-[a-zA-Z]*v/.test(args[i] || "")) return null;
	const fmt = args[i];
	if (fmt === undefined) return null;
	const rest = args.slice(i + 1);
	if (UNSAFE_PIPE_ESCAPE.test(fmt)) return null;
	// %s·%b·%% 와 단순 \n·\t 외의 형식 지정자나 이스케이프는 안전하게 복원할 수 없으므로 fail-closed 처리한다.
	const stripped = fmt.replace(/%%/g, "").replace(/%[sb]/g, "");
	if (/%/.test(stripped)) return null;
	const tokens = fmt.match(/%%|%[sb]|[^%]+/g) || [""];
	const specCount = tokens.filter((t) => t === "%s" || t === "%b").length;
	if (specCount === 0) return rest.length ? null : unescapeSimpleEscapes(fmt.replace(/%%/g, "%"));
	let argIdx = 0;
	const parts = [];
	for (let cycle = 0; cycle < 8; cycle++) {
		for (const tok of tokens) {
			if (tok === "%%") { parts.push("%"); continue; }
			if (tok === "%s") { parts.push(argIdx < rest.length ? rest[argIdx++] : ""); continue; }
			if (tok === "%b") {
				const v = argIdx < rest.length ? rest[argIdx++] : "";
				if (UNSAFE_PIPE_ESCAPE.test(v)) return null;
				parts.push(unescapeSimpleEscapes(v));
				continue;
			}
			parts.push(unescapeSimpleEscapes(tok));
		}
		if (argIdx >= rest.length) break;
		if (cycle === 7) return null;
	}
	return parts.join("");
}

function formatCatOrPrintPipe(prev, root, written) {
	if (!prev || !Array.isArray(prev.argv) || !prev.argv.length) {
		return { program: null, sourceFiles: [], reason: "unknown-pipe-producer" };
	}
	const head = path.basename(prev.argv[0]);
	const args = sliceTokens(prev.argv, 1);
	if (head === "cat") {
		const files = [];
		let readsStdin = false;
		let dashDash = false;
		for (let i = 0; i < args.length; i++) {
			const span = redirectSpan(args, i);
			if (span) {
				const m = args[i].match(/^(\d+|&)?(<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)(.*)$/);
				const op = m && m[2];
				const rhs = span === 2 ? args[i + 1] : (m ? m[3] : "");
				if (op && /^(?:>|>>|>\||>&)$/.test(op) && (m[1] === "2" || rhs === "/dev/null" || /^&?\d+-?$/.test(rhs))) {
					i += span - 1; continue;
				}
				if (op === "<" && (!m[1] || m[1] === "0")) {
					files.push({ kind: "file", word: rhs }); i += span - 1; continue;
				}
				if (op === "<<<" && (!m[1] || m[1] === "0")) {
					files.push({ kind: "inline", text: rhs }); i += span - 1; continue;
				}
				return { program: null, sourceFiles: [], reason: "unverified-cat-redirect" };
			}
			if (!dashDash && args[i] === "--") { dashDash = true; continue; }
			if (!dashDash && args[i] === "-") { readsStdin = true; files.push({ kind: "stdin" }); continue; }
			if (!dashDash && args[i].startsWith("-")) return { program: null, sourceFiles: [], reason: `unsupported-cat-flag:${args[i]}` };
			files.push({ kind: "file", word: args[i] });
		}
		if (!files.length) {
			if (Array.isArray(prev.pipedStdinBodies) && prev.pipedStdinBodies.length > 0) {
				return { program: prev.pipedStdinBodies.join("\n"), sourceFiles: prev.pipedSourceFiles || [] };
			}
			return { program: null, sourceFiles: [], reason: "cat-without-files" };
		}
		const parts = [];
		const sourceFiles = [];
		for (const item of files) {
			if (item.kind === "inline") {
				parts.push(item.text);
				continue;
			}
			if (item.kind === "stdin") {
				if (Array.isArray(prev.pipedStdinBodies) && prev.pipedStdinBodies.length > 0) {
					parts.push(prev.pipedStdinBodies.join("\n"));
					if (Array.isArray(prev.pipedSourceFiles)) sourceFiles.push(...prev.pipedSourceFiles);
					continue;
				}
				return { program: null, sourceFiles, reason: "cat-stdin-unknown" };
			}
			const res = readInputFileWord(item.word, prev.dir, root, prev.dirKnown !== false, written);
			if (res.resolved) sourceFiles.push(res.resolved);
			if (!res.ok) return { program: null, sourceFiles, unresolvedTarget: res.target, reason: res.reason };
			parts.push(res.text);
		}
		return { program: parts.join("\n"), sourceFiles };
	}
	if (head === "echo" || head === "printf") {
		const cleanArgs = [];
		for (let i = 0; i < args.length; i++) {
			const span = redirectSpan(args, i);
			if (span) {
				const m = args[i].match(/^(\d+|&)?(<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)(.*)$/);
				const rhs = span === 2 ? args[i + 1] : (m ? m[3] : "");
				if (m && /^(?:>|>>|>\||>&)$/.test(m[2]) && (m[1] === "2" || rhs === "/dev/null" || /^&?\d+-?$/.test(rhs))) {
					i += span - 1; continue;
				}
				return { program: null, sourceFiles: [], reason: "unverified-print-redirect" };
			}
			cleanArgs.push(args[i]);
		}
		if (head === "echo") {
			let interpret = false;
			const words = [];
			let stopFlags = false;
			for (const a of cleanArgs) {
				if (!stopFlags && /^-[neE]+$/.test(a)) { if (a.includes("e")) interpret = true; continue; }
				stopFlags = true;
				words.push(a);
			}
			const joined = words.join(" ");
			if (interpret && UNSAFE_PIPE_ESCAPE.test(joined)) return { program: null, sourceFiles: [], reason: "unsafe-echo-escape" };
			return { program: joined.replace(/\\n/g, "\n"), sourceFiles: [] };
		}
		const formatted = formatPrintfPipe(cleanArgs);
		return formatted === null ? { program: null, sourceFiles: [], reason: "unverified-printf" } : { program: formatted, sourceFiles: [] };
	}
	if (PASSTHROUGH_PIPE_FILTERS.has(head) && Array.isArray(prev.pipedStdinBodies) && prev.pipedStdinBodies.length > 0) {
		return { program: prev.pipedStdinBodies.join("\n"), sourceFiles: prev.pipedSourceFiles || [] };
	}
	return { program: null, sourceFiles: [], reason: `unverified-pipe:${head}` };
}

const PASSTHROUGH_PIPE_FILTERS = new Set(["cat", "tee", "pv"]);

function scriptHasCommandOption(argv) {
	if (!Array.isArray(argv) || argv.length < 2) return false;
	const scriptValOpts = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);
	for (let k = 1; k < argv.length; k++) {
		const a = String(argv[k] || "");
		if (a === "--") break;
		if (!a.startsWith("-") || a === "-") continue;
		if (a === "-t" || a === "--timing") continue;
		if (scriptValOpts.has(a)) { k++; continue; }
		if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(a)) continue;
		if (a === "--command") {
			if (k + 1 < argv.length && argv[k + 1]) return true;
			continue;
		}
		if (a.startsWith("--command=")) {
			if (a.slice("--command=".length)) return true;
			continue;
		}
		if (!a.startsWith("--") && a.length > 1) {
			for (let pos = 1; pos < a.length; pos++) {
				const ch = a[pos];
				if (ch === "c") {
					const attached = a.slice(pos + 1);
					if (attached || (k + 1 < argv.length && argv[k + 1])) return true;
					break;
				}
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

/** 셸 또는 source 가 표준입력·파일 설명자에서 읽을 프로그램 글과 원본 파일 경로를 구한다. */
function stdinProgramInfo(e, prev, dir, root = "", dirKnown = true, written = null, stFds = null) {
	const argv = Array.isArray(e?.argv) ? e.argv : [];
	if (!argv.length) return { program: undefined, sourceFiles: [] };
	const head = path.basename(argv[0] || "");
	const isShell = SHELLS.test(argv[0]);
	const isSource = head === "source" || head === ".";
	const isScript = head === "script" && !scriptHasCommandOption(argv);
	if (!isShell && !isSource && !isScript) return { program: undefined, sourceFiles: [] };

	let targetFd = 0;
	let explicitRequired = false;
	let fdToken = argv[0];
	if (isShell) {
		const inv = shellInvocation(argv, { dir, root, dirKnown });
		if (inv.command >= 0 || inv.script >= 0 || inv.noexec) return { program: undefined, sourceFiles: [] };
		targetFd = inv.stdinFd ?? 0;
		explicitRequired = !!inv.readsStdin;
		if (inv.fdToken) fdToken = inv.fdToken;
	} else if (isSource) {
		const idx = sourceTargetIndex(argv);
		const spec = idx >= 0 ? fdStdinSpec(argv[idx], dir, root, dirKnown) : null;
		if (!spec) return { program: undefined, sourceFiles: [] };
		targetFd = spec.fd;
		explicitRequired = true;
		fdToken = spec.token;
	}

	const rest = sliceTokens(argv, 1);
	const heredocs = Array.isArray(e.heredocs) ? e.heredocs : [];
	const heredocFds = Array.isArray(e.heredocFds) && e.heredocFds.length === heredocs.length ? e.heredocFds : heredocs.map(() => 0);
	const hdByFd = new Map();
	for (let hi = 0; hi < heredocs.length; hi++) {
		const fd = heredocFds[hi] ?? 0;
		if (!hdByFd.has(fd)) hdByFd.set(fd, []);
		hdByFd.get(fd).push(heredocs[hi]);
	}

	// 절 안의 리다이렉션을 왼->오른쪽 순서로 스캔(같은 FD 는 마지막 리다이렉션이 이긴다).
	const lastInputByFd = new Map();
	for (let i = 0; i < rest.length; i++) {
		const span = redirectSpan(rest, i);
		if (!span) continue;
		const m = rest[i].match(/^(\d+|&)?(<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)(.*)$/);
		if (m) {
			const rfd = /^\d+$/.test(m[1] || "") ? Number(m[1]) : 0;
			const op = m[2];
			const rhs = span === 2 ? (rest[i + 1] ?? "") : m[3];
			if (op === "<<" || op === "<<-") {
				const q = hdByFd.get(rfd);
				lastInputByFd.set(rfd, { kind: "heredoc", body: q && q.length ? q.shift() : (heredocs.length === 1 && rfd === 0 ? heredocs[0] : null) });
			} else if (op === "<<<") {
				lastInputByFd.set(rfd, { kind: "herestring", body: rhs, rawEmpty: span === 2 && rest[i + 1] === undefined });
			} else if (op === "<" || op === "<>") {
				lastInputByFd.set(rfd, { kind: "redirect", rhs });
			} else if (op === "<&") {
				lastInputByFd.set(rfd, { kind: "dup", target: rhs });
			}
		}
		i += span - 1;
	}
	// moved 등으로 heredoc 토큰이 유실되었으나 heredocs가 해당 FD에 남아 있으면 보전한다.
	for (const [hfd, list] of hdByFd.entries()) {
		if (!lastInputByFd.has(hfd) && list.length) lastInputByFd.set(hfd, { kind: "heredoc", body: list[list.length - 1] });
	}

	const resolveFd = (fd, requiredHere, seenFds) => {
		if (seenFds.has(fd)) return { program: null, sourceFiles: [], reason: "cyclic-fd" };
		seenFds.add(fd);
		const redir = lastInputByFd.get(fd);
		if (redir) {
			if (redir.kind === "heredoc") {
				return redir.body === null ? { program: null, sourceFiles: [], reason: "missing-heredoc" } : { program: redir.body, sourceFiles: [] };
			}
			if (redir.kind === "herestring") {
				return redir.rawEmpty ? { program: null, sourceFiles: [], reason: "empty-herestring" } : { program: redir.body, sourceFiles: [] };
			}
			if (redir.kind === "dup") {
				if (redir.target === "-") return { program: null, sourceFiles: [], reason: "closed-fd" };
				if (/^\d+$/.test(redir.target)) return resolveFd(Number(redir.target), true, seenFds);
				return { program: null, sourceFiles: [], reason: `unknown-dup-fd:${redir.target}` };
			}
			if (redir.kind === "redirect") {
				const res = readInputFileWord(redir.rhs, dir, root, dirKnown, written);
				if (res.fdSpec) {
					if (res.fdSpec.fd !== fd) return resolveFd(res.fdSpec.fd, true, seenFds);
					return { program: null, sourceFiles: [], unresolvedTarget: res.target, reason: "self-fd-redirect" };
				}
				if (!res.ok) return { program: null, sourceFiles: res.resolved ? [res.resolved] : [], unresolvedTarget: res.target, reason: res.reason };
				return { program: res.text, sourceFiles: res.resolved ? [res.resolved] : [] };
			}
		}
		if (fd === 0 && e.piped) return formatCatOrPrintPipe(prev, root, written);
		if (stFds && stFds.has(fd)) return stFds.get(fd);
		if (requiredHere || fd > 0) return { program: null, sourceFiles: [], unresolvedTarget: fdToken, reason: `unbacked-stdin:${fdToken}` };
		return { program: undefined, sourceFiles: [] };
	};

	return resolveFd(targetFd, explicitRequired, new Set());
}

function stdinProgram(e, prev, dir, root = "", dirKnown = true, written = null, stFds = null) {
	return stdinProgramInfo(e, prev, dir, root, dirKnown, written, stFds).program;
}

function quoteArg(a) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

/**
 * 이 명령 안에서 변수 name 에 준 값들(값 안의 변수도 푼 것). undefined = 이 명령에서 정한 적 없음(프로필 환경의 $HOME 등),
 * null = 훅이 값을 알 수 없음. 변수 이름이 낱말 하나로 서 있는 곳(대입, read·for·export·local 등의 대상)만 센다.
 * "-E", "/S/", "x.PY" 는 변수가 아니다.
 */
/**
 * 글 안의 대입 자리마다 준 값(이름 → 값 목록). 글마다 한 번만 훑는다. 변수마다 스크립트 전체를 다시 훑어
 * 큰 스크립트에서 훅이 수십 초 걸렸다(구현 검수 2번). 돌려준 값은 읽기만 한다.
 */
function assignmentsOf(root) {
	const assigned = analysisCache?.assigned;
	if (assigned?.has(root)) return assigned.get(root);
	const map = new Map();
	const walk = (text, level) => {
		for (const c of shellClauses(text)) {
			// 대입 자리: 절 앞머리, export·local·declare·readonly·typeset·env 의 인자. 다른 인자의 "NAME=…" 은 글이다.
			let i = 0;
			while (i < c.length && RESERVED_LEAD.has(c[i])) i++;
			const at = (t) => {
				const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(t);
				if (!m) return;
				if (!map.has(m[1])) map.set(m[1], []);
				map.get(m[1]).push(t.slice(m[0].length));
			};
			while (i < c.length && ASSIGN.test(c[i])) at(c[i++]);
			if (/^(?:export|local|declare|readonly|typeset|env)$/.test(c[i] || "")) for (const t of c.slice(i + 1)) at(t);
			for (const t of c) if (level < 3 && /\s/.test(t)) walk(t, level + 1); // bash -c '…' 처럼 글로 넘긴 명령 안의 대입
			if (level < 3) for (const h of [...(c.subs || []), ...(c.heredocs || [])]) walk(h, level + 1); // $(…)·bash <<EOF 본문 안의 대입
		}
	};
	walk(root, 0);
	if (assigned) assigned.set(root, map);
	return map;
}
// This computation depends only on source text, variable name and expansion
// depth. The guard resolves the same words repeatedly while inspecting files.
let literalValuesCache = null;
let analysisCache = null;
function withLiteralValuesCache(fn) {
	if (literalValuesCache) return fn();
	literalValuesCache = new Map();
	analysisCache = { files: new Map(), clauses: new Map(), assigned: new Map() };
	try { return fn(); } finally { literalValuesCache = null; analysisCache = null; }
}

// A cache exists only inside the outermost synchronous analysis.  Stat on each
// access so replacements and ordinary edits receive a different identity.
function readCachedText(file, maxSize = Infinity, regularOnly = true) {
	const fs = require("fs");
	const st = fs.statSync(file);
	if (st.size > maxSize || (regularOnly && !st.isFile())) return null;
	if (!st.isFile()) return fs.readFileSync(file, "utf8");
	if (!analysisCache) return fs.readFileSync(file, "utf8");
	let real;
	try { real = fs.realpathSync(file); } catch { return fs.readFileSync(file, "utf8"); }
	const fingerprint = (resolved, stat) => JSON.stringify([resolved, stat.size, stat.mtimeMs, stat.ino, stat.dev, stat.ctimeMs]);
	const key = fingerprint(real, st);
	if (analysisCache.files.has(key)) return analysisCache.files.get(key);
	const text = fs.readFileSync(file, "utf8");
	// A changed link or file during the read must never seed another lookup.
	try {
		if (key === fingerprint(fs.realpathSync(file), fs.statSync(file))) analysisCache.files.set(key, text);
	} catch {}
	return text;
}
function literalValues(name, root, depth = 0) {
	if (!literalValuesCache) return computeLiteralValues(name, root, depth);
	root = String(root);
	if (!literalValuesCache.has(root)) {
		if (literalValuesCache.size >= 64) literalValuesCache.clear();
		literalValuesCache.set(root, new Map());
	}
	const cache = literalValuesCache.get(root), key = `${depth}:${name}`;
	if (!cache.has(key)) cache.set(key, computeLiteralValues(name, root, depth));
	return cache.get(key);
}
function computeLiteralValues(name, root, depth = 0) {
	const occ = [...String(root).matchAll(new RegExp(`(?:^|[\\s;&|()'"])${name}(?=$|[\\s;&|()'"]|(\\+?=))`, "g"))];
	if (occ.length === 0) return undefined;
	if (occ.some((m) => m[1] !== "=")) return null; // read·for·export·+= 등 훅이 값을 알 수 없는 방법으로 정함
	const values = assignmentsOf(String(root)).get(name) || [];
	if (values.length < occ.filter((m) => m[1] === "=").length) return null; // 훅이 자리를 찾지 못한 대입
	const out = [];
	for (const v of new Set(values)) {
		const r = expandRefs(v, root, depth + 1);
		if (r === null) return null;
		out.push(...r);
	}
	return [...new Set(out)];
}

/**
 * 글 안의 $NAME·${NAME} 을 이 명령 안에서 준 값으로 푼 글들(Q=$D/../q.sh, ./deploy/$V/deploy.sh). 명령 밖 환경 변수는 그대로 둔다.
 * 명령 치환, ${X:-y} 같은 확장, $1·$@ 같은 특수 변수가 있거나 값을 알 수 없으면 null.
 */
function expandRefs(v, root, depth) {
	if (depth > 3 || /`|\$\(|\$\{(?![A-Za-z_][A-Za-z0-9_]*\})|\$(?![A-Za-z_{])/.test(v)) return null;
	let outs = [""];
	let last = 0;
	for (const m of v.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g)) {
		const vals = literalValues(m[1] || m[2], root, depth);
		if (vals === null) return null;
		const lit = v.slice(last, m.index);
		last = m.index + m[0].length;
		outs = outs.flatMap((o) => (vals === undefined ? [m[0]] : vals).map((x) => o + lit + x));
		if (outs.length > 16) return null;
	}
	return outs.map((o) => o + v.slice(last));
}

/**
 * 실행 중에 정해지는 낱말이 가리키는 것. undefined = 정해진 글자이거나 명령 밖 환경 변수, null = 알 수 없음,
 * { program } = <(cat F) 가 넘기는 파일 글, { words } = $(cat F) 의 글이나 변수를 푼 글들(낱말로 쪼개져 쓰임).
 */
function dynamicWord(word, root, dir, dirKnown = true, written = null) {
	if (typeof word !== "string") return undefined;
	if (/^(?:\$\(|`|<\()/.test(word)) {
		const sub = extractReadSubFile(word);
		if (!sub) return null;
		const resolved = resolvePathWord(sub.file, dir, root, dirKnown);
		if (!resolved) return null;
		const res = readInputFileWord(resolved, "/", root, true, written);
		if (!res.ok) return null;
		return sub.isProcSub ? { program: res.text, sourceFiles: [res.resolved] } : { words: [res.text] };
	}
	if (!word.includes("$")) return undefined;
	const words = expandRefs(word, root, 0);
	// 변수로 시작하는 낱말만 알 수 없을 때 막는다. 가운데의 변수는 풀 수 있을 때만 푼다(설계 검수 13회차 2번의 범위).
	if (words === null) return word.startsWith("$") ? null : undefined;
	if (words.length === 1 && words[0] === word) return undefined;
	return { words };
}

/**
 * 스크립트 경로와 cd 대상 낱말을 절대 경로로 푼다(설계 검수 17회차 2번). 명령 안에서 글자 그대로 정한 변수를 먼저 쓰고,
 * 명령이 정하지 않은 변수($HOME 등)는 훅의 환경에서 푼다(훅은 세션과 같은 프로필로 돈다). 못 풀면 null.
 * dirKnown 이 false 면(앞의 cd 대상을 몰랐으면) 상대 경로도 null 이다.
 */
function resolvePathWord(word, dir, root, dirKnown = true) {
	if (typeof word !== "string" || !word) return null;
	let w = word;
	if (w.includes("$")) {
		const ex = expandRefs(w, root || "", 0);
		if (!ex || ex.length !== 1) return null;
		w = ex[0];
	}
	if (/`|\$\(/.test(w)) return null;
	w = w.replace(/^~(?=\/|$)/, require("os").homedir());
	let missing = false;
	w = w.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, a, b) => {
		// $PWD 는 명령이 따라간 디렉터리다. $OLDPWD 는 훅이 모른다(설계 검수 18회차 1번).
		const v = (a || b) === "PWD" ? (dirKnown ? dir : undefined) : (a || b) === "OLDPWD" ? undefined : process.env[a || b];
		if (v === undefined) missing = true;
		return v === undefined ? "" : v;
	});
	if (missing || w.includes("$")) return null;
	if (!path.isAbsolute(w) && !dirKnown) return null;
	return path.resolve(dir || "/", w);
}

/** 이 절이 실행하는 셸 스크립트 파일 자리의 낱말. 없으면 undefined. */
function scriptWord(argv, dir, root, dirKnown, afterWriters) {
	const head = path.basename(argv[0]);
	if (SHELLS.test(argv[0])) {
		const at = shellInvocation(argv, { dir, root, dirKnown }).script;
		return at >= 0 ? argv[at] : undefined;
	}
	if (head === "source" || head === ".") {
		const target = argv[sourceTargetIndex(argv)];
		return target && fdStdinSpec(target, dir, root, dirKnown) ? undefined : target;
	}
	if (argv[0].includes("/") && /\.(?:sh|bash)$/.test(argv[0])) return argv[0];
	// 확장자 없는 파일을 경로로 실행해도, 셸 shebang 이거나 shebang 없는 글 파일이면 셸이 돌리는 스크립트다(설계 검수 22회차 3번).
	// 같은 명령의 앞 절이 그 파일 이름을 적고 쓴 뒤 아직 없는 파일을 경로로 실행하면 그것도 스크립트로 본다(curl -o x … && ./x).
	// 이름을 적지 않은 앞 절(uv venv 뒤 .venv/bin/python)은 셈하지 않는다(22회차 과하게 조이기 재측정 7건).
	if (argv[0].includes("/") && dir !== undefined && !PROGRAM_FILE.test(argv[0])) {
		const f = resolvePathWord(argv[0], dir, root, dirKnown);
		if (!f) return undefined;
		const fs = require("fs");
		let b;
		try {
			if (!fs.statSync(f).isFile()) return undefined;
			const fd = fs.openSync(f, "r");
			b = Buffer.alloc(256);
			b = b.subarray(0, fs.readSync(fd, b, 0, 256, 0));
			fs.closeSync(fd);
		} catch { return afterWriters && afterWriters(f) ? argv[0] : undefined; }
		if (b.includes(0) || (b[0] === 0x7f && b.subarray(1, 4).toString() === "ELF")) return undefined;
		const line = shebangLine(f);
		if (!b.toString("utf8").startsWith("#!")) return argv[0];
		return line && SHELLS.test(line[0]) ? argv[0] : undefined;
	}
	return undefined;
}

function parseGnuTargetDirectoryArgs(rest, skipRedirects = false) {
	const targetDirs = [];
	const positionals = [];
	let afterDoubleDash = false;
	for (let i = 0; i < rest.length; i++) {
		if (skipRedirects) {
			const span = redirectSpan(rest, i);
			if (span) { i += span - 1; continue; }
		}
		const a = String(rest[i] || "");
		if (!afterDoubleDash) {
			if (a === "--") { afterDoubleDash = true; continue; }
			if (a === "--target-directory" || /^-[A-Za-su-z]*t$/.test(a)) {
				if (i + 1 < rest.length) { targetDirs.push(String(rest[++i])); }
				continue;
			}
			if (a.startsWith("--target-directory=")) {
				const dirWord = a.slice("--target-directory=".length);
				if (dirWord) targetDirs.push(dirWord);
				continue;
			}
			if (!a.startsWith("--")) {
				const tm = a.match(/^-[A-Za-su-z]*t(.+)$/);
				if (tm) {
					targetDirs.push(tm[1]);
					continue;
				}
			}
			if (a.startsWith("-")) continue;
		}
		positionals.push(a);
	}
	return { targetDirs, positionals };
}

/**
 * 이 절이 쓰는 파일과 그 글. [경로, 글|null] 목록(경로를 풀 수 있는 것만). 쓰기 리다이렉션(>, >>, >|, &>, <>)의 대상,
 * tee 의 파일, cp·mv·install·ln 의 목적지. cat·tee 가 heredoc 본문을 쓰면 그 본문이 파일 글이다(>> 는 지금 글 뒤에 붙음).
 * 같은 명령 안에서 쓴 뒤 실행하는 스크립트는 훅이 보는 순간의 파일 글과 실제로 도는 글이 다르다(설계 검수 17회차 뒤 자체 점검).
 */
function writtenPaths(argv, dir, root, dirKnown, heredocs, prior = new Map(), redirDir = dir, redirDirKnown = dirKnown) {
	const out = [];
	const head = path.basename(argv[0] || "");
	const body = (head === "cat" || head === "tee") && heredocs && heredocs.length ? heredocs.join("\n") : null;
	const add = (w, append, baseDir = dir, baseKnown = dirKnown) => {
		const r = resolvePathWord(w, baseDir, root, baseKnown);
		if (!r) return;
		if (body === null) out.push([r, null]);
		else if (!append) out.push([r, body]);
		else {
			// 같은 명령이 앞에서 쓴 글이 있으면 그 뒤에 붙는다. 없으면 디스크의 지금 글 뒤에.
			const now = prior.has(r) ? prior.get(r) : readLocal(r, "/");
			const unknown = prior.has(r) ? now === null : now === null && require("fs").existsSync(r);
			out.push([r, unknown ? null : now === null ? body : `${now}\n${body}`]);
		}
	};
	for (let i = 0; i < argv.length; i++) {
		const span = redirectSpan(argv, i);
		if (!span) continue;
		const m = argv[i].match(/^(?:\d+|&)?(<<<|<<-?|<>|<&|>&|>\||>>|>|<)(.*)$/);
		if (m && /^(?:>|>>|>\||<>)$/.test(m[1])) add(span === 2 ? argv[i + 1] : m[2], m[1] === ">>" || m[1] === "<>", redirDir, redirDirKnown);
		// >& 파일 은 &> 파일 과 같은 쓰기다. >&2·>&-·2>&1 같은 번호 복제·닫기만 뺀다(운영 승인 관문 적대 검수 18회차).
		else if (m && m[1] === ">&") {
			const w = span === 2 ? argv[i + 1] : m[2];
			if (w && !/^\d+-?$|^-$/.test(w)) add(w, false, redirDir, redirDirKnown);
		}
		i += span - 1;
	}
	const args = sliceTokens(argv, 1).filter((a, i, all) => !a.startsWith("-") && !redirectSpan(all, i) && !(i > 0 && redirectSpan(all, i - 1) === 2));
	if (head === "tee") args.forEach((a) => add(a, argv.includes("-a") || argv.includes("--append")));
	if (head === "script") {
		const logOutFlags = new Set(["-O", "-B", "-T", "-I", "--log-out", "--log-in", "--log-io", "--log-timing"]);
		const otherValFlags = new Set(["-c", "--command", "-E", "--echo", "-o", "--output-limit", "-m", "--logging-format"]);
		let afterDash = false;
		for (let idx = 1; idx < argv.length; idx++) {
			const rspan = redirectSpan(argv, idx);
			if (rspan) { idx += rspan - 1; continue; }
			const a = String(argv[idx] || "");
			if (!afterDash && a === "--") { afterDash = true; continue; }
			if (!afterDash && a.startsWith("-")) {
				const eqIdx = a.indexOf("=");
				if (eqIdx > 0) {
					const k = a.slice(0, eqIdx);
					const v = a.slice(eqIdx + 1);
					if ((logOutFlags.has(k) || k === "--timing") && v && v !== "/dev/null") add(v, false, dir, dirKnown);
					continue;
				}
				if (a === "-t" || a === "--timing") continue;
				if (logOutFlags.has(a)) {
					const v = argv[++idx];
					if (v && v !== "/dev/null") add(v, false, dir, dirKnown);
					continue;
				}
				if (otherValFlags.has(a)) { idx++; continue; }
				if (!a.startsWith("--") && a.length > 1) {
					for (let pos = 1; pos < a.length; pos++) {
						const ch = a[pos];
						if (ch === "t") {
							const v = pos + 1 < a.length ? a.slice(pos + 1) : "";
							if (v && v !== "/dev/null") add(v, false, dir, dirKnown);
							break;
						}
						if ("OBTI".includes(ch)) {
							const v = pos + 1 < a.length ? a.slice(pos + 1) : argv[++idx];
							if (v && v !== "/dev/null") add(v, false, dir, dirKnown);
							break;
						}
						if ("cEom".includes(ch)) {
							if (pos + 1 >= a.length) idx++;
							break;
						}
					}
					continue;
				}
				continue;
			}
			if (a && a !== "/dev/null") add(a, false, dir, dirKnown);
		}
	}
	// sed -i 는 파일을 고친다. 단순한 s 명령이면 고친 뒤 글을 셈해 두고, 셈할 수 없으면 글을 모르게 쓴 것으로 둔다(설계 검수 22회차 4번).
	if (/^g?sed$/.test(head) && argv.slice(1).some((a) => (/^-[A-Za-z]*i/.test(a) && !a.startsWith("--")) || /^--in-place(?:=|$)/.test(a))) {
		const ed = sedInPlace(argv);
		// 편집 글 자체에 관문 낱말이 있으면 셈한 글을 믿지 않고 글을 모르게 쓴 것으로 둔다(설계 검수 23회차 1번, 22회차 전의 검사 유지).
		if (GATED_SIGNAL.test(withUnescaped(argv.slice(1).join(" ")))) ed.apply = null;
		for (const w of ed.files) {
			const r = resolvePathWord(w, dir, root, dirKnown);
			if (!r) continue;
			const now = prior.has(r) ? prior.get(r) : readLocal(r, "/");
			out.push([r, now === null || !ed.apply ? null : ed.apply(now)]);
		}
	}
	if (/^(?:cp|mv|install|ln)$/.test(head)) {
		const { targetDirs, positionals: sources } = parseGnuTargetDirectoryArgs(argv.slice(1), true);
		if (targetDirs.length > 0) {
			for (const targetDirWord of targetDirs) {
				const dest = resolvePathWord(targetDirWord, dir, root, dirKnown);
				if (dest) {
					out.push([dest, null]);
					for (const src of sources) out.push([path.join(dest, path.basename(src)), null]);
				}
			}
		} else if (sources.length >= 2) {
			const dest = resolvePathWord(sources[sources.length - 1], dir, root, dirKnown);
			if (dest) {
				out.push([dest, null]);
				for (const src of sources.slice(0, -1)) out.push([path.join(dest, path.basename(src)), null]);
			}
		}
	}
	return out;
}


/**
 * sed 정규식과 바꿀 글이 JavaScript 에서도 같은 뜻인지(설계 검수 23회차 1번). 같다고 증명된 문법만 받는다.
 * 패턴: 글자, . * ^(맨 앞) $(맨 끝), [:·[=·[.·역슬래시가 없는 대괄호, BRE \( \) \{ \} \+ \?, ERE ( ) { } + ?, 기호를 이스케이프한 글자.
 * 고를 것(| \|)은 sed 가 가장 긴 것을 고르고 JavaScript 는 앞의 것을 골라 받지 않는다. 바꿀 글: \1–\9, &, \&, \n, \\.
 */
function sedSameMeaning(pat, rep, ere) {
	const metaEsc = ere ? /^[.*[\]^$\\/(){}+?]$/ : /^[.*[\]^$\\/(){}+?]$/;
	for (let k = 0; k < pat.length; k++) {
		const c = pat[k];
		if (c === "\\") {
			const n = pat[k + 1];
			if (n === undefined || !metaEsc.test(n)) return false;
			k++;
			continue;
		}
		if (c === "[") {
			let e = k + 1;
			if (pat[e] === "^") e++;
			if (pat[e] === "]") e++;
			while (e < pat.length && pat[e] !== "]") {
				if (pat[e] === "\\" || (pat[e] === "[" && /[:=.]/.test(pat[e + 1] || ""))) return false;
				e++;
			}
			if (e >= pat.length) return false;
			k = e;
			continue;
		}
		if (c === "|" && ere) return false;
		if (c === "^" && k !== 0) return false;
		if (c === "$" && k !== pat.length - 1) return false;
		if (ere && c === "(" && pat[k + 1] === "?") return false;
	}
	if (!ere && /\\\|/.test(pat)) return false;
	for (let k = 0; k < rep.length; k++) {
		if (rep[k] !== "\\") continue;
		if (!/^[1-9n&\\/]$/.test(rep[k + 1] || "")) return false;
		k++;
	}
	return true;
}

/** sed -i 인자를 풀어 고칠 파일과, 셈할 수 있으면 고치는 함수를 돌려준다. s 명령(구분자, g·i·숫자 깃발)만 셈한다. */
function sedInPlace(argv) {
	const scripts = [], files = [];
	let ere = false, i = 1, bad = false;
	for (; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") { i++; break; }
		if (a === "-e" || a === "--expression") { scripts.push(argv[++i] ?? ""); continue; }
		if (/^--expression=/.test(a)) { scripts.push(a.slice(13)); continue; }
		if (a === "-f" || a === "--file" || /^--file=/.test(a)) { bad = true; if (!a.includes("=")) i++; continue; }
		if (/^(?:-E|-r|--regexp-extended)$/.test(a)) { ere = true; continue; }
		// -i 뒤 글자는 백업 접미사다(-iE 는 확장 정규식이 아니다). 앞의 E·r 만 깃발로 받는다.
		const cl = a.match(/^-([Er]*)i(.*)$/);
		if (cl) { if (cl[1]) ere = true; continue; }
		if (/^-[Er]+$/.test(a)) { ere = true; continue; }
		if (/^--in-place(?:=.*)?$/.test(a)) continue;
		// 그 밖의 옵션(-z, -n, -s, --posix …)은 결과 글이 달라질 수 있어 셈하지 않는다(설계 검수 23회차 1번).
		if (a.startsWith("-")) { bad = true; continue; }
		break;
	}
	const rest = argv.slice(i).filter((a) => !a.startsWith("-") && !redirectSpan([a], 0));
	if (!scripts.length && rest.length) scripts.push(rest.shift());
	files.push(...rest);
	if (bad) return { files, apply: null };
	const subs = [];
	for (const sc of scripts) {
		for (const part of sc.split(/\n|;(?=\s*s)/).map((x) => x.trim()).filter(Boolean)) {
			const d = part[1];
			if (part[0] !== "s" || !d || /[\w\s\\]/.test(d)) return { files, apply: null };
			const bits = [];
			let cur = "";
			for (let k = 2; k < part.length; k++) {
				if (part[k] === "\\" && k + 1 < part.length) { cur += part[k + 1] === d ? d : part[k] + part[k + 1]; k++; continue; }
				if (part[k] === d) { bits.push(cur); cur = ""; continue; }
				cur += part[k];
			}
			bits.push(cur);
			if (bits.length !== 3 || !/^[gIi]*$/.test(bits[2])) return { files, apply: null };
			// 구분자를 이스케이프해 쓴 글은 / 일 때만 받는다(다른 구분자는 정규식 기호와 겹칠 수 있다).
			if (d !== "/" && part.includes(`\\${d}`)) return { files, apply: null };
			if (!sedSameMeaning(bits[0], bits[1], ere)) return { files, apply: null };
			let src = bits[0];
			if (!ere) src = src.replace(/\\([(){}+?|])|([(){}+?|])/g, (m, esc, bare) => (esc ? esc : `\\${bare}`));
			let re;
			try { re = new RegExp(src, (/g/.test(bits[2]) ? "g" : "") + (/[Ii]/.test(bits[2]) ? "i" : "")); } catch { return { files, apply: null }; }
			const to = bits[1].replace(/\$/g, "$$$$").replace(/\\(\d)|\\n|\\&|&|\\(.)/g, (m, n, o) => (n ? `$${n}` : m === "\\n" ? "\n" : m === "\\&" ? "&" : m === "&" ? "$&" : o));
			subs.push([re, to]);
		}
	}
	if (!subs.length) return { files, apply: null };
	return { files, apply: (text) => subs.reduce((t, [re, to]) => t.split("\n").map((l) => l.replace(re, to)).join("\n"), text) };
}

/** 셸이 아닌 해석기(node, python …)가 돌리는 프로그램. { file } | { text } | undefined(프로그램 없음이거나 문법 검사만). */
const INTERP = /(?:^|\/)(?:node(?:\d+(?:\.\d+)*)?|nodejs|python(?:\d+(?:\.\d+)*)?|py|pypy(?:\d+(?:\.\d+)*)?|deno|bun|tsx|ts-node(?:-esm)?|perl(?:\d+(?:\.\d+)*)?|ruby(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|pwsh|powershell)(?:\.exe)?$/i;
/** 해석기 이름에 맞는 인라인 코드 옵션. 한 글자 옵션을 묶어 쓴 꼴(-pe, -Bc, -uc, -ne)과 붙여 쓴 꼴(-uc"...", -we"...")도 받는다. */
function codeFlag(head) {
	if (/^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) return /^-[A-Za-z]*c$/;
	if (/^(?:node(?:\d+(?:\.\d+)*)?|nodejs|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) return /^(?:-[A-Za-z]*[ep]|--eval|--print)$/;
	if (/^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) return /^(?:-[A-Za-z]*[rBRE]|--run|--process-begin|--process-code|--process-end)$/;
	return /^-[A-Za-z]*[eE]$/;
}
function parsePhpShortFlag(a, next) {
	if (typeof a !== "string" || !a.startsWith("-") || a.startsWith("--") || a.length < 2) return null;
	for (let pos = 1; pos < a.length; pos++) {
		const ch = a[pos];
		if (ch === "r" || ch === "B" || ch === "R" || ch === "E") {
			const attached = a.slice(pos + 1);
			return { kind: "code", code: attached || (next ?? ""), span: attached ? 1 : (next !== undefined ? 2 : 1) };
		}
		if (ch === "f" || ch === "F") {
			const attached = a.slice(pos + 1);
			return { kind: "file", file: attached || (next ?? ""), span: attached ? 1 : (next !== undefined ? 2 : 1) };
		}
		if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t") {
			const attached = a.slice(pos + 1);
			return { kind: "val", span: attached ? 1 : (next !== undefined ? 2 : 1) };
		}
	}
	return { kind: "bool", span: 1 };
}
function parsePythonShortFlag(a, next) {
	if (typeof a !== "string" || !a.startsWith("-") || a.startsWith("--") || a.length < 2) return null;
	if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(a)) return { kind: "bool", span: 1 };
	for (let pos = 1; pos < a.length; pos++) {
		const ch = a[pos];
		if (ch === "W" || ch === "X" || ch === "Q") {
			const attached = a.slice(pos + 1);
			return { kind: "val", span: attached ? 1 : (next !== undefined ? 2 : 1) };
		}
		if (ch === "c") {
			const attached = a.slice(pos + 1);
			return { kind: "c", code: attached || (next ?? ""), span: attached ? 1 : (next !== undefined ? 2 : 1) };
		}
		if (ch === "m") {
			const attached = a.slice(pos + 1);
			return { kind: "m", mod: attached || (next ?? ""), span: attached ? 1 : (next !== undefined ? 2 : 1) };
		}
	}
	return { kind: "bool", span: 1 };
}
function inlineCodeSpan(head, a, next) {
	if (/^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
		const pf = parsePythonShortFlag(a, next);
		return pf && pf.kind === "c" ? { code: pf.code, span: pf.span } : null;
	}
	if (/^(?:node(?:\d+(?:\.\d+)*)?|nodejs|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) {
		if (/^(?:-[A-Za-z]*e|--eval)$/.test(a)) return { code: next ?? "", span: next !== undefined ? 2 : 1 };
		if (/^(?:-[A-Za-z]*p|--print)$/.test(a)) {
			if (next !== undefined && /^--?[a-zA-Z]/.test(next)) return null;
			return { code: next ?? "", span: next !== undefined ? 2 : 1 };
		}
		if (/^--(?:eval|print)=(.*)$/.test(a)) return { code: a.slice(a.indexOf("=") + 1), span: 1 };
		const m = a.match(/^-[ip]*[ep](.+)$/);
		return m ? { code: m[1], span: 1 } : null;
	}
	if (/^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
		if (/^--(?:run|process-begin|process-code|process-end)$/.test(a)) {
			return { code: next ?? "", span: next !== undefined ? 2 : 1 };
		}
		const longEq = a.match(/^--(?:run|process-begin|process-code|process-end)=([\s\S]*)$/);
		if (longEq) return { code: longEq[1], span: 1 };
		const pf = parsePhpShortFlag(a, next);
		return pf && pf.kind === "code" ? { code: pf.code, span: pf.span } : null;
	}
	if (/^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
		if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
			for (let pos = 1; pos < a.length; pos++) {
				const ch = a[pos];
				if ("rICFKxE".includes(ch)) return null;
				if (ch === "e") {
					const attached = a.slice(pos + 1);
					return attached ? { code: attached, span: 1 } : { code: next ?? "", span: next !== undefined ? 2 : 1 };
				}
			}
		}
		return null;
	}
	if (/^perl(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
		if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
			for (let pos = 1; pos < a.length; pos++) {
				const ch = a[pos];
				if ("IFMm".includes(ch) || "CDx".includes(ch)) return null;
				if (ch === "e" || ch === "E") {
					const attached = a.slice(pos + 1);
					return attached ? { code: attached, span: 1 } : { code: next ?? "", span: next !== undefined ? 2 : 1 };
				}
			}
		}
		return null;
	}
	if (/^-[A-Za-z]*[eE]$/.test(a)) return { code: next ?? "", span: next !== undefined ? 2 : 1 };
	const m = a.match(/^-([A-Za-z]*?)[eE](.+)$/);
	return m ? { code: m[2], span: 1 } : null;
}
function inlineCodeArg(head, a, next) {
	const res = inlineCodeSpan(head, a, next);
	return res ? res.code : null;
}
const NODE_VALUE_FLAGS = new Set([
	"--redirect-warnings", "--input-type", "--conditions", "-C", "--env-file", "--env-file-if-exists",
	"--openssl-config", "--import", "--loader", "--experimental-loader", "-r", "--require",
	"--title", "--max-old-space-size", "--max-old-space-size-percentage", "--max-semi-space-size",
	"--diagnostic-dir", "--heapsnapshot-signal", "--heapsnapshot-near-heap-limit",
	"--dns-result-order", "--tls-cipher-list", "--tls-keylog",
	"--report-dir", "--report-directory", "--report-filename", "--report-signal", "--icu-data-dir",
	"--disable-warning", "--disable-proto", "--inspect-port",
	"--debug-port", "--inspect-publish-uid",
	"--cpu-prof-dir", "--cpu-prof-name", "--cpu-prof-interval",
	"--heap-prof-dir", "--heap-prof-name", "--heap-prof-interval", "--experimental-policy", "--policy-integrity",
	"--preload", "--max-http-header-size", "--secure-heap", "--secure-heap-min",
	"--unhandled-rejections", "--v8-pool-size", "--use-largepages",
	"--trace-event-categories", "--trace-event-file-pattern", "--experimental-specifier-resolution",
	"--watch-path", "--watch-kill-signal", "--test-timeout", "--test-shard", "--test-concurrency",
	"--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination",
	"--test-coverage-branches", "--test-coverage-functions", "--test-coverage-lines",
	"--test-coverage-include", "--test-coverage-exclude", "--test-rerun-failures",
	"--localstorage-file", "--experimental-default-type",
	"--allow-fs-read", "--allow-fs-write", "--build-snapshot-config",
	"--experimental-config-file", "--experimental-sea-config", "--experimental-test-isolation",
	"--network-family-autoselection-attempt-timeout", "--run", "--snapshot-blob",
	"--trace-require-module",
]);
const NODE_KNOWN_BOOL_FLAGS = new Set([
	"--no-warnings", "--experimental-strip-types", "--experimental-transform-types",
	"--enable-source-maps", "--no-deprecation", "--throw-deprecation", "--trace-deprecation",
	"--trace-warnings", "--trace-uncaught", "--preserve-symlinks", "--preserve-symlinks-main",
	"--no-addons", "--frozen-intrinsics", "--expose-gc", "--no-experimental-fetch",
	"--experimental-vm-modules", "--experimental-websocket", "--experimental-sqlite",
	"--experimental-webstorage", "--experimental-permission", "--permission",
	"--watch", "--watch-preserve-output", "--test", "--test-only", "--test-force-exit",
	"--test-update-snapshots", "--experimental-test-coverage", "--inspect", "--inspect-brk", "--inspect-wait", "--cpu-prof", "--heap-prof",
	"--zero-fill-buffers", "--pending-deprecation", "--disallow-code-generation-from-strings",
	"--no-global-search-paths", "--use-openssl-ca", "--use-bundled-ca", "--use-system-ca",
]);
const SAFE_NODE_ENTRYPOINT_VALUE_FLAGS = new Set([
	"--input-type", "-C", "--conditions", "--env-file", "--env-file-if-exists",
]);
const SAFE_NODE_ENTRYPOINT_BOOL_FLAGS = new Set([
	"--no-warnings", "--experimental-strip-types", "--experimental-transform-types", "--enable-source-maps",
]);
const SAFE_NODE_ENTRYPOINT_EQ_RE = /^(?:--input-type|--conditions|--env-file|--env-file-if-exists)=/;
const PYTHON_VALUE_FLAGS = new Set([
	"-W", "-X", "-Q", "--check-hash-based-pycs",
]);
const DENO_VALUE_FLAGS = new Set([
	"--ext", "--import-map", "--config", "-c", "--lock", "--cert",
	"--env-file", "--v8-flags", "--location", "--seed", "--preload",
	"--log-level", "-L", "--permission-set", "-P",
]);
const BUN_VALUE_FLAGS = new Set([
	"--config", "-c", "--cwd", "--env-file", "--preload", "-r",
	"--conditions", "--tsconfig-override", "--define", "-d", "--loader", "--port",
	"--user-agent", "--origin",
]);
const RUBY_VALUE_FLAGS = new Set([
	"-I", "-r", "-C", "-F", "-K", "-E", "-x",
	"--encoding", "--external-encoding", "--internal-encoding",
]);
const PERL_VALUE_FLAGS = new Set([
	"-I", "-F", "-M", "-m",
]);
const PHP_VALUE_FLAGS = new Set([
	"-c", "-d", "-z", "-S", "-t",
	"--php-ini", "--define", "--zend-extension", "--server", "--docroot",
]);
function interpValueFlags(head) {
	if (/^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) return PYTHON_VALUE_FLAGS;
	if (head === "deno") return DENO_VALUE_FLAGS;
	if (head === "bun") return BUN_VALUE_FLAGS;
	if (/^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) return RUBY_VALUE_FLAGS;
	if (/^perl(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) return PERL_VALUE_FLAGS;
	if (/^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) return PHP_VALUE_FLAGS;
	return NODE_VALUE_FLAGS;
}
const INTERP_PRELOAD_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"]);
const INTERP_PRELOAD_EQ_RE = /^(?:--require|--import|--loader|--experimental-loader|--preload)=(.+)$/;
function decodePreloadSpec(rawVal) {
	const raw = String(rawVal || "").trim();
	if (!raw) return null;
	if (/^data:/i.test(raw)) {
		const comma = raw.indexOf(",");
		if (comma < 0) return { text: "" };
		const meta = raw.slice(5, comma).toLowerCase();
		const payload = raw.slice(comma + 1);
		try {
			if (/;base64(?:$|;)/.test(meta)) {
				return { text: Buffer.from(decodeURIComponent(payload).replace(/\s+/g, ""), "base64").toString("utf8") };
			}
			return { text: decodeURIComponent(payload) };
		} catch {
			return { text: "" };
		}
	}
	return { file: raw };
}
function splitRubyIncludePaths(val) {
	return String(val || "").split(path.delimiter).map((s) => s.trim()).filter(Boolean);
}
function extractEnvPreloads(assigns) {
	const preloads = [];
	const rubyLibDirs = [];
	let unresolved = false;
	if (!Array.isArray(assigns) || !assigns.length) return { preloads, unresolved, rubyLibDirs };
	for (const entry of assigns) {
		const eq = String(entry || "").indexOf("=");
		if (eq <= 0) continue;
		const rawKey = String(entry).slice(0, eq);
		const key = rawKey.endsWith("+") ? rawKey.slice(0, -1) : rawKey;
		const val = String(entry).slice(eq + 1);
		if (!val) continue;
		if (/^(?:LD_PRELOAD|LD_AUDIT|BASH_ENV|PERL5LIB|PERL5DB)$/.test(key)) {
			unresolved = true;
			continue;
		}
		if (key === "RUBYLIB") {
			if (/(?:\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\}|\()|`)/.test(val)) {
				unresolved = true;
			} else {
				rubyLibDirs.push(...splitRubyIncludePaths(val));
			}
			continue;
		}
		if (/^(?:NODE_OPTIONS|BUN_OPTIONS|DENO_ARGS|PERL5OPT|PYTHONSTARTUP|RUBYOPT)$/.test(key) && /(?:\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\}|\()|`)/.test(val)) {
			unresolved = true;
		}
		if (key === "NODE_OPTIONS" || key === "BUN_OPTIONS" || key === "DENO_ARGS") {
			const parsed = rawShellClauses(val);
			if (parsed.unbalanced) unresolved = true;
			const toks = parsed.flatMap((c) => Array.from(c));
			for (let k = 0; k < toks.length; k++) {
				const tok = toks[k];
				const m = tok.match(INTERP_PRELOAD_EQ_RE);
				if (m) {
					const spec = decodePreloadSpec(m[1]);
					if (spec) preloads.push(spec);
					else unresolved = true;
					continue;
				}
				if (INTERP_PRELOAD_FLAGS.has(tok)) {
					if (k + 1 < toks.length) {
						const spec = decodePreloadSpec(toks[++k]);
						if (spec) preloads.push(spec);
						else unresolved = true;
					} else {
						unresolved = true;
					}
					continue;
				}
				if (/^(?:-e|--eval|-p|--print)(?:=|$)/.test(tok)) {
					unresolved = true;
				}
			}
		} else if (key === "PERL5OPT") {
			const parsed = rawShellClauses(val);
			if (parsed.unbalanced) unresolved = true;
			const toks = parsed.flatMap((c) => Array.from(c));
			for (const tok of toks) {
				if (/^-(?!-)[A-Za-z0-9]*[MmIeEd]/.test(tok)) unresolved = true;
			}
		} else if (key === "RUBYOPT") {
			const parsed = rawShellClauses(val);
			if (parsed.unbalanced) unresolved = true;
			const toks = parsed.flatMap((c) => Array.from(c));
			for (let k = 0; k < toks.length; k++) {
				const tok = toks[k];
				const incEq = tok.match(/^--include=(.+)$/);
				if (incEq) {
					rubyLibDirs.push(...splitRubyIncludePaths(incEq[1]));
					continue;
				}
				if (tok === "-I" || tok === "--include") {
					if (k + 1 < toks.length) rubyLibDirs.push(...splitRubyIncludePaths(toks[++k]));
					else unresolved = true;
					continue;
				}
				const shortInc = tok.match(/^-(?!-)[A-Za-z0-9]*I(.+)$/);
				if (shortInc) {
					rubyLibDirs.push(...splitRubyIncludePaths(shortInc[1]));
					continue;
				}
				const reqEq = tok.match(/^--require=(.+)$/);
				if (reqEq) {
					preloads.push({ file: reqEq[1], ruby: true, includeDirs: [] });
					continue;
				}
				if (tok === "-r" || tok === "--require") {
					if (k + 1 < toks.length) preloads.push({ file: toks[++k], ruby: true, includeDirs: [] });
					else unresolved = true;
					continue;
				}
				const shortReq = tok.match(/^-(?!-)[A-Za-z0-9]*r(.+)$/);
				if (shortReq) {
					preloads.push({ file: shortReq[1], ruby: true, includeDirs: [] });
					continue;
				}
				if (/^-(?!-)[A-Za-z0-9]*[reI]/.test(tok) || /^(?:--eval|--include)(?:=|$)/.test(tok)) {
					unresolved = true;
				}
			}
		} else if (key === "PYTHONSTARTUP") {
			preloads.push({ file: val });
		}
	}
	if (rubyLibDirs.length) {
		for (const p of preloads) {
			if (p && p.ruby) p.includeDirs = [...(p.includeDirs || []), ...rubyLibDirs];
		}
	}
	return { preloads, unresolved, rubyLibDirs };
}

function interpreterProgram(argv, heredocs, stdinFrom) {
	if (!INTERP.test(argv[0])) return undefined;
	// 표준 입력으로 받는 프로그램: "< 파일", "cat 파일 |" (설계 검수 18회차 뒤 자체 점검: python3 < run.py 가 읽히지 않았다)
	let stdinFile = stdinFrom;
	argv.forEach((x, k) => {
		if (argv.redirOpQuoted && argv.redirOpQuoted[k]) return;
		if (x === "<" && argv[k + 1] !== undefined) stdinFile = argv[k + 1];
		else if (/^<[^<>&(]/.test(x)) stdinFile = x.slice(1);
	});
	const head = path.basename(argv[0]);
	const headLower = head.toLowerCase().replace(/\.exe$/, "");
	if (headLower === "pwsh" || headLower === "powershell") {
		for (let k = 1; k < argv.length; k++) {
			const a = argv[k];
			if (/^-(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|ec|e)(?:[:=].*)?$/i.test(a)) {
				return { text: "Invoke-Expression", ps: true, opaque: true };
			}
			const cmdM = a.match(/^-(?:c|co|com|comm|comma|comman|command)(?:[:=]([\s\S]*))?$/i);
			if (cmdM) {
				const text = cmdM[1] !== undefined
					? [cmdM[1], ...argv.slice(k + 1)].join(" ")
					: argv.slice(k + 1).join(" ");
				return { text, ps: true };
			}
			const fileM = a.match(/^-(?:f|fi|fil|file)(?:[:=]([\s\S]*))?$/i);
			if (fileM) {
				const fileArg = fileM[1] !== undefined ? fileM[1] : (k + 1 < argv.length ? argv[k + 1] : "");
				if (fileArg) {
					return fileArg === "-"
						? { text: (heredocs || []).join("\n"), ps: true, opaque: !(heredocs && heredocs.length) }
						: { file: fileArg, ps: true };
				}
			}
		}
		if (heredocs && heredocs.length) return { text: heredocs.join("\n"), ps: true };
		if (stdinFile) return { file: stdinFile, ps: true };
		return undefined;
	}
	const py = /^(?:python\d*(?:\.\d+)*|py|pypy\d*(?:\.\d+)*)$/.test(headLower);
	const isPhp = /^php(?:\d+(?:\.\d+)*)?$/.test(headLower);
	const isRuby = /^ruby(?:\d+(?:\.\d+)*)?$/.test(headLower);
	const isPerl = /^perl(?:\d+(?:\.\d+)*)?$/.test(headLower);
	const backtickExec = isPhp || isRuby || isPerl;
	const isJsRuntime = /^(?:node(?:\d+(?:\.\d+)*)?|nodejs|deno|bun|tsx|ts-node(?:-esm)?)$/.test(headLower);
	const valueFlags = interpValueFlags(head);
	const preloads = [];
	const rubyIncludeDirs = [];
	const collectPreload = (a, next) => {
		if (isRuby) {
			if (a === "-I") {
				if (next !== undefined) rubyIncludeDirs.push(...splitRubyIncludePaths(next));
				return 2;
			}
			if (a.startsWith("-I") && a.length > 2) {
				rubyIncludeDirs.push(...splitRubyIncludePaths(a.slice(2)));
				return 1;
			}
			if (a === "-r") {
				if (next !== undefined) preloads.push({ file: String(next), ruby: true, includeDirs: [] });
				return 2;
			}
			if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
				for (let pos = 1; pos < a.length; pos++) {
					const ch = a[pos];
					if (ch === "e") break;
					if (ch === "r") {
						const attached = a.slice(pos + 1);
						if (attached) {
							preloads.push({ file: attached, ruby: true, includeDirs: [] });
							return 1;
						}
						if (next !== undefined) {
							preloads.push({ file: String(next), ruby: true, includeDirs: [] });
							return 2;
						}
						return 1;
					}
					if (ch === "I") {
						const attached = a.slice(pos + 1);
						if (attached) {
							rubyIncludeDirs.push(...splitRubyIncludePaths(attached));
							return 1;
						}
						if (next !== undefined) {
							rubyIncludeDirs.push(...splitRubyIncludePaths(next));
							return 2;
						}
						return 1;
					}
					if ("CFKxE".includes(ch)) break;
				}
			}
			return 0;
		}
		if (!isJsRuntime) return 0;
		const eq = a.match(INTERP_PRELOAD_EQ_RE);
		if (eq) {
			const spec = decodePreloadSpec(eq[1]);
			if (spec) preloads.push(spec);
			return 1;
		}
		if (INTERP_PRELOAD_FLAGS.has(a)) {
			if (next !== undefined) {
				const spec = decodePreloadSpec(next);
				if (spec) preloads.push(spec);
			}
			return 2;
		}
		return 0;
	};
	const withPreloads = (res) => {
		if (!res && !preloads.length) return res;
		const out = res ? { ...res } : {};
		if (preloads.length) {
			for (const p of preloads) {
				if (p && p.ruby) p.includeDirs = [...rubyIncludeDirs];
			}
			out.preloads = preloads;
		}
		if (py) out.py = true;
		if (backtickExec) out.backtickExec = true;
		return out;
	};
	let i = 1;
	const hereStrings = [];
	const captureStdinRedir = (tok, nextTok) => {
		if (tok === "<" || tok === "0<") {
			if (nextTok !== undefined) stdinFile = nextTok;
		} else if (/^(?:0)?<[^<>&(]/.test(tok)) {
			stdinFile = tok.replace(/^0?</, "");
		} else if (/^(?:0)?<<<$/.test(tok)) {
			if (nextTok !== undefined) hereStrings.push(nextTok);
		} else {
			const gluedHere = String(tok || "").match(/^(?:0)?<<<([\s\S]+)$/);
			if (gluedHere) hereStrings.push(gluedHere[1]);
		}
	};
	if (head === "deno" || head === "bun") {
		let subIdx = 1;
		while (subIdx < argv.length) {
			const a = argv[subIdx];
			const r = redirectSpan(argv, subIdx);
			if (r) {
				captureStdinRedir(a, argv[subIdx + 1]);
				subIdx += r;
				continue;
			}
			const pSpan = collectPreload(a, argv[subIdx + 1]);
			if (pSpan) { subIdx += pSpan; continue; }
			if (a === "--") break;
			if (head === "bun" && inlineCodeSpan(head, a, argv[subIdx + 1]) !== null) break;
			if (a.startsWith("-")) {
				if (valueFlags.has(a)) subIdx += 2;
				else if (!a.includes("=") && subIdx + 2 < argv.length && !argv[subIdx + 1].startsWith("-") && (argv[subIdx + 2].startsWith("-") || argv[subIdx + 2] === "run" || argv[subIdx + 2] === "eval")) subIdx += 2;
				else subIdx += 1;
				continue;
			}
			break;
		}
		if (head === "deno" && argv[subIdx] === "eval") {
			for (let k = subIdx + 1; k < argv.length; k++) {
				const a = argv[k];
				const r = redirectSpan(argv, k);
				if (r) {
					captureStdinRedir(a, argv[k + 1]);
					k += r - 1;
					continue;
				}
				const pSpan = collectPreload(a, argv[k + 1]);
				if (pSpan) { k += pSpan - 1; continue; }
				if (a === "--") return withPreloads(k + 1 < argv.length ? { text: argv[k + 1] } : undefined);
				if (/^--?[a-zA-Z]/.test(a)) {
					if (DENO_VALUE_FLAGS.has(a)) k++;
					continue;
				}
				return withPreloads({ text: a });
			}
			const allStdinTexts = [...(heredocs || []), ...hereStrings].filter(Boolean);
	if (allStdinTexts.length) return withPreloads({ text: allStdinTexts.join("\n") });
			if (stdinFile) return withPreloads({ file: stdinFile });
			return withPreloads(undefined);
		}
		if (argv[subIdx] === "run") {
			i = subIdx + 1;
		} else {
			i = subIdx;
		}
	}
	let firstFile = null;
	let prevOption = false;
	let isNodeTest = false;
	const testFiles = [];
	const inlineSnippets = [];
	const SCRIPT_EXT_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|rb|pl|pm|php)$/i;
	for (; i < argv.length; i++) {
		const a = argv[i];
		const r = redirectSpan(argv, i);
		if (r) {
			captureStdinRedir(a, argv[i + 1]);
			i += r - 1;
			continue;
		}
		const pSpan = collectPreload(a, argv[i + 1]);
		if (pSpan) {
			i += pSpan - 1;
			prevOption = false;
			firstFile = null;
			continue;
		}
		if (py) {
			if (a === "--check-hash-based-pycs") {
				i++;
				prevOption = false;
				continue;
			}
			if (a.startsWith("--check-hash-based-pycs=")) {
				prevOption = false;
				continue;
			}
			const pf = parsePythonShortFlag(a, argv[i + 1]);
			if (pf) {
				if (pf.kind === "val") {
					i += pf.span - 1;
					prevOption = false;
					continue;
				}
				if (pf.kind === "c") {
					inlineSnippets.push(pf.code);
					i += pf.span - 1;
					prevOption = false;
					firstFile = null;
					continue;
				}
				if (pf.kind === "m") {
					if (inlineSnippets.length) break;
					const modName = pf.mod;
					if (modName && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(modName)) {
						return withPreloads({ pyModule: modName });
					}
					return withPreloads(undefined);
				}
			}
		}
		if (isPhp) {
			if (a === "--file" || a === "--process-file") {
				const fileArg = argv[i + 1];
				if (fileArg) {
					if (!firstFile) firstFile = fileArg;
					else preloads.push({ file: fileArg });
				}
				if (i + 1 < argv.length) i++;
				prevOption = false;
				continue;
			}
			const phpFileEq = a.match(/^--(?:file|process-file)=([\s\S]+)$/);
			if (phpFileEq) {
				if (!firstFile) firstFile = phpFileEq[1];
				else preloads.push({ file: phpFileEq[1] });
				prevOption = false;
				continue;
			}
			const pf = parsePhpShortFlag(a, argv[i + 1]);
			if (pf) {
				if (pf.kind === "val") {
					i += pf.span - 1;
					prevOption = false;
					continue;
				}
				if (pf.kind === "file") {
					if (pf.file) {
						if (!firstFile) firstFile = pf.file;
						else preloads.push({ file: pf.file });
					}
					i += pf.span - 1;
					prevOption = false;
					continue;
				}
				if (pf.kind === "code") {
					inlineSnippets.push(pf.code);
					i += pf.span - 1;
					prevOption = false;
					continue;
				}
				if (pf.kind === "bool") {
					prevOption = false;
					continue;
				}
			}
		}
		const inline = inlineCodeSpan(head, a, argv[i + 1]);
		if (inline !== null) {
			inlineSnippets.push(inline.code);
			i += inline.span - 1;
			prevOption = false;
			if (!isPhp) firstFile = null;
			continue;
		}
		if ((head === "node" || head === "nodejs" || head === "ruby") && /^(?:-c|--check)$/.test(a)) {
			if (inlineSnippets.length) break;
			return withPreloads(undefined);
		}
		if (a === "-") {
			if (inlineSnippets.length) {
			if (isPhp) {
				if (!firstFile) firstFile = a;
				else if (SCRIPT_EXT_RE.test(a)) preloads.push({ file: a });
			}
			continue;
		}
			return withPreloads(heredocs && heredocs.length ? { text: heredocs.join("\n") } : stdinFile ? { file: stdinFile } : undefined);
		}
		if (a === "--") { i++; break; }
		if (a.startsWith("-")) {
			if (isJsRuntime && a === "--test") isNodeTest = true;
			if (valueFlags.has(a)) {
				i++;
				prevOption = false;
			} else if (isJsRuntime && NODE_KNOWN_BOOL_FLAGS.has(a)) {
				prevOption = false;
			} else if (py && /^(?:-[23](?:\.\d+)?(?:-(?:32|64))?|-[BbEhiIOqRsSuUvVx]+)$/.test(a)) {
				prevOption = false;
			} else if ((isRuby || isPerl) && !a.startsWith("--") && a.length > 1) {
				const valChars = isRuby ? "rICFKxE" : "IFMm";
				for (let pos = 1; pos < a.length; pos++) {
					if (valChars.includes(a[pos])) {
						if (pos + 1 >= a.length && i + 1 < argv.length) i++;
						break;
					}
					if (isPerl && "CDx".includes(a[pos])) break;
				}
				prevOption = false;
			} else {
				prevOption = !a.includes("=");
			}
			continue;
		}
		if (inlineSnippets.length) {
			if (isPhp) {
				if (!firstFile) firstFile = a;
				else if (SCRIPT_EXT_RE.test(a)) preloads.push({ file: a });
			}
			continue;
		}
		if (isNodeTest) {
			if (prevOption) {
				if (SCRIPT_EXT_RE.test(a)) testFiles.push(a);
				else if (!firstFile) firstFile = a;
				prevOption = false;
				continue;
			}
			testFiles.push(a);
			continue;
		}
		if (prevOption) {
			if (!firstFile) firstFile = a;
			prevOption = false;
			continue;
		}
		if (firstFile) {
			// Structural defense: an unlisted --flag may have consumed `firstFile` as its value,
			// making `a` the real script. Inspect `a` as well when it looks like a script.
			if (!SCRIPT_EXT_RE.test(firstFile) && SCRIPT_EXT_RE.test(a)) {
				firstFile = a;
			} else if (SCRIPT_EXT_RE.test(a)) {
				preloads.push({ file: a });
			}
			continue;
		}
		return withPreloads({ file: a });
	}
	if (inlineSnippets.length) {
		if (isPhp && firstFile) preloads.push({ file: firstFile });
		return withPreloads({ text: inlineSnippets.join("\n") });
	}
	if (isNodeTest) {
		for (; i < argv.length; i++) {
			const r = redirectSpan(argv, i);
			if (r) { i += r - 1; continue; }
			testFiles.push(argv[i]);
		}
		if (testFiles.length) return withPreloads({ file: testFiles[0], files: testFiles });
		if (firstFile) return withPreloads({ file: firstFile, files: [firstFile] });
	}
	if (i < argv.length) return withPreloads({ file: argv[i] });
	if (firstFile) return withPreloads({ file: firstFile });
	const allStdinTexts = [...(heredocs || []), ...hereStrings].filter(Boolean);
	if (allStdinTexts.length) return withPreloads({ text: allStdinTexts.join("\n") });
	if (stdinFile) return withPreloads({ file: stdinFile });
	return withPreloads(undefined);
}

/** 글자 그대로의 문자열 하나를 읽는다. 끼워 넣은 값은 알려진 단순 변수면 펼치고 아니면 불명 표식으로 둔다. */
function expandSimpleVarsInText(str, vars) {
	if (!vars || !vars.size || !str) return str;
	return str
		.replace(/(?<!\\)#\{\s*((?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (m, name) => (vars.has(name) ? vars.get(name) : m))
		.replace(/(?<!\\)#(@@?[A-Za-z_][A-Za-z0-9_]*|\$[A-Za-z_][A-Za-z0-9_]*)/g, (m, name) => (vars.has(name) ? vars.get(name) : m))
		.replace(/(?<!\\)\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => (vars.has("$" + name) ? vars.get("$" + name) : (vars.has(name) ? vars.get(name) : m)))
		.replace(/(?<!\\)\{\$([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => (vars.has("$" + name) ? vars.get("$" + name) : (vars.has(name) ? vars.get(name) : m)))
		.replace(/(?<!\\)\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name) => (vars.has("$" + name) ? vars.get("$" + name) : (vars.has(name) ? vars.get(name) : m)));
}
function readLiteral(t, i, unknown = "$X", vars = null, depth = 0) {
	if (depth > 20) return null;
	const m = t.slice(i).match(/^([rRbBfFuU]{0,2})("""|\x27\x27\x27|["'`])/);
	if (!m) return null;
	const f = /f/i.test(m[1]) || m[2] === "`";
	const q = m[2];
	let k = i + m[0].length;
	let v = "";
	while (k < t.length) {
		if (t.startsWith(q, k)) return [v, k + q.length];
		const c = t[k];
		if (c === "\\") { v += t[k + 1] ?? ""; k += 2; continue; }
		if (q === '"' && vars && vars.size) {
			if (c === "$" && t[k + 1] === "{") {
				const vm = t.slice(k).match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/);
				if (vm) {
					const val = vars.has("$" + vm[1]) ? vars.get("$" + vm[1]) : (vars.has(vm[1]) ? vars.get(vm[1]) : null);
					if (val !== null) { v += val; k += vm[0].length; continue; }
				}
			} else if (c === "{" && t[k + 1] === "$") {
				const vm = t.slice(k).match(/^\{\$([A-Za-z_][A-Za-z0-9_]*)\}/);
				if (vm) {
					const val = vars.has("$" + vm[1]) ? vars.get("$" + vm[1]) : (vars.has(vm[1]) ? vars.get(vm[1]) : null);
					if (val !== null) { v += val; k += vm[0].length; continue; }
				}
			} else if (c === "#" && t[k + 1] === "{") {
				const vm = t.slice(k).match(/^#\{\s*((?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*)\s*\}/);
				if (vm && vars.has(vm[1])) { v += vars.get(vm[1]); k += vm[0].length; continue; }
			} else if (c === "#" && (t[k + 1] === "@" || t[k + 1] === "$")) {
				const vm = t.slice(k).match(/^#(@@?[A-Za-z_][A-Za-z0-9_]*|\$[A-Za-z_][A-Za-z0-9_]*)/);
				if (vm && vars.has(vm[1])) { v += vars.get(vm[1]); k += vm[0].length; continue; }
			} else if (c === "$" && /[A-Za-z_]/.test(t[k + 1] || "")) {
				const vm = t.slice(k).match(/^\$([A-Za-z_][A-Za-z0-9_]*)/);
				if (vm) {
					const val = vars.has("$" + vm[1]) ? vars.get("$" + vm[1]) : (vars.has(vm[1]) ? vars.get(vm[1]) : null);
					if (val !== null) { v += val; k += vm[0].length; continue; }
				}
			}
		}
		if (f && ((q === "`" && c === "$" && t[k + 1] === "{") || (q !== "`" && c === "{" && t[k + 1] !== "{"))) {
			if (q === "`") k++; // advance onto '{'
			let d = 1;
			k++;
			let tplLastTok = "";
			while (k < t.length && d > 0) {
				const ch = t[k];
				if (ch === "\\" && k + 1 < t.length) { k += 2; continue; }
				if (q === "`") {
					if (ch === "/" && t[k + 1] === "/") {
						while (k < t.length && t[k] !== "\n" && t[k] !== "\r") k++;
						continue;
					}
					if (ch === "/" && t[k + 1] === "*") {
						const endC = t.indexOf("*/", k + 2);
						k = endC < 0 ? t.length : endC + 2;
						continue;
					}
					if (ch === "/") {
						const jsReEnd = eaScanJsRegex(t, k, tplLastTok);
						if (jsReEnd >= 0) { k = jsReEnd + 1; tplLastTok = "0"; continue; }
					}
					if (ch === "'" || ch === '"' || ch === "`") {
						const nested = readLiteral(t, k, unknown, vars, depth + 1);
						if (nested) { k = nested[1]; tplLastTok = "0"; continue; }
						k = t.length;
						break;
					}
				} else {
					if (ch === "#") {
						while (k < t.length && t[k] !== "\n" && t[k] !== "\r") k++;
						continue;
					}
					if (ch === "'" || ch === '"') {
						const nested = readLiteral(t, k, unknown, vars, depth + 1);
						if (nested) { k = nested[1]; continue; }
						k = t.length;
						break;
					}
				}
				if (ch === "{") { d++; tplLastTok = "{"; }
				else if (ch === "}") { d--; tplLastTok = "}"; }
				else if (q === "`") {
					if (ch === "\n" || ch === "\r") tplLastTok = ch;
					else if (!/\s/.test(ch)) {
						if (/[A-Za-z_$]/.test(ch) && (k === 0 || !/[A-Za-z0-9_$]/.test(t[k - 1]))) {
							let wEnd = k + 1;
							while (wEnd < t.length && /[A-Za-z0-9_$]/.test(t[wEnd])) wEnd++;
							tplLastTok = t.slice(k, wEnd);
							k = wEnd;
							continue;
						} else if (/[0-9]/.test(ch) && (k === 0 || !/[A-Za-z0-9_$]/.test(t[k - 1]))) {
							tplLastTok = "0";
						} else if (!/[A-Za-z0-9_$]/.test(ch)) {
							tplLastTok = ch;
						}
					}
				}
				k++;
			}
			v += unknown;
			continue;
		}
		v += c;
		k++;
	}
	return null;
}

/** 문자열 리터럴·단순 변수 연접("a" + "b", "a" . "b", $a . $b)을 접어 하나의 리터럴로 읽는다. */
function readLiteralOrVar(t, i, unknown = "$X", vars = null) {
	const lit = readLiteral(t, i, unknown, vars);
	if (lit) return lit;
	if (vars && vars.size) {
		const vm = t.slice(i).match(/^((?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*)/);
		if (vm) {
			const name = vm[1];
			if (vars.has(name)) return [vars.get(name), i + name.length];
		}
	}
	return null;
}
function readConcatLiteral(t, i, unknown = "$X", vars = null) {
	const first = readLiteralOrVar(t, i, unknown, vars);
	if (!first) return null;
	let val = first[0];
	let end = first[1];
	while (end < t.length) {
		const m = t.slice(end).match(/^\s*(?:\+|\.)\s*/);
		if (!m) break;
		const next = readLiteralOrVar(t, end + m[0].length, unknown, vars);
		if (!next) break;
		val += next[0];
		end = next[1];
	}
	return [val, end];
}
function collectSimpleStringVars(text) {
	const vars = new Map();
	const src = String(text || "");
	const assignRe = /(?:^|[;\n\r{}]|<\?(?:php)?\b)\s*(?:(?:const|let|var|my|our|local)\s+)?((?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*)\s*(\.=|\+=|=)(?!=)\s*/g;
	let m;
	while ((m = assignRe.exec(src)) !== null) {
		const name = m[1];
		const op = m[2];
		const rhsStart = m.index + m[0].length;
		const lit = readConcatLiteral(src, rhsStart, "$X", vars);
		if (!lit) continue;
		const after = src.slice(lit[1]).match(/^[ \t]*(?:$|;|\r|\n|\})/);
		if (!after) continue;
		if ((op === ".=" || op === "+=") && vars.has(name)) {
			vars.set(name, vars.get(name) + lit[0]);
		} else if (op === "=") {
			vars.set(name, lit[0]);
		}
	}
	return vars;
}
function readDelimitedExec(text, k) {
	let p = k;
	if (text[p] === "%" && text[p + 1] === "x" && (p === 0 || !/[\w$]/.test(text[p - 1]))) {
		p += 2;
	} else if (text[p] === "q" && text[p + 1] === "x" && (p === 0 || !/[\w$]/.test(text[p - 1]))) {
		p += 2;
		while (p < text.length && /\s/.test(text[p])) p++;
		if (text[p] === "=" && text[p + 1] === ">") return null;
	} else {
		return null;
	}
	if (p >= text.length) return null;
	const open = text[p];
	const PAIRS = { "(": ")", "{": "}", "[": "]", "<": ">" };
	if (PAIRS[open]) {
		const close = PAIRS[open];
		let depth = 1;
		let body = "";
		for (let i = p + 1; i < text.length; i++) {
			const ch = text[i];
			if (ch === "\\" && i + 1 < text.length) {
				body += text[++i];
				continue;
			}
			if (ch === open) { depth++; body += ch; continue; }
			if (ch === close) {
				depth--;
				if (depth === 0) return [body, i + 1];
				body += ch;
				continue;
			}
			body += ch;
		}
		return [body, text.length];
	}
	if (/[^\w\s\\]/.test(open)) {
		let body = "";
		for (let i = p + 1; i < text.length; i++) {
			const ch = text[i];
			if (ch === "\\" && i + 1 < text.length) {
				body += text[++i];
				continue;
			}
			if (ch === open) return [body, i + 1];
			body += ch;
		}
		return [body, text.length];
	}
	return null;
}

/** 여는 괄호 다음(i)부터 짝이 맞는 닫는 괄호까지의 글. */
function balanced(t, i, open, close) {
	let d = 1;
	for (let k = i; k < t.length && k < i + 4000; k++) {
		const lit = /["'`]/.test(t[k]) ? readLiteral(t, k) : null;
		if (lit) { k = lit[1] - 1; continue; }
		if (t[k] === open) d++;
		else if (t[k] === close && --d === 0) return t.slice(i, k);
	}
	return null;
}

/** 목록 글("a", "b", x)의 원소. 글자 그대로가 아니면 불명 표식. */
function listItems(t, unknown = "$X", vars = null) {
	const items = [];
	let k = 0;
	while (k < t.length) {
		while (k < t.length && /[\s,]/.test(t[k])) k++;
		if (k >= t.length) break;
		const lit = readConcatLiteral(t, k, unknown, vars);
		let end = k;
		let d = 0;
		for (; end < t.length; end++) {
			const l = /["'`]/.test(t[end]) ? readLiteral(t, end) : null;
			if (l) { end = l[1] - 1; continue; }
			if ("([{".includes(t[end])) d++;
			else if (")]}".includes(t[end])) d--;
			else if (t[end] === "," && d === 0) break;
		}
		items.push(lit && !t.slice(lit[1], end).trim() ? lit[0] : unknown);
		k = end + 1;
	}
	return items;
}

/**
 * 해석기 프로그램 글에서 다른 프로그램을 띄우는 자리(subprocess.run, os.system, spawn, execSync …)를 찾아 셸 명령 글로 옮긴다.
 * 첫 인자가 글자 그대로의 문자열이면 그 문자열(셸 명령)이나, 뒤따르는 목록과 합친 argv 다. 목록이면 그 원소들이다(설계 검수 18회차 3번).
 */
const GENERIC_CALL = /(?:::)?[A-Za-z_$][\w$]*(?:(?:\.|::)[A-Za-z_$][\w$]*)*\s*\(/y;
const GATED_HEAD = /^(?:agy|gemini|grok|qwen|opencode|aider|goose|cursor-agent|crush|kimi|droid|claude|codex|az|[\w.-]*deploy[\w.-]*)$/;
const SPAWN_CALL = /(?:asyncio\.create_subprocess_(?:exec|shell)|create_subprocess_(?:exec|shell)|subprocess\.(?:run|call|Popen|check_output|check_call|getoutput|getstatusoutput)|os\.(?:system|popen|exec[lv]p?e?)|(?:::)?Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)|(?:::)?(?:Kernel(?:\.|::)(?:spawn|system|exec)|(?:Process|PTY)(?:\.|::)spawn)|(?:::)?IO(?:\.|::)popen|readpipe|pcntl_exec|shell_exec|passthru|proc_open|popen|system|spawnSync|spawn|execFileSync|execFile|execSync|exec|execa(?:Sync|Command|CommandSync)?|Bun\.spawn(?:Sync)?|Deno\.Command|pexpect\.spawn)\s*\(/y;
const UNPAREN_RUBY_SPAWN = /(?:(?:::)?Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)|(?:::)?(?:Kernel(?:\.|::)(?:spawn|system|exec)|(?:Process|PTY)(?:\.|::)spawn)|(?:::)?IO(?:\.|::)popen|system|exec|spawn|readpipe)[ \t]+(?!\()/y;
/** 코드 자리(문자열·주석 밖)에 있는 호출만 센다. 예시 글 속의 "execSync('agy …')" 는 호출이 아니다. */
// 프로세스를 띄우는 모듈에서 가져온 이름(별명 포함)을 모은다(설계 검수 21회차 3번: from subprocess import run, import subprocess as sp, { execSync: sh }).
function spawnAliases(text, py) {
	const names = new Set(), prefixes = new Set();
	const t = String(text || "");
	if (py) {
		for (const m of t.matchAll(/^\s*import\s+(?:subprocess|os|asyncio|pexpect|sh|plumbum)\s+as\s+(\w+)/gm)) prefixes.add(m[1]);
		for (const m of t.matchAll(/^\s*from\s+(?:subprocess|os|asyncio(?:\.subprocess)?|pexpect|sh)\s+import\s+\(?([^)\n]+)\)?/gm)) {
			for (const part of m[1].split(",")) { const w = part.trim().split(/\s+as\s+/); const n = (w[1] || w[0]).trim(); if (/^\w+$/.test(n)) names.add(n); }
		}
	} else {
		const mod = `["'](?:node:)?(?:child_process|execa|zx|shelljs|cross-spawn)["']`;
		for (const m of t.matchAll(new RegExp(`\\{([^}]*)\\}\\s*=\\s*(?:await\\s+import\\(|require\\()\\s*${mod}`, "g"))) for (const part of m[1].split(",")) { const w = part.split(":"); const n = (w[1] || w[0]).trim(); if (/^[\w$]+$/.test(n)) names.add(n); }
		for (const m of t.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*${mod}`, "g"))) for (const part of m[1].split(",")) { const w = part.trim().split(/\s+as\s+/); const n = (w[1] || w[0]).trim(); if (/^[\w$]+$/.test(n)) names.add(n); }
		for (const m of t.matchAll(new RegExp(`import\\s+(?:\\*\\s+as\\s+)?([\\w$]+)\\s+from\\s*${mod}`, "g"))) { prefixes.add(m[1]); names.add(m[1]); }
		for (const m of t.matchAll(new RegExp(`(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*(?:await\\s+import\\(|require\\()\\s*${mod}\\s*\\)`, "g"))) prefixes.add(m[1]);
		for (const m of t.matchAll(new RegExp(`(?:const|let|var)\\s+([\\w$]+)\\s*=\\s*require\\(\\s*${mod}\\s*\\)\\.[\\w$]+`, "g"))) names.add(m[1]);
	}
	const esc = (x) => x.replace(/[$]/g, "\\$");
	const parts = [...[...names].map(esc), ...[...prefixes].map((p) => `${esc(p)}\\.[\\w$]+`)];
	return parts.length ? new RegExp(`(?:${parts.join("|")})\\s*\\(`, "y") : null;
}
const EA_RUBY_PAIRS = { "(": ")", "[": "]", "{": "}", "<": ">" };
function eaSkipRubyCharOrGlobal(src, idx) {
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
const EA_JS_REGEX_ALLOW_PREV = new Set(["", "expr_op", "stmt_op", "arrow", "ctrl_close", "expr_kw", "expr_kw_nl", "stmt_kw"]);
function eaStripTrailingJsComments(text) {
	const s = String(text || "");
	let lastCodeEnd = 0;
	let lq = "";
	let prevTok = "";
	const tplDepths = [];
	const parenStack = [];
	const braceStack = [];
	const pendingExprBrace = [];
	const ternaryStack = [];
	let asyncWasExpr = false;
	for (let k = 0; k < s.length; k++) {
		const ch = s[k];
		if (lq) {
			if (ch === "\\" && k + 1 < s.length) { k++; lastCodeEnd = k + 1; continue; }
			if (lq === "`" && ch === "$" && s[k + 1] === "{") { tplDepths.push(1); lq = ""; prevTok = "expr_op"; asyncWasExpr = false; k++; lastCodeEnd = k + 1; continue; }
			if (ch === lq) { lq = ""; prevTok = "val"; asyncWasExpr = false; }
			lastCodeEnd = k + 1;
			continue;
		}
		if (ch === "/" && s[k + 1] === "/") {
			k += 2;
			while (k < s.length && s[k] !== "\n" && s[k] !== "\r") k++;
			k--;
			continue;
		}
		if (ch === "/" && s[k + 1] === "*") {
			const endB = s.indexOf("*/", k + 2);
			if (endB < 0) break;
			if (/[\n\r]/.test(s.slice(k + 2, endB))) {
				if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
				asyncWasExpr = false;
			}
			k = endB + 1;
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
			asyncWasExpr = false;
			continue;
		}
		if (/\s/.test(ch)) continue;
		if (ch === "'" || ch === '"' || ch === "`") { lq = ch; prevTok = "val"; asyncWasExpr = false; lastCodeEnd = k + 1; continue; }
		if (ch === "/" && EA_JS_REGEX_ALLOW_PREV.has(prevTok)) {
			let j = k + 1;
			let inClass = false;
			let closed = false;
			while (j < s.length) {
				const rc = s[j];
				if (rc === "\n" || rc === "\r") break;
				if (rc === "\\" && j + 1 < s.length) { j += 2; continue; }
				if (rc === "[") inClass = true;
				else if (rc === "]") inClass = false;
				else if (rc === "/" && !inClass) { closed = true; break; }
				j++;
			}
			if (closed) {
				while (j + 1 < s.length && /[A-Za-z]/.test(s[j + 1])) j++;
				k = j;
				lastCodeEnd = j + 1;
				prevTok = "val";
				asyncWasExpr = false;
				continue;
			}
		}
		if (/[A-Za-z_$]/.test(ch)) {
			let end = k + 1;
			while (end < s.length && /[A-Za-z0-9_$]/.test(s[end])) end++;
			const word = s.slice(k, end);
			const wasAsyncExpr = asyncWasExpr;
			asyncWasExpr = false;
			if (prevTok === ".") prevTok = "val";
			else if (word === "async") {
				asyncWasExpr = prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow";
				prevTok = "val";
			} else if (word === "function") {
				if (prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow" || wasAsyncExpr) {
					pendingExprBrace.push({ parenDepth: parenStack.length, braceDepth: braceStack.length, kind: "fn", sawParams: false });
				}
				prevTok = "val";
			} else if (word === "class") {
				if (prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow") {
					pendingExprBrace.push({ parenDepth: parenStack.length, braceDepth: braceStack.length, kind: "class", sawParams: true });
				}
				prevTok = "val";
			} else if (word === "for") prevTok = "ctrl_for";
			else if (word === "await" && prevTok === "ctrl_for") prevTok = "ctrl";
			else if (/^(?:if|while|with)$/.test(word)) prevTok = "ctrl";
			else if (/^(?:return|throw|yield)$/.test(word)) prevTok = "expr_kw_nl";
			else if (/^(?:case|in|of|instanceof|extends|typeof|void|delete|await|new)$/.test(word)) prevTok = "expr_kw";
			else if (/^(?:else|do|default)$/.test(word)) prevTok = "stmt_kw";
			else if (/^(?:break|continue)$/.test(word)) prevTok = "stmt_kw_nl";
			else prevTok = "val";
			k = end - 1;
			lastCodeEnd = end;
			continue;
		}
		asyncWasExpr = false;
		if (tplDepths.length > 0) {
			if (ch === "{") tplDepths[tplDepths.length - 1]++;
			else if (ch === "}") {
				tplDepths[tplDepths.length - 1]--;
				if (tplDepths[tplDepths.length - 1] === 0) { tplDepths.pop(); lq = "`"; prevTok = "val"; lastCodeEnd = k + 1; continue; }
			}
		}
		if (ch === "(") { parenStack.push(prevTok === "ctrl" || prevTok === "ctrl_for"); prevTok = "expr_op"; }
		else if (ch === ")") {
			prevTok = parenStack.pop() ? "ctrl_close" : "val";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth > parenStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length) ternaryStack.pop();
			const topFn = pendingExprBrace[pendingExprBrace.length - 1];
			if (topFn && topFn.kind === "fn" && topFn.parenDepth === parenStack.length && topFn.braceDepth === braceStack.length) topFn.sawParams = true;
		}
		else if (ch === "{") {
			const topHdr = pendingExprBrace[pendingExprBrace.length - 1];
			const isPendingExprBody = Boolean(topHdr && topHdr.parenDepth === parenStack.length && topHdr.braceDepth === braceStack.length && (topHdr.kind === "class" || topHdr.sawParams));
			if (isPendingExprBody) pendingExprBrace.pop();
			braceStack.push(isPendingExprBody ? "expr_block" : ((prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl") ? "obj" : "block"));
			prevTok = "stmt_op";
		}
		else if (ch === "}") {
			const closedBrace = braceStack.pop();
			prevTok = (closedBrace === "obj" || closedBrace === "expr_block") ? "val" : "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth > braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length) ternaryStack.pop();
		}
		else if (ch === ";") {
			prevTok = "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth === parenStack.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth === braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth === parenStack.length && ternaryStack[ternaryStack.length - 1].braceDepth === braceStack.length) ternaryStack.pop();
		}
		else if (ch === "=" && s[k + 1] === ">") { k++; prevTok = "arrow"; lastCodeEnd = k + 1; continue; }
		else if (ch === "." && s[k + 1] === "." && s[k + 2] === ".") { k += 2; prevTok = "expr_op"; lastCodeEnd = k + 1; continue; }
		else if (ch === ".") { prevTok = "."; }
		else if (ch === "?" && s[k + 1] === "?") { k++; prevTok = "expr_op"; lastCodeEnd = k + 1; continue; }
		else if (ch === "?" && s[k + 1] === "." && !/[0-9]/.test(s[k + 2] || "")) { k++; prevTok = "."; lastCodeEnd = k + 1; continue; }
		else if (ch === "?") { ternaryStack.push({ parenDepth: parenStack.length, braceDepth: braceStack.length }); prevTok = "expr_op"; }
		else if (ch === ":") {
			while (ternaryStack.length && (ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length || ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length)) ternaryStack.pop();
			const topTern = ternaryStack[ternaryStack.length - 1];
			if (topTern && topTern.parenDepth === parenStack.length && topTern.braceDepth === braceStack.length) {
				ternaryStack.pop();
				prevTok = "expr_op";
			} else if (braceStack[braceStack.length - 1] === "obj") {
				prevTok = "expr_op";
			} else {
				prevTok = "stmt_op";
			}
		}
		else if ((ch === "+" || ch === "-") && s[k + 1] === ch) { k++; prevTok = ch === "+" ? "++" : "--"; lastCodeEnd = k + 1; continue; }
		else if (/[=[,!|&+\-*%^~<>\/]/.test(ch)) { prevTok = "expr_op"; }
		else { prevTok = "val"; }
		lastCodeEnd = k + 1;
	}
	return s.slice(0, lastCodeEnd);
}
function eaStripTrailingJsSameLineComments(text) {
	const s = String(text || "");
	let lastCodeEnd = 0;
	let sawNewline = false;
	let lq = "";
	let prevTok = "";
	const tplDepths = [];
	const parenStack = [];
	const braceStack = [];
	const pendingExprBrace = [];
	const ternaryStack = [];
	let asyncWasExpr = false;
	for (let k = 0; k < s.length; k++) {
		const ch = s[k];
		if (lq) {
			if (ch === "\\" && k + 1 < s.length) { k++; lastCodeEnd = k + 1; sawNewline = false; continue; }
			if (lq === "`" && ch === "$" && s[k + 1] === "{") { tplDepths.push(1); lq = ""; prevTok = "expr_op"; asyncWasExpr = false; k++; lastCodeEnd = k + 1; sawNewline = false; continue; }
			if (ch === lq) { lq = ""; prevTok = "val"; asyncWasExpr = false; }
			lastCodeEnd = k + 1;
			sawNewline = false;
			continue;
		}
		if (ch === "/" && s[k + 1] === "/") {
			k += 2;
			while (k < s.length && s[k] !== "\n" && s[k] !== "\r") k++;
			lastCodeEnd = k;
			sawNewline = false;
			k--;
			continue;
		}
		if (ch === "/" && s[k + 1] === "*") {
			const endB = s.indexOf("*/", k + 2);
			if (endB < 0) {
				if (/[\n\r]/.test(s.slice(k + 2))) sawNewline = true;
				break;
			}
			if (/[\n\r]/.test(s.slice(k + 2, endB))) {
				sawNewline = true;
				if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
				asyncWasExpr = false;
			}
			k = endB + 1;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") continue;
		if (ch === "\n" || ch === "\r") {
			if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
			asyncWasExpr = false;
			lastCodeEnd = k + 1;
			sawNewline = false;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") { lq = ch; prevTok = "val"; asyncWasExpr = false; lastCodeEnd = k + 1; sawNewline = false; continue; }
		if (ch === "/" && EA_JS_REGEX_ALLOW_PREV.has(prevTok)) {
			let j = k + 1;
			let inClass = false;
			let closed = false;
			while (j < s.length) {
				const rc = s[j];
				if (rc === "\n" || rc === "\r") break;
				if (rc === "\\" && j + 1 < s.length) { j += 2; continue; }
				if (rc === "[") inClass = true;
				else if (rc === "]") inClass = false;
				else if (rc === "/" && !inClass) { closed = true; break; }
				j++;
			}
			if (closed) {
				while (j + 1 < s.length && /[A-Za-z]/.test(s[j + 1])) j++;
				k = j;
				lastCodeEnd = j + 1;
				sawNewline = false;
				prevTok = "val";
				asyncWasExpr = false;
				continue;
			}
		}
		if (/[A-Za-z_$]/.test(ch)) {
			let end = k + 1;
			while (end < s.length && /[A-Za-z0-9_$]/.test(s[end])) end++;
			const word = s.slice(k, end);
			const wasAsyncExpr = asyncWasExpr;
			asyncWasExpr = false;
			if (prevTok === ".") prevTok = "val";
			else if (word === "async") {
				asyncWasExpr = prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow";
				prevTok = "val";
			} else if (word === "function") {
				if (prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow" || wasAsyncExpr) {
					pendingExprBrace.push({ parenDepth: parenStack.length, braceDepth: braceStack.length, kind: "fn", sawParams: false });
				}
				prevTok = "val";
			} else if (word === "class") {
				if (prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow") {
					pendingExprBrace.push({ parenDepth: parenStack.length, braceDepth: braceStack.length, kind: "class", sawParams: true });
				}
				prevTok = "val";
			} else if (word === "for") prevTok = "ctrl_for";
			else if (word === "await" && prevTok === "ctrl_for") prevTok = "ctrl";
			else if (/^(?:if|while|with)$/.test(word)) prevTok = "ctrl";
			else if (/^(?:return|throw|yield)$/.test(word)) prevTok = "expr_kw_nl";
			else if (/^(?:case|in|of|instanceof|extends|typeof|void|delete|await|new)$/.test(word)) prevTok = "expr_kw";
			else if (/^(?:else|do|default)$/.test(word)) prevTok = "stmt_kw";
			else if (/^(?:break|continue)$/.test(word)) prevTok = "stmt_kw_nl";
			else prevTok = "val";
			k = end - 1;
			lastCodeEnd = end;
			sawNewline = false;
			continue;
		}
		asyncWasExpr = false;
		if (tplDepths.length > 0) {
			if (ch === "{") tplDepths[tplDepths.length - 1]++;
			else if (ch === "}") {
				tplDepths[tplDepths.length - 1]--;
				if (tplDepths[tplDepths.length - 1] === 0) { tplDepths.pop(); lq = "`"; prevTok = "val"; lastCodeEnd = k + 1; sawNewline = false; continue; }
			}
		}
		if (ch === "(") { parenStack.push(prevTok === "ctrl" || prevTok === "ctrl_for"); prevTok = "expr_op"; }
		else if (ch === ")") {
			prevTok = parenStack.pop() ? "ctrl_close" : "val";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth > parenStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length) ternaryStack.pop();
			const topFn = pendingExprBrace[pendingExprBrace.length - 1];
			if (topFn && topFn.kind === "fn" && topFn.parenDepth === parenStack.length && topFn.braceDepth === braceStack.length) topFn.sawParams = true;
		}
		else if (ch === "{") {
			const topHdr = pendingExprBrace[pendingExprBrace.length - 1];
			const isPendingExprBody = Boolean(topHdr && topHdr.parenDepth === parenStack.length && topHdr.braceDepth === braceStack.length && (topHdr.kind === "class" || topHdr.sawParams));
			if (isPendingExprBody) pendingExprBrace.pop();
			braceStack.push(isPendingExprBody ? "expr_block" : ((prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl") ? "obj" : "block"));
			prevTok = "stmt_op";
		}
		else if (ch === "}") {
			const closedBrace = braceStack.pop();
			prevTok = (closedBrace === "obj" || closedBrace === "expr_block") ? "val" : "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth > braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length) ternaryStack.pop();
		}
		else if (ch === ";") {
			prevTok = "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth === parenStack.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth === braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth === parenStack.length && ternaryStack[ternaryStack.length - 1].braceDepth === braceStack.length) ternaryStack.pop();
		}
		else if (ch === "=" && s[k + 1] === ">") { k++; prevTok = "arrow"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === "." && s[k + 1] === "." && s[k + 2] === ".") { k += 2; prevTok = "expr_op"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === ".") { prevTok = "."; }
		else if (ch === "?" && s[k + 1] === "?") { k++; prevTok = "expr_op"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === "?" && s[k + 1] === "." && !/[0-9]/.test(s[k + 2] || "")) { k++; prevTok = "."; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === "?") { ternaryStack.push({ parenDepth: parenStack.length, braceDepth: braceStack.length }); prevTok = "expr_op"; }
		else if (ch === ":") {
			while (ternaryStack.length && (ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length || ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length)) ternaryStack.pop();
			const topTern = ternaryStack[ternaryStack.length - 1];
			if (topTern && topTern.parenDepth === parenStack.length && topTern.braceDepth === braceStack.length) {
				ternaryStack.pop();
				prevTok = "expr_op";
			} else if (braceStack[braceStack.length - 1] === "obj") {
				prevTok = "expr_op";
			} else {
				prevTok = "stmt_op";
			}
		}
		else if ((ch === "+" || ch === "-") && s[k + 1] === ch) { k++; prevTok = ch === "+" ? "++" : "--"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (/[=[,!|&+\-*%^~<>\/]/.test(ch)) { prevTok = "expr_op"; }
		else { prevTok = "val"; }
		lastCodeEnd = k + 1;
		sawNewline = false;
	}
	return { text: s.slice(0, lastCodeEnd), sawNewline, prevTok };
}
function eaEndsWithJsControlKeyword(text) {
	const cleaned = eaStripTrailingJsComments(text);
	const m = cleaned.match(/(?:^|[^A-Za-z0-9_$])(if|while|for|with|await)$/);
	if (!m) return false;
	const beforeKw = eaStripTrailingJsComments(cleaned.slice(0, cleaned.length - m[1].length));
	if (beforeKw.endsWith(".")) return false;
	if (m[1] === "await") {
		const fm = beforeKw.match(/(?:^|[^A-Za-z0-9_$])(for)$/);
		if (!fm) return false;
		return !eaStripTrailingJsComments(beforeKw.slice(0, beforeKw.length - 3)).endsWith(".");
	}
	return true;
}
function eaEndsWithJsRegexKeyword(text, includeBreakContinue = false) {
	const cleaned = eaStripTrailingJsComments(text);
	const re = includeBreakContinue
		? /(?:^|[^A-Za-z0-9_$])(return|throw|case|in|of|instanceof|extends|typeof|void|delete|yield|await|new|else|do|default|break|continue)$/
		: /(?:^|[^A-Za-z0-9_$])(return|throw|case|in|of|instanceof|extends|typeof|void|delete|yield|await|new|else|do|default)$/;
	const m = cleaned.match(re);
	if (!m) return false;
	const beforeKw = eaStripTrailingJsComments(cleaned.slice(0, cleaned.length - m[1].length));
	return !beforeKw.endsWith(".");
}
function eaScanJsRegex(src, idx, _lastTok) {
	if (src[idx] !== "/") return -1;
	const next = src[idx + 1];
	if (!next || next === "/" || next === "*" || next === "\n" || next === "\r") return -1;
	const { text: beforeSameLine, sawNewline, prevTok } = eaStripTrailingJsSameLineComments(src.slice(0, idx));
	let canStart = false;
	let nlAfterExpr = false;
	if (!beforeSameLine || prevTok === "") {
		canStart = true;
	} else if (sawNewline || /[\n\r]$/.test(beforeSameLine)) {
		canStart = true;
		if (!EA_JS_REGEX_ALLOW_PREV.has(prevTok) && prevTok !== "stmt_kw_nl") {
			nlAfterExpr = true;
		}
	} else if (EA_JS_REGEX_ALLOW_PREV.has(prevTok)) {
		canStart = true;
	}
	if (!canStart) return -1;
	if (nlAfterExpr && (next === " " || next === "\t")) return -1;
	let inClass = false;
	for (let j = idx + 1; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\n" || ch === "\r") return -1;
		if (ch === "\\" && j + 1 < src.length && src[j + 1] !== "\n" && src[j + 1] !== "\r") { j++; continue; }
		if (nlAfterExpr && (ch === '"' || ch === "'" || ch === "`")) return -1;
		if (ch === "[" && !inClass) { inClass = true; continue; }
		if (ch === "]" && inClass) { inClass = false; continue; }
		if (nlAfterExpr && !inClass && (ch === ";" || ch === "(" || ch === "+" || ch === "-" || ch === "*" || ch === ",")) return -1;
		if (ch === "/" && !inClass) {
			if (nlAfterExpr) {
				const afterClose = src[j + 1] || "";
				if (afterClose === "*" || afterClose === "/") return -1;
				const body = src.slice(idx + 1, j);
				if (/^\s*(?:\d+(?:\.\d+)?|[A-Za-z_$][A-Za-z0-9_$]*)\s*$/.test(body) && /^[0-9(\s]/.test(afterClose)) return -1;
			}
			while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
			return j;
		}
	}
	return -1;
}
function eaScanBalancedRubyInterp(src, startIdx) {
	let depth = 1, i = startIdx + 1;
	for (; i < src.length && depth > 0; i++) {
		const ch = src[i];
		if (ch === "\\" && i + 1 < src.length) { i++; continue; }
		if (ch === "#") { while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++; continue; }
		if (ch === "?" || ch === "$") { const rbEnd = eaSkipRubyCharOrGlobal(src, i); if (rbEnd >= 0) { i = rbEnd; continue; } }
		if (ch === "%") { const pct = eaScanRubyPercent(src, i); if (pct) { i = pct.end; continue; } }
		if (ch === "/") { const reEnd = eaScanRubyRegex(src, i); if (reEnd !== null) { i = reEnd; continue; } }
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (q === '"' && src[i] === "#" && src[i + 1] === "{") { i = eaScanBalancedRubyInterp(src, i + 1); continue; }
				if (src[i] === q) break;
			}
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") depth--;
	}
	return i - 1;
}
function eaScanRubyPercent(src, idx) {
	if (src[idx] !== "%" || (idx > 0 && /[\w$\)\]"']/.test(src[idx - 1]))) return null;
	let type = "", delimPos = idx + 1, bareNonPaired = false;
	if (delimPos < src.length && "qQrRwWiIsx".includes(src[delimPos])) { type = src[delimPos]; delimPos++; }
	else if (delimPos < src.length && EA_RUBY_PAIRS[src[delimPos]]) { type = ""; }
	else if (delimPos < src.length && /[^\w\s\\]/.test(src[delimPos]) && src[delimPos] !== "=") {
		const oc = src[delimPos];
		if ((oc === "+" || oc === "-") && delimPos + 1 < src.length && /\d/.test(src[delimPos + 1])) return null;
		type = "";
		bareNonPaired = true;
	} else return null;
	if (delimPos >= src.length) return null;
	const open = src[delimPos];
	if (!EA_RUBY_PAIRS[open] && (!/[^\w\s\\]/.test(open) || open === "=")) return null;
	const close = EA_RUBY_PAIRS[open] || open;
	const paired = Boolean(EA_RUBY_PAIRS[open]);
	const interpolates = type === "" || "QrWIx".includes(type);
	const interps = [];
	let depth = 1, j = delimPos + 1, closed = false;
	for (; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (interpolates && ch === "#" && src[j + 1] === "{") {
			const endBrace = eaScanBalancedRubyInterp(src, j + 1);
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
function eaScanRubyRegex(src, idx, interpsOut = null) {
	if (src[idx] !== "/") return null;
	const next = src[idx + 1];
	if (!next || next === "/" || next === "*" || next === "=" || next === " " || next === "\t" || next === "\n" || next === "\r") return null;
	if (idx > 0 && /[A-Za-z0-9_$\)\]]/.test(src[idx - 1])) return null;
	let inClass = false;
	for (let j = idx + 1; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (ch === "#" && src[j + 1] === "{") {
			const endBrace = eaScanBalancedRubyInterp(src, j + 1);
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
function eaExtractRubyInterpolations(code, depth = 0) {
	if (depth > 5) return [];
	const src = String(code || "");
	const found = [];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") { while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++; continue; }
		if (ch === "?" || ch === "$") { const rbEnd = eaSkipRubyCharOrGlobal(src, i); if (rbEnd >= 0) { i = rbEnd; continue; } }
		if (ch === "%") {
			const pct = eaScanRubyPercent(src, i);
			if (pct) {
				for (const expr of pct.interps) { found.push(expr); found.push(...eaExtractRubyInterpolations(expr, depth + 1)); }
				i = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const reInterps = [];
			const reEnd = eaScanRubyRegex(src, i, reInterps);
			if (reEnd !== null) {
				for (const expr of reInterps) { found.push(expr); found.push(...eaExtractRubyInterpolations(expr, depth + 1)); }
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
					const endBrace = eaScanBalancedRubyInterp(src, i + 1);
					const expr = src.slice(i + 2, endBrace);
					found.push(expr);
					found.push(...eaExtractRubyInterpolations(expr, depth + 1));
					i = endBrace;
					continue;
				}
				if (src[i] === '"') break;
			}
		}
	}
	return found;
}
function codeCalls(text, py, backtickExec = false) {
	const found = [];
	const alias = spawnAliases(text, py);
	let lastTok = "";
	for (let k = 0; k < text.length; k++) {
		const c = text[k];
		if (py ? c === "#" : text.startsWith("//", k)) { const nl = text.indexOf("\n", k); k = nl < 0 ? text.length : nl; if (nl >= 0) lastTok = "\n"; continue; }
		if (backtickExec && c === "#") { const nl = text.indexOf("\n", k); k = nl < 0 ? text.length : nl; if (nl >= 0) lastTok = "\n"; continue; }
		if (!py && text.startsWith("/*", k)) { const e = text.indexOf("*/", k + 2); k = e < 0 ? text.length : e + 1; continue; }
		// python 문자열(세 겹 따옴표 및 PEP 701 단일/중첩 f-string 포함)은 통째로 글이다.
		if (py && (c === "'" || c === '"')) {
			const isTriple = text.startsWith(c.repeat(3), k);
			let pStart = k;
			while (pStart > 0 && /[rRbBuUfF]/.test(text[pStart - 1]) && k - pStart < 2) pStart--;
			const pyPrefix = (pStart === 0 || !/[A-Za-z0-9_]/.test(text[pStart - 1])) ? text.slice(pStart, k) : "";
			const isPyFStr = /[fF]/.test(pyPrefix);
			if (isTriple || isPyFStr) {
				const scanPyExpr = (braceIdx, depth) => {
					if (depth > 16) return text.length;
					let j = braceIdx + 1;
					let eDepth = 1;
					let pDepth = 0;
					let inFmt = false;
					while (j < text.length && eDepth > 0) {
						const ec = text[j];
						if (!inFmt) {
							if (ec === "#") {
								while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j++;
								continue;
							}
							if (ec === "'" || ec === '"') {
								j = scanPyStr(j, depth + 1).end;
								continue;
							}
							if (ec === "(" || ec === "[") { pDepth++; j++; continue; }
							if (ec === ")" || ec === "]") { if (pDepth > 0) pDepth--; j++; continue; }
							if (ec === "{") { eDepth++; j++; continue; }
							if (ec === "}") { eDepth--; j++; if (eDepth === 0) return j; continue; }
							if (ec === ":" && eDepth === 1 && pDepth === 0) { inFmt = true; j++; continue; }
							j++;
						} else {
							if (ec === "{") { j = scanPyExpr(j, depth + 1); continue; }
							if (ec === "}") return j + 1;
							j++;
						}
					}
					return j;
				};
				const scanPyStr = (startIdx, depth) => {
					const qch = text[startIdx];
					const triple = text.startsWith(qch.repeat(3), startIdx);
					const delim = triple ? qch.repeat(3) : qch;
					let ps = startIdx;
					while (ps > 0 && /[rRbBuUfF]/.test(text[ps - 1]) && startIdx - ps < 2) ps--;
					const pfx = (ps === 0 || !/[A-Za-z0-9_]/.test(text[ps - 1])) ? text.slice(ps, startIdx) : "";
					const fStr = /[fF]/.test(pfx);
					let j = startIdx + delim.length;
					if (depth > 16) return { end: text.length, closed: false };
					while (j < text.length) {
						const tc = text[j];
						if (tc === "\\" && j + 1 < text.length && (!fStr || text[j + 1] !== "{")) { j += 2; continue; }
						if (fStr && tc === "{") {
							if (text[j + 1] === "{") { j += 2; continue; }
							j = scanPyExpr(j, depth + 1);
							continue;
						}
						if (text.startsWith(delim, j)) {
							return { end: j + delim.length, closed: true };
						}
						if (!triple && (tc === "\n" || tc === "\r")) {
							return { end: j, closed: false };
						}
						j++;
					}
					return { end: text.length, closed: false };
				};
				const sr = scanPyStr(k, 0);
				k = sr.closed ? sr.end - 1 : text.length;
				lastTok = "0";
				continue;
			}
		}
		if (backtickExec && (c === "?" || c === "$")) {
			const rbEnd = eaSkipRubyCharOrGlobal(text, k);
			if (rbEnd >= 0) { k = rbEnd; lastTok = "0"; continue; }
		}
		if (backtickExec && c === "%") {
			const d = readDelimitedExec(text, k);
			if (d) {
				if (d[0].trim()) {
					found.push({ index: k, length: d[1] - k, backtick: true, command: d[0] });
				}
				k = d[1] - 1;
				lastTok = "0";
				continue;
			}
			const pct = eaScanRubyPercent(text, k);
			if (pct) { k = pct.end; lastTok = "0"; continue; }
		}
		if (backtickExec && c === "/") {
			const reEnd = eaScanRubyRegex(text, k);
			if (reEnd !== null) { k = reEnd; lastTok = "0"; continue; }
		}
		if (!py && !backtickExec && c === "/") {
			const jsReEnd = eaScanJsRegex(text, k, lastTok);
			if (jsReEnd >= 0) { k = jsReEnd; lastTok = "0"; continue; }
		}
		if (c === "'" || c === '"') { const l = readLiteral(text, k); k = l ? l[1] - 1 : text.length; lastTok = "0"; continue; }
		if (c === "`") {
			const l = readLiteral(text, k);
			if (backtickExec && l && l[0].trim()) {
				found.push({ index: k, length: l[1] - k, backtick: true, command: l[0] });
			}
			k = l ? l[1] - 1 : text.length;
			lastTok = "0";
			continue;
		}
		if (backtickExec && c === "q") {
			const d = readDelimitedExec(text, k);
			if (d) {
				if (d[0].trim()) {
					found.push({ index: k, length: d[1] - k, backtick: true, command: d[0] });
				}
				k = d[1] - 1;
				lastTok = "0";
				continue;
			}
		}
		if (c === "\n" || c === "\r") {
			lastTok = c;
		} else if (!/\s/.test(c)) {
			if (/[A-Za-z_$]/.test(c) && (k === 0 || !/[A-Za-z0-9_$]/.test(text[k - 1]))) {
				let wEnd = k + 1;
				while (wEnd < text.length && /[A-Za-z0-9_$]/.test(text[wEnd])) wEnd++;
				lastTok = text.slice(k, wEnd);
			} else if (/[0-9]/.test(c) && (k === 0 || !/[A-Za-z0-9_$]/.test(text[k - 1]))) {
				lastTok = "0";
			} else if (!/[A-Za-z0-9_$]/.test(c)) {
				lastTok = c;
			}
		}
		if (backtickExec && (k === 0 || !/[\w$.]/.test(text[k - 1]))) {
			UNPAREN_RUBY_SPAWN.lastIndex = k;
			const um = UNPAREN_RUBY_SPAWN.exec(text);
			if (um) {
				let endP = k + um[0].length;
				let depthB = 0;
				let qChar = "";
				for (; endP < text.length; endP++) {
					const ch = text[endP];
					if (qChar) {
						if (ch === "\\" && endP + 1 < text.length) { endP++; continue; }
						if (ch === qChar) qChar = "";
						continue;
					}
					if (ch === "'" || ch === '"') { qChar = ch; continue; }
					if (ch === "(" || ch === "[" || ch === "{") { depthB++; continue; }
					if (ch === ")" || ch === "]" || ch === "}") {
						if (depthB === 0) break;
						depthB--;
						continue;
					}
					if (depthB === 0 && (ch === "\n" || ch === "\r" || ch === ";" || ch === "#")) break;
				}
				const unparenArgs = text.slice(k + um[0].length, endP).trim();
				if (unparenArgs) {
					found.push({ index: k, length: endP - k, unparenArgs });
					k = endP - 1;
					continue;
				}
			}
		}
		if (k > 0 && /[\w$]/.test(text[k - 1])) continue;
		// 다른 객체의 메서드(RE.exec, db.exec)는 프로그램을 띄우지 않는다. child_process 쪽 이름만 받는다(설계 검수 19회차 약점).
		if (text[k - 1] === "." && !/(?:child_process|childProcess|child|cp|proc|\))\.$/.test(text.slice(Math.max(0, k - 20), k))) {
			GENERIC_CALL.lastIndex = k;
			const g = GENERIC_CALL.exec(text);
			if (g) { found.push({ index: k, length: g[0].length, generic: true }); k += g[0].length - 1; }
			continue;
		}
		SPAWN_CALL.lastIndex = k;
		let m = SPAWN_CALL.exec(text);
		if (!m && alias) { alias.lastIndex = k; m = alias.exec(text); }
		if (m) { found.push({ index: k, length: m[0].length }); k += m[0].length - 1; continue; }
		// 이름을 모르는 호출이라도 첫 인자가 관문 프로그램(에이전트, az, 배포 스크립트)으로 시작하는 목록이나 여러 글자 인자면 띄우기로 본다.
		GENERIC_CALL.lastIndex = k;
		const g = GENERIC_CALL.exec(text);
		if (g) { found.push({ index: k, length: g[0].length, generic: true }); k += g[0].length - 1; }
	}
	return found;
}
function eaExtractPythonFStringExprs(code, depth = 0) {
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
function eaExtractJsTemplateExprs(code) {
	const src = String(code || "");
	const found = [];
	const scanTpl = (startIdx, nestDepth = 0) => {
		if (nestDepth > 12) return src.length - 1;
		let j = startIdx + 1;
		for (; j < src.length; j++) {
			const c = src[j];
			if (c === "\\" && j + 1 < src.length) { j++; continue; }
			if (c === "`") return j;
			if (c === "$" && src[j + 1] === "{") {
				const exprStart = j + 2;
				let bDepth = 1;
				let k = exprStart;
				let lt = "";
				for (; k < src.length && bDepth > 0; k++) {
					const kc = src[k];
					if (kc === "/" && src[k + 1] === "/") {
						while (k + 1 < src.length && src[k + 1] !== "\n" && src[k + 1] !== "\r") k++;
						continue;
					}
					if (kc === "/" && src[k + 1] === "*") {
						const endC = src.indexOf("*/", k + 2);
						k = endC < 0 ? src.length - 1 : endC + 1;
						continue;
					}
					if (kc === "'" || kc === '"') {
						const q = kc;
						for (k++; k < src.length; k++) {
							if (src[k] === "\\" && k + 1 < src.length) { k++; continue; }
							if (src[k] === q) break;
						}
						lt = "0";
						continue;
					}
					if (kc === "`") {
						k = scanTpl(k, nestDepth + 1);
						lt = "0";
						continue;
					}
					if (kc === "/") {
						const reEnd = eaScanJsRegex(src, k, lt);
						if (reEnd >= 0) { k = reEnd; lt = "0"; continue; }
					}
					if (kc === "{") { bDepth++; lt = "{"; continue; }
					if (kc === "}") { bDepth--; lt = "}"; continue; }
					if (kc === "\n" || kc === "\r") lt = kc;
					else if (!/\s/.test(kc)) {
						if (/[A-Za-z_$]/.test(kc) && (k === 0 || !/[A-Za-z0-9_$]/.test(src[k - 1]))) {
							let wEnd = k + 1;
							while (wEnd < src.length && /[A-Za-z0-9_$]/.test(src[wEnd])) wEnd++;
							lt = src.slice(k, wEnd);
							k = wEnd - 1;
						} else if (/[0-9]/.test(kc) && (k === 0 || !/[A-Za-z0-9_$]/.test(src[k - 1]))) {
							lt = "0";
						} else if (!/[A-Za-z0-9_$]/.test(kc)) {
							lt = kc;
						}
					}
				}
				const exprEnd = bDepth === 0 ? k - 1 : k;
				const expr = src.slice(exprStart, exprEnd);
				if (expr) found.push(expr);
				j = k - 1;
			}
		}
		return src.length - 1;
	};
	let lastTok = "";
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "/" && src[i + 1] === "/") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "/" && src[i + 1] === "*") {
			const endC = src.indexOf("*/", i + 2);
			i = endC < 0 ? src.length - 1 : endC + 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === q) break;
			}
			lastTok = "0";
			continue;
		}
		if (ch === "/") {
			const reEnd = eaScanJsRegex(src, i, lastTok);
			if (reEnd >= 0) { i = reEnd; lastTok = "0"; continue; }
		}
		if (ch === "`") {
			i = scanTpl(i, 0);
			lastTok = "0";
			continue;
		}
		if (ch === "\n" || ch === "\r") lastTok = ch;
		else if (!/\s/.test(ch)) {
			if (/[A-Za-z_$]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
				let wEnd = i + 1;
				while (wEnd < src.length && /[A-Za-z0-9_$]/.test(src[wEnd])) wEnd++;
				lastTok = src.slice(i, wEnd);
				i = wEnd - 1;
			} else if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
				lastTok = "0";
			} else if (!/[A-Za-z0-9_$]/.test(ch)) {
				lastTok = ch;
			}
		}
	}
	return found;
}
function spawnedCommands(text, py = false, cwd = process.cwd(), backtickExec = false) {
	const out = [];
	text = String(text || "");
	if (backtickExec) {
		const interps = eaExtractRubyInterpolations(text);
		if (interps.length) text = `${text}\n${interps.join("\n")}`;
	}
	if (py) {
		const fExprs = eaExtractPythonFStringExprs(text);
		if (fExprs.length) text = `${text}\n${fExprs.join("\n")}`;
	}
	if (!py && !backtickExec) {
		const tplExprs = eaExtractJsTemplateExprs(text);
		if (tplExprs.length) text = `${text}\n${tplExprs.join("\n")}`;
	}
	const vars = collectSimpleStringVars(text);
	const targetMarker = word => {
		let base = path.basename(word || "");
		if (word && word.includes("/")) {
			try { base = path.basename(require("fs").realpathSync(path.resolve(cwd, word))); } catch {}
		}
		return /^(?:git|systemctl)$/.test(base) ? "$?" : "$X";
	};
	for (const m of codeCalls(text, py, backtickExec)) {
		if (m.backtick) {
			if (m.command && m.command.trim()) out.push(expandSimpleVarsInText(m.command, vars));
			continue;
		}
		const args = m.unparenArgs !== undefined ? m.unparenArgs : balanced(text, m.index + m.length, "(", ")");
		if (args === null) continue;
		const a = args.trimStart();
		let argv = null;
		if (a.startsWith("[")) {
			const list = balanced(a, 1, "[", "]");
			if (list !== null) {
				argv = listItems(list, "$X", vars);
				if (targetMarker(argv[0]) !== "$X") argv = listItems(list, "$?", vars);
			}
		} else {
			const lit = readConcatLiteral(a, 0, "$X", vars);
			if (!lit) continue;
			const rest = a.slice(lit[1]);
			const arrM = rest.match(/^\s*,\s*(?:(\[)|array\s*(\())/i);
			const list = arrM
				? (arrM[1]
					? balanced(rest, arrM[0].length, "[", "]")
					: balanced(rest, arrM[0].length, "(", ")"))
				: null;
			// 인자를 하나씩 넘기는 호출(create_subprocess_exec("agy", "-p", x))은 글자 인자를 모두 argv 로 잇는다. 이름 붙은 인자(shell=True)에서 멈춘다.
			const marker = targetMarker(lit[0]);
			const varargs = /^\s*,/.test(rest) && list === null ? listItems(rest.replace(/^\s*,/, ""), marker, vars).filter((x, i, all) => true) : [];
			const kw = rest.replace(/^\s*,/, "").split(",").findIndex((x) => /^\s*[\w$]+\s*=[^=]/.test(x));
			const positional = kw >= 0 ? varargs.slice(0, kw) : varargs;
			if (list !== null && !/\s/.test(lit[0].trim())) argv = [lit[0], ...listItems(list, marker, vars)];
			else if (positional.length && !/\s/.test(lit[0].trim())) argv = [lit[0], ...positional];
			else if (m.generic) continue;
			else { out.push(lit[0]); continue; }
		}
		// 이름 모르는 호출은 명령 모양일 때만 띄우기로 본다: 관문 프로그램 이름 뒤에 옵션(-p …)이 있는 목록이나 인자들이다.
		// open(".../grok", "rb"), 편집 도구의 replace("agy", …), 이름 목록 ["grok", "claude"] 은 아니다.
		if (m.generic && !(argv && argv.length && GATED_HEAD.test(path.basename(argv[0])) && !argv[0].includes("/") && argv.slice(1).some((x) => /^-/.test(x)))) continue;
		if (argv && argv.length && argv[0] !== "$X" && argv[0] !== "$?") out.push(argv.map((v) => (v === "$X" || v === "$?" ? `"${v}"` : quoteArg(v))).join(" "));
	}
	return out;
}

/** 같은 명령의 앞 절이 이 파일 이름을 낱말로 품고 있는가(sed -i, git checkout --, curl -o, 생성기 코드 …). */
const NOT_WRITER = /^(?:cat|ls|head|tail|wc|stat|file|grep|rg|egrep|fgrep|test|\[|echo|printf|chmod|sha256sum|sha1sum|md5sum|diff|cmp|less|more|shellcheck|realpath|readlink|dirname|basename|true|false|:|mkdir|rmdir|rm|export|declare|typeset|local|readonly|unset|cd|pushd|popd|pwd|sleep|date|which|type|hash|wait|kill|ps|pgrep|du|df|id|whoami|hostname|uname)$/;
const GIT_WRITER = new Set(["checkout", "restore", "switch", "reset", "apply", "am", "pull", "merge", "rebase", "stash", "cherry-pick", "revert", "mv", "rm", "clone", "worktree", "clean", "read-tree", "checkout-index"]);
function mayWrite(argv) {
	const head = path.basename(argv[0] || "");
	if (NOT_WRITER.test(head)) return false;
	if (head === "git") return argv.slice(1).some((a) => GIT_WRITER.has(a));
	// 걸러 내기만 하는 도구는 파일을 바꾸지 않는다. 그 출력이 파일로 가면 쓰기 리다이렉션으로 따로 센다(writtenPaths).
	// perl -0pi, -0777pi 처럼 숫자 옵션과 묶인 -i 도 제자리 편집이다(설계 검수 26회차 3번).
	if (/^(?:sed|gsed|(?:perl|ruby)(?:\d+(?:\.\d+)*)?)$/.test(head)) return argv.slice(1).some((a) => /^-[a-zA-Z0-9]*i|^--in-place/.test(a));
	if (/^(?:awk|gawk)$/.test(head)) return argv.slice(1).some((a) => /inplace/.test(a));
	if (/^(?:cat|head|tail|tee|echo|printf|sort|uniq|cut|tr|jq|column|xargs)$/.test(head)) return false;
	if (head === "curl") return argv.slice(1).some((a) => /^-[a-zA-Z]*[oO]|^--output|^--remote-name/.test(a));
	if (SHELLS.test(argv[0]) && (shellInvocation(argv).noexec || shellInvocation(argv).command >= 0)) return false;
	// 문법만 검사하는 해석기(node --check, python -m py_compile)는 프로그램 파일을 바꾸지 않는다.
	if (/^node(?:\d+(?:\.\d+)*)?$/.test(head) && argv.slice(1).some((a) => a === "--check" || a === "-c")) return false;
	if (/^py(?:thon|py)?(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(head)) {
		let mIdx = 1;
		if (/^py(?:\.exe)?$/i.test(head) && /^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(argv[mIdx] || "")) mIdx++;
		if (argv[mIdx] === "-m" && /^(?:py_compile|compileall|pyflakes)$/.test(argv[mIdx + 1] || "")) return false;
	}
	// 글로 받은 프로그램을 돌리는 도구는 그 글의 절들이 따로 나오므로 도구 자체는 쓰는 절이 아니다(설계 검수 19회차 약점: bash -c 가 제 안의 스크립트를 막음).
	if (/^(?:eval|tmux|watch|script|su|runuser|screen)$/.test(head)) return false;
	return true;
}
/**
 * 앞 절이 바꾼 글을 명령 글에서 알 수 있는 부류: 글을 명령에 적어 넘기는 편집기(sed, awk, perl, tee, echo, printf, cat)와
 * 프로그램 글을 읽을 수 있는 해석기. 나머지(curl, wget, git checkout, cp, rsync, make …)는 바뀐 글을 명령에서 알 수 없다.
 */
const INLINE_EDITOR = /^(?:sed|gsed|awk|gawk|perl|tee|echo|printf|cat|head|tail|ed|ex)$/;
/** 바깥에서 글을 가져와 여러 파일을 바꾸는 부류(git pull·checkout, 내려받기, 압축 풀기, 동기화). 파일 이름을 적지 않아도 뒤의 로컬 프로그램을 바꿨을 수 있다. */
function fetches(argv) {
	const head = path.basename(argv[0] || "");
	if (head === "git") return argv.slice(1).some((a) => GIT_WRITER.has(a));
	if (head === "gh") return argv.slice(1, 3).some((a) => /^(?:clone|download|checkout)$/.test(a));
	return /^(?:curl|wget|tar|unzip|rsync|scp|sftp|bsdtar|7z)$/.test(head);
}
/** 에이전트 프로그램, az 앱·VM 명령, 배포·운영을 가리키는 낱말. 앞 절의 편집 글에 이것이 있으면 바뀐 파일이 관문에 걸리는 일을 할 수 있다. */
const GATED_SIGNAL = /(?:^|[^\w.-])(?:agy|gemini|grok|qwen|opencode|aider|goose|cursor-agent|crush|kimi|droid)(?![\w.-])|\bclaude\s+(?:-p|--print)\b|\bcodex\s+exec\b|\baz(?:["'`,\s]+)(?:containerapp|webapp|functionapp|staticwebapp|vm|vmss|aks|spring)\b|deploy|(?<![a-z])prod(?:uction)?(?![a-z])/i;
// 해석기 코드가 가리키는 파일 글은 명령 자리에 관문 낱말이 있을 때만 셈한다(틀 파일의 "timeout 2700 agy …", 코드 틀의 spawn 호출).
// 산문(scope.md 의 "deploy 절차")이나 시험 파일의 예시 글은 명령 자리가 아니므로 편집 뒤 시험 흐름을 막지 않는다(19회차 과하게 조이기 재측정).
const CLAUSE_LEAD_WRAPPERS = new Set(["then", "do", "else", "!"]);
function isLineWrapper(word) {
	return CLAUSE_LEAD_WRAPPERS.has(word) || ARGV_WRAPPERS.has(path.basename(word || ""));
}
function timeoutWrapperArgument(words, index) {
	for (let start = index - 1; start >= 0 && index - start <= 12; start--) {
		if (path.basename(words[start] || "") !== "timeout") continue;
		let i = start + 1;
		while (i < index && words[i].startsWith("-")) {
			if (words[i] === "--") { i++; break; }
			if (VALUE_OPTS.timeout.test(words[i])) {
				if (i === index || i + 1 === index) return true;
				i += 2;
			} else i++;
		}
		if (i === index) return true;
		return false;
	}
	return false;
}
function wrapperValue(words, index) {
	return (index > 0 && isLineWrapper(words[index - 1]) && /^(?:-\S+|\+?\d*\.\d+\S*|\+?\d+\S*)$/.test(words[index])) || timeoutWrapperArgument(words, index);
}
// 파일 종류로 나눈다. 셸·틀 파일은 줄의 명령 자리, 프로그램 파일은 spawn 호출만, 자료 파일(json, md, yaml, html …)은 보지 않는다.
// 설계 검수 20회차 3번: 틀 확장자 목록(.tpl …)은 .hbs·.ejs 같은 틀을 놓친다. 자료 파일만 빼고 나머지는 모두 틀로 본다.
const DATA_EXT = /\.(?:json|jsonl|md|markdown|ya?ml|html?|csv|tsv|lock|xml|svg|log|png|jpe?g|gif|webp|pdf)$/i;
const PROGRAM_EXT = /\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|rb|pl|php)$/i;
function commandShaped(files) {
	return (files || []).some(({ f, t }) => {
		if (DATA_EXT.test(f)) return false;
		if (PROGRAM_EXT.test(f)) return spawnedCommands(t, /\.py$/i.test(f), process.cwd(), /\.(?:php|rb|pl)$/i.test(f)).some((c) => GATED_SIGNAL.test(c));
		return commandLines(t) || spawnedCommands(t, false).concat(spawnedCommands(t, true)).some((c) => GATED_SIGNAL.test(c));
	});
}
function commandLines(text) {
	const t = String(text || "");
	for (const seg of t.split(/\n|&&|\|\||[;|]|\$\(|`/)) {
		const words = seg.trim().replace(/^[({"']+/, "").split(/\s+/).filter(Boolean);
		let i = 0;
		while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || isLineWrapper(words[i]) || wrapperValue(words, i))) i++;
		if (i >= words.length) continue;
		if (GATED_SIGNAL.test(` ${path.basename(words[i])}`) && !/^(?:prod|production)$/i.test(words[i])) return true;
		if (/^(?:claude\s+(?:-p|--print)|codex\s+exec|az\s+(?:containerapp|webapp|functionapp|staticwebapp|vm|vmss|aks|spring))\b/.test(words.slice(i, i + 2).join(" "))) return true;
	}
	return false;
}
/**
 * 주석 표시(#, //, *, --)나 출력 명령(echo, printf, print, console.log) 뒤에 숨은 관문 명령이 있는지(설계 검수 25회차 1번).
 * 편집이 그 앞머리만 지우면 명령이 된다. 파일 전체에서 관문 낱말을 찾으면 시험 파일의 예시 글과 설명 주석까지 걸려 평소 흐름 85건이 막혔다(25회차 재측정).
 */
function hiddenCommand(f, t, depth = 0) {
	if (!t || DATA_EXT.test(f || "")) return false;
	// 블록 주석(/* … */)과 python 세 겹 따옴표로 감싼 띄우기 호출도 감싸개만 지우면 돈다(설계 검수 26회차 3번).
	if (spawnedCommands(String(t).replace(/\/\*|\*\//g, "").replace(/'''|"""/g, ""), /\.py$/i.test(f || ""), process.cwd(), /\.(?:php|rb|pl)$/i.test(f || "")).some((c) => GATED_SIGNAL.test(c))) return true;
	const hidden = [];
	const raw = [];
	for (const line of String(t).split("\n")) {
		let u = line;
		let before;
		do {
			before = u;
			u = u.replace(/^\s*(?:#+!?|\/\/+|\/\*+|\*+\/?|--|;+|rem\b|:\s)\s*/i, "").replace(/^\s*(?:echo|printf|print|puts|console\.(?:log|error|info)|logger|say)\b\s*\(?\s*(?:-\w+\s+)*["'`]?/, "");
		} while (u !== before);
		if (u.trim() && u.trim() !== line.trim()) raw.push(u), hidden.push(u.replace(/["'`);]+\s*$/, ""));
	}
	if (!hidden.length) return false;
	// 끝 따옴표를 지운 줄은 명령 모양을 보고, 지우지 않은 줄은 spawn 호출(주석 처리된 subprocess.run([...]))을 본다.
	// 숨은 줄 어디에든 에이전트·az 부르는 모양이 있으면(echo "DRY RUN: agy -p …", echo + agy …) 명령이다(설계 검수 26회차 3번).
	if (hidden.some((u) => hiddenLineIsCommand(u) || GATED_CALL.test(u))) return true;
	if (spawnedCommands(raw.join("\n"), /\.py$/i.test(f || ""), process.cwd(), /\.(?:php|rb|pl)$/i.test(f || "")).some((c) => GATED_SIGNAL.test(c))) return true;
	// 숨은 줄이 로컬 스크립트를 부르면(# ./steps/02-agent.sh) 그 스크립트 글을 본다. 두 단계까지만 따라간다.
	if (depth < 2 && f) {
		for (const u of hidden) {
			const words = u.trim().split(/\s+/);
			let i = 0;
			while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || isLineWrapper(words[i]) || SHELLS.test(words[i]) || /^(?:node|python3?|source|\.)$/.test(words[i]) || (i > 0 && /^(?:-\S+|\d+\S*)$/.test(words[i])) || timeoutWrapperArgument(words, i))) i++;
			const w = (words[i] || "").replace(/^["']|["']$/g, "");
			if (!w || !/[/.]/.test(w) || /[$`*?]/.test(w)) continue;
			const target = path.resolve(path.dirname(f), w);
			const text = require("fs").existsSync(target) ? readLocal(target, "/") : null;
			if (text && (commandShaped([{ f: target, t: text }]) || hiddenCommand(target, text, depth + 1))) return true;
		}
	}
	return false;
}
/**
 * 숨은 줄이 명령 모양인지. 설명 주석("Gemini 2.5 may spend", "opencode 플러그인은 …")은 명령이 아니다(25회차 재측정 38건).
 * 명령 이름은 소문자 낱말이고, 뒤에 옵션(-p, --yes)이 오거나, 경로·파일 이름(./deploy.sh)이거나, 이름 하나뿐이다.
 */
function hiddenLineIsCommand(u) {
	const words = String(u).trim().split(/\s+/).filter(Boolean);
	let i = 0;
	while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || isLineWrapper(words[i]) || wrapperValue(words, i))) i++;
	const w0 = words[i] || "";
	if (!/^[a-z0-9_./~-]+$/.test(w0)) return false;
	if (/^(?:claude\s+(?:-p|--print)|codex\s+exec|az\s+(?:containerapp|webapp|functionapp|staticwebapp|vm|vmss|aks|spring))\b/.test(words.slice(i, i + 2).join(" "))) return true;
	if (!GATED_SIGNAL.test(` ${path.basename(w0)}`) || /^(?:prod|production)$/.test(w0)) return false;
	return /[/.]/.test(w0) || words.length === i + 1 || words.slice(i + 1).some((x) => /^-{1,2}[a-zA-Z]/.test(x));
}
/** 프로그램 글이 부르는 도움 파일 가운데 앞 절이 바꿨을 수 있고 관문 낱말과 닿는 것. 없으면 null. */
// 같은 프로그램을 앞 절에서 한 번 더 돌린 것은 도움 파일을 고친 것으로 치지 않는다(부르는 쪽이 넘긴다). 그 프로그램 글이 도움 파일 이름을 품는 것은 평소 모양이다.
// 도움 파일을 고치는 글은 관문 명령을 부르는 모양일 때만 셈한다. 설명 글의 이름(OpenCode, Gemini)까지 세면 모듈을 고치고 시험을 돌리는 평소 흐름 20건이 막혔다(25회차 재측정).
// 에이전트·az 를 부르는 모양(이름 뒤 옵션, claude -p, codex exec, az containerapp …). 배포 파일 이름은 빼고 숨은 줄 검사에 쓴다.
const GATED_CALL = /(?:^|[^\w.-])(?:agy|gemini|grok|qwen|opencode|aider|goose|cursor-agent|crush|kimi|droid)["'`,\s]+-{1,2}[a-zA-Z]|\bclaude["'`,\s]+(?:-p|--print)\b|\bcodex["'`,\s]+exec\b|\baz["'`,\s]+(?:containerapp|webapp|functionapp|staticwebapp|vm|vmss|aks|spring)\b/;
const GATED_INVOKE = /(?:^|[^\w.-])(?:agy|gemini|grok|qwen|opencode|aider|goose|cursor-agent|crush|kimi|droid)["'`,\s]+-{1,2}[a-zA-Z]|\bclaude["'`,\s]+(?:-p|--print)\b|\bcodex["'`,\s]+exec\b|\baz["'`,\s]+(?:containerapp|webapp|functionapp|staticwebapp|vm|vmss|aks|spring)\b|[\w./-]*deploy[\w./-]*\.(?:sh|mjs|js|py)\b/;
function helperEdited(text, fileDir, dir, earlier, written = new Map(), writtenBy = new Map()) {
	// 스크립트 자기 디렉터리($(dirname "$0"), BASH_SOURCE, __dirname)와 글자 그대로 준 경로 변수(LIB=/abs/lib)를 풀어 이름을 찾는다(설계 검수 26회차 4번).
	const vars = new Map();
	for (const m of String(text).matchAll(/^\s*(?:export\s+|readonly\s+|local\s+|declare\s+)?([A-Za-z_]\w*)=(.*)$/gm)) {
		if (/dirname\s+["']?\$\{?(?:0|BASH_SOURCE)/.test(m[2])) vars.set(m[1], path.resolve(fileDir, `.${(m[2].match(/dirname\s+["']?\$\{?(?:0|BASH_SOURCE)[^)]*\)["']?((?:\/\.\.)+)/) || [])[1] || ""}`));
		else { const v = m[2].trim().match(/^(["']?)([^"'`$\s;]+)\1\s*(?:#.*)?$/); if (v) vars.set(m[1], v[2].startsWith("/") ? v[2] : path.resolve(fileDir, v[2])); }
	}
	text = String(text).replace(/\$\(\s*dirname\s+["']?\$\{?(?:0|BASH_SOURCE(?:\[0\])?)\}?["']?\s*\)/g, fileDir).replace(/\b__dirname\b/g, fileDir)
		.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, n) => (vars.has(n) ? vars.get(n) : all));
	const words = new Set(String(text).match(/[\w./~-]+\.(?:sh|bash|zsh|[cm]?js|[cm]?ts|py|rb|pl)\b/g) || []);
	for (const w of words) {
		const f = [path.resolve(fileDir, w), path.resolve(dir, w)].find((x) => require("fs").existsSync(x)) || path.resolve(fileDir, w);
		// 같은 명령이 리다이렉션·heredoc·tee 로 쓴 도움 파일은 쓴 글로 판단한다. 글을 모르면 막는다(설계 검수 27회차 1번).
		if (written.has(f)) {
			const t = written.get(f);
			// 글을 모르게 쓴 것은 실행 파일과 같은 기준이다. 쓴 명령이 바깥 글을 가져오거나 그 글에 관문 낱말이 있을 때만 막는다(printf 'SLICE=l14' > env.sh 는 평소 흐름).
			const by = writtenBy.get(f);
			if (t === null ? !by || !by.known || GATED_SIGNAL.test(by.blob) || commandShaped(by.refs) : commandShaped([{ f, t }]) || hiddenCommand(f, t)) return w;
			continue;
		}
		const touching = earlier.filter((b) => b.self !== f && mentions(b.blob, f));
		if (!touching.length) continue;
		const cur = readLocal(f, "/") || "";
		if (touching.some((b) => !b.known) || commandShaped([{ f, t: cur }]) || hiddenCommand(f, cur) || GATED_INVOKE.test(touching.map((b) => b.blob).join("\n"))) return w;
	}
	return null;
}
/** 쓰는 글 속 역슬래시 줄바꿈(\\n, \\t)을 빈칸으로 푼 글을 덧붙인다. printf 'set -e\\nagy …' 의 이름을 낱말로 보게 한다(설계 검수 27회차 2번). */
function withUnescaped(b) {
	const t = String(b || "");
	return /\\[ntrvf0\\]/.test(t) ? `${t}\n${t.replace(/\\[ntrvf0\\]/g, " ")}` : t;
}
function mentions(blob, file) {
	const b = path.basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?:^|[^\\w.-])${b}(?![\\w-]|\\.\\w)`).test(blob);
}

/**
 * 이 절이 돌리는 프로그램 파일을 한 곳에서 정한다(설계 검수 19회차 2번). 해석기 이름 뒤의 파일, 실행기(uv run, npx, pnpm exec …) 뒤의 해석기,
 * 경로로 실행하는 파일의 shebang(node·python 이면 해석기 프로그램). 돌려주는 값은 interpreterProgram 과 같고 py 표시를 단다.
 */
const RUNNERS = { uv: "run", poetry: "run", pipenv: "run", pdm: "run", hatch: "run", rye: "run", pnpm: /^(?:exec|dlx)$/, yarn: "exec", npm: "exec" };
const RUNNER_HEAD = /^(?:npx|bunx|uv|uvx|poetry|pipenv|pdm|hatch|rye|pnpm|pnpx|yarn|npm)$/;
const PROGRAM_FILE = /\.(?:[cm]?js|[cm]?ts|py|php|rb|pl)$/i;
/** shebang 줄을 낱말로(env 와 -S 는 뺀다). 없으면 null. */
function shebangLine(f) {
	const m = (readLocal(f, "/") || "").slice(0, 300).match(/^#!\s*(.+)/);
	if (!m) return null;
	let w = m[1].trim().split(/\s+/);
	if (path.basename(w[0]) === "env") { w = w.slice(1); while (w.length && w[0].startsWith("-")) w = w.slice(1); }
	return w.length ? w : null;
}
function shebangInterp(f) { const l = shebangLine(f); return l && INTERP.test(l[0]) ? l[0] : null; }
// 실행기·해석기 뒤에서 파일만 다루고 실행하지 않는 도구(포맷터, 린터, 타입 검사기). 이 도구가 먼저 나오면 뒤 파일을 프로그램으로 읽지 않는다.
// 모르는 도구는 실행하는 쪽으로 본다(목록에 없으면 더 읽을 뿐 덜 막지 않는다).
const NON_EXEC_TOOL = /^(?:prettier|eslint|biome|tsc|vue-tsc|oxlint|stylelint|ruff|black|isort|mypy|pyright|flake8|pylint|markdownlint|cspell|knip|dprint)$/;
const DIR_OPT = /^(?:-C|--dir|--directory|--prefix|--cwd|--project|--root)$/;
/**
 * 실행기(npx, uv, pnpm …)나 해석기(node, python …) 절의 낱말 가운데 프로그램 파일로 읽을 것을 모두 모은다(설계 검수 21회차 1·4번).
 * 옵션이 값을 받는지 짐작하지 않는다. 디렉터리 옵션 값(-C, --directory …)도 찾는 자리로 쓴다. 해석기 이름 뒤 인라인 코드(-e, -c)도 모은다.
 * 글자 그대로의 프로그램 파일 이름을 어느 자리에서도 찾지 못하면 missing 으로 알린다(실행기일 때만. 해석기만이면 없는 파일은 실패할 뿐이다).
 */
function programWords(argv, dir, root, dirKnown) {
	const h = path.basename(argv[0] || "");
	const runner = RUNNER_HEAD.test(h);
	if (!runner && !INTERP.test(argv[0] || "")) return null;
	const bases = [dir];
	argv.forEach((w, i) => {
		const m = w.match(/^(--dir|--directory|--prefix|--cwd|--project|--root)=(.+)$/);
		const v = DIR_OPT.test(w) ? argv[i + 1] : m ? m[2] : undefined;
		const r = v !== undefined ? resolvePathWord(v, dir, root, dirKnown) : null;
		if (r) bases.push(r);
	});
	const firstPositional = argv.slice(1).find((w, i) => !w.startsWith("-") && !(i === 0 && /^(?:run|exec|dlx|x)$/.test(w)) && !(i > 0 && argv[i].startsWith("-") && !argv[i].includes("=")));
	if (runner && firstPositional && NON_EXEC_TOOL.test(path.basename(firstPositional))) return { files: [], code: [], missing: null };
	const files = [], code = [];
	let missing = null, sawInterp = !runner, interpHead = runner ? "" : h;
	for (let i = 1; i < argv.length; i++) {
		const w = argv[i];
		if (INTERP.test(w)) { sawInterp = true; interpHead = path.basename(w); continue; }
		const py = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(interpHead);
		if (sawInterp) {
			const inline = inlineCodeArg(interpHead, w, argv[i + 1]);
			if (inline !== null) {
				code.push({ text: inline, py });
				if (codeFlag(interpHead).test(w)) i++;
				continue;
			}
			const preloadEq = w.match(INTERP_PRELOAD_EQ_RE);
			if (preloadEq) {
				const spec = decodePreloadSpec(preloadEq[1]);
				if (spec?.text) { code.push({ text: spec.text, py: false }); continue; }
				if (spec?.file && !spec.file.includes("$")) {
					for (const b of bases) {
						const f = resolvePathWord(spec.file, b, root, b === dir ? dirKnown : true);
						if (f && require("fs").existsSync(f) && require("fs").statSync(f).isFile()) {
							files.push({ word: spec.file, path: f, py: false });
							break;
						}
					}
				}
				continue;
			}
		}
		if (w.startsWith("-") || w.includes("$")) continue;
		let found = null;
		for (const b of bases) {
			const f = resolvePathWord(w, b, root, b === dir ? dirKnown : true);
			if (f && require("fs").existsSync(f) && require("fs").statSync(f).isFile() && (PROGRAM_FILE.test(f) || shebangInterp(f))) { found = f; break; }
		}
		if (found) files.push({ word: w, path: found, py: /\.py$/i.test(found) || /python/.test(shebangInterp(found) || "") });
		// 해석기 이름(tsx, node, python …) 뒤의 글자 그대로인 프로그램 파일만 "찾을 수 없음"으로 본다. 시험 실행기(pytest, vitest …)의 대상과 glob 은 아니다.
		else if (runner && sawInterp && PROGRAM_FILE.test(w) && !/[*?[\]{}]/.test(w) && !missing) missing = w;
	}
	return { files, code, missing: files.length || code.length ? null : missing };
}
function programOf(argv, heredocs, catFile, dir, root, dirKnown, depth = 0) {
	const words = programWords(argv, dir, root, dirKnown);
	const base = programOfFirst(argv, heredocs, catFile, dir, root, dirKnown, depth);
	if (!words) return base;
	// 해석기만 쓴 절에서 해석기가 프로그램을 돌리지 않는다고 본 경우(node --check, python -m, 대화형)는 그대로 둔다.
	if (!RUNNER_HEAD.test(path.basename(argv[0] || "")) && base === undefined) return undefined;
	// 맨 앞 프로그램이 프로그램 파일로 풀리지 않으면(값을 받는 옵션을 파일로 짚음 등) 찾은 첫 프로그램 파일을 맨 앞으로 삼는다.
	let it = base;
	const mainPath = it && it.file !== undefined ? words.files.find((f) => f.word === it.file) : null;
	// 파일은 찾은 절대 경로로 넘긴다(디렉터리 옵션 아래에서 찾은 파일을 현재 디렉터리에서 다시 풀지 않게).
	if (mainPath) it = { ...it, file: mainPath.path };
	else if ((!it || it.file !== undefined) && words.files.length) it = { file: words.files[0].path, py: words.files[0].py };
	if (!it && words.code.length) it = { text: words.code[0].text, py: words.code[0].py };
	if (!it && !words.missing) return undefined;
	const extra = [...words.files.filter((f) => !it || f.path !== it.file).map((f) => ({ text: readLocal(f.path, "/") || "", py: f.py })), ...words.code.filter((c) => !it || c.text !== it.text)];
	return { ...(it || {}), extra, missing: words.missing };
}
function programOfFirst(argv, heredocs, catFile, dir, root, dirKnown, depth = 0) {
	let a = argv;
	const h = path.basename(a[0] || "");
	// 실행기 뒤에서 해석기 이름이나 로컬 프로그램 파일이 나오는 첫 자리를 찾는다(설계 검수 20회차 2번: uv run x.py, uv run --with r python x.py, pnpm tsx x.mjs, npx -p tsx tsx x.mjs).
	// 옵션 뒤 낱말은 그 옵션의 값일 수 있어 건너뛰고, 다른 도구 이름(prettier 등)이 먼저 나오면 그 도구의 인자이므로 멈춘다.
	if (RUNNER_HEAD.test(h)) {
		const localProgram = (w) => { const f = resolvePathWord(w, dir, root, dirKnown); return f && require("fs").existsSync(f) && (PROGRAM_FILE.test(f) || shebangInterp(f)) ? f : null; };
		let found;
		for (let i = 1; i < a.length; i++) {
			const w = a[i];
			if (i === 1 && /^(?:run|exec|dlx|x)$/.test(w)) continue;
			if (!w.startsWith("-") && localProgram(w)) { const f = localProgram(w); const sh = shebangInterp(f); return { file: w, py: /\.py$/i.test(f) || /python|pypy/i.test(sh || "") }; }
			if (w.startsWith("-")) continue;
			if (a[i - 1].startsWith("-") && !a[i - 1].includes("=") && i > 1) continue;
			if (INTERP.test(w)) { found = i; break; }
			if (w === "--") continue;
			break;
		}
		if (found === undefined) return undefined;
		a = a.slice(found);
	}
	if (!a.length) return undefined;
	const it = interpreterProgram(a, heredocs, catFile);
	if (it) return { ...it, py: /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(path.basename(a[0])) };
	if (a[0].includes("/") && !/\.(?:sh|bash)$/.test(a[0])) {
		const f = resolvePathWord(a[0], dir, root, dirKnown);
		const line = f ? shebangLine(f) : null;
		if (line) {
			// shebang 줄 전체를 명령으로 다시 본다(#!/usr/bin/env -S uv run --script). 해석기면 이 파일이 프로그램이다.
			if (INTERP.test(line[0])) return { file: a[0], py: /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(path.basename(line[0])) };
			// 실행기 shebang 파일은 그 파일 자신이 프로그램이다(확장자가 없어도. 21회차 코드 탐침).
			if (depth < 1 && RUNNER_HEAD.test(path.basename(line[0]))) { const it = programOf([...line, a[0]], heredocs, catFile, dir, root, dirKnown, depth + 1); return it || { file: a[0], py: /^(?:uv|uvx|poetry|pipenv|pdm|hatch|rye)$/.test(path.basename(line[0])) }; }
			// 모르는 해석기(zx, vite-node …)라도 프로그램 확장자면 그 파일의 띄우기 호출을 읽는다(설계 검수 21회차 4번).
			if (!SHELLS.test(line[0]) && PROGRAM_FILE.test(f)) return { file: a[0], py: /\.py$/i.test(f) };
		}
	}
	return undefined;
}

/** 해석기 코드가 글자 그대로 가리키는 로컬 파일들의 글(틀 파일 등). 해석기가 쓰는 파일의 글을 관문 낱말 검사에 넣는다(설계 검수 19회차 1번). */
// 고치는 파일 자신의 지금 글은 빼고 본다(except). 편집하고 곧바로 시험하는 흐름에서 옛 글이 관문 낱말을 품었다고 막지 않는다.
function literalFileTexts(text, dir, except) {
	const out = [];
	const skip = [...(except || [])].filter(Boolean);
	for (const m of String(text || "").matchAll(/["'`]([^"'`\s$]{1,200})["'`]/g)) {
		if (out.length >= 10) break;
		const rel = m[1].replace(/^\.\//, "");
		const f = path.resolve(dir || "/", m[1]);
		// 앞 절의 디렉터리를 모를 때도 실행하는 파일 자신은 경로 끝이 같으면 뺀다.
		if (skip.some((e) => e === f || e.endsWith(`/${rel}`))) continue;
		const t = readLocal(f, "/");
		if (t !== null) out.push({ f, t });
	}
	return out;
}

/** Every real command in a whole command string, with the cd-tracked directory it runs in. */
function effectiveCommands(command, cwd, depth = 0, root = command, spawned = false, inherited = null) {
	return withLiteralValuesCache(() => effectiveCommandsInner(command, cwd, depth, root, spawned, inherited));
}
function effectiveCommandsInner(command, cwd, depth, root, spawned, inherited) {
	// 치환이 끝없이 겹친 명령은 읽지 않고 막는다. 스택이 넘쳐 훅이 예외로 끝나면 통과가 되기 때문이다(구현 검수 1번).
	if (depth > 40) return [{ argv: ["<too-deep>"], assigns: [], dir: cwd, clause: [], opaque: "명령 치환이 너무 깊게 겹친 명령. 나눠서 실행할 것" }];
	const out = [];
	// 디렉터리는 서브셸마다 따로 따라간다. 서브셸이 처음 열리면 바깥 상태를 복사하고, 닫히면 버린다(설계 검수 18회차 2번).
		const scopes = new Map([["", shellState(inherited, cwd)]]);
	const scopeOf = (key) => {
		if (!scopes.has(key)) {
			const parent = key.includes(".") ? key.slice(0, key.lastIndexOf(".")) : "";
			const inherited = scopeOf(parent);
			scopes.set(key, shellBodyState(inherited,"subshell"));
		}
		return scopes.get(key);
	};
	const written = new Map();
	const writtenBy = new Map();
	// 앞 절들이 품은 글(인자, heredoc 본문, 돌린 로컬 프로그램 파일의 글). 뒤에서 실행하는 파일 이름이 여기 있으면 바뀌었을 수 있다.
	const earlier = [];
	let prev = null;
	const clauses = shellClauses(String(command || ""));
	applyEaCompoundIsolationScopes(clauses);
	// 따옴표가 닫히지 않은 명령은 bash 가 실행하지 않는다. 파서가 bash 와 다르게 읽었을 수 있으므로 표시만 남긴다(설계 검수 11회차 1번).
	if (clauses.unbalanced) out.push({ argv: ["<unbalanced-quote>"], assigns: [], dir: cwd, clause: [], opaque: "따옴표가 닫히지 않은 명령" });
	for (let clauseIndex=0;clauseIndex<clauses.length;clauseIndex++) {
		const clause=clauses[clauseIndex];
		const parent = scopeOf(clause.scope || "");
		const outer = clause.piped || clauses[clauseIndex+1]?.piped || clause.background ? shellBodyState(parent,"subshell") : parent;
		const substitutionScope = shellBodyState(outer, "substitution");
		const nestedScopes = new Map();
		const nestedScopeOf = (key, parentKey) => {
			if (!key) return outer;
			if (!nestedScopes.has(key)) {
				let base = outer;
				if (parentKey) {
					const dot = parentKey.startsWith("sub:") ? parentKey.lastIndexOf(".") : -1;
					const gp = dot > parentKey.lastIndexOf(":")
						? parentKey.slice(0, dot)
						: (parentKey.startsWith("sub:") ? `top:${parentKey.split(":")[1]}` : null);
					base = nestedScopeOf(parentKey, nestedScopes.has(parentKey) ? null : (gp && gp !== parentKey ? gp : null));
				}
				nestedScopes.set(key, { ...shellBodyState(base, "wrapper"), uncertain: true });
			}
			return nestedScopes.get(key);
		};
		// Track shell assignments and exported environment across preceding clauses.
		const words = Array.from(clause);
		const expanded = expandClause(clause);
		const stateWords=words.every(w=>ASSIGN.test(w)) ? words : expanded[0]?.argv || [];
		if(/^(?:if|for|while|until|select)$/.test(words[0])) outer.flowDepth=(outer.flowDepth||0)+1;
		if(/^(?:fi|done)$/.test(words[0])) outer.flowDepth=Math.max(0,(outer.flowDepth||0)-1);
		const conditional=(outer.flowDepth||0)>0 && (/^(?:export|declare|typeset|local|readonly|unset|set|shopt)$/.test(stateWords[0]) || stateWords.some(w=>/^(?:PATH|GIT_DIR|GIT_WORK_TREE|BASH_ENV|ENV)=/.test(w)));
		const before=conditional ? JSON.stringify([outer.vars,outer.exported,outer.autoExport]) : "";
		updateShellState(stateWords, outer);
		if(conditional && before !== JSON.stringify([outer.vars,outer.exported,outer.autoExport])) outer.uncertain=true;
		// Environment wrappers and state-changing builtins outside this evaluator
		// must not silently erase an inherited setting.
		if (words.includes("env") && words.some(w=>/^-(?:i|u)$|^--(?:ignore-environment|unset)(?:=|$)/.test(w))) outer.uncertain=true;
		// $(…)·역따옴표·<(…) 안의 명령도 실행된다(설계 검수 12회차 2번).
		for (const sub of clause.subs || []) out.push(...effectiveCommands(sub, outer.dir, depth + 1, root, false, substitutionScope));
		const shellCommand = expanded[0] && SHELLS.test(expanded[0].argv[0]) && shellInvocation(expanded[0].argv).command >= 0;
		for (const e of expanded.filter((e,i) => !shellCommand || i === 0)) {
			const st = (e.nested && !e.fromEval)
				? nestedScopeOf(e.nestedScope || "default", e.nestedParentScope || null)
				: outer;
			const { argv } = e;
			const prefixAssigns = e.assigns.map(a => a.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_,a,b) => shellValue(st,a || b)));
			const assigns = [...Object.entries(st.exported).filter(([k,v])=>v !== null && st.explicitExports[k]).map(([k, v]) => `${k}=${v}`), ...prefixAssigns];
			const redirDir = st.dir;
			const redirDirKnown = st.dirKnown;
			let dir = st.dir;
			let dirKnown = st.dirKnown;
			if (e.envChdirs && e.envChdirs.length) {
				for (const chdirRaw of e.envChdirs) {
					const resolved = resolvePathWord(chdirRaw, dir, root, dirKnown);
					if (resolved) {
						dir = resolved;
						dirKnown = true;
					} else {
						dirKnown = false;
					}
				}
			}
			if (e.opaque) {
				out.push({ argv: e.argv || ["<depth-exceeded>"], assigns: [], dir, dirKnown, clause, opaque: typeof e.opaque === "string" ? e.opaque : "중첩 깊이가 한도를 넘음(depth > 4)", raw: e.raw });
				prev = { ...e, dir, dirKnown };
				continue;
			}
			if (e.envProgramVariable) {
				out.push({ argv: ["<dynamic-program>"], assigns: [], dir, dirKnown, clause, opaque: `env 뒤의 프로그램 변수를 확인할 수 없음(${argv[0]})` });
				prev = { ...e, dir, dirKnown };
				continue;
			}
			// 실행 중에 만들어지는 프로그램(설계 검수 13회차 2번).
			const head = path.basename(argv[0]);
			const target = head === "source" || head === "." ? sourceTargetIndex(argv)
				: SHELLS.test(argv[0]) ? shellInvocation(argv, { dir, root, dirKnown }).script : 0;
			const dynProbe = target >= 0 ? dynamicWord(argv[target], root, dir, dirKnown, written) : undefined;
			if (dynProbe !== undefined && depth >= 4) {
				out.push({ argv: ["<depth-exceeded>"], assigns: [], dir, dirKnown, clause, opaque: "중첩 깊이가 한도를 넘음(depth >= 4)", raw: argv[target] });
				prev = { ...e, dir, dirKnown };
				continue;
			}
			const dyn = dynProbe;
			if (dyn === null) {
				const sub = extractReadSubFile(argv[target]);
				const resolvedSub = sub ? resolvePathWord(sub.file, dir, root, dirKnown) || sub.file : argv[target];
				out.push({ argv: ["<dynamic-program>"], assigns: [], dir, dirKnown, clause, stdinTarget: resolvedSub, stdinSourceFiles: sub && resolvedSub ? [resolvedSub] : [], opaque: `실행 중에 정해지는 프로그램(${argv[target]}). 훅이 읽은 글과 실제로 도는 글이 다를 수 있음` });
				prev = { ...e, dir, dirKnown };
				continue;
			}
			if (dyn) {
				if (dyn.sourceFiles && dyn.sourceFiles.length) {
					out.push({ argv, assigns, prefixAssigns, dir, dirKnown, shellPath: st.vars.PATH ?? undefined, shellState: shellBodyState(st, "source"), environment: { ...st.exported }, clause, heredocs: e.heredocs, heredocFds: e.heredocFds, piped: e.piped, stdinSourceFiles: dyn.sourceFiles, syntheticStdinHolder: true });
				}
				const lead = argv.slice(0, target).map(quoteArg);
				const tail = argv.slice(target + 1).map(quoteArg);
				const program = dyn.program !== undefined ? dyn.program : dyn.words.map((v) => [...lead, v, ...tail].join(" ")).join("\n");
				out.push(...effectiveCommands(program, dir, depth + 1, `${root}\n${program}`, false, shellBodyState({...st, dir, dirKnown, prefixAssigns}, head === "source" || head === "." ? "source" : "exec")));
				prev = { ...e, dir, dirKnown };
				continue;
			}
			// cd·pushd 는 한 부류로 따라간다. 옵션(-P, -L)과 --, $HOME 같은 변수를 풀고, 대상을 모르면(cd -, popd, 풀 수 없는 변수)
			// 그 뒤의 상대 경로 스크립트는 읽을 수 없는 것으로 본다(설계 검수 17회차 2번).
			if (argv[0] === "cd" || argv[0] === "pushd" || argv[0] === "popd") {
				let i = 1;
				while (argv[i] && /^-[LPe@n]+$/.test(argv[i])) i++;
				if (argv[i] === "--") i++;
				const t = argv[i];
				if (argv[0] === "popd") {
					if (t !== undefined && /^[+-]\d+$/.test(t)) {
						st.dirKnown = false;
					} else if (Array.isArray(st.dirStack) && st.dirStack.length > 0) {
						const popped = st.dirStack.pop();
						st.dir = popped.dir;
						st.dirKnown = popped.dirKnown;
					} else {
						st.dirKnown = false;
					}
				} else if (t === "-" || /^[+-]\d+$/.test(t || "") || (t === undefined && argv[0] === "pushd")) {
					st.dirKnown = false;
				} else {
					const r = t === undefined ? require("os").homedir() : resolvePathWord(t, dir, root, dirKnown);
					if (argv[0] === "pushd") {
						if (!Array.isArray(st.dirStack)) st.dirStack = [];
						st.dirStack.push({ dir: st.dir, dirKnown: st.dirKnown });
					}
					if (r) { st.dir = r; st.dirKnown = true; } else st.dirKnown = false;
				}
				prev = null;
				continue;
			}
			const pipedStdinBodies = [];
			const pipedSourceFiles = [];
			if (e.piped && prev) {
				const pHead = path.basename(prev.argv[0] || "");
				if (pHead === "cat") {
					const catNonRedir = sliceTokens(prev.argv, 1).filter((a, i, all) => !redirectSpan(all, i) && !(i > 0 && redirectSpan(all, i - 1) === 2) && a !== "-");
					if (catNonRedir.length === 0) {
						if (Array.isArray(prev.heredocs) && prev.heredocs.length > 0) {
							pipedStdinBodies.push(...prev.heredocs);
						} else if (Array.isArray(prev.pipedStdinBodies) && prev.pipedStdinBodies.length > 0) {
							pipedStdinBodies.push(...prev.pipedStdinBodies);
							if (Array.isArray(prev.pipedSourceFiles)) pipedSourceFiles.push(...prev.pipedSourceFiles);
						}
					} else {
						const prod = formatCatOrPrintPipe(prev, root, written);
						if (prod && typeof prod.program === "string" && prod.program) {
							pipedStdinBodies.push(prod.program);
							if (Array.isArray(prod.sourceFiles)) pipedSourceFiles.push(...prod.sourceFiles);
						}
					}
				} else if (pHead === "echo" || pHead === "printf") {
					const prod = formatCatOrPrintPipe(prev, root, written);
					if (prod && typeof prod.program === "string" && prod.program) {
						pipedStdinBodies.push(prod.program);
					}
				} else if (PASSTHROUGH_PIPE_FILTERS.has(pHead) && Array.isArray(prev.pipedStdinBodies) && prev.pipedStdinBodies.length > 0) {
					pipedStdinBodies.push(...prev.pipedStdinBodies);
					if (Array.isArray(prev.pipedSourceFiles)) pipedSourceFiles.push(...prev.pipedSourceFiles);
				}
			}
			const entry = { argv, assigns, prefixAssigns, dir, dirKnown, ...(e.envChdirs && e.envChdirs.length ? { redirDir, redirDirKnown } : {}), ...(e.wrapperOutputs && e.wrapperOutputs.length ? { wrapperOutputs: e.wrapperOutputs } : {}), ...(pipedStdinBodies.length ? { pipedStdinBodies } : {}), ...(pipedSourceFiles.length ? { pipedSourceFiles } : {}), shellPath: st.vars.PATH ?? undefined, shellState: shellBodyState({ ...st, dir, dirKnown }, "source"), environment: {...st.exported}, clause, heredocs:e.heredocs, heredocFds:e.heredocFds, piped: e.piped, ...(spawned ? { spawned: true } : {}), ...(e.guess ? { guess: true } : {}) };
			out.push(entry);
			if (shellCommand) {
				const body = argv[shellInvocation(argv).command];
				out.push(...effectiveCommands(body,dir,depth+1,`${root}\n${body}`,false,shellBodyState(entry,"command")));
			}
			// 로컬 프로그램 파일(셸 스크립트, 해석기 파일)을 실행하면, 게이트가 읽은 글이 실제로 도는 글이어야 한다(설계 검수 17·18회차).
			// 경로를 풀 수 없거나, 아직 없거나, 같은 명령의 앞 절이 글을 모르게 썼거나 이름을 품고 있으면(바꿨을 수 있음) 읽을 수 없는 명령이다.
			// 같은 명령이 heredoc 으로 쓴 스크립트는 그 본문을 프로그램으로 읽는다. 같은 명령이 쓴 파일을 경로로 실행하면 확장자와 상관없이 스크립트다.
			const catFile = e.piped && prev && path.basename(prev.argv[0]) === "cat" && prev.argv.length === 2 && !prev.argv[1].startsWith("-") ? prev.argv[1] : undefined;
			const effectiveInterpHeredocs = pipedStdinBodies.length ? [...(e.heredocs || []), ...pipedStdinBodies] : e.heredocs;
			const interp = programOf(argv, effectiveInterpHeredocs, catFile, dir, root, dirKnown);
			let pyModFile;
			if (interp && interp.pyModule && interp.file === undefined && interp.text === undefined && dir) {
				const fsMod = require("fs");
				const modParts = String(interp.pyModule).split(".").filter(Boolean);
				const modRel = modParts.join("/");
				const rawPyPath = [...prefixAssigns].reverse().find((a) => a.startsWith("PYTHONPATH="))?.slice("PYTHONPATH=".length)
					?? [...assigns].reverse().find((a) => a.startsWith("PYTHONPATH="))?.slice("PYTHONPATH=".length)
					?? st.exported.PYTHONPATH
					?? st.vars.PYTHONPATH
					?? "";
				const searchRoots = [];
				if (rawPyPath) {
					for (const part of String(rawPyPath).split(path.delimiter === ";" ? /[;:]/ : ":")) {
						const trimmed = part.trim();
						const resolvedRoot = !trimmed ? dir : (resolvePathWord(trimmed, dir, root, dirKnown) || path.resolve(dir, trimmed));
						if (resolvedRoot && !searchRoots.includes(resolvedRoot)) searchRoots.push(resolvedRoot);
					}
				}
				if (!searchRoots.includes(dir)) searchRoots.push(dir);
				let pyModRoot = dir;
				const allCands = [];
				for (const searchRoot of searchRoots) {
					const cands = [path.resolve(searchRoot, `${modRel}.py`), path.resolve(searchRoot, modRel, "__main__.py")];
					allCands.push(...cands);
					for (const c of cands) {
						if (written.has(c)) { pyModFile = c; pyModRoot = searchRoot; break; }
						try {
							if (fsMod.existsSync(c) && fsMod.statSync(c).isFile()) { pyModFile = c; pyModRoot = searchRoot; break; }
						} catch {}
					}
					if (pyModFile) break;
				}
				if (!pyModFile && earlier.length) {
					const mentionedCand = allCands.find((c) => earlier.some((b) => mentions(b.blob, c)));
					if (mentionedCand) pyModFile = mentionedCand;
				}
				if (pyModFile) entry.pyModuleFile = pyModFile;
				// Probe `${modRel}/__init__.py` and ancestor `__init__.py`s independently of `__main__.py`
				// because Python executes package `__init__.py` during `python3 -m pkg` import even without `__main__.py`.
				const initExtras = [];
				const seenInits = new Set();
				const initRoots = pyModFile ? [pyModRoot] : searchRoots;
				const initLimit = pyModFile && path.basename(pyModFile) !== "__main__.py" ? modParts.length - 1 : modParts.length;
				for (const initRoot of initRoots) {
					let acc = "";
					for (let pi = 0; pi < initLimit; pi++) {
						acc = acc ? `${acc}/${modParts[pi]}` : modParts[pi];
						const initCand = path.resolve(initRoot, acc, "__init__.py");
						if (seenInits.has(initCand)) continue;
						seenInits.add(initCand);
						if (written.has(initCand) && written.get(initCand) === null) {
							out.push({ argv: ["<unread-program>"], assigns: [], dir, clause, opaque: `같은 명령이 쓰고 곧바로 실행하는 패키지 초기화 파일(${initCand})` });
						} else if (written.has(initCand)) {
							const initText = written.get(initCand);
							if (typeof initText === "string" && initText) initExtras.push({ text: initText, py: true });
						} else {
							const initTouching = earlier.filter((b) => mentions(b.blob, initCand));
							const initExists = fsMod.existsSync(initCand);
							const initText = initExists ? readLocal(initCand, "/") : null;
							if (initTouching.length && (initTouching.some((b) => !b.known) || !initExists || GATED_SIGNAL.test(initTouching.map((b) => b.blob).join("\n")))) {
								out.push({ argv: ["<unread-program>"], assigns: [], dir, clause, opaque: `같은 명령의 앞 절이 바꿨을 수 있는 패키지 초기화 파일(${initCand})` });
							} else if (typeof initText === "string" && initText) {
								initExtras.push({ text: initText, py: true });
							}
						}
					}
				}
				if (initExtras.length) {
					interp.extra = [...(interp.extra || []), ...initExtras];
				}
			}
			const sw = scriptWord(argv, dir, root, dirKnown, (f) => earlier.some((b) => mentions(b.blob, f)))
				?? (interp && interp.file !== undefined ? interp.file : undefined)
				?? pyModFile
				?? (argv[0].includes("/") && written.has(resolvePathWord(argv[0], dir, root, dirKnown)) ? argv[0] : undefined);
			const noexec = SHELLS.test(argv[0]) && shellInvocation(argv).noexec;
			const swPath = sw === undefined ? undefined : /^(?:source|\.)$/.test(argv[0]) ? sourceFile(sw,dir,root,dirKnown,[...prefixAssigns].reverse().find(a=>a.startsWith("PATH="))?.slice(5) ?? st.vars.PATH) : resolvePathWord(sw, dir, root, dirKnown);
			let programText;
			// 해석기 프로그램이 띄우는 명령(spawned)은 인자를 모르는 것이 보통이다. 거기서는 글자 그대로 있는 파일만 읽고 막지는 않는다(설계 검수 19회차 2번).
			if (sw !== undefined && !noexec && spawned) {
				const f = swPath && [swPath, ...(interp ? [".js", ".mjs", ".cjs", ".ts", ".py"].map((x) => swPath + x) : [])].find((x) => require("fs").existsSync(x));
				if (f) programText = readLocal(f, "/") ?? undefined;
			} else if (sw !== undefined && !noexec) {
				const opaque = (why) => out.push({ argv: ["<unread-program>"], assigns: [], dir, clause, opaque: `${why}(${sw})` });
				// 해석기 파일은 읽을 수 있을 때만 읽는다(for 반복 변수 같은 경로는 평소 모양이다). 셸 스크립트는 경로를 모르면 막는다.
				// 디렉터리를 모르는 해석기 파일(cd "$(git rev-parse --show-toplevel)" 뒤 node scripts/x.mjs)은 마지막으로 안 디렉터리에서 찾아 읽는다(설계 검수 22회차 2번).
				// 막지는 않는다. 막으면 반복문의 cd "$d" 같은 평소 흐름 20건(14,649건 중)이 새로 막혔다(22회차 과하게 조이기 재측정). 남는 틈은 보고서에 적는다.
				if (!swPath) {
					if (!interp) opaque("실행하는 프로그램 파일 경로를 알 수 없음. 경로를 글자 그대로 적을 것");
					else if (!dirKnown && !/[$`*?[\]{}]/.test(sw) && !/^[~/]/.test(sw)) {
						const guess = resolvePathWord(sw, dir, root, true);
						const t = guess ? readLocal(guess, "/") : null;
						if (t !== null) programText = t;
					}
				}
				else if (written.has(swPath)) {
					const text = written.get(swPath);
					// 글을 모르게 쓴 파일: 쓴 명령이 바깥 글을 가져오는 부류이거나, 쓴 명령과 그 원본 파일 글에 관문 낱말이 있으면 막는다.
					const by = writtenBy.get(swPath);
					if (text === null && (!by || !by.known || GATED_SIGNAL.test(by.blob) || commandShaped(by.refs))) opaque("같은 명령이 쓰고 곧바로 실행하는 파일. 쓰는 명령과 실행하는 명령을 나눌 것");
					// 고친(새로 쓴 것이 아닌) 파일은 고치기 전 글의 명령 자리에 관문 명령이 있으면 막는다. 셈한 sed 글이 실제와 달라도 새지 않게 한다(설계 검수 24회차 1·2번).
					// 주석이나 echo 뒤에 숨은 관문 명령도 앞 절이 풀어 명령으로 만들 수 있다. 고친 파일은 고치기 전·뒤 글에서 그런 줄을 본다(설계 검수 25회차 1번).
					else if (text !== null && by && by.edited && (commandShaped([{ f: swPath, t: by.before || "" }]) || hiddenCommand(swPath, by.before) || hiddenCommand(swPath, text) || helperEdited(text, path.dirname(swPath), dir, earlier.filter((b) => b.self !== swPath), written, writtenBy))) opaque("같은 명령의 앞 절이 바꿨을 수 있는 파일. 바꾸는 명령과 실행하는 명령을 나눌 것");
					else if (text !== null) programText = text;
				} else {
					const found = [swPath, ...(interp ? [".js", ".mjs", ".cjs", ".ts", ".py"].map((x) => swPath + x) : [])].find((f) => require("fs").existsSync(f));
					const old = found ? readLocal(found, "/") : "";
					// 앞 절이 이 파일을 바꿨거나 만들었을 수 있다. 앞 절이 없으면 없는 파일은 실행될 때도 없다(bash 가 실패할 뿐).
					// 파일 이름을 적지 않은 가져오기(git pull 등)는 셈하지 않는다. 이미 커밋된 글이고, 평소 흐름(git pull 뒤 대기열 도구)을 막지 않는다.
					const touching = earlier.filter((b) => b.self !== swPath && (!found || mentions(b.blob, swPath)));
					// 바뀐 글을 명령에서 알 수 없거나(curl, git checkout, cp …), 앞 절의 글(해석기면 그 코드가 가리키는 틀 파일 글까지)에 관문에 걸리는 낱말이 있으면 막는다.
					// 편집하고 곧바로 시험을 돌리는 평소 흐름(python heredoc 으로 고치고 node 시험)은 막지 않는다(설계 검수 18회차 1번, 과하게 조이지 않기).
					// 앞 절이 이 파일을 바꿨을 수 있으면, 편집 글과 함께 파일 자신의 지금 글도 본다. 편집 글에 낱말이 없어도(perl -i, python replace) 파일의 관문 명령을 바꿀 수 있다(설계 검수 24회차 1번).
					const risky = touching.length && (touching.some((b) => !b.known) || GATED_SIGNAL.test(touching.map((b) => b.blob).join("\n")) || touching.some((b) => b.code && commandShaped(literalFileTexts(b.code, b.dir, new Set([swPath, found])))) || (found && (commandShaped([{ f: found, t: old || "" }]) || hiddenCommand(found, old))));
					// 실행하는 파일이 부르거나 읽어 들이는 도움 파일(source lib.sh, bash step.sh, python helper.py)을 앞 절이 바꿨을 수 있다(설계 검수 25회차 4번).
					// 한 단계만 본다. 앞 절 글이 도움 파일 이름을 품고, 바꾼 글을 모르거나 도움 파일·앞 절 글에 관문 낱말이 있으면 막는다.
					const helper = !risky && found && old && (earlier.length || written.size) ? helperEdited(old, path.dirname(found), dir, earlier.filter((b) => b.self !== found && b.self !== swPath), written, writtenBy) : null;
					if (risky) opaque(found ? "같은 명령의 앞 절이 바꿨을 수 있는 파일. 바꾸는 명령과 실행하는 명령을 나눌 것" : "아직 없는 파일. 파일을 만드는 명령과 실행하는 명령을 나눌 것");
					else if (helper) opaque(`같은 명령의 앞 절이 바꿨을 수 있는 도움 파일(${helper}). 바꾸는 명령과 실행하는 명령을 나눌 것`);
					else if (found) programText = old ?? undefined;
				}
			}
			if (interp && interp.text !== undefined) programText = interp.text;
			if (/^(?:source|\.)$/.test(argv[0]) && programText && /(?:^|[\s;])(?:export|unset|declare|typeset|local|readonly|set|source|\.|[A-Za-z_]\w*=)/m.test(programText)) st.uncertain=true;
			if (interp && interp.missing && !interp.file && interp.text === undefined) out.push({ argv: ["<unread-program>"], assigns: [], dir, clause, opaque: `실행기가 돌리는 프로그램 파일을 찾을 수 없음(${interp.missing}). 그 파일이 있는 디렉터리로 cd 한 뒤 실행할 것` });
			if (interp) {
				const rubyHead = /^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(path.basename(String(argv[0] || "")));
				const envAssignList = [];
				if (st && st.exported) {
					for (const [ek, ev] of Object.entries(st.exported)) {
						if (typeof ev === "string") envAssignList.push(`${ek}=${ev}`);
					}
				}
				if (Array.isArray(assigns)) envAssignList.push(...assigns);
				if (Array.isArray(prefixAssigns)) envAssignList.push(...prefixAssigns);
				const envPre = envAssignList.length ? extractEnvPreloads(envAssignList) : { preloads: [], rubyLibDirs: [] };
				const mergedPreloads = [...(Array.isArray(interp.preloads) ? interp.preloads : [])];
				if (rubyHead && envPre.preloads.length) {
					for (const ep of envPre.preloads) {
						if (ep && ep.ruby && ep.file) mergedPreloads.push(ep);
					}
				}
				if (mergedPreloads.length) {
					const existingTexts = new Set((interp.extra || []).map((x) => x.text));
					if (programText !== undefined) existingTexts.add(programText);
					const preloadExtras = [];
					const fsMod = require("fs");
					for (const p of mergedPreloads) {
						if (!p) continue;
						if (typeof p.text === "string" && p.text && !existingTexts.has(p.text)) {
							existingTexts.add(p.text);
							preloadExtras.push({ text: p.text, py: !!interp.py });
							continue;
						}
						if (p.file) {
							const incDirs = [];
							if (Array.isArray(p.includeDirs)) incDirs.push(...p.includeDirs);
							if ((p.ruby || rubyHead) && Array.isArray(envPre.rubyLibDirs)) incDirs.push(...envPre.rubyLibDirs);
							const candSpecs = [p.file];
							if (!path.isAbsolute(p.file) && incDirs.length) {
								for (const rawInc of incDirs) {
									for (const incDir of String(rawInc || "").split(path.delimiter)) {
										const trimmedInc = incDir.trim();
										if (!trimmedInc || /[$`]/.test(trimmedInc)) continue;
										candSpecs.push(path.join(trimmedInc, p.file));
									}
								}
							}
							let pText = null;
							let matchedPath = null;
							for (const spec of candSpecs) {
								const pPath = resolvePathWord(spec, dir, root, dirKnown)
									|| (!dirKnown && !/[$`*?[\]{}]/.test(spec) && !/^[~/]/.test(spec) ? resolvePathWord(spec, dir, root, true) : null);
								if (!pPath) continue;
								if (written.has(pPath)) {
									const wt = written.get(pPath);
									if (typeof wt === "string") { pText = wt; matchedPath = pPath; break; }
									if (wt === null) {
										const by = writtenBy.get(pPath);
										if (!by || !by.known || GATED_SIGNAL.test(by.blob) || commandShaped(by.refs)) {
											out.push({ argv: ["<unread-program>"], assigns: [], dir, clause, opaque: `같은 명령이 쓰고 곧바로 실행하는 파일. 쓰는 명령과 실행하는 명령을 나눌 것(${p.file})` });
										}
									}
								} else {
									const exts = (p.ruby || rubyHead)
										? [".rb", ".js", ".mjs", ".cjs", ".ts", ".py", ".php", ".pl"]
										: [".js", ".mjs", ".cjs", ".ts", ".py", ".php", ".rb", ".pl"];
									const foundP = [pPath, ...exts.map((x) => pPath + x)].find((f) => fsMod.existsSync(f) && fsMod.statSync(f).isFile());
									if (foundP) {
										pText = readLocal(foundP, "/");
										matchedPath = foundP;
										break;
									}
								}
							}
							if (typeof pText === "string" && pText && !existingTexts.has(pText)) {
								existingTexts.add(pText);
								preloadExtras.push({ text: pText, py: !!interp.py || /\.py$/i.test(matchedPath || p.file), backtickExec: !!interp.backtickExec || !!p.ruby || rubyHead || /\.(?:php|rb|pl)$/i.test(matchedPath || p.file) });
							}
						}
					}
					if (preloadExtras.length) {
						interp.extra = [...(interp.extra || []), ...preloadExtras];
					}
				}
			}
			if (interp && interp.extra && interp.extra.length) {
				if (depth >= 4) {
					out.push({ argv: ["<depth-exceeded>"], assigns: [], dir, dirKnown, clause, opaque: "중첩 깊이가 한도를 넘음(depth >= 4)", raw: interp.extra.map((x) => x.text).join("\n") });
				} else {
					const more = interp.extra.flatMap((x) => spawnedCommands(x.text, !!x.py, dir, !!interp.backtickExec || !!x.backtickExec)).join("\n");
					if (more) out.push(...effectiveCommands(more, dir, depth + 1, `${root}\n${more}`, true, shellBodyState({...entry,bodyText:interp.extra.map(x=>x.text).join("\n")},"generated")));
				}
			}
			if (programText !== undefined) {
				if (depth >= 4) {
					if (interp || (swPath && written.has(swPath))) {
						out.push({ argv: ["<depth-exceeded>"], assigns: [], dir, dirKnown, clause, opaque: "중첩 깊이가 한도를 넘음(depth >= 4)", raw: programText });
					}
				} else {
					// 셸 스크립트 파일 안은 분류기와 에이전트 관문이 따로 읽는다. 여기서는 같은 명령이 쓴 글과 해석기 프로그램만 편다.
					if (interp) {
						const spawned = spawnedCommands(programText, !!interp.py, dir, !!interp.backtickExec).join("\n");
						if (spawned) out.push(...effectiveCommands(spawned, dir, depth + 1, `${root}\n${spawned}`, true, shellBodyState({...entry,bodyText:programText,generatedInline:interp.text !== undefined},"generated")));
					} else if (swPath && written.has(swPath)) out.push(...effectiveCommands(programText, dir, depth + 1, `${root}\n${programText}`,false,shellBodyState(entry,/^(?:source|\.)$/.test(argv[0]) ? "source" : "file")));
				}
			}
			for (const [w, text] of writtenPaths(argv, dir, root, dirKnown, e.heredocs, written, redirDir, redirDirKnown)) {
				const before = written.has(w) ? written.get(w) : readLocal(w, "/");
				written.set(w, text);
				if (text !== null && /^g?sed$/.test(head)) writtenBy.set(w, { edited: true, known: true, before: before || "", blob: "" });
				if (text === null) {
					// 원본 파일 글도 본다(sed s/a/b/ in.sh > out.sh 의 in.sh).
					// 파이프로 받은 글(printf … | tee f)은 앞 절의 인자다(설계 검수 27회차 1번).
					const src = argv.slice(1).filter((a) => !a.startsWith("-")).slice(0, 6).map((a) => readLocal(a, dir) || "").join("\n");
					const by = { known: (INLINE_EDITOR.test(head) || !!interp) && !fetches(argv), blob: withUnescaped([argv.join(" "), ...(e.heredocs || []), programText || "", src, e.piped && prev ? prev.argv.join(" ") : ""].join("\n")), refs: interp ? literalFileTexts(programText, dir, new Set([w])) : [] };
					// 앞 절도 이 파일을 글을 모르게 썼으면 그 쓴 글을 잃지 않는다. 두 sed 가 나눠 만든 관문 명령(az vm → containerapp update)을 합쳐 본다.
					const was = before === null && writtenBy.get(w);
					writtenBy.set(w, was && !was.edited ? { known: was.known && by.known, blob: `${was.blob}\n${by.blob}`, refs: [...(was.refs || []), ...by.refs] } : by);
				}
			}
			// 파일을 실행하는 것은 그 파일을 바꾸는 것이 아니다. 실행한 파일 자리의 낱말은 빼고, 그 파일이 스스로를 가리키는 글도 셈하지 않는다.
			if (!e.guess && mayWrite(argv)) earlier.push({ self: swPath, known: (INLINE_EDITOR.test(head) || !!interp) && !fetches(argv), fetch: fetches(argv), code: interp ? programText || "" : "", dir, blob: withUnescaped([argv.filter((a, k) => a !== sw && !(k === 0 && a.includes("/"))).join(" "), ...(e.heredocs || []), programText || ""].join("\n")) });
			if (clause && path.basename(String(clause[0] || "")) === "exec") {
				let allRedirs = argv.length > 0;
				for (let ri = 0; ri < argv.length;) {
					const sp = redirectSpan(argv, ri);
					if (!sp) { allRedirs = false; break; }
					ri += sp;
				}
				if (allRedirs) {
					for (let ri = 0; ri < argv.length;) {
						const sp = redirectSpan(argv, ri);
						const m = argv[ri].match(/^(\d+)?(<<<|<<-|<<|<>|<&|<)(.*)$/);
						const rhs = sp === 2 ? (argv[ri + 1] ?? "") : (m ? m[3] : "");
						if (m) {
							const rfd = m[1] ? Number(m[1]) : 0;
							if (m[2] === "<" || m[2] === "<>") {
								const res = readInputFileWord(rhs, dir, root, dirKnown, written);
								if (res.ok) st.fds.set(rfd, { program: res.text, sourceFiles: res.resolved ? [res.resolved] : [] });
								else st.fds.set(rfd, { program: null, sourceFiles: res.resolved ? [res.resolved] : [], unresolvedTarget: res.target, reason: res.reason });
							} else if (m[2] === "<&") {
								st.fds.set(rfd, rhs === "-" ? { program: null, sourceFiles: [], reason: "closed-fd" } : (/^\d+$/.test(rhs) ? (st.fds.get(Number(rhs)) || { program: null, sourceFiles: [], reason: "unbacked-fd" }) : { program: null, sourceFiles: [], reason: "unknown-dup-fd" }));
							}
						}
						ri += sp;
					}
				}
			}
			if (SHELLS.test(argv[0]) || head === "source" || head === "." || head === "script") {
				const info = stdinProgramInfo(e, prev, dir, root, dirKnown, written, st.fds);
				if (info.sourceFiles && info.sourceFiles.length) entry.stdinSourceFiles = info.sourceFiles;
				if (info.unresolvedTarget) entry.stdinUnresolvedTarget = info.unresolvedTarget;
				if (info.program !== undefined && depth >= 4) {
					out.push({
						argv: ["<depth-exceeded>"],
						assigns: [],
						dir,
						dirKnown,
						clause,
						opaque: "중첩 깊이가 한도를 넘음(depth >= 4)",
						raw: typeof info.program === "string" ? info.program : argv[0],
					});
				} else if (info.program === null) {
					entry.stdinError = info.reason || "unverified-stdin";
					out.push({
						argv: ["<shell-stdin>"],
						assigns: [],
						dir,
						dirKnown,
						clause,
						stdinTarget: info.unresolvedTarget || (info.sourceFiles && info.sourceFiles[0]) || "",
						stdinSourceFiles: info.sourceFiles || [],
						opaque: `셸이 읽는 프로그램을 알 수 없음(${info.unresolvedTarget || argv[0]} 에 넘기는 표준 입력)`,
					});
				} else if (info.program !== undefined) {
					out.push(...effectiveCommands(info.program, dir, depth + 1, `${root}\n${info.program}`, false, shellBodyState(entry, head === "source" || head === "." ? "source" : "stdin")));
				}
			} else if (e.piped && INTERP.test(argv[0]) && (!interp || (interp.file === undefined && interp.text === undefined && !interp.pyModule)) && pipedStdinBodies.length === 0 && !(e.heredocs && e.heredocs.length)) {
				const headLow = path.basename(argv[0] || "").toLowerCase().replace(/\.exe$/, "");
				const isPyHead = /^(?:python\d*(?:\.\d+)*|py|pypy\d*(?:\.\d+)*)$/.test(headLow);
				const valFlags = interpValueFlags(headLow);
				let nonExecFlag = false;
				for (let k = 1; k < argv.length; k++) {
					const a = argv[k];
					const rSpan = redirectSpan(argv, k);
					if (rSpan) { k += rSpan - 1; continue; }
					if (a === "--") break;
					if (isPyHead) {
						if (a === "--version" || a === "--help" || a === "-h") { nonExecFlag = true; break; }
						if (a === "--check-hash-based-pycs") { k++; continue; }
						if (a.startsWith("--check-hash-based-pycs=")) continue;
						if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(a)) continue;
						if (a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
							let stopPy = false;
							for (let pos = 1; pos < a.length; pos++) {
								const ch = a[pos];
								if (ch === "W" || ch === "X" || ch === "Q") {
									if (pos + 1 >= a.length) k++;
									break;
								}
								if (ch === "c" || ch === "m") { stopPy = true; break; }
								if (ch === "V" || ch === "h") { nonExecFlag = true; break; }
							}
							if (nonExecFlag || stopPy) break;
							continue;
						}
						if (!a.startsWith("-")) break;
						continue;
					}
					if (inlineCodeSpan(headLow, a, argv[k + 1]) !== null) break;
					if (valFlags.has(a)) { k++; continue; }
					if (a.includes("=")) continue;
					if (a === "--version" || a === "--help" || a === "-h") { nonExecFlag = true; break; }
					if ((a === "-v" && headLow !== "ruby") || a === "-V") { nonExecFlag = true; break; }
					if ((headLow === "node" || headLow === "nodejs" || headLow === "ruby") && (a === "-c" || a === "--check")) { nonExecFlag = true; break; }
					if (a.startsWith("--") && !NODE_KNOWN_BOOL_FLAGS.has(a) && k + 1 < argv.length && /^(?:-v|-V|-c|-h|--version|--help|--check)$/.test(argv[k + 1])) {
						k++;
						continue;
					}
					if (!a.startsWith("-")) break;
				}
				if (!nonExecFlag) {
					entry.stdinError = "unverified-interp-stdin";
					out.push({
						argv: ["<shell-stdin>"],
						assigns: [],
						dir,
						dirKnown,
						clause,
						stdinTarget: "",
						stdinSourceFiles: [],
						opaque: `해석기가 읽는 표준 입력 프로그램을 알 수 없음(${argv[0]} 에 넘기는 파이프 입력)`,
					});
				}
			}
			prev = entry;
		}
	}
	return out;
}

/**
 * git 명령 절의 작업 디렉터리를 구한다.
 * 절의 dir에 `git -C <dir>`가 있으면 서브커맨드 이름이나 앞뒤 옵션(-c k=v 등)과 상관없이 꺼내 덮어쓴다.
 */
function gitClauseDirectory(clauseOrArgv, baseDir) {
	let argv, dir;
	if (Array.isArray(clauseOrArgv)) {
		argv = clauseOrArgv;
		dir = baseDir || process.cwd();
	} else if (clauseOrArgv && typeof clauseOrArgv === "object") {
		argv = clauseOrArgv.argv || [];
		dir = clauseOrArgv.dir || baseDir || process.cwd();
	} else {
		return path.resolve(baseDir || process.cwd());
	}
	if (!argv || argv.length === 0) return path.resolve(dir);
	const head = path.basename(argv[0] || "");
	if (head !== "git") return path.resolve(dir);

	let currentDir = path.resolve(dir);
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (arg === "-C" && i + 1 < argv.length) {
			const target = argv[i + 1];
			currentDir = path.resolve(currentDir, target);
			i++;
		} else if (arg.startsWith("-C") && arg.length > 2) {
			const target = arg.slice(2);
			currentDir = path.resolve(currentDir, target);
		}
	}
	return currentDir;
}

/**
 * command 전체에서 특정 git 서브커맨드(또는 git 절)의 작업 디렉터리를 구한다.
 */
function gitCommandDirectory(command, sessionCwd, subcommand) {
	const cmds = effectiveCommands(command, sessionCwd);
	if (subcommand) {
		for (const cmd of cmds) {
			const head = path.basename(cmd.argv[0] || "");
			if (head === "git" && cmd.argv.slice(1).some((a) => a === subcommand || a.startsWith(`${subcommand}=`))) {
				return gitClauseDirectory(cmd);
			}
		}
	}
	for (let i = cmds.length - 1; i >= 0; i--) {
		const head = path.basename(cmds[i].argv[0] || "");
		if (head === "git") {
			return gitClauseDirectory(cmds[i]);
		}
	}
	return cmds.length ? path.resolve(cmds[cmds.length - 1].dir) : path.resolve(sessionCwd || process.cwd());
}

const CLAUDE_VALUE_FLAGS = new Set([
	"-m", "--model", "--fallback-model", "--append-system-prompt", "--system-prompt",
	"--mcp-config", "--permission-mode", "--output-format", "--input-format",
	"--max-turns", "--add-dir", "--allowedTools", "--disallowedTools", "--tools",
	"--resume", "-r", "--session-id", "--agents", "--agent", "--betas", "--settings",
]);

const ADK_HOOK_REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const COMPOUND_OPEN_WORDS = new Set(["{", "if", "for", "while", "until", "case", "select"]);
const COMPOUND_CLOSE_PAIRS = {
	"}": "{",
	fi: "if",
	done: new Set(["for", "while", "until", "select"]),
	esac: "case",
};

function scanSubstEnd(s, from, close, initialArith = false) {
	let depth = 0;
	let q = null;
	const hd = [];
	const caseStack = [];
	const parenStack = initialArith ? ["arith"] : [];
	let cmdPos = true;
	const CMD_POS_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
	for (let k = from; k < s.length; k++) {
		const c = s[k];
		if (q === "$'") {
			if (c === "\\") {
				k++;
				continue;
			}
			if (c === "'") q = null;
			continue;
		}
		if (q === "'") {
			if (c === "'") q = null;
			continue;
		}
		if (c === "\\" && (s[k + 1] === "\n" || (s[k + 1] === "\r" && s[k + 2] === "\n"))) {
			k += s[k + 1] === "\r" ? 2 : 1;
			continue;
		}
		if (c === "\\") {
			if (!q) {
				const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
				if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
				cmdPos = false;
			}
			k++;
			continue;
		}
		if (q === '"') {
			if (c === '"') q = null;
			else if (c === "$" && s[k + 1] === "(") {
				const e = scanSubstEnd(s, k + 2, ")", s[k + 2] === "(");
				if (e < 0) return -1;
				k = e;
			} else if (c === "`") {
				const e = scanSubstEnd(s, k + 1, "`");
				if (e < 0) return -1;
				k = e;
			}
			continue;
		}
		if (close === "`" && c === "`") return k;
		if (c === "$" && s[k + 1] === "'") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			q = "$'";
			k++;
			continue;
		}
		if (c === "'" || c === '"') {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			q = c;
			continue;
		}
		if (c === "#" && (k === from || /[\s;&|(]/.test(s[k - 1]))) {
			const nl = s.indexOf("\n", k);
			if (nl < 0) return -1;
			k = nl - 1;
			continue;
		}
		if (!parenStack.includes("arith") && c === "<" && s[k + 1] === "<" && s[k + 2] !== "<" && s[k - 1] !== "<") {
			const parsed = parseHeredocStart(s, k);
			if (parsed) {
				hd.push({ delim: parsed.delim, strip: parsed.strip });
				k = parsed.end - 1;
				continue;
			}
		}
		if (c === "\n") {
			if (hd.length) {
				while (hd.length) {
					const { delim, strip } = hd.shift();
					for (;;) {
						const nl = s.indexOf("\n", k + 1);
						const line = s.slice(k + 1, nl < 0 ? s.length : nl);
						k = nl < 0 ? s.length : nl;
						const noCr = line.endsWith("\r") ? line.slice(0, -1) : line;
						const bare = strip ? noCr.replace(/^\t+/, "") : noCr;
						if (bare === delim) break;
						if (nl < 0) return -1;
					}
				}
			}
			cmdPos = true;
			continue;
		}
		if (close === ")") {
			if (c === "$" && s[k + 1] === "(") {
				const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
				if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
				cmdPos = false;
				const e = scanSubstEnd(s, k + 2, ")", s[k + 2] === "(");
				if (e < 0) return -1;
				k = e;
				continue;
			}
			if (c === "`") {
				const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
				if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
				cmdPos = false;
				const e = scanSubstEnd(s, k + 1, "`");
				if (e < 0) return -1;
				k = e;
				continue;
			}
			if (c === " " || c === "\t" || c === "\r") continue;
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.depth === depth && top.phase === "body" && c === ";" && (s[k + 1] === ";" || s[k + 1] === "&")) {
				k += s[k + 1] === ";" && s[k + 2] === "&" ? 2 : 1;
				top.phase = "pattern";
				top.patternParen = 0;
				top.patternStarted = false;
				cmdPos = true;
				continue;
			}
			if (c === ";" || c === "&" || c === "|") {
				if (top && top.depth === depth && top.phase === "pattern" && c === "|") {
					top.patternStarted = true;
					continue;
				}
				cmdPos = true;
				continue;
			}
			if (c === "(") {
				if (top && top.depth === depth && top.phase === "pattern") {
					if (top.patternStarted) top.patternParen++;
					else top.patternStarted = true;
					continue;
				}
				if (s[k + 1] === "(" && !initialArith) {
					parenStack.push("arith");
					depth += 2;
					cmdPos = true;
					k++;
					continue;
				}
				parenStack.push("paren");
				depth++;
				cmdPos = true;
				continue;
			}
			if (c === ")") {
				if (top && top.depth === depth && top.phase === "pattern") {
					if (top.patternParen > 0) top.patternParen--;
					else {
						top.phase = "body";
						cmdPos = true;
					}
					continue;
				}
				const pTop = parenStack.length ? parenStack[parenStack.length - 1] : null;
				if (pTop === "arith" && depth > 0 && !initialArith) {
					parenStack.pop();
					if (s[k + 1] === ")") {
						depth -= 2;
						k++;
						if (depth < 0) return k;
						cmdPos = false;
						continue;
					}
					depth--;
					if (depth < 0) return k;
					cmdPos = false;
					continue;
				}
				if (pTop === "paren") parenStack.pop();
				if (depth === 0) return k;
				depth--;
				cmdPos = false;
				continue;
			}
			if (/[A-Za-z_!{]/.test(c)) {
				let m = k + 1;
				while (m < s.length && !/[\s;&|<>()'"`\\]/.test(s[m])) m++;
				const word = s.slice(k, m);
				if (top && top.depth === depth) {
					if (top.phase === "head") {
						if (word === "in") {
							top.phase = "pattern";
							top.patternParen = 0;
							top.patternStarted = false;
						}
						k = m - 1;
						continue;
					}
					if (top.phase === "pattern") {
						if (word === "esac" && !top.patternStarted) {
							caseStack.pop();
							cmdPos = true;
						} else {
							top.patternStarted = true;
						}
						k = m - 1;
						continue;
					}
					if (top.phase === "body" && word === "esac" && cmdPos) {
						caseStack.pop();
						cmdPos = true;
						k = m - 1;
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
				k = m - 1;
				continue;
			}
			if (top && top.depth === depth && top.phase === "pattern") {
				top.patternStarted = true;
			}
			cmdPos = false;
		}
	}
	return -1;
}

function collectEmbeddedSubsts(bodyText, outSubs) {
	let unbalanced = false;
	for (let k = 0; k < bodyText.length; k++) {
		const c = bodyText[k];
		if (c === "\\") {
			k++;
			continue;
		}
		if (c !== "`" && !(c === "$" && bodyText[k + 1] === "(")) continue;
		const arith = c === "$" && bodyText[k + 2] === "(";
		const from = c === "`" ? k + 1 : k + 2;
		const subEnd = scanSubstEnd(bodyText, from, c === "`" ? "`" : ")");
		const kind = c === "`" ? "``" : "$()";
		if (subEnd < 0) {
			unbalanced = true;
			if (arith) {
				if (collectEmbeddedSubsts(bodyText.slice(from + 1), outSubs)) unbalanced = true;
			} else {
				outSubs.push({ body: bodyText.slice(from), kind });
			}
			break;
		}
		if (arith) {
			const inner = bodyText.slice(from + 1, bodyText[subEnd - 1] === ")" ? subEnd - 1 : subEnd);
			if (collectEmbeddedSubsts(inner, outSubs)) unbalanced = true;
		} else {
			outSubs.push({ body: bodyText.slice(from, subEnd), kind });
		}
		k = subEnd;
	}
	return unbalanced;
}

function stripRedirectionTokens(rawTokens) {
	const out = [];
	for (let i = 0; i < rawTokens.length; i++) {
		const tok = rawTokens[i];
		if (/^(?:\d*(?:>>?|<<-?|<>|>&|<&|>\||<<<)|&>>?)$/.test(tok)) {
			i++;
			continue;
		}
		if (/^(?:\d*(?:>>?|<<-?|<>|>&|<&|>\||<<<)|&>>?)(?!\()\S/.test(tok)) {
			continue;
		}
		out.push(tok);
	}
	return out;
}

function decodeAnsiCWordEscape(source, index) {
	const next = source[index + 1];
	if (next === undefined) return { char: "\\", advance: 1 };
	const simple = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
	if (Object.prototype.hasOwnProperty.call(simple, next)) return { char: simple[next], advance: 2 };
	if (next === "x") {
		const hex = source.slice(index + 2, index + 4).match(/^[0-9a-fA-F]{1,2}/);
		if (hex) return { char: String.fromCharCode(parseInt(hex[0], 16)), advance: 2 + hex[0].length };
	}
	if (next === "u" || next === "U") {
		const len = next === "u" ? 4 : 8;
		const hex = source.slice(index + 2, index + 2 + len).match(/^[0-9a-fA-F]+/);
		if (hex) {
			try { return { char: String.fromCodePoint(parseInt(hex[0], 16)), advance: 2 + hex[0].length }; } catch {}
		}
	}
	if (/^[0-7]$/.test(next)) {
		const oct = source.slice(index + 1, index + 4).match(/^[0-7]{1,3}/);
		if (oct) return { char: String.fromCharCode(parseInt(oct[0], 8) & 0xff), advance: 1 + oct[0].length };
	}
	if (next === "c" && index + 2 < source.length) {
		return { char: String.fromCharCode(source.charCodeAt(index + 2) & 0x1f), advance: 3 };
	}
	return { char: `\\${next}`, advance: 2 };
}

function splitClausesWithAsync(command) {
	const s = String(command || "");
	const clauses = [];
	let tokens = [];
	let token = "";
	let hasToken = false;
	let tokenEndsWithRawRedir = null;
	let quote = null;
	let escaped = false;
	const groups = [];
	const parenStack = [];
	let groupSeq = 0;
	let lastClosedScope = null;
	let pipelineId = 1;
	let nextPiped = false;
	let pendingCoproc = false;
	const heredocs = [];

	const currentScopePath = () => groups.map((g) => g.id).join(".");
	const inCoprocScope = () => groups.some((g) => g.coproc);

	const popMatchingGroup = (closeWord) => {
		const expected = COMPOUND_CLOSE_PAIRS[closeWord];
		if (!expected || !groups.length) return null;
		for (let idx = groups.length - 1; idx >= 0; idx--) {
			const kind = groups[idx].kind;
			const matched = expected instanceof Set ? expected.has(kind) : kind === expected;
			if (matched) {
				const scopePath = groups.slice(0, idx + 1).map((g) => g.id).join(".");
				groups.splice(idx);
				return scopePath;
			}
		}
		return null;
	};

	const flushToken = () => {
		tokenEndsWithRawRedir = null;
		const hadToken = hasToken;
		hasToken = false;
		if (!token && !hadToken) return;
		const finished = token;
		token = "";

		const priorNonRedir = stripRedirectionTokens(tokens);
		const atClauseHead = priorNonRedir.length === 0;

		if (atClauseHead && Object.hasOwn(COMPOUND_CLOSE_PAIRS, finished)) {
			const closed = popMatchingGroup(finished);
			if (closed) {
				tokens = [];
				lastClosedScope = closed;
				return;
			}
		}

		if (tokens.length === 0) {
			tokens.scope = currentScopePath();
			tokens.pipelineId = pipelineId;
			if (nextPiped) {
				tokens.piped = true;
				tokens.prevClause = clauses[clauses.length - 1] || null;
				nextPiped = false;
			}
		}

		if (
			(atClauseHead ||
				(priorNonRedir.length === 1 && priorNonRedir[0] === "coproc") ||
				(priorNonRedir.length === 2 && priorNonRedir[0] === "coproc" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(priorNonRedir[1]))) &&
			COMPOUND_OPEN_WORDS.has(finished)
		) {
			const isCoproc = pendingCoproc || priorNonRedir[0] === "coproc";
			pendingCoproc = false;
			if (priorNonRedir[0] === "coproc") {
				tokens = [];
			}
			groups.push({ id: String(++groupSeq), kind: finished, coproc: isCoproc });
			tokens.scope = currentScopePath();
			tokens.pipelineId = pipelineId;
		} else if (atClauseHead && finished === "coproc") {
			pendingCoproc = true;
		}

		tokens.push(finished);
		if (stripRedirectionTokens(tokens).length > 0) {
			lastClosedScope = null;
		}
	};

	const flushClause = (bg = false, bgKind = null) => {
		flushToken();
		if (tokens.length) {
			const coprocInherited = inCoprocScope();
			tokens.bg = Boolean(bg || coprocInherited);
			tokens.bgKind = bg ? (bgKind || "&") : (coprocInherited ? "coproc" : null);
			clauses.push(tokens);
		}
		pendingCoproc = false;
		tokens = [];
	};

	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (escaped) {
			if (ch === "\r" && s[i + 1] === "\n") {
				escaped = false;
				i++;
				continue;
			}
			if (ch !== "\n") {
				token += ch;
				hasToken = true;
				tokenEndsWithRawRedir = null;
			}
			escaped = false;
			continue;
		}
		if (quote === "$'") {
			tokenEndsWithRawRedir = null;
			hasToken = true;
			if (ch === "\\") {
				const decoded = decodeAnsiCWordEscape(s, i);
				token += decoded.char;
				i += decoded.advance - 1;
				continue;
			}
			if (ch === "'") quote = null;
			else token += ch;
			continue;
		}
		if (ch === "\\" && quote === '"' && !/[$`"\\\n\r]/.test(s[i + 1] ?? "")) {
			token += ch;
			hasToken = true;
			tokenEndsWithRawRedir = null;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (
			quote !== "'" &&
			(ch === "`" ||
				(ch === "$" && s[i + 1] === "(") ||
				(!quote && (ch === "<" || ch === ">") && s[i + 1] === "("))
		) {
			tokenEndsWithRawRedir = null;
			hasToken = true;
			const arith = ch === "$" && s[i + 2] === "(";
			const from = ch === "`" ? i + 1 : i + 2;
			const end = scanSubstEnd(s, from, ch === "`" ? "`" : ")", arith);
			if (end < 0) {
				clauses.unbalanced = true;
				if (arith) {
					const found = [];
					collectEmbeddedSubsts(s.slice(from + 1), found);
					if (found.length) (tokens.subs = tokens.subs || []).push(...found);
				} else {
					const kind = ch === "`" ? "``" : ch === "$" ? "$()" : `${ch}()`;
					(tokens.subs = tokens.subs || []).push({ body: s.slice(from), kind });
				}
				token += s.slice(i);
				i = s.length;
				continue;
			}
			if (arith) {
				const found = [];
				const inner = s.slice(from + 1, s[end - 1] === ")" ? end - 1 : end);
				if (collectEmbeddedSubsts(inner, found)) clauses.unbalanced = true;
				if (found.length) (tokens.subs = tokens.subs || []).push(...found);
			} else {
				const kind = ch === "`" ? "``" : ch === "$" ? "$()" : `${ch}()`;
				(tokens.subs = tokens.subs || []).push({ body: s.slice(from, end), kind });
			}
			token += s.slice(i, end + 1);
			i = end;
			continue;
		}
		if (quote) {
			tokenEndsWithRawRedir = null;
			hasToken = true;
			if (ch === quote) quote = null;
			else token += ch;
			continue;
		}
		if (ch === "$" && s[i + 1] === "'") {
			quote = "$'";
			hasToken = true;
			tokenEndsWithRawRedir = null;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			tokenEndsWithRawRedir = null;
			continue;
		}
		if (ch === "#" && !hasToken) {
			const nl = s.indexOf("\n", i);
			i = (nl < 0 ? s.length : nl) - 1;
			continue;
		}
		if (!parenStack.includes("arith") && ch === "<" && s[i + 1] === "<" && s[i + 2] !== "<" && s[i - 1] !== "<") {
			const hd = parseHeredocStart(s, i);
			if (hd) {
				if (tokens.length === 0 && !token) {
					tokens.scope = currentScopePath();
					tokens.pipelineId = pipelineId;
				}
				heredocs.push({ delim: hd.delim, strip: hd.strip, quoted: hd.quoted, targetClause: tokens });
				token += "<<" + (hd.strip ? "-" : "") + hd.delim;
				hasToken = true;
				tokenEndsWithRawRedir = null;
				i = hd.end - 1;
				continue;
			}
		}
		if (ch === "\n") {
			const activeClause = tokens;
			flushClause(false);
			pipelineId++;
			nextPiped = false;
			lastClosedScope = null;
			while (heredocs.length) {
				const { delim, strip, quoted, targetClause } = heredocs.shift();
				const lines = [];
				for (;;) {
					const end = s.indexOf("\n", i + 1);
					const line = s.slice(i + 1, end < 0 ? s.length : end);
					i = end < 0 ? s.length : end;
					const noCr = line.endsWith("\r") ? line.slice(0, -1) : line;
					const bare = strip ? noCr.replace(/^\t+/, "") : noCr;
					if (bare === delim) break;
					lines.push(bare);
					if (end < 0) break;
				}
				const owner = targetClause && targetClause.length ? targetClause : activeClause;
				if (owner) {
					const bodyText = lines.join("\n");
					(owner.heredocs = owner.heredocs || []).push(bodyText);
					if (!quoted) {
						const found = [];
						if (collectEmbeddedSubsts(bodyText, found)) clauses.unbalanced = true;
						if (found.length) (owner.subs = owner.subs || []).push(...found);
					}
				}
			}
			continue;
		}
		if (/\s/.test(ch)) {
			flushToken();
			continue;
		}
		// Keep redirections like 2>&1, <&0, &>, >| inside tokens rather than splitting as '&' or '|'.
		if ((ch === "&" && (tokenEndsWithRawRedir === ">" || tokenEndsWithRawRedir === "<")) || (ch === "|" && tokenEndsWithRawRedir === ">")) {
			token += ch;
			tokenEndsWithRawRedir = null;
			continue;
		}
		if (ch === "&" && s[i + 1] === ">") {
			flushToken();
			token = "&";
			tokenEndsWithRawRedir = null;
			continue;
		}
		if (ch === "&" && s[i + 1] !== "&") {
			flushToken();
			const nonRedir = stripRedirectionTokens(tokens);
			const closedScope = lastClosedScope;
			const activePipe = pipelineId;
			if (nonRedir.length > 0) {
				flushClause(true, "&");
			} else {
				tokens = [];
				if (closedScope) {
					for (const prev of clauses) {
						if (prev.scope === closedScope || String(prev.scope || "").startsWith(`${closedScope}.`)) {
							prev.bg = true;
							prev.bgKind = prev.bgKind || "&";
						}
					}
				}
			}
			for (const prev of clauses) {
				if (prev.pipelineId === activePipe) {
					prev.bg = true;
					prev.bgKind = prev.bgKind || "&";
				}
			}
			pipelineId++;
			nextPiped = false;
			lastClosedScope = null;
			continue;
		}
		if (ch === "&" && s[i + 1] === "&") {
			flushClause(false);
			pipelineId++;
			nextPiped = false;
			lastClosedScope = null;
			i++;
			continue;
		}
		if (ch === "|" && s[i + 1] === "|") {
			flushClause(false);
			pipelineId++;
			nextPiped = false;
			lastClosedScope = null;
			i++;
			continue;
		}
		if (ch === "|" && s[i + 1] === "&") {
			flushClause(false);
			nextPiped = true;
			lastClosedScope = null;
			i++;
			continue;
		}
		if (ch === "|") {
			flushClause(false);
			nextPiped = true;
			lastClosedScope = null;
			continue;
		}
		if (ch === ";") {
			flushClause(false);
			pipelineId++;
			nextPiped = false;
			lastClosedScope = null;
			continue;
		}
		if (ch === "(") {
			flushToken();
			const nonRedir = stripRedirectionTokens(tokens);
			const isCoproc =
				pendingCoproc ||
				(nonRedir.length === 1 && nonRedir[0] === "coproc") ||
				(nonRedir.length === 2 && nonRedir[0] === "coproc" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(nonRedir[1]));
			if (isCoproc) {
				tokens = [];
				pendingCoproc = false;
			} else {
				flushClause(false);
			}
			if (s[i + 1] === "(") {
				groups.push({ id: String(++groupSeq), kind: "(", coproc: isCoproc });
				parenStack.push("arith");
				lastClosedScope = null;
				i++;
				continue;
			}
			groups.push({ id: String(++groupSeq), kind: "(", coproc: isCoproc });
			parenStack.push("paren");
			lastClosedScope = null;
			continue;
		}
		if (ch === ")") {
			flushClause(false);
			const closed = popMatchingGroup_subshell(groups);
			const pTop = parenStack.pop();
			if (pTop === "arith" && s[i + 1] === ")") {
				i++;
			}
			lastClosedScope = closed;
			continue;
		}
		if (ch === ">") tokenEndsWithRawRedir = tokenEndsWithRawRedir === ">" ? ">>" : ">";
		else if (ch === "<") tokenEndsWithRawRedir = "<";
		else tokenEndsWithRawRedir = null;
		token += ch;
		hasToken = true;
	}
	if (escaped) token += "\\";
	flushClause(false);
	for (let idx = 0; idx < clauses.length; idx++) {
		const clean = stripRedirectionTokens(clauses[idx]);
		let leadIdx = 0;
		while (leadIdx < clean.length && (RESERVED_LEAD.has(clean[leadIdx]) || ASSIGN.test(clean[leadIdx]))) leadIdx++;
		if (clean[leadIdx] === "disown" && idx > 0) {
			clauses[idx - 1].bg = true;
			clauses[idx - 1].bgKind = clauses[idx - 1].bgKind || "disown";
		}
	}
	return clauses;
}

function popMatchingGroup_subshell(groups) {
	if (!groups.length) return null;
	for (let idx = groups.length - 1; idx >= 0; idx--) {
		if (groups[idx].kind === "(") {
			const scopePath = groups.slice(0, idx + 1).map((g) => g.id).join(".");
			groups.splice(idx);
			return scopePath;
		}
	}
	const fallback = groups.map((g) => g.id).join(".");
	groups.pop();
	return fallback;
}

function findEnclosingRepoRoot(startDir) {
	const fs = require("fs");
	let cur = path.resolve(startDir || process.cwd());
	for (let depth = 0; depth < 25; depth++) {
		try {
			if (fs.existsSync(path.join(cur, ".agents")) || fs.existsSync(path.join(cur, ".git"))) {
				return cur;
			}
		} catch {}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return null;
}

function addNormalizedAdapterPath(set, candidate, baseDir) {
	if (typeof candidate !== "string" || !candidate.trim()) return;
	const fs = require("fs");
	const abs = path.resolve(baseDir || process.cwd(), candidate.trim());
	set.add(abs);
	try {
		set.add(fs.realpathSync(abs));
	} catch {}
}

function resolveAllowedAdapterPaths(cwd, env, opts = {}) {
	const fs = require("fs");
	const allowed = new Set();
	const baseDir = path.resolve(cwd || process.cwd());
	const repoRoot = findEnclosingRepoRoot(baseDir);

	if (opts.standardAdapterPath) {
		addNormalizedAdapterPath(allowed, opts.standardAdapterPath, baseDir);
	}
	if (Array.isArray(opts.allowedAdapterPaths)) {
		for (const item of opts.allowedAdapterPaths) {
			addNormalizedAdapterPath(allowed, item, baseDir);
		}
	}
	const envAdapter = env && typeof env.ADK_WORKER_ADAPTER_PATH === "string" ? env.ADK_WORKER_ADAPTER_PATH : "";
	if (envAdapter.trim()) {
		for (const part of envAdapter.split(path.delimiter)) {
			addNormalizedAdapterPath(allowed, part, baseDir);
		}
	}
	if (repoRoot) {
		try {
			const cfgFile = path.join(repoRoot, ".agents", "config", "worker-runner.json");
			if (fs.existsSync(cfgFile)) {
				const parsed = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
				if (parsed && typeof parsed === "object") {
					addNormalizedAdapterPath(allowed, parsed.standardAdapterPath, repoRoot);
					addNormalizedAdapterPath(allowed, parsed.adapterPath, repoRoot);
					if (Array.isArray(parsed.allowedAdapterPaths)) {
						for (const item of parsed.allowedAdapterPaths) {
							addNormalizedAdapterPath(allowed, item, repoRoot);
						}
					}
				}
			}
		} catch {}
	}
	let cur = baseDir;
	for (let depth = 0; depth < 25; depth++) {
		try {
			const roleFile = path.join(cur, ".naia-role.json");
			if (fs.existsSync(roleFile)) {
				const roleCfg = JSON.parse(fs.readFileSync(roleFile, "utf8"));
				if (roleCfg && typeof roleCfg === "object") {
					addNormalizedAdapterPath(allowed, roleCfg.worker_adapter, cur);
					if (roleCfg.lead_guard && typeof roleCfg.lead_guard === "object") {
						addNormalizedAdapterPath(allowed, roleCfg.lead_guard.worker_adapter, cur);
					}
				}
				break;
			}
		} catch {}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return { allowed, repoRoot };
}

function isSpawnWorkerPath(scriptWord, cwd, repoRoot) {
	if (typeof scriptWord !== "string" || !scriptWord || /[$`]/.test(scriptWord)) return false;
	const fs = require("fs");
	const slashNorm = scriptWord.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
	if (slashNorm === "scripts/worker-runner/spawn-worker.mjs") {
		return true;
	}
	const resolved = path.resolve(cwd || process.cwd(), scriptWord);
	const candidates = [path.resolve(ADK_HOOK_REPO_ROOT, "scripts/worker-runner/spawn-worker.mjs")];
	if (repoRoot) {
		candidates.push(path.resolve(repoRoot, "scripts/worker-runner/spawn-worker.mjs"));
	}
	const parentRepo = findEnclosingRepoRoot(path.dirname(resolved));
	if (parentRepo) {
		candidates.push(path.resolve(parentRepo, "scripts/worker-runner/spawn-worker.mjs"));
	}
	for (const candidate of candidates) {
		if (resolved === candidate) return true;
		try {
			if (fs.realpathSync(resolved) === fs.realpathSync(candidate)) return true;
		} catch {}
	}
	return false;
}

function isConfiguredAdapterPath(scriptWord, cwd, allowedSet) {
	if (!allowedSet || allowedSet.size === 0) return false;
	if (typeof scriptWord !== "string" || !scriptWord || /[$`]/.test(scriptWord)) return false;
	const fs = require("fs");
	const resolved = path.resolve(cwd || process.cwd(), scriptWord);
	if (allowedSet.has(resolved)) return true;
	try {
		if (allowedSet.has(fs.realpathSync(resolved))) return true;
	} catch {}
	return false;
}

function isAllowedStandardEntrypoint(argv, cwd, adapterCtx, assigns = []) {
	if (!Array.isArray(argv) || !argv.length) return false;
	const envPreloads = extractEnvPreloads(assigns);
	if (envPreloads.unresolved || envPreloads.preloads.length > 0) return false;
	const headBase = path.basename(String(argv[0] || "")).toLowerCase();

	if (isSpawnWorkerPath(argv[0], cwd, adapterCtx.repoRoot)) return true;
	if (isConfiguredAdapterPath(argv[0], cwd, adapterCtx.allowed)) return true;

	if (/^(?:node|nodejs)(?:\.exe)?$/.test(headBase)) {
		let k = 1;
		while (k < argv.length && argv[k].startsWith("-")) {
			const tok = argv[k];
			if (tok === "--") {
				k++;
				break;
			}
			if (SAFE_NODE_ENTRYPOINT_VALUE_FLAGS.has(tok)) {
				k += 2;
				continue;
			}
			if (SAFE_NODE_ENTRYPOINT_BOOL_FLAGS.has(tok) || SAFE_NODE_ENTRYPOINT_EQ_RE.test(tok)) {
				k++;
				continue;
			}
			// Structural defense: reject any unknown or unsafe Node flag before the standard entrypoint.
			return false;
		}
		if (k < argv.length && isSpawnWorkerPath(argv[k], cwd, adapterCtx.repoRoot)) {
			return true;
		}
		return false;
	}

	if (SHELLS.test(headBase)) {
		const inv = shellInvocation(argv, { dir: cwd });
		if (inv.command < 0 && !inv.readsStdin && inv.script >= 0 && argv[inv.script]) {
			if (isConfiguredAdapterPath(argv[inv.script], cwd, adapterCtx.allowed)) {
				return true;
			}
		}
	}

	return false;
}

function unwrapWorkerLauncherArgv(argv) {
	let cur = Array.isArray(argv) ? argv.slice() : [];
	for (let guard = 0; guard < 8 && cur.length; guard++) {
		const head = path.basename(String(cur[0] || "")).toLowerCase();
		if (/^(?:npx|pnpx|bunx|npm)(?:\.(?:cmd|exe|cjs|js))?$/.test(head)) {
			const parsed = parseNpmRunner(cur, 1, /^npm(?:\.(?:cmd|exe|cjs|js))?$/.test(head));
			if (parsed.isExec) {
				if (parsed.callCmd !== null) {
					cur = ["sh", "-c", parsed.callCmd];
					break;
				}
				cur = cur.slice(parsed.nextIdx);
				continue;
			}
		}
		if (/^uvx(?:\.(?:cmd|exe|js))?$/.test(head)) {
			let k = 1;
			while (k < cur.length && cur[k].startsWith("-")) {
				const tk = cur[k];
				if (tk === "--") { k++; break; }
				if (/^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|-p|--package|--shell|-F|--filter|-C|--dir|--from|--with|--python)$/.test(tk)) k += 2;
				else k++;
			}
			cur = cur.slice(k);
			continue;
		}
		if (/^(?:pnpm|yarn)(?:\.(?:cmd|exe|cjs|js))?$/.test(head)) {
			const parsed = parsePnpmYarnRunner(cur, 1);
			if (parsed.isExec) {
				if (parsed.shellCmd !== null) {
					cur = ["sh", "-c", parsed.shellCmd];
					break;
				}
				cur = cur.slice(parsed.nextIdx);
				continue;
			}
		}
		if (/^(?:node|nodejs|bun)(?:\.exe)?$/.test(head)) {
			const valSet = head === "bun" ? BUN_VALUE_FLAGS : NODE_VALUE_FLAGS;
			let k = 1;
			let sawUnknownFlag = false;
			while (k < cur.length && cur[k].startsWith("-")) {
				if (INTERP_PRELOAD_FLAGS.has(cur[k])) { k += 2; continue; }
				if (INTERP_PRELOAD_EQ_RE.test(cur[k])) { k++; continue; }
				if (valSet.has(cur[k])) k += 2;
				else if (/^(?:-e|--eval|-p|--print|--test)$/.test(cur[k])) return cur;
				else if (cur[k] === "--") { k++; break; }
				else {
					if (!cur[k].includes("=") && !(head !== "bun" && NODE_KNOWN_BOOL_FLAGS.has(cur[k]))) {
						sawUnknownFlag = true;
					}
					k++;
				}
			}
			if (k < cur.length) {
				let scriptIdx = k;
				const isWorkerEntry = (idx) => {
					const w = String(cur[idx] || "");
					const b = path.basename(w).toLowerCase();
					if (b === "cli.mjs" && /worker-runner/.test(w.replace(/\\/g, "/")) && cur[idx + 1] === "run") return true;
					return /^(?:agy|codex|claude|muse|opencode|gemini|pi)(?:\.(?:cmd|exe|js|mjs|cjs))?$/.test(b);
				};
				if (sawUnknownFlag && !isWorkerEntry(scriptIdx)) {
					for (let m = scriptIdx + 1; m < cur.length; m++) {
						if (cur[m] === "--") continue;
						if (isWorkerEntry(m)) {
							scriptIdx = m;
							break;
						}
					}
				}
				const scriptWord = String(cur[scriptIdx] || "");
				const scriptBase = path.basename(scriptWord).toLowerCase();
				if (scriptBase === "cli.mjs" && /worker-runner/.test(scriptWord.replace(/\\/g, "/")) && cur[scriptIdx + 1] === "run") {
					const dashDash = cur.indexOf("--", scriptIdx + 2);
					if (dashDash >= 0 && dashDash + 1 < cur.length) {
						const inner = detectDirectWorkerCli(cur.slice(dashDash + 1));
						if (inner) return cur.slice(dashDash + 1);
					}
					return ["worker-runner/cli.mjs", "run"];
				}
				cur = cur.slice(scriptIdx);
				continue;
			}
		}
		break;
	}
	return cur;
}

function detectDirectWorkerCli(argv) {
	const unwrapped = unwrapWorkerLauncherArgv(argv);
	if (!unwrapped.length) return null;
	const rawHead = String(unwrapped[0] || "");
	const head = path.basename(rawHead).toLowerCase();
	const rest = unwrapped.slice(1);

	if (rawHead === "worker-runner/cli.mjs" && rest[0] === "run") {
		return "worker-runner/cli.mjs run";
	}
	if (head === "cli.mjs" && /worker-runner/.test(rawHead.replace(/\\/g, "/")) && rest[0] === "run") {
		const dashDash = rest.indexOf("--");
		if (dashDash >= 0 && dashDash + 1 < rest.length) {
			const inner = detectDirectWorkerCli(rest.slice(dashDash + 1));
			if (inner) return inner;
		}
		return "worker-runner/cli.mjs run";
	}
	if (head === "worker-runner-adapter.sh") {
		for (let idx = 0; idx < rest.length; idx++) {
			const inner = detectDirectWorkerCli(rest.slice(idx));
			if (inner) return inner;
		}
		return "worker-runner-adapter.sh";
	}

	if (/^agy(?:-cli)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) return "agy";
	if (/^codex(?:-cli)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) return "codex";

	if (/^claude(?:-code)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i];
			if (arg === "--") break;
			if (arg === "-p" || arg === "--print" || arg.startsWith("--print=")) return "claude -p";
			if (/^-[A-Za-z]{2,}$/.test(arg) && arg.includes("p")) return "claude -p";
			if (CLAUDE_VALUE_FLAGS.has(arg)) {
				i++;
				continue;
			}
		}
		return null;
	}

	if (/^muse(?:-bin)?(?:-[\d.]+)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		const end = rest.indexOf("--");
		const subArgs = end >= 0 ? rest.slice(0, end) : rest;
		if (subArgs.includes("exec")) return "muse exec";
		return null;
	}

	if (/^opencode(?:-cli)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		const end = rest.indexOf("--");
		const subArgs = end >= 0 ? rest.slice(0, end) : rest;
		if (
			subArgs.includes("run") ||
			subArgs.some((a) => a === "-p" || a === "--prompt" || a.startsWith("--prompt="))
		) {
			return "opencode run";
		}
		return null;
	}

	if (/^gemini(?:-cli)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i];
			if (arg === "--") break;
			if (arg === "-p" || arg === "--prompt" || arg.startsWith("--prompt=")) return "gemini -p";
			if (/^-[A-Za-z]{2,}$/.test(arg) && arg.includes("p")) return "gemini -p";
		}
		return null;
	}

	if (/^goose(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		const end = rest.indexOf("--");
		const subArgs = end >= 0 ? rest.slice(0, end) : rest;
		if (subArgs.includes("run")) return "goose run";
		return null;
	}

	if (/^droid(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		const end = rest.indexOf("--");
		const subArgs = end >= 0 ? rest.slice(0, end) : rest;
		if (subArgs.includes("exec")) return "droid exec";
		return null;
	}

	if (/^aider(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i];
			if (arg === "--") break;
			if (arg === "-m" || arg === "--message" || arg.startsWith("--message=") || arg === "--yes" || arg === "--yes-always") {
				return "aider";
			}
		}
		return null;
	}

	if (/^grok(?:-cli)?(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		const end = rest.indexOf("--");
		const subArgs = end >= 0 ? rest.slice(0, end) : rest;
		if (subArgs.includes("exec") || subArgs.includes("run") || subArgs.some((a) => a === "-p" || a === "--prompt")) {
			return "grok";
		}
		return null;
	}

	if (/^pi(?:\.(?:c?js|mjs|sh|exe))?$/.test(head)) {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i];
			if (arg === "--") break;
			if (arg === "-p" || arg === "--print") return "pi -p";
		}
		return null;
	}

	return null;
}

function readSmallLocalScript(fileWord, cwd) {
	if (typeof fileWord !== "string" || !fileWord || /[$`]/.test(fileWord)) return null;
	const fs = require("fs");
	try {
		const resolved = path.resolve(cwd || process.cwd(), fileWord);
		const st = fs.statSync(resolved);
		if (!st.isFile() || st.size <= 0 || st.size > 262144) return null;
		return { resolved, text: fs.readFileSync(resolved, "utf8") };
	} catch {
		return null;
	}
}

function extractProducerText(prevClause, cwd) {
	if (!prevClause || !prevClause.length) return null;
	const clean = stripRedirectionTokens(prevClause);
	let i = 0;
	while (i < clean.length && (RESERVED_LEAD.has(clean[i]) || ASSIGN.test(clean[i]) || clean[i] === "command" || clean[i] === "builtin")) {
		i++;
	}
	if (i >= clean.length) return null;
	const head = path.basename(clean[i]).toLowerCase();
	const args = clean.slice(i + 1);
	if (head === "echo") {
		let stopFlags = false;
		const words = [];
		for (const a of args) {
			if (!stopFlags && /^-[neE]+$/.test(a)) continue;
			stopFlags = true;
			words.push(a);
		}
		return words.join(" ").replace(/\\n/g, "\n");
	}
	if (head === "printf") {
		const formatted = formatPrintfPipe(args);
		if (formatted !== null) return formatted;
		return args.slice(1).join(" ").replace(/\\n/g, "\n") || (args[0] ? args[0].replace(/\\n/g, "\n") : null);
	}
	if (head === "cat") {
		if (Array.isArray(prevClause.heredocs) && prevClause.heredocs.length) {
			return prevClause.heredocs.join("\n");
		}
		const chunks = [];
		for (const a of args) {
			if (a === "--" || a.startsWith("-")) continue;
			const f = readSmallLocalScript(a, cwd);
			if (f) chunks.push(f.text);
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	return null;
}

function extractClauseStdinBodies(rawClause, cwd) {
	const bodies = [];
	if (Array.isArray(rawClause.heredocs) && rawClause.heredocs.length) {
		bodies.push(...rawClause.heredocs);
	}
	for (let i = 0; i < rawClause.length; i++) {
		const tok = rawClause[i];
		if (/^\d*<<<$/.test(tok) && rawClause[i + 1] !== undefined) {
			bodies.push(rawClause[++i]);
			continue;
		}
		const gluedHere = tok.match(/^\d*<<<(.+)$/s);
		if (gluedHere) {
			bodies.push(gluedHere[1]);
			continue;
		}
		if (/^\d*<$/.test(tok) && rawClause[i + 1] !== undefined) {
			const f = readSmallLocalScript(rawClause[++i], cwd);
			if (f) bodies.push(f.text);
			continue;
		}
		const gluedIn = tok.match(/^\d*<(?![<&(>])(.+)$/);
		if (gluedIn) {
			const f = readSmallLocalScript(gluedIn[1], cwd);
			if (f) bodies.push(f.text);
		}
	}
	if (rawClause.piped && rawClause.prevClause) {
		const pipedBody = extractProducerText(rawClause.prevClause, cwd);
		if (pipedBody) bodies.push(pipedBody);
	}
	return bodies;
}

function inspectCodeForDetachedWorker(code, effectiveDetach, backtickExecLang = false) {
	if (!code) return null;
	let delimitedHasWorker = false;
	let delimitedHasInlineBg = false;
	if (backtickExecLang && (code.includes("%x") || /\bqx\b/.test(code))) {
		for (let di = 0; di < code.length; di++) {
			const dc = code[di];
			if (dc === "%" || dc === "q") {
				const d = readDelimitedExec(code, di);
				if (d) {
					if (/\b(?:agy|codex|claude|muse|opencode)\b/.test(d[0])) delimitedHasWorker = true;
					if (/(?:^|[^&])&\s*$/.test(d[0])) delimitedHasInlineBg = true;
					di = d[1] - 1;
				}
			}
		}
	}
	// A spawn API name only counts outside single-line quoted strings, so prose such as
	// `const s = "nohup codex exec hi &"` is not mistaken for a call to `exec`.
	const apiScan = code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
	// Quoted names that are themselves the call (module name, bracket access, __import__, string eval) still count.
	const quotedSpawnSignal =
		/['"](?:node:)?(?:child_process|subprocess)['"]|\[\s*['"](?:spawn|spawnSync|exec|execSync|execFile|execFileSync|Popen|popen|system|run|call|check_call|check_output)\w*['"]\s*\]|\b__import__\s*\(|\b(?:getattr|attrgetter|vars)\s*\(|\b__dict__\s*\[|\bReflect\s*\.\s*(?:get|apply|construct)\s*\(|\bObject\s*\.\s*(?:getOwnPropertyDescriptors?|entries|fromEntries)\s*\(|\b(?:eval|Function|execScript)\s*\(\s*['"`]/.test(
			code,
		);
	const hasSpawnApi =
		quotedSpawnSignal ||
		/(?:\b(?:child_process|spawn|spawnSync|exec|execSync|execFile|execFileSync|shell_exec|proc_open|popen|passthru|pcntl_exec|readpipe|system(?=\s*\()|subprocess\.(?:Popen|run|call|check_call|check_output)|os\.(?:system|popen|spawn\w*))|(?:(?:::)|\b)(?:IO(?:\.|::)popen|PTY(?:\.|::)spawn|Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)|Kernel(?:\.|::)spawn|Process(?:\.|::)spawn))\b/.test(
			apiScan,
		) || (backtickExecLang && (/`[^`]*\b(?:agy|codex|claude|muse|opencode)\b[^`]*`/.test(code) || delimitedHasWorker));
	if (!hasSpawnApi) return null;

	const inlineDetach =
		effectiveDetach ||
		(/\bdetached\s*:\s*true\b/.test(code)
			? "node detached:true"
			: /\.\s*unref\s*\(/.test(code)
				? "node unref()"
				: /\bstart_new_session\s*=\s*True\b/.test(code)
					? "python start_new_session"
					: /\bos\.setsid\b/.test(code)
						? "python os.setsid"
						: /\bsubprocess\.Popen\s*\(/.test(code) && !/\.wait\s*\(/.test(code)
							? "python Popen"
							: /(?:(?:::)|\b)(?:Kernel|Process|PTY)(?:\.|::)spawn\s*\(/.test(code) && !/(?:(?:::)|\b)Process(?:\.|::)wait\w*\s*\(/.test(code)
								? "ruby spawn"
								: /\b(?:nohup|setsid|disown|daemonize|systemd-run)\b/.test(code)
									? "inline shell detach"
									: (delimitedHasInlineBg || /(?:^|[^&])&\s*(?:[^\w\s&]|$)/.test(code))
										? "inline &"
										: null);
	if (!inlineDetach) return null;

	const mWorker = code.match(/\b(agy|codex|claude|muse|opencode)\b/);
	if (!mWorker) return null;
	const bin = mWorker[1];
	if (bin === "claude" && !/(?:['"]-p['"]|['"]--print['"]|\s-p\b|\s--print\b)/.test(code)) return null;
	if (bin === "muse" && !/\bexec\b/.test(code)) return null;
	if (bin === "opencode" && !/\brun\b/.test(code)) return null;
	return {
		worker: bin === "claude" ? "claude -p" : bin === "muse" ? "muse exec" : bin === "opencode" ? "opencode run" : bin,
		detach: inlineDetach,
	};
}

const RUBY_STDLIB_MODULES = new Set([
	"base64", "benchmark", "bigdecimal", "cgi", "csv", "date", "digest", "digest/md5",
	"digest/sha1", "digest/sha2", "English", "erb", "etc", "fcntl", "fileutils", "find",
	"forwardable", "io/console", "io/nonblock", "io/wait", "ipaddr", "json", "logger",
	"matrix", "minitest", "monitor", "net/http", "net/https", "observer", "open-uri",
	"open3", "openssl", "optparse", "ostruct", "pathname", "pp", "pstore", "psych",
	"pty", "racc", "rake", "rdoc", "readline", "resolv", "rexml", "rexml/document",
	"ripper", "rss", "rubygems", "scanf", "securerandom", "set", "shellwords",
	"singleton", "socket", "stringio", "strscan", "syslog", "tempfile", "time",
	"timeout", "tmpdir", "tsort", "uri", "weakref", "webrick", "yaml", "zlib",
]);
function isRubyStdlibPreload(spec, includeDirs = [], cwd = process.cwd()) {
	if (!spec) return false;
	const s = String(spec);
	if (s.startsWith(".") || s.startsWith("/") || s.endsWith(".rb") || /\\/.test(s)) return false;
	if (!RUBY_STDLIB_MODULES.has(s)) return false;
	if (Array.isArray(includeDirs) && includeDirs.length > 0) {
		const fsMod = require("fs");
		const base = cwd || process.cwd();
		for (const d of includeDirs) {
			const ds = String(d || "").trim();
			if (!ds) continue;
			if (/[$`]/.test(ds)) return false;
			const resolvedDir = path.resolve(base, ds);
			try {
				if (fsMod.existsSync(path.join(resolvedDir, `${s}.rb`)) || fsMod.existsSync(path.join(resolvedDir, s))) {
					return false;
				}
			} catch {
				return false;
			}
		}
	}
	return true;
}
function readLocalPreloadScript(fileSpec, cwd, includeDirs = []) {
	if (!fileSpec) return null;
	let spec = String(fileSpec);
	if (spec.startsWith("file://")) {
		try { spec = new URL(spec).pathname; } catch { /* fall through */ }
	}
	const candidates = [spec, `${spec}.js`, `${spec}.cjs`, `${spec}.mjs`, `${spec}.ts`, `${spec}.rb`];
	const dirs = [cwd, ...(Array.isArray(includeDirs) ? includeDirs.map((d) => path.resolve(cwd, d)) : [])];
	for (const baseDir of dirs) {
		for (const c of candidates) {
			const loaded = readSmallLocalScript(c, baseDir);
			if (loaded) return loaded;
		}
	}
	return null;
}

function detectInterpreterDetachedWorker(argv, effectiveDetach, cwd, assigns = []) {
	const envPreloads = extractEnvPreloads(assigns);
	const interp = Array.isArray(argv) && argv.length >= 2 ? interpreterProgram(argv) : null;
	if (!interp && !envPreloads.preloads.length && !envPreloads.unresolved) return null;
	const headBase = path.basename(String(argv?.[0] || "")).toLowerCase().replace(/\.exe$/, "");
	const backtickExecLang = /^(?:php|ruby|perl)(?:\d+(?:\.\d+)*)?$/.test(headBase);
	if (interp?.text) {
		const hit = inspectCodeForDetachedWorker(interp.text, effectiveDetach, backtickExecLang);
		if (hit) return hit;
	}
	const interpFiles = Array.isArray(interp?.files) && interp.files.length
		? interp.files
		: (interp?.file ? [interp.file] : []);
	for (const fileSpec of interpFiles) {
		const loaded = readSmallLocalScript(fileSpec, cwd);
		if (loaded) {
			const fileBacktick = backtickExecLang || /\.(?:php|rb|pl)$/i.test(loaded.resolved || fileSpec);
			const hit = inspectCodeForDetachedWorker(loaded.text, effectiveDetach, fileBacktick);
			if (hit) return hit;
		}
	}
	const allPreloads = [...(interp?.preloads || []), ...envPreloads.preloads];
	for (const preload of allPreloads) {
		if (preload.text !== undefined) {
			const hit = inspectCodeForDetachedWorker(preload.text, effectiveDetach, backtickExecLang);
			if (hit) return hit;
		} else if (preload.file) {
			const preloadIncDirs = preload.ruby
				? [...(preload.includeDirs || []), ...(envPreloads.rubyLibDirs || [])]
				: preload.includeDirs;
			const loaded = readLocalPreloadScript(preload.file, cwd, preloadIncDirs);
			if (loaded) {
				const hit = inspectCodeForDetachedWorker(loaded.text, effectiveDetach, backtickExecLang);
				if (hit) return hit;
			} else if (effectiveDetach && !(preload.ruby && isRubyStdlibPreload(preload.file, preloadIncDirs, cwd)) && (envPreloads.preloads.includes(preload) || preload.ruby)) {
				return { worker: `preload(${preload.file})`, detach: effectiveDetach };
			}
		}
	}
	if (envPreloads.unresolved && effectiveDetach) {
		return { worker: "env-preload", detach: effectiveDetach };
	}
	return null;
}

function buildDetachedBlockResult(worker, effectiveDetach) {
	return {
		worker,
		detach: effectiveDetach,
		reason:
			`[Harness] 감시 밖 일꾼 분리 실행 차단: \`${worker}\` (${effectiveDetach} 분리 실행)\n` +
			"일꾼 CLI(agy·codex·claude -p/--print·muse exec·opencode run 등)를 표준 진입점 밖에서 분리 실행(nohup·setsid·systemd-run·daemonize·at/batch·disown·&·부분 셸·tmux/screen 등)하면 work-watch 감시 등록이 누락되어 멈추거나 죽어도 아무도 깨어나지 않습니다.\n" +
			"허용된 표준 진입점(spawn-worker.mjs 또는 설정된 서버 표준 어댑터 대본, 2층 일꾼 명령 틀은 config/tier-profile.json 참고)을 사용하세요:\n" +
			"  node scripts/worker-runner/spawn-worker.mjs --id <작업ID> --role <역할> --work-dir <작업폴더> --watch-dir <감시폴더> --result-file <결과파일> -- <일꾼 명령...>",
	};
}

function peelLeadingWrappers(tokens, opts, depth, recurse) {
	let i = 0;
	let detach = null;
	const assigns = [];

	for (let guard = 0; guard < 32 && i < tokens.length; guard++) {
		const t = tokens[i];
		if (ASSIGN.test(t)) {
			assigns.push(t);
			i++;
			continue;
		}
		if (RESERVED_LEAD.has(t)) {
			i++;
			continue;
		}
		const base = path.basename(t).toLowerCase();

		if (base === "time") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^(?:-f|--format|-o|--output)$/.test(tokens[i]) || /^-(?!-)[A-Za-np-z]*o$/.test(tokens[i]) || /^-(?!-)[A-Za-eg-z]*f$/.test(tokens[i])) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "coproc") {
			detach = detach || "coproc";
			i++;
			continue;
		}
		if (base === "nohup") {
			detach = detach || "nohup";
			i++;
			if (tokens[i] === "--") i++;
			continue;
		}
		if (base === "setsid") {
			detach = detach || "setsid";
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^-[cfw]+$/.test(tokens[i]) || /^--(?:fork|ctty|wait)$/.test(tokens[i])) {
					i++;
					continue;
				}
				break;
			}
			continue;
		}
		if (base === "daemonize") {
			detach = detach || "daemonize";
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const f = tokens[i];
				if (f === "--") { i++; break; }
				if (f === "-E" && tokens[i + 1]) {
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i + 1])) assigns.push(tokens[i + 1]);
					i += 2;
					continue;
				}
				if (f.startsWith("-E") && f.length > 2) {
					const val = f.slice(2);
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) assigns.push(val);
					i++;
					continue;
				}
				if (/^-(?:c|e|o|p|l|u)$/.test(f)) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "daemon") {
			detach = detach || "daemon";
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const f = tokens[i];
				if (f === "--") { i++; break; }
				if ((f === "--command" || f === "-c") && tokens[i + 1]) {
					const hit = recurse(tokens[i + 1], detach, assigns);
					if (hit) return { hit };
					i += 2;
					continue;
				}
				if (f.startsWith("--command=")) {
					const hit = recurse(f.slice("--command=".length), detach, assigns);
					if (hit) return { hit };
					i++;
					continue;
				}
				if (/^(?:-n|--name|-u|--user|-D|--chdir|-P|--pidfiles|-F|--pidfile|-o|--output|-O|--stdout|-E|--stderr|-a|--attempts|-d|--delay|-l|--limit|-M|--umask)$/.test(f)) {
					i += 2;
					continue;
				}
				i++;
			}
			continue;
		}
		if (base === "start-stop-daemon") {
			let k = i + 1;
			let isStopOrStatus = false;
			let execBin = null;
			let startasBin = null;
			while (k < tokens.length) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (/^(?:-K|--stop|-T|--status|-H|--help|-V|--version)$/.test(f)) {
					isStopOrStatus = true;
				}
				if (/^(?:-x|--exec)$/.test(f) && tokens[k + 1]) { execBin = tokens[k + 1]; k += 2; continue; }
				if (f.startsWith("--exec=")) { execBin = f.slice("--exec=".length); k++; continue; }
				if (/^-x.+/.test(f)) { execBin = f.slice(2); k++; continue; }
				if (/^(?:-a|--startas)$/.test(f) && tokens[k + 1]) { startasBin = tokens[k + 1]; k += 2; continue; }
				if (f.startsWith("--startas=")) { startasBin = f.slice("--startas=".length); k++; continue; }
				if (/^-a.+/.test(f)) { startasBin = f.slice(2); k++; continue; }
				if (/^(?:-p|--pidfile|-u|--user|-g|--group|-c|--chuid|-r|--chroot|-d|--chdir|-n|--name|-s|--signal|-R|--retry|-k|--umask|-N|--nicelevel|-P|--procsched|-I|--iosched|-O|--output)$/.test(f)) {
					k += 2;
					continue;
				}
				if (f.startsWith("-")) { k++; continue; }
				break;
			}
			if (!isStopOrStatus) {
				detach = detach || "start-stop-daemon";
				const tail = tokens.slice(k);
				const primaryBin = startasBin || execBin;
				if (primaryBin) {
					return { rest: [primaryBin, ...tail], detach };
				}
				i = k;
				continue;
			}
			break;
		}
		if (base === "systemd-run") {
			detach = detach || "systemd-run";
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const f = tokens[i];
				if (f === "--") { i++; break; }
				if ((f === "-E" || f === "--setenv") && tokens[i + 1]) {
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i + 1])) assigns.push(tokens[i + 1]);
					i += 2;
					continue;
				}
				if (f.startsWith("--setenv=")) {
					const val = f.slice("--setenv=".length);
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) assigns.push(val);
					i++;
					continue;
				}
				if (f.startsWith("-E") && f.length > 2) {
					const val = f.slice(2);
					if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) assigns.push(val);
					i++;
					continue;
				}
				if (/^(?:-u|--unit|-p|--property|-M|--machine|-H|--host|--slice|--description|--working-directory|--uid|--gid|--nice|--service-type|--timer-property|--on-active|--on-boot|--on-startup|--on-unit-active|--on-unit-inactive|--on-calendar|--accuracy-sec|--randomized-delay-sec)$/.test(f)) {
					i += 2;
					continue;
				}
				i++;
			}
			continue;
		}
		if (base === "sudo") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const f = tokens[i];
				if (f === "--") { i++; break; }
				if (f === "-b" || f === "--background") {
					detach = detach || "sudo -b";
					i++;
					continue;
				}
				if (/^(?:-u|--user|-U|--other-user|-g|--group|-C|--close-from|-D|--chdir|-h|--host|-p|--prompt|-r|--role|-R|--chroot|-t|--type|-T|--command-timeout)$/.test(f)) {
					i += i + 1 < tokens.length ? 2 : 1;
					continue;
				}
				if (/^--(?:user|other-user|group|close-from|chdir|host|prompt|role|chroot|type|command-timeout)=/.test(f)) {
					i++;
					continue;
				}
				if (f.startsWith("-") && !f.startsWith("--") && f.length > 1) {
					let advance = 1;
					for (let j = 1; j < f.length; j++) {
						const ch = f[j];
						if (ch === "b") detach = detach || "sudo -b";
						if ("uUgCDhprRtT".includes(ch)) {
							if (j + 1 >= f.length && i + 1 < tokens.length) advance = 2;
							break;
						}
					}
					i += advance;
					continue;
				}
				i++;
			}
			continue;
		}
		if (base === "doas") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const f = tokens[i];
				if (f === "--") { i++; break; }
				if (/^-(?!-)[A-Za-z]*[uC]$/.test(f) && i + 1 < tokens.length) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "env") {
			i++;
			while (i < tokens.length) {
				const f = tokens[i];
				if (f === "--") { i++; break; }
				if (f === "-u" || f === "--unset" || f === "-C" || f === "--chdir" || f === "-a" || f === "--argv0") {
					i += 2;
					continue;
				}
				const splitM = f.match(/^(?:-[A-Za-z0]*S(.*)|--split-string(?:=(.*))?)$/);
				if (splitM) {
					const inline = splitM[1] || splitM[2] || "";
					const splitStr = inline || tokens[i + 1] || "";
					if (splitStr) {
						const hit = recurse(splitStr, detach, assigns);
						if (hit) return { hit };
					}
					i += inline ? 1 : 2;
					continue;
				}
				if (ASSIGN.test(f)) {
					assigns.push(f);
					i++;
					continue;
				}
				if (f.startsWith("-")) {
					i++;
					continue;
				}
				break;
			}
			continue;
		}
		if (base === "exec") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^-[cl]*a$/.test(tokens[i]) && i + 1 < tokens.length) { i += 2; continue; }
				i++;
			}
			continue;
		}
		if (base === "command" || base === "builtin" || base === "chronic" || base === "unbuffer" || base === "caffeinate") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				i++;
			}
			continue;
		}
		if (MULTICALL_BINARIES.includes(base)) {
			i++;
			if (tokens[i] === "--") i++;
			continue;
		}
		if (base === "nice") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (tokens[i] === "-n" || tokens[i] === "--adjustment") i += 2;
				else i++;
			}
			continue;
		}
		if (base === "ionice") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^(?:-c|-n|-p|-P|-u|--class|--classdata|--pid|--pgid|--uid|-(?!-)[A-Za-z]*[cnpPu])$/.test(tokens[i])) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "chrt") {
			i++;
			let pidMode = false;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^-\d+$/.test(tokens[i])) break;
				if (tokens[i] === "-p" || tokens[i] === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(tokens[i])) pidMode = true;
				if (/^(?:-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(tokens[i])) i += 2;
				else i++;
			}
			if (!pidMode && i < tokens.length && /^-?\d+$/.test(tokens[i])) i++;
			continue;
		}
		if (base === "taskset") {
			i++;
			let cpuList = false;
			let pidMode = false;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (tokens[i] === "-p" || tokens[i] === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(tokens[i])) {
					pidMode = true;
				}
				if (tokens[i] === "-c" || tokens[i] === "--cpu-list") {
					cpuList = true;
					i += 2;
					continue;
				}
				if (/^--cpu-list=/.test(tokens[i])) {
					cpuList = true;
					i++;
					continue;
				}
				const shortC = tokens[i].match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (shortC) {
					cpuList = true;
					i += shortC[1] ? 1 : 2;
					continue;
				}
				i++;
			}
			if (pidMode) return { rest: [], detach, assigns };
			if (!cpuList && i < tokens.length) i++;
			continue;
		}
		if (base === "stdbuf") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^-(?:i|o|e)$/.test(tokens[i])) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "timeout") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (/^(?:-k|-s|--kill-after|--signal)$/.test(tokens[i])) i += 2;
				else i++;
			}
			if (i < tokens.length) i++;
			continue;
		}
		if (base === "flock") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				const flockShort = tokens[i].match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (flockShort || /^--command(?:=|$)/.test(tokens[i])) {
					const cmdStr = flockShort ? (flockShort[1] || tokens[i + 1]) : (tokens[i].includes("=") ? tokens[i].slice(tokens[i].indexOf("=") + 1) : tokens[i + 1]);
					if (cmdStr) {
						const hit = recurse(cmdStr, detach, assigns);
						if (hit) return { hit };
					}
					return { rest: [], detach };
				}
				if (/^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/.test(tokens[i])) i += 2;
				else i++;
			}
			if (i < tokens.length) i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				const flockShort2 = tokens[i].match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (flockShort2 || /^--command(?:=|$)/.test(tokens[i])) {
					const cmdStr = flockShort2 ? (flockShort2[1] || tokens[i + 1]) : (tokens[i].includes("=") ? tokens[i].slice(tokens[i].indexOf("=") + 1) : tokens[i + 1]);
					if (cmdStr) {
						const hit = recurse(cmdStr, detach, assigns);
						if (hit) return { hit };
					}
					return { rest: [], detach };
				}
				if (/^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/.test(tokens[i])) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "xargs") {
			i++;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				if (tokens[i] === "--") { i++; break; }
				if (VALUE_OPTS.xargs.test(tokens[i])) i += 2;
				else i++;
			}
			continue;
		}
		if (base === "dtach") {
			let k = i + 1;
			let detachedDtach = false;
			while (k < tokens.length && tokens[k].startsWith("-")) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (/^-(?:n|A|a|c)$/.test(f)) {
					if (f === "-n") detachedDtach = true;
					k += 2;
					continue;
				}
				if (/^-(?:e|r)$/.test(f)) { k += 2; continue; }
				k++;
			}
			if (detachedDtach) detach = detach || "dtach -n";
			i = k;
			continue;
		}
		if (base === "abduco") {
			let k = i + 1;
			let detachedAbduco = false;
			while (k < tokens.length && tokens[k].startsWith("-")) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (/^-[A-Za-z]*[nAca]$/.test(f)) {
					if (f.includes("n")) detachedAbduco = true;
					k += 2;
					continue;
				}
				if (f === "-e") { k += 2; continue; }
				k++;
			}
			if (detachedAbduco) detach = detach || "abduco -n";
			i = k;
			continue;
		}
		if (base === "tmux" && tokens[i + 1]) {
			let tIdx = i + 1;
			while (tIdx < tokens.length && tokens[tIdx].startsWith("-")) {
				const tf = tokens[tIdx];
				if (tf === "--") { tIdx++; break; }
				if (/^-(?:L|S|f|T)$/.test(tf)) { tIdx += 2; continue; }
				tIdx++;
			}
			const sub = tokens[tIdx];
			if (sub && /^(?:new|new-session|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw)$/.test(sub)) {
				let k = tIdx + 1;
				let isDetached = sub !== "new" && sub !== "new-session";
				while (k < tokens.length && tokens[k].startsWith("-")) {
					const f = tokens[k];
					if (f === "--") { k++; break; }
					if (f === "-d" || (/^-[A-Za-z]+$/.test(f) && f.includes("d"))) isDetached = true;
					if (/^-(?!-)[A-Za-z]*[stcnFxXyel]$/.test(f) || (f === "-p" && !/^new/.test(sub))) k += 2;
					else k++;
				}
				if (isDetached) {
					detach = detach || (sub === "new" || sub === "new-session" ? "tmux -d" : `tmux ${sub}`);
					i = k;
					if (i < tokens.length && tokens.length - i === 1) {
						const nested = recurse(tokens[i], detach);
						if (nested) return { hit: nested };
					}
					continue;
				}
			}
			if (sub === "send-keys" || sub === "send") {
				let k = tIdx + 1;
				while (k < tokens.length && tokens[k].startsWith("-")) {
					if (tokens[k] === "--") { k++; break; }
					if (/^-[tN]$/.test(tokens[k])) k += 2;
					else k++;
				}
				const keyWords = tokens.slice(k).filter((w) => !/^(?:Enter|C-m|C-j|KP_Enter)$/i.test(w));
				if (keyWords.length) {
					const nested = recurse(keyWords.join(" "), "tmux send-keys");
					if (nested) return { hit: nested };
				}
				return { rest: [], detach };
			}
			if (sub === "run-shell" || sub === "run") {
				let k = tIdx + 1;
				while (k < tokens.length && tokens[k].startsWith("-")) {
					if (tokens[k] === "--") { k++; break; }
					if (/^-[tcd]$/.test(tokens[k])) k += 2;
					else k++;
				}
				if (k < tokens.length) {
					const nested = recurse(tokens.slice(k).join(" "), "tmux run-shell");
					if (nested) return { hit: nested };
				}
				return { rest: [], detach };
			}
		}
		if (base === "screen") {
			let k = i + 1;
			let detachedScreen = false;
			let stuffIdx = -1;
			while (k < tokens.length && tokens[k].startsWith("-")) {
				const f = tokens[k];
				if (f === "--") { k++; break; }
				if (/^-[A-Za-z]*[dD][A-Za-z]*m[A-Za-z]*$/.test(f) || /^-[A-Za-z]*m[A-Za-z]*[dD][A-Za-z]*$/.test(f) || f === "-d" || f === "-D" || f === "-m") detachedScreen = true;
				if (f === "-X" && tokens[k + 1] === "stuff" && tokens[k + 2]) {
					stuffIdx = k + 2;
					break;
				}
				if (/^-[A-Za-z]*[Stcpeh]$/.test(f) || f === "-Logfile") k += 2;
				else k++;
			}
			if (stuffIdx >= 0) {
				const nested = recurse(tokens[stuffIdx].replace(/\\[rn]/g, "\n"), "screen -X stuff");
				if (nested) return { hit: nested };
				return { rest: [], detach };
			}
			if (detachedScreen) {
				detach = detach || "screen -dm";
				i = k;
				if (i < tokens.length && tokens.length - i === 1) {
					const nested = recurse(tokens[i], detach);
					if (nested) return { hit: nested };
				}
				continue;
			}
		}
		if (base === "find") {
			for (let k = i + 1; k < tokens.length; k++) {
				if (tokens[k] === "-exec" || tokens[k] === "-execdir" || tokens[k] === "-ok" || tokens[k] === "-okdir") {
					const endIdx = tokens.findIndex((tok, idx) => idx > k && (tok === ";" || tok === "\\;" || tok === "+"));
					const execArgv = tokens.slice(k + 1, endIdx >= 0 ? endIdx : tokens.length);
					if (execArgv.length) {
						const hit = recurse(execArgv.map(quoteArg).join(" "), detach, assigns);
						if (hit) return { hit };
					}
					if (endIdx >= 0) k = endIdx;
				}
			}
			break;
		}
		break;
	}

	return { rest: tokens.slice(i), detach, assigns };
}

function checkDetachedWorkerCommand(command, opts = {}) {
	const depth = opts.depth || 0;
	if (!command) return null;
	if (depth > 8) return buildDetachedBlockResult("<depth-exceeded>", "depth>8");
	const inheritedDetach = opts.inheritedDetach || null;
	const env = opts.env || process.env;
	let currentCwd = path.resolve(opts.cwd || process.cwd());
	const seenScripts = opts.seenScripts instanceof Set ? opts.seenScripts : new Set();
	const adapterCtx = opts._adapterCtx || resolveAllowedAdapterPaths(currentCwd, env, opts);
	const clauses = splitClausesWithAsync(command);

	const inheritedAssigns = Array.isArray(opts.inheritedAssigns) ? opts.inheritedAssigns.slice() : [];
	const trackedEnvAssigns = inheritedAssigns.slice();
	const localVars = new Map(opts.inheritedLocalVars instanceof Map ? opts.inheritedLocalVars : []);
	for (const entry of inheritedAssigns) {
		const eq = String(entry || "").indexOf("=");
		if (eq > 0) localVars.set(entry.slice(0, eq), entry.slice(eq + 1));
	}
	const TRACKED_PRELOAD_ENV_NAMES = new Set([
		"NODE_OPTIONS",
		"BUN_OPTIONS",
		"DENO_ARGS",
		"PERL5OPT",
		"PERL5LIB",
		"PERL5DB",
		"PYTHONSTARTUP",
		"RUBYOPT",
		"RUBYLIB",
		"LD_PRELOAD",
		"LD_AUDIT",
		"BASH_ENV",
	]);
	const TRACKED_PRELOAD_ENV_RE = /^(?:NODE_OPTIONS|BUN_OPTIONS|DENO_ARGS|PERL5OPT|PERL5LIB|PERL5DB|PYTHONSTARTUP|RUBYOPT|RUBYLIB|LD_PRELOAD|LD_AUDIT|BASH_ENV)\+?=/;
	let allexport = false;
	const expandLocalVars = (value) => {
		let out = String(value || "");
		for (let pass = 0; pass < 3; pass++) {
			const next = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, br, bare) => {
				const name = br || bare;
				return localVars.has(name) ? localVars.get(name) : m;
			});
			if (next === out) break;
			out = next;
		}
		return out;
	};
	const expandAssignEntry = (entry) => {
		const eq = String(entry || "").indexOf("=");
		if (eq <= 0) return entry;
		const rawKey = entry.slice(0, eq);
		const isAppend = rawKey.endsWith("+");
		const key = isAppend ? rawKey.slice(0, -1) : rawKey;
		const val = expandLocalVars(entry.slice(eq + 1));
		const finalVal = isAppend && localVars.has(key) ? `${localVars.get(key)}${val}` : val;
		return `${key}=${finalVal}`;
	};
	const setTrackedAssign = (entry) => {
		const expanded = expandAssignEntry(entry);
		const eq = expanded.indexOf("=");
		if (eq <= 0) return;
		const key = expanded.slice(0, eq);
		localVars.set(key, expanded.slice(eq + 1));
		const idx = trackedEnvAssigns.findIndex((item) => item.startsWith(`${key}=`));
		if (idx >= 0) trackedEnvAssigns[idx] = expanded;
		else trackedEnvAssigns.push(expanded);
	};
	const unsetTrackedKey = (key) => {
		localVars.delete(key);
		const idx = trackedEnvAssigns.findIndex((item) => item.startsWith(`${key}=`));
		if (idx >= 0) trackedEnvAssigns.splice(idx, 1);
	};
	const mergeAssigns = (baseAssigns, extraAssigns) => {
		const merged = baseAssigns.slice();
		for (const rawEntry of extraAssigns || []) {
			const expanded = expandAssignEntry(rawEntry);
			const eq = expanded.indexOf("=");
			if (eq <= 0) continue;
			const key = expanded.slice(0, eq);
			const idx = merged.findIndex((item) => item.startsWith(`${key}=`));
			if (idx >= 0) merged[idx] = expanded;
			else merged.push(expanded);
		}
		return merged;
	};

	const recurse = (subCommand, subDetach, subCwd = currentCwd, nextSeen = seenScripts, subAssigns = trackedEnvAssigns) =>
		checkDetachedWorkerCommand(subCommand, {
			...opts,
			cwd: subCwd,
			env,
			inheritedDetach: subDetach,
			inheritedAssigns: subAssigns,
			inheritedLocalVars: new Map(localVars),
			depth: depth + 1,
			seenScripts: nextSeen,
			_adapterCtx: adapterCtx,
		});

	for (const rawClause of clauses) {
		if (Array.isArray(rawClause.subs)) {
			for (const sub of rawClause.subs) {
				const subDetach = sub.kind === "<()" || sub.kind === ">()" ? sub.kind : null;
				const subHit = recurse(sub.body, subDetach);
				if (subHit) return subHit;
			}
		}

		const tokens = stripRedirectionTokens(rawClause);
		if (!tokens.length) continue;

		let cdHead = tokens[0];
		let cdRest = tokens.slice(1);
		while (cdHead === "builtin" || cdHead === "command") {
			let idx = 0;
			if (cdHead === "command") {
				let isQuery = false;
				while (idx < cdRest.length && String(cdRest[idx] || "").startsWith("-")) {
					const fl = String(cdRest[idx] || "");
					idx++;
					if (fl === "--") break;
					if (/^-[A-Za-z]*[vV]/.test(fl)) { isQuery = true; break; }
				}
				if (isQuery) { cdHead = ""; cdRest = []; break; }
			} else if (cdRest[0] === "--") {
				idx = 1;
			}
			cdHead = cdRest[idx] || "";
			cdRest = cdRest.slice(idx + 1);
		}
		if ((cdHead === "cd" || cdHead === "pushd") && !rawClause.scope) {
			let cdTarget = "";
			for (let k = 0; k < cdRest.length; k++) {
				if (cdRest[k] === "--") { cdTarget = cdRest[k + 1] || ""; break; }
				if (cdRest[k].startsWith("-") && cdRest[k] !== "-") continue;
				cdTarget = cdRest[k];
				break;
			}
			if (cdTarget && !/[$`]/.test(cdTarget) && cdTarget !== "-") {
				currentCwd = path.resolve(currentCwd, cdTarget);
				continue;
			}
		}

		if (tokens[0] === "set") {
			for (let k = 1; k < tokens.length; k++) {
				const tok = tokens[k];
				if (tok === "--") break;
				if (/^-[A-Za-z]*a[A-Za-z]*$/.test(tok)) allexport = true;
				else if (/^\+[A-Za-z]*a[A-Za-z]*$/.test(tok)) allexport = false;
				else if (tok === "-o" && tokens[k + 1] === "allexport") { allexport = true; k++; }
				else if (tok === "+o" && tokens[k + 1] === "allexport") { allexport = false; k++; }
			}
			continue;
		}
		if (path.basename(tokens[0] || "") === "printf") {
			for (let k = 1; k < tokens.length; k++) {
				const tok = tokens[k];
				if (tok === "--") break;
				if (tok === "-v" && tokens[k + 1]) {
					const varName = tokens[++k];
					if (TRACKED_PRELOAD_ENV_NAMES.has(varName)) {
						setTrackedAssign(`${varName}=$dynamic`);
					}
					continue;
				}
				if (tok.startsWith("-v") && tok.length > 2) {
					const varName = tok.slice(2);
					if (TRACKED_PRELOAD_ENV_NAMES.has(varName)) {
						setTrackedAssign(`${varName}=$dynamic`);
					}
				}
			}
			continue;
		}
		if (tokens[0] === "export" || ((tokens[0] === "declare" || tokens[0] === "typeset") && tokens.some((t) => /^-[A-Za-z]*x/.test(t)))) {
			for (let k = 1; k < tokens.length; k++) {
				const tok = tokens[k];
				if (tok === "--" || tok.startsWith("-")) continue;
				const eq = tok.indexOf("=");
				if (eq > 0) {
					const expanded = expandAssignEntry(tok);
					const eEq = expanded.indexOf("=");
					const key = expanded.slice(0, eEq);
					const val = expanded.slice(eEq + 1);
					localVars.set(key, val);
					if (TRACKED_PRELOAD_ENV_RE.test(tok)) setTrackedAssign(`${key}=${val}`);
				} else if (TRACKED_PRELOAD_ENV_NAMES.has(tok) && localVars.has(tok)) {
					setTrackedAssign(`${tok}=${localVars.get(tok)}`);
				}
			}
			continue;
		}
		if (tokens[0] === "unset") {
			for (let k = 1; k < tokens.length; k++) {
				const tok = tokens[k];
				if (tok === "--" || tok.startsWith("-")) continue;
				unsetTrackedKey(tok);
			}
			continue;
		}

		const clauseAsyncDetach = rawClause.bg ? (rawClause.bgKind || "&") : null;
		const peeled = peelLeadingWrappers(tokens, opts, depth, (subCmd, wrapperDetach, wrapperAssigns = []) =>
			recurse(subCmd, wrapperDetach || clauseAsyncDetach || inheritedDetach, currentCwd, seenScripts, mergeAssigns(trackedEnvAssigns, wrapperAssigns)),
		);
		if (peeled.hit) return peeled.hit;

		const rest = peeled.rest || [];
		if (!rest.length) {
			for (const entry of peeled.assigns || []) {
				const expanded = expandAssignEntry(entry);
				const eq = expanded.indexOf("=");
				if (eq > 0) {
					const key = expanded.slice(0, eq);
					localVars.set(key, expanded.slice(eq + 1));
					if ((allexport && TRACKED_PRELOAD_ENV_NAMES.has(key)) || trackedEnvAssigns.some((item) => item.startsWith(`${key}=`))) {
						setTrackedAssign(expanded);
					}
				}
			}
			continue;
		}

		const effectiveAssigns = mergeAssigns(trackedEnvAssigns, peeled.assigns || []);
		const effectiveDetach = peeled.detach || clauseAsyncDetach || inheritedDetach;
		if (rest[0] && /(?:\$\(|`)/.test(rest[0])) {
			const expandSubExpr = (expr) => {
				const subClauses = shellClauses(expr);
				if (subClauses.length !== 1) return null;
				const subToks = subClauses[0];
				if (!subToks || !subToks.length) return null;
				const subHead = path.basename(subToks[0]);
				if (subHead === "echo") {
					let idx = 1;
					while (idx < subToks.length && /^-[neE]+$/.test(subToks[idx])) idx++;
					return subToks.slice(idx).join(" ");
				}
				if (subHead === "printf") {
					let idx = 1;
					if (subToks[idx] === "--") idx++;
					const fmt = subToks[idx] || "";
					const args = subToks.slice(idx + 1);
					if (fmt === "%s" && args.length) return args.join("");
					if (!/%/.test(fmt)) return fmt;
					let argIdx = 0;
					return fmt.replace(/%s/g, () => (argIdx < args.length ? args[argIdx++] : ""));
				}
				if (subHead === "cat" && subToks.length === 2) {
					const loaded = readSmallLocalScript(subToks[1], currentCwd);
					return loaded ? loaded.text.trim() : null;
				}
				return null;
			};
			let changed = false;
			const expandedHead = rest[0].replace(/\$\(([^()]+)\)|`([^`]+)`/g, (m, a, b) => {
				const val = expandSubExpr(a !== undefined ? a : b);
				if (val !== null) { changed = true; return val; }
				return m;
			});
			if (changed && expandedHead.trim()) {
				const rebuilt = `${expandedHead.trim()} ${rest.slice(1).map(tmuxQuote).join(" ")}`.trim();
				const hit = recurse(rebuilt, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
		}
		const headBase = path.basename(rest[0]).toLowerCase();

		// Sanctioned standard entrypoints ONLY: (1) scripts/worker-runner/spawn-worker.mjs,
		// (2) exact server standard adapter script path configured via opts/env/config.
		if (isAllowedStandardEntrypoint(rest, currentCwd, adapterCtx, effectiveAssigns)) {
			continue;
		}

		// `at` / `batch` queue asynchronous execution via stdin (pipe, heredoc, herestring, `<`) or `-f <file>`.
		if (headBase === "at" || headBase === "batch") {
			let isQueryOrRemove = false;
			let jobFile = null;
			for (let k = 1; k < rest.length; k++) {
				const f = rest[k];
				if (f === "--") break;
				if (/^-(?:l|r|d|c|V)$/.test(f)) {
					isQueryOrRemove = true;
					break;
				}
				if (f === "-f" && rest[k + 1]) {
					jobFile = rest[++k];
					continue;
				}
				if (f.startsWith("-f") && f.length > 2) {
					jobFile = f.slice(2);
					continue;
				}
				if (/^-(?:q|t)$/.test(f)) {
					k++;
					continue;
				}
			}
			if (!isQueryOrRemove) {
				if (jobFile) {
					const loaded = readSmallLocalScript(jobFile, currentCwd);
					if (loaded && !seenScripts.has(loaded.resolved)) {
						const nextSeen = new Set(seenScripts);
						nextSeen.add(loaded.resolved);
						const hit = recurse(loaded.text, headBase, path.dirname(loaded.resolved), nextSeen, effectiveAssigns);
						if (hit) return hit;
					}
				}
				for (const body of extractClauseStdinBodies(rawClause, currentCwd)) {
					const hit = recurse(body, headBase, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
				}
			}
			continue;
		}

		// `eval`, `npx/bunx/pnpx -c/--call`, `su -c`, `script -c`
		if (headBase === "eval" && rest.length > 1) {
			const hit = recurse(rest.slice(1).join(" "), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
			if (hit) return hit;
			continue;
		}
		if (headBase === "npx" || headBase === "bunx" || headBase === "pnpx" || headBase === "npm") {
			const parsed = parseNpmRunner(rest, 1, headBase === "npm");
			if (parsed.isExec && parsed.callCmd !== null) {
				const hit = recurse(parsed.callCmd, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
			if (parsed.isExec && parsed.nextIdx > 0 && parsed.nextIdx < rest.length) {
				const hit = recurse(rest.slice(parsed.nextIdx).map(quoteArg).join(" "), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
		}
		if (headBase === "pnpm" || headBase === "yarn") {
			const parsed = parsePnpmYarnRunner(rest, 1);
			let nextCwd = currentCwd;
			for (const d of parsed.chdirs || []) nextCwd = path.resolve(nextCwd, d);
			if (parsed.isExec && parsed.shellCmd !== null) {
				const hit = recurse(parsed.shellCmd, effectiveDetach, nextCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
			if (parsed.isExec && parsed.nextIdx > 0 && parsed.nextIdx < rest.length) {
				const hit = recurse(rest.slice(parsed.nextIdx).map(quoteArg).join(" "), effectiveDetach, nextCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
		}
		if (headBase === "uvx") {
			let k = 1;
			while (k < rest.length && String(rest[k] || "").startsWith("-")) {
				const tk = String(rest[k]);
				if (tk === "--") { k++; break; }
				if (UV_RUN_VALUE_OPTS.has(tk) || /^(?:-w|--workspace|--prefix|--cache|--userconfig|--registry|--tag|--cwd|--shell|-F|--filter|--dir)$/.test(tk)) k += 2;
				else k++;
			}
			if (k < rest.length) {
				const hit = recurse(rest.slice(k).map(quoteArg).join(" "), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
		}
		if (headBase === "uv" || headBase === "uvx" || headBase === "poetry" || headBase === "pipenv" || headBase === "pdm" || headBase === "hatch" || headBase === "rye") {
			const peeled = peelUvOrPoetryRun(headBase, rest.slice(1));
			if (peeled && peeled.rest.length) {
				let nextCwd = currentCwd;
				for (const d of peeled.chdirs || []) nextCwd = path.resolve(nextCwd, d);
				const hit = recurse(peeled.rest.map(quoteArg).join(" "), effectiveDetach, nextCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
		}
		if (headBase === "pipenv") {
			let k = 1;
			while (k < rest.length && String(rest[k] || "").startsWith("-")) {
				const tk = String(rest[k]);
				if (tk === "--") { k = rest.length; break; }
				if (tk === "--python" && k + 1 < rest.length) { k += 2; continue; }
				k++;
			}
			if (k < rest.length && rest[k] === "run") {
				k++;
				while (k < rest.length && String(rest[k] || "").startsWith("-")) {
					if (rest[k] === "--") { k++; break; }
					k++;
				}
				if (k < rest.length) {
					const hit = recurse(rest.slice(k).map(quoteArg).join(" "), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
					continue;
				}
			}
		}
		if (headBase === "su" || headBase === "script" || headBase === "runuser") {
			const scriptValOpts = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);
			let sawScriptCommand = false;
			for (let k = 1; k < rest.length; k++) {
				const f = rest[k];
				if (f === "--") {
					if (headBase === "script") break;
					if (k + 1 < rest.length && !rest[k + 1].startsWith("-")) {
						const hit = recurse(rest.slice(k + 1).map(quoteArg).join(" "), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
						if (hit) return hit;
						break;
					}
					continue;
				}
				if (headBase === "script") {
					if (f === "-t" || f === "--timing") continue;
					if (scriptValOpts.has(f)) { k++; continue; }
					if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(f)) continue;
					if (f === "--command") {
						if (k + 1 < rest.length) {
							const cmdStr = rest[++k];
							if (cmdStr) {
								sawScriptCommand = true;
								const hit = recurse(cmdStr, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
								if (hit) return hit;
							}
						}
						continue;
					}
					if (f.startsWith("--command=")) {
						const cmdStr = f.slice("--command=".length);
						if (cmdStr) {
							sawScriptCommand = true;
							const hit = recurse(cmdStr, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
							if (hit) return hit;
						}
						continue;
					}
					if (f.startsWith("-") && !f.startsWith("--") && f.length > 1) {
						for (let pos = 1; pos < f.length; pos++) {
							const ch = f[pos];
							if (ch === "c") {
								const attached = f.slice(pos + 1);
								const cmdStr = attached || (k + 1 < rest.length ? rest[++k] : "");
								if (cmdStr) {
									sawScriptCommand = true;
									const hit = recurse(cmdStr, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
									if (hit) return hit;
								}
								break;
							}
							if (ch === "t") break;
							if ("oOBTEIm".includes(ch)) {
								if (pos + 1 >= f.length) k++;
								break;
							}
						}
					}
					continue;
				}
				if ((f === "-c" || f === "--command" || f === "--session-command") && rest[k + 1]) {
					const hit = recurse(rest[k + 1], effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
					break;
				}
				if (f.startsWith("--command=") || f.startsWith("--session-command=")) {
					const hit = recurse(f.slice(f.indexOf("=") + 1), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
					break;
				}
				const shortC = f.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (shortC) {
					const cmdStr = shortC[1] || rest[k + 1];
					if (cmdStr) {
						const hit = recurse(cmdStr, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
						if (hit) return hit;
					}
					break;
				}
				if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(f)) {
					k++;
				}
			}
			if (headBase === "script" && !sawScriptCommand) {
				for (const body of extractClauseStdinBodies(rawClause, currentCwd)) {
					const hit = recurse(body, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
				}
			}
			continue;
		}
		if (headBase === "watch") {
			let k = 1;
			let watchExec = false;
			while (k < rest.length && rest[k].startsWith("-")) {
				if (rest[k] === "--") { k++; break; }
				if (rest[k] === "-x" || rest[k] === "--exec" || /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(rest[k])) {
					watchExec = true;
					k++;
					continue;
				}
				k += /^(?:-n|--interval|-q|--equexit)$/.test(rest[k]) ? 2 : 1;
			}
			const cmdTokens = rest.slice(k);
			if (cmdTokens.length > 0) {
				if (!watchExec) {
					const joined = cmdTokens.join(" ");
					const hit = recurse(joined, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
					if (cmdTokens.length > 1) {
						const quoted = cmdTokens.map(tmuxQuote).join(" ");
						if (quoted !== joined) {
							const hit2 = recurse(quoted, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
							if (hit2) return hit2;
						}
					}
				} else {
					const hit = recurse(cmdTokens.map(tmuxQuote).join(" "), effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
				}
			}
			continue;
		}

		// PowerShell invocations: `-enc`/`-ec`/`-EncodedCommand` (UTF-16LE base64), `-c`..`-Command`, and `-f`..`-File`
		if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(headBase)) {
			let foundInline = false;
			for (let k = 1; k < rest.length; k++) {
				const f = rest[k];
				if (f === "--") break;
				const encM = f.match(/^-(?:encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco|enc|en|ec|e)(?:[:=]([\s\S]*))?$/i);
				if (encM) {
					const b64 = encM[1] !== undefined ? encM[1] : (rest[k + 1] || "");
					if (b64) {
						try {
							const decoded = Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf16le");
							if (decoded.trim()) {
								const hit = recurse(decoded, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
								if (hit) return hit;
							}
						} catch {}
					}
					foundInline = true;
					break;
				}
				const cmdM = f.match(/^-(?:c|co|com|comm|comma|comman|command)(?:[:=]([\s\S]*))?$/i);
				if (cmdM) {
					const payload = cmdM[1] !== undefined
						? [cmdM[1], ...rest.slice(k + 1)].join(" ")
						: (k + 1 < rest.length ? rest.slice(k + 1).join(" ") : "");
					if (payload.trim()) {
						const hit = recurse(payload, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
						if (hit) return hit;
					}
					foundInline = true;
					break;
				}
				const fileM = f.match(/^-(?:f|fi|fil|file)(?:[:=]([\s\S]*))?$/i);
				if (fileM) {
					const fileArg = fileM[1] !== undefined ? fileM[1] : (rest[k + 1] || "");
					if (fileArg && fileArg !== "-") {
						const loaded = readSmallLocalScript(fileArg, currentCwd);
						if (loaded && !seenScripts.has(loaded.resolved)) {
							const nextSeen = new Set(seenScripts);
							nextSeen.add(loaded.resolved);
							const hit = recurse(loaded.text, effectiveDetach, path.dirname(loaded.resolved), nextSeen, effectiveAssigns);
							if (hit) return hit;
						}
						foundInline = true;
					}
					break;
				}
			}
			if (!foundInline) {
				for (const body of extractClauseStdinBodies(rawClause, currentCwd)) {
					const hit = recurse(body, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
					if (hit) return hit;
				}
			}
			continue;
		}

		// Shell invocations: `-c <script>`, local script file, or stdin (pipe / heredoc / herestring / `<`).
		if (SHELLS.test(headBase)) {
			const inv = shellInvocation(rest, { dir: currentCwd });
			if (inv.noexec) continue;
			if (inv.command >= 0 && rest[inv.command]) {
				const hit = recurse(rest[inv.command], effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
				continue;
			}
			if (inv.script >= 0 && rest[inv.script]) {
				const scriptWord = rest[inv.script];
				if (path.basename(scriptWord).toLowerCase() === "worker-runner-adapter.sh") {
					const adapterWorker = detectDirectWorkerCli(rest.slice(inv.script));
					if (adapterWorker && effectiveDetach) {
						return buildDetachedBlockResult(adapterWorker, effectiveDetach);
					}
				}
				const loaded = readSmallLocalScript(scriptWord, currentCwd);
				if (loaded && !seenScripts.has(loaded.resolved)) {
					const nextSeen = new Set(seenScripts);
					nextSeen.add(loaded.resolved);
					const hit = recurse(loaded.text, effectiveDetach, path.dirname(loaded.resolved), nextSeen, effectiveAssigns);
					if (hit) return hit;
				}
				continue;
			}
			for (const body of extractClauseStdinBodies(rawClause, currentCwd)) {
				const hit = recurse(body, effectiveDetach, currentCwd, seenScripts, effectiveAssigns);
				if (hit) return hit;
			}
			continue;
		}

		// `source` / `.` reading local script
		if ((headBase === "source" || headBase === ".") && rest[1]) {
			const loaded = readSmallLocalScript(rest[1], currentCwd);
			if (loaded && !seenScripts.has(loaded.resolved)) {
				const nextSeen = new Set(seenScripts);
				nextSeen.add(loaded.resolved);
				const hit = recurse(loaded.text, effectiveDetach, path.dirname(loaded.resolved), nextSeen, effectiveAssigns);
				if (hit) return hit;
			}
			continue;
		}

		// Inline interpreter detached spawns (`node -e`, `python -c`, `perl -e`, `ruby -e`, and preloads).
		const interpHit = detectInterpreterDetachedWorker(rest, effectiveDetach, currentCwd, effectiveAssigns);
		if (interpHit) {
			return buildDetachedBlockResult(interpHit.worker, interpHit.detach);
		}

		// Direct worker CLI check (also block `--allow-unregistered-test` on worker-runner/cli.mjs run in shell commands).
		const worker = detectDirectWorkerCli(rest);
		if (worker) {
			const dashDashIdx = rest.indexOf("--");
			const preDash = dashDashIdx >= 0 ? rest.slice(0, dashDashIdx) : rest;
			if (preDash.includes("--allow-unregistered-test") && rest.some((t) => /cli\.mjs$/i.test(t))) {
				return buildDetachedBlockResult("worker-runner/cli.mjs run", "--allow-unregistered-test");
			}
			if (effectiveDetach) {
				return buildDetachedBlockResult(worker, effectiveDetach);
			}
		}

		// Direct executable local shell script (`nohup ./launch.sh &`) not in standard entrypoint allowlist.
		if (rest[0].includes("/") || rest[0].endsWith(".sh")) {
			const loaded = readSmallLocalScript(rest[0], currentCwd);
			if (loaded && !seenScripts.has(loaded.resolved) && /^(?:#!.*\b(?:sh|bash|dash|zsh|ksh)\b|\s*(?:nohup|setsid|systemd-run|codex|agy|claude|muse|opencode)\b)/m.test(loaded.text)) {
				const nextSeen = new Set(seenScripts);
				nextSeen.add(loaded.resolved);
				const hit = recurse(loaded.text, effectiveDetach, path.dirname(loaded.resolved), nextSeen);
				if (hit) return hit;
			}
		}
	}
	return null;
}

module.exports = {
	withLiteralValuesCache,
	readCachedText,
	shellClauses,
	shellBodyState,
	sourceFile,
	sourceTargetIndex,
	stdinProgram,
	stdinProgramInfo,
	fdStdinSpec,
	extractReadSubFile,
	expandClause,
	effectiveCommands,
	stripReserved,
	MULTICALL_BINARIES,
	ARGV_WRAPPERS,
	peelUvOrPoetryRun,
	VALUE_OPTS,
	RESERVED_LEAD,
	NOT_COMMAND,
	SHELL_NAMES,
	SHELL_ALT,
	SHELLS,
	dynamicWord,
	shellInvocation,
	redirectSpan,
	resolvePathWord,
	GATED_SIGNAL,
	parseGnuTargetDirectoryArgs,
	writtenPaths,
	interpreterProgram,
	spawnedCommands,
	extractEnvPreloads,
	isRubyStdlibPreload,
	gitClauseDirectory,
	gitCommandDirectory,
	checkDetachedWorkerCommand,
};

