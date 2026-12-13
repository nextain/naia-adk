"use strict";
// Plan gate responsibility: flow.
const path = require("path");
const { approvalScope, sameScope, matchesIssuedApproval, activeApproval, approvalExpiresAt } = require("./deploy-plan-approval-state.js");
const { sha256, DISCORD_FILE, AX_FILE, ROOT } = require("./deploy-plan-common.js");
const { humanConfirmed, stepRiskClass, riskConfirmed, riskWindowMinutes } = require("./deploy-plan-human-confirmation.js");
const { trustedGateConfig, stepRiskDeclared } = require("./deploy-plan-context.js");
const { renderReport, reportPending, incidentVerdict, stepSuccessProblem, stepSuccessSummary, reviewBlockedReason } = require("./deploy-plan-evidence.js");

const has = (o, k) => !!o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
const validRiskTable = (v) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0;

/** 원본 JSON 파일: 없으면 missing, 읽거나 풀지 못하면 broken. */
function rawJson(file) {
	const fs = require("fs");
	let text;
	try { text = fs.readFileSync(file, "utf8"); } catch (e) { return e.code === "ENOENT" ? { missing: true } : { broken: true }; }
	try { return { value: JSON.parse(text) }; } catch { return { broken: true }; }
}

/**
 * 위험 단계 규칙을 어디서 읽을지 정한다. 반환: { gateCfg } 또는 { closed } (모든 단계를 위험으로).
 * 1) 디스코드 CFG 승인 설정(.claude/deploy/config.json, trustedGateConfig)에 stepRisk 가 있으면 그것만 쓴다.
 * 2) 인스턴스 코드가 withGateConfig({ stepRisk: "approved-config" }) 로 선언했는데 승인 설정을 확인하지 못했거나
 *    거기에 쓸 수 있는 stepRisk 가 없으면 닫힌 쪽.
 * 3) 승인 확인이 안 된 CFG 파일에 stepRisk 가 적혀 있으면(승인 뒤 고쳐진 판 포함) 닫힌 쪽.
 * 4) 그 밖에는 기존처럼 config/deploy-gate.json 의 stepRisk. 이 파일이 깨졌으면 닫힌 쪽, 없으면 규칙 없음.
 */
function stepRiskPolicy(root) {
	const base = root || ROOT;
	let trusted = null;
	try { trusted = trustedGateConfig(base); } catch { trusted = null; }
	if (has(trusted, "stepRisk")) {
		return validRiskTable(trusted.stepRisk) ? { gateCfg: { stepRisk: trusted.stepRisk } } : { closed: "approved-config-step-risk-invalid" };
	}
	if (stepRiskDeclared(base)) return { closed: trusted ? "approved-config-step-risk-missing" : "approved-config-unverified" };
	const cfgFile = rawJson(path.join(base, ".claude", "deploy", "config.json"));
	if (!trusted && has(cfgFile.value, "stepRisk")) return { closed: "approved-config-unverified" };
	const gateFile = rawJson(path.join(base, "config", "deploy-gate.json"));
	if (gateFile.broken || (!gateFile.missing && (!gateFile.value || typeof gateFile.value !== "object" || Array.isArray(gateFile.value)))) return { closed: "deploy-gate-config-broken" };
	return { gateCfg: gateFile.value || {} };
}

/** 단계·선조치 등급. 규칙을 확인하지 못한 닫힌 쪽이면 모든 단계를 위험으로(창 15분). */
function entryRisk(entry, root) {
	const policy = stepRiskPolicy(root);
	if (policy.closed) return { name: "unverified-step-risk-config", spec: { approvalVia: ["discord"] }, why: policy.closed };
	return stepRiskClass(entry, policy.gateCfg, root);
}

function stillReadOnly(request, entry, command, cwd) {
	if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return false;
	const { classifyProdMutations } = require("./deploy-command-classifier.js");
	const { assessReadiness } = require("./deploy-readiness.js");
	const hits = classifyProdMutations(command, cwd, 0, false, request.root);
	if (hits.some((hit) => hit.unclassified)) return false;
	const services = hits.length ? [...new Set(hits.map((hit) => hit.service))] : request.plan.services;
	const planBinding = { plan: request.plan, entry, command, cwd, gatesDir: path.dirname(request.file) };
	const result = assessReadiness(services, { root: request.root, command, cwd, planBinding });
	return result.ok && result.readOnlyNoCode === true;
}

