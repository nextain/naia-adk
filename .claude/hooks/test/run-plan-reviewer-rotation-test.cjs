"use strict";
// 차례 리뷰어(rotation) 관문 시험: 작성자 다음 모델이 먼저 리뷰하고, 한도 실패·빈 출력 때 넘어간다.
// 실행: node .claude/hooks/test/run-plan-reviewer-rotation-test.cjs (CI 에도 등록됨)
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const deployPlan = require("../lib/deploy-plan.js");
const {writeFakeBins}=require("./plan-reviewer-bin-fixtures.cjs");
const {writeReviewProfile}=require("./approval-plan-fixtures.cjs");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function makeWorkspace(t) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plan-reviewer-rotation-test-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const root = path.join(tmp, "workspace");
	const stateDir = path.join(tmp, "state");
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	fs.mkdirSync(stateDir, { recursive: true });
	writeReviewProfile(root);
	for (const rel of deployPlan.REVIEW_EXECUTOR_FILES) {
		const src = path.join(REPO_ROOT, rel);
		const dst = path.join(root, rel);
		fs.mkdirSync(path.dirname(dst), { recursive: true });
		fs.copyFileSync(src, dst);
	}
	return { tmp, root, stateDir };
}

async function withMockApproval(root, fn) {
 const pin = require("../lib/gate-config-pin.js");
 const code = pin.approvalCode(pin.snapshotGateConfig(root).hash);
 const id = "123456789012345678", channel = "234567890123456789", message = "345678901234567890";
 return deployPlan.withGateConfig({root, approverId: id, token: "test-only", refs: [{code, channelId: channel, messageId: message}],
  fetchImpl: async () => ({ok: true, json: async () => ({id: message, channel_id: channel, author: {id}, content: code})})}, fn);
}

function createValidPlan(root, overrides = {}) {
	const gatesDir = path.join(root, ".agents", "progress", "sample-work", "gates");
	fs.mkdirSync(gatesDir, { recursive: true });
	const scriptRel = "scripts/rollout.sh";
	const scriptAbs = path.join(root, scriptRel);
	fs.mkdirSync(path.dirname(scriptAbs), { recursive: true });
	if (!fs.existsSync(scriptAbs)) {
		fs.writeFileSync(scriptAbs, "#!/usr/bin/env bash\naz containerapp update -n sample-web-prod -g sample-rg --image sample/web:v1\n");
	}
	const scriptSha = sha256(fs.readFileSync(scriptAbs));
	const plan = {
		schema: "deploy-plan/v1",
		author_model: "muse",
		approval_mode: "preapprove_steps",
		planId: "sample-web-rollout-01",
		createdAt: new Date().toISOString(),
		services: ["azure:containerapp:sample-web-prod"],
		what_why: "샘플 웹 서비스를 v1 이미지로 갱신하여 기능 개선을 반영합니다.",
		architecture_fit: {
			original_request: "샘플 웹 서비스 v1 갱신을 공통 배포 승인 차례 리뷰 절차로 진행 요청",
			parent_structure: "naia-adk 승인 계획 게이트 및 모델 차례 적대 리뷰 계층",
			acceptance_rationale: "기존 승인 계획 게이트와 ROTATION 리뷰 계층을 그대로 확장하며 일회성 우회를 두지 않음",
		},
		changes: ["컨테이너 이미지 sample/web:v1 반영"],
		scenario: [
			{
				id: "s1",
				title: "v1 이미지 배포",
				commands: [`bash ${scriptRel} prod`],
				files: { [scriptRel]: scriptSha },
				success_check: "헬스체크 200 응답 확인",
				on_failure: "r1 단계로 이전 리비전을 즉시 활성화하고 보고",
			},
			{
				id: "r1",
				branch: "rollback",
				title: "이전 리비전으로 복귀",
				commands: ["az containerapp revision activate -n sample-web-prod -g sample-rg --revision sample-web-prod--prev"],
				success_check: "이전 리비전 트래픽 100% 및 헬스 200 확인",
				on_failure: "트래픽 차단 후 즉시 운영팀에 보고",
			},
		],
		risks: {
			items: ["신규 리비전 기동 지연 가능성"],
			worst_case: "신규 리비전 응답 실패로 최대 2분간 오류 발생",
		},
		irreversible: ["없음: 컨테이너 이미지 교체만 수행하며 스키마 변경 없음"],
		disconnect_safety: "터미널이 끊겨도 az containerapp revision list 로 상태를 확인하고 r1 명령으로 수동 복귀 가능",
		rerun_safety: {
			lock: "동일 리비전 이름 고정으로 중복 실행 방지",
			run_dir: ".agents/progress/sample-work 고유 폴더 사용",
			no_latest_pick: "명시적 이미지 태그 sample/web:v1 지정",
		},
		success_verification: "운영 헬스 엔드포인트 200 및 주요 화면 응답 확인",
		rollback: {
			method: "r1 단계의 az containerapp revision activate 명령으로 이전 리비전 복귀",
			duration: "1분",
			step_ids: ["r1"],
		},
		residual_risks: ["전환 순간 열린 연결 일부 재시도 발생 가능"],
		incident: {
			criteria: ["5xx 응답 비율 5% 초과 또는 헬스체크 3회 연속 실패"],
			actions: [],
		},
		...overrides,
	};
	const planFile = path.join(gatesDir, "deploy-plan.json");
	fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
	return { planFile, gatesDir, plan };
}

