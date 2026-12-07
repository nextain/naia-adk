#!/usr/bin/env node
/**
 * BEH termination gate (Stop) — Claude Code adapter (plan §3.1, §6.1).
 *
 * THIN ADAPTER. On a Stop event, evaluate the termination gate: the session
 * may NOT end while scope items remain undisposed (not done/deferred/abandoned),
 * and a latched hard-stop blocks normal termination until a user-auth reset.
 * Blocks by emitting {"decision":"block","reason":...} (forces continuation).
 *
 * Escape (always available, by design — self-hosted enforcement only raises
 * cost/visibility, plan §0): dispose each item, OR release the session
 * (`rm .claude/beh-on` / BEH=off / `.claude/no-harness`), OR user-auth reset
 * (`.claude/beh-reset`). Fail-safe: any error → exit 0 (never trap on a bug).
 * Opt-in per session (`.claude/beh-on`).
 */
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
let beh, rcpt;
try {
	beh = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "beh-ledger.js"));
	rcpt = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "beh-receipts.js"));
} catch {
	process.exit(0);
}

const UNFINISHED_LEDGER_STATUSES = new Set([
	"open",
	"running",
	"waiting_human",
	"escalated_human",
	"failed",
]);

function countOpenWorkLedgerCards(cwd, data) {
	const candidates = [];
	if (typeof data.work_ledger_path === "string" && data.work_ledger_path.trim()) {
		candidates.push(path.resolve(cwd, data.work_ledger_path.trim()));
	}
	if (typeof process.env.ADK_WORK_LEDGER_PATH === "string" && process.env.ADK_WORK_LEDGER_PATH.trim()) {
		candidates.push(path.resolve(cwd, process.env.ADK_WORK_LEDGER_PATH.trim()));
	}
	candidates.push(path.join(cwd, ".agents", "work-ledger", "ledger.json"));

	let count = 0;
	const seen = new Set();
	for (const filePath of candidates) {
		if (seen.has(filePath) || !fs.existsSync(filePath)) continue;
		seen.add(filePath);
		try {
			const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
			const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
			for (const item of items) {
				if (item && UNFINISHED_LEDGER_STATUSES.has(item.status)) count += 1;
			}
		} catch {
			/* ignore unreadable ledger */
		}
	}
	return count;
}

function buildStopReadinessState(cwd, data, progress) {
	const undisposedScopeCount = (progress.scope_items || []).filter((it) => !beh.DISPOSED.has(it.state)).length;
	const workLedgerCount = countOpenWorkLedgerCards(cwd, data);
	const merged = {
		...(progress.stop_readiness && typeof progress.stop_readiness === "object" ? progress.stop_readiness : {}),
		...(data.stop_readiness && typeof data.stop_readiness === "object" ? data.stop_readiness : {}),
	};
	const explicitOpen =
		Number.isInteger(merged.open_ledger_count) && merged.open_ledger_count >= 0
			? merged.open_ledger_count
			: 0;
	const unanswered =
		Number.isInteger(merged.unanswered_message_count) && merged.unanswered_message_count >= 0
			? merged.unanswered_message_count
			: 0;
	return {
		open_ledger_count: explicitOpen + workLedgerCount + undisposedScopeCount,
		unanswered_message_count: unanswered,
		...(typeof merged.needs_infra_fix === "boolean" ? { needs_infra_fix: merged.needs_infra_fix } : {}),
		...(typeof merged.needs_human_approval === "boolean"
			? { needs_human_approval: merged.needs_human_approval }
			: {}),
	};
}

async function loadStopReadiness() {
	const modPath = path.join(__dirname, "..", "..", "packages", "core", "stop-readiness.mjs");
	return import(pathToFileURL(modPath).href);
}

