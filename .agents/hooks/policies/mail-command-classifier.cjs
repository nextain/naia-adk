"use strict";
/**
 * Mail command classifier (CR-2 / P2-2) — tool-agnostic mail-send policy for OSS naia-adk.
 *
 * Per-clause shell/argv classifier with execution-source-first parsing for Node/Python:
 *  - Per-clause enforcement (never returning ALLOW early across && / ; / |,
 *    arbitrary token offsets, or `bash -c "..."` wrappers).
 *  - Approval flags ['--ax', '--discord', '--receipt'] enforced per clause.
 *  - `--session` rejected everywhere (forgeable session claim).
 *  - Legacy `send.js` / `send-cloud.js` policy evaluated before generic script scan
 *    (`test`/`preview`/`send --test-only` allowed; `send` blocked even if missing).
 *  - Pre-argv split for `node`/`nodejs`/`python`/`python3` separating execution sources
 *    (env preloads, CLI preloads, inline `-e`/`-p`/`-c`, Python `-m`, entry script,
 *    and stdin/heredocs) from harmless data arguments after a clean script.
 *  - Lexical comment/docstring stripper (`stripCodeComments`) with proper JS string,
 *    template literal (`...${...}...`), regex literal, and Python string/docstring handling.
 *  - Recursive local import scanner (`.js`/`.mjs`/`.cjs`/`.ts` & relative `.py`,
 *    Fail-Closed at depth > 5, missing/unreadable/binary execution sources, `data:`
 *    preloads, and unknown interpreter flags).
 *  - Lazy, OSS-clean DM policy loading (zero hardcoded workspace IDs/paths).
 *
 * Pure: (command, data?) -> { reason } | null ({ reason } = BLOCK, null = pass).
 */

const fs = require("fs");
const path = require("path");
const { fileURLToPath } = require("url");
const { shellClauses, effectiveCommands } = require("../../../.claude/hooks/lib/effective-argv.js");
const { NODE_VALUE_FLAGS: SHARED_NODE_VALUE_FLAGS } = require("../core/pipe-payload-helpers.cjs");

const APPROVAL_FLAGS = new Set(["--ax", "--discord", "--receipt"]);
const FORBIDDEN_FLAGS = new Set(["--session"]);
const ALLOWED_NON_SEND_SUBS = new Set(["draft", "request", "preview", "status"]);