// 차례 기록(rotation:true) 영수증을 손으로 적는다. 리뷰어 1명만 둔다.
function writeRotationReceipt(root, planFile, reviewer, extra = {}) {
	const gatesDir = path.dirname(planFile);
	const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
	const planSha = sha256(fs.readFileSync(planFile));
	const prompt = deployPlan.reviewPrompt(plan, planSha, root);
	const promptSha = sha256(prompt);
	const manifestSha = deployPlan.reviewInputManifest(planFile, root);
	const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0", ""].join("\n");
	const stdoutSha = sha256(body);
	const finalText = `${body}review-run: target_sha256=${planSha} prompt_sha256=${promptSha} stdout_sha256=${stdoutSha}\n`;
	const resultRel = `deploy-plan-review-${reviewer}.md`;
	fs.writeFileSync(path.join(gatesDir, resultRel), finalText);
	const endedAt = new Date().toISOString();
	const reviewerCfg = deployPlan.reviewModelsFor(root)[reviewer];
	const record = {
		plan_sha256: planSha,
		plan: path.relative(root, planFile),
		author_model: plan.author_model,
		prompt_sha256: promptSha,
		rotation: true,
		skipped: [],
		reviewers: [
			{
				id: reviewer,
				model: reviewerCfg.model,
				effort: reviewerCfg.effort,
				result: resultRel,
				result_sha256: sha256(finalText),
				target_sha256: planSha,
				receipt: {
					model: reviewerCfg.model,
					effort: reviewerCfg.effort,
					started_at: new Date(Date.now() - 2000).toISOString(),
					ended_at: endedAt,
					exit_code: 0,
					prompt_sha256: promptSha,
					stdout_sha256: stdoutSha,
					input_manifest_sha256: manifestSha,
					isolation: "snapshot-only",
				},
			},
		],
		// review 는 차례를 고른 뒤 리뷰어를 띄우므로 reviewedAt 은 영수증 시작보다 앞선다
		reviewedAt: new Date(Date.now() - 3000).toISOString(),
		...extra,
	};
	fs.writeFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), JSON.stringify(record, null, 2));
	return { planSha, promptSha, manifestSha };
}

