/**
 * Tool-agnostic WebFetch hook policy.
 *
 * Pure: (toolInput, env?) -> { reason: string } | null.
 * Shared by .claude/hooks/web-fetch-guard.js (Claude/Muse) and
 * .codex/hooks/session-contract-gate.cjs (Codex/OpenCode).
 */

const METADATA_HOSTS = new Set([
	"169.254.169.254",
	"metadata.google.internal",
	"metadata.goog",
]);

const PROD_GATEWAY_TOKEN_RE = /naia-gateway-[a-z0-9-]+(?:\.[a-z0-9-]+)*/gi;

function isMetadataHost(hostname) {
	return (
		METADATA_HOSTS.has(hostname) ||
		hostname.startsWith("169.254.") ||
		hostname.startsWith("fe80:") ||
		hostname.startsWith("::ffff:a9fe:")
	);
}

function isProdGatewayHost(hostname, prodHostFrag) {
	if (!hostname) return false;
	const normalizedHost = hostname.toLowerCase().replace(/\.+$/, "");
	const prodHostFragLower = String(prodHostFrag || "").trim().toLowerCase();
	if (prodHostFragLower && prodHostFragLower !== "naia-gateway-") {
		if (normalizedHost.includes(prodHostFragLower)) return true;
	}
	const labels = normalizedHost.split(".");
	if (labels.some((label) => /^naia-gateway-(?!dev(?:-|$))/i.test(label))) {
		return true;
	}
	return false;
}

function checkWebFetchGuard(toolInput, env = process.env) {
	const rawUrl = String(toolInput?.url || toolInput?.uri || "").trim();
	if (!rawUrl) return null;
	const prodHostFrag = String(env?.PROD_GATEWAY_HOST_FRAGMENT || "naia-gateway-").trim().toLowerCase();

	let parsed = null;
	try {
		parsed = new URL(rawUrl);
	} catch {
		parsed = null;
	}

	if (parsed) {
		if (parsed.protocol === "file:") {
			return { reason: "⛔ [HARNESS] WebFetch file:// 프로토콜 차단 — 로컬 파일은 Read 도구를 사용하세요." };
		}
		const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
		if (isMetadataHost(hostname)) {
			return { reason: "⛔ [HARNESS] WebFetch 클라우드 메타데이터 엔드포인트 접근 차단." };
		}
		if (isProdGatewayHost(hostname, prodHostFrag)) {
			return { reason: "⛔ [HARNESS] WebFetch prod 게이트웨이 접근 차단." };
		}
		return null;
	}

	// Fallback for malformed URLs that fail `new URL(rawUrl)`
	if (/^file:/i.test(rawUrl)) {
		return { reason: "⛔ [HARNESS] WebFetch file:// 프로토콜 차단 — 로컬 파일은 Read 도구를 사용하세요." };
	}
	if (/(?:169\.254\.\d+\.\d+|metadata\.google\.internal|metadata\.goog|fe80:)/i.test(rawUrl)) {
		return { reason: "⛔ [HARNESS] WebFetch 클라우드 메타데이터 엔드포인트 접근 차단." };
	}
	const tokens = rawUrl.match(PROD_GATEWAY_TOKEN_RE) || [];
	if (tokens.some((tok) => isProdGatewayHost(tok.toLowerCase(), prodHostFrag))) {
		return { reason: "⛔ [HARNESS] WebFetch prod 게이트웨이 접근 차단." };
	}
	if (prodHostFrag && prodHostFrag !== "naia-gateway-" && rawUrl.toLowerCase().includes(prodHostFrag)) {
		return { reason: "⛔ [HARNESS] WebFetch prod 게이트웨이 접근 차단." };
	}
	return null;
}

module.exports = {
	checkWebFetchGuard,
};
