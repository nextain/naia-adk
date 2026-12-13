"use strict";
// Approval gate tests: reviewer-policy (tier-profile 단일 출처).
const { test, makeWorkspace, writeReviewProfile, path, fs, assert, deployPlan, createValidPlan, writePassingReviewReceipt, spawnSync, approvedRunner, sha256, writeGateConfig } = require("./approval-plan-fixtures.cjs");
const { writeFakeBins } = require("./plan-reviewer-bin-fixtures.cjs");

function fixtureModels(root) {
	return deployPlan.reviewModelsFor(root);
}

test("unapproved file profile drives the order; old fields and broken files fail closed", (t) => {
	const { root } = makeWorkspace(t);
	const configPath = path.join(root, ".claude/deploy/config.json");
	// 고정 fixture 순서 [muse, argon, codex, claude], 작성자 제외 앞 2명.
	assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["argon", "codex"]);
	assert.deepEqual(deployPlan.orderedReviewers("argon", root), ["muse", "codex"]);
	assert.deepEqual(deployPlan.orderedReviewers("codex", root), ["muse", "argon"]);
	fs.writeFileSync(configPath, JSON.stringify({ planReview: { reviewer: "codex", until: new Date(Date.now() + 60000).toISOString() } }));
	assert.throws(() => deployPlan.orderedReviewers("muse", root), /tier-profile/);
	fs.writeFileSync(configPath, JSON.stringify({ review_models: {} }));
	assert.throws(() => deployPlan.orderedReviewers("muse", root), /tier-profile/);
	fs.writeFileSync(configPath, "{");
	assert.throws(() => deployPlan.orderedReviewers("muse", root), /JSON/);
	fs.rmSync(configPath);
	assert.throws(() => deployPlan.orderedReviewers("muse", root), /review_profile/);
	// 양식은 id 모양만 본다. 의미 대조(프로파일 후보·옛 목록)는 기록 검증과 review 명령이 한다.
	assert.ok(!deployPlan.formProblems({ schema: "deploy-plan/v1", author_model: "codex" }).some(p => p.includes("author_model")));
	assert.ok(deployPlan.formProblems({ schema: "deploy-plan/v1", author_model: "gem ini" }).some(p => p.includes("author_model")));
});

test("profile receipt stays valid until the profile changes", (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	const { planSha } = writePassingReviewReceipt(root, planFile);
	const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, true);
	const profilePath = path.join(root, "config", "tier-profile.json");
	const doc = JSON.parse(fs.readFileSync(profilePath, "utf8"));
	doc.tiers["4"].candidates.find(c => c.id === "argon").model = "fixture-argon-model-2";
	fs.writeFileSync(profilePath, JSON.stringify(doc));
	assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, false, "resolved-model change invalidates the receipt");
});

test("same author and unregistered reviewer receipts are rejected", (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	const { planSha } = writePassingReviewReceipt(root, planFile);
	const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	const record = JSON.parse(fs.readFileSync(file));
	const models = fixtureModels(root);
	for (const model of [models.muse.model, "unregistered-model"]) {
		record.reviewers[0].model = model;
		record.reviewers[0].receipt.model = model;
		fs.writeFileSync(file, JSON.stringify(record));
		assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, false, model);
	}
});

test("an author's family under another id is still self review; unknown authors fail closed", async (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root, { author_model: "muse" });
	const profile = (candidates, review) => ({
		tiers: { "4": { purpose: "gate review", candidates } },
		worker_steps: { review: { tier: "4", candidates: review }, verification: { tier: "4", candidate: "muse" } },
	});
	const base = () => ([
		{ id: "muse", cli: "muse", family: "family-muse", model: "muse-replacement", effort: "xhigh" },
		{ id: "argon", cli: "agy", family: "family-agy", model: "fixture-argon-model", effort: "medium" },
	]);
	// 작성자와 같은 family를 다른 id(fable)가 쓰면 차례에서 빠지고, 손 기록은 자기 계열로 막힌다.
	writeReviewProfile(root, profile([...base(),
		{ id: "fable", cli: "codex", family: "family-muse", model: "fixture-fable-model", effort: "high" }], ["muse", "fable", "argon"]));
	assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["argon"]);
	const { planSha } = writePassingReviewReceipt(root, planFile);
	assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, true);
	const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	const forged = JSON.parse(fs.readFileSync(file, "utf8"));
	forged.reviewers[0].id = "fable";
	forged.reviewers[0].model = "fixture-fable-model";
	forged.reviewers[0].receipt.model = "fixture-fable-model";
	fs.writeFileSync(file, JSON.stringify(forged));
	const result = deployPlan.reviewProblems(gatesDir, planSha, root);
	assert.equal(result.ok, false, "same family under another id is self review");
	assert.ok(result.problems.some((p) => p.includes("작성자와 같은 계열이 리뷰함")), result.problems.join("; "));
	// 같은 모델을 두 id에 주면 프로파일 해석에서 막힌다(겹침).
	writeReviewProfile(root, profile([...base(),
		{ id: "fable", cli: "claude", family: "family-fable", model: "muse-replacement", effort: "xhigh" }], ["muse", "fable"]));
	assert.throws(() => fixtureModels(root), /겹침/);
	// 작성자를 프로파일에서 빼면 차례 기록 검증이 막힌다(프로파일 후보가 아님).
	writeReviewProfile(root, profile(base().filter(c => c.id !== "muse"), ["argon"]));
	const unknown = deployPlan.reviewProblems(gatesDir, planSha, root);
	assert.equal(unknown.ok, false, "omitting the author entry must fail closed");
	assert.ok(unknown.problems.some((p) => p.includes("프로파일 후보")), unknown.problems.join("; "));
});

