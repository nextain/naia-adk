"use strict";
/**
 * Harness 1a guard modes (CR-4b/CR-4d) — single source of truth.
 *
 * Reads optional guard-mode overrides EXCLUSIVELY from tier-profile.json
 * (`harness.guard_modes`). NEVER from config/deploy-gate.json (which is
 * git-clean & sha256-pinned by the deploy gate).
 *
 * Defaults when tier-profile.json is missing or corrupt:
 *   - 5 hard-block classes ON (fail-closed: reversible work stays guarded),
 *   - 12 workflow guards OFF by default (zero process spawns on reversible work),
 *   - 2 credit-path guards (`scheduled-task-gate`, `subagent-spawn-guard`)
 *     configurable ON until Azure Budgets are live.
 *
 * Telemetry: append 1 line of JSONL ONLY on block (zero writes on allow,
 * zero agent wakes) with a 5 MB rotation cap.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

// 5 irreversible classes — always evaluated in-process by 1 dispatcher per runtime.
const HARD_BLOCK_GUARDS = [
	// 1. Production mutation / deploy
	"deploy-guard",
	"prod-gateway-guard",
	"gcs-guard",
	// 2. Force-push / destructive delete
	"destructive-git-guard",
	"catastrophic-delete-guard",
	"git-push-guard",
	// 3. External send / publish
	"email-send-guard",
	"pr-guard",
	"remote-identity-gate",
	// 4. Secret exposure
	"commit-secret-gate",
	"protected-path-guard",
	"protected-path-command-guard",
	"web-fetch-guard",
	// 5. Billing / payment
	"guard-runpod-create",
];

// 12 reversible/workflow guards — OFF by default in 1a (zero process spawns).
const WORKFLOW_GUARDS = [
	"session-contract-gate",
	"request-contract",
	"commit-guard",
	"rdd-experiment-guard",
	"artifact-drift-guard",
	"design-doc-guard",
	"copy-file-guard",
	"lead-write-guard",
	"plan-review-write-guard",
	"protected-path-read-guard",
	"beh-pretool",
	"subagent-model-guard",
];

// 2 credit-path guards — stay ON until Azure Budgets + Action Groups are live.
const CREDIT_GUARDS = [
	"scheduled-task-gate",
	"subagent-spawn-guard",
];

const ALL_KNOWN_GUARDS = [...HARD_BLOCK_GUARDS, ...WORKFLOW_GUARDS, ...CREDIT_GUARDS];

// Hook script file (basename) -> guard class. Unknown hook files default to RUN
// (fail-closed: an unlisted gate is never silently skipped).
const HOOK_FILE_TO_GUARD = {
	"deploy-guard.js": "deploy-guard",
	"prod-gateway-guard.js": "prod-gateway-guard",
	"gcs-guard.js": "gcs-guard",
	"destructive-git-guard.js": "destructive-git-guard",
	"catastrophic-delete-guard.js": "catastrophic-delete-guard",
	"git-push-guard.js": "git-push-guard",
	"email-send-guard.js": "email-send-guard",
	"pr-guard.js": "pr-guard",
	"remote-identity-gate.js": "remote-identity-gate",
	"commit-secret-gate.js": "commit-secret-gate",
	"protected-path-guard.js": "protected-path-guard",
	"protected-path-command-guard.js": "protected-path-command-guard",
	"web-fetch-guard.js": "web-fetch-guard",
	"guard-runpod-create.cjs": "guard-runpod-create",
	"session-contract-gate.js": "session-contract-gate",
	"request-contract.js": "request-contract",
	"commit-guard.js": "commit-guard",
	"rdd-experiment-guard.js": "rdd-experiment-guard",
	"artifact-drift-guard.js": "artifact-drift-guard",
	"design-doc-guard.js": "design-doc-guard",
	"copy-file-guard.js": "copy-file-guard",
	"lead-write-guard.js": "lead-write-guard",
	"plan-review-write-guard.js": "plan-review-write-guard",
	"protected-path-read-guard.js": "protected-path-read-guard",
	"beh-pretool.js": "beh-pretool",
	"subagent-model-guard.js": "subagent-model-guard",
	"scheduled-task-gate.js": "scheduled-task-guard",
	"subagent-spawn-guard.js": "subagent-spawn-guard",
};

const TELEMETRY_MAX_BYTES = 5 * 1024 * 1024;

function telemetryPath(env = process.env) {
	if (env.NAIA_HARNESS_TELEMETRY_DIR) return path.join(env.NAIA_HARNESS_TELEMETRY_DIR, "gate-blocks.jsonl");
	return path.join(os.homedir(), ".local", "state", "naia-harness", "gate-blocks.jsonl");
}

function defaultModes() {
	const modes = {};
	for (const g of HARD_BLOCK_GUARDS) modes[g] = true;
	for (const g of WORKFLOW_GUARDS) modes[g] = false;
	for (const g of CREDIT_GUARDS) modes[g] = true;
	return modes;
}

/**
 * Load effective guard modes for a project root. Only
 * `<root>/config/tier-profile.json` (`harness.guard_modes`) is consulted.
 * Missing file, unreadable file, corrupt JSON, or a non-object guard_modes
 * table all fall back to defaults (hard blocks ON). Unknown guard names in
 * the file are ignored. Returns { modes, source } where source is one of
 * "tier-profile" | "default-missing" | "default-corrupt".
 */
