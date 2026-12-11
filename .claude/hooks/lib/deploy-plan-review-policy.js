"use strict";
// Plan gate responsibility: review-policy.
const fs = require("fs");
const path = require("path");
const { ROOT } = require("./deploy-plan-common.js");
const { trustedGateConfig } = require("./deploy-plan-context.js");
const tierProfile = require("./deploy-plan-tier-profile.js");

// 리뷰 배치: config.json review_profile → tier-profile 하나에서만 읽는다.
// 코드·관문 설정에 모델 이름·리뷰어 id를 두지 않는다. 옛 author(sol|argon)의
// 2인 기록은 재리뷰까지만 옛 고정본으로 인정한다.
const REVIEW_MODEL_POLICY = Object.freeze({ efforts: Object.freeze(["medium", "high", "xhigh", "max"]), runners: Object.freeze(["agy", "muse", "codex", "claude"]) });

// 옛 리뷰 영수증 읽기 전용 고정본. 새 리뷰어 선택에는 쓰지 않는다.
const LEGACY_DOC = require("./deploy-plan-legacy-reviewers.json");
const LEGACY_REVIEWERS = Object.freeze(Object.fromEntries(
	Object.entries(LEGACY_DOC).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v)),
));
const LEGACY_AUTHORS = Object.freeze(Array.isArray(LEGACY_DOC.legacy_authors) ? LEGACY_DOC.legacy_authors.filter((id) => typeof id === "string") : []);
// 옛 2인 기록의 리뷰어 풀(옛 AUTHOR_IDS 그대로). 새 선택에는 쓰지 않는다.
const LEGACY_POOL = Object.freeze(Array.isArray(LEGACY_DOC.legacy_pool) ? LEGACY_DOC.legacy_pool.filter((id) => typeof id === "string") : []);
// 옛 고정본을 쓸 수 있는 끝 시각(포함). 코드에 날짜를 박지 않고 옛 고정본 파일 안의 칸이 기준이다.
const LEGACY_REVIEW_CUTOFF = typeof LEGACY_DOC.legacy_cutoff === "string" ? LEGACY_DOC.legacy_cutoff : "";
const LEGACY_CUTOFF_MS = Date.parse(LEGACY_REVIEW_CUTOFF);

/** 옛 author 기록은 이 고침 적용 이전의 계획(createdAt)과 리뷰(reviewedAt)에만 옛 고정본으로 검증한다.
 *  시각이 없거나 깨졌거나 하나라도 기준 이후이면 새 기록으로 보고 옛 경로를 닫는다(fail closed).
 *  영수증 시각도 작성자가 적는 값이므로 started_at·ended_at 모두 기준 이전이어야 한다. */
function legacyRecordAllowed(plan, rec) {
	if (!Number.isFinite(LEGACY_CUTOFF_MS)) return false;
	const created = Date.parse(plan?.createdAt || "");
	const reviewed = Date.parse(rec?.reviewedAt || "");
	if (!Number.isFinite(created) || !Number.isFinite(reviewed)) return false;
	if (created > LEGACY_CUTOFF_MS || reviewed > LEGACY_CUTOFF_MS) return false;
	const entries = Array.isArray(rec?.reviewers) ? rec.reviewers : null;
	if (!entries || !entries.length) return false;
	for (const r of entries) {
		const started = Date.parse(r?.receipt?.started_at || "");
		const ended = Date.parse(r?.receipt?.ended_at || "");
		if (!Number.isFinite(started) || !Number.isFinite(ended)) return false;
		if (started > LEGACY_CUTOFF_MS || ended > LEGACY_CUTOFF_MS) return false;
	}
	return true;
}

function validateReviewModelEntry(id, v) {
	return tierProfile.validateReviewerEntry(id, v);
}

function canonicalReviewModels(models) {
	return tierProfile.canonicalReviewers(models);
}

