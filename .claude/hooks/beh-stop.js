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
 * (`.claude/beh-reset`). Fail-closed on runtime/schema error when enabled.
 * Opt-in per session (`.claude/beh-on`).
 */
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
let beh, rcpt;
try {
	beh = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "beh-ledger.js"));
	rcpt = require(path.join(__dirname, "..", "..", ".agents", "hooks", "core", "beh-receipts.js"));
} catch (err) {
	let targetCwd = process.cwd();
	try {
		const raw = fs.readFileSync(0, "utf8");
		if (raw && raw.trim()) {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && typeof parsed.cwd === "string" && parsed.cwd.trim()) {
				targetCwd = parsed.cwd.trim();
			}
		}
	} catch {
		/* ignore stdin read/parse errors when core modules are already missing */
	}
	const checkDirs = [...new Set([targetCwd, process.cwd()])];
	const shouldFailClosed = checkDirs.some(
		(dir) =>
			fs.existsSync(path.join(dir, ".claude", "beh-on")) ||
			fs.existsSync(path.join(dir, ".naia-role.json")),
	);
	if (shouldFailClosed) {
		const detail = err && err.message ? err.message : String(err || "unknown require error");
		process.stdout.write(
			JSON.stringify({
				decision: "block",
				reason: `BEH core module load failed (fail-closed): ${detail}`,
			}),
		);
	}
	process.exit(0);
}

const UNFINISHED_LEDGER_STATUSES = new Set([
	"open",
	"running",
	"waiting_human",
	"escalated_human",
	"failed",
]);

function scanWorkLedgerDir(workLedgerDir, candidates, corruptFiles) {
	let st;
	try {
		st = fs.lstatSync(workLedgerDir);
	} catch (err) {
		if (err && err.code === "ENOENT") return;
		corruptFiles.push({ file: workLedgerDir, error: err && err.message ? err.message : String(err) });
		return;
	}
	if (st.isSymbolicLink()) {
		try {
			if (!fs.statSync(workLedgerDir).isDirectory()) {
				corruptFiles.push({ file: workLedgerDir, error: "work ledger directory symlink does not resolve to a directory" });
				return;
			}
		} catch (err) {
			corruptFiles.push({ file: workLedgerDir, error: err && err.message ? err.message : String(err) });
			return;
		}
	} else if (!st.isDirectory()) {
		corruptFiles.push({ file: workLedgerDir, error: "work ledger path is not a directory" });
		return;
	}
	try {
		const entries = fs
			.readdirSync(workLedgerDir, { withFileTypes: true })
			.filter(
				(ent) =>
					(ent.isFile() || ent.isSymbolicLink()) &&
					ent.name.endsWith(".json") &&
					!ent.name.startsWith(".") &&
					ent.name !== "watch-state.json",
			)
			.sort((a, b) => a.name.localeCompare(b.name));
		for (const ent of entries) {
			const full = path.join(workLedgerDir, ent.name);
			if (ent.isSymbolicLink()) {
				try {
					if (!fs.statSync(full).isFile()) continue;
				} catch (err) {
					corruptFiles.push({ file: full, error: err && err.message ? err.message : String(err) });
					continue;
				}
			}
			candidates.push(full);
		}
	} catch (err) {
		corruptFiles.push({ file: workLedgerDir, error: err && err.message ? err.message : String(err) });
	}
}

