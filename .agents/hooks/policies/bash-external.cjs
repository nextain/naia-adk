"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {checkDetachedWorkerCommand}=require("../../../.claude/hooks/lib/effective-argv.js");
const {shellClauses}=require("../../../.claude/hooks/lib/git-command-parser.js");
const {
	PASSTHROUGH_PIPE_FILTERS,
	NODE_VALUE_FLAGS,
	parseNpmRunner,
	parsePnpmYarnRunner,
	createShellRubyEnvState,
	deriveChildRubyEnvState,
	updateShellRubyEnv,
	resolveClauseRubyEnv,
	readPreloadScriptBody,
	extractRubyInterpolations,
	extractPythonFStringExprs,
	extractJsTemplateExprs,
	extractQuotedStringLiterals,
	applyCompoundIsolationScopes,
	stripScriptComments,
	unescapePrintfText,
	formatPrintfPayload,
	expandTrSet,
	extractMutatingFilterPayload,
	cloneClauseWithQuotes,
	stripGroupTokens,
	relocateLeadingRedirections,
	stripRedirections,
	readShellInputFile,
	extractInputRedirsFromTokens,
	extractPipedPayload,
	peelPythonTaskRunner,
} = require("../core/pipe-payload-helpers.cjs");

function shellQuoteTok(t) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`;
}

function foldSimpleStringConcats(code) {
	let s = String(code || "");
	let prev = "";
	for (let pass = 0; pass < 6 && s !== prev; pass++) {
		prev = s;
		s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:[+.]\s*)?'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1$2'");
		s = s.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:[+.]\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"');
		s = s.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*[+.]\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"');
		s = s.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*[+.]\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1$2"');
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
				if (fl.startsWith("--chdir=")) { dirs.push(fl.slice("--chdir=".length)); continue; }
				if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)$/.test(fl)) { k++; continue; }
				if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)=/.test(fl)) continue;
				if (fl.startsWith("--")) continue;
				if (fl.startsWith("-") && fl.length > 1) {
					for (let j = 1; j < fl.length; j++) {
						const ch = fl[j];
						if (ch === "D") {
							const val = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < toks.length ? toks[++k] : "");
							if (val) dirs.push(val);
							break;
						}
						if ("RTtChruUgp".includes(ch)) {
							if (j + 1 >= fl.length && k + 1 < toks.length) k++;
							break;
						}
					}
					continue;
				}
				if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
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
		} else if (h === "pnpm" || h === "yarn") {
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if ((fl === "-C" || fl === "--dir" || fl === "--cwd") && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("-C") && fl.length > 2) { dirs.push(fl.slice(2)); continue; }
				if (fl.startsWith("--dir=") || fl.startsWith("--cwd=")) { dirs.push(fl.slice(fl.indexOf("=") + 1)); continue; }
				if ((fl === "-F" || fl === "--filter") && k + 1 < toks.length) { k++; continue; }
				if (!fl.startsWith("-")) break;
			}
		} else if (h === "poetry" || h === "pipenv" || h === "pdm" || h === "hatch" || h === "rye") {
			const parsed = peelPythonTaskRunner(h, toks, idx + 1);
			if (parsed && parsed.chdirs.length) dirs.push(...parsed.chdirs);
		} else if (h === "uv" || h === "uvx") {
			let inRun = h === "uvx";
			for (let k = idx + 1; k < toks.length; k++) {
				const fl = toks[k];
				if (fl === "--") break;
				if (fl === "--directory" && k + 1 < toks.length) { dirs.push(toks[++k]); continue; }
				if (fl.startsWith("--directory=")) { dirs.push(fl.slice("--directory=".length)); continue; }
				if (!inRun && fl === "run") { inRun = true; continue; }
				if (!fl.startsWith("-")) break;
				if (/^(?:--project|--config-file|--cache-dir|--python-preference|--python-fetch|--color|--allow-insecure-host|-p|--python|--with|--with-editable|--with-requirements|--from|--constraints|-c|--overrides|--build-constraints|-b|--env-file|--group|--extra|--index|--default-index|--extra-index-url|--find-links|-f|--index-url|-i|--index-strategy|--keyring-provider|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--config-setting|--config-settings-package|-C|--only-group|--no-group|--package|--refresh-package|--reinstall-package|--upgrade-package|-P|--no-build-package|--no-binary-package|--link-mode|-m|--module|--script|--gui-script)$/.test(fl) && k + 1 < toks.length) {
					k++;
					continue;
				}
			}
		}
	}
	return dirs;
}

function collectAllClauses(command, baseCwd = "") {
	const out = [];
	const visitImpl = (src, depth, inheritedChdirs = [], inheritedRubyEnv = null, sameShellMeta = null, outState = null) => {
		if (!src) {
			if (outState) {
				outState.chdirs = [...inheritedChdirs];
				outState.dirStack = outState.dirStack ? outState.dirStack.map((arr) => [...arr]) : [];
				outState.prevChdirs = outState.prevChdirs ? [...outState.prevChdirs] : null;
			}
			return inheritedChdirs;
		}
		if (depth > 4) {
			out.push(["<depth-exceeded>"]);
			return inheritedChdirs;
		}
		const clauses = shellClauses(src);
		applyCompoundIsolationScopes(clauses, {
			getTokens: (cl) => cl,
			isPipedIn: (idx) => Boolean(clauses[idx]?.piped),
			isPipedOutOrBg: (idx) => Boolean(clauses[idx + 1]?.piped || clauses[idx]?.background),
			getScope: (cl) => cl.scope || "",
			setScope: (cl, sc) => { cl.scope = sc; },
		});
		const unwrapBuiltinCd = (list) => {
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
		const scopeChdirs = new Map([["", [...inheritedChdirs]]]);
		const scopeDirStacks = new Map([["", outState?.dirStack ? outState.dirStack.map((arr) => [...arr]) : []]]);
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
			const copy = parentStack.map((arr) => [...arr]);
			scopeDirStacks.set(sKey, copy);
			return copy;
		};
		const rubyEnvState = createShellRubyEnvState(inheritedRubyEnv);
		for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
			const cl = clauses[cIdx];
			const clauseScope = String(cl.scope || "");
			const inPipelineOrBg = Boolean(cl.piped || clauses[cIdx + 1]?.piped || cl.background);
			const curChdirs = chdirsForScope(clauseScope);
			const toks = relocateLeadingRedirections(stripGroupTokens(cloneClauseWithQuotes(cl, false)));
			if (toks.length) {
				updateShellRubyEnv(toks, rubyEnvState);
				toks.depth = depth;
				toks.scope = clauseScope;
				toks.inPipelineOrBg = inPipelineOrBg;
				if (sameShellMeta && sameShellMeta.evalTopLevel && clauseScope === "" && !inPipelineOrBg) {
					toks.evalSameShell = true;
					toks.evalParentScope = sameShellMeta.parentScope;
				}
				if (curChdirs.length) toks.inheritedChdirs = [...curChdirs];
				out.push(toks);
			}
			const clauseRubyEnv = deriveChildRubyEnvState(toks, toks.length, rubyEnvState);
			const visit = (subSrc, subDepth, subChdirs) => visitImpl(subSrc, subDepth, subChdirs, clauseRubyEnv);
			const cdToks = unwrapBuiltinCd(toks);
			const firstHead = cdToks ? path.basename(cdToks[0] || "").toLowerCase() : "";
			if (!inPipelineOrBg && (firstHead === "cd" || firstHead === "pushd")) {
				let target = "";
				for (let k = 1; k < cdToks.length; k++) {
					if (cdToks[k] === "--") { target = cdToks[k + 1] || ""; break; }
					if (cdToks[k].startsWith("-") && cdToks[k] !== "-") continue;
					target = cdToks[k];
					break;
				}
				if (target === "-") {
					const prev = prevChdirsForScope(clauseScope);
					if (prev !== null) {
						if (firstHead === "pushd") stackForScope(clauseScope).push([...curChdirs]);
						scopePrevChdirs.set(clauseScope, [...curChdirs]);
						scopeChdirs.set(clauseScope, [...prev]);
					}
				} else {
					if (firstHead === "pushd") stackForScope(clauseScope).push([...curChdirs]);
					const cdTarget = target || (firstHead === "cd" ? os.homedir() : "");
					if (cdTarget) {
						scopePrevChdirs.set(clauseScope, [...curChdirs]);
						scopeChdirs.set(clauseScope, [...curChdirs, cdTarget]);
					}
				}
			} else if (!inPipelineOrBg && firstHead === "popd") {
				const st = stackForScope(clauseScope);
				if (st.length > 0) {
					scopePrevChdirs.set(clauseScope, [...curChdirs]);
					scopeChdirs.set(clauseScope, st.pop());
				}
			}
			let clauseChdirs = [...chdirsForScope(clauseScope), ...extractClauseWrapperChdirs(toks)];
			if (Array.isArray(cl.subs)) {
				for (const sub of cl.subs) visit(sub, depth + 1, clauseChdirs);
			}
			for (let i = 0; i < toks.length; i++) {
				const head = path.basename(toks[i]).replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
				if (head === "eval" && i + 1 < toks.length) {
					const evalToks = toks[i + 1] === "--" ? toks.slice(i + 2) : toks.slice(i + 1);
					const evalPayload = evalToks.join(" ");
					if (evalPayload.trim()) {
						const isTopEval = (depth === 0 || Boolean(sameShellMeta && sameShellMeta.evalTopLevel && clauseScope === "")) && !inPipelineOrBg;
						const evalParentScope = (sameShellMeta && sameShellMeta.evalTopLevel && clauseScope === "") ? sameShellMeta.parentScope : clauseScope;
						const evalState = {
							chdirs: [...chdirsForScope(clauseScope)],
							dirStack: stackForScope(clauseScope).map((arr) => [...arr]),
							prevChdirs: prevChdirsForScope(clauseScope),
						};
						visitImpl(evalPayload, depth + 1, clauseChdirs, clauseRubyEnv, isTopEval ? { evalTopLevel: true, parentScope: evalParentScope } : null, evalState);
						if (!inPipelineOrBg) {
							scopeChdirs.set(clauseScope, evalState.chdirs);
							scopeDirStacks.set(clauseScope, evalState.dirStack);
							scopePrevChdirs.set(clauseScope, evalState.prevChdirs);
						}
					}
					break;
				}
				if (head === "npx" || head === "bunx" || head === "pnpx" || head === "npm") {
					const parsed = parseNpmRunner(toks, i + 1, head === "npm");
					if (parsed.isExec && parsed.callCmd !== null) {
						visit(parsed.callCmd, depth + 1, clauseChdirs);
						break;
					}
					continue;
				}
				if (head === "pnpm" || head === "yarn") {
					const parsed = parsePnpmYarnRunner(toks, i + 1);
					if (parsed.isExec && parsed.shellCmd !== null) {
						const nextChdirs = [...clauseChdirs, ...(parsed.chdirs || [])];
						visit(parsed.shellCmd, depth + 1, nextChdirs);
						break;
					}
					continue;
				}
				if (head === "poetry" || head === "pipenv" || head === "pdm" || head === "hatch" || head === "rye") {
					const parsed = peelPythonTaskRunner(head, toks, i + 1);
					if (parsed && parsed.isRun && parsed.nextIdx < toks.length) {
						clauseChdirs = [...clauseChdirs, ...parsed.chdirs];
						if (parsed.headOverride) {
							toks[parsed.nextIdx] = parsed.headOverride;
						}
						i = parsed.nextIdx - 1;
					}
					continue;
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
					const ssdChdirs = chdir ? [...chdirsForScope(clauseScope), chdir] : clauseChdirs;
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
				} else if (/^(?:py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) {
					const isPy = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
					const scriptPayloads = [];
					const rubyIncludeDirs = [];
					const rubyReqArgs = [];
					if (/^ruby/i.test(head)) {
						const rubyEnv = resolveClauseRubyEnv(toks, i, rubyEnvState);
						rubyIncludeDirs.push(...rubyEnv.includeDirs);
						rubyReqArgs.push(...rubyEnv.reqArgs);
					}
					for (let k = i + 1; k < toks.length; k++) {
						const fl = toks[k];
						if (fl === "--") {
							if (scriptPayloads.length === 0 && k + 1 < toks.length) {
								const body = readShellInputFile(toks[k + 1], clauseChdirs, baseCwd);
								if (body) scriptPayloads.push(body);
							}
							break;
						}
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
							if (/^\d*<<<$/.test(fl) && k + 1 < toks.length) { scriptPayloads.push(toks[++k]); continue; }
							const pyGluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
							if (pyGluedHere) { scriptPayloads.push(pyGluedHere[1]); continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
							if (!fl.startsWith("-")) {
								if (scriptPayloads.length === 0) {
									const body = readShellInputFile(fl, clauseChdirs, baseCwd);
									if (body) scriptPayloads.push(body);
								}
								break;
							}
						} else if (/^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
							if (/^--(?:run|process-begin|process-code|process-end)$/.test(fl) && k + 1 < toks.length) {
								scriptPayloads.push(toks[++k]);
								continue;
							}
							const phpCodeEq = fl.match(/^--(?:run|process-begin|process-code|process-end)=([\s\S]*)$/);
							if (phpCodeEq) { scriptPayloads.push(phpCodeEq[1]); continue; }
							if (/^--(?:file|process-file)$/.test(fl) && k + 1 < toks.length) {
								const body = readShellInputFile(toks[++k], clauseChdirs, baseCwd);
								if (body) scriptPayloads.push(body);
								continue;
							}
							const phpFileEq = fl.match(/^--(?:file|process-file)=([\s\S]+)$/);
							if (phpFileEq) {
								const body = readShellInputFile(phpFileEq[1], clauseChdirs, baseCwd);
								if (body) scriptPayloads.push(body);
								continue;
							}
							if (/^--(?:php-ini|define|zend-extension|server|docroot)$/.test(fl) && k + 1 < toks.length) { k++; continue; }
							if (fl.startsWith("--")) continue;
							if (fl.startsWith("-") && fl.length > 1) {
								for (let pos = 1; pos < fl.length; pos++) {
									const ch = fl[pos];
									if (ch === "r" || ch === "B" || ch === "R" || ch === "E") {
										const attached = fl.slice(pos + 1);
										if (attached) scriptPayloads.push(attached);
										else if (k + 1 < toks.length) scriptPayloads.push(toks[++k]);
										break;
									}
									if (ch === "f" || ch === "F") {
										const attached = fl.slice(pos + 1);
										const target = attached || (k + 1 < toks.length ? toks[++k] : "");
										if (target) {
											const body = readShellInputFile(target, clauseChdirs, baseCwd);
											if (body) scriptPayloads.push(body);
										}
										break;
									}
									if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t") {
										if (pos + 1 >= fl.length && k + 1 < toks.length) k++;
										break;
									}
								}
								continue;
							}
							if (/^\d*<<<$/.test(fl) && k + 1 < toks.length) {
								scriptPayloads.push(toks[++k]);
								continue;
							}
							const gluedHerePhp = fl.match(/^\d*<<<([\s\S]+)$/);
							if (gluedHerePhp) { scriptPayloads.push(gluedHerePhp[1]); continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
							if (!fl.startsWith("-")) {
								const body = readShellInputFile(fl, clauseChdirs, baseCwd);
								if (body) scriptPayloads.push(body);
								break;
							}
						} else if (/^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
							if (/^--(?:encoding|external-encoding|internal-encoding)$/.test(fl) && k + 1 < toks.length) { k++; continue; }
							if (fl.startsWith("--")) continue;
							if (fl.startsWith("-") && fl.length > 1) {
								for (let pos = 1; pos < fl.length; pos++) {
									const ch = fl[pos];
									if (ch === "e") {
										const attached = fl.slice(pos + 1);
										if (attached) scriptPayloads.push(attached);
										else if (k + 1 < toks.length) scriptPayloads.push(toks[++k]);
										break;
									}
									if (ch === "C") {
										const dirArg = fl.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
										if (dirArg) clauseChdirs = [...clauseChdirs, dirArg];
										break;
									}
									if (ch === "r") {
										const reqArg = fl.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
										if (reqArg) rubyReqArgs.push(reqArg);
										break;
									}
									if (ch === "I") {
										const incArg = fl.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
										for (const d of String(incArg || "").split(path.delimiter)) {
											if (d.trim()) rubyIncludeDirs.push(d.trim());
										}
										break;
									}
									if ("FKxE".includes(ch)) {
										if (pos + 1 >= fl.length && k + 1 < toks.length) k++;
										break;
									}
								}
								continue;
							}
							if (/^\d*<<<$/.test(fl) && k + 1 < toks.length) {
								scriptPayloads.push(toks[++k]);
								continue;
							}
							const gluedHereRb = fl.match(/^\d*<<<([\s\S]+)$/);
							if (gluedHereRb) { scriptPayloads.push(gluedHereRb[1]); continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
							if (!fl.startsWith("-")) {
								const body = readShellInputFile(fl, clauseChdirs, baseCwd);
								if (body) scriptPayloads.push(body);
								break;
							}
						} else {
							if (/^\d*<<<$/.test(fl) && k + 1 < toks.length) { scriptPayloads.push(toks[++k]); continue; }
							const othGluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
							if (othGluedHere) { scriptPayloads.push(othGluedHere[1]); continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
							if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
							if (head === "deno" && (fl === "eval" || fl === "run")) {
								let evalIdx = k + 1;
								while (evalIdx < toks.length) {
									const evTok = toks[evalIdx];
									if (evTok === "--") { evalIdx += 1; break; }
									if (!/^--?[a-zA-Z]/.test(evTok)) break;
									if (/^(?:--ext|--import-map|--config|-c|--lock|--preload|--conditions|--env-file|--location|--cert|--seed|--log-level|-L|--v8-flags|--permission-set|-P)$/.test(evTok) && evalIdx + 1 < toks.length) {
										evalIdx += 2;
									} else {
										evalIdx += 1;
									}
								}
								if (evalIdx < toks.length) {
									if (fl === "eval") scriptPayloads.push(toks[evalIdx]);
									else {
										const body = readShellInputFile(toks[evalIdx], clauseChdirs, baseCwd);
										if (body) scriptPayloads.push(body);
									}
								}
								break;
							}
							const isPerl = /^perl(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
							const isRubyHead = /^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
							const isBunHead = /^bun(?:\.exe)?$/i.test(head);
							if (isPerl || isRubyHead) {
								if (/^--(?:encoding|external-encoding|internal-encoding)$/.test(fl) && k + 1 < toks.length) { k++; continue; }
								if (fl.startsWith("--")) continue;
								if (fl.startsWith("-") && fl.length > 1) {
									for (let pos = 1; pos < fl.length; pos++) {
										const ch = fl[pos];
										if (ch === "e" || (isPerl && ch === "E")) {
											const attached = fl.slice(pos + 1);
											if (attached) scriptPayloads.push(attached);
											else if (k + 1 < toks.length) scriptPayloads.push(toks[++k]);
											break;
										}
										if (isRubyHead) {
											if (ch === "C") {
												const dirArg = fl.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
												if (dirArg) clauseChdirs = [...clauseChdirs, dirArg];
												break;
											}
											if (ch === "I") {
												const incArg = fl.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
												if (incArg) {
													for (const dirEntry of String(incArg).split(path.delimiter)) {
														const trimmedDir = dirEntry.trim();
														if (trimmedDir) rubyIncludeDirs.push(trimmedDir);
													}
												}
												break;
											}
											if (ch === "r") {
												const reqArg = fl.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
												if (reqArg) rubyReqArgs.push(reqArg);
												break;
											}
											if ("EFKx".includes(ch)) {
												if (pos + 1 >= fl.length && k + 1 < toks.length) k++;
												break;
											}
										} else {
											if ("IMm".includes(ch)) {
												if (pos + 1 >= fl.length && k + 1 < toks.length) k++;
												break;
											}
											if ("CDx".includes(ch)) break;
										}
									}
									continue;
								}
								if (scriptPayloads.length === 0) {
									const body = readShellInputFile(fl, clauseChdirs, baseCwd);
									if (body) scriptPayloads.push(body);
									break;
								}
								continue;
							}
							if (isBunHead && fl === "run") continue;
							if (isBunHead && /^(?:--preload|-r)$/.test(fl) && k + 1 < toks.length) {
								const reqBody = readPreloadScriptBody(toks[++k], clauseChdirs, baseCwd, readShellInputFile);
								if (reqBody) scriptPayloads.push(reqBody);
								continue;
							}
							if (isBunHead && fl.startsWith("--preload=")) {
								const reqBody = readPreloadScriptBody(fl.slice("--preload=".length), clauseChdirs, baseCwd, readShellInputFile);
								if (reqBody) scriptPayloads.push(reqBody);
								continue;
							}
							if (isBunHead && fl === "--cwd" && k + 1 < toks.length) {
								clauseChdirs = [...clauseChdirs, toks[++k]];
								continue;
							}
							if (isBunHead && fl.startsWith("--cwd=")) {
								const d = fl.slice("--cwd=".length);
								if (d) clauseChdirs = [...clauseChdirs, d];
								continue;
							}
							if (isBunHead && /^(?:--config|-c|--env-file|--conditions|--tsconfig-override|--define|-d|--loader|--port|--user-agent|--origin)$/.test(fl) && k + 1 < toks.length) { k++; continue; }
							if (!isBunHead && /^(?:-r|--require|--import|--loader|--experimental-loader|--preload)$/.test(fl) && k + 1 < toks.length) {
								const reqBody = readPreloadScriptBody(toks[++k], clauseChdirs, baseCwd, readShellInputFile);
								if (reqBody) scriptPayloads.push(reqBody);
								continue;
							}
							if (!isBunHead && /^(?:--require|--import|--loader|--experimental-loader|--preload)=/.test(fl)) {
								const reqBody = readPreloadScriptBody(fl.slice(fl.indexOf("=") + 1), clauseChdirs, baseCwd, readShellInputFile);
								if (reqBody) scriptPayloads.push(reqBody);
								continue;
							}
							if (!isBunHead && NODE_VALUE_FLAGS.has(fl) && k + 1 < toks.length) { k++; continue; }
							if (/^(?:-e|-p|--eval|--print)$/.test(fl) && k + 1 < toks.length) {
								scriptPayloads.push(toks[++k]);
								continue;
							}
							if (fl.startsWith("--eval=")) { scriptPayloads.push(fl.slice("--eval=".length)); continue; }
							if (fl.startsWith("--print=")) { scriptPayloads.push(fl.slice("--print=".length)); continue; }
							const attM = fl.match(/^-(?!-)[A-Za-df-oq-z]*[ep]+([\s\S]*)$/);
							if (attM && !fl.startsWith("--")) {
								if (attM[1]) scriptPayloads.push(attM[1]);
								else if (k + 1 < toks.length) scriptPayloads.push(toks[++k]);
								continue;
							}
							if (!fl.startsWith("-")) {
								if (scriptPayloads.length === 0) {
									const body = readShellInputFile(fl, clauseChdirs, baseCwd);
									if (body) scriptPayloads.push(body);
								}
								break;
							}
						}
					}
					for (const reqArg of rubyReqArgs) {
						const reqBody = readPreloadScriptBody(reqArg, clauseChdirs, baseCwd, readShellInputFile, [".rb"], rubyIncludeDirs);
						if (reqBody) scriptPayloads.push(reqBody);
					}
					const interpRedirSlice = toks.slice(i + 1);
					if (Array.isArray(toks.quoted)) interpRedirSlice.quoted = toks.quoted.slice(i + 1);
					if (Array.isArray(toks.redirOpQuoted)) interpRedirSlice.redirOpQuoted = toks.redirOpQuoted.slice(i + 1);
					for (const redirBody of extractInputRedirsFromTokens(interpRedirSlice, clauseChdirs, baseCwd)) {
						scriptPayloads.push(redirBody);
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
					const isHashCommentLang = /^(?:py(?:thon|py)?|ruby|perl|php)/i.test(head);
					const isRubyScript = /^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
					const isPythonScript = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
					const allPayloads = [];
					for (const rawCode of scriptPayloads) {
						if (!rawCode) continue;
						allPayloads.push(rawCode);
						if (isRubyScript) {
							for (const expr of extractRubyInterpolations(rawCode)) {
								if (expr) allPayloads.push(expr);
							}
						}
						if (isPythonScript) {
							for (const expr of extractPythonFStringExprs(rawCode)) {
								if (expr) allPayloads.push(expr);
							}
						}
						if (!isHashCommentLang) {
							for (const expr of extractJsTemplateExprs(rawCode)) {
								if (expr) allPayloads.push(expr);
							}
						}
					}
					for (const rawCode of allPayloads) {
						if (!rawCode) continue;
						const code = foldSimpleStringConcats(stripScriptComments(rawCode, { isHashCommentLang, isRuby: isRubyScript }));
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
							if (/(?:^|[\\/])(?:rm|gh|codex|claude|agy|muse|opencode|gemini|sh|bash|send(?:-cloud)?\.js|gcloud)$/i.test(parts[0])) {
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
							if (parts.length > 0 && /(?:^|[\\/])(?:rm|gh|codex|claude|agy|muse|opencode|gemini|sh|bash|send(?:-cloud)?\.js|gcloud)$/i.test(parts[0])) {
								visit(parts.map(shellQuoteTok).join(" "), depth + 1, clauseChdirs);
							}
						}
						for (const lit of extractQuotedStringLiterals(code)) {
							if (lit && /(?:^|[^A-Za-z0-9_])(?:rm|gh|codex|claude|agy|muse|opencode|gemini|send(?:-cloud)?\.js|gcloud)\b/i.test(lit)) {
								visit(lit, depth + 1, clauseChdirs);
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
										let body = "";
										for (qi = p + 1; qi < code.length; qi++) {
											if (code[qi] === "\\" && qi + 1 < code.length) { body += code[++qi]; continue; }
											if (pairs[open] && code[qi] === open) { d++; body += code[qi]; continue; }
											if (code[qi] === close) { if (--d === 0) break; body += code[qi]; continue; }
											body += code[qi];
										}
										if (body && /(?:^|[^A-Za-z0-9_])(?:rm|gh|codex|claude|agy|muse|opencode|gemini|send(?:-cloud)?\.js|gcloud)\b/i.test(body)) {
											visit(body, depth + 1, clauseChdirs);
										}
									}
								}
							}
						}
						if (/(?:(?:::)|\b)FileUtils(?:\.|::)/.test(code)) {
							const rbVars = new Map();
							const expandRbStr = (s) => s
								.replace(/(?<!\\)#\{\s*((?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*)\s*\}/g, (m, n) => (rbVars.has(n) ? rbVars.get(n) : m))
								.replace(/(?<!\\)#(@@?[A-Za-z_][A-Za-z0-9_]*|\$[A-Za-z_][A-Za-z0-9_]*)/g, (m, n) => (rbVars.has(n) ? rbVars.get(n) : m));
							const assignRe = /(?:^|[;\n\r{}])\s*((?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(?:'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)")/g;
							let am;
							while ((am = assignRe.exec(code)) !== null) {
								const val = am[2] !== undefined ? am[2] : expandRbStr(am[3]);
								rbVars.set(am[1], val);
							}
							const fuHeadRe = /(?:(?:::)|\b)FileUtils(?:\.|::)(?:rm_rf|rm_r|rmtree|remove_dir|remove_entry|remove_entry_secure)[ \t]*/g;
							let fm;
							while ((fm = fuHeadRe.exec(code)) !== null) {
								let pos = fuHeadRe.lastIndex;
								let argText = "";
								if (code[pos] === "(") {
									let depthP = 1;
									let endP = pos + 1;
									let qChar = "";
									for (; endP < code.length && depthP > 0; endP++) {
										const ch = code[endP];
										if (qChar) {
											if (ch === "\\" && endP + 1 < code.length) { endP++; continue; }
											if (ch === qChar) qChar = "";
											continue;
										}
										if (ch === "'" || ch === '"') { qChar = ch; continue; }
										if (ch === "(") depthP++;
										else if (ch === ")") depthP--;
									}
									argText = code.slice(pos + 1, depthP === 0 ? endP - 1 : endP);
								} else {
									let endP = pos;
									let qChar = "";
									for (; endP < code.length; endP++) {
										const ch = code[endP];
										if (qChar) {
											if (ch === "\\" && endP + 1 < code.length) { endP++; continue; }
											if (ch === qChar) qChar = "";
											continue;
										}
										if (ch === "'" || ch === '"') { qChar = ch; continue; }
										if (ch === "\n" || ch === "\r" || ch === ";" || ch === "#") break;
									}
									argText = code.slice(pos, endP);
									// Trim trailing Ruby statement modifiers (if/unless/while/until/rescue) outside quotes
									let mq = "";
									for (let mi = 0; mi < argText.length; mi++) {
										const mc = argText[mi];
										if (mq) {
											if (mc === "\\" && mi + 1 < argText.length) { mi++; continue; }
											if (mc === mq) mq = "";
											continue;
										}
										if (mc === "'" || mc === '"') { mq = mc; continue; }
										if (/\s/.test(mc) && /^\s+(?:if|unless|while|until|rescue|or|and)\b/.test(argText.slice(mi))) {
											argText = argText.slice(0, mi);
											break;
										}
									}
								}
								const parts = argText.replace(/^\s*\[|\]\s*$/g, "").split(",");
								for (const rawPart of parts) {
									const part = rawPart.trim();
									if (!part || /^[A-Za-z_][A-Za-z0-9_]*\s*:/.test(part)) continue;
									const sq = part.match(/^'([^'\\]*(?:\\.[^'\\]*)*)'$/);
									const dq = !sq && part.match(/^"([^"\\]*(?:\\.[^"\\]*)*)"$/);
									let target = null;
									if (sq) target = sq[1];
									else if (dq) target = expandRbStr(dq[1]);
									else if (/^(?:@@?|[$])?[A-Za-z_][A-Za-z0-9_]*$/.test(part) && rbVars.has(part)) target = rbVars.get(part);
									if (target) visit(`rm -rf ${shellQuoteTok(target)}`, depth + 1, clauseChdirs);
								}
							}
						}
					}
				}
			}
		}
		if (outState) {
			outState.chdirs = chdirsForScope("");
			outState.dirStack = stackForScope("").map((arr) => [...arr]);
			outState.prevChdirs = prevChdirsForScope("");
		}
		return chdirsForScope("");
	};
	visitImpl(command, 0, [], null);
	return out;
}

/** email-send-guard */
function emailSend(command, data) {
	// CR-2: approved mail channels (mail-send.mjs --ax/--discord/--receipt),
	// forged --session, and direct Graph/SMTP sends are classified first.
	try {
		const { classifyMailCommand } = require("./mail-command-classifier.cjs");
		const mail = classifyMailCommand(command, data);
		if (mail) return mail;
	} catch { /* classifier unavailable: fall through to legacy patterns */ }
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

function normalizeGithubOrg(org) {
	return String(org || "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
}

function findRootForConfig(cwd) {
	let dir = path.resolve(cwd || process.cwd());
	for (let i = 0; i < 12; i++) {
		if (
			fs.existsSync(path.join(dir, "config", "tier-profile.json"))
			|| fs.existsSync(path.join(dir, "config", "deploy-gate.json"))
			|| fs.existsSync(path.join(dir, ".git"))
		) {
			return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return path.resolve(cwd || process.cwd());
}

function loadAllowedGithubOrgs(cwd, data) {
	if (data && Array.isArray(data.allowedGithubOrgs)) {
		return [...new Set(data.allowedGithubOrgs.map(normalizeGithubOrg).filter(Boolean))];
	}
	if (typeof process.env.NAIA_ALLOWED_GITHUB_ORGS === "string" && process.env.NAIA_ALLOWED_GITHUB_ORGS.trim()) {
		return [...new Set(process.env.NAIA_ALLOWED_GITHUB_ORGS.split(",").map(normalizeGithubOrg).filter(Boolean))];
	}
	const root = findRootForConfig(cwd);
	for (const rel of [path.join("config", "tier-profile.json"), path.join("config", "deploy-gate.json")]) {
		try {
			const doc = JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
			const arr = Array.isArray(doc?.allowedGithubOrgs)
				? doc.allowedGithubOrgs
				: (Array.isArray(doc?.harness?.allowedGithubOrgs) ? doc.harness.allowedGithubOrgs : null);
			if (arr && arr.length) return [...new Set(arr.map(normalizeGithubOrg).filter(Boolean))];
		} catch {}
	}
	try {
		const { execSync } = require("child_process");
		const origin = execSync("git remote get-url origin", { cwd, timeout: 3000, stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
		const m = origin.match(/github\.com[:/]([^/\s]+)\//i);
		if (m && m[1]) return [normalizeGithubOrg(m[1])];
	} catch {}
	return [];
}

function isAllowedRepo(repoSpec, allowedOrgs) {
	if (!allowedOrgs.length) return false;
	const lower = String(repoSpec || "").trim().toLowerCase();
	return allowedOrgs.some((org) => lower.startsWith(`${org}/`));
}

function isAllowedGithubUrl(url, allowedOrgs) {
	if (!allowedOrgs.length) return false;
	const lower = String(url || "").toLowerCase();
	return allowedOrgs.some((org) => lower.includes(`github.com/${org}/`) || lower.includes(`github.com:${org}/`));
}

function findExternalUpstream(cwd, allowedOrgs) {
	try {
		const { execSync } = require("child_process");
		const out = execSync("git remote -v", { cwd, timeout: 3000, stdio: ["pipe", "pipe", "pipe"] }).toString();
		const lines = out.split("\n").filter(Boolean);
		for (const line of lines) {
			const m = line.match(/\t([^\s]+)/);
			if (!m) continue;
			const url = m[1];
			if (url.includes("github.com") && !isAllowedGithubUrl(url, allowedOrgs)) return url;
		}
	} catch {
		// git not available or not a repo — safe to ignore
	}
	return null;
}

/** pr-guard — block GitHub writes to repos outside configured allowedGithubOrgs (fail-closed via adapter) */
function prGuard(command, data) {
	const cwd = (data && data.cwd) || process.cwd();
	const allowedOrgs = loadAllowedGithubOrgs(cwd, data);
	const orgLabel = allowedOrgs.length ? allowedOrgs.map((o) => `${o}/*`).join(", ") : "허용된 조직(allowedGithubOrgs)";
	const repoHint = allowedOrgs.length ? `--repo ${allowedOrgs[0]}/<repo>` : "--repo <allowed-org>/<repo>";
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
			const badRepo = repos.find((r) => !isAllowedRepo(r, allowedOrgs));
			if (badRepo) {
				return {
					reason:
						`[Guard] 외부 repo 쓰기 차단: --repo ${badRepo}\n` +
						`${orgLabel} 외의 repo 대상 쓰기 작업은 저장소 메인테이너의 명시적 승인이 필요합니다.\n` +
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
			const badRepo = repos.find((r) => !isAllowedRepo(r, allowedOrgs));
			if (!badRepo) continue;
			return {
				reason:
					`[Guard] 외부 repo 쓰기 차단: --repo ${badRepo}\n` +
					`${orgLabel} 외의 repo 대상 쓰기 작업은 저장소 메인테이너의 명시적 승인이 필요합니다.\n` +
					"승인 후 직접 실행하거나 이 세션에서 명시적으로 승인을 요청하세요.",
			};
		}
		const externalRemote = findExternalUpstream(cwd, allowedOrgs);
		if (externalRemote) {
			return {
				reason:
					`[Guard] GitHub 쓰기 차단 — --repo 미지정 + 외부 upstream 감지\n` +
					`CWD(${cwd})에 외부 remote가 있습니다: ${externalRemote}\n` +
					`${repoHint} 를 명시하거나 저장소 메인테이너의 승인 후 직접 실행하세요.`,
			};
		}
		return {
			reason:
				"[Guard] GitHub 쓰기 차단 (--repo 미지정)\n" +
				`대상 repo를 확인할 수 없습니다. ${repoHint} 를 명시하거나 ` +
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
	const baseDir = currentDir;
	const scopeDirs = new Map([["", baseDir]]);
	const scopeStacks = new Map([["", []]]);
	const scopePrevDirs = new Map([["", null]]);
	const dirForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopeDirs.has(key)) return scopeDirs.get(key);
			const dot = key.lastIndexOf(".");
			if (dot < 0) return scopeDirs.get("") || baseDir;
			key = key.slice(0, dot);
		}
	};
	const prevDirForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopePrevDirs.has(key)) return scopePrevDirs.get(key);
			const dot = key.lastIndexOf(".");
			if (dot < 0) return scopePrevDirs.get("") ?? null;
			key = key.slice(0, dot);
		}
	};
	const dirStackForScope = (scope) => {
		const sKey = String(scope || "");
		if (scopeStacks.has(sKey)) return scopeStacks.get(sKey);
		let key = sKey;
		let parentStack = [];
		while (true) {
			const dot = key.lastIndexOf(".");
			if (dot < 0) { parentStack = scopeStacks.get("") || []; break; }
			key = key.slice(0, dot);
			if (scopeStacks.has(key)) { parentStack = scopeStacks.get(key); break; }
		}
		const copy = [...parentStack];
		scopeStacks.set(sKey, copy);
		return copy;
	};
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
	const allClauses = collectAllClauses(command, initCwd || process.cwd());
	for (const tokens of allClauses) {
		if (tokens[0] === "<depth-exceeded>") {
			return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
		}
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		const isTopScope = !tokens.depth || Boolean(tokens.evalSameShell);
		const clauseScope = tokens.evalSameShell ? String(tokens.evalParentScope || "") : String(tokens.scope || "");
		const cdToks = isTopScope ? unwrapCd(tokens) : null;
		const cdHead = cdToks ? path.basename(cdToks[0] || "").toLowerCase() : "";
		if ((cdHead === "cd" || cdHead === "pushd") && isTopScope && !tokens.inPipelineOrBg) {
			let target = "";
			for (let k = 1; k < cdToks.length; k++) {
				if (cdToks[k] === "--") { target = cdToks[k + 1] || ""; break; }
				if (cdToks[k].startsWith("-") && cdToks[k] !== "-") continue;
				target = cdToks[k];
				break;
			}
			const curScopeDir = dirForScope(clauseScope);
			if (target === "-") {
				const prev = prevDirForScope(clauseScope);
				if (prev !== null) {
					if (cdHead === "pushd") dirStackForScope(clauseScope).push(curScopeDir);
					scopePrevDirs.set(clauseScope, curScopeDir);
					scopeDirs.set(clauseScope, prev);
				}
			} else {
				if (cdHead === "pushd") dirStackForScope(clauseScope).push(curScopeDir);
				scopePrevDirs.set(clauseScope, curScopeDir);
				scopeDirs.set(clauseScope, applyDirTarget(curScopeDir, target));
			}
			continue;
		}
		if (cdHead === "popd" && isTopScope && !tokens.inPipelineOrBg) {
			const st = dirStackForScope(clauseScope);
			if (st.length > 0) {
				scopePrevDirs.set(clauseScope, dirForScope(clauseScope));
				scopeDirs.set(clauseScope, st.pop());
			}
			continue;
		}
		let effectiveDir = Array.isArray(tokens.inheritedChdirs) ? baseDir : dirForScope(clauseScope);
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
	const candidates = [
		...(allClauses.length === 0 ? [stripped] : []),
		...(core.extractExecutableSubstitutions ? core.extractExecutableSubstitutions(command) : []),
	];
	// Split only on statement separators. A pipe is overwhelmingly ordinary usage
	// (`... | xargs rm`) and splitting on it produced false positives.
	for (const candidate of candidates) {
		for (const segment of candidate.split(/&&|\|\||;|\n/)) {
			const match = segment.match(/(?:^|\s)rm(\s+.*)?$/);
			if (!match) continue;
			const args = (match[1] || "").trim().split(/\s+/).filter(Boolean);
			const hit = checkRmTokens(["rm", ...args], home, baseDir);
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
