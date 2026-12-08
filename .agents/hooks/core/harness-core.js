/**
 * harness-core — tool-agnostic harness logic (SoT).
 *
 * Pure logic, NO host I/O envelope. Host adapters (.claude/hooks/*,
 * future .pi/extensions/*) translate their event/stdin into these calls
 * and wrap the returned data in their host's expected output format.
 *
 * Extracted from .claude/hooks/{session-inject,post-compact-context}.js
 * (G-OC01 part1, scope A — pure refactor, behavior byte-identical).
 * No forbidden_actions schema here (deferred = option B).
 */

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const { STATES, orchestratorFallbackAccess, resolveSessionContract } = require("./session-contract.js");
// Baseline gate state (optional): inject stays fail-safe when absent.
let sessionBaseline = null;
try { sessionBaseline = require("../../harness/session-baseline.cjs"); } catch { sessionBaseline = null; }

const ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h
const HARNESS_OFF_VALUES = new Set(["off", "0", "false", "no"]);

const PHASE_LABELS = {
	issue: "1. Issue",
	understand: "2. Understand ⛩ GATE",
	scope: "3. Scope ⛩ GATE",
	investigate: "4. Investigate",
	plan: "5. Plan ⛩ GATE",
	build: "6. Build",
	review: "7. Review",
	e2e_test: "8. E2E Test",
	post_test_review: "9. Post-test Review",
	sync: "10. Sync ⛩ GATE",
	sync_verify: "11. Sync Verify",
	report: "12. Report",
	commit: "13. Commit",
	close: "Closed (terminal state)",
};

const GATE_PHASES = new Set(["understand", "scope", "plan", "sync"]);

