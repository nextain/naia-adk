"use strict";
// Approval gate tests: step-risk hardening (incident actions, approved-config source, normalization, window edge cases).
const { test, makeWorkspace, writeGateConfig, createValidPlan, writePassingReviewReceipt, appendHumanTurn, assert, deployPlan, fs, path, sha256 } = require("./approval-plan-fixtures.cjs");

const pin = require("../lib/gate-config-pin.js");
const { stepRiskClass } = require("../lib/deploy-plan-human-confirmation.js");
const AUTHOR = "123456789012345678", CHANNEL = "234567890123456789", MESSAGE = "345678901234567890", MESSAGE2 = "345678901234567891", CFG_MESSAGE = "345678901234567899";
const MIN = 60000;
const RISKY_SCRIPT = "#!/usr/bin/env bash\nsample-cli run --sql 'ALTER TABLE sample_items ADD COLUMN note text'\n";
const SAFE_SCRIPT = "#!/usr/bin/env bash\nsample-cli run --check\n";
const STEP_RISK = { "sample-risky-write": { patterns: ["\\bALTER\\s+TABLE\\b"], approvalWindowMinutes: 15, approvalVia: ["discord"] } };
const ACTION_CMD = "az containerapp revision activate -n sample-web-prod -g sample-rg --revision sample-web-prod--hotfix";
const iso = (ms) => new Date(ms).toISOString();
const receipts = (gatesDir) => (fs.existsSync(path.join(gatesDir, "deploy-leases")) ? fs.readdirSync(path.join(gatesDir, "deploy-leases")) : []);

async function setup(t, { stepRisk = STEP_RISK, script = RISKY_SCRIPT, cfg, overrides } = {}) {
	const { root, stateDir, transcriptPath } = makeWorkspace(t);
	writeGateConfig(root, { approver: { discordUserId: AUTHOR }, ...(stepRisk ? { stepRisk } : {}) });
	// 관문 단일 출처: deploy config에는 review_profile을 항상 둔다(문자열 cfg는 그대로 둔다).
	fs.mkdirSync(path.join(root, ".claude", "deploy"), { recursive: true });
	const merged = typeof cfg === "string" ? cfg : JSON.stringify({ review_profile: "config/tier-profile.json", ...(cfg || {}) });
	fs.writeFileSync(path.join(root, ".claude", "deploy", "config.json"), merged);
	fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
	fs.writeFileSync(path.join(root, "scripts", "rollout.sh"), script);
	const { planFile, gatesDir, plan, step1Cmd } = createValidPlan(root, overrides);
	writePassingReviewReceipt(root, planFile);
	const env = { DEPLOY_APPROVAL_STATE_DIR: stateDir };
	const sessionId = "sess-step-risk-harden";
	const issuedAt = Date.now();
	const batch = await deployPlan.preapproveStepCodes(planFile, root, sessionId, env, issuedAt);
	assert.ok(batch.ok, batch.why);
	const planCode = batch.plan_code, stepCode = batch.steps.find((s) => s.step === "s1").code;
	const otherCode = batch.steps.find((s) => s.step !== "s1").code;
	const writeRefs = (list) => fs.writeFileSync(path.join(gatesDir, deployPlan.DISCORD_FILE), JSON.stringify({ approvals: list }));
	writeRefs([planCode, stepCode].map((code) => ({ code, channelId: CHANNEL, messageId: MESSAGE })));
	// byId: messageId -> message fields. Content defaults to both codes.
	const rest = (byId) => async (url) => {
		const id = url.split("/").pop();
		const m = typeof byId === "function" ? byId(id) : byId[id];
		return m ? { ok: true, json: async () => ({ id, channel_id: CHANNEL, author: { id: AUTHOR }, content: `${planCode} ${stepCode}`, ...m }) } : { ok: false };
	};
	const evaluate = (now, fetchImpl, extra = {}, command = step1Cmd) => deployPlan.evaluate({ command, root, env, sessionId, services: plan.services, now, discordToken: "fixture-token", fetchImpl, ...extra });
	return { root, stateDir, transcriptPath, planFile, gatesDir, plan, step1Cmd, planCode, stepCode, otherCode, issuedAt, writeRefs, rest, evaluate, env, sessionId };
}

const terminalOnly = async (s, extra = {}) => {
	appendHumanTurn(s.transcriptPath, `승인: ${s.planCode} ${s.stepCode}`);
	return s.evaluate(s.issuedAt + MIN, async () => ({ ok: false }), { transcriptPath: s.transcriptPath, ...extra });
};

