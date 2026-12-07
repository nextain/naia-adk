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

test("beh-stop blocks when .agents/work/ledger/<role>.json has unfinished cards and allows when closed", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	try {
		const roleLedgerDir = path.join(cwd, ".agents", "work", "ledger");
		fs.mkdirSync(roleLedgerDir, { recursive: true });
		const roleLedgerFile = path.join(roleLedgerDir, "minho.json");
		fs.writeFileSync(
			roleLedgerFile,
			JSON.stringify({
				version: 1,
				role: "minho",
				items: [
					{ id: "card-1", status: "running" },
					{ id: "card-2", status: "done" },
				],
			}),
		);

		const blockedOut = fireStop({ cwd, session_id: SID, hook_event_name: "Stop" });
		const parsed = JSON.parse(blockedOut);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /1 open ledger item still pending/);

		fs.writeFileSync(
			roleLedgerFile,
			JSON.stringify({
				version: 1,
				role: "minho",
				items: [
					{ id: "card-1", status: "done" },
					{ id: "card-2", status: "done" },
				],
			}),
		);
		const allowOut = fireStop({ cwd, session_id: SID, hook_event_name: "Stop" });
		assert.equal(allowOut.trim(), "");
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop blocks when an existing work-ledger file is corrupt JSON", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	try {
		const roleLedgerDir = path.join(cwd, ".agents", "work", "ledger");
		fs.mkdirSync(roleLedgerDir, { recursive: true });
		fs.writeFileSync(path.join(roleLedgerDir, "broken.json"), "{ invalid json");

		const out = fireStop({ cwd, session_id: SID, hook_event_name: "Stop" });
		assert.ok(out.trim().length > 0, "corrupt ledger must not fail open with empty output");
		const parsed = JSON.parse(out);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /corrupt|unreadable|broken\.json/i);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop fails closed with decision=block when stop_readiness_policy has a schema error", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	try {
		const out = fireStop({
			cwd,
			session_id: SID,
			hook_event_name: "Stop",
			stop_readiness_policy: {
				schemaVersion: 999,
				check_open_ledger: "not-a-boolean",
			},
		});
		assert.ok(out.trim().length > 0, "schema error must not fail open with empty output");
		const parsed = JSON.parse(out);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /fail-closed|schemaVersion|stop-readiness policy/i);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop preserves BEH termination gate reasons when stop_readiness_policy is malformed", () => {
	const { cwd } = makeFixture({
		items: [{ id: "open-item", state: "in_progress", milestones: [] }],
	});
	try {
		const out = fireStop({
			cwd,
			session_id: SID,
			hook_event_name: "Stop",
			stop_readiness_policy: "not-an-object",
		});
		assert.ok(out.trim().length > 0, "malformed policy must fail closed");
		const parsed = JSON.parse(out);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /\[BEH\] 종료 차단/);
		assert.match(parsed.reason, /\[STOP-READINESS\] fail-closed error:/);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop skips watch-state.json and dot-files in .agents/work/ledger/", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	try {
		const roleLedgerDir = path.join(cwd, ".agents", "work", "ledger");
		fs.mkdirSync(roleLedgerDir, { recursive: true });
		fs.writeFileSync(
			path.join(roleLedgerDir, "watch-state.json"),
			JSON.stringify({ version: 1, last_run: "2026-12-07T00:00:00Z", wakes: {} }),
		);
		fs.writeFileSync(path.join(roleLedgerDir, ".tmp-lock.json"), "{ invalid");
		fs.writeFileSync(
			path.join(roleLedgerDir, "minho.json"),
			JSON.stringify({ version: 1, role: "minho", items: [{ id: "c1", status: "done" }] }),
		);

		const out = fireStop({ cwd, session_id: SID, hook_event_name: "Stop" });
		assert.equal(out.trim(), "", "watch-state.json and dot-files must not cause Stop deadlock");
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop fails closed on malformed stdin JSON when BEH is enabled in cwd", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-plain-"));
	try {
		const blockedOut = execFileSync(process.execPath, [HOOK_PATH], {
			cwd,
			input: "{ malformed json",
			encoding: "utf8",
		});
		assert.ok(blockedOut.trim().length > 0, "malformed stdin must fail closed when BEH is enabled");
		const parsed = JSON.parse(blockedOut);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /malformed Stop hook stdin JSON|fail-closed/i);

		const plainOut = execFileSync(process.execPath, [HOOK_PATH], {
			cwd: plainDir,
			input: "{ malformed json",
			encoding: "utf8",
		});
		assert.equal(plainOut.trim(), "", "malformed stdin should exit 0 when BEH is disabled");
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
		fs.rmSync(plainDir, { recursive: true, force: true });
	}
});

