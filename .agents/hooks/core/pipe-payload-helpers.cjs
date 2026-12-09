"use strict";

const fs = require("fs");
const path = require("path");

const PASSTHROUGH_PIPE_FILTERS = new Set([
	"cat", "tee", "pv", "head", "tail", "grep", "egrep", "fgrep", "sort", "uniq",
	"tr", "cut", "sed", "gsed", "awk", "gawk", "mawk", "nawk", "xargs", "nl", "fold", "fmt", "rev",
]);

const REDIR_OP_ONLY_RE = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/;
const REDIR_GLUED_RE = /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)[\s\S]+$/;
const ASSIGN_TOK_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

function unescapePrintfText(s) {
	return String(s || "").replace(/\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|0?([0-7]{1,3}))/g, (_, ch, hex, uni, oct) => {
		if (hex) return String.fromCharCode(parseInt(hex, 16));
		if (uni) return String.fromCharCode(parseInt(uni, 16));
		if (oct) return String.fromCharCode(parseInt(oct, 8));
		return ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" })[ch] ?? ch;
	});
}

function formatPrintfPayload(tokens) {
	let idx = 1;
	while (idx < tokens.length) {
		const tk = String(tokens[idx] || "");
		if (tk === "--") { idx += 1; break; }
		if (tk === "-v") { idx += 2; continue; }
		if (tk.startsWith("-v") && tk.length > 2) { idx += 1; continue; }
		break;
	}
	const fmt = String(tokens[idx] || "");
	const rest = tokens.slice(idx + 1);
	if (!rest.length) return unescapePrintfText(fmt);
	let argIdx = 0;
	const out = [];
	const specRe = /%%|%(?:(\d+)\$)?[-+#0 ']*(\*|\d+)?(?:\.(\*|\d*))?(?:[hlLzjt]+)?([sbqcdiuxXofFeEgGaA])|\\(?:([nrtabefv\\'"?])|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|0?([0-7]{1,3}))/g;
	const nextArg = () => (argIdx < rest.length ? String(rest[argIdx++]) : "");
	const getArg = (posIdx) => {
		if (posIdx) {
			const p = parseInt(posIdx, 10) - 1;
			return p >= 0 && p < rest.length ? String(rest[p]) : "";
		}
		return nextArg();
	};
	do {
		const startArg = argIdx;
		const rendered = fmt.replace(specRe, (m, posIdx, widthSpec, precSpec, spec, ch, hex, uni, oct) => {
			if (m === "%%") return "%";
			if (spec) {
				if (widthSpec === "*") nextArg();
				let prec = null;
				if (precSpec === "*") {
					const pv = parseInt(nextArg(), 10);
					if (Number.isFinite(pv) && pv >= 0) prec = pv;
				} else if (precSpec !== undefined) {
					const pv = parseInt(precSpec || "0", 10);
					if (Number.isFinite(pv) && pv >= 0) prec = pv;
				}
				const rawVal = getArg(posIdx);
				if (spec === "s" || spec === "b") {
					let val = spec === "b" ? unescapePrintfText(rawVal) : unescapePrintfText(rawVal);
					if (prec !== null) val = val.slice(0, prec);
					return val;
				}
				if (spec === "q") {
					return rawVal;
				}
				if (spec === "c") {
					return rawVal.length ? rawVal[0] : "";
				}
				if (spec === "d" || spec === "i" || spec === "u") {
					const n = parseInt(rawVal, 0);
					return Number.isFinite(n) ? String(n) : "0";
				}
				if (spec === "x" || spec === "X") {
					const n = parseInt(rawVal, 0);
					const s = Number.isFinite(n) ? (n >>> 0).toString(16) : "0";
					return spec === "X" ? s.toUpperCase() : s;
				}
				if (spec === "o") {
					const n = parseInt(rawVal, 0);
					return Number.isFinite(n) ? (n >>> 0).toString(8) : "0";
				}
				if (/[fFeEgGaA]/.test(spec)) {
					const n = Number(rawVal);
					return Number.isFinite(n) ? String(n) : "0";
				}
				return rawVal;
			}
			if (hex) return String.fromCharCode(parseInt(hex, 16));
			if (uni) return String.fromCharCode(parseInt(uni, 16));
			if (oct) return String.fromCharCode(parseInt(oct, 8));
			return ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" })[ch] ?? ch;
		});
		out.push(rendered);
		if (argIdx === startArg) break;
	} while (argIdx < rest.length);
	return out.join("");
}

const TR_CHAR_CLASSES = {
	lower: "abcdefghijklmnopqrstuvwxyz",
	upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
	alpha: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
	digit: "0123456789",
	alnum: "abcdefghijklmnopqrstuvwxyz" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ" + "0123456789",
	space: " \t\n\r\v\f",
	blank: " \t",
	xdigit: "0123456789abcdefABCDEF",
	punct: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
	print: Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join(""),
	graph: Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).join(""),
	cntrl: Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join("") + "\x7f",
};

function expandTrSet(spec) {
	const s = String(spec || "");
	const decoded = [];
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "[" && s[i + 1] === ":") {
			const end = s.indexOf(":]", i + 2);
			if (end > i + 2) {
				const cls = s.slice(i + 2, end);
				if (TR_CHAR_CLASSES[cls]) {
					for (const ch of TR_CHAR_CLASSES[cls]) decoded.push({ ch, escaped: true });
					i = end + 1;
					continue;
				}
			}
		}
		if (s[i] === "\\" && i + 1 < s.length) {
			const octM = s.slice(i + 1).match(/^([0-7]{1,3})/);
			if (octM) {
				decoded.push({ ch: String.fromCharCode(parseInt(octM[1], 8)), escaped: true });
				i += octM[1].length;
				continue;
			}
			const next = s[i + 1];
			const mapped = ({ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", f: "\f", v: "\v", "\\": "\\" })[next] ?? next;
			decoded.push({ ch: mapped, escaped: true });
			i += 1;
			continue;
		}
		decoded.push({ ch: s[i], escaped: false });
	}
	let out = "";
	for (let i = 0; i < decoded.length; i++) {
		if (i + 2 < decoded.length && decoded[i + 1].ch === "-" && !decoded[i + 1].escaped) {
			const a = decoded[i].ch.charCodeAt(0);
			const b = decoded[i + 2].ch.charCodeAt(0);
			if (a <= b && b - a <= 256) {
				for (let c = a; c <= b; c++) out += String.fromCharCode(c);
				i += 2;
				continue;
			}
		}
		out += decoded[i].ch;
	}
	return out;
}

function unescapeSedDelim(str, delim) {
	const esc = delim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return String(str || "")
		.replace(new RegExp(`\\\\${esc}`, "g"), delim)
		.replace(/\\n/g, "\n")
		.replace(/\\t/g, "\t")
		.replace(/\\r/g, "\r");
}

function sedPatternToJsRegex(pat, flags) {
	// Convert sed BRE groups \(...\) to JS (...) when raw parens are not already unescaped groups
	let jsPat = pat;
	if (/\\\(/.test(pat) && /\\\)/.test(pat)) {
		jsPat = pat.replace(/([()])/g, "\\$1").replace(/\\\\\(/g, "(").replace(/\\\\\)/g, ")");
	}
	const jsFlags = (flags.includes("g") ? "g" : "") + (/[iI]/.test(flags) ? "i" : "");
	return new RegExp(jsPat, jsFlags);
}