test("fake codex reviewer runs through the complete review flow", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	// codex를 맨 앞에 두는 프로파일로 codex 경로를 탄다.
	const doc = JSON.parse(fs.readFileSync(path.join(root, "config", "tier-profile.json"), "utf8"));
	doc.worker_steps.review.candidates = ["codex", "muse", "argon", "claude"];
	fs.writeFileSync(path.join(root, "config", "tier-profile.json"), JSON.stringify(doc));
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const binDir = path.join(tmp, "bin"), fakeHome = path.join(tmp, "home");
	fs.mkdirSync(binDir); fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
	const bwrap = path.join(binDir, "bwrap"), codex = path.join(binDir, "fake-codex");
	fs.writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != "--" ] && [ "$#" -gt 0 ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
	const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "남은 지적: 0"].join("\n");
	fs.writeFileSync(codex, `#!/bin/sh\n[ "$1" = exec ] || exit 19\nfor arg do last="$arg"; done\n[ "$last" = - ] || exit 20\ncat >/dev/null\nprintf 'codex\\n'\ncat <<'REVIEW_EOF'\n${body}\nREVIEW_EOF\nprintf 'tokens used\\n'\n`, { mode: 0o755 });
	const run = spawnSync(process.execPath, [approvedRunner(root, tmp, planFile)], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_CODEX_BIN: codex, DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const record = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), "utf8"));
	assert.equal(record.reviewers[0].model, fixtureModels(root).codex.model);
	assert.equal(record.reviewers[0].receipt.isolation, "bwrap-ro-bind");
	assert.match(fs.readFileSync(path.join(gatesDir, record.reviewers[0].result), "utf8"), /review-run: .*\n$/);
});

test("reviewer selection follows the file profile; the approved profile overrides it", async (t) => {
	const pin = require("../lib/gate-config-pin.js");
	const { root } = makeWorkspace(t);
	const file = path.join(root, ".claude/deploy/config.json");
	const id = "123456789012345678", channel = "234567890123456789", message = "345678901234567890";
	const reorder = (first) => {
		const doc = JSON.parse(fs.readFileSync(path.join(root, "config", "tier-profile.json"), "utf8"));
		const rest = doc.worker_steps.review.candidates.filter(c => c !== first);
		doc.worker_steps.review.candidates = [first, ...rest];
		fs.writeFileSync(path.join(root, "config", "tier-profile.json"), JSON.stringify(doc));
	};
	assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["argon", "codex"]);
	reorder("codex");
	assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["codex", "argon"]);
	const code = pin.approvalCode(pin.snapshotGateConfig(root).hash);
	const run = (fn) => deployPlan.withGateConfig({
		root, approverId: id, token: "test-only", refs: [{ code, channelId: channel, messageId: message }],
		fetchImpl: async () => ({ ok: true, json: async () => ({ id: message, channel_id: channel, author: { id }, content: code }) }),
	}, fn);
	// 승인 맥락 안에서는 승인된 프로파일이 파일을 덮어쓴다.
	await run(() => assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["codex", "argon"]));
	reorder("muse");
	await run(() => assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["codex", "argon"]), "old approval does not approve changed content");
	void file;
});

