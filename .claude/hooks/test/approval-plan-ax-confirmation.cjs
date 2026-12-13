"use strict";
// CR-1: AX Messenger human approval verification in deploy-guard.
// Uses the EXISTING filtered endpoint
//   GET /api/portal/messenger/channels/:id/messages
//     ?authorKind=human&authorId=<id>&since=<ms>&limit=100[&before=<cursor>]
// with `before` cursor pagination (max 10 pages). There is NO :msgId route.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeWorkspace, writeGateConfig, createValidPlan, deployPlan } = require("./approval-plan-fixtures.cjs");
const { axConfirms, AX_PAGE_LIMIT, AX_MAX_PAGES } = require("../lib/deploy-plan-ax.js");

const USER = "ax-approver-9";
const BASE = "https://portal.test";
const TOKEN = "test-token";
const CHANNEL = "c-1";
const CODE = "PLAN-CODE-1";
const NOW = Date.now();

function msg(id, overrides = {}) {
	return {
		id,
		channel_id: CHANNEL,
		author_kind: "human",
		author_id: USER,
		body: CODE,
		created_at: NOW,
		...overrides,
	};
}

function baseArgs(refs, fetchImpl, extra = {}) {
	return {
		code: CODE,
		sinceIso: new Date(NOW - 60_000).toISOString(),
		until: NOW + 12 * 60 * 60 * 1000,
		refs,
		approverId: USER,
		expectedApproverId: USER,
		baseUrl: BASE,
		token: TOKEN,
		fetchImpl,
		...extra,
	};
}

const ref = (messageId) => ({ code: CODE, channelId: CHANNEL, messageId });

test("page 1 hit -> ok, and query carries the required filters", async () => {
	const seen = [];
	const fetchImpl = async (url, opts) => {
		seen.push(String(url));
		assert.equal(opts.headers.authorization, `Bearer ${TOKEN}`);
		return { ok: true, json: async () => ({ messages: [msg("m-1")] }) };
	};
	const r = await axConfirms(baseArgs([ref("m-1")], fetchImpl));
	assert.equal(r.ok, true);
	assert.equal(r.via, `ax:${CHANNEL}/m-1`);
	assert.equal(r.who, USER);
	const u = new URL(seen[0]);
	assert.equal(u.searchParams.get("authorKind"), "human");
	assert.equal(u.searchParams.get("authorId"), USER);
	assert.equal(u.searchParams.get("limit"), String(AX_PAGE_LIMIT));
	assert.ok(Number(u.searchParams.get("since")) > 0);
	assert.equal(u.searchParams.has("before"), false);
});

test("page 2 cursor pagination hit across >100 messages", async () => {
	assert.equal(AX_PAGE_LIMIT, 100);
	assert.equal(AX_MAX_PAGES, 10);
	const page1 = Array.from({ length: 100 }, (_, i) => msg(`m-${String(i + 1).padStart(3, "0")}`, { body: "OTHER" }));
	const calls = [];
	const fetchImpl = async (url) => {
		const u = new URL(String(url));
		calls.push(u.searchParams.get("before") || null);
		if (!u.searchParams.get("before")) return { ok: true, json: async () => ({ messages: page1 }) };
		assert.equal(u.searchParams.get("before"), "m-100");
		return { ok: true, json: async () => ({ messages: [msg("m-101")] }) };
	};
	const r = await axConfirms(baseArgs([ref("m-101")], fetchImpl));
	assert.equal(r.ok, true);
	assert.equal(r.via, `ax:${CHANNEL}/m-101`);
	assert.deepEqual(calls, [null, "m-100"]);
});

test("wrong author rejected", async () => {
	const fetchImpl = async () => ({ ok: true, json: async () => ({ messages: [msg("m-1", { author_id: "someone-else" })] }) });
	const r = await axConfirms(baseArgs([ref("m-1")], fetchImpl));
	assert.equal(r.ok, false);
	assert.equal(r.why, "no-ax-confirmation");
});