function sedReplacementToJs(repl, delim) {
	const unescDelim = repl.replace(new RegExp(`\\\\${delim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"), delim);
	let out = "";
	for (let i = 0; i < unescDelim.length; i++) {
		const ch = unescDelim[i];
		if (ch === "$") {
			out += "$$";
			continue;
		}
		if (ch === "&") {
			out += "$&";
			continue;
		}
		if (ch === "\\" && i + 1 < unescDelim.length) {
			const nx = unescDelim[++i];
			if (nx >= "1" && nx <= "9") out += `$${nx}`;
			else if (nx === "n") out += "\n";
			else if (nx === "t") out += "\t";
			else if (nx === "r") out += "\r";
			else if (nx === "&") out += "&";
			else out += nx;
			continue;
		}
		out += ch;
	}
	return out;
}

function parseSedCommands(script) {
	const cmds = [];
	const s = String(script || "");
	let i = 0;
	while (i < s.length) {
		while (i < s.length && /[\s;{}]/.test(s[i])) i++;
		if (i >= s.length) break;
		if (s[i] === "#") {
			const nl = s.indexOf("\n", i);
			i = nl < 0 ? s.length : nl + 1;
			continue;
		}
		// Skip optional address(es): digits, $, /regex/
		const skipAddr = () => {
			while (i < s.length && /[ \t]/.test(s[i])) i++;
			if (i < s.length && s[i] === "$") { i++; return true; }
			if (i < s.length && /\d/.test(s[i])) { while (i < s.length && /\d/.test(s[i])) i++; return true; }
			if (i < s.length && s[i] === "/") {
				i++;
				while (i < s.length && s[i] !== "/") {
					if (s[i] === "\\" && i + 1 < s.length) i += 2;
					else i++;
				}
				if (i < s.length && s[i] === "/") i++;
				return true;
			}
			return false;
		};
		if (skipAddr()) {
			while (i < s.length && /[ \t]/.test(s[i])) i++;
			if (s[i] === ",") { i++; skipAddr(); }
			while (i < s.length && /[ \t!]/.test(s[i])) i++;
		}
		if (i >= s.length) break;
		const op = s[i];
		if ((op === "s" || op === "y") && i + 1 < s.length && !/[A-Za-z0-9\s\\]/.test(s[i + 1])) {
			const delim = s[i + 1];
			let p = i + 2;
			const readPart = () => {
				let buf = "";
				while (p < s.length && s[p] !== delim) {
					if (s[p] === "\\" && p + 1 < s.length) {
						buf += s[p] + s[p + 1];
						p += 2;
					} else {
						buf += s[p++];
					}
				}
				if (p < s.length && s[p] === delim) p++;
				return buf;
			};
			const part1 = readPart();
			const part2 = readPart();
			let flags = "";
			if (op === "s") {
				while (p < s.length && /[a-zA-Z0-9]/.test(s[p])) flags += s[p++];
			}
			cmds.push({ op, delim, part1, part2, flags });
			i = p;
			continue;
		}
		if ((op === "c" || op === "a" || op === "i") && s[i + 1] === "\\") {
			const start = i + 2;
			const nl = s.indexOf("\n", start);
			const text = nl < 0 ? s.slice(start) : s.slice(start, nl);
			cmds.push({ op, text });
			i = nl < 0 ? s.length : nl + 1;
			continue;
		}
		// Unknown command: advance to next ';' or newline
		while (i < s.length && s[i] !== ";" && s[i] !== "\n") i++;
	}
	return cmds;
}

function parseCutRanges(spec) {
	const ranges = [];
	for (const part of String(spec || "").split(",")) {
		const p = part.trim();
		if (!p) continue;
		const m = p.match(/^(\d+)?(-)?(\d+)?$/);
		if (!m || (!m[1] && !m[3])) continue;
		const start = m[1] ? Math.max(1, parseInt(m[1], 10)) : 1;
		const end = m[2] ? (m[3] ? Math.max(start, parseInt(m[3], 10)) : Infinity) : start;
		ranges.push([start, end]);
	}
	return ranges;
}

function applyCutRanges(items, ranges, joiner) {
	const selected = [];
	for (let idx = 0; idx < items.length; idx++) {
		const pos = idx + 1;
		if (ranges.some(([s, e]) => pos >= s && pos <= e)) {
			selected.push(items[idx]);
		}
	}
	return selected.join(joiner);
}

function evalAwkExpr(expr, vars) {
	const s = String(expr || "").trim();
	if (!s) return "";
	// Split into concatenated terms (string literals and variable names) outside quotes
	const parts = [];
	let i = 0;
	while (i < s.length) {
		while (i < s.length && /\s/.test(s[i])) i++;
		if (i >= s.length) break;
		if (s[i] === '"') {
			let j = i + 1;
			let lit = "";
			while (j < s.length && s[j] !== '"') {
				if (s[j] === "\\" && j + 1 < s.length) {
					lit += s[j] + s[j + 1];
					j += 2;
				} else {
					lit += s[j++];
				}
			}
			parts.push(unescapePrintfText(lit));
			i = j + 1;
			continue;
		}
		const idM = s.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
		if (idM) {
			const name = idM[1];
			if (vars.has(name)) parts.push(vars.get(name));
			i += name.length;
			continue;
		}
		const numM = s.slice(i).match(/^(\d+(?:\.\d+)?)/);
		if (numM) {
			parts.push(numM[1]);
			i += numM[1].length;
			continue;
		}
		i++;
	}
	return parts.join("");
}

function splitAwkArgs(raw) {
	const args = [];
	let cur = "";
	let inQuote = false;
	let depth = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (inQuote) {
			cur += ch;
			if (ch === "\\" && i + 1 < raw.length) { cur += raw[++i]; continue; }
			if (ch === '"') inQuote = false;
			continue;
		}
		if (ch === '"') { inQuote = true; cur += ch; continue; }
		if (ch === "(") { depth++; cur += ch; continue; }
		if (ch === ")") { depth = Math.max(0, depth - 1); cur += ch; continue; }
		if (ch === "," && depth === 0) { args.push(cur.trim()); cur = ""; continue; }
		cur += ch;
	}
	if (cur.trim()) args.push(cur.trim());
	return args;
}

function extractMutatingFilterPayload(head, tokens, upstreamPayload) {
	const chunks = [];
	if (head === "sed" || head === "gsed") {
		const scripts = [];
		let sawExprFlag = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") { if (!sawExprFlag && i + 1 < tokens.length) scripts.push(tokens[i + 1]); break; }
			if ((t === "-e" || t === "--expression") && i + 1 < tokens.length) { sawExprFlag = true; scripts.push(tokens[++i]); continue; }
			if (t.startsWith("--expression=")) { sawExprFlag = true; scripts.push(t.slice("--expression=".length)); continue; }
			if (t.startsWith("-e") && t.length > 2) { sawExprFlag = true; scripts.push(t.slice(2)); continue; }
			if ((t === "-f" || t === "--file") && i + 1 < tokens.length) { sawExprFlag = true; i++; continue; }
			if (t.startsWith("-")) continue;
			if (!sawExprFlag) { scripts.push(t); sawExprFlag = true; }
		}
		const allCmds = scripts.flatMap((sc) => parseSedCommands(sc));
		let current = typeof upstreamPayload === "string" ? upstreamPayload : "";
		let mutatedAny = false;
		for (const cmd of allCmds) {
			if (cmd.op === "s") {
				const rawRepl = unescapeSedDelim(cmd.part2, cmd.delim);
				if (rawRepl.trim()) chunks.push(rawRepl);
				if (current) {
					try {
						const re = sedPatternToJsRegex(cmd.part1, cmd.flags);
						const jsRepl = sedReplacementToJs(cmd.part2, cmd.delim);
						const next = current.split("\n").map((line) => line.replace(re, jsRepl)).join("\n");
						if (next !== current) {
							current = next;
							mutatedAny = true;
						}
					} catch {}
				}
			} else if (cmd.op === "y") {
				const src = unescapeSedDelim(cmd.part1, cmd.delim);
				const dst = unescapeSedDelim(cmd.part2, cmd.delim);
				if (current && src.length && src.length === dst.length) {
					const map = new Map();
					for (let k = 0; k < src.length; k++) map.set(src[k], dst[k]);
					const next = current.split("").map((ch) => (map.has(ch) ? map.get(ch) : ch)).join("");
					if (next !== current) {
						current = next;
						mutatedAny = true;
					}
				}
			} else if (cmd.op === "c" || cmd.op === "a" || cmd.op === "i") {
				if (cmd.text && cmd.text.trim()) chunks.push(cmd.text);
			}
		}
		if (mutatedAny && current.trim()) chunks.push(current);
		return chunks.length ? chunks.join("\n") : null;
	}
	if (head === "awk" || head === "gawk" || head === "mawk" || head === "nawk") {
		const scripts = [];
		const vars = new Map();
		const recordAssign = (pair) => {
			const eq = String(pair || "").indexOf("=");
			if (eq > 0) vars.set(pair.slice(0, eq).trim(), unescapePrintfText(pair.slice(eq + 1)));
		};
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") { if (i + 1 < tokens.length) scripts.push(tokens[i + 1]); break; }
			if ((t === "-v" || t === "--assign") && i + 1 < tokens.length) { recordAssign(tokens[++i]); continue; }
			if (t.startsWith("--assign=")) { recordAssign(t.slice("--assign=".length)); continue; }
			if (t.startsWith("-v") && t.length > 2) { recordAssign(t.slice(2)); continue; }
			if ((t === "-F" || t === "-f" || t === "--file") && i + 1 < tokens.length) { i++; continue; }
			if (t.startsWith("-")) continue;
			scripts.push(t);
			break;
		}
		for (let sc of scripts) {
			// Extract inline variable assignments like a="rm"; b="-rf /"
			const assignRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g;
			let am;
			while ((am = assignRe.exec(sc)) !== null) {
				vars.set(am[1], unescapePrintfText(am[2]));
			}
			// Extract printf(...) or printf ...; calls
			const printfRe = /\bprintf\s*(?:\(([^)]*)\)|([^;}\n]+))/g;
			let pm;
			while ((pm = printfRe.exec(sc)) !== null) {
				const rawArgs = splitAwkArgs(pm[1] !== undefined ? pm[1] : pm[2]);
				if (rawArgs.length) {
					const evaled = rawArgs.map((a) => evalAwkExpr(a, vars));
					const formatted = formatPrintfPayload(["printf", ...evaled]);
					if (formatted.trim()) chunks.push(formatted);
				}
			}
			// Extract print ...; statements
			const printRe = /\bprint\s+([^;}\n]+)/g;
			let prm;
			while ((prm = printRe.exec(sc)) !== null) {
				const rawArgs = splitAwkArgs(prm[1]);
				if (rawArgs.length) {
					const evaled = rawArgs.map((a) => evalAwkExpr(a, vars)).join(" ");
					if (evaled.trim()) chunks.push(evaled);
				}
			}
			// Fallback: fold adjacent string literals and collect literals
			let prev = "";
			for (let p = 0; p < 4 && sc !== prev; p++) {
				prev = sc;
				sc = sc.replace(/"([^"\\]*(?:\\.[^"\\]*)*)"\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g, '"$1$2"');
			}
			const strRe = /"([^"\\]*(?:\\.[^"\\]*)*)"/g;
			let sm;
			while ((sm = strRe.exec(sc)) !== null) {
				const lit = unescapePrintfText(sm[1]);
				if (lit.trim()) chunks.push(lit);
			}
		}
		if (vars.size > 0) {
			const joinedVars = [...vars.values()].filter(Boolean).join(" ");
			if (joinedVars.trim()) chunks.push(joinedVars);
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	if (head === "tr" && upstreamPayload) {
		let delMode = false;
		let compMode = false;
		let squeezeMode = false;
		const sets = [];
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") { sets.push(...tokens.slice(i + 1)); break; }
			if (t.startsWith("--")) {
				if (t === "--delete") delMode = true;
				else if (t === "--complement") compMode = true;
				else if (t === "--squeeze-repeats") squeezeMode = true;
				continue;
			}
			if (t.startsWith("-") && t.length > 1) {
				if (t.includes("d")) delMode = true;
				if (t.includes("c") || t.includes("C")) compMode = true;
				if (t.includes("s")) squeezeMode = true;
				continue;
			}
			sets.push(t);
		}
		let transformed = upstreamPayload;
		if (delMode && sets.length >= 1) {
			const set1 = new Set(expandTrSet(sets[0]).split(""));
			transformed = transformed.split("").filter((c) => (compMode ? set1.has(c) : !set1.has(c))).join("");
			if (squeezeMode && sets.length >= 2) {
				const sq = new Set(expandTrSet(sets[1]).split(""));
				let res = "";
				for (const c of transformed) {
					if (sq.has(c) && res.endsWith(c)) continue;
					res += c;
				}
				transformed = res;
			}
			if (transformed.trim()) chunks.push(transformed);
		} else if (!delMode && sets.length >= 2) {
			const s1 = expandTrSet(sets[0]);
			const s2 = expandTrSet(sets[1]);
			if (s1.length && s2.length) {
				if (compMode) {
					const set1 = new Set(s1.split(""));
					const repl = s2[s2.length - 1];
					transformed = transformed.split("").map((c) => (set1.has(c) ? c : repl)).join("");
				} else {
					const map = new Map();
					for (let k = 0; k < s1.length; k++) map.set(s1[k], s2[Math.min(k, s2.length - 1)]);
					transformed = transformed.split("").map((c) => (map.has(c) ? map.get(c) : c)).join("");
				}
				if (squeezeMode) {
					const sq = new Set(s2.split(""));
					let res = "";
					for (const c of transformed) {
						if (sq.has(c) && res.endsWith(c)) continue;
						res += c;
					}
					transformed = res;
				}
				if (transformed.trim()) chunks.push(transformed);
			}
		} else if (squeezeMode && sets.length >= 1) {
			const sq = new Set(expandTrSet(sets[0]).split(""));
			let res = "";
			for (const c of transformed) {
				if (sq.has(c) && res.endsWith(c)) continue;
				res += c;
			}
			if (res.trim()) chunks.push(res);
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	if (head === "cut" && upstreamPayload) {
		let delim = "\t";
		let outDelim = null;
		let fields = null;
		let chars = null;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (t === "--") break;
			if ((t === "-d" || t === "--delimiter") && i + 1 < tokens.length) { delim = tokens[++i]; continue; }
			if (t.startsWith("--delimiter=")) { delim = t.slice("--delimiter=".length); continue; }
			if (t.startsWith("-d") && t.length > 2) { delim = t.slice(2); continue; }
			if (t === "--output-delimiter" && i + 1 < tokens.length) { outDelim = tokens[++i]; continue; }
			if (t.startsWith("--output-delimiter=")) { outDelim = t.slice("--output-delimiter=".length); continue; }
			if ((t === "-f" || t === "--fields") && i + 1 < tokens.length) { fields = tokens[++i]; continue; }
			if (t.startsWith("--fields=")) { fields = t.slice("--fields=".length); continue; }
			if (t.startsWith("-f") && t.length > 2) { fields = t.slice(2); continue; }
			if ((t === "-c" || t === "--characters" || t === "-b" || t === "--bytes") && i + 1 < tokens.length) { chars = tokens[++i]; continue; }
			if (t.startsWith("--characters=")) { chars = t.slice("--characters=".length); continue; }
			if (t.startsWith("--bytes=")) { chars = t.slice("--bytes=".length); continue; }
			if (/^-[cb].+/.test(t)) { chars = t.slice(2); continue; }
		}
		if (chars) {
			const ranges = parseCutRanges(chars);
			if (ranges.length) {
				const joiner = outDelim !== null ? outDelim : "";
				const transformed = upstreamPayload.split("\n").map((line) => applyCutRanges(line.split(""), ranges, joiner)).join("\n");
				if (transformed.trim()) chunks.push(transformed);
			}
		} else if (fields) {
			const ranges = parseCutRanges(fields);
			if (ranges.length) {
				const joiner = outDelim !== null ? outDelim : delim;
				const transformed = upstreamPayload.split("\n").map((line) => applyCutRanges(line.split(delim), ranges, joiner)).join("\n");
				if (transformed.trim()) chunks.push(transformed);
			}
		}
		return chunks.length ? chunks.join("\n") : null;
	}
	return null;
}

function getRedirQuotedArr(arr) {
	if (!arr) return [];
	if (Array.isArray(arr.redirOpQuoted)) return arr.redirOpQuoted;
	if (Array.isArray(arr.quoted)) return arr.quoted;
	return [];
}

function cloneClauseWithQuotes(rawClause, dropEmpty = false) {
	const out = [];
	const qOut = [];
	const rqOut = [];
	const srcQ = Array.isArray(rawClause.quoted) ? rawClause.quoted : [];
	const srcRQ = Array.isArray(rawClause.redirOpQuoted) ? rawClause.redirOpQuoted : srcQ;
	for (let idx = 0; idx < rawClause.length; idx++) {
		const raw = rawClause[idx];
		if (raw === null || raw === undefined) continue;
		const str = String(raw);
		if (dropEmpty && !str) continue;
		out.push(str);
		qOut.push(Boolean(srcQ[idx]));
		rqOut.push(Boolean(srcRQ[idx]));
	}
	out.quoted = qOut;
	out.redirOpQuoted = rqOut;
	return out;
}

function stripGroupTokens(toks) {
	const srcQ = Array.isArray(toks.quoted) ? toks.quoted : [];
	const srcRQ = Array.isArray(toks.redirOpQuoted) ? toks.redirOpQuoted : srcQ;
	let start = 0;
	let end = toks.length;
	while (start < end && !srcQ[start] && (toks[start] === "{" || toks[start] === "}" || toks[start] === "(" || toks[start] === ")")) start++;
	while (end > start && !srcQ[end - 1] && (toks[end - 1] === "}" || toks[end - 1] === ";")) end--;
	const sliced = toks.slice(start, end);
	sliced.quoted = srcQ.slice(start, end);
	sliced.redirOpQuoted = srcRQ.slice(start, end);
	return sliced;
}

function relocateLeadingRedirections(tokens) {
	if (!Array.isArray(tokens) || tokens.length < 2) return tokens;
	const srcQ = Array.isArray(tokens.quoted) ? tokens.quoted : [];
	const srcRQ = getRedirQuotedArr(tokens);
	const nonRedir = [];
	const nonRedirQ = [];
	const nonRedirRQ = [];
	const redirs = [];
	const redirsQ = [];
	const redirsRQ = [];
	for (let idx = 0; idx < tokens.length; idx++) {
		const tok = String(tokens[idx] || "");
		const isRedirQ = Boolean(srcRQ[idx]);
		if (!isRedirQ && REDIR_OP_ONLY_RE.test(tok)) {
			redirs.push(tokens[idx]);
			redirsQ.push(Boolean(srcQ[idx]));
			redirsRQ.push(isRedirQ);
			if (idx + 1 < tokens.length) {
				redirs.push(tokens[idx + 1]);
				redirsQ.push(Boolean(srcQ[idx + 1]));
				redirsRQ.push(Boolean(srcRQ[idx + 1]));
				idx += 1;
			}
			continue;
		}
		if (!isRedirQ && REDIR_GLUED_RE.test(tok)) {
			redirs.push(tokens[idx]);
			redirsQ.push(Boolean(srcQ[idx]));
			redirsRQ.push(isRedirQ);
			continue;
		}
		nonRedir.push(tokens[idx]);
		nonRedirQ.push(Boolean(srcQ[idx]));
		nonRedirRQ.push(isRedirQ);
	}
	if (!redirs.length || !nonRedir.length) return tokens;
	const out = [...nonRedir, ...redirs];
	Object.defineProperty(out, "quoted", { value: [...nonRedirQ, ...redirsQ], enumerable: false, writable: true, configurable: true });
	Object.defineProperty(out, "redirOpQuoted", { value: [...nonRedirRQ, ...redirsRQ], enumerable: false, writable: true, configurable: true });
	return out;
}

function stripRedirections(tokens) {
	if (!Array.isArray(tokens) || !tokens.length) return [];
	const srcQ = Array.isArray(tokens.quoted) ? tokens.quoted : [];
	const srcRQ = getRedirQuotedArr(tokens);
	const out = [];
	const outQ = [];
	const outRQ = [];
	for (let idx = 0; idx < tokens.length; idx++) {
		const tok = String(tokens[idx] || "");
		const isRedirQ = Boolean(srcRQ[idx]);
		if (!isRedirQ && REDIR_OP_ONLY_RE.test(tok)) {
			if (idx + 1 < tokens.length) idx += 1;
			continue;
		}
		if (!isRedirQ && REDIR_GLUED_RE.test(tok)) {
			continue;
		}
		out.push(tokens[idx]);
		outQ.push(Boolean(srcQ[idx]));
		outRQ.push(isRedirQ);
	}
	out.quoted = outQ;
	out.redirOpQuoted = outRQ;
	return out;
}

function stripHatchEnvPrefix(tok) {
	const raw = String(tok || "").replace(/^['"]|['"]$/g, "");
	if (/^[A-Za-z]:[\\/]/.test(raw)) return null;
	const m = raw.match(/^[A-Za-z0-9._+-]+:(.+)$/);
	return (m && m[1]) ? m[1] : null;
}

/**
 * Unwrap Python task runners (`poetry`, `pipenv`, `pdm`, `hatch`, `rye`) around `run`.
 * Returns `{ isRun, nextIdx, chdirs, headOverride }` or `null` if `head` is not a supported runner.
 */
function peelPythonTaskRunner(head, tokens, startIdx = 1) {
	const h = String(head || "").toLowerCase();
	if (h !== "poetry" && h !== "pipenv" && h !== "pdm" && h !== "hatch" && h !== "rye") return null;
	const chdirs = [];
	let k = startIdx;
	const consumeFlag = (phase) => {
		const fl = String(tokens[k] || "");
		if (fl === "--") { k++; return "end"; }
		if (!fl.startsWith("-")) return "stop";
		if (fl === "--directory" && k + 1 < tokens.length) { chdirs.push(String(tokens[++k])); k++; return "cont"; }
		if (fl.startsWith("--directory=")) { chdirs.push(fl.slice("--directory=".length)); k++; return "cont"; }
		if (h === "poetry") {
			if (fl === "-C" && k + 1 < tokens.length) { chdirs.push(String(tokens[++k])); k++; return "cont"; }
			if (fl.startsWith("-C") && fl.length > 2) { chdirs.push(fl.slice(2)); k++; return "cont"; }
			if ((fl === "-P" || fl === "--project") && k + 1 < tokens.length) { k += 2; return "cont"; }
		} else if (h === "pdm") {
			if ((fl === "-p" || fl === "--project") && k + 1 < tokens.length) { chdirs.push(String(tokens[++k])); k++; return "cont"; }
			if (fl.startsWith("--project=")) { chdirs.push(fl.slice("--project=".length)); k++; return "cont"; }
			if (/^(?:-c|--config|--venv)$/.test(fl) && k + 1 < tokens.length) { k += 2; return "cont"; }
		} else if (h === "hatch") {
			if (/^(?:-e|--env|-p|--project|--data-dir|--cache-dir|--config)$/.test(fl) && k + 1 < tokens.length) { k += 2; return "cont"; }
		} else if (h === "rye") {
			if (/^(?:--pyproject|--env-file)$/.test(fl) && k + 1 < tokens.length) { k += 2; return "cont"; }
		} else if (h === "pipenv") {
			if (/^(?:--python|--pypi-mirror)$/.test(fl) && k + 1 < tokens.length) { k += 2; return "cont"; }
		}
		if (phase === "global" && /^(?:--cwd|--python|-P|--project)$/.test(fl) && k + 1 < tokens.length) { k += 2; return "cont"; }
		k++;
		return "cont";
	};
	while (k < tokens.length) {
		const res = consumeFlag("global");
		if (res === "end") return { isRun: false, nextIdx: k, chdirs, headOverride: null };
		if (res === "stop") break;
	}
	if (k >= tokens.length || String(tokens[k] || "").replace(/^['"]|['"]$/g, "") !== "run") {
		return { isRun: false, nextIdx: k, chdirs, headOverride: null };
	}
	k++;
	while (k < tokens.length) {
		const res = consumeFlag("run");
		if (res === "end" || res === "stop") break;
	}
	const headOverride = (h === "hatch" && k < tokens.length) ? stripHatchEnvPrefix(tokens[k]) : null;
	return { isRun: true, nextIdx: k, chdirs, headOverride };
}

function unwrapPipeStageTokens(tokens) {
	if (!Array.isArray(tokens) || !tokens.length) return tokens;
	let cur = tokens;
	const sliceWithMeta = (arr, start) => {
		const out = arr.slice(start);
		if (Array.isArray(arr.quoted)) out.quoted = arr.quoted.slice(start);
		if (Array.isArray(arr.redirOpQuoted)) out.redirOpQuoted = arr.redirOpQuoted.slice(start);
		return out;
	};
	for (let guard = 0; guard < 8 && cur.length; guard++) {
		while (cur.length && ASSIGN_TOK_RE.test(cur[0])) cur = sliceWithMeta(cur, 1);
		if (!cur.length) break;
		const head = path.basename(cur[0] || "").toLowerCase();
		if (head === "env") {
			let i = 1;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if ((tk === "-u" || tk === "--unset" || tk === "-C" || tk === "--chdir") && i + 1 < cur.length) { i += 2; continue; }
				if (tk.startsWith("-")) { i++; continue; }
				if (ASSIGN_TOK_RE.test(tk)) { i++; continue; }
				break;
			}
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "sudo") {
			let i = 1;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (/^--(?:user|other-user|group|close-from|chdir|host|prompt|role|chroot|type|command-timeout)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (tk.startsWith("--")) { i++; continue; }
				if (tk.startsWith("-") && tk.length > 1) {
					let advance = 1;
					for (let j = 1; j < tk.length; j++) {
						if ("RTtChruUgpD".includes(tk[j])) {
							if (j + 1 >= tk.length && i + 1 < cur.length) advance = 2;
							break;
						}
					}
					i += advance;
					continue;
				}
				break;
			}
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "doas") {
			let i = 1;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (tk.startsWith("-") && !tk.startsWith("--") && tk.length > 1) {
					let advance = 1;
					for (let j = 1; j < tk.length; j++) {
						if (tk[j] === "u" || tk[j] === "C") {
							if (j + 1 >= tk.length && i + 1 < cur.length) advance = 2;
							break;
						}
					}
					i += advance;
					continue;
				}
				if (tk.startsWith("-")) { i++; continue; }
				break;
			}
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "timeout") {
			let i = 1;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (/^(?:-s|--signal|-k|--kill-after)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (tk.startsWith("-")) { i++; continue; }
				break;
			}
			if (i < cur.length) i++; // DURATION positional
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "flock") {
			let i = 1;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (/^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (tk.startsWith("-")) { i++; continue; }
				break;
			}
			if (i < cur.length) i++; // lock file or fd
			while (i < cur.length && cur[i].startsWith("-")) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (/^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				i++;
			}
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "taskset") {
			let i = 1;
			let cpuList = false;
			let pidMode = false;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (tk === "-p" || tk === "--pid" || /^-(?!-)[A-Za-z]*p/.test(tk)) { pidMode = true; i++; continue; }
				if ((tk === "-c" || tk === "--cpu-list" || /^-(?!-)[A-Za-z]*c$/.test(tk)) && i + 1 < cur.length) { cpuList = true; i += 2; continue; }
				if (tk.startsWith("--cpu-list=") || /^-(?!-)[A-Za-z]*c/.test(tk)) { cpuList = true; i++; continue; }
				if (tk.startsWith("-")) { i++; continue; }
				break;
			}
			if (pidMode) break;
			if (!cpuList && i < cur.length) i++; // hex mask positional
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "chrt") {
			let i = 1;
			let pidMode = false;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (tk === "-p" || tk === "--pid" || tk === "-m" || tk === "--max") { pidMode = true; i++; continue; }
				if (/^(?:-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (tk.startsWith("-")) { i++; continue; }
				break;
			}
			if (pidMode) break;
			if (i < cur.length && /^-?\d+$/.test(cur[i])) i++; // priority positional
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "command" || head === "builtin" || head === "exec" || head === "nohup" || head === "setsid" || head === "nice" || head === "stdbuf" || head === "time" || head === "ionice" || head === "daemonize" || head === "systemd-run") {
			let i = 1;
			while (i < cur.length) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (head === "exec" && /^-[cl]*a$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (head === "nice" && (tk === "-n" || tk === "--adjustment") && i + 1 < cur.length) { i += 2; continue; }
				if (head === "stdbuf" && (/^-[ioe]$/.test(tk)) && i + 1 < cur.length) { i += 2; continue; }
				if (head === "time" && (tk === "-f" || tk === "--format" || tk === "-o" || tk === "--output") && i + 1 < cur.length) { i += 2; continue; }
				if (head === "ionice" && /^(?:-c|-n|-p|-P|-u|--class|--classdata)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (head === "daemonize" && /^(?:-c|-e|-o|-p|-l|-u|-E|-a)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (head === "systemd-run" && /^(?:-u|--unit|-p|--property|-E|--setenv|-g|-H|--host|-M|--machine|--slice|--description|--working-directory|-d|--uid|--gid|--nice|--on-calendar|--on-active|--on-boot)$/.test(tk) && i + 1 < cur.length) { i += 2; continue; }
				if (tk.startsWith("-")) { i++; continue; }
				break;
			}
			if (i < cur.length) { cur = sliceWithMeta(cur, i); continue; }
			break;
		}
		if (head === "uv" || head === "uvx") {
			let i = 1;
			if (head === "uv") {
				while (i < cur.length && cur[i].startsWith("-")) {
					const tk = cur[i];
					if (tk === "--") { i++; break; }
					if (/^(?:--directory|--project|--config-file|--cache-dir|--python-preference|--python-fetch|--color|--allow-insecure-host)$/.test(tk) && i + 1 < cur.length) i += 2;
					else i++;
				}
				if (i >= cur.length || cur[i] !== "run") break;
				i++;
			}
			let synthesized = null;
			while (i < cur.length && cur[i].startsWith("-")) {
				const tk = cur[i];
				if (tk === "--") { i++; break; }
				if (head === "uv") {
					if ((tk === "--script" || tk === "--gui-script") && i + 1 < cur.length) {
						synthesized = ["python3", cur[i + 1], ...cur.slice(i + 2)];
						break;
					}
					if (tk.startsWith("--script=") || tk.startsWith("--gui-script=")) {
						const target = tk.slice(tk.indexOf("=") + 1);
						if (target) { synthesized = ["python3", target, ...cur.slice(i + 1)]; break; }
					}
					if ((tk === "-m" || tk === "--module") && i + 1 < cur.length) {
						synthesized = ["python3", "-m", cur[i + 1], ...cur.slice(i + 2)];
						break;
					}
					if (tk.startsWith("--module=")) {
						const target = tk.slice("--module=".length);
						if (target) { synthesized = ["python3", "-m", target, ...cur.slice(i + 1)]; break; }
					}
					if (tk.startsWith("-m") && tk.length > 2) {
						synthesized = ["python3", "-m", tk.slice(2), ...cur.slice(i + 1)];
						break;
					}
				}
				if (/^(?:-p|--python|--with|--with-editable|--with-requirements|--from|--constraints|-c|--overrides|--build-constraints|-b|--directory|--project|--env-file|--group|--extra|--index|--default-index|--extra-index-url|--find-links|-f|--index-url|-i|--index-strategy|--keyring-provider|--resolution|--prerelease|--fork-strategy|--exclude-newer|--exclude-newer-package|--config-setting|--config-settings-package|-C|--only-group|--no-group|--package|--refresh-package|--reinstall-package|--upgrade-package|-P|--no-build-package|--no-binary-package|--cache-dir|--config-file|--color|--allow-insecure-host|--python-preference|--python-fetch|--link-mode)$/.test(tk) && i + 1 < cur.length) i += 2;
				else i++;
			}
			if (synthesized) { cur = synthesized; continue; }
			if (i < cur.length) {
				if (head === "uv" && /\.pyw?$/i.test(cur[i])) { cur = ["python3", ...cur.slice(i)]; continue; }
				cur = sliceWithMeta(cur, i);
				continue;
			}
			break;
		}
		if (head === "npx" || head === "bunx" || head === "pnpx" || head === "npm") {
			const parsed = parseNpmRunner(cur, 1, head === "npm");
			if (!parsed.isExec) break;
			if (parsed.callCmd !== null) { cur = ["sh", "-c", parsed.callCmd]; continue; }
			if (parsed.nextIdx < cur.length) { cur = sliceWithMeta(cur, parsed.nextIdx); continue; }
			break;
		}
		if (head === "pnpm" || head === "yarn") {
			const parsed = parsePnpmYarnRunner(cur, 1, false);
			if (!parsed.isExec) break;
			if (parsed.shellCmd !== null) { cur = ["sh", "-c", parsed.shellCmd]; continue; }
			if (parsed.nextIdx < cur.length) { cur = sliceWithMeta(cur, parsed.nextIdx); continue; }
			break;
		}
		if (head === "poetry" || head === "pipenv" || head === "pdm" || head === "hatch" || head === "rye") {
			const parsed = peelPythonTaskRunner(head, cur, 1);
			if (parsed && parsed.isRun && parsed.nextIdx < cur.length) {
				cur = sliceWithMeta(cur, parsed.nextIdx);
				if (parsed.headOverride) cur[0] = parsed.headOverride;
				continue;
			}
			break;
		}
		break;
	}
	return cur;
}

function readShellInputFile(fileArg, clauseChdirs, baseCwd) {
	if (!fileArg || fileArg === "-" || fileArg === "/dev/null" || fileArg.startsWith("/dev/") || /[$`]/.test(fileArg)) return "";
	let dir = baseCwd || process.cwd();
	if (Array.isArray(clauseChdirs)) {
		for (const d of clauseChdirs) {
			if (d && !/[$`]/.test(d)) dir = path.resolve(dir, d);
		}
	} else if (typeof clauseChdirs === "string" && clauseChdirs && !/[$`]/.test(clauseChdirs)) {
		dir = path.resolve(dir, clauseChdirs);
	}
	const resolved = path.resolve(dir, fileArg);
	try {
		const st = fs.statSync(resolved);
		if (!st.isFile() || st.size > 1024 * 1024) return "";
		return fs.readFileSync(resolved, "utf8");
	} catch {
		return "";
	}
}

function extractInputRedirsFromTokens(tokens, clauseChdirs, baseCwd) {
	const chunks = [];
	const relRQ = getRedirQuotedArr(tokens);
	for (let k = 0; k < tokens.length; k++) {
		if (relRQ[k]) continue;
		const tk = String(tokens[k] || "");
		if (/^(?:0)?<<<$/.test(tk) && k + 1 < tokens.length) {
			chunks.push(String(tokens[++k] || ""));
		} else {
			const gluedHere = tk.match(/^(?:0)?<<<([\s\S]+)$/);
			if (gluedHere) { chunks.push(gluedHere[1]); continue; }
			if (/^(?:0)?<$/.test(tk) && k + 1 < tokens.length) {
				const body = readShellInputFile(tokens[++k], clauseChdirs, baseCwd);
				if (body) chunks.push(body);
			} else {
				const gluedIn = tk.match(/^(?:0)?<([^<>&(].*)$/);
				if (gluedIn) {
					const body = readShellInputFile(gluedIn[1], clauseChdirs, baseCwd);
					if (body) chunks.push(body);
				}
			}
		}
	}
	return chunks;
}

function extractFilterFileOperands(head, tokens) {
	const files = [];
	if (head === "head" || head === "tail") {
		let afterDash = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (!afterDash && t === "--") { afterDash = true; continue; }
			if (!afterDash && (t === "-n" || t === "-c" || t === "--lines" || t === "--bytes" || t === "-s" || t === "--sleep-interval" || t === "--pid") && i + 1 < tokens.length) { i++; continue; }
			if (!afterDash && t.startsWith("-") && t !== "-") continue;
			if (t !== "-") files.push(t);
		}
	} else if (head === "grep" || head === "egrep" || head === "fgrep") {
		let sawPattern = false;
		let afterDash = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (!afterDash && t === "--") { afterDash = true; continue; }
			if (!afterDash && (t === "-e" || t === "--regexp" || t === "-f" || t === "--file") && i + 1 < tokens.length) { sawPattern = true; i++; continue; }
			if (!afterDash && (t.startsWith("--regexp=") || t.startsWith("--file=") || /^-e.+/.test(t) || /^-f.+/.test(t))) { sawPattern = true; continue; }
			if (!afterDash && (t === "-m" || t === "-A" || t === "-B" || t === "-C" || t === "--max-count" || t === "--after-context" || t === "--before-context" || t === "--context" || t === "--include" || t === "--exclude") && i + 1 < tokens.length) { i++; continue; }
			if (!afterDash && t.startsWith("-") && t !== "-") continue;
			if (!sawPattern) { sawPattern = true; continue; }
			if (t !== "-") files.push(t);
		}
	} else if (head === "sort" || head === "uniq") {
		let afterDash = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (!afterDash && t === "--") { afterDash = true; continue; }
			if (!afterDash && (t === "-k" || t === "-t" || t === "-o" || t === "-T" || t === "-S" || t === "-f" || t === "-s" || t === "-w") && i + 1 < tokens.length) { i++; continue; }
			if (!afterDash && t.startsWith("-") && t !== "-") continue;
			if (t !== "-") files.push(t);
		}
	} else if (head === "sed" || head === "gsed") {
		let sawExpr = false;
		let afterDash = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (!afterDash && t === "--") { afterDash = true; continue; }
			if (!afterDash && (t === "-e" || t === "--expression" || t === "-f" || t === "--file") && i + 1 < tokens.length) { sawExpr = true; i++; continue; }
			if (!afterDash && (t.startsWith("--expression=") || t.startsWith("--file=") || /^-e.+/.test(t) || /^-f.+/.test(t))) { sawExpr = true; continue; }
			if (!afterDash && t.startsWith("-") && t !== "-") continue;
			if (!sawExpr) { sawExpr = true; continue; }
			if (t !== "-") files.push(t);
		}
	} else if (head === "awk" || head === "gawk" || head === "mawk" || head === "nawk") {
		let sawProg = false;
		let afterDash = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (!afterDash && t === "--") { afterDash = true; continue; }
			if (!afterDash && (t === "-f" || t === "--file") && i + 1 < tokens.length) { sawProg = true; i++; continue; }
			if (!afterDash && (t === "-F" || t === "-v" || t === "--assign") && i + 1 < tokens.length) { i++; continue; }
			if (!afterDash && t.startsWith("-") && t !== "-") continue;
			if (!sawProg) { sawProg = true; continue; }
			if (t !== "-" && !ASSIGN_TOK_RE.test(t)) files.push(t);
		}
	} else if (head === "cut") {
		let afterDash = false;
		for (let i = 1; i < tokens.length; i++) {
			const t = tokens[i];
			if (!afterDash && t === "--") { afterDash = true; continue; }
			if (!afterDash && (t === "-d" || t === "--delimiter" || t === "--output-delimiter" || t === "-f" || t === "--fields" || t === "-c" || t === "--characters" || t === "-b" || t === "--bytes") && i + 1 < tokens.length) { i++; continue; }
			if (!afterDash && t.startsWith("-") && t !== "-") continue;
			if (t !== "-") files.push(t);
		}
	}
	return files;
}