// Historical bookkeeping only counts for the current scope. Recheck the human
// evidence for writes and the reviewed read-only exemption for each read.
async function stepCommandsComplete(state, request, step, evidence, current) {
	const scope = approvalScope(request, step);
	const missing = new Map(step.commands.map((command) => [sha256(command), command]));
	for (const row of state.challenges) {
		if (!sameScope(row, scope) || !Array.isArray(row.executed)) continue;
		const included = new Set(row.executed.filter((hash) => missing.has(hash)));
		if (!included.size) continue;
		if (row.readonly === true && row.code === null) {
			for (const hash of included) {
				if (stillReadOnly(request, step, missing.get(hash), row.cwd)) missing.delete(hash);
			}
		} else if (row === current || (matchesIssuedApproval(row, scope) && (await humanConfirmed(row, request.plan, evidence)).ok)) {
			for (const hash of included) missing.delete(hash);
		}
		if (!missing.size) return true;
	}
	return false;
}

const RISK_WHY = {
	"no-discord-ref": "이 단계 코드를 가리키는 디스코드 글 위치가 gates/" + DISCORD_FILE + " 에 없음",
	"token-unavailable": "디스코드 봇 열쇠를 읽지 못해 승인 글을 확인할 수 없음(대화창 입력으로는 넘어가지 않음)",
	"approval-window-expired": "승인 글을 올린 시각부터 허용 시간이 지남(글 수정은 창을 늘리지 않음)",
	"invalid-approval-window": "설정의 approvalWindowMinutes 가 양수 숫자가 아님(0·음수·문자열은 막음)",
	"risk-approval-via-unsupported": "설정의 approvalVia 에 discord/ax 가 없음",
	"no-discord-confirmation": "승인자 본인의 디스코드 글에서 이 단계 코드를 확인하지 못함(작성자 불일치·봇·웹훅·앱 글·코드 발급 전 글 포함)",
	"no-ax-ref": "이 단계 코드를 가리키는 AX Messenger 글 위치가 gates/" + AX_FILE + " 에 없음",
	"no-ax-confirmation": "승인자 본인의 AX Messenger 글에서 이 단계 코드를 확인하지 못함(작성자 불일치·삭제된 글·코드 발급 전 글 포함)",
	"ax-approver-id-unset": "AX 승인자 ID(approver.axUserId)가 설정되지 않음",
	"ax-approver-id-mismatch": "AX 승인자 ID가 인스턴스 설정과 다름",
	"ax-base-url-missing": "AX Portal 주소(ax.baseUrl)가 설정되지 않음",
	"ax-token-unavailable": "AX Portal 열쇠를 읽지 못해 승인 글을 확인할 수 없음",
	"invalid-issuance-time": "승인 코드 발급 시각이 잘못됨",
};

/** 위험 단계 영수증. 코드 원문은 넣지 않고 sha12 만 적는다. 쓰지 못하면 던진다(통과시키지 않음). */
function writeRiskReceipt({ gatesDir, plan, step, commandSha, risk, row, ok, now }) {
	const fs = require("fs");
	const dir = path.join(gatesDir, "deploy-leases");
	fs.mkdirSync(dir, { recursive: true });
	const executedAt = new Date(now).toISOString();
	const file = path.join(dir, `${step.id}-${executedAt.replace(/[:.]/g, "-")}.json`);
	fs.writeFileSync(file, JSON.stringify({
		plan_sha256: row.planSha, plan_id: plan.planId, step: step.id, command_sha256: commandSha, risk: risk.name,
		approved_via: ok.via, approved_at: ok.at, window_expires_at: new Date(ok.windowEndsAt).toISOString(), executed_at: executedAt,
		code_sha256_12: sha256(row.code).slice(0, 12),
	}, null, 2) + "\n", { flag: "wx" });
	return file;
}