test("대상 교체 전후 동일한 리뷰 본문과 영수증, 변조는 차단", (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir, plan } = createValidPlan(root);
	const live = path.join(root, "scripts/rollout.sh");
	const before = fs.readFileSync(live);
	const after = Buffer.from("#!/bin/sh\necho replacement\n");
	fs.writeFileSync(path.join(root, "scripts/before.sh"), before);
	fs.writeFileSync(path.join(root, "scripts/after.sh"), after);
	plan.file_pins = { rule: "legacy description", targets: [{ path: "scripts/rollout.sh", role: "target", before: sha256(before), after: sha256(after), before_source: "scripts/before.sh", after_source: "scripts/after.sh" }] };
	fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
	const receipt = writeRotationReceipt(root, planFile, "argon");
	const prompt = deployPlan.reviewPrompt(plan, receipt.planSha, root);
	assert.match(prompt, /replacement/);
	assert.ok(prompt.includes(before.toString()));
	const check = () => deployPlan.reviewProblems(gatesDir, receipt.planSha, root).ok;
	assert.equal(check(), true);
	fs.writeFileSync(live, after);
	assert.equal(deployPlan.reviewPrompt(plan, receipt.planSha, root), prompt);
	assert.equal(deployPlan.reviewInputManifest(planFile, root), receipt.manifestSha);
	assert.equal(check(), true);
	fs.writeFileSync(live, "third");
	assert.equal(check(), false);
	fs.writeFileSync(live, before);
	fs.writeFileSync(path.join(root, "scripts/after.sh"), "tampered");
	assert.equal(check(), false);
	fs.writeFileSync(path.join(root, "scripts/after.sh"), after);
	delete plan.file_pins.targets;
	fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
	fs.writeFileSync(live, after);
	assert.ok(deployPlan.pinnedFileProblems(plan, root).length);
});

test("차례: 프로파일 순서대로, 작성자 계열 제외 앞 2명", (t) => {
	const { root } = makeWorkspace(t);
	// 고정 fixture 순서 [muse, argon, codex, claude], 작성자 제외 앞 2명.
	assert.deepEqual(deployPlan.rotationOrder("muse", root), ["argon", "codex"]);
	assert.deepEqual(deployPlan.rotationOrder("argon", root), ["muse", "codex"]);
	assert.deepEqual(deployPlan.rotationOrder("codex", root), ["muse", "argon"]);
	assert.deepEqual(deployPlan.rotationOrder("claude", root), ["muse", "argon"]);
	assert.deepEqual(deployPlan.orderedReviewers("muse", root), ["argon", "codex"]);
	assert.deepEqual(deployPlan.orderedReviewers("argon", root), ["muse", "codex"]);
	assert.deepEqual(deployPlan.orderedReviewers("codex", root), ["muse", "argon"]);
	// 작성자 자신은 절대 리뷰하지 않는다
	for (const author of ["muse", "argon", "codex", "claude", "sol"]) {
		assert.ok(!deployPlan.orderedReviewers(author, root).includes(author), author);
	}
});

test("프로파일 순서가 차례를 정한다; 옛 칸·깨진 설정은 fail closed", async (t) => {
 const {root} = makeWorkspace(t);
 const file = path.join(root, ".claude/deploy/config.json");
 const profileFile = path.join(root, "config", "tier-profile.json");
 const reorder = (first) => {
  const doc = JSON.parse(fs.readFileSync(profileFile, "utf8"));
  const rest = doc.worker_steps.review.candidates.filter((c) => c !== first);
  doc.worker_steps.review.candidates = [first, ...rest];
  fs.writeFileSync(profileFile, JSON.stringify(doc));
 };
 const check = async (author = "muse") => withMockApproval(root, () => deployPlan.orderedReviewers(author, root));
 assert.deepEqual(await check(), ["argon", "codex"]);
 reorder("codex");
 assert.deepEqual(await check(), ["codex", "argon"]);
 assert.deepEqual(await check("argon"), ["codex", "muse"]);
 reorder("muse");
 // 옛 칸이 있으면 마이그레이션 오류로 막힌다(승인 맥락 안에서도).
 fs.writeFileSync(file, JSON.stringify({review_models: {}}));
 await assert.rejects(check(), /tier-profile/);
 fs.writeFileSync(file, JSON.stringify({planReview: {reviewer: "codex"}}));
 await assert.rejects(check(), /tier-profile/);
 fs.writeFileSync(file, "{");
 await assert.rejects(check(), /JSON/);
 fs.rmSync(file);
 assert.throws(() => deployPlan.orderedReviewers("muse", root), /review_profile/);
});

