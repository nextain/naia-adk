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

// 대화형 Tier 3 agy 세션 안에서 돌려도 결과가 흔들리지 않도록, 모든 어댑터 호출은
// 가짜 bin/agy 를 부모로 둔다(lead-write-guard.test.cjs 의 bin/claude 방식과 같음).
// non-lead 검사는 헤드리스(-p) 조상으로, Tier 3 검사는 role 폴더를 cwd 로 한
// 대화형 조상으로 띄워 바깥 세션의 조상 체인을 가린다.
const agyScratch = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-lead-"));
const fakeAgy = path.join(agyScratch, "bin/agy");
fs.mkdirSync(path.dirname(fakeAgy), { recursive: true });
fs.writeFileSync(fakeAgy, '#!/bin/sh\nnode "$ADAPTER" < "$INPUT"\n');
fs.chmodSync(fakeAgy, 0o755);
test.after(() => fs.rmSync(agyScratch, { recursive: true, force: true }));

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

let agySeq = 0;
function runViaAgy(payload, { geminiConfig, env, headless = true, leadCwd = null }) {
	const input = path.join(agyScratch, `in-${++agySeq}.json`);
	fs.writeFileSync(input, JSON.stringify(payload));
	const res = cp.spawnSync(fakeAgy, headless ? ["-p", "work"] : [], {
		cwd: leadCwd || geminiConfig,
		env: { ...env, ADAPTER: adapterPath, INPUT: input },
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

function run(payload, { geminiConfig, env }) {
	return runViaAgy(payload, { geminiConfig, env, headless: true });
}

function runLead(payload, { geminiConfig, repo, env }) {
	return runViaAgy(payload, { geminiConfig, env, headless: false, leadCwd: repo });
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

test("H-3: subdirectory cwd resolves projectRoot via findProjectRoot to load repo config/tier-profile.json", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const sub = path.join(repo, "packages", "app");
	fs.mkdirSync(sub, { recursive: true });
	fs.mkdirSync(path.join(repo, "config"), { recursive: true });
	// Disable git-push-guard explicitly at repo root; subdirectory cwd must discover it!
	fs.writeFileSync(path.join(repo, "config", "tier-profile.json"), JSON.stringify({
		harness: { guard_modes: { "git-push-guard": false } },
	}));
	const out = run({ tool: "run_command", cwd: sub, tool_input: { CommandLine: "git push --force origin main" } }, { geminiConfig, env });
	assert.equal(out.decision, "allow", "subdirectory cwd must load repo-root tier-profile.json");
});

test("H-3: catastrophicDelete and guard-runpod-create are enforced", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const rmRoot = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "rm -rf /" } }, { geminiConfig, env });
	assert.equal(rmRoot.decision, "deny");
	strictShape(rmRoot);

	const runpod = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "runpodctl pod create --name gpu1" } }, { geminiConfig, env });
	assert.equal(runpod.decision, "deny");
	assert.match(runpod.reason, /RunPod/i);
	strictShape(runpod);
});

test("H-3: manage_task (send_input) and notebook_execution (Code) are enforced", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const taskBad = run({ tool: "manage_task", cwd: repo, tool_input: { Action: "send_input", TaskId: "t1", Input: "git push --force origin main" } }, { geminiConfig, env });
	assert.equal(taskBad.decision, "deny");
	strictShape(taskBad);

	const taskList = run({ tool: "manage_task", cwd: repo, tool_input: { Action: "list" } }, { geminiConfig, env });
	assert.equal(taskList.decision, "allow");

	const nbBad = run({ tool: "notebook_execution", cwd: repo, tool_input: { Code: "import smtplib\nsmtplib.SMTP('smtp.example.com', 587)" } }, { geminiConfig, env });
	assert.equal(nbBad.decision, "deny");
	strictShape(nbBad);

	const nbOk = run({ tool: "notebook_execution", cwd: repo, tool_input: { Code: "print(1 + 1)" } }, { geminiConfig, env });
	assert.equal(nbOk.decision, "allow");
});

test("toolCall schema: toolCall.name/args behave like legacy tool/tool_input", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const denied = run({ toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } }, cwd: repo }, { geminiConfig, env });
	assert.equal(denied.decision, "deny");
	assert.match(denied.reason, /force/i);
	strictShape(denied);
	const target = path.join(repo, "notes.txt");
	const allowed = run({ toolCall: { name: "write_file", args: { Path: target, Content: "hello" } }, cwd: repo }, { geminiConfig, env });
	assert.equal(allowed.decision, "allow");
	strictShape(allowed);
	const sub = run({ toolCall: { name: "invoke_subagent", args: { Task: "summarize" } }, cwd: repo }, { geminiConfig, env });
	assert.equal(sub.decision, "allow");
	strictShape(sub);
});

test("non-lead subagents stay allowed even with write-style fields", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const self = run({ tool: "invoke_subagent", cwd: repo, tool_input: { TypeName: "self", Task: "summarize" } }, { geminiConfig, env });
	assert.equal(self.decision, "allow");
	const flag = run({ tool: "invoke_subagent", cwd: repo, tool_input: { Task: "summarize", EnableWriteTools: true } }, { geminiConfig, env });
	assert.equal(flag.decision, "allow");
});

