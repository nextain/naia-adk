"use strict";
/**
 * Mail command classifier (CR-2) — tool-agnostic mail-send policy for OSS naia-adk.
 *
 * Pure: (command, data?) -> { reason } | null ({ reason } = BLOCK, null = pass).
 *
 * Rules:
 *  - `mail-send.mjs send <draft> [--ax <ch>/<msg>] [--discord ...] [--receipt ...]`
 *    is the ONLY approved external-mail path. The channel flags bind the send
 *    to a verifiable out-of-band approval; anything else is denied.
 *  - `--session` is REJECTED everywhere (forgeable session claim; dropped in 1a).
 *  - Direct Graph `sendMail` calls and SMTP submissions bypass the approval
 *    binding entirely and are denied.
 *  - Nextain `dm-policy.js` coupling is removed: an optional DM policy is
 *    loaded lazily from `NAIA_DM_POLICY_PATH` (or `<cwd>/.claude/dm/policy.json`)
 *    and only contributes extra allow-flags when present. Zero hardcoded
 *    workspace IDs or hashes live in this module.
 */

const fs = require("fs");
const path = require("path");

const APPROVAL_FLAGS = new Set(["--ax", "--discord", "--receipt"]);
const FORBIDDEN_FLAGS = new Set(["--session"]);

const GRAPH_SENDMAIL_RE = /(^|[^A-Za-z0-9_])(sendMail)(?![A-Za-z0-9_])/;
const SMTP_RE = /(^|[^A-Za-z0-9_])(smtplib|sendmail(\.exe)?|nodemailer|swaks)(?![A-Za-z0-9_])/i;

function splitTokens(command) {
	const out = [];
	let cur = "", quote = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			if (ch === quote) quote = null;
			else cur += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (cur) { out.push(cur); cur = ""; }
		} else {
			cur += ch;
		}
	}
	if (cur) out.push(cur);
	return out;
}

function scriptIndex(tokens) {
	return tokens.findIndex((t, i) => i <= 4 && /(?:^|[\\/])mail-send\.mjs$/i.test(t));
}

/**
 * Optional DM policy (Nextain workspaces only). Returns the parsed policy
 * object, or null when absent/unreadable. Never throws; never embeds IDs.
 */
function loadDmPolicy(cwd) {
	const candidates = [];
	if (process.env.NAIA_DM_POLICY_PATH) candidates.push(process.env.NAIA_DM_POLICY_PATH);
	if (cwd) candidates.push(path.join(cwd, ".claude", "dm", "policy.json"));
	for (const file of candidates) {
		try {
			if (!file || !path.isAbsolute(file)) continue;
			const doc = JSON.parse(fs.readFileSync(file, "utf8"));
			if (doc && typeof doc === "object" && !Array.isArray(doc)) return doc;
		} catch { /* absent or unreadable: run without it */ }
	}
	return null;
}

function extraAllowFlags(dmPolicy) {
	const flags = dmPolicy && Array.isArray(dmPolicy.mailSendExtraAllowFlags)
		? dmPolicy.mailSendExtraAllowFlags
		: [];
	return new Set(flags.filter((f) => typeof f === "string" && f.startsWith("--")));
}

/**
 * Classify a shell command for the mail gate.
 * Returns { reason } to block, null to pass (not a mail send, or approved).
 */
function classifyMailCommand(command, data = null) {
	if (typeof command !== "string" || !command) return null;
	const cwd = (data && typeof data.cwd === "string" && data.cwd) || process.cwd();
	const tokens = splitTokens(command);
	if (!tokens.length) return null;

	const idx = scriptIndex(tokens);
	if (idx >= 0) {
		const sub = String(tokens[idx + 1] || "");
		if (sub !== "send") return null;
		const flags = tokens.slice(idx + 2);
		const flagNames = flags.filter((t) => t.startsWith("--")).map((t) => t.split("=")[0]);
		if (flagNames.some((f) => FORBIDDEN_FLAGS.has(f))) {
			return { reason: "[Harness] mail-send.mjs --session 은 위조 가능한 세션 주장이라 거부합니다. 승인 채널(--ax/--discord/--receipt)로 다시 보내십시오." };
		}
		const extra = extraAllowFlags(loadDmPolicy(cwd));
		const approved = flagNames.some((f) => APPROVAL_FLAGS.has(f) || extra.has(f));
		if (!approved) {
			return { reason: "[Harness] mail-send.mjs send 에는 검증 가능한 승인 채널(--ax/--discord/--receipt)이 필요합니다." };
		}
		return null;
	}

	if (GRAPH_SENDMAIL_RE.test(command)) {
		return { reason: "[Harness] 직접 Graph sendMail 호출은 승인 바인딩을 우회하므로 거부합니다. mail-send.mjs 승인 채널로 보내십시오." };
	}
	if (SMTP_RE.test(command)) {
		return { reason: "[Harness] 직접 SMTP 발송(smtplib/sendmail/nodemailer/swaks)은 승인 바인딩을 우회하므로 거부합니다. mail-send.mjs 승인 채널로 보내십시오." };
	}
	return null;
}

module.exports = {
	APPROVAL_FLAGS: [...APPROVAL_FLAGS],
	classifyMailCommand,
	loadDmPolicy,
};
