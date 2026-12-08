"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {checkDetachedWorkerCommand}=require("../../../.claude/hooks/lib/effective-argv.js");
const {shellClauses}=require("../../../.claude/hooks/lib/git-command-parser.js");

function collectAllClauses(command) {
	const out = [];
	const visit = (src, depth) => {
		if (!src || depth > 4) return;
		for (const cl of shellClauses(src)) {
			const toks = Array.from(cl).map((t) => String(t)).filter(Boolean);
			if (toks.length) out.push(toks);
			if (Array.isArray(cl.subs)) {
				for (const sub of cl.subs) visit(sub, depth + 1);
			}
		}
	};
	visit(command, 0);
	return out;
}

/** email-send-guard */
function emailSend(command) {
	const SEND_PATTERNS = [
		{ pattern: /send\.js\s+send/, label: "send.js send (실제 기자 발송)" },
		{ pattern: /send-cloud\.js\s+send/, label: "send-cloud.js send (클라우드 발송)" },
		{ pattern: /gcloud\s+run\s+jobs\s+execute\s+press-release-send/, label: "Cloud Run Job 실행 (실제 발송)" },
		{ pattern: /gcloud\s+scheduler\s+jobs\s+(?:create|run|resume)\s+press-release/, label: "Cloud Scheduler 생성/실행 (예약 발송)" },
	];
	const clauses = collectAllClauses(command);
	for (const tokens of clauses) {
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		const cmd = tokens.join(" ");
		if (/send\.js\s+preview/.test(cmd)) continue;
		if (/send\.js\s+test/.test(cmd) && !/send\.js\s+send/.test(cmd)) continue;
		if (/send\.js\s+send\s+.*--test-only/.test(cmd)) continue;
		if (/send-cloud\.js\s+test/.test(cmd)) continue;
		if (/send-cloud\.js\s+preview/.test(cmd)) continue;
		if (/send-cloud\.js\s+send\s+.*--test-only/.test(cmd)) continue;
		if (/press-release-test/.test(cmd) && !/press-release-send/.test(cmd)) continue;
		if (/gcloud.*(?:describe|logs|list)/.test(cmd)) continue;
		if (/gcloud.*scheduler.*(?:pause|delete|describe)/.test(cmd)) continue;
		if (/check-replies\.js/.test(cmd)) continue;
		for (const p of SEND_PATTERNS) {
			if (p.pattern.test(cmd)) {
				return {
					reason:
						`[Harness] 외부 이메일 발송 차단: \`${p.label}\`\n\n` +
						"외부 수신자에게 이메일을 발송하려면 사용자의 명시적 승인이 필요합니다.\n\n" +
						"허용된 명령:\n" +
						"  - node send.js test (TEST_RECIPIENT 로 테스트 — 미지정 시 발신 계정)\n" +
						"  - node send.js preview (수신자 목록 확인)\n" +
						"  - gcloud run jobs execute press-release-test (클라우드 테스트)\n\n" +
						"실제 발송은 사용자가 직접 터미널에서 실행하거나,\n" +
						"사용자가 '발송해' '보내' 등 명시적으로 지시한 경우에만 진행하세요.",
				};
			}
		}
	}
	return null;
}

const PR_FAIL_REASON =
	"[Guard] pr-guard 내부 오류 — 안전을 위해 GitHub 쓰기 차단.\n" +
	"명령을 직접 실행하거나 저장소 메인테이너에게 확인 요청하세요.";

function findExternalUpstream(cwd) {
	try {
		const { execSync } = require("child_process");
		const out = execSync("git remote -v", { cwd, timeout: 3000, stdio: ["pipe", "pipe", "pipe"] }).toString();
		const lines = out.split("\n").filter(Boolean);
		for (const line of lines) {
			const m = line.match(/\t([^\s]+)/);
			if (!m) continue;
			const url = m[1];
			if (url.includes("github.com") && !url.includes("github.com/nextain/")) return url;
		}
	} catch {
		// git not available or not a repo — safe to ignore
	}
	return null;
}