test("approved profile reviewers bind the receipt and the judge verdict to the manifest", async (t) => {
	const pin = require("../lib/gate-config-pin.js");
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	const cfg = path.join(root, ".claude/deploy/config.json");
	const setEffort = (effort) => {
		const doc = JSON.parse(fs.readFileSync(path.join(root, "config", "tier-profile.json"), "utf8"));
		doc.tiers["4"].candidates.find(c => c.id === "muse").effort = effort;
		fs.writeFileSync(path.join(root, "config", "tier-profile.json"), JSON.stringify(doc));
	};
	const id = "123456789012345678", channel = "234567890123456789", message = "345678901234567890";
	let calls = 0;
	const approved = (fn) => {
		const code = pin.approvalCode(pin.snapshotGateConfig(root).hash);
		return deployPlan.withGateConfig({
			root, approverId: id, token: "test-only", refs: [{ code, channelId: channel, messageId: message }],
			fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ id: message, channel_id: channel, author: { id }, content: `approve ${code}`, timestamp: "2000-01-01T00:00:00.000Z" }) }; },
		}, fn);
	};
	assert.equal(pin.approvalCode("0".repeat(64)), "CFG-M2Q4VMRQV3", "formula uses standard base32 and the NUL separator");
	setEffort("high");
	const { planSha, manifestSha: defaultManifest } = writePassingReviewReceipt(root, planFile);
	const oldReceipt = JSON.parse(fs.readFileSync(file));
	const check = (receipt) => { fs.writeFileSync(file, JSON.stringify(receipt)); return deployPlan.reviewProblems(gatesDir, planSha, root); };
	assert.equal(check(oldReceipt).ok, true);
	const noEffort = structuredClone(oldReceipt); delete noEffort.reviewers[0].receipt.effort;
	assert.equal(check(noEffort).ok, false, "receipt.effort is required even for legacy records");
	await approved(async () => {
		assert.deepEqual(deployPlan.reviewModelsFor(root).muse.effort, "high");
		assert.equal(deployPlan.reviewInputManifest(planFile, root), defaultManifest, "same file content, same manifest");
		assert.equal(check(oldReceipt).ok, true);
		setEffort("xhigh");
		assert.notEqual(deployPlan.reviewInputManifest(planFile, root), defaultManifest);
		assert.equal(check(oldReceipt).ok, false, "previous receipt is invalid when the profile changes");
		writePassingReviewReceipt(root, planFile);
		const changed = JSON.parse(fs.readFileSync(file));
		assert.equal(check(changed).ok, true, "genuine new-profile receipt accepted");
	});
	setEffort("high");
	await approved(async () => assert.deepEqual(deployPlan.reviewModelsFor(root).muse.effort, "high"));
	const binDir = path.join(tmp, "bin"), fakeHome = path.join(tmp, "home"), argvFile = path.join(tmp, "judge-argv.txt");
	fs.mkdirSync(binDir, { recursive: true }); fs.mkdirSync(fakeHome, { recursive: true });
	const fakeMuse = path.join(binDir, "fake-muse"), evidence = path.join(tmp, "health.log");
	fs.writeFileSync(fakeMuse, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\nprintf '근거 요약\\nVERDICT: incident\\n'\n`, { mode: 0o755 });
	fs.writeFileSync(evidence, "500 Internal Server Error x5\n");
	const runner = approvedRunner(root, tmp, planFile, ["judge", planFile, "--evidence", evidence, "--executor-session", "exec-sess-1"]);
	const result = spawnSync(process.execPath, [runner], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, XDG_STATE_HOME: path.join(tmp, "xdg-state"), APPROVAL_PLAN_MUSE_BIN: fakeMuse, DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	const args = fs.readFileSync(argvFile, "utf8").trim().split("\n");
	assert.equal(args[args.indexOf("--model") + 1], "fixture-muse-model");
	assert.equal(args[args.indexOf("--reasoning-effort") + 1], "high");
	const checkVerdict = () => {
		const code = pin.approvalCode(pin.snapshotGateConfig(root).hash);
		return deployPlan.withGateConfig({
			root, approverId: id, token: "test-only", refs: [{ code, channelId: channel, messageId: message }],
			fetchImpl: async () => ({ ok: true, json: async () => ({ id: message, channel_id: channel, author: { id }, content: code }) }),
		}, () => deployPlan.incidentVerdict(gatesDir, planSha, "exec-sess-1", Date.now(), root));
	};
	assert.equal((await checkVerdict()).ok, true);
	setEffort("xhigh");
	assert.equal((await checkVerdict()).ok, false, "new effort invalidates the old verdict");
	assert.ok(calls >= 2, "approval reads use the mock fetch");
});

test("approved fable review invokes the Claude runner and accepts its receipt", async (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	writeReviewProfile(root, {
		tiers: {
			"4": {
				purpose: "gate review",
				candidates: [
					{ id: "fable", cli: "claude", family: "family-fable", model: "fixture-fable-model", effort: "high" },
					{ id: "muse", cli: "muse", family: "family-muse", model: "fixture-muse-model", effort: "xhigh" },
					{ id: "argon", cli: "agy", family: "family-agy", model: "fixture-argon-model", effort: "medium" },
				],
			},
		},
		worker_steps: {
			review: { tier: "4", candidates: ["fable", "muse", "argon"] },
			verification: { tier: "4", candidate: "muse" },
		},
	});
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const binDir = path.join(tmp, "bin"), fakeHome = path.join(tmp, "home"), argvFile = path.join(tmp, "claude-argv.txt"), envFile = path.join(tmp, "claude-env.txt");
	fs.mkdirSync(binDir, { recursive: true }); fs.mkdirSync(fakeHome, { recursive: true });
	fs.writeFileSync(path.join(binDir, "bwrap"), '#!/bin/sh\nwhile [ "$1" != "--" ] && [ "$#" -gt 0 ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
	const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0"].join("\n");
	const fakeClaude = path.join(binDir, "fake-claude");
	fs.writeFileSync(fakeClaude, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\nif [ "\${CLAUDE_CODE_EFFORT_LEVEL+x}" = x ]; then printf present > "${envFile}"; else printf absent > "${envFile}"; fi\ncat >/dev/null\ncat <<'REVIEW_EOF'\n${body}\nREVIEW_EOF\n`, { mode: 0o755 });
	const cli = path.join(root, ".agents/scripts/approval-plan.mjs");
	const runner = path.join(tmp, "run-approved.mjs");
	const pin = require("../lib/gate-config-pin.js");
	fs.writeFileSync(runner, `import {runApprovedApprovalPlan} from ${JSON.stringify(require("node:url").pathToFileURL(cli).href)};
` +
		`const {createRequire} = await import('node:module'); const req = createRequire(import.meta.url);
` +
		`const pin = req(${JSON.stringify(path.join(root, ".claude/hooks/lib/gate-config-pin.js"))});
` +
		`const root = ${JSON.stringify(root)}, plan = ${JSON.stringify(planFile)};
` +
		`const id='123456789012345678', channel='234567890123456789', message='345678901234567890';
` +
		`const code=pin.approvalCode(pin.snapshotGateConfig(root).hash);
` +
		`await runApprovedApprovalPlan({root, approverId:id, token:'test-only', refs:[{code,channelId:channel,messageId:message}], fetchImpl:async()=>({ok:true,json:async()=>({id:message,channel_id:channel,author:{id},content:code})})}, ['review',plan,'--author','muse']);
`);
	const result = spawnSync(process.execPath, [runner], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, XDG_STATE_HOME: path.join(tmp, "xdg-state"), PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_CLAUDE_BIN: fakeClaude, CLAUDE_CODE_EFFORT_LEVEL: "low", DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.deepEqual(fs.readFileSync(argvFile, "utf8").split("\n"), ["-p", "--model", "fixture-fable-model", "--effort", "high", "--setting-sources", "", ""]);
	assert.equal(fs.readFileSync(envFile, "utf8"), "absent");
	const receipt = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE)));
	assert.equal(receipt.reviewers[0].id, "fable");
	assert.equal(receipt.reviewers[0].receipt.effort, "high");
});

