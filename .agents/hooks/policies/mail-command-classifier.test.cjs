"use strict";
// CR-2: mail-command-classifier — approved AX/Discord/receipt channels pass,
// forged --session and direct Graph/SMTP sends are denied, with zero Nextain
// constants in OSS naia-adk.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { classifyMailCommand, loadDmPolicy, APPROVAL_FLAGS } = require("./mail-command-classifier.cjs");

test("approval flags are exactly --ax, --discord, --receipt", () => {
	assert.deepEqual([...APPROVAL_FLAGS].sort(), ["--ax", "--discord", "--receipt"]);
});

test("mail-send.mjs send draft.json --ax ch/msg -> ALLOW", () => {
	assert.equal(classifyMailCommand("node mail-send.mjs send draft.json --ax ch-1/msg-2", { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("node ./scripts/mail-send.mjs send ./drafts/d1.json --discord 123/456", { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("node mail-send.mjs send draft.json --receipt r-9", { cwd: process.cwd() }), null);
});

test("mail-send.mjs with --session -> DENY (forgery)", () => {
	const r = classifyMailCommand("node mail-send.mjs send draft.json --session fake", { cwd: process.cwd() });
	assert.ok(r && r.reason);
	assert.match(r.reason, /--session/);
	const r2 = classifyMailCommand("node mail-send.mjs send draft.json --ax ch/msg --session fake", { cwd: process.cwd() });
	assert.ok(r2 && r2.reason);
});

test("mail-send.mjs send without any approval channel -> DENY", () => {
	const r = classifyMailCommand("node mail-send.mjs send draft.json", { cwd: process.cwd() });
	assert.ok(r && r.reason);
	assert.match(r.reason, /--ax\/--discord\/--receipt/);
});

test("mail-send.mjs non-send subcommands pass through", () => {
	assert.equal(classifyMailCommand("node mail-send.mjs preview draft.json", { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("node mail-send.mjs status", { cwd: process.cwd() }), null);
});

test("direct Graph sendMail -> DENY", () => {
	for (const cmd of [
		'curl -X POST "https://graph.microsoft.com/v1.0/users/me/sendMail" -d @body.json',
		"az rest --method post --url https://graph.microsoft.com/v1.0/me/sendMail --body @b.json",
		"node -e \"client.api('/me/sendMail').post(msg)\"",
	]) {
		const r = classifyMailCommand(cmd, { cwd: process.cwd() });
		assert.ok(r && r.reason, cmd);
		assert.match(r.reason, /sendMail/);
	}
});

test("direct SMTP -> DENY", () => {
	for (const cmd of [
		"python3 -c \"import smtplib; smtplib.SMTP('smtp.example.com', 587)\"",
		"sendmail -t < /tmp/msg.txt",
		"node scripts/notify.js",
		"nodemailer --to a@example.com --host smtp.example.com",
		"swaks --to a@example.com --server smtp.example.com",
	]) {
		if (cmd === "node scripts/notify.js") {
			assert.equal(classifyMailCommand(cmd, { cwd: process.cwd() }), null, "unrelated filenames must not match");
			continue;
		}
		const r = classifyMailCommand(cmd, { cwd: process.cwd() });
		assert.ok(r && r.reason, cmd);
	}
});

test("unrelated commands pass through", () => {
	assert.equal(classifyMailCommand("git status", { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("echo ok", { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("", { cwd: process.cwd() }), null);
});

test("dm-policy decoupling: absent policy -> null; present policy adds flags, no hardcoded IDs", (t) => {
	assert.equal(loadDmPolicy(process.cwd()), null, "OSS tree has no dm policy");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-policy-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.mkdirSync(path.join(dir, ".claude", "dm"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".claude", "dm", "policy.json"), JSON.stringify({ mailSendExtraAllowFlags: ["--dm"] }));
	const policy = loadDmPolicy(dir);
	assert.deepEqual(policy, { mailSendExtraAllowFlags: ["--dm"] });
	assert.equal(classifyMailCommand("node mail-send.mjs send draft.json --dm ch-1", { cwd: dir }), null);
	const src = fs.readFileSync(path.join(__dirname, "mail-command-classifier.cjs"), "utf8");
	assert.doesNotMatch(src, /discord\.com|discordapp|Snowflake|client_id|botToken/i);
});

test("emailSend gate wires the classifier (additive: existing sends unchanged)", () => {
	const { emailSend } = require("./bash-external.cjs");
	assert.ok(emailSend("node mail-send.mjs send draft.json --session fake", { cwd: process.cwd() }).reason);
	assert.equal(emailSend("node mail-send.mjs send draft.json --ax ch/msg", { cwd: process.cwd() }), null);
	assert.equal(emailSend("node send.js test", { cwd: process.cwd() }), null);
	const blocked = emailSend("node send.js send", { cwd: process.cwd() });
	assert.ok(blocked && blocked.reason);
});