function loadGuardModes(projectRoot, env = process.env) {
	const defaults = defaultModes();
	if (!projectRoot || typeof projectRoot !== "string") return { modes: defaults, source: "default-missing" };
	const profilePath = path.join(projectRoot, "config", "tier-profile.json");
	let raw;
	try {
		const st = fs.statSync(profilePath);
		if (!st.isFile()) return { modes: defaults, source: "default-missing" };
		raw = fs.readFileSync(profilePath, "utf8");
	} catch {
		return { modes: defaults, source: "default-missing" };
	}
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch {
		return { modes: defaults, source: "default-corrupt" };
	}
	const table = doc && typeof doc === "object" && !Array.isArray(doc) ? doc.harness : null;
	const overrides = table && typeof table === "object" && !Array.isArray(table) ? table.guard_modes : null;
	if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
		return { modes: defaults, source: doc?.harness === undefined ? "default-missing" : "default-corrupt" };
	}
	const modes = { ...defaults };
	for (const [name, value] of Object.entries(overrides)) {
		if (!ALL_KNOWN_GUARDS.includes(name)) continue;
		if (HARD_BLOCK_GUARDS.includes(name)) {
			// Hard blocks are fail-closed: an explicit `false` is honored only
			// when the whole table is well-formed (it is, here), but a
			// missing entry stays ON. Explicit false is allowed (operator opt-out).
			modes[name] = value !== false;
		} else {
			modes[name] = value === true;
		}
	}
	return { modes, source: "tier-profile" };
}

function isGuardEnabled(name, modes) {
	const table = modes && typeof modes === "object" ? modes : defaultModes();
	if (HARD_BLOCK_GUARDS.includes(name)) return table[name] !== false;
	return table[name] === true;
}

/** Map a hook script path to its guard class, or null when unlisted. */
function guardForHook(hookPath) {
	if (typeof hookPath !== "string" || !hookPath) return null;
	return HOOK_FILE_TO_GUARD[path.basename(hookPath)] || null;
}

/**
 * Whether a hook script should run. Unlisted hook files run (fail-closed);
 * listed guards follow the loaded modes.
 */
function shouldRunHook(hookPath, modes) {
	const guard = guardForHook(hookPath);
	if (!guard) return true;
	return isGuardEnabled(guard, modes);
}

/**
 * Block-only 1-line JSONL telemetry. Appends a single line on block; writes
 * nothing on allow. Rotates (truncates) the file when it exceeds 5 MB.
 * Never throws (telemetry must not break the gate).
 */
function emitBlockTelemetry(entry, env = process.env) {
	try {
		const file = telemetryPath(env);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		let size = 0;
		try { size = fs.statSync(file).size; } catch {}
		const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
		if (size + Buffer.byteLength(line) > TELEMETRY_MAX_BYTES) {
			fs.writeFileSync(file, line);
			return { path: file, rotated: true };
		}
		fs.appendFileSync(file, line);
		return { path: file, rotated: false };
	} catch {
		return { path: null, rotated: false };
	}
}

module.exports = {
	HARD_BLOCK_GUARDS,
	WORKFLOW_GUARDS,
	CREDIT_GUARDS,
	ALL_KNOWN_GUARDS,
	HOOK_FILE_TO_GUARD,
	TELEMETRY_MAX_BYTES,
	telemetryPath,
	defaultModes,
	loadGuardModes,
	isGuardEnabled,
	guardForHook,
	shouldRunHook,
	emitBlockTelemetry,
};