// ── 비차단 6: 구현자 시험이 놓친 돌연변이·경로 ──────────────────────────

test("harden 1. a post carrying only another step's code is blocked", async (t) => {
	const s = await setup(t);
	const p = s.issuedAt + MIN;
	const d = await s.evaluate(p + MIN, s.rest({ [MESSAGE]: { content: `${s.planCode} ${s.otherCode}`, timestamp: iso(p) } }));
	assert.equal(d.allow, false);
	assert.equal(d.audit.event, "step-approval-requested");
	assert.equal(receipts(s.gatesDir).length, 0);
});

test("harden 2. a post carrying a code from another plan is blocked", async (t) => {
	const s = await setup(t);
	const other = await setup(t);
	const p = s.issuedAt + MIN;
	const d = await s.evaluate(p + MIN, s.rest({ [MESSAGE]: { content: `${s.planCode} ${other.stepCode}`, timestamp: iso(p) } }));
	assert.equal(d.allow, false);
	assert.equal(receipts(s.gatesDir).length, 0);
});

test("harden 3. an edit does not restart the window; posted-before-issuance edited later is blocked", async (t) => {
	const s = await setup(t);
	const p = s.issuedAt + MIN;
	const edited = await s.evaluate(p + 20 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p), edited_timestamp: iso(p + 18 * MIN) } }));
	assert.equal(edited.allow, false, "editing an old post must not reopen the window");
	assert.match(edited.reason, /허용 시간이 지남/);
	const early = await s.evaluate(s.issuedAt + 2 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(s.issuedAt - MIN), edited_timestamp: iso(s.issuedAt + MIN) } }));
	assert.equal(early.allow, false, "a post written before the code was issued stays blocked after an edit");
	const ok = await s.evaluate(p + 5 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p), edited_timestamp: iso(p + 2 * MIN) } }));
	assert.equal(ok.allow, true, JSON.stringify(ok));
	const r = JSON.parse(fs.readFileSync(path.join(s.gatesDir, "deploy-leases", receipts(s.gatesDir)[0]), "utf8"));
	assert.equal(r.approved_at, iso(p), "window starts at the original post time");
	assert.equal(Date.parse(r.window_expires_at), p + 15 * MIN);
});

test("harden 4. approvalWindowMinutes 0, negative, string or null blocks; absent means 15 minutes", async (t) => {
	for (const bad of [0, -5, "15", null, Infinity]) {
		const s = await setup(t, { stepRisk: { w: { patterns: ["\\bALTER\\s+TABLE\\b"], approvalWindowMinutes: bad } } });
		const p = s.issuedAt + MIN;
		const d = await s.evaluate(p + MIN, s.rest({ [MESSAGE]: { timestamp: iso(p) } }));
		assert.equal(d.allow, false, `approvalWindowMinutes=${JSON.stringify(bad)}`);
		assert.match(d.reason, /approvalWindowMinutes/);
	}
	const s = await setup(t, { stepRisk: { w: { patterns: ["\\bALTER\\s+TABLE\\b"] } } });
	const p = s.issuedAt + MIN;
	assert.equal((await s.evaluate(p + 14 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p) } }))).allow, true);
	const late = await setup(t, { stepRisk: { w: { patterns: ["\\bALTER\\s+TABLE\\b"] } } });
	assert.equal((await late.evaluate(p + 16 * MIN, late.rest({ [MESSAGE]: { timestamp: iso(p) } }))).allow, false);
});

test("harden 5. the latest matching post is used when a new ref is appended after expiry", async (t) => {
	const s = await setup(t);
	const old = s.issuedAt + MIN, fresh = s.issuedAt + 30 * MIN;
	s.writeRefs([
		{ code: s.planCode, channelId: CHANNEL, messageId: MESSAGE },
		{ code: s.stepCode, channelId: CHANNEL, messageId: MESSAGE },
		{ code: s.stepCode, channelId: CHANNEL, messageId: MESSAGE2 },
	]);
	const fetchImpl = s.rest({ [MESSAGE]: { timestamp: iso(old) }, [MESSAGE2]: { timestamp: iso(fresh), content: s.stepCode } });
	const d = await s.evaluate(fresh + 5 * MIN, fetchImpl);
	assert.equal(d.allow, true, JSON.stringify(d));
	const r = JSON.parse(fs.readFileSync(path.join(s.gatesDir, "deploy-leases", receipts(s.gatesDir)[0]), "utf8"));
	assert.equal(r.approved_via, `discord:${CHANNEL}/${MESSAGE2}`);
});