test("한도 판별식: 종료 코드가 0이 아니고 한도 문구일 때만 참", () => {
	assert.equal(deployPlan.isLimitFailure(1, "Error: rate limit exceeded"), true);
	assert.equal(deployPlan.isLimitFailure(1, "quota exceeded for project"), true);
	assert.equal(deployPlan.isLimitFailure(1, "429 too many requests"), true);
	assert.equal(deployPlan.isLimitFailure(1, "RESOURCE_EXHAUSTED: try again"), true);
	assert.equal(deployPlan.isLimitFailure(1, "AGY_ERROR: {\"status\":\"RESOURCE_EXHAUSTED\",\"error_code\":429}"), true);
	assert.equal(deployPlan.isLimitFailure(1, "usage limit reached"), true);
	assert.equal(deployPlan.isLimitFailure(1, "usage limit exceeded"), true);
	assert.equal(deployPlan.isLimitFailure(1, "request hit rate limit, retry later"), true);
	assert.equal(deployPlan.isLimitFailure(1, "429 rate limit"), true);
	assert.equal(deployPlan.isLimitFailure(1, 'API Error: 429 {"type":"rate_limit_error"}'), true);
	assert.equal(deployPlan.isLimitFailure(1, "You have hit your limit"), true);
	assert.equal(deployPlan.isLimitFailure(1, "Credit balance is too low"), true);
	assert.equal(deployPlan.isLimitFailure(1, "BILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED"), true);
	assert.equal(deployPlan.isLimitFailure(0, "rate limit exceeded"), false);
	assert.equal(deployPlan.isLimitFailure(1, "boom: something broke"), false);
	assert.equal(deployPlan.isLimitFailure(1, ""), false);
	// 넓은 낱말만으로는 한도로 보지 않는다(문법 오류 줄 번호·quota 경로·디스크 quota).
	assert.equal(deployPlan.isLimitFailure(1, "SyntaxError at line 429"), false);
	assert.equal(deployPlan.isLimitFailure(1, "EACCES: open quota.json"), false);
	assert.equal(deployPlan.isLimitFailure(1, "disk quota exceeded"), false);
	assert.equal(deployPlan.isLimitFailure(1, "capacity exhausted"), false);
	// 신호로 끝난 실행(null)은 한도로 보지 않는다(관문 skipped exit_code 기준과 같음)
	assert.equal(deployPlan.isLimitFailure(null, "rate limit exceeded"), false);
});


test("codex 는 큰 요청문을 마지막 인자 - 와 stdin 으로 받는다", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, plan } = createValidPlan(root, { what_why: "배포 이유 " + "x".repeat(310 * 1024) });
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const { binDir, fakeHome } = writeFakeBins(tmp, { argonBody: "", argonStderr: "rate limit", argonStatus: 1 });
	const received = path.join(tmp, "received-prompt");
	const lastArg = path.join(tmp, "last-arg");
	const fakeCodex = path.join(binDir, "fake-codex");
	const passBody = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0"].join("\n");
	fs.writeFileSync(fakeCodex, `#!/bin/sh\nfor arg do last="$arg"; done\nprintf '%s' "$last" > "${lastArg}"\ncat > "${received}"\ncat <<'REVIEW_EOF'\n${passBody}\nREVIEW_EOF\n`, { mode: 0o755 });
	const prompt = deployPlan.reviewPrompt(plan, sha256(fs.readFileSync(planFile)), root);
	assert.ok(Buffer.byteLength(prompt) > 300 * 1024);
	const run = spawnSync(process.execPath, [path.join(root, ".agents/scripts/approval-plan.mjs"), "review", planFile, "--author", "muse"], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_ARGON_BIN: path.join(binDir, "fake-agy"), APPROVAL_PLAN_CODEX_BIN: fakeCodex, DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.equal(fs.readFileSync(lastArg, "utf8"), "-");
	assert.equal(fs.readFileSync(received, "utf8"), prompt);
});