test("old fallback receipt cannot survive a profile reviewer change", async (t) => {
	const pin = require("../lib/gate-config-pin.js");
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	const cfg = path.join(root, ".claude/deploy/config.json"), file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	const planSha = sha256(fs.readFileSync(planFile));
	const promptSha = sha256(deployPlan.reviewPrompt(JSON.parse(fs.readFileSync(planFile)), planSha, root));
	const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0", ""].join("\n");
	const text = `${body}review-run: target_sha256=${planSha} prompt_sha256=${promptSha} stdout_sha256=${sha256(body)}\n`;
	fs.writeFileSync(path.join(gatesDir, "codex-fallback.md"), text);
	const now = new Date().toISOString();
	const models = fixtureModels(root);
	const oldManifest = deployPlan.reviewInputManifest(planFile, root);
	const stderrHash = sha256("429 rate limit");
	const receipt = {
		plan_sha256: planSha, plan: path.relative(root, planFile), author_model: "muse", prompt_sha256: promptSha,
		rotation: true, skipped: [{ id: "argon", model: models.argon.model, effort: models.argon.effort, reason: "limit", exit_code: 1, ended_at: now, stderr_sha256: stderrHash }], reviewedAt: now,
		reviewers: [{
			id: "codex", model: models.codex.model, effort: models.codex.effort, result: "codex-fallback.md", result_sha256: sha256(text), target_sha256: planSha,
			receipt: { model: models.codex.model, effort: models.codex.effort, started_at: now, ended_at: now, exit_code: 0, prompt_sha256: promptSha, stdout_sha256: sha256(body), input_manifest_sha256: oldManifest },
		}],
	};
	fs.writeFileSync(file, JSON.stringify(receipt));
	assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, true, "fallback receipt passes before change");
	const doc = JSON.parse(fs.readFileSync(path.join(root, "config", "tier-profile.json"), "utf8"));
	doc.tiers["4"].candidates.find(c => c.id === "argon").model = "fixture-argon-model-2";
	fs.writeFileSync(path.join(root, "config", "tier-profile.json"), JSON.stringify(doc));
	const code = pin.approvalCode(pin.snapshotGateConfig(root).hash);
	const id = "123456789012345678", channel = "234567890123456789", message = "345678901234567890";
	await deployPlan.withGateConfig({
		root, approverId: id, token: "test-only", refs: [{ code, channelId: channel, messageId: message }],
		fetchImpl: async () => ({ ok: true, json: async () => ({ id: message, channel_id: channel, author: { id }, content: code }) }),
	}, async () => {
		assert.notEqual(deployPlan.reviewInputManifest(planFile, root), oldManifest);
		const result = deployPlan.reviewProblems(gatesDir, planSha, root);
		assert.equal(result.ok, false, "old fallback receipt rejected after profile change");
		assert.ok(result.problems.some((p) => p.includes("input manifest")), result.problems.join("; "));
	});
	void cfg;
});

test("review gate enforces reviewer identity, count and effort", (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	const models = fixtureModels(root);
	for (const reviewer of ["argon", "codex"]) {
		const { planSha } = writePassingReviewReceipt(root, planFile, reviewer === "argon" ? { reviewer } : { reviewer, skipped: ["argon"] });
		const valid = JSON.parse(fs.readFileSync(file));
		const check = (record, expected, label) => { fs.writeFileSync(file, JSON.stringify(record)); const result = deployPlan.reviewProblems(gatesDir, planSha, root); assert.equal(result.ok, expected, `${label}: ${result.problems.join('; ')}`); };
		check(valid, true, reviewer);
		const other = reviewer === "argon" ? "codex" : "argon";
		for (const [label, change] of [
			["zero", r => { r.reviewers = []; }],
			["two", r => { r.reviewers.push(structuredClone(r.reviewers[0])); }],
			["model", r => { r.reviewers[0].model = models.muse.model; r.reviewers[0].receipt.model = r.reviewers[0].model; }],
			["legacy", r => { r.reviewers[0].model = deployPlan.LEGACY_REVIEWERS.argon.model; r.reviewers[0].receipt.model = r.reviewers[0].model; }],
			["id mismatch", r => { r.reviewers[0].id = other; }],
			["effort", r => { r.reviewers[0].effort = "wrong"; }],
		]) { const rec = structuredClone(valid); change(rec); check(rec, false, `${reviewer} ${label}`); }
	}
});