test("harden 6. expired block tells the operator to post anew and append or replace the ref", async (t) => {
	const s = await setup(t);
	const p = s.issuedAt + MIN;
	const d = await s.evaluate(p + 16 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p) } }));
	assert.equal(d.allow, false);
	assert.match(d.reason, /새 글로 다시 올리/);
	assert.match(d.reason, /옛 위치를 지우고 새 위치로 바꿈/);
	assert.match(d.reason, /가장 늦게 올린 글/);
});

test("harden 7. receipt write failure blocks and records no execution (M2b)", async (t) => {
	const s = await setup(t);
	fs.writeFileSync(path.join(s.gatesDir, "deploy-leases"), "not a directory");
	const p = s.issuedAt + MIN;
	const d = await s.evaluate(p + MIN, s.rest({ [MESSAGE]: { timestamp: iso(p) } }));
	assert.equal(d.allow, false);
	assert.equal(d.audit.event, "blocked-risk-receipt");
});

test("harden 8. broken regex and missing patterns are risky even when nothing matches (M5, M6)", async (t) => {
	for (const spec of [{ patterns: ["(unclosed"] }, {}, { patterns: [] }]) {
		const s = await setup(t, { stepRisk: { w: spec }, script: SAFE_SCRIPT });
		const d = await terminalOnly(s);
		assert.equal(d.allow, false, JSON.stringify(spec));
		assert.equal(d.audit.event, "step-approval-requested");
	}
});

test("harden 9. patterns match case-insensitively in pinned files (M9)", async (t) => {
	const s = await setup(t, { script: "#!/usr/bin/env bash\nsample-cli run --sql 'alter table sample_items add column note text'\n" });
	const d = await terminalOnly(s);
	assert.equal(d.allow, false);
});

// ── 비차단 2: 정규화와 DB 클라이언트 패턴 ────────────────────────────

test("harden 10. SQL comments and shell quotes do not hide a pattern; the example config catches DB clients", (t) => {
	const { root } = makeWorkspace(t);
	const cfg = { stepRisk: STEP_RISK };
	for (const cmd of ["psql -c 'ALTER/**/TABLE x ADD y int'", "psql -c \"ALT\"\"ER TABLE x\"", "psql -c 'ALTER -- note\nTABLE x'", "psql -c 'AL\\TER TABLE x'", "psql -c 'ALTER/* a */ /* b */TABLE x'"]) {
		assert.equal(stepRiskClass({ commands: [cmd] }, cfg, root)?.name, "sample-risky-write", cmd);
	}
	assert.equal(stepRiskClass({ commands: ["sample-cli status --all"] }, cfg, root), null);
	const example = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "config", "deploy-gate.example.json"), "utf8"));
	for (const cmd of ["psql \"$DATABASE_URL\" -f migrate.sql", "mysql -h db -e \"$Q\"", "sqlcmd -S prod -i x.sql", "echo QUxURVI= | base64 -d | PSQL"]) {
		assert.ok(stepRiskClass({ commands: [cmd] }, example, root), cmd);
	}
	assert.equal(stepRiskClass({ commands: ["az containerapp revision list -n app"] }, example, root), null);
});

// ── 비차단 4·5: 수정 시각 무시는 위 3, 가장 늦은 글은 위 5 ──────────────

// ── 비차단 1: 장애 선조치 ─────────────────────────────────────────

function writeIncidentVerdict(s) {
	const planSha = sha256(fs.readFileSync(s.planFile));
	const plan = JSON.parse(fs.readFileSync(s.planFile, "utf8"));
	const bind = deployPlan.planReadOnlyScriptsBinding(plan, s.root);
	const manifest = deployPlan.reviewInputManifest(s.planFile, s.root, { readOnlyScripts: bind.items });
	const muse = deployPlan.reviewModelsFor(s.root).muse;
	const evidence = path.join(s.gatesDir, "incident-evidence.txt");
	fs.writeFileSync(evidence, "5xx 12% 3회 연속\n");
	fs.mkdirSync(path.join(s.gatesDir, "deploy-incident"), { recursive: true });
	fs.writeFileSync(path.join(s.gatesDir, "deploy-incident", "v1.json"), JSON.stringify({
		plan_sha256: planSha, decidedAt: new Date(s.issuedAt).toISOString(), verdict: "incident", executor_session: s.sessionId,
		judge: { session: "judge-session-1", model: muse.model, effort: muse.effort }, input_manifest_sha256: manifest,
		evidence: [{ path: evidence, sha256: sha256(fs.readFileSync(evidence)) }],
	}));
}