test("한도 실패에서 다음 차례로 넘어간다 (가짜 실행 파일)", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const { binDir, fakeHome } = writeFakeBins(tmp, { argonBody: "", argonStderr: "Error: request hit rate limit, retry later", argonStatus: 1 });
	const run = spawnSync(process.execPath, [path.join(root, ".agents/scripts/approval-plan.mjs"), "review", planFile, "--author", "muse"], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_ARGON_BIN: path.join(binDir, "fake-agy"), APPROVAL_PLAN_CODEX_BIN: path.join(binDir, "fake-codex"), DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
	const record = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), "utf8"));
	assert.equal(record.rotation, true);
	assert.equal(record.skipped.length, 1);
	assert.equal(record.skipped[0].id, "argon");
	assert.equal(record.skipped[0].reason, "limit");
	assert.equal(record.skipped[0].exit_code, 1);
	assert.match(record.skipped[0].stderr_sha256, /^[a-f0-9]{64}$/i);
	assert.equal(record.reviewers.length, 1);
	assert.equal(record.reviewers[0].id, "codex");
	assert.match(fs.readFileSync(path.join(gatesDir, record.reviewers[0].result), "utf8"), /review-run: .*\n$/);
	const planSha = sha256(fs.readFileSync(planFile));
	assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, true);
});

test("한도가 아닌 실패에서는 넘어가지 않는다", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root);
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const { binDir, fakeHome, marker } = writeFakeBins(tmp, { argonBody: "boom: reviewer crashed", argonStatus: 2, withMarker: true });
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
	assert.ok(record.reviewers[0].execution_error, "실행 실패가 기록에 남아야 함");
});

test("관문이 차례 영수증을 받는다 (작성자 셋 전부)", (t) => {
	for (const author of ["muse", "argon", "codex", "claude"]) {
		const { root } = makeWorkspace(t);
		const reviewer = deployPlan.rotationOrder(author, root)[0];
		const { planFile, gatesDir } = createValidPlan(root, { author_model: author });
		assert.ok(!deployPlan.formProblems(JSON.parse(fs.readFileSync(planFile, "utf8"))).some((p) => p.includes("author_model")), author);
		const { planSha } = writeRotationReceipt(root, planFile, reviewer);
		const result = deployPlan.reviewProblems(gatesDir, planSha, root);
		assert.equal(result.ok, true, `${author}→${reviewer}: ${result.problems.join("; ")}`);
	}
});

// 기록의 첫 리뷰어를 다른 리뷰어로 통째로 바꾼다(id·model·effort·receipt 함께). 바꾼 규칙 하나만 걸리게 하려고.
function swapReviewer(root, file, id) {
	const record = JSON.parse(fs.readFileSync(file, "utf8"));
	const r = record.reviewers[0];
	const cfg = deployPlan.reviewModelsFor(root)[id] || deployPlan.LEGACY_REVIEWERS[id];
	r.id = id;
	r.model = cfg.model;
	r.effort = cfg.effort;
	r.receipt.model = r.model;
	r.receipt.effort = r.effort;
	fs.writeFileSync(file, JSON.stringify(record));
}