test("beh-stop scans central $NAIA_ADK_ROOT/.agents/work/ledger/*.json when .naia-role.json exists in cwd", () => {
	const { cwd } = makeFixture({
		items: [{ id: "a", state: "deferred", milestones: [] }],
	});
	const adkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-adk-root-"));
	try {
		fs.writeFileSync(path.join(cwd, ".naia-role.json"), JSON.stringify({ role: "minho", read: [] }));
		const centralLedgerDir = path.join(adkRoot, ".agents", "work", "ledger");
		fs.mkdirSync(centralLedgerDir, { recursive: true });
		fs.writeFileSync(path.join(centralLedgerDir, "watch-state.json"), JSON.stringify({ wakes: {} }));
		const centralLedger = path.join(centralLedgerDir, "minho.json");
		fs.writeFileSync(
			centralLedger,
			JSON.stringify({
				version: 1,
				role: "minho",
				items: [{ id: "central-1", status: "open" }],
			}),
		);

		const blockedOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			env: { ...process.env, NAIA_ADK_ROOT: adkRoot },
			encoding: "utf8",
		});
		const parsed = JSON.parse(blockedOut);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /1 open ledger item still pending/);

		fs.writeFileSync(
			centralLedger,
			JSON.stringify({
				version: 1,
				role: "minho",
				items: [{ id: "central-1", status: "done" }],
			}),
		);
		const allowOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			env: { ...process.env, NAIA_ADK_ROOT: adkRoot },
			encoding: "utf8",
		});
		assert.equal(allowOut.trim(), "");
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
		fs.rmSync(adkRoot, { recursive: true, force: true });
	}
});

test("beh-stop fails closed when core BEH modules fail to load and .claude/beh-on or .naia-role.json exists", () => {
	const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-missing-core-"));
	const behOnDir = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-beh-on-"));
	const roleDir = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-role-"));
	const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-plain-core-"));
	try {
		const isolatedHookDir = path.join(isolatedRoot, ".claude", "hooks");
		fs.mkdirSync(isolatedHookDir, { recursive: true });
		const isolatedHook = path.join(isolatedHookDir, "beh-stop.js");
		fs.copyFileSync(HOOK_PATH, isolatedHook);

		fs.mkdirSync(path.join(behOnDir, ".claude"), { recursive: true });
		fs.writeFileSync(path.join(behOnDir, ".claude", "beh-on"), "");
		fs.writeFileSync(path.join(roleDir, ".naia-role.json"), JSON.stringify({ role: "minho" }));

		for (const [label, targetDir] of [["beh-on", behOnDir], ["role", roleDir]]) {
			const out = execFileSync(process.execPath, [isolatedHook], {
				cwd: plainDir,
				input: JSON.stringify({ cwd: targetDir, session_id: SID, hook_event_name: "Stop" }),
				encoding: "utf8",
			});
			assert.ok(out.trim().length > 0, `${label}: missing core module must fail closed`);
			const parsed = JSON.parse(out);
			assert.equal(parsed.decision, "block");
			assert.match(parsed.reason, /BEH core module load failed \(fail-closed\)/);
		}

		const plainOut = execFileSync(process.execPath, [isolatedHook], {
			cwd: plainDir,
			input: JSON.stringify({ cwd: plainDir, session_id: SID, hook_event_name: "Stop" }),
			encoding: "utf8",
		});
		assert.equal(plainOut.trim(), "", "plain dir without beh-on or .naia-role.json should exit 0 silently");
	} finally {
		fs.rmSync(isolatedRoot, { recursive: true, force: true });
		fs.rmSync(behOnDir, { recursive: true, force: true });
		fs.rmSync(roleDir, { recursive: true, force: true });
		fs.rmSync(plainDir, { recursive: true, force: true });
	}
});