function readRawGateConfig(root) {
	const file = path.join(root ? path.resolve(root) : ROOT, ".claude", "deploy", "config.json");
	let raw;
	try { raw = fs.readFileSync(file, "utf8"); }
	catch (error) { throw new Error(`관문 설정을 읽지 못함(${file}): ${error.message} — review_profile 한 칸이 필요합니다`); }
	try { return JSON.parse(raw); }
	catch (error) { throw new Error(`관문 설정 JSON 오류(${file}): ${error.message}`); }
}

function resolveReviewModels(config, root = ROOT) {
	return tierProfile.resolveReviewers(config, root);
}

// 승인 맥락(등록 관문·승인 설정)이 있으면 그 설정을 쓰고, 없으면 저장소의
// config.json 파일을 직접 읽는다. 어느 쪽도 review_profile 한 칸이 읽히지
// 않으면 throw(호출자가 fail closed로 처리). 코드 기본 리뷰어는 없다.
function reviewModelsFor(root = ROOT) {
	const trusted = trustedGateConfig(root);
	if (trusted) return resolveReviewModels(trusted, root);
	return resolveReviewModels(readRawGateConfig(root), root);
}

/** config.json 한 곳에서 프로파일 리뷰어를 푼다. 못 풀면 throw(호출자가 fail closed로 처리). */
function reviewersFor(root = ROOT) {
	return reviewModelsFor(root);
}

/** 판정(judge)용 모델·강도: config.json review_profile → tier-profile
 *  worker_steps.verification 한 곳에서만 읽는다. 못 읽으면 throw(호출자가
 *  fail closed로 처리, 코드 기본값으로 조용히 넘어가지 않음). */
function judgeModelConfig(root = ROOT) {
	const trusted = trustedGateConfig(root);
	const config = trusted || readRawGateConfig(root);
	resolveReviewModels(config, root); // 옛 칸이면 이전 안내로 막는다
	const { profile, label } = tierProfile.resolveProfileDoc(config?.review_profile, root);
	const entry = tierProfile.verificationFromProfileDoc(profile, label);
	return { model: entry.model, effort: entry.effort };
}

/** 작성자와 같은 계열은 리뷰에서 뺀다. 프로파일 후보의 family 칸이 있으면
 *  그 값으로 견주고, 없으면 예전 기준(실행기 계열·같은 모델)으로 견준다. */
function selfReview(author, id, models) {
	if (id === author) return true;
	const mine = models?.[author], theirs = models?.[id];
	if (!theirs) return false;
	const runner = theirs.runner;
	// claude 작성자는 claude 실행기 후보를 쓰지 않는다(family와 무관).
	if (author === "claude" && runner === "claude") return true;
	if (mine && typeof mine.family === "string" && typeof theirs.family === "string") return theirs.family === mine.family;
	const family = Object.hasOwn(tierProfile.AUTHOR_FAMILIES, author) ? tierProfile.AUTHOR_FAMILIES[author] : author;
	if (family && runner === family) return true;
	return !!theirs.model && !!mine?.model && theirs.model === mine.model;
}

// 한도 실패 판별식: 종료 코드가 0이 아닌 정수이고 실행기 진단(stderr·실행 오류)이
// 이 식과 맞을 때만 다음 후보로 넘어간다. 리뷰 본문(stdout)은 계획서 낱말을
// 되풀이할 수 있어 보지 않는다.
// 맨 quota·맨 429·맨 exhausted 같은 넓은 낱말은 한도가 아닌 실패(문법 오류 줄
// 번호, quota 파일 경로, 디스크 quota)와 겹쳐 빼고 한도 신호만 구체 문구로 둔다.
const LIMIT_RE = /AGY_ERROR|"status"\s*:\s*"RESOURCE_EXHAUSTED"|RESOURCE_EXHAUSTED|"error_code"\s*:\s*429|HTTP 429|\b429 Too Many Requests\b|rate_limit_error|hit your limit|usage limit (?:reached|exceeded)|rate[ _-]?limit|(?<!disk )quota exceeded|credits? balance is too low|out of credits|BILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED|PREPAID_BALANCE_EXHAUSTED|insufficient (?:credits|balance)/i;

