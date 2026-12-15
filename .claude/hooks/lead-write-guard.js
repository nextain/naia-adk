#!/usr/bin/env node
/**
 * 3층 쓰기 막기 (PreToolUse: Bash·Edit·Write·NotebookEdit·MultiEdit·apply_patch)
 *
 * 3층(역할 세션)은 감시·평가·사용자 소통을 한다. 저장소 코드의 설계·구현·검증은 2층 일꾼에게 지시서로 맡긴다.
 * 3층 판정과 허용·예외 규칙은 lib/lead-guard.js, 설계는 docs/guides/lead-write-guard.md.
 * 역할 세션은 ADK 저장소 밖에서 돌므로 프로젝트 훅이 안 뜬다. 사용자 프로필(templates/claude-user-profile)이 절대 경로로 등록한다.
 * 기본 허용이다: 3층이 아니거나(표지 없음·일꾼·서브에이전트) 훅이 예외로 끝나면 통과한다. 막힘은 감사 기록에 남는다.
 */
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { isFileMutationTool, isShellTool } = require("./tool-names.js");
const { effectiveCommands, parseGnuTargetDirectoryArgs, writtenPaths, interpreterProgram, extractEnvPreloads, isRubyStdlibPreload, gitClauseDirectory, resolvePathWord, SHELLS, SHELL_ALT, checkDetachedWorkerCommand } = require("./lib/effective-argv.js");
let stripScriptComments = null;
let extractJsTemplateExprs = null;
let scanJsTemplateLiteralEnd = null;
let scanPyStringEnd = null;
let scanJsRegexLiteral = null;
try { ({ stripScriptComments, extractJsTemplateExprs, scanJsTemplateLiteralEnd, scanPyStringEnd, scanJsRegexLiteral } = require("../../.agents/hooks/core/pipe-payload-helpers.cjs")); } catch {}
const SHEBANG_SHELL_RE = new RegExp(`^#!\\s*/.*\\b(?:${SHELL_ALT})\\b`);
const guard = require("./lib/lead-guard.js");

const GIT_WRITES = new Set(["apply", "am", "rm", "mv", "restore", "clean", "checkout", "merge", "pull", "cherry-pick", "rebase", "revert", "switch"]);
const PKG_WRITES = new Set(["install", "i", "ci", "add", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "link", "unlink", "dedupe", "prune"]);

function block(reason, event) {
	guard.audit({ event: "block", ...event });
	process.stdout.write(JSON.stringify({ decision: "block", reason }));
	process.exit(0);
}

function guideMessage(target, rule, lead, env = process.env) {
	const { workDir, workerGuide, approverLabel } = guard.guardMeta(lead);
	if (rule === "self:role-file" || rule === "self:protected-path") {
		return `[3층 쓰기 막기] ${target} 는 역할 표지·훅 설정·예외 기록이라 3층이 바꿀 수 없습니다. ${approverLabel} 쪽에서 직접 바꾸어야 합니다.`;
	}
	const extra = workerGuide ? ` (다른 도구 예시는 ${workerGuide})` : "";
	const profile = guard.loadTierProfile({ env, role: lead });
	let step2;
	if (profile.status === "missing") {
		step2 = `층 프로파일 설정 없음: ${profile.configRel} 을 만드세요${extra}`;
	} else if (profile.status !== "ok") {
		step2 = `층 프로파일 설정 깨짐(${profile.configRel}: ${profile.reason}): 형식과 필수 칸(tiers.2.candidates[].cli·model·command_template)을 고치세요${extra}`;
	} else {
		if (profile.document.worker_steps) {
			return `[3층 쓰기 막기] ${target} 변경은 열린 작업카드의 단계에 지정된 일꾼에게 맡깁니다. 지시서를 쓴 뒤 \`node scripts/work-ledger/worker-run.mjs start --role <역할> --parent <카드> --name <일> --prompt <지시서> --result <결과>\`로 실행합니다. 검수는 같은 카드에서 --review-of <생산 실행 ID>로 요청합니다.`;
		}
		const cmds = profile.tier2.candidates.map((c) => guard.renderTier2Command(c, { workDir }));
		const primary = `\`node scripts/worker-runner/spawn-worker.mjs --id <일> --role <역할> --work-dir ${workDir}/<일> --watch-dir ${workDir}/<일> --result-file ${workDir}/<일>/result.md -- ${cmds[0]}\``;
		const fallbacks = cmds.length > 1
			? ` (차순위: ${cmds.slice(1).map((cmd, i) => `${i + 2}순위 \`-- ${cmd}\``).join(", ")})`
			: "";
		const cap = profile.tier2.maxParallel ? `, 동시 상한 ${profile.tier2.maxParallel}` : "";
		step2 = `표준 대본으로 띄웁니다(work-watch 자동 등록, ${profile.configRel} 2층${cap}): ${primary}${fallbacks}${extra}`;
	}
	return `[3층 쓰기 막기] 3층은 저장소 코드를 직접 쓰지 않습니다(${target}). 2층 일꾼에게 지시서로 맡기십시오.\n`
		+ `1) ${workDir}/<일>/prompt.md 에 지시서를 씁니다(허용). 2) ${step2}. `
		+ "3) 결과 파일을 읽고 평가합니다.\n"
		+ `허용 경로: 저장소 밖 파일, docs/common/<역할>/, docs/common/team/now/<역할>.md, .agents/progress/, .agents/work/. 긴급 예외는 ${approverLabel} 허락이 있어야 하고 3층이 열 수 없습니다.`;
}

function readQuotedToken(str, start) {
	if (str[start] !== '"') return null;
	let i = start + 1;
	while (i < str.length) {
		if (str[i] === "\\" && i + 1 < str.length) { i += 2; continue; }
		if (str[i] === '"') return { token: str.slice(start, i + 1), end: i + 1 };
		i += 1;
	}
	return null;
}

function unquoteGitPath(raw, prefix = "") {
	let s = String(raw || "").split("\t")[0].trim();
	if (!s) return "";
	if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
		const inner = s.slice(1, -1);
		const bytes = [];
		const escMap = { a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, "\\": 0x5c, '"': 0x22 };
		for (let i = 0; i < inner.length; i += 1) {
			const ch = inner[i];
			if (ch === "\\" && i + 1 < inner.length) {
				const next = inner[i + 1];
				if (next >= "0" && next <= "7") {
					let oct = next;
					let j = i + 2;
					while (j < inner.length && oct.length < 3 && inner[j] >= "0" && inner[j] <= "7") {
						oct += inner[j++];
					}
					bytes.push(parseInt(oct, 8) & 0xff);
					i = j - 1;
					continue;
				}
				if (Object.prototype.hasOwnProperty.call(escMap, next)) {
					bytes.push(escMap[next]);
				} else {
					for (const b of Buffer.from(next, "utf8")) bytes.push(b);
				}
				i += 1;
				continue;
			}
			for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
		}
		s = Buffer.from(bytes).toString("utf8");
	}
	if (!s || s === "/dev/null") return "";
	if (prefix && s.startsWith(prefix)) s = s.slice(prefix.length);
	return s === "/dev/null" ? "" : s;
}

function parseDiffGitHeader(line) {
	if (typeof line !== "string" || !line.startsWith("diff --git ")) return null;
	const rest = line.slice("diff --git ".length).trim();
	if (!rest) return null;
	let rawA = "";
	let rawB = "";
	if (rest.startsWith('"')) {
		const q1 = readQuotedToken(rest, 0);
		if (!q1) return null;
		rawA = q1.token;
		const tail = rest.slice(q1.end).trim();
		if (tail.startsWith('"')) {
			const q2 = readQuotedToken(tail, 0);
			rawB = q2 ? q2.token : tail;
		} else {
			rawB = tail;
		}
	} else {
		const quotedSecond = rest.match(/^(.+?)\s+("(?:\\.|[^"\\])*")$/);
		if (quotedSecond) {
			rawA = quotedSecond[1];
			rawB = quotedSecond[2];
		} else {
			const abMatch = rest.match(/^(a\/.+?)\s+(b\/.+)$/);
			if (abMatch) {
				rawA = abMatch[1];
				rawB = abMatch[2];
			} else {
				const parts = rest.split(/\s+/);
				if (parts.length >= 2) {
					rawA = parts[0];
					rawB = parts.slice(1).join(" ");
				} else {
					rawA = rest;
				}
			}
		}
	}
	return {
		aPath: unquoteGitPath(rawA, "a/"),
		bPath: unquoteGitPath(rawB, "b/"),
	};
}

function patchPaths(text) {
	const out = [];
	const push = (value) => {
		if (value && !out.includes(value)) out.push(value);
	};
	for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
		const m = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s+(.+?)\s*$/) || line.match(/^\*\*\* Move to:\s+(.+?)\s*$/);
		if (m) { push(unquoteGitPath(m[1], "")); continue; }
		if (line.startsWith("diff --git ")) {
			const parsed = parseDiffGitHeader(line);
			if (parsed) { push(parsed.aPath); push(parsed.bPath); }
			continue;
		}
		const plus = line.match(/^\+\+\+\s+(.+)$/);
		if (plus) { push(unquoteGitPath(plus[1], "b/")); continue; }
		const minus = line.match(/^---\s+(.+)$/);
		if (minus) { push(unquoteGitPath(minus[1], "a/")); continue; }
		const ren = line.match(/^rename (?:from|to)\s+(.+?)\s*$/);
		if (ren) { push(unquoteGitPath(ren[1], "")); continue; }
	}
	return out;
}

function splitTopLevel(str, sep) {
	const parts = [];
	let cur = "", q = null, depth = 0;
	for (let i = 0; i < str.length; i++) {
		const c = str[i];
		if (q) {
			if (q.length === 3) {
				if (c === "\\" && i + 1 < str.length) { cur += c + str[++i]; continue; }
				if (str.slice(i, i + 3) === q) { cur += q; i += 2; q = null; continue; }
				cur += c;
				continue;
			}
			cur += c;
			if (c === "\\" && i + 1 < str.length) { cur += str[++i]; continue; }
			if (c === q) q = null;
			continue;
		}
		if ((c === "'" || c === '"') && str.slice(i, i + 3) === c.repeat(3)) { q = c.repeat(3); cur += q; i += 2; continue; }
		if (c === "'" || c === '"' || c === "`") { q = c; cur += c; continue; }
		if (c === "(" || c === "[" || c === "{") { depth++; cur += c; continue; }
		if (c === ")" || c === "]" || c === "}") { depth = Math.max(0, depth - 1); cur += c; continue; }
		if (depth === 0 && c === sep) { parts.push(cur.trim()); cur = ""; continue; }
		cur += c;
	}
	if (cur.trim()) parts.push(cur.trim());
	return parts;
}