function inspectWorkLedgers(cwd, data) {
	const explicit = [];
	if (typeof data.work_ledger_path === "string" && data.work_ledger_path.trim()) {
		explicit.push(path.resolve(cwd, data.work_ledger_path.trim()));
	}
	if (typeof process.env.ADK_WORK_LEDGER_PATH === "string" && process.env.ADK_WORK_LEDGER_PATH.trim()) {
		explicit.push(path.resolve(cwd, process.env.ADK_WORK_LEDGER_PATH.trim()));
	}

	const candidates = [...explicit];
	const corruptFiles = [];
	if (explicit.length === 0) {
		scanWorkLedgerDir(path.join(cwd, ".agents", "work", "ledger"), candidates, corruptFiles);
		candidates.push(path.join(cwd, ".agents", "work-ledger", "ledger.json"));
		if (
			fs.existsSync(path.join(cwd, ".naia-role.json")) &&
			typeof process.env.NAIA_ADK_ROOT === "string" &&
			process.env.NAIA_ADK_ROOT.trim()
		) {
			const adkRoot = path.resolve(cwd, process.env.NAIA_ADK_ROOT.trim());
			scanWorkLedgerDir(path.join(adkRoot, ".agents", "work", "ledger"), candidates, corruptFiles);
			candidates.push(path.join(adkRoot, ".agents", "work-ledger", "ledger.json"));
		}
	}

	let openCount = 0;
	const seen = new Set();
	for (const filePath of candidates) {
		if (seen.has(filePath)) continue;
		try {
			fs.lstatSync(filePath);
		} catch {
			continue;
		}
		seen.add(filePath);
		try {
			const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
			if (parsed === null || typeof parsed !== "object") {
				corruptFiles.push({ file: filePath, error: "ledger JSON must be an object or array" });
				continue;
			}
			const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : null;
			if (!items) {
				corruptFiles.push({ file: filePath, error: "ledger JSON missing items array" });
				continue;
			}
			for (const item of items) {
				if (item && UNFINISHED_LEDGER_STATUSES.has(item.status)) openCount += 1;
			}
		} catch (err) {
			corruptFiles.push({ file: filePath, error: err && err.message ? err.message : String(err) });
		}
	}
	return { openCount, corruptFiles };
}

function buildStopReadinessState(cwd, data, progress, workLedgerCount) {
	const undisposedScopeCount = (progress.scope_items || []).filter((it) => !beh.DISPOSED.has(it.state)).length;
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
		if (data === null || typeof data !== "object" || Array.isArray(data)) {
			throw new Error("stdin JSON must be an object");
		}
	} catch (err) {
		if (!beh.behEnabled(process.cwd(), process.env)) process.exit(0);
		const detail = err && err.message ? err.message : String(err || "invalid stdin JSON");
		const reason = [
			`[BEH] 종료 차단 (fail-closed): malformed Stop hook stdin JSON (${detail})`,
			"해제: 정상 JSON 입력 재시도 | 세션 해제(rm .claude/beh-on) | 사용자 reset(touch .claude/beh-reset).",
		].join("\n");
		process.stdout.write(JSON.stringify({ decision: "block", reason }));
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

	const workLedger = inspectWorkLedgers(cwd, data);
	let stopEval = { allowStop: true };
	let stopDecision = { allowStop: true, reason: "", escalations: [] };
	let stopReadinessError = null;
	try {
		const stopReadiness = await loadStopReadiness();
		const stopPolicy =
			data.stop_readiness_policy !== undefined
				? data.stop_readiness_policy
				: stopReadiness.DEFAULT_STOP_READINESS_POLICY;
		stopEval = stopReadiness.evaluateStopReadiness(
			buildStopReadinessState(cwd, data, progress, workLedger.openCount),
			stopPolicy,
		);
		stopDecision = stopReadiness.formatStopHookDecision(stopEval);
	} catch (err) {
		stopEval = { allowStop: false };
		stopReadinessError = err && err.message ? err.message : String(err || "unknown stop-readiness error");
	}

	if (
		result.blockTermination ||
		result.hardStop ||
		completion.incomplete.length > 0 ||
		!stopEval.allowStop ||
		Boolean(stopReadinessError) ||
		workLedger.corruptFiles.length > 0
	) {
		const reasons = [
			result.hardStop ? result.hardStopReason : "[BEH] 종료 차단 (termination gate).",
			...result.injects.filter((i) => i.invariant === "blocked_termination").map((i) => i.message),
			...completion.incomplete.map((c) => `[BEH] 완료주장 무효 — 항목 "${c.item}": ${c.reason} (plan §3.2).`),
		];
		if (stopReadinessError) {
			reasons.push(`[STOP-READINESS] fail-closed error: ${stopReadinessError}`);
		} else if (!stopEval.allowStop && stopDecision.reason) {
			reasons.push(`[STOP-READINESS] ${stopDecision.reason}`);
		}
		for (const corrupt of workLedger.corruptFiles) {
			reasons.push(`[STOP-READINESS] unreadable/corrupt work-ledger: ${corrupt.file} (${corrupt.error})`);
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
main().catch((err) => {
	const detail = err && err.message ? err.message : String(err || "unknown error");
	const reason = [
		`[BEH] 종료 차단 (fail-closed): ${detail}`,
		"해제: 오류 원인 수정 | 세션 해제(rm .claude/beh-on) | 사용자 reset(touch .claude/beh-reset).",
	].join("\n");
	process.stdout.write(JSON.stringify({ decision: "block", reason }));
	process.exit(0);
});
