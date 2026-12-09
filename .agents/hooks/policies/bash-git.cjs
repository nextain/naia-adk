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

const {
	PASSTHROUGH_PIPE_FILTERS: GIT_PASSTHROUGH_PIPE_FILTERS,
	NODE_VALUE_FLAGS: GIT_NODE_VALUE_FLAGS,
	parseNpmRunner: gitParseNpmRunner,
	parsePnpmYarnRunner: gitParsePnpmYarnRunner,
	createShellRubyEnvState: gitCreateShellRubyEnvState,
	deriveChildRubyEnvState: gitDeriveChildRubyEnvState,
	updateShellRubyEnv: gitUpdateShellRubyEnv,
	resolveClauseRubyEnv: gitResolveClauseRubyEnv,
	readPreloadScriptBody: gitReadPreloadScriptBody,
	extractRubyInterpolations: gitExtractRubyInterpolations,
	extractPythonFStringExprs: gitExtractPythonFStringExprs,
	extractJsTemplateExprs: gitExtractJsTemplateExprs,
	extractQuotedStringLiterals: gitExtractQuotedStringLiterals,
	applyCompoundIsolationScopes: gitApplyCompoundIsolationScopes,
	stripScriptComments: gitStripScriptComments,
	unescapePrintfText: gitUnescapePrintfText,
	formatPrintfPayload: gitFormatPrintfPayload,
	expandTrSet: gitExpandTrSet,
	extractMutatingFilterPayload: gitExtractMutatingFilterPayload,
	cloneClauseWithQuotes: gitCloneClauseWithQuotes,
	stripGroupTokens: gitStripGroupTokens,
	relocateLeadingRedirections: gitRelocateLeadingRedirections,
	stripRedirections: gitStripRedirections,
	readShellInputFile: gitReadInputFile,
	extractInputRedirsFromTokens: gitExtractInputRedirsFromTokens,
	extractPipedPayload: gitExtractPipedPayload,
	peelPythonTaskRunner: gitPeelPythonTaskRunner,
} = require("../core/pipe-payload-helpers.cjs");