function unquoteStr(tok) {
	if (tok.length < 2) return null;
	const q = tok[0];
	if ((q !== "'" && q !== '"' && q !== "`") || tok[tok.length - 1] !== q) return null;
	if (q === "`" && /\$\{/.test(tok)) return null;
	let out = "";
	for (let i = 1; i < tok.length - 1; i++) {
		const c = tok[i];
		if (c === "\\" && i + 1 < tok.length - 1) {
			const n = tok[++i];
			if (n === "n") out += "\n";
			else if (n === "t") out += "\t";
			else out += n;
			continue;
		}
		if (c === q) return null;
		if (q === '"' && ((c === "$" && i + 1 < tok.length - 1 && /[A-Za-z_{]/.test(tok[i + 1])) || (c === "#" && i + 1 < tok.length - 1 && /[{@$]/.test(tok[i + 1])))) return null;
		out += c;
	}
	return out;
}

function evalScriptExpr(rawExpr, vars, depth = 0) {
	if (depth > 8 || !rawExpr) return null;
	let expr = rawExpr.trim();
	while (expr.startsWith("(") && expr.endsWith(")")) {
		const inner = splitTopLevel(expr.slice(1, -1), ",");
		if (inner.length !== 1) break;
		expr = expr.slice(1, -1).trim();
	}
	const slashParts = splitTopLevel(expr, "/");
	if (slashParts.length > 1) {
		const args = slashParts.map((a) => evalScriptExpr(a, vars, depth + 1));
		if (args.every((a) => a !== null)) return path.join(...args);
	}
	const plusParts = splitTopLevel(expr, "+");
	if (plusParts.length > 1) {
		let acc = "";
		let allOk = true;
		for (const p of plusParts) {
			const v = evalScriptExpr(p, vars, depth + 1);
			if (v === null) { allOk = false; break; }
			acc += v;
		}
		if (allOk) return acc;
	}
	const dotParts = splitTopLevel(expr, ".");
	if (dotParts.length > 1) {
		let acc = "";
		let allOk = true;
		for (const p of dotParts) {
			const v = evalScriptExpr(p, vars, depth + 1);
			if (v === null) { allOk = false; break; }
			acc += v;
		}
		if (allOk) return acc;
	}
	const lit = unquoteStr(expr);
	if (lit !== null) return lit;
	if (/^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(expr)) {
		const key = expr.replace(/^\$/, "");
		if (vars.has(key)) return vars.get(key);
	}
	const joinM = expr.match(/^(?:os\.)?path\.join\s*\(([\s\S]+)\)$/) || expr.match(/^(?:(?:pathlib\.)?Path|Pathname(?:\.new)?|(?:new\s+)?\\?SplFileInfo)\s*\(([\s\S]+)\)$/);
	if (joinM) {
		const args = splitTopLevel(joinM[1], ",").map((a) => evalScriptExpr(a, vars, depth + 1));
		if (args.length && args.every((a) => a !== null)) return path.join(...args);
	}
	const bunFileM = expr.match(/^Bun\.file\s*\(([\s\S]+)\)$/);
	if (bunFileM) {
		const first = splitTopLevel(bunFileM[1], ",")[0];
		if (first) return evalScriptExpr(first, vars, depth + 1);
	}
	return null;
}

function splitScriptStatements(src, opts = {}) {
	const isJs = Boolean(opts && opts.isJs);
	const stmts = [];
	let cur = "";
	let q = null;
	let paren = 0;
	let bracket = 0;
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (q) {
			if (q.length === 3) {
				if (ch === "\\" && i + 1 < src.length) {
					cur += ch + src[++i];
					continue;
				}
				if (src.slice(i, i + 3) === q) {
					cur += q;
					i += 2;
					q = null;
					continue;
				}
				cur += ch;
				continue;
			}
			cur += ch;
			if (ch === "\\" && i + 1 < src.length) {
				cur += src[++i];
				continue;
			}
			if (ch === q) q = null;
			continue;
		}
		if (!isJs && (ch === "?" || ch === "$")) {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) {
				cur += src.slice(i, rbEnd + 1);
				i = rbEnd;
				continue;
			}
		}
		if (!isJs && (ch === "'" || ch === '"')) {
			const isTriple = src.slice(i, i + 3) === ch.repeat(3);
			let ps = i;
			while (ps > 0 && /[rRbBuUfF]/.test(src[ps - 1]) && i - ps < 2) ps--;
			const pfx = (ps === 0 || !/[A-Za-z0-9_]/.test(src[ps - 1])) ? src.slice(ps, i) : "";
			const isPyFStr = /[fF]/.test(pfx);
			if (isTriple || isPyFStr) {
				const scanPyExpr = (braceIdx, depth) => {
					if (depth > 16) return src.length;
					let j = braceIdx + 1;
					let eDepth = 1;
					let pDepth = 0;
					let inFmt = false;
					while (j < src.length && eDepth > 0) {
						const ec = src[j];
						if (!inFmt) {
							if (ec === "#") {
								while (j < src.length && src[j] !== "\n" && src[j] !== "\r") j++;
								continue;
							}
							if (ec === "'" || ec === '"') {
								j = scanPyStr(j, depth + 1);
								continue;
							}
							if (ec === "(" || ec === "[") { pDepth++; j++; continue; }
							if (ec === ")" || ec === "]") { if (pDepth > 0) pDepth--; j++; continue; }
							if (ec === "{") { eDepth++; j++; continue; }
							if (ec === "}") { eDepth--; j++; if (eDepth === 0) return j; continue; }
							if (ec === ":" && eDepth === 1 && pDepth === 0) { inFmt = true; j++; continue; }
							j++;
						} else {
							if (ec === "{") { j = scanPyExpr(j, depth + 1); continue; }
							if (ec === "}") return j + 1;
							j++;
						}
					}
					return j;
				};
				const scanPyStr = (startIdx, depth) => {
					const qch = src[startIdx];
					const isT = src.slice(startIdx, startIdx + 3) === qch.repeat(3);
					const delim = isT ? qch.repeat(3) : qch;
					let p = startIdx;
					while (p > 0 && /[rRbBuUfF]/.test(src[p - 1]) && startIdx - p < 2) p--;
					const pf = (p === 0 || !/[A-Za-z0-9_]/.test(src[p - 1])) ? src.slice(p, startIdx) : "";
					const fStr = /[fF]/.test(pf);
					let j = startIdx + delim.length;
					if (depth > 16) return src.length;
					while (j < src.length) {
						const tc = src[j];
						if (tc === "\\" && j + 1 < src.length && (!fStr || src[j + 1] !== "{")) { j += 2; continue; }
						if (fStr && tc === "{") {
							if (src[j + 1] === "{") { j += 2; continue; }
							j = scanPyExpr(j, depth + 1);
							continue;
						}
						if (src.slice(j, j + delim.length) === delim) {
							return j + delim.length;
						}
						if (!isT && (tc === "\n" || tc === "\r")) {
							return j;
						}
						j++;
					}
					return src.length;
				};
				const end = scanPyStr(i, 0);
				cur += src.slice(i, end);
				i = end - 1;
				continue;
			}
		}
		if (isJs && ch === "`" && typeof scanJsTemplateLiteralEnd === "function") {
			const tplEnd = scanJsTemplateLiteralEnd(src, i);
			cur += src.slice(i, tplEnd + 1);
			i = tplEnd;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			q = ch;
			cur += ch;
			continue;
		}
		if (ch === "/" && src[i + 1] === "/") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end < 0 ? src.length - 1 : end + 1;
			continue;
		}
		if (!isJs && ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) {
				cur += src.slice(i, pct.end + 1);
				i = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const rbReEnd = !isJs ? scanRubyRegexLiteral(src, i) : null;
			if (rbReEnd !== null) {
				cur += src.slice(i, rbReEnd + 1);
				i = rbReEnd;
				continue;
			}
			if (isJs && typeof scanJsRegexLiteral === "function") {
				const jsReEnd = scanJsRegexLiteral(src, i, src.slice(0, i));
				if (jsReEnd >= 0) {
					cur += src.slice(i, jsReEnd + 1);
					i = jsReEnd;
					continue;
				}
				cur += ch;
				continue;
			}
			const stripTrailingJsComments = (text) => {
				const s = String(text || "");
				let lastCodeEnd = 0;
				let lq = "";
				let prevTok = "";
				const tplDepths = [];
				const parenStack = [];
				const braceStack = [];
				const pendingExprBrace = [];
				const ternaryStack = [];
				let asyncWasExpr = false;
				const allowRegex = new Set(["", "expr_op", "stmt_op", "arrow", "ctrl_close", "expr_kw", "expr_kw_nl", "stmt_kw"]);
				for (let k = 0; k < s.length; k++) {
					const c = s[k];
					if (lq) {
						if (c === "\\" && k + 1 < s.length) { k++; lastCodeEnd = k + 1; continue; }
						if (lq === "`" && c === "$" && s[k + 1] === "{") { tplDepths.push(1); lq = ""; prevTok = "expr_op"; asyncWasExpr = false; k++; lastCodeEnd = k + 1; continue; }
						if (c === lq) { lq = ""; prevTok = "val"; asyncWasExpr = false; }
						lastCodeEnd = k + 1;
						continue;
					}
					if (c === "/" && s[k + 1] === "/") {
						k += 2;
						while (k < s.length && s[k] !== "\n" && s[k] !== "\r") k++;
						k--;
						continue;
					}
					if (c === "/" && s[k + 1] === "*") {
						const endB = s.indexOf("*/", k + 2);
						if (endB < 0) break;
						if (/[\n\r]/.test(s.slice(k + 2, endB))) {
							if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
							asyncWasExpr = false;
						}
						k = endB + 1;
						continue;
					}
					if (c === "\n" || c === "\r") {
						if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
						asyncWasExpr = false;
						continue;
					}
					if (/\s/.test(c)) continue;
					if (c === "'" || c === '"' || c === "`") { lq = c; prevTok = "val"; asyncWasExpr = false; lastCodeEnd = k + 1; continue; }
					if (c === "/" && allowRegex.has(prevTok)) {
						let j = k + 1;
						let inClass = false;
						let closed = false;
						while (j < s.length) {
							const rc = s[j];
							if (rc === "\n" || rc === "\r") break;
							if (rc === "\\" && j + 1 < s.length) { j += 2; continue; }
							if (rc === "[") inClass = true;
							else if (rc === "]") inClass = false;
							else if (rc === "/" && !inClass) { closed = true; break; }
							j++;
						}
						if (closed) {
							while (j + 1 < s.length && /[A-Za-z]/.test(s[j + 1])) j++;
							k = j;
							lastCodeEnd = j + 1;
							prevTok = "val";
							asyncWasExpr = false;
							continue;
						}
					}
					if (/[A-Za-z_$]/.test(c)) {
						let end = k + 1;
						while (end < s.length && /[A-Za-z0-9_$]/.test(s[end])) end++;
						const word = s.slice(k, end);
						const wasAsyncExpr = asyncWasExpr;
						asyncWasExpr = false;
						if (prevTok === ".") prevTok = "val";
						else if (word === "async") {
							asyncWasExpr = prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow";
							prevTok = "val";
						} else if (word === "function") {
							if (prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow" || wasAsyncExpr) {
								pendingExprBrace.push({ parenDepth: parenStack.length, braceDepth: braceStack.length, kind: "fn", sawParams: false });
							}
							prevTok = "val";
						} else if (word === "class") {
							if (prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl" || prevTok === "arrow") {
								pendingExprBrace.push({ parenDepth: parenStack.length, braceDepth: braceStack.length, kind: "class", sawParams: true });
							}
							prevTok = "val";
						} else if (word === "for") prevTok = "ctrl_for";
						else if (word === "await" && prevTok === "ctrl_for") prevTok = "ctrl";
						else if (/^(?:if|while|with)$/.test(word)) prevTok = "ctrl";
						else if (/^(?:return|throw|yield)$/.test(word)) prevTok = "expr_kw_nl";
						else if (/^(?:case|in|of|instanceof|extends|typeof|void|delete|await|new)$/.test(word)) prevTok = "expr_kw";
						else if (/^(?:else|do|default)$/.test(word)) prevTok = "stmt_kw";
						else if (/^(?:break|continue)$/.test(word)) prevTok = "stmt_kw_nl";
						else prevTok = "val";
						k = end - 1;
						lastCodeEnd = end;
						continue;
					}
					asyncWasExpr = false;
					if (tplDepths.length > 0) {
						if (c === "{") tplDepths[tplDepths.length - 1]++;
						else if (c === "}") {
							tplDepths[tplDepths.length - 1]--;
							if (tplDepths[tplDepths.length - 1] === 0) { tplDepths.pop(); lq = "`"; prevTok = "val"; lastCodeEnd = k + 1; continue; }
						}
					}
					if (c === "(") { parenStack.push(prevTok === "ctrl" || prevTok === "ctrl_for"); prevTok = "expr_op"; }
					else if (c === ")") {
						prevTok = parenStack.pop() ? "ctrl_close" : "val";
						while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth > parenStack.length) pendingExprBrace.pop();
						while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length) ternaryStack.pop();
						const topFn = pendingExprBrace[pendingExprBrace.length - 1];
						if (topFn && topFn.kind === "fn" && topFn.parenDepth === parenStack.length && topFn.braceDepth === braceStack.length) topFn.sawParams = true;
					}
					else if (c === "{") {
						const topHdr = pendingExprBrace[pendingExprBrace.length - 1];
						const isPendingExprBody = Boolean(topHdr && topHdr.parenDepth === parenStack.length && topHdr.braceDepth === braceStack.length && (topHdr.kind === "class" || topHdr.sawParams));
						if (isPendingExprBody) pendingExprBrace.pop();
						braceStack.push(isPendingExprBody ? "expr_block" : ((prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl") ? "obj" : "block"));
						prevTok = "stmt_op";
					}
					else if (c === "}") {
						const closedBrace = braceStack.pop();
						prevTok = (closedBrace === "obj" || closedBrace === "expr_block") ? "val" : "stmt_op";
						while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth > braceStack.length) pendingExprBrace.pop();
						while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length) ternaryStack.pop();
					}
					else if (c === ";") {
						prevTok = "stmt_op";
						while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth === parenStack.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth === braceStack.length) pendingExprBrace.pop();
						while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth === parenStack.length && ternaryStack[ternaryStack.length - 1].braceDepth === braceStack.length) ternaryStack.pop();
					}
					else if (c === "=" && s[k + 1] === ">") { k++; prevTok = "arrow"; lastCodeEnd = k + 1; continue; }
					else if (c === "." && s[k + 1] === "." && s[k + 2] === ".") { k += 2; prevTok = "expr_op"; lastCodeEnd = k + 1; continue; }
					else if (c === ".") { prevTok = "."; }
					else if (c === "?" && s[k + 1] === "?") { k++; prevTok = "expr_op"; lastCodeEnd = k + 1; continue; }
					else if (c === "?" && s[k + 1] === "." && !/[0-9]/.test(s[k + 2] || "")) { k++; prevTok = "."; lastCodeEnd = k + 1; continue; }
					else if (c === "?") { ternaryStack.push({ parenDepth: parenStack.length, braceDepth: braceStack.length }); prevTok = "expr_op"; }
					else if (c === ":") {
						while (ternaryStack.length && (ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length || ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length)) ternaryStack.pop();
						const topTern = ternaryStack[ternaryStack.length - 1];
						if (topTern && topTern.parenDepth === parenStack.length && topTern.braceDepth === braceStack.length) {
							ternaryStack.pop();
							prevTok = "expr_op";
						} else if (braceStack[braceStack.length - 1] === "obj") {
							prevTok = "expr_op";
						} else {
							prevTok = "stmt_op";
						}
					}
					else if ((c === "+" || c === "-") && s[k + 1] === c) { k++; prevTok = c === "+" ? "++" : "--"; lastCodeEnd = k + 1; continue; }
					else if (/[=[,!|&+\-*%^~<>\/]/.test(c)) { prevTok = "expr_op"; }
					else { prevTok = "val"; }
					lastCodeEnd = k + 1;
				}
				return s.slice(0, lastCodeEnd);
			};
			const endsWithCtrlKw = (text) => {
				const cleaned = stripTrailingJsComments(text);
				const m = cleaned.match(/(?:^|[^A-Za-z0-9_$])(if|while|for|with)$/);
				if (!m) return false;
				return !stripTrailingJsComments(cleaned.slice(0, cleaned.length - m[1].length)).endsWith(".");
			};
			const trimmed = isJs ? stripTrailingJsComments(cur) : cur.trimEnd();
			const kwMatch = trimmed.match(/(?:^|[^A-Za-z0-9_$])(return|case|throw|in|of|instanceof|extends|typeof|void|delete|yield|await|new|else|do|default)$/);
			const isNonMemberKw = Boolean(kwMatch && !stripTrailingJsComments(trimmed.slice(0, trimmed.length - kwMatch[1].length)).endsWith("."));
			let nlAfterExpr = false;
			let canStartRegex = false;
			if (!trimmed) {
				canStartRegex = true;
				if (isJs) {
					const beforeNl = stripTrailingJsComments(src.slice(0, i));
					if (beforeNl) {
						const prevKw = beforeNl.match(/(?:^|[^A-Za-z0-9_$])(return|case|throw|in|of|instanceof|extends|typeof|void|delete|yield|await|new|else|do|default|break|continue)$/);
						const prevIsKw = Boolean(prevKw && !stripTrailingJsComments(beforeNl.slice(0, beforeNl.length - prevKw[1].length)).endsWith("."));
						if (/(?:\+\+|--)$/.test(beforeNl)) {
							nlAfterExpr = true;
						} else if (!/[=([{},;:!&|?+\-*%^~<>]$/.test(beforeNl) && !prevIsKw) {
							let isCtrlParen = false;
							if (beforeNl.endsWith(")")) {
								let d = 0, p = beforeNl.length - 1;
								for (; p >= 0; p--) {
									if (beforeNl[p] === ")") d++;
									else if (beforeNl[p] === "(" && --d === 0) break;
								}
								if (d === 0 && p > 0 && endsWithCtrlKw(beforeNl.slice(0, p))) {
									isCtrlParen = true;
								}
							}
							if (!isCtrlParen) nlAfterExpr = true;
						}
					}
				}
			} else if (!/(?:\+\+|--)$/.test(trimmed)) {
				if (/[=([{},;:!&|?+\-*%^~<>\n\r]$/.test(trimmed) || isNonMemberKw) {
					canStartRegex = true;
				} else if (trimmed.endsWith(")")) {
					let d = 0, p = trimmed.length - 1;
					for (; p >= 0; p--) {
						if (trimmed[p] === ")") d++;
						else if (trimmed[p] === "(" && --d === 0) break;
					}
					if (d === 0 && p > 0 && endsWithCtrlKw(trimmed.slice(0, p))) {
						canStartRegex = true;
					}
				}
			}
			if (canStartRegex && !(nlAfterExpr && (src[i + 1] === " " || src[i + 1] === "\t"))) {
				let j = i + 1;
				let inClass = false;
				let closed = false;
				while (j < src.length && src[j] !== "\n" && src[j] !== "\r") {
					if (src[j] === "\\" && j + 1 < src.length && src[j + 1] !== "\n" && src[j + 1] !== "\r") {
						j += 2;
						continue;
					}
					if (nlAfterExpr && (src[j] === '"' || src[j] === "'" || src[j] === "`")) break;
					if (src[j] === "[" && !inClass) { inClass = true; j++; continue; }
					if (src[j] === "]" && inClass) { inClass = false; j++; continue; }
					if (nlAfterExpr && !inClass && (src[j] === ";" || src[j] === "(" || src[j] === "+" || src[j] === "-" || src[j] === "*" || src[j] === ",")) break;
					if (src[j] === "/" && !inClass) {
						if (nlAfterExpr) {
							const afterClose = src[j + 1] || "";
							if (afterClose === "*" || afterClose === "/") break;
							const body = src.slice(i + 1, j);
							if (/^\s*(?:\d+(?:\.\d+)?|[A-Za-z_$][A-Za-z0-9_$]*)\s*$/.test(body) && /^[0-9(\s]/.test(afterClose)) break;
						}
						closed = true;
						j++;
						break;
					}
					j++;
				}
				if (closed) {
					while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
					cur += src.slice(i, j);
					i = j - 1;
					continue;
				}
			}
		}
		if (ch === "#" && src[i - 1] !== "." && (!isJs || (i === 0 && src[1] === "!"))) {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "(") { paren++; cur += ch; continue; }
		if (ch === ")") { if (paren > 0) paren--; cur += ch; continue; }
		if (ch === "[") { bracket++; cur += ch; continue; }
		if (ch === "]") { if (bracket > 0) bracket--; cur += ch; continue; }
		if ((ch === "\n" || ch === "\r" || ch === ";") && paren === 0 && bracket === 0) {
			if (cur.trim()) stmts.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) stmts.push(cur);
	return stmts;
}

const JS_FS_READONLY_METHODS = new Set([
	"readFile", "readFileSync", "readdir", "readdirSync", "stat", "statSync", "lstat", "lstatSync",
	"fstat", "fstatSync", "exists", "existsSync", "access", "accessSync", "realpath", "realpathSync",
	"readlink", "readlinkSync", "createReadStream", "opendir", "opendirSync", "statfs", "statfsSync",
	"read", "readSync", "readv", "readvSync", "close", "closeSync",
]);

const RUBY_DELIM_PAIRS = { "(": ")", "[": "]", "{": "}", "<": ">" };
function skipRubyCharOrGlobal(src, idx) {
	const ch = src[idx];
	if (ch === "$" && idx + 1 < src.length) {
		if (/^['"\/`\\!@&+~=:;,.*?<>]/.test(src[idx + 1])) return idx + 1;
		return -1;
	}
	if (ch === "?" && idx + 1 < src.length) {
		if (idx > 0 && /[A-Za-z0-9_$\)\]\}]/.test(src[idx - 1])) return -1;
		const nxt = src[idx + 1];
		if (/\s/.test(nxt)) return -1;
		if (nxt === "\\") {
			if (idx + 2 >= src.length) return idx + 1;
			let j = idx + 2;
			while (j < src.length) {
				if ((src[j] === "C" || src[j] === "M") && src[j + 1] === "-") {
					j += 2;
					if (src[j] === "\\" && j + 1 < src.length) { j++; continue; }
					return j < src.length ? j : src.length - 1;
				}
				if (src[j] === "c" && j + 1 < src.length) {
					j += 1;
					if (src[j] === "\\" && j + 1 < src.length) { j++; continue; }
					return j < src.length ? j : src.length - 1;
				}
				break;
			}
			if (src[j] === "u" && src[j + 1] === "{") {
				const close = src.indexOf("}", j + 2);
				return close >= 0 ? close : src.length - 1;
			}
			if (src[j] === "x") {
				const xStart = j;
				while (j + 1 < src.length && j - xStart < 2 && /[0-9a-fA-F]/.test(src[j + 1])) j++;
				return j;
			}
			return j < src.length ? j : src.length - 1;
		}
		if (!/\w/.test(nxt) || idx + 2 >= src.length || !/\w/.test(src[idx + 2])) return idx + 1;
	}
	return -1;
}
function scanBalancedRubyInterp(src, startIdx) {
	let depth = 1;
	let i = startIdx + 1;
	for (; i < src.length && depth > 0; i++) {
		const ch = src[i];
		if (ch === "\\" && i + 1 < src.length) { i++; continue; }
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) { i = rbEnd; continue; }
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) { i = pct.end; continue; }
		}
		if (ch === "/") {
			const reEnd = scanRubyRegexLiteral(src, i);
			if (reEnd !== null) { i = reEnd; continue; }
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (q === '"' && src[i] === "#" && src[i + 1] === "{") {
					i = scanBalancedRubyInterp(src, i + 1);
					continue;
				}
				if (src[i] === q) break;
			}
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") depth--;
	}
	return i - 1;
}
function scanRubyPercentLiteral(src, idx) {
	if (src[idx] !== "%" || (idx > 0 && /[\w$\)\]"']/.test(src[idx - 1]))) return null;
	let type = "";
	let delimPos = idx + 1;
	let bareNonPaired = false;
	if (delimPos < src.length && "qQrRwWiIsx".includes(src[delimPos])) {
		type = src[delimPos];
		delimPos++;
	} else if (delimPos < src.length && RUBY_DELIM_PAIRS[src[delimPos]]) {
		type = "";
	} else if (delimPos < src.length && /[^\w\s\\]/.test(src[delimPos]) && src[delimPos] !== "=") {
		const oc = src[delimPos];
		if ((oc === "+" || oc === "-") && delimPos + 1 < src.length && /\d/.test(src[delimPos + 1])) return null;
		type = "";
		bareNonPaired = true;
	} else {
		return null;
	}
	if (delimPos >= src.length) return null;
	const open = src[delimPos];
	if (!RUBY_DELIM_PAIRS[open] && (!/[^\w\s\\]/.test(open) || open === "=")) return null;
	const close = RUBY_DELIM_PAIRS[open] || open;
	const paired = Boolean(RUBY_DELIM_PAIRS[open]);
	const interpolates = type === "" || "QrWIx".includes(type);
	const interps = [];
	let depth = 1;
	let j = delimPos + 1;
	let closed = false;
	for (; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (interpolates && ch === "#" && src[j + 1] === "{") {
			const endBrace = scanBalancedRubyInterp(src, j + 1);
			interps.push(src.slice(j + 2, endBrace));
			j = endBrace;
			continue;
		}
		if (paired && ch === open) { depth++; continue; }
		if (ch === close) { if (--depth === 0) { closed = true; break; } }
	}
	if (bareNonPaired && !closed) return null;
	return { end: j < src.length ? j : src.length - 1, type, interps };
}
function scanRubyRegexLiteral(src, idx, interpsOut = null) {
	if (src[idx] !== "/") return null;
	const next = src[idx + 1];
	if (!next || next === "/" || next === "*" || next === "=" || next === " " || next === "\t" || next === "\n" || next === "\r") return null;
	if (idx > 0 && /[A-Za-z0-9_$\)\]]/.test(src[idx - 1])) return null;
	let inClass = false;
	for (let j = idx + 1; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (ch === "#" && src[j + 1] === "{") {
			const endBrace = scanBalancedRubyInterp(src, j + 1);
			if (interpsOut) interpsOut.push(src.slice(j + 2, endBrace));
			j = endBrace;
			continue;
		}
		if (ch === "\n" || ch === "\r") return null;
		if (ch === "[") { inClass = true; continue; }
		if (ch === "]") { inClass = false; continue; }
		if (ch === "/" && !inClass) {
			while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
			return j;
		}
	}
	return null;
}
function extractPythonFStringExprs(code, depth = 0) {
	if (depth > 8) return [];
	const src = String(code || "");
	const found = [];
	const matchFPrefix = (idx) => {
		if (idx > 0 && /[A-Za-z0-9_]/.test(src[idx - 1])) return -1;
		const ch = src[idx];
		if ((ch === "f" || ch === "F") && (src[idx + 1] === "'" || src[idx + 1] === '"')) return idx + 1;
		if (
			((ch === "f" || ch === "F") && (src[idx + 1] === "r" || src[idx + 1] === "R"))
			|| ((ch === "r" || ch === "R") && (src[idx + 1] === "f" || src[idx + 1] === "F"))
		) {
			if (src[idx + 2] === "'" || src[idx + 2] === '"') return idx + 2;
		}
		return -1;
	};
	const scanBraceExpr = (openBraceIdx, nestDepth) => {
		if (nestDepth > 12) return src.length - 1;
		const exprStart = openBraceIdx + 1;
		let bDepth = 1;
		let parenDepth = 0;
		let bracketDepth = 0;
		let inFormatSpec = false;
		let exprEnd = -1;
		let k = exprStart;
		let innerQ = "";
		for (; k < src.length && bDepth > 0; k++) {
			const kc = src[k];
			if (inFormatSpec) {
				if (kc === "{") {
					if (src[k + 1] === "{") { k++; continue; }
					k = scanBraceExpr(k, nestDepth + 1);
					continue;
				}
				if (kc === "}") {
					bDepth--;
					continue;
				}
				continue;
			}
			if (innerQ) {
				if (innerQ.length === 3) {
					if (kc === "\\" && k + 1 < src.length) { k++; continue; }
					if (src.slice(k, k + 3) === innerQ) { k += 2; innerQ = ""; }
					continue;
				}
				if (kc === "\\" && k + 1 < src.length) { k++; continue; }
				if (kc === innerQ) innerQ = "";
				continue;
			}
			if (kc === "#") {
				while (k + 1 < src.length && src[k + 1] !== "\n" && src[k + 1] !== "\r") k++;
				continue;
			}
			const nestedQPos = matchFPrefix(k);
			if (nestedQPos >= 0) {
				k = scanFString(nestedQPos, nestDepth + 1);
				continue;
			}
			if ((kc === "'" || kc === '"') && src.slice(k, k + 3) === kc.repeat(3)) {
				innerQ = kc.repeat(3);
				k += 2;
				continue;
			}
			if (kc === "'" || kc === '"') { innerQ = kc; continue; }
			if (kc === "(") { parenDepth++; continue; }
			if (kc === ")") { if (parenDepth > 0) parenDepth--; continue; }
			if (kc === "[") { bracketDepth++; continue; }
			if (kc === "]") { if (bracketDepth > 0) bracketDepth--; continue; }
			if (kc === ":" && bDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
				exprEnd = k;
				inFormatSpec = true;
				continue;
			}
			if (kc === "{") bDepth++;
			else if (kc === "}") bDepth--;
		}
		if (exprEnd < 0) exprEnd = bDepth === 0 ? k - 1 : k;
		const expr = src.slice(exprStart, exprEnd);
		if (expr) found.push(expr);
		return k - 1;
	};
	const scanFString = (startQuoteIdx, nestDepth = 0) => {
		if (nestDepth > 12) return src.length - 1;
		const q = src[startQuoteIdx];
		const isTriple = src.slice(startQuoteIdx, startQuoteIdx + 3) === q.repeat(3);
		const delim = isTriple ? q.repeat(3) : q;
		let j = startQuoteIdx + delim.length;
		for (; j < src.length; j++) {
			const c = src[j];
			if (c === "\\" && j + 1 < src.length && (src[j + 1] === "\\" || src[j + 1] === "'" || src[j + 1] === '"')) { j++; continue; }
			if (isTriple ? src.slice(j, j + 3) === delim : c === delim) {
				return isTriple ? j + 2 : j;
			}
			if (c === "{") {
				if (src[j + 1] === "{") { j++; continue; }
				j = scanBraceExpr(j, nestDepth + 1);
				continue;
			}
			if (c === "}" && src[j + 1] === "}") { j++; continue; }
		}
		return src.length - 1;
	};
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		const qPos = matchFPrefix(i);
		if (qPos >= 0) {
			i = scanFString(qPos, 0);
			continue;
		}
		if ((ch === "'" || ch === '"') && src.slice(i, i + 3) === ch.repeat(3)) {
			const delim = ch.repeat(3);
			i += 3;
			for (; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src.slice(i, i + 3) === delim) { i += 2; break; }
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const q = ch;
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === q) break;
			}
			continue;
		}
	}
	return found;
}
function extractRubyInterpolations(code, depth = 0) {
	if (depth > 5) return [];
	const src = String(code || "");
	const found = [];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "#") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "?" || ch === "$") {
			const rbEnd = skipRubyCharOrGlobal(src, i);
			if (rbEnd >= 0) { i = rbEnd; continue; }
		}
		if (ch === "%") {
			const pct = scanRubyPercentLiteral(src, i);
			if (pct) {
				for (const expr of pct.interps) {
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
				}
				i = pct.end;
				continue;
			}
		}
		if (ch === "/") {
			const reInterps = [];
			const reEnd = scanRubyRegexLiteral(src, i, reInterps);
			if (reEnd !== null) {
				for (const expr of reInterps) {
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
				}
				i = reEnd;
				continue;
			}
		}
		if (ch === "'") {
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === "'") break;
			}
			continue;
		}
		if (ch === '"') {
			for (i++; i < src.length; i++) {
				if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
				if (src[i] === "#" && src[i + 1] === "{") {
					const endBrace = scanBalancedRubyInterp(src, i + 1);
					const expr = src.slice(i + 2, endBrace);
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
					i = endBrace;
					continue;
				}
				if (src[i] === '"') break;
			}
		}
	}
	return found;
}
function isRubyFileOpenWriteArgs(trailingArgs, evFn) {
	if (!trailingArgs.length) return false;
	const restArgs = trailingArgs.join(",");
	if (/\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|(?:File::(?:Constants::)?)?(?:WRONLY|RDWR|CREAT|TRUNC|APPEND))\b/.test(restArgs)) return true;
	const roConstRe = /^(?:(?:::)?File::(?:Constants::)?)?(?:RDONLY|BINARY|NONBLOCK|NOCTTY|SYNC|DSYNC|RSYNC)(?:\s*\|\s*(?:(?:::)?File::(?:Constants::)?)?(?:RDONLY|BINARY|NONBLOCK|NOCTTY|SYNC|DSYNC|RSYNC))*$/;
	const roKwRe = /^(?:(?:encoding|external_encoding|internal_encoding|autoclose|binmode|textmode|newline|universal_newline|crlf_newline|cr_newline|invalid|undef|replace|fallback|xml|perm)\s*:|(?::(?:encoding|external_encoding|internal_encoding|autoclose|binmode|textmode|newline|universal_newline|crlf_newline|cr_newline|invalid|undef|replace|fallback|xml|perm)|['"](?:encoding|external_encoding|internal_encoding|autoclose|binmode|textmode|newline|universal_newline|crlf_newline|cr_newline|invalid|undef|replace|fallback|xml|perm)['"])\s*=>)/;
	const zeroIntRe = /^0(?:[xXoObB]0+|_0+)*$/;
	const anyIntRe = /^(?:0[xXoObB][0-9a-fA-F_]+|\d[\d_]*)$/;
	let posIdx = 0;
	for (let idx = 0; idx < trailingArgs.length; idx++) {
		const trimmed = trailingArgs[idx].trim();
		if (!trimmed) continue;
		const modeKwM = trimmed.match(/^(?:(?:mode|flags)\s*[:=]\s*|(?::(?:mode|flags)|['"](?:mode|flags)['"])\s*=>\s*)([\s\S]+)$/);
		if (modeKwM) {
			const val = modeKwM[1].trim();
			const unq = unquoteStr(val);
			if (unq !== null) {
				if (/[wax+c]/.test(unq)) return true;
				continue;
			}
			const evVal = evFn ? evFn(val) : null;
			if (typeof evVal === "string") {
				if (/[wax+c]/.test(evVal)) return true;
				continue;
			}
			if (roConstRe.test(val) || /^(?:true|false|null|nil)$/i.test(val) || zeroIntRe.test(val)) continue;
			return true;
		}
		if (roKwRe.test(trimmed)) continue;
		const curPos = posIdx++;
		const unq = unquoteStr(trimmed);
		if (unq !== null) {
			if (/[wax+c]/.test(unq)) return true;
			continue;
		}
		const evVal = evFn ? evFn(trimmed) : null;
		if (typeof evVal === "string") {
			if (/[wax+c]/.test(evVal)) return true;
			continue;
		}
		if (roConstRe.test(trimmed) || /^(?:true|false|null|nil)$/i.test(trimmed) || zeroIntRe.test(trimmed)) continue;
		if (curPos >= 1 && anyIntRe.test(trimmed)) continue;
		return true;
	}
	return false;
}

/** 파이썬·노드·루비·펄 코드가 쓰는 파일(상수 변수·'+' 결합·삭제/이름변경 포함). */
function scriptWrites(text, opts = {}) {
	const isJs = Boolean(opts && opts.isJs);
	const backtickExec = Boolean(opts && opts.backtickExec);
	const src = String(text || "");
	const paths = [];
	let hasUnresolvedWrite = false;
	const vars = new Map();
	const dynamicBunFileVars = new Set();
	const fsVars = new Set(["fs", "fsPromises", "promises"]);
	const fsWriteAliases = new Map();
	const recordPath = (p) => {
		if (p) paths.push(p);
		else hasUnresolvedWrite = true;
	};
	// 줄 단위/문장 단위로 앞에서 뒤로 훑어 변수 대입과 호출 시점의 값을 맞춘다.
	const stmts = splitScriptStatements(src, { isJs });
	const rubyInterps = !isJs ? extractRubyInterpolations(src) : [];
	for (const expr of rubyInterps) {
		for (const subStmt of splitScriptStatements(expr, { isJs: false })) stmts.push(subStmt);
	}
	const pyFStringExprs = !isJs ? extractPythonFStringExprs(src) : [];
	for (const expr of pyFStringExprs) {
		for (const subStmt of splitScriptStatements(expr, { isJs: false })) stmts.push(subStmt);
	}
	const jsTemplateExprs = isJs && typeof extractJsTemplateExprs === "function" ? extractJsTemplateExprs(src) : [];
	for (const expr of jsTemplateExprs) {
		for (const subStmt of splitScriptStatements(expr, { isJs: true })) stmts.push(subStmt);
	}
	for (const rawLine of stmts) {
		const line = rawLine.trim();
		if (!line || (!isJs && line.startsWith("#")) || line.startsWith("//")) continue;
		if (!isJs && (/\b(?:vars\s*\(\s*__builtins__\s*\)|__builtins__\s*\[|getattr\s*\(|__import__\s*\(|importlib\b|runpy\b|globals\s*\(\s*\)\s*\[|exec\s*\(|(?:io\.)?FileIO\b|from\s+_io\s+import\b|_io\.(?:open|FileIO)\b|open\.__call__\b|(?:os|shutil|pathlib|subprocess|io|_io|builtins)\.__dict__\s*\[|from\s+subprocess\s+import\b|from\s+(?:builtins|io|_io|codecs|os|shutil|pathlib|subprocess)\s+import\s+[^\n;#]*\bas\b|from\s+shutil\s+import\s+[^\n;#]*\b(?:rmtree|copy|copy2|copyfile|copytree|move)\b|from\s+os\s+import\s+[^\n;#]*\b(?:open|replace|remove|unlink|rename|mkdir|makedirs|chmod|chown|rmdir|link|symlink|truncate|system|popen)\b|import\s+(?:os|shutil|pathlib|subprocess|ctypes)\s+as\b)/.test(line) || /=\s*(?:\(\s*)*open\b|(?:\(\s*)+\bopen\s*(?:\)\s*)+\(/.test(line))) {
			hasUnresolvedWrite = true;
		}
		if (isJs && (/\b(?:Reflect\.(?:get|apply|construct)\s*\(|process\.getBuiltinModule\b|process\.binding\s*\(|createRequire\b|require\s*\(\s*(?:[^'"`\s)]|['"`][^'"`]*['"`]\s*(?!\)))|import\s*\(\s*(?:['"`](?:node:)?(?:fs(?:\/promises)?|child_process)['"`]|[^'"`\s)]|['"`][^'"`]*['"`]\s*(?!\))))/.test(line) || /=\s*(?:\(\s*)*require\b(?!\s*\()/.test(line))) {
			hasUnresolvedWrite = true;
		}
		const importFsM = line.match(/^import\s+(?:\*\s+as\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+from\s+["'`](?:node:)?fs(?:\/promises)?["'`]/);
		if (importFsM) fsVars.add(importFsM[1]);
		const importNamedFsM = line.match(/^import\s*\{([^}]+)\}\s*from\s+["'`](?:node:)?fs(?:\/promises)?["'`]/);
		if (importNamedFsM) {
			for (const spec of importNamedFsM[1].split(",")) {
				const m = spec.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
				if (m) {
					if (m[1] === "promises") fsVars.add(m[2] || m[1]);
					else if (!JS_FS_READONLY_METHODS.has(m[1])) fsWriteAliases.set(m[2] || m[1], m[1]);
				}
			}
		}
		const destructFsM = line.match(/^(?:(?:const|let|var|export)\s+)?\{([^}]+)\}\s*=\s*([\s\S]+)$/);
		if (destructFsM) {
			const rhs = destructFsM[2].trim();
			const isFsRhs = /(?:require|import)\s*\(\s*["'`](?:node:)?fs(?:\/promises)?["'`]\s*\)/.test(rhs) || fsVars.has(rhs.replace(/;+$/, "").trim());
			if (isFsRhs) {
				if (destructFsM[1].includes("[")) hasUnresolvedWrite = true;
				for (const spec of destructFsM[1].split(",")) {
					const m = spec.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z_][A-Za-z0-9_]*))?$/);
					if (m) {
						if (m[1] === "promises") fsVars.add(m[2] || m[1]);
						else if (!JS_FS_READONLY_METHODS.has(m[1])) fsWriteAliases.set(m[2] || m[1], m[1]);
					}
				}
			}
		}
		const assignM = line.match(/^(?:(?:const|let|var|export|my|our|local)\s+)?(\$?[A-Za-z_][A-Za-z0-9_]*)\s*(\+=|\.=|=)\s*([\s\S]+)$/);
		if (assignM && !/^=/.test(assignM[3])) {
			const varKey = assignM[1].replace(/^\$/, "");
			const rhs = assignM[3].replace(isJs ? /\s+\/\/.*$/ : /\s+(?:#|\/\/).*$/, "").trim();
			const fsPropM = rhs.match(/^(?:(?:require|import)\s*\(\s*["'`](?:node:)?fs(?:\/promises)?["'`]\s*\)|([A-Za-z_][A-Za-z0-9_]*))(?:\s*(?:\?\.)?\s*\.\s*promises)?\s*(?:\?\.)?\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*([^\]]+)\s*\])/);
			if (fsPropM && (!fsPropM[1] || fsVars.has(fsPropM[1]))) {
				const propName = fsPropM[2] || evalScriptExpr((fsPropM[3] || "").trim(), vars);
				if (propName === "promises") {
					fsVars.add(varKey);
				} else if (propName) {
					if (!JS_FS_READONLY_METHODS.has(propName)) fsWriteAliases.set(varKey, propName);
				} else {
					hasUnresolvedWrite = true;
				}
			} else if (/(?:require|import)\s*\(\s*["'`](?:node:)?fs(?:\/promises)?["'`]\s*\)/.test(rhs)) {
				fsVars.add(varKey);
			}
			const val = evalScriptExpr(rhs, vars);
			if ((assignM[2] === "+=" || assignM[2] === ".=") && val !== null && vars.has(varKey)) { vars.set(varKey, vars.get(varKey) + val); dynamicBunFileVars.delete(varKey); continue; }
			if (val !== null) { vars.set(varKey, val); dynamicBunFileVars.delete(varKey); continue; }
			vars.delete(varKey);
			if (/^Bun\.file\s*\(/.test(rhs) || dynamicBunFileVars.has(rhs)) dynamicBunFileVars.add(varKey);
			else dynamicBunFileVars.delete(varKey);
		}
		const dynFsBracketRe = /(?:((?:require|import)\s*\(\s*["'`](?:node:)?fs(?:\/promises)?["'`]\s*\))|([A-Za-z_][A-Za-z0-9_]*))(?:\s*(?:\?\.)?\s*\.\s*promises)?\s*(?:\?\.\s*)?\[\s*([^\]]+)\s*\](?:\s*\))?\s*\(/g;
		for (const dm of line.matchAll(dynFsBracketRe)) {
			const isReqFs = Boolean(dm[1]);
			const recv = dm[2] || "";
			if (!isReqFs && !fsVars.has(recv)) continue;
			const keyExpr = dm[3].trim();
			if (/^(?:"[A-Za-z_][A-Za-z0-9_]*"|'[A-Za-z_][A-Za-z0-9_]*'|`[A-Za-z_][A-Za-z0-9_]*`)$/.test(keyExpr)) continue;
			const resolvedKey = evalScriptExpr(keyExpr, vars);
			if (!resolvedKey || !JS_FS_READONLY_METHODS.has(resolvedKey)) {
				hasUnresolvedWrite = true;
			}
		}
		const calls = [];
		for (let i = 0; i < line.length; i++) {
			const c = line[i];
			if (!isJs && (c === "?" || c === "$")) {
				const rbEnd = skipRubyCharOrGlobal(line, i);
				if (rbEnd >= 0) { i = rbEnd; continue; }
			}
			if (!isJs && c === "%") {
				const pct = scanRubyPercentLiteral(line, i);
				if (pct) { i = pct.end; continue; }
			}
			if (!isJs && c === "/") {
				const reEnd = scanRubyRegexLiteral(line, i);
				if (reEnd !== null) { i = reEnd; continue; }
			}
			if (isJs && c === "/" && typeof scanJsRegexLiteral === "function") {
				const reEnd = scanJsRegexLiteral(line, i, line.slice(0, i));
				if (reEnd >= 0) { i = reEnd; continue; }
			}
			if (!isJs && (c === "'" || c === '"')) {
				const isT = line.slice(i, i + 3) === c.repeat(3);
				let p = i;
				while (p > 0 && /[rRbBuUfF]/.test(line[p - 1]) && i - p < 2) p--;
				const pf = (p === 0 || !/[A-Za-z0-9_]/.test(line[p - 1])) ? line.slice(p, i) : "";
				if ((isT || /[fF]/.test(pf)) && typeof scanPyStringEnd === "function") {
					i = scanPyStringEnd(line, i).end - 1;
					continue;
				}
			}
			if (isJs && c === "`" && typeof scanJsTemplateLiteralEnd === "function") {
				i = scanJsTemplateLiteralEnd(line, i);
				continue;
			}
			if (c === "'" || c === '"' || c === "`") {
				const q = c; i++;
				while (i < line.length && line[i] !== q) { if (line[i] === "\\") i++; i++; }
				continue;
			}
			const sub = line.slice(i);
			const hm = (i === 0 || !/[A-Za-z0-9_:.]/.test(line[i - 1]))
				? sub.match(/^((?:::)?[A-Za-z_][A-Za-z0-9_]*(?:\s*(?:\??\.|::)\s*[A-Za-z_][A-Za-z0-9_]*|\s*(?:\?\.\s*)?\[\s*(?:"[A-Za-z_][A-Za-z0-9_]*"|'[A-Za-z_][A-Za-z0-9_]*'|`[A-Za-z_][A-Za-z0-9_]*`)\s*\])*)\s*\(/)
				: null;
			const bm = !hm && (c === "[" || c === "." || (c === "?" && line[i + 1] === ".")) && /[)\]]$/.test(line.slice(0, i).trimEnd())
				? sub.match(/^((?:(?:\?\.\s*)?\[\s*(?:"[A-Za-z_][A-Za-z0-9_]*"|'[A-Za-z_][A-Za-z0-9_]*'|`[A-Za-z_][A-Za-z0-9_]*`)\s*\]|\s*\??\.\s*[A-Za-z_][A-Za-z0-9_]*)+)\s*\(/)
				: null;
			const m = hm || bm;
			if (!m) continue;
			const normalizedFn = m[1]
				.replace(/^::/, "")
				.replace(/\s*(?:\?\.\s*)?\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]/g, ".$1")
				.replace(/\s*(?:\??\.|::)\s*/g, ".")
				.replace(/^\./, "");
			const open = i + m[0].length - 1;
			let depth = 1, j = open + 1, iq = null;
			for (; j < line.length && depth > 0; j++) {
				const ch = line[j];
				if (iq) {
					if (iq.length === 3) {
						if (ch === "\\" && j + 1 < line.length) { j++; continue; }
						if (line.slice(j, j + 3) === iq) { j += 2; iq = null; }
						continue;
					}
					if (ch === "\\") j++; else if (ch === iq) iq = null; continue;
				}
				if (!isJs && (ch === "?" || ch === "$")) {
					const rbEnd = skipRubyCharOrGlobal(line, j);
					if (rbEnd >= 0) { j = rbEnd; continue; }
				}
				if (isJs && ch === "/" && typeof scanJsRegexLiteral === "function") {
					const reEnd = scanJsRegexLiteral(line, j, line.slice(0, j));
					if (reEnd >= 0) { j = reEnd; continue; }
				}
				if (!isJs && (ch === "'" || ch === '"')) {
					const isT = line.slice(j, j + 3) === ch.repeat(3);
					let p = j;
					while (p > 0 && /[rRbBuUfF]/.test(line[p - 1]) && j - p < 2) p--;
					const pf = (p === 0 || !/[A-Za-z0-9_]/.test(line[p - 1])) ? line.slice(p, j) : "";
					if ((isT || /[fF]/.test(pf)) && typeof scanPyStringEnd === "function") {
						j = scanPyStringEnd(line, j).end - 1;
						continue;
					}
					if (isT) { iq = ch.repeat(3); j += 2; continue; }
				}
				if (ch === "'" || ch === '"' || ch === "`") { iq = ch; continue; }
				if (ch === "(") depth++;
				else if (ch === ")") depth--;
			}
			if (depth === 0) calls.push({ fn: normalizedFn, argsStr: line.slice(open + 1, j - 1), end: j });
		}
		for (const call of calls) {
			const args = splitTopLevel(call.argsStr, ",");
			const tailFn = fsWriteAliases.get(call.fn) || call.fn.split(".").pop();
			const ev = (idx) => args[idx] ? evalScriptExpr(args[idx], vars) : null;
			const evMode = (idx) => {
				if (!args[idx]) return "";
				const m = args[idx].replace(/^(?:mode|flags)\s*=\s*/, "");
				return unquoteStr(m.trim()) || "";
			};
			if (call.fn === "open") {
				const modeKw = args.slice(1).find((a) => /^mode\s*=/.test(a.trim()));
				const modeArg = modeKw
					? modeKw.replace(/^mode\s*=\s*/, "").trim()
					: (args[1] && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(args[1].trim()) ? args[1].trim() : null);
				const evalMode = modeArg !== null ? evalScriptExpr(modeArg, vars) : "";
				const mode = evalMode || "";
				if (/[wax+]/.test(mode) && !/^(?:>>|>|\+>>|\+>|\+<)/.test(mode)) { recordPath(ev(0)); }
				else if (modeArg !== null && evalMode === null && !/^-?\d+$/.test(modeArg)) { recordPath(ev(0)); }
				else if (args[1]) {
					const pm = unquoteStr(args[1].trim());
					if (pm && /^(?:>>|>|\+>>|\+>|\+<)(?::[A-Za-z0-9_()\-]+)*$/.test(pm) && args[2]) { recordPath(ev(2)); }
					else if (pm && /^(?:>>|>|\+>>|\+>|\+<)/.test(pm)) recordPath(pm.replace(/^(?:>>|>|\+>>|\+>|\+<)\s*/, "").trim());
				}
			} else if (call.fn === "Bun.file") {
				const p = ev(0);
				const rest = line.slice(call.end);
				if (/^\s*(?:\)\s*)*\.\s*(?:writer|delete|unlink)\s*\(/.test(rest)) {
					recordPath(p);
				}
			} else if (call.fn === "Path" || call.fn === "pathlib.Path" || call.fn === "Pathname" || call.fn === "Pathname.new") {
				const p = ev(0);
				const rest = line.slice(call.end);
				const pm = rest.match(/^\s*(?:\)\s*)*\.\s*(write_text|write_bytes|write|binwrite|unlink|delete|rmdir|touch|open|rename|replace|symlink_to|hardlink_to|make_symlink|make_link|chmod|mkdir|mkpath|rmtree)\s*\(([^)]*)\)/);
				if (pm) {
					if (pm[1] === "open") {
						if (/[wax+]/.test(pm[2])) recordPath(p);
					} else if (pm[1] === "rename" || pm[1] === "replace" || pm[1] === "symlink_to" || pm[1] === "hardlink_to" || pm[1] === "make_symlink" || pm[1] === "make_link") {
						recordPath(p);
						recordPath(evalScriptExpr(splitTopLevel(pm[2], ",")[0] || "", vars));
					} else recordPath(p);
				}
			} else if (tailFn === "SplFileInfo") {
				const p = ev(0);
				const rest = line.slice(call.end);
				const ofm = rest.match(/^\s*(?:\)\s*)*->\s*openFile\s*\(([^)]*)\)/);
				if (ofm) {
					const ofArgs = splitTopLevel(ofm[1], ",");
					const modeStr = ofArgs[0] ? (unquoteStr(ofArgs[0].trim()) || "") : "";
					const isWriteMode = /[wax+c]/.test(modeStr);
					const dynWriteMode = ofArgs.length >= 1 && ofArgs[0].trim() && !modeStr && !/^(?:true|false|null|\d+)$/i.test(ofArgs[0].trim());
					if (isWriteMode || dynWriteMode) recordPath(p);
				}
			} else if (/^([A-Za-z_][A-Za-z0-9_]*)\.(write_text|write_bytes|write|binwrite|unlink|rmdir|touch|open|rename|replace|symlink_to|hardlink_to|make_symlink|make_link|chmod|mkdir|mkpath|rmtree|writer|delete)$/.test(call.fn) && (vars.has(call.fn.split(".")[0]) || dynamicBunFileVars.has(call.fn.split(".")[0]))) {
				const [obj, meth] = call.fn.split(".");
				if (dynamicBunFileVars.has(obj)) {
					if (/^(?:writer|delete|unlink)$/.test(meth)) recordPath(null);
				} else {
					const p = vars.get(obj);
					if (meth === "open") { if (/[wax+]/.test(evMode(0))) recordPath(p); }
					else if (meth === "rename" || meth === "replace" || meth === "symlink_to" || meth === "hardlink_to") { recordPath(p); recordPath(ev(0)); }
					else recordPath(p);
				}
			} else if (call.fn === "Bun.write" || tailFn === "createSync" || (tailFn === "create" && (!call.fn.includes(".") || /^(?:fs|promises|Deno)\./.test(call.fn) || call.fn.endsWith(".promises.create")))) {
				recordPath(ev(0));
			} else if (tailFn === "openSync" || tailFn === "fopen" || tailFn === "SplFileObject" || (tailFn === "open" && call.fn.includes(".")) || call.fn === "File.new") {
				const isRubyFileOpen = call.fn === "File.open" || call.fn === "File.new";
				if (isRubyFileOpen) {
					if (isRubyFileOpenWriteArgs(args.slice(1), (expr) => evalScriptExpr(expr, vars))) {
						recordPath(ev(0));
					}
				} else {
					const restArgs = args.slice(1).join(",");
					const evModeArg = args.length >= 2 ? ev(1) : null;
					const modeStr = args.slice(1).map((a) => unquoteStr(a.replace(/^(?:mode|flags)\s*[:=]\s*/, "").trim()) || "").find(Boolean) || (typeof evModeArg === "string" ? evModeArg : "");
					const knownFsOpen = tailFn === "openSync" || tailFn === "fopen" || tailFn === "SplFileObject" || /^(?:os|fs|promises|File|Deno)\./.test(call.fn) || call.fn.endsWith(".promises.open");
					const isWriteMode = knownFsOpen
						? /[wax+c]/.test(modeStr)
						: (/^[rwbtxa+]+$/i.test(modeStr) && /[wax+]/i.test(modeStr));
					const arg1Trim = args.length >= 2 ? args[1].trim() : "";
					const dynWriteMode = (tailFn === "SplFileObject" || tailFn === "fopen") && args.length >= 2 && !modeStr && !/^(?:true|false|null|nil|\d+)$/i.test(arg1Trim);
					if (isWriteMode || dynWriteMode || /\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|(?:File::(?:Constants::)?)?(?:WRONLY|RDWR|CREAT|TRUNC|APPEND))\b/.test(restArgs) || /\b(?:write|create|createNew|append|truncate)\s*:\s*true\b/.test(restArgs)) {
						recordPath(ev(0));
					}
				}
			} else if (/^FileUtils\.(?:rm(?:_[rf]+|tree)?|remove(?:_dir|_entry(?:_secure)?|_file)?|rmdir|mkdir(?:_p)?|mkpath|makedirs|touch)$/.test(call.fn)) {
				recordPath(ev(0));
			} else if (/^FileUtils\.(?:mv|move|ln(?:_sf?)?|link|symlink)$/.test(call.fn)) {
				recordPath(ev(0));
				recordPath(ev(1));
			} else if (/^FileUtils\.(?:cp(?:_r)?|copy(?:_entry|_file|_stream)?|install)$/.test(call.fn)) {
				recordPath(ev(1));
			} else if (/^FileUtils\.chmod(?:_R)?$/.test(call.fn)) {
				recordPath(args.length >= 2 ? ev(1) : ev(0));
			} else if (/^FileUtils\.chown(?:_R)?$/.test(call.fn)) {
				recordPath(args.length >= 3 ? ev(2) : null);
			} else if (/^(?:os\.)?(?:remove|unlink|rmdir|mkdir|makedirs|truncate|chmod|chown|chgrp|lchown)$/.test(call.fn) || call.fn === "shutil.rmtree" || /^(?:file_put_contents|touch|writeFileSync|writeFile|writeTextFileSync|writeTextFile|appendFileSync|appendFile|createWriteStream|rmSync|rm|removeSync|remove|rmdirSync|rmdir|unlinkSync|unlink|mkdirSync|mkdir|truncateSync|truncate|chmodSync|chmod|chownSync|chown)$/.test(tailFn)) {
				if (call.fn === "open" || call.fn === "Path") continue;
				if (/^(?:rm|remove|unlink|rmdir|mkdir|truncate|chmod|chown|open)$/.test(tailFn) && call.fn.includes(".") && !/^(?:os|fs|promises|File|FileUtils|Deno)\./.test(call.fn) && !call.fn.endsWith(`.promises.${tailFn}`)) {
					if (!/\.promises\./.test(call.fn)) continue;
				}
				if (/^(?:unlink|chmod|chown)$/.test(tailFn) && !call.fn.includes(".") && args[0] && /^(?:0|['"]?[0-7])/.test(args[0].trim())) {
					for (let k = 1; k < args.length; k++) recordPath(ev(k));
					continue;
				}
				recordPath(ev(0));
			} else if (/^(?:os\.(?:rename|replace|link|symlink)|shutil\.move)$/.test(call.fn) || /^(?:renameSync|rename|linkSync|link|symlinkSync|symlink)$/.test(tailFn)) {
				recordPath(ev(0));
				recordPath(ev(1));
			} else if (/^shutil\.(?:copy|copy2|copyfile|copytree)$/.test(call.fn) || call.fn === "IO.copy_stream" || /^(?:copyFileSync|copyFile|cpSync|cp|move_uploaded_file)$/.test(tailFn) || (!isJs && call.fn === "copy")) {
				recordPath(ev(1));
			} else if (!isJs && /^(?:pcntl_exec|system|spawn|exec|shell_exec|passthru|proc_open|popen|readpipe|IO\.popen|PTY\.spawn|Open3\.(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)|Kernel\.(?:spawn|system|exec)|Process\.spawn)$/.test(call.fn)) {
				if (call.fn === "pcntl_exec") {
					if (ev(0) === null || (args.length >= 2 && !/^\s*(?:\[|array\s*\()/i.test(args[1])) || /(?<!\\)\$[A-Za-z_{]/.test(args.join(","))) {
						hasUnresolvedWrite = true;
					}
				} else if (!args.length || args.some((a, idx) => ev(idx) === null || /(?<!\\)\$[A-Za-z_{]|#[{@$]/.test(a || ""))) {
					hasUnresolvedWrite = true;
				}
			} else if (call.fn === "File.write" || call.fn === "File.binwrite" || call.fn === "IO.write" || call.fn === "IO.binwrite" || call.fn === "File.delete" || call.fn === "File.unlink") {
				for (let k = 0; k < args.length; k++) {
					if ((call.fn === "File.write" || call.fn === "File.binwrite" || call.fn === "IO.write" || call.fn === "IO.binwrite") && k > 0) break;
					recordPath(ev(k));
				}
			} else if (call.fn === "File.rename") {
				recordPath(ev(0));
				recordPath(ev(1));
			} else if ((call.fn === "fileinput.input" || call.fn === "fileinput.FileInput" || call.fn === "FileInput") && /\binplace\s*=\s*(?:True|1)\b/.test(call.argsStr)) {
				const filesKw = args.find((a) => /^files\s*=/.test(a.trim()));
				const targetExpr = filesKw ? filesKw.replace(/^files\s*=\s*/, "").trim() : (args[0] && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(args[0].trim()) ? args[0].trim() : null);
				const resolved = targetExpr ? evalScriptExpr(targetExpr, vars) : null;
				if (resolved) paths.push(resolved);
				else hasUnresolvedWrite = true;
			} else if (isJs && (call.fn === "Function" || /\.Function$/.test(call.fn))) {
				hasUnresolvedWrite = true;
			}
			void evMode;
		}
		for (const m of line.matchAll(/(\$[A-Za-z_][A-Za-z0-9_]*)\s*->\s*openFile\s*\(([^)]*)\)/g)) {
			const ofArgs = splitTopLevel(m[2], ",");
			const modeStr = ofArgs[0] ? (unquoteStr(ofArgs[0].trim()) || "") : "";
			const isWriteMode = /[wax+c]/.test(modeStr);
			const dynWriteMode = ofArgs.length >= 1 && ofArgs[0].trim() && !modeStr && !/^(?:true|false|null|\d+)$/i.test(ofArgs[0].trim());
			if (isWriteMode || dynWriteMode) {
				const v = vars.get(m[1].slice(1));
				recordPath(v || null);
			}
		}
		for (const m of line.matchAll(/\bIO::File\s*->\s*new\s*\(([^)]*)\)/g)) {
			const ioArgs = splitTopLevel(m[1], ",");
			const a0 = ioArgs[0] ? evalScriptExpr(ioArgs[0], vars) : null;
			const a1 = ioArgs[1] ? (unquoteStr(ioArgs[1].trim()) || "") : "";
			if (a0 && /^(?:>>|>|\+>>|\+>|\+<)/.test(a0)) {
				recordPath(a0.replace(/^(?:>>|>|\+>>|\+>|\+<)\s*/, "").trim() || null);
			} else if (a1 && (/[wax+]/.test(a1) || /^(?:>>|>|\+>>|\+>|\+<)/.test(a1) || /\b(?:O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND)\b/.test(ioArgs.slice(1).join(",")))) {
				recordPath(a0);
			} else if (!a0) {
				recordPath(null);
			}
		}
		for (const m of line.matchAll(/\bopen\s+(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*(["'])(?:>>|>|\+>>|\+>|\+<)(?::[A-Za-z0-9_()\-]+)*\1\s*,\s*(["'])(.*?)\2/g)) {
			if (m[2] === '"' && /(?<!\\)\$[A-Za-z_{]/.test(m[3])) hasUnresolvedWrite = true;
			else if (m[3].trim()) paths.push(m[3].trim());
		}
		for (const m of line.matchAll(/\bopen\s+(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*(["'])(?:>>|>|\+>>|\+>|\+<)(?::[A-Za-z0-9_()\-]+)*\1\s*,\s*(\$[A-Za-z_][A-Za-z0-9_]*)/g)) {
			const v = vars.get(m[2].slice(1));
			recordPath(v || null);
		}
		for (const m of line.matchAll(/\bopen\s*(?:\(\s*)?(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*\$[A-Za-z_][A-Za-z0-9_]*\s*,\s*(["'])(.*?)\1/g)) {
			if (m[2].trim()) paths.push(m[2].trim());
		}
		for (const m of line.matchAll(/\bopen\s*(?:\(\s*)?(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*\$[A-Za-z_][A-Za-z0-9_]*\s*,\s*(\$[A-Za-z_][A-Za-z0-9_]*)/g)) {
			const v = vars.get(m[1].slice(1));
			recordPath(v || null);
		}
		for (const m of line.matchAll(/\bopen\s*(?:\([^)]*\)|(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+))\s*,\s*(["'])(?:>>|>|\+>>|\+>|\+<)\s*(.*?)\1(?!\s*,)/g)) {
			if (m[2].trim()) paths.push(m[2].trim());
		}
		if (/\bsysopen\b/.test(line)) {
			let sysMatched = false;
			for (const m of line.matchAll(/\bsysopen\s*(?:\(\s*)?(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*(["'])(.*?)\1/g)) {
				if (m[2].trim()) { paths.push(m[2].trim()); sysMatched = true; }
			}
			for (const m of line.matchAll(/\bsysopen\s*(?:\(\s*)?(?:(?:my|our|local)\s*)?(?:\(\s*[\$@%\w]+\s*\)|[\$@%\w]+)\s*,\s*(\$[A-Za-z_][A-Za-z0-9_]*)/g)) {
				const v = vars.get(m[1].slice(1));
				recordPath(v || null);
				sysMatched = true;
			}
			if (!sysMatched) hasUnresolvedWrite = true;
		}
		const isInsideQuote = (str, pos) => {
			for (let ci = 0; ci < pos && ci < str.length; ci++) {
				const ch = str[ci];
				if (!isJs && (ch === "?" || ch === "$")) {
					const rbEnd = skipRubyCharOrGlobal(str, ci);
					if (rbEnd >= 0) {
						if (pos <= rbEnd) return true;
						ci = rbEnd;
						continue;
					}
				}
				if (!isJs && ch === "%") {
					const pct = scanRubyPercentLiteral(str, ci);
					if (pct) {
						if (pos <= pct.end) return true;
						ci = pct.end;
						continue;
					}
				}
				if (!isJs && ch === "/") {
					const reEnd = scanRubyRegexLiteral(str, ci);
					if (reEnd !== null) {
						if (pos <= reEnd) return true;
						ci = reEnd;
						continue;
					}
				}
				if (ch === "'" || ch === '"') {
					const q = ch;
					for (ci++; ci < str.length; ci++) {
						if (str[ci] === "\\" && ci + 1 < str.length) { ci++; continue; }
						if (str[ci] === q) break;
					}
					if (ci >= pos) return true;
				}
			}
			return false;
		};
		const scanUnparenTail = (str, startPos) => {
			let q = "";
			let endP = startPos;
			for (; endP < str.length; endP++) {
				const ch = str[endP];
				if (q) {
					if (ch === "\\" && endP + 1 < str.length) { endP++; continue; }
					if (ch === q) q = "";
					continue;
				}
				if (!isJs && (ch === "?" || ch === "$")) {
					const rbEnd = skipRubyCharOrGlobal(str, endP);
					if (rbEnd >= 0) { endP = rbEnd; continue; }
				}
				if (ch === "'" || ch === '"') { q = ch; continue; }
				if (ch === "\n" || ch === "\r" || ch === ";" || ch === "#") break;
			}
			let tail = str.slice(startPos, endP);
			let mq = "";
			for (let mi = 0; mi < tail.length; mi++) {
				const mc = tail[mi];
				if (mq) {
					if (mc === "\\" && mi + 1 < tail.length) { mi++; continue; }
					if (mc === mq) mq = "";
					continue;
				}
				if (!isJs && (mc === "?" || mc === "$")) {
					const rbEnd = skipRubyCharOrGlobal(tail, mi);
					if (rbEnd >= 0) { mi = rbEnd; continue; }
				}
				if (mc === "'" || mc === '"') { mq = mc; continue; }
				if (/\s/.test(mc) && /^\s+(?:if|unless|while|until|rescue)\b/.test(tail.slice(mi))) {
					tail = tail.slice(0, mi);
					break;
				}
			}
			return tail;
		};
		for (const fm of line.matchAll(/(?:(?:::)|\b)FileUtils(?:\.|::)(rm(?:_[rf]+|tree)?|remove(?:_dir|_entry(?:_secure)?|_file)?|rmdir|mv|move|cp(?:_r)?|copy(?:_entry|_file|_stream)?|install|ln(?:_sf?)?|symlink|link|mkdir(?:_p)?|mkpath|makedirs|touch|chmod(?:_R)?|chown(?:_R)?)[ \t]+(?!\()/g)) {
			if (isInsideQuote(line, fm.index)) continue;
			const meth = fm[1];
			const fArgs = splitTopLevel(scanUnparenTail(line, fm.index + fm[0].length), ",");
			const fev = (idx) => fArgs[idx] ? evalScriptExpr(fArgs[idx], vars) : null;
			if (/^(?:mv|move|ln(?:_sf?)?|link|symlink)$/.test(meth)) { recordPath(fev(0)); recordPath(fev(1)); }
			else if (/^(?:cp(?:_r)?|copy(?:_entry|_file|_stream)?|install)$/.test(meth)) { recordPath(fev(1)); }
			else if (/^chmod(?:_R)?$/.test(meth)) { recordPath(fArgs.length >= 2 ? fev(1) : fev(0)); }
			else if (/^chown(?:_R)?$/.test(meth)) { recordPath(fArgs.length >= 3 ? fev(2) : null); }
			else { recordPath(fev(0)); }
		}
		for (const fm of line.matchAll(/(?:(?:::)|\b)(File|IO)(?:\.|::)(write|binwrite|open|new|delete|unlink|rename|truncate|chmod|chown|copy_stream|popen)[ \t]+(?!\()/g)) {
			if (isInsideQuote(line, fm.index)) continue;
			const recv = fm[1];
			const meth = fm[2];
			const rawArgs = scanUnparenTail(line, fm.index + fm[0].length).replace(/\s+(?:do\b|\{).*$/, "").trim();
			const fArgs = splitTopLevel(rawArgs, ",");
			const fev = (idx) => fArgs[idx] ? evalScriptExpr(fArgs[idx], vars) : null;
			if (recv === "File" && (meth === "write" || meth === "binwrite" || meth === "truncate")) {
				recordPath(fev(0));
			} else if (recv === "File" && (meth === "delete" || meth === "unlink")) {
				for (let k = 0; k < fArgs.length; k++) recordPath(fev(k));
			} else if (recv === "File" && meth === "rename") {
				recordPath(fev(0));
				recordPath(fev(1));
			} else if (recv === "File" && meth === "chmod") {
				if (fArgs.length >= 2) {
					for (let k = 1; k < fArgs.length; k++) recordPath(fev(k));
				} else {
					recordPath(fev(0));
				}
			} else if (recv === "File" && meth === "chown") {
				if (fArgs.length >= 3) {
					for (let k = 2; k < fArgs.length; k++) recordPath(fev(k));
				} else {
					recordPath(null);
				}
			} else if (recv === "File" && (meth === "open" || meth === "new")) {
				if (isRubyFileOpenWriteArgs(fArgs.slice(1), (expr) => evalScriptExpr(expr, vars))) {
					recordPath(fev(0));
				}
			} else if (recv === "IO" && (meth === "write" || meth === "binwrite")) {
				recordPath(fev(0));
			} else if (recv === "IO" && meth === "copy_stream") {
				recordPath(fev(1));
			} else if (recv === "IO" && meth === "popen" && !isJs) {
				hasUnresolvedWrite = true;
			}
		}
		if (!isJs) {
			for (const em of line.matchAll(/(?:(?:^|[\s;|&({])(?:system|spawn|exec|readpipe)|(?:(?:::)|\b)(?:Open3(?:\.|::)(?:capture2|capture2e|capture3|popen2|popen2e|popen3|pipeline\w*)|Kernel(?:\.|::)(?:spawn|system|exec)|(?:Process|PTY)(?:\.|::)spawn))[ \t]+(?!\()(?=\S)/g)) {
				if (isInsideQuote(line, em.index)) continue;
				const uTail = scanUnparenTail(line, em.index + em[0].length).trim();
				const uArgs = splitTopLevel(uTail, ",");
				if (!uArgs.length || uArgs.some((a) => evalScriptExpr(a, vars) === null || /(?<!\\)\$[A-Za-z_{]|#[{@$]/.test(a || ""))) {
					hasUnresolvedWrite = true;
				}
			}
		}
	}
	const backtickSources = backtickExec ? [src, ...rubyInterps] : [];
	for (const bSrc of backtickSources) {
		if (!bSrc.includes("`") && !bSrc.includes("%x") && !/\bqx\b/.test(bSrc)) continue;
		for (let bi = 0; bi < bSrc.length; bi++) {
			const bc = bSrc[bi];
			if (bc === "#") {
				while (bi + 1 < bSrc.length && bSrc[bi + 1] !== "\n" && bSrc[bi + 1] !== "\r") bi++;
				continue;
			}
			if (bc === "%" && bSrc[bi + 1] !== "x") {
				const pct = scanRubyPercentLiteral(bSrc, bi);
				if (pct) { bi = pct.end; continue; }
			}
			if (bc === "/") {
				const reEnd = scanRubyRegexLiteral(bSrc, bi);
				if (reEnd !== null) { bi = reEnd; continue; }
			}
			if (bc === "'" || bc === '"') {
				const q = bc;
				for (bi++; bi < bSrc.length; bi++) {
					if (bSrc[bi] === "\\" && bi + 1 < bSrc.length) { bi++; continue; }
					if (bSrc[bi] === q) break;
				}
				continue;
			}
			if (bc === "`") {
				let body = "";
				for (bi++; bi < bSrc.length; bi++) {
					if (bSrc[bi] === "\\" && bi + 1 < bSrc.length) { body += bSrc[++bi]; continue; }
					if (bSrc[bi] === "`") break;
					body += bSrc[bi];
				}
				if (body && /(?<!\\)\$[A-Za-z_{]|#[{@$]/.test(body)) hasUnresolvedWrite = true;
				continue;
			}
			if ((bc === "%" && bSrc[bi + 1] === "x" && (bi === 0 || !/[\w$]/.test(bSrc[bi - 1]))) || (bc === "q" && bSrc[bi + 1] === "x" && (bi === 0 || !/[\w$]/.test(bSrc[bi - 1])))) {
				let p = bi + 2;
				if (bc === "q") { while (p < bSrc.length && /\s/.test(bSrc[p])) p++; }
				if (bc === "q" && bSrc[p] === "=" && bSrc[p + 1] === ">") continue;
				const open = bSrc[p];
				const pairs = { "(": ")", "{": "}", "[": "]", "<": ">" };
				if (open && (pairs[open] || /[^\w\s\\]/.test(open))) {
					const close = pairs[open] || open;
					let d = 1;
					let body = "";
					for (bi = p + 1; bi < bSrc.length; bi++) {
						if (bSrc[bi] === "\\" && bi + 1 < bSrc.length) { body += bSrc[++bi]; continue; }
						if (pairs[open] && bSrc[bi] === open) { d++; body += bSrc[bi]; continue; }
						if (bSrc[bi] === close) { if (--d === 0) break; body += bSrc[bi]; continue; }
						body += bSrc[bi];
					}
					if (/(?<!\\)\$[A-Za-z_{]|#[{@$]/.test(body)) hasUnresolvedWrite = true;
				}
			}
		}
	}
	if (!isJs && /\bfileinput\.(?:input|FileInput)\s*\([\s\S]*?\binplace\s*=\s*(?:True|1)\b/.test(src) && !paths.length) {
		hasUnresolvedWrite = true;
	}
	if (isJs && /(?:\bnew\s+)?(?:globalThis\s*\.\s*)?\bFunction\s*\(/.test(src)) {
		hasUnresolvedWrite = true;
	}
	return { paths, hasUnresolvedWrite };
}

function extractAwkProgramWrites(argv, readScriptBody) {
	const paths = [];
	let hasUnresolvedWrite = false;
	const programs = [];
	const args = argv.slice(1);
	let hasFileFlag = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") {
			if (!hasFileFlag && args[i + 1]) programs.push(args[i + 1]);
			break;
		}
		if (a === "-f" || a === "--file") {
			hasFileFlag = true;
			if (args[i + 1]) {
				const body = readScriptBody(args[++i]);
				if (body !== null) programs.push(body);
				else hasUnresolvedWrite = true;
			}
			continue;
		}
		if (a.startsWith("--file=")) {
			hasFileFlag = true;
			const body = readScriptBody(a.slice("--file=".length));
			if (body !== null) programs.push(body);
			else hasUnresolvedWrite = true;
			continue;
		}
		if (/^-f.+$/.test(a)) {
			hasFileFlag = true;
			const body = readScriptBody(a.slice(2));
			if (body !== null) programs.push(body);
			else hasUnresolvedWrite = true;
			continue;
		}
		if (/^(?:-i|--include|-l|--load|-v|-F|--assign|--field-separator|-e|--source)$/.test(a)) {
			if ((a === "-e" || a === "--source") && args[i + 1]) {
				hasFileFlag = true;
				programs.push(args[++i]);
			} else {
				i++;
			}
			continue;
		}
		if (a.startsWith("--source=")) {
			hasFileFlag = true;
			programs.push(a.slice("--source=".length));
			continue;
		}
		if (a.startsWith("-")) continue;
		if (!hasFileFlag && programs.length === 0) {
			programs.push(a);
			break;
		}
	}
	for (const prog of programs) {
		for (const m of String(prog).matchAll(/\b(?:print|printf)\b[^;\n}]*?>>?\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([A-Za-z_][A-Za-z0-9_]*))/g)) {
			if (m[1] !== undefined) paths.push(m[1]);
			else if (m[2] !== undefined) paths.push(m[2]);
			else hasUnresolvedWrite = true;
		}
	}
	return { paths, hasUnresolvedWrite };
}

const nonFlags = (argv, from = 1, valueOpts = null) => {
	const o = []; let end = false;
	for (let i = from; i < argv.length; i++) {
		const a = argv[i];
		if (!end && a === "--") { end = true; continue; }
		if (!end && valueOpts && valueOpts.has(a)) { i++; continue; }
		if (end || !a.startsWith("-")) o.push(a);
	}
	return o;
};

const MUTATOR_HEADS = new Set(["rm", "truncate", "shred", "unlink", "mv", "cp", "tee", "touch", "mkdir", "chmod", "chown", "chgrp", "patch", "dd"]);
const AWK_HEADS = new Set(["awk", "gawk", "mawk", "nawk"]);

function isAwkInplaceArgv(argv) {
	const args = argv.slice(1);
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") break;
		if ((a === "-i" || a === "--include") && /^inplace(?:$|\.)/i.test(args[i + 1] || "")) return true;
		if (/^--include=inplace(?:$|\.)/i.test(a)) return true;
		if (/^-iinplace(?:$|\.)/i.test(a)) return true;
		if (a === "-l" || a === "--load" || a.startsWith("--load=") || /^-l.+/.test(a)) return true;
	}
	return false;
}

function isMutatingArgv(argv) {
	const head = path.basename(argv[0] || "");
	if (MUTATOR_HEADS.has(head)) return true;
	if ((head === "sed" || /^(?:perl|ruby)(?:\d+(?:\.\d+)*)?$/i.test(head)) && argv.slice(1).some((a) => /^(--in-place(=.*)?|-[A-Za-z]*i.*)$/.test(a))) return true;
	if (AWK_HEADS.has(head) && isAwkInplaceArgv(argv)) return true;
	return false;
}

function localShellScript(argv, dir, resolveFn) {
	const head = path.basename(argv[0] || "");
	let candidate = null;
	if (SHELLS.test(head) || head === "." || head === "source") {
		if (argv.slice(1).some((a) => a === "-c" || a === "-s")) return null;
		const pos = nonFlags(argv, 1, new Set(["-o", "+o"]));
		if (pos.length) candidate = resolveFn(pos[0]);
	} else if ((argv[0] || "").includes("/") && !/^\/(?:bin|usr\/bin|sbin|usr\/sbin)\//.test(argv[0])) {
		candidate = resolveFn(argv[0]);
	}
	if (!candidate) return null;
	try {
		const st = fs.statSync(candidate);
		if (!st.isFile() || st.size > 1 << 20) return null;
		const buf = fs.readFileSync(candidate);
		if (buf.subarray(0, 512).includes(0)) return null;
		const text = buf.toString("utf8");
		if (SHELLS.test(head) || head === "." || head === "source" || /\.(?:ba)?sh$/.test(candidate) || SHEBANG_SHELL_RE.test(text)) return { file: candidate, text };
	} catch {}
	return null;
}

function upstreamPathsFrom(allClauses, idx, command) {
	if (!allClauses || idx <= 0) return { known: false, paths: [] };
	const prev = allClauses[idx - 1];
	const pargv = prev && prev.argv ? prev.argv : [];
	const phead = path.basename(pargv[0] || "");
	const pdir = prev ? prev.dir : process.cwd();
	const absPrev = (w) => resolvePathWord(w, pdir, command, prev.dirKnown) || (path.isAbsolute(w) ? w : prev.dirKnown === false ? null : path.resolve(pdir, w));
	if (phead === "find") {
		const roots = [];
		for (let i = 1; i < pargv.length; i++) {
			const a = pargv[i];
			if (a.startsWith("-") || a === "!" || a === "(") break;
			const r = absPrev(a); if (r) roots.push(r);
		}
		return { known: true, paths: roots.length ? roots : [pdir] };
	}
	if (phead === "echo" || phead === "printf" || phead === "ls") {
		const skip = phead === "ls" ? new Set(["-w", "--width", "-T", "--tabsize", "-I", "--ignore", "--hide", "--color", "--time-style"]) : null;
		const args = nonFlags(pargv, phead === "printf" ? 2 : 1, skip);
		const paths = args.map(absPrev).filter(Boolean);
		if (paths.length) return { known: true, paths };
	}
	return { known: false, paths: [] };
}

function isNodeTestFlagBeforeScript(argv) {
	const head = path.basename(argv[0] || "").toLowerCase();
	if (!/^(?:node(?:\d+(?:\.\d+)*)?|nodejs)$/i.test(head)) return false;
	const nodeValFlags = new Set([
		"-r", "--require", "--import", "--loader", "--experimental-loader", "--preload",
		"-e", "--eval", "-p", "--print", "-C", "--conditions",
		"--test-name-pattern", "--test-reporter", "--test-reporter-destination",
		"--test-shard", "--test-concurrency", "--test-timeout",
		"--env-file", "--env-file-if-exists", "--input-type",
		"--diagnostic-dir", "--cpu-prof-dir", "--heap-prof-dir",
		"--max-http-header-size", "--redirect-warnings", "--title", "--unhandled-rejections",
	]);
	let hasTest = false;
	for (let i = 1; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") break;
		if (a === "--test" || a.startsWith("--test=")) { hasTest = true; continue; }
		if (/^(?:-r|--require|--import|--loader|--experimental-loader|--preload|-e|--eval|-p|--print)(?:=|$)/.test(a)) {
			return false;
		}
		if (nodeValFlags.has(a)) { i++; continue; }
		if (a.startsWith("-")) continue;
		break;
	}
	return hasTest;
}

function hasEarlierClauseWrite(allClauses, clauseIdx, command) {
	if (!Array.isArray(allClauses) || clauseIdx <= 0) return false;
	for (let p = 0; p < clauseIdx; p++) {
		const prev = allClauses[p];
		if (!prev) continue;
		const pargv = prev.argv || [];
		const phead = path.basename(pargv[0] || "");
		const pheredocs = prev.heredocs || (prev.clause && prev.clause.heredocs);
		const wp = writtenPaths(pargv, prev.dir, command, prev.dirKnown, pheredocs, new Map(), prev.redirDir ?? prev.dir, prev.redirDirKnown ?? prev.dirKnown);
		if (wp.length > 0) return true;
		if (Array.isArray(prev.wrapperOutputs) && prev.wrapperOutputs.some((w) => w && w !== "/dev/null")) return true;
		if (isMutatingArgv(pargv) || phead === "tee" || phead === "dd" || phead === "curl" || phead === "wget" || /^py(?:thon|py)?(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(phead) || /^(?:node(?:\d+(?:\.\d+)*)?|nodejs)$/i.test(phead)) return true;
	}
	return false;
}

function clauseTargets(clause, command, depth = 0, seenScripts = new Set(), allClauses = null, clauseIdx = 0, baseCwd = null, lead = null) {
	const argv = clause.argv || [];
	const head = path.basename(argv[0] || "");
	const dir = clause.dir;
	const failClosedPath = dir || baseCwd;
	const pushFailClosed = () => {
		if (dir) t.push({ path: dir, wholeWorktreeRemove: false, unresolvedMutation: true });
		if (baseCwd && baseCwd !== dir) t.push({ path: baseCwd, wholeWorktreeRemove: false, unresolvedMutation: true });
	};
	const isPipedXargs = Boolean(clause.piped || (Array.isArray(clause.clause) && path.basename(clause.clause[0] || "") === "xargs"));
	const abs = (w) => resolvePathWord(w, dir, command, clause.dirKnown) || (path.isAbsolute(w) ? w : clause.dirKnown === false ? null : path.resolve(dir, w));
	const t = [];
	if (clause.opaque) {
		pushFailClosed();
	}
	const add = (w, wholeWorktreeRemove = false) => {
		if (!w || (isPipedXargs && /\{\}/.test(w))) return;
		if (/(?<!\\)\$[A-Za-z_{]/.test(String(w))) { pushFailClosed(); return; }
		const a = abs(w);
		if (a) t.push({ path: a, wholeWorktreeRemove });
		else pushFailClosed();
	};
	const redirDir = clause.redirDir ?? dir;
	const redirDirKnown = clause.redirDirKnown ?? clause.dirKnown;
	const heredocs = clause.heredocs || (clause.clause && clause.clause.heredocs);
	for (const [p] of writtenPaths(argv, dir, command, clause.dirKnown, heredocs, new Map(), redirDir, redirDirKnown)) t.push({ path: p, wholeWorktreeRemove: false });
	for (let i = 0; i < argv.length; i++) {
		if (Array.isArray(argv.redirOpQuoted) && argv.redirOpQuoted[i]) continue;
		const tok = String(argv[i] || "");
		if (/^(?:\d*>>|\d*>[|&]?|\d*<>|\d*&>>?)$/.test(tok) && argv[i + 1]) {
			const next = String(argv[i + 1]);
			const isDupOp = /^\d*>&$/.test(tok);
			if (isDupOp && /^(?:\d+-?|-)$/.test(next)) continue;
			if (next !== "/dev/null" && !/^&(?:\d+-?|-)$/.test(next) && (/[$`]/.test(next) || (redirDirKnown === false && !path.isAbsolute(next)))) pushFailClosed();
		} else {
			const gm = tok.match(/^(\d*>>|\d*>[|&]?|\d*<>|\d*&>>?)(.+)$/);
			if (gm) {
				const op = gm[1];
				const rest = gm[2];
				const isDupOp = /^\d*>&$/.test(op);
				if (isDupOp && /^(?:\d+-?|-)$/.test(rest)) continue;
				if (!isDupOp && /^&(?:\d+-?|-)$/.test(rest)) continue;
				if (rest && rest !== "/dev/null" && (/[$`]/.test(rest) || (redirDirKnown === false && !path.isAbsolute(rest)))) pushFailClosed();
			}
		}
	}
	if (Array.isArray(clause.wrapperOutputs)) {
		for (const w of clause.wrapperOutputs) {
			if (w && w !== "/dev/null") add(w);
		}
	}
	if (head === "rm" || head === "rmdir") {
		const dd = argv.indexOf("--");
		const flags = (dd >= 0 ? argv.slice(1, dd) : argv.slice(1)).filter((a) => a.startsWith("-"));
		const rec = head === "rmdir" || flags.some((f) => f === "--recursive" || (/^-[A-Za-z]+$/.test(f) && (f.includes("r") || f.includes("R"))));
		nonFlags(argv).forEach((w) => add(w, rec));
	}
	if (head === "shred" || head === "unlink") nonFlags(argv).forEach((w) => add(w));
	if (head === "truncate") nonFlags(argv, 1, new Set(["-s", "--size", "-r", "--reference", "-o", "--io-blocks"])).forEach((w) => add(w));
	if (head === "touch") nonFlags(argv, 1, new Set(["-r", "--reference", "-d", "--date", "-t", "--time"])).forEach((w) => add(w));
	if (head === "mkdir") nonFlags(argv, 1, new Set(["-m", "--mode", "-Z", "--context"])).forEach((w) => add(w));
	if (head === "chmod" || head === "chown" || head === "chgrp") {
		let ref = false, end = false, skipMode = false;
		const modeFlags = new Set(["-R", "--recursive", "-v", "--verbose", "-f", "--silent", "--quiet", "-c", "--changes", "--no-dereference", "-h", "-H", "-L", "-P", "--preserve-root", "--no-preserve-root"]);
		for (let i = 1; i < argv.length; i++) {
			const a = argv[i];
			if (!end && a === "--") { end = true; continue; }
			if (!end && (a === "--reference" || a === "--from")) { ref = true; i++; continue; }
			if (!end && (a.startsWith("--reference=") || a.startsWith("--from="))) { ref = true; continue; }
			if (!end && modeFlags.has(a)) continue;
			if (!end && head === "chmod" && /^-[rwxXstugo]+$/.test(a)) { skipMode = true; continue; }
			if (!end && a.startsWith("-") && !skipMode) continue;
			if (!ref && !skipMode) { skipMode = true; continue; }
			add(a);
		}
	}
	if (head === "curl") {
		let outDir = dir, remoteName = false, explicit = false, url = null;
		for (let i = 1; i < argv.length; i++) {
			const a = argv[i];
			if ((a === "-o" || a === "--output" || /^-[A-Za-z]*o$/.test(a)) && argv[i + 1]) { add(argv[++i]); explicit = true; continue; }
			if (a.startsWith("--output=")) { add(a.slice("--output=".length)); explicit = true; continue; }
			const om = a.match(/^-[A-Za-z]*o(.+)$/);
			if (om) { add(om[1]); explicit = true; continue; }
			if ((a === "--output-dir") && argv[i + 1]) { outDir = abs(argv[++i]) || outDir; continue; }
			if (a.startsWith("--output-dir=")) { outDir = abs(a.slice("--output-dir=".length)) || outDir; continue; }
			if (a === "-O" || a === "--remote-name" || a === "--remote-name-all" || /^-[A-Za-z]*O[A-Za-z]*$/.test(a)) { remoteName = true; continue; }
			if (!a.startsWith("-") && /^https?:\/\//i.test(a)) url = a;
		}
		if (remoteName && !explicit) {
			const base = url ? path.posix.basename(url.split("?")[0]) : "";
			t.push({ path: base ? path.resolve(outDir, base) : outDir, wholeWorktreeRemove: false });
		}
	}
	if (head === "wget") {
		let outDir = dir, explicit = false, spider = false, url = null;
		for (let i = 1; i < argv.length; i++) {
			const a = argv[i];
			if (a === "--spider") { spider = true; continue; }
			if (/^-[A-Za-z]*O-$/.test(a)) { explicit = true; continue; }
			if ((a === "-O" || a === "--output-document") && argv[i + 1]) {
				const dest = argv[++i]; explicit = true;
				if (dest !== "-") add(dest);
				continue;
			}
			if (a.startsWith("--output-document=")) {
				const dest = a.slice("--output-document=".length); explicit = true;
				if (dest !== "-") add(dest);
				continue;
			}
			if (/^-[A-Za-z]*O.+/.test(a)) {
				const dest = a.slice(a.indexOf("O") + 1); explicit = true;
				if (dest !== "-") add(dest);
				continue;
			}
			if ((a === "-P" || a === "--directory-prefix") && argv[i + 1]) { outDir = abs(argv[++i]) || outDir; add(outDir); explicit = true; continue; }
			if (a.startsWith("--directory-prefix=")) { outDir = abs(a.slice("--directory-prefix=".length)) || outDir; add(outDir); explicit = true; continue; }
			if (!a.startsWith("-") && /^https?:\/\//i.test(a)) url = a;
		}
		if (!spider && !explicit && url) {
			const base = path.posix.basename(url.split("?")[0]);
			t.push({ path: base ? path.resolve(outDir, base) : outDir, wholeWorktreeRemove: false });
		}
	}
	if (head === "mv") {
		nonFlags(argv, 1, new Set(["-S", "--suffix"])).forEach((w) => add(w));
		for (const td of parseGnuTargetDirectoryArgs(argv.slice(1), true).targetDirs) add(td);
	}
	if (head === "cp" || head === "ln" || head === "install") {
		let targetDir = null;
		for (let i = 1; i < argv.length; i++) {
			if ((argv[i] === "-t" || argv[i] === "--target-directory") && argv[i + 1]) targetDir = argv[++i];
			else if (argv[i].startsWith("--target-directory=")) targetDir = argv[i].slice("--target-directory=".length);
		}
		if (targetDir) add(targetDir, true);
		else {
			const pos = nonFlags(argv, 1, new Set(["-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group"]));
			if (pos.length >= 2) add(pos[pos.length - 1]);
		}
	}
	if (head === "sed" || /^(?:perl|ruby)(?:\d+(?:\.\d+)*)?$/i.test(head) || AWK_HEADS.has(head)) {
		const isAwk = AWK_HEADS.has(head);
		const inplace = isAwk ? isAwkInplaceArgv(argv) : argv.slice(1).some((a) => /^(--in-place(=.*)?|-[A-Za-z]*i.*)$/.test(a));
		if (inplace) {
			const hasScriptFlag = argv.slice(1).some((a) => /^(-e|-f|--expression|--file|-E|--exec|--source)$/.test(a) || /^-[A-Za-z]*[ef]$/.test(a) || /^-[efE].+/.test(a) || a.startsWith("--file=") || a.startsWith("--exec=") || a.startsWith("--source=") || a.startsWith("--expression="));
			const skipArgs = new Set();
			argv.forEach((a, i) => {
				if (/^(-e|-f|--expression|--file|-E|--exec|--source|-pe|-ne)$/.test(a) && argv[i + 1]) skipArgs.add(i + 1);
				if (isAwk && /^(-i|--include|-l|--load|-v|-F|--assign|--field-separator)$/.test(a) && argv[i + 1]) skipArgs.add(i + 1);
			});
			const pos = argv.map((a, i) => [a, i]).slice(1).filter(([a, i]) => !a.startsWith("-") && !skipArgs.has(i)).map(([a]) => a);
			(hasScriptFlag || /^(?:perl|ruby)(?:\d+(?:\.\d+)*)?$/i.test(head) ? pos : pos.slice(1)).forEach((w) => add(w));
		}
	}
	if (head === "patch") {
		let d = dir;
		argv.forEach((a, i) => { if (a === "-d" && argv[i + 1]) d = path.resolve(d, argv[i + 1]); else if (/^-d.+/.test(a)) d = path.resolve(d, a.slice(2)); });
		t.push({ path: d, wholeWorktreeRemove: false });
	}
	if (head === "rsync") { const p = nonFlags(argv); if (p.length >= 2) add(p[p.length - 1]); }
	if (head === "dd") argv.forEach((a) => { if (a.startsWith("of=")) add(a.slice(3)); });
	if (head === "tar" && argv.slice(1).some((a) => /^-?[A-Za-z]*x/.test(a) || a === "--extract")) {
		let d = dir; argv.forEach((a, i) => { if ((a === "-C" || a === "--directory") && argv[i + 1]) d = abs(argv[i + 1]) || d; });
		t.push({ path: d, wholeWorktreeRemove: false });
	}
	if (head === "git") {
		const gdir = gitClauseDirectory(clause);
		let sub = null, subIdx = -1;
		for (let i = 1; i < argv.length; i++) {
			if (/^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(argv[i])) { i++; continue; }
			if (/^(?:-C.+|--git-dir=|--work-tree=|--namespace=|--exec-path=|--config-env=)/.test(argv[i])) continue;
			if (argv[i].startsWith("-")) continue;
			sub = argv[i]; subIdx = i; break;
		}
		const resetWrite = argv.includes("--hard") || argv.includes("--merge") || argv.includes("--keep") || argv.includes("--");
		if (sub && (GIT_WRITES.has(sub) || (sub === "reset" && resetWrite))) t.push({ path: gdir, wholeWorktreeRemove: false });
		if (sub === "stash") {
			const stashSub = argv.slice(subIdx + 1).find((a) => !a.startsWith("-")) || "push";
			if (stashSub !== "list" && stashSub !== "show") t.push({ path: gdir, wholeWorktreeRemove: false });
		}
		if (sub === "commit") {
			const longVal = new Set(["--message", "--file", "--reuse-message", "--reedit-message", "--template", "--author", "--date", "--cleanup", "--fixup", "--squash", "--trailer", "--pathspec-from-file"]);
			let afterDd = false, commitAll = false;
			const pathspecs = [];
			for (let k = subIdx + 1; k < argv.length; k++) {
				const a = argv[k];
				if (!afterDd && a === "--") { afterDd = true; continue; }
				if (afterDd) { pathspecs.push(a); continue; }
				if (a === "--all") { commitAll = true; break; }
				if (a.startsWith("--")) { if (!a.includes("=") && longVal.has(a)) k++; continue; }
				if (a.startsWith("-") && a.length > 1) {
					let consumesNext = false;
					for (let ci = 1; ci < a.length; ci++) {
						const ch = a[ci];
						if (ch === "a") { commitAll = true; break; }
						if ("mFCctuS".includes(ch)) { if (ci === a.length - 1 && "mFCct".includes(ch)) consumesNext = true; break; }
					}
					if (commitAll) break;
					if (consumesNext) k++;
					continue;
				}
				pathspecs.push(a);
			}
			if (commitAll) t.push({ path: gdir, wholeWorktreeRemove: false });
			for (const p of pathspecs) t.push({ path: path.resolve(gdir, p), wholeWorktreeRemove: false });
		}
		if (sub === "worktree" && argv[subIdx + 1] === "remove") {
			for (const w of nonFlags(argv, subIdx + 2)) {
				const wp = abs(w);
				if (wp) t.push({ path: wp, wholeWorktreeRemove: true });
			}
		}
		if (sub === "apply" || sub === "am") for (const f of nonFlags(argv, subIdx + 1)) { try { const text = fs.readFileSync(path.resolve(gdir, f), "utf8"); for (const p of text.split(/\r?\n/)) { const m = p.match(/^\+\+\+ (?:b\/)?([^\t]+)/) || p.match(/^diff --git a\/\S+ b\/(\S+)/); if (m && m[1] !== "/dev/null") t.push({ path: path.resolve(gdir, m[1]), wholeWorktreeRemove: false }); } } catch {} }
	}
	if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
		let pkgDir = dir, sub = null;
		const valOpts = new Set(["-C", "--dir", "--prefix", "--filter", "-F", "--workspace", "-w", "--cwd"]);
		for (let i = 1; i < argv.length; i++) {
			const a = argv[i];
			if ((a === "-C" || a === "--dir" || a === "--prefix" || a === "--cwd") && argv[i + 1]) { pkgDir = abs(argv[++i]) || pkgDir; continue; }
			if (a.startsWith("--prefix=") || a.startsWith("--cwd=")) { pkgDir = abs(a.slice(a.indexOf("=") + 1)) || pkgDir; continue; }
			if (valOpts.has(a)) { i++; continue; }
			if (a.startsWith("-")) continue;
			sub = a; break;
		}
		if (sub && PKG_WRITES.has(sub)) t.push({ path: pkgDir, wholeWorktreeRemove: false });
	}
	if (head === "find") {
		const roots = [];
		let i = 1;
		for (; i < argv.length; i++) {
			const a = argv[i];
			if (a.startsWith("-") || a === "!" || a === "(") break;
			const r = abs(a); if (r) roots.push(r);
		}
		const effRoots = roots.length ? roots : [dir];
		for (; i < argv.length; i++) {
			const a = argv[i];
			if (a === "-delete") {
				for (const r of effRoots) t.push({ path: r, wholeWorktreeRemove: true });
			} else if (a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir") {
				const inner = [];
				for (i++; i < argv.length; i++) {
					if (argv[i] === ";" || argv[i] === "+") break;
					if (argv[i] !== "{}") inner.push(argv[i]);
				}
				if (inner.length) {
					t.push(...clauseTargets({ ...clause, argv: inner }, command, depth + 1, seenScripts, null, 0, null, lead));
					if (isMutatingArgv(inner)) for (const r of effRoots) t.push({ path: r, wholeWorktreeRemove: false });
				}
			}
		}
	}
	if (head === "xargs") {
		const xargsVal = new Set(["-I", "-L", "-l", "-n", "-P", "-s", "-d", "-E", "-e", "-a", "--arg-file", "--delimiter", "--eof", "--max-args", "--max-lines", "--max-procs", "--max-chars", "--process-slot-var"]);
		let k = 1;
		for (; k < argv.length; k++) {
			const a = argv[k];
			if (a === "--") { k++; break; }
			if (xargsVal.has(a)) { k++; continue; }
			if (a.startsWith("-")) continue;
			break;
		}
		const inner = argv.slice(k).filter((x) => !/\{\}/.test(x));
		if (inner.length) {
			const innerT = clauseTargets({ ...clause, argv: inner }, command, depth + 1, seenScripts, null, 0, null, lead);
			t.push(...innerT);
			if (isMutatingArgv(inner)) {
				const up = upstreamPathsFrom(allClauses, clauseIdx, command);
				if (up.known) for (const p of up.paths) t.push({ path: p, wholeWorktreeRemove: false });
				else if (!innerT.length) t.push({ path: dir, wholeWorktreeRemove: false });
			}
		}
	}
	const readScriptFile = (fileSpec, baseDir = dir, extraDirs = []) => {
		if (!fileSpec) return null;
		let spec = String(fileSpec);
		if (spec.startsWith("file://")) {
			try { spec = new URL(spec).pathname; } catch { /* fall through */ }
		}
		if (spec.startsWith("~/") || spec.startsWith("~\\")) {
			spec = path.join(os.homedir(), spec.slice(2));
		}
		const dirs = [baseDir, ...(Array.isArray(extraDirs) ? extraDirs.map((d) => path.resolve(baseDir, d)) : [])];
		for (const curDir of dirs) {
			const base = path.resolve(curDir, spec);
			const candidates = [
				base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.ts`, `${base}.rb`,
				path.join(base, "index.js"), path.join(base, "index.cjs"), path.join(base, "index.mjs"), path.join(base, "index.ts"),
			];
			for (const f of candidates) {
				try {
					const st = fs.statSync(f);
					if (st.isFile() && st.size < 1 << 20) return { resolved: f, body: fs.readFileSync(f, "utf8") };
				} catch {}
			}
		}
		return null;
	};
	const readScriptBody = (fileSpec) => {
		const loaded = readScriptFile(fileSpec, dir);
		return loaded ? loaded.body : null;
	};
	const inspectJsWithImports = (source, baseDir, visited = new Set(), modDepth = 0) => {
		if (modDepth > 5) { pushFailClosed(); return; }
		const sw = scriptWrites(source, { isJs: true });
		for (const w of sw.paths) add(w);
		if (sw.hasUnresolvedWrite) pushFailClosed();
		const relSpecs = new Set();
		const cleaned = typeof stripScriptComments === "function"
			? stripScriptComments(source, { stripJsComments: true })
			: String(source || "").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, "");
		if (/\bcreateRequire\b/.test(cleaned)) pushFailClosed();
		for (const m of cleaned.matchAll(/\brequire\s*\(\s*(['"`])(\.\.?\/[^'"`\r\n]+)\1\s*\)/g)) relSpecs.add(m[2]);
		for (const m of cleaned.matchAll(/\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?(['"`])(\.\.?\/[^'"`\r\n]+)\1/g)) relSpecs.add(m[2]);
		for (const m of cleaned.matchAll(/\bimport\s*\(\s*(['"`])(\.\.?\/[^'"`\r\n]+)\1\s*\)/g)) relSpecs.add(m[2]);
		for (const rel of relSpecs) {
			const loaded = readScriptFile(rel, baseDir);
			if (!loaded) { pushFailClosed(); continue; }
			if (visited.has(loaded.resolved)) continue;
			visited.add(loaded.resolved);
			inspectJsWithImports(loaded.body, path.dirname(loaded.resolved), visited, modDepth + 1);
		}
	};
	if (AWK_HEADS.has(head)) {
		const awkW = extractAwkProgramWrites(argv, readScriptBody);
		for (const w of awkW.paths) add(w);
		if (awkW.hasUnresolvedWrite) pushFailClosed();
	}
	const effectiveInterpHeredocs = Array.isArray(clause.pipedStdinBodies) && clause.pipedStdinBodies.length
		? [...(heredocs || []), ...clause.pipedStdinBodies]
		: heredocs;
	const interp = interpreterProgram(argv, effectiveInterpHeredocs);
	if (interp) {
		if (interp.ps) {
			let psBody = interp.text || "";
			let psMissingFile = false;
			if (interp.file) {
				const loaded = readScriptBody(interp.file);
				if (loaded === null) psMissingFile = true;
				else psBody = loaded;
			}
			if (interp.opaque || psMissingFile || /\[[^\]\s]+\]::|\b(?:set-content|add-content|out-file|remove-item|clear-content|new-item|move-item|copy-item|rename-item|tee-object|invoke-expression|invoke-command|start-process)\b|(?:^|[\s;|&({])(?:ri|clc|sc|ac|ni|cpi|mi|rni|del|rm|erase|rd|rmdir|iex|icm|tee)(?=$|[\s;|&)}])|(?<![=-])>>?(?!\s*&)|(?:^|[\s;|&({])(?:&|\.)\s*(?:\(|["'$])/i.test(psBody)) {
				pushFailClosed();
			}
		} else {
		const isJsInterp = !interp.py && /^(?:node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|tsx|ts-node(?:-esm)?)$/i.test(head);
		const visitedJs = new Set();
		const pyModCandidates = (dotted, includeMain = false) => {
			const parts = String(dotted || "").split(".").filter(Boolean);
			const list = [];
			let acc = "";
			for (const part of parts) {
				acc = acc ? `${acc}/${part}` : part;
				list.push(`./${acc}.py`, `./${acc}/__init__.py`);
			}
			if (includeMain && acc) list.push(`./${acc}/__main__.py`);
			return list;
		};
		const pyPathDirs = [];
		for (const entry of Array.isArray(clause.assigns) ? clause.assigns : []) {
			const eq = String(entry || "").indexOf("=");
			if (eq <= 0) continue;
			const rawKey = String(entry).slice(0, eq);
			const key = rawKey.endsWith("+") ? rawKey.slice(0, -1) : rawKey;
			if (key !== "PYTHONPATH") continue;
			const val = String(entry).slice(eq + 1);
			for (const seg of val.split(path.delimiter)) {
				const trimmed = seg.trim();
				if (trimmed && !trimmed.includes("$")) {
					pyPathDirs.push(path.resolve(dir, trimmed));
				}
			}
		}
		const inspectPyWithImports = (source, baseDir, visited, modDepth = 0) => {
			if (modDepth > 5) { pushFailClosed(); return; }
			const sw = scriptWrites(source, { isJs: false });
			for (const w of sw.paths) add(w);
			if (sw.hasUnresolvedWrite) pushFailClosed();
			const relSpecs = new Set();
			const absSpecs = new Set();
			const cleaned = String(source || "").replace(/#[^\r\n]*/g, "");
			const addChain = (set, prefix, dotted) => {
				const parts = dotted.split(".").filter(Boolean);
				let acc = "";
				for (const part of parts) {
					acc = acc ? `${acc}/${part}` : part;
					set.add(`${prefix}${acc}.py`);
					set.add(`${prefix}${acc}/__init__.py`);
				}
			};
			for (const m of cleaned.matchAll(/(?:^|[;\r\n:])\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+(\([^)]+\)|[^\r\n;]+)/gm)) {
				const dots = m[1].length;
				const prefix = dots === 1 ? "./" : "../".repeat(dots - 1);
				const baseMod = m[2] || "";
				if (baseMod) addChain(relSpecs, prefix, baseMod);
				for (const item of m[3].replace(/[()]/g, "").split(",")) {
					const nm = item.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/);
					if (!nm) continue;
					addChain(relSpecs, prefix, baseMod ? `${baseMod}.${nm[1]}` : nm[1]);
				}
			}
			for (const m of cleaned.matchAll(/(?:^|[;\r\n:])\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(\([^)]+\)|[^\r\n;]+)/gm)) {
				const baseMod = m[1];
				addChain(absSpecs, "./", baseMod);
				for (const item of m[2].replace(/[()]/g, "").split(",")) {
					const nm = item.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)/);
					if (!nm) continue;
					addChain(absSpecs, "./", `${baseMod}.${nm[1]}`);
				}
			}
			for (const m of cleaned.matchAll(/(?:^|[;\r\n:])\s*import\s+([^\r\n;]+)/gm)) {
				for (const item of m[1].split(",")) {
					const nm = item.trim().match(/^([A-Za-z_][A-Za-z0-9_.]*)/);
					if (nm) addChain(absSpecs, "./", nm[1]);
				}
			}
			const tryInspect = (spec, searchDir) => {
				const loaded = readScriptFile(spec, searchDir);
				if (!loaded || visited.has(loaded.resolved)) return;
				visited.add(loaded.resolved);
				inspectPyWithImports(loaded.body, path.dirname(loaded.resolved), visited, modDepth + 1);
			};
			for (const spec of relSpecs) tryInspect(spec, baseDir);
			for (const spec of absSpecs) {
				tryInspect(spec, baseDir);
				if (dir && dir !== baseDir) tryInspect(spec, dir);
				for (const pdir of pyPathDirs) {
					if (pdir !== baseDir && pdir !== dir) tryInspect(spec, pdir);
				}
			}
		};
		const inspectBody = (body, baseDir) => {
			if (isJsInterp) {
				inspectJsWithImports(body, baseDir, visitedJs, 0);
			} else if (interp.py) {
				inspectPyWithImports(body, baseDir, visitedJs, 0);
			} else {
				const sw = scriptWrites(body, { isJs: false, backtickExec: /^(?:php|ruby|perl)(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head) });
				for (const w of sw.paths) add(w);
				if (sw.hasUnresolvedWrite) pushFailClosed();
			}
		};
		if (interp.py && interp.pyModule) {
			const modRoots = [dir, ...pyPathDirs.filter((p) => p !== dir)];
			for (const spec of pyModCandidates(interp.pyModule, true)) {
				for (const root of modRoots) {
					const loaded = readScriptFile(spec, root);
					if (!loaded || visitedJs.has(loaded.resolved)) continue;
					visitedJs.add(loaded.resolved);
					inspectPyWithImports(loaded.body, path.dirname(loaded.resolved), visitedJs, 0);
				}
			}
		}
		const interpFiles = Array.isArray(interp.files) && interp.files.length
			? interp.files
			: (interp.file ? [interp.file] : []);
		if (interpFiles.length) {
			for (const fileSpec of interpFiles) {
				const loaded = readScriptFile(fileSpec, dir);
				const isTrustedMissing =
					/(?:^|[\\/])scripts[\\/]worker-runner[\\/]spawn-worker\.mjs$/.test(fileSpec)
					|| (/(?:^|[\\/])scripts[\\/]lead-guard-exception\.mjs$/.test(fileSpec) && argv.includes("status"))
					|| (isJsInterp && isNodeTestFlagBeforeScript(argv) && !hasEarlierClauseWrite(allClauses, clauseIdx, command));
				if (!loaded) {
					if (!isTrustedMissing) pushFailClosed();
				} else if (lead && guard.isAllowedScript(loaded.resolved, lead)) {
					visitedJs.add(loaded.resolved);
				} else {
					visitedJs.add(loaded.resolved);
					inspectBody(loaded.body, path.dirname(loaded.resolved));
				}
			}
		} else if (interp.text) {
			inspectBody(interp.text, dir);
		}
		const envPreloadsForInterp = extractEnvPreloads(clause.assigns);
		for (const preload of interp.preloads || []) {
			if (preload.text !== undefined) {
				inspectBody(preload.text, dir);
			} else if (preload.file) {
				const preloadIncDirs = preload.ruby
					? [...(preload.includeDirs || []), ...(envPreloadsForInterp.rubyLibDirs || [])]
					: preload.includeDirs;
				const loaded = readScriptFile(preload.file, dir, preloadIncDirs);
				if (loaded) {
					visitedJs.add(loaded.resolved);
					inspectBody(loaded.body, path.dirname(loaded.resolved));
				} else if (!(preload.ruby && typeof isRubyStdlibPreload === "function" && isRubyStdlibPreload(preload.file, preloadIncDirs, dir))) {
					pushFailClosed();
				}
			}
		}
		}
	}
	const envPreloads = extractEnvPreloads(clause.assigns);
	if (envPreloads.preloads.length || envPreloads.unresolved) {
		const cliRubyIncDirs = [];
		if (/^ruby(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(head)) {
			for (let k = 1; k < argv.length; k++) {
				const a = argv[k];
				if (a === "--") break;
				if (a === "-I" || a === "--include") {
					if (k + 1 < argv.length) cliRubyIncDirs.push(...String(argv[++k]).split(path.delimiter).map((s) => s.trim()).filter(Boolean));
				} else if (a.startsWith("--include=")) {
					cliRubyIncDirs.push(...a.slice("--include=".length).split(path.delimiter).map((s) => s.trim()).filter(Boolean));
				} else {
					const shortInc = a.match(/^-(?!-)[A-Za-z0-9]*I(.+)$/);
					if (shortInc) cliRubyIncDirs.push(...shortInc[1].split(path.delimiter).map((s) => s.trim()).filter(Boolean));
				}
			}
		}
		for (const preload of envPreloads.preloads) {
			if (preload.text !== undefined) {
				const psw = scriptWrites(preload.text);
				for (const w of psw.paths) add(w);
				if (psw.hasUnresolvedWrite) pushFailClosed();
			} else if (preload.file) {
				const preloadIncDirs = preload.ruby
					? [...(preload.includeDirs || []), ...(envPreloads.rubyLibDirs || []), ...cliRubyIncDirs]
					: preload.includeDirs;
				const loaded = readScriptFile(preload.file, dir, preloadIncDirs);
				if (loaded) {
					const psw = scriptWrites(loaded.body);
					for (const w of psw.paths) add(w);
					if (psw.hasUnresolvedWrite) pushFailClosed();
				} else if (!(preload.ruby && typeof isRubyStdlibPreload === "function" && isRubyStdlibPreload(preload.file, preloadIncDirs, dir))) {
					pushFailClosed();
				}
			}
		}
		if (envPreloads.unresolved) {
			pushFailClosed();
		}
	}
	if (isPipedXargs && isMutatingArgv(argv)) {
		const up = upstreamPathsFrom(allClauses, clauseIdx, command);
		const recRm = head === "rm" && argv.some((f) => /^--recursive$|^-[A-Za-z]*[rR]/.test(f));
		if (up.known) {
			for (const p of up.paths) t.push({ path: p, wholeWorktreeRemove: recRm });
		} else if (!t.length) {
			t.push({ path: dir, wholeWorktreeRemove: false });
		}
	}
	if (depth < 3) {
		const sh = localShellScript(argv, dir, abs);
		if (sh && !seenScripts.has(sh.file) && !(lead && guard.isAllowedScript(sh.file, lead))) {
			const nextSeen = new Set(seenScripts);
			nextSeen.add(sh.file);
			for (const sc of effectiveCommands(sh.text, dir)) {
				t.push(...clauseTargets(sc, sh.text, depth + 1, nextSeen, null, 0, failClosedPath, lead));
			}
		}
	}
	return t;
}

function main() {
	let data = {};
	try { data = JSON.parse(fs.readFileSync(0, "utf8") || "{}"); } catch { return; }
	const tool = data.tool_name;
	const isShell = isShellTool(tool);
	if (!isShell && !isFileMutationTool(tool) && !/^(multiedit)$/i.test(String(tool).split(/[.:/]/).pop())) return;
	const input = data.tool_input || {};
	const baseHookCwd = typeof data.cwd === "string" && data.cwd ? data.cwd : process.cwd();
	const rawWorkdir = typeof input.workdir === "string" && input.workdir.trim() ? input.workdir.trim() : "";
	const effectiveCwd = rawWorkdir ? path.resolve(baseHookCwd, rawWorkdir) : baseHookCwd;
	if (isShell) {
		const rawCmd = String(input.command || input.cmd || "");
		const detachedHit = checkDetachedWorkerCommand(rawCmd, { cwd: effectiveCwd, env: process.env });
		if (detachedHit) {
			const leadCheck = guard.leadSession(data);
			if (leadCheck.lead) {
				block(detachedHit.reason, { role: leadCheck.role, session_id: data.session_id, tool, rule: "detached-worker", command: rawCmd.slice(0, 300) });
			}
			process.stdout.write(JSON.stringify({ decision: "block", reason: detachedHit.reason }));
			process.exit(0);
		}
	}
	const lead = guard.leadSession(data);
	if (!lead.lead) return;
	const { approverLabel } = guard.guardMeta(lead);
	const cwd = effectiveCwd;
	const targets = [];
	let command = "";
	if (isShell) {
		command = String(input.command || input.cmd || "");
		const clauses = effectiveCommands(command, cwd);
		for (let i = 0; i < clauses.length; i++) {
			const clause = clauses[i];
			if ((clause.argv || []).some((a) => /lead-guard-exception/.test(a)) && !(clause.argv || []).includes("status")) {
				block(`[3층 쓰기 막기] 긴급 예외 기록은 ${approverLabel} 허락으로 외부에서 엽니다. 3층은 열거나 닫을 수 없습니다.`, { role: lead.role, session_id: data.session_id, tool, rule: "self:exception-script", command: command.slice(0, 300) });
			}
			targets.push(...clauseTargets(clause, command, 0, new Set(), clauses, i, cwd, lead));
		}
	} else {
		const PATH_KEYS = ["file_path", "filePath", "path", "target_file", "filepath", "file", "filename", "notebook_path"];
		for (const key of PATH_KEYS) {
			const p = input[key];
			if (typeof p === "string" && p.trim()) targets.push({ path: path.resolve(cwd, p.trim()), wholeWorktreeRemove: false });
		}
		if (Array.isArray(input.edits)) {
			for (const item of input.edits) {
				if (!item || typeof item !== "object") continue;
				for (const key of PATH_KEYS) {
					const ep = item[key];
					if (typeof ep === "string" && ep.trim()) targets.push({ path: path.resolve(cwd, ep.trim()), wholeWorktreeRemove: false });
				}
			}
		}
		for (const patchField of [input.input, input.patch, input.patchText, input.diff, input.command, input.patch_text]) {
			for (const q of patchPaths(patchField)) targets.push({ path: path.resolve(cwd, q), wholeWorktreeRemove: false });
		}
	}
	for (const target of targets) {
		if (target.unresolvedMutation) {
			block(`[3층 쓰기 막기] 대상 경로를 확정할 수 없는 쓰기/스크립트 명령은 차단합니다 (${target.path || cwd}). 허용된 경로에 명시적으로 쓰거나 워커에 위임하세요.`, { role: lead.role, session_id: data.session_id, tool, rule: "unresolved-mutation", target: target.path || cwd });
		}
		const r = guard.classify(target.path, lead, target.wholeWorktreeRemove ? { wholeWorktreeRemove: true } : undefined);
		if (r.ok && r.exception) guard.audit({ event: "exception-used", exception_id: r.exception, role: lead.role, session_id: data.session_id, tool, target: target.path });
		if (!r.ok) block(guideMessage(target.path, r.rule, lead), { role: lead.role, session_id: data.session_id, tool, rule: r.rule, target: target.path });
	}
}

if (require.main === module) {
	try { main(); } catch (e) { try { guard.audit({ event: "guard-error", error: String(e && e.message || e).slice(0, 200) }); } catch {} }
}

function extractShellTargets(command, cwd = process.cwd()) {
	const clauses = effectiveCommands(String(command || ""), cwd);
	const targets = [];
	for (let i = 0; i < clauses.length; i++) {
		targets.push(...clauseTargets(clauses[i], String(command || ""), 0, new Set(), clauses, i, cwd));
	}
	return targets;
}

module.exports = { guideMessage, clauseTargets, extractShellTargets };