async function main() {
	let input = "";
	try {
		process.stdin.setEncoding("utf8");
		for await (const c of process.stdin) input += c;
	} catch {
		/* no stdin */
	}
	let data = {};
	try {
		data = JSON.parse(input || "{}");
	} catch {
		process.exit(0);
	}
	const cwd = data.cwd || process.cwd();
	const sessionId = data.session_id || null;
	if (!beh.behEnabled(cwd, process.env)) process.exit(0);

	// user-auth reset releases the gate one time + clears the barrier.
	const resetMarker = path.join(cwd, ".claude", "beh-reset");
	const { state: statePath } = beh.behPaths(cwd, sessionId);
	if (fs.existsSync(resetMarker)) {
		try {
			const st = beh.loadState(statePath);
			st.barrier = { lastInjectTurn: {}, ignored: {} };
			beh.saveState(statePath, st);
			fs.unlinkSync(resetMarker);
		} catch {
			/* best-effort */
		}
		process.exit(0); //  allow this stop
	}

	const st = beh.loadState(statePath);
	const bound = beh.findBoundProgress(cwd, sessionId);
	const progress = (bound && bound.progress) || { scope_items: [] };
	const { ledger: ledgerPath } = beh.behPaths(cwd, sessionId);
	const ledger = beh.readLedger(ledgerPath);

	const result = beh.evaluateDrift({
		now: Date.now(),
		turn: st.turn,
		ledger,
		progress: { ...progress, phase_usage: st.phase_usage, termination_requested: true },
		barrier: st.barrier,
	});

	// §3.2 completion receipts: every "done" item must carry a valid, non-stale
	// verification receipt. Measure each done item's declared closure NOW and
	// compare to its receipt-time hashes.
	const receipts = rcpt.readReceipts(rcpt.receiptsPath(beh.behPaths(cwd, sessionId).dir, sessionId));
	const doneItems = (progress.scope_items || []).filter((it) => it.state === "done");
	let candidates = null;
	const currentClosureById = {};
	for (const it of doneItems) {
		const specs = (it.verify && it.verify.closure) || [];
		if (specs.some((s) => /[*?[\]]/.test(s)) && candidates === null) candidates = rcpt.listCandidates(cwd);
		currentClosureById[it.id] = rcpt.captureClosure(cwd, specs, beh.globToRe, candidates || []);
	}
	const completion = rcpt.evaluateCompletion({ items: doneItems, receipts, currentClosureById });

	const stopReadiness = await loadStopReadiness();
	const stopPolicy =
		data.stop_readiness_policy && typeof data.stop_readiness_policy === "object"
			? data.stop_readiness_policy
			: stopReadiness.DEFAULT_STOP_READINESS_POLICY;
	const stopEval = stopReadiness.evaluateStopReadiness(buildStopReadinessState(cwd, data, progress), stopPolicy);
	const stopDecision = stopReadiness.formatStopHookDecision(stopEval);

	if (result.blockTermination || result.hardStop || completion.incomplete.length > 0 || !stopEval.allowStop) {
		const reasons = [
			result.hardStop ? result.hardStopReason : "[BEH] 종료 차단 (termination gate).",
			...result.injects.filter((i) => i.invariant === "blocked_termination").map((i) => i.message),
			...completion.incomplete.map((c) => `[BEH] 완료주장 무효 — 항목 "${c.item}": ${c.reason} (plan §3.2).`),
		];
		if (!stopEval.allowStop && stopDecision.reason) {
			reasons.push(`[STOP-READINESS] ${stopDecision.reason}`);
		}
		reasons.push(
			"해제: 각 항목 disposition(done/deferred/abandoned) + 유효 검증 receipt | 세션 해제(rm .claude/beh-on) | 사용자 reset(touch .claude/beh-reset).",
		);
		const payload = { decision: "block", reason: reasons.join("\n") };
		if (Array.isArray(stopDecision.escalations) && stopDecision.escalations.length > 0) {
			payload.escalations = stopDecision.escalations;
		}
		process.stdout.write(JSON.stringify(payload));
		process.exit(0);
	}
	process.exit(0); //  allow stop
}
main().catch(() => process.exit(0));
