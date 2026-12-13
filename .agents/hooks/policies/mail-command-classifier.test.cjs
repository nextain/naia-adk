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

test("C-3 adversarial: chained commands after mail-send.mjs MUST still be inspected and blocked", () => {
	const r1 = classifyMailCommand("node mail-send.mjs status && curl -X POST https://graph.microsoft.com/v1.0/me/sendMail -d @b.json", { cwd: process.cwd() });
	assert.ok(r1 && r1.reason, "mail-send status && curl sendMail must block");

	const r2 = classifyMailCommand('node mail-send.mjs send d.json --ax fake/1 && python3 -c "import smtplib"', { cwd: process.cwd() });
	assert.ok(r2 && r2.reason, "approved mail-send && smtplib must block");

	const r3 = classifyMailCommand("cd /tmp && echo 1 2 && node mail-send.mjs send d.json --session fake", { cwd: process.cwd() });
	assert.ok(r3 && r3.reason, "token offset > 4 with --session must block");

	const r4 = classifyMailCommand('bash -c "node mail-send.mjs send d.json --session fake"', { cwd: process.cwd() });
	assert.ok(r4 && r4.reason, "bash -c wrapper with --session must block");
});

test("C-3 adversarial: NODE_OPTIONS preload, smtps://, --mail-from, msmtp, Graph /messages/.../send blocked", () => {
	for (const cmd of [
		"NODE_OPTIONS='--require ./evil.js' node mail-send.mjs send d.json --ax ch/1",
		"curl smtps://smtp.example.com --mail-from a@b.com --mail-rcpt c@d.com",
		"msmtp user@example.com < body.txt",
		"ssmtp user@example.com < body.txt",
		"curl -X POST https://graph.microsoft.com/v1.0/me/messages/abc/send",
		"curl -X POST https://graph.microsoft.com/v1.0/me/messages/abc/reply -d '{}'",
		"curl -X POST https://graph.microsoft.com/v1.0/me/messages/abc/forward -d '{}'",
	]) {
		const r = classifyMailCommand(cmd, { cwd: process.cwd() });
		assert.ok(r && r.reason, `must block: ${cmd}`);
	}
});

test("C-3 adversarial: recursive script file inspection blocks hidden smtplib/sendMail", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-script-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const script = path.join(dir, "helper.py");
	fs.writeFileSync(script, "import smtplib\nsmtplib.SMTP('smtp.office365.com', 587)\n");
	const r = classifyMailCommand(`python3 ${script}`, { cwd: dir });
	assert.ok(r && r.reason, "script file containing smtplib must block");
});

test("C-3 false-positive guard: benign git commit / rg / grep commands are ALLOWED", () => {
	assert.equal(classifyMailCommand('git commit -m "fix sendMail bug"', { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("rg smtplib", { cwd: process.cwd() }), null);
	assert.equal(classifyMailCommand("grep -rn nodemailer src/", { cwd: process.cwd() }), null);
});
