"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {checkDetachedWorkerCommand}=require("../../../.claude/hooks/lib/effective-argv.js");
const {shellClauses}=require("../../../.claude/hooks/lib/git-command-parser.js");

const PASSTHROUGH_PIPE_FILTERS = new Set(["cat", "tee", "pv", "grep", "head", "tail", "sort", "uniq"]);

function expandTrSet(spec) {
	const s = String(spec || "");
	let out = "";
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\" && i + 1 < s.length) {
			const next = s[++i];
			out += ({ n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' })[next] ?? next;
			continue;
		}
		if (i + 2 < s.length && s[i + 1] === "-") {
			const from = s.charCodeAt(i);
			const to = s.charCodeAt(i + 2);
			if (from <= to && to - from <= 128) {
				for (let c = from; c <= to; c++) out += String.fromCharCode(c);
				i += 2;
				continue;
			}
		}
		out += s[i];
	}
	return out;
}

function extractMutatingFilterPayload(head, tokens, upstreamPayload) {
	const chunks = [];
	if (head === "sed" || head === "gsed") {
		const scripts = [];
		let sawExprFlag = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") { if (!sawExprFlag && i + 1 < tokens.length) scripts.push(tokens[i + 1]); break; }
			if ((t === "-e" || t === "--expression") && i + 1 < tokens.length) { sawExprFlag = true; scripts.push(tokens[++i]); continue; }
			if (t.startsWith("--expression=")) { sawExprFlag = true; scripts.push(t.slice("--expression=".length)); continue; }
			if (t.startsWith("-e") && t.length > 2) { sawExprFlag = true; scripts.push(t.slice(2)); continue; }
			if ((t === "-f" || t === "--file") && i + 1 < tokens.length) { sawExprFlag = true; i++; continue; }
			if (t.startsWith("-")) continue;
			if (!sawExprFlag) { scripts.push(t); sawExprFlag = true; }
		}
		for (const sc of scripts) {
			const subRe = /(?:^|[;\n\r\s}])(?:\d+|\$|\/[^/]*\/)?(?:,(?:\d+|\$|\/[^/]*\/))?\s*s([^A-Za-z0-9\s\\])((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1([a-zA-Z0-9]*)/g;
			let m;
			while ((m = subRe.exec(sc)) !== null) {
				const delim = m[1];
				const repl = m[3].replace(new RegExp(`\\\\${delim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"), delim).replace(/\\n/g, "\n");
				if (repl.trim()) chunks.push(repl);
				if (upstreamPayload) {
					try {
						const applied = upstreamPayload.replace(new RegExp(m[2], m[4].includes("g") ? "g" : ""), repl);
						if (applied !== upstreamPayload && applied.trim()) chunks.push(applied);
					} catch {}
				}
			}
			const caiRe = /(?:^|[;\n\r])\s*[cai]\\([^\n\r]+)/g;
			let cm;
			while ((cm = caiRe.exec(sc)) !== null) {
				if (cm[1].trim()) chunks.push(cm[1]);
			}
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	if (head === "awk" || head === "gawk" || head === "mawk" || head === "nawk") {
		const scripts = [];
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") { if (i + 1 < tokens.length) scripts.push(tokens[i + 1]); break; }
			if ((t === "-F" || t === "-v" || t === "-f" || t === "--file" || t === "--assign") && i + 1 < tokens.length) { i++; continue; }
			if (t.startsWith("-")) continue;
			scripts.push(t);
			break;
		}
		for (let sc of scripts) {
			let prev = "";
			for (let p = 0; p < 4 && sc !== prev; p++) {
				prev = sc;
				sc = sc.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"');
			}
			const strRe = /"([^"\\]*(?:\\.[^"\\]*)*)"/g;
			let sm;
			while ((sm = strRe.exec(sc)) !== null) {
				const lit = unescapePrintfText(sm[1]);
				if (lit.trim()) chunks.push(lit);
			}
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	if (head === "tr" && upstreamPayload) {
		let delMode = false;
		const sets = [];
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") { sets.push(...tokens.slice(i + 1)); break; }
			if (t.startsWith("-")) { if (t.includes("d") || t === "--delete") delMode = true; continue; }
			sets.push(t);
		}
		if (delMode && sets.length >= 1) {
			const delChars = new Set(expandTrSet(sets[0]).split(""));
			const transformed = upstreamPayload.split("").filter((c) => !delChars.has(c)).join("");
			if (transformed.trim()) chunks.push(transformed);
		} else if (!delMode && sets.length >= 2) {
			const s1 = expandTrSet(sets[0]);
			const s2 = expandTrSet(sets[1]);
			if (s1.length && s2.length) {
				const map = new Map();
				for (let k = 0; k < s1.length; k++) map.set(s1[k], s2[Math.min(k, s2.length - 1)]);
				const transformed = upstreamPayload.split("").map((c) => (map.has(c) ? map.get(c) : c)).join("");
				if (transformed.trim()) chunks.push(transformed);
			}
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	if (head === "cut" && upstreamPayload) {
		let delim = "\t";
		let fields = null;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if ((t === "-d" || t === "--delimiter") && i + 1 < tokens.length) { delim = tokens[++i]; continue; }
			if (t.startsWith("-d") && t.length > 2) { delim = t.slice(2); continue; }
			if ((t === "-f" || t === "--fields") && i + 1 < tokens.length) { fields = tokens[++i]; continue; }
			if (t.startsWith("-f") && t.length > 2) { fields = t.slice(2); continue; }
		}
		if (fields) {
			const idxM = fields.match(/^(\d+)(?:-(\d*))?$/);
			if (idxM) {
				const start = Math.max(1, parseInt(idxM[1], 10)) - 1;
				const end = idxM[2] === undefined ? start + 1 : (idxM[2] === "" ? Infinity : parseInt(idxM[2], 10));
				const transformed = upstreamPayload.split("\n").map((line) => line.split(delim).slice(start, end).join(delim)).join("\n");
				if (transformed.trim()) chunks.push(transformed);
			}
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	return null;
}

function unescapePrintfText(s) {
	return String(s || "").replace(/\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (_, ch, hex, oct) => {
		if (hex) return String.fromCharCode(parseInt(hex, 16));
		if (oct) return String.fromCharCode(parseInt(oct, 8));
		return ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" })[ch] ?? ch;
	});
}

function formatPrintfPayload(tokens) {
	let idx = 1;
	if (tokens[idx] === "-v") idx += 2;
	if (tokens[idx] === "--") idx += 1;
	const fmt = String(tokens[idx] || "");
	const rest = tokens.slice(idx + 1);
	if (!rest.length) return unescapePrintfText(fmt);
	let argIdx = 0;
	const out = [];
	do {
		const startArg = argIdx;
		const rendered = fmt.replace(/%%|%(?:(\d+)\$)?[-+#0 ]*\d*(?:\.\d+)?([sb])|\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (m, posIdx, spec, ch, hex, oct) => {
			if (m === "%%") return "%";
			if (spec === "s" || spec === "b") {
				if (posIdx) {
					const p = parseInt(posIdx, 10) - 1;
					return p >= 0 && p < rest.length ? unescapePrintfText(rest[p]) : "";
				}
				return argIdx < rest.length ? unescapePrintfText(rest[argIdx++]) : "";
			}
			if (hex) return String.fromCharCode(parseInt(hex, 16));
			if (oct) return String.fromCharCode(parseInt(oct, 8));
			return ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" })[ch] ?? ch;
		});
		out.push(rendered);
		if (argIdx === startArg) break;
	} while (argIdx < rest.length);
	return out.join("");
}

function shellQuoteTok(t) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`;
}

function cloneClauseWithQuotes(rawClause, dropEmpty = false) {
	const out = [];
	const qOut = [];
	const srcQ = Array.isArray(rawClause.quoted) ? rawClause.quoted : [];
	for (let idx = 0; idx < rawClause.length; idx++) {
		const raw = rawClause[idx];
		if (raw === null || raw === undefined) continue;
		const str = String(raw);
		if (dropEmpty && !str) continue;
		out.push(str);
		qOut.push(Boolean(srcQ[idx]));
	}
	out.quoted = qOut;
	return out;
}

function stripGroupTokens(toks) {
	const srcQ = Array.isArray(toks.quoted) ? toks.quoted : [];
	let start = 0;
	let end = toks.length;
	while (start < end && !srcQ[start] && (toks[start] === "{" || toks[start] === "}" || toks[start] === "(" || toks[start] === ")")) start++;
	while (end > start && !srcQ[end - 1] && (toks[end - 1] === "}" || toks[end - 1] === ";")) end--;
	const sliced = toks.slice(start, end);
	sliced.quoted = srcQ.slice(start, end);
	return sliced;
}

function stripRedirections(tokens) {
	if (!Array.isArray(tokens) || !tokens.length) return [];
	const srcQ = Array.isArray(tokens.quoted) ? tokens.quoted : [];
	const out = [];
	const outQ = [];
	for (let idx = 0; idx < tokens.length; idx++) {
		const tok = String(tokens[idx] || "");
		const isQ = Boolean(srcQ[idx]);
		if (!isQ && /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(tok)) {
			if (idx + 1 < tokens.length) idx += 1;
			continue;
		}
		if (!isQ && /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)[^\s;|&]+$/.test(tok)) {
			continue;
		}
		out.push(tokens[idx]);
		outQ.push(isQ);
	}
	out.quoted = outQ;
	return out;
}

function readShellInputFile(fileArg, clauseChdirs, baseCwd) {
	if (!fileArg || fileArg === "-" || fileArg === "/dev/null" || fileArg.startsWith("/dev/") || /[$`]/.test(fileArg)) return "";
	let dir = baseCwd || process.cwd();
	if (Array.isArray(clauseChdirs)) {
		for (const d of clauseChdirs) {
			if (d && !/[$`]/.test(d)) dir = path.resolve(dir, d);
		}
	}
	const resolved = path.resolve(dir, fileArg);
	try {
		const st = fs.statSync(resolved);
		if (!st.isFile() || st.size > 1024 * 1024) return "";
		return fs.readFileSync(resolved, "utf8");
	} catch {
		return "";
	}
}

function extractPipedPayload(clauses, cIdx, clauseChdirs = [], baseCwd = "") {
	for (let p = cIdx - 1; p >= 0; p--) {
		const prevClause = clauses[p];
		const relocatedPrev = relocateLeadingRedirections(stripGroupTokens(cloneClauseWithQuotes(prevClause, true)));
		const prevToks = stripRedirections(relocatedPrev);
		if (!prevToks.length) continue;
		const prevHead = path.basename(prevToks[0] || "").toLowerCase();
		if (prevHead === "echo") {
			let idx = 1;
			let interpretEscapes = false;
			while (idx < prevToks.length && /^-[neE]+$/.test(prevToks[idx])) {
				if (prevToks[idx].includes("e")) interpretEscapes = true;
				if (prevToks[idx].includes("E")) interpretEscapes = false;
				idx++;
			}
			const raw = prevToks.slice(idx).join(" ");
			const payload = interpretEscapes ? unescapePrintfText(raw) : raw;
			if (payload) return { payload };
			return null;
		}
		if (prevHead === "printf") {
			const payload = formatPrintfPayload(prevToks);
			if (payload) return { payload };
			return null;
		}
		if (prevHead === "cat") {
			const catChunks = [];
			const relQ = Array.isArray(relocatedPrev.quoted) ? relocatedPrev.quoted : [];
			for (let k = 1; k < relocatedPrev.length; k++) {
				if (relQ[k]) continue;
				const tk = relocatedPrev[k];
				if (/^(?:0)?<<<$/.test(tk) && k + 1 < relocatedPrev.length) {
					catChunks.push(relocatedPrev[++k]);
				} else {
					const gluedHere = tk.match(/^(?:0)?<<<([\s\S]+)$/);
					if (gluedHere) { catChunks.push(gluedHere[1]); continue; }
					if (/^(?:0)?<$/.test(tk) && k + 1 < relocatedPrev.length) {
						const body = readShellInputFile(relocatedPrev[++k], clauseChdirs, baseCwd);
						if (body) catChunks.push(body);
					} else {
						const gluedIn = tk.match(/^(?:0)?<([^<>&(].*)$/);
						if (gluedIn) {
							const body = readShellInputFile(gluedIn[1], clauseChdirs, baseCwd);
							if (body) catChunks.push(body);
						}
					}
				}
			}
			let hasMutatingCatFlag = false;
			let afterDash = false;
			for (let k = 1; k < prevToks.length; k++) {
				const tk = prevToks[k];
				if (!afterDash && tk === "--") { afterDash = true; continue; }
				if (!afterDash && tk.startsWith("-") && tk !== "-") {
					if (tk !== "-u") hasMutatingCatFlag = true;
					continue;
				}
				if (tk === "-") continue;
				const body = readShellInputFile(tk, clauseChdirs, baseCwd);
				if (body) catChunks.push(body);
			}
			if (catChunks.length > 0) return { payload: catChunks.join("\n") };
			if (Array.isArray(prevClause.heredocs) && prevClause.heredocs.length > 0) {
				return { heredocs: prevClause.heredocs.map((b) => String(b || "")).filter(Boolean) };
			}
			if (!hasMutatingCatFlag && prevClause.piped) continue;
			return null;
		}
		if (/^(?:g?sed|[gmn]?awk|tr|cut)$/.test(prevHead)) {
			const upstream = prevClause.piped && p > 0 ? extractPipedPayload(clauses, p, clauseChdirs, baseCwd) : null;
			const upstreamText = upstream ? (upstream.payload || (upstream.heredocs ? upstream.heredocs.join("\n") : "")) : "";
			const mutated = extractMutatingFilterPayload(prevHead, prevToks, upstreamText);
			const combined = [mutated, upstreamText].filter(Boolean).join("\n");
			if (combined) return { payload: combined };
			return null;
		}
		if (Array.isArray(prevClause.heredocs) && prevClause.heredocs.length > 0) {
			return { heredocs: prevClause.heredocs.map((b) => String(b || "")).filter(Boolean) };
		}
		if (!PASSTHROUGH_PIPE_FILTERS.has(prevHead) || !prevClause.piped) break;
	}
	return null;
}

function foldSimpleStringConcats(code) {
	let s = String(code || "");
	let prev = "";
	for (let pass = 0; pass < 6 && s !== prev; pass++) {
		prev = s;
		s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:\+\s*)?'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1$2'");
		s = s.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:\+\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"');
		s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*\+\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"');
		s = s.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*\+\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1$2"');
	}
	return s;
}

function extractClauseWrapperChdirs(toks) {
	const dirs = [];
	for (let idx = 0; idx < toks.length; idx++) {
		const h = path.basename(toks[idx] || "").toLowerCase();
		if (h === "env") {
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if ((fl === "-C" || fl === "--chdir") && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("-C") && fl.length > 2) { dirs.push(fl.slice(2)); continue; }
				if (fl.startsWith("--chdir=")) { dirs.push(fl.slice("--chdir=".length)); continue; }
				if (/^(?:-u|--unset|-S|--split-string|-a|--argv0)$/.test(fl)) { k++; continue; }
				if (!fl.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
			}
		} else if (h === "sudo") {
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if ((fl === "-D" || fl === "--chdir") && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("-D") && fl.length > 2) { dirs.push(fl.slice(2)); continue; }
				if (fl.startsWith("--chdir=")) { dirs.push(fl.slice("--chdir=".length)); continue; }
				if (/^(?:-u|-g|-C|-h|-p|-r|-t|-T|-U|--user|--group|--close-from|--host|--prompt|--role|--type|--command-timeout|--other-user)$/.test(fl)) { k++; continue; }
				if (!fl.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
			}
		} else if (h === "daemonize") {
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if (fl === "-c" && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("-c") && fl.length > 2) { dirs.push(fl.slice(2)); continue; }
				if (/^(?:-e|-o|-p|-l|-u|-E)$/.test(fl)) { k++; continue; }
				if (!fl.startsWith("-")) break;
			}
		} else if (h === "start-stop-daemon") {
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if ((fl === "-d" || fl === "--chdir") && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("--chdir=")) { dirs.push(fl.slice("--chdir=".length)); continue; }
				if (/^--(?:exec|startas|pidfile|name|user|group|chuid|chroot|nicelevel|procsched|iosched|umask|output|signal|retry)$/.test(fl)) { k++; continue; }
				if (fl.startsWith("--")) continue;
				if (fl.startsWith("-") && fl.length > 1) {
					for (let j = 1; j < fl.length; j++) {
						const ch = fl[j];
						if (ch === "d") {
							const val = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < toks.length ? toks[++k] : "");
							if (val) dirs.push(val);
							break;
						}
						if (/[xapnugcrNPIkOsR]/.test(ch)) {
							if (j + 1 >= fl.length && k + 1 < toks.length) k++;
							break;
						}
					}
				}
			}
		} else if (h === "systemd-run") {
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if (fl === "--working-directory" && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("--working-directory=")) { dirs.push(fl.slice("--working-directory=".length)); continue; }
				if ((fl === "-p" || fl === "--property") && k + 1 < toks.length) {
					const prop = toks[++k];
					if (prop.startsWith("WorkingDirectory=")) dirs.push(prop.slice("WorkingDirectory=".length));
					continue;
				}
				if (fl.startsWith("--property=WorkingDirectory=")) { dirs.push(fl.slice("--property=WorkingDirectory=".length)); continue; }
				if (/^(?:-E|-u|-g|-H|-M|--unit|--description|--slice|--setenv|--uid|--gid|--host|--machine|--on-active|--on-boot|--on-calendar|--nice)$/.test(fl)) { k++; continue; }
				if (!fl.startsWith("-")) break;
			}
		}
	}
	return dirs;
}

