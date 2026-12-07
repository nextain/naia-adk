/**
 * Tool-agnostic WebFetch hook policy.
 *
 * Pure: (toolInput, env?) -> { reason: string } | null.
 * Shared by .claude/hooks/web-fetch-guard.js (Claude/Muse) and
 * .codex/hooks/session-contract-gate.cjs (Codex/OpenCode).
 */

function checkWebFetchGuard(toolInput, env = process.env) {
	const rawUrl = String(toolInput?.url || toolInput?.uri || "").trim();
	if (!rawUrl) return null;
	if (/^file:/i.test(rawUrl)) {
		return { reason: "⛔ [HARNESS] WebFetch file:// 프로토콜 차단 — 로컬 파일은 Read 도구를 사용하세요." };
	}
	if (/\/\/(?:169\.254\.169\.254|metadata\.google\.internal|metadata\.goog)(?:[:/]|$)/i.test(rawUrl)) {
		return { reason: "⛔ [HARNESS] WebFetch 클라우드 메타데이터 엔드포인트 접근 차단." };
	}
	const prodHostFrag = env.PROD_GATEWAY_HOST_FRAGMENT || "naia-gateway-";
	if (
		/naia-gateway-\d{6,}\.[a-z0-9-]+\.run\.app/i.test(rawUrl) &&
		rawUrl.toLowerCase().includes(prodHostFrag.toLowerCase()) &&
		!/naia-gateway-dev-/i.test(rawUrl)
	) {
		return { reason: "⛔ [HARNESS] WebFetch prod 게이트웨이 접근 차단." };
	}
	return null;
}

module.exports = {
	checkWebFetchGuard,
};
