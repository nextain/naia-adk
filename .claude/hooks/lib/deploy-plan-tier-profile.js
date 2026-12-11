"use strict";
// Plan gate responsibility: tier-profile reviewer source (single source of truth).
// 리뷰어 후보·순서·모델·effort·실행기는 tier-profile 하나에서만 읽는다.
// deploy config에는 review_profile(경로) 한 칸만 둔다. 코드·관문 설정에
// 모델 이름·리뷰어 id를 두지 않는다. 이 모듈의 의존성은 fs/path/os만이다.
const fs = require("fs");
const os = require("os");
const path = require("path");

const REVIEW_RUNNERS = Object.freeze(["agy", "muse", "codex", "claude"]);
const REVIEW_EFFORTS = Object.freeze(["medium", "high", "xhigh", "max"]);

// 작성자 이름 → 같은 계열 실행기. 프로파일 후보에 family 칸이 없을 때의 예비 기준.
// family 칸이 있으면 그 값을 먼저 쓴다.
const AUTHOR_FAMILIES = Object.freeze({
	muse: "muse",
	codex: "codex",
	sol: "codex",
	argon: "agy",
	claude: "claude",
});

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

function isProfileId(id) {
	return typeof id === "string" && ID_RE.test(id);
}

function validateReviewerEntry(id, v) {
	if (!isProfileId(id)) throw new Error(`reviewer ${id}: 리뷰어 id 오류`);
	if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`reviewer ${id}: 객체 필요`);
	for (const k of Object.keys(v)) if (!["model", "effort", "runner", "family", "api_key_file", "_comment"].includes(k)) throw new Error(`reviewer ${id}: 알 수 없는 칸 ${k}`);
	if (typeof v.model !== "string" || !v.model || v.model.length > 512 || v.model.startsWith("-") || /[\x00-\x1f\x7f]/.test(v.model)) throw new Error(`reviewer ${id}.model: 정확한 모델 이름 필요`);
	if (!REVIEW_EFFORTS.includes(v.effort)) throw new Error(`reviewer ${id}.effort: medium 이상 필요`);
	if (!REVIEW_RUNNERS.includes(v.runner)) throw new Error(`reviewer ${id}.runner: 실행기 오류`);
	if (v.family !== undefined && (typeof v.family !== "string" || !v.family)) throw new Error(`reviewer ${id}.family: 빈 값이 아닌 문자열 필요`);
	// api_key_file: 이 리뷰어가 쓸 API 키 파일(크레딧). 로그인(구독) 대신 키로 돈다. ~ 는 실행 계정 집.
	if (v.api_key_file !== undefined && (typeof v.api_key_file !== "string" || !v.api_key_file || v.api_key_file.length > 1024 || /[\x00-\x1f\x7f]/.test(v.api_key_file))) throw new Error(`reviewer ${id}.api_key_file: 파일 경로 문자열 필요`);
	const out = { model: v.model, effort: v.effort, runner: v.runner };
	if (v.family !== undefined) out.family = v.family;
	if (v.api_key_file !== undefined) out.api_key_file = v.api_key_file;
	return Object.freeze(out);
}

// 프로파일 후보 → 리뷰어 칸(실행기=cli). family·api_key_file 은 있을 때만 옮긴다.
function entryFromCandidate(found) {
	const e = { model: found.model, effort: found.effort, runner: found.cli };
	if (typeof found.family === "string" && found.family) e.family = found.family;
	if (found.api_key_file !== undefined) e.api_key_file = found.api_key_file;
	return e;
}

function canonicalReviewers(reviewers) {
	return Object.keys(reviewers).sort().map((id) => ({ id, model: reviewers[id].model, effort: reviewers[id].effort, runner: reviewers[id].runner }));
}

// review 단계가 가리키는 tier의 후보를 그 tier 순서대로 푼다.
// worker_steps.review는 {tier, candidates:[...]} (없으면 tier 전체 순서,
// 구 모양 {tier, candidate:"..."} 하나도 받는다).
function reviewersFromProfileDoc(profile, profileLabel) {
	const review = profile?.worker_steps?.review;
	if (!review || typeof review !== "object" || Array.isArray(review)) {
		throw new Error(`tier-profile 리뷰 단계 없음(${profileLabel}): worker_steps.review 필요`);
	}
	const tierKey = String(review.tier ?? "4");
	const tierCandidates = profile?.tiers?.[tierKey]?.candidates;
	if (!Array.isArray(tierCandidates) || !tierCandidates.length) throw new Error(`tier-profile ${tierKey}층 후보 없음(${profileLabel})`);
	let wanted = null;
	if (Array.isArray(review.candidates)) wanted = review.candidates;
	else if (typeof review.candidate === "string") wanted = [review.candidate];
	if (wanted !== null && !wanted.length) throw new Error(`tier-profile 리뷰 후보 없음(${profileLabel}): worker_steps.review.candidates 필요`);
	const out = {};
	const ordered = wanted === null ? tierCandidates.map((c) => c && (c.id ?? c.cli)) : wanted;
	for (const id of ordered) {
		if (!isProfileId(id)) throw new Error(`tier-profile 리뷰 후보 id 오류(${profileLabel}): ${String(id)}`);
		if (Object.hasOwn(out, id)) throw new Error(`tier-profile 리뷰 후보 중복(${profileLabel}): ${id}`);
		const found = tierCandidates.find((c) => c && (c.id ?? c.cli) === id);
		if (!found) throw new Error(`tier-profile ${tierKey}층에 리뷰 후보 없음(${profileLabel}): ${id}`);
		if (!REVIEW_RUNNERS.includes(found.cli)) throw new Error(`tier-profile 리뷰 후보 실행기 오류(${profileLabel}): ${id}`);
		out[id] = validateReviewerEntry(id, entryFromCandidate(found));
	}
	if (!Object.keys(out).length) throw new Error(`tier-profile 리뷰 후보 없음(${profileLabel})`);
	if (new Set(Object.values(out).map((m) => m.model)).size !== Object.keys(out).length) throw new Error(`tier-profile 리뷰 모델 이름이 서로 겹침(${profileLabel})`);
	return Object.freeze(out);
}