function extractPipedPayload(clauses, cIdx, clauseChdirs = [], baseCwd = "") {
	for (let p = cIdx - 1; p >= 0; p--) {
		const prevClause = clauses[p];
		const relocatedPrev = relocateLeadingRedirections(stripGroupTokens(cloneClauseWithQuotes(prevClause, true)));
		const strippedPrev = stripRedirections(relocatedPrev);
		const prevToks = unwrapPipeStageTokens(strippedPrev);
		if (!prevToks.length) continue;
		const prevHead = path.basename(prevToks[0] || "").toLowerCase();
		if (prevHead === "echo") {
			let idx = 1;
			let interpretEscapes = false;
			while (idx < prevToks.length && /^-[neE]+$/.test(prevToks[idx])) {
				if (prevToks[idx].includes("e")) interpretEscapes = true;
				if (prevToks[idx].includes("E")) interpretEscapes = false;
				idx++;
			}
			const raw = prevToks.slice(idx).join(" ");
			const payload = interpretEscapes ? unescapePrintfText(raw) : raw;
			if (payload) return { payload };
			return null;
		}
		if (prevHead === "printf") {
			const payload = formatPrintfPayload(prevToks);
			if (payload) return { payload };
			return null;
		}
		if (prevHead === "cat") {
			const catChunks = extractInputRedirsFromTokens(relocatedPrev, clauseChdirs, baseCwd);
			let sawDashStdin = false;
			let afterDash = false;
			for (let k = 1; k < prevToks.length; k++) {
				const tk = prevToks[k];
				if (!afterDash && tk === "--") { afterDash = true; continue; }
				if (!afterDash && tk.startsWith("-") && tk !== "-") continue;
				if (tk === "-") {
					sawDashStdin = true;
					continue;
				}
				const body = readShellInputFile(tk, clauseChdirs, baseCwd);
				if (body) catChunks.push(body);
			}
			if (sawDashStdin && prevClause.piped && p > 0) {
				const upstream = extractPipedPayload(clauses, p, clauseChdirs, baseCwd);
				const upstreamText = upstream ? (upstream.payload || (upstream.heredocs ? upstream.heredocs.join("\n") : "")) : "";
				if (upstreamText) catChunks.unshift(upstreamText);
			}
			if (catChunks.length > 0) return { payload: catChunks.join("\n") };
			if (Array.isArray(prevClause.heredocs) && prevClause.heredocs.length > 0) {
				return { heredocs: prevClause.heredocs.map((b) => String(b || "")).filter(Boolean) };
			}
			if (prevClause.piped) continue;
			return null;
		}
		if (/^(?:g?sed|[gmn]?awk|tr|cut)$/.test(prevHead)) {
			const fileChunks = [
				...extractInputRedirsFromTokens(relocatedPrev, clauseChdirs, baseCwd),
				...extractFilterFileOperands(prevHead, prevToks).map((f) => readShellInputFile(f, clauseChdirs, baseCwd)).filter(Boolean),
			];
			const upstream = prevClause.piped && p > 0 ? extractPipedPayload(clauses, p, clauseChdirs, baseCwd) : null;
			const upstreamText = upstream ? (upstream.payload || (upstream.heredocs ? upstream.heredocs.join("\n") : "")) : "";
			const effectiveInput = [fileChunks.join("\n"), upstreamText].filter(Boolean).join("\n");
			const mutated = extractMutatingFilterPayload(prevHead, prevToks, effectiveInput);
			const combined = [mutated, effectiveInput].filter(Boolean).join("\n");
			if (combined) return { payload: combined };
			return null;
		}
		if (/^(?:head|tail|grep|egrep|fgrep|sort|uniq)$/.test(prevHead)) {
			const fileChunks = [
				...extractInputRedirsFromTokens(relocatedPrev, clauseChdirs, baseCwd),
				...extractFilterFileOperands(prevHead, prevToks).map((f) => readShellInputFile(f, clauseChdirs, baseCwd)).filter(Boolean),
			];
			const upstream = prevClause.piped && p > 0 ? extractPipedPayload(clauses, p, clauseChdirs, baseCwd) : null;
			const upstreamText = upstream ? (upstream.payload || (upstream.heredocs ? upstream.heredocs.join("\n") : "")) : "";
			const combined = [fileChunks.join("\n"), upstreamText].filter(Boolean).join("\n");
			if (combined) return { payload: combined };
			return null;
		}
		if (Array.isArray(prevClause.heredocs) && prevClause.heredocs.length > 0) {
			return { heredocs: prevClause.heredocs.map((b) => String(b || "")).filter(Boolean) };
		}
		if (!PASSTHROUGH_PIPE_FILTERS.has(prevHead) || !prevClause.piped) break;
	}
	return null;
}

