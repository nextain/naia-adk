"use strict";
// Plan gate responsibility: human-confirmation.
const path = require("path");
const { humanTyped } = require("./deploy-human-approval.js");
const { readJson, DISCORD_FILE, AX_FILE, ROOT } = require("./deploy-plan-common.js");
const { approvalExpiresAt } = require("./deploy-plan-approval-state.js");
const { discordConfirms } = require("./deploy-plan-discord.js");
const { axConfirms } = require("./deploy-plan-ax.js");

/** 저장소 정본 설정에서 봇 열쇠를 읽는다. 실패하면 null. 값은 출력하지 않는다. */
async function loadDiscordToken(repoRoot) {
	try {
		const { pathToFileURL } = require("url");
		const gateCfg = readJson(path.join(repoRoot, "config", "deploy-gate.json")) || {};
		const configuredInstances = Array.isArray(gateCfg?.discord?.instances) ? gateCfg.discord.instances : [];
		const instances = [...new Set([process.env.NAIA_MESSENGER_INSTANCE, ...configuredInstances].filter(Boolean))];
		if (instances.length === 0) return null;
		const fs = require("fs");
		const coreHelperDir = path.join(repoRoot, "scripts", "lib");
		const helperDir = fs.existsSync(path.join(coreHelperDir, "discord-config.mjs"))
			? coreHelperDir
			: path.join(repoRoot, ".agents", "skills", "manage-discord-sessions", "helper");
		const { loadMessengerConfig, FileCredentialResolver } = await import(pathToFileURL(path.join(helperDir, "discord-config.mjs")).href);
		const { messengerInstancePaths } = await import(pathToFileURL(path.join(helperDir, "instance-paths.mjs")).href);
		for (const inst of instances) {
			try {
				const paths = messengerInstancePaths(repoRoot, inst);
				const t = new FileCredentialResolver(paths.credentialsDirectory).resolve(loadMessengerConfig(paths.configPath).discord.credentialRef);
				if (t) return t;
			} catch {}
		}
		return null;
	} catch {
		return null;
	}
}

/** 저장소 정본 + 인스턴스 대체 설정에서 AX Messenger 승인 설정을 읽는다. */
function axSettings(repoRoot) {
	const gateCfg = readJson(path.join(repoRoot || ROOT, "config", "deploy-gate.json")) || {};
	let fallback = {};
	try { fallback = readJson(path.join(repoRoot || ROOT, ".claude", "deploy", "config.json")) || {}; } catch { fallback = {}; }
	return { gateCfg, fallback };
}

/** AX Portal REST 토큰: 명시 주입 > 환경 변수(설정 지정 이름, 기본 AX_PORTAL_TOKEN) > 설정 인라인. 값은 출력하지 않는다. */
function resolveAxToken(ctx, gateCfg) {
	if (ctx.axToken !== undefined) return ctx.axToken;
	const envName = gateCfg?.ax?.tokenEnv || "AX_PORTAL_TOKEN";
	if (typeof process.env[envName] === "string" && process.env[envName]) return process.env[envName];
	if (typeof gateCfg?.ax?.token === "string" && gateCfg.ax.token) return gateCfg.ax.token;
	return null;
}

