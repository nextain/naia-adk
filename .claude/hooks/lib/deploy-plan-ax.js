"use strict";
// Plan gate responsibility: ax-confirmation (CR-1).
//
// Verifies CEO human approval posted in AX Messenger using the EXISTING
// filtered endpoint (packages/server/src/routes/portal-messenger.ts:694-713):
//   GET /api/portal/messenger/channels/:id/messages
//     ?authorKind=human&authorId=<approverAxId>&since=<ms>&limit=100[&before=<id>]
// There is NO GET /messages/:msgId route: paginate with the `before` cursor
// (up to 10 pages, stop early when a page returns fewer than 100 messages).
const AX_PAGE_LIMIT = 100;
const AX_MAX_PAGES = 10;

/**
 * 승인자 본인 AX Messenger 글에 code 가 있는가. 메시지는 AI 가 준 파일이 아니라
 * AX Portal REST 에서 직접 받는다.
 * 작성자 = approverAxId(인스턴스 설정값), 사람 글만 인정, 삭제된 글 불인정,
 * 글 시각은 코드 발급 뒤·만료 전, 글 본문은 코드와 정확히 일치.
 */
async function axConfirms({ code, sinceIso, refs, approverId, expectedApproverId, baseUrl, token, fetchImpl = globalThis.fetch, until = Infinity, messages }) {
	const configuredId = expectedApproverId !== undefined ? expectedApproverId : approverId;
	if (typeof approverId !== "string" || !approverId.trim() || typeof configuredId !== "string" || !configuredId.trim()) {
		return { ok: false, why: "ax-approver-id-unset" };
	}
	if (String(approverId) !== String(configuredId)) {
		return { ok: false, why: "ax-approver-id-mismatch" };
	}
	if (typeof baseUrl !== "string" || !baseUrl.trim()) return { ok: false, why: "ax-base-url-missing" };
	if (typeof token !== "string" || !token) return { ok: false, why: "ax-token-unavailable" };
	const since = Date.parse(sinceIso);
	if (!Number.isFinite(since)) return { ok: false, why: "invalid-issuance-time" };
	const untilMs = until === Infinity ? Infinity : Number(until);
	const prefix = `${baseUrl.replace(/\/+$/, "")}/api/portal/messenger`;
	const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
	let lastHttpErr = null;
	for (const r of Array.isArray(refs) ? refs : []) {
		if (!r || r.code !== code || !r.channelId || !r.messageId) continue;
		const key = `ax:${r.channelId}/${r.messageId}`;
		let hit = messages?.get(key);
		if (!hit) {
			let before;
			let found = null;
			let failed = false;
			for (let page = 0; page < AX_MAX_PAGES; page++) {
				const qs = new URLSearchParams({
					authorKind: "human",
					authorId: String(approverId),
					since: String(since),
					limit: String(AX_PAGE_LIMIT),
					...(before ? { before } : {}),
				});
				let res;
				try {
					res = await fetchImpl(`${prefix}/channels/${encodeURIComponent(r.channelId)}/messages?${qs}`, { headers, redirect: "error", signal: AbortSignal.timeout(10000) });
				} catch { failed = true; break; }
				if (!res?.ok) { lastHttpErr = `ax-http-${res?.status ?? "unknown"}`; failed = true; break; }
				let body;
				try { body = await res.json(); }
				catch { failed = true; break; }
				const list = Array.isArray(body?.messages) ? body.messages : [];
				found = list.find((m) => String(m?.id) === String(r.messageId)) || null;
				if (found) break;
				if (list.length < AX_PAGE_LIMIT) break;
				before = list[list.length - 1]?.id;
				if (before === undefined) break;
			}
			if (failed) continue;
			if (found) {
				hit = {
					id: found.id,
					channel_id: found.channel_id,
					body: found.body,
					author_id: found.author_id,
					author_kind: found.author_kind,
					deleted_at: found.deleted_at,
					created_at: found.created_at,
					via: `ax:${r.channelId}/${r.messageId}`,
					who: found.author_id,
				};
				messages?.set(key, hit);
			} else {
				continue;
			}
		}
		if (!hit || String(hit.id) !== String(r.messageId)) continue;
		if (hit.via !== `ax:${r.channelId}/${r.messageId}`) continue;
		if (hit.channel_id !== undefined && String(hit.channel_id) !== String(r.channelId)) continue;
		if (hit.deleted_at) continue;
		if (hit.author_kind !== "human") continue;
		if (String(hit.author_id) !== String(approverId)) continue;
		if (String(hit.body ?? "").trim() !== code) continue;
		const posted = Number(hit.created_at);
		if (!Number.isFinite(posted) || posted < since || posted >= untilMs) continue;
		const postedAt = new Date(posted).toISOString();
		return { ok: true, at: postedAt, postedAt, via: hit.via, who: hit.who };
	}
	return { ok: false, why: lastHttpErr || "no-ax-confirmation" };
}

module.exports = {
	AX_PAGE_LIMIT,
	AX_MAX_PAGES,
	axConfirms,
};