const NPM_KNOWN_BOOL_FLAGS = new Set([
	"-y", "--yes", "--no", "-q", "--quiet", "-s", "--silent", "--verbose", "--timing",
	"-ws", "--workspaces", "--include-workspace-root", "--workspaces-update",
	"--ignore-scripts", "--offline", "--prefer-offline", "--prefer-online",
	"--dry-run", "--json", "--parseable", "--long", "-l",
	"--global", "-g", "--no-save", "--save", "--save-dev", "-D", "--save-prod", "-P",
	"--save-optional", "-O", "--save-exact", "-E", "--save-peer", "--save-bundle", "-B",
	"--force", "-f", "--foreground-scripts", "--legacy-peer-deps", "--strict-peer-deps",
	"--audit", "--fund", "--progress", "--unicode", "--color", "--if-present",
	"--install-links", "--package-lock", "--package-lock-only", "--shrinkwrap",
	"--strict-ssl", "--update-notifier", "--usage", "--all", "-a", "--bun",
	"--prefer-dedupe", "--global-style", "--legacy-bundling", "--bin-links",
	"--rebuild-bundle", "--read-only", "--engine-strict", "--frozen-lockfile",
	"--production", "--prod", "--dev", "--optional", "--peer", "--ignore-existing",
	"--help", "-h", "--version", "-v", "-d", "-dd", "-ddd",
]);

const NPM_KNOWN_VALUE_FLAGS = new Set([
	"-w", "-p", "-F", "-C",
	"--package", "--workspace", "--prefix", "--cache", "--userconfig", "--globalconfig",
	"--registry", "--tag", "--loglevel", "--shell", "--script-shell", "--omit", "--include",
	"--only", "--also",
	"--scope", "--otp", "--location", "--cpu", "--os", "--libc", "--fetch-retries",
	"--fetch-timeout", "--maxsockets", "--network-timeout", "--proxy", "--https-proxy",
	"--noproxy", "--ca", "--cafile", "--cert", "--key", "--local-address", "--umask",
	"--node-options", "--before", "--install-strategy", "--audit-level", "--cache-max",
	"--cache-min", "--viewer", "--editor", "--browser", "--init-module", "--cwd", "--dir",
	"--filter",
]);

const NPM_INTERP_HEAD_RE = /^(?:py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|tsx|ts-node(?:-esm)?)(?:\.exe)?$/i;
const NPM_NON_VALUE_HEAD_RE = /^(?:x|py(?:thon|py)?(?:\d+(?:\.\d+)*)?|node(?:\d+(?:\.\d+)*)?|nodejs|bun|deno|ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|tsx|ts-node(?:-esm)?|bash|sh|zsh|dash|ksh|fish|ash|pwsh|powershell|git|env|sudo|su|doas|npx|npm|pnpm|pnpx|yarn|bunx|uv|uvx|pip|pipx|poetry|pipenv|cargo|go|make|just|ansible|ansible-playbook|exec|command|nohup|timeout|nice|setsid|tmux|screen|xargs|find|rm|shred|unlink|rmdir|truncate|mv|cp|chmod|chown|curl|wget|ssh|ssh-keygen|scp|rsync|tar|sed|awk|tee|dd|ln|mkdir|touch|cat|echo|printf|agy|claude|codex|opencode|pi|muse|gemini|goose|droid|grok|qwen|aider|cursor-agent|crush|kimi|gh|kubectl|gcloud|az|aws|vercel|wrangler|fly|flyctl|firebase|netlify|heroku|render|terraform|docker|podman|helm|railway|supabase|pulumi|serverless|sls|systemctl|service|crontab|at|batch)(?:\.exe)?$/i;

function isNpmValueFlag(tok, nextTok) {
	if (nextTok === undefined) return false;
	if (/^(?:-w|-p|-F|-C)$/.test(tok) || /^-(?!-)[A-Za-z]*p$/.test(tok)) return true;
	if (tok.startsWith("--") && !tok.includes("=")) {
		const nextStr = String(nextTok);
		if (tok === "--color") return /^(?:always|true|false)$/i.test(nextStr);
		if (NPM_KNOWN_BOOL_FLAGS.has(tok) || tok.startsWith("--no-")) return false;
		if (nextStr.startsWith("-")) return false;
		if (NPM_KNOWN_VALUE_FLAGS.has(tok)) return true;
		if (nextStr.includes("/") || nextStr.includes("\\")) return false;
		const nextBase = path.basename(nextStr).toLowerCase();
		if (NPM_NON_VALUE_HEAD_RE.test(nextBase)) return false;
		return true;
	}
	return false;
}

const PNPM_YARN_KNOWN_BOOL_FLAGS = new Set([
	"-r", "--recursive", "-w", "--workspace-root", "-s", "--silent", "-q", "--quiet",
	"--verbose", "--offline", "--prefer-offline", "--frozen-lockfile",
	"--ignore-scripts", "--ignore-engines", "--ignore-platform", "--ignore-optional",
	"--non-interactive", "--json", "--color", "--emoji", "--flat", "--force", "--har",
	"--link-duplicates", "--production", "--prod", "--dev", "--optional",
	"--shamefully-hoist", "--strict-peer-dependencies", "--use-stderr", "--stream",
	"--aggregate-output", "--parallel", "--shell-mode", "-c", "-y", "--yes",
	"--help", "-h", "--version", "-v",
]);

const PNPM_YARN_KNOWN_VALUE_FLAGS = new Set([
	"-F", "--filter", "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern",
	"-p", "--package", "--shell", "--store-dir", "--modules-folder", "--cache-folder",
	"--global-folder", "--global-dir", "--global-bin-dir", "--virtual-store-dir",
	"--state-dir", "--cache-dir", "--config", "--reporter", "--loglevel", "--registry",
	"--network-timeout", "--network-concurrency", "--mutex", "--proxy", "--https-proxy",
	"--cafile", "--workspace-concurrency", "--prefix", "--cache", "--userconfig", "--tag",
]);

function isPnpmYarnValueFlag(tok, nextTok, beforeSubcmd) {
	if (nextTok === undefined) return false;
	const nextStr = String(nextTok);
	if (nextStr.startsWith("-")) return false;
	if (beforeSubcmd && /^(?:exec|dlx|run)$/.test(nextStr)) return false;
	if (/^(?:-F|-p)$/.test(tok)) return true;
	if (tok.startsWith("--") && !tok.includes("=")) {
		if (PNPM_YARN_KNOWN_BOOL_FLAGS.has(tok) || tok.startsWith("--no-")) return false;
		if (PNPM_YARN_KNOWN_VALUE_FLAGS.has(tok)) return true;
		if (!beforeSubcmd) {
			if (nextStr.includes("/") || nextStr.includes("\\")) return false;
			const nextBase = path.basename(nextStr).toLowerCase();
			if (NPM_NON_VALUE_HEAD_RE.test(nextBase)) return false;
		}
		return true;
	}
	return false;
}

