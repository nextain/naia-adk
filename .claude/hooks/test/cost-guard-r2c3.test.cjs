#!/usr/bin/env node
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const costGuard = require(path.join(ROOT, "templates", "claude-user-profile", "hooks", "cost-guard.cjs"));
const costState = require(path.join(ROOT, "templates", "claude-user-profile", "hooks", "cost-guard-state.cjs"));

function makeFixture() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "cost-guard-r2c3-"));
	const config = path.join(home, ".claude");
	const guardDir = path.join(config, "cost-guard");
	fs.mkdirSync(guardDir, { recursive: true });
	const policyFile = path.join(guardDir, "policy.json");
	const meterFile = path.join(guardDir, "meter.json");
	const token = "r2c3-fixture-token";
	fs.writeFileSync(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
	fs.writeFileSync(policyFile, JSON.stringify({ configDir: config, expectedEmail: "dev@example.invalid" }));
	const transcript = path.join(home, "transcript.jsonl");
	fs.writeFileSync(transcript, "");
	return {
		home,
		config,
		guardDir,
		policyFile,
		meterFile,
		transcript,
		fingerprint: crypto.createHash("sha256").update(token).digest("hex"),
	};
}

test("R2-C3: cost-guard halts on pay-as-you-go API / cloud env (ANTHROPIC_API_KEY, Bedrock)", () => {
	const fx = makeFixture();
	try {
		const input = {
			hook_event_name: "PreToolUse",
			session_id: "r2c3-api-env",
			transcript_path: fx.transcript,
		};
		for (const extraEnv of [
			{ ANTHROPIC_API_KEY: "sk-ant-test-key" },
			{ ANTHROPIC_AUTH_TOKEN: "tok-test" },
			{ ANTHROPIC_BASE_URL: "https://proxy.example.invalid" },
			{ CLAUDE_CODE_USE_BEDROCK: "1" },
		]) {
			const out = costGuard.evaluate(input, {
				policyFile: fx.policyFile,
				home: fx.home,
				env: { CLAUDE_CONFIG_DIR: fx.config, ...extraEnv },
				nowSeconds: 1_700_000_000,
			});
			assert.equal(out?.continue, false, `must halt for ${Object.keys(extraEnv)[0]}`);
		}
	} finally {
		fs.rmSync(fx.home, { recursive: true, force: true });
	}
});

test("R2-C3: cost-guard halts when verified quota utilization >= 100", () => {
	const fx = makeFixture();
	try {
		const now = 1_700_000_000;
		fs.writeFileSync(fx.meterFile, JSON.stringify({
			schema_version: 1,
			checked_at: now,
			config_dir: fx.config,
			credential_fingerprint: fx.fingerprint,
			account_email: "dev@example.invalid",
			quota: { status: "known", windows: { five_hour: { utilization: 100 }, seven_day: { utilization: 20 } } },
			host_activity: { status: "known", responses_hour: 1, processing_tokens_10m: 1000, observed_messages: {} },
		}));
		const out = costGuard.evaluate({
			hook_event_name: "PreToolUse",
			session_id: "r2c3-quota-100",
			transcript_path: fx.transcript,
		}, {
			policyFile: fx.policyFile,
			home: fx.home,
			env: { CLAUDE_CONFIG_DIR: fx.config },
			nowSeconds: now,
		});
		assert.equal(out?.continue, false, "utilization >= 100 must halt fail-closed");
	} finally {
		fs.rmSync(fx.home, { recursive: true, force: true });
	}
});

test("R2-C3: cost-guard preserves active state.held cooldown instead of wiping it in reviewOutput", () => {
	const fx = makeFixture();
	try {
		const now = 1_700_000_000;
		const sessionId = "r2c3-held-session";
		const stateDir = path.join(fx.guardDir, "state");
		// Seed an active cooldown hold in session state
		const seeded = costState.withSession(stateDir, sessionId, (state) => {
			state.held = { active: true, reason: "30분 페이싱 쿨다운", until: now + 600 };
			return true;
		});
		assert.equal(seeded.status, "known");

		// Evaluate without a clear meter (e.g., meter missing) — must preserve hold and halt!
		const out = costGuard.evaluate({
			hook_event_name: "PreToolUse",
			session_id: sessionId,
			transcript_path: fx.transcript,
		}, {
			policyFile: fx.policyFile,
			home: fx.home,
			env: { CLAUDE_CONFIG_DIR: fx.config },
			nowSeconds: now + 10,
		});
		assert.equal(out?.continue, false, "active state.held cooldown must halt instead of being wiped");

		// Verify state.held was NOT wiped to null
		const after = costState.readJson(costState.sessionPath(stateDir, sessionId));
		assert.equal(after.status, "known");
		assert.ok(after.data.held && after.data.held.active === true, "state.held must remain intact while cooldown is active");
	} finally {
		fs.rmSync(fx.home, { recursive: true, force: true });
	}
});

test("R2-C3: cost-guard-state recovers stale bare-mkdir lock directory instead of locking for an hour", () => {
	const fx = makeFixture();
	try {
		const stateDir = path.join(fx.guardDir, "state");
		fs.mkdirSync(stateDir, { recursive: true });
		const sessionId = "r2c3-stale-dir-lock";
		const sessionFile = costState.sessionPath(stateDir, sessionId);
		const lockPath = `${sessionFile}.lock`;

		// Simulate a legacy bare `mkdir` lock left behind by SIGKILL 30 seconds ago
		fs.mkdirSync(lockPath);
		const past = new Date(Date.now() - 30_000);
		fs.utimesSync(lockPath, past, past);

		const res = costState.withSession(stateDir, sessionId, (state) => {
			state.held = { active: true, reason: "ok", until: 9_999_999_999 };
			return "recovered";
		});
		assert.equal(res.status, "known", `stale bare-mkdir lock should be recovered, got: ${res.reason}`);
		assert.equal(res.value, "recovered");
	} finally {
		fs.rmSync(fx.home, { recursive: true, force: true });
	}
});
