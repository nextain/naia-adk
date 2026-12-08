"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {duplicateCodeFile}=require("./edit.js");
const {DEFAULT_ARTIFACT_EXTENSIONS,DEFAULT_ARTIFACT_SCRIPT_DIRS,ARTIFACT_DRIFT_MESSAGE,loadArtifactExtensions,loadArtifactScriptDirs,isArtifactProducerScript,splitShellSegments,tokenizeSegment,unwrapGroupingTokens,expandShellVars,expandHomePath,matchArtifactToken}=require("./bash-artifact-context.cjs");
const {DIRECT_SCRIPT_EXT_RE,extractFileTransferOp,skipLeadingCommandWrappers}=require("./bash-artifact-wrappers.cjs");
const {extractScriptFromTokens,checkScriptGitStatus}=require("./bash-artifact-scripts.cjs");
const {
	PASSTHROUGH_PIPE_FILTERS: ARTIFACT_PASSTHROUGH_PIPE_FILTERS,
	unescapePrintfText: unescapeArtifactPrintfText,
	formatPrintfPayload: formatArtifactPrintfPayload,
	extractMutatingFilterPayload: extractArtifactMutatingFilterPayload,
	relocateLeadingRedirections: relocateArtifactRedirections,
	stripRedirections: stripArtifactRedirections,
	unwrapPipeStageTokens: unwrapArtifactPipeTokens,
	extractInputRedirsFromTokens: extractArtifactInputRedirs,
	extractFilterFileOperands: extractArtifactFilterFiles,
	readShellInputFile: readArtifactInputFile,
} = require("../core/pipe-payload-helpers.cjs");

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

	const rawCwd = (opts && opts.cwd) || (data && data.cwd) || process.cwd();
	const workdir = data && data.tool_input && typeof data.tool_input.workdir === "string" && data.tool_input.workdir.trim()
		? data.tool_input.workdir.trim()
		: "";
	const baseCwd = workdir ? path.resolve(rawCwd, workdir) : rawCwd;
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
		const rawExpanded = [];
		for (const rawTok of unwrapped) {
			const assignMatch = rawTok.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
			if (assignMatch && rawExpanded.length === 0) {
				const expandedVal = expandShellVars(assignMatch[2].replace(/^['"]|['"]$/g, ""), varMap);
				varMap.set(assignMatch[1], expandedVal);
				rawExpanded.push(`${assignMatch[1]}=${expandedVal}`);
			} else {
				rawExpanded.push(expandShellVars(rawTok, varMap));
			}
		}
		if (Array.isArray(unwrapped.quoted)) rawExpanded.quoted = [...unwrapped.quoted];
		if (Array.isArray(unwrapped.redirOpQuoted)) rawExpanded.redirOpQuoted = [...unwrapped.redirOpQuoted];

		// Relocate leading redirections respecting redirOpQuoted before checking cd / echo / printf / cat / pipe filters
		const tokens = relocateArtifactRedirections(rawExpanded);
		const nonRedirToks = stripArtifactRedirections(tokens);
		const pipeStageToks = unwrapArtifactPipeTokens(nonRedirToks);
		const pipeStageHead = path.basename(pipeStageToks[0] || tokens[0] || "").toLowerCase();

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
		if (pipeStageHead === "echo" || pipeStageHead === "printf") {
			if (seg.sep !== "|") {
				finishSegment();
				continue;
			}
			let echoArgs;
			const cleanEchoTokens = pipeStageToks.length ? pipeStageToks : (nonRedirToks.length ? nonRedirToks : tokens);
			if (pipeStageHead === "printf") {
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
		if (pipeStageHead === "cat" && seg.sep === "|") {
			const catCandidates = [];
			const catBodies = Array.isArray(seg.heredocs) ? [...seg.heredocs] : [];
			const readCatFile = (fArg) => {
				if (!fArg || fArg === "-" || fArg === "/dev/null" || fArg.startsWith("/dev/")) return;
				catCandidates.push(fArg);
				const body = readArtifactInputFile(expandHomePath(fArg), [], effectiveCwd);
				if (body) catBodies.push(body);
			};
			for (const redirBody of extractArtifactInputRedirs(tokens, [], effectiveCwd)) {
				catBodies.push(redirBody);
			}
			let sawDashStdin = false;
			let afterDash = false;
			for (let ci = 1; ci < pipeStageToks.length; ci++) {
				const tk = pipeStageToks[ci];
				if (!afterDash && tk === "--") { afterDash = true; continue; }
				if (!afterDash && tk.startsWith("-") && tk !== "-") continue;
				if (tk === "-") { sawDashStdin = true; continue; }
				readCatFile(tk);
			}
			if (sawDashStdin && prevSep === "|") {
				if (pipedEchoStrings.length) catBodies.unshift(pipedEchoStrings.join(" "));
				if (pipedHeredocBodies.length) catBodies.unshift(...pipedHeredocBodies);
				if (pipedScriptCandidates.length) catCandidates.unshift(...pipedScriptCandidates);
			}
			if (prevSep === "|" && catCandidates.length === 0 && catBodies.length === 0) {
				finishSegment(pipedEchoStrings, pipedScriptCandidates, pipedHeredocBodies);
			} else {
				finishSegment([], catCandidates, catBodies);
			}
			continue;
		}

		const pipeHead = pipeStageHead;
		if (seg.sep === "|" && /^(?:g?sed|[gmn]?awk|tr|cut)$/.test(pipeHead)) {
			const fileOperands = extractArtifactFilterFiles(pipeHead, pipeStageToks);
			const fileBodies = [
				...extractArtifactInputRedirs(tokens, [], effectiveCwd),
				...fileOperands.map((f) => readArtifactInputFile(expandHomePath(f), [], effectiveCwd)).filter(Boolean),
			];
			const upstreamText = [
				...fileBodies,
				...pipedEchoStrings,
				...pipedHeredocBodies,
			].filter(Boolean).join("\n");
			const mutated = extractArtifactMutatingFilterPayload(pipeHead, pipeStageToks, upstreamText);
			const nextBodies = [...pipedHeredocBodies, ...fileBodies];
			if (mutated) nextBodies.push(mutated);
			finishSegment(pipedEchoStrings, [...pipedScriptCandidates, ...fileOperands], nextBodies);
			continue;
		}

		if (seg.sep === "|" && /^(?:head|tail|grep|egrep|fgrep|sort|uniq)$/.test(pipeHead)) {
			const fileOperands = extractArtifactFilterFiles(pipeHead, pipeStageToks);
			const fileBodies = [
				...extractArtifactInputRedirs(tokens, [], effectiveCwd),
				...fileOperands.map((f) => readArtifactInputFile(expandHomePath(f), [], effectiveCwd)).filter(Boolean),
			];
			finishSegment(pipedEchoStrings, [...pipedScriptCandidates, ...fileOperands], [...pipedHeredocBodies, ...fileBodies]);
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

		const wrapperCtx = { extraCommands: [], wrapperOutputs: [], stdinFiles: [], scriptReadsStdin: false, effectiveCwd };
		skipLeadingCommandWrappers([...tokens], 0, wrapperCtx);
		const wrapperCwd = wrapperCtx.effectiveCwd || effectiveCwd;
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
					cwd: wrapperCwd,
					segArtifacts,
				});
				try {
					const absIn = path.resolve(wrapperCwd, expandHomePath(inFile));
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
			const nested = uncommittedArtifact(
				extraCmd,
				{ ...(data || {}), cwd: wrapperCwd, tool_input: undefined },
				{ ...(opts || {}), cwd: wrapperCwd },
				depth + 1,
			);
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
					{ ...(data || {}), cwd: segEffectiveCwd, tool_input: undefined },
					{ ...(opts || {}), cwd: segEffectiveCwd },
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
					{ ...(data || {}), cwd: segEffectiveCwd, tool_input: undefined },
					{ ...(opts || {}), cwd: segEffectiveCwd },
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
						{ ...(data || {}), cwd: segEffectiveCwd, tool_input: undefined },
						{ ...(opts || {}), cwd: segEffectiveCwd },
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
						{ ...(data || {}), cwd: segEffectiveCwd, tool_input: undefined },
						{ ...(opts || {}), cwd: segEffectiveCwd },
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
							cwd: segEffectiveCwd,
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