function parsePnpmYarnRunner(tokens, startIdx, allowRun = false) {
	const chdirs = [];
	let shellMode = false;
	let idx = startIdx;
	while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
		const tok = String(tokens[idx] || "");
		if (tok === "--") return { isExec: false, nextIdx: idx, chdirs, shellCmd: null };
		if ((tok === "-C" || tok === "--dir" || tok === "--cwd") && idx + 1 < tokens.length) {
			chdirs.push(String(tokens[idx + 1]));
			idx += 2;
			continue;
		}
		if (tok.startsWith("--dir=") || tok.startsWith("--cwd=")) {
			chdirs.push(tok.slice(tok.indexOf("=") + 1));
			idx += 1;
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			chdirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (tok === "-c" || tok === "--shell-mode" || tok === "--shell-mode=true" || /^-(?!-)[A-Za-z]*c[A-Za-z]*$/.test(tok)) {
			shellMode = true;
			idx += 1;
			continue;
		}
		if (tok === "--no-shell-mode" || tok === "--shell-mode=false") {
			shellMode = false;
			idx += 1;
			continue;
		}
		if (isPnpmYarnValueFlag(tok, tokens[idx + 1], true)) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	if (idx >= tokens.length) return { isExec: false, nextIdx: idx, chdirs, shellCmd: null };
	const sub = String(tokens[idx] || "");
	const isExecSub = sub === "exec" || sub === "dlx" || (allowRun && sub === "run");
	if (!isExecSub) return { isExec: false, nextIdx: idx, chdirs, shellCmd: null };
	idx += 1;
	while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
		const tok = String(tokens[idx] || "");
		if (tok === "--") { idx += 1; break; }
		if ((tok === "-C" || tok === "--dir" || tok === "--cwd") && idx + 1 < tokens.length) {
			chdirs.push(String(tokens[idx + 1]));
			idx += 2;
			continue;
		}
		if (tok.startsWith("--dir=") || tok.startsWith("--cwd=")) {
			chdirs.push(tok.slice(tok.indexOf("=") + 1));
			idx += 1;
			continue;
		}
		if (tok.startsWith("-C") && tok.length > 2) {
			chdirs.push(tok.slice(2));
			idx += 1;
			continue;
		}
		if (sub === "exec" && (tok === "-c" || tok === "--shell-mode" || tok === "--shell-mode=true" || /^-(?!-)[A-Za-z]*c[A-Za-z]*$/.test(tok))) {
			shellMode = true;
			idx += 1;
			continue;
		}
		if (sub === "exec" && (tok === "--no-shell-mode" || tok === "--shell-mode=false")) {
			shellMode = false;
			idx += 1;
			continue;
		}
		if (isPnpmYarnValueFlag(tok, tokens[idx + 1], false)) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	const shellCmd = (sub === "exec" && shellMode && idx < tokens.length)
		? tokens.slice(idx).map((t) => String(t)).join(" ")
		: null;
	return { isExec: true, nextIdx: idx, chdirs, sub, shellCmd };
}

function scanNpmFlagLoop(tokens, startIdx) {
	let idx = startIdx;
	let callCmd = null;
	let callFlag = "";
	let sawDashDash = false;
	let sawPackageFlag = false;
	while (idx < tokens.length && String(tokens[idx] || "").startsWith("-")) {
		const tok = String(tokens[idx] || "");
		if (tok === "--") { idx += 1; sawDashDash = true; break; }
		if (tok === "-p" || tok === "--package" || tok.startsWith("--package=") || /^-(?!-)[A-Za-z]*p$/.test(tok)) {
			sawPackageFlag = true;
		}
		if ((tok === "-c" || tok === "--call" || /^-(?!-)[A-Za-z]*c$/.test(tok)) && idx + 1 < tokens.length) {
			callCmd = String(tokens[idx + 1] || "");
			callFlag = tok;
			idx += 2;
			continue;
		}
		if (tok.startsWith("--call=")) {
			callCmd = tok.slice("--call=".length);
			callFlag = "--call=";
			idx += 1;
			continue;
		}
		const eqCall = /^-(?!-)[A-Za-z]*c=([\s\S]*)$/.exec(tok);
		if (eqCall) {
			callCmd = eqCall[1];
			callFlag = tok.slice(0, tok.indexOf("=") + 1);
			idx += 1;
			continue;
		}
		if (isNpmValueFlag(tok, tokens[idx + 1])) {
			idx += 2;
			continue;
		}
		idx += 1;
	}
	return { idx, callCmd, callFlag, sawDashDash, sawPackageFlag };
}

function scanPreDashDashCall(tokens, startIdx) {
	if (startIdx < tokens.length) {
		const firstBase = path.basename(String(tokens[startIdx] || "")).toLowerCase();
		if (NPM_INTERP_HEAD_RE.test(firstBase)) return { callCmd: null, callFlag: "" };
	}
	for (let k = startIdx; k < tokens.length; k++) {
		const tok = String(tokens[k] || "");
		if (tok === "--") break;
		if ((tok === "-c" || tok === "--call" || /^-(?!-)[A-Za-z]*c$/.test(tok)) && k + 1 < tokens.length) {
			return { callCmd: String(tokens[k + 1] || ""), callFlag: tok };
		}
		if (tok.startsWith("--call=")) {
			return { callCmd: tok.slice("--call=".length), callFlag: "--call=" };
		}
		const eqCall = /^-(?!-)[A-Za-z]*c=([\s\S]*)$/.exec(tok);
		if (eqCall) {
			return { callCmd: eqCall[1], callFlag: tok.slice(0, tok.indexOf("=") + 1) };
		}
		if (isNpmValueFlag(tok, tokens[k + 1])) {
			k += 1;
			continue;
		}
	}
	return { callCmd: null, callFlag: "" };
}

function parseNpmRunner(tokens, startIdx, isNpm) {
	const first = scanNpmFlagLoop(tokens, startIdx);
	let callCmd = first.callCmd;
	let callFlag = first.callFlag;
	if (!isNpm) {
		if (callCmd === null && !first.sawDashDash && first.sawPackageFlag) {
			const extra = scanPreDashDashCall(tokens, first.idx);
			if (extra.callCmd !== null) { callCmd = extra.callCmd; callFlag = extra.callFlag; }
		}
		return { isExec: true, nextIdx: first.idx, callCmd, callFlag };
	}
	if (first.sawDashDash || first.idx >= tokens.length) {
		return { isExec: false, nextIdx: first.idx, callCmd: null, callFlag: "" };
	}
	const sub = String(tokens[first.idx] || "");
	if (sub !== "exec" && sub !== "x") {
		return { isExec: false, nextIdx: first.idx, callCmd: null, callFlag: "" };
	}
	const second = scanNpmFlagLoop(tokens, first.idx + 1);
	if (second.callCmd !== null) { callCmd = second.callCmd; callFlag = second.callFlag; }
	if (callCmd === null && !second.sawDashDash && (first.sawPackageFlag || second.sawPackageFlag)) {
		const extra = scanPreDashDashCall(tokens, second.idx);
		if (extra.callCmd !== null) { callCmd = extra.callCmd; callFlag = extra.callFlag; }
	}
	return { isExec: true, nextIdx: second.idx, callCmd, callFlag };
}

const NODE_VALUE_FLAGS = new Set([
	"--redirect-warnings", "--input-type", "--conditions", "-C", "--env-file", "--env-file-if-exists",
	"--openssl-config", "--import", "--loader", "--experimental-loader", "-r", "--require",
	"--title", "--max-old-space-size", "--max-old-space-size-percentage", "--max-semi-space-size",
	"--diagnostic-dir", "--heapsnapshot-signal", "--heapsnapshot-near-heap-limit",
	"--dns-result-order", "--tls-cipher-list", "--tls-keylog",
	"--report-dir", "--report-directory", "--report-filename", "--report-signal", "--icu-data-dir",
	"--disable-warning", "--disable-proto", "--inspect-port",
	"--debug-port", "--inspect-publish-uid",
	"--cpu-prof-dir", "--cpu-prof-name", "--cpu-prof-interval",
	"--heap-prof-dir", "--heap-prof-name", "--heap-prof-interval", "--experimental-policy", "--policy-integrity",
	"--preload", "--max-http-header-size", "--secure-heap", "--secure-heap-min",
	"--unhandled-rejections", "--v8-pool-size", "--use-largepages",
	"--trace-event-categories", "--trace-event-file-pattern", "--experimental-specifier-resolution",
	"--watch-path", "--watch-kill-signal", "--test-timeout", "--test-shard", "--test-concurrency",
	"--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination",
	"--test-coverage-branches", "--test-coverage-functions", "--test-coverage-lines",
	"--test-coverage-include", "--test-coverage-exclude", "--test-rerun-failures",
	"--localstorage-file", "--experimental-default-type",
	"--allow-fs-read", "--allow-fs-write", "--build-snapshot-config",
	"--experimental-config-file", "--experimental-sea-config", "--experimental-test-isolation",
	"--network-family-autoselection-attempt-timeout", "--run", "--snapshot-blob",
	"--trace-require-module", "--tsconfig", "-P", "--project",
]);

function readPreloadScriptBody(rawSpec, dirs, baseCwd, readFn = readShellInputFile, extraExts = [".js", ".cjs", ".mjs", ".ts"], includeDirs = []) {
	const raw = String(rawSpec || "").trim();
	if (!raw) return null;
	if (/^data:/i.test(raw)) {
		const comma = raw.indexOf(",");
		if (comma < 0) return null;
		const meta = raw.slice(5, comma);
		const data = raw.slice(comma + 1);
		try {
			return /;base64/i.test(meta) ? Buffer.from(data, "base64").toString("utf8") : decodeURIComponent(data);
		} catch {
			return data;
		}
	}
	const spec = /^file:\/\//i.test(raw) ? raw.replace(/^file:\/\//i, "") : raw;
	const tryRead = (candidate) => {
		const direct = readFn(candidate, dirs, baseCwd);
		if (direct) return direct;
		if (!/\.[A-Za-z0-9]+$/.test(candidate)) {
			for (const ext of extraExts) {
				const body = readFn(`${candidate}${ext}`, dirs, baseCwd);
				if (body) return body;
			}
		}
		return null;
	};
	const fromCwd = tryRead(spec);
	if (fromCwd) return fromCwd;
	if (Array.isArray(includeDirs) && includeDirs.length > 0 && !path.isAbsolute(spec)) {
		for (const incDir of includeDirs) {
			if (!incDir || /[$`]/.test(incDir)) continue;
			const fromInc = tryRead(path.join(incDir, spec));
			if (fromInc) return fromInc;
		}
	}
	return null;
}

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

const JS_REGEX_ALLOW_PREV = new Set(["", "expr_op", "stmt_op", "arrow", "ctrl_close", "expr_kw", "expr_kw_nl", "stmt_kw"]);

function stripTrailingJsComments(text) {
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
	for (let k = 0; k < s.length; k++) {
		const ch = s[k];
		if (lq) {
			if (ch === "\\" && k + 1 < s.length) { k++; lastCodeEnd = k + 1; continue; }
			if (lq === "`" && ch === "$" && s[k + 1] === "{") { tplDepths.push(1); lq = ""; prevTok = "expr_op"; asyncWasExpr = false; k++; lastCodeEnd = k + 1; continue; }
			if (ch === lq) { lq = ""; prevTok = "val"; asyncWasExpr = false; }
			lastCodeEnd = k + 1;
			continue;
		}
		if (ch === "/" && s[k + 1] === "/") {
			k += 2;
			while (k < s.length && s[k] !== "\n" && s[k] !== "\r") k++;
			k--;
			continue;
		}
		if (ch === "/" && s[k + 1] === "*") {
			const endB = s.indexOf("*/", k + 2);
			if (endB < 0) break;
			if (/[\n\r]/.test(s.slice(k + 2, endB))) {
				if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
				asyncWasExpr = false;
			}
			k = endB + 1;
			continue;
		}
		if (ch === "\n" || ch === "\r") {
			if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
			asyncWasExpr = false;
			continue;
		}
		if (/\s/.test(ch)) continue;
		if (ch === "'" || ch === '"' || ch === "`") { lq = ch; prevTok = "val"; asyncWasExpr = false; lastCodeEnd = k + 1; continue; }
		if (ch === "/" && JS_REGEX_ALLOW_PREV.has(prevTok)) {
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
		if (/[A-Za-z_$]/.test(ch)) {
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
			if (ch === "{") tplDepths[tplDepths.length - 1]++;
			else if (ch === "}") {
				tplDepths[tplDepths.length - 1]--;
				if (tplDepths[tplDepths.length - 1] === 0) { tplDepths.pop(); lq = "`"; prevTok = "val"; lastCodeEnd = k + 1; continue; }
			}
		}
		if (ch === "(") { parenStack.push(prevTok === "ctrl" || prevTok === "ctrl_for"); prevTok = "expr_op"; }
		else if (ch === ")") {
			prevTok = parenStack.pop() ? "ctrl_close" : "val";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth > parenStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length) ternaryStack.pop();
			const topFn = pendingExprBrace[pendingExprBrace.length - 1];
			if (topFn && topFn.kind === "fn" && topFn.parenDepth === parenStack.length && topFn.braceDepth === braceStack.length) topFn.sawParams = true;
		}
		else if (ch === "{") {
			const topHdr = pendingExprBrace[pendingExprBrace.length - 1];
			const isPendingExprBody = Boolean(topHdr && topHdr.parenDepth === parenStack.length && topHdr.braceDepth === braceStack.length && (topHdr.kind === "class" || topHdr.sawParams));
			if (isPendingExprBody) pendingExprBrace.pop();
			braceStack.push(isPendingExprBody ? "expr_block" : ((prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl") ? "obj" : "block"));
			prevTok = "stmt_op";
		}
		else if (ch === "}") {
			const closedBrace = braceStack.pop();
			prevTok = (closedBrace === "obj" || closedBrace === "expr_block") ? "val" : "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth > braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length) ternaryStack.pop();
		}
		else if (ch === ";") {
			prevTok = "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth === parenStack.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth === braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth === parenStack.length && ternaryStack[ternaryStack.length - 1].braceDepth === braceStack.length) ternaryStack.pop();
		}
		else if (ch === "=" && s[k + 1] === ">") { k++; prevTok = "arrow"; lastCodeEnd = k + 1; continue; }
		else if (ch === "." && s[k + 1] === "." && s[k + 2] === ".") { k += 2; prevTok = "expr_op"; lastCodeEnd = k + 1; continue; }
		else if (ch === ".") { prevTok = "."; }
		else if (ch === "?" && s[k + 1] === "?") { k++; prevTok = "expr_op"; lastCodeEnd = k + 1; continue; }
		else if (ch === "?" && s[k + 1] === "." && !/[0-9]/.test(s[k + 2] || "")) { k++; prevTok = "."; lastCodeEnd = k + 1; continue; }
		else if (ch === "?") { ternaryStack.push({ parenDepth: parenStack.length, braceDepth: braceStack.length }); prevTok = "expr_op"; }
		else if (ch === ":") {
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
		else if ((ch === "+" || ch === "-") && s[k + 1] === ch) { k++; prevTok = ch === "+" ? "++" : "--"; lastCodeEnd = k + 1; continue; }
		else if (/[=[,!|&+\-*%^~<>\/]/.test(ch)) { prevTok = "expr_op"; }
		else { prevTok = "val"; }
		lastCodeEnd = k + 1;
	}
	return s.slice(0, lastCodeEnd);
}

function stripTrailingJsSameLineComments(text) {
	const s = String(text || "");
	let lastCodeEnd = 0;
	let sawNewline = false;
	let lq = "";
	let prevTok = "";
	const tplDepths = [];
	const parenStack = [];
	const braceStack = [];
	const pendingExprBrace = [];
	const ternaryStack = [];
	let asyncWasExpr = false;
	for (let k = 0; k < s.length; k++) {
		const ch = s[k];
		if (lq) {
			if (ch === "\\" && k + 1 < s.length) { k++; lastCodeEnd = k + 1; sawNewline = false; continue; }
			if (lq === "`" && ch === "$" && s[k + 1] === "{") { tplDepths.push(1); lq = ""; prevTok = "expr_op"; asyncWasExpr = false; k++; lastCodeEnd = k + 1; sawNewline = false; continue; }
			if (ch === lq) { lq = ""; prevTok = "val"; asyncWasExpr = false; }
			lastCodeEnd = k + 1;
			sawNewline = false;
			continue;
		}
		if (ch === "/" && s[k + 1] === "/") {
			k += 2;
			while (k < s.length && s[k] !== "\n" && s[k] !== "\r") k++;
			lastCodeEnd = k;
			sawNewline = false;
			k--;
			continue;
		}
		if (ch === "/" && s[k + 1] === "*") {
			const endB = s.indexOf("*/", k + 2);
			if (endB < 0) {
				if (/[\n\r]/.test(s.slice(k + 2))) sawNewline = true;
				break;
			}
			if (/[\n\r]/.test(s.slice(k + 2, endB))) {
				sawNewline = true;
				if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
				asyncWasExpr = false;
			}
			k = endB + 1;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") continue;
		if (ch === "\n" || ch === "\r") {
			if (prevTok === "expr_kw_nl" || prevTok === "stmt_kw_nl") prevTok = "stmt_op";
			asyncWasExpr = false;
			lastCodeEnd = k + 1;
			sawNewline = false;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") { lq = ch; prevTok = "val"; asyncWasExpr = false; lastCodeEnd = k + 1; sawNewline = false; continue; }
		if (ch === "/" && JS_REGEX_ALLOW_PREV.has(prevTok)) {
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
				sawNewline = false;
				prevTok = "val";
				asyncWasExpr = false;
				continue;
			}
		}
		if (/[A-Za-z_$]/.test(ch)) {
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
			sawNewline = false;
			continue;
		}
		asyncWasExpr = false;
		if (tplDepths.length > 0) {
			if (ch === "{") tplDepths[tplDepths.length - 1]++;
			else if (ch === "}") {
				tplDepths[tplDepths.length - 1]--;
				if (tplDepths[tplDepths.length - 1] === 0) { tplDepths.pop(); lq = "`"; prevTok = "val"; lastCodeEnd = k + 1; sawNewline = false; continue; }
			}
		}
		if (ch === "(") { parenStack.push(prevTok === "ctrl" || prevTok === "ctrl_for"); prevTok = "expr_op"; }
		else if (ch === ")") {
			prevTok = parenStack.pop() ? "ctrl_close" : "val";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth > parenStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth > parenStack.length) ternaryStack.pop();
			const topFn = pendingExprBrace[pendingExprBrace.length - 1];
			if (topFn && topFn.kind === "fn" && topFn.parenDepth === parenStack.length && topFn.braceDepth === braceStack.length) topFn.sawParams = true;
		}
		else if (ch === "{") {
			const topHdr = pendingExprBrace[pendingExprBrace.length - 1];
			const isPendingExprBody = Boolean(topHdr && topHdr.parenDepth === parenStack.length && topHdr.braceDepth === braceStack.length && (topHdr.kind === "class" || topHdr.sawParams));
			if (isPendingExprBody) pendingExprBrace.pop();
			braceStack.push(isPendingExprBody ? "expr_block" : ((prevTok === "expr_op" || prevTok === "expr_kw" || prevTok === "expr_kw_nl") ? "obj" : "block"));
			prevTok = "stmt_op";
		}
		else if (ch === "}") {
			const closedBrace = braceStack.pop();
			prevTok = (closedBrace === "obj" || closedBrace === "expr_block") ? "val" : "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth > braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].braceDepth > braceStack.length) ternaryStack.pop();
		}
		else if (ch === ";") {
			prevTok = "stmt_op";
			while (pendingExprBrace.length && pendingExprBrace[pendingExprBrace.length - 1].parenDepth === parenStack.length && pendingExprBrace[pendingExprBrace.length - 1].braceDepth === braceStack.length) pendingExprBrace.pop();
			while (ternaryStack.length && ternaryStack[ternaryStack.length - 1].parenDepth === parenStack.length && ternaryStack[ternaryStack.length - 1].braceDepth === braceStack.length) ternaryStack.pop();
		}
		else if (ch === "=" && s[k + 1] === ">") { k++; prevTok = "arrow"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === "." && s[k + 1] === "." && s[k + 2] === ".") { k += 2; prevTok = "expr_op"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === ".") { prevTok = "."; }
		else if (ch === "?" && s[k + 1] === "?") { k++; prevTok = "expr_op"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === "?" && s[k + 1] === "." && !/[0-9]/.test(s[k + 2] || "")) { k++; prevTok = "."; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (ch === "?") { ternaryStack.push({ parenDepth: parenStack.length, braceDepth: braceStack.length }); prevTok = "expr_op"; }
		else if (ch === ":") {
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
		else if ((ch === "+" || ch === "-") && s[k + 1] === ch) { k++; prevTok = ch === "+" ? "++" : "--"; lastCodeEnd = k + 1; sawNewline = false; continue; }
		else if (/[=[,!|&+\-*%^~<>\/]/.test(ch)) { prevTok = "expr_op"; }
		else { prevTok = "val"; }
		lastCodeEnd = k + 1;
		sawNewline = false;
	}
	return { text: s.slice(0, lastCodeEnd), sawNewline, prevTok };
}

function endsWithJsControlKeyword(text) {
	const cleaned = stripTrailingJsComments(text);
	const m = cleaned.match(/(?:^|[^A-Za-z0-9_$])(if|while|for|with|await)$/);
	if (!m) return false;
	const beforeKw = stripTrailingJsComments(cleaned.slice(0, cleaned.length - m[1].length));
	if (beforeKw.endsWith(".")) return false;
	if (m[1] === "await") {
		const fm = beforeKw.match(/(?:^|[^A-Za-z0-9_$])(for)$/);
		if (!fm) return false;
		return !stripTrailingJsComments(beforeKw.slice(0, beforeKw.length - 3)).endsWith(".");
	}
	return true;
}

function endsWithJsRegexKeyword(text, includeBreakContinue = false) {
	const cleaned = stripTrailingJsComments(text);
	const re = includeBreakContinue
		? /(?:^|[^A-Za-z0-9_$])(return|throw|case|in|of|instanceof|extends|typeof|void|delete|yield|await|new|else|do|default|break|continue)$/
		: /(?:^|[^A-Za-z0-9_$])(return|throw|case|in|of|instanceof|extends|typeof|void|delete|yield|await|new|else|do|default)$/;
	const m = cleaned.match(re);
	if (!m) return false;
	const beforeKw = stripTrailingJsComments(cleaned.slice(0, cleaned.length - m[1].length));
	return !beforeKw.endsWith(".");
}

function classifyJsRegexPrev(prevText) {
	const raw = String(prevText || "");
	const { text: t, sawNewline, prevTok } = stripTrailingJsSameLineComments(raw);
	if (!t || prevTok === "") return "yes";
	if (sawNewline || /[\n\r]$/.test(t)) {
		if (JS_REGEX_ALLOW_PREV.has(prevTok) || prevTok === "stmt_kw_nl") return "yes";
		return "nl_after_expr";
	}
	return JS_REGEX_ALLOW_PREV.has(prevTok) ? "yes" : "no";
}

function canStartJsRegex(prevText) {
	return classifyJsRegexPrev(prevText) !== "no";
}

function scanJsRegexLiteral(src, idx, prevText) {
	if (src[idx] !== "/") return -1;
	const next = src[idx + 1];
	if (!next || next === "/" || next === "*" || next === "\n" || next === "\r") return -1;
	const prevKind = classifyJsRegexPrev(prevText);
	if (prevKind === "no") return -1;
	const nlAfterExpr = prevKind === "nl_after_expr";
	if (nlAfterExpr && (next === " " || next === "\t")) return -1;
	let inClass = false;
	for (let j = idx + 1; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\n" || ch === "\r") return -1;
		if (ch === "\\" && j + 1 < src.length && src[j + 1] !== "\n" && src[j + 1] !== "\r") { j++; continue; }
		if (nlAfterExpr && (ch === '"' || ch === "'" || ch === "`")) return -1;
		if (ch === "[" && !inClass) { inClass = true; continue; }
		if (ch === "]" && inClass) { inClass = false; continue; }
		if (nlAfterExpr && !inClass && (ch === ";" || ch === "(" || ch === "+" || ch === "-" || ch === "*" || ch === ",")) return -1;
		if (ch === "/" && !inClass) {
			if (nlAfterExpr) {
				const afterClose = src[j + 1] || "";
				if (afterClose === "*" || afterClose === "/") return -1;
				const body = src.slice(idx + 1, j);
				if (/^\s*(?:\d+(?:\.\d+)?|[A-Za-z_$][A-Za-z0-9_$]*)\s*$/.test(body) && /^[0-9(\s]/.test(afterClose)) return -1;
			}
			while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
			return j;
		}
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
			const re = scanRubyRegexLiteral(src, i);
			if (re) { i = re.end; continue; }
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
		const openCand = src[delimPos];
		if ((openCand === "+" || openCand === "-") && delimPos + 1 < src.length && /\d/.test(src[delimPos + 1])) return null;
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
	return { end: j < src.length ? j : src.length - 1, bodyStart: delimPos + 1, bodyEnd: j < src.length ? j : src.length, type, interps };
}

function scanRubyRegexLiteral(src, idx) {
	if (src[idx] !== "/") return null;
	const next = src[idx + 1];
	if (!next || next === "/" || next === "*" || next === "=" || next === " " || next === "\t" || next === "\n" || next === "\r") return null;
	if (idx > 0 && /[A-Za-z0-9_$\)\]]/.test(src[idx - 1])) return null;
	const interps = [];
	let inClass = false;
	for (let j = idx + 1; j < src.length; j++) {
		const ch = src[j];
		if (ch === "\\" && j + 1 < src.length) { j++; continue; }
		if (ch === "#" && src[j + 1] === "{") {
			const endBrace = scanBalancedRubyInterp(src, j + 1);
			interps.push(src.slice(j + 2, endBrace));
			j = endBrace;
			continue;
		}
		if (ch === "\n" || ch === "\r") return null;
		if (ch === "[") { inClass = true; continue; }
		if (ch === "]") { inClass = false; continue; }
		if (ch === "/" && !inClass) {
			while (j + 1 < src.length && /[a-z]/i.test(src[j + 1])) j++;
			return { end: j, interps };
		}
	}
	return null;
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
			const re = scanRubyRegexLiteral(src, i);
			if (re) {
				for (const expr of re.interps) {
					found.push(expr);
					found.push(...extractRubyInterpolations(expr, depth + 1));
				}
				i = re.end;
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

function stripScriptComments(srcStr, opts = {}) {
	const s = String(srcStr || "");
	const isHashCommentLang = Boolean(opts.isHashCommentLang);
	const isRuby = Boolean(opts.isRuby);
	const isPython = opts.isPython !== undefined ? Boolean(opts.isPython) : (isHashCommentLang && !isRuby);
	const stripJsComments = opts.stripJsComments !== undefined ? Boolean(opts.stripJsComments) : !isHashCommentLang;
	let res = "";
	let qc = "";
	const tplBraceDepths = [];
	for (let ci = 0; ci < s.length; ci++) {
		const ch = s[ci];
		if (qc) {
			res += ch;
			if (ch === "\\" && ci + 1 < s.length) { res += s[++ci]; continue; }
			if (qc === "`" && stripJsComments && !isRuby && ch === "$" && s[ci + 1] === "{") {
				res += s[++ci];
				tplBraceDepths.push(1);
				qc = "";
				continue;
			}
			if (ch === qc) qc = "";
			continue;
		}
		if (isRuby && (ch === "?" || ch === "$")) {
			const rbEnd = skipRubyCharOrGlobal(s, ci);
			if (rbEnd >= 0) {
				res += '""';
				ci = rbEnd;
				continue;
			}
		}
		if (isRuby && ch === "%" && s[ci + 1] !== "x") {
			const pct = scanRubyPercentLiteral(s, ci);
			if (pct) {
				if (pct.type === "q" || pct.type === "Q" || pct.type === "") {
					const inner = s.slice(pct.bodyStart, pct.bodyEnd);
					res += `"${inner.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
				} else {
					res += '""';
				}
				ci = pct.end;
				continue;
			}
		}
		if (isRuby && ch === "/") {
			const re = scanRubyRegexLiteral(s, ci);
			if (re) {
				res += '""';
				ci = re.end;
				continue;
			}
		}
		if (isPython && (ch === "'" || ch === '"')) {
			const isTriple = s.slice(ci, ci + 3) === ch.repeat(3);
			let pStart = ci;
			while (pStart > 0 && /[rRbBuUfF]/.test(s[pStart - 1]) && ci - pStart < 2) pStart--;
			const pyPrefix = (pStart === 0 || !/[A-Za-z0-9_]/.test(s[pStart - 1])) ? s.slice(pStart, ci) : "";
			const isPyFStr = /[fF]/.test(pyPrefix);
			if (isTriple || isPyFStr) {
				const scanPyExprForStrip = (braceIdx, escQ, depth) => {
					if (depth > 16) return { out: s.slice(braceIdx), end: s.length };
					let out = "{";
					let i = braceIdx + 1;
					let eDepth = 1;
					let pDepth = 0;
					let inFmt = false;
					while (i < s.length && eDepth > 0) {
						const ec = s[i];
						if (!inFmt) {
							if (ec === "#") {
								while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
								if (i < s.length) { out += s[i]; i++; }
								continue;
							}
							if (ec === "'" || ec === '"') {
								const sr = scanPyStrForStrip(i, escQ, depth + 1);
								out += sr.out;
								i = sr.end;
								continue;
							}
							if (ec === "(" || ec === "[") { pDepth++; out += ec; i++; continue; }
							if (ec === ")" || ec === "]") { if (pDepth > 0) pDepth--; out += ec; i++; continue; }
							if (ec === "{") { eDepth++; out += ec; i++; continue; }
							if (ec === "}") { eDepth--; out += ec; i++; if (eDepth === 0) return { out, end: i }; continue; }
							if (ec === ":" && eDepth === 1 && pDepth === 0) { inFmt = true; out += ec; i++; continue; }
							out += ec === escQ ? "\\" + escQ : ec;
							i++;
						} else {
							if (ec === "{") {
								const er = scanPyExprForStrip(i, escQ, depth + 1);
								out += er.out;
								i = er.end;
								continue;
							}
							if (ec === "}") { out += "}"; return { out, end: i + 1 }; }
							out += ec === escQ ? "\\" + escQ : ec;
							i++;
						}
					}
					return { out, end: i };
				};
				const scanPyStrForStrip = (startIdx, escQ, depth) => {
					const qch = s[startIdx];
					const triple = s.slice(startIdx, startIdx + 3) === qch.repeat(3);
					const delim = triple ? qch.repeat(3) : qch;
					let ps = startIdx;
					while (ps > 0 && /[rRbBuUfF]/.test(s[ps - 1]) && startIdx - ps < 2) ps--;
					const pfx = (ps === 0 || !/[A-Za-z0-9_]/.test(s[ps - 1])) ? s.slice(ps, startIdx) : "";
					const fStr = /[fF]/.test(pfx);
					const emitDelim = depth === 0 ? delim : (qch === escQ ? "\\" + escQ : qch).repeat(delim.length);
					let out = emitDelim;
					let i = startIdx + delim.length;
					if (depth > 16) return { out: out + s.slice(i), end: s.length };
					while (i < s.length) {
						const c = s[i];
						if (c === "\\" && i + 1 < s.length && (!fStr || s[i + 1] !== "{")) {
							out += "\\" + s[i + 1];
							i += 2;
							continue;
						}
						if (fStr && c === "{") {
							if (s[i + 1] === "{") {
								out += "{{";
								i += 2;
								continue;
							}
							const er = scanPyExprForStrip(i, escQ, depth + 1);
							out += er.out;
							i = er.end;
							continue;
						}
						if (s.slice(i, i + delim.length) === delim) {
							out += emitDelim;
							return { out, end: i + delim.length };
						}
						if (!triple && (c === "\n" || c === "\r")) {
							return { out, end: i };
						}
						out += c === escQ ? "\\" + escQ : c;
						i++;
					}
					return { out, end: s.length };
				};
				const sr = scanPyStrForStrip(ci, ch, 0);
				res += sr.out;
				ci = sr.end - 1;
				continue;
			}
		}
		if (ch === "'" || ch === '"' || ch === "`") { qc = ch; res += ch; continue; }
		if (isHashCommentLang && ch === "#") {
			while (ci < s.length && s[ci] !== "\n" && s[ci] !== "\r") ci++;
			if (ci < s.length) res += s[ci];
			continue;
		}
		if (stripJsComments && ch === "/" && s[ci + 1] === "/") {
			while (ci < s.length && s[ci] !== "\n" && s[ci] !== "\r") ci++;
			if (ci < s.length) res += s[ci];
			continue;
		}
		if (stripJsComments && ch === "/" && s[ci + 1] === "*") {
			const endC = s.indexOf("*/", ci + 2);
			res += " ";
			ci = endC < 0 ? s.length - 1 : endC + 1;
			continue;
		}
		if (stripJsComments && !isRuby && ch === "/") {
			const jsReEnd = scanJsRegexLiteral(s, ci, res);
			if (jsReEnd >= 0) {
				res += "/_/";
				ci = jsReEnd;
				continue;
			}
		}
		if (tplBraceDepths.length > 0) {
			if (ch === "{") {
				tplBraceDepths[tplBraceDepths.length - 1]++;
			} else if (ch === "}") {
				tplBraceDepths[tplBraceDepths.length - 1]--;
				if (tplBraceDepths[tplBraceDepths.length - 1] === 0) {
					tplBraceDepths.pop();
					qc = "`";
				}
			}
		}
		res += ch;
	}
	return res;
}

function parseRubyOptFlags(rawVal) {
	const includeDirs = [];
	const reqArgs = [];
	const str = String(rawVal || "").trim();
	if (!str) return { includeDirs, reqArgs };
	const toks = [];
	let cur = "";
	let q = "";
	for (let i = 0; i < str.length; i++) {
		const ch = str[i];
		if (q) {
			if (q === '"' && ch === "\\" && i + 1 < str.length) { cur += str[++i]; continue; }
			if (ch === q) { q = ""; continue; }
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') { q = ch; continue; }
		if (ch === "\\" && i + 1 < str.length) { cur += str[++i]; continue; }
		if (/\s/.test(ch)) {
			if (cur) { toks.push(cur); cur = ""; }
			continue;
		}
		cur += ch;
	}
	if (cur) toks.push(cur);
	for (let k = 0; k < toks.length; k++) {
		const tok = toks[k];
		if (tok.startsWith("--include=")) {
			for (const d of tok.slice("--include=".length).split(path.delimiter)) {
				if (d.trim()) includeDirs.push(d.trim());
			}
			continue;
		}
		if (tok === "--include" && k + 1 < toks.length) {
			for (const d of toks[++k].split(path.delimiter)) {
				if (d.trim()) includeDirs.push(d.trim());
			}
			continue;
		}
		if (tok.startsWith("--require=")) {
			const r = tok.slice("--require=".length).trim();
			if (r) reqArgs.push(r);
			continue;
		}
		if (tok === "--require" && k + 1 < toks.length) {
			const r = toks[++k].trim();
			if (r) reqArgs.push(r);
			continue;
		}
		if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
			for (let pos = 1; pos < tok.length; pos++) {
				const c = tok[pos];
				if (c === "I") {
					const val = tok.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
					for (const d of String(val).split(path.delimiter)) {
						if (d.trim()) includeDirs.push(d.trim());
					}
					break;
				}
				if (c === "r") {
					const val = tok.slice(pos + 1) || (k + 1 < toks.length ? toks[++k] : "");
					if (val && String(val).trim()) reqArgs.push(String(val).trim());
					break;
				}
			}
		}
	}
	return { includeDirs, reqArgs };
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

function scanJsTemplateLiteral(src, startIdx, found = null, nestDepth = 0) {
	if (nestDepth > 12) return src.length - 1;
	let j = startIdx + 1;
	for (; j < src.length; j++) {
		const c = src[j];
		if (c === "\\" && j + 1 < src.length) { j++; continue; }
		if (c === "`") return j;
		if (c === "$" && src[j + 1] === "{") {
			const exprStart = j + 2;
			let bDepth = 1;
			let k = exprStart;
			for (; k < src.length && bDepth > 0; k++) {
				const kc = src[k];
				if (kc === "/" && src[k + 1] === "/") {
					while (k + 1 < src.length && src[k + 1] !== "\n" && src[k + 1] !== "\r") k++;
					continue;
				}
				if (kc === "/" && src[k + 1] === "*") {
					const endC = src.indexOf("*/", k + 2);
					k = endC < 0 ? src.length - 1 : endC + 1;
					continue;
				}
				if (kc === "'" || kc === '"') {
					const q = kc;
					for (k++; k < src.length; k++) {
						if (src[k] === "\\" && k + 1 < src.length) { k++; continue; }
						if (src[k] === q) break;
					}
					continue;
				}
				if (kc === "`") {
					k = scanJsTemplateLiteral(src, k, found, nestDepth + 1);
					continue;
				}
				if (kc === "/") {
					const reEnd = scanJsRegexLiteral(src, k, src.slice(exprStart, k));
					if (reEnd >= 0) { k = reEnd; continue; }
				}
				if (kc === "{") bDepth++;
				else if (kc === "}") bDepth--;
			}
			const exprEnd = bDepth === 0 ? k - 1 : k;
			const expr = src.slice(exprStart, exprEnd);
			if (found && expr) found.push(expr);
			j = k - 1;
		}
	}
	return src.length - 1;
}

function scanJsTemplateLiteralEnd(src, startIdx) {
	return scanJsTemplateLiteral(String(src || ""), startIdx, null, 0);
}

function extractJsTemplateExprs(code) {
	const src = String(code || "");
	const found = [];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (ch === "/" && src[i + 1] === "/") {
			while (i + 1 < src.length && src[i + 1] !== "\n" && src[i + 1] !== "\r") i++;
			continue;
		}
		if (ch === "/" && src[i + 1] === "*") {
			const endC = src.indexOf("*/", i + 2);
			i = endC < 0 ? src.length - 1 : endC + 1;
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
		if (ch === "/") {
			const reEnd = scanJsRegexLiteral(src, i, src.slice(0, i));
			if (reEnd >= 0) { i = reEnd; continue; }
		}
		if (ch === "`") {
			i = scanJsTemplateLiteral(src, i, found, 0);
			continue;
		}
	}
	return found;
}

function extractQuotedStringLiterals(code, depth = 0) {
	if (depth > 8) return [];
	const src = String(code || "");
	const out = [];
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if ((ch === "'" || ch === '"') && src.slice(i, i + 3) === ch.repeat(3)) {
			const delim = ch.repeat(3);
			const start = i + 3;
			let j = start;
			let closed = false;
			for (; j < src.length; j++) {
				if (src[j] === "\\" && j + 1 < src.length) { j++; continue; }
				if (src.slice(j, j + 3) === delim) { closed = true; break; }
			}
			if (closed) {
				out.push(src.slice(start, j));
				i = j + 2;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			const start = i + 1;
			let j = start;
			let closed = false;
			for (; j < src.length; j++) {
				if (src[j] === "\\" && j + 1 < src.length) { j++; continue; }
				if (src[j] === ch) { closed = true; break; }
			}
			if (closed) {
				out.push(src.slice(start, j));
				i = j;
			}
			continue;
		}
		if (ch === "`") {
			const exprs = [];
			const endIdx = scanJsTemplateLiteral(src, i, exprs, 0);
			if (endIdx > i && src[endIdx] === "`") {
				out.push(src.slice(i + 1, endIdx));
				i = endIdx;
			}
			for (const expr of exprs) {
				out.push(...extractQuotedStringLiterals(expr, depth + 1));
			}
			continue;
		}
	}
	return out;
}

function applyCompoundIsolationScopes(clauses, { getTokens, isPipedIn, isPipedOutOrBg, getScope, setScope } = {}) {
	if (!Array.isArray(clauses) || clauses.length === 0) return [];
	const stack = [];
	const ranges = [];
	let cgSeq = 0;
	const openKind = (tok) => {
		if (tok === "{") return "brace";
		if (tok === "if") return "if";
		if (tok === "for" || tok === "while" || tok === "until" || tok === "select") return "loop";
		if (tok === "case") return "case";
		return "";
	};
	const closeKind = (tok) => {
		if (tok === "}") return "brace";
		if (tok === "fi") return "if";
		if (tok === "done") return "loop";
		if (tok === "esac") return "case";
		return "";
	};
	for (let idx = 0; idx < clauses.length; idx++) {
		const cl = clauses[idx];
		const toks = getTokens ? getTokens(cl) : cl;
		if (!Array.isArray(toks) || toks.length === 0) continue;
		const q = Array.isArray(toks.quoted) ? toks.quoted : [];
		const baseScope = getScope ? String(getScope(cl) || "") : String(cl.scope || "");
		let k = 0;
		while (k < toks.length) {
			if (q[k]) break;
			if (toks[k] === "!") {
				k++;
				continue;
			}
			if (toks[k] === "time") {
				k++;
				while (k < toks.length && !q[k] && (toks[k] === "-p" || toks[k] === "--")) k++;
				continue;
			}
			const ok = openKind(toks[k]);
			if (ok) {
				stack.push({ kind: ok, startIdx: idx, baseScope, pipedIn: Boolean(isPipedIn && isPipedIn(idx)) });
				k++;
				continue;
			}
			if (toks[k] === "then" || toks[k] === "else" || toks[k] === "elif" || toks[k] === "do") {
				k++;
				continue;
			}
			const ck = closeKind(toks[k]);
			if (ck) {
				for (let s = stack.length - 1; s >= 0; s--) {
					if (stack[s].kind === ck && stack[s].baseScope === baseScope) {
						const entry = stack.splice(s, 1)[0];
						const isolated = entry.pipedIn || Boolean(isPipedOutOrBg && isPipedOutOrBg(idx));
						if (isolated) {
							ranges.push({ startIdx: entry.startIdx, endIdx: idx, baseScope, id: ++cgSeq });
						}
						break;
					}
				}
				k++;
				continue;
			}
			break;
		}
	}
	if (ranges.length > 0 && setScope) {
		for (const r of ranges) {
			for (let j = r.startIdx; j <= r.endIdx; j++) {
				const cur = getScope ? String(getScope(clauses[j]) || "") : String(clauses[j].scope || "");
				if (cur === r.baseScope || (r.baseScope === "" && cur) || cur.startsWith(`${r.baseScope}.`)) {
					const suffix = `cg${r.id}`;
					const nextScope = cur === r.baseScope
						? (r.baseScope ? `${r.baseScope}.${suffix}` : suffix)
						: (r.baseScope ? `${r.baseScope}.${suffix}${cur.slice(r.baseScope.length)}` : `${suffix}.${cur}`);
					setScope(clauses[j], nextScope);
				}
			}
		}
	}
	return ranges;
}

function createShellRubyEnvState(inheritedState = null) {
	const exported = {
		RUBYLIB: (inheritedState && inheritedState.exported && inheritedState.exported.RUBYLIB) || "",
		RUBYOPT: (inheritedState && inheritedState.exported && inheritedState.exported.RUBYOPT) || "",
	};
	const exportedKeys = new Set();
	if (inheritedState && inheritedState.exportedKeys) {
		for (const k of inheritedState.exportedKeys) exportedKeys.add(k);
	}
	if (exported.RUBYLIB) exportedKeys.add("RUBYLIB");
	if (exported.RUBYOPT) exportedKeys.add("RUBYOPT");
	return {
		local: { RUBYLIB: exported.RUBYLIB, RUBYOPT: exported.RUBYOPT },
		exported,
		exportedKeys,
		allExport: false,
	};
}

function deriveChildRubyEnvState(tokens, limitIdx, state) {
	const child = createShellRubyEnvState(state);
	const lim = Math.min(typeof limitIdx === "number" ? limitIdx : (Array.isArray(tokens) ? tokens.length : 0), Array.isArray(tokens) ? tokens.length : 0);
	let inEnv = false;
	for (let m = 0; m < lim; m++) {
		const tok = String(tokens[m] || "");
		if (!tok) continue;
		if (tok === "{" || tok === "}" || tok === "!" || tok === "nohup") {
			continue;
		}
		const base = path.basename(tok).toLowerCase();
		if (base === "command") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
			}
			continue;
		}
		if (base === "exec") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^-[cl]*a$/.test(fl) && m + 1 < lim) m++;
			}
			continue;
		}
		if (base === "time") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^(?:-f|--format|-o|--output)$/.test(fl) && m + 1 < lim) m++;
			}
			continue;
		}
		if (base === "setsid") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
			}
			continue;
		}
		if (base === "chrt") {
			let chrtPid = false;
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (fl === "-p" || fl === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(fl)) chrtPid = true;
				if (/^(?:-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(fl) && m + 1 < lim) m++;
			}
			if (!chrtPid && m + 1 < lim && /^-?\d+$/.test(String(tokens[m + 1] || ""))) m++; // skip priority operand
			continue;
		}
		if (base === "ionice") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^(?:-c|-n|-p|-P|-u|--class|--classdata|--pid|--pgid|--uid)$/.test(fl) && m + 1 < lim) m++;
			}
			continue;
		}
		if (base === "taskset") {
			let hasCpuList = false;
			let pidMode = false;
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (fl === "-p" || fl === "--pid" || /^-(?!-)[A-Za-z]*p[A-Za-z]*$/.test(fl)) pidMode = true;
				if ((fl === "-c" || fl === "--cpu-list") && m + 1 < lim) { hasCpuList = true; m++; continue; }
				if (fl.startsWith("--cpu-list=")) { hasCpuList = true; continue; }
				const tasksetShortC = fl.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (tasksetShortC) {
					hasCpuList = true;
					if (!tasksetShortC[1] && m + 1 < lim) m++;
					continue;
				}
			}
			if (!pidMode && !hasCpuList && m + 1 < lim) m++; // skip CPU mask operand
			continue;
		}
		if (base === "timeout") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^(?:-k|--kill-after|-s|--signal)$/.test(fl) && m + 1 < lim) m++;
			}
			if (m + 1 < lim) m++; // skip duration operand
			continue;
		}
		if (base === "nice") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^(?:-n|--adjustment)$/.test(fl) && m + 1 < lim) m++;
			}
			continue;
		}
		if (base === "stdbuf") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^(?:-i|-o|-e|--input|--output|--error)$/.test(fl) && m + 1 < lim) m++;
			}
			continue;
		}
		if (base === "sudo" || base === "doas") {
			while (m + 1 < lim && String(tokens[m + 1] || "").startsWith("-")) {
				const fl = String(tokens[++m] || "");
				if (fl === "--") break;
				if (/^(?:-u|-g|-C|-D|-h|-p|-r|-t|-T|-U|--user|--group|--chdir|--host|--prompt|--role|--type|--command-timeout|--other-user)$/.test(fl) && m + 1 < lim) m++;
			}
			continue;
		}
		if (base === "env") {
			inEnv = true;
			continue;
		}
		if (inEnv && tok.startsWith("-")) {
			if (tok === "--") { inEnv = false; continue; }
			if (tok === "-i" || tok === "--ignore-environment") {
				child.local.RUBYLIB = "";
				child.exported.RUBYLIB = "";
				child.exportedKeys.delete("RUBYLIB");
				child.local.RUBYOPT = "";
				child.exported.RUBYOPT = "";
				child.exportedKeys.delete("RUBYOPT");
				continue;
			}
			if (tok === "-u" || tok === "--unset") {
				const uKey = String(tokens[++m] || "");
				if (uKey === "RUBYLIB" || uKey === "RUBYOPT") {
					child.local[uKey] = "";
					child.exported[uKey] = "";
					child.exportedKeys.delete(uKey);
				}
				continue;
			}
			if (/^(?:-C|--chdir|-S|--split-string|--block-signal|--default-signal|--ignore-signal)$/.test(tok)) {
				m++;
				continue;
			}
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tok)) {
			const mAssign = tok.match(/^(RUBYLIB|RUBYOPT)(\+?=)([\s\S]*)$/);
			if (mAssign) {
				const [, name, op, val] = mAssign;
				const nextVal = op === "+=" ? (child.exported[name] || "") + val : val;
				child.local[name] = nextVal;
				child.exported[name] = nextVal;
				child.exportedKeys.add(name);
			}
			continue;
		}
		break;
	}
	return child;
}

