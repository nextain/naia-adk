"use strict";
// CR-3 acceptance: reviewer-independent artifact integrity + optional review.
// (a) unreviewed + valid human approval -> ALLOWED (plan + step, terminal and AX).
// (b) unreviewed + modified pinned file/plan after approval -> DENIED.
// (c) unreviewed + missing/wrong approval -> DENIED.
// Human approval still gates; manifest integrity is enforced under withStateLock().
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeWorkspace, writeGateConfig, createValidPlan, runDeployGuardHook, appendHumanTurn, deployPlan } = require("./approval-plan-fixtures.cjs");
const { assessReadiness } = require("../lib/deploy-readiness.js");

const AX_USER = "ax-approver-1";
const AX_BASE = "https://portal.test";
const AX_TOKEN = "test-ax-token";
const CHANNEL = "9".repeat(18);

function writeAxGateConfig(root) {
	writeGateConfig(root, { approver: { axUserId: AX_USER }, ax: { baseUrl: AX_BASE } });
}

// Mock AX Portal: serves one human message per known message id.
function mockAxFetch(codeByMessage, seen) {
	return async (url, opts) => {
		seen.push(String(url));
		const u = new URL(String(url));
		const parts = u.pathname.split("/");
		const channelId = decodeURIComponent(parts[parts.length - 2]);
		const params = u.searchParams;
		const before = params.get("before");
		const since = Number(params.get("since"));
		const mk = (id, body) => ({
			id,
			channel_id: channelId,
			author_kind: "human",
			author_id: params.get("authorId"),
			body,
			created_at: Date.now(),
		});
		if (before) {
			const body = codeByMessage[before];
			return { ok: true, json: async () => ({ messages: body === undefined ? [] : [mk(before, body)] }) };
		}
		const messages = Object.entries(codeByMessage).map(([id, body]) => mk(id, body));
		return { ok: true, json: async () => ({ messages: messages.filter((m) => m.created_at >= since) }) };
	};
}

function writeAxApprovals(root, entries) {
	const gatesDir = path.join(root, ".agents", "progress", "sample-work", "gates");
	fs.writeFileSync(path.join(gatesDir, deployPlan.AX_FILE), JSON.stringify({ approvals: entries }, null, 2));
}

async function evaluateAx(root, command, sessionId, stateDir, transcriptPath, fetchImpl) {
	const services = ["azure:containerapp:sample-web-prod"];
	return deployPlan.evaluate({
		command,
		cwd: root,
		env: { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir },
		services,
		sessionId,
		transcriptPath,
		root,
		axApproverId: AX_USER,
		axBaseUrl: AX_BASE,
		axToken: AX_TOKEN,
		fetchImpl,
		readiness: (planBinding) => assessReadiness(services, { root, command, cwd: root, planBinding }),
		readinessTemplate: {},
		fileRefs: () => deployPlan.referencedFiles(command, root),
	});
}

test("(a) unreviewed + valid terminal approval -> ALLOWED with [UNREVIEWED] report", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeAxGateConfig(root);
	const { planFile, step1Cmd } = createValidPlan(root);
	// No review record at all: reviewer absent/skipped.
	const env = { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-unreviewed-a";
	const pre = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, Date.now());
	assert.equal(pre.ok, true);
	assert.equal(pre.review.review_status, "unreviewed");
	assert.match(pre.report, /\[UNREVIEWED/);
	assert.match(pre.input_manifest_sha256, /^[a-f0-9]{64}$/);
	appendHumanTurn(transcriptPath, `승인 ${pre.plan_code} ${pre.steps.find((s) => s.step === "s1").code}`);
	const decision = runDeployGuardHook(step1Cmd, { cwd: root, root, stateDir, transcriptPath, sessionId });
	assert.equal(decision, null, "valid human approval on an unreviewed plan must allow");
});

