#!/usr/bin/env node
/**
 * WebFetch Guard Hook (PreToolUse on WebFetch) — Claude/Muse adapter.
 * Policy: shared tool-agnostic .agents/hooks/policies/web-fetch.js -> checkWebFetchGuard.
 * Blocks file://, cloud metadata endpoints, and prod-gateway URLs. Fail-closed.
 */
const path = require("path");
const BLOCK_UNVERIFIED = "[Harness] WebFetch policy could not be verified (fail-closed).";
const emit = (reason) => process.stdout.write(JSON.stringify({ decision: "block", reason }));

let P;
try {
	P = require(path.join(__dirname, "..", "..", ".agents", "hooks", "policies", "web-fetch.js"));
} catch {
	emit("[Harness] WebFetch policy module is unavailable (fail-closed).");
	process.exit(0);
}

(async () => {
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	let data;
	try {
		data = JSON.parse(input);
	} catch {
		emit(BLOCK_UNVERIFIED);
		return;
	}
	const hit = P.checkWebFetchGuard(data?.tool_input || data?.parameters || {}, process.env);
	if (hit && hit.reason) emit(hit.reason);
})().catch(() => { emit(BLOCK_UNVERIFIED); }).finally(() => process.exit(0));