const READ_ONLY = /^(?:cat|head|tail|less|more|rg|grep|find|ls|stat|wc|git)$/;
const NODE_INTERPRETER = /^(?:node|nodejs|tsx|bun|deno|ts-node)(?:\.exe)?$/i;
const PYTHON_INTERPRETER = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const POSIX_SHELL = /^(?:bash|sh|zsh|dash|ksh)(?:\.exe)?$/i;
const PHP_INTERPRETER = /^php(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const INTERPRETER = /^(?:node|nodejs|tsx|bun|deno|ts-node|python[\d.]*|php[\d.]*|bash|sh|zsh|dash|ksh|perl|ruby|pwsh|powershell)(?:\.exe)?$/i;
const SHELL_EXT_RE = /\.(?:sh|bash|zsh|dash|ksh)$/i;
const SHELL_SHEBANG_RE = /^#!.*\b(?:sh|bash|zsh|dash|ksh)\b/i;
const NON_SHELL_EXT_RE = /\.(?:php\d*|rb|pl|pm|ps1|psm1|psd1|py|pyw|[cm]?js|[cm]?ts|json|ya?ml|xml|html?|css|md|txt|sql|ini|conf|cfg|env)$/i;
const DIRECT_SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|dash|ksh|py|pyw|[cm]?js|[cm]?ts|php\d*|rb|pl|ps1)$/i;
const WRAPPER_SUBCOMMAND_RE = /^(?:bash|sh|zsh|dash|ksh|node|nodejs|tsx|bun|deno|ts-node|python(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|perl|ruby|pwsh|powershell|curl|az|gcloud|sendmail|msmtp|ssmtp|swaks|nodemailer|env|timeout|sudo|nohup|setsid|flock|xargs|exec|command)(?:\.exe)?$/i;
const OPAQUE_MAIL_HINT_RE = /\b(?:mail[-_]?(?:send|script|sender)|send[-_]?mail|sendmail|msmtp|ssmtp|swaks|nodemailer|smtplib|graph\.microsoft\.com|press-release)\b|(?<![A-Za-z0-9])smtp(?:s|lib)?(?![A-Za-z0-9])|(?<![A-Za-z0-9])smtp[-_][A-Za-z0-9_-]+|\bsend(?:-cloud)?\.js\b|\b(?:NODE_OPTIONS|PYTHONSTARTUP)\b/i;
const SEND_RE = /\bsendMail\b|\bsend_mail\b|\bsmtps?:\/\/|--mail-(?:from|rcpt)\b|\b(?:msmtp|ssmtp)\b|\bsmtplib\b|\bnodemailer\b|smtp\.office365\b|\b(?:sendmail|swaks)\b|\bsmtp(?:lib)?\s*\.\s*(?:send|SMTP)|\.(?:send_message|sendmail)\s*\(|\/(?:messages\/[^\s'"`]+\/)?(?:send|reply|replyAll|forward|createReply|createReplyAll|createForward)(?:[/?'"`\s]|$)|\.(?:reply|replyAll|forward|createReply|createReplyAll|createForward)\s*\(/i;

const PYTHON_BLOCKED_MAIL_MODULE_RE = /^(?:smtplib|smtpd|aiosmtplib|yagmail|redmail|email\.smtp)(?:\.|$)/i;
const CHILD_MAIL_SEND_RE = /\bmail-send\.mjs\b/i;
const CHILD_LEGACY_SEND_RE = /\bsend(?:-cloud)?\.js['"`\s,\]]+\bsend\b/i;
const CHILD_GCLOUD_JOB_RE = /\bgcloud\b[\s\S]{0,120}\bpress-release-send\b/i;
const CHILD_GCLOUD_SCHED_RE = /\bgcloud\b[\s\S]{0,120}\bscheduler\b[\s\S]{0,120}\b(?:create|run|resume)\b[\s\S]{0,120}\bpress-release\b/i;

const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_IMPORT_DEPTH = 5;
const MAX_SHELL_DEPTH = 8;

const REDIR_OP_ONLY_RE = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/;
const REDIR_GLUED_RE = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)(?!\()[\s\S]+$/;

const NODE_PRELOAD_FLAGS = new Set([
	"-r", "--require", "--import", "--loader", "--experimental-loader", "--preload",
]);

const NODE_VALUE_FLAGS = new Set([
	...SHARED_NODE_VALUE_FLAGS,
	"-C", "--conditions", "--input-type", "--title",
	"--redirect-warnings", "--env-file", "--env-file-if-exists",
	"--openssl-config", "--max-old-space-size", "--max-old-space-size-percentage",
	"--max-semi-space-size", "--diagnostic-dir", "--heapsnapshot-signal",
	"--heapsnapshot-near-heap-limit", "--dns-result-order", "--tls-cipher-list",
	"--tls-keylog", "--report-dir", "--report-directory", "--report-filename",
	"--report-signal", "--icu-data-dir", "--disable-warning", "--disable-proto",
	"--inspect-port", "--debug-port", "--inspect-publish-uid",
	"--cpu-prof-dir", "--cpu-prof-name", "--cpu-prof-interval",
	"--heap-prof-dir", "--heap-prof-name", "--heap-prof-interval",
	"--experimental-policy", "--policy-integrity", "--max-http-header-size",
	"--secure-heap", "--secure-heap-min", "--unhandled-rejections",
	"--v8-pool-size", "--use-largepages", "--trace-event-categories",
	"--trace-event-file-pattern", "--experimental-specifier-resolution",
	"--watch-path", "--watch-kill-signal", "--test-timeout", "--test-shard",
	"--test-concurrency", "--test-name-pattern", "--test-skip-pattern",
	"--test-reporter", "--test-reporter-destination", "--test-coverage-branches",
	"--test-coverage-functions", "--test-coverage-lines", "--test-coverage-include",
	"--test-coverage-exclude", "--test-rerun-failures", "--localstorage-file",
	"--experimental-default-type", "--allow-fs-read", "--allow-fs-write",
	"--build-snapshot-config", "--experimental-config-file",
	"--experimental-sea-config", "--experimental-test-isolation",
	"--network-family-autoselection-attempt-timeout", "--run", "--snapshot-blob",
	"--trace-require-module", "--stack-size",
]);

// Remove preload flags from generic value-flag table so they always go to preload scanning.
for (const flag of NODE_PRELOAD_FLAGS) {
	NODE_VALUE_FLAGS.delete(flag);
}

const NODE_OPTIONAL_EQ_FLAGS = new Set([
	"--inspect", "--inspect-brk", "--inspect-wait",
]);

const NODE_BOOL_FLAGS = new Set([
	"-c", "--check", "-h", "--help", "-i", "--interactive", "-v", "--version",
	"--abort-on-uncaught-exception", "--allow-addons", "--allow-child-process",
	"--allow-wasi", "--allow-worker", "--build-snapshot", "--completion-bash",
	"--cpu-prof", "--disable-sigusr1", "--disable-wasm-trap-handler",
	"--disallow-code-generation-from-strings", "--enable-etw-stack-walking",
	"--enable-fips", "--enable-network-family-autoselection", "--enable-source-maps",
	"--entry-url", "--experimental-addon-modules", "--experimental-async-context-frame",
	"--experimental-default-config-file", "--experimental-detect-module",
	"--experimental-eventsource", "--experimental-fetch",
	"--experimental-import-meta-resolve", "--experimental-inspector-network-resource",
	"--experimental-json-modules", "--experimental-modules",
	"--experimental-network-inspection", "--experimental-permission",
	"--experimental-print-required-tla", "--experimental-require-module",
	"--experimental-sqlite", "--experimental-strip-types",
	"--experimental-test-coverage", "--experimental-test-module-mocks",
	"--experimental-transform-types", "--experimental-vm-modules",
	"--experimental-wasm-modules", "--experimental-websocket",
	"--experimental-webstorage", "--experimental-worker-inspection",
	"--expose-gc", "--force-context-aware", "--force-fips",
	"--force-node-api-uncaught-exceptions-policy", "--frozen-intrinsics",
	"--harmony", "--heap-prof", "--huge-max-old-generation-size",
	"--insecure-http-parser", "--inspect", "--inspect-brk", "--inspect-wait",
	"--interpreted-frames-native-stack", "--jitless",
	"--no-addons", "--no-deprecation", "--no-experimental-detect-module",
	"--no-experimental-fetch", "--no-experimental-global-customevent",
	"--no-experimental-global-navigator", "--no-experimental-global-webcrypto",
	"--no-experimental-repl-await", "--no-experimental-require-module",
	"--no-experimental-sqlite", "--no-experimental-strip-types",
	"--no-experimental-websocket", "--no-extra-info-on-fatal-exception",
	"--no-force-async-hooks-checks", "--no-global-search-paths",
	"--no-network-family-autoselection", "--no-warnings",
	"--node-memory-debug", "--openssl-legacy-provider", "--openssl-shared-config",
	"--pending-deprecation", "--permission", "--preserve-symlinks",
	"--preserve-symlinks-main", "--prof", "--prof-process",
	"--report-compact", "--report-exclude-env", "--report-exclude-network",
	"--report-on-fatalerror", "--report-on-signal", "--report-uncaught-exception",
	"--test", "--test-force-exit", "--test-only", "--test-update-snapshots",
	"--throw-deprecation", "--tls-max-v1.2", "--tls-max-v1.3",
	"--tls-min-v1.0", "--tls-min-v1.1", "--tls-min-v1.2", "--tls-min-v1.3",
	"--trace-atomics-wait", "--trace-deprecation", "--trace-env",
	"--trace-env-js-stack", "--trace-env-native-stack", "--trace-exit",
	"--trace-gc", "--trace-promises", "--trace-sigint", "--trace-sync-io",
	"--trace-tls", "--trace-uncaught", "--trace-warnings",
	"--track-heap-objects", "--use-bundled-ca", "--use-env-proxy",
	"--use-openssl-ca", "--use-system-ca", "--v8-options",
	"--watch", "--watch-preserve-output", "--zero-fill-buffers",
]);

const PYTHON_BOOL_SHORT_CHARS = new Set([
	"b", "B", "d", "E", "h", "?", "i", "I", "O", "P", "q", "s", "S", "u", "v", "V", "x", "t", "3",
]);
const PYTHON_VALUE_SHORT_CHARS = new Set(["W", "X", "Q"]);
const PYTHON_BOOL_LONG_FLAGS = new Set([
	"--help", "--version", "--help-env", "--help-xoptions", "--help-all",
]);

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
	"return", "case", "throw", "in", "of", "typeof", "void", "delete",
	"yield", "await", "new", "else", "do", "instanceof", "export", "default",
]);

const JS_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];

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
		} catch {
			/* absent or unreadable: run without it */
		}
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

function isRedirToken(tok) {
	return REDIR_OP_ONLY_RE.test(tok) || REDIR_GLUED_RE.test(tok);
}

/**
 * Consume a shell redirection token (and its target if separate) from argv.
 * Records stdin here-strings (`<<<`) and stdin input files (`<`) into `out`.
 * Returns number of tokens consumed (0 if not a redirection).
 */
function consumeRedirection(tokens, idx, out) {
	const tok = String(tokens[idx] || "");
	if (REDIR_OP_ONLY_RE.test(tok)) {
		const next = idx + 1 < tokens.length ? String(tokens[idx + 1] || "") : null;
		if (/^(?:0)?<<<$/.test(tok)) {
			if (next !== null) out.stdinInline.push(next);
		} else if (/^(?:0)?<(?:>)?$/.test(tok)) {
			if (next !== null) out.stdinFiles.push(next);
		}
		return next !== null ? 2 : 1;
	}
	if (REDIR_GLUED_RE.test(tok)) {
		const hereM = tok.match(/^(?:0)?<<<([\s\S]+)$/);
		if (hereM) {
			out.stdinInline.push(hereM[1]);
			return 1;
		}
		const inFileM = tok.match(/^(?:0)?<(?!<|\(|&)([\s\S]+)$/);
		if (inFileM) {
			out.stdinFiles.push(inFileM[1]);
			return 1;
		}
		return 1;
	}
	return 0;
}

/**
 * Collect any remaining stdin redirections (`<<<` or `< file`) that appear after `-`.
 */
function collectTrailingStdinRedirs(tokens, startIdx, out) {
	let i = startIdx;
	while (i < tokens.length) {
		const step = consumeRedirection(tokens, i, out);
		i += step > 0 ? step : 1;
	}
}

/**
 * Split argv for `node`/`nodejs` or `python`/`python3` into execution sources
 * vs trailing data arguments (`argsAfterScript`).
 */
function splitInterpreterArgv(tokens, { isNode }) {
	const parsed = {
		preloads: [],
		evalCodes: [],
		moduleName: null,
		script: null,
		readsStdin: false,
		entryUrl: false,
		argsAfterScript: [],
		stdinInline: [],
		stdinFiles: [],
		unknownFlag: null,
		parseError: null,
	};

	if (isNode) {
		let i = 1;
		while (i < tokens.length) {
			const redirStep = consumeRedirection(tokens, i, parsed);
			if (redirStep > 0) {
				i += redirStep;
				continue;
			}

			const tok = String(tokens[i] || "");
			if (tok === "--run" && i + 1 < tokens.length) {
				parsed.script = "--run";
				parsed.argsAfterScript = tokens.slice(i + 1).map(String);
				break;
			}
			if (tok === "--") {
				i += 1;
				while (i < tokens.length) {
					const rStep = consumeRedirection(tokens, i, parsed);
					if (rStep > 0) {
						i += rStep;
						continue;
					}
					break;
				}
				if (i < tokens.length) {
					if (tokens[i] === "-") {
						parsed.readsStdin = true;
					} else {
						parsed.script = String(tokens[i]);
					}
					parsed.argsAfterScript = tokens.slice(i + 1).map(String);
					if (parsed.readsStdin) {
						collectTrailingStdinRedirs(tokens, i + 1, parsed);
					}
				}
				break;
			}

			if (tok === "-") {
				parsed.readsStdin = true;
				parsed.argsAfterScript = tokens.slice(i + 1).map(String);
				collectTrailingStdinRedirs(tokens, i + 1, parsed);
				break;
			}

			if (!tok.startsWith("-")) {
				if (parsed.evalCodes.length === 0) {
					parsed.script = tok;
					parsed.argsAfterScript = tokens.slice(i + 1).map(String);
				} else {
					parsed.argsAfterScript = tokens.slice(i).map(String);
				}
				break;
			}

			if (tok.startsWith("--")) {
				const eq = tok.indexOf("=");
				const name = eq >= 0 ? tok.slice(0, eq) : tok;
				const eqVal = eq >= 0 ? tok.slice(eq + 1) : null;

				if (NODE_PRELOAD_FLAGS.has(name)) {
					if (eqVal !== null) {
						parsed.preloads.push(eqVal);
						i += 1;
					} else if (i + 1 < tokens.length) {
						parsed.preloads.push(String(tokens[i + 1]));
						i += 2;
					} else {
						parsed.parseError = `missing value for ${name}`;
						break;
					}
					continue;
				}

				if (name === "--eval") {
					if (eqVal !== null) {
						parsed.evalCodes.push(eqVal);
						i += 1;
					} else if (i + 1 < tokens.length) {
						parsed.evalCodes.push(String(tokens[i + 1]));
						i += 2;
					} else {
						parsed.parseError = "missing value for --eval";
						break;
					}
					continue;
				}

				if (name === "--print") {
					if (eqVal !== null) {
						parsed.evalCodes.push(eqVal);
						i += 1;
					} else if (
						i + 1 < tokens.length
						&& !String(tokens[i + 1]).startsWith("-")
						&& !isRedirToken(String(tokens[i + 1]))
					) {
						parsed.evalCodes.push(String(tokens[i + 1]));
						i += 2;
					} else {
						i += 1;
					}
					continue;
				}

				if (name === "--entry-url") {
					if (eqVal !== null) {
						parsed.unknownFlag = tok;
						break;
					}
					parsed.entryUrl = true;
					i += 1;
					continue;
				}

				if (NODE_VALUE_FLAGS.has(name)) {
					if (eqVal !== null) {
						i += 1;
					} else if (i + 1 < tokens.length) {
						i += 2;
					} else {
						parsed.parseError = `missing value for ${name}`;
						break;
					}
					continue;
				}

				if (NODE_OPTIONAL_EQ_FLAGS.has(name)) {
					i += 1;
					continue;
				}

				if (NODE_BOOL_FLAGS.has(name) && eqVal === null) {
					i += 1;
					continue;
				}

				parsed.unknownFlag = tok;
				break;
			}

			// Short flags (single or combined, e.g. -e, -p, -pe, -r, -C, -v)
			let consumedNext = false;
			for (let j = 1; j < tok.length; j++) {
				const ch = tok[j];
				const isLast = j === tok.length - 1;

				if (ch === "c" || ch === "h" || ch === "i" || ch === "v") {
					continue;
				}
				if (ch === "p") {
					if (isLast) {
						if (
							i + 1 < tokens.length
							&& !String(tokens[i + 1]).startsWith("-")
							&& !isRedirToken(String(tokens[i + 1]))
						) {
							parsed.evalCodes.push(String(tokens[i + 1]));
							consumedNext = true;
						}
					}
					continue;
				}
				if (ch === "e") {
					if (!isLast) {
						parsed.unknownFlag = tok;
						break;
					}
					if (i + 1 < tokens.length) {
						parsed.evalCodes.push(String(tokens[i + 1]));
						consumedNext = true;
					} else {
						parsed.parseError = "missing value for -e";
					}
					break;
				}
				if (ch === "r") {
					if (!isLast) {
						parsed.unknownFlag = tok;
						break;
					}
					if (i + 1 < tokens.length) {
						parsed.preloads.push(String(tokens[i + 1]));
						consumedNext = true;
					} else {
						parsed.parseError = "missing value for -r";
					}
					break;
				}
				if (ch === "C") {
					if (!isLast) {
						parsed.unknownFlag = tok;
						break;
					}
					if (i + 1 < tokens.length) {
						consumedNext = true;
					} else {
						parsed.parseError = "missing value for -C";
					}
					break;
				}

				parsed.unknownFlag = tok;
				break;
			}

			if (parsed.unknownFlag || parsed.parseError) break;
			i += consumedNext ? 2 : 1;
		}
		return parsed;
	}

	// Python argv parser
	let i = 1;
	while (i < tokens.length) {
		const redirStep = consumeRedirection(tokens, i, parsed);
		if (redirStep > 0) {
			i += redirStep;
			continue;
		}

		const tok = String(tokens[i] || "");
		if (tok === "--") {
			i += 1;
			while (i < tokens.length) {
				const rStep = consumeRedirection(tokens, i, parsed);
				if (rStep > 0) {
					i += rStep;
					continue;
				}
				break;
			}
			if (i < tokens.length) {
				if (tokens[i] === "-") {
					parsed.readsStdin = true;
				} else {
					parsed.script = String(tokens[i]);
				}
				parsed.argsAfterScript = tokens.slice(i + 1).map(String);
				if (parsed.readsStdin) {
					collectTrailingStdinRedirs(tokens, i + 1, parsed);
				}
			}
			break;
		}

		if (tok === "-") {
			parsed.readsStdin = true;
			parsed.argsAfterScript = tokens.slice(i + 1).map(String);
			collectTrailingStdinRedirs(tokens, i + 1, parsed);
			break;
		}

		if (!tok.startsWith("-")) {
			parsed.script = tok;
			parsed.argsAfterScript = tokens.slice(i + 1).map(String);
			break;
		}

		if (tok.startsWith("--")) {
			const eq = tok.indexOf("=");
			const name = eq >= 0 ? tok.slice(0, eq) : tok;
			if (name === "--check-hash-based-pycs") {
				if (eq >= 0) {
					i += 1;
				} else if (i + 1 < tokens.length) {
					i += 2;
				} else {
					parsed.parseError = "missing value for --check-hash-based-pycs";
					break;
				}
				continue;
			}
			if (PYTHON_BOOL_LONG_FLAGS.has(name) && eq < 0) {
				i += 1;
				continue;
			}
			parsed.unknownFlag = tok;
			break;
		}

		// Python short flags, including combined forms (-uc, -Ic, -um, -Wignore, -Xutf8)
		let terminated = false;
		let consumedNext = false;
		for (let j = 1; j < tok.length; j++) {
			const ch = tok[j];
			const rest = tok.slice(j + 1);

			if (ch === "c") {
				if (rest) {
					parsed.evalCodes.push(rest);
				} else if (i + 1 < tokens.length) {
					parsed.evalCodes.push(String(tokens[i + 1]));
					consumedNext = true;
				} else {
					parsed.parseError = "missing value for -c";
				}
				const afterIdx = i + (consumedNext ? 2 : 1);
				parsed.argsAfterScript = tokens.slice(afterIdx).map(String);
				terminated = true;
				break;
			}

			if (ch === "m") {
				if (rest) {
					parsed.moduleName = rest;
				} else if (i + 1 < tokens.length) {
					parsed.moduleName = String(tokens[i + 1]);
					consumedNext = true;
				} else {
					parsed.parseError = "missing value for -m";
				}
				const afterIdx = i + (consumedNext ? 2 : 1);
				parsed.argsAfterScript = tokens.slice(afterIdx).map(String);
				terminated = true;
				break;
			}

			if (PYTHON_VALUE_SHORT_CHARS.has(ch)) {
				if (rest) {
					break;
				}
				if (i + 1 < tokens.length) {
					consumedNext = true;
					break;
				}
				parsed.parseError = `missing value for -${ch}`;
				break;
			}

			if (PYTHON_BOOL_SHORT_CHARS.has(ch)) {
				continue;
			}

			parsed.unknownFlag = tok;
			break;
		}

		if (terminated || parsed.unknownFlag || parsed.parseError) break;
		i += consumedNext ? 2 : 1;
	}

	return parsed;
}

/**
 * Strip comments from JS/TS source while preserving single-quoted strings,
 * double-quoted strings, template literals (including nested `${...}` expressions),
 * regex literals (so `/[/*]/` never starts a comment), and JS `#privateField` identifiers.
 * Only a line-1 `#!` shebang is stripped for `#`.
 */
function stripJsComments(source) {
	const s = String(source || "");
	const len = s.length;
	let out = "";
	let i = 0;

	// Strip optional UTF-8 BOM + line-1 hashbang (`#!...`)
	let start = 0;
	if (s.charCodeAt(0) === 0xfeff) {
		out += s[0];
		start = 1;
		i = 1;
	}
	if (i === start && s[i] === "#" && s[i + 1] === "!") {
		while (i < len && s[i] !== "\n") i++;
	}

	// Stack of active modes: "code" | { kind: "template" } | { kind: "expr", braceDepth }
	const stack = [{ kind: "code" }];
	let lastTokenKind = "start"; // "start" | "punct" | "value" | "keyword"
	let lastIdent = "";

	const canPrecedeRegex = () => {
		if (lastTokenKind === "start" || lastTokenKind === "punct") return true;
		if (lastTokenKind === "keyword" && JS_REGEX_PRECEDING_KEYWORDS.has(lastIdent)) return true;
		return false;
	};

	while (i < len) {
		const top = stack[stack.length - 1];

		if (top.kind === "template") {
			const ch = s[i];
			if (ch === "\\" && i + 1 < len) {
				out += ch + s[i + 1];
				i += 2;
				continue;
			}
			if (ch === "`") {
				out += ch;
				i += 1;
				stack.pop();
				lastTokenKind = "value";
				lastIdent = "";
				continue;
			}
			if (ch === "$" && s[i + 1] === "{") {
				out += "${";
				i += 2;
				stack.push({ kind: "expr", braceDepth: 1 });
				lastTokenKind = "punct";
				lastIdent = "";
				continue;
			}
			out += ch;
			i += 1;
			continue;
		}

		// Code mode (top-level or inside `${...}`)
		const ch = s[i];

		// Line comment `//...`
		if (ch === "/" && s[i + 1] === "/") {
			i += 2;
			while (i < len && s[i] !== "\n") i++;
			continue;
		}

		// Block comment `/*...*/`
		if (ch === "/" && s[i + 1] === "*") {
			i += 2;
			let hadNewline = false;
			while (i < len && !(s[i] === "*" && s[i + 1] === "/")) {
				if (s[i] === "\n") hadNewline = true;
				i++;
			}
			if (i < len) i += 2;
			out += hadNewline ? "\n" : " ";
			continue;
		}

		// String literals `'...'` and `"..."`
		if (ch === "'" || ch === '"') {
			const quote = ch;
			out += ch;
			i += 1;
			while (i < len) {
				const c = s[i];
				if (c === "\\" && i + 1 < len) {
					out += c + s[i + 1];
					i += 2;
					continue;
				}
				out += c;
				i += 1;
				if (c === quote || c === "\n") break;
			}
			lastTokenKind = "value";
			lastIdent = "";
			continue;
		}

		// Template literal `` `...` ``
		if (ch === "`") {
			out += ch;
			i += 1;
			stack.push({ kind: "template" });
			continue;
		}

		// Regex literal `/.../` when syntactically valid
		if (ch === "/" && canPrecedeRegex()) {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < len) {
				const rc = s[j];
				if (rc === "\n" || rc === "\r") break;
				if (rc === "\\" && j + 1 < len) {
					j += 2;
					continue;
				}
				if (rc === "[") {
					inClass = true;
					j += 1;
					continue;
				}
				if (rc === "]") {
					inClass = false;
					j += 1;
					continue;
				}
				if (rc === "/" && !inClass) {
					j += 1;
					while (j < len && /[a-z]/i.test(s[j])) j += 1;
					closed = true;
					break;
				}
				j += 1;
			}
			if (closed) {
				out += s.slice(i, j);
				i = j;
				lastTokenKind = "value";
				lastIdent = "";
				continue;
			}
		}

		// Braces inside `${...}` expressions
		if (top.kind === "expr") {
			if (ch === "{") {
				top.braceDepth += 1;
				out += ch;
				i += 1;
				lastTokenKind = "punct";
				lastIdent = "";
				continue;
			}
			if (ch === "}") {
				top.braceDepth -= 1;
				out += ch;
				i += 1;
				if (top.braceDepth === 0) {
					stack.pop();
				} else {
					lastTokenKind = "punct";
					lastIdent = "";
				}
				continue;
			}
		}

		// Identifiers / keywords (and `#privateField`)
		if (/[A-Za-z_$#]/.test(ch)) {
			let j = i + 1;
			while (j < len && /[A-Za-z0-9_$]/.test(s[j])) j += 1;
			const word = s.slice(i, j);
			out += word;
			i = j;
			lastTokenKind = JS_REGEX_PRECEDING_KEYWORDS.has(word) ? "keyword" : "value";
			lastIdent = word;
			continue;
		}

		// Numbers
		if (/[0-9]/.test(ch)) {
			let j = i + 1;
			while (j < len && /[0-9A-Za-z_.]/.test(s[j])) j += 1;
			out += s.slice(i, j);
			i = j;
			lastTokenKind = "value";
			lastIdent = "";
			continue;
		}

		// Whitespace
		if (/\s/.test(ch)) {
			out += ch;
			i += 1;
			continue;
		}

		// Punctuation / operators
		out += ch;
		i += 1;
		if (ch === ")" || ch === "]") {
			lastTokenKind = "value";
		} else {
			lastTokenKind = "punct";
		}
		lastIdent = "";
	}

	return out;
}

/**
 * Strip `#` comments and standalone statement-position docstrings from Python source.
 * Preserves all single/double/triple-quoted payload strings (e.g. `x = """https://..."""`)
 * and all f-strings (`f"""..."""`).
 */
function stripPythonComments(source) {
	const s = String(source || "");
	const len = s.length;
	let out = "";
	let i = 0;
	let parenDepth = 0;
	let lineHasCode = false;
	let prevLineContinued = false;

	while (i < len) {
		const ch = s[i];

		if (ch === "\n") {
			// Check whether the line ended with an unescaped backslash continuation
			let k = i - 1;
			if (k >= 0 && s[k] === "\r") k--;
			let bsCount = 0;
			while (k >= 0 && s[k] === "\\") {
				bsCount++;
				k--;
			}
			prevLineContinued = (bsCount % 2) === 1;
			lineHasCode = false;
			out += ch;
			i += 1;
			continue;
		}

		// Line comment `#...`
		if (ch === "#") {
			while (i < len && s[i] !== "\n") i++;
			continue;
		}

		// Check for string literal (with optional prefix like r, b, u, f, fr, rf, rb, br)
		let strQuoteIdx = -1;
		let prefix = "";
		if (ch === "'" || ch === '"') {
			strQuoteIdx = i;
		} else if (/[rRbBuUfF]/.test(ch)) {
			let pEnd = i + 1;
			if (pEnd < len && /[rRbBuUfF]/.test(s[pEnd])) pEnd++;
			if (pEnd < len && (s[pEnd] === "'" || s[pEnd] === '"')) {
				const prevChar = i > 0 ? s[i - 1] : "";
				if (!/[A-Za-z0-9_]/.test(prevChar)) {
					prefix = s.slice(i, pEnd);
					strQuoteIdx = pEnd;
				}
			}
		}

		if (strQuoteIdx >= 0) {
			const quote = s[strQuoteIdx];
			const isTriple = s[strQuoteIdx + 1] === quote && s[strQuoteIdx + 2] === quote;
			const isFString = /[fF]/.test(prefix);
			let j = strQuoteIdx + (isTriple ? 3 : 1);

			while (j < len) {
				const sc = s[j];
				if (sc === "\\" && j + 1 < len) {
					j += 2;
					continue;
				}
				if (isTriple) {
					if (sc === quote && s[j + 1] === quote && s[j + 2] === quote) {
						j += 3;
						break;
					}
				} else if (sc === quote || sc === "\n") {
					j += sc === quote ? 1 : 0;
					break;
				}
				j += 1;
			}

			// Strip ONLY standalone statement-position non-f-string triple-quoted docstrings
			let stripAsDocstring = false;
			if (isTriple && !isFString && parenDepth === 0 && !lineHasCode && !prevLineContinued) {
				let look = j;
				while (look < len && (s[look] === " " || s[look] === "\t" || s[look] === "\r")) {
					look += 1;
				}
				if (look >= len || s[look] === "\n" || s[look] === "#") {
					stripAsDocstring = true;
				}
			}

			if (stripAsDocstring) {
				out += "pass";
			} else {
				out += s.slice(i, j);
			}
			lineHasCode = true;
			prevLineContinued = false;
			i = j;
			continue;
		}

		if (ch === "(" || ch === "[" || ch === "{") {
			parenDepth += 1;
			lineHasCode = true;
		} else if (ch === ")" || ch === "]" || ch === "}") {
			if (parenDepth > 0) parenDepth -= 1;
			lineHasCode = true;
		} else if (ch !== " " && ch !== "\t" && ch !== "\r") {
			lineHasCode = true;
		}

		out += ch;
		i += 1;
	}

	return out;
}

/**
 * Lexical comment stripper.
 * - `#` comments are stripped ONLY when `isPython === true` (or JS line-1 `#!` shebang).
 * - JS `'...'`, `"..."`, template literals `` `...${...}...` ``, and regex literals are lexed cleanly.
 */
function stripCodeComments(source, { isPython = false } = {}) {
	return isPython ? stripPythonComments(source) : stripJsComments(source);
}

/**
 * Replace Python string literal interiors with empty strings (preserving line structure)
 * so relative-import extraction never matches prose inside strings.
 */
function maskPythonStrings(stripped) {
	const s = String(stripped || "");
	const len = s.length;
	let out = "";
	let i = 0;

	while (i < len) {
		const ch = s[i];
		if (ch === "'" || ch === '"') {
			const isTriple = s[i + 1] === ch && s[i + 2] === ch;
			let j = i + (isTriple ? 3 : 1);
			let newlines = "";
			while (j < len) {
				const sc = s[j];
				if (sc === "\\" && j + 1 < len) {
					if (s[j + 1] === "\n") newlines += "\n";
					j += 2;
					continue;
				}
				if (isTriple) {
					if (sc === ch && s[j + 1] === ch && s[j + 2] === ch) {
						j += 3;
						break;
					}
					if (sc === "\n") newlines += "\n";
				} else if (sc === ch || sc === "\n") {
					if (sc === ch) j += 1;
					break;
				}
				j += 1;
			}
			out += '""' + newlines;
			i = j;
			continue;
		}
		out += ch;
		i += 1;
	}

	return out;
}

/**
 * Extract local relative (and `file://`) import specifiers from comment-stripped JS/TS source.
 * Handles:
 *  - `require('./x')`, `require("./x")`, ``require(`./x`)``
 *  - `import './x'`, `import x from './x'`, `import { a } from './x'`, `export * from './x'`
 *  - dynamic `import('./x')`, ``import(`./x`)``
 * Returns array of `{ spec, dynamic }` entries.
 */
function extractJsLocalImports(stripped) {
	const s = String(stripped || "");
	const len = s.length;
	const tokens = [];
	let i = 0;

	// Stack of modes: "code" | { kind: "template" } | { kind: "expr", braceDepth }
	const stack = [{ kind: "code" }];
	let lastTokenKind = "start";
	let lastIdent = "";

	const canPrecedeRegex = () => {
		if (lastTokenKind === "start" || lastTokenKind === "punct") return true;
		if (lastTokenKind === "keyword" && JS_REGEX_PRECEDING_KEYWORDS.has(lastIdent)) return true;
		return false;
	};

	while (i < len) {
		const top = stack[stack.length - 1];

		if (top.kind === "template") {
			const ch = s[i];
			if (ch === "\\" && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === "$" && s[i + 1] === "{") {
				i += 2;
				stack.push({ kind: "expr", braceDepth: 1 });
				lastTokenKind = "punct";
				lastIdent = "";
				continue;
			}
			if (ch === "`") {
				i += 1;
				stack.pop();
				lastTokenKind = "value";
				lastIdent = "";
				continue;
			}
			i += 1;
			continue;
		}

		const ch = s[i];
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}

		// String literals `'...'` and `"..."`
		if (ch === "'" || ch === '"') {
			const quote = ch;
			let j = i + 1;
			let val = "";
			while (j < len) {
				const sc = s[j];
				if (sc === "\\" && j + 1 < len) {
					val += s[j + 1];
					j += 2;
					continue;
				}
				if (sc === quote) {
					j += 1;
					break;
				}
				if (sc === "\n") break;
				val += sc;
				j += 1;
			}
			tokens.push({ kind: "string", value: val, dynamic: false });
			i = j;
			lastTokenKind = "value";
			lastIdent = "";
			continue;
		}

		// Template literals `` `...` `` — emit a template token for static/dynamic specifier
		// matching AND tokenize any nested `${...}` expressions so imports inside `${...}`
		// are never missed.
		if (ch === "`") {
			let j = i + 1;
			let staticHead = "";
			let hasExpr = false;
			while (j < len) {
				const sc = s[j];
				if (sc === "\\" && j + 1 < len) {
					staticHead += s[j + 1];
					j += 2;
					continue;
				}
				if (sc === "$" && s[j + 1] === "{") {
					hasExpr = true;
					break;
				}
				if (sc === "`") {
					break;
				}
				staticHead += sc;
				j += 1;
			}
			tokens.push({ kind: "template", value: staticHead, dynamic: hasExpr });
			if (hasExpr) {
				i = j + 2;
				stack.push({ kind: "template" });
				stack.push({ kind: "expr", braceDepth: 1 });
				lastTokenKind = "punct";
				lastIdent = "";
			} else {
				i = j < len && s[j] === "`" ? j + 1 : j;
				lastTokenKind = "value";
				lastIdent = "";
			}
			continue;
		}

		// Regex literals `/.../` — skip so quotes inside regexes (e.g. `/'/`) cannot desync lexing
		if (ch === "/" && canPrecedeRegex()) {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < len) {
				const rc = s[j];
				if (rc === "\n" || rc === "\r") break;
				if (rc === "\\" && j + 1 < len) {
					j += 2;
					continue;
				}
				if (rc === "[") {
					inClass = true;
					j += 1;
					continue;
				}
				if (rc === "]") {
					inClass = false;
					j += 1;
					continue;
				}
				if (rc === "/" && !inClass) {
					j += 1;
					while (j < len && /[a-z]/i.test(s[j])) j += 1;
					closed = true;
					break;
				}
				j += 1;
			}
			if (closed) {
				tokens.push({ kind: "regex", value: s.slice(i, j) });
				i = j;
				lastTokenKind = "value";
				lastIdent = "";
				continue;
			}
		}

		// Braces inside `${...}` expressions
		if (top.kind === "expr") {
			if (ch === "{") {
				top.braceDepth += 1;
				tokens.push({ kind: "punct", value: ch });
				i += 1;
				lastTokenKind = "punct";
				lastIdent = "";
				continue;
			}
			if (ch === "}") {
				top.braceDepth -= 1;
				tokens.push({ kind: "punct", value: ch });
				i += 1;
				if (top.braceDepth === 0) {
					stack.pop();
				} else {
					lastTokenKind = "punct";
					lastIdent = "";
				}
				continue;
			}
		}

		if (/[A-Za-z_$#]/.test(ch)) {
			let j = i + 1;
			while (j < len && /[A-Za-z0-9_$]/.test(s[j])) j += 1;
			const word = s.slice(i, j);
			tokens.push({ kind: "id", value: word });
			i = j;
			lastTokenKind = JS_REGEX_PRECEDING_KEYWORDS.has(word) ? "keyword" : "value";
			lastIdent = word;
			continue;
		}

		if (/[0-9]/.test(ch)) {
			let j = i + 1;
			while (j < len && /[0-9A-Za-z_.]/.test(s[j])) j += 1;
			tokens.push({ kind: "number", value: s.slice(i, j) });
			i = j;
			lastTokenKind = "value";
			lastIdent = "";
			continue;
		}

		tokens.push({ kind: "punct", value: ch });
		i += 1;
		lastTokenKind = ch === ")" || ch === "]" ? "value" : "punct";
		lastIdent = "";
	}

	const imports = [];
	const maybePush = (tok) => {
		if (!tok || (tok.kind !== "string" && tok.kind !== "template")) return;
		const spec = tok.value;
		if (spec.startsWith(".") || path.isAbsolute(spec) || /^file:\/\//i.test(spec) || /^data:/i.test(spec)) {
			imports.push({ spec, dynamic: Boolean(tok.dynamic) });
		}
	};

	for (let k = 0; k < tokens.length; k++) {
		const cur = tokens[k];
		if (cur.kind !== "id") continue;

		// require('./x') or require(`./x`)
		if (cur.value === "require" && tokens[k + 1]?.kind === "punct" && tokens[k + 1].value === "(") {
			const prev = tokens[k - 1];
			// Avoid matching method calls like foo.require(...)
			if (!prev || prev.kind !== "punct" || prev.value !== ".") {
				maybePush(tokens[k + 2]);
			}
			continue;
		}

		// dynamic import('./x') or side-effect import './x'
		if (cur.value === "import") {
			if (tokens[k + 1]?.kind === "punct" && tokens[k + 1].value === "(") {
				maybePush(tokens[k + 2]);
			} else if (tokens[k + 1]?.kind === "string") {
				maybePush(tokens[k + 1]);
			}
			continue;
		}

		// `import ... from './x'` and `export ... from './x'`
		if (cur.value === "from" && tokens[k + 1]?.kind === "string") {
			maybePush(tokens[k + 1]);
		}
	}

	return imports;
}

/**
 * Extract Python relative imports (`from . import ...`, `from .. import ...`, `from .pkg import ...`).
 * Properly ignores `as <alias>` and maps leading dots accurately:
 *  - `.`   -> `.`
 *  - `..`  -> `..`
 *  - `...` -> `../..`
 */
function extractPyRelativeImports(stripped) {
	const masked = maskPythonStrings(stripped);
	const results = [];
	const fromImportRe = /(?:^|[\n;])[ \t]*from[ \t]+(\.+)([A-Za-z_][A-Za-z0-9_.]*)?[ \t]+import[ \t]+(\([\s\S]*?\)|[^\n;]+)/g;

	for (const m of masked.matchAll(fromImportRe)) {
		const dots = m[1];
		const modPath = m[2] || "";
		let clause = m[3].trim();
		if (clause.startsWith("(") && clause.endsWith(")")) {
			clause = clause.slice(1, -1);
		}
		clause = clause.replace(/\\\r?\n/g, " ");

		const parentLevels = dots.length - 1;
		const basePrefix = parentLevels === 0 ? "." : Array(parentLevels).fill("..").join("/");

		const names = [];
		for (const rawItem of clause.split(",")) {
			const cleaned = rawItem.trim();
			if (!cleaned || cleaned === "*") continue;
			// Strip optional `as <alias>` so `ok as renamed` yields ONLY `ok`
			const nameOnly = cleaned.split(/\s+as\s+/)[0].trim();
			if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameOnly)) {
				names.push(nameOnly);
			}
		}

		results.push({ basePrefix, modPath, names });
	}

	return results;
}