function updateShellRubyEnv(tokens, state) {
	if (!Array.isArray(tokens) || !tokens.length || !state) return false;
	const first = String(tokens[0] || "");
	if (first === "set") {
		for (let k = 1; k < tokens.length; k++) {
			const arg = String(tokens[k] || "");
			if (arg === "--") break;
			if (/^-(?!-)[A-Za-z]*a[A-Za-z]*$/.test(arg)) { state.allExport = true; continue; }
			if (/^\+[A-Za-z]*a[A-Za-z]*$/.test(arg)) { state.allExport = false; continue; }
			if (arg === "-o" && String(tokens[k + 1] || "") === "allexport") { state.allExport = true; k++; continue; }
			if (arg === "+o" && String(tokens[k + 1] || "") === "allexport") { state.allExport = false; k++; continue; }
		}
		return true;
	}
	if (tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(String(t || "")))) {
		for (const t of tokens) {
			const s = String(t);
			const m = s.match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?=)([\s\S]*)$/);
			if (!m) continue;
			const [, k, op, v] = m;
			if (k === "RUBYLIB" || k === "RUBYOPT") {
				const nextVal = op === "+=" ? (state.local[k] || "") + v : v;
				state.local[k] = nextVal;
				if (state.allExport) state.exportedKeys.add(k);
				if (state.exportedKeys.has(k)) state.exported[k] = nextVal;
			}
		}
		return true;
	}
	if (first === "export" || first === "declare" || first === "typeset") {
		const isExportBuiltIn = first === "export" || tokens.slice(1).some((t) => /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(String(t || "")));
		for (let k = 1; k < tokens.length; k++) {
			const arg = String(tokens[k] || "");
			if (arg === "--" || arg.startsWith("-") || arg.startsWith("+")) continue;
			const m = arg.match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?=)([\s\S]*)$/);
			if (m) {
				const [, name, op, val] = m;
				if (name === "RUBYLIB" || name === "RUBYOPT") {
					const nextVal = op === "+=" ? (state.local[name] || "") + val : val;
					state.local[name] = nextVal;
					if (isExportBuiltIn || state.allExport) state.exportedKeys.add(name);
					if (state.exportedKeys.has(name)) state.exported[name] = nextVal;
				}
			} else if (isExportBuiltIn && (arg === "RUBYLIB" || arg === "RUBYOPT")) {
				state.exported[arg] = state.local[arg] || "";
				state.exportedKeys.add(arg);
			}
		}
		return true;
	}
	if (first === "unset") {
		for (let k = 1; k < tokens.length; k++) {
			const arg = String(tokens[k] || "");
			if (arg === "RUBYLIB" || arg === "RUBYOPT") {
				state.local[arg] = "";
				state.exported[arg] = "";
				state.exportedKeys.delete(arg);
			}
		}
		return true;
	}
	return false;
}