test("Tier 3 lead: direct repo writes blocked, read-only shell passes", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	fs.writeFileSync(path.join(repo, ".naia-role.json"), JSON.stringify({ role: "lead", lead_guard: { enabled: true } }));
	const auditDir = path.join(__dirname, "..", "..", ".agents", "lead-guard");
	const auditHad = fs.existsSync(auditDir);
	t.after(() => {
		if (!auditHad) fs.rmSync(auditDir, { recursive: true, force: true });
	});
	const target = path.join(repo, "notes.txt");
	const write = runLead({ tool: "write_file", cwd: repo, tool_input: { Path: target, Content: "hello" } }, { geminiConfig, repo, env });
	assert.equal(write.decision, "deny", JSON.stringify(write));
	assert.match(write.reason, /3층|Tier 3/);
	strictShape(write);
	const shellWrite = runLead({ tool: "run_command", cwd: repo, tool_input: { CommandLine: `echo hi > ${target}` } }, { geminiConfig, repo, env });
	assert.equal(shellWrite.decision, "deny");
	strictShape(shellWrite);
	const read = runLead({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git status" } }, { geminiConfig, repo, env });
	assert.equal(read.decision, "allow");
	const allowedDoc = path.join(repo, "docs", "common", "lead", "memo.md");
	fs.mkdirSync(path.dirname(allowedDoc), { recursive: true });
	const docWrite = runLead({ tool: "write_file", cwd: repo, tool_input: { Path: allowedDoc, Content: "memo" } }, { geminiConfig, repo, env });
	assert.equal(docWrite.decision, "allow", JSON.stringify(docWrite));
});

test("Tier 3 lead: subagent impl/review bypasses denied, research allowed", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	fs.writeFileSync(path.join(repo, ".naia-role.json"), JSON.stringify({ role: "lead", lead_guard: { enabled: true } }));
	const research = runLead({ tool: "invoke_subagent", cwd: repo, tool_input: { Task: "summarize the codebase" } }, { geminiConfig, repo, env });
	assert.equal(research.decision, "allow", JSON.stringify(research));
	strictShape(research);
	for (const bad of [
		{ Task: "run r1 review of the changes" },
		{ Task: "adversarial review of the diff" },
		{ TypeName: "self", Task: "explore the repo" },
		{ Task: "explore the repo", EnableWriteTools: true },
		{ role: "reviewer", Task: "check the diff" },
	]) {
		const out = runLead({ tool: "invoke_subagent", cwd: repo, tool_input: bad }, { geminiConfig, repo, env });
		assert.equal(out.decision, "deny", JSON.stringify(bad));
		strictShape(out);
	}
});

function commitFile(repo, env, rel, body) {
	const full = path.join(repo, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, body);
	cp.execFileSync("git", ["add", rel], { cwd: repo, env });
	cp.execFileSync("git", ["commit", "-qm", `update ${rel}`], { cwd: repo, env });
	return cp.execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();
}

test("NAIA_RECEIPT_PUSH_GATE=1: code push denied without receipt, docs-only allowed", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	const ledger = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-ledger-"));
	t.after(() => fs.rmSync(ledger, { recursive: true, force: true }));
	const gated = { ...env, NAIA_RECEIPT_PUSH_GATE: "1", NAIA_WORK_LEDGER_DIR: ledger };
	commitFile(repo, gated, "docs/guide.md", "hello\n");
	const docsOnly = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git push origin main" } }, { geminiConfig, env: gated });
	assert.equal(docsOnly.decision, "allow", JSON.stringify(docsOnly));
	const head = commitFile(repo, gated, "scripts/tool.mjs", "export const x = 1;\n");
	const noReceipt = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git push origin main" } }, { geminiConfig, env: gated });
	assert.equal(noReceipt.decision, "deny");
	assert.match(noReceipt.reason, /receipt/i);
	const receipts = path.join(ledger, "receipts", "editor");
	fs.mkdirSync(receipts, { recursive: true });
	fs.writeFileSync(path.join(receipts, "rcpt-0123456789abcdef01234567.json"), JSON.stringify({
		schema: 2,
		role: "editor",
		card_id: "card-1",
		attempt_id: "w1",
		reviewed_sha: head,
		origin_sha256: "9f2c4a7e1b5d8036f4a9c2d7e5b1083f4a9c2d7e5b1083f4a9c2d7e5b1083f4",
		scope_mode: "full",
		verdict: "PASS",
		verified_at: "2026-12-15T00:00:00.000Z",
	}));
	const withReceipt = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git push origin main" } }, { geminiConfig, env: gated });
	assert.equal(withReceipt.decision, "allow", JSON.stringify(withReceipt));
});

test("receipt gate off by default: code push without receipt is not receipt-blocked", (t) => {
	const { geminiConfig, repo, env } = setup(t);
	commitFile(repo, env, "scripts/tool.mjs", "export const x = 1;\n");
	const out = run({ tool: "run_command", cwd: repo, tool_input: { CommandLine: "git push origin main" } }, { geminiConfig, env });
	assert.ok(out.decision === "allow" || !/receipt-push-gate/.test(out.reason || ""), JSON.stringify(out));
});