function extractPyLocalImports(stripped) {
	const masked = maskPythonStrings(stripped);
	const names = new Set();
	for (const m of masked.matchAll(/(?:^|[\n;])[ \t]*import[ \t]+([A-Za-z_][A-Za-z0-9_]*(?:[ \t]*,[ \t]*[A-Za-z_][A-Za-z0-9_]*)*)/g)) {
		for (const raw of m[1].split(",")) names.add(raw.trim().split(/\s+as\s+/)[0].split(".")[0]);
	}
	for (const m of masked.matchAll(/(?:^|[\n;])[ \t]*from[ \t]+([A-Za-z_][A-Za-z0-9_.]*)[ \t]+import[ \t]+/g)) names.add(m[1].split(".")[0]);
	return [...names];
}

/**
 * Stat a file path cleanly:
 *  - returns `{ status: "file", stat }` for a regular file
 *  - returns `{ status: "dir", stat }` for a directory
 *  - returns `{ status: "other", stat }` for FIFO/socket/device
 *  - returns `{ status: "missing" }` ONLY for ENOENT / ENOTDIR
 *  - returns `{ status: "error", code }` for EACCES / EPERM / ELOOP / etc. (Fail-Closed!)
 */
function safeStat(filePath) {
	try {
		const stat = fs.statSync(filePath);
		if (stat.isFile()) return { status: "file", stat };
		if (stat.isDirectory()) return { status: "dir", stat };
		return { status: "other", stat };
	} catch (err) {
		if (err && (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "ENAMETOOLONG")) {
			return { status: "missing" };
		}
		return { status: "error", code: err ? err.code : "UNKNOWN" };
	}
}