test("beh-stop inspects symlinked open ledger files and fails closed on dangling symlink ledgers", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-symlink-cwd-"));
	const external = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-symlink-ext-"));
	try {
		fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".claude", "beh-on"), "");
		const ledgerDir = path.join(cwd, ".agents", "work", "ledger");
		fs.mkdirSync(ledgerDir, { recursive: true });

		const realLedger = path.join(external, "real-ledger.json");
		fs.writeFileSync(
			realLedger,
			JSON.stringify({
				version: 1,
				role: "minho",
				items: [{ id: "sym-1", status: "open" }],
			}),
		);
		const symlinkLedger = path.join(ledgerDir, "linked.json");
		fs.symlinkSync(realLedger, symlinkLedger);

		const blockedOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			encoding: "utf8",
		});
		const blocked = JSON.parse(blockedOut);
		assert.equal(blocked.decision, "block");
		assert.match(blocked.reason, /1 open ledger item still pending/);

		// Removing the symlink target leaves a dangling symlink -> must fail-closed
		fs.unlinkSync(realLedger);
		const danglingOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			encoding: "utf8",
		});
		const dangling = JSON.parse(danglingOut);
		assert.equal(dangling.decision, "block");
		assert.match(dangling.reason, /corrupt|unreadable/i);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
		fs.rmSync(external, { recursive: true, force: true });
	}
});

test("beh-stop fails closed on dangling symlink at legacy .agents/work-ledger/ledger.json, work_ledger_path, and ADK_WORK_LEDGER_PATH", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-dangling-legacy-"));
	try {
		fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".claude", "beh-on"), "");

		// 1. Legacy .agents/work-ledger/ledger.json dangling symlink
		const legacyDir = path.join(cwd, ".agents", "work-ledger");
		fs.mkdirSync(legacyDir, { recursive: true });
		const legacyLink = path.join(legacyDir, "ledger.json");
		fs.symlinkSync(path.join(cwd, "does-not-exist-legacy.json"), legacyLink);
		const legacyOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			encoding: "utf8",
		});
		const legacyParsed = JSON.parse(legacyOut);
		assert.equal(legacyParsed.decision, "block");
		assert.match(legacyParsed.reason, /corrupt|unreadable/i);
		fs.unlinkSync(legacyLink);

		// 2. Explicit work_ledger_path dangling symlink
		const explicitLink = path.join(cwd, "explicit-dangling.json");
		fs.symlinkSync(path.join(cwd, "does-not-exist-explicit.json"), explicitLink);
		const explicitOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop", work_ledger_path: explicitLink }),
			encoding: "utf8",
		});
		const explicitParsed = JSON.parse(explicitOut);
		assert.equal(explicitParsed.decision, "block");
		assert.match(explicitParsed.reason, /corrupt|unreadable/i);

		// 3. ADK_WORK_LEDGER_PATH dangling symlink
		const envOut = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			env: { ...process.env, ADK_WORK_LEDGER_PATH: explicitLink },
			encoding: "utf8",
		});
		const envParsed = JSON.parse(envOut);
		assert.equal(envParsed.decision, "block");
		assert.match(envParsed.reason, /corrupt|unreadable/i);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("beh-stop fails closed when .agents/work/ledger directory itself is a dangling symlink", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "beh-stop-dangling-dir-"));
	try {
		fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".claude", "beh-on"), "");
		fs.mkdirSync(path.join(cwd, ".agents", "work"), { recursive: true });
		fs.symlinkSync(path.join(cwd, "missing-ledger-dir-target"), path.join(cwd, ".agents", "work", "ledger"));

		const out = execFileSync(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({ cwd, session_id: SID, hook_event_name: "Stop" }),
			encoding: "utf8",
		});
		assert.ok(out.trim().length > 0, "dangling .agents/work/ledger symlink must not fail open");
		const parsed = JSON.parse(out);
		assert.equal(parsed.decision, "block");
		assert.match(parsed.reason, /corrupt|unreadable|ENOENT/i);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});
