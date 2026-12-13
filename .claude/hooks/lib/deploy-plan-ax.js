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
	for (const r of Array.isArray(refs) ? refs : []) {
		if (!r || r.code !== code || !r.channelId || !r.messageId) continue;
		const key = `${r.channelId}/${r.messageId}`;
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
				if (!res?.ok) return { ok: false, why: `ax-http-${res?.status ?? "unknown"}` };
				let body;
				try { body = await res.json(); }
				catch { failed = true; break; }
				const list = Array.isArray(body?.messages) ? body.messages : [];
				found = list.find((m) =>
					String(m?.id) === String(r.messageId) && !m?.deleted_at &&
					m?.author_kind === "human" && String(m?.author_id) === String(approverId) &&
					(m?.channel_id === undefined || String(m.channel_id) === String(r.channelId)) &&
					Number(m?.created_at) >= since && Number(m?.created_at) <= untilMs &&
					String(m?.body ?? "").trim() === code
				) || null;
				if (found) break;
				if (list.length < AX_PAGE_LIMIT) break;
				before = list[list.length - 1]?.id;
				if (before === undefined) break;
			}
			if (failed) continue;
			if (found) {
				hit = { id: found.id, postedAt: new Date(Number(found.created_at)).toISOString(), via: `ax:${r.channelId}/${r.messageId}`, who: found.author_id };
				messages?.set(key, hit);
			} else {
				continue;
			}
		}
		if (!hit || String(hit.id) !== String(r.messageId)) continue;
		if (hit.via !== `ax:${r.channelId}/${r.messageId}`) continue;
		const posted = Date.parse(hit.postedAt);
		if (!Number.isFinite(posted) || posted < since || posted >= (untilMs === Infinity ? Infinity : untilMs)) continue;
		// Body exact-match was already verified against the fetched message.
		return { ok: true, at: hit.postedAt, postedAt: hit.postedAt, via: hit.via, who: hit.who };
	}
	return { ok: false, why: "no-ax-confirmation" };
}

module.exports = {
	AX_PAGE_LIMIT,
	AX_MAX_PAGES,
	axConfirms,
};