/** pr-guard — block GitHub writes to non-nextain repos (fail-closed via adapter) */
function prGuard(command, data) {
	const cwd = (data && data.cwd) || process.cwd();
	const WRITE_SUBCOMMANDS = [
		["issue", "create"], ["issue", "comment"], ["issue", "edit"],
		["pr", "create"], ["pr", "comment"], ["pr", "reopen"], ["pr", "edit"],
		["pr", "review"], ["pr", "merge"], ["release", "create"],
	];
	const clauses = collectAllClauses(command);
	for (const tokens of clauses) {
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		const clauseText = tokens.join(" ");
		// Branch-protection bypass: `gh pr merge --admin` (flag position free, `--admin=true` too) and
		// the REST merge endpoint (`gh api -X PUT .../pulls/N/merge`) skip the protection a PR merge must respect.
		if ((/\bgh\b[^\n]*\bpr\s+merge\b/.test(clauseText) && /(?:^|\s)--admin(?:=\S*)?(?:\s|$)/.test(clauseText))
			|| (/\bgh\s+api\b/.test(clauseText) && /\/pulls\/\d+\/merge\b/.test(clauseText))) {
			return { reason: "[Guard] 관리자 우회 병합 차단 (gh pr merge --admin / gh api .../merge)\n보호 가지의 필수 검사·리뷰를 건너뛰는 병합입니다. --admin 없이 병합하거나 저장소 메인테이너가 직접 실행하세요." };
		}
		const ghIdx = tokens.findIndex((t) => /(?:^|[\\/])gh(?:\.exe)?$/i.test(t));
		if (ghIdx < 0) continue;
		const ghArgs = tokens.slice(ghIdx + 1);
		const isWrite = WRITE_SUBCOMMANDS.some(([group, action]) => {
			const gIdx = ghArgs.indexOf(group);
			return gIdx >= 0 && ghArgs[gIdx + 1] === action;
		});
		if (!isWrite) continue;
		let repo = null;
		for (let i = 0; i < ghArgs.length; i++) {
			const a = ghArgs[i];
			if ((a === "--repo" || a === "-R") && ghArgs[i + 1]) {
				repo = ghArgs[i + 1];
				break;
			}
			if (a.startsWith("--repo=")) {
				repo = a.slice("--repo=".length);
				break;
			}
			if (/^-R.+$/.test(a)) {
				repo = a.slice(2);
				break;
			}
		}
		if (repo) {
			if (repo.startsWith("nextain/")) continue;
			return {
				reason:
					`[Guard] 외부 repo 쓰기 차단: --repo ${repo}\n` +
					"nextain/* 외의 repo 대상 쓰기 작업은 저장소 메인테이너의 명시적 승인이 필요합니다.\n" +
					"승인 후 직접 실행하거나 이 세션에서 명시적으로 승인을 요청하세요.",
			};
		}
		const externalRemote = findExternalUpstream(cwd);
		if (externalRemote) {
			return {
				reason:
					`[Guard] GitHub 쓰기 차단 — --repo 미지정 + 외부 upstream 감지\n` +
					`CWD(${cwd})에 외부 remote가 있습니다: ${externalRemote}\n` +
					"--repo nextain/<repo> 를 명시하거나 저장소 메인테이너의 승인 후 직접 실행하세요.",
			};
		}
		return {
			reason:
				"[Guard] GitHub 쓰기 차단 (--repo 미지정)\n" +
				"대상 repo를 확인할 수 없습니다. --repo nextain/<repo> 를 명시하거나 " +
				"저장소 메인테이너의 승인 후 직접 실행하세요.",
		};
	}
	return null;
}