/** 위험 단계·선조치 막힘 안내. */
function riskHint(risk, ok, code, label) {
	const minutes = riskWindowMinutes(risk.spec);
	const span = minutes === null ? "(창 설정 오류)" : `${minutes}분`;
	const axRelated = typeof ok?.why === "string" && /^(ax-|no-ax)/.test(ok.why);
	const channel = axRelated ? "AX Messenger" : "디스코드";
	const refFile = axRelated ? AX_FILE : DISCORD_FILE;
	return [
		risk.name === "unverified-step-risk-config"
			? `위험 규칙 설정을 확인하지 못해(${risk.why}) 모든 운영 단계를 위험으로 봅니다. 대화창 입력은 인정하지 않습니다. 승인자 본인의 ${channel} 글만, 글을 올린 시각부터 ${span} 안에 실행할 때만 통과합니다.`
			: `위험 단계(${risk.name}): 대화창 입력은 인정하지 않습니다. 승인자 본인의 ${channel} 글만, 글을 올린 시각부터 ${span} 안에 실행할 때만 통과합니다.`,
		`막힘 사유: ${RISK_WHY[ok.why] || ok.why || "확인 실패"}`,
		`${label}: ${code}  — 승인자가 이 코드를 ${channel} 본인 새 글로 다시 올리면 됩니다(옛 글 수정은 창을 늘리지 않음). 새 글 위치를 gates/${refFile} 에 추가하십시오. 위치가 여럿이면 가장 늦게 올린 글을 씁니다.`,
		"시간이 지났으면 승인자가 같은 코드를 새 글로 다시 올리고 그 새 글 위치를 추가(또는 옛 위치를 지우고 새 위치로 바꿈)해야 합니다.",
	];
}

