"use strict";

// An unquoted newline ends a clause like ";" does, a backslash-newline joins lines, and heredoc
// bodies are text rather than commands (2026-09-25 harness audit, design review round 10 hole 1:
// a deploy or agent run on the second line of a multi-line command was part of the first clause).
// Round 11 hole 1: a comment is skipped to the end of its line (an apostrophe in "# user's …" opened a
// quote that swallowed every later line), $'…' and double-quote backslashes follow bash, and an open
// quote at the end sets clauses.unbalanced so a gate can fail closed. Each clause array also carries
// .piped (its stdin is the previous clause's output) and .heredocs (bodies fed to it), so a shell
// that reads its program from stdin can be read (round 11 hole 2).
// Round 12 hole 2: text bash runs as a program inside a word ($(…) inside or outside double quotes,
// backticks, <(…), >(…)) is recorded on its clause as .subs, and kept literally in the word. Arithmetic
// $((…)) is not a program. The scanner skips quotes, comments and heredoc bodies inside the substitution,
// so an odd quote in a commit message written as "$(cat <<'EOF' … EOF)" does not unbalance the command.
function decodeAnsiCHeredocEscape(source, index) {
	const next = source[index + 1];
	if (next === undefined) return { char: "\\", advance: 1 };
	const simple = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
	if (Object.prototype.hasOwnProperty.call(simple, next)) return { char: simple[next], advance: 2 };
	if (next === "x") {
		const hex = source.slice(index + 2, index + 4).match(/^[0-9a-fA-F]{1,2}/);
		if (hex) return { char: String.fromCharCode(parseInt(hex[0], 16)), advance: 2 + hex[0].length };
	}
	if (next === "u" || next === "U") {
		const len = next === "u" ? 4 : 8;
		const hex = source.slice(index + 2, index + 2 + len).match(/^[0-9a-fA-F]+/);
		if (hex) {
			try { return { char: String.fromCodePoint(parseInt(hex[0], 16)), advance: 2 + hex[0].length }; } catch {}
		}
	}
	if (/^[0-7]$/.test(next)) {
		const oct = source.slice(index + 1, index + 4).match(/^[0-7]{1,3}/);
		if (oct) return { char: String.fromCharCode(parseInt(oct[0], 8) & 0xff), advance: 1 + oct[0].length };
	}
	return { char: next, advance: 2 };
}

function parseHeredocStart(text, index) {
	if (text[index] !== "<" || text[index + 1] !== "<" || text[index + 2] === "<" || (index > 0 && text[index - 1] === "<")) return null;
	let cursor = index + 2;
	let strip = false;
	if (text[cursor] === "-") {
		strip = true;
		cursor += 1;
	}
	while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) cursor += 1;
	let delim = "";
	let quoted = false;
	while (cursor < text.length) {
		const ch = text[cursor];
		if (/[\s;&|<>()]/.test(ch)) break;
		if (ch === "$" && text[cursor + 1] === "'") {
			quoted = true;
			cursor += 2;
			while (cursor < text.length && text[cursor] !== "'") {
				if (text[cursor] === "\\") {
					const decoded = decodeAnsiCHeredocEscape(text, cursor);
					delim += decoded.char;
					cursor += decoded.advance;
					continue;
				}
				delim += text[cursor];
				cursor += 1;
			}
			if (text[cursor] === "'") cursor += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quoted = true;
			const q = ch;
			cursor += 1;
			while (cursor < text.length && text[cursor] !== q) {
				if (q === '"' && text[cursor] === "\\" && cursor + 1 < text.length) {
					delim += text[cursor + 1];
					cursor += 2;
					continue;
				}
				delim += text[cursor];
				cursor += 1;
			}
			if (text[cursor] === q) cursor += 1;
			continue;
		}
		if (ch === "\\" && cursor + 1 < text.length) {
			quoted = true;
			delim += text[cursor + 1];
			cursor += 2;
			continue;
		}
		delim += ch;
		cursor += 1;
	}
	if (!delim) return null;
	return { delim, strip, quoted, end: cursor };
}