test("관문이 같은 모델·차례 밖 리뷰어·새 모양 2인 영수증을 막는다", (t) => {
	for (const author of ["muse", "argon", "codex"]) {
		const { root } = makeWorkspace(t);
		const { planFile, gatesDir } = createValidPlan(root, { author_model: author });
		const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
		const [good, other] = deployPlan.rotationOrder(author, root);
		// 같은 모델이 리뷰하면 막는다(id·강도까지 맞춘 자기 리뷰)
		{
			const { planSha } = writeRotationReceipt(root, planFile, good);
			swapReviewer(root, file, author);
			// 차례 대조도 함께 막으므로, 이 규칙 자체가 살아 있는지 지적 문구로 본다
			assert.ok(deployPlan.reviewProblems(gatesDir, planSha, root).problems.some((p) => p.includes("작성자와 같은 계열이 리뷰함")), `${author} 스스로 리뷰`);
		}
		// 차례 밖 리뷰어(sol, 옛 고정본에만 있음)가 새 기록에 오면 막는다
		{
			const { planSha } = writeRotationReceipt(root, planFile, good);
			swapReviewer(root, file, "sol");
			assert.ok(deployPlan.reviewProblems(gatesDir, planSha, root).problems.some((p) => p.includes("허용되지 않은 모델") || p.includes("프로파일 리뷰어 후보가 아님")), `${author} 차례 밖 리뷰어`);
		}
		// 새 모양에 서로 다른 유효 리뷰어 2명이면 막는다
		{
			writeRotationReceipt(root, planFile, other);
			const second = JSON.parse(fs.readFileSync(file, "utf8")).reviewers[0];
			const { planSha } = writeRotationReceipt(root, planFile, good);
			const record = JSON.parse(fs.readFileSync(file, "utf8"));
			record.reviewers.push(second);
			fs.writeFileSync(file, JSON.stringify(record));
			assert.ok(deployPlan.reviewProblems(gatesDir, planSha, root).problems.some((p) => p.includes("리뷰어 1명의 기록이 필요함")), `${author} 새 모양 2인`);
		}
	}
});

test("관문이 차례와 skipped 를 대조한다", (t) => {
	for (const author of ["muse", "argon", "codex"]) {
		const { root } = makeWorkspace(t);
		const { planFile, gatesDir } = createValidPlan(root, { author_model: author });
		const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
		const [first, second] = deployPlan.rotationOrder(author, root);
		const models = deployPlan.reviewModelsFor(root);
		const limit = (id, extra = {}) => ({ id, model: models[id].model, effort: models[id].effort, reason: "limit", exit_code: 1, ended_at: new Date().toISOString(), stderr_sha256: "a".repeat(64), ...extra });
		const check = (reviewer, skipped) => {
			const { planSha } = writeRotationReceipt(root, planFile, reviewer, { skipped });
			return deployPlan.reviewProblems(gatesDir, planSha, root).ok;
		};
		assert.equal(check(second, [limit(first)]), true, `${author} 한도 기록 뒤 둘째`);
		assert.equal(check(second, []), false, `${author} 한도 기록 없이 둘째`);
		assert.equal(check(second, [limit(second)]), false, `${author} 리뷰어 자신을 skipped`);
		assert.equal(check(second, [limit(first), limit(first)]), false, `${author} skipped 중복`);
		{
			const { planSha } = writeRotationReceipt(root, planFile, second, { skipped: [limit(first), limit(first)] });
			assert.ok(deployPlan.reviewProblems(gatesDir, planSha, root).problems.some((p) => p.includes("skipped 는 최대 1개")), `${author} skipped 2개 규칙`);
		}
		assert.equal(check(second, [limit(first, { exit_code: 0 })]), false, `${author} 종료 0 skipped`);
		assert.equal(check(second, [limit(first, { stderr_sha256: "xyz" })]), false, `${author} 증거 해시 없는 skipped`);
		assert.equal(check(first, [limit(first)]), false, `${author} 건너뛴 후보가 리뷰`);
		const { planSha } = writeRotationReceipt(root, planFile, first);
		const record = JSON.parse(fs.readFileSync(file, "utf8"));
		delete record.skipped;
		fs.writeFileSync(file, JSON.stringify(record));
		assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, false, `${author} skipped 없음`);
	}
});

test("관문이 reviewedAt 을 영수증 시작 시각과 대조한다(고정 리뷰어 피하기 막음)", async (t) => {
	const { root } = makeWorkspace(t);
	const now = Date.now();
	const { planFile, gatesDir } = createValidPlan(root, { author_model: "muse" });
	// 프로파일 차례(muse 작성 → argon, codex)를 따른다.
	await withMockApproval(root, async () => {
	const ok = (reviewer, extra) => deployPlan.reviewProblems(gatesDir, writeRotationReceipt(root, planFile, reviewer, extra).planSha, root);
	assert.equal(ok("argon").ok, true, "차례 첫 후보 영수증");
	assert.equal(ok("codex").ok, false, "한도 기록 없이 둘째 후보");
	// reviewedAt 을 영수증 시작보다 늦게 옮기면 막힌다
	const moved = ok("argon", { reviewedAt: new Date(now + 2 * 3600 * 1000).toISOString() });
	assert.ok(moved.problems.some((p) => p.includes("reviewedAt 이 리뷰어 영수증 시작 시각과 맞지 않음")), moved.problems.join("; "));
	// 시각이 없거나 영수증보다 너무 이르면 막는다
	assert.ok(ok("argon", { reviewedAt: undefined }).problems.some((p) => p.includes("reviewedAt(UTC ISO 시각)")));
	assert.ok(ok("argon", { reviewedAt: new Date(now - 3 * 3600 * 1000).toISOString() }).problems.some((p) => p.includes("시작 전 90분 안")));
	});
});

