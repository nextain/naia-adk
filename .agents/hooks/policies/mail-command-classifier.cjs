"use strict";
/**
 * Mail command classifier (CR-2) — tool-agnostic mail-send policy for OSS naia-adk.
 *
 * Full clause/argv port of the mail-send classifier using naia-adk's
 * shellClauses + effectiveCommands + recursive script inspection, with:
 *  - Per-clause enforcement (never returning ALLOW early across && / ; / |,
 *    arbitrary token offsets, or `bash -c "..."` wrappers).
 *  - Approval flags ['--ax', '--discord', '--receipt'] enforced per clause.
 *  - `--session` rejected everywhere (forgeable session claim).
 *  - `NODE_OPTIONS` preload blocked on mail-send.mjs invocations.
 *  - READ_ONLY commands (git, rg, grep, cat, etc.) skipped cleanly to prevent
 *    false positives on commit messages or searches.
 *  - Lazy, OSS-clean DM policy loading (zero hardcoded workspace IDs/paths).
 *
 * Pure: (command, data?) -> { reason } | null ({ reason } = BLOCK, null = pass).
 */

const fs = require("fs");
const path = require("path");
const { shellClauses } = require("../../../.claude/hooks/lib/git-command-parser.js");
const { effectiveCommands } = require("../../../.claude/hooks/lib/effective-argv.js");

const APPROVAL_FLAGS = new Set(["--ax", "--discord", "--receipt"]);
const FORBIDDEN_FLAGS = new Set(["--session"]);
const ALLOWED_NON_SEND_SUBS = new Set(["draft", "request", "preview", "status"]);

