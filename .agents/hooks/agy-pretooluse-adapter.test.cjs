#!/usr/bin/env node
"use strict";
// agy-pretooluse-adapter unit tests: cwd handling from ~/.gemini/config,
// 5 hard-block enforcement, strict protojson, and allow-paths.
const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const adapterPath = path.join(__dirname, "agy-pretooluse-adapter.cjs");

function setup(t) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-home-"));
	const geminiConfig = path.join(home, ".gemini", "config");
	fs.mkdirSync(geminiConfig, { recursive: true });
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-repo-"));
	cp.execFileSync("git", ["init", "-q", repo]);
	cp.execFileSync("git", ["-C", repo, "config", "user.email", "test@localhost"]);
	cp.execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
	const teleDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tele-"));
	t.after(() => {
		for (const d of [home, repo, teleDir]) fs.rmSync(d, { recursive: true, force: true });
	});
	const env = { ...process.env, NAIA_HARNESS_TELEMETRY_DIR: teleDir, HOME: home };
	return { home, geminiConfig, repo, teleDir, env };
}

function run(payload, { geminiConfig, env }) {
	const res = cp.spawnSync(process.execPath, [adapterPath], {
		input: JSON.stringify(payload),
		cwd: geminiConfig,
		env,
		encoding: "utf8",
		timeout: 30000,
	});
	assert.equal(res.error, undefined, res.error?.message);
	assert.equal(res.status, 0, res.stderr);
	const out = JSON.parse(res.stdout.trim());
	const keys = Object.keys(out).sort();
	assert.ok(keys.length === 1 || (keys.length === 2 && keys.includes("reason")), `strict protojson, got keys: ${keys}`);
	assert.ok(out.decision === "deny" || out.decision === "allow");
	return out;
}

function strictShape(out) {
	if (out.decision === "deny") assert.deepEqual(Object.keys(out).sort(), ["decision", "reason"]);
	else assert.deepEqual(Object.keys(out), ["decision"]);
}

test("launched from ~/.gemini/config: chdir into payload.cwd, normal edit allowed", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const target = path.join(repo, "notes.txt");
	const out = run({ tool: "write_file", cwd: repo, tool_input: { Path: target, Content: "hello" } }, { geminiConfig, env });
	assert.equal(out.decision, "allow");
	strictShape(out);
});

test("blocks force-push", (t) => {
	const { geminiConfig, repo, env, teleDir } = setup(t);
	const out = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git push --force origin main" } }, { geminiConfig, env });
	assert.equal(out.decision, "deny");
	assert.match(out.reason, /force/i);
	strictShape(out);
	const lines = fs.readFileSync(path.join(teleDir, "gate-blocks.jsonl"), "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	assert.equal(JSON.parse(lines[0]).guard, "git-push-guard");
});

test("blocks unapproved deploy", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const out = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "az containerapp update -n sample-web-prod -g rg --image x:v2" } }, { geminiConfig, env });
	assert.equal(out.decision, "deny");
	strictShape(out);
});

test("blocks forged mail session; allows normal reads", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const denied = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "node mail-send.mjs send d.json --session fake" } }, { geminiConfig, env });
	assert.equal(denied.decision, "deny");
	assert.match(denied.reason, /--session/);
	const read = run({ tool: "read_file", cwd: repo, tool_input: { Path: path.join(repo, "notes.txt") } }, { geminiConfig, env });
	assert.equal(read.decision, "allow");
	const allowed = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git status" } }, { geminiConfig, env });
	assert.equal(allowed.decision, "allow");
	strictShape(allowed);
});

test("maps edit_file, invoke_subagent, run_workflow", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const edit = run({ tool: "edit_file", cwd: repo, tool_input: { TargetFile: path.join(repo, "notes.txt"), edits: [{ old: "a", new: "b" }] } }, { geminiConfig, env });
	assert.equal(edit.decision, "allow");
	const sub = run({ tool: "invoke_subagent", cwd: repo, tool_input: { Task: "summarize" } }, { geminiConfig, env });
	assert.equal(sub.decision, "allow");
	const flowOk = run({ tool: "run_workflow", cwd: repo, tool_input: { Script: "echo hello" } }, { geminiConfig, env });
	assert.equal(flowOk.decision, "allow");
	const flowBad = run({ tool: "run_workflow", cwd: repo, tool_input: { Script: "git push --force origin main" } }, { geminiConfig, env });
	assert.equal(flowBad.decision, "deny");
});

test("missing or invalid cwd is denied fail-closed", (t) => {
	const { geminiConfig, env } = setup(t);
	const noCwd = run({ tool: "run_command", tool_input: { CommandLine: "echo hi" } }, { geminiConfig, env });
	assert.equal(noCwd.decision, "deny");
	const badCwd = run({ tool: "run_command", cwd: "/no/such/dir-xyz", tool_input: { CommandLine: "echo hi" } }, { geminiConfig, env });
	assert.equal(badCwd.decision, "deny");
	const fileCwd = run({ tool: "run_command", cwd: adapterPath, tool_input: { CommandLine: "echo hi" } }, { geminiConfig, env });
	assert.equal(fileCwd.decision, "deny");
});

test("non-JSON stdin is denied with strict shape and exit 0", (t) => {
	const { geminiConfig, env } = setup(t);
	const res = cp.spawnSync(process.execPath, [adapterPath], { input: "not json{", cwd: geminiConfig, env, encoding: "utf8", timeout: 15000 });
	assert.equal(res.status, 0);
	const out = JSON.parse(res.stdout.trim());
	assert.equal(out.decision, "deny");
	strictShape(out);
});
