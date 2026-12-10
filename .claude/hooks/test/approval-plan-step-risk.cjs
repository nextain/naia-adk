"use strict";
// Approval gate tests: step-risk (Discord-only confirmation inside a time window for risky steps).
const { test, makeWorkspace, writeGateConfig, createValidPlan, writePassingReviewReceipt, appendHumanTurn, assert, deployPlan, fs, path, sha256 } = require("./approval-plan-fixtures.cjs");

const { stepRiskClass } = require("../lib/deploy-plan-human-confirmation.js");
const AUTHOR = "123456789012345678", CHANNEL = "234567890123456789", MESSAGE = "345678901234567890";
const MIN = 60000;
const RISKY_SCRIPT = "#!/usr/bin/env bash\n# sample step\nsample-cli run --sql 'ALTER TABLE sample_items ADD COLUMN note text'\n";
const STEP_RISK = { "sample-risky-write": { patterns: ["\\bALTER\\s+TABLE\\b", "\\bDROP\\s+TABLE\\b"], approvalWindowMinutes: 15, approvalVia: ["discord"] } };

// Plan whose pinned script carries risky text. Codes are issued at `issuedAt`; messages come from a fake REST.
async function setup(t, { stepRisk = STEP_RISK, script = RISKY_SCRIPT, planRisk } = {}) {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeGateConfig(root, { approver: { discordUserId: AUTHOR }, ...(stepRisk ? { stepRisk } : {}) });
	fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
	fs.writeFileSync(path.join(root, "scripts", "rollout.sh"), script);
	const base = createValidPlan(root);
	let { planFile, gatesDir, plan, step1Cmd } = base;
	if (planRisk) {
		plan = { ...plan, scenario: plan.scenario.map((s) => (s.id === "s1" ? { ...s, risk: planRisk } : s)) };
		fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
	}
	writePassingReviewReceipt(root, planFile);
	const env = { DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-step-risk";
	const issuedAt = Date.now();
	const batch = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, issuedAt);
	assert.ok(batch.ok, batch.why);
	const planCode = batch.plan_code, stepCode = batch.steps.find((s) => s.step === "s1").code;
	fs.writeFileSync(path.join(gatesDir, deployPlan.DISCORD_FILE), JSON.stringify({ approvals: [planCode, stepCode].map((code) => ({ code, channelId: CHANNEL, messageId: MESSAGE })) }));
	const decide = (now, message, extra = {}) => deployPlan.evaluate({
		command: step1Cmd, root, env, sessionId, services: plan.services, now, discordToken: "fixture-token",
		fetchImpl: async () => ({ ok: true, json: async () => ({ id: MESSAGE, channel_id: CHANNEL, author: { id: AUTHOR }, content: `${planCode} ${stepCode}`, ...message }) }),
		...extra,
	});
	return { root, stateDir, transcriptPath, planFile, gatesDir, plan, step1Cmd, planCode, stepCode, issuedAt, decide, env, sessionId };
}
const at = (ms) => ({ timestamp: new Date(ms).toISOString() });
const receipts = (gatesDir) => (fs.existsSync(path.join(gatesDir, "deploy-leases")) ? fs.readdirSync(path.join(gatesDir, "deploy-leases")) : []);

test("step-risk 1. risky pinned file + terminal-only step code is blocked", async (t) => {
	const s = await setup(t);
	appendHumanTurn(s.transcriptPath, `승인: ${s.planCode} ${s.stepCode}`);
	const d = await deployPlan.evaluate({ command: s.step1Cmd, root: s.root, env: s.env, sessionId: s.sessionId, services: s.plan.services, now: s.issuedAt, transcriptPath: s.transcriptPath, discordToken: "fixture-token", fetchImpl: async () => ({ ok: false }) });
	assert.equal(d.allow, false, "terminal approval must not open a risky step");
	assert.equal(d.audit.event, "step-approval-requested");
});

test("step-risk 2. approver Discord post 5 minutes ago passes and writes a receipt", async (t) => {
	const s = await setup(t);
	const posted = s.issuedAt + MIN;
	const d = await s.decide(posted + 5 * MIN, at(posted));
	assert.equal(d.allow, true, JSON.stringify(d));
	assert.equal(receipts(s.gatesDir).length, 1);
});

test("step-risk 3. post 16 minutes ago is blocked with a re-post hint", async (t) => {
	const s = await setup(t);
	const posted = s.issuedAt + MIN;
	const d = await s.decide(posted + 16 * MIN, at(posted));
	assert.equal(d.allow, false);
	assert.match(d.reason, /승인자가 이 단계 코드를 디스코드 본인 글로 다시 올리면/);
	assert.match(d.reason, /허용 시간이 지남/);
	assert.equal(receipts(s.gatesDir).length, 0);
});