function resolveClauseRubyEnv(tokens, limitIdx, state) {
	let effRubyLib = (state && state.exported && state.exported.RUBYLIB) || "";
	let effRubyOpt = (state && state.exported && state.exported.RUBYOPT) || "";
	const lim = Math.min(limitIdx, Array.isArray(tokens) ? tokens.length : 0);
	for (let m = 0; m < lim; m++) {
		const tok = String(tokens[m] || "");
		if (tok.startsWith("RUBYLIB+=")) effRubyLib = (effRubyLib || "") + tok.slice("RUBYLIB+=".length);
		else if (tok.startsWith("RUBYLIB=")) effRubyLib = tok.slice("RUBYLIB=".length);
		else if (tok.startsWith("RUBYOPT+=")) effRubyOpt = (effRubyOpt || "") + tok.slice("RUBYOPT+=".length);
		else if (tok.startsWith("RUBYOPT=")) effRubyOpt = tok.slice("RUBYOPT=".length);
	}
	const includeDirs = [];
	const reqArgs = [];
	if (effRubyLib) {
		for (const d of effRubyLib.split(path.delimiter)) {
			if (d.trim()) includeDirs.push(d.trim());
		}
	}
	if (effRubyOpt) {
		const parsed = parseRubyOptFlags(effRubyOpt);
		includeDirs.push(...parsed.includeDirs);
		reqArgs.push(...parsed.reqArgs);
	}
	return { includeDirs, reqArgs };
}