test("legacy authors still require their two distinct reviewers", (t) => {
	const backdatePlan = (planFile, at) => {
		const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
		plan.createdAt = new Date(at).toISOString();
		fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
	};
	for (const author of ["sol", "argon"]) {
		const { root } = makeWorkspace(t);
		const { planFile, gatesDir } = createValidPlan(root, { author_model: author });
		const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
		const ids = deployPlan.legacyReviewerIdsFor(author, root);
		assert.deepEqual(ids, author === "sol" ? ["muse", "argon"] : ["sol", "muse"]);
		// 옛 계획으로 되돌려야 옛 고정본 경로로 읽힌다.
		const legacyAt = Date.parse(deployPlan.LEGACY_REVIEW_CUTOFF) - 120_000;
		backdatePlan(planFile, legacyAt - 60_000);
		const entries = [];
		let planSha;
		for (const reviewer of ids) {
			({ planSha } = writePassingReviewReceipt(root, planFile, { reviewer, legacy: true, bodyMarker: ` ${reviewer}` }));
			entries.push(JSON.parse(fs.readFileSync(file)).reviewers[0]);
		}
		const record = JSON.parse(fs.readFileSync(file)); record.reviewers = entries;
		fs.writeFileSync(file, JSON.stringify(record));
		let result = deployPlan.reviewProblems(gatesDir, planSha, root);
		assert.equal(result.ok, true, `${author}: ${result.problems.join('; ')}`);
		record.reviewers.pop(); fs.writeFileSync(file, JSON.stringify(record));
		result = deployPlan.reviewProblems(gatesDir, planSha, root);
		assert.equal(result.ok, false, author);
		// 새 날짜 계획의 옛 모양 기록은 막힌다.
		const { root: root2 } = makeWorkspace(t);
		const fresh = createValidPlan(root2, { author_model: author });
		writePassingReviewReceipt(root2, fresh.planFile, { reviewer: ids[0], legacy: true });
		const freshResult = deployPlan.reviewProblems(fresh.gatesDir, sha256(fs.readFileSync(fresh.planFile)), root2);
		assert.equal(freshResult.ok, false, `${author} new plan with legacy receipt`);
	}
});

test("codex reviewer refuses to run without bwrap outside recovery mode", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile } = createValidPlan(root);
	const doc = JSON.parse(fs.readFileSync(path.join(root, "config", "tier-profile.json"), "utf8"));
	doc.worker_steps.review.candidates = ["codex", "muse", "argon", "claude"];
	fs.writeFileSync(path.join(root, "config", "tier-profile.json"), JSON.stringify(doc));
	assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
	const binDir = path.join(tmp, "bin"), fakeHome = path.join(tmp, "home"), marker = path.join(tmp, "ran"), codex = path.join(binDir, "fake-codex");
	fs.mkdirSync(binDir); fs.mkdirSync(fakeHome);
	fs.symlinkSync(process.platform === "win32" ? "git.exe" : "/usr/bin/git", path.join(binDir, "git"));
	fs.writeFileSync(codex, `#!/bin/sh\n : > "${marker}"\nexit 0\n`, { mode: 0o755 });
	const run = spawnSync(process.execPath, [approvedRunner(root, tmp, planFile)], { cwd: root, encoding: "utf8", timeout: 30000, env: { ...process.env, HOME: fakeHome, PATH: binDir, APPROVAL_PLAN_CODEX_BIN: codex, DEPLOY_APPROVAL_STATE_DIR: stateDir } });
	assert.notEqual(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.match(`${run.stdout}\n${run.stderr}`, /sandbox-prepare/);
	assert.equal(fs.existsSync(marker), false);
});

