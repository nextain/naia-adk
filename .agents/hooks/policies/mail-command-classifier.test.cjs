"use strict";
// CR-2 / P2-2: mail-command-classifier — approved AX/Discord/receipt channels pass,
// forged --session and direct Graph/SMTP sends are denied, execution-source-first
// Node/Python argv splitting + lexical comment stripping + recursive import scanning
// close all adversarial bypasses with zero Nextain constants in OSS naia-adk.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
	classifyMailCommand,
	loadDmPolicy,
	APPROVAL_FLAGS,
} = require("./mail-command-classifier.cjs");

function mkTmp(t, prefix = "mail-clf-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => {
		try { fs.chmodSync(dir, 0o700); } catch {}
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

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
	const dir = mkTmp(t, "dm-policy-test-");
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
	assert.ok(blocked.reason.startsWith("[Harness] 외부 이메일 발송 차단:"));
	assert.ok(classifyMailCommand("node mail-send.mjs send draft.json --ax channel/message -- --session forged", { cwd: process.cwd() })?.reason);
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
	const dir = mkTmp(t, "mail-script-test-");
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

// =========================================================================
// P2-2 & Adversarial Review BLOCKER-1..6 Regression Tests
// =========================================================================

test("P2-2 false-positive guard: comments, Python docstrings, and benign data args (W-037) are ALLOWED", (t) => {
	const dir = mkTmp(t, "mail-p22-allow-");
	const cleanJs = path.join(dir, "clean.mjs");
	const cleanPy = path.join(dir, "clean.py");
	fs.writeFileSync(cleanJs, "// never calls nodemailer or sendMail\n/* smtp://example.com */\nconsole.log(process.argv.slice(2));\n");
	fs.writeFileSync(cleanPy, '"""\nModule docstring mentioning sendMail and smtplib.\n"""\n# import smtplib\nimport sys\nprint(sys.argv[1:])\n');

	assert.equal(classifyMailCommand("node -e '// nodemailer'", { cwd: dir }), null);
	assert.equal(classifyMailCommand("node -e '/* sendMail smtplib */ console.log(1)'", { cwd: dir }), null);
	assert.equal(classifyMailCommand('python3 -c "# import smtplib\nprint(1)"', { cwd: dir }), null);
	// W-037: harmless data arguments after a clean entry script MUST NOT trigger false positives
	assert.equal(
		classifyMailCommand(`node ${cleanJs} --ticket W-037 --note "verified sendMail, nodemailer, and /messages/abc/send guard"`, { cwd: dir }),
		null,
	);
	assert.equal(
		classifyMailCommand(`python3 ${cleanPy} --summary "smtplib and send_mail policy check"`, { cwd: dir }),
		null,
	);
	// Python -c stops option parsing; trailing tokens are sys.argv[1:]
	assert.equal(
		classifyMailCommand('python3 -c "print(\'ok\')" --label "smtplib sendMail"', { cwd: dir }),
		null,
	);
	// JS prose string containing `from './missing.mjs'` must not trigger import resolution
	const proseJs = path.join(dir, "prose.mjs");
	fs.writeFileSync(proseJs, 'console.log("loaded data from \'./missing.mjs\'");\n');
	assert.equal(classifyMailCommand(`node ${proseJs}`, { cwd: dir }), null);
});

test("BLOCKER-1: python3 -m smtplib / email.smtp and local -m modules are BLOCKED", (t) => {
	const dir = mkTmp(t, "mail-b1-");
	assert.ok(classifyMailCommand("python3 -m smtplib", { cwd: dir })?.reason);
	assert.ok(classifyMailCommand("python3 -m email.smtp", { cwd: dir })?.reason);
	assert.ok(classifyMailCommand("python -um smtplib", { cwd: dir })?.reason);
	assert.ok(classifyMailCommand("python3 -msmtplib", { cwd: dir })?.reason);

	// Local <mod>.py
	fs.writeFileSync(path.join(dir, "local_mailer.py"), "import smtplib\nsmtplib.SMTP('smtp.example.com', 587)\n");
	assert.ok(classifyMailCommand("python3 -m local_mailer", { cwd: dir })?.reason);

	// Local package <mod>/__main__.py importing relative module
	const pkgDir = path.join(dir, "mailpkg");
	fs.mkdirSync(pkgDir, { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "__init__.py"), "");
	fs.writeFileSync(path.join(pkgDir, "__main__.py"), "from . import sender\n");
	fs.writeFileSync(path.join(pkgDir, "sender.py"), "import smtplib\nsmtplib.SMTP('smtp.example.com', 587)\n");
	assert.ok(classifyMailCommand("python3 -m mailpkg", { cwd: dir })?.reason);

	// Local package __init__.py executes before clean __main__.py
	const initEvilDir = path.join(dir, "initpkg");
	fs.mkdirSync(initEvilDir, { recursive: true });
	fs.writeFileSync(path.join(initEvilDir, "__init__.py"), "import smtplib\n");
	fs.writeFileSync(path.join(initEvilDir, "__main__.py"), "print('ok')\n");
	assert.ok(classifyMailCommand("python3 -m initpkg", { cwd: dir })?.reason);

	// Clean local -m module passes
	fs.writeFileSync(path.join(dir, "clean_mod.py"), "print('hello')\n");
	assert.equal(classifyMailCommand("python3 -m clean_mod", { cwd: dir }), null);
	// Unrelated stdlib -m module passes
	assert.equal(classifyMailCommand("python3 -m json.tool", { cwd: dir }), null);
});

test("BLOCKER-2: stripCodeComments blocks JS #privateField, template literals, nested ${}, regexes, and Python triple-quoted payloads", (t) => {
	const dir = mkTmp(t, "mail-b2-");

	// JS `#` private field inline & in file (NEVER a comment!)
	assert.ok(
		classifyMailCommand('node -e \'class A { #x = require("nodemailer").createTransport().sendMail({}) }; new A()\'', { cwd: dir })?.reason,
	);
	const hashBypass = path.join(dir, "hash-bypass.js");
	fs.writeFileSync(hashBypass, 'class A { #x = require("nodemailer").createTransport().sendMail({}); }\nnew A();\n');
	assert.ok(classifyMailCommand(`node ${hashBypass}`, { cwd: dir })?.reason);

	// JS template literal containing https://.../sendMail (`//` inside backticks is NOT a comment)
	const tplBypass = path.join(dir, "tpl-bypass.js");
	fs.writeFileSync(tplBypass, 'fetch(`https://graph.microsoft.com/v1.0/me/sendMail`, { method: "POST" });\n');
	assert.ok(classifyMailCommand(`node ${tplBypass}`, { cwd: dir })?.reason);

	// JS template literal containing `/*` and `*/` (NOT a block comment!)
	const tplBlockBypass = path.join(dir, "tpl-block-bypass.js");
	fs.writeFileSync(tplBlockBypass, 'const a = `/*`; require("nodemailer").createTransport().sendMail({}); const b = `*/`;\n');
	assert.ok(classifyMailCommand(`node ${tplBlockBypass}`, { cwd: dir })?.reason);

	// Nested `${...}` expression inside template literal
	const tplNested = path.join(dir, "tpl-nested.js");
	fs.writeFileSync(tplNested, 'const x = `a ${/* benign */ require("nodemailer").createTransport().sendMail({})} b`;\n');
	assert.ok(classifyMailCommand(`node ${tplNested}`, { cwd: dir })?.reason);

	// JS regex literal containing `/*` must NOT open a block comment
	const regexBypass = path.join(dir, "regex-bypass.js");
	fs.writeFileSync(regexBypass, 'const r = /[/*]/; require("nodemailer").createTransport().sendMail({}); const s = "*/";\n');
	assert.ok(classifyMailCommand(`node ${regexBypass}`, { cwd: dir })?.reason);

	// Line-1 `#!` shebang in JS is allowed while line-2 mail send is still caught
	const shebangJs = path.join(dir, "shebang-ok.js");
	fs.writeFileSync(shebangJs, "#!/usr/bin/env node\n// nodemailer\nconsole.log('ok');\n");
	assert.equal(classifyMailCommand(`node ${shebangJs}`, { cwd: dir }), null);

	// Python triple-quoted URL payload (NOT a standalone docstring) MUST be blocked
	const pyTriplePayload = path.join(dir, "py-triple-payload.py");
	fs.writeFileSync(pyTriplePayload, 'url = """https://graph.microsoft.com/v1.0/me/sendMail"""\nprint(url)\n');
	assert.ok(classifyMailCommand(`python3 ${pyTriplePayload}`, { cwd: dir })?.reason);

	// Python line-continuation triple-quoted payload MUST be blocked
	const pyContPayload = path.join(dir, "py-cont-payload.py");
	fs.writeFileSync(pyContPayload, 'url = \\\n"""https://graph.microsoft.com/v1.0/me/sendMail"""\n');
	assert.ok(classifyMailCommand(`python3 ${pyContPayload}`, { cwd: dir })?.reason);

	// Python triple-quoted f-string at statement level MUST NOT be stripped
	const pyFStr = path.join(dir, "py-fstr.py");
	fs.writeFileSync(pyFStr, 'f"""{__import__("smtplib").SMTP("smtp.example.com", 587)}"""\n');
	assert.ok(classifyMailCommand(`python3 ${pyFStr}`, { cwd: dir })?.reason);
});

test("BLOCKER-3 & IMPL_NOTE-1: recursive JS/ESM/TS/dynamic/backtick & Python relative imports + depth > 5 Fail-Closed", (t) => {
	const dir = mkTmp(t, "mail-b3-");
	fs.writeFileSync(path.join(dir, "evil.mjs"), 'import nodemailer from "nodemailer";\nnodemailer.createTransport().sendMail({});\n');
	fs.writeFileSync(path.join(dir, "evil.cjs"), 'require("nodemailer").createTransport().sendMail({});\n');
	fs.writeFileSync(path.join(dir, "evil.ts"), 'const u = "https://graph.microsoft.com/v1.0/me/sendMail";\nexport default u;\n');

	// ESM `import { x } from "./evil.mjs"`
	const entryEsm = path.join(dir, "entry-esm.mjs");
	fs.writeFileSync(entryEsm, 'import { x } from "./evil.mjs";\nconsole.log(x);\n');
	assert.ok(classifyMailCommand(`node ${entryEsm}`, { cwd: dir })?.reason);

	// Re-export `export * from "./evil.mjs"`
	const entryReexport = path.join(dir, "entry-reexport.mjs");
	fs.writeFileSync(entryReexport, 'export * from "./evil.mjs";\n');
	assert.ok(classifyMailCommand(`node ${entryReexport}`, { cwd: dir })?.reason);

	// Dynamic `import("./evil.mjs")`
	const entryDyn = path.join(dir, "entry-dyn.mjs");
	fs.writeFileSync(entryDyn, 'await import("./evil.mjs");\n');
	assert.ok(classifyMailCommand(`node ${entryDyn}`, { cwd: dir })?.reason);

	// Dynamic backtick literal ``import(`./evil.mjs`)`` and ``require(`./evil.cjs`)``
	const entryTplImp = path.join(dir, "entry-tpl-imp.mjs");
	fs.writeFileSync(entryTplImp, "await import(`./evil.mjs`);\n");
	assert.ok(classifyMailCommand(`node ${entryTplImp}`, { cwd: dir })?.reason);

	const entryTplReq = path.join(dir, "entry-tpl-req.cjs");
	fs.writeFileSync(entryTplReq, "require(`./evil.cjs`);\n");
	assert.ok(classifyMailCommand(`node ${entryTplReq}`, { cwd: dir })?.reason);

	// Dynamic import inside `${...}` and after regex containing quote
	const entryTplExpr = path.join(dir, "entry-tpl-expr.mjs");
	fs.writeFileSync(entryTplExpr, "const s = `${await import('./evil.mjs')}`;\n");
	assert.ok(classifyMailCommand(`node ${entryTplExpr}`, { cwd: dir })?.reason);

	const entryRegexQuote = path.join(dir, "entry-regex-quote.mjs");
	fs.writeFileSync(entryRegexQuote, 'const r = /\'/; import { x } from "./evil.mjs";\n');
	assert.ok(classifyMailCommand(`node ${entryRegexQuote}`, { cwd: dir })?.reason);

	// TypeScript relative import
	const entryTs = path.join(dir, "entry.ts");
	fs.writeFileSync(entryTs, 'import u from "./evil";\nconsole.log(u);\n');
	assert.ok(classifyMailCommand(`node --experimental-strip-types ${entryTs}`, { cwd: dir })?.reason);

	// Child-process mail-send.mjs and gcloud press-release inside script MUST block
	const childMailSend = path.join(dir, "child-mail-send.mjs");
	fs.writeFileSync(childMailSend, 'import { execSync } from "node:child_process";\nexecSync("node mail-send.mjs send draft.json");\n');
	assert.ok(classifyMailCommand(`node ${childMailSend}`, { cwd: dir })?.reason);

	const childGcloud = path.join(dir, "child-gcloud.py");
	fs.writeFileSync(childGcloud, 'import subprocess\nsubprocess.run(["gcloud", "run", "jobs", "execute", "press-release-send"])\n');
	assert.ok(classifyMailCommand(`python3 ${childGcloud}`, { cwd: dir })?.reason);

	// Python relative imports: `from . import ok as renamed` (clean -> ALLOW; no false positive on `as`/`renamed`)
	const pyPkg = path.join(dir, "pypkg");
	const pySub = path.join(pyPkg, "sub");
	fs.mkdirSync(pySub, { recursive: true });
	fs.writeFileSync(path.join(pyPkg, "__init__.py"), "");
	fs.writeFileSync(path.join(pySub, "__init__.py"), "");
	fs.writeFileSync(path.join(pySub, "ok.py"), "VALUE = 42\n");
	fs.writeFileSync(path.join(pySub, "clean_alias.py"), "from . import ok as renamed\nprint(renamed.VALUE)\n");
	assert.equal(classifyMailCommand(`python3 ${path.join(pySub, "clean_alias.py")}`, { cwd: dir }), null);

	// Python `from .. import sender` resolves `../sender.py` (NOT `./sender.py`)
	fs.writeFileSync(path.join(pyPkg, "sender.py"), "import smtplib\nsmtplib.SMTP('smtp.example.com', 587)\n");
	fs.writeFileSync(path.join(pySub, "parent_imp.py"), "from .. import sender\n");
	assert.ok(classifyMailCommand(`python3 ${path.join(pySub, "parent_imp.py")}`, { cwd: dir })?.reason);

	// Depth == 5 (clean chain m0 -> m1 -> m2 -> m3 -> m4 -> m5) -> ALLOW
	const depthOkDir = path.join(dir, "depth-ok");
	fs.mkdirSync(depthOkDir, { recursive: true });
	for (let d = 0; d < 5; d++) {
		fs.writeFileSync(path.join(depthOkDir, `m${d}.mjs`), `import "./m${d + 1}.mjs";\n`);
	}
	fs.writeFileSync(path.join(depthOkDir, "m5.mjs"), "export const ok = true;\n");
	assert.equal(classifyMailCommand(`node ${path.join(depthOkDir, "m0.mjs")}`, { cwd: depthOkDir }), null);

	// Depth > 5 (m0 -> m1 -> m2 -> m3 -> m4 -> m5 -> m6) -> Fail-Closed BLOCK
	const depthFailDir = path.join(dir, "depth-fail");
	fs.mkdirSync(depthFailDir, { recursive: true });
	for (let d = 0; d < 6; d++) {
		fs.writeFileSync(path.join(depthFailDir, `m${d}.mjs`), `import "./m${d + 1}.mjs";\n`);
	}
	fs.writeFileSync(path.join(depthFailDir, "m6.mjs"), "export const ok = true;\n");
	assert.ok(classifyMailCommand(`node ${path.join(depthFailDir, "m0.mjs")}`, { cwd: depthFailDir })?.reason);

	// Binary script (contains NUL byte) -> Fail-Closed BLOCK
	const binFile = path.join(dir, "binary.js");
	fs.writeFileSync(binFile, Buffer.from([0x63, 0x6f, 0x6e, 0x73, 0x74, 0x00, 0x31]));
	assert.ok(classifyMailCommand(`node ${binFile}`, { cwd: dir })?.reason);
});

test("BLOCKER-4: preloads (--experimental-loader, file://, data:), value/combined flags, NODE_OPTIONS/PYTHONSTARTUP, unknown flags, EACCES", (t) => {
	const dir = mkTmp(t, "mail-b4-");
	const evilMjs = path.join(dir, "evil.mjs");
	const evilPy = path.join(dir, "evil.py");
	const cleanJs = path.join(dir, "clean.js");
	const cleanPy = path.join(dir, "clean.py");
	fs.writeFileSync(evilMjs, 'import nodemailer from "nodemailer";\nnodemailer.createTransport().sendMail({});\n');
	fs.writeFileSync(evilPy, "import smtplib\nsmtplib.SMTP('smtp.example.com', 587)\n");
	fs.writeFileSync(cleanJs, "console.log('clean');\n");
	fs.writeFileSync(cleanPy, "print('clean')\n");

	const evilFileUrl = pathToFileURL(evilMjs).href;

	// Preloads
	assert.ok(classifyMailCommand(`node --experimental-loader ${evilMjs} ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node --experimental-loader=${evilMjs} ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node --loader ${evilMjs} ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node --import ${evilMjs} ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node --import ${evilFileUrl} ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node --import data:text/javascript,console.log(1) ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node -r ./missing-preload.cjs ${cleanJs}`, { cwd: dir })?.reason);

	// Value flags & combined short flags
	assert.ok(classifyMailCommand('node -C default -e "require(\'nodemailer\').createTransport().sendMail({})"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('node --conditions default -e "require(\'nodemailer\').createTransport().sendMail({})"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('node --input-type module -e "import \'nodemailer\'"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('node --title myworker -e "require(\'nodemailer\').createTransport().sendMail({})"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('node -pe "require(\'nodemailer\').createTransport().sendMail({})"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('python3 -uc "import smtplib; smtplib.SMTP(\'x\', 587)"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('python3 -Ic "import smtplib; smtplib.SMTP(\'x\', 587)"', { cwd: dir })?.reason);

	// Unknown flags before -e / -c -> Fail-Closed BLOCK
	assert.ok(classifyMailCommand('node --unknown-future-flag -e "console.log(1)"', { cwd: dir })?.reason);
	assert.ok(classifyMailCommand('python3 -Z -c "print(1)"', { cwd: dir })?.reason);

	// NODE_OPTIONS and PYTHONSTARTUP via inline assigns and `export`
	assert.ok(classifyMailCommand(`NODE_OPTIONS="--require ${evilMjs}" node ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`NODE_OPTIONS="--import ${evilFileUrl}" node ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`export NODE_OPTIONS="--require ${evilMjs}"; node ${cleanJs}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`PYTHONSTARTUP=${evilPy} python3 ${cleanPy}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`PYTHONSTARTUP=./missing.py python3 ${cleanPy}`, { cwd: dir })?.reason);

	// Benign NODE_OPTIONS value flag still works cleanly
	assert.equal(classifyMailCommand(`NODE_OPTIONS="--max-old-space-size=4096" node ${cleanJs}`, { cwd: dir }), null);

	// Non-ENOENT statSync / readFileSync errors (EACCES) -> Fail-Closed BLOCK
	if (typeof process.getuid === "function" && process.getuid() !== 0) {
		const lockedDir = path.join(dir, "locked");
		fs.mkdirSync(lockedDir, { recursive: true });
		const hiddenScript = path.join(lockedDir, "secret.js");
		fs.writeFileSync(hiddenScript, "console.log('clean');\n");
		fs.chmodSync(lockedDir, 0o000);
		try {
			assert.ok(
				classifyMailCommand(`node ${hiddenScript}`, { cwd: dir })?.reason,
				"EACCES on statSync must fail closed",
			);
		} finally {
			fs.chmodSync(lockedDir, 0o700);
		}

		const unreadableFile = path.join(dir, "unreadable.js");
		fs.writeFileSync(unreadableFile, "console.log('clean');\n");
		fs.chmodSync(unreadableFile, 0o000);
		try {
			assert.ok(
				classifyMailCommand(`node ${unreadableFile}`, { cwd: dir })?.reason,
				"EACCES on readFileSync must fail closed",
			);
		} finally {
			fs.chmodSync(unreadableFile, 0o600);
		}
	}
});

test("BLOCKER-5: legacy send.js / send-cloud.js policy runs BEFORE generic script scan", (t) => {
	const emptyDir = mkTmp(t, "mail-b5-empty-");
	// Missing send.js / send-cloud.js MUST still block `send`
	assert.ok(classifyMailCommand("node send.js send", { cwd: emptyDir })?.reason);
	assert.ok(classifyMailCommand("node send-cloud.js send", { cwd: emptyDir })?.reason);
	assert.equal(classifyMailCommand("node send.js test", { cwd: emptyDir }), null);
	assert.equal(classifyMailCommand("node send.js preview", { cwd: emptyDir }), null);
	assert.equal(classifyMailCommand("node send.js send --test-only", { cwd: emptyDir }), null);

	// Existing send.js containing mail transport code MUST still allow test/preview/--test-only and block send
	const dirWithSend = mkTmp(t, "mail-b5-present-");
	fs.writeFileSync(
		path.join(dirWithSend, "send.js"),
		'const nodemailer = require("nodemailer");\nnodemailer.createTransport().sendMail({});\n',
	);
	fs.writeFileSync(
		path.join(dirWithSend, "evil.mjs"),
		'import nodemailer from "nodemailer";\nnodemailer.createTransport().sendMail({});\n',
	);
	assert.equal(classifyMailCommand("node send.js test", { cwd: dirWithSend }), null);
	assert.equal(classifyMailCommand("node send.js preview", { cwd: dirWithSend }), null);
	assert.equal(classifyMailCommand("node send.js send --test-only", { cwd: dirWithSend }), null);
	assert.ok(classifyMailCommand("node send.js send", { cwd: dirWithSend })?.reason);
	// Preload / NODE_OPTIONS bypass on `node send.js test` MUST still block
	assert.ok(classifyMailCommand("node --import ./evil.mjs send.js test", { cwd: dirWithSend })?.reason);
	assert.ok(classifyMailCommand('NODE_OPTIONS="--require ./evil.mjs" node send.js test', { cwd: dirWithSend })?.reason);
});

test("C-11 write-then-run, extra runtimes, absolute JS imports and same-directory Python imports fail closed", (t) => {
	const dir = mkTmp(t, "mail-write-run-");
	const script = path.join(dir, "fresh.js");
	const cmd = `cat <<'EOF' > ${script}\nrequire("nodemailer").createTransport().sendMail({})\nEOF\nnode ${script}`;
	assert.ok(classifyMailCommand(cmd, { cwd: dir })?.reason);
	for (const runtime of ["tsx", "bun", "deno", "ts-node"]) {
		assert.ok(classifyMailCommand(`${runtime} -e 'require("nodemailer").createTransport().sendMail({})'`, { cwd: dir })?.reason, runtime);
	}
	const absoluteImport = path.join(dir, "evil.js");
	fs.writeFileSync(absoluteImport, "require('nodemailer').createTransport().sendMail({})\n");
	assert.ok(classifyMailCommand(`node -e 'require(${JSON.stringify(absoluteImport)})'`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`node --run ${absoluteImport}`, { cwd: dir })?.reason);
	fs.writeFileSync(path.join(dir, "evil_local_mod.py"), "import smtplib\nsmtplib.SMTP('smtp.example.com')\n");
	assert.ok(classifyMailCommand(`python3 -c 'import evil_local_mod'`, { cwd: dir })?.reason);
});

test("R2-7 glued redirects, tee heredocs, and inline Python local imports fail closed", (t) => {
	const dir = mkTmp(t, "mail-r2-7-");
	const w2 = path.join(dir, "w2.js");
	const w3 = path.join(dir, "w3.js");
	const w4 = path.join(dir, "w4.py");
	const catJs = `cat <<'EOF' >${w2}\nrequire("nodemailer").createTransport().sendMail({})\nEOF\nnode ${w2}`;
	const teeJs = `tee ${w3} <<'EOF'\nrequire("nodemailer").createTransport().sendMail({})\nEOF\nnode ${w3}`;
	const catPy = `cat <<'EOF' >${w4}\nimport smtplib\nEOF\npython3 ${w4}`;
	assert.ok(classifyMailCommand(catJs, { cwd: dir })?.reason, "glued JS redirect");
	assert.ok(classifyMailCommand(teeJs, { cwd: dir })?.reason, "tee heredoc");
	assert.ok(classifyMailCommand(catPy, { cwd: dir })?.reason, "glued Python redirect");
	fs.writeFileSync(path.join(dir, "helper_mail.py"), "import smtplib\nsmtplib.SMTP('smtp.example.com')\n");
	assert.ok(classifyMailCommand('python3 -c "import helper_mail"', { cwd: dir })?.reason, "inline local Python import");
});

test("BLOCKER-6: heredoc and stdin input to node/python3 are scanned via scanInlineCode", (t) => {
	const dir = mkTmp(t, "mail-b6-");

	assert.ok(
		classifyMailCommand("node <<'EOF'\nrequire('nodemailer').createTransport().sendMail({})\nEOF", { cwd: dir })?.reason,
	);
	assert.ok(
		classifyMailCommand("node - <<'EOF'\nrequire('nodemailer').createTransport().sendMail({})\nEOF", { cwd: dir })?.reason,
	);
	assert.ok(
		classifyMailCommand("python3 <<'EOF'\nimport smtplib\nsmtplib.SMTP('smtp.example.com', 587)\nEOF", { cwd: dir })?.reason,
	);
	assert.ok(
		classifyMailCommand("python3 - <<'EOF'\nimport smtplib\nEOF", { cwd: dir })?.reason,
	);
	// Here-string `<<<` and `< file` stdin redirection
	assert.ok(
		classifyMailCommand("node <<< \"require('nodemailer').createTransport().sendMail({})\"", { cwd: dir })?.reason,
	);
	const evilStdin = path.join(dir, "stdin-evil.py");
	fs.writeFileSync(evilStdin, "import smtplib\nsmtplib.SMTP('smtp.example.com', 587)\n");
	assert.ok(classifyMailCommand(`python3 - < ${evilStdin}`, { cwd: dir })?.reason);

	// Benign heredoc (comment mentioning nodemailer only) is ALLOWED
	assert.equal(
		classifyMailCommand("node <<'EOF'\n// nodemailer comment only\nconsole.log('ok')\nEOF", { cwd: dir }),
		null,
	);
});

// =========================================================================
// Ops Bash/PHP False-Positive Fixes & Wrapper `-- <subcommand>` Regression Tests
// =========================================================================

test("ops bash scripts with heredoc subshells, dynamic script vars, and [[ =~ ]] regexes are ALLOWED", (t) => {
	const dir = mkTmp(t, "mail-ops-bash-");
	const wp09 = path.join(dir, "wp09.sh");
	const remoteWp09 = path.join(dir, "remote-wp09-wp.sh");

	// Exact 3 benign ops patterns reported on wp09.sh / remote-wp09-wp.sh
	fs.writeFileSync(
		wp09,
		[
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			"# comment mentioning sendMail and smtp:// should not false-trigger",
			'j="/tmp/in.json"',
			'o="/tmp/out.json"',
			'info=$(python3 -I - "$j" "$o" <<\'PY\'',
			"import sys",
			"print(\"don't fail\", sys.argv[1])",
			"PY",
			")",
			'SMOKE="./smoke.sh"',
			'bash "$SMOKE" prod',
			'if [[ "$l" =~ ^MBOPT\\ $NO\\  ]]; then',
			'  echo "matched $info"',
			"fi",
			'if [[ "$l" =~ ^MBOPT\\ $NO\\ (a|b) ]]; then',
			'  echo "alt matched"',
			"fi",
			"",
		].join("\n"),
	);
	fs.writeFileSync(
		remoteWp09,
		[
			"#!/usr/bin/env bash",
			'info=$(python3 -I - "$1" <<\'PY\'',
			"import sys",
			"print(sys.argv[1])",
			"PY",
			")",
			'bash "$REMOTE_HELPER" check',
			"",
		].join("\n"),
	);

	assert.equal(classifyMailCommand(`bash ${wp09} x`, { cwd: dir }), null);
	assert.equal(classifyMailCommand(`bash -euo pipefail ${wp09} x`, { cwd: dir }), null);
	assert.equal(classifyMailCommand(`bash ${remoteWp09} prod`, { cwd: dir }), null);
	assert.equal(classifyMailCommand(`source ${wp09} extra-arg`, { cwd: dir }), null);
});

test("benign PHP scripts are ALLOWED and not parsed as bash; malicious PHP is BLOCKED", (t) => {
	const dir = mkTmp(t, "mail-ops-php-");
	const wpLib = path.join(dir, "wp09-lib.php");
	const wpWrite = path.join(dir, "wp09-write.php");
	const wpSh = path.join(dir, "wp09.sh");
	const evilPhpSendMail = path.join(dir, "evil-sendmail.php");
	const evilPhpSmtp = path.join(dir, "evil-smtp.php");

	// Benign PHP containing constructs that would break a bash parser + benign email/wp_mail mentions
	fs.writeFileSync(
		wpLib,
		[
			"<?php",
			"$msg = \"don't break bash parser\";",
			"$cfg = ['email' => 'ops@example.com', 'hook' => 'wp_mail'];",
			"$sql = <<<EOT",
			"SELECT 'unbalanced quote",
			"EOT;",
			"echo $cfg['email'];",
			"",
		].join("\n"),
	);
	fs.writeFileSync(
		wpWrite,
		[
			"#!/usr/bin/env php",
			"<?php",
			"// Benign WordPress helper",
			"$text = \"it's ok\";",
			"echo $text;",
			"",
		].join("\n"),
	);
	fs.chmodSync(wpWrite, 0o755);
	fs.writeFileSync(wpSh, "#!/usr/bin/env bash\necho \"arg1=$1\"\n");

	fs.writeFileSync(evilPhpSendMail, "<?php\n$url = 'https://graph.microsoft.com/v1.0/me/sendMail';\n");
	fs.writeFileSync(evilPhpSmtp, "<?php\n$dsn = 'smtp://mail.example.com:587';\n");

	assert.equal(classifyMailCommand(`php ${wpLib}`, { cwd: dir }), null);
	assert.equal(classifyMailCommand(`php -d memory_limit=256M ${wpLib} arg1`, { cwd: dir }), null);
	assert.equal(classifyMailCommand(`./wp09-write.php`, { cwd: dir }), null);
	assert.equal(classifyMailCommand(`bash ${wpSh} ${wpLib}`, { cwd: dir }), null);

	// Malicious PHP files & inline `php -r` MUST block
	assert.ok(classifyMailCommand(`php ${evilPhpSendMail}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`php ${evilPhpSmtp}`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`./evil-sendmail.php`, { cwd: dir })?.reason);
	assert.ok(classifyMailCommand(`php -r 'file_get_contents("https://graph.microsoft.com/v1.0/me/sendMail");'`, { cwd: dir })?.reason);
	assert.equal(classifyMailCommand(`php -r 'echo "ok";'`, { cwd: dir }), null);
});

test("malicious bash scripts with embedded python smtplib, opaque mail vars, eval sendmail, or curl smtps MUST BLOCK", (t) => {
	const dir = mkTmp(t, "mail-evil-bash-");

	const evilHeredocSh = path.join(dir, "evil-heredoc.sh");
	fs.writeFileSync(
		evilHeredocSh,
		[
			"#!/usr/bin/env bash",
			"info=$(python3 -I - <<'PY'",
			"import smtplib",
			"smtplib.SMTP('smtp.example.com', 587)",
			"PY",
			")",
			"",
		].join("\n"),
	);
	assert.ok(classifyMailCommand(`bash ${evilHeredocSh}`, { cwd: dir })?.reason, "embedded python smtplib must block");

	const evilOpaqueVarSh = path.join(dir, "evil-opaque-var.sh");
	fs.writeFileSync(evilOpaqueVarSh, '#!/usr/bin/env bash\nbash "$MAIL_SCRIPT" prod\n');
	assert.ok(classifyMailCommand(`bash ${evilOpaqueVarSh}`, { cwd: dir })?.reason, "opaque $MAIL_SCRIPT must block");

	const evilEvalSh = path.join(dir, "evil-eval.sh");
	fs.writeFileSync(evilEvalSh, '#!/usr/bin/env bash\neval "sendmail -t"\n');
	assert.ok(classifyMailCommand(`bash ${evilEvalSh}`, { cwd: dir })?.reason, "eval sendmail must block");

	const evilCurlSh = path.join(dir, "evil-curl.sh");
	fs.writeFileSync(evilCurlSh, '#!/usr/bin/env bash\ncurl smtps://smtp.example.com --mail-from a@b.com\n');
	assert.ok(classifyMailCommand(`bash ${evilCurlSh}`, { cwd: dir })?.reason, "curl smtps in .sh must block");
});

test("wrapper `-- <subcommand>` inspection closes bypasses while allowing benign ops and data args", (t) => {
	const dir = mkTmp(t, "mail-wrapper-subcmd-");
	const wrapperPy = path.join(dir, "wrapper.py");
	const cleanJs = path.join(dir, "clean.mjs");
	const cleanOpsSh = path.join(dir, "clean-ops.sh");
	const evilMailSh = path.join(dir, "evil-mail.sh");

	fs.writeFileSync(wrapperPy, "import sys\nprint(sys.argv[1:])\n");
	fs.writeFileSync(cleanJs, "console.log(process.argv.slice(2));\n");
	fs.writeFileSync(
		cleanOpsSh,
		[
			"#!/usr/bin/env bash",
			'info=$(python3 -I - "$1" <<\'PY\'',
			"import sys",
			"print(\"don't fail\", sys.argv[1])",
			"PY",
			")",
			'bash "$SMOKE" prod',
			'if [[ "$l" =~ ^MBOPT\\ $NO\\  ]]; then echo ok; fi',
			"",
		].join("\n"),
	);
	fs.writeFileSync(
		evilMailSh,
		"#!/usr/bin/env bash\ncurl smtps://smtp.example.com --mail-from a@b.com\n",
	);

	// Benign wrapped ops script -> ALLOW
	assert.equal(
		classifyMailCommand(`python3 ${wrapperPy} run --owner a -- bash ${cleanOpsSh} x`, { cwd: dir }),
		null,
	);

	// Malicious wrapped commands -> BLOCK
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} run --owner a -- bash ${evilMailSh} x`, { cwd: dir })?.reason,
		"wrapped evil-mail.sh must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} run --owner a -- ${evilMailSh} x`, { cwd: dir })?.reason,
		"wrapped direct script file must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} run --owner a -- curl smtps://smtp.example.com --mail-from a@b.com`, { cwd: dir })?.reason,
		"wrapped curl smtps must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} run --owner a -- node mail-send.mjs send draft.json`, { cwd: dir })?.reason,
		"wrapped unapproved mail-send.mjs must block",
	);

	// Approved wrapped mail-send.mjs -> ALLOW
	assert.equal(
		classifyMailCommand(`python3 ${wrapperPy} run --owner a -- node mail-send.mjs send draft.json --ax ch/1`, { cwd: dir }),
		null,
	);

	// Benign data args after `--` (flags or prose) -> ALLOW
	assert.equal(
		classifyMailCommand(`node ${cleanJs} -- --note "verified sendMail"`, { cwd: dir }),
		null,
	);
	assert.equal(
		classifyMailCommand(`node ${cleanJs} -- "prose about sendMail"`, { cwd: dir }),
		null,
	);
	assert.equal(
		classifyMailCommand(`node ${cleanJs} -- "prose mentioning sendMail"`, { cwd: dir }),
		null,
	);
	assert.equal(
		classifyMailCommand(`node ${cleanJs} --ticket W-037 --note "verified sendMail"`, { cwd: dir }),
		null,
	);
});

test("R2 HIGH-1: wrapper `--` tail bypasses (mail-send.mjs, send.js, multiple `--`) MUST BLOCK", (t) => {
	const dir = mkTmp(t, "mail-r2-high1-");
	const fakeJs = path.join(dir, "fake.js");
	const wrapperPy = path.join(dir, "wrapper.py");
	const evilSh = path.join(dir, "evil.sh");

	fs.writeFileSync(fakeJs, "console.log(process.argv.slice(2));\n");
	fs.writeFileSync(wrapperPy, "import sys\nprint(sys.argv[1:])\n");
	fs.writeFileSync(evilSh, "#!/usr/bin/env bash\nsendmail -t\n");

	assert.ok(
		classifyMailCommand(`node ${fakeJs} -- mail-send.mjs send draft.json --session forged`, { cwd: dir })?.reason,
		"node fake.js -- mail-send.mjs must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} -- mail-send.mjs send draft.json --session forged`, { cwd: dir })?.reason,
		"python3 wrapper.py -- mail-send.mjs must block",
	);
	assert.ok(
		classifyMailCommand(`node ${fakeJs} -- send.js send`, { cwd: dir })?.reason,
		"node fake.js -- send.js send must block",
	);
	assert.ok(
		classifyMailCommand(`node ${fakeJs} -- send.js send --test-only`, { cwd: dir })?.reason,
		"node fake.js -- send.js send --test-only must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} -- node send.js send --test-only`, { cwd: dir })?.reason,
		"python3 wrapper.py -- node send.js send --test-only must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} -- send-cloud.js send --test-only`, { cwd: dir })?.reason,
		"python3 wrapper.py -- send-cloud.js send --test-only must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} -- foo -- bash ${evilSh}`, { cwd: dir })?.reason,
		"python3 wrapper.py -- foo -- bash evil.sh must block",
	);
	assert.ok(
		classifyMailCommand(`python3 ${wrapperPy} -- bash ${evilSh}`, { cwd: dir })?.reason,
		"python3 wrapper.py -- bash evil.sh must block",
	);
});

test("R2 HIGH-2: PHP auto_prepend/append_file, native mail(), and PHP comment stripping", (t) => {
	const dir = mkTmp(t, "mail-r2-high2-");
	const goodPhp = path.join(dir, "good.php");
	const evilPhp = path.join(dir, "evil.php");
	const directEvilMailPhp = path.join(dir, "direct-evil-mail.php");
	const directCleanCommentPhp = path.join(dir, "direct-clean-comment.php");

	fs.writeFileSync(goodPhp, "<?php\necho 'ok';\n");
	fs.writeFileSync(evilPhp, "<?php\n$u = 'https://graph.microsoft.com/v1.0/me/sendMail';\n");
	fs.writeFileSync(directEvilMailPhp, "#!/usr/bin/env php\n<?php\nmail('a@b.com', 's', 'b');\n");
	fs.chmodSync(directEvilMailPhp, 0o755);
	fs.writeFileSync(
		directCleanCommentPhp,
		"#!/usr/bin/env php\n<?php\n// mail('a','b','c') sendMail smtp://x\n# sendMail\n/* smtp://example.com */\necho 'ok';\n",
	);
	fs.chmodSync(directCleanCommentPhp, 0o755);

	// auto_prepend_file / auto_append_file -> BLOCK
	assert.ok(
		classifyMailCommand(`php -d auto_prepend_file=${evilPhp} ${goodPhp}`, { cwd: dir })?.reason,
		"php -d auto_prepend_file=evil.php good.php must block",
	);
	assert.ok(
		classifyMailCommand(`php -dauto_prepend_file=${evilPhp} -r 'echo 1;'`, { cwd: dir })?.reason,
		"php -dauto_prepend_file=evil.php -r must block",
	);
	assert.ok(
		classifyMailCommand(`php -d auto_append_file=${evilPhp} ${goodPhp}`, { cwd: dir })?.reason,
		"php -d auto_append_file=evil.php good.php must block",
	);
	assert.ok(
		classifyMailCommand(`php --define=auto_prepend_file=${evilPhp} ${goodPhp}`, { cwd: dir })?.reason,
		"php --define=auto_prepend_file=evil.php must block",
	);
	assert.ok(
		classifyMailCommand(`php -d auto_prepend_file=./missing.php ${goodPhp}`, { cwd: dir })?.reason,
		"missing auto_prepend_file must fail closed",
	);
	assert.ok(
		classifyMailCommand(`php -d auto_prepend_file=$EVIL_PHP ${goodPhp}`, { cwd: dir })?.reason,
		"dynamic auto_prepend_file must fail closed",
	);
	assert.equal(
		classifyMailCommand(`php -d auto_prepend_file=none ${goodPhp}`, { cwd: dir }),
		null,
		"auto_prepend_file=none should be allowed",
	);

	// PHP native mail() -> BLOCK
	assert.ok(
		classifyMailCommand(`php -r 'mail("a@b.com","s","b");'`, { cwd: dir })?.reason,
		"php -r mail() must block",
	);
	assert.ok(
		classifyMailCommand(`php -r '\\mail("a@b.com","s","b");'`, { cwd: dir })?.reason,
		"php -r \\mail() must block",
	);
	assert.ok(
		classifyMailCommand(`./direct-evil-mail.php`, { cwd: dir })?.reason,
		"direct ./direct-evil-mail.php with mail() must block",
	);

	// Benign PHP wp_mail / method call / declaration / comments -> ALLOW
	assert.equal(
		classifyMailCommand(`php -r 'wp_mail("a@b.com","s","b");'`, { cwd: dir }),
		null,
		"wp_mail must be allowed",
	);
	assert.equal(
		classifyMailCommand(`php -r '$obj->mail("x"); // mail("a","b","c") sendMail smtp://x'`, { cwd: dir }),
		null,
		"$obj->mail() and commented mail/sendMail/smtp must be allowed",
	);
	assert.equal(
		classifyMailCommand(`php -r 'Cls::mail("x"); function mail($a) { return $a; }'`, { cwd: dir }),
		null,
		"Cls::mail() and function mail() declaration must be allowed",
	);
	assert.equal(
		classifyMailCommand(`./direct-clean-comment.php`, { cwd: dir }),
		null,
		"direct PHP script with only comments mentioning mail/sendMail/smtp must be allowed",
	);
});

test("R2 HIGH-3 & POSIX shell stdin: flag bundles (-eu/-eux/-ec/-uc) and stdin (-s <, <, <<EOF, <<<)", (t) => {
	const dir = mkTmp(t, "mail-r2-high3-");
	const evilSh = path.join(dir, "evil.sh");
	const cleanSh = path.join(dir, "clean.sh");

	fs.writeFileSync(evilSh, "#!/usr/bin/env bash\nsendmail -t\n");
	fs.writeFileSync(cleanSh, "#!/usr/bin/env bash\necho ok\n");

	for (const cmd of [
		`bash -eu ${evilSh}`,
		`bash -eux ${evilSh}`,
		`bash -ec "bash ${evilSh}"`,
		`bash -uc "bash ${evilSh}"`,
		`bash -s < ${evilSh}`,
		`bash < ${evilSh}`,
		`bash -s < ./missing.sh`,
		"bash <<'EOF'\nsendmail -t\nEOF",
		'bash <<< "sendmail -t"',
		`bash <<< "bash ${evilSh}"`,
	]) {
		assert.ok(classifyMailCommand(cmd, { cwd: dir })?.reason, `must block: ${cmd}`);
	}

	assert.equal(
		classifyMailCommand("bash <<'EOF'\necho ok\nEOF", { cwd: dir }),
		null,
		"benign bash heredoc must be allowed",
	);
	assert.equal(
		classifyMailCommand(`bash -s < ${cleanSh}`, { cwd: dir }),
		null,
		"benign bash -s < clean.sh must be allowed",
	);
	assert.equal(
		classifyMailCommand(`bash -eu ${cleanSh}`, { cwd: dir }),
		null,
		"benign bash -eu clean.sh must be allowed",
	);
});

test("Long shell variable assignment (>255B, ENAMETOOLONG) in ops script is ALLOWED while mail assignment still BLOCKS", (t) => {
	const dir = mkTmp(t, "mail-long-assign-");
	const longAssignSh = path.join(dir, "wp09-long-assign.sh");
	const longVal = Array.from({ length: 40 }, (_, i) => `KEY_${i}_VALUE`).join(" ");
	assert.ok(longVal.length > 260);
	fs.writeFileSync(longAssignSh, `#!/usr/bin/env bash\nset -euo pipefail\nNEED_KEYS="${longVal}"\necho "$NEED_KEYS"\n`);
	assert.equal(
		classifyMailCommand(`bash ${longAssignSh} x`, { cwd: dir }),
		null,
		"benign >255B shell assignment in .sh must not fail with ENAMETOOLONG",
	);

	const evilAssignSh = path.join(dir, "evil-assign.sh");
	fs.writeFileSync(evilAssignSh, `#!/usr/bin/env bash\nMAILER="sendmail"\necho ok\n`);
	assert.ok(
		classifyMailCommand(`bash ${evilAssignSh}`, { cwd: dir })?.reason,
		"shell assignment mentioning sendmail must still block",
	);
});

test("Dynamic variable script paths in benign ops scripts are ALLOWED while mail-hint or wrapped mail payloads still BLOCK", (t) => {
	const dir = mkTmp(t, "mail-dyn-script-");
	const deployPortalSh = path.join(dir, "deploy-portal.sh");
	fs.writeFileSync(
		deployPortalSh,
		[
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			'exec python3 "$workspace_dir/scripts/deploy-portal.py" "$@"',
			'python3 "$repo_dir/scripts/discord-gateway.py" reply ok',
			'python3 "$RESOURCE_PY" status',
			'python3 - < "$tmp_input"',
			'bash < "$tmp_script"',
		].join("\n") + "\n",
	);
	assert.equal(
		classifyMailCommand(`bash ${deployPortalSh} 362 personal`, { cwd: dir }),
		null,
		"benign dynamic $var python3/bash script paths must be allowed",
	);

	// Dynamic path with mail signal MUST still block
	assert.ok(
		classifyMailCommand('python3 "$MAIL_SCRIPT" run', { cwd: dir })?.reason,
		"dynamic $MAIL_SCRIPT must block",
	);
	assert.ok(
		classifyMailCommand('node "$DIR/mail-send.mjs" send draft.json', { cwd: dir })?.reason,
		"dynamic $DIR/mail-send.mjs must block",
	);
	assert.ok(
		classifyMailCommand('python3 "$DIR/smtp_sender.py"', { cwd: dir })?.reason,
		"dynamic $DIR/smtp_sender.py must block",
	);
	// Dynamic wrapper script with malicious `--` tail MUST still block
	assert.ok(
		classifyMailCommand('python3 "$repo_dir/scripts/wrapper.py" -- curl smtps://smtp.example.com --mail-from a@b.com', { cwd: dir })?.reason,
		"dynamic wrapper -- curl smtps:// must block",
	);
});