/**
 * Resolve a JS/TS file path from a local specifier (or `file://` URL).
 */
function resolveJsTarget(baseDir, spec, { allowNodeResolve = false } = {}) {
	if (!spec || typeof spec !== "string" || /[\n\r\0]/.test(spec)) {
		return { error: "invalid" };
	}
	if (/^data:/i.test(spec)) {
		return { error: "data-url" };
	}
	if (/[`$]/.test(spec)) {
		return { error: "dynamic" };
	}

	let rawPath;
	let isExplicitUrl = false;
	if (/^file:\/\//i.test(spec)) {
		isExplicitUrl = true;
		try {
			rawPath = fileURLToPath(spec);
		} catch {
			return { error: "invalid-url" };
		}
	} else if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(spec)) {
		return { error: "unsupported-scheme" };
	} else {
		rawPath = path.isAbsolute(spec) ? path.normalize(spec) : path.resolve(baseDir, spec);
	}

	const tryCandidates = [];
	tryCandidates.push(rawPath);
	for (const ext of JS_EXTENSIONS) {
		tryCandidates.push(rawPath + ext);
	}
	// TypeScript ESM imports often write `./foo.js` pointing at `./foo.ts`
	if (/\.js$/i.test(rawPath)) tryCandidates.push(rawPath.replace(/\.js$/i, ".ts"));
	if (/\.mjs$/i.test(rawPath)) tryCandidates.push(rawPath.replace(/\.mjs$/i, ".mts"));
	if (/\.cjs$/i.test(rawPath)) tryCandidates.push(rawPath.replace(/\.cjs$/i, ".cts"));

	let sawDir = null;
	for (const candidate of tryCandidates) {
		const st = safeStat(candidate);
		if (st.status === "file") return { file: candidate, stat: st.stat };
		if (st.status === "error") return { error: "stat-error", code: st.code };
		if (st.status === "other") return { error: "non-regular" };
		if (st.status === "dir" && candidate === rawPath) sawDir = candidate;
	}

	if (sawDir) {
		for (const ext of JS_EXTENSIONS) {
			const idxFile = path.join(sawDir, `index${ext}`);
			const st = safeStat(idxFile);
			if (st.status === "file") return { file: idxFile, stat: st.stat };
			if (st.status === "error") return { error: "stat-error", code: st.code };
			if (st.status === "other") return { error: "non-regular" };
		}
	}

	if (allowNodeResolve && !isExplicitUrl && !spec.startsWith(".") && !path.isAbsolute(spec)) {
		try {
			const resolved = require.resolve(spec, { paths: [baseDir] });
			const st = safeStat(resolved);
			if (st.status === "file") return { file: resolved, stat: st.stat };
			if (st.status === "error") return { error: "stat-error", code: st.code };
			if (st.status === "other") return { error: "non-regular" };
		} catch {
			return { error: "missing" };
		}
	}

	return { error: "missing" };
}

/**
 * Resolve a Python module file (`<rel>.py` or `<rel>/__init__.py`).
 */
function resolvePyModuleFiles(baseDir, relPath) {
	const files = [];
	const fullBase = path.resolve(baseDir, relPath);
	const pyFile = fullBase.endsWith(".py") ? fullBase : `${fullBase}.py`;
	const initFile = path.join(fullBase, "__init__.py");

	const stPy = safeStat(pyFile);
	if (stPy.status === "error") return { error: "stat-error", code: stPy.code };
	if (stPy.status === "other") return { error: "non-regular" };
	if (stPy.status === "file") files.push({ file: pyFile, stat: stPy.stat });

	const stInit = safeStat(initFile);
	if (stInit.status === "error") return { error: "stat-error", code: stInit.code };
	if (stInit.status === "other") return { error: "non-regular" };
	if (stInit.status === "file") files.push({ file: initFile, stat: stInit.stat });

	return { files };
}

/**
 * Scan code text (inline `-e`/`-c`, heredoc, or file contents) for direct mail sending,
 * child-process mail-send invocations, and recursively imported local modules.
 */
function scanScriptForMailSend(source, { isPython, baseDir, seen, depth }) {
	const stripped = stripCodeComments(source, { isPython });

	if (SEND_RE.test(stripped)) {
		return "[Harness] 실행 스크립트 내부의 직접 메일 발송(sendMail/SMTP)을 차단합니다.";
	}

	if (CHILD_MAIL_SEND_RE.test(stripped)) {
		return "[Harness] 실행 스크립트 내부에서 mail-send.mjs 를 간접 호출할 수 없습니다. 정식 node CLI로만 실행하십시오.";
	}

	if (
		(CHILD_LEGACY_SEND_RE.test(stripped) && !/--test-only\b/.test(stripped))
		|| CHILD_GCLOUD_JOB_RE.test(stripped)
		|| CHILD_GCLOUD_SCHED_RE.test(stripped)
	) {
		return "[Harness] 실행 스크립트 내부의 외부 이메일 발송(기존 보도자료 직접 발송)을 차단합니다.";
	}

	// Recursive local module inspection
	if (!isPython) {
		const imports = extractJsLocalImports(stripped);
		for (const imp of imports) {
			if (imp.dynamic || /^data:/i.test(imp.spec)) {
				return "[Harness] 동적/인라인 URL 로컬 모듈 로드는 안전하게 검증할 수 없어 차단합니다.";
			}
			const resolved = resolveJsTarget(baseDir, imp.spec, { allowNodeResolve: false });
			if (resolved.error) {
				return "[Harness] 로컬 실행 모듈을 찾거나 읽을 수 없어 안전하게 차단합니다.";
			}
			const hit = scanFileForMailSend(resolved.file, {
				isPython: false,
				seen,
				depth: depth + 1,
				preStat: resolved.stat,
			});
			if (hit) return hit;
		}
	} else {
		for (const moduleName of extractPyLocalImports(stripped)) {
			const candidates = [
				path.join(baseDir, `${moduleName}.py`),
				path.join(baseDir, moduleName, "__init__.py"),
			];
			for (const candidate of candidates) {
				const st = safeStat(candidate);
				if (st.status === "error" || st.status === "other") return "[Harness] 로컬 Python 모듈을 읽을 수 없어 안전하게 차단합니다.";
				if (st.status !== "file") continue;
				const hit = scanFileForMailSend(candidate, { isPython: true, seen, depth: depth + 1, preStat: st.stat });
				if (hit) return hit;
			}
		}
		const relImports = extractPyRelativeImports(stripped);
		for (const imp of relImports) {
			const targetsToScan = [];
			if (imp.modPath) {
				const pkgRel = path.join(imp.basePrefix, ...imp.modPath.split("."));
				const pkgRes = resolvePyModuleFiles(baseDir, pkgRel);
				if (pkgRes.error) {
					return "[Harness] 로컬 Python 모듈을 읽을 수 없어 안전하게 차단합니다.";
				}
				targetsToScan.push(...pkgRes.files);
				for (const name of imp.names) {
					const subRes = resolvePyModuleFiles(baseDir, path.join(pkgRel, name));
					if (subRes.error) {
						return "[Harness] 로컬 Python 모듈을 읽을 수 없어 안전하게 차단합니다.";
					}
					targetsToScan.push(...subRes.files);
				}
				if (targetsToScan.length === 0) {
					return "[Harness] 로컬 Python 상대 모듈을 찾지 못해 안전하게 차단합니다.";
				}
			} else {
				const initRes = resolvePyModuleFiles(baseDir, imp.basePrefix);
				if (initRes.error) {
					return "[Harness] 로컬 Python 모듈을 읽을 수 없어 안전하게 차단합니다.";
				}
				const initFiles = initRes.files.filter((f) => path.basename(f.file) === "__init__.py");
				for (const name of imp.names) {
					const modRes = resolvePyModuleFiles(baseDir, path.join(imp.basePrefix, name));
					if (modRes.error) {
						return "[Harness] 로컬 Python 모듈을 읽을 수 없어 안전하게 차단합니다.";
					}
					if (modRes.files.length > 0) {
						targetsToScan.push(...modRes.files);
					} else if (initFiles.length > 0) {
						targetsToScan.push(...initFiles);
					} else {
						return "[Harness] 로컬 Python 상대 모듈을 찾지 못해 안전하게 차단합니다.";
					}
				}
			}

			for (const target of targetsToScan) {
				const hit = scanFileForMailSend(target.file, {
					isPython: true,
					seen,
					depth: depth + 1,
					preStat: target.stat,
				});
				if (hit) return hit;
			}
		}
	}

	return null;
}

/**
 * Scan a resolved local script/module file with Fail-Closed guards for depth,
 * permissions, non-regular files, size > 1MB, and binary NUL content.
 */
function scanFileForMailSend(filePath, { isPython, seen, depth, preStat = null }) {
	const canonical = path.resolve(filePath);
	if (seen.has(canonical)) return null;
	if (depth > MAX_IMPORT_DEPTH) {
		return "[Harness] 로컬 모듈 재귀 검사 깊이 한도(5단계)를 초과해 차단합니다.";
	}

	let stat = preStat;
	if (!stat) {
		const st = safeStat(canonical);
		if (st.status !== "file") {
			return "[Harness] 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
		}
		stat = st.stat;
	}

	if (stat.size > MAX_SCRIPT_BYTES) {
		return "[Harness] 실행 스크립트 검사 크기 한도(1MB)를 초과했습니다.";
	}

	seen.add(canonical);

	let rawBuf;
	try {
		rawBuf = fs.readFileSync(canonical);
	} catch {
		return "[Harness] 실행 스크립트 읽기에 실패했습니다.";
	}

	if (rawBuf.includes(0)) {
		return "[Harness] 바이너리 실행 스크립트는 검사할 수 없어 안전하게 차단합니다.";
	}

	const content = rawBuf.toString("utf8");
	const effectivePython = isPython || /\.pyw?$/i.test(canonical);
	return scanScriptForMailSend(content, {
		isPython: effectivePython,
		baseDir: path.dirname(canonical),
		seen,
		depth,
	});
}

function scanInlineCode(code, { isPython, cwd, seen, depth }) {
	if (typeof code !== "string" || !code.trim()) return null;
	if (isPython) {
		const stripped = stripCodeComments(code, { isPython: true });
		for (const moduleName of extractPyLocalImports(stripped)) {
			const candidates = [path.join(cwd, `${moduleName}.py`), path.join(cwd, moduleName, "__init__.py")];
			for (const candidate of candidates) {
				const st = safeStat(candidate);
				if (st.status === "error" || st.status === "other") return "[Harness] 로컬 Python 모듈을 읽을 수 없어 안전하게 차단합니다.";
				if (st.status !== "file") continue;
				const hit = scanFileForMailSend(candidate, { isPython: true, seen, depth: depth + 1, preStat: st.stat });
				if (hit) return hit;
			}
		}
	}
	return scanScriptForMailSend(code, {
		isPython,
		baseDir: cwd,
		seen,
		depth,
	});
}

/**
 * Extract effective env values (`NODE_OPTIONS`, `PYTHONSTARTUP`, `PYTHONPATH`)
 * from shell-level `export` state merged with per-command `entry.assigns`.
 */
function resolveInterpreterEnv(assigns, shellEnv) {
	const merged = {
		NODE_OPTIONS: shellEnv.get("NODE_OPTIONS") ?? null,
		PYTHONSTARTUP: shellEnv.get("PYTHONSTARTUP") ?? null,
		PYTHONPATH: shellEnv.get("PYTHONPATH") ?? null,
	};

	for (const raw of assigns || []) {
		if (typeof raw !== "string") continue;
		const m = raw.match(/^(NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH)(\+?=)([\s\S]*)$/);
		if (!m) continue;
		const [, key, op, val] = m;
		if (op === "+=" && merged[key]) {
			merged[key] = merged[key] + val;
		} else {
			merged[key] = val;
		}
	}

	return merged;
}

/**
 * Scan a single Node preload specifier (`-r`, `--require`, `--import`, `--loader`,
 * `--experimental-loader`, `--preload`). Fail-Closed on `data:`, dynamic, or unresolvable.
 */
function scanNodePreload(spec, cwd, seen, depth) {
	const trimmed = String(spec || "").trim();
	if (!trimmed) {
		return "[Harness] 비어 있는 사전로드(preload) 인자를 안전하게 차단합니다.";
	}
	if (/^data:/i.test(trimmed)) {
		return "[Harness] data: URL 사전로드(preload)는 안전하게 검증할 수 없어 차단합니다.";
	}
	if (SEND_RE.test(trimmed)) {
		return "[Harness] 직접 메일 발송 모듈의 사전로드(preload)를 차단합니다.";
	}
	const resolved = resolveJsTarget(cwd, trimmed, { allowNodeResolve: true });
	if (resolved.error) {
		return "[Harness] 사전로드(preload) 모듈을 찾거나 읽을 수 없어 안전하게 차단합니다.";
	}
	return scanFileForMailSend(resolved.file, {
		isPython: false,
		seen,
		depth,
		preStat: resolved.stat,
	});
}

/**
 * Inspect `NODE_OPTIONS` / `PYTHONSTARTUP` environment assignments for an interpreter.
 */
function inspectInterpreterEnv(env, { isNode, cwd, seen, depth }) {
	if (isNode && env.NODE_OPTIONS && env.NODE_OPTIONS.trim()) {
		const rawOpts = env.NODE_OPTIONS.trim();
		if (/[`$]/.test(rawOpts)) {
			return "[Harness] 동적 NODE_OPTIONS 환경 변수는 안전하게 검증할 수 없어 차단합니다.";
		}
		const optClauses = shellClauses(rawOpts);
		if (optClauses.unbalanced || optClauses.length !== 1) {
			return "[Harness] NODE_OPTIONS 구문을 안전하게 해석할 수 없어 차단합니다.";
		}
		const parsedOpts = splitInterpreterArgv(["node", ...optClauses[0]], { isNode: true });
		if (parsedOpts.parseError || parsedOpts.unknownFlag || parsedOpts.script) {
			return "[Harness] 알 수 없거나 허용되지 않은 NODE_OPTIONS 플래그를 안전하게 차단합니다.";
		}
		for (const preload of parsedOpts.preloads) {
			const hit = scanNodePreload(preload, cwd, seen, depth);
			if (hit) return hit;
		}
		for (const code of parsedOpts.evalCodes) {
			const hit = scanInlineCode(code, { isPython: false, cwd, seen, depth });
			if (hit) return hit;
		}
	}

	if (!isNode && env.PYTHONSTARTUP && env.PYTHONSTARTUP.trim()) {
		const startup = env.PYTHONSTARTUP.trim();
		if (/[`$]/.test(startup)) {
			return "[Harness] 동적 PYTHONSTARTUP 환경 변수는 안전하게 검증할 수 없어 차단합니다.";
		}
		const resolved = path.resolve(cwd, startup);
		const st = safeStat(resolved);
		if (st.status !== "file") {
			return "[Harness] PYTHONSTARTUP 파일을 찾거나 읽을 수 없어 안전하게 차단합니다.";
		}
		const hit = scanFileForMailSend(resolved, {
			isPython: true,
			seen,
			depth,
			preStat: st.stat,
		});
		if (hit) return hit;
	}

	return null;
}

/**
 * Inspect Python `-m <module>` invocations:
 *  - Block mail-sending stdlib/third-party modules (`smtplib`, `email.smtp`, etc.).
 *  - Resolve local `<mod>.py`, `<mod>/__main__.py`, and intermediate `__init__.py`
 *    files in `cwd` (and `PYTHONPATH`) and scan them recursively.
 */
function inspectPythonModule(moduleName, env, cwd, seen, depth) {
	const mod = String(moduleName || "").trim();
	if (!mod || /[`$\\/]|\.\./.test(mod)) {
		return "[Harness] 안전하게 검증할 수 없는 Python -m 모듈 실행을 차단합니다.";
	}
	if (PYTHON_BLOCKED_MAIL_MODULE_RE.test(mod) || SEND_RE.test(mod)) {
		return "[Harness] Python 직접 메일 발송 모듈(-m smtplib 등) 실행은 승인 바인딩을 우회하므로 거부합니다. mail-send.mjs 승인 채널(--ax/--discord/--receipt)로 보내십시오.";
	}

	const searchDirs = [cwd];
	if (env.PYTHONPATH) {
		for (const part of env.PYTHONPATH.split(path.delimiter)) {
			if (part && !/[`$]/.test(part)) {
				searchDirs.push(path.resolve(cwd, part));
			}
		}
	}

	const parts = mod.split(".");
	for (const dir of searchDirs) {
		const candidates = [];

		// Intermediate package __init__.py files run before __main__.py
		for (let p = 1; p <= parts.length; p++) {
			candidates.push(path.join(dir, ...parts.slice(0, p), "__init__.py"));
		}
		candidates.push(path.join(dir, ...parts) + ".py");
		candidates.push(path.join(dir, ...parts, "__main__.py"));

		let matchedLocal = false;
		for (const candidate of candidates) {
			const st = safeStat(candidate);
			if (st.status === "error") {
				return "[Harness] 로컬 Python -m 모듈을 읽을 수 없어 안전하게 차단합니다.";
			}
			if (st.status === "other") {
				return "[Harness] 비정규 Python -m 모듈 파일을 안전하게 차단합니다.";
			}
			if (st.status === "file") {
				matchedLocal = true;
				const hit = scanFileForMailSend(candidate, {
					isPython: true,
					seen,
					depth,
					preStat: st.stat,
				});
				if (hit) return hit;
			}
		}
		if (matchedLocal) return null;
	}

	return null;
}

/**
 * Execution-source-first inspection for `node`/`nodejs` and `python`/`python3`.
 * Evaluates legacy `send.js`/`send-cloud.js` policy BEFORE generic script scanning,
 * checks env/CLI preloads, inline code, `-m` modules, entry script, and heredocs/stdin,
 * while ignoring harmless trailing `argsAfterScript` data arguments.
 */
function inspectInterpreter(tokens, { isNode, assigns, shellEnv, clause, cwd, seen, depth }) {
	const env = resolveInterpreterEnv(assigns, shellEnv);
	const envHit = inspectInterpreterEnv(env, { isNode, cwd, seen, depth });
	if (envHit) return envHit;

	const parsed = splitInterpreterArgv(tokens, { isNode });
	if (parsed.parseError || parsed.unknownFlag) {
		return "[Harness] 알 수 없거나 해석할 수 없는 인터프리터 옵션이 포함되어 안전하게 차단합니다.";
	}

	for (const preload of parsed.preloads) {
		const hit = scanNodePreload(preload, cwd, seen, depth);
		if (hit) return hit;
	}

	for (const code of parsed.evalCodes) {
		const hit = scanInlineCode(code, { isPython: !isNode, cwd, seen, depth });
		if (hit) return hit;
	}

	if (!isNode && parsed.moduleName !== null) {
		const hit = inspectPythonModule(parsed.moduleName, env, cwd, seen, depth);
		if (hit) return hit;
	}

	// Evaluate legacy `send.js` / `send-cloud.js` policy BEFORE generic entry script scan
	if (isNode && parsed.script && /^send(?:-cloud)?\.js$/i.test(path.basename(parsed.script))) {
		const sub = parsed.argsAfterScript[0] || "";
		if (sub === "test" || sub === "preview" || (sub === "send" && parsed.argsAfterScript.includes("--test-only"))) {
			return null;
		}
		if (sub === "send") {
			return "[Harness] 외부 이메일 발송 차단: `send.js send (실제 기자 발송)`\n\n외부 수신자에게 이메일을 발송하려면 사용자의 명시적 승인이 필요합니다.\n\n허용된 명령:\n  - node send.js test (TEST_RECIPIENT 로 테스트 — 미지정 시 발신 계정)\n  - node send.js preview (수신자 목록 확인)\n  - gcloud run jobs execute press-release-test (클라우드 테스트)\n\n실제 발송은 사용자가 직접 터미널에서 실행하거나,\n사용자가 '발송해' '보내' 등 명시적으로 지시한 경우에만 진행하세요.";
		}
	}

	if (parsed.script) {
		if (/[`$]/.test(parsed.script)) {
			if (hasOpaqueMailSignal(parsed.script) || hasOpaqueMailSignal(tokens.join(" "))) {
				return "[Harness] 동적 경로 실행 스크립트는 안전하게 검증할 수 없어 차단합니다.";
			}
		} else if (isNode) {
			if (parsed.script === "--run" || parsed.script === "run") {
				const runScript = parsed.argsAfterScript.find((arg) => !arg.startsWith("-"));
				if (runScript) {
					const resolvedRun = resolveJsTarget(cwd, runScript, { allowNodeResolve: false });
					if (resolvedRun.error === "missing") return "[Harness] node --run 스크립트를 찾을 수 없어 안전하게 차단합니다.";
					if (resolvedRun.error) return "[Harness] node --run 스크립트를 읽을 수 없어 안전하게 차단합니다.";
					const hit = scanFileForMailSend(resolvedRun.file, { isPython: false, seen, depth, preStat: resolvedRun.stat });
					if (hit) return hit;
				}
			}
			if (parsed.entryUrl || /^file:\/\//i.test(parsed.script)) {
				const resolved = resolveJsTarget(cwd, parsed.script, { allowNodeResolve: false });
				if (resolved.error === "missing") {
					return (clause?.heredocs || []).length ? "[Harness] 같은 명령에서 기록된 실행 스크립트를 읽을 수 없어 안전하게 차단합니다." : null;
				}
				if (resolved.error) {
					return "[Harness] 실행 스크립트 경로를 안전하게 해석하거나 읽을 수 없어 차단합니다.";
				}
				const hit = scanFileForMailSend(resolved.file, {
					isPython: false,
					seen,
					depth,
					preStat: resolved.stat,
				});
				if (hit) return hit;
			} else {
				const resolved = resolveJsTarget(cwd, parsed.script, { allowNodeResolve: false });
				if (resolved.error === "stat-error" || resolved.error === "non-regular" || resolved.error === "data-url" || resolved.error === "unsupported-scheme" || resolved.error === "invalid-url") {
					return "[Harness] 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
				}
				if (!resolved.error) {
					const hit = scanFileForMailSend(resolved.file, {
						isPython: false,
						seen,
						depth,
						preStat: resolved.stat,
					});
					if (hit) return hit;
				} else if (resolved.error === "missing" && (clause?.heredocs || []).length) {
					return "[Harness] 같은 명령에서 기록된 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
				}
			}
		} else {
			const resolved = path.resolve(cwd, parsed.script);
			const st = safeStat(resolved);
			if (st.status === "error" || st.status === "other") {
				return "[Harness] 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
			}
			if (st.status === "file") {
				const hit = scanFileForMailSend(resolved, {
					isPython: true,
					seen,
					depth,
					preStat: st.stat,
				});
				if (hit) return hit;
			} else if (st.status === "dir") {
				// `python3 ./dir` executes `./dir/__main__.py`
				const mainFile = path.join(resolved, "__main__.py");
				const mainSt = safeStat(mainFile);
				if (mainSt.status === "error" || mainSt.status === "other") {
					return "[Harness] 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
				}
				if (mainSt.status === "file") {
					const hit = scanFileForMailSend(mainFile, {
						isPython: true,
						seen,
						depth,
						preStat: mainSt.stat,
					});
					if (hit) return hit;
				}
			}
		}
	}

	// Scan stdin sources (heredocs, here-strings, `< file`) when executing from stdin
	const executesFromStdin = parsed.readsStdin
		|| (!parsed.script && parsed.evalCodes.length === 0 && parsed.moduleName === null);
	if (executesFromStdin) {
		for (const body of (clause && clause.heredocs) || []) {
			const hit = scanInlineCode(body, { isPython: !isNode, cwd, seen, depth });
			if (hit) return hit;
		}
		for (const body of parsed.stdinInline) {
			const hit = scanInlineCode(body, { isPython: !isNode, cwd, seen, depth });
			if (hit) return hit;
		}
		for (const stdinFile of parsed.stdinFiles) {
			if (/[`$]/.test(stdinFile)) {
				if (hasOpaqueMailSignal(stdinFile) || hasOpaqueMailSignal(tokens.join(" "))) {
					return "[Harness] 동적 stdin 입력 스크립트는 안전하게 검증할 수 없어 차단합니다.";
				}
				continue;
			}
			const resolved = path.resolve(cwd, stdinFile);
			const st = safeStat(resolved);
			if (st.status !== "file") {
				return "[Harness] stdin 입력 스크립트를 읽을 수 없어 안전하게 차단합니다.";
			}
			const hit = scanFileForMailSend(resolved, {
				isPython: !isNode,
				seen,
				depth,
				preStat: st.stat,
			});
			if (hit) return hit;
		}
	}

	if ((parsed.script || parsed.moduleName !== null) && parsed.argsAfterScript.length > 0) {
		const wrappedHit = inspectWrappedSubcommand(parsed.argsAfterScript, { cwd, seen, depth });
		if (wrappedHit) return wrappedHit;
	}

	return null;
}

/**
 * Strip unquoted `#` shell comments so comment text alone does not trigger opaque or shell-script checks.
 */
function stripShellComments(text) {
	if (typeof text !== "string" || !text.includes("#")) return String(text || "");
	let out = "";
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote === "'") {
			out += ch;
			if (ch === "'") quote = "";
			continue;
		}
		if (ch === "\\" && i + 1 < text.length) {
			out += ch + text[i + 1];
			i += 1;
			continue;
		}
		if (quote === '"') {
			out += ch;
			if (ch === '"') quote = "";
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			out += ch;
			continue;
		}
		if (ch === "#" && (i === 0 || /[ \t\r\n;|&()]/.test(text[i - 1]))) {
			while (i < text.length && text[i] !== "\n") i += 1;
			if (i < text.length && text[i] === "\n") out += "\n";
			continue;
		}
		out += ch;
	}
	return out;
}

/**
 * Focused mail-signal detector used to scope `entry.opaque` fail-closed blocks
 * to clauses/scripts that actually exhibit mail-related indicators.
 */
function hasOpaqueMailSignal(text) {
	if (typeof text !== "string" || !text.trim()) return false;
	const cleaned = stripShellComments(text);
	return SEND_RE.test(cleaned)
		|| CHILD_MAIL_SEND_RE.test(cleaned)
		|| CHILD_GCLOUD_JOB_RE.test(cleaned)
		|| CHILD_GCLOUD_SCHED_RE.test(cleaned)
		|| OPAQUE_MAIL_HINT_RE.test(cleaned);
}

/**
 * Scan non-shell script or inline code content (PHP, Ruby, Perl, PowerShell, etc.)
 * without feeding non-bash source code into the bash shell parser.
 */
function scanNonShellContent(content) {
	if (typeof content !== "string" || !content) return null;
	if (SEND_RE.test(content)) {
		return "[Harness] 실행 스크립트 내부의 직접 메일 발송(sendMail/SMTP)을 차단합니다.";
	}
	if (CHILD_MAIL_SEND_RE.test(content)) {
		return "[Harness] 실행 스크립트 내부에서 mail-send.mjs 를 간접 호출할 수 없습니다. 정식 node CLI로만 실행하십시오.";
	}
	if (
		(CHILD_LEGACY_SEND_RE.test(content) && !/--test-only\b/.test(content))
		|| CHILD_GCLOUD_JOB_RE.test(content)
		|| CHILD_GCLOUD_SCHED_RE.test(content)
	) {
		return "[Harness] 실행 스크립트 내부의 외부 이메일 발송(기존 보도자료 직접 발송)을 차단합니다.";
	}
	return null;
}

function shellQuoteArg(arg) {
	return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

function readShebangHead(filePath) {
	const fd = fs.openSync(filePath, "r");
	const head = Buffer.alloc(128);
	try {
		const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
		return head.slice(0, bytesRead).toString("utf8").split("\n")[0];
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Strip PHP comments (`//...`, `#...`, `/*...*\/`) while preserving single/double-quoted strings
 * and PHP 8 `#[...]` attributes.
 */
function stripPhpComments(source) {
	const s = String(source || "");
	const len = s.length;
	let out = "";
	let i = 0;

	while (i < len) {
		const ch = s[i];

		// Single-quoted string literal `'...'`
		if (ch === "'") {
			out += ch;
			i += 1;
			while (i < len) {
				const c = s[i];
				if (c === "\\" && i + 1 < len && (s[i + 1] === "'" || s[i + 1] === "\\")) {
					out += c + s[i + 1];
					i += 2;
					continue;
				}
				out += c;
				i += 1;
				if (c === "'") break;
			}
			continue;
		}

		// Double-quoted string literal `"..."`
		if (ch === '"') {
			out += ch;
			i += 1;
			while (i < len) {
				const c = s[i];
				if (c === "\\" && i + 1 < len) {
					out += c + s[i + 1];
					i += 2;
					continue;
				}
				out += c;
				i += 1;
				if (c === '"') break;
			}
			continue;
		}

		// Block comment `/*...*/`
		if (ch === "/" && s[i + 1] === "*") {
			i += 2;
			let hadNewline = false;
			while (i < len && !(s[i] === "*" && s[i + 1] === "/")) {
				if (s[i] === "\n") hadNewline = true;
				i += 1;
			}
			if (i < len) i += 2;
			out += hadNewline ? "\n" : " ";
			continue;
		}

		// Line comment `//...` or `#...` (excluding PHP 8 attribute `#[...]`)
		if ((ch === "/" && s[i + 1] === "/") || (ch === "#" && s[i + 1] !== "[")) {
			i += ch === "/" ? 2 : 1;
			while (i < len && s[i] !== "\n") {
				if (s[i] === "?" && s[i + 1] === ">") break;
				i += 1;
			}
			continue;
		}

		out += ch;
		i += 1;
	}
	return out;
}

/**
 * Scan PHP code after stripping PHP comments:
 * runs `scanNonShellContent()` and blocks global PHP `mail(...)` / `\mail(...)` calls
 * while allowing `wp_mail(...)`, `$obj->mail(...)`, `Cls::mail(...)`, and `function mail(...)`.
 */
function scanPhpContent(content) {
	if (typeof content !== "string" || !content) return null;
	const stripped = stripPhpComments(content);
	const baseHit = scanNonShellContent(stripped);
	if (baseHit) return baseHit;
	const normalized = stripped.replace(/\bfunction\s+mail\s*\(/gi, "function _decl(");
	if (/(?:^|[^\w$>.:\-])\\?mail\s*\(/i.test(normalized)) {
		return "[Harness] 실행 스크립트 내부의 직접 메일 발송(PHP mail())을 차단합니다.";
	}
	return null;
}

/**
 * Read and scan a PHP file on disk.
 * When `failClosedMissing` is true (e.g. `auto_prepend_file` / `auto_append_file`),
 * missing or non-regular files fail closed.
 */
function scanPhpFile(file, seen, { failClosedMissing = false } = {}) {
	const st = safeStat(file);
	if (st.status === "error" || st.status === "other") {
		return "[Harness] 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
	}
	if (st.status !== "file") {
		if (failClosedMissing) {
			return "[Harness] PHP 사전/사후 실행 파일을 찾을 수 없어 안전하게 차단합니다.";
		}
		return null;
	}
	if (seen.has(file)) return null;
	if (st.stat.size > MAX_SCRIPT_BYTES) {
		return "[Harness] 실행 스크립트 검사 크기 한도(1MB)를 초과했습니다.";
	}
	seen.add(file);
	let rawBuf;
	try {
		rawBuf = fs.readFileSync(file);
	} catch {
		return "[Harness] 실행 스크립트 읽기에 실패했습니다.";
	}
	if (rawBuf.includes(0)) {
		return "[Harness] 바이너리 실행 스크립트는 검사할 수 없어 안전하게 차단합니다.";
	}
	return scanPhpContent(rawBuf.toString("utf8"));
}

function isExecutableSubcommandHead(head, cwd) {
	if (!head || head.startsWith("-") || /\s/.test(head)) {
		return { isSubCommand: false, error: null };
	}
	if (WRAPPER_SUBCOMMAND_RE.test(path.basename(head))) {
		return { isSubCommand: true, error: null };
	}
	const resolvedHead = path.resolve(cwd, head);
	const st = safeStat(resolvedHead);
	if (st.status === "file") {
		if (DIRECT_SCRIPT_EXT_RE.test(resolvedHead) || (st.stat.mode & 0o111) !== 0) {
			return { isSubCommand: true, error: null };
		}
		try {
			if (readShebangHead(resolvedHead).startsWith("#!")) {
				return { isSubCommand: true, error: null };
			}
		} catch {
			return { isSubCommand: false, error: "[Harness] 래퍼 하위 실행 스크립트를 읽을 수 없어 안전하게 차단합니다." };
		}
	}
	return { isSubCommand: false, error: null };
}

/**
 * Inspect every `-- <subcommand> ...` tail passed through a clean Node/Python wrapper script.
 */
function inspectWrappedSubcommand(argsAfterScript, { cwd, seen, depth }) {
	for (let sepIdx = 0; sepIdx < argsAfterScript.length - 1; sepIdx++) {
		if (argsAfterScript[sepIdx] !== "--") continue;

		const rawTail = argsAfterScript.slice(sepIdx + 1);
		const subArgs = [];
		for (let i = 0; i < rawTail.length; i++) {
			const tok = String(rawTail[i] || "");
			if (isRedirToken(tok)) {
				if (REDIR_OP_ONLY_RE.test(tok)) i += 1;
				continue;
			}
			subArgs.push(tok);
		}
		if (!subArgs.length) continue;

		const head = subArgs[0];
		if (!head || head.startsWith("-") || /\s/.test(head)) continue;

		let isSubCommand = WRAPPER_SUBCOMMAND_RE.test(path.basename(head))
			|| isMailSendScript(head)
			|| /^send(?:-cloud)?\.js$/i.test(path.basename(head));
		if (!isSubCommand) {
			const headCheck = isExecutableSubcommandHead(head, cwd);
			if (headCheck.error) return headCheck.error;
			isSubCommand = headCheck.isSubCommand;
		}

		if (!isSubCommand) continue;
		const legacyScriptIdx = subArgs.findIndex((t) => /^send(?:-cloud)?\.js$/i.test(path.basename(String(t || ""))));
		if (legacyScriptIdx >= 0 && String(subArgs[legacyScriptIdx + 1] || "").toLowerCase() === "send") {
			return "[Harness] 래퍼(--) 하위 명령에서 send.js send(--test-only 포함) 간접 실행은 차단됩니다. 직접 정식 CLI로 실행하십시오.";
		}
		const subCmd = subArgs.map(shellQuoteArg).join(" ");
		const hit = detectMailSend(subCmd, cwd, seen, depth + 1);
		if (hit) return hit;
	}
	return null;
}

/**
 * Extract script operand, `-c` command string, and stdin redirections for POSIX shells
 * (`bash`, `sh`, `zsh`, `dash`, `ksh`).
 * Respects `-o <opt>`, `-O <opt>`, `--rcfile <f>`, `--init-file <f>`, `--`, `-c`, `-s`, and `-`.
 */
function extractShellScriptOperand(tokens) {
	const result = {
		script: null,
		commandString: null,
		readsStdin: false,
		isCommandString: false,
		stdinInline: [],
		stdinFiles: [],
	};
	let i = 1;
	while (i < tokens.length) {
		const redirStep = consumeRedirection(tokens, i, result);
		if (redirStep > 0) {
			i += redirStep;
			continue;
		}
		const tok = String(tokens[i] || "");
		if (!tok) {
			i += 1;
			continue;
		}
		if (tok === "--") {
			i += 1;
			while (i < tokens.length) {
				const rStep = consumeRedirection(tokens, i, result);
				if (rStep > 0) {
					i += rStep;
					continue;
				}
				const next = String(tokens[i] || "");
				if (next) {
					if (result.isCommandString) {
						result.commandString = next;
					} else if (next === "-") {
						result.readsStdin = true;
					} else {
						result.script = next;
					}
					i += 1;
					break;
				}
				i += 1;
			}
			collectTrailingStdinRedirs(tokens, i, result);
			break;
		}
		if (tok === "-") {
			result.readsStdin = true;
			collectTrailingStdinRedirs(tokens, i + 1, result);
			break;
		}
		if (tok === "--rcfile" || tok === "--init-file") {
			i += 2;
			continue;
		}
		if (tok.startsWith("--")) {
			i += 1;
			continue;
		}
		if ((tok.startsWith("-") || tok.startsWith("+")) && tok.length > 1) {
			const flags = tok.slice(1);
			if (tok.startsWith("-")) {
				if (flags.includes("c")) {
					result.isCommandString = true;
				} else if (flags.includes("s")) {
					result.readsStdin = true;
				}
			}
			const last = flags[flags.length - 1];
			if (last === "o" || last === "O") {
				i += 2;
			} else {
				i += 1;
			}
			continue;
		}
		if (result.isCommandString) {
			result.commandString = tok;
		} else if (!result.readsStdin) {
			result.script = tok;
		}
		collectTrailingStdinRedirs(tokens, i + 1, result);
		break;
	}
	if (!result.script && !result.isCommandString) {
		result.readsStdin = true;
	}
	return result;
}

/**
 * Extract ONLY the first non-flag operand for `source` / `.` (after optional `--`).
 */
function extractSourceOperand(tokens) {
	for (let i = 1; i < tokens.length; i++) {
		const tok = String(tokens[i] || "");
		if (!tok) continue;
		if (isRedirToken(tok)) {
			if (REDIR_OP_ONLY_RE.test(tok)) i += 1;
			continue;
		}
		if (tok === "--") {
			for (let j = i + 1; j < tokens.length; j++) {
				const next = String(tokens[j] || "");
				if (isRedirToken(next)) {
					if (REDIR_OP_ONLY_RE.test(next)) j += 1;
					continue;
				}
				return next ? [next] : [];
			}
			return [];
		}
		if (tok.startsWith("-")) continue;
		return [tok];
	}
	return [];
}

/**
 * Inspect `php` invocations (`-d`/`--define` auto_prepend/append, `-r`/`--run` inline code,
 * first script file operand, and heredocs) as PHP code without ever passing PHP source to `detectMailSend()`.
 */
function inspectPhpInterpreter(tokens, { clause, cwd, seen }) {
	const inlineCodes = [];
	const iniDirectives = [];
	let scriptOperand = null;

	for (let i = 1; i < tokens.length; i++) {
		const tok = String(tokens[i] || "");
		if (!tok) continue;
		if (isRedirToken(tok)) {
			if (REDIR_OP_ONLY_RE.test(tok)) i += 1;
			continue;
		}
		if (tok === "--") {
			for (let j = i + 1; j < tokens.length; j++) {
				const next = String(tokens[j] || "");
				if (isRedirToken(next)) {
					if (REDIR_OP_ONLY_RE.test(next)) j += 1;
					continue;
				}
				if (!scriptOperand && next) scriptOperand = next;
				break;
			}
			break;
		}
		if (tok === "-r" || tok === "--run" || tok === "-B" || tok === "-R" || tok === "-E") {
			if (i + 1 < tokens.length) {
				inlineCodes.push(String(tokens[i + 1]));
				i += 1;
			}
			continue;
		}
		if (tok.startsWith("--run=")) {
			inlineCodes.push(tok.slice("--run=".length));
			continue;
		}
		if (tok.startsWith("-r") && tok.length > 2) {
			inlineCodes.push(tok.slice(2));
			continue;
		}
		if (tok === "-d" || tok === "--define") {
			if (i + 1 < tokens.length) {
				iniDirectives.push(String(tokens[i + 1]));
				i += 1;
			}
			continue;
		}
		if (tok.startsWith("--define=")) {
			iniDirectives.push(tok.slice("--define=".length));
			continue;
		}
		if (tok.startsWith("-d") && tok.length > 2) {
			iniDirectives.push(tok.slice(2));
			continue;
		}
		if (tok === "-f" || tok === "--file" || tok === "-F") {
			if (i + 1 < tokens.length) {
				scriptOperand = String(tokens[i + 1]);
				i += 1;
			}
			continue;
		}
		if (tok.startsWith("--file=")) {
			scriptOperand = tok.slice("--file=".length);
			continue;
		}
		if (tok === "-c" || tok === "-z") {
			i += 1;
			continue;
		}
		if ((tok.startsWith("-c") || tok.startsWith("-z")) && tok.length > 2) {
			continue;
		}
		if (tok.startsWith("-")) continue;
		scriptOperand = tok;
		break;
	}

	for (const rawDirective of iniDirectives) {
		const eq = rawDirective.indexOf("=");
		if (eq === -1) continue;
		const key = rawDirective.slice(0, eq).trim().toLowerCase();
		if (key !== "auto_prepend_file" && key !== "auto_append_file") continue;
		let val = rawDirective.slice(eq + 1).trim();
		if (
			(val.startsWith('"') && val.endsWith('"') && val.length >= 2)
			|| (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
		) {
			val = val.slice(1, -1).trim();
		}
		if (!val || val.toLowerCase() === "none") continue;
		if (/[`$]/.test(val)) {
			return "[Harness] 동적 PHP 사전/사후 실행 파일은 안전하게 검증할 수 없어 차단합니다.";
		}
		const prepFile = path.resolve(cwd, val);
		const hit = scanPhpFile(prepFile, seen, { failClosedMissing: true });
		if (hit) return hit;
	}

	for (const code of inlineCodes) {
		const hit = scanPhpContent(code);
		if (hit) return hit;
	}

	if (scriptOperand && !/[\n\r]/.test(scriptOperand)) {
		const file = path.resolve(cwd, scriptOperand);
		const hit = scanPhpFile(file, seen, { failClosedMissing: false });
		if (hit) return hit;
	}

	if (!scriptOperand && inlineCodes.length === 0) {
		for (const body of (clause && clause.heredocs) || []) {
			const hit = scanPhpContent(body);
			if (hit) return hit;
		}
	}

	return null;
}

/**
 * Track `export NODE_OPTIONS=...`, `export PYTHONSTARTUP=...`, `export PYTHONPATH=...`,
 * and `unset ...` across sequential clauses within the same command string.
 */
function updateShellEnv(tokens, shellEnv) {
	const head = path.basename(tokens[0] || "");
	if (head === "unset") {
		for (const tok of tokens.slice(1)) {
			if (tok === "-v" || tok === "--") continue;
			if (tok === "NODE_OPTIONS" || tok === "PYTHONSTARTUP" || tok === "PYTHONPATH") {
				shellEnv.delete(tok);
			}
		}
		return true;
	}
	if (head === "export") {
		for (const tok of tokens.slice(1)) {
			if (tok.startsWith("-")) continue;
			const m = tok.match(/^(NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH)(\+?=)([\s\S]*)$/);
			if (!m) continue;
			const [, key, op, val] = m;
			if (op === "+=" && shellEnv.has(key)) {
				shellEnv.set(key, shellEnv.get(key) + val);
			} else {
				shellEnv.set(key, val);
			}
		}
		return true;
	}
	return false;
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
	const isNode = NODE_INTERPRETER.test(exe);
	const isPython = !isNode && PYTHON_INTERPRETER.test(exe);
	const scriptIdx = tokens.findIndex((t) => isMailSendScript(t));
	if (scriptIdx === -1) return { matched: false };

	// Defer to `inspectInterpreter` -> `inspectWrappedSubcommand` ONLY when `mail-send.mjs`
	// appears inside a `-- <subcommand>` tail whose head is a known command/wrapper/executable
	// (NOT when `tokens[sepIdx + 1]` is `mail-send.mjs` itself).
	if (isNode || isPython) {
		const sepIdx = tokens.lastIndexOf("--", scriptIdx - 1);
		if (sepIdx > 1 && sepIdx + 1 < tokens.length) {
			const nextTok = String(tokens[sepIdx + 1] || "");
			if (!isMailSendScript(nextTok)) {
				const headCheck = isExecutableSubcommandHead(nextTok, cwd);
				if (headCheck.isSubCommand) {
					return { matched: false };
				}
			}
		}
	}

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

	let scriptIdxNormalized = 1;
	while (scriptIdxNormalized < tokens.length && /^(?:-[A-Za-z]|--(?:no-warnings|trace-warnings))/.test(tokens[scriptIdxNormalized])) {
		if (["-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "--env-file"].includes(tokens[scriptIdxNormalized])) scriptIdxNormalized += 1;
		scriptIdxNormalized += 1;
	}
	const sub = String(tokens[scriptIdxNormalized + 1] || "");
	const tail = tokens.slice(scriptIdxNormalized + 2);
	if (tail.includes("--")) {
		return { matched: true, ok: false, reason: "[Harness] mail-send.mjs send -- 이후 인자는 실행 옵션으로 검증할 수 없어 차단합니다." };
	}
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
	if (depth > MAX_SHELL_DEPTH) return "[Harness] 중첩 스크립트 검사 한도를 초과했습니다.";

	const shellEnv = new Map();
	const writtenScripts = new Map();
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
			if (entry.opaque) {
				const opaqueContext = [
					clause.join(" "),
					entry.raw || "",
					tokens.join(" "),
					...(clause.heredocs || []),
				].join("\n");
				if (hasOpaqueMailSignal(opaqueContext)) {
					return "[Harness] 실행 명령을 안전하게 해석하지 못해 메일 발송을 차단합니다.";
				}
				for (const body of clause.heredocs || []) {
					const hdHit = scanNonShellContent(body);
					if (hdHit) return hdHit;
				}
				continue;
			}
			if (!tokens.length) continue;

			const executable = path.basename(tokens[0] || "");
			if (executable === "cd") {
				if (tokens[1] && !/[$`]/.test(tokens[1])) cwd = path.resolve(cwd, tokens[1]);
				continue;
			}
			if (updateShellEnv(tokens, shellEnv)) continue;
			const redirIndex = tokens.findIndex((token) => /^(?:>|>>|&>|&>>|\d+>>?)$/.test(token) || /^(?:\d+|&)?(?:>>|>|&>>|&>)[\s\S]+$/.test(token));
			if (redirIndex >= 0) {
				const redirToken = tokens[redirIndex];
				const glued = /^(?:\d+|&)?(?:>>|>|&>>|&>)(.+)$/.exec(redirToken);
				const targetToken = glued?.[1] ?? tokens[redirIndex + 1];
				if (!targetToken) continue;
				const target = path.resolve(cwd, targetToken);
				const content = (clause.heredocs || []).join("\n");
				writtenScripts.set(target, content);
				if (content) {
					const writeHit = scanInlineCode(content, { isPython: /\.pyw?$/i.test(target), cwd, seen, depth });
					if (writeHit) return writeHit;
				}
			}
			const hasOutputWrite = tokens.some((token) => /^(?:>|>>|&>|&>>|\d+>>?)$/.test(token) || /^(?:\d+|&)?(?:>>|>|&>>|&>)[\s\S]+$/.test(token)) ||
				(clause.heredocs || []).length > 0 && tokens.some((token) => /^(?:>|>>)$/.test(token));
			if (executable === "tee" && tokens.length > 1 && (clause.heredocs || []).length) {
				const targetToken = tokens[1] === "-a" ? tokens[2] : tokens[1];
				if (targetToken && !targetToken.startsWith("-")) {
					const target = path.resolve(cwd, targetToken);
					const content = clause.heredocs.join("\n");
					writtenScripts.set(target, content);
					const writeHit = scanInlineCode(content, { isPython: /\.pyw?$/i.test(target), cwd, seen, depth });
					if (writeHit) return writeHit;
				}
			}
			if (READ_ONLY.test(executable) && !hasOutputWrite && !(clause.heredocs || []).length) continue;
			if (hasOutputWrite && (clause.heredocs || []).length) {
				for (const body of clause.heredocs) {
					const writtenHit = scanInlineCode(body, { isPython: false, cwd, seen, depth });
					if (writtenHit) return writtenHit;
				}
			}

			const combinedAssigns = [
				...Array.from(shellEnv.entries()).map(([k, v]) => `${k}=${v}`),
				...(entry.assigns || []),
			];

			const mailCheck = inspectMailSendClause(tokens, combinedAssigns, cwd);
			if (mailCheck.matched) {
				if (!mailCheck.ok) return mailCheck.reason;
				continue;
			}

			// Pre-argv split for Node and Python BEFORE raw SEND_RE
			const isNode = NODE_INTERPRETER.test(executable);
			const isPython = !isNode && PYTHON_INTERPRETER.test(executable);
			if (isNode || isPython) {
				const parsedExecution = splitInterpreterArgv(tokens, { isNode });
				if (parsedExecution.script) {
					const target = path.resolve(cwd, parsedExecution.script);
					if (writtenScripts.has(target)) {
						const priorContent = writtenScripts.get(target);
						if (!priorContent) return "[Harness] 같은 명령에서 작성된 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
						const writeHit = scanInlineCode(priorContent, { isPython: /\.pyw?$/i.test(target), cwd, seen, depth });
						if (writeHit) return writeHit;
					}
				}
				const interpHit = inspectInterpreter(tokens, {
					isNode,
					assigns: entry.assigns || [],
					shellEnv,
					clause,
					cwd,
					seen,
					depth,
				});
				if (interpHit) return interpHit;
				continue;
			}

			if (PHP_INTERPRETER.test(executable)) {
				const phpHit = inspectPhpInterpreter(tokens, { clause, cwd, seen });
				if (phpHit) return phpHit;
				continue;
			}

			const text = tokens.join(" ");
			if (/mail-send\.mjs/i.test(text)) {
				return "[Harness] mail-send.mjs 는 정식 draft/request/send CLI로만 실행할 수 있습니다.";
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

			// Recursive inspection of shell / direct executable scripts
			const isPosixShell = POSIX_SHELL.test(executable);
			const isSourceBuiltin = executable === "source" || executable === ".";
			let candidates;
			if (isPosixShell) {
				const shellParsed = extractShellScriptOperand(tokens);
				if (shellParsed.isCommandString && shellParsed.commandString) {
					const cmdHit = detectMailSend(shellParsed.commandString, cwd, seen, depth + 1);
					if (cmdHit) return cmdHit;
				}
				if (shellParsed.readsStdin) {
					for (const body of (clause && clause.heredocs) || []) {
						const hit = detectMailSend(body, cwd, seen, depth + 1);
						if (hit) return hit;
					}
					for (const body of shellParsed.stdinInline) {
						const hit = detectMailSend(body, cwd, seen, depth + 1);
						if (hit) return hit;
					}
					for (const stdinFile of shellParsed.stdinFiles) {
						if (/[`$]/.test(stdinFile)) {
							if (hasOpaqueMailSignal(stdinFile) || hasOpaqueMailSignal(tokens.join(" "))) {
								return "[Harness] 동적 stdin 입력 스크립트는 안전하게 검증할 수 없어 차단합니다.";
							}
							continue;
						}
						const resolved = path.resolve(cwd, stdinFile);
						const st = safeStat(resolved);
						if (st.status !== "file") {
							return "[Harness] stdin 입력 스크립트를 읽을 수 없어 안전하게 차단합니다.";
						}
						if (seen.has(resolved)) continue;
						if (st.stat.size > MAX_SCRIPT_BYTES) {
							return "[Harness] 실행 스크립트 검사 크기 한도(1MB)를 초과했습니다.";
						}
						seen.add(resolved);
						let rawBuf;
						try {
							rawBuf = fs.readFileSync(resolved);
						} catch {
							return "[Harness] 실행 스크립트 읽기에 실패했습니다.";
						}
						if (rawBuf.includes(0)) {
							return "[Harness] 바이너리 실행 스크립트는 검사할 수 없어 안전하게 차단합니다.";
						}
						const content = rawBuf.toString("utf8");
						const contentHit = scanNonShellContent(stripShellComments(content));
						if (contentHit) return contentHit;
						const nested = detectMailSend(content, path.dirname(resolved), seen, depth + 1);
						if (nested) return nested;
					}
				}
				candidates = shellParsed.script ? [shellParsed.script] : [];
			} else if (isSourceBuiltin) {
				candidates = extractSourceOperand(tokens);
			} else if (INTERPRETER.test(executable)) {
				candidates = extractSourceOperand(tokens);
			} else if (tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(String(t || "")))) {
				candidates = [];
			} else {
				candidates = [tokens[0]];
			}

			for (const word of candidates) {
				if (!word || /[\n\r]/.test(word)) continue;
				const file = path.resolve(cwd, word);
				const st = safeStat(file);
				if (st.status === "error") {
					return "[Harness] 실행 스크립트를 읽을 수 없어 안전하게 차단합니다.";
				}
				if (st.status !== "file") continue;

				let shebangLine = "";
				if (!INTERPRETER.test(executable) && !isSourceBuiltin) {
					try {
						shebangLine = readShebangHead(file);
					} catch {
						return "[Harness] 실행 스크립트 읽기에 실패했습니다.";
					}
					if (!DIRECT_SCRIPT_EXT_RE.test(file) && !shebangLine.startsWith("#!")) {
						continue;
					}
				}

				if (seen.has(file)) continue;
				if (st.stat.size > MAX_SCRIPT_BYTES) {
					return "[Harness] 실행 스크립트 검사 크기 한도(1MB)를 초과했습니다.";
				}

				const isPyScript = /\.pyw?$/i.test(file) || /^#!.*\bpython/i.test(shebangLine);
				const isJsScript = /\.(?:[cm]?js|[cm]?ts)$/i.test(file) || /^#!.*\bnode(?:js)?\b/i.test(shebangLine);
				if (isPyScript || isJsScript) {
					const hit = scanFileForMailSend(file, {
						isPython: isPyScript,
						seen,
						depth: depth + 1,
						preStat: st.stat,
					});
					if (hit) return hit;
					continue;
				}

				const isPhpScript = /\.php\d*$/i.test(file) || /^#!.*\bphp(?:\d+(?:\.\d+)*)?\b/i.test(shebangLine);
				if (isPhpScript) {
					const hit = scanPhpFile(file, seen, { failClosedMissing: false });
					if (hit) return hit;
					continue;
				}

				seen.add(file);
				let rawBuf;
				try {
					rawBuf = fs.readFileSync(file);
				} catch {
					return "[Harness] 실행 스크립트 읽기에 실패했습니다.";
				}
				if (rawBuf.includes(0)) {
					return "[Harness] 바이너리 실행 스크립트는 검사할 수 없어 안전하게 차단합니다.";
				}
				const content = rawBuf.toString("utf8");
				const fileShebang = shebangLine || content.split("\n", 1)[0] || "";
				const isShellScript = SHELL_EXT_RE.test(file)
					|| SHELL_SHEBANG_RE.test(fileShebang)
					|| ((isPosixShell || isSourceBuiltin) && !NON_SHELL_EXT_RE.test(file));

				const contentHit = scanNonShellContent(isShellScript ? stripShellComments(content) : content);
				if (contentHit) return contentHit;

				if (isShellScript) {
					const nested = detectMailSend(content, path.dirname(file), seen, depth + 1);
					if (nested) return nested;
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
	splitInterpreterArgv,
	stripCodeComments,
	scanScriptForMailSend,
};