const withAction = (risk) => ({ incident: { criteria: ["5xx 비율 5% 초과"], actions: [{ id: "a1", commands: [ACTION_CMD], why_safe: "이전 리비전으로만 돌리는 되돌리기", ...(risk ? { risk } : {}) }] } });
const ACTION_RISK = { "sample-risky-write": { patterns: ["--revision\\s+\\S+--hotfix"], approvalWindowMinutes: 15 } };

test("harden 11. a risky incident action needs the plan code posted on Discord inside the window", async (t) => {
	const s = await setup(t, { stepRisk: ACTION_RISK, overrides: withAction() });
	writeIncidentVerdict(s);
	appendHumanTurn(s.transcriptPath, `승인: ${s.planCode}`);
	const blocked = await s.evaluate(s.issuedAt + MIN, async () => ({ ok: false }), { transcriptPath: s.transcriptPath }, ACTION_CMD);
	assert.equal(blocked.allow, false, JSON.stringify(blocked));
	assert.equal(blocked.audit.event, "incident-action-risk-approval-requested");
	assert.match(blocked.reason, /계획 승인 코드/);
	const p = s.issuedAt + MIN;
	const late = await s.evaluate(p + 16 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p), content: s.planCode } }), {}, ACTION_CMD);
	assert.equal(late.allow, false);
	const leases = path.join(s.gatesDir, "deploy-leases");
	fs.writeFileSync(leases, "not a directory");
	const noReceipt = await s.evaluate(p + 5 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p), content: s.planCode } }), {}, ACTION_CMD);
	assert.equal(noReceipt.allow, false, "an action whose receipt cannot be written stays blocked");
	assert.equal(noReceipt.audit.event, "blocked-risk-receipt");
	fs.rmSync(leases);
	const ok = await s.evaluate(p + 5 * MIN, s.rest({ [MESSAGE]: { timestamp: iso(p), content: s.planCode } }), {}, ACTION_CMD);
	assert.equal(ok.allow, true, JSON.stringify(ok));
	assert.equal(ok.audit.event, "incident-action-executed");
	const [name] = receipts(s.gatesDir);
	assert.match(name, /^a1-/);
	assert.equal(JSON.parse(fs.readFileSync(path.join(s.gatesDir, "deploy-leases", name), "utf8")).code_sha256_12, sha256(s.planCode).slice(0, 12));
});

test("harden 12. a plan-declared risk on an action also applies; a non-risky action keeps the old path", async (t) => {
	const declared = await setup(t, { overrides: withAction("sample-risky-write") });
	writeIncidentVerdict(declared);
	appendHumanTurn(declared.transcriptPath, `승인: ${declared.planCode}`);
	const d = await declared.evaluate(declared.issuedAt + MIN, async () => ({ ok: false }), { transcriptPath: declared.transcriptPath }, ACTION_CMD);
	assert.equal(d.allow, false);
	const plain = await setup(t, { overrides: withAction() });
	writeIncidentVerdict(plain);
	appendHumanTurn(plain.transcriptPath, `승인: ${plain.planCode}`);
	const ok = await plain.evaluate(plain.issuedAt + MIN, async () => ({ ok: false }), { transcriptPath: plain.transcriptPath }, ACTION_CMD);
	assert.equal(ok.allow, true, JSON.stringify(ok));
	assert.equal(ok.audit.event, "incident-action-executed");
	assert.equal(receipts(plain.gatesDir).length, 0);
});

// ── 비차단 3(b): 승인 설정(CFG)에서 stepRisk 읽기, 확인 못 하면 닫힌 쪽 ─────────

function approvedOptions(root, extra = {}) {
	const code = pin.approvalCode(pin.snapshotGateConfig(root).hash);
	return { root, approverId: AUTHOR, token: "test-only", refs: [{ code, channelId: CHANNEL, messageId: CFG_MESSAGE }],
		fetchImpl: async () => ({ ok: true, json: async () => ({ id: CFG_MESSAGE, channel_id: CHANNEL, author: { id: AUTHOR }, content: code }) }), ...extra };
}

test("harden 13. stepRisk in the approved instance config applies even when deploy-gate.json has none", async (t) => {
	const s = await setup(t, { stepRisk: null, cfg: { stepRisk: STEP_RISK } });
	const options = approvedOptions(s.root, { stepRisk: "approved-config" });
	const d = await deployPlan.withGateConfig(options, () => terminalOnly(s));
	assert.equal(d.allow, false);
	assert.match(d.reason, /위험 단계\(sample-risky-write\)/);
	const p = s.issuedAt + MIN;
	const ok = await deployPlan.withGateConfig(options, () => s.evaluate(p + MIN, s.rest({ [MESSAGE]: { timestamp: iso(p) } })));
	assert.equal(ok.allow, true, JSON.stringify(ok));
});