test("관문이 기준 시각 뒤 옛 모양 기록(rotation 칸 없음)을 막는다", (t) => {
	const { root } = makeWorkspace(t);
	const { planFile, gatesDir } = createValidPlan(root, { author_model: "muse" });
	const cutoff = Date.parse(deployPlan.LEGACY_REVIEW_CUTOFF);
	// 옛 모양으로 되돌린 기록: 옛 고정본 모델 + 기준 이전 시각(계획서 포함).
	// 기준 이후 시각이면 막힌다.
	const legacy = (at) => {
		const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
		plan.createdAt = new Date(cutoff - 7200 * 1000).toISOString();
		fs.writeFileSync(planFile, JSON.stringify(plan));
		const sha = sha256(fs.readFileSync(planFile));
		const prompt = deployPlan.reviewPrompt(plan, sha, root);
		const promptSha = sha256(prompt);
		const manifestSha = deployPlan.reviewInputManifest(planFile, root);
		const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0", ""].join("\n");
		const finalText = `${body}review-run: target_sha256=${sha} prompt_sha256=${promptSha} stdout_sha256=${sha256(body)}\n`;
		fs.writeFileSync(path.join(gatesDir, "deploy-plan-review-argon.md"), finalText);
		const legacyCfg = deployPlan.LEGACY_REVIEWERS.argon;
		fs.writeFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), JSON.stringify({
			plan_sha256: sha,
			plan: path.relative(root, planFile),
			author_model: "muse",
			prompt_sha256: promptSha,
			reviewedAt: new Date(at).toISOString(),
			reviewers: [{
				id: "argon",
				model: legacyCfg.model,
				effort: legacyCfg.effort,
				result: "deploy-plan-review-argon.md",
				result_sha256: sha256(finalText),
				target_sha256: sha,
				receipt: {
					model: legacyCfg.model,
					effort: legacyCfg.effort,
					started_at: new Date(at - 1000).toISOString(),
					ended_at: new Date(at).toISOString(),
					exit_code: 0,
					prompt_sha256: promptSha,
					stdout_sha256: sha256(body),
					input_manifest_sha256: manifestSha,
					isolation: "snapshot-only",
				},
			}],
		}, null, 2));
		return deployPlan.reviewProblems(gatesDir, sha, root);
	};
	const after = legacy(cutoff + 3600 * 1000);
	assert.ok(after.problems.some((p) => p.includes("옛 모양 리뷰 기록")), after.problems.join("; "));
	assert.equal(legacy(cutoff - 3600 * 1000).ok, true, "기준 이전 옛 기록은 옛 고정본으로 읽음");
});

test("리뷰 본문의 한도 낱말로는 넘어가지 않는다", (t) => {
	const { root, tmp, stateDir } = makeWorkspace(t);
	const { planFile } = createValidPlan(root);
	assert.equal(spawnSync("git", ["init", "-q", root], { encoding: "utf8" }).status, 0);
	const { binDir, fakeHome, marker } = writeFakeBins(tmp, { argonBody: "판정: FAIL; 계획의 quota 설정이 틀림 429 rate limit", argonStatus: 1, withMarker: true });
	const run = spawnSync(process.execPath, [path.join(root, ".agents/scripts/approval-plan.mjs"), "review", planFile, "--author", "muse"], {
		cwd: root, encoding: "utf8", timeout: 30000,
		env: { ...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_ARGON_BIN: path.join(binDir, "fake-agy"), APPROVAL_PLAN_CODEX_BIN: path.join(binDir, "fake-codex"), DEPLOY_APPROVAL_STATE_DIR: stateDir },
	});
	assert.notEqual(run.status, 0, `${run.stdout}\n${run.stderr}`);
	assert.equal(fs.existsSync(marker), false, "본문 낱말로 다음 리뷰어를 실행하면 안 됨");
});