test("위험 수용: security FAIL 하나만, 결정 글·같은 값·끝나는 날이 맞을 때만 리뷰 관문을 지남", (t) => {
	const goodRa = () => ({ criterion: "security", accepted_by: "approver", decision_url: "https://discord.com/channels/1/2/3", same_value_as: "앞 판 번들 같은 지문 0123456789ab", no_new_exposure: true, expires_at: new Date(Date.now() + 86400000).toISOString(), reason: "이미 공개된 같은 시연 값, 새 노출 없음" });
	const secLine = ["1. [차단: security] 공개 번들에 시연 값"];
	const cases = [
		{ desc: "맞는 위험 수용 + security FAIL 만", ra: goodRa(), fail: ["security"], open: 1, extra: secLine, pass: true },
		{ desc: "위험 수용 + correctness 도 FAIL", ra: goodRa(), fail: ["security", "correctness"], open: 1, extra: secLine, pass: false },
		{ desc: "위험 수용 + security 차단 지적 두 건(두 번째 새 비밀)", ra: goodRa(), fail: ["security"], open: 2, extra: [...secLine, "2. [차단: security] 새 열쇠가 번들에 들어감"], pass: false },
		{ desc: "위험 수용 + security 차단 지적 두 건, 남은 지적 1로 적음", ra: goodRa(), fail: ["security"], open: 1, extra: [...secLine, "2. [차단: security] 새 열쇠가 번들에 들어감"], pass: false },
		{ desc: "위험 수용 + security 아닌 차단 지적", ra: goodRa(), fail: ["security"], open: 2, extra: [...secLine, "2. [차단: 불일치] 명령이 다름"], pass: false },
		{ desc: "결정 글 주소 없음", ra: { ...goodRa(), decision_url: "" }, fail: ["security"], open: 1, extra: secLine, pass: false },
		{ desc: "새 노출", ra: { ...goodRa(), no_new_exposure: false }, fail: ["security"], open: 1, extra: secLine, pass: false },
		{ desc: "다른 기준 수용", ra: { ...goodRa(), criterion: "rollback" }, fail: ["rollback"], open: 0, extra: [], pass: false },
		{ desc: "끝나는 날 8일 뒤", ra: { ...goodRa(), expires_at: new Date(Date.now() + 8 * 86400000).toISOString() }, fail: ["security"], open: 1, extra: secLine, pass: false },
		{ desc: "끝나는 날 지남", ra: { ...goodRa(), expires_at: new Date(Date.now() - 1000).toISOString() }, fail: ["security"], open: 1, extra: secLine, pass: false, createdAt: new Date(Date.now() - 3600000).toISOString() },
		{ desc: "위험 수용 없음", ra: undefined, fail: ["security"], open: 1, extra: secLine, pass: false },
	];
	for (const c of cases) {
		const { root } = makeWorkspace(t);
		writeGateConfig(root);
		const overrides = {};
		if (c.ra) overrides.risk_acceptance = c.ra;
		if (c.createdAt) overrides.createdAt = c.createdAt;
		const { planFile, gatesDir } = createValidPlan(root, overrides);
		const { planSha } = writePassingReviewReceipt(root, planFile, { fail: c.fail, open: c.open, extra: c.extra });
		const review = deployPlan.reviewProblems(gatesDir, planSha, root);
		assert.equal(review.ok, c.pass, `${c.desc}: ${review.problems.join(" / ")}`);
	}
});

test("리뷰어 선택 코드에 이름·모델 상수가 없음(옛 고정본·이전 안내 제외)", () => {
	const libDir = path.join(__dirname, "..", "lib");
	const scriptsDir = path.join(__dirname, "..", "..", "..", ".agents", "scripts");
	const offenders = [];
	const walk = (dir) => {
		for (const name of fs.readdirSync(dir)) {
			const full = path.join(dir, name);
			const st = fs.statSync(full);
			if (st.isDirectory()) { walk(full); continue; }
			if (!/\.(js|cjs|mjs|json)$/.test(name)) continue;
			if (name === "deploy-plan-legacy-reviewers.json") continue; // 옛 영수증 읽기 전용 고정본
			const lines = fs.readFileSync(full, "utf8").split("\n");
			lines.forEach((line, i) => {
				const code = line.trim();
				if (!code || code.startsWith("//") || code.startsWith("*")) return; // 설명 주석 제외
				if (/옮겼습니다/.test(line)) return; // 옛 칸 제거 이전 안내
				if (/\b(REVIEW_MODELS|AUTHOR_MODELS|AUTHOR_IDS|DEFAULT_RUNNERS|ROTATION)\b/.test(line)) offenders.push(`${full}:${i + 1}: ${code}`);
				if (/gpt-\d|gemini-[a-z]|muse-spark/i.test(line)) offenders.push(`${full}:${i + 1}: ${code}`);
			});
		}
	};
	walk(libDir);
	walk(scriptsDir);
	assert.deepEqual(offenders, []);
});

test("tier-profile 예시의 review·verification 칸 모양이 실제로 풀린다", () => {
	const doc = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "..", "config", "tier-profile.example.json"), "utf8"));
	// 자리표시자만 실제 값으로 채우면(공개 저장소라 예시에는 값을 넣지 않음) 풀려야 한다.
	const filled = JSON.parse(JSON.stringify(doc)
		.replace(/<CLI_1>/g, "muse").replace(/<CLI_2>/g, "agy")
		.replace(/<FAMILY_1>/g, "f1").replace(/<FAMILY_2>/g, "f2")
		.replace(/<TIER2_MODEL_1>/g, "m2").replace(/<TIER2_MODEL_2>/g, "m2b").replace(/<TIER4_MODEL_1>/g, "m4")
		.replace(/<EFFORT>/g, "high"));
	const reviewers = deployPlan.reviewersFromProfileDoc(filled, "example");
	assert.deepEqual(Object.keys(reviewers), ["reviewer"]);
	const verdict = deployPlan.verificationFromProfileDoc(filled, "example");
	assert.equal(verdict.runner, "muse");
});

