"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {shellClauses}=require("../../../.claude/hooks/lib/git-command-parser.js");
/** destructive-git-guard */
function destructiveGit(command, data) {
	const stripped = core.stripQuotesBlank(command);
	if (/^\s*(echo|printf)\s/.test(stripped) && !/(?:[|;&\r\n`]|\$\(|[<>]\()/.test(stripped)) return null;
	const rawCwd = (data && data.cwd) || process.cwd();
	const workdir = data && data.tool_input && typeof data.tool_input.workdir === "string" && data.tool_input.workdir.trim()
		? data.tool_input.workdir.trim()
		: "";
	const baseCwd = workdir ? path.resolve(rawCwd, workdir) : rawCwd;
	const destructiveCommands = [
		{
			invocations: gitInvocations(command, "checkout", baseCwd),
			check: (args) => args.includes("--") || args.includes("--force") || args.some((arg) => /^-(?!-)[A-Za-z]*f[A-Za-z]*$/.test(arg)),
			label: "git checkout -- <file> / -f",
		},
		{
			invocations: gitInvocations(command, "restore", baseCwd),
			check: (args) => {
				const hasStaged = args.some((a) => a === "--staged" || /^-(?!-)[A-Za-z]*S[A-Za-z]*$/.test(a));
				const hasWorktree = args.some((a) => a === "--worktree" || /^-(?!-)[A-Za-z]*W[A-Za-z]*$/.test(a));
				const hasTargets = args.some((a) => !a.startsWith("-") && a !== "--") || args.includes("--");
				return hasTargets && (!hasStaged || hasWorktree);
			},
			label: "git restore <file>",
		},
		{ invocations: gitInvocations(command, "reset", baseCwd), check: (args) => args.includes("--hard"), label: "git reset --hard" },
		{ invocations: gitInvocations(command, "clean", baseCwd), check: (args) => args.some((arg) => arg === "--force" || /^-(?!-)[A-Za-z]*f[A-Za-z]*$/.test(arg)), label: "git clean -f" },
	];
	for (const { invocations, check, label } of destructiveCommands) {
		if (invocations.some((inv) => inv.depthExceeded)) {
			return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
		}
		if (invocations.some((inv) => check(inv.args))) {
			return {
				reason:
					`[Harness] 파괴적 git 명령 차단: \`${label}\`\n` +
					"이 명령은 변경사항을 영구 삭제합니다. 되돌릴 수 없습니다.\n" +
					"실행 전 사용자에게 반드시 확인받으세요:\n" +
					`  \"이 명령을 실행하면 X가 삭제됩니다. 진행할까요?\"`,
			};
		}
	}
	return null;
}

const PHASE_ORDER = [
	"issue", "understand", "scope", "investigate", "plan", "build", "review",
	"e2e_test", "post_test_review", "sync", "sync_verify", "report", "commit",
];
const MIN_PHASE_FOR_COMMIT = "sync_verify";