function scanTo(s, i, close) {
	let depth = 0, q = null;
	const hd = [];
	const caseStack = [];
	let cmdPos = true;
	const CMD_POS_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
	for (let k = i; k < s.length; k++) {
		const c = s[k];
		if (q === "$'") {
			if (c === "\\") { k++; continue; }
			if (c === "'") q = null;
			continue;
		}
		if (q === "'") { if (c === "'") q = null; continue; }
		if (c === "\\") {
			if (!q) {
				const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
				if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
				cmdPos = false;
			}
			k++;
			continue;
		}
		if (q === '"') {
			if (c === '"') q = null;
			else if (c === "$" && s[k + 1] === "(") { const e = scanTo(s, k + 2, ")"); if (e < 0) return -1; k = e; }
			else if (c === "`") { const e = scanTo(s, k + 1, "`"); if (e < 0) return -1; k = e; }
			continue;
		}
		if (close === "`" && c === "`") return k;
		if (c === "$" && s[k + 1] === "'") {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			q = "$'";
			k++;
			continue;
		}
		if (c === "'" || c === '"') {
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
			cmdPos = false;
			q = c;
			continue;
		}
		if (c === "#" && (k === i || /[\s;&|(]/.test(s[k - 1]))) { const nl = s.indexOf("\n", k); if (nl < 0) return -1; k = nl - 1; continue; }
		if (c === "<" && s[k + 1] === "<" && s[k + 2] !== "<" && s[k - 1] !== "<") {
			const parsed = parseHeredocStart(s, k);
			if (parsed) { hd.push({ delim: parsed.delim, strip: parsed.strip }); k = parsed.end - 1; continue; }
		}
		if (c === "\n") {
			if (hd.length) {
				while (hd.length) {
					const { delim, strip } = hd.shift();
					for (;;) {
						const nl = s.indexOf("\n", k + 1);
						const line = s.slice(k + 1, nl < 0 ? s.length : nl);
						k = nl < 0 ? s.length : nl;
						if ((strip ? line.replace(/^\t+/, "") : line).trim() === delim) break;
						if (nl < 0) return -1;
					}
				}
			}
			cmdPos = true;
			continue;
		}
		if (close === ")") {
			if (c === "$" && s[k + 1] === "(") {
				const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
				if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
				cmdPos = false;
				const e = scanTo(s, k + 2, ")");
				if (e < 0) return -1;
				k = e;
				continue;
			}
			if (c === "`") {
				const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
				if (top && top.phase === "pattern" && top.depth === depth) top.patternStarted = true;
				cmdPos = false;
				const e = scanTo(s, k + 1, "`");
				if (e < 0) return -1;
				k = e;
				continue;
			}
			if (c === " " || c === "\t" || c === "\r") continue;
			const top = caseStack.length ? caseStack[caseStack.length - 1] : null;
			if (top && top.depth === depth && top.phase === "body" && c === ";" && (s[k + 1] === ";" || s[k + 1] === "&")) {
				k += s[k + 1] === ";" && s[k + 2] === "&" ? 2 : 1;
				top.phase = "pattern";
				top.patternParen = 0;
				top.patternStarted = false;
				cmdPos = true;
				continue;
			}
			if (c === ";" || c === "&" || c === "|") {
				if (top && top.depth === depth && top.phase === "pattern" && c === "|") {
					top.patternStarted = true;
					continue;
				}
				cmdPos = true;
				continue;
			}
			if (c === "(") {
				if (top && top.depth === depth && top.phase === "pattern") {
					if (top.patternStarted) top.patternParen++;
					else top.patternStarted = true;
					continue;
				}
				depth++;
				cmdPos = true;
				continue;
			}
			if (c === ")") {
				if (top && top.depth === depth && top.phase === "pattern") {
					if (top.patternParen > 0) top.patternParen--;
					else { top.phase = "body"; cmdPos = true; }
					continue;
				}
				if (depth === 0) return k;
				depth--;
				cmdPos = false;
				continue;
			}
			if (/[A-Za-z_!{]/.test(c)) {
				let m = k + 1;
				while (m < s.length && !/[\s;&|<>()'"`\\]/.test(s[m])) m++;
				const word = s.slice(k, m);
				if (top && top.depth === depth) {
					if (top.phase === "head") {
						if (word === "in") {
							top.phase = "pattern";
							top.patternParen = 0;
							top.patternStarted = false;
						}
						k = m - 1;
						continue;
					}
					if (top.phase === "pattern") {
						if (word === "esac" && !top.patternStarted) {
							caseStack.pop();
							cmdPos = true;
						} else {
							top.patternStarted = true;
						}
						k = m - 1;
						continue;
					}
					if (top.phase === "body" && word === "esac" && cmdPos) {
						caseStack.pop();
						cmdPos = true;
						k = m - 1;
						continue;
					}
				}
				if (word === "case" && cmdPos) {
					caseStack.push({ phase: "head", depth, patternParen: 0, patternStarted: false });
					cmdPos = false;
				} else if (CMD_POS_WORDS.has(word) && cmdPos) {
					cmdPos = true;
				} else {
					cmdPos = false;
				}
				k = m - 1;
				continue;
			}
			if (top && top.depth === depth && top.phase === "pattern") {
				top.patternStarted = true;
			}
			cmdPos = false;
		}
	}
	return -1;
}

// Round 13 hole 1: the body of a heredoc whose delimiter is not quoted is expanded like double-quoted
// text, so $(…) and backticks in it run ("gh pr create --body \"$(cat <<EOF … `deploy.sh prod` … EOF)\"").
// Returns the programs found, or null when a substitution is not closed.
function bodySubs(text) {
	const subs = [];
	for (let k = 0; k < text.length; k++) {
		const c = text[k];
		if (c === "\\") { k++; continue; }
		if (c !== "`" && !(c === "$" && text[k + 1] === "(")) continue;
		const arith = c === "$" && text[k + 2] === "(";
		const from = c === "`" ? k + 1 : k + 2;
		const e = scanTo(text, from, c === "`" ? "`" : ")");
		if (e < 0) return null;
		if (arith) {
			const inner = bodySubs(text.slice(from + 1, text[e - 1] === ")" ? e - 1 : e));
			if (inner === null) return null;
			subs.push(...inner);
		} else {
			subs.push(text.slice(from, e));
		}
		k = e;
	}
	return subs;
}

function shellClauses(command) {
	const clauses = [];
	const s = String(command);
	let tokens = [], token = "", quote = null, escaped = false, sep = "", broken = false, tokenEndsWithRawRedir = null;
	const heredocs = [];
	// 서브셸 "( … )" 의 경계. 절마다 자기가 든 서브셸들의 번호 경로(scope)를 단다. 서브셸 안의 cd 는 밖으로 새지 않는다(설계 검수 18회차 2번).
	const groups = [];
	let groupSeq = 0;
	const flushToken = () => {
		tokenEndsWithRawRedir = null;
		if (!token) return;
		if (tokens.length === 0) { if (sep === "|" || sep === "|&") tokens.piped = true; sep = ""; tokens.scope = groups.join("."); }
		tokens.push(token);
		token = "";
	};
	const flushClause = () => { flushToken(); if (tokens.length) clauses.push(tokens); tokens = []; };
	for (let i = 0; i < s.length; i++) {
		const char = s[i];
		if (escaped) { if (char !== "\n") { token += char; tokenEndsWithRawRedir = null; } escaped = false; continue; }
		if (quote === "$'") {
			tokenEndsWithRawRedir = null;
			if (char === "\\") { token += s[i + 1] === "'" ? "'" : `\\${s[i + 1] ?? ""}`; i++; continue; }
			if (char === "'") quote = null; else token += char;
			continue;
		}
		if (char === "\\" && quote === '"' && !/[$`"\\\n]/.test(s[i + 1] ?? "")) { token += char; tokenEndsWithRawRedir = null; continue; }
		if (char === "\\" && quote !== "'") { escaped = true; continue; }
		if (quote !== "'" && (char === "`" || (char === "$" && s[i + 1] === "(") || (!quote && (char === "<" || char === ">") && s[i + 1] === "("))) {
			tokenEndsWithRawRedir = null;
			const arith = char === "$" && s[i + 2] === "(";
			const from = char === "`" ? i + 1 : i + 2;
			const e = scanTo(s, from, char === "`" ? "`" : ")");
			if (e < 0) { broken = true; token += s.slice(i); i = s.length; continue; }
			if (arith) {
				const inner = bodySubs(s.slice(from + 1, s[e - 1] === ")" ? e - 1 : e));
				if (inner === null) broken = true;
				else if (inner.length) (tokens.subs = tokens.subs || []).push(...inner);
			} else {
				(tokens.subs = tokens.subs || []).push(s.slice(from, e));
			}
			token += s.slice(i, e + 1);
			i = e;
			continue;
		}
		if (quote) { tokenEndsWithRawRedir = null; if (char === quote) quote = null; else token += char; continue; }
		if (char === "$" && s[i + 1] === "'") { quote = "$'"; tokenEndsWithRawRedir = null; i++; continue; }
		if (char === "'" || char === '"') { quote = char; tokenEndsWithRawRedir = null; continue; }
		if (char === "#" && token === "") {
			const nl = s.indexOf("\n", i);
			i = (nl < 0 ? s.length : nl) - 1;
			continue;
		}
		if (char === "<" && s[i + 1] === "<" && s[i + 2] !== "<" && s[i - 1] !== "<") {
			const hd = parseHeredocStart(s, i);
			if (hd) {
				heredocs.push({ delim: hd.delim, strip: hd.strip, quoted: hd.quoted, owner: tokens, fd: /^\d+$/.test(token) ? Number(token) : 0 });
				token += "<<" + (hd.strip ? "-" : "") + hd.delim;
				tokenEndsWithRawRedir = null;
				i = hd.end - 1;
				continue;
			}
		}
		if (char === "\n") {
			flushClause();
			sep = "\n";
			while (heredocs.length) {
				const { delim, strip, quoted, owner, fd } = heredocs.shift();
				const body = [];
				let end = s.indexOf("\n", i + 1);
				for (;;) {
					const line = s.slice(i + 1, end < 0 ? s.length : end);
					i = end < 0 ? s.length : end;
					const bare = strip ? line.replace(/^\t+/, "") : line;
					if (bare.trim() === delim) break;
					body.push(bare);
					if (end < 0) break;
					end = s.indexOf("\n", i + 1);
				}
				owner.heredocs = [...(owner.heredocs || []), body.join("\n")];
				owner.heredocFds = [...(owner.heredocFds || []), fd ?? 0];
				if (!quoted) {
					const subs = bodySubs(body.join("\n"));
					if (subs === null) broken = true;
					else if (subs.length) owner.subs = [...(owner.subs || []), ...subs];
				}
			}
			continue;
		}
		if (/\s/.test(char)) { flushToken(); continue; }
		// ">&", "<&", "&>", "&>>", ">|" 의 & 와 | 는 리다이렉션의 일부이지 절 구분자가 아니다(설계 검수 15회차 2번:
		// "bash >log 2>&1 <<'EOF'" 가 "1" 로 시작하는 절에 heredoc 을 붙여 셸 프로그램을 숨겼다).
		if ((char === "&" && (tokenEndsWithRawRedir === ">" || tokenEndsWithRawRedir === "<")) || (char === "|" && tokenEndsWithRawRedir === ">")) { token += char; tokenEndsWithRawRedir = null; continue; }
		if (char === "&" && s[i + 1] === ">") { flushToken(); token = "&"; tokenEndsWithRawRedir = null; continue; }
		if (/[;&|()]/.test(char)) {
			flushClause();
			if (char === "(") groups.push(++groupSeq);
			else if (char === ")") groups.pop();
			sep += char;
			continue;
		}
		if (char === ">") tokenEndsWithRawRedir = tokenEndsWithRawRedir === ">" ? ">>" : ">";
		else if (char === "<") tokenEndsWithRawRedir = "<";
		else tokenEndsWithRawRedir = null;
		token += char;
	}
	if (escaped) token += "\\";
	flushClause();
	if (quote || broken) clauses.unbalanced = true;
	return clauses;
}

function findGitSubcommandArgv(command, subcommand) {
	const valueOptions = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
	const matches = [];
	for (const tokens of shellClauses(command)) {
		for (let gitIndex = 0; gitIndex < tokens.length; gitIndex++) {
			if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(tokens[gitIndex])) continue;
			let index = gitIndex + 1;
			while (index < tokens.length) {
				const current = tokens[index];
				if (current === subcommand) { matches.push(tokens.slice(index + 1)); break; }
				if (valueOptions.has(current)) { index += 2; continue; }
				if (/^-c.+/.test(current) || /^--(?:git-dir|work-tree|namespace|config-env)=/.test(current)) { index++; continue; }
				if (current.startsWith("-")) { index++; continue; }
				break;
			}
		}
	}
	return matches;
}

module.exports = { findGitSubcommandArgv, shellClauses, parseHeredocStart };