function stableValue(value) {
	if (Array.isArray(value)) return value.map(stableValue);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function codexDevelopmentProfile(projectRoot, env) {
	const catalogPath = path.join(
		projectRoot,
		"packages",
		"benchmark-contract",
		"baselines",
		"development-composition-profiles.json",
	);
	const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
	if (
		catalog.schema_revision !== "development-composition-profiles-v2" ||
		catalog.status !== "active_codex_default_no_total_cost_claim" ||
		catalog.default_profile !== "balanced" ||
		catalog.fallback_profile !== "control" ||
		catalog.activation?.codex_bound_sessions?.mode !== "default_active" ||
		catalog.activation.codex_bound_sessions.override_env !== "CODEX_DEVELOPMENT_PROFILE" ||
		catalog.activation.codex_bound_sessions.available_bindings_env !== "CODEX_AVAILABLE_BINDINGS" ||
		!Array.isArray(catalog.profiles) ||
		!catalog.profiles.some((profile) => profile.id === catalog.default_profile) ||
		!catalog.profiles.some((profile) => profile.id === catalog.fallback_profile) ||
		!Array.isArray(catalog.availability?.default_available_bindings) ||
		!catalog.claim_boundary?.forbidden_until_phase_2?.includes("proven_total_cost_reduction")
	) {
		throw new Error("Codex development profile catalog identity invalid");
	}
	if (catalog.availability.default_available_bindings.some((binding) => !catalog.bindings?.[binding])) {
		throw new Error("Codex development profile catalog availability invalid");
	}
	const overrideName = catalog.activation.codex_bound_sessions.override_env;
	const override = Object.prototype.hasOwnProperty.call(env, overrideName)
		? String(env[overrideName]).trim()
		: "";
	const profileId = override || catalog.default_profile;
	const selectedProfile = catalog.profiles.find((profile) => profile.id === profileId);
	if (!selectedProfile) {
		throw new Error(`unknown Codex development profile ${profileId}`);
	}
	const availabilityName = catalog.activation.codex_bound_sessions.available_bindings_env;
	const rawAvailability = Object.prototype.hasOwnProperty.call(env, availabilityName)
		? String(env[availabilityName]).trim()
		: null;
	const availableBindings = rawAvailability === null
		? []
		: rawAvailability === "" || rawAvailability === "[]" || rawAvailability.toLowerCase() === "none"
			? []
			: rawAvailability.split(",").map((binding) => binding.trim()).filter(Boolean);
	if (!availableBindings.every((binding) => catalog.bindings[binding])) {
		throw new Error("available Codex development bindings are invalid");
	}
	const assignedBindings = new Set([
		selectedProfile.assignments.orchestrator,
		selectedProfile.assignments.integrator,
		selectedProfile.assignments.bounded_worker,
		selectedProfile.assignments.mechanical_worker,
		selectedProfile.assignments.tester,
		...selectedProfile.assignments.reviewer_pool,
	]);
	if (profileId === "delegated") assignedBindings.delete("implementation_worker");
	const unavailableBindings = [...assignedBindings]
		.filter((binding) => !availableBindings.includes(binding))
		.sort();
	if (unavailableBindings.length > 0) {
		throw new Error(
			`Codex development profile ${profileId} is unavailable; missing bindings: ${unavailableBindings.join(", ")}`,
		);
	}
	const catalogDigest = crypto
		.createHash("sha256")
		.update(JSON.stringify(stableValue(catalog)), "utf8")
		.digest("hex");
	return {
		profileId,
		activationSource: override ? "environment_override" : "catalog_default",
		availableBindings: [...availableBindings].sort(),
		fallbackProfile: catalog.fallback_profile,
		unavailablePolicy: catalog.availability.unavailable_policy,
		catalogDigest,
	};
}

function atomicWriteJson(filePath, value) {
	const dir = path.dirname(filePath);
	const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
	fs.renameSync(tmp, filePath);
}

function readProgress(filePath) {
	try {
		return JSON.parse(fs.readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

/**
 * Canonical post-compact / session-start re-read reminder.
 * @param {{entryPoint?:string}} [opts]  entryPoint default "AGENTS.md"
 *   (host-neutral override; a pi adapter passes e.g. "AGENTS.md").
 * @returns {string}
 */
function compactReminderMessage(opts) {
	const entryPoint = (opts && opts.entryPoint) || "AGENTS.md";
	return [
		"⚠️ Context compacted or new session started.",
		"",
		"MANDATORY — read before any action:",
		"  1. .agents/context/agents-rules.json",
		"  2. .agents/context/project-index.yaml",
		"  3. the registry-bound .agents/session-contracts contract and its progress file",
		"  4. every contract source_ref needed to recover the parent issue intent",
		"",
		"Contract preservation:",
		"  current_task is a child execution unit, never the whole parent contract.",
		"  Do not shrink, delete, supersede, or mark parent obligations complete from worker-local context.",
		"",
		"If working inside a subproject (projects/<name>/):",
		"  Read projects/<name>/AGENTS.md FIRST.",
		"  Do not assume context from root — each subproject carries its own truth.",
		"",
		"Context placement rule:",
		`  Root context  → .agents/context/ or ${entryPoint}`,
		"  Project context → projects/<name>/AGENTS.md or .agents/context/",
		"  Do NOT cross-pollinate.",
	].join("\n");
}

/**
 * Resolve the active session's progress state and build the harness
 * inject text. Tool-agnostic: caller supplies cwd, sessionId, hooksDir.
 *
 * @param {{cwd:string, sessionId:(string|null), hooksDir:string,
 *          env?:NodeJS.ProcessEnv, optOutEnvVar?:string,
 *          hostConfigDir?:string}} opts
 *   optOutEnvVar  default "CLAUDE_HARNESS" (host-neutral override)
 *   hostConfigDir default ".claude" (opt-out marker + unlock msg dir)
 * @returns {{text:string}|null}  null = suppress (opt-out / no progress / unbound).
 */
function buildSessionInject(opts) {
	const cwd = opts.cwd;
	const sessionId = opts.sessionId || null;
	const env = opts.env || process.env;
	// Host-neutral conventions. Defaults preserve Claude Code behavior
	// byte-identically; a non-Claude adapter (e.g. pi) passes its own.
	const optOutEnvVar = opts.optOutEnvVar || "CLAUDE_HARNESS";
	const hostConfigDir = opts.hostConfigDir || ".claude";
	const DESIGN_DOC_UNLOCK = path.resolve(opts.hooksDir, "..", "design-doc-unlock");

	// Opt-out: env var or marker file
	const envFlag = (env[optOutEnvVar] || "").trim().toLowerCase();
	if (HARNESS_OFF_VALUES.has(envFlag)) return null;
	if (fs.existsSync(path.join(cwd, hostConfigDir, "no-harness"))) return null;

	const resolution = resolveSessionContract({
		cwd,
		sessionId,
		...(opts.sessionChainLookup ? { sessionChainLookup: opts.sessionChainLookup } : {}),
	});
	// Unbound and invalid bindings are deliberately silent in prompt injection.
	// The mutation gate uses the same result and reports the actionable reason.
	if (resolution.status !== STATES.BOUND) return null;
	const progress = resolution.progress;
	const contract = resolution.contract;
	const parentContract = resolution.parentContract || contract;

	const currentPhase = progress.current_phase || "unknown";
	const phaseLabel = PHASE_LABELS[currentPhase] || currentPhase;
	const gatesCleared = (progress.gates_cleared || []).join(", ") || "none yet";

	const lines = [];

	// Baseline block FIRST. The lesson behind it: the recap of a compacted
	// transcript wins the model's attention over a wall of session state, so
	// the durable intent must be the most recent, most imperative thing in
	// the injected context — and its ack status must be visible every turn.
	const baseline = contract.baseline;
	if (baseline && typeof baseline.intent === "string" && baseline.intent.trim()) {
		lines.push(
			"══ [HARNESS: BASELINE — 이 세션의 기준] ═══════════════════",
			"Intent: " + baseline.intent,
		);
		if (baseline.flow && typeof baseline.flow === "object") {
			lines.push("Flow: " + (baseline.flow.current || "?") + " → next: " + (baseline.flow.next || "?") + " — done when: " + (baseline.flow.done_when || "?"));
		}
		if (sessionBaseline && sessionId && Array.isArray(baseline.required_reads) && baseline.required_reads.length > 0) {
			let gate = null;
			try { gate = sessionBaseline.gateStatus(resolution.projectRoot, sessionId, contract); } catch { gate = null; }
			if (gate && gate.required) {
				lines.push(gate.acked
					? "Baseline: epoch " + gate.epoch + " ACKED"
					: "⛔ Baseline UNACKED (epoch " + gate.epoch + ") — 변경 작업 전에 정확히 실행: " + gate.ackCommand);
			}
		}
	}

	lines.push(
		"══ [HARNESS: SESSION STATE] ══════════════════════════════",
		`Issue : ${progress.issue || "unknown"}${progress.issue_url ? " — " + progress.issue_url : ""}`,
		`Phase : ${phaseLabel}`,
		`Gates : cleared=[${gatesCleared}]`,
		`Execution contract: ${contract.id} (${contract.contract_digest.slice(0, 12)})`,
		`Parent contract: ${parentContract.id} (${parentContract.contract_digest.slice(0, 12)})`,
		...(sessionId ? [`Session: ${sessionId} (bind: ${resolution.reason === "derived_delegation_verified" ? "derived delegation" : "explicit"})`] : []),
		"── [HARNESS: PARENT CONTRACT — PRESERVE] ───────────────",
		`Goal: ${parentContract.goal}`,
		...parentContract.scope.map((item, index) => `Scope ${index + 1}: ${item}`),
		...parentContract.success_criteria.map((item, index) => `Acceptance ${index + 1}: ${item}`),
		...parentContract.non_goals.map((item, index) => `Non-goal ${index + 1}: ${item}`),
		...parentContract.source_refs.map((item, index) => `Intent ref ${index + 1}: ${item}`),
		"Invariant: current_task is a child unit; it cannot replace, shrink, delete, or complete the parent contract.",
	);

	if (resolution.reason === "derived_delegation_verified") {
		const task = resolution.derivedTask;
		lines.push(
			"── [HARNESS: CURRENT CHILD CONTRACT] ─────────────────",
			...task.scope.map((item, index) => `Child scope ${index + 1}: ${item}`),
			...task.success_criteria.map((item, index) => `Child acceptance ${index + 1}: ${item}`),
			...task.allowed_paths.map((item, index) => `Child path ${index + 1}: ${item}`),
			`Stop condition: ${task.stop_condition}`,
			`Task digest: ${task.task_digest}`,
			`Parent intent digest: ${task.parent_intent_digest}`,
			"Nested delegation is forbidden for a derived worker; return to the bound orchestrator instead.",
			"Final response MUST be one raw delegation-result-v1 JSON object with exactly the required_fields; no Markdown fence or commentary.",
			"Completion applies to child_task_only. On drift or ambiguity, return status=handoff with a non-empty handoff_reason.",
		);
	}

	if (hostConfigDir === ".codex") {
		const activation = codexDevelopmentProfile(resolution.projectRoot, env);
		const fallback = resolution.reason === "derived_delegation_verified"
			? { required: false }
			: orchestratorFallbackAccess(contract, progress);
		lines.push(
			"── [HARNESS: CODEX DEVELOPMENT PROFILE] ────────────────",
			`Active profile: ${activation.profileId} (source: ${activation.activationSource})`,
			`Catalog: ${activation.catalogDigest}`,
			`Available bindings: ${activation.availableBindings.join(", ") || "none"}`,
			`Fallback: ${activation.fallbackProfile}; ${activation.unavailablePolicy}`,
			"Claim boundary: total development cost reduction is not proven",
		);
		if (fallback.required) {
			lines.push(
				"── [HARNESS: ORCHESTRATOR EXECUTION] ────────────────",
				"Root role: L3 secretary / L2 issue leader; delegate implementation, testing, and translation",
				"Accept a worker completion only through wait_agent after its delegation-result-v1 passes the PostToolUse result guard.",
				fallback.active
					? `Direct fallback: ACTIVE for same task only (${fallback.taskDigest.slice(0, 12)}); cost, context, validation, and review guards remain active`
					: `Direct fallback: BLOCKED (${fallback.reason}); use a governed worker or obtain a source-bound owner override after a confirmed technical failure`,
			);
		}
	}

	if (progress.current_task) {
		lines.push(
			"── [HARNESS: CURRENT CHILD TASK] ──────────────────────",
			`Task  : ${progress.current_task}`,
			"Authority: execute this child task only; parent intent and remaining obligations stay owned by the orchestrator.",
		);
	}

	if (currentPhase === "close") {
		lines.push(
			"⛔ [HARNESS] Progress is marked closed, but this session contract is still active. Close or unbind the contract before treating mutation authority as ended.",
		);
	}

	const decisions = progress.key_decisions || [];
	if (decisions.length > 0) {
		lines.push(`Decisions: ${decisions.join(" | ")}`);
	}

	const phaseKeys = Object.keys(PHASE_LABELS);
	const currentIdx = phaseKeys.indexOf(currentPhase);
	const nextPhase = phaseKeys[currentIdx + 1];
	if (nextPhase && GATE_PHASES.has(nextPhase)) {
		lines.push(
			`⚠ Next checkpoint: ${PHASE_LABELS[nextPhase]} — internal checkpoint; ask only if an unresolved material choice remains`,
		);
	}

	const REVIEW_REQUIRED_PHASES = new Set(["review", "post_test_review"]);
	const REVIEW_RECOMMENDED_PHASES = new Set([
		"e2e_test",
		"sync",
		"sync_verify",
		"commit",
	]);

	const reviewLog = progress.review_log;
	const isReviewLogCurrent =
		reviewLog &&
		(!reviewLog.phase ||
			reviewLog.phase === currentPhase ||
			(currentPhase === "e2e_test" && reviewLog.phase === "review") ||
			(currentPhase === "sync" && reviewLog.phase === "post_test_review") ||
			(currentPhase === "sync_verify" && reviewLog.phase === "post_test_review") ||
			(currentPhase === "commit" &&
				(reviewLog.phase === "post_test_review" || reviewLog.phase === "review")) ||
			(currentPhase === "report" &&
				(reviewLog.phase === "post_test_review" || reviewLog.phase === "review")));
	const effectiveReviewLog = isReviewLogCurrent ? reviewLog : null;

	if (REVIEW_REQUIRED_PHASES.has(currentPhase) && !effectiveReviewLog) {
		lines.push(
			`⛔ [HARNESS] Phase "${phaseLabel}" REQUIRES /review-pass completion. No review_log found in progress file. Run /review-pass before proceeding.`,
		);
	} else if (REVIEW_RECOMMENDED_PHASES.has(currentPhase) && !effectiveReviewLog) {
		lines.push(
			`⚠ [HARNESS] No review_log in progress file. Verify that /review-pass was completed in a prior phase before proceeding.`,
		);
	} else if (effectiveReviewLog && effectiveReviewLog.result !== "2_consecutive_clean") {
		lines.push(
			`⚠ [HARNESS] Last review did not achieve 2 consecutive clean passes (result: ${effectiveReviewLog.result}). Consider re-running /review-pass.`,
		);
	}

	if (currentPhase === "e2e_test") {
		lines.push(
			"⛔ [HARNESS] E2E = 실제 사용자 시나리오 재현. 함수 호출/기능 흐름 통과는 통합테스트일 뿐. 반드시 실제 앱(Tauri/웹서버)을 실행하고, 해당 기능이 닿는 사용자 여정 전체를 훑을 것.",
		);
	}

	if (fs.existsSync(DESIGN_DOC_UNLOCK)) {
		lines.push(
			`⚠ [HARNESS] design-doc-unlock ACTIVE — design documents are currently editable. Remove ${hostConfigDir}/design-doc-unlock when done.`,
		);
	}

	lines.push(
		"── [HARNESS: METHODOLOGY] ────────────────────────────────",
		"Workflow: Issue-Driven Development (13 phases + terminal close state)",
		"Decision checkpoints: understand → scope → plan → sync — bounded requests proceed internally; ask only if an unresolved material choice remains",
		"Anti-compact: write ALL findings/decisions to files or GitHub Issue immediately",
		"Iterative review: repeat read→fix until 2 consecutive clean passes",
		"══════════════════════════════════════════════════════════",
	);

	return { text: lines.join("\n") };
}

// ── Tool-agnostic command sanitizers (shared by Bash-guard adapters;
//    reusable by a future pi tool_call adapter). Exact ports of the
//    three quote-strip variants used across the .claude Bash guards.
//    Pure functions — no host coupling.

function decodeAnsiCEscape(source, index) {
	const next = source[index + 1];
	if (next === undefined) return { char: "\\", advance: 1 };
	const simple = {
		a: "\x07",
		b: "\b",
		e: "\x1b",
		E: "\x1b",
		f: "\f",
		n: "\n",
		r: "\r",
		t: "\t",
		v: "\v",
		"\\": "\\",
		"'": "'",
		'"': '"',
		"?": "?",
	};
	if (Object.prototype.hasOwnProperty.call(simple, next)) {
		return { char: simple[next], advance: 2 };
	}
	if (next === "x") {
		const hex = source.slice(index + 2, index + 4).match(/^[0-9a-fA-F]{1,2}/);
		if (hex) return { char: String.fromCharCode(parseInt(hex[0], 16)), advance: 2 + hex[0].length };
	}
	if (next === "u" || next === "U") {
		const len = next === "u" ? 4 : 8;
		const hex = source.slice(index + 2, index + 2 + len).match(/^[0-9a-fA-F]+/);
		if (hex) {
			try {
				return { char: String.fromCodePoint(parseInt(hex[0], 16)), advance: 2 + hex[0].length };
			} catch {
				// fall through
			}
		}
	}
	if (/^[0-7]$/.test(next)) {
		const oct = source.slice(index + 1, index + 4).match(/^[0-7]{1,3}/);
		if (oct) return { char: String.fromCharCode(parseInt(oct[0], 8) & 0xff), advance: 1 + oct[0].length };
	}
	if (next === "c" && index + 2 < source.length) {
		const code = source.charCodeAt(index + 2);
		return { char: String.fromCharCode(code & 0x1f), advance: 3 };
	}
	return { char: "\\" + next, advance: 2 };
}

function isShellCommentStart(s, i) {
	if (s[i] !== "#") return false;
	if (i === 0) return true;
	return /[\s;&|()\n\r]/.test(s[i - 1]);
}

function scanBalancedCommandSubst(s, openParenIndex, initialArith = false) {
	let depth = 1;
	let j = openParenIndex + 1;
	let q = null;
	let ansiC = false;
	const pendingHeredocs = [];
	const caseStack = [];
	const parenStack = initialArith ? ["arith"] : [];
	let cmdPos = true;
	const CMD_POS_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
	while (j < s.length && depth > 0) {
		const c = s[j];
		if (q) {
			if ((q === '"' || ansiC) && c === "\\" && j + 1 < s.length) {
				j += 2;
				continue;
			}
			if (q === '"' && c === "$" && s[j + 1] === "(") {
				const end = scanBalancedCommandSubst(s, j + 1, s[j + 2] === "(");
				if (end < 0) return -1;
				j = end + 1;
				continue;
			}
			if (q === '"' && c === "`") {
				const end = scanBacktickSubst(s, j);
				if (end < 0) return -1;
				j = end + 1;
				continue;
			}
			if (c === q) {
				q = null;
				ansiC = false;
			}
			j += 1;
			continue;
		}
		if (c === "\\" && (s[j + 1] === "\n" || (s[j + 1] === "\r" && s[j + 2] === "\n"))) {
			j += s[j + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (c === "\\" && j + 1 < s.length) {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			j += 2;
			continue;
		}
		if (isShellCommentStart(s, j)) {
			const nl = s.indexOf("\n", j);
			if (nl < 0) return -1;
			j = nl;
			continue;
		}
		if (
			!parenStack.includes("arith") &&
			c === "<" &&
			s[j + 1] === "<" &&
			s[j + 2] !== "<" &&
			s[j - 1] !== "<"
		) {
			const hd = parseShellHeredocStart(s, j);
			if (hd) {
				pendingHeredocs.push(hd);
				j = hd.end;
				continue;
			}
		}
		if (c === "\n") {
			j += 1;
			while (pendingHeredocs.length > 0) {
				const hd = pendingHeredocs.shift();
				let closed = false;
				while (j < s.length) {
					const nl = s.indexOf("\n", j);
					const lineEnd = nl < 0 ? s.length : nl;
					let line = s.slice(j, lineEnd);
					if (line.endsWith("\r")) line = line.slice(0, -1);
					j = nl < 0 ? s.length : nl + 1;
					const normalized = hd.stripTabs ? line.replace(/^\t+/, "") : line;
					if (normalized === hd.delim) {
						closed = true;
						break;
					}
				}
				if (!closed) return -1;
			}
			cmdPos = true;
			continue;
		}
		if (c === "$" && s[j + 1] === "'") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			q = "'";
			ansiC = true;
			j += 2;
			continue;
		}
		if (c === "'" || c === '"') {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			q = c;
			ansiC = false;
			j += 1;
			continue;
		}
		if (c === "`") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			const end = scanBacktickSubst(s, j);
			if (end < 0) return -1;
			j = end + 1;
			continue;
		}
		if (c === "$" && s[j + 1] === "(") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			const end = scanBalancedCommandSubst(s, j + 1, s[j + 2] === "(");
			if (end < 0) return -1;
			j = end + 1;
			continue;
		}
		if (c === " " || c === "\t" || c === "\r") {
			j += 1;
			continue;
		}
		const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
		if (top && top.depth === depth && top.phase === "body" && c === ";" && (s[j + 1] === ";" || s[j + 1] === "&")) {
			j += s[j + 1] === ";" && s[j + 2] === "&" ? 3 : 2;
			top.phase = "pattern";
			top.patternParen = 0;
			top.patternStarted = false;
			cmdPos = true;
			continue;
		}
		if (c === ";" || c === "&" || c === "|") {
			if (top && top.depth === depth && top.phase === "pattern" && c === "|") {
				top.patternStarted = true;
				j += 1;
				continue;
			}
			cmdPos = true;
			j += 1;
			continue;
		}
		if (c === "(") {
			if (top && top.depth === depth && top.phase === "pattern") {
				if (top.patternStarted) top.patternParen += 1;
				else top.patternStarted = true;
				j += 1;
				continue;
			}
			if (s[j + 1] === "(" && !initialArith) {
				parenStack.push("arith");
				depth += 2;
				cmdPos = true;
				j += 2;
				continue;
			}
			parenStack.push("paren");
			depth += 1;
			cmdPos = true;
			j += 1;
			continue;
		}
		if (c === ")") {
			if (top && top.depth === depth && top.phase === "pattern") {
				if (top.patternParen > 0) {
					top.patternParen -= 1;
				} else {
					top.phase = "body";
					cmdPos = true;
				}
				j += 1;
				continue;
			}
			const pTop = parenStack.length ? parenStack[parenStack.length - 1] : null;
			if (pTop === "arith" && depth > 1) {
				parenStack.pop();
				if (s[j + 1] === ")") {
					depth -= 2;
					if (depth <= 0) return j + 1;
					cmdPos = false;
					j += 2;
					continue;
				}
				depth -= 1;
				if (depth <= 0) return j;
				cmdPos = false;
				j += 1;
				continue;
			}
			if (pTop === "paren") parenStack.pop();
			depth -= 1;
			if (depth === 0) return j;
			cmdPos = false;
			j += 1;
			continue;
		}
		if (/[A-Za-z_!{]/.test(c)) {
			let k = j + 1;
			while (k < s.length && !/[\s;&|<>()'"`\\]/.test(s[k])) k += 1;
			const word = s.slice(j, k);
			if (top && top.depth === depth) {
				if (top.phase === "head") {
					if (word === "in") {
						top.phase = "pattern";
						top.patternParen = 0;
						top.patternStarted = false;
					}
					j = k;
					continue;
				}
				if (top.phase === "pattern") {
					if (word === "esac" && !top.patternStarted) {
						caseStack.pop();
						cmdPos = true;
					} else {
						top.patternStarted = true;
					}
					j = k;
					continue;
				}
				if (top.phase === "body" && word === "esac" && cmdPos) {
					caseStack.pop();
					cmdPos = true;
					j = k;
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
			j = k;
			continue;
		}
		if (top && top.depth === depth && top.phase === "pattern") {
			top.patternStarted = true;
		}
		cmdPos = false;
		j += 1;
	}
	return -1;
}

function scanBacktickSubst(s, openTickIndex) {
	let j = openTickIndex + 1;
	while (j < s.length) {
		if (s[j] === "\\" && j + 1 < s.length) {
			j += 2;
			continue;
		}
		if (s[j] === "`") return j;
		j += 1;
	}
	return -1;
}

function parseShellHeredocStart(s, index) {
	if (s[index] !== "<" || s[index + 1] !== "<" || s[index + 2] === "<" || (index > 0 && s[index - 1] === "<")) {
		return null;
	}
	let cursor = index + 2;
	let stripTabs = false;
	if (s[cursor] === "-") {
		stripTabs = true;
		cursor += 1;
	}
	while (cursor < s.length) {
		if (s[cursor] === " " || s[cursor] === "\t") {
			cursor += 1;
			continue;
		}
		if (s[cursor] === "\\" && (s[cursor + 1] === "\n" || (s[cursor + 1] === "\r" && s[cursor + 2] === "\n"))) {
			cursor += s[cursor + 1] === "\r" ? 3 : 2;
			continue;
		}
		break;
	}
	let delim = "";
	let quoted = false;
	let sawQuote = false;
	while (cursor < s.length) {
		const ch = s[cursor];
		if (/[\s;&|<>()]/.test(ch)) break;
		if (ch === "\\" && (s[cursor + 1] === "\n" || (s[cursor + 1] === "\r" && s[cursor + 2] === "\n"))) {
			cursor += s[cursor + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (ch === "$" && s[cursor + 1] === "'") {
			quoted = true;
			sawQuote = true;
			cursor += 2;
			while (cursor < s.length && s[cursor] !== "'") {
				if (s[cursor] === "\\") {
					const decoded = decodeAnsiCEscape(s, cursor);
					delim += decoded.char;
					cursor += decoded.advance;
					continue;
				}
				delim += s[cursor];
				cursor += 1;
			}
			if (s[cursor] === "'") cursor += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quoted = true;
			sawQuote = true;
			const q = ch;
			cursor += 1;
			while (cursor < s.length && s[cursor] !== q) {
				if (q === '"' && s[cursor] === "\\" && (s[cursor + 1] === "\n" || (s[cursor + 1] === "\r" && s[cursor + 2] === "\n"))) {
					cursor += s[cursor + 1] === "\r" ? 3 : 2;
					continue;
				}
				if (q === '"' && s[cursor] === "\\" && cursor + 1 < s.length) {
					delim += s[cursor + 1];
					cursor += 2;
					continue;
				}
				delim += s[cursor];
				cursor += 1;
			}
			if (s[cursor] === q) cursor += 1;
			continue;
		}
		if (ch === "\\" && cursor + 1 < s.length) {
			quoted = true;
			sawQuote = true;
			delim += s[cursor + 1];
			cursor += 2;
			continue;
		}
		delim += ch;
		cursor += 1;
	}
	if (!delim && !sawQuote) return null;
	return { delim, stripTabs, quoted, end: cursor };
}

function extractHeredocBodySubsts(body) {
	const subs = [];
	for (let i = 0; i < body.length; i += 1) {
		const ch = body[i];
		if (ch === "\\" && i + 1 < body.length) {
			i += 1;
			continue;
		}
		if (ch === "$" && body[i + 1] === "(" && body[i + 2] !== "(") {
			const end = scanBalancedCommandSubst(body, i + 1);
			const inner = (end >= 0 ? body.slice(i + 2, end) : body.slice(i + 2)).trim();
			if (inner) subs.push(inner);
			i = end >= 0 ? end : body.length;
			continue;
		}
		if (ch === "`") {
			const end = scanBacktickSubst(body, i);
			const raw = end >= 0 ? body.slice(i + 1, end) : body.slice(i + 1);
			const inner = raw.replace(/\\([$`\\])/g, "$1").trim();
			if (inner) subs.push(inner);
			i = end >= 0 ? end : body.length;
		}
	}
	return subs;
}

/**
 * Extract executable command/process substitutions (`$(...)`, `` `...` ``, `<(...)`, `>(...)`)
 * outside single quotes and from unquoted heredoc bodies, recursively up to maxDepth.
 */
function extractExecutableSubstitutions(command, maxDepth = 4) {
	const found = [];
	const visit = (source, depth) => {
		const s = String(source || "");
		let quote = null;
		let ansiC = false;
		const pendingHeredocs = [];
		const parenStack = [];
		const record = (inner) => {
			const trimmed = inner.trim();
			if (!trimmed) return;
			found.push(trimmed);
			if (depth < maxDepth) visit(trimmed, depth + 1);
		};
		for (let i = 0; i < s.length; i += 1) {
			const ch = s[i];
			if (quote === "'") {
				if (ansiC && ch === "\\" && i + 1 < s.length) { i += 1; continue; }
				if (ch === "'") { quote = null; ansiC = false; }
				continue;
			}
			if (ch === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
				i += s[i + 1] === "\r" ? 2 : 1;
				continue;
			}
			if (ch === "\\" && i + 1 < s.length) {
				i += 1;
				continue;
			}
			if (!quote && isShellCommentStart(s, i)) {
				const nl = s.indexOf("\n", i);
				i = (nl < 0 ? s.length : nl) - 1;
				continue;
			}
			if (!quote && !parenStack.includes("arith") && ch === "<" && s[i + 1] === "<" && s[i + 2] !== "<" && s[i - 1] !== "<") {
				const hd = parseShellHeredocStart(s, i);
				if (hd) {
					pendingHeredocs.push(hd);
					i = hd.end - 1;
					continue;
				}
			}
			if (!quote && ch === "\n" && pendingHeredocs.length > 0) {
				let cursor = i + 1;
				while (pendingHeredocs.length > 0 && cursor < s.length) {
					const hd = pendingHeredocs.shift();
					const bodyLines = [];
					while (cursor < s.length) {
						const nl = s.indexOf("\n", cursor);
						const lineEnd = nl < 0 ? s.length : nl;
						let line = s.slice(cursor, lineEnd);
						if (line.endsWith("\r")) line = line.slice(0, -1);
						cursor = nl < 0 ? s.length : nl + 1;
						const normalized = hd.stripTabs ? line.replace(/^\t+/, "") : line;
						if (normalized === hd.delim) break;
						bodyLines.push(normalized);
					}
					if (!hd.quoted) {
						for (const sub of extractHeredocBodySubsts(bodyLines.join("\n"))) {
							record(sub);
						}
					}
				}
				i = cursor - 1;
				continue;
			}
			if (!quote && ch === "$" && s[i + 1] === "'") {
				quote = "'";
				ansiC = true;
				i += 1;
				continue;
			}
			if (!quote && ch === "'") {
				quote = "'";
				ansiC = false;
				continue;
			}
			if (ch === '"') {
				quote = quote === '"' ? null : '"';
				continue;
			}
			if (ch === "$" && s[i + 1] === "(" && s[i + 2] === "(") {
				parenStack.push("arith");
				i += 2;
				continue;
			}
			if (!quote && ch === "(" && s[i + 1] === "(") {
				parenStack.push("arith");
				i += 1;
				continue;
			}
			if (!quote && ch === "(" && parenStack.length > 0) {
				parenStack.push("paren");
				continue;
			}
			if (!quote && ch === ")" && parenStack.length > 0) {
				const top = parenStack.pop();
				if (top === "arith" && s[i + 1] === ")") {
					i += 1;
				}
				continue;
			}
			const isCmdSub = ch === "$" && s[i + 1] === "(" && s[i + 2] !== "(";
			const isProcSub = !quote && (ch === "<" || ch === ">") && s[i + 1] === "(";
			if (isCmdSub || isProcSub) {
				const end = scanBalancedCommandSubst(s, i + 1, false);
				const inner = end >= 0 ? s.slice(i + 2, end) : s.slice(i + 2);
				record(inner);
				i = end >= 0 ? end : s.length;
				continue;
			}
			if (ch === "`") {
				const end = scanBacktickSubst(s, i);
				const raw = end >= 0 ? s.slice(i + 1, end) : s.slice(i + 1);
				record(raw.replace(/\\([$`\\])/g, "$1"));
				i = end >= 0 ? end : s.length;
			}
		}
	};
	visit(command, 0);
	return found;
}

/** Blank quoted content: `'x'`→`''`, `"x"`→`""`, preserving executable `$(...)` and `` `...` ``
 *  inside double quotes (destructive-git-guard, git-push-guard, catastrophic-delete-guard).
 *  Skips unquoted `#` shell comments to `\n` without updating quote state. */
function stripQuotesBlank(command) {
	const s = String(command);
	let out = "";
	for (let i = 0; i < s.length; ) {
		const ch = s[i];
		if (isShellCommentStart(s, i)) {
			const nl = s.indexOf("\n", i);
			i = nl < 0 ? s.length : nl;
			continue;
		}
		if (ch === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
			i += s[i + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (ch === "\\" && i + 1 < s.length) {
			out += ch + s[i + 1];
			i += 2;
			continue;
		}
		if (ch === "$" && s[i + 1] === "'") {
			let j = i + 2;
			while (j < s.length && s[j] !== "'") {
				if (s[j] === "\\" && j + 1 < s.length) j += 2;
				else j += 1;
			}
			if (j < s.length && s[j] === "'") {
				out += "$''";
				i = j + 1;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "'") {
			let j = i + 1;
			while (j < s.length && s[j] !== "'") j += 1;
			if (j < s.length && s[j] === "'") {
				out += "''";
				i = j + 1;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			let preserved = "";
			while (j < s.length && s[j] !== '"') {
				if (s[j] === "\\" && j + 1 < s.length) {
					j += 2;
					continue;
				}
				if (s[j] === "$" && s[j + 1] === "(") {
					const end = scanBalancedCommandSubst(s, j + 1);
					if (end < 0) {
						preserved += s.slice(j);
						j = s.length;
						break;
					}
					preserved += (preserved ? " " : "") + s.slice(j, end + 1);
					j = end + 1;
					continue;
				}
				if (s[j] === "`") {
					const end = scanBacktickSubst(s, j);
					if (end < 0) {
						preserved += s.slice(j);
						j = s.length;
						break;
					}
					preserved += (preserved ? " " : "") + s.slice(j, end + 1);
					j = end + 1;
					continue;
				}
				j += 1;
			}
			if (j < s.length && s[j] === '"') {
				out += '"' + preserved + '"';
				i = j + 1;
				continue;
			}
			out += ch + preserved;
			i = j;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/** Stateful shell quote unwrapper: elides \\\n outside single quotes, decodes $'...' ANSI-C escapes,
 *  and unwraps '...' and "..." without pairing mismatched quotes. */
function stripQuotesUnwrap(command) {
	const s = String(command);
	let out = "";
	let quote = null;
	for (let i = 0; i < s.length; ) {
		const ch = s[i];
		if (quote === "$'") {
			if (ch === "\\") {
				const decoded = decodeAnsiCEscape(s, i);
				out += decoded.char;
				i += decoded.advance;
				continue;
			}
			if (ch === "'") {
				quote = null;
				i += 1;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
				i += 1;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
				i += s[i + 1] === "\r" ? 3 : 2;
				continue;
			}
			if (ch === "\\" && i + 1 < s.length && /[$`"\\]/.test(s[i + 1])) {
				out += s[i + 1];
				i += 2;
				continue;
			}
			if (ch === '"') {
				quote = null;
				i += 1;
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "\\" && (s[i + 1] === "\n" || (s[i + 1] === "\r" && s[i + 2] === "\n"))) {
			i += s[i + 1] === "\r" ? 3 : 2;
			continue;
		}
		if (ch === "\\" && i + 1 < s.length) {
			out += s[i + 1];
			i += 2;
			continue;
		}
		if (ch === "$" && s[i + 1] === "'") {
			quote = "$'";
			i += 2;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			i += 1;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

/** Collapse a quoted run, dropping the quote chars (email-send-guard, pr-guard). */
function stripQuotesCollapse(command) {
	return stripQuotesUnwrap(command);
}

module.exports = {
	ACTIVE_WINDOW_MS,
	HARNESS_OFF_VALUES,
	PHASE_LABELS,
	GATE_PHASES,
	atomicWriteJson,
	readProgress,
	compactReminderMessage,
	buildSessionInject,
	decodeAnsiCEscape,
	parseShellHeredocStart,
	stripQuotesBlank,
	stripQuotesCollapse,
	stripQuotesUnwrap,
	extractExecutableSubstitutions,
};