async function approvalFlow({ ctx, state, now, h, f, rel, review, factLines, hostNote, verdictEarly, readOnlyNoCode = false }) {
	const request = { root: ctx.root, file: f.file, plan: f.plan, sha: f.sha, manifest: review.input_manifest_sha256, sessionId: ctx.sessionId };
	const ctxH = { transcriptPath: ctx.transcriptPath, sessionId: ctx.sessionId, gatesDir: f.gatesDir, repoRoot: ctx.root, approverId: ctx.approverId, fetchImpl: ctx.fetchImpl, discordToken: ctx.discordToken, axApproverId: ctx.axApproverId, axBaseUrl: ctx.axBaseUrl, axToken: ctx.axToken, messages: new Map() };

	// 전체 계획 승인 (검수 통과한 읽기 전용 고정 ops 대본은 사람 승인 코드 단계를 건너뜀)
	let planCh = null;
	let planOk = null;
	if (!readOnlyNoCode) {
		planCh = activeApproval(state, approvalScope(request), f.plan, now);
		planOk = await humanConfirmed(planCh, f.plan, ctxH);
		if (!planOk.ok) {
			// CR-3: reviewer-independent unreviewed flow. Human approval still
			// decides: granted -> ALLOW; missing/invalid -> keep the legacy
			// review-block diagnostics (fail-closed, message-stable).
			if (review && review.review_status === "unreviewed") {
				return { allow: false, audit: { event: "blocked-plan-review", plan: rel, problems: (review.review_problems || []).slice(0, 20) }, reason: reviewBlockedReason(rel, f.sha, review.review_problems) };
			}
			return { allow: false, audit: { event: "plan-approval-requested", plan: rel, plan_sha256: f.sha }, reason: [
				"[Harness] 전체 계획 승인이 아직 없습니다. 아래 승인 보고 양식을 그대로 승인자에게 올리십시오(대화창 또는 디스코드).",
				"",
				renderReport(f.plan, f.sha, review),
				`승인 세션: ${ctx.sessionId} / 계획서: ${f.file}`,
				...factLines,
				"",
				`승인 코드: ${planCh.code}  — 승인자가 대화창에 직접 치거나, 디스코드에 본인 글로 남기면(글 위치를 gates/${DISCORD_FILE} 에 적음) 이 계획 전체가 승인됩니다. 승인은 책임 수용입니다.`,
				"승인 뒤에도 각 단계는 실행 직전에 단계 승인을 받습니다. AI 가 코드를 대신 입력하거나 파일·봇 글로 승인을 만들 수 없습니다.",
				...hostNote,
			].join("\n") };
		}
	}

	// 앞 장애 선조치 보고가 없으면 다음 선조치도 다음 단계도 못 한다.
	const pending = reportPending(state, f.sha, f.gatesDir);
	if (pending) {
		return { allow: false, audit: { event: "blocked-incident-report-pending", plan: rel }, reason: `[Harness] 장애 선조치(${pending.action}, ${pending.at}) 보고가 아직 없습니다. gates/deploy-incident-report-*.md 를 먼저 쓰고 승인자에게 보고하십시오.` };
	}

	// 장애 선조치: 계획 승인 + 독립 판정
	if (f.action) {
		const v = verdictEarly.ok ? verdictEarly : incidentVerdict(f.gatesDir, f.sha, ctx.sessionId, now, ctx.root);
		const actionRisk = v.ok ? entryRisk(f.action, ctx.root) : null;
		if (actionRisk) {
			const ok = planCh ? await riskConfirmed(planCh, f.plan, ctxH, actionRisk, now) : { ok: false, why: "no-discord-ref" };
			if (!ok.ok) {
				return { allow: false, audit: { event: "incident-action-risk-approval-requested", plan: rel, action: f.action.id, risk: actionRisk.name }, reason: [
					`[Harness] 위험 선조치: ${f.plan.planId} / ${f.action.id}. 독립 장애 판정이 있어도 위험 선조치는 계획 승인만으로 실행하지 않습니다.`,
					...riskHint(actionRisk, ok, planCh ? planCh.code : "(계획 승인 코드 없음)", "계획 승인 코드"),
					...hostNote,
				].join("\n") };
			}
			try { writeRiskReceipt({ gatesDir: f.gatesDir, plan: f.plan, step: f.action, commandSha: h, risk: actionRisk, row: planCh, ok, now }); } catch (e) {
				return { allow: false, audit: { event: "blocked-risk-receipt", plan: rel, action: f.action.id, why: e.code || "write-failed" }, reason: `[Harness] 위험 선조치 영수증(gates/deploy-leases)을 쓰지 못해 막습니다: ${e.code || e.message}` };
			}
		}
		if (v.ok) {
			state.incidents.push({ planSha: f.sha, plan: rel, action: f.action.id, command_sha256: h, at: new Date(now).toISOString(), judge: v.judge });
			return { allow: true, expiresAt: approvalExpiresAt(planCh, f.plan), audit: { event: "incident-action-executed", plan: rel, plan_sha256: f.sha, action: f.action.id, judge: v.judge, verdict_file: v.file, approved_by: "plan-approval+independent-incident-verdict" }, notice: `장애 선조치 ${f.action.id} 실행. 실행 직후 gates/deploy-incident-report-*.md 로 보고(무슨 일·한 조치·지금 상태·다음 선택지)하십시오. 보고 전에는 다음 단계 승인을 받을 수 없습니다.` };
		}
		if (!f.step) return { allow: false, audit: { event: "blocked-incident-unverified", plan: rel, why: v.why }, reason: ["[Harness] 장애 선조치 명령이지만 독립 장애 판정이 없습니다.", `- ${v.why}`, "", "실행 세션이 스스로 장애라고 판단할 수 없습니다. node .agents/scripts/approval-plan.mjs judge <계획서> --evidence <확인 결과·헬스·오류 로그> 로 다른 세션 판정을 받으십시오. 개발로 판정되면 멈추고 보고하십시오."].join("\n") };
	}

	// 단계 실행
	const steps = f.plan.scenario;
	const idx = steps.indexOf(f.step);
	const scope = approvalScope(request, f.step);
	const commandSha = sha256(ctx.command);
	if (f.step.branch !== "rollback") {
		for (const prev of steps.slice(0, idx).filter((s) => s.branch !== "rollback")) {
			if (!await stepCommandsComplete(state, request, prev, ctxH)) {
				const why = `${prev.id} 단계가 실제 실행(executed)되지 않음`;
				return { allow: false, audit: { event: "blocked-step-order", plan: rel, step: f.step.id, why }, reason: ["[Harness] 앞 단계가 실제 실행(executed)되지 않아 다음 단계로 넘어갈 수 없습니다.", `- ${why}`, "", `앞 단계(${prev.id}) 명령을 계획서에 적힌 글자 그대로 먼저 실행하고(단계 승인을 거쳐야 실행 기록이 남습니다) 성공 확인(step-ok) 증거를 남기십시오.`, "글자를 덧붙여 돌린 실행이나 step-ok 기록만으로는 실행한 것으로 치지 않습니다."].join("\n") };
			}
			const bad = stepSuccessProblem(f.gatesDir, f.sha, prev.id);
			if (bad) return { allow: false, audit: { event: "blocked-step-order", plan: rel, step: f.step.id, why: bad }, reason: ["[Harness] 앞 단계 성공 확인 전에는 다음 단계 승인을 요청할 수 없습니다.", `- ${bad}`, "", "앞 단계의 성공 확인을 실행해 증거를 남기십시오: node .agents/scripts/approval-plan.mjs step-ok <계획서> <단계> --evidence <확인 출력 파일>. 확인이 실패했으면 계획의 실패 갈림길대로 하고 보고하십시오."].join("\n") };
		}
	}

	if (readOnlyNoCode) {
		const isoNow = new Date(now).toISOString();
		const cwd = ctx.cwd || ctx.root;
		let roCh = state.challenges.find((row) => sameScope(row, scope) && row.readonly === true && row.code === null && row.cwd === cwd && Array.isArray(row.executed));
		if (!roCh) {
			roCh = { ...scope, readonly: true, code: null, cwd, createdAt: isoNow, approvedAt: isoNow, approvedVia: "readonly-no-code", status: "executed", executed: [], closed: isoNow };
			state.challenges.push(roCh);
		}
		if (!roCh.executed.includes(commandSha)) roCh.executed.push(commandSha);
		roCh.executedAt = isoNow;
		return { allow: true, audit: { event: "executed", plan: rel, plan_sha256: f.sha, step: f.step.id, approved_by: "readonly-no-code", readonly: true } };
	}

	const stepCh = activeApproval(state, scope, f.plan, now, { commandSha });
	// 단계 승인은 상태 파일에 적힌 approvedAt 을 믿지 않고 실행할 때마다 사람 입력(대화 기록·디스코드)을 다시 확인한다.
	const risk = entryRisk(f.step, ctx.root);
	{
		const ok = risk ? await riskConfirmed(stepCh, f.plan, ctxH, risk, now) : await humanConfirmed(stepCh, f.plan, ctxH);
		if (!ok.ok) {
			const prev = steps.slice(0, idx).filter((s) => s.branch !== "rollback").pop();
			const prevOut = prev ? stepSuccessSummary(f.gatesDir, prev.id) : null;
			return { allow: false, audit: { event: "step-approval-requested", plan: rel, step: f.step.id }, reason: [
				`[Harness] 단계 승인 필요: ${f.plan.planId} / ${f.step.id}${f.step.branch ? " (되돌리기 갈림길)" : ""}. ${f.step.title}`,
				`승인 세션: ${ctx.sessionId} / 계획서: ${f.file} / sha ${f.sha}`,
				...(prev ? [`앞 단계 ${prev.id} 성공 확인:`, ...(prevOut ? prevOut.split("\n").map((l) => `  ${l}`) : ["  (증거 요약 없음)"])] : []),
				"이 단계 명령:",
				...f.step.commands.map((c) => `  sha ${sha256(c).slice(0, 12)}: ${JSON.stringify(c)}`),
				`성공 확인: ${f.step.success_check}`,
				`실패 시: ${f.step.on_failure}`,
				"",
				...factLines,
				"",
				...(risk ? riskHint(risk, ok, stepCh.code, "단계 승인 코드") : [`단계 승인 코드: ${stepCh.code}  — 승인자가 대화창에 치거나 디스코드 본인 글로 남기면 이 단계 명령이 각각 한 번 통과합니다.`]),
				...hostNote,
			].join("\n") };
		}
		if (risk) {
			try { writeRiskReceipt({ gatesDir: f.gatesDir, plan: f.plan, step: f.step, commandSha, risk, row: stepCh, ok, now }); } catch (e) {
				return { allow: false, audit: { event: "blocked-risk-receipt", plan: rel, step: f.step.id, why: e.code || "write-failed" }, reason: `[Harness] 위험 단계 영수증(gates/deploy-leases)을 쓰지 못해 막습니다: ${e.code || e.message}` };
			}
		}
		stepCh.approvedAt = ok.at;
		stepCh.approvedVia = ok.via;
	}
	stepCh.executed.push(commandSha);
	if (await stepCommandsComplete(state, request, f.step, ctxH, stepCh)) {
		stepCh.status = "executed";
		stepCh.executedAt = new Date(now).toISOString();
	}
	const expiresAt = Math.min(approvalExpiresAt(planCh, f.plan), approvalExpiresAt(stepCh, f.plan));
	return { allow: true, expiresAt, audit: { event: "executed", plan: rel, plan_sha256: f.sha, step: f.step.id, plan_code_sha256_12: sha256(planCh.code).slice(0, 12), step_code_sha256_12: sha256(stepCh.code).slice(0, 12), approved_by: `plan(${planOk.via})+step(${stepCh.approvedVia})` } };
}

module.exports = {
	stillReadOnly,
	stepCommandsComplete,
	approvalFlow,
};