test("step-risk 4. other author, bot, webhook and application posts are blocked", async (t) => {
	const s = await setup(t);
	const posted = s.issuedAt + MIN;
	for (const message of [{ author: { id: "999999999999999999" } }, { author: { id: AUTHOR, bot: true } }, { webhook_id: "888888888888888888" }, { application_id: "777777777777777777" }]) {
		const d = await s.decide(posted + MIN, { ...at(posted), ...message });
		assert.equal(d.allow, false, JSON.stringify(message));
	}
	assert.equal(receipts(s.gatesDir).length, 0);
});

test("step-risk 5. post older than the code issuance is blocked", async (t) => {
	const s = await setup(t);
	const d = await s.decide(s.issuedAt + MIN, at(s.issuedAt - MIN));
	assert.equal(d.allow, false);
});

test("step-risk 6. an executed command needs a new code", async (t) => {
	const s = await setup(t);
	const posted = s.issuedAt + MIN;
	assert.equal((await s.decide(posted + MIN, at(posted))).allow, true);
	const again = await s.decide(posted + 2 * MIN, at(posted));
	assert.equal(again.allow, false);
	assert.equal(again.audit.event, "step-approval-requested");
	assert.ok(!again.reason.includes(s.stepCode));
});

test("step-risk 7. a pinned file changed after approval is blocked", async (t) => {
	const s = await setup(t);
	fs.appendFileSync(path.join(s.root, "scripts", "rollout.sh"), "# drift\n");
	const posted = s.issuedAt + MIN;
	const d = await s.decide(posted + MIN, at(posted));
	assert.equal(d.allow, false);
	assert.equal(d.audit.event, "blocked-plan-file-unpinned");
});

test("step-risk 8. plan risk 'read' cannot lower a pattern hit; a declared class can only raise", async (t) => {
	const s = await setup(t, { planRisk: "read" });
	appendHumanTurn(s.transcriptPath, `승인: ${s.planCode} ${s.stepCode}`);
	const blocked = await deployPlan.evaluate({ command: s.step1Cmd, root: s.root, env: s.env, sessionId: s.sessionId, services: s.plan.services, now: s.issuedAt, transcriptPath: s.transcriptPath, discordToken: "fixture-token", fetchImpl: async () => ({ ok: false }) });
	assert.equal(blocked.allow, false);
	const cfg = { stepRisk: STEP_RISK };
	assert.equal(stepRiskClass({ commands: ["echo hi"], risk: "read" }, cfg, s.root), null);
	assert.equal(stepRiskClass({ commands: ["echo hi"], risk: "sample-risky-write" }, cfg, s.root)?.name, "sample-risky-write");
	assert.equal(stepRiskClass({ commands: ["echo hi"], files: { "scripts/rollout.sh": "x" }, risk: "read" }, cfg, s.root)?.name, "sample-risky-write");
});

test("step-risk 9. without stepRisk config the terminal path keeps working", async (t) => {
	const s = await setup(t, { stepRisk: null });
	appendHumanTurn(s.transcriptPath, `승인: ${s.planCode} ${s.stepCode}`);
	const d = await deployPlan.evaluate({ command: s.step1Cmd, root: s.root, env: s.env, sessionId: s.sessionId, services: s.plan.services, now: s.issuedAt, transcriptPath: s.transcriptPath, discordToken: "fixture-token", fetchImpl: async () => ({ ok: false }) });
	assert.equal(d.allow, true, JSON.stringify(d));
	assert.equal(receipts(s.gatesDir).length, 0);
});

test("step-risk 10. no bot token blocks and does not fall back to the terminal", async (t) => {
	const s = await setup(t);
	appendHumanTurn(s.transcriptPath, `승인: ${s.planCode} ${s.stepCode}`);
	const posted = s.issuedAt + MIN;
	const d = await s.decide(posted + MIN, at(posted), { discordToken: undefined, transcriptPath: s.transcriptPath });
	assert.equal(d.allow, false);
	assert.match(d.reason, /봇 열쇠/);
});

test("step-risk 11. receipt holds the code sha12 only, never the code", async (t) => {
	const s = await setup(t);
	const posted = s.issuedAt + MIN;
	assert.equal((await s.decide(posted + MIN, at(posted))).allow, true);
	const [name] = receipts(s.gatesDir);
	assert.match(name, /^s1-.*\.json$/);
	const raw = fs.readFileSync(path.join(s.gatesDir, "deploy-leases", name), "utf8");
	assert.ok(!raw.includes(s.stepCode) && !raw.includes(s.planCode));
	const r = JSON.parse(raw);
	assert.equal(r.code_sha256_12, sha256(s.stepCode).slice(0, 12));
	assert.equal(r.step, "s1");
	assert.equal(r.risk, "sample-risky-write");
	assert.equal(r.command_sha256, sha256(s.step1Cmd));
	assert.equal(r.approved_via, `discord:${CHANNEL}/${MESSAGE}`);
	assert.equal(Date.parse(r.window_expires_at) - Date.parse(r.approved_at), 15 * MIN);
});