/** 사람 확인: 대화창 입력, 승인자 디스코드 글, 또는 승인자 AX Messenger 글. */
async function humanConfirmed(row, plan, ctx) {
	const { code, createdAt: sinceIso } = row;
	const until = approvalExpiresAt(row, plan);
	const typed = humanTyped(ctx.transcriptPath, code, sinceIso, { sessionId: ctx.sessionId, until });
	if (typed.ok) return { ok: true, at: typed.at, via: "terminal" };
	const refs = readJson(path.join(ctx.gatesDir, DISCORD_FILE));
	const list = Array.isArray(refs?.approvals) ? refs.approvals.filter((r) => r && r.code === code) : [];
	const axRefs = readJson(path.join(ctx.gatesDir, AX_FILE));
	const axList = Array.isArray(axRefs?.approvals) ? axRefs.approvals.filter((r) => r && r.code === code) : [];
	if (list.length === 0 && axList.length === 0) return { ok: false, why: typed.why };
	const gateCfg = readJson(path.join(ctx.repoRoot || ROOT, "config", "deploy-gate.json")) || {};
	let d = { ok: false, why: "no-discord-ref" };
	if (list.length) {
		const expectedApproverId = gateCfg?.approver?.discordUserId !== undefined ? gateCfg.approver.discordUserId : ctx.approverId;
		const approverId = ctx.approverId !== undefined ? ctx.approverId : expectedApproverId;
		const token = ctx.discordToken !== undefined ? ctx.discordToken : await loadDiscordToken(ctx.repoRoot);
		d = await discordConfirms({ code, sinceIso, until, refs: list, approverId, expectedApproverId, token, fetchImpl: ctx.fetchImpl, messages: ctx.messages });
		if (d.ok) return d;
	}
	let a = { ok: false, why: "no-ax-ref" };
	if (axList.length) {
		const { gateCfg: axGateCfg, fallback } = axSettings(ctx.repoRoot);
		const expectedAxId = axGateCfg?.approver?.axUserId !== undefined ? axGateCfg.approver.axUserId : (fallback?.approver?.axUserId !== undefined ? fallback.approver.axUserId : ctx.axApproverId);
		const axApproverId = ctx.axApproverId !== undefined ? ctx.axApproverId : expectedAxId;
		const baseUrl = ctx.axBaseUrl !== undefined ? ctx.axBaseUrl : (axGateCfg?.ax?.baseUrl || process.env.AX_PORTAL_BASE_URL);
		const axToken = resolveAxToken(ctx, axGateCfg);
		a = await axConfirms({ code, sinceIso, until, refs: axList, approverId: axApproverId, expectedApproverId: expectedAxId, baseUrl, token: axToken, fetchImpl: ctx.fetchImpl, messages: ctx.messages });
		if (a.ok) return a;
	}
	return { ok: false, why: axList.length ? a.why : d.why };
}

