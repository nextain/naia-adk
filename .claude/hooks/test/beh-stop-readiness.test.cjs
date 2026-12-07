#!/usr/bin/env node
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOOK_PATH = path.join(__dirname, "..", "beh-stop.js");
const SID = "stop-readiness-test-session";

function fireStop(stdin) {
	return execFileSync(process.execPath, [HOOK_PATH], {
		input: JSON.stringify(stdin),
		encoding: "utf8",
	});
}

function makeFixture({ items = [], progressExtra = {}, ledgerItems = null } = {}) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-readiness-"));
	fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".claude", "beh-on"), "");
	const progDir = path.join(cwd, ".agents", "progress");
	fs.mkdirSync(progDir, { recursive: true });
	fs.writeFileSync(
		path.join(progDir, "task.json"),
		JSON.stringify({ session_id: SID, current_phase: "build", scope_items: items, ...progressExtra }, null, 2),
	);
	let ledgerFile = null;
	if (ledgerItems !== null) {
		const ledgerDir = path.join(cwd, ".agents", "work-ledger");
		fs.mkdirSync(ledgerDir, { recursive: true });
		ledgerFile = path.join(ledgerDir, "ledger.json");
		fs.writeFileSync(ledgerFile, JSON.stringify({ items: ledgerItems }, null, 2));
	}
	return { cwd, ledgerFile };
}

test("beh-stop calls evaluateStopReadiness and blocks when open_ledger_count > 0 even if scope_items are disposed", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	try {
		const out = fireStop({
			cwd,
			session_id: SID,
			hook_event_name: "Stop",
			stop_readiness: {
				open_ledger_count: 2,
				unanswered_message_count: 0,
			},
		});
		const parsed = JSON.parse(out);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /2 open ledger items still pending/);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop blocks on unanswered messages and pending escalations from stop-readiness", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "abandoned", milestones: [] }],
	});
	try {
		const out = fireStop({
			cwd,
			session_id: SID,
			hook_event_name: "Stop",
			stop_readiness: {
				open_ledger_count: 0,
				unanswered_message_count: 1,
				needs_infra_fix: true,
				needs_human_approval: true,
			},
		});
		const parsed = JSON.parse(out);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /1 unanswered message still pending/);
		assert.match(parsed.reason, /harness\/infra fix is still pending/);
		assert.match(parsed.reason, /human approval is still pending/);
		assert.ok(Array.isArray(parsed.escalations));
		assert.deepEqual(
			parsed.escalations.map((e) => e.target),
			["route:infra-fix", "route:human-approval"],
		);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop blocks when work-ledger file in cwd has unfinished cards and allows when all are closed", () => {
	const { cwd, ledgerFile } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
		ledgerItems: [
			{ id: "card-1", status: "open" },
			{ id: "card-2", status: "waiting_human" },
			{ id: "card-3", status: "done" },
		],
	});
	try {
		const blockedOut = fireStop({ cwd, session_id: SID, hook_event_name: "Stop" });
		const parsed = JSON.parse(blockedOut);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /2 open ledger items still pending/);

		fs.writeFileSync(
			ledgerFile,
			JSON.stringify({
				items: [
					{ id: "card-1", status: "done" },
					{ id: "card-2", status: "dropped" },
					{ id: "card-3", status: "done" },
				],
			}),
		);
		const allowOut = fireStop({ cwd, session_id: SID, hook_event_name: "Stop" });
		assert.equal(allowOut.trim(), "");
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});