test("deleted message rejected", async () => {
	const fetchImpl = async () => ({ ok: true, json: async () => ({ messages: [msg("m-1", { deleted_at: new Date().toISOString() })] }) });
	const r = await axConfirms(baseArgs([ref("m-1")], fetchImpl));
	assert.equal(r.ok, false);
	assert.equal(r.why, "no-ax-confirmation");
});

test("code mismatch rejected", async () => {
	const fetchImpl = async () => ({ ok: true, json: async () => ({ messages: [msg("m-1", { body: "SOME-OTHER-TEXT" })] }) });
	const r = await axConfirms(baseArgs([ref("m-1")], fetchImpl));
	assert.equal(r.ok, false);
	assert.equal(r.why, "no-ax-confirmation");
});

test("HTTP error fail-closed", async () => {
	const fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({}) });
	const r = await axConfirms(baseArgs([ref("m-1")], fetchImpl));
	assert.equal(r.ok, false);
	assert.equal(r.why, "ax-http-500");
});

test("network throw on every page stays denied (fail-closed)", async () => {
	let n = 0;
	const fetchImpl = async () => { n++; throw new Error("boom"); };
	const r = await axConfirms(baseArgs([ref("m-1")], fetchImpl));
	assert.equal(r.ok, false);
	assert.equal(r.why, "no-ax-confirmation");
	assert.equal(n, 1);
});

test("approver id mismatch and missing baseUrl/token are denied", async () => {
	const fetchImpl = async () => { throw new Error("must not fetch"); };
	const mismatch = await axConfirms(baseArgs([ref("m-1")], fetchImpl, { expectedApproverId: "other-id" }));
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.why, "ax-approver-id-mismatch");
	const noBase = await axConfirms(baseArgs([ref("m-1")], fetchImpl, { baseUrl: "" }));
	assert.equal(noBase.ok, false);
	assert.equal(noBase.why, "ax-base-url-missing");
	const noToken = await axConfirms(baseArgs([ref("m-1")], fetchImpl, { token: "" }));
	assert.equal(noToken.ok, false);
	assert.equal(noToken.why, "ax-token-unavailable");
});

test("approver.axUserId falls back to .claude/deploy/config.json", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	// deploy-gate.json WITHOUT approver.axUserId; fallback file carries it.
	writeGateConfig(root, { ax: { baseUrl: BASE } });
	const fallbackPath = path.join(root, ".claude", "deploy", "config.json");
	const fallback = JSON.parse(fs.readFileSync(fallbackPath, "utf8"));
	fallback.approver = { axUserId: USER };
	fs.writeFileSync(fallbackPath, JSON.stringify(fallback, null, 2));
	const { planFile, step1Cmd } = createValidPlan(root);
	const services = ["azure:containerapp:sample-web-prod"];
	const env = { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-ax-fallback";
	const pre = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, Date.now());
	assert.equal(pre.ok, true);
	const planCode = pre.plan_code;
	const stepCode = pre.steps.find((s) => s.step === "s1").code;
	fs.writeFileSync(
		path.join(root, ".agents", "progress", "sample-work", "gates", deployPlan.AX_FILE),
		JSON.stringify({ approvals: [{ code: planCode, channelId: CHANNEL, messageId: "m-1" }, { code: stepCode, channelId: CHANNEL, messageId: "m-2" }] }, null, 2)
	);
	const byId = { "m-1": planCode, "m-2": stepCode };
	const fetchImpl = async () => ({
		ok: true,
		json: async () => ({ messages: Object.entries(byId).map(([id, body]) => msg(id, { body, created_at: Date.now() })) }),
	});
	const res = await deployPlan.evaluate({
		command: step1Cmd, cwd: root, env, services, sessionId, transcriptPath, root,
		axBaseUrl: BASE, axToken: TOKEN, fetchImpl,
		readiness: (planBinding) => require("../lib/deploy-readiness.js").assessReadiness(services, { root, command: step1Cmd, cwd: root, planBinding }),
		readinessTemplate: {},
		fileRefs: () => deployPlan.referencedFiles(step1Cmd, root),
	});
	assert.equal(res.allow, true, res.reason || JSON.stringify(res.audit));
});
