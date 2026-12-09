"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {PYTHON_BIN_RE,NODE_BIN_RE,OTHER_SCRIPT_BIN_RE,DIRECT_SCRIPT_EXT_RE,UV_TWO_ARG_FLAGS,NODE_TWO_ARG_FLAGS,isInterpreterName,isShellBin,skipLeadingCommandWrappers,extractFileTransferOp,resolvePlaceholderScript}=require("./bash-artifact-wrappers.cjs");
const {expandHomePath}=require("./bash-artifact-context.cjs");
const {parseNpmRunner, parsePnpmYarnRunner, peelPythonTaskRunner}=require("../core/pipe-payload-helpers.cjs");
function extractScriptFromTokens(rawTokens, effectiveCwd, context = {}) {
	const tokens = [...rawTokens];
	const redirOpQuoted = Array.isArray(rawTokens.redirOpQuoted) ? [...rawTokens.redirOpQuoted] : (Array.isArray(rawTokens.quoted) ? [...rawTokens.quoted] : tokens.map(() => false));
	const scanInterpRedir = (arr, pos) => {
		if (redirOpQuoted[pos]) return null;
		const tk = String(arr[pos] || "");
		if (/^(?:0)?<<<$/.test(tk)) return { span: pos + 1 < arr.length ? 2 : 1, here: pos + 1 < arr.length ? arr[pos + 1] : "" };
		const gluedHere = tk.match(/^(?:0)?<<<([\s\S]+)$/);
		if (gluedHere) return { span: 1, here: gluedHere[1] };
		if (/^(?:0)?<$/.test(tk)) return { span: pos + 1 < arr.length ? 2 : 1, inFile: pos + 1 < arr.length ? arr[pos + 1] : null };
		const gluedIn = tk.match(/^(?:0)?<(?![<&(>])(.+)$/);
		if (gluedIn) return { span: 1, inFile: gluedIn[1] };
		if (/^(?:\d+|&)?(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(tk)) return { span: pos + 1 < arr.length ? 2 : 1 };
		if (/^(?:\d+|&)?(?:<<-|<<|<>|<&|>&|>\||>>|>|<).+$/.test(tk)) return { span: 1 };
		return null;
	};
	context.effectiveCwd = context.effectiveCwd || effectiveCwd;
	let idx = skipLeadingCommandWrappers(tokens, 0, context);
	effectiveCwd = context.effectiveCwd || effectiveCwd;

	if (idx >= tokens.length) return null;
	let cmdToken = tokens[idx];
	let cmdBase = path.basename(cmdToken).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();

	const resolvePythonModule = (modName, baseCwd) => {
		if (!modName) return null;
		const modParts = String(modName).split(".").filter(Boolean);
		const modRel = modParts.join("/");
		const searchRoots = [];
		const rawPyPath = context && context.pythonPath ? String(context.pythonPath) : "";
		if (rawPyPath) {
			for (const part of rawPyPath.split(path.delimiter === ";" ? /[;:]/ : ":")) {
				const trimmed = part.trim();
				const resolvedRoot = !trimmed ? baseCwd : path.resolve(baseCwd, expandHomePath(trimmed));
				if (!searchRoots.includes(resolvedRoot)) searchRoots.push(resolvedRoot);
			}
		}
		if (!searchRoots.includes(baseCwd)) searchRoots.push(baseCwd);

		for (const rootDir of searchRoots) {
			const pyFile = `${modRel}.py`;
			const pkgMain = `${modRel}/__main__.py`;
			const pkgInit = `${modRel}/__init__.py`;
			const existing = [];
			const checkFile = (rel) => {
				try {
					const abs = path.resolve(rootDir, rel);
					return fs.existsSync(abs) && fs.statSync(abs).isFile();
				} catch {
					return false;
				}
			};
			let primary = null;
			let isPkgMain = false;
			if (checkFile(pyFile)) {
				primary = pyFile;
			} else if (checkFile(pkgMain)) {
				primary = pkgMain;
				isPkgMain = true;
			} else if (checkFile(pkgInit)) {
				primary = pkgInit;
			}
			if (primary) {
				const initLimit = isPkgMain ? modParts.length : modParts.length - 1;
				let acc = "";
				for (let pi = 0; pi < initLimit; pi++) {
					acc = acc ? `${acc}/${modParts[pi]}` : modParts[pi];
					const initRel = `${acc}/__init__.py`;
					if (initRel !== primary && checkFile(initRel)) existing.push(initRel);
				}
				return existing.length
					? { scriptArg: primary, cwd: rootDir, preloadScripts: existing }
					: { scriptArg: primary, cwd: rootDir };
			}
		}
		if (modName.includes(".")) {
			const topPkg = modRel.split("/")[0];
			for (const rootDir of searchRoots) {
				const topPkgAbs = path.resolve(rootDir, topPkg);
				try {
					if (fs.existsSync(topPkgAbs) && fs.statSync(topPkgAbs).isDirectory()) {
						return { scriptArg: `${modRel}.py`, cwd: rootDir };
					}
				} catch {
					/* ignore */
				}
			}
		}
		// External/stdlib module (e.g. pytest, unittest, pip): -m consumes the rest of argv
		return null;
	};

	let runCwd = effectiveCwd;

	// Recursively peel runner prefixes (uv/poetry/pipenv/pdm run, npx/pnpx/bunx/pnpm/yarn) and interleaved wrappers (env, etc.)
	for (let peelGuard = 0; peelGuard < 6 && idx < tokens.length; peelGuard++) {
		if (cmdBase === "uvx") {
			idx++;
			while (idx < tokens.length) {
				const tok = tokens[idx];
				if (tok === "--") { idx++; break; }
				if (tok === "--directory" && idx + 1 < tokens.length) {
					runCwd = path.resolve(runCwd, expandHomePath(tokens[idx + 1]));
					idx += 2;
					continue;
				}
				if (tok.startsWith("--directory=")) {
					runCwd = path.resolve(runCwd, expandHomePath(tok.slice("--directory=".length)));
					idx++;
					continue;
				}
				if ((UV_TWO_ARG_FLAGS.has(tok) || /^(?:--constraints|-c|--overrides|--build-constraints|-b|--exclude-newer-package|--config-settings-package)$/.test(tok)) && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				if (tok.startsWith("-")) { idx++; continue; }
				break;
			}
			context.effectiveCwd = runCwd;
			effectiveCwd = runCwd;
			idx = skipLeadingCommandWrappers(tokens, idx, context);
			effectiveCwd = context.effectiveCwd || effectiveCwd;
			runCwd = effectiveCwd;
			if (idx >= tokens.length) return null;
			cmdToken = tokens[idx];
			cmdBase = path.basename(cmdToken).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
			if (/^(?:uv|uvx|poetry|pipenv|pdm|hatch|rye|npx|pnpx|bunx|pnpm|yarn|npm)$/i.test(cmdBase)) continue;
			if (isInterpreterName(cmdBase)) break;
			return resolvePlaceholderScript(cmdToken, context);
		}
		if (cmdBase === "pdm" || cmdBase === "hatch" || cmdBase === "rye" || cmdBase === "pipenv") {
			const parsed = peelPythonTaskRunner(cmdBase, tokens, idx + 1);
			if (parsed && parsed.isRun && parsed.nextIdx < tokens.length) {
				for (const cd of parsed.chdirs) runCwd = path.resolve(runCwd, expandHomePath(cd));
				if (parsed.headOverride) {
					tokens[parsed.nextIdx] = parsed.headOverride;
				}
				context.effectiveCwd = runCwd;
				effectiveCwd = runCwd;
				idx = skipLeadingCommandWrappers(tokens, parsed.nextIdx, context);
				effectiveCwd = context.effectiveCwd || effectiveCwd;
				runCwd = effectiveCwd;
				if (idx >= tokens.length) return null;
				cmdToken = tokens[idx];
				cmdBase = path.basename(cmdToken).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
				if (/^(?:uv|uvx|poetry|pipenv|pdm|hatch|rye|npx|pnpx|bunx|pnpm|yarn|npm)$/i.test(cmdBase)) continue;
				if (isInterpreterName(cmdBase)) break;
				return resolvePlaceholderScript(cmdToken, context);
			}
		}
		if (cmdBase === "uv" || cmdBase === "poetry") {
			let runIdx = idx + 1;
			while (runIdx < tokens.length) {
				const tok = tokens[runIdx];
				if (tok === "--") { runIdx = tokens.length; break; }
				if (!tok.startsWith("-")) break;
				if ((tok === "--directory" || (cmdBase === "poetry" && tok === "-C")) && runIdx + 1 < tokens.length) {
					runCwd = path.resolve(runCwd, expandHomePath(tokens[runIdx + 1]));
					runIdx += 2;
					continue;
				}
				if (tok.startsWith("--directory=")) {
					runCwd = path.resolve(runCwd, expandHomePath(tok.slice("--directory=".length)));
					runIdx++;
					continue;
				}
				if (cmdBase === "poetry" && tok.startsWith("-C") && tok.length > 2) {
					runCwd = path.resolve(runCwd, expandHomePath(tok.slice(2)));
					runIdx++;
					continue;
				}
				if (UV_TWO_ARG_FLAGS.has(tok) && runIdx + 1 < tokens.length) {
					runIdx += 2;
					continue;
				}
				runIdx++;
			}
			if (runIdx < tokens.length && tokens[runIdx] === "run") {
				idx = runIdx + 1;
				while (idx < tokens.length) {
					const tok = tokens[idx];
					if (tok === "--") {
						idx++;
						break;
					}
					if ((tok === "--directory" || (cmdBase === "poetry" && tok === "-C")) && idx + 1 < tokens.length) {
						runCwd = path.resolve(runCwd, expandHomePath(tokens[idx + 1]));
						idx += 2;
						continue;
					}
					if (tok.startsWith("--directory=")) {
						runCwd = path.resolve(runCwd, expandHomePath(tok.slice("--directory=".length)));
						idx++;
						continue;
					}
					if (cmdBase === "poetry" && tok.startsWith("-C") && tok.length > 2) {
						runCwd = path.resolve(runCwd, expandHomePath(tok.slice(2)));
						idx++;
						continue;
					}
					if (cmdBase === "uv" || cmdBase === "poetry") {
						if ((tok === "-m" || tok === "--module") && idx + 1 < tokens.length) {
							context.effectiveCwd = runCwd;
							return resolvePythonModule(tokens[idx + 1], runCwd);
						}
						if (tok.startsWith("--module=")) {
							const modTarget = tok.slice("--module=".length);
							context.effectiveCwd = runCwd;
							return modTarget ? resolvePythonModule(modTarget, runCwd) : null;
						}
						if (tok.startsWith("-m") && tok.length > 2) {
							context.effectiveCwd = runCwd;
							return resolvePythonModule(tok.slice(2), runCwd);
						}
					}
					if (cmdBase === "uv") {
						if ((tok === "--script" || tok === "--gui-script") && idx + 1 < tokens.length) {
							context.effectiveCwd = runCwd;
							return resolvePlaceholderScript(tokens[idx + 1], context);
						}
						if (tok.startsWith("--script=") || tok.startsWith("--gui-script=")) {
							const target = tok.slice(tok.indexOf("=") + 1);
							context.effectiveCwd = runCwd;
							if (target) return resolvePlaceholderScript(target, context);
						}
					}
					if (UV_TWO_ARG_FLAGS.has(tok) && idx + 1 < tokens.length) {
						idx += 2;
						continue;
					}
					if (tok.startsWith("-")) {
						idx++;
						continue;
					}
					break;
				}
				context.effectiveCwd = runCwd;
				effectiveCwd = runCwd;
				idx = skipLeadingCommandWrappers(tokens, idx, context);
				effectiveCwd = context.effectiveCwd || effectiveCwd;
				runCwd = effectiveCwd;
				if (idx >= tokens.length) return null;
				cmdToken = tokens[idx];
				cmdBase = path.basename(cmdToken).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
				if (/^(?:uv|uvx|poetry|pipenv|pdm|hatch|rye|npx|pnpx|bunx|pnpm|yarn|npm)$/i.test(cmdBase)) continue;
				if (isInterpreterName(cmdBase)) break;
				return resolvePlaceholderScript(cmdToken, context);
			}
			break;
		}

		// Handle npx / pnpx / bunx / pnpm / yarn / npm exec invoking tsx / ts-node / node / direct scripts / -c
		if (/^(?:npx|pnpx|bunx|npm)$/i.test(cmdBase)) {
			const parsed = parseNpmRunner(tokens, idx + 1, /^npm$/i.test(cmdBase));
			effectiveCwd = (context && context.effectiveCwd) || effectiveCwd;
			runCwd = effectiveCwd;
			if (!parsed.isExec) break;
			if (parsed.callCmd !== null) {
				return { inlineCommand: parsed.callCmd, inlineCode: `${cmdBase} ${parsed.callFlag}` };
			}
			if (parsed.nextIdx < tokens.length) {
				idx = skipLeadingCommandWrappers(tokens, parsed.nextIdx, context);
				effectiveCwd = (context && context.effectiveCwd) || effectiveCwd;
				runCwd = effectiveCwd;
				if (idx >= tokens.length) return null;
				cmdToken = tokens[idx];
				cmdBase = path.basename(cmdToken).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
				continue;
			}
			break;
		}
		if (/^(?:pnpm|yarn)$/i.test(cmdBase)) {
			const parsed = parsePnpmYarnRunner(tokens, idx + 1, true);
			for (const chdirVal of parsed.chdirs) {
				if (chdirVal && context) {
					context.effectiveCwd = path.resolve(context.effectiveCwd || effectiveCwd, expandHomePath(chdirVal));
				}
			}
			effectiveCwd = (context && context.effectiveCwd) || effectiveCwd;
			runCwd = effectiveCwd;
			if (parsed.isExec && parsed.shellCmd !== null) {
				return { inlineCommand: parsed.shellCmd, inlineCode: `${cmdBase} --shell-mode` };
			}
			const scan = parsed.isExec ? parsed.nextIdx : tokens.length;
			if (scan < tokens.length) {
				idx = skipLeadingCommandWrappers(tokens, scan, context);
				effectiveCwd = (context && context.effectiveCwd) || effectiveCwd;
				runCwd = effectiveCwd;
				if (idx >= tokens.length) return null;
				cmdToken = tokens[idx];
				cmdBase = path.basename(cmdToken).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
				if (/^(?:uv|uvx|poetry|pipenv|pdm|hatch|rye|npx|pnpx|bunx|pnpm|yarn|npm)$/i.test(cmdBase)) continue;
			}
			break;
		}
		break;
	}

	if (PYTHON_BIN_RE.test(cmdBase)) {
		idx++;
		let pyHere = false;
		let pyStdinFile = null;
		let pyScript = null;
		let afterDash = false;
		while (idx < tokens.length) {
			const redir = scanInterpRedir(tokens, idx);
			if (redir) {
				if (redir.here !== undefined) pyHere = true;
				if (redir.inFile) pyStdinFile = redir.inFile;
				idx += redir.span;
				continue;
			}
			const tok = tokens[idx];
			if (!afterDash) {
				if (tok === "--command") {
					return { inlineCode: `${cmdBase} -c` };
				}
				if (tok === "--check-hash-based-pycs" && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				if (tok.startsWith("--check-hash-based-pycs=")) {
					idx++;
					continue;
				}
				if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(tok)) {
					idx++;
					continue;
				}
				if (tok === "-") {
					return { stdinProgram: cmdBase };
				}
				if (tok === "--") {
					afterDash = true;
					idx++;
					continue;
				}
				if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
					let consumedNext = false;
					for (let pos = 1; pos < tok.length; pos++) {
						const ch = tok[pos];
						if (ch === "W" || ch === "X" || ch === "Q") {
							if (pos + 1 >= tok.length && idx + 1 < tokens.length) consumedNext = true;
							break;
						}
						if (ch === "c") {
							return { inlineCode: `${cmdBase} -c` };
						}
						if (ch === "m") {
							const attached = tok.slice(pos + 1);
							const modName = attached || (idx + 1 < tokens.length ? tokens[idx + 1] : "");
							return resolvePythonModule(modName, (context && context.effectiveCwd) || effectiveCwd);
						}
					}
					idx += consumedNext ? 2 : 1;
					continue;
				}
				if (tok.startsWith("-")) {
					idx++;
					continue;
				}
			}
			if (pyScript === null) pyScript = tok;
			idx++;
		}
		if (pyScript !== null) {
			return resolvePlaceholderScript(pyScript, context);
		}
		if (pyHere) {
			return { inlineCode: `${cmdBase} <<<` };
		}
		if (pyStdinFile !== null) {
			return resolvePlaceholderScript(pyStdinFile, context);
		}
		if (context.viaXargs && Array.isArray(context.pipedCandidates) && context.pipedCandidates.length > 0) {
			return { scriptArg: context.pipedCandidates[0] };
		}
		if (context.fromPipe) {
			return { stdinProgram: cmdBase };
		}
		return null;
	}

	if (NODE_BIN_RE.test(cmdBase)) {
		idx++;
		if (cmdBase.toLowerCase().replace(/\.exe$/, "") === "bun" && tokens[idx] === "run") idx++;
		const preloadScripts = [];
		const PRELOAD_FLAG_SET = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"]);
		const PRELOAD_EQ_RE = /^(?:--require|--import|--loader|--experimental-loader|--preload)=(.+)$/;
		const attachPreloads = (res) => {
			if (!preloadScripts.length) return res;
			if (res) return { ...res, preloadScripts };
			return { scriptArg: preloadScripts[0], preloadScripts: preloadScripts.slice(1) };
		};
		let nodeHere = false;
		let nodeStdinFile = null;
		let nodeScript = null;
		let afterDash = false;
		while (idx < tokens.length) {
			const redir = scanInterpRedir(tokens, idx);
			if (redir) {
				if (redir.here !== undefined) nodeHere = true;
				if (redir.inFile) nodeStdinFile = redir.inFile;
				idx += redir.span;
				continue;
			}
			const tok = tokens[idx];
			if (!afterDash) {
				if (
					tok === "-e" || tok === "--eval" || tok === "-p" || tok === "--print" ||
					tok.startsWith("--eval=") || tok.startsWith("--print=") ||
					(tok.startsWith("-e") && tok.length > 2) ||
					(tok.startsWith("-p") && tok.length > 2)
				) {
					return attachPreloads({ inlineCode: `${cmdBase} ${tok.slice(0, 12)}` });
				}
				const preloadEq = tok.match(PRELOAD_EQ_RE);
				if (preloadEq) {
					preloadScripts.push(preloadEq[1]);
					idx++;
					continue;
				}
				if (PRELOAD_FLAG_SET.has(tok) && idx + 1 < tokens.length) {
					preloadScripts.push(tokens[idx + 1]);
					idx += 2;
					continue;
				}
				if (NODE_TWO_ARG_FLAGS.has(tok) && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				if (tok === "-") {
					return attachPreloads({ stdinProgram: cmdBase });
				}
				if (tok === "--") {
					afterDash = true;
					idx++;
					continue;
				}
				if (tok.startsWith("-")) {
					idx++;
					continue;
				}
			}
			if (nodeScript === null) nodeScript = tok;
			idx++;
		}
		if (nodeScript !== null) {
			return attachPreloads(resolvePlaceholderScript(nodeScript, context));
		}
		if (nodeHere) {
			return attachPreloads({ inlineCode: `${cmdBase} <<<` });
		}
		if (nodeStdinFile !== null) {
			return attachPreloads(resolvePlaceholderScript(nodeStdinFile, context));
		}
		if (context.viaXargs && Array.isArray(context.pipedCandidates) && context.pipedCandidates.length > 0) {
			return attachPreloads({ scriptArg: context.pipedCandidates[0] });
		}
		if (context.fromPipe) {
			return attachPreloads({ stdinProgram: cmdBase });
		}
		return attachPreloads(null);
	}

	if (cmdBase.toLowerCase().replace(/\.exe$/, "") === "deno") {
		idx++;
		if (tokens[idx] === "run") idx++;
		let denoHere = false;
		let denoStdinFile = null;
		let denoScript = null;
		let afterDash = false;
		while (idx < tokens.length) {
			const redir = scanInterpRedir(tokens, idx);
			if (redir) {
				if (redir.here !== undefined) denoHere = true;
				if (redir.inFile) denoStdinFile = redir.inFile;
				idx += redir.span;
				continue;
			}
			const tok = tokens[idx];
			if (!afterDash) {
				if (tok === "eval") return { inlineCode: "deno eval" };
				if ((tok === "--config" || tok === "-c" || tok === "--import-map" || tok === "--lock") && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				if (tok === "-") return { stdinProgram: "deno" };
				if (tok === "--") {
					afterDash = true;
					idx++;
					continue;
				}
				if (tok.startsWith("-")) {
					idx++;
					continue;
				}
			}
			if (denoScript === null) denoScript = tok;
			idx++;
		}
		if (denoScript !== null) return resolvePlaceholderScript(denoScript, context);
		if (denoHere) return { inlineCode: "deno <<<" };
		if (denoStdinFile !== null) return resolvePlaceholderScript(denoStdinFile, context);
		if (context.fromPipe) return { stdinProgram: "deno" };
		return null;
	}

	if (isShellBin(cmdBase) || cmdBase === "at" || cmdBase === "batch") {
		idx++;
		if (cmdBase === "at" || cmdBase === "batch") {
			const atHerePayloads = [];
			for (let k = idx; k < tokens.length; k++) {
				if (/^\d*<<<$/.test(tokens[k]) && k + 1 < tokens.length) {
					atHerePayloads.push(tokens[++k]);
					continue;
				}
				const glued = tokens[k].match(/^\d*<<<([\s\S]+)$/);
				if (glued) atHerePayloads.push(glued[1]);
			}
			if (atHerePayloads.length > 0) {
				return { inlineCommand: atHerePayloads.join("\n"), inlineCode: `${cmdBase} <<<` };
			}
			return { stdinProgram: cmdBase };
		}
		let stdinFlag = false;
		const herePayloads = [];
		let stdinFile = null;
		let firstScriptArg = null;
		let afterDashDash = false;
		while (idx < tokens.length) {
			const tok = tokens[idx];
			if (/^\d*<<<$/.test(tok) && idx + 1 < tokens.length) {
				herePayloads.push(tokens[idx + 1]);
				idx += 2;
				continue;
			}
			const gluedHere = tok.match(/^\d*<<<([\s\S]+)$/);
			if (gluedHere) {
				herePayloads.push(gluedHere[1]);
				idx++;
				continue;
			}
			if (/^\d*<$/.test(tok) && idx + 1 < tokens.length) {
				stdinFile = tokens[idx + 1];
				idx += 2;
				continue;
			}
			const gluedIn = tok.match(/^\d*<(?![<&(>])(.+)$/);
			if (gluedIn) {
				stdinFile = gluedIn[1];
				idx++;
				continue;
			}
			if (/^(?:\d+|&)?(?:>>|>\||>&|<>|>)$/.test(tok) && idx + 1 < tokens.length) {
				idx += 2;
				continue;
			}
			if (/^(?:\d+|&)?(?:>>|>\||>&|<>|>).+$/.test(tok)) {
				idx++;
				continue;
			}
			if (!afterDashDash) {
				if (/^-(?!-)[A-Za-z]*c$/.test(tok) || tok === "--command" || tok === "--execute") {
					let cIdx = idx + 1;
					while (cIdx < tokens.length && tokens[cIdx] === "--") cIdx++;
					if (cIdx < tokens.length) {
						return { inlineCommand: tokens[cIdx], inlineCode: `${cmdBase} ${tok}` };
					}
				}
				const eqCmd = tok.match(/^--(?:command|execute)=(.+)$/);
				if (eqCmd) {
					return { inlineCommand: eqCmd[1], inlineCode: `${cmdBase} --command=` };
				}
				if (tok === "-s") {
					stdinFlag = true;
					idx++;
					continue;
				}
				if ((tok === "-o" || tok === "+o" || tok === "-O" || tok === "+O" || tok === "--rcfile" || tok === "--init-file") && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				if (tok === "-") {
					stdinFlag = true;
					afterDashDash = true;
					idx++;
					continue;
				}
				if (tok === "--") {
					afterDashDash = true;
					idx++;
					continue;
				}
				if (tok.startsWith("-") || tok.startsWith("+")) {
					idx++;
					continue;
				}
			}
			if (!stdinFlag && firstScriptArg === null) {
				firstScriptArg = tok;
			}
			idx++;
		}
		if (herePayloads.length > 0) {
			return { inlineCommand: herePayloads.join("\n"), inlineCode: `${cmdBase} <<<` };
		}
		if (firstScriptArg !== null) {
			return resolvePlaceholderScript(firstScriptArg, context);
		}
		if (stdinFile !== null) {
			return resolvePlaceholderScript(stdinFile, context);
		}
		if (stdinFlag || context.fromPipe) {
			return { stdinProgram: cmdBase };
		}
		return null;
	}

	if (OTHER_SCRIPT_BIN_RE.test(cmdBase)) {
		const lowerBase = cmdBase.toLowerCase().replace(/\.exe$/, "");
		const isPhp = /^php(?:\d+(?:\.\d+)*)?$/.test(lowerBase);
		const isRuby = /^ruby(?:\d+(?:\.\d+)*)?$/.test(lowerBase);
		const isPerl = /^perl(?:\d+(?:\.\d+)*)?$/.test(lowerBase);
		const isRubyPerl = isRuby || isPerl;
		const isPwsh = lowerBase === "pwsh" || lowerBase === "powershell";
		idx++;
		let stdinFile = null;
		const herePayloads = [];
		while (idx < tokens.length) {
			const redir = scanInterpRedir(tokens, idx);
			if (redir) {
				if (redir.here !== undefined) herePayloads.push(redir.here);
				if (redir.inFile) stdinFile = redir.inFile;
				idx += redir.span;
				continue;
			}
			const tok = tokens[idx];
			if (tok === "--") {
				idx++;
				if (idx < tokens.length) return resolvePlaceholderScript(tokens[idx], context);
				break;
			}
			if (tok === "-") return { stdinProgram: cmdBase };
			if (isPhp) {
				if (/^--(?:run|process-begin|process-code|process-end)(?:=|$)/.test(tok)) {
					return { inlineCode: `${cmdBase} ${tok.split("=")[0]}` };
				}
				if (/^--(?:file|process-file)$/.test(tok)) {
					if (idx + 1 < tokens.length) return resolvePlaceholderScript(tokens[idx + 1], context);
					return null;
				}
				const fileEq = tok.match(/^--(?:file|process-file)=(.+)$/);
				if (fileEq) return resolvePlaceholderScript(fileEq[1], context);
				if (/^--(?:php-ini|define|zend-extension|server|docroot)$/.test(tok)) {
					idx += 2;
					continue;
				}
				if (tok.startsWith("--")) {
					idx++;
					continue;
				}
				if (tok.startsWith("-") && tok.length > 1) {
					let advance = 1;
					for (let j = 1; j < tok.length; j++) {
						const ch = tok[j];
						if (ch === "r" || ch === "B" || ch === "R" || ch === "E") {
							return { inlineCode: `${cmdBase} -${ch}` };
						}
						if (ch === "f" || ch === "F") {
							const attached = tok.slice(j + 1);
							const target = attached || (idx + 1 < tokens.length ? tokens[idx + 1] : null);
							if (target) return resolvePlaceholderScript(target, context);
							return null;
						}
						if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t") {
							if (j + 1 >= tok.length && idx + 1 < tokens.length) advance = 2;
							break;
						}
					}
					idx += advance;
					continue;
				}
			} else if (isRubyPerl) {
				if (/^--(?:encoding|external-encoding|internal-encoding)$/.test(tok)) {
					idx += 2;
					continue;
				}
				if (tok.startsWith("--")) {
					idx++;
					continue;
				}
				if (tok.startsWith("-") && tok.length > 1) {
					let advance = 1;
					for (let j = 1; j < tok.length; j++) {
						const ch = tok[j];
						if (ch === "e" || (isPerl && ch === "E")) {
							return { inlineCode: `${cmdBase} -${ch}` };
						}
						if (isRuby && ch === "E") {
							if (j + 1 >= tok.length && idx + 1 < tokens.length) advance = 2;
							break;
						}
						if (isRuby && ch === "C") {
							const dirVal = j + 1 < tok.length ? tok.slice(j + 1) : (idx + 1 < tokens.length ? (advance = 2, tokens[idx + 1]) : "");
							if (dirVal && context) {
								context.effectiveCwd = path.resolve(context.effectiveCwd || effectiveCwd, expandHomePath(dirVal));
							}
							break;
						}
						if (isPerl && "CDx".includes(ch)) {
							break;
						}
						if ((isRuby && "IrFKx".includes(ch)) || (isPerl && "IFMm".includes(ch))) {
							if (j + 1 >= tok.length && idx + 1 < tokens.length) advance = 2;
							break;
						}
					}
					idx += advance;
					continue;
				}
			} else if (isPwsh) {
				if (/^-(?:c|co|com|comm|comma|comman|command|e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)(?:[:=]|$)/i.test(tok)) {
					return { inlineCode: `${cmdBase} ${tok.split(/[:=]/)[0]}` };
				}
				const psFile = tok.match(/^-(?:f|fi|fil|file)(?:[:=](.+))?$/i);
				if (psFile) {
					const target = psFile[1] || (idx + 1 < tokens.length ? tokens[idx + 1] : null);
					if (target) return resolvePlaceholderScript(target, context);
					return null;
				}
				if (tok.startsWith("-")) {
					idx++;
					continue;
				}
			} else {
				if (tok === "-e" || tok === "-Command" || tok === "-c" || tok === "-r") {
					return { inlineCode: `${cmdBase} ${tok}` };
				}
				if (tok === "-File" || tok === "-f") {
					if (idx + 1 < tokens.length) return resolvePlaceholderScript(tokens[idx + 1], context);
					return null;
				}
				if (tok.startsWith("-")) {
					idx++;
					continue;
				}
			}
			return resolvePlaceholderScript(tok, context);
		}
		if (herePayloads.length > 0) {
			return { inlineCommand: herePayloads.join("\n"), inlineCode: `${cmdBase} <<<` };
		}
		if (stdinFile !== null) {
			return resolvePlaceholderScript(stdinFile, context);
		}
		if (context.fromPipe) return { stdinProgram: cmdBase };
		return null;
	}

	// Direct script path execution (e.g. ./stream_render.py, /tmp/gen.sh, scripts/bake.py)
	const expandedCmd = expandHomePath(cmdToken);
	if (
		cmdToken.includes("/") &&
		(DIRECT_SCRIPT_EXT_RE.test(cmdToken) ||
			expandedCmd.startsWith("/tmp/") ||
			expandedCmd.startsWith(os.tmpdir() + path.sep))
	) {
		return resolvePlaceholderScript(cmdToken, context);
	}

	return null;
}

function findExistingDir(startDir) {
	let cur = path.resolve(startDir);
	while (cur && !fs.existsSync(cur)) {
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return cur;
}

function checkScriptGitStatus(scriptArg, effectiveCwd) {
	const expanded = expandHomePath(scriptArg);
	const absScript = path.resolve(effectiveCwd, expanded);
	const probeDir = findExistingDir(path.dirname(absScript));

	const topRes = spawnSync("git", ["-C", probeDir, "rev-parse", "--show-toplevel"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (topRes.status !== 0 || !topRes.stdout || !topRes.stdout.trim()) {
		return { ok: false, state: "outside-git", absScript };
	}

	const repoRoot = fs.realpathSync.native
		? (() => {
				try {
					return fs.realpathSync.native(topRes.stdout.trim());
				} catch {
					return path.resolve(topRes.stdout.trim());
				}
			})()
		: path.resolve(topRes.stdout.trim());

	let realScript = absScript;
	if (fs.existsSync(absScript)) {
		try {
			realScript = fs.realpathSync.native ? fs.realpathSync.native(absScript) : fs.realpathSync(absScript);
		} catch {
			realScript = absScript;
		}
		try {
			const stat = fs.statSync(realScript);
			if (stat.isDirectory()) {
				const mainPy = path.join(realScript, "__main__.py");
				if (fs.existsSync(mainPy)) {
					realScript = mainPy;
				} else {
					return { ok: true, state: "directory", absScript, repoRoot };
				}
			}
		} catch {
			/* ignore */
		}
	} else {
		return { ok: false, state: "untracked", absScript, repoRoot };
	}

	const rel = path.relative(repoRoot, realScript);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
		return { ok: false, state: "outside-git", absScript };
	}
	const relPosix = rel.replace(/\\/g, "/");

	const headRes = spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", "HEAD"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (headRes.status !== 0) {
		return { ok: false, state: "uncommitted-repo", absScript, repoRoot, relPosix };
	}

	const lsRes = spawnSync("git", ["-C", repoRoot, "ls-files", "--error-unmatch", "--", relPosix], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (lsRes.status !== 0) {
		return { ok: false, state: "untracked", absScript, repoRoot, relPosix };
	}

	const statusRes = spawnSync(
		"git",
		["-c", "core.quotePath=false", "-C", repoRoot, "status", "--porcelain", "--untracked-files=all", "--", relPosix],
		{
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	if (statusRes.status !== 0 || (statusRes.stdout && statusRes.stdout.trim().length > 0)) {
		return { ok: false, state: "modified", absScript, repoRoot, relPosix };
	}

	return { ok: true, state: "committed", absScript, repoRoot, relPosix };
}


module.exports={extractScriptFromTokens,checkScriptGitStatus};