// 판정(judge)용 검증 후보: worker_steps.verification 한 곳에서만 읽는다.
// 판정 전용 칸이 프로파일에 없으므로, 실행 증거를 독립 검증하는 검증 칸이 가장 맞다.
// 못 읽거나 후보·실행기가 판정 경로(muse 헤드리스)와 다르면 throw(호출자가 fail closed로 처리).
function verificationFromProfileDoc(profile, profileLabel) {
	const verification = profile?.worker_steps?.verification;
	if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
		throw new Error(`tier-profile 판정(검증) 칸 없음(${profileLabel}): worker_steps.verification 필요`);
	}
	const id = verification.candidate;
	if (!isProfileId(id)) throw new Error(`tier-profile 판정 후보 id 오류(${profileLabel}): ${String(id)}`);
	const tierKey = String(verification.tier ?? "4");
	const tierCandidates = profile?.tiers?.[tierKey]?.candidates;
	if (!Array.isArray(tierCandidates) || !tierCandidates.length) throw new Error(`tier-profile ${tierKey}층 후보 없음(${profileLabel})`);
	const found = tierCandidates.find((c) => c && (c.id ?? c.cli) === id);
	if (!found) throw new Error(`tier-profile ${tierKey}층에 판정 후보 없음(${profileLabel}): ${id}`);
	if (found.cli !== "muse") throw new Error(`tier-profile 판정 실행기는 muse 여야 함(${profileLabel}): ${id}`);
	return validateReviewerEntry(id, entryFromCandidate(found));
}

// review_profile 값은 저장소 상대 경로(권장: config/tier-profile.json)를
// 저장소 뿌리 기준으로 푼다. 절대 경로·~·환경 변수($VAR·${VAR}) 꼴도 받는다.
// 못 푼 값은 그대로 두어 뒤의 절대 경로 검사에서 막는다(fail closed).
function expandProfilePath(profilePath) {
	let expanded = String(profilePath);
	if (expanded === "~" || expanded.startsWith("~/")) expanded = path.join(os.homedir(), expanded.slice(1));
	expanded = expanded.replace(/\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, bare, braced) => {
		const value = process.env[bare || braced];
		return value === undefined ? whole : value;
	});
	return expanded;
}

function resolveProfilePath(profilePath, root) {
	const expanded = typeof profilePath === "string" ? expandProfilePath(profilePath) : profilePath;
	if (typeof expanded !== "string" || !expanded) {
		throw new Error(`review_profile(tier-profile 경로) 필요: ${String(profilePath)}`);
	}
	if (path.isAbsolute(expanded)) return expanded;
	const base = root ? path.resolve(root) : process.cwd();
	const abs = path.resolve(base, expanded);
	if (abs !== path.normalize(abs)) throw new Error(`review_profile(tier-profile 경로) 필요: ${String(profilePath)}`);
	return abs;
}

function resolveProfileDoc(profilePath, root) {
	const abs = resolveProfilePath(profilePath, root);
	if (!path.isAbsolute(abs)) {
		throw new Error(`review_profile(tier-profile 경로) 필요: 절대 경로·저장소 상대 경로·~·환경 변수($VAR·\${VAR}) 꼴이어야 함: ${String(profilePath)}`);
	}
	const label = abs === profilePath ? abs : `${abs} (설정값 ${profilePath})`;
	let raw;
	try { raw = fs.readFileSync(abs, "utf8"); }
	catch (error) { throw new Error(`tier-profile 을 읽지 못함(${label}): ${error.message}`); }
	let profile;
	try { profile = JSON.parse(raw); }
	catch (error) { throw new Error(`tier-profile JSON 오류(${label}): ${error.message}`); }
	return { profile, label };
}

function resolveReviewersFromFile(profilePath, root) {
	const { profile, label } = resolveProfileDoc(profilePath, root);
	return reviewersFromProfileDoc(profile, label);
}

function resolveReviewers(config, root) {
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		throw new Error("관문 설정을 읽지 못함(review_profile 한 칸 필요): 설정이 객체가 아님");
	}
	if (Object.hasOwn(config, "review_models")) {
		throw new Error("review_models 는 tier-profile 로 옮겼습니다: config.json 에서 review_models·planReview 칸을 지우고 review_profile(tier-profile 경로) 한 칸만 두십시오");
	}
	if (Object.hasOwn(config, "planReview")) {
		throw new Error("planReview 는 tier-profile 로 옮겼습니다: config.json 에서 review_models·planReview 칸을 지우고 review_profile(tier-profile 경로) 한 칸만 두십시오");
	}
	const profilePath = config.review_profile;
	if (typeof profilePath !== "string" || !profilePath) {
		throw new Error("config.json 에 review_profile(tier-profile 경로: 저장소 상대·절대 경로·~·환경 변수) 한 칸이 필요합니다");
	}
	return resolveReviewersFromFile(profilePath, root);
}

module.exports = {
	REVIEW_RUNNERS,
	REVIEW_EFFORTS,
	AUTHOR_FAMILIES,
	ID_RE,
	isProfileId,
	validateReviewerEntry,
	canonicalReviewers,
	expandProfilePath,
	resolveProfilePath,
	resolveProfileDoc,
	reviewersFromProfileDoc,
	verificationFromProfileDoc,
	resolveReviewersFromFile,
	resolveReviewers,
};