/**
 * Scan a Python string literal (including PEP 701 nested/multi-line f-strings,
 * triple-quoted strings, and raw f-strings `rf"\{...}"`) starting at quote index `startIdx`.
 * Returns `{ end, closed }` where `end` is the index just past the closing delimiter.
 */
function scanPyStringEnd(src, startIdx, depth = 0) {
	const qch = src[startIdx];
	if (qch !== "'" && qch !== '"') return { end: startIdx + 1, closed: false };
	const isT = src.slice(startIdx, startIdx + 3) === qch.repeat(3);
	const delim = isT ? qch.repeat(3) : qch;
	let ps = startIdx;
	while (ps > 0 && /[rRbBuUfF]/.test(src[ps - 1]) && startIdx - ps < 2) ps--;
	const pfx = (ps === 0 || !/[A-Za-z0-9_]/.test(src[ps - 1])) ? src.slice(ps, startIdx) : "";
	const fStr = /[fF]/.test(pfx);
	let j = startIdx + delim.length;
	if (depth > 16) return { end: src.length, closed: false };
	const scanExpr = (braceIdx, d) => {
		if (d > 16) return src.length;
		let k = braceIdx + 1;
		let eDepth = 1;
		let pDepth = 0;
		let inFmt = false;
		while (k < src.length && eDepth > 0) {
			const ec = src[k];
			if (!inFmt) {
				if (ec === "#") {
					while (k < src.length && src[k] !== "\n" && src[k] !== "\r") k++;
					continue;
				}
				if (ec === "'" || ec === '"') {
					k = scanPyStringEnd(src, k, d + 1).end;
					continue;
				}
				if (ec === "(" || ec === "[") { pDepth++; k++; continue; }
				if (ec === ")" || ec === "]") { if (pDepth > 0) pDepth--; k++; continue; }
				if (ec === "{") { eDepth++; k++; continue; }
				if (ec === "}") { eDepth--; k++; if (eDepth === 0) return k; continue; }
				if (ec === ":" && eDepth === 1 && pDepth === 0) { inFmt = true; k++; continue; }
				k++;
			} else {
				if (ec === "{") { k = scanExpr(k, d + 1); continue; }
				if (ec === "}") return k + 1;
				k++;
			}
		}
		return k;
	};
	while (j < src.length) {
		const tc = src[j];
		if (tc === "\\" && j + 1 < src.length && (!fStr || src[j + 1] !== "{")) { j += 2; continue; }
		if (fStr && tc === "{") {
			if (src[j + 1] === "{") { j += 2; continue; }
			j = scanExpr(j, depth + 1);
			continue;
		}
		if (src.slice(j, j + delim.length) === delim) {
			return { end: j + delim.length, closed: true };
		}
		if (!isT && (tc === "\n" || tc === "\r")) {
			return { end: j, closed: false };
		}
		j++;
	}
	return { end: src.length, closed: false };
}

module.exports = {
	PASSTHROUGH_PIPE_FILTERS,
	NPM_KNOWN_BOOL_FLAGS,
	NPM_KNOWN_VALUE_FLAGS,
	PNPM_YARN_KNOWN_BOOL_FLAGS,
	PNPM_YARN_KNOWN_VALUE_FLAGS,
	NODE_VALUE_FLAGS,
	isNpmValueFlag,
	parseNpmRunner,
	isPnpmYarnValueFlag,
	parsePnpmYarnRunner,
	stripHatchEnvPrefix,
	peelPythonTaskRunner,
	readPreloadScriptBody,
	parseRubyOptFlags,
	createShellRubyEnvState,
	deriveChildRubyEnvState,
	updateShellRubyEnv,
	resolveClauseRubyEnv,
	skipRubyCharOrGlobal,
	scanJsRegexLiteral,
	scanBalancedRubyInterp,
	scanRubyPercentLiteral,
	scanRubyRegexLiteral,
	extractRubyInterpolations,
	extractPythonFStringExprs,
	scanPyStringEnd,
	scanJsTemplateLiteralEnd,
	extractJsTemplateExprs,
	extractQuotedStringLiterals,
	applyCompoundIsolationScopes,
	stripScriptComments,
	unescapePrintfText,
	formatPrintfPayload,
	expandTrSet,
	extractMutatingFilterPayload,
	cloneClauseWithQuotes,
	stripGroupTokens,
	relocateLeadingRedirections,
	stripRedirections,
	unwrapPipeStageTokens,
	readShellInputFile,
	extractInputRedirsFromTokens,
	extractFilterFileOperands,
	extractPipedPayload,
};