function relocateLeadingRedirections(tokens) {
	if (!Array.isArray(tokens) || tokens.length < 2) return tokens;
	const srcQ = Array.isArray(tokens.quoted) ? tokens.quoted : [];
	const nonRedir = [];
	const nonRedirQ = [];
	const redirs = [];
	const redirsQ = [];
	for (let idx = 0; idx < tokens.length; idx++) {
		const tok = String(tokens[idx] || "");
		const isQ = Boolean(srcQ[idx]);
		if (!isQ && /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(tok)) {
			redirs.push(tokens[idx]);
			redirsQ.push(false);
			if (idx + 1 < tokens.length) {
				redirs.push(tokens[idx + 1]);
				redirsQ.push(Boolean(srcQ[idx + 1]));
				idx += 1;
			}
			continue;
		}
		if (!isQ && /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)[^\s;|&]+$/.test(tok)) {
			redirs.push(tokens[idx]);
			redirsQ.push(false);
			continue;
		}
		nonRedir.push(tokens[idx]);
		nonRedirQ.push(isQ);
	}
	if (!redirs.length || !nonRedir.length) return tokens;
	const res = [...nonRedir, ...redirs];
	res.quoted = [...nonRedirQ, ...redirsQ];
	return res;
}

function collectAllClauses(command, baseCwd = "") {
	const out = [];
	const visit = (src, depth, inheritedChdirs = []) => {
		if (!src) return;
		if (depth > 4) {
			out.push(["<depth-exceeded>"]);
			return;
		}
		const clauses = shellClauses(src);
		let localChdirs = [...inheritedChdirs];
		const localDirStack = [];
		for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
			const cl = clauses[cIdx];
			const toks = relocateLeadingRedirections(stripGroupTokens(cloneClauseWithQuotes(cl, false)));
			if (toks.length) {
				toks.depth = depth;
				if (localChdirs.length) toks.inheritedChdirs = [...localChdirs];
				out.push(toks);
			}
			const firstHead = path.basename(toks[0] || "").toLowerCase();
			if (depth > 0 && (firstHead === "cd" || firstHead === "pushd")) {
				let target = "";
				for (let k = 1; k < toks.length; k++) {
					if (toks[k] === "--") { target = toks[k + 1] || ""; break; }
					if (toks[k].startsWith("-") && toks[k] !== "-") continue;
					target = toks[k];
					break;
				}
				if (firstHead === "pushd") localDirStack.push([...localChdirs]);
				if (target) localChdirs = [...localChdirs, target];
			} else if (depth > 0 && firstHead === "popd" && localDirStack.length > 0) {
				localChdirs = localDirStack.pop();
			}
			const clauseChdirs = [...localChdirs, ...extractClauseWrapperChdirs(toks)];
			if (Array.isArray(cl.subs)) {
				for (const sub of cl.subs) visit(sub, depth + 1, clauseChdirs);
			}
			for (let i = 0; i < toks.length; i++) {
				const head = path.basename(toks[i]).replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
				if (head === "eval" && i + 1 < toks.length) {
					visit(toks.slice(i + 1).join(" "), depth + 1, clauseChdirs);
					break;
				}
				if (head === "watch") {
					let k = i + 1;
					let watchExec = false;
					while (k < toks.length && toks[k].startsWith("-")) {
						if (toks[k] === "--") { k++; break; }
						if (toks[k] === "-x" || toks[k] === "--exec" || /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(toks[k])) {
							watchExec = true;
							k++;
							continue;
						}
						k += /^(?:-n|--interval|-q|--equexit)$/.test(toks[k]) ? 2 : 1;
					}
					const cmdTokens = toks.slice(k);
					if (cmdTokens.length > 0) {
						if (!watchExec) {
							const joined = cmdTokens.join(" ");
							visit(joined, depth + 1, clauseChdirs);
							if (cmdTokens.length > 1) {
								const quoted = cmdTokens.map(shellQuoteTok).join(" ");
								if (quoted !== joined) visit(quoted, depth + 1, clauseChdirs);
							}
						} else {
							visit(cmdTokens.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
						}
					}
					continue;
				}
				if (head === "su" || head === "runuser") {
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") {
							const rem = toks.slice(k + 1);
							if (rem.length > 0 && !rem[0].startsWith("-")) {
								visit(rem.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
								break;
							}
							continue;
						}
						const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
						if (shortC || fl === "--command" || fl === "--session-command") {
							const cmdStr = (shortC && shortC[1]) ? shortC[1] : (k + 1 < toks.length ? toks[k + 1] : "");
							if (cmdStr) visit(cmdStr, depth + 1, clauseChdirs);
							break;
						}
						if (fl.startsWith("--command=") || fl.startsWith("--session-command=")) {
							const cmdStr = fl.slice(fl.indexOf("=") + 1);
							if (cmdStr) visit(cmdStr, depth + 1, clauseChdirs);
							break;
						}
						if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(fl)) { k++; continue; }
					}
					continue;
				}
				if (head === "start-stop-daemon") {
					let execBin = "";
					let startasBin = "";
					let chdir = "";
					let execArgs = [];
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") { execArgs = toks.slice(k + 1); break; }
						if (fl === "--exec" && k + 1 < toks.length) { execBin = toks[++k]; continue; }
						if (fl.startsWith("--exec=")) { execBin = fl.slice("--exec=".length); continue; }
						if (fl === "--startas" && k + 1 < toks.length) { startasBin = toks[++k]; continue; }
						if (fl.startsWith("--startas=")) { startasBin = fl.slice("--startas=".length); continue; }
						if (fl === "--chdir" && k + 1 < toks.length) { chdir = toks[++k]; continue; }
						if (fl.startsWith("--chdir=")) { chdir = fl.slice("--chdir=".length); continue; }
						if (/^--(?:pidfile|name|user|group|chuid|chroot|nicelevel|procsched|iosched|umask|output|signal|retry)$/.test(fl)) { k++; continue; }
						if (fl.startsWith("--")) continue;
						if (fl.startsWith("-") && fl.length > 1) {
							for (let j = 1; j < fl.length; j++) {
								const ch = fl[j];
								if (ch === "x") { execBin = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < toks.length ? toks[++k] : ""); break; }
								if (ch === "a") { startasBin = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < toks.length ? toks[++k] : ""); break; }
								if (ch === "d") { chdir = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < toks.length ? toks[++k] : ""); break; }
								if (/[pnugcrNPIkOsR]/.test(ch)) {
									if (j + 1 >= fl.length && k + 1 < toks.length) k++;
									break;
								}
							}
						}
					}
					const bins = [];
					if (execBin) bins.push(execBin);
					if (startasBin && startasBin !== execBin) bins.push(startasBin);
					const ssdChdirs = chdir ? [...localChdirs, chdir] : clauseChdirs;
					for (const bin of bins) {
						const innerToks = [bin, ...execArgs];
						visit(innerToks.map(shellQuoteTok).join(" "), depth + 1, ssdChdirs);
					}
					continue;
				}
				if (head === "screen") {
					let k = i + 1;
					while (k < toks.length && toks[k].startsWith("-")) {
						const fl = toks[k];
						if (fl === "--") { k++; break; }
						if ((fl === "-Logfile" || /^-(?!-)[A-Za-z]*[SctehsTpX]$/.test(fl)) && k + 1 < toks.length) k += 2;
						else k++;
					}
					const sub = toks.slice(k);
					if (sub.length > 0) visit(sub.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
					continue;
				}
				if (head === "tmux") {
					let k = i + 1;
					while (k < toks.length && toks[k].startsWith("-")) {
						const fl = toks[k];
						if (fl === "--") { k++; break; }
						if (/^-[cfLST]$/.test(fl) && k + 1 < toks.length) k += 2;
						else k++;
					}
					const sub = toks[k];
					if (sub && /^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw|run-shell|run|display-popup|popup|send-keys|send)$/.test(sub)) {
						k++;
						while (k < toks.length && toks[k].startsWith("-")) {
							const fl = toks[k];
							if (fl === "--") { k++; break; }
							if ((sub === "send-keys" || sub === "send") ? /^-[tN]$/.test(fl) : /^-(?!-)[A-Za-z]*[stcneFxwyhl]$/.test(fl)) {
								k += 2;
							} else {
								k++;
							}
						}
						const rem = toks.slice(k);
						if (sub === "send-keys" || sub === "send") {
							const keyWords = rem.filter((w) => !/^(?:Enter|C-m|C-j|KP_Enter)$/i.test(w));
							if (keyWords.length) visit(keyWords.join(" "), depth + 1, clauseChdirs);
						} else if (rem.length === 1) {
							visit(rem[0], depth + 1, clauseChdirs);
						} else if (rem.length > 1) {
							visit(rem.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
							if (/\s/.test(rem[rem.length - 1])) visit(rem[rem.length - 1], depth + 1, clauseChdirs);
						}
					}
					continue;
				}
				if (head === "xargs" && cIdx > 0 && cl.piped) {
					const piped = extractPipedPayload(clauses, cIdx, clauseChdirs, baseCwd);
					if (piped) {
						let repl = null;
						let k = i + 1;
						while (k < toks.length && toks[k].startsWith("-")) {
							const fl = toks[k];
							if (fl === "--") { k++; break; }
							if (fl === "-I" && k + 1 < toks.length) { repl = toks[k + 1]; k += 2; continue; }
							if (fl.startsWith("-I") && fl.length > 2) { repl = fl.slice(2); k++; continue; }
							if (fl === "--replace") { repl = "{}"; k++; continue; }
							if (fl.startsWith("--replace=")) { repl = fl.slice("--replace=".length) || "{}"; k++; continue; }
							if (/^(?:-a|-d|-E|-L|-n|-P|-s|--arg-file|--delimiter|--eof|--max-lines|--max-args|--max-procs|--max-chars|--process-slot-var)$/.test(fl)) { k += 2; continue; }
							k++;
						}
						const subCmd = toks.slice(k);
						const payloads = piped.heredocs ? piped.heredocs : [piped.payload];
						for (const pl of payloads) {
							if (!pl) continue;
							if (subCmd.length > 0) {
								if (repl) {
									const expanded = subCmd.map((t) => t.split(repl).join(pl));
									visit(expanded.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
								} else {
									visit(`${subCmd.map(shellQuoteTok).join(" ")} ${pl}`, depth + 1, clauseChdirs);
								}
							}
						}
					}
					continue;
				}
				if (head === "env") {
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") break;
						const splitM = fl.match(/^(?:-(?!-)[A-Za-z0]*?S([\s\S]*)|--split-string(?:=([\s\S]*))?)$/);
						if (splitM) {
							const inline = splitM[1] || splitM[2] || "";
							const splitStr = inline || (k + 1 < toks.length ? toks[k + 1] : "");
							if (splitStr) visit(splitStr, depth + 1, clauseChdirs);
							break;
						}
						if (/^(?:-u|--unset|-C|--chdir|-a|--argv0)$/.test(fl)) { k++; continue; }
						if (!fl.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
					}
					continue;
				}
				if (head === "flock") {
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") break;
						const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
						if (shortC) {
							const cmdStr = shortC[1] || (k + 1 < toks.length ? toks[k + 1] : "");
							if (cmdStr) visit(cmdStr, depth + 1, clauseChdirs);
							break;
						}
						if (fl === "--command" && k + 1 < toks.length) {
							visit(toks[k + 1], depth + 1, clauseChdirs);
							break;
						}
						if (fl.startsWith("--command=")) {
							visit(fl.slice("--command=".length), depth + 1, clauseChdirs);
							break;
						}
					}
					continue;
				}
				if (head === "su" || head === "runuser") {
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") {
							if (k + 1 < toks.length && !toks[k + 1].startsWith("-")) {
								const quote = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
								visit(toks.slice(k + 1).map(quote).join(" "), depth + 1, clauseChdirs);
								break;
							}
							continue;
						}
						if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(fl)) { k++; continue; }
						if ((fl === "--command" || fl === "--session-command") && k + 1 < toks.length) {
							visit(toks[k + 1], depth + 1, clauseChdirs);
							break;
						}
						if (fl.startsWith("--command=") || fl.startsWith("--session-command=")) {
							visit(fl.slice(fl.indexOf("=") + 1), depth + 1, clauseChdirs);
							break;
						}
						const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
						if (shortC) {
							const cmdStr = shortC[1] || (k + 1 < toks.length ? toks[k + 1] : "");
							if (cmdStr) visit(cmdStr, depth + 1, clauseChdirs);
							break;
						}
					}
					continue;
				}
				if (head === "script") {
					const scriptValOpts = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);
					let sawScriptCommand = false;
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") break;
						if (fl === "-t" || fl === "--timing") continue;
						if (scriptValOpts.has(fl)) { k++; continue; }
						if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(fl)) continue;
						if (fl === "--command") {
							if (k + 1 < toks.length) {
								const cmdStr = toks[++k];
								if (cmdStr) {
									sawScriptCommand = true;
									visit(cmdStr, depth + 1, clauseChdirs);
								}
							}
							continue;
						}
						if (fl.startsWith("--command=")) {
							const cmdStr = fl.slice("--command=".length);
							if (cmdStr) {
								sawScriptCommand = true;
								visit(cmdStr, depth + 1, clauseChdirs);
							}
							continue;
						}
						if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
							for (let pos = 1; pos < fl.length; pos++) {
								const ch = fl[pos];
								if (ch === "c") {
									const attached = fl.slice(pos + 1);
									const cmdStr = attached || (k + 1 < toks.length ? toks[++k] : "");
									if (cmdStr) {
										sawScriptCommand = true;
										visit(cmdStr, depth + 1, clauseChdirs);
									}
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
					if (!sawScriptCommand) {
						for (let k = i + 1; k < toks.length; k++) {
							if (/^\d*<<<$/.test(toks[k]) && k + 1 < toks.length) {
								visit(toks[++k], depth + 1, clauseChdirs);
							} else {
								const gluedHere = toks[k].match(/^\d*<<<([\s\S]+)$/);
								if (gluedHere) visit(gluedHere[1], depth + 1, clauseChdirs);
								else if (/^(?:0)?<$/.test(toks[k]) && k + 1 < toks.length) {
									const redirBody = readShellInputFile(toks[++k], clauseChdirs, baseCwd);
									if (redirBody) visit(redirBody, depth + 1, clauseChdirs);
								} else {
									const gluedIn = toks[k].match(/^(?:0)?<([^<>&(].*)$/);
									if (gluedIn) {
										const redirBody = readShellInputFile(gluedIn[1], clauseChdirs, baseCwd);
										if (redirBody) visit(redirBody, depth + 1, clauseChdirs);
									}
								}
							}
						}
						if (Array.isArray(cl.heredocs) && cl.heredocs.length > 0) {
							for (const hdBody of cl.heredocs) {
								visit(String(hdBody || ""), depth + 1, clauseChdirs);
							}
						}
						if (cIdx > 0 && cl.piped) {
							const piped = extractPipedPayload(clauses, cIdx, clauseChdirs, baseCwd);
							if (piped) {
								if (piped.payload) visit(piped.payload, depth + 1, clauseChdirs);
								if (piped.heredocs) {
									for (const hdBody of piped.heredocs) visit(hdBody, depth + 1, clauseChdirs);
								}
							}
						}
					}
					continue;
				}
				if (/^(?:sh|bash|rbash|zsh|dash|ksh|fish|ash|pwsh|powershell|cmd|at|batch)$/.test(head)) {
					let foundInline = false;
					if (head !== "at" && head !== "batch") {
						for (let k = i + 1; k < toks.length; k++) {
							const fl = toks[k];
							if (fl === "--") break;
							if (head === "pwsh" || head === "powershell") {
								const encSepM = fl.match(/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)[:=](.+)$/i);
								const encB64 = encSepM
									? encSepM[1]
									: (/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i.test(fl) && k + 1 < toks.length ? toks[k + 1] : "");
								if (encB64) {
									try {
										const decoded = Buffer.from(encB64.replace(/\s+/g, ""), "base64").toString("utf16le");
										if (decoded.trim()) visit(decoded, depth + 1, clauseChdirs);
									} catch {}
									foundInline = true;
									break;
								}
								const pwshCmdM = fl.match(/^-(?:c|co|com|comm|comma|comman|command)(?:[:=]([\s\S]*))?$/i);
								if (pwshCmdM) {
									const payload = pwshCmdM[1] !== undefined
										? [pwshCmdM[1], ...toks.slice(k + 1)].join(" ")
										: (k + 1 < toks.length ? toks.slice(k + 1).join(" ") : "");
									if (payload.trim()) visit(payload, depth + 1, clauseChdirs);
									foundInline = true;
									break;
								}
							}
							if (/^(?:-[A-Za-z]*c[A-Za-z]*|--command|--execute|-command|\/c)$/i.test(fl)) {
								let start = k + 1;
								while (start < toks.length && toks[start] === "--") start++;
								if (start < toks.length) {
									visit(toks.slice(start).join(" "), depth + 1, clauseChdirs);
									foundInline = true;
								}
								break;
							}
							const eqM = fl.match(/^--(?:command|execute)=(.+)$/i);
							if (eqM) {
								visit(eqM[1], depth + 1, clauseChdirs);
								foundInline = true;
								break;
							}
						}
					}
					if (!foundInline) {
						for (let k = i + 1; k < toks.length; k++) {
							if (/^\d*<<<$/.test(toks[k]) && k + 1 < toks.length) {
								visit(toks[++k], depth + 1, clauseChdirs);
							} else {
								const gluedHere = toks[k].match(/^\d*<<<([\s\S]+)$/);
								if (gluedHere) visit(gluedHere[1], depth + 1, clauseChdirs);
								else if (/^(?:0)?<$/.test(toks[k]) && k + 1 < toks.length) {
									const body = readShellInputFile(toks[++k], clauseChdirs, baseCwd);
									if (body) visit(body, depth + 1, clauseChdirs);
								} else {
									const gluedIn = toks[k].match(/^(?:0)?<([^<>&(].*)$/);
									if (gluedIn) {
										const body = readShellInputFile(gluedIn[1], clauseChdirs, baseCwd);
										if (body) visit(body, depth + 1, clauseChdirs);
									}
								}
							}
						}
					}
					if (!foundInline && Array.isArray(cl.heredocs) && cl.heredocs.length > 0) {
						for (const hdBody of cl.heredocs) {
							visit(String(hdBody || ""), depth + 1, clauseChdirs);
						}
					}
					if (!foundInline && cIdx > 0 && cl.piped) {
						const piped = extractPipedPayload(clauses, cIdx, clauseChdirs, baseCwd);
						if (piped) {
							if (piped.payload) visit(piped.payload, depth + 1, clauseChdirs);
							if (piped.heredocs) {
								for (const hdBody of piped.heredocs) visit(hdBody, depth + 1, clauseChdirs);
							}
						}
					}
				} else if (/^(?:py(?:thon|py)?(?:\d+(?:\.\d+)?)?|node(?:js)?|ruby|perl|php|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) {
					const isPy = /^py(?:thon|py)?(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(head);
					const scriptPayloads = [];
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") break;
						if (isPy) {
							if (fl === "--check-hash-based-pycs" && k + 1 < toks.length) { k++; continue; }
							if (fl.startsWith("--check-hash-based-pycs=")) continue;
							if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(fl)) continue;
							if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
								let stopPy = false;
								for (let pos = 1; pos < fl.length; pos++) {
									const ch = fl[pos];
									if (ch === "W" || ch === "X" || ch === "Q") {
										if (pos + 1 >= fl.length && k + 1 < toks.length) k++;
										break;
									}
									if (ch === "c") {
										const attached = fl.slice(pos + 1);
										if (attached) scriptPayloads.push(attached);
										else if (k + 1 < toks.length) scriptPayloads.push(toks[++k]);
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
							if (!fl.startsWith("-")) break;
						} else {
							if (head === "deno" && fl === "eval") {
								let evalIdx = k + 1;
								while (evalIdx < toks.length) {
									const evTok = toks[evalIdx];
									if (evTok === "--") { evalIdx += 1; break; }
									if (!/^--?[a-zA-Z]/.test(evTok)) break;
									if (/^(?:--ext|--import-map|--config|-c|--lock|--preload|--conditions|--env-file|--location|--cert|--seed|--log-level|-L|--v8-flags)$/.test(evTok) && evalIdx + 1 < toks.length) {
										evalIdx += 2;
									} else {
										evalIdx += 1;
									}
								}
								if (evalIdx < toks.length) scriptPayloads.push(toks[evalIdx]);
								break;
							}
							if ((/^(?:-e|-E|-r|-R|-p|--eval|--print)$/.test(fl) || /^-(?!-)[A-Za-z]*[eE]$/.test(fl)) && k + 1 < toks.length) {
								scriptPayloads.push(toks[++k]);
								continue;
							}
							const attM = fl.match(/^-(?!-)(?:[A-Za-z]*[eE]|r|R|p)([\s\S]+)$/);
							if (attM && !fl.startsWith("--")) { scriptPayloads.push(attM[1]); continue; }
						}
						if (fl.startsWith("--eval=")) { scriptPayloads.push(fl.slice("--eval=".length)); continue; }
						if (fl.startsWith("--print=")) { scriptPayloads.push(fl.slice("--print=".length)); continue; }
						if (/^\d*<<<$/.test(fl) && k + 1 < toks.length) {
							scriptPayloads.push(toks[++k]);
							continue;
						}
						const gluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
						if (gluedHere) scriptPayloads.push(gluedHere[1]);
					}
					if (Array.isArray(cl.heredocs) && cl.heredocs.length > 0) {
						for (const hdBody of cl.heredocs) scriptPayloads.push(String(hdBody || ""));
					}
					if (cIdx > 0 && cl.piped) {
						const piped = extractPipedPayload(clauses, cIdx, clauseChdirs, baseCwd);
						if (piped) {
							if (piped.payload) scriptPayloads.push(piped.payload);
							if (piped.heredocs) {
								for (const hdBody of piped.heredocs) scriptPayloads.push(String(hdBody || ""));
							}
						}
					}
					for (const rawCode of scriptPayloads) {
						if (!rawCode) continue;
						const code = foldSimpleStringConcats(rawCode);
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
							if (/(?:^|[\\/])(?:rm|gh|codex|claude|sh|bash|send(?:-cloud)?\.js|gcloud)$/i.test(parts[0])) {
								visit(parts.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
							}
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
							if (parts.length > 0 && /(?:^|[\\/])(?:rm|gh|codex|claude|sh|bash|send(?:-cloud)?\.js|gcloud)$/i.test(parts[0])) {
								visit(parts.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
							}
						}
						const strRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
						let sm;
						while ((sm = strRe.exec(code)) !== null) {
							const lit = sm[1] !== undefined ? sm[1] : (sm[2] !== undefined ? sm[2] : sm[3]);
							if (lit && /(?:^|[^A-Za-z0-9_])(?:rm|gh|codex|claude|send(?:-cloud)?\.js|gcloud)\b/i.test(lit)) {
								visit(lit, depth + 1, clauseChdirs);
							}
						}
					}
				}
			}
		}
	};
	visit(command, 0, []);
	return out;
}

/** email-send-guard */
function emailSend(command, data) {
	const SEND_PATTERNS = [
		{ pattern: /send\.js\s+send/, label: "send.js send (실제 기자 발송)" },
		{ pattern: /send-cloud\.js\s+send/, label: "send-cloud.js send (클라우드 발송)" },
		{ pattern: /gcloud\s+run\s+jobs\s+execute\s+press-release-send/, label: "Cloud Run Job 실행 (실제 발송)" },
		{ pattern: /gcloud\s+scheduler\s+jobs\s+(?:create(?:\s+(?:http|pubsub|app-engine))?|run|resume)\s+press-release/, label: "Cloud Scheduler 생성/실행 (예약 발송)" },
	];
	const baseCwd = (data && typeof data === "object" && data.cwd) ? String(data.cwd) : "";
	const clauses = collectAllClauses(command, baseCwd);
	for (const tokens of clauses) {
		if (tokens[0] === "<depth-exceeded>") {
			return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
		}
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		const cmd = tokens.join(" ");
		const sendScriptIdx = tokens.findIndex((t, idx) => idx <= 3 && /(?:^|[\\/])send(?:-cloud)?\.js$/i.test(t));
		if (sendScriptIdx >= 0) {
			const sub = String(tokens[sendScriptIdx + 1] || "");
			if (sub === "preview" || sub === "test") continue;
			if (sub === "send") {
				const BOOL_SEND_FLAGS = new Set(["--test-only", "--dry-run", "--verbose", "-v", "--quiet", "-q", "--yes", "-y", "--force", "-f", "--json", "--debug"]);
				let hasRealTestOnly = false;
				for (let k = sendScriptIdx + 2; k < tokens.length; k++) {
					const tok = tokens[k];
					if (tok === "--") break;
					if (tok === "--test-only") {
						const prev = k > sendScriptIdx + 2 ? tokens[k - 1] : "";
						const prevTakesVal = prev.startsWith("-") && !prev.includes("=") && !BOOL_SEND_FLAGS.has(prev);
						if (!prevTakesVal) { hasRealTestOnly = true; break; }
					}
				}
				if (hasRealTestOnly) continue;
			}
		}
		if (tokens.some((t, idx) => idx <= 3 && /(?:^|[\\/])check-replies\.js$/i.test(t))) continue;
		const gcloudIdx = tokens.findIndex((t, idx) => idx <= 3 && /(?:^|[\\/])gcloud(?:\.cmd|\.exe)?$/i.test(t));
		let normalizedGcloudCmd = "";
		if (gcloudIdx >= 0) {
			const GCLOUD_VALUE_FLAGS = new Set([
				"--account", "--billing-project", "--configuration", "--flags-file",
				"--flatten", "--format", "--impersonate-service-account", "--project",
				"--trace-token", "--verbosity", "--region", "--zone", "--location",
				"--filter", "--limit", "--page-size", "--sort-by", "--uri",
				"--args", "--command", "--tasks", "--task-timeout", "--update-env-vars",
				"--schedule", "--time-zone", "--description", "--http-method",
				"--message-body", "--headers", "--oidc-service-account-email",
				"--container", "--env-vars-file", "--set-env-vars", "--remove-env-vars",
			]);
			const GCLOUD_BOOL_FLAGS = new Set([
				"--quiet", "-q", "--async", "--wait", "--no-wait", "--help", "-h",
				"--user-output-enabled", "--no-user-output-enabled", "--log-http", "--no-log-http",
			]);
			const gPos = [];
			let afterDash = false;
			for (let i = gcloudIdx + 1; i < tokens.length && gPos.length < 6; i++) {
				const a = tokens[i];
				if (!afterDash && a === "--") { afterDash = true; continue; }
				if (!afterDash) {
					if (a.includes("=")) continue;
					if (GCLOUD_VALUE_FLAGS.has(a)) { i += 1; continue; }
					if (a.startsWith("-")) {
						if (!GCLOUD_BOOL_FLAGS.has(a) && !a.startsWith("--no-") && i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) {
							i += 1;
						}
						continue;
					}
				}
				if (gPos.length === 0 && (a === "alpha" || a === "beta" || a === "preview")) continue;
				gPos.push(a);
			}
			normalizedGcloudCmd = ["gcloud", ...gPos].join(" ");
			if (gPos.includes("press-release-test") && !gPos.includes("press-release-send")) continue;
			const action = gPos[2] || "";
			if (action === "describe" || action === "logs" || action === "list") continue;
			if (gPos[0] === "scheduler" && (action === "pause" || action === "delete" || action === "describe" || action === "list")) continue;
		}
		for (const p of SEND_PATTERNS) {
			if (p.pattern.test(cmd) || (normalizedGcloudCmd && p.pattern.test(normalizedGcloudCmd))) {
				return {
					reason:
						`[Harness] 외부 이메일 발송 차단: \`${p.label}\`\n\n` +
						"외부 수신자에게 이메일을 발송하려면 사용자의 명시적 승인이 필요합니다.\n\n" +
						"허용된 명령:\n" +
						"  - node send.js test (TEST_RECIPIENT 로 테스트 — 미지정 시 발신 계정)\n" +
						"  - node send.js preview (수신자 목록 확인)\n" +
						"  - gcloud run jobs execute press-release-test (클라우드 테스트)\n\n" +
						"실제 발송은 사용자가 직접 터미널에서 실행하거나,\n" +
						"사용자가 '발송해' '보내' 등 명시적으로 지시한 경우에만 진행하세요.",
				};
			}
		}
	}
	return null;
}

const PR_FAIL_REASON =
	"[Guard] pr-guard 내부 오류 — 안전을 위해 GitHub 쓰기 차단.\n" +
	"명령을 직접 실행하거나 저장소 메인테이너에게 확인 요청하세요.";

function findExternalUpstream(cwd) {
	try {
		const { execSync } = require("child_process");
		const out = execSync("git remote -v", { cwd, timeout: 3000, stdio: ["pipe", "pipe", "pipe"] }).toString();
		const lines = out.split("\n").filter(Boolean);
		for (const line of lines) {
			const m = line.match(/\t([^\s]+)/);
			if (!m) continue;
			const url = m[1];
			if (url.includes("github.com") && !url.includes("github.com/nextain/")) return url;
		}
	} catch {
		// git not available or not a repo — safe to ignore
	}
	return null;
}

/** pr-guard — block GitHub writes to non-nextain repos (fail-closed via adapter) */
function prGuard(command, data) {
	const cwd = (data && data.cwd) || process.cwd();
	const WRITE_SUBCOMMANDS = [
		["issue", "create"], ["issue", "comment"], ["issue", "edit"],
		["pr", "create"], ["pr", "comment"], ["pr", "reopen"], ["pr", "edit"],
		["pr", "review"], ["pr", "merge"], ["release", "create"],
	];
	const clauses = collectAllClauses(command, cwd);
	for (const tokens of clauses) {
		if (tokens[0] === "<depth-exceeded>") {
			return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
		}
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		const clauseText = tokens.join(" ");
		const ghIdx = tokens.findIndex((t) => /(?:^|[\\/])gh(?:\.exe)?$/i.test(t));
		const ghArgs = ghIdx >= 0 ? tokens.slice(ghIdx + 1) : [];
		const ghPositional = [];
		for (let i = 0; i < ghArgs.length; i++) {
			const a = ghArgs[i];
			if (a === "--") break;
			if ((a === "-R" || a === "--repo" || a === "--hostname" || a === "-H") && i + 1 < ghArgs.length) {
				i += 1;
				continue;
			}
			if (a.startsWith("-")) continue;
			ghPositional.push(a);
			if (ghPositional.length >= 2) break;
		}
		// Branch-protection bypass: `gh pr merge --admin` (flag position free, `--admin=true` too) and
		// the REST merge endpoint (`gh api -X PUT .../pulls/N/merge`) skip the protection a PR merge must respect.
		if (((ghPositional[0] === "pr" && ghPositional[1] === "merge" || /\bgh\b[^\n]*\bpr\s+merge\b/.test(clauseText)) && /(?:^|\s)--admin(?:=\S*)?(?:\s|$)/.test(clauseText))
			|| ((ghPositional[0] === "api" || /\bgh\s+api\b/.test(clauseText)) && /\/pulls\/\d+\/merge\b/.test(clauseText))) {
			return { reason: "[Guard] 관리자 우회 병합 차단 (gh pr merge --admin / gh api .../merge)\n보호 가지의 필수 검사·리뷰를 건너뛰는 병합입니다. --admin 없이 병합하거나 저장소 메인테이너가 직접 실행하세요." };
		}
		if (ghIdx < 0) continue;
		const repos = [];
		for (let i = 0; i < ghArgs.length; i++) {
			const a = ghArgs[i];
			if (a === "--") break;
			if ((a === "--repo" || a === "-R") && ghArgs[i + 1]) {
				repos.push(ghArgs[++i]);
				continue;
			}
			if (a.startsWith("--repo=")) {
				repos.push(a.slice("--repo=".length));
				continue;
			}
			if (/^-R.+$/.test(a)) {
				repos.push(a.slice(2));
				continue;
			}
		}
		if (ghPositional[0] === "api") {
			const badRepo = repos.find((r) => !r.startsWith("nextain/"));
			if (badRepo) {
				return {
					reason:
						`[Guard] 외부 repo 쓰기 차단: --repo ${badRepo}\n` +
						"nextain/* 외의 repo 대상 쓰기 작업은 저장소 메인테이너의 명시적 승인이 필요합니다.\n" +
						"승인 후 직접 실행하거나 이 세션에서 명시적으로 승인을 요청하세요.",
				};
			}
			continue;
		}
		const isWrite = WRITE_SUBCOMMANDS.some(([group, action]) =>
			ghPositional[0] === group && ghPositional[1] === action,
		);
		if (!isWrite) continue;
		if (repos.length > 0) {
			const badRepo = repos.find((r) => !r.startsWith("nextain/"));
			if (!badRepo) continue;
			return {
				reason:
					`[Guard] 외부 repo 쓰기 차단: --repo ${badRepo}\n` +
					"nextain/* 외의 repo 대상 쓰기 작업은 저장소 메인테이너의 명시적 승인이 필요합니다.\n" +
					"승인 후 직접 실행하거나 이 세션에서 명시적으로 승인을 요청하세요.",
			};
		}
		const externalRemote = findExternalUpstream(cwd);
		if (externalRemote) {
			return {
				reason:
					`[Guard] GitHub 쓰기 차단 — --repo 미지정 + 외부 upstream 감지\n` +
					`CWD(${cwd})에 외부 remote가 있습니다: ${externalRemote}\n` +
					"--repo nextain/<repo> 를 명시하거나 저장소 메인테이너의 승인 후 직접 실행하세요.",
			};
		}
		return {
			reason:
				"[Guard] GitHub 쓰기 차단 (--repo 미지정)\n" +
				"대상 repo를 확인할 수 없습니다. --repo nextain/<repo> 를 명시하거나 " +
				"저장소 메인테이너의 승인 후 직접 실행하세요.",
		};
	}
	return null;
}

function checkRmTokens(tokens, home, currentDir = "") {
	for (let i = 0; i < tokens.length; i++) {
		if (!/(?:^|[\\/])rm(?:\.exe)?$/i.test(tokens[i])) continue;
		const args = tokens.slice(i + 1);
		const dd = args.indexOf("--");
		const flagZone = dd >= 0 ? args.slice(0, dd) : args;
		const flags = flagZone.filter((a) => a.startsWith("-"));
		const recursive = flags.some((f) => /^--recursive$/.test(f) || /^-(?:r|rec|recurs|recurse)$/i.test(f) || /^-(?!-)[A-Za-z]*[rR][A-Za-z]*$/.test(f));
		const forced = flags.some((f) => /^--force$/.test(f) || /^-(?:fo|for|forc|force)$/i.test(f) || /^-(?!-)[A-Za-z]*f[A-Za-z]*$/.test(f));
		if (!recursive) continue;
		if (flags.some((f) => f === "--no-preserve-root")) {
			return { reason: rootDeleteReason("--no-preserve-root") };
		}
		if (!forced) continue;
		const targets = dd >= 0
			? [...flagZone.filter((a) => !a.startsWith("-")), ...args.slice(dd + 1)]
			: args.filter((a) => !a.startsWith("-"));
		for (const target of targets) {
			const posixTarget = target.replace(/\\/g, "/");
			const rawNorm = posixTarget.startsWith("/")
				? path.posix.normalize(posixTarget)
				: posixTarget.replace(/\/+$/, "");
			const normalized = rawNorm === "/" ? "/" : rawNorm.replace(/\/+$/, "");
			const expandedRaw = normalized.replace(/^(~|\$HOME|\$\{HOME\})/, home || "~");
			const expanded = expandedRaw.startsWith("/")
				? (path.posix.normalize(expandedRaw).replace(/\/+$/, "") || "/")
				: expandedRaw;
			let resolvedFromCd = "";
			if (currentDir && !posixTarget.startsWith("/") && !/^(~|\$HOME|\$\{HOME\})/.test(posixTarget)) {
				const joined = path.posix.normalize(path.posix.join(currentDir, posixTarget));
				resolvedFromCd = joined === "/" ? "/" : joined.replace(/\/+$/, "");
			}
			const homeEsc = home ? home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
			const homeGlobRe = homeEsc ? new RegExp(`^${homeEsc}/+\\*+$`) : null;
			const rootLike =
				/^\/+\**$/.test(normalized) ||
				/^(~|\$HOME|\$\{HOME\})(?:\/+\**)?$/.test(normalized) ||
				(home && (expanded === home || (homeGlobRe && homeGlobRe.test(expanded)))) ||
				/^\/+\**$/.test(resolvedFromCd) ||
				(home && (resolvedFromCd === home || (homeGlobRe && homeGlobRe.test(resolvedFromCd))));
			if (rootLike) return { reason: rootDeleteReason(target) };
		}
	}
	return null;
}

function checkPwshRemoveItemTokens(tokens, home, currentDir = "") {
	for (let i = 0; i < tokens.length; i++) {
		const head = path.basename(tokens[i] || "").toLowerCase();
		if (head !== "remove-item" && head !== "ri" && head !== "del" && head !== "erase" && head !== "rd" && head !== "rmdir" && head !== "rm") continue;
		const args = tokens.slice(i + 1);
		let recursive = false;
		let forced = false;
		const targets = [];
		for (let k = 0; k < args.length; k++) {
			const a = args[k];
			if (/^-(?:r|rec|recurs|recurse)$/i.test(a)) { recursive = true; continue; }
			if (/^-(?:fo|for|forc|force)$/i.test(a)) { forced = true; continue; }
			if (/^-(?:path|literalpath)$/i.test(a) && k + 1 < args.length) { targets.push(args[++k]); continue; }
			const eqPath = a.match(/^-(?:path|literalpath)[:=](.+)$/i);
			if (eqPath) { targets.push(eqPath[1]); continue; }
			if (a.startsWith("-")) continue;
			targets.push(a);
		}
		if (!recursive || !forced) continue;
		for (const target of targets) {
			const posixTarget = target.replace(/\\/g, "/");
			const rawNorm = posixTarget.startsWith("/") ? path.posix.normalize(posixTarget) : posixTarget.replace(/\/+$/, "");
			const normalized = rawNorm === "/" ? "/" : rawNorm.replace(/\/+$/, "");
			const expandedRaw = normalized.replace(/^(~|\$HOME|\$\{HOME\})/, home || "~");
			const expanded = expandedRaw.startsWith("/") ? (path.posix.normalize(expandedRaw).replace(/\/+$/, "") || "/") : expandedRaw;
			let resolvedFromCd = "";
			if (currentDir && !posixTarget.startsWith("/") && !/^(~|\$HOME|\$\{HOME\})/.test(posixTarget)) {
				const joined = path.posix.normalize(path.posix.join(currentDir, posixTarget));
				resolvedFromCd = joined === "/" ? "/" : joined.replace(/\/+$/, "");
			}
			const homeEsc = home ? home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
			const homeGlobRe = homeEsc ? new RegExp(`^${homeEsc}/+\\*+$`) : null;
			const rootLike =
				/^\/+\**$/.test(normalized) ||
				/^(~|\$HOME|\$\{HOME\})(?:\/+\**)?$/.test(normalized) ||
				(home && (expanded === home || (homeGlobRe && homeGlobRe.test(expanded)))) ||
				/^\/+\**$/.test(resolvedFromCd) ||
				(home && (resolvedFromCd === home || (homeGlobRe && homeGlobRe.test(resolvedFromCd))));
			if (rootLike) return { reason: rootDeleteReason(target) };
		}
	}
	return null;
}

function catastrophicDelete(command, data) {
	const stripped = core.stripQuotesBlank(command);
	if (/^\s*(echo|printf)\s/.test(stripped) && !/(?:[|;&\r\n`]|\$\(|[<>]\()/.test(stripped)) return null;
	const home = (process.env.HOME || "").replace(/\/+$/, "");
	const rawInitCwd = typeof data === "string" ? data : (data && typeof data.cwd === "string" ? data.cwd : "");
	const workdir = data && typeof data === "object" && data.tool_input && typeof data.tool_input.workdir === "string" ? data.tool_input.workdir.trim() : "";
	const initCwd = workdir
		? (workdir.startsWith("/") ? workdir : (rawInitCwd ? path.posix.join(rawInitCwd.replace(/\\/g, "/"), workdir.replace(/\\/g, "/")) : workdir))
		: rawInitCwd;
	let currentDir = initCwd ? (path.posix.normalize(initCwd.replace(/\\/g, "/")).replace(/\/+$/, "") || "/") : "";
	const dirStack = [];
	const applyDirTarget = (base, target) => {
		if (!target || target === "~" || target === "$HOME" || target === "${HOME}") {
			return home || "~";
		}
		if (target.startsWith("~/")) {
			return home ? (path.posix.normalize(path.posix.join(home, target.slice(2))).replace(/\/+$/, "") || "/") : "";
		}
		if (target.startsWith("/")) {
			return path.posix.normalize(target).replace(/\/+$/, "") || "/";
		}
		if (base && target !== "-") {
			return path.posix.normalize(path.posix.join(base, target)).replace(/\/+$/, "") || "/";
		}
		return base;
	};
	for (const tokens of collectAllClauses(command, initCwd || process.cwd())) {
		if (tokens[0] === "<depth-exceeded>") {
			return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
		}
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		if ((head === "cd" || head === "pushd") && !tokens.depth) {
			let target = "";
			for (let k = 1; k < tokens.length; k++) {
				if (tokens[k] === "--") { target = tokens[k + 1] || ""; break; }
				if (tokens[k].startsWith("-") && tokens[k] !== "-") continue;
				target = tokens[k];
				break;
			}
			if (head === "pushd") dirStack.push(currentDir);
			currentDir = applyDirTarget(currentDir, target);
			continue;
		}
		if (head === "popd" && !tokens.depth) {
			if (dirStack.length > 0) currentDir = dirStack.pop();
			continue;
		}
		let effectiveDir = currentDir;
		if (Array.isArray(tokens.inheritedChdirs)) {
			for (const ch of tokens.inheritedChdirs) {
				effectiveDir = applyDirTarget(effectiveDir, ch);
			}
		}
		for (const ch of extractClauseWrapperChdirs(tokens)) {
			effectiveDir = applyDirTarget(effectiveDir, ch);
		}
		const hit = checkRmTokens(tokens, home, effectiveDir) || checkPwshRemoveItemTokens(tokens, home, effectiveDir);
		if (hit) return hit;
	}
	const candidates = [stripped, ...(core.extractExecutableSubstitutions ? core.extractExecutableSubstitutions(command) : [])];
	// Split only on statement separators. A pipe is overwhelmingly ordinary usage
	// (`... | xargs rm`) and splitting on it produced false positives.
	for (const candidate of candidates) {
		for (const segment of candidate.split(/&&|\|\||;|\n/)) {
			const match = segment.match(/(?:^|\s)rm(\s+.*)?$/);
			if (!match) continue;
			const args = (match[1] || "").trim().split(/\s+/).filter(Boolean);
			const hit = checkRmTokens(["rm", ...args], home, currentDir);
			if (hit) return hit;
		}
	}
	return null;
}

function rootDeleteReason(target) {
	return (
		`[Harness] 복구 불가능한 삭제 차단: \`rm -rf ${target}\`\n` +
		"이 대상은 시스템 루트 또는 홈 디렉터리 자체입니다. 되돌릴 수 없습니다.\n" +
		"지우려는 것이 특정 하위 경로라면 그 경로를 명시하세요."
	);
}

/**
 * detached-worker-guard — block detached/asynchronous launches of worker CLIs
 * (agy, codex, claude -p/--print, muse exec, opencode run, etc.) outside the two
 * sanctioned entrypoints (scripts/worker-runner/spawn-worker.mjs and configured
 * server standard adapter script path).
 */
function detachedWorker(command, data, opts) {
	const rawCwd = (data && data.cwd) || (opts && opts.cwd) || process.cwd();
	const workdir = data && data.tool_input && typeof data.tool_input.workdir === "string" && data.tool_input.workdir.trim()
		? data.tool_input.workdir.trim()
		: "";
	const cwd = workdir ? path.resolve(rawCwd, workdir) : rawCwd;
	const hit = checkDetachedWorkerCommand(command, {
		...(opts || {}),
		cwd,
		env: (opts && opts.env) || process.env,
	});
	if (!hit) return null;
	return { reason: hit.reason };
}


module.exports={emailSend,prGuard,catastrophicDelete,detachedWorker,PR_FAIL_REASON};