const READ_ONLY = /^(?:cat|head|tail|less|more|rg|grep|find|ls|stat|wc|git)$/;
const INTERPRETER = /^(?:node|nodejs|python[\d.]*|bash|sh|zsh|dash|perl|ruby|pwsh|powershell)(?:\.exe)?$/;
const SEND_RE = /\bsendMail\b|\bsend_mail\b|\bsmtps?:\/\/|--mail-(?:from|rcpt)\b|\b(?:msmtp|ssmtp)\b|\bsmtplib\b|\bnodemailer\b|smtp\.office365\b|\b(?:sendmail|swaks)\b|\bsmtp(?:lib)?\s*\.\s*(?:send|SMTP)|\.(?:send_message|sendmail)\s*\(|\/(?:messages\/[^\s'"`]+\/)?(?:send|reply|replyAll|forward|createReply|createReplyAll|createForward)(?:[/?'"`\s]|$)|\.(?:reply|replyAll|forward|createReply|createReplyAll|createForward)\s*\(/i;

/**
 * Optional DM policy (workspace-local). Returns the parsed policy object,
 * or null when absent/unreadable. Never throws; never embeds IDs.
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

function isMailSendScript(token) {
	return typeof token === "string" && /(?:^|[\\/])mail-send\.mjs$/i.test(token);
}

function hasNodeOptionsPreload(assigns) {
	return (assigns || []).some((a) => /NODE_OPTIONS/.test(typeof a === "string" ? a : JSON.stringify(a)));
}

/**
 * Validate a canonical `node ...mail-send.mjs <subcommand> ...` clause.
 * Returns:
 *   { matched: false }                   — not a mail-send.mjs invocation
 *   { matched: true, ok: true }          — valid approved clause (continue checking other clauses!)
 *   { matched: true, ok: false, reason } — denied clause (block immediately)
 */
function inspectMailSendClause(tokens, assigns, cwd) {
	const exe = path.basename(tokens[0] || "");
	const isNode = /^(?:node|nodejs)(?:\.exe)?$/.test(exe);
	const scriptIdx = tokens.findIndex((t) => isMailSendScript(t));
	if (scriptIdx === -1) return { matched: false };

	if (!isNode || scriptIdx !== 1) {
		return {
			matched: true,
			ok: false,
			reason: "[Harness] mail-send.mjs 는 정식 node CLI(draft/request/send)로만 실행할 수 있습니다.",
		};
	}

	if (hasNodeOptionsPreload(assigns)) {
		return {
			matched: true,
			ok: false,
			reason: "[Harness] mail-send.mjs 실행 시 NODE_OPTIONS 선적재 환경 변수는 금지됩니다.",
		};
	}

	if (tokens.some((t) => /\$\(|`/.test(t))) {
		return {
			matched: true,
			ok: false,
			reason: "[Harness] mail-send.mjs 인자에 명령 치환($( ) / backtick)은 허용되지 않습니다.",
		};
	}

	const sub = String(tokens[2] || "");
	const tail = tokens.slice(3);
	const flagNames = tail.filter((t) => t.startsWith("--")).map((t) => t.split("=")[0]);

	if (flagNames.some((f) => FORBIDDEN_FLAGS.has(f))) {
		return {
			matched: true,
			ok: false,
			reason: "[Harness] mail-send.mjs --session 은 위조 가능한 세션 주장이라 거부합니다. 승인 채널(--ax/--discord/--receipt)로 다시 보내십시오.",
		};
	}

	if (ALLOWED_NON_SEND_SUBS.has(sub)) {
		return { matched: true, ok: true };
	}

	if (sub !== "send") {
		return {
			matched: true,
			ok: false,
			reason: "[Harness] mail-send.mjs 는 정식 draft/request/preview/status/send 하위 명령만 허용합니다.",
		};
	}

	const extra = extraAllowFlags(loadDmPolicy(cwd));
	let approved = false;
	for (let i = 0; i < tail.length; i++) {
		const raw = tail[i];
		if (!raw.startsWith("--")) continue;
		const eq = raw.indexOf("=");
		const name = eq >= 0 ? raw.slice(0, eq) : raw;
		const val = eq >= 0 ? raw.slice(eq + 1) : tail[i + 1];
		if (APPROVAL_FLAGS.has(name) || extra.has(name)) {
			if (val && !val.startsWith("--")) approved = true;
		}
	}

	if (!approved) {
		return {
			matched: true,
			ok: false,
			reason: "[Harness] mail-send.mjs send 에는 검증 가능한 승인 채널(--ax/--discord/--receipt)이 필요합니다.",
		};
	}

	return { matched: true, ok: true };
}

function detectMailSend(command, cwd = process.cwd(), seen = new Set(), depth = 0) {
	if (typeof command !== "string" || !command.trim()) return null;
	if (depth > 8) return "[Harness] 중첩 스크립트 검사 한도를 초과했습니다.";

	const clauses = shellClauses(command);
	for (const clause of clauses) {
		for (const sub of clause.subs || []) {
			const hit = detectMailSend(sub, cwd, seen, depth + 1);
			if (hit) return hit;
		}
		const clauseStr = clause.map((t) => JSON.stringify(t)).join(" ");
		const commands = effectiveCommands(clauseStr, cwd);
		for (const entry of commands.length ? commands : [{ argv: clause, assigns: [] }]) {
			const tokens = entry.argv || [];
			if (entry.dir) cwd = entry.dir;
			if (entry.opaque) return "[Harness] 실행 명령을 안전하게 해석하지 못해 메일 발송을 차단합니다.";
			if (!tokens.length) continue;

			const executable = path.basename(tokens[0] || "");
			if (executable === "cd") {
				if (tokens[1] && !/[$`]/.test(tokens[1])) cwd = path.resolve(cwd, tokens[1]);
				continue;
			}
			if (READ_ONLY.test(executable)) continue;

			const mailCheck = inspectMailSendClause(tokens, entry.assigns, cwd);
			if (mailCheck.matched) {
				if (!mailCheck.ok) return mailCheck.reason;
				continue;
			}

			const text = tokens.join(" ");
			if (/mail-send\.mjs/i.test(text)) {
				return "[Harness] mail-send.mjs 는 정식 draft/request/send CLI로만 실행할 수 있습니다.";
			}

			const legacyTool = /^(?:node|nodejs)(?:\.exe)?$/.test(executable) && /^send(?:-cloud)?\.js$/i.test(path.basename(tokens[1] || ""));
			if (legacyTool && (["test", "preview"].includes(tokens[2]) || (tokens[2] === "send" && tokens.includes("--test-only")))) {
				continue;
			}

			if (SEND_RE.test(text)) {
				return "[Harness] 직접 Graph sendMail 또는 SMTP 발송은 승인 바인딩을 우회하므로 거부합니다. mail-send.mjs 승인 채널(--ax/--discord/--receipt)로 보내십시오.";
			}

			const legacySend = /send(?:-cloud)?\.js\s+send\b/i.test(text) && !/--test-only\b/.test(text);
			if (
				legacySend
				|| /gcloud\s+run\s+jobs\s+execute\s+press-release-send/i.test(text)
				|| /gcloud.*scheduler.*(?:create|run|resume).*press-release/i.test(text)
			) {
				return "[Harness] 외부 이메일 발송(기존 보도자료 직접 발송)은 차단됩니다. mail-send.mjs 승인 채널로 보내십시오.";
			}

			// Recursive inspection of executed scripts and local module dependencies.
			const candidates = INTERPRETER.test(executable) || ["source", "."].includes(executable)
				? tokens.slice(1).filter((t) => !t.startsWith("-"))
				: [tokens[0]];
			for (const word of candidates) {
				if (!word || /[\n\r]/.test(word)) continue;
				const file = path.resolve(cwd, word);
				let stat;
				try { stat = fs.statSync(file); } catch { continue; }
				if (!stat.isFile()) continue;
				if (!INTERPRETER.test(executable) && !["source", "."].includes(executable) && !/\.(?:sh|bash|py|[cm]?js|ps1)$/i.test(file)) {
					try {
						const fd = fs.openSync(file, "r");
						const head = Buffer.alloc(128);
						try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
						if (!head.toString().startsWith("#!")) continue;
					} catch { continue; }
				}
				if (seen.has(file)) continue;
				if (stat.size > 1024 * 1024) return "[Harness] 실행 스크립트 검사 크기 한도(1MB)를 초과했습니다.";
				seen.add(file);
				let content;
				try { content = fs.readFileSync(file, "utf8"); } catch { return "[Harness] 실행 스크립트 읽기에 실패했습니다."; }
				if (SEND_RE.test(content) || /send(?:-cloud)?\.js\s+send\b/i.test(content)) {
					return "[Harness] 실행 스크립트 내부의 직접 메일 발송(sendMail/SMTP)을 차단합니다.";
				}
				const nested = detectMailSend(content, path.dirname(file), seen, depth + 1);
				if (nested) return nested;
				for (const m of content.matchAll(/(?:require\s*\(\s*|from\s*|import\s*\(?\s*)['"](\.[^'"]+)['"]/g)) {
					let dep = path.resolve(path.dirname(file), m[1]);
					if (!fs.existsSync(dep) && fs.existsSync(dep + ".js")) dep += ".js";
					const hit = detectMailSend(`node ${JSON.stringify(dep)}`, path.dirname(file), seen, depth + 1);
					if (hit) return hit;
				}
			}
		}
	}
	return null;
}

/**
 * Classify a shell command for the mail gate.
 * Returns { reason } to block, null to pass (not a mail send, or approved).
 */
function classifyMailCommand(command, data = null) {
	if (typeof command !== "string" || !command) return null;
	const cwd = (data && typeof data.cwd === "string" && data.cwd) || process.cwd();
	const reason = detectMailSend(command, cwd);
	return reason ? { reason } : null;
}

module.exports = {
	APPROVAL_FLAGS: [...APPROVAL_FLAGS],
	classifyMailCommand,
	detectMailSend,
	loadDmPolicy,
};
