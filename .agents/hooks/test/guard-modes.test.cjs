"use strict";
// CR-4b/CR-4d: Harness 1a guard modes + block-only telemetry.
// Guard overrides come EXCLUSIVELY from tier-profile.json (harness.guard_modes),
// NEVER from config/deploy-gate.json. Missing/corrupt profile -> fail-closed on
// the 5 hard-block classes, everything else allowed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const modes = require("../core/guard-modes.cjs");

function tmpRoot(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-modes-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeTierProfile(root, doc) {
	const dir = path.join(root, "config");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "tier-profile.json"), typeof doc === "string" ? doc : JSON.stringify(doc));
}

test("missing tier-profile.json -> 5 hard-block classes ON, 12 workflow OFF, 2 credit ON", () => {
	const { modes: m, source } = modes.loadGuardModes(path.join(os.tmpdir(), "guard-modes-no-such-dir-xyz"));
	assert.equal(source, "default-missing");
	for (const g of modes.HARD_BLOCK_GUARDS) assert.equal(modes.isGuardEnabled(g, m), true, g);
	for (const g of modes.WORKFLOW_GUARDS) assert.equal(modes.isGuardEnabled(g, m), false, g);
	for (const g of modes.CREDIT_GUARDS) assert.equal(modes.isGuardEnabled(g, m), true, g);
});

test("corrupt tier-profile.json -> fail-closed defaults", (t) => {
	const root = tmpRoot(t);
	writeTierProfile(root, "{not json");
	const { modes: m, source } = modes.loadGuardModes(root);
	assert.equal(source, "default-corrupt");
	for (const g of modes.HARD_BLOCK_GUARDS) assert.equal(modes.isGuardEnabled(g, m), true, g);
	for (const g of modes.WORKFLOW_GUARDS) assert.equal(modes.isGuardEnabled(g, m), false, g);
});

test("explicit harness.guard_modes overrides are honored; unknown names ignored", (t) => {
	const root = tmpRoot(t);
	writeTierProfile(root, { schema: "tier-profile/v1", harness: { guard_modes: { "design-doc-guard": true, "scheduled-task-gate": false, "nope-guard": true } } });
	const { modes: m, source } = modes.loadGuardModes(root);
	assert.equal(source, "tier-profile");
	assert.equal(modes.isGuardEnabled("design-doc-guard", m), true);
	assert.equal(modes.isGuardEnabled("scheduled-task-gate", m), false);
	assert.equal(modes.isGuardEnabled("commit-guard", m), false);
	assert.equal(modes.isGuardEnabled("deploy-guard", m), true);
	assert.ok(!Object.keys(m).includes("nope-guard"));
});

test("config/deploy-gate.json guard toggles are NEVER read", (t) => {
	const root = tmpRoot(t);
	const dir = path.join(root, "config");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "deploy-gate.json"), JSON.stringify({ harness: { guard_modes: { "deploy-guard": false, "commit-guard": true } } }));
	const { modes: m } = modes.loadGuardModes(root);
	assert.equal(modes.isGuardEnabled("deploy-guard", m), true, "deploy-gate.json must not disable hard blocks");
	assert.equal(modes.isGuardEnabled("commit-guard", m), false, "deploy-gate.json must not enable workflow guards");
});

test("shouldRunHook: unknown hooks run (fail-closed); disabled workflow hooks skip", (t) => {
	const root = tmpRoot(t);
	const { modes: m } = modes.loadGuardModes(root);
	assert.equal(modes.shouldRunHook("deploy-guard.js", m), true);
	assert.equal(modes.shouldRunHook("/x/.claude/hooks/git-push-guard.js", m), true);
	assert.equal(modes.shouldRunHook("commit-guard.js", m), false);
	assert.equal(modes.shouldRunHook("some-new-guard.js", m), true);
	assert.equal(modes.guardForHook("session-contract-gate.js"), "session-contract-gate");
	assert.equal(modes.guardForHook("unknown.js"), null);
});

test("force-push DENIED and status ALLOWED with missing tier-profile (hard blocks fail-closed)", (t) => {
	const root = tmpRoot(t);
	const { modes: m } = modes.loadGuardModes(root);
	assert.equal(modes.isGuardEnabled("git-push-guard", m), true);
	const git = require("../policies/bash-git.cjs");
	const blocked = git.gitPush("git push --force origin main", { cwd: root });
	assert.ok(blocked && blocked.reason, "git push --force must be denied");
	const allowed = git.gitPush("git status", { cwd: root });
	assert.equal(allowed, null, "git status must pass");
});

test("block-only 1-line JSONL telemetry with 5 MB rotation cap; never throws", (t) => {
	const teleDir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-blocks-test-"));
	t.after(() => fs.rmSync(teleDir, { recursive: true, force: true }));
	const env = { ...process.env, NAIA_HARNESS_TELEMETRY_DIR: teleDir };
	const file = modes.telemetryPath(env);
	const r1 = modes.emitBlockTelemetry({ guard: "git-push-guard", event: "blocked-force-push" }, env);
	assert.equal(r1.path, file);
	assert.equal(r1.rotated, false);
	const lines = fs.readFileSync(file, "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	assert.equal(JSON.parse(lines[0]).guard, "git-push-guard");
	// Rotation: prefill beyond the cap, next block truncates to one line.
	fs.writeFileSync(file, `${"x".repeat(modes.TELEMETRY_MAX_BYTES)}\n`);
	const r2 = modes.emitBlockTelemetry({ guard: "deploy-guard", event: "blocked-plan-review" }, env);
	assert.equal(r2.rotated, true);
	assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 1);
	// Never throws, even on an unwritable base (ENOTDIR through a regular file).
	// NOTE: recursive mkdirSync under /proc hangs on Linux — never use /proc here.
	const notDir = path.join(teleDir, "not-a-dir");
	fs.writeFileSync(notDir, "x");
	assert.doesNotThrow(() => modes.emitBlockTelemetry({ guard: "x" }, { ...env, NAIA_HARNESS_TELEMETRY_DIR: path.join(notDir, "sub") }));
});