test("(a2) unreviewed + valid AX Messenger approval -> ALLOWED", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeAxGateConfig(root);
	const { planFile, step1Cmd } = createValidPlan(root);
	const env = { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-unreviewed-ax";
	const pre = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, Date.now());
	assert.equal(pre.ok, true);
	const planCode = pre.plan_code;
	const stepCode = pre.steps.find((s) => s.step === "s1").code;
	writeAxApprovals(root, [
		{ code: planCode, channelId: CHANNEL, messageId: "m-plan" },
		{ code: stepCode, channelId: CHANNEL, messageId: "m-step" },
	]);
	const seen = [];
	const res = await evaluateAx(root, step1Cmd, sessionId, stateDir, transcriptPath, mockAxFetch({ "m-plan": planCode, "m-step": stepCode }, seen));
	assert.equal(res.allow, true, res.reason || JSON.stringify(res.audit));
	assert.match(res.audit.approved_by, /ax:/);
	const first = seen[0];
	assert.match(first, /authorKind=human/);
	assert.match(first, new RegExp(`authorId=${AX_USER}`));
	assert.match(first, /limit=100/);
});

test("(b) unreviewed + modified pinned file after approval -> DENIED", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeAxGateConfig(root);
	const { planFile, scriptAbs, step1Cmd } = createValidPlan(root);
	const env = { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-unreviewed-b";
	const pre = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, Date.now());
	assert.equal(pre.ok, true);
	appendHumanTurn(transcriptPath, `승인 ${pre.plan_code} ${pre.steps.find((s) => s.step === "s1").code}`);
	const before = runDeployGuardHook(step1Cmd, { cwd: root, root, stateDir, transcriptPath, sessionId });
	assert.equal(before, null, "approval before modification must allow");
	fs.appendFileSync(scriptAbs, "# tampered after approval\n");
	const after = runDeployGuardHook(step1Cmd, { cwd: root, root, stateDir, transcriptPath, sessionId });
	assert.ok(after);
	assert.equal(after.decision, "block");
	assert.match(after.reason, /고정되지 않았거나, 고정한 뒤 바뀌었습니다|검수 입력이 변경되었습니다|적대 리뷰를 통과하지 않아/);
});

test("(b2) unreviewed + modified plan text after approval -> DENIED", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeAxGateConfig(root);
	const { planFile, step1Cmd } = createValidPlan(root);
	const env = { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-unreviewed-b2";
	const pre = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, Date.now());
	assert.equal(pre.ok, true);
	appendHumanTurn(transcriptPath, `승인 ${pre.plan_code} ${pre.steps.find((s) => s.step === "s1").code}`);
	const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
	plan.what_why = "승인 뒤 몰래 바꾼 배포 사유와 범위입니다.";
	fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
	const decision = runDeployGuardHook(step1Cmd, { cwd: root, root, stateDir, transcriptPath, sessionId });
	assert.ok(decision);
	assert.equal(decision.decision, "block");
});

test("(c) unreviewed + missing approval -> DENIED", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeAxGateConfig(root);
	const { step1Cmd } = createValidPlan(root);
	const decision = runDeployGuardHook(step1Cmd, { cwd: root, root, stateDir, transcriptPath, sessionId: "sess-unreviewed-c" });
	assert.ok(decision);
	assert.equal(decision.decision, "block");
});

test("(c2) unreviewed + wrong AX approval code -> DENIED", async (t) => {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeAxGateConfig(root);
	const { planFile, step1Cmd } = createValidPlan(root);
	const env = { ...process.env, DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-unreviewed-c2";
	const pre = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, Date.now());
	assert.equal(pre.ok, true);
	writeAxApprovals(root, [
		{ code: `WRONG-${pre.plan_code.slice(6)}`, channelId: CHANNEL, messageId: "m-plan" },
		{ code: `WRONG-${pre.steps.find((s) => s.step === "s1").code.slice(6)}`, channelId: CHANNEL, messageId: "m-step" },
	]);
	const seen = [];
	const res = await evaluateAx(root, step1Cmd, sessionId, stateDir, transcriptPath, mockAxFetch({ "m-plan": "PLAN-DIFFERENT", "m-step": "STEP-DIFFERENT" }, seen));
	assert.equal(res.allow, false);
});

test("M-3: approval-plan-reviewer.cjs has no os.homedir() personal fallback", () => {
	const src = fs.readFileSync(path.resolve(__dirname, "../../../.agents/scripts/approval-plan-reviewer.cjs"), "utf8");
	assert.equal(src.includes("os.homedir("), false, "personal os.homedir() fallback must be removed");
});