function apiKeyProfile(extra) {
	return {
		tiers: {
			"4": {
				purpose: "gate review",
				candidates: [
					{ id: "fable", cli: "claude", family: "family-fable", model: "fixture-fable-model", effort: "high", ...extra },
					{ id: "muse", cli: "muse", family: "family-muse", model: "fixture-muse-model", effort: "xhigh" },
					{ id: "argon", cli: "agy", family: "family-agy", model: "fixture-argon-model", effort: "medium" },
				],
			},
		},
		worker_steps: {
			review: { tier: "4", candidates: ["fable", "muse", "argon"] },
			verification: { tier: "4", candidate: "muse" },
		},
	};
}

test("프로파일 api_key_file 은 리뷰어 칸에 그대로 실리고, 없으면 칸이 없다", (t) => {
	const { root } = makeWorkspace(t);
	writeReviewProfile(root, apiKeyProfile({ api_key_file: "~/.config/claude-api/key" }));
	const models = deployPlan.reviewModelsFor(root);
	assert.equal(models.fable.api_key_file, "~/.config/claude-api/key");
	assert.ok(!("api_key_file" in models.muse));
	assert.equal(deployPlan.validateReviewModelEntry("fable", { model: "m", effort: "high", runner: "claude", api_key_file: "/k" }).api_key_file, "/k");
	writeReviewProfile(root, apiKeyProfile({}));
	assert.ok(!("api_key_file" in deployPlan.reviewModelsFor(root).fable));
	assert.ok(!("api_key_file" in deployPlan.validateReviewModelEntry("fable", { model: "m", effort: "high", runner: "claude" })));
});

test("api_key_file 이 빈 문자열·제어 문자·문자열 아님이면 막힌다", (t) => {
	for (const bad of ["", "/a\nb", "/a\x00b", "/a\x7fb", 7, null]) {
		assert.throws(() => deployPlan.validateReviewModelEntry("fable", { model: "m", effort: "high", runner: "claude", api_key_file: bad }), /api_key_file/);
	}
	const { root } = makeWorkspace(t);
	writeReviewProfile(root, apiKeyProfile({ api_key_file: "" }));
	assert.throws(() => deployPlan.reviewModelsFor(root), /api_key_file/);
});

test("api_key_file 은 기록 정규형(canonical)에 들어가지 않는다", () => {
	const base = { fable: deployPlan.validateReviewModelEntry("fable", { model: "m", effort: "high", runner: "claude" }) };
	const keyed = { fable: deployPlan.validateReviewModelEntry("fable", { model: "m", effort: "high", runner: "claude", api_key_file: "~/.config/claude-api/key" }) };
	assert.deepEqual(deployPlan.canonicalReviewModels(keyed), deployPlan.canonicalReviewModels(base));
	assert.equal(JSON.stringify(deployPlan.canonicalReviewModels(keyed)).includes("api_key_file"), false);
});

test("빈 출력 리뷰어는 폴백 재시도 없이 review_status=unreviewed 로 기록하고 exit 0 + 경고로 끝낸다 (DESIGN-v3 §6.2)", (t) => {
	// 빈 출력 판별은 공유 함수로만 본다(판별식 문자열 중복 금지).
	assert.equal(deployPlan.isEmptyReview(""), true);
	assert.equal(deployPlan.isEmptyReview("   \n  "), true);
	assert.equal(deployPlan.isEmptyReview(undefined), true);
	assert.equal(deployPlan.isEmptyReview("판정: PASS"), false);
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	// 첫 후보 argon(agy)이 exit 0·빈 stdout으로 끝나면 두 번째 후보를 재시도하지 않고 unreviewed 로 기록한다.
	const { binDir, fakeHome, marker } = writeFakeBins(tmp, { argonBody: "", argonStderr: "", argonStatus: 0, withMarker: true });
	const run = spawnSync(process.execPath, [path.join(root, ".agents/scripts/approval-plan.mjs"), "review", planFile, "--author", "muse"], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_ARGON_BIN: path.join(binDir, "fake-agy"), APPROVAL_PLAN_CODEX_BIN: path.join(binDir, "fake-codex"), DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.equal(fs.existsSync(marker), false, "폴백 리뷰어를 재시도하면 안 됨 (0 fallback retries)");
	assert.match(`${run.stdout}\n${run.stderr}`, /review_status=unreviewed/);
	const record = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), "utf8"));
	assert.equal(record.review_status, "unreviewed");
	assert.equal(record.skipped.length, 1);
	assert.equal(record.skipped[0].id, "argon");
	assert.equal(record.skipped[0].reason, "empty");
	assert.equal(record.skipped[0].exit_code, 0);
	assert.equal(record.skipped[0].stdout_sha256, sha256(""));
	assert.match(record.skipped[0].stderr_sha256, /^[a-f0-9]{64}$/i);
	assert.equal(record.reviewers.length, 0);
});