function checkRmTokens(tokens, home) {
	for (let i = 0; i < tokens.length; i++) {
		if (!/(?:^|[\\/])rm(?:\.exe)?$/i.test(tokens[i])) continue;
		const args = tokens.slice(i + 1);
		const dd = args.indexOf("--");
		const flagZone = dd >= 0 ? args.slice(0, dd) : args;
		const flags = flagZone.filter((a) => a.startsWith("-"));
		const recursive = flags.some((f) => /^--recursive$/.test(f) || /^-(?!-)[A-Za-z]*[rR][A-Za-z]*$/.test(f));
		const forced = flags.some((f) => /^--force$/.test(f) || /^-(?!-)[A-Za-z]*f[A-Za-z]*$/.test(f));
		if (!recursive) continue;
		if (flags.some((f) => f === "--no-preserve-root")) {
			return { reason: rootDeleteReason("--no-preserve-root") };
		}
		if (!forced) continue;
		const targets = dd >= 0
			? [...flagZone.filter((a) => !a.startsWith("-")), ...args.slice(dd + 1)]
			: args.filter((a) => !a.startsWith("-"));
		for (const target of targets) {
			const normalized = target.replace(/\/+$/, "") || (target.startsWith("/") ? "/" : target);
			const expanded = normalized.replace(/^(~|\$HOME|\$\{HOME\})/, home || "~");
			const rootLike =
				normalized === "/" ||
				normalized === "/*" ||
				/^(~|\$HOME|\$\{HOME\})$/.test(normalized) ||
				/^(~|\$HOME|\$\{HOME\})\/\*$/.test(normalized) ||
				(home && (expanded === home || expanded === `${home}/*`));
			if (rootLike) return { reason: rootDeleteReason(target) };
		}
	}
	return null;
}

function catastrophicDelete(command) {
	const stripped = core.stripQuotesBlank(command);
	if (/^\s*(echo|printf)\s/.test(stripped) && !/(?:[|;&\r\n`]|\$\(|[<>]\()/.test(stripped)) return null;
	const home = (process.env.HOME || "").replace(/\/+$/, "");
	for (const tokens of collectAllClauses(command)) {
		const head = path.basename(tokens[0] || "").toLowerCase();
		if (head === "echo" || head === "printf") continue;
		const hit = checkRmTokens(tokens, home);
		if (hit) return hit;
	}
	const candidates = [stripped, ...(core.extractExecutableSubstitutions ? core.extractExecutableSubstitutions(command) : [])];
	// Split only on statement separators. A pipe is overwhelmingly ordinary usage
	// (`... | xargs rm`) and splitting on it produced false positives.
	for (const candidate of candidates) {
		for (const segment of candidate.split(/&&|\|\||;|\n/)) {
			const match = segment.match(/(?:^|\s)rm(\s+.*)?$/);
			if (!match) continue;
			const args = (match[1] || "").trim().split(/\s+/).filter(Boolean);
			const hit = checkRmTokens(["rm", ...args], home);
			if (hit) return hit;
		}
	}
	return null;
}

function rootDeleteReason(target) {
	return (
		`[Harness] 복구 불가능한 삭제 차단: \`rm -rf ${target}\`\n` +
		"이 대상은 시스템 루트 또는 홈 디렉터리 자체입니다. 되돌릴 수 없습니다.\n" +
		"지우려는 것이 특정 하위 경로라면 그 경로를 명시하세요."
	);
}

/**
 * detached-worker-guard — block detached/asynchronous launches of worker CLIs
 * (agy, codex, claude -p/--print, muse exec, opencode run, etc.) outside the two
 * sanctioned entrypoints (scripts/worker-runner/spawn-worker.mjs and configured
 * server standard adapter script path).
 */
function detachedWorker(command, data, opts) {
	const cwd = (data && data.cwd) || (opts && opts.cwd) || process.cwd();
	const hit = checkDetachedWorkerCommand(command, {
		...(opts || {}),
		cwd,
		env: (opts && opts.env) || process.env,
	});
	if (!hit) return null;
	return { reason: hit.reason };
}


module.exports={emailSend,prGuard,catastrophicDelete,detachedWorker,PR_FAIL_REASON};
