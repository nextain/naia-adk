#!/usr/bin/env node
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { commit } = require("./bash.js");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "commit-review-policy-"));

function git(...args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function check() {
	return commit("git commit -m test", { cwd: root });
}

function digest() {
	const diff = execFileSync("git", ["diff", "--cached", "--binary", "--no-ext-diff", "--", ".", ":(exclude).agents/progress/**"], { cwd: root });
	return require("crypto").createHash("sha256").update(diff).digest("hex");
}

function cleanProgress(overrides = {}) {
	const hash = digest();
	return {
		repo: "nextain/example", issue: "X", task_id: "issue-1", current_phase: "sync_verify",
		review_log: { task_id: "issue-1", phase: "review", result: "2_consecutive_clean", staged_diff_sha256: hash, rounds: cleanRounds() },
		post_test_review_log: { task_id: "issue-1", phase: "integration", result: "2_consecutive_clean", staged_diff_sha256: hash, rounds: cleanRounds() },
		...overrides,
	};
}

function cleanRounds() {
	return [
		{ reviewer: "reviewer-a", verdict: "clean", reviewed_at: "2026-07-21T00:00:00Z" },
		{ reviewer: "reviewer-b", verdict: "clean", reviewed_at: "2026-07-21T00:01:00Z" },
	];
}

function writeProgress(value) {
	fs.mkdirSync(path.join(root, ".agents", "progress"), { recursive: true });
	fs.writeFileSync(path.join(root, ".agents", "progress", "work.json"), JSON.stringify(value));
}

try {
	git("init", "-q");
	git("remote", "add", "origin", "https://github.com/nextain/example.git");
	fs.writeFileSync(path.join(root, "code.js"), "changed\n");
	git("add", "code.js");
	assert.strictEqual(check(), null, "repos without .agents/progress are not phase-gated");
	writeProgress({ issue: "X", issue_url: "https://github.com/nextain/example/issues/1", current_phase: "build" });
	assert(check(), "commits before sync_verify must block");
	assert(commit("cd elsewhere && git commit -m test", { cwd: root }), "compound commands before sync_verify must block");
	assert(commit("git status\ngit commit -m test", { cwd: root }), "newline commands before sync_verify must block");
	assert(commit("$(git commit -m test)", { cwd: root }), "command substitution commits before sync_verify must block");
	assert(commit('echo "$(git commit -m test)"', { cwd: root }), "quoted command substitutions before sync_verify must block");
	assert(commit('sh -c "git commit -m test"', { cwd: root }), "shell wrapper commits before sync_verify must block");
	assert(commit("env MODE=test git commit -m test", { cwd: root }), "wrapper commits before sync_verify must block");
	assert(commit("git commit -am test", { cwd: root }), "implicit staging commits before sync_verify must block");
	assert(commit("git commit --interactive -m test", { cwd: root }), "interactive staging commits before sync_verify must block");
	assert(commit("git commit --patch -m test", { cwd: root }), "patch staging commits before sync_verify must block");
	assert(commit("git commit --amend -m test", { cwd: root }), "amend commits before sync_verify must block");
	assert.strictEqual(commit("echo 'git commit -m example'", { cwd: root }), null, "quoted examples must remain read-only");
	assert.strictEqual(commit("echo 'git commit -m example' | cat", { cwd: root }), null, "quoted example pipelines must remain read-only");
	writeProgress({ issue: "Y", issue_url: "https://github.com/other/repo/issues/9", current_phase: "build" });
	assert.strictEqual(check(), null, "different-repository progress must not block another repo");
	writeProgress(cleanProgress());
	git("add", "-f", ".agents/progress/work.json");
	assert.strictEqual(check(), null, "sync_verify progress must pass");
	assert.strictEqual(digest(), cleanProgress().review_log.staged_diff_sha256, "staged progress evidence must not create a self-referential digest");
	assert.strictEqual(
		commit(`git --no-pager -c advice.detachedHead=false -C "${path.basename(root)}" commit -m test`, { cwd: path.dirname(root) }),
		null,
		"git global options and -C must resolve and enforce the target repository",
	);
	assert.strictEqual(commit("git commit -mfeat", { cwd: root }), null, "attached commit messages must remain valid");
	assert.strictEqual(commit("git commit --dry-run", { cwd: root }), null, "dry-run must remain read-only");
	writeProgress(cleanProgress({ current_phase: "review" }));
	assert(check(), "review phase before sync_verify must block");
	writeProgress(cleanProgress({ current_phase: "sync" }));
	assert(check(), "sync phase before sync_verify must block");
	console.log("commit review policy tests: PASS");
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