test("차례 기록 검증: empty skipped 는 빈 출력 해시일 때만 받고 reason·limit 규칙을 지킨다", (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
	// writePassingReviewReceipt 가 적는 limit skipped 를 empty 모양으로 고쳐 쓴다.
	const { planSha } = writePassingReviewReceipt(root, planFile, { reviewer: "codex", skipped: ["argon"] });
	const valid = JSON.parse(fs.readFileSync(file, "utf8"));
	valid.skipped[0].reason = "empty";
	valid.skipped[0].exit_code = 0;
	valid.skipped[0].stdout_sha256 = sha256("");
	const check = (record, expected, label) => { fs.writeFileSync(file, JSON.stringify(record)); const result = deployPlan.reviewProblems(gatesDir, planSha, root); assert.equal(result.ok, expected, `${label}: ${result.problems.join("; ")}`); };
	check(valid, true, "empty + exit 0 + 빈 출력 해시");
	const badHash = structuredClone(valid); badHash.skipped[0].stdout_sha256 = sha256("x");
	check(badHash, false, "empty 인데 stdout_sha256 이 빈 문자열 해시가 아님");
	const noHash = structuredClone(valid); delete noHash.skipped[0].stdout_sha256;
	check(noHash, false, "empty 인데 stdout_sha256 없음");
	const badReason = structuredClone(valid); badReason.skipped[0].reason = "other";
	check(badReason, false, "다른 reason");
	const limitZero = structuredClone(valid); limitZero.skipped[0].reason = "limit"; delete limitZero.skipped[0].stdout_sha256;
	check(limitZero, false, "limit 인데 exit_code 0");
});

test("판정 있는 FAIL 본문에서는 다음 후보로 넘어가지 않는다", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const failBody = ["판정: FAIL", ...deployPlan.CRITERIA.map(([id]) => `${id}: FAIL`), "참고 지적: 0", "남은 지적: 1"].join("\n");
	const { binDir, fakeHome, marker } = writeFakeBins(tmp, { argonBody: failBody, argonStderr: "", argonStatus: 0, withMarker: true });
	const run = spawnSync(process.execPath, [path.join(root, ".agents/scripts/approval-plan.mjs"), "review", planFile, "--author", "muse"], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_ARGON_BIN: path.join(binDir, "fake-agy"), APPROVAL_PLAN_CODEX_BIN: path.join(binDir, "fake-codex"), DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.notEqual(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.equal(fs.existsSync(marker), false, "다음 차례 리뷰어를 실행하면 안 됨");
	const record = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), "utf8"));
	assert.equal(record.rotation, true);
	assert.deepEqual(record.skipped, []);
	assert.equal(record.reviewers.length, 1);
	assert.equal(record.reviewers[0].id, "argon");
});

test("api_key_file 이 있는 claude 리뷰어는 키 파일을 ANTHROPIC_API_KEY 로 넘기고 OAuth 토큰을 뺀다", async (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	writeReviewProfile(root, apiKeyProfile({ api_key_file: "~/.config/claude-api/key" }));
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const binDir = path.join(tmp, "bin"), fakeHome = path.join(tmp, "home"), envFile = path.join(tmp, "claude-env.txt");
	fs.mkdirSync(binDir, { recursive: true }); fs.mkdirSync(path.join(fakeHome, ".config/claude-api"), { recursive: true });
	fs.writeFileSync(path.join(fakeHome, ".config/claude-api/key"), "fixture-not-a-real-key\n", { mode: 0o600 });
	fs.writeFileSync(path.join(binDir, "bwrap"), '#!/bin/sh\nwhile [ "$1" != "--" ] && [ "$#" -gt 0 ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
	const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0"].join("\n");
	const fakeClaude = path.join(binDir, "fake-claude");
	fs.writeFileSync(fakeClaude, `#!/bin/sh\nif [ "\${ANTHROPIC_API_KEY}" = fixture-not-a-real-key ]; then k=key-match; else k=key-mismatch; fi\nif [ "\${CLAUDE_CODE_OAUTH_TOKEN+x}" = x ]; then o=oauth-present; else o=oauth-absent; fi\nprintf '%s %s' "$k" "$o" > "${envFile}"\ncat >/dev/null\ncat <<'REVIEW_EOF'\n${body}\nREVIEW_EOF\n`, { mode: 0o755 });
	const cli = path.join(root, ".agents/scripts/approval-plan.mjs");
	const runner = path.join(tmp, "run-approved.mjs");
	fs.writeFileSync(runner, `import {runApprovedApprovalPlan} from ${JSON.stringify(require("node:url").pathToFileURL(cli).href)};
` +
		`const {createRequire} = await import('node:module'); const req = createRequire(import.meta.url);
` +
		`const pin = req(${JSON.stringify(path.join(root, ".claude/hooks/lib/gate-config-pin.js"))});
` +
		`const root = ${JSON.stringify(root)}, plan = ${JSON.stringify(planFile)};
` +
		`const id='123456789012345678', channel='234567890123456789', message='345678901234567890';
` +
		`const code=pin.approvalCode(pin.snapshotGateConfig(root).hash);
` +
		`await runApprovedApprovalPlan({root, approverId:id, token:'test-only', refs:[{code,channelId:channel,messageId:message}], fetchImpl:async()=>({ok:true,json:async()=>({id:message,channel_id:channel,author:{id},content:code})})}, ['review',plan,'--author','muse']);
`);
	const result = spawnSync(process.execPath, [runner], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, XDG_STATE_HOME: path.join(tmp, "xdg-state"), PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_CLAUDE_BIN: fakeClaude, CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", ANTHROPIC_API_KEY: "", DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
	assert.equal(fs.readFileSync(envFile, "utf8"), "key-match oauth-absent");
	const receipt = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE)));
	assert.equal(receipt.reviewers[0].id, "fable");
	assert.equal(JSON.stringify(receipt).includes("fixture-not-a-real-key"), false);
});