// 구 모양 기록용 후보(작성자 제외). 옛 author(sol·argon)의 2인 기록에만 쓴다.
function legacyReviewerIdsFor(author) {
	return LEGACY_POOL.filter((id) => id !== author);
}

// 차례 후보 둘(먼저 쓸 리뷰어, 한도 실패·빈 출력 때 넘어갈 리뷰어). 프로파일 후보 순서를
// 그대로 쓰고 작성자(같은 id·같은 계열·같은 모델)를 뺀다. 시간에 따라 바뀌지 않는다.
function rotationOrderForModels(author, models) {
	return Object.keys(models).filter((id) => !selfReview(author, id, models)).slice(0, 2);
}

function rotationOrder(author, root = ROOT) {
	return rotationOrderForModels(author, reviewModelsFor(root));
}

// 차례 후보 둘. 고정 planReview 같은 두 번째 설정 칸은 없다(review_profile 단일 출처).
function orderedReviewersForConfig(author, configData, root = ROOT, at = Date.now()) {
	void at;
	const reviewers = resolveReviewModels(configData, root);
	const order = rotationOrderForModels(author, reviewers);
	if (!order.length) throw new Error("작성자 외 리뷰어 없음");
	return order;
}

function orderedReviewers(author, root = ROOT, at = Date.now()) {
	void at;
	const order = rotationOrderForModels(author, reviewModelsFor(root));
	if (!order.length) throw new Error("작성자 외 리뷰어 없음");
	return order;
}

/** 리뷰어 id 목록. 옛 author(sol·argon)는 구 2인, 그 외는 프로파일 차례를 따른다. */
function reviewerIdsFor(author, root = ROOT, at = Date.now()) {
	if (LEGACY_AUTHORS.includes(author)) return legacyReviewerIdsFor(author);
	return orderedReviewers(author, root, at);
}

// 한도 실패는 0이 아닌 정수 종료 코드와 실행기 진단으로만 판별한다.
function isLimitFailure(exitCode, text) {
	return Number.isInteger(exitCode) && exitCode !== 0 && LIMIT_RE.test(String(text || ""));
}

// 빈 리뷰 판별: 본문(stdout)이 비어 있거나 공백만 있으면 다음 후보로 넘긴다.
// 실행 오류로 body 가 없을 때도 포함한다. 계획서 낱말 되풀이 같은 본문 내용은 보지 않는다.
function isEmptyReview(body) {
	return String(body || "").trim() === "";
}

// 새 모양 기록인가(명시 칸 rotation:true). 작성자만으로 가르면 옛 2인 기록과 새 1인 기록이
// 충돌하므로, 옛 영수증과 부딪히지 않는 명시 칸으로 가른다.
function isRotationRecord(rec) {
	return !!rec && rec.rotation === true;
}

module.exports = {
	REVIEW_MODEL_POLICY,
	REVIEW_RUNNERS: tierProfile.REVIEW_RUNNERS,
	REVIEW_EFFORTS: tierProfile.REVIEW_EFFORTS,
	LEGACY_REVIEWERS,
	LEGACY_AUTHORS,
	LEGACY_POOL,
	LEGACY_REVIEW_CUTOFF,
	validateReviewModelEntry,
	canonicalReviewModels,
	resolveReviewModels,
	reviewModelsFor,
	reviewersFor,
	judgeModelConfig,
	selfReview,
	LIMIT_RE,
	reviewerIdsFor,
	legacyReviewerIdsFor,
	legacyRecordAllowed,
	rotationOrderForModels,
	rotationOrder,
	orderedReviewersForConfig,
	orderedReviewers,
	isLimitFailure,
	isEmptyReview,
	isRotationRecord,
};