/** commit-guard — block git commit before sync_verify */
function commit(command, data) {
	const stripped = core.stripQuotesBlank(command);
	if (/^\s*(echo|printf)\s/.test(stripped) && !/(?:[|;&\r\n`]|\$\(|[<>]\()/.test(stripped)) return null;
	const rawCwd = (data && data.cwd) || process.cwd();
	const workdir = data && data.tool_input && typeof data.tool_input.workdir === "string" && data.tool_input.workdir.trim()
		? data.tool_input.workdir.trim()
		: "";
	const baseCwd = workdir ? path.resolve(rawCwd, workdir) : rawCwd;
	const invocations = gitInvocations(command, "commit", baseCwd);
	if (!invocations.length) return null;
	if (invocations.some((inv) => inv.depthExceeded)) {
		return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
	}
	const checkedDirs = new Set();
	const candidateDirs = [];
	for (const inv of invocations) {
		if (inv.dir) candidateDirs.push(path.resolve(baseCwd, inv.dir));
		if (inv.workTree) candidateDirs.push(path.resolve(inv.dir ? path.resolve(baseCwd, inv.dir) : baseCwd, inv.workTree));
		if (inv.gitDir) {
			const gd = path.resolve(inv.dir ? path.resolve(baseCwd, inv.dir) : baseCwd, inv.gitDir);
			candidateDirs.push(path.basename(gd) === ".git" ? path.dirname(gd) : gd);
		}
	}
	candidateDirs.push(baseCwd);
	for (const cwd of candidateDirs) {
		if (checkedDirs.has(cwd)) continue;
		checkedDirs.add(cwd);
		const progressDir = path.join(cwd, ".agents", "progress");
		if (!fs.existsSync(progressDir)) continue;
		let latestFile = null;
		let latestMtime = 0;
		try {
			const files = fs.readdirSync(progressDir).filter((f) => f.endsWith(".json"));
			for (const file of files) {
				const filePath = path.join(progressDir, file);
				const stat = fs.statSync(filePath);
				if (stat.mtimeMs > latestMtime) {
					latestMtime = stat.mtimeMs;
					latestFile = filePath;
				}
			}
		} catch {
			continue;
		}
		if (!latestFile) continue;
		let progress;
		try {
			progress = JSON.parse(fs.readFileSync(latestFile, "utf8"));
		} catch {
			continue;
		}
		if (progress.issue_url) {
			const issueRepoMatch = progress.issue_url.match(/github\.com\/([^/]+\/[^/]+)\/issues/);
			if (issueRepoMatch) {
				try {
					const { execSync } = require("child_process");
					const remoteUrl = execSync("git remote get-url origin", { cwd, encoding: "utf8" }).trim();
					const remoteMatch = remoteUrl.match(/[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
					if (remoteMatch && remoteMatch[1] !== issueRepoMatch[1]) continue;
				} catch {
					// Cannot determine remote, proceed with check conservatively
				}
			}
		}
		const currentPhase = progress.current_phase || "";
		const currentIndex = PHASE_ORDER.indexOf(currentPhase);
		const minIndex = PHASE_ORDER.indexOf(MIN_PHASE_FOR_COMMIT);
		if (currentIndex >= 0 && currentIndex < minIndex) {
			const remaining = PHASE_ORDER.slice(currentIndex + 1, minIndex + 1);
			return {
				reason:
					`[Harness] 커밋 차단: 현재 phase "${currentPhase}" — ` +
					`커밋 전 남은 phases: ${remaining.join(" → ")}. ` +
					`Issue: ${progress.issue || "unknown"}. ` +
					`E2E 테스트와 컨텍스트 싱크를 완료한 후 커밋하세요.`,
			};
		}
	}
	return null;
}

function gitCommandArgs(command, subcommand) {
	const found = gitInvocation(command, subcommand);
	return found ? found.args : null;
}

/** Directory arithmetic that stays relative until the hook's own cwd is known. */
function joinDir(base, next) {
	return path.isAbsolute(next) ? path.normalize(next) : path.join(base || ".", next);
}

const GIT_PASSTHROUGH_PIPE_FILTERS = new Set(["cat", "tee", "pv", "grep", "head", "tail", "sort", "uniq"]);

function gitExpandTrSet(spec) {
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

function gitExtractMutatingFilterPayload(head, tokens, upstreamPayload) {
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
				const lit = gitUnescapePrintfText(sm[1]);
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
			const delChars = new Set(gitExpandTrSet(sets[0]).split(""));
			const transformed = upstreamPayload.split("").filter((c) => !delChars.has(c)).join("");
			if (transformed.trim()) chunks.push(transformed);
		} else if (!delMode && sets.length >= 2) {
			const s1 = gitExpandTrSet(sets[0]);
			const s2 = gitExpandTrSet(sets[1]);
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

function gitUnescapePrintfText(s) {
	return String(s || "").replace(/\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (_, ch, hex, oct) => {
		if (hex) return String.fromCharCode(parseInt(hex, 16));
		if (oct) return String.fromCharCode(parseInt(oct, 8));
		return ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" })[ch] ?? ch;
	});
}

function gitFormatPrintfPayload(tokens) {
	let idx = 1;
	if (tokens[idx] === "-v") idx += 2;
	if (tokens[idx] === "--") idx += 1;
	const fmt = String(tokens[idx] || "");
	const rest = tokens.slice(idx + 1);
	if (!rest.length) return gitUnescapePrintfText(fmt);
	let argIdx = 0;
	const out = [];
	do {
		const startArg = argIdx;
		const rendered = fmt.replace(/%%|%(?:(\d+)\$)?[-+#0 ]*\d*(?:\.\d+)?([sb])|\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/g, (m, posIdx, spec, ch, hex, oct) => {
			if (m === "%%") return "%";
			if (spec === "s" || spec === "b") {
				if (posIdx) {
					const p = parseInt(posIdx, 10) - 1;
					return p >= 0 && p < rest.length ? gitUnescapePrintfText(rest[p]) : "";
				}
				return argIdx < rest.length ? gitUnescapePrintfText(rest[argIdx++]) : "";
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

function gitShellQuoteTok(t) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`;
}

function gitCloneClauseWithQuotes(rawClause, dropEmpty = false) {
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

function gitStripGroupTokens(toks) {
	const srcQ = Array.isArray(toks.quoted) ? toks.quoted : [];
	let start = 0;
	let end = toks.length;
	while (start < end && !srcQ[start] && (toks[start] === "{" || toks[start] === "}" || toks[start] === "(" || toks[start] === ")")) start++;
	while (end > start && !srcQ[end - 1] && (toks[end - 1] === "}" || toks[end - 1] === ";")) end--;
	const sliced = toks.slice(start, end);
	sliced.quoted = srcQ.slice(start, end);
	return sliced;
}

function gitRelocateLeadingRedirections(tokens) {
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

function gitStripRedirections(tokens) {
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

function gitReadInputFile(fileArg, clauseDir, baseCwd) {
	if (!fileArg || fileArg === "-" || fileArg === "/dev/null" || fileArg.startsWith("/dev/")) return "";
	const root = baseCwd || process.cwd();
	const effectiveDir = clauseDir ? path.resolve(root, clauseDir) : root;
	const resolved = path.resolve(effectiveDir, fileArg);
	try {
		const st = fs.statSync(resolved);
		if (!st.isFile() || st.size > 1024 * 1024) return "";
		return fs.readFileSync(resolved, "utf8");
	} catch {
		return "";
	}
}

function gitExtractPipedPayload(clauses, cIdx, clauseDir = "", baseCwd = "") {
	for (let p = cIdx - 1; p >= 0; p--) {
		const prevClause = clauses[p];
		const relocatedPrev = gitRelocateLeadingRedirections(gitStripGroupTokens(gitCloneClauseWithQuotes(prevClause, true)));
		const prevTokens = gitStripRedirections(relocatedPrev);
		if (!prevTokens.length) continue;
		const prevHead = path.basename(prevTokens[0] || "").toLowerCase();
		if (prevHead === "echo") {
			let idx = 1;
			let interpretEscapes = false;
			while (idx < prevTokens.length && /^-[neE]+$/.test(prevTokens[idx])) {
				if (prevTokens[idx].includes("e")) interpretEscapes = true;
				if (prevTokens[idx].includes("E")) interpretEscapes = false;
				idx++;
			}
			const raw = prevTokens.slice(idx).join(" ");
			const payload = interpretEscapes ? gitUnescapePrintfText(raw) : raw;
			if (payload) return { payload };
			return null;
		}
		if (prevHead === "printf") {
			const payload = gitFormatPrintfPayload(prevTokens);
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
						const body = gitReadInputFile(relocatedPrev[++k], clauseDir, baseCwd);
						if (body) catChunks.push(body);
					} else {
						const gluedIn = tk.match(/^(?:0)?<([^<>&(].*)$/);
						if (gluedIn) {
							const body = gitReadInputFile(gluedIn[1], clauseDir, baseCwd);
							if (body) catChunks.push(body);
						}
					}
				}
			}
			let hasMutatingCatFlag = false;
			let afterDash = false;
			for (let k = 1; k < prevTokens.length; k++) {
				const tk = prevTokens[k];
				if (!afterDash && tk === "--") { afterDash = true; continue; }
				if (!afterDash && tk.startsWith("-") && tk !== "-") {
					if (tk !== "-u") hasMutatingCatFlag = true;
					continue;
				}
				if (tk === "-") continue;
				const body = gitReadInputFile(tk, clauseDir, baseCwd);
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
			const upstream = prevClause.piped && p > 0 ? gitExtractPipedPayload(clauses, p, clauseDir, baseCwd) : null;
			const upstreamText = upstream ? (upstream.payload || (upstream.heredocs ? upstream.heredocs.join("\n") : "")) : "";
			const mutated = gitExtractMutatingFilterPayload(prevHead, prevTokens, upstreamText);
			const combined = [mutated, upstreamText].filter(Boolean).join("\n");
			if (combined) return { payload: combined };
			return null;
		}
		if (Array.isArray(prevClause.heredocs) && prevClause.heredocs.length > 0) {
			return { heredocs: prevClause.heredocs.map((b) => String(b || "")).filter(Boolean) };
		}
		if (!GIT_PASSTHROUGH_PIPE_FILTERS.has(prevHead) || !prevClause.piped) break;
	}
	return null;
}

function gitInvocationsSingle(command, subcommand, depth = 0, inheritedDir = "", seenSubs = null, baseCwd = "") {
	if (!command) return [];
	if (depth > 4) return [{ args: [], dir: inheritedDir, gitDir: "", workTree: "", depthExceeded: true }];
	const optionWithValue = new Set([
		"-c", "-C", "--config-env", "--git-dir", "--work-tree", "--namespace",
		"--exec-path", "--super-prefix",
	]);
	const optionWithoutValue = new Set([
		"-p", "--paginate", "-P", "--no-pager", "--bare", "--no-replace-objects",
		"--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
	]);
	const results = [];
	const scopeDir = new Map([["", inheritedDir]]);
	const dirForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopeDir.has(key)) return scopeDir.get(key);
			const dot = key.lastIndexOf(".");
			if (dot < 0) return scopeDir.get("") || "";
			key = key.slice(0, dot);
		}
	};

	const clauses = shellClauses(command);
	for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
		const rawClause = clauses[cIdx];
		const clauseScope = String(rawClause.scope || "");
		const tokens = gitRelocateLeadingRedirections(gitStripGroupTokens(gitCloneClauseWithQuotes(rawClause, false)));
		if (!tokens.length) continue;
		if (tokens[0] === "cd" || tokens[0] === "pushd") {
			const cdSubDir = dirForScope(clauseScope);
			if (Array.isArray(rawClause.subs) && rawClause.subs.length > 0) {
				for (const sub of rawClause.subs) {
					if (seenSubs) seenSubs.add(sub);
					results.push(...gitInvocationsSingle(sub, subcommand, depth + 1, cdSubDir, seenSubs, baseCwd));
				}
			}
			let cdTarget = "";
			for (let k = 1; k < tokens.length; k++) {
				const arg = tokens[k];
				if (arg === "--") { cdTarget = tokens[k + 1] || ""; break; }
				if (arg.startsWith("-") && arg !== "-") continue;
				cdTarget = arg;
				break;
			}
			if (cdTarget && cdTarget !== "-" && !cdTarget.startsWith("~") && !/[$`]/.test(cdTarget)) {
				scopeDir.set(clauseScope, joinDir(dirForScope(clauseScope), cdTarget));
			}
			continue;
		}
		let clauseDir = dirForScope(clauseScope);
		if (Array.isArray(rawClause.subs) && rawClause.subs.length > 0) {
			for (const sub of rawClause.subs) {
				if (seenSubs) seenSubs.add(sub);
				results.push(...gitInvocationsSingle(sub, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
			}
		}
		for (let i = 0; i < tokens.length; i++) {
			const head = path.basename(tokens[i]).replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
			if (head === "eval" && i + 1 < tokens.length) {
				results.push(...gitInvocationsSingle(tokens.slice(i + 1).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
				break;
			}
			if (head === "watch") {
				let k = i + 1;
				let watchExec = false;
				while (k < tokens.length && tokens[k].startsWith("-")) {
					if (tokens[k] === "--") { k++; break; }
					if (tokens[k] === "-x" || tokens[k] === "--exec" || /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(tokens[k])) {
						watchExec = true;
						k++;
						continue;
					}
					k += /^(?:-n|--interval|-q|--equexit)$/.test(tokens[k]) ? 2 : 1;
				}
				const cmdTokens = tokens.slice(k);
				if (cmdTokens.length > 0) {
					if (!watchExec) {
						const joined = cmdTokens.join(" ");
						results.push(...gitInvocationsSingle(joined, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						if (cmdTokens.length > 1) {
							const quoted = cmdTokens.map(gitShellQuoteTok).join(" ");
							if (quoted !== joined) results.push(...gitInvocationsSingle(quoted, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						}
					} else {
						results.push(...gitInvocationsSingle(cmdTokens.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					}
				}
				continue;
			}
			if (head === "su" || head === "runuser") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						const rem = tokens.slice(k + 1);
						if (rem.length > 0 && !rem[0].startsWith("-")) {
							results.push(...gitInvocationsSingle(rem.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							break;
						}
						continue;
					}
					const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
					if (shortC || fl === "--command" || fl === "--session-command") {
						const cmdStr = (shortC && shortC[1]) ? shortC[1] : (k + 1 < tokens.length ? tokens[k + 1] : "");
						if (cmdStr) results.push(...gitInvocationsSingle(cmdStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						break;
					}
					if (fl.startsWith("--command=") || fl.startsWith("--session-command=")) {
						const cmdStr = fl.slice(fl.indexOf("=") + 1);
						if (cmdStr) results.push(...gitInvocationsSingle(cmdStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						break;
					}
					if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(fl)) { k++; continue; }
				}
				continue;
			}
			if (head === "sudo") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if ((fl === "-D" || fl === "--chdir") && k + 1 < tokens.length) {
						clauseDir = joinDir(clauseDir, tokens[++k]);
						continue;
					}
					if (fl.startsWith("-D") && fl.length > 2) {
						clauseDir = joinDir(clauseDir, fl.slice(2));
						continue;
					}
					if (fl.startsWith("--chdir=")) {
						clauseDir = joinDir(clauseDir, fl.slice("--chdir=".length));
						continue;
					}
					if (/^(?:-u|-g|-C|-h|-p|-r|-t|-T|-U|--user|--group|--close-from|--host|--prompt|--role|--type|--command-timeout|--other-user)$/.test(fl)) { k++; continue; }
					if (!fl.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
				}
				continue;
			}
			if (head === "start-stop-daemon") {
				let execBin = "";
				let startasBin = "";
				let ssdChdir = "";
				let execArgs = [];
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") { execArgs = tokens.slice(k + 1); break; }
					if (fl === "--exec" && k + 1 < tokens.length) { execBin = tokens[++k]; continue; }
					if (fl.startsWith("--exec=")) { execBin = fl.slice("--exec=".length); continue; }
					if (fl === "--startas" && k + 1 < tokens.length) { startasBin = tokens[++k]; continue; }
					if (fl.startsWith("--startas=")) { startasBin = fl.slice("--startas=".length); continue; }
					if (fl === "--chdir" && k + 1 < tokens.length) { ssdChdir = tokens[++k]; continue; }
					if (fl.startsWith("--chdir=")) { ssdChdir = fl.slice("--chdir=".length); continue; }
					if (/^--(?:pidfile|name|user|group|chuid|chroot|nicelevel|procsched|iosched|umask|output|signal|retry)$/.test(fl)) { k++; continue; }
					if (fl.startsWith("--")) continue;
					if (fl.startsWith("-") && fl.length > 1) {
						for (let j = 1; j < fl.length; j++) {
							const ch = fl[j];
							if (ch === "x") { execBin = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
							if (ch === "a") { startasBin = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
							if (ch === "d") { ssdChdir = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
							if (/[pnugcrNPIkOsR]/.test(ch)) {
								if (j + 1 >= fl.length && k + 1 < tokens.length) k++;
								break;
							}
						}
					}
				}
				const ssdDir = ssdChdir ? joinDir(clauseDir, ssdChdir) : clauseDir;
				const bins = [];
				if (execBin) bins.push(execBin);
				if (startasBin && startasBin !== execBin) bins.push(startasBin);
				for (const bin of bins) {
					results.push(...gitInvocationsSingle([bin, ...execArgs].map(gitShellQuoteTok).join(" "), subcommand, depth + 1, ssdDir, seenSubs, baseCwd));
				}
				continue;
			}
			if (head === "screen") {
				let k = i + 1;
				while (k < tokens.length && tokens[k].startsWith("-")) {
					const fl = tokens[k];
					if (fl === "--") { k++; break; }
					if ((fl === "-Logfile" || /^-(?!-)[A-Za-z]*[SctehsTpX]$/.test(fl)) && k + 1 < tokens.length) k += 2;
					else k++;
				}
				const sub = tokens.slice(k);
				if (sub.length > 0) results.push(...gitInvocationsSingle(sub.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
				continue;
			}
			if (head === "tmux") {
				let k = i + 1;
				while (k < tokens.length && tokens[k].startsWith("-")) {
					const fl = tokens[k];
					if (fl === "--") { k++; break; }
					if (/^-[cfLST]$/.test(fl) && k + 1 < tokens.length) k += 2;
					else k++;
				}
				const sub = tokens[k];
				if (sub && /^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw|run-shell|run|display-popup|popup|send-keys|send)$/.test(sub)) {
					k++;
					while (k < tokens.length && tokens[k].startsWith("-")) {
						const fl = tokens[k];
						if (fl === "--") { k++; break; }
						if ((sub === "send-keys" || sub === "send") ? /^-[tN]$/.test(fl) : /^-(?!-)[A-Za-z]*[stcneFxwyhl]$/.test(fl)) {
							k += 2;
						} else {
							k++;
						}
					}
					const rem = tokens.slice(k);
					if (sub === "send-keys" || sub === "send") {
						const keyWords = rem.filter((w) => !/^(?:Enter|C-m|C-j|KP_Enter)$/i.test(w));
						if (keyWords.length) results.push(...gitInvocationsSingle(keyWords.join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					} else if (rem.length === 1) {
						results.push(...gitInvocationsSingle(rem[0], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					} else if (rem.length > 1) {
						results.push(...gitInvocationsSingle(rem.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						if (/\s/.test(rem[rem.length - 1])) results.push(...gitInvocationsSingle(rem[rem.length - 1], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					}
				}
				continue;
			}
			if (head === "xargs" && cIdx > 0 && rawClause.piped) {
				const piped = gitExtractPipedPayload(clauses, cIdx, clauseDir, baseCwd);
				if (piped) {
					let repl = null;
					let k = i + 1;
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
					const payloads = piped.heredocs ? piped.heredocs : [piped.payload];
					for (const pl of payloads) {
						if (!pl) continue;
						if (subCmd.length > 0) {
							if (repl) {
								const expanded = subCmd.map((t) => t.split(repl).join(pl));
								results.push(...gitInvocationsSingle(expanded.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							} else {
								results.push(...gitInvocationsSingle(`${subCmd.map(gitShellQuoteTok).join(" ")} ${pl}`, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							}
						}
					}
				}
				continue;
			}
			if (head === "env") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if ((fl === "-C" || fl === "--chdir") && k + 1 < tokens.length) {
						clauseDir = joinDir(clauseDir, tokens[++k]);
						continue;
					}
					if (fl.startsWith("-C") && fl.length > 2) {
						clauseDir = joinDir(clauseDir, fl.slice(2));
						continue;
					}
					if (fl.startsWith("--chdir=")) {
						clauseDir = joinDir(clauseDir, fl.slice("--chdir=".length));
						continue;
					}
					const splitM = fl.match(/^(?:-(?!-)[A-Za-z0]*?S([\s\S]*)|--split-string(?:=([\s\S]*))?)$/);
					if (splitM) {
						const inline = splitM[1] || splitM[2] || "";
						const splitStr = inline || (k + 1 < tokens.length ? tokens[k + 1] : "");
						if (splitStr) results.push(...gitInvocationsSingle(splitStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						break;
					}
					if (/^(?:-u|--unset|-a|--argv0)$/.test(fl)) { k++; continue; }
					if (!fl.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
				}
				continue;
			}
			if (head === "flock") {
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					const shortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
					if (shortC) {
						const cmdStr = shortC[1] || (k + 1 < tokens.length ? tokens[k + 1] : "");
						if (cmdStr) results.push(...gitInvocationsSingle(cmdStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						break;
					}
					if (fl === "--command" && k + 1 < tokens.length) {
						results.push(...gitInvocationsSingle(tokens[k + 1], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						break;
					}
					if (fl.startsWith("--command=")) {
						results.push(...gitInvocationsSingle(fl.slice("--command=".length), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						break;
					}
				}
				continue;
			}
			if (head === "script") {
				const scriptValOpts = new Set(["-o", "-O", "-B", "-T", "-E", "-I", "-m", "--output-limit", "--log-out", "--log-in", "--log-io", "--log-timing", "--logging-format", "--echo"]);
				let sawScriptCommand = false;
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if (fl === "-t" || fl === "--timing") continue;
					if (scriptValOpts.has(fl)) { k++; continue; }
					if (/^--(?:output-limit|log-out|log-in|log-io|log-timing|logging-format|timing|echo)=/.test(fl)) continue;
					if (fl === "--command") {
						if (k + 1 < tokens.length) {
							const cmdStr = tokens[++k];
							if (cmdStr) {
								sawScriptCommand = true;
								results.push(...gitInvocationsSingle(cmdStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							}
						}
						continue;
					}
					if (fl.startsWith("--command=")) {
						const cmdStr = fl.slice("--command=".length);
						if (cmdStr) {
							sawScriptCommand = true;
							results.push(...gitInvocationsSingle(cmdStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						}
						continue;
					}
					if (fl.startsWith("-") && !fl.startsWith("--") && fl.length > 1) {
						for (let pos = 1; pos < fl.length; pos++) {
							const ch = fl[pos];
							if (ch === "c") {
								const attached = fl.slice(pos + 1);
								const cmdStr = attached || (k + 1 < tokens.length ? tokens[++k] : "");
								if (cmdStr) {
									sawScriptCommand = true;
									results.push(...gitInvocationsSingle(cmdStr, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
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
					for (let k = i + 1; k < tokens.length; k++) {
						if (/^\d*<<<$/.test(tokens[k]) && k + 1 < tokens.length) {
							results.push(...gitInvocationsSingle(tokens[++k], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						} else {
							const gluedHere = tokens[k].match(/^\d*<<<([\s\S]+)$/);
							if (gluedHere) results.push(...gitInvocationsSingle(gluedHere[1], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							else if (/^(?:0)?<$/.test(tokens[k]) && k + 1 < tokens.length) {
								const redirBody = gitReadInputFile(tokens[++k], clauseDir, baseCwd);
								if (redirBody) results.push(...gitInvocationsSingle(redirBody, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							} else {
								const gluedIn = tokens[k].match(/^(?:0)?<([^<>&(].*)$/);
								if (gluedIn) {
									const redirBody = gitReadInputFile(gluedIn[1], clauseDir, baseCwd);
									if (redirBody) results.push(...gitInvocationsSingle(redirBody, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
								}
							}
						}
					}
					if (Array.isArray(rawClause.heredocs) && rawClause.heredocs.length > 0) {
						for (const hdBody of rawClause.heredocs) {
							results.push(...gitInvocationsSingle(String(hdBody || ""), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						}
					}
					if (cIdx > 0 && rawClause.piped) {
						const piped = gitExtractPipedPayload(clauses, cIdx, clauseDir, baseCwd);
						if (piped) {
							if (piped.payload) results.push(...gitInvocationsSingle(piped.payload, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							if (piped.heredocs) {
								for (const hdBody of piped.heredocs) results.push(...gitInvocationsSingle(hdBody, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							}
						}
					}
				}
				continue;
			}
			if (/^(?:sh|bash|rbash|zsh|dash|ksh|fish|ash|pwsh|powershell|cmd|at|batch)$/.test(head)) {
				let foundInline = false;
				if (head !== "at" && head !== "batch") {
					for (let k = i + 1; k < tokens.length; k++) {
						const fl = tokens[k];
						if (fl === "--") break;
						if (head === "pwsh" || head === "powershell") {
							const encSepM = fl.match(/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)[:=](.+)$/i);
							const encB64 = encSepM
								? encSepM[1]
								: (/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i.test(fl) && k + 1 < tokens.length ? tokens[k + 1] : "");
							if (encB64) {
								try {
									const decoded = Buffer.from(encB64.replace(/\s+/g, ""), "base64").toString("utf16le");
									if (decoded.trim()) results.push(...gitInvocationsSingle(decoded, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
								} catch {}
								foundInline = true;
								break;
							}
							const pwshCmdM = fl.match(/^-(?:c|co|com|comm|comma|comman|command)(?:[:=]([\s\S]*))?$/i);
							if (pwshCmdM) {
								const payload = pwshCmdM[1] !== undefined
									? [pwshCmdM[1], ...tokens.slice(k + 1)].join(" ")
									: (k + 1 < tokens.length ? tokens.slice(k + 1).join(" ") : "");
								if (payload.trim()) results.push(...gitInvocationsSingle(payload, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
								foundInline = true;
								break;
							}
						}
						if (/^(?:-[A-Za-z]*c[A-Za-z]*|--command|--execute|-command|\/c)$/i.test(fl)) {
							let start = k + 1;
							while (start < tokens.length && tokens[start] === "--") start++;
							if (start < tokens.length) {
								results.push(...gitInvocationsSingle(tokens.slice(start).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
								foundInline = true;
							}
							break;
						}
						const eqM = fl.match(/^--(?:command|execute)=(.+)$/i);
						if (eqM) {
							results.push(...gitInvocationsSingle(eqM[1], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							foundInline = true;
							break;
						}
					}
				}
				if (!foundInline) {
					for (let k = i + 1; k < tokens.length; k++) {
						if (/^\d*<<<$/.test(tokens[k]) && k + 1 < tokens.length) {
							results.push(...gitInvocationsSingle(tokens[++k], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						} else {
							const gluedHere = tokens[k].match(/^\d*<<<([\s\S]+)$/);
							if (gluedHere) results.push(...gitInvocationsSingle(gluedHere[1], subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							else if (/^(?:0)?<$/.test(tokens[k]) && k + 1 < tokens.length) {
								const redirBody = gitReadInputFile(tokens[++k], clauseDir, baseCwd);
								if (redirBody) results.push(...gitInvocationsSingle(redirBody, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
							} else {
								const gluedIn = tokens[k].match(/^(?:0)?<([^<>&(].*)$/);
								if (gluedIn) {
									const redirBody = gitReadInputFile(gluedIn[1], clauseDir, baseCwd);
									if (redirBody) results.push(...gitInvocationsSingle(redirBody, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
								}
							}
						}
					}
				}
				if (!foundInline && Array.isArray(rawClause.heredocs) && rawClause.heredocs.length > 0) {
					for (const hdBody of rawClause.heredocs) {
						results.push(...gitInvocationsSingle(String(hdBody || ""), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					}
				}
				if (!foundInline && cIdx > 0 && rawClause.piped) {
					const piped = gitExtractPipedPayload(clauses, cIdx, clauseDir, baseCwd);
					if (piped) {
						if (piped.payload) results.push(...gitInvocationsSingle(piped.payload, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						if (piped.heredocs) {
							for (const hdBody of piped.heredocs) results.push(...gitInvocationsSingle(hdBody, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						}
					}
				}
			} else if (/^(?:py(?:thon|py)?(?:\d+(?:\.\d+)?)?|node(?:js)?|ruby|perl|php|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) {
				const isPy = /^py(?:thon|py)?(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(head);
				const scriptPayloads = [];
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if (isPy) {
						if (fl === "--check-hash-based-pycs" && k + 1 < tokens.length) { k++; continue; }
						if (fl.startsWith("--check-hash-based-pycs=")) continue;
						if (/^-[23](?:\.\d+)?(?:-(?:32|64))?$/.test(fl)) continue;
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
									if (attached) scriptPayloads.push(attached);
									else if (k + 1 < tokens.length) scriptPayloads.push(tokens[++k]);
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
							while (evalIdx < tokens.length) {
								const evTok = tokens[evalIdx];
								if (evTok === "--") { evalIdx += 1; break; }
								if (!/^--?[a-zA-Z]/.test(evTok)) break;
								if (/^(?:--ext|--import-map|--config|-c|--lock|--preload|--conditions|--env-file|--location|--cert|--seed|--log-level|-L|--v8-flags)$/.test(evTok) && evalIdx + 1 < tokens.length) {
									evalIdx += 2;
								} else {
									evalIdx += 1;
								}
							}
							if (evalIdx < tokens.length) scriptPayloads.push(tokens[evalIdx]);
							break;
						}
						if ((/^(?:-e|-E|-r|-R|-p|--eval|--print)$/.test(fl) || /^-(?!-)[A-Za-z]*[eE]$/.test(fl)) && k + 1 < tokens.length) {
							scriptPayloads.push(tokens[++k]);
							continue;
						}
						const attM = fl.match(/^-(?!-)(?:[A-Za-z]*[eE]|r|R|p)([\s\S]+)$/);
						if (attM && !fl.startsWith("--")) { scriptPayloads.push(attM[1]); continue; }
					}
					if (fl.startsWith("--eval=")) { scriptPayloads.push(fl.slice("--eval=".length)); continue; }
					if (fl.startsWith("--print=")) { scriptPayloads.push(fl.slice("--print=".length)); continue; }
					if (/^\d*<<<$/.test(fl) && k + 1 < tokens.length) {
						scriptPayloads.push(tokens[++k]);
						continue;
					}
					const gluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
					if (gluedHere) scriptPayloads.push(gluedHere[1]);
				}
				if (Array.isArray(rawClause.heredocs) && rawClause.heredocs.length > 0) {
					for (const hdBody of rawClause.heredocs) scriptPayloads.push(String(hdBody || ""));
				}
				if (cIdx > 0 && rawClause.piped) {
					const piped = gitExtractPipedPayload(clauses, cIdx, clauseDir, baseCwd);
					if (piped) {
						if (piped.payload) scriptPayloads.push(piped.payload);
						if (piped.heredocs) {
							for (const hdBody of piped.heredocs) scriptPayloads.push(String(hdBody || ""));
						}
					}
				}
				for (const rawCode of scriptPayloads) {
					if (!rawCode) continue;
					let code = String(rawCode);
					let prevCode = "";
					for (let pass = 0; pass < 6 && code !== prevCode; pass++) {
						prevCode = code;
						code = code
							.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:\+\s*)?'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1$2'")
							.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:\+\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
							.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*\+\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
							.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*\+\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1$2"');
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
						if (/(?:^|[\\/])git(?:\.exe)?$/i.test(parts[0])) {
							results.push(...gitInvocationsSingle(parts.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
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
						if (parts.length > 0 && /(?:^|[\\/])git(?:\.exe)?$/i.test(parts[0])) {
							results.push(...gitInvocationsSingle(parts.map(gitShellQuoteTok).join(" "), subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						}
					}
					const strRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
					let sm;
					while ((sm = strRe.exec(code)) !== null) {
						const lit = sm[1] !== undefined ? sm[1] : (sm[2] !== undefined ? sm[2] : sm[3]);
						if (lit && /(?:^|[^A-Za-z0-9_])git\b/i.test(lit)) {
							results.push(...gitInvocationsSingle(lit, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
						}
					}
				}
			}
			if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(tokens[i])) continue;
			let j = i + 1;
			let dir = clauseDir;
			let gitDir = "";
			let workTree = "";
			while (j < tokens.length) {
				const token = tokens[j];
				if (token === "-C") { dir = joinDir(dir, tokens[j + 1] || ""); j += 2; continue; }
				if (/^-C.+$/.test(token)) { dir = joinDir(dir, token.slice(2)); j += 1; continue; }
				if (/^-c.+$/.test(token)) { j += 1; continue; }
				if (token === "--git-dir") { gitDir = tokens[j + 1] || ""; j += 2; continue; }
				if (token === "--work-tree") { workTree = tokens[j + 1] || ""; j += 2; continue; }
				if (/^--git-dir=.+$/.test(token)) { gitDir = token.slice(token.indexOf("=") + 1); j += 1; continue; }
				if (/^--work-tree=.+$/.test(token)) { workTree = token.slice(token.indexOf("=") + 1); j += 1; continue; }
				if (/^--(?:config-env|namespace|exec-path|super-prefix)=/.test(token)) { j += 1; continue; }
				if (optionWithValue.has(token)) { j += 2; continue; }
				if (optionWithoutValue.has(token) || /^-[pP]+$/.test(token)) { j += 1; continue; }
				if (token.startsWith("--")) { j += 1; continue; }
				break;
			}
			if (tokens[j] === subcommand) {
				results.push({ args: tokens.slice(j + 1), dir, gitDir, workTree });
			}
		}
	}
	return results;
}

/** Collect ALL matching `git <subcommand>` invocations across all segments and executable substitutions. */
function gitInvocations(command, subcommand, baseCwd = "") {
	const seenSubs = new Set();
	const results = gitInvocationsSingle(command, subcommand, 0, "", seenSubs, baseCwd);
	if (core.extractExecutableSubstitutions) {
		for (const sub of core.extractExecutableSubstitutions(command)) {
			if (seenSubs.has(sub)) continue;
			results.push(...gitInvocationsSingle(sub, subcommand, 0, "", seenSubs, baseCwd));
		}
	}
	return results;
}

/** Like gitCommandArgs, plus the directory the command runs in: earlier `cd <dir>` segments and `git -C <dir>` / `--git-dir` / `--work-tree`. */
function gitInvocation(command, subcommand) {
	return gitInvocations(command, subcommand)[0] || null;
}

const PROTECTED_BRANCHES_FILE = path.join(__dirname, "..", "..", "context", "push-protected-branches.json");

/** Opt-in list of branches that take no direct push. Empty (the default) keeps routine push open. */
function readProtectedBranches(opts) {
	if (Array.isArray(opts && opts.protectedBranches)) return opts.protectedBranches;
	try {
		const list = JSON.parse(fs.readFileSync(PROTECTED_BRANCHES_FILE, "utf8")).protected_branches;
		return Array.isArray(list) ? list.filter((name) => typeof name === "string" && name) : [];
	} catch {
		return [];
	}
}

function currentBranchOf(opts, target = {}) {
	if (opts && typeof opts.currentBranch === "string") return opts.currentBranch;
	try {
		const { execFileSync } = require("child_process");
		const rawBase = (opts && opts.cwd) || process.cwd();
		const workdir = opts && opts.tool_input && typeof opts.tool_input.workdir === "string" ? opts.tool_input.workdir.trim() : "";
		const base = workdir ? path.resolve(rawBase, workdir) : rawBase;
		const gitArgs = [];
		if (target.gitDir) gitArgs.push("--git-dir", path.resolve(target.dir || base, target.gitDir));
		if (target.workTree) gitArgs.push("--work-tree", path.resolve(target.dir || base, target.workTree));
		gitArgs.push("rev-parse", "--abbrev-ref", "HEAD");
		return execFileSync("git", gitArgs, { cwd: path.resolve(base, target.dir || "."), timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
}

/** Non-force, non-deleting push: block `--all` / `--branches`, and a direct push to a protected branch when the list is not empty. */
function pushScopeViolation(args, opts, target) {
	const clean = args.map((arg) => arg.replace(/^["']|["']$/g, ""));
	if (clean.some((arg) => arg === "--all" || arg === "--branches")) {
		return { reason: "[Harness] ⚠️ PUSH --all 차단\n\n--all(--branches) 는 모든 로컬 브랜치를 한꺼번에 밀어 보호 가지까지 건드립니다. 가지를 하나씩 지정하세요." };
	}
	const protectedBranches = readProtectedBranches(opts);
	if (!protectedBranches.length) return null;
	const valueOptions = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);
	const positional = [];
	let explicitRepo = null;
	for (let i = 0; i < clean.length; i++) {
		const arg = clean[i];
		if (arg === "--") { positional.push(...clean.slice(i + 1)); break; }
		if (arg === "--repo") { explicitRepo = clean[++i] || ""; continue; }
		if (arg.startsWith("--repo=")) { explicitRepo = arg.slice("--repo=".length); continue; }
		if (valueOptions.has(arg)) { i += 1; continue; }
		if (!arg.startsWith("-")) positional.push(arg);
	}
	const refspecs = explicitRepo !== null ? positional : positional.slice(1);
	const current = currentBranchOf(opts, target);
	const targets = refspecs.length
		? refspecs.map((spec) => {
			const dst = spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec;
			const name = dst.replace(/^refs\/heads\//, "");
			return name === "HEAD" || name === "@" ? current : name;
		})
		: [current];
	const hit = targets.find((name) => name && protectedBranches.includes(name));
	if (!hit) return null;
	return { reason: `[Harness] ⚠️ 보호 가지 직접 push 차단\n가지: ${hit}\n\n이 가지는 push-protected-branches.json 의 보호 목록에 있습니다. 작업 가지로 올려 PR 로 병합하세요.` };
}

/** git-push-guard — allow routine push; block remote deletion/history rewriting */
function gitPush(command, opts = {}) {
	const stripped = core.stripQuotesBlank(command);
	if (/^\s*(echo|printf)\s/.test(stripped) && !/(?:[|;&\r\n`]|\$\(|[<>]\()/.test(stripped)) return null;
	const rawCwd = (opts && opts.cwd) || process.cwd();
	const workdir = opts && opts.tool_input && typeof opts.tool_input.workdir === "string" && opts.tool_input.workdir.trim()
		? opts.tool_input.workdir.trim()
		: "";
	const baseCwd = workdir ? path.resolve(rawCwd, workdir) : rawCwd;
	const invocations = gitInvocations(command, "push", baseCwd);
	if (!invocations.length) return null;
	for (const invocation of invocations) {
		if (invocation.depthExceeded) {
			return { reason: "[Harness] 명령 중첩 깊이가 한도(depth > 4)를 초과하여 안전을 위해 차단합니다." };
		}
		const args = invocation.args;
		const pushClause = ` ${args.join(" ")}`;
		const isRemoteRefDelete = /(?:^|\s)--delete(?:=|\s|$)/.test(pushClause)
			|| /(?:^|\s)-(?!-)[A-Za-z]*d[A-Za-z]*(?:\s|$)/.test(pushClause)
			|| /(?:^|\s)--(?:mirror|prune)(?:\s|$)/.test(pushClause)
			|| /(?:^|\s)["']?:(?:refs\/(?:heads|tags)\/)?[^\s"';&|]+/.test(pushClause);
		const isForce = /(?:^|\s)--force(?:-with-lease|-if-includes)?(?:=\S+)?(?:\s|$)/.test(pushClause)
			|| /(?:^|\s)-(?!-)[A-Za-z]*f[A-Za-z]*(?:\s|$)/.test(pushClause)
			|| /(?:^|\s)\+\S+/.test(pushClause);
		if (!isRemoteRefDelete && !isForce) {
			const scopeHit = pushScopeViolation(args, opts, invocation);
			if (scopeHit) return scopeHit;
			continue;
		}
		let remote = "", branch = "";
		const positional = args.filter((arg) => !/^--?[A-Za-z]/.test(arg));
		if (positional.length >= 1) remote = positional[0];
		if (positional.length >= 2) branch = positional[1];
		const remoteLabel = remote || "(default)";
		const branchLabel = branch || "(current branch)";
		if (isRemoteRefDelete) {
			return { reason: `[Harness] ⚠️ REMOTE REF DELETE 차단\n리모트: ${remoteLabel}, 대상: ${branchLabel}\n\n원격 브랜치나 태그 삭제는 되돌리기 어려운 변경입니다.\n사용자에게 명시적으로 확인받으세요.` };
		}
		return { reason: `[Harness] ⚠️ FORCE PUSH 차단\n리모트: ${remoteLabel}, 브랜치: ${branchLabel}\n\nForce push는 원격 히스토리를 덮어씁니다. 되돌리기 어려울 수 있습니다.\n사용자에게 명시적으로 확인받으세요.` };
	}
	return null;
}


module.exports={destructiveGit,commit,gitPush};