function gitShellQuoteTok(t) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(t) ? t : `'${String(t).replace(/'/g, `'\\''`)}'`;
}

function gitInvocationsSingle(command, subcommand, depth = 0, inheritedDir = "", seenSubs = null, baseCwd = "", inheritedRubyEnv = null) {
	return gitInvocationsSingleImpl(command, subcommand, depth, inheritedDir, seenSubs, baseCwd, inheritedRubyEnv);
}

function gitInvocationsSingleImpl(command, subcommand, depth = 0, inheritedDir = "", seenSubs = null, baseCwd = "", inheritedRubyEnv = null, outState = null) {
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
	const scopeStack = new Map([["", outState?.dirStack ? [...outState.dirStack] : []]]);
	const scopePrevDir = new Map([["", outState?.prevDir !== undefined ? outState.prevDir : null]]);
	const dirForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopeDir.has(key)) return scopeDir.get(key);
			const dot = key.lastIndexOf(".");
			if (dot < 0) return scopeDir.get("") || "";
			key = key.slice(0, dot);
		}
	};
	const prevDirForScope = (scope) => {
		let key = String(scope || "");
		while (true) {
			if (scopePrevDir.has(key)) return scopePrevDir.get(key);
			const dot = key.lastIndexOf(".");
			if (dot < 0) return scopePrevDir.get("") ?? null;
			key = key.slice(0, dot);
		}
	};
	const dirStackForScope = (scope) => {
		const sKey = String(scope || "");
		if (scopeStack.has(sKey)) return scopeStack.get(sKey);
		let key = sKey;
		let parentStack = [];
		while (true) {
			const dot = key.lastIndexOf(".");
			if (dot < 0) { parentStack = scopeStack.get("") || []; break; }
			key = key.slice(0, dot);
			if (scopeStack.has(key)) { parentStack = scopeStack.get(key); break; }
		}
		const copy = [...parentStack];
		scopeStack.set(sKey, copy);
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

	const clauses = shellClauses(command);
	gitApplyCompoundIsolationScopes(clauses, {
		getTokens: (cl) => cl,
		isPipedIn: (idx) => Boolean(clauses[idx]?.piped),
		isPipedOutOrBg: (idx) => Boolean(clauses[idx + 1]?.piped || clauses[idx]?.background),
		getScope: (cl) => cl.scope || "",
		setScope: (cl, sc) => { cl.scope = sc; },
	});
	const rubyEnvState = gitCreateShellRubyEnvState(inheritedRubyEnv);
	for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
		const rawClause = clauses[cIdx];
		const clauseScope = String(rawClause.scope || "");
		const inPipelineOrBg = Boolean(rawClause.piped || clauses[cIdx + 1]?.piped || rawClause.background);
		const tokens = gitRelocateLeadingRedirections(gitStripGroupTokens(gitCloneClauseWithQuotes(rawClause, false)));
		if (!tokens.length) continue;
		gitUpdateShellRubyEnv(tokens, rubyEnvState);
		const clauseRubyEnv = gitDeriveChildRubyEnvState(tokens, tokens.length, rubyEnvState);
		const gitInvocationsSingle = (cmd, sub, d, dir, seen, cwd) => gitInvocationsSingleImpl(cmd, sub, d, dir, seen, cwd, clauseRubyEnv);
		const cdToks = unwrapCd(tokens);
		const cdHead = cdToks ? cdToks[0] : "";
		if (cdHead === "cd" || cdHead === "pushd") {
			const cdSubDir = dirForScope(clauseScope);
			if (Array.isArray(rawClause.subs) && rawClause.subs.length > 0) {
				for (const sub of rawClause.subs) {
					if (seenSubs) seenSubs.add(sub);
					results.push(...gitInvocationsSingle(sub, subcommand, depth + 1, cdSubDir, seenSubs, baseCwd));
				}
			}
			if (!inPipelineOrBg) {
				let cdTarget = "";
				for (let k = 1; k < cdToks.length; k++) {
					const arg = cdToks[k];
					if (arg === "--") { cdTarget = cdToks[k + 1] || ""; break; }
					if (arg.startsWith("-") && arg !== "-") continue;
					cdTarget = arg;
					break;
				}
				if (cdTarget === "-") {
					const prev = prevDirForScope(clauseScope);
					if (prev !== null) {
						if (cdHead === "pushd") dirStackForScope(clauseScope).push(cdSubDir);
						scopePrevDir.set(clauseScope, cdSubDir);
						scopeDir.set(clauseScope, prev);
					}
				} else {
					if (cdHead === "pushd") {
						dirStackForScope(clauseScope).push(cdSubDir);
					}
					if (cdTarget && !cdTarget.startsWith("~") && !/[$`]/.test(cdTarget)) {
						scopePrevDir.set(clauseScope, cdSubDir);
						scopeDir.set(clauseScope, joinDir(cdSubDir, cdTarget));
					}
				}
			}
			continue;
		}
		if (cdHead === "popd") {
			const cdSubDir = dirForScope(clauseScope);
			if (Array.isArray(rawClause.subs) && rawClause.subs.length > 0) {
				for (const sub of rawClause.subs) {
					if (seenSubs) seenSubs.add(sub);
					results.push(...gitInvocationsSingle(sub, subcommand, depth + 1, cdSubDir, seenSubs, baseCwd));
				}
			}
			if (!inPipelineOrBg) {
				const st = dirStackForScope(clauseScope);
				if (st.length > 0) {
					scopePrevDir.set(clauseScope, cdSubDir);
					scopeDir.set(clauseScope, st.pop());
				}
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
				const evalToks = tokens[i + 1] === "--" ? tokens.slice(i + 2) : tokens.slice(i + 1);
				const evalPayload = evalToks.join(" ");
				if (evalPayload.trim()) {
					const evalState = { dir: dirForScope(clauseScope), dirStack: [...dirStackForScope(clauseScope)], prevDir: prevDirForScope(clauseScope) };
					results.push(...gitInvocationsSingleImpl(evalPayload, subcommand, depth + 1, clauseDir, seenSubs, baseCwd, clauseRubyEnv, evalState));
					if (clauseDir === dirForScope(clauseScope) && !inPipelineOrBg) {
						scopeDir.set(clauseScope, evalState.dir);
						scopeStack.set(clauseScope, evalState.dirStack);
						scopePrevDir.set(clauseScope, evalState.prevDir);
					}
				}
				break;
			}
			if (head === "npx" || head === "bunx" || head === "pnpx" || head === "npm") {
				const parsed = gitParseNpmRunner(tokens, i + 1, head === "npm");
				if (parsed.isExec && parsed.callCmd !== null) {
					results.push(...gitInvocationsSingle(parsed.callCmd, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					break;
				}
				continue;
			}
			if (head === "pnpm" || head === "yarn") {
				const parsed = gitParsePnpmYarnRunner(tokens, i + 1);
				for (const cd of parsed.chdirs || []) clauseDir = joinDir(clauseDir, cd);
				if (parsed.isExec && parsed.shellCmd !== null) {
					results.push(...gitInvocationsSingle(parsed.shellCmd, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
					break;
				}
				continue;
			}
			if (head === "poetry" || head === "pipenv" || head === "pdm" || head === "hatch" || head === "rye") {
				const parsed = gitPeelPythonTaskRunner(head, tokens, i + 1);
				if (parsed) {
					for (const cd of parsed.chdirs) clauseDir = joinDir(clauseDir, cd);
					if (parsed.isRun && parsed.nextIdx < tokens.length) {
						if (parsed.headOverride) {
							tokens[parsed.nextIdx] = parsed.headOverride;
						}
						if (parsed.nextIdx > i) i = parsed.nextIdx - 1;
					}
				}
				continue;
			}
			if (head === "uv" || head === "uvx") {
				let inRun = head === "uvx";
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") break;
					if (fl === "--directory" && k + 1 < tokens.length) { clauseDir = joinDir(clauseDir, tokens[++k]); continue; }
					if (fl.startsWith("--directory=")) { clauseDir = joinDir(clauseDir, fl.slice("--directory=".length)); continue; }
					if (!inRun && fl === "run") { inRun = true; continue; }
					if (!fl.startsWith("-")) break;
					if (/^(?:--project|--config-file|--cache-dir|--python-preference|--python-fetch|--color|--allow-insecure-host|-p|--python|--with|--with-editable|--with-requirements|--from|--constraints|-c|--overrides|--build-constraints|-b|--env-file|--group|--extra|--index|--default-index|--extra-index-url|--find-links|-f|--index-url|-i|--index-strategy|--keyring-provider|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--config-setting|--config-settings-package|-C|--only-group|--no-group|--package|--refresh-package|--reinstall-package|--upgrade-package|-P|--no-build-package|--no-binary-package|--link-mode|-m|--module|--script|--gui-script)$/.test(fl) && k + 1 < tokens.length) {
						k++;
						continue;
					}
				}
				continue;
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
					if (fl.startsWith("--chdir=")) {
						clauseDir = joinDir(clauseDir, fl.slice("--chdir=".length));
						continue;
					}
					if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)$/.test(fl)) { k++; continue; }
					if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)=/.test(fl)) continue;
					if (fl.startsWith("--")) continue;
					if (fl.startsWith("-") && fl.length > 1) {
						for (let j = 1; j < fl.length; j++) {
							const ch = fl[j];
							if (ch === "D") {
								const val = j + 1 < fl.length ? fl.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : "");
								if (val) clauseDir = joinDir(clauseDir, val);
								break;
							}
							if ("RTtChruUgp".includes(ch)) {
								if (j + 1 >= fl.length && k + 1 < tokens.length) k++;
								break;
							}
						}
						continue;
					}
					if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) break;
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
			} else if (/^(?:py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|deno|bun|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i.test(head)) {
				const isPy = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
				const scriptPayloads = [];
				const rubyIncludeDirs = [];
				const rubyReqArgs = [];
				if (/^ruby/i.test(head)) {
					const rubyEnv = gitResolveClauseRubyEnv(tokens, i, rubyEnvState);
					rubyIncludeDirs.push(...rubyEnv.includeDirs);
					rubyReqArgs.push(...rubyEnv.reqArgs);
				}
				for (let k = i + 1; k < tokens.length; k++) {
					const fl = tokens[k];
					if (fl === "--") {
						if (scriptPayloads.length === 0 && k + 1 < tokens.length) {
							const body = gitReadInputFile(tokens[k + 1], clauseDir, baseCwd);
							if (body) scriptPayloads.push(body);
						}
						break;
					}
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
						if (/^\d*<<<$/.test(fl) && k + 1 < tokens.length) { scriptPayloads.push(tokens[++k]); continue; }
						const pyGluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
						if (pyGluedHere) { scriptPayloads.push(pyGluedHere[1]); continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
						if (!fl.startsWith("-")) {
							if (scriptPayloads.length === 0) {
								const body = gitReadInputFile(fl, clauseDir, baseCwd);
								if (body) scriptPayloads.push(body);
							}
							break;
						}
					} else if (/^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
						if (/^--(?:run|process-begin|process-code|process-end)$/.test(fl) && k + 1 < tokens.length) {
							scriptPayloads.push(tokens[++k]);
							continue;
						}
						const phpCodeEq = fl.match(/^--(?:run|process-begin|process-code|process-end)=([\s\S]*)$/);
						if (phpCodeEq) { scriptPayloads.push(phpCodeEq[1]); continue; }
						if (/^--(?:file|process-file)$/.test(fl) && k + 1 < tokens.length) {
							const body = gitReadInputFile(tokens[++k], clauseDir, baseCwd);
							if (body) scriptPayloads.push(body);
							continue;
						}
						const phpFileEq = fl.match(/^--(?:file|process-file)=([\s\S]+)$/);
						if (phpFileEq) {
							const body = gitReadInputFile(phpFileEq[1], clauseDir, baseCwd);
							if (body) scriptPayloads.push(body);
							continue;
						}
						if (/^--(?:php-ini|define|zend-extension|server|docroot)$/.test(fl) && k + 1 < tokens.length) { k++; continue; }
						if (fl.startsWith("--")) continue;
						if (fl.startsWith("-") && fl.length > 1) {
							for (let pos = 1; pos < fl.length; pos++) {
								const ch = fl[pos];
								if (ch === "r" || ch === "B" || ch === "R" || ch === "E") {
									const attached = fl.slice(pos + 1);
									if (attached) scriptPayloads.push(attached);
									else if (k + 1 < tokens.length) scriptPayloads.push(tokens[++k]);
									break;
								}
								if (ch === "f" || ch === "F") {
									const attached = fl.slice(pos + 1);
									const target = attached || (k + 1 < tokens.length ? tokens[++k] : "");
									if (target) {
										const body = gitReadInputFile(target, clauseDir, baseCwd);
										if (body) scriptPayloads.push(body);
									}
									break;
								}
								if (ch === "c" || ch === "d" || ch === "z" || ch === "S" || ch === "t") {
									if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
									break;
								}
							}
							continue;
						}
						if (/^\d*<<<$/.test(fl) && k + 1 < tokens.length) {
							scriptPayloads.push(tokens[++k]);
							continue;
						}
						const gluedHerePhp = fl.match(/^\d*<<<([\s\S]+)$/);
						if (gluedHerePhp) { scriptPayloads.push(gluedHerePhp[1]); continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
						if (!fl.startsWith("-")) {
							const body = gitReadInputFile(fl, clauseDir, baseCwd);
							if (body) scriptPayloads.push(body);
							break;
						}
					} else if (/^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
						if (/^--(?:encoding|external-encoding|internal-encoding)$/.test(fl) && k + 1 < tokens.length) { k++; continue; }
						if (fl.startsWith("--")) continue;
						if (fl.startsWith("-") && fl.length > 1) {
							for (let pos = 1; pos < fl.length; pos++) {
								const ch = fl[pos];
								if (ch === "e") {
									const attached = fl.slice(pos + 1);
									if (attached) scriptPayloads.push(attached);
									else if (k + 1 < tokens.length) scriptPayloads.push(tokens[++k]);
									break;
								}
								if (ch === "C") {
									const dirArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
									if (dirArg) clauseDir = joinDir(clauseDir, dirArg);
									break;
								}
								if (ch === "r") {
									const reqArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
									if (reqArg) rubyReqArgs.push(reqArg);
									break;
								}
								if (ch === "I") {
									const incArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
									for (const d of String(incArg || "").split(path.delimiter)) {
										if (d.trim()) rubyIncludeDirs.push(d.trim());
									}
									break;
								}
								if ("FKxE".includes(ch)) {
									if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
									break;
								}
							}
							continue;
						}
						if (/^\d*<<<$/.test(fl) && k + 1 < tokens.length) {
							scriptPayloads.push(tokens[++k]);
							continue;
						}
						const gluedHereRb = fl.match(/^\d*<<<([\s\S]+)$/);
						if (gluedHereRb) { scriptPayloads.push(gluedHereRb[1]); continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
						if (!fl.startsWith("-")) {
							const body = gitReadInputFile(fl, clauseDir, baseCwd);
							if (body) scriptPayloads.push(body);
							break;
						}
					} else {
						if (/^\d*<<<$/.test(fl) && k + 1 < tokens.length) { scriptPayloads.push(tokens[++k]); continue; }
						const othGluedHere = fl.match(/^\d*<<<([\s\S]+)$/);
						if (othGluedHere) { scriptPayloads.push(othGluedHere[1]); continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(fl)) { k++; continue; }
						if (/^\d*(?:<<-|<<|<>|<&|>&|>\||>>|>|<)/.test(fl)) continue;
						if (head === "deno" && (fl === "eval" || fl === "run")) {
							let evalIdx = k + 1;
							while (evalIdx < tokens.length) {
								const evTok = tokens[evalIdx];
								if (evTok === "--") { evalIdx += 1; break; }
								if (!/^--?[a-zA-Z]/.test(evTok)) break;
								if (/^(?:--ext|--import-map|--config|-c|--lock|--preload|--conditions|--env-file|--location|--cert|--seed|--log-level|-L|--v8-flags|--permission-set|-P)$/.test(evTok) && evalIdx + 1 < tokens.length) {
									evalIdx += 2;
								} else {
									evalIdx += 1;
								}
							}
							if (evalIdx < tokens.length) {
								if (fl === "eval") scriptPayloads.push(tokens[evalIdx]);
								else {
									const body = gitReadInputFile(tokens[evalIdx], clauseDir, baseCwd);
									if (body) scriptPayloads.push(body);
								}
							}
							break;
						}
						const isPerl = /^perl(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
						const isRubyHead = /^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
						const isBunHead = /^bun(?:\.exe)?$/i.test(head);
						if (isPerl || isRubyHead) {
							if (/^--(?:encoding|external-encoding|internal-encoding)$/.test(fl) && k + 1 < tokens.length) { k++; continue; }
							if (fl.startsWith("--")) continue;
							if (fl.startsWith("-") && fl.length > 1) {
								for (let pos = 1; pos < fl.length; pos++) {
									const ch = fl[pos];
									if (ch === "e" || (isPerl && ch === "E")) {
										const attached = fl.slice(pos + 1);
										if (attached) scriptPayloads.push(attached);
										else if (k + 1 < tokens.length) scriptPayloads.push(tokens[++k]);
										break;
									}
									if (isRubyHead) {
										if (ch === "C") {
											const dirArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
											if (dirArg) clauseDir = joinDir(clauseDir, dirArg);
											break;
										}
										if (ch === "I") {
											const incArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
											if (incArg) {
												for (const dirEntry of String(incArg).split(path.delimiter)) {
													const trimmedDir = dirEntry.trim();
													if (trimmedDir) rubyIncludeDirs.push(trimmedDir);
												}
											}
											break;
										}
										if (ch === "r") {
											const reqArg = fl.slice(pos + 1) || (k + 1 < tokens.length ? tokens[++k] : "");
											if (reqArg) rubyReqArgs.push(reqArg);
											break;
										}
										if ("EFKx".includes(ch)) {
											if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
											break;
										}
									} else {
										if ("IMm".includes(ch)) {
											if (pos + 1 >= fl.length && k + 1 < tokens.length) k++;
											break;
										}
										if ("CDx".includes(ch)) break;
									}
								}
								continue;
							}
							if (scriptPayloads.length === 0) {
								const body = gitReadInputFile(fl, clauseDir, baseCwd);
								if (body) scriptPayloads.push(body);
								break;
							}
							continue;
						}
						if (isBunHead && fl === "run") continue;
						if (isBunHead && /^(?:--preload|-r)$/.test(fl) && k + 1 < tokens.length) {
							const reqBody = gitReadPreloadScriptBody(tokens[++k], clauseDir, baseCwd, gitReadInputFile);
							if (reqBody) scriptPayloads.push(reqBody);
							continue;
						}
						if (isBunHead && fl.startsWith("--preload=")) {
							const reqBody = gitReadPreloadScriptBody(fl.slice("--preload=".length), clauseDir, baseCwd, gitReadInputFile);
							if (reqBody) scriptPayloads.push(reqBody);
							continue;
						}
						if (isBunHead && fl === "--cwd" && k + 1 < tokens.length) {
							clauseDir = joinDir(clauseDir, tokens[++k]);
							continue;
						}
						if (isBunHead && fl.startsWith("--cwd=")) {
							const d = fl.slice("--cwd=".length);
							if (d) clauseDir = joinDir(clauseDir, d);
							continue;
						}
						if (isBunHead && /^(?:--config|-c|--env-file|--conditions|--tsconfig-override|--define|-d|--loader|--port|--user-agent|--origin)$/.test(fl) && k + 1 < tokens.length) { k++; continue; }
						if (!isBunHead && /^(?:-r|--require|--import|--loader|--experimental-loader|--preload)$/.test(fl) && k + 1 < tokens.length) {
							const reqBody = gitReadPreloadScriptBody(tokens[++k], clauseDir, baseCwd, gitReadInputFile);
							if (reqBody) scriptPayloads.push(reqBody);
							continue;
						}
						if (!isBunHead && /^(?:--require|--import|--loader|--experimental-loader|--preload)=/.test(fl)) {
							const reqBody = gitReadPreloadScriptBody(fl.slice(fl.indexOf("=") + 1), clauseDir, baseCwd, gitReadInputFile);
							if (reqBody) scriptPayloads.push(reqBody);
							continue;
						}
						if (!isBunHead && GIT_NODE_VALUE_FLAGS.has(fl) && k + 1 < tokens.length) { k++; continue; }
						if (/^(?:-e|-p|--eval|--print)$/.test(fl) && k + 1 < tokens.length) {
							scriptPayloads.push(tokens[++k]);
							continue;
						}
						if (fl.startsWith("--eval=")) { scriptPayloads.push(fl.slice("--eval=".length)); continue; }
						if (fl.startsWith("--print=")) { scriptPayloads.push(fl.slice("--print=".length)); continue; }
						const attM = fl.match(/^-(?!-)[A-Za-df-oq-z]*[ep]+([\s\S]*)$/);
						if (attM && !fl.startsWith("--")) {
							if (attM[1]) scriptPayloads.push(attM[1]);
							else if (k + 1 < tokens.length) scriptPayloads.push(tokens[++k]);
							continue;
						}
						if (!fl.startsWith("-")) {
							if (scriptPayloads.length === 0) {
								const body = gitReadInputFile(fl, clauseDir, baseCwd);
								if (body) scriptPayloads.push(body);
							}
							break;
						}
					}
				}
				for (const reqArg of rubyReqArgs) {
					const reqBody = gitReadPreloadScriptBody(reqArg, clauseDir, baseCwd, gitReadInputFile, [".rb"], rubyIncludeDirs);
					if (reqBody) scriptPayloads.push(reqBody);
				}
				const interpRedirSlice = tokens.slice(i + 1);
				if (Array.isArray(tokens.quoted)) interpRedirSlice.quoted = tokens.quoted.slice(i + 1);
				if (Array.isArray(tokens.redirOpQuoted)) interpRedirSlice.redirOpQuoted = tokens.redirOpQuoted.slice(i + 1);
				for (const redirBody of gitExtractInputRedirsFromTokens(interpRedirSlice, clauseDir, baseCwd)) {
					scriptPayloads.push(redirBody);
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
				const isHashCommentLang = /^(?:py(?:thon|py)?|ruby|perl|php)/i.test(head);
				const isRubyScript = /^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
				const isPythonScript = /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head);
				const allPayloads = [];
				for (const rawCode of scriptPayloads) {
					if (!rawCode) continue;
					allPayloads.push(rawCode);
					if (isRubyScript) {
						for (const expr of gitExtractRubyInterpolations(rawCode)) {
							if (expr) allPayloads.push(expr);
						}
					}
					if (isPythonScript) {
						for (const expr of gitExtractPythonFStringExprs(rawCode)) {
							if (expr) allPayloads.push(expr);
						}
					}
					if (!isHashCommentLang) {
						for (const expr of gitExtractJsTemplateExprs(rawCode)) {
							if (expr) allPayloads.push(expr);
						}
					}
				}
				for (const rawCode of allPayloads) {
					if (!rawCode) continue;
					let code = gitStripScriptComments(rawCode, { isHashCommentLang, isRuby: isRubyScript });
					let prevCode = "";
					for (let pass = 0; pass < 6 && code !== prevCode; pass++) {
						prevCode = code;
						code = code
							.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*(?:[+.]\s*)?'([^'\\]*(?:\\.[^'\\]*)*)'/g, "'$1$2'")
							.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*(?:[+.]\s*)?"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
							.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'\s*[+.]\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"')
							.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*[+.]\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1$2"');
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
					for (const lit of gitExtractQuotedStringLiterals(code)) {
						if (lit && /(?:^|[^A-Za-z0-9_])git\b/i.test(lit)) {
							results.push(...gitInvocationsSingle(lit, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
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
									if (body && /(?:^|[^A-Za-z0-9_])git\b/i.test(body)) {
										results.push(...gitInvocationsSingle(body, subcommand, depth + 1, clauseDir, seenSubs, baseCwd));
									}
								}
							}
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
	if (outState) {
		outState.dir = dirForScope("");
		outState.dirStack = dirStackForScope("");
		outState.prevDir = prevDirForScope("");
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