test("harden 14. declared stepRisk with a deleted, broken or changed config treats every step as risky", async (t) => {
	const keepReview = { review_profile: "config/tier-profile.json" };
	for (const damage of ["delete", "change", "drop-stepRisk"]) {
		const s = await setup(t, { stepRisk: null, script: SAFE_SCRIPT, cfg: { stepRisk: STEP_RISK } });
		const options = approvedOptions(s.root, { stepRisk: "approved-config" });
		const file = path.join(s.root, ".claude", "deploy", "config.json");
		if (damage === "delete") fs.writeFileSync(file, JSON.stringify(keepReview));
		if (damage === "change") fs.writeFileSync(file, JSON.stringify({ ...keepReview, stepRisk: { w: { patterns: ["never-matches-anything"] } } }));
		if (damage === "drop-stepRisk") fs.writeFileSync(file, JSON.stringify(keepReview));
		const d = await deployPlan.withGateConfig(options, () => terminalOnly(s));
		assert.equal(d.allow, false, damage);
		assert.match(d.reason, /모든 운영 단계를 위험으로/, damage);
		const p = s.issuedAt + MIN;
		const ok = await deployPlan.withGateConfig(options, () => s.evaluate(p + MIN, s.rest({ [MESSAGE]: { timestamp: iso(p) } })));
		assert.equal(ok.allow, true, `${damage}: the approver's Discord post inside the window still opens it`);
	}
	// 통째로 깨진 설정은 리뷰 단계에서 fail closed(관문 단일 출처) — stepRisk 판정까지 가지 않는다.
	{
		const s = await setup(t, { stepRisk: null, script: SAFE_SCRIPT, cfg: { stepRisk: STEP_RISK } });
		const options = approvedOptions(s.root, { stepRisk: "approved-config" });
		const file = path.join(s.root, ".claude", "deploy", "config.json");
		fs.writeFileSync(file, "{");
		const d = await deployPlan.withGateConfig(options, () => terminalOnly(s));
		assert.equal(d.allow, false, "break");
		assert.match(d.reason, /적대 리뷰를 통과하지 않아/, "break");
	}
});

test("harden 15. declared stepRisk but the approved config has none is closed; an empty table is closed", async (t) => {
	const s = await setup(t, { stepRisk: null, script: SAFE_SCRIPT, cfg: { review_models: undefined } });
	const d = await deployPlan.withGateConfig(approvedOptions(s.root, { stepRisk: "approved-config" }), () => terminalOnly(s));
	assert.equal(d.allow, false);
	assert.match(d.reason, /approved-config-step-risk-missing/);
	const e = await setup(t, { stepRisk: null, script: SAFE_SCRIPT, cfg: { stepRisk: {} } });
	const d2 = await deployPlan.withGateConfig(approvedOptions(e.root), () => terminalOnly(e));
	assert.equal(d2.allow, false);
	assert.match(d2.reason, /approved-config-step-risk-invalid/);
});

test("harden 16. without the declaration, an unapproved stepRisk in the instance config is closed, broken deploy-gate.json is closed", async (t) => {
	const s = await setup(t, { stepRisk: null, script: SAFE_SCRIPT, cfg: { stepRisk: STEP_RISK } });
	const d = await terminalOnly(s);
	assert.equal(d.allow, false);
	assert.match(d.reason, /approved-config-unverified/);
	const b = await setup(t, { script: SAFE_SCRIPT });
	fs.writeFileSync(path.join(b.root, "config", "deploy-gate.json"), "{");
	const d2 = await terminalOnly(b);
	assert.equal(d2.allow, false);
});

test("harden 17. instances that never use stepRisk keep the terminal path, with or without an approved config", async (t) => {
	const s = await setup(t, { stepRisk: null, script: SAFE_SCRIPT, cfg: {} });
	const d = await deployPlan.withGateConfig(approvedOptions(s.root), () => terminalOnly(s));
	assert.equal(d.allow, true, JSON.stringify(d));
	const bare = await setup(t, { stepRisk: null });
	assert.equal((await terminalOnly(bare)).allow, true);
	await assert.rejects(deployPlan.withGateConfig({ root: s.root, stepRisk: true }, () => null), /approved-config/);
});
