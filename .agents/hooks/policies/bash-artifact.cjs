"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {duplicateCodeFile}=require("./edit.js");
const {DEFAULT_ARTIFACT_EXTENSIONS,DEFAULT_ARTIFACT_SCRIPT_DIRS,ARTIFACT_DRIFT_MESSAGE,loadArtifactExtensions,loadArtifactScriptDirs,isArtifactProducerScript,splitShellSegments,tokenizeSegment,unwrapGroupingTokens,expandShellVars,expandHomePath,matchArtifactToken}=require("./bash-artifact-context.cjs");
const {DIRECT_SCRIPT_EXT_RE,extractFileTransferOp,skipLeadingCommandWrappers}=require("./bash-artifact-wrappers.cjs");
const {extractScriptFromTokens,checkScriptGitStatus}=require("./bash-artifact-scripts.cjs");
const ARTIFACT_PASSTHROUGH_PIPE_FILTERS = new Set(["tee", "pv", "grep", "head", "tail", "sort", "uniq"]);

function expandArtifactTrSet(spec) {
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

function extractArtifactMutatingFilterPayload(head, tokens, upstreamPayload) {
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
				const lit = unescapeArtifactPrintfText(sm[1]);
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
			const delChars = new Set(expandArtifactTrSet(sets[0]).split(""));
			const transformed = upstreamPayload.split("").filter((c) => !delChars.has(c)).join("");
			if (transformed.trim()) chunks.push(transformed);
		} else if (!delMode && sets.length >= 2) {
			const s1 = expandArtifactTrSet(sets[0]);
			const s2 = expandArtifactTrSet(sets[1]);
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

function unescapeArtifactPrintfText(s) {
	return String(s || "").replace(/\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (_, ch, hex, oct) => {
		if (hex) return String.fromCharCode(parseInt(hex, 16));
		if (oct) return String.fromCharCode(parseInt(oct, 8));
		return ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" })[ch] ?? ch;
	});
}

function formatArtifactPrintfPayload(tokens) {
	let idx = 1;
	if (tokens[idx] === "-v") idx += 2;
	if (tokens[idx] === "--") idx += 1;
	const fmt = String(tokens[idx] || "");
	const rest = tokens.slice(idx + 1);
	if (!rest.length) return unescapeArtifactPrintfText(fmt);
	let argIdx = 0;
	const out = [];
	do {
		const startArg = argIdx;
		const rendered = fmt.replace(/%%|%(?:(\d+)\$)?[-+#0 ]*\d*(?:\.\d+)?([sb])|\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (m, posIdx, spec, ch, hex, oct) => {
			if (m === "%%") return "%";
			if (spec === "s" || spec === "b") {
				if (posIdx) {
					const p = parseInt(posIdx, 10) - 1;
					return p >= 0 && p < rest.length ? unescapeArtifactPrintfText(rest[p]) : "";
				}
				return argIdx < rest.length ? unescapeArtifactPrintfText(rest[argIdx++]) : "";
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

/**
 * uncommittedArtifact — block producing build/asset artifacts (.nva, .exe, .msi,
 * .dmg, .AppImage, .apk, .vrm, or configured extensions) from an uncommitted
 * (untracked/modified) script or an out-of-repo script (such as /tmp/...),
 * running an uncommitted script inside configured artifact_script_dirs even
 * without CLI artifact tokens, inline/stdin artifact generation, or copying/
 * renaming uncommitted artifacts or variant code files via cp/mv/ln/install/rsync.
 */
function uncommittedArtifact(command, data, opts, depth = 0) {
	if (!command || typeof command !== "string") return null;
	if (depth > 4) {
		return {
			reason:
				`[Harness] ${ARTIFACT_DRIFT_MESSAGE}\n` +
				"명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다.",
		};
	}

	const baseCwd = (opts && opts.cwd) || (data && data.cwd) || process.cwd();
	const artifactExts = loadArtifactExtensions(baseCwd, opts);
	const segments = [...splitShellSegments(command)];
	if (core.extractExecutableSubstitutions) {
		for (const sub of core.extractExecutableSubstitutions(command)) {
			segments.push(...splitShellSegments(sub));
		}
	}

	let effectiveCwd = path.resolve(baseCwd);
	const cwdStack = [];
	const varMap = new Map();
	const scriptsToCheck = [];
	const inlineOrStdinToCheck = [];
	const allArtifacts = [];

	let prevSep = "";
	let pipedEchoStrings = [];
	let pipedScriptCandidates = [];
	let pipedHeredocBodies = [];

	for (const seg of segments) {
		const rawTokens = tokenizeSegment(seg.text);
		const { tokens: unwrapped, openParens, closeParens } = unwrapGroupingTokens(rawTokens);
		for (let p = 0; p < openParens; p++) cwdStack.push(effectiveCwd);

		const finishSegment = (nextEchoStrings = [], nextScriptCandidates = [], nextHeredocs = null) => {
			for (let p = 0; p < closeParens; p++) {
				if (cwdStack.length > 0) effectiveCwd = cwdStack.pop();
			}
			prevSep = seg.sep;
			pipedEchoStrings = seg.sep === "|" ? nextEchoStrings : [];
			pipedScriptCandidates = seg.sep === "|" ? nextScriptCandidates : [];
			const segHeredocs = nextHeredocs !== null ? nextHeredocs : (Array.isArray(seg.heredocs) ? seg.heredocs : []);
			pipedHeredocBodies = seg.sep === "|" ? segHeredocs : [];
		};

		if (unwrapped.length === 0) {
			finishSegment();
			continue;
		}

		// Record and expand shell variables (e.g., OUT=a.nva; python ... $OUT)
		const tokens = [];
		for (const rawTok of unwrapped) {
			const assignMatch = rawTok.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
			if (assignMatch && tokens.length === 0) {
				const expandedVal = expandShellVars(assignMatch[2].replace(/^['"]|['"]$/g, ""), varMap);
				varMap.set(assignMatch[1], expandedVal);
				tokens.push(`${assignMatch[1]}=${expandedVal}`);
			} else {
				tokens.push(expandShellVars(rawTok, varMap));
			}
		}

		// Relocate redirections before checking cd / echo / printf / cat / pipe filters
		const nonRedirToks = [];
		const redirToks = [];
		for (let ri = 0; ri < tokens.length; ri++) {
			const rt = String(tokens[ri] || "");
			if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(rt)) {
				redirToks.push(tokens[ri]);
				if (ri + 1 < tokens.length) {
					redirToks.push(tokens[ri + 1]);
					ri += 1;
				}
				continue;
			}
			if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<).+$/.test(rt)) {
				redirToks.push(tokens[ri]);
				continue;
			}
			nonRedirToks.push(tokens[ri]);
		}
		if (redirToks.length && nonRedirToks.length) {
			tokens.length = 0;
			tokens.push(...nonRedirToks, ...redirToks);
		}

		// Handle cd
		if (tokens[0] === "cd" && seg.sep !== "|") {
			let cdIdx = 1;
			while (cdIdx < tokens.length && (tokens[cdIdx] === "-P" || tokens[cdIdx] === "-L" || tokens[cdIdx] === "--")) {
				cdIdx++;
			}
			if (tokens[cdIdx]) {
				const targetDir = expandHomePath(tokens[cdIdx]);
				effectiveCwd = path.resolve(effectiveCwd, targetDir);
			}
			finishSegment();
			continue;
		}

		// Handle echo / printf
		if (tokens[0] === "echo" || tokens[0] === "printf") {
			if (seg.sep !== "|") {
				finishSegment();
				continue;
			}
			let echoArgs;
			const cleanEchoTokens = nonRedirToks.length ? nonRedirToks : tokens;
			if (cleanEchoTokens[0] === "printf") {
				const formatted = formatArtifactPrintfPayload(cleanEchoTokens);
				echoArgs = formatted ? [formatted] : [];
			} else {
				let eIdx = 1;
				let interpretEscapes = false;
				while (eIdx < cleanEchoTokens.length && /^-[neE]+$/.test(cleanEchoTokens[eIdx])) {
					if (cleanEchoTokens[eIdx].includes("e")) interpretEscapes = true;
					if (cleanEchoTokens[eIdx].includes("E")) interpretEscapes = false;
					eIdx++;
				}
				echoArgs = cleanEchoTokens.slice(eIdx).map((t) => (interpretEscapes ? unescapeArtifactPrintfText(t) : t));
			}
			for (const tok of echoArgs) {
				const matched = matchArtifactToken(tok, artifactExts);
				if (matched) allArtifacts.push(matched);
				for (const part of tok.split(/\s+/)) {
					const partHit = matchArtifactToken(part, artifactExts);
					if (partHit) allArtifacts.push(partHit);
				}
			}
			const candidates = [];
			for (const tok of echoArgs) {
				for (const part of tok.split(/\s+/)) {
					if (part && (DIRECT_SCRIPT_EXT_RE.test(part) || !part.startsWith("-"))) {
						candidates.push(part);
					}
				}
			}
			finishSegment(echoArgs, candidates);
			continue;
		}

		// Handle cat <file> | ... / cat <<< "..." | ... (or passthrough `| cat | ...`) so piped script files/payloads are inspected by downstream stdin runners
		if (path.basename(tokens[0] || "").toLowerCase() === "cat" && seg.sep === "|") {
			const catCandidates = [];
			const catBodies = Array.isArray(seg.heredocs) ? [...seg.heredocs] : [];
			const readCatFile = (fArg) => {
				if (!fArg || fArg === "-" || fArg === "/dev/null" || fArg.startsWith("/dev/")) return;
				catCandidates.push(fArg);
				try {
					const absCat = path.resolve(effectiveCwd, expandHomePath(fArg));
					const st = fs.statSync(absCat);
					if (st.isFile() && st.size > 0 && st.size <= 262144) {
						catBodies.push(fs.readFileSync(absCat, "utf8"));
					}
				} catch { /* ignore unreadable */ }
			};
			for (let ci = 1; ci < tokens.length; ci++) {
				const tk = tokens[ci];
				if (tk === "--") continue;
				if (/^(?:0)?<<<$/.test(tk) && ci + 1 < tokens.length) {
					catBodies.push(tokens[++ci]);
					continue;
				}
				const gluedHere = tk.match(/^(?:0)?<<<([\s\S]+)$/);
				if (gluedHere) {
					catBodies.push(gluedHere[1]);
					continue;
				}
				if (/^(?:0)?<$/.test(tk) && ci + 1 < tokens.length) {
					readCatFile(tokens[++ci]);
					continue;
				}
				const gluedIn = tk.match(/^(?:0)?<([^<>&(].*)$/);
				if (gluedIn) {
					readCatFile(gluedIn[1]);
					continue;
				}
				if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(tk)) { ci++; continue; }
				if (/^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)[^\s;|&]+$/.test(tk)) continue;
				if (tk.startsWith("-")) continue;
				readCatFile(tk);
			}
			if (prevSep === "|" && catCandidates.length === 0 && catBodies.length === 0) {
				finishSegment(pipedEchoStrings, pipedScriptCandidates, pipedHeredocBodies);
			} else {
				finishSegment([], catCandidates, catBodies);
			}
			continue;
		}

		const pipeHead = path.basename(tokens[0] || "").toLowerCase();
		if (seg.sep === "|" && /^(?:g?sed|[gmn]?awk|tr|cut)$/.test(pipeHead)) {
			const upstreamText = [
				...pipedEchoStrings,
				...pipedHeredocBodies,
			].filter(Boolean).join("\n");
			const mutated = extractArtifactMutatingFilterPayload(pipeHead, tokens, upstreamText);
			const nextBodies = [...pipedHeredocBodies];
			if (mutated) nextBodies.push(mutated);
			finishSegment(pipedEchoStrings, pipedScriptCandidates, nextBodies);
			continue;
		}

		if (prevSep === "|" && seg.sep === "|" && ARTIFACT_PASSTHROUGH_PIPE_FILTERS.has(pipeHead)) {
			finishSegment(pipedEchoStrings, pipedScriptCandidates, pipedHeredocBodies);
			continue;
		}

		const segArtifacts = [];
		for (const tok of tokens) {
			const matched = matchArtifactToken(tok, artifactExts);
			if (matched) {
				segArtifacts.push(matched);
				allArtifacts.push(matched);
			}
		}

		const wrapperCtx = { extraCommands: [], wrapperOutputs: [], stdinFiles: [], scriptReadsStdin: false };
		skipLeadingCommandWrappers([...tokens], 0, wrapperCtx);
		for (const outTok of wrapperCtx.wrapperOutputs) {
			const matched = matchArtifactToken(outTok, artifactExts);
			if (matched) {
				segArtifacts.push(matched);
				allArtifacts.push(matched);
			}
		}
		let sawScriptInlineStdin = wrapperCtx.scriptReadsStdin && wrapperCtx.extraCommands.length > 0;
		if (wrapperCtx.scriptReadsStdin) {
			if (Array.isArray(seg.heredocs) && seg.heredocs.length > 0) {
				for (const hdBody of seg.heredocs) {
					wrapperCtx.extraCommands.push(hdBody);
				}
				sawScriptInlineStdin = true;
			}
			if (prevSep === "|") {
				if (pipedEchoStrings.length > 0) {
					wrapperCtx.extraCommands.push(pipedEchoStrings.join(" "));
					sawScriptInlineStdin = true;
				}
				if (pipedHeredocBodies.length > 0) {
					for (const hdBody of pipedHeredocBodies) {
						wrapperCtx.extraCommands.push(hdBody);
					}
					if (pipedScriptCandidates.length === 0) sawScriptInlineStdin = true;
				}
				if (pipedScriptCandidates.length > 0) {
					for (const cand of pipedScriptCandidates) {
						wrapperCtx.stdinFiles.push(cand);
					}
				}
			}
			for (const inFile of wrapperCtx.stdinFiles) {
				scriptsToCheck.push({
					scriptArg: inFile,
					cwd: effectiveCwd,
					segArtifacts,
				});
				try {
					const absIn = path.resolve(effectiveCwd, expandHomePath(inFile));
					const st = fs.statSync(absIn);
					if (st.isFile() && st.size > 0 && st.size <= 262144) {
						wrapperCtx.extraCommands.push(fs.readFileSync(absIn, "utf8"));
					}
				} catch { /* ignore unreadable */ }
			}
			if (sawScriptInlineStdin && wrapperCtx.stdinFiles.length === 0) {
				inlineOrStdinToCheck.push({
					label: "<stdin:script>",
					state: "uncommitted-stdin",
					segArtifacts,
				});
			}
		}
		for (const extraCmd of wrapperCtx.extraCommands) {
			const extraHit = matchArtifactToken(extraCmd, artifactExts);
			if (extraHit) {
				segArtifacts.push(extraHit);
				allArtifacts.push(extraHit);
			}
			const nested = uncommittedArtifact(extraCmd, { ...(data || {}), cwd: effectiveCwd }, opts, depth + 1);
			if (nested) return nested;
		}

		// Check cp / mv / ln / install / rsync / scp / dd / tar (Item 4: P1-3 & P1-7)
		const transferOp = extractFileTransferOp(tokens);
		if (transferOp) {
			for (const src of transferOp.sources) {
				let destPath = transferOp.dest;
				if (transferOp.destDir) {
					destPath = path.join(transferOp.destDir, path.basename(src));
				} else if (destPath && !transferOp.forceNoTargetDir) {
					const absDestProbe = path.resolve(effectiveCwd, expandHomePath(destPath));
					let isDestDir = destPath.endsWith("/") || transferOp.sources.length > 1;
					if (!isDestDir && fs.existsSync(absDestProbe)) {
						try {
							isDestDir = fs.statSync(absDestProbe).isDirectory();
						} catch {
							isDestDir = false;
						}
					}
					if (isDestDir) {
						destPath = path.join(destPath, path.basename(src));
					}
				}
				if (!destPath) continue;

				// (a) Target (or source for scp/dd/tar) has an artifact extension and source is uncommitted
				const matchedDestArtifact =
					matchArtifactToken(destPath, artifactExts) ||
					((transferOp.cmd === "scp" || transferOp.cmd === "dd" || transferOp.cmd === "tar")
						? matchArtifactToken(src, artifactExts)
						: null);
				if (matchedDestArtifact) {
					const srcCheck = checkScriptGitStatus(src, effectiveCwd);
					if (!srcCheck.ok) {
						return {
							reason:
								`[Harness] ${ARTIFACT_DRIFT_MESSAGE}\n` +
								`원본: ${src} (${srcCheck.state}) → 산출물: ${matchedDestArtifact}`,
						};
					}
				}

				// (b) Target is a variant/copy name of a sibling code file (shared edit.js duplicateCodeFile)
				const absSrc = path.resolve(effectiveCwd, expandHomePath(src));
				const absDest = path.resolve(effectiveCwd, expandHomePath(destPath));
				const extraSiblings =
					path.dirname(absSrc) === path.dirname(absDest) ? [path.basename(absSrc)] : [];
				const dupDecision = duplicateCodeFile(
					{
						cwd: effectiveCwd,
						tool_name: "Write",
						tool_input: { file_path: destPath },
					},
					{
						...(opts || {}),
						cwd: effectiveCwd,
						extraSiblings,
					},
				);
				if (dupDecision && dupDecision.block) {
					return { reason: dupDecision.block };
				}
			}
			finishSegment();
			continue;
		}

		const extractCtx = {
			fromPipe: prevSep === "|",
			pipedCandidates: pipedScriptCandidates,
		};
		const extracted = extractScriptFromTokens(tokens, effectiveCwd, extractCtx);
		const segEffectiveCwd = (extracted && extracted.cwd) || extractCtx.effectiveCwd || effectiveCwd;
		if (extracted) {
			if (extracted.inlineCommand) {
				for (const part of String(extracted.inlineCommand).split(/\s+/)) {
					const partHit = matchArtifactToken(part, artifactExts);
					if (partHit) {
						segArtifacts.push(partHit);
						allArtifacts.push(partHit);
					}
				}
				const nested = uncommittedArtifact(
					extracted.inlineCommand,
					{ ...(data || {}), cwd: segEffectiveCwd },
					opts,
					depth + 1,
				);
				if (nested) return nested;
				if (extracted.inlineCode && extracted.inlineCode.endsWith("<<<")) {
					inlineOrStdinToCheck.push({
						label: `<stdin:${extracted.inlineCode}>`,
						state: "uncommitted-stdin",
						segArtifacts,
					});
				}
			}
			if (extracted.stdinProgram && prevSep === "|" && pipedEchoStrings.length > 0) {
				const pipedCmd = pipedEchoStrings.join(" ");
				const pipedHit = matchArtifactToken(pipedCmd, artifactExts);
				if (pipedHit) {
					segArtifacts.push(pipedHit);
					allArtifacts.push(pipedHit);
				}
				const nested = uncommittedArtifact(
					pipedCmd,
					{ ...(data || {}), cwd: effectiveCwd },
					opts,
					depth + 1,
				);
				if (nested) return nested;
			}
			if (extracted.stdinProgram && prevSep === "|" && pipedHeredocBodies.length > 0) {
				for (const hdBody of pipedHeredocBodies) {
					const hdHit = matchArtifactToken(hdBody, artifactExts);
					if (hdHit) {
						segArtifacts.push(hdHit);
						allArtifacts.push(hdHit);
					}
					const nested = uncommittedArtifact(
						hdBody,
						{ ...(data || {}), cwd: effectiveCwd },
						opts,
						depth + 1,
					);
					if (nested) return nested;
				}
			}
			if (extracted.stdinProgram && Array.isArray(seg.heredocs) && seg.heredocs.length > 0) {
				for (const hdBody of seg.heredocs) {
					const hdHit = matchArtifactToken(hdBody, artifactExts);
					if (hdHit) {
						segArtifacts.push(hdHit);
						allArtifacts.push(hdHit);
					}
					const nested = uncommittedArtifact(
						hdBody,
						{ ...(data || {}), cwd: effectiveCwd },
						opts,
						depth + 1,
					);
					if (nested) return nested;
				}
			}
			if (extracted.stdinProgram) {
				inlineOrStdinToCheck.push({
					label: `<stdin:${extracted.stdinProgram}>`,
					state: "uncommitted-stdin",
					segArtifacts,
				});
			} else if (extracted.inlineCode && !extracted.inlineCommand) {
				inlineOrStdinToCheck.push({
					label: `<inline:${extracted.inlineCode}>`,
					state: "inline-code",
					segArtifacts,
				});
			} else if (extracted.unresolvedPlaceholder) {
				inlineOrStdinToCheck.push({
					label: `${extracted.unresolvedPlaceholder} (${extracted.viaWrapper})`,
					state: "untracked",
					segArtifacts,
				});
			} else if (extracted.scriptArg) {
				scriptsToCheck.push({
					scriptArg: extracted.scriptArg,
					cwd: segEffectiveCwd,
					segArtifacts,
				});
			}
			if (Array.isArray(extracted.preloadScripts)) {
				for (const preload of extracted.preloadScripts) {
					if (/^data:/i.test(preload)) {
						inlineOrStdinToCheck.push({
							label: `<preload:data-url>`,
							state: "inline-code",
							segArtifacts,
						});
					} else if (preload) {
						scriptsToCheck.push({
							scriptArg: preload,
							cwd: effectiveCwd,
							segArtifacts,
						});
					}
				}
			}
		}

		finishSegment();
	}

	if (allArtifacts.length > 0 && inlineOrStdinToCheck.length > 0) {
		const item = inlineOrStdinToCheck[0];
		const artifactLabel = item.segArtifacts[0] || allArtifacts[0];
		return {
			reason:
				`[Harness] ${ARTIFACT_DRIFT_MESSAGE}\n` +
				`대본: ${item.label} (${item.state}) → 산출물: ${artifactLabel}`,
		};
	}

	for (const item of scriptsToCheck) {
		const check = checkScriptGitStatus(item.scriptArg, item.cwd);
		const dirPatterns = loadArtifactScriptDirs(
			item.cwd,
			opts,
			check.repoRoot ? [check.repoRoot] : [],
		);
		const inProducerDir = isArtifactProducerScript(
			item.scriptArg,
			item.cwd,
			check,
			dirPatterns,
		);
		if ((allArtifacts.length > 0 || inProducerDir) && !check.ok) {
			const artifactLabel =
				item.segArtifacts[0] || allArtifacts[0] || "(산출물 생산 폴더 대본)";
			return {
				reason:
					`[Harness] ${ARTIFACT_DRIFT_MESSAGE}\n` +
					`대본: ${item.scriptArg} (${check.state}) → 산출물: ${artifactLabel}`,
			};
		}
	}

	return null;
}


module.exports={uncommittedArtifact,loadArtifactExtensions,loadArtifactScriptDirs,DEFAULT_ARTIFACT_EXTENSIONS,DEFAULT_ARTIFACT_SCRIPT_DIRS,ARTIFACT_DRIFT_MESSAGE};