const DEFAULT_RISK_WINDOW_MINUTES = 15;
const RISK_FILE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 판정용 글자 변형. 원문과 함께 SQL 주석(/* … *\/, -- …)과 셸 따옴표·역슬래시를 지운 꼴도 본다.
 * 변형은 더하기만 하므로(원문도 계속 검사) 정규화 때문에 걸리던 것이 빠지지는 않는다.
 */
function riskTextVariants(text) {
	const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, " ");
	const noQuotes = noBlock.replace(/["'`\\]/g, "");
	const noLine = noQuotes.replace(/--[^\n]*/g, " ");
	return [...new Set([text, noBlock, noQuotes, noLine])];
}

/**
 * 위험 단계 등급. 고정 파일 본문(entry.files)과 명령 글자를 gateCfg.stepRisk.<등급>.patterns 와 대조한다.
 * 계획서의 risk 선언은 설정에 있는 등급 이름일 때만 등급을 올리고, 내리지는 못한다.
 * 정규식이 깨졌거나 patterns 가 없는 등급은 닫힌 쪽(위험)으로 본다. stepRisk 설정이 없으면 null.
 */
function stepRiskClass(entry, gateCfg, root) {
	const risk = gateCfg?.stepRisk;
	if (!risk || typeof risk !== "object" || Array.isArray(risk)) return null;
	const names = Object.keys(risk);
	if (names.length === 0) return null;
	const fs = require("fs");
	const raw = [...(Array.isArray(entry?.commands) ? entry.commands : [])].map(String);
	for (const rel of Object.keys(entry?.files || {})) {
		try {
			const abs = path.resolve(root || ROOT, rel);
			if (fs.statSync(abs).size <= RISK_FILE_MAX_BYTES) raw.push(fs.readFileSync(abs, "utf8"));
			else return { name: names[0], spec: risk[names[0]], why: "oversize-pinned-file" };
		} catch {}
	}
	const texts = raw.flatMap(riskTextVariants);
	const declared = typeof entry?.risk === "string" ? entry.risk : null;
	for (const name of names) {
		const spec = risk[name];
		if (declared === name) return { name, spec, why: "plan-declared" };
		const patterns = Array.isArray(spec?.patterns) ? spec.patterns : null;
		if (!patterns || patterns.length === 0) return { name, spec, why: "no-patterns" };
		for (const pattern of patterns) {
			let re;
			try { re = new RegExp(String(pattern), "i"); } catch { return { name, spec, why: "invalid-pattern" }; }
			if (texts.some((text) => re.test(text))) return { name, spec, why: "pattern" };
		}
	}
	return null;
}

/** 창 길이(분). 값이 없으면 15분, 양의 유한 숫자가 아니면(0·음수·문자열 등) null = 막힘. */
function riskWindowMinutes(spec) {
	const minutes = spec?.approvalWindowMinutes;
	if (minutes === undefined) return DEFAULT_RISK_WINDOW_MINUTES;
	return typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/**
 * 위험 단계 확인: 터미널(대화 기록) 경로 없음. 디스코드 REST 로 받은 승인자 본인 글만,
 * 글을 처음 올린 시각(수정 시각은 무시)부터 approvalWindowMinutes 안일 때만 통과한다.
 * 맞는 글이 여럿이면 가장 늦게 올린 글을 쓴다. 봇 열쇠가 없으면 막힘.
 */
async function riskConfirmed(row, plan, ctx, risk, now) {
	const via = Array.isArray(risk.spec?.approvalVia) ? risk.spec.approvalVia : ["discord"];
	if (!via.includes("discord") && !via.includes("ax")) return { ok: false, why: "risk-approval-via-unsupported" };
	const minutes = riskWindowMinutes(risk.spec);
	if (minutes === null) return { ok: false, why: "invalid-approval-window" };
	const until = approvalExpiresAt(row, plan);
	let best = null;
	let why = "no-discord-ref";
	if (via.includes("discord")) {
		const refs = readJson(path.join(ctx.gatesDir, DISCORD_FILE));
		const list = Array.isArray(refs?.approvals) ? refs.approvals.filter((r) => r && r.code === row.code) : [];
		if (list.length === 0) {
			why = "no-discord-ref";
		} else {
			const gateCfg = readJson(path.join(ctx.repoRoot || ROOT, "config", "deploy-gate.json")) || {};
			const expectedApproverId = gateCfg?.approver?.discordUserId !== undefined ? gateCfg.approver.discordUserId : ctx.approverId;
			const approverId = ctx.approverId !== undefined ? ctx.approverId : expectedApproverId;
			const token = ctx.discordToken !== undefined ? ctx.discordToken : await loadDiscordToken(ctx.repoRoot);
			if (typeof token !== "string" || !token) {
				why = "token-unavailable";
			} else {
				why = "no-discord-confirmation";
				for (const ref of list) {
					const d = await discordConfirms({ code: row.code, sinceIso: row.createdAt, until, refs: [ref], approverId, expectedApproverId, token, fetchImpl: ctx.fetchImpl, messages: ctx.messages });
					if (!d.ok) { why = d.why; continue; }
					const postedAt = Date.parse(d.postedAt);
					if (Number.isFinite(postedAt) && (!best || postedAt > best.postedMs)) best = { ...d, postedMs: postedAt };
				}
			}
		}
	}
	if (via.includes("ax")) {
		const axRefs = readJson(path.join(ctx.gatesDir, AX_FILE));
		const axList = Array.isArray(axRefs?.approvals) ? axRefs.approvals.filter((r) => r && r.code === row.code) : [];
		if (axList.length === 0) {
			if (!best && (!via.includes("discord") || why === "no-discord-ref")) why = "no-ax-ref";
		} else {
			const { gateCfg: axGateCfg, fallback } = axSettings(ctx.repoRoot);
			const expectedAxId = axGateCfg?.approver?.axUserId !== undefined ? axGateCfg.approver.axUserId : (fallback?.approver?.axUserId !== undefined ? fallback.approver.axUserId : ctx.axApproverId);
			const axApproverId = ctx.axApproverId !== undefined ? ctx.axApproverId : expectedAxId;
			const baseUrl = ctx.axBaseUrl !== undefined ? ctx.axBaseUrl : (axGateCfg?.ax?.baseUrl || process.env.AX_PORTAL_BASE_URL);
			const axToken = resolveAxToken(ctx, axGateCfg);
			if (typeof axToken !== "string" || !axToken) {
				if (!best) why = "ax-token-unavailable";
			} else {
				if (!best) why = "no-ax-confirmation";
				for (const ref of axList) {
					const a = await axConfirms({ code: row.code, sinceIso: row.createdAt, until, refs: [ref], approverId: axApproverId, expectedApproverId: expectedAxId, baseUrl, token: axToken, fetchImpl: ctx.fetchImpl, messages: ctx.messages });
					if (!a.ok) { if (!best) why = a.why; continue; }
					const postedAt = Date.parse(a.postedAt);
					if (Number.isFinite(postedAt) && (!best || postedAt > best.postedMs)) best = { ...a, postedMs: postedAt };
				}
			}
		}
	}
	if (!best) return { ok: false, why };
	const windowEndsAt = best.postedMs + minutes * 60000;
	if (now > windowEndsAt) return { ok: false, why: "approval-window-expired" };
	const { postedMs, ...d } = best;
	return { ...d, at: d.postedAt, windowEndsAt };
}

module.exports = {
	loadDiscordToken,
	axSettings,
	resolveAxToken,
	humanConfirmed,
	stepRiskClass,
	riskTextVariants,
	riskWindowMinutes,
	riskConfirmed,
};