test("Claude author cannot be reviewed by any Claude runner, including a different reviewer id", async (t) => {
 const {root} = makeWorkspace(t);
 writeReviewProfile(root, {
  tiers: { "4": { purpose: "gate review", candidates: [
   { id: "argon", cli: "agy", family: "family-agy", model: "fixture-argon-model", effort: "medium" },
   { id: "fable", cli: "claude", family: "family-fable", model: "any-model-name", effort: "high" },
   { id: "claude", cli: "muse", family: "family-claude", model: "fixture-claude-model", effort: "high" },
  ] } },
  worker_steps: {
   review: { tier: "4", candidates: ["argon", "fable", "claude"] },
   verification: { tier: "4", candidate: "argon" },
  },
 });
 const {planFile, gatesDir, plan} = createValidPlan(root, {author_model: "claude"});
 assert.ok(!deployPlan.formProblems(plan).some((p) => p.includes("author_model")));
 await withMockApproval(root, () => {
  assert.deepEqual(deployPlan.orderedReviewers("claude", root), ["argon"]);
  const {planSha} = writeRotationReceipt(root, planFile, "argon");
  assert.equal(deployPlan.reviewProblems(gatesDir, planSha, root).ok, true, "independent runner accepts a Claude-authored plan");
  const file = path.join(gatesDir, deployPlan.REVIEW_FILE);
  const record = JSON.parse(fs.readFileSync(file));
  record.reviewers[0].id = "fable";
  record.reviewers[0].model = "any-model-name";
  fs.writeFileSync(file, JSON.stringify(record));
  const result = deployPlan.reviewProblems(gatesDir, planSha, root);
  assert.ok(result.reviewers[0].problems.some((p) => p.includes("작성자와 같은 계열이 리뷰함")));
  assert.equal(result.ok, false);
  assert.equal(deployPlan.selfReview("muse", "fable", deployPlan.reviewModelsFor(root)), false);
 });
});

test("Claude author can request an independent review through the CLI", (t) => {
 const {root, tmp, stateDir} = makeWorkspace(t);
 const {planFile, gatesDir} = createValidPlan(root, {author_model: "claude"});
 assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
 const body = ["판정: PASS", ...deployPlan.CRITERIA.map(([id]) => `${id}: PASS`), "참고 지적: 0", "남은 지적: 0"].join("\n");
 const {binDir, fakeHome} = writeFakeBins(tmp, {argonBody: body, argonStatus: 0});
 const fakeMuse = path.join(binDir, "fake-muse");
 fs.writeFileSync(fakeMuse, `#!/bin/sh\ncat "${path.join(binDir, "prompt-dump.txt")}" >/dev/null 2>&1 || true\ncat <<'REVIEW_EOF'\n${body}\nREVIEW_EOF\n`, { mode: 0o755 });
 const run = spawnSync(process.execPath, [path.join(root, ".agents/scripts/approval-plan.mjs"), "review", planFile, "--author", "claude"], {
  cwd: root, encoding: "utf8", timeout: 30000,
  env: {...process.env, HOME: fakeHome, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, APPROVAL_PLAN_MUSE_BIN: fakeMuse, APPROVAL_PLAN_ARGON_BIN: path.join(binDir, "fake-agy"), DEPLOY_APPROVAL_STATE_DIR: stateDir},
 });
 assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
 const record = JSON.parse(fs.readFileSync(path.join(gatesDir, deployPlan.REVIEW_FILE), "utf8"));
 assert.equal(record.author_model, "claude");
 assert.equal(record.reviewers[0].id, "muse");
});
