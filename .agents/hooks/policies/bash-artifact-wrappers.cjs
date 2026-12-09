"use strict";
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
const {spawnSync}=require("node:child_process");
const core=require("../core/harness-core.js");
const {SHELLS,MULTICALL_BINARIES}=require("../../../.claude/hooks/lib/effective-argv.js");
const {tokenizeSegment,expandHomePath}=require("./bash-artifact-context.cjs");
function isShellBin(base) {
	return SHELLS.test(String(base || "").toLowerCase());
}

const PYTHON_BIN_RE = /^(?:python(?:\d+(?:\.\d+)*)?|py|pypy(?:\d+(?:\.\d+)*)?)(?:\.exe)?$/i;
const NODE_BIN_RE = /^(?:node(?:\d+(?:\.\d+)*)?|nodejs|tsx|ts-node|ts-node-esm|bun)(?:\.exe)?$/i;
const OTHER_SCRIPT_BIN_RE = /^(?:ruby(?:\d+(?:\.\d+)*)?|perl(?:\d+(?:\.\d+)*)?|php(?:\d+(?:\.\d+)*)?|rscript|pwsh|powershell)(?:\.exe)?$/i;
const DIRECT_SCRIPT_EXT_RE = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|tsx|rb|pl|php|ps1)$/i;

const UV_TWO_ARG_FLAGS = new Set([
	"--from",
	"--python",
	"-p",
	"--with",
	"--with-editable",
	"--with-requirements",
	"--directory",
	"--project",
	"--config-file",
	"--index-url",
	"-i",
	"--default-index",
	"--index",
	"--extra-index-url",
	"--find-links",
	"-f",
	"--package",
	"--refresh-package",
	"--reinstall-package",
	"--upgrade-package",
	"-P",
	"--no-build-package",
	"--no-binary-package",
	"--env-file",
	"--cache-dir",
	"--color",
	"--python-preference",
	"--python-fetch",
	"--allow-insecure-host",
	"--extra",
	"--group",
	"--only-group",
	"--no-group",
	"--config-setting",
	"--config-settings-package",
	"--constraints",
	"-c",
	"--overrides",
	"--build-constraints",
	"-b",
	"--exclude-newer-package",
	"-C",
]);

const NODE_TWO_ARG_FLAGS = new Set([
	"-r",
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"--tsconfig",
	"--env-file",
	"--env-file-if-exists",
	"--localstorage-file",
	"--conditions",
	"-C",
	"--title",
	"--redirect-warnings",
	"--diagnostic-dir",
	"--heapsnapshot-signal",
	"--max-http-header-size",
	"--icu-data-dir",
	"--openssl-config",
	"--tls-cipher-list",
	"--v8-pool-size",
	"--report-directory",
	"--report-filename",
	"--report-signal",
]);

const XARGS_TWO_ARG_FLAGS = new Set([
	"-L",
	"-n",
	"-P",
	"-s",
	"-a",
	"-d",
	"-E",
	"-e",
	"--max-args",
	"--max-procs",
	"--max-chars",
	"--arg-file",
	"--delimiter",
	"--eof",
	"--process-slot-var",
]);

const RSYNC_TWO_ARG_FLAGS = new Set([
	"-e",
	"--rsh",
	"--exclude",
	"--include",
	"--exclude-from",
	"--include-from",
	"--files-from",
	"--log-file",
	"--temp-dir",
	"--backup-dir",
	"--suffix",
	"--compare-dest",
	"--copy-dest",
	"--link-dest",
	"--chmod",
	"--chown",
	"--max-size",
	"--min-size",
	"--bwlimit",
	"--timeout",
	"--port",
]);

function isInterpreterName(base) {
	return (
		PYTHON_BIN_RE.test(base) ||
		NODE_BIN_RE.test(base) ||
		isShellBin(base) ||
		OTHER_SCRIPT_BIN_RE.test(base) ||
		base === "deno"
	);
}

function skipLeadingCommandWrappers(tokens, startIdx = 0, context = {}) {
	let idx = startIdx;
	let redirMoved = 0;
	while (idx < tokens.length) {
		const t = tokens[idx];
		if (redirMoved < tokens.length && /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<)$/.test(t)) {
			const count = idx + 1 < tokens.length ? 2 : 1;
			if (idx + count < tokens.length) {
				const moved = tokens.splice(idx, count);
				tokens.push(...moved);
				redirMoved += count;
				continue;
			}
		}
		if (redirMoved < tokens.length && /^(?:\d+|&)?(?:<<<|<<-|<<|<>|<&|>&|>\||>>|>|<).+$/.test(t)) {
			if (idx + 1 < tokens.length) {
				const moved = tokens.splice(idx, 1);
				tokens.push(...moved);
				redirMoved += 1;
				continue;
			}
		}
		if (t === "(" || t === "{" || t === "!" || t === "builtin" || t === "if" || t === "then" || t === "elif" || t === "else" || t === "do") {
			idx++;
			continue;
		}
		if (t === "command") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^-[p]+$/.test(f)) { idx++; continue; }
				break;
			}
			continue;
		}
		if (t === "exec") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^-[cl]*a$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
			if (context && t.startsWith("PYTHONPATH=")) {
				context.pythonPath = t.slice("PYTHONPATH=".length);
			}
			idx++;
			continue;
		}
		const base = path.basename(t).toLowerCase().replace(/\.exe$/, "");
		if (base === "env") {
			idx++;
			while (idx < tokens.length) {
				const f = tokens[idx];
				if (f === "--") {
					idx++;
					break;
				}
				const splitM = f.match(/^(?:-(?!-)[A-Za-z0]*?S([\s\S]*)|--split-string(?:=([\s\S]*))?)$/);
				if (splitM) {
					const inline = splitM[1] || splitM[2] || "";
					const splitStr = inline || (idx + 1 < tokens.length ? tokens[idx + 1] : "");
					const consumed = inline ? 1 : (idx + 1 < tokens.length ? 2 : 1);
					if (splitStr && context && Array.isArray(context.extraCommands)) {
						context.extraCommands.push(splitStr);
					}
					const expanded = splitStr ? tokenizeSegment(splitStr) : [];
					tokens.splice(idx, consumed, ...expanded);
					continue;
				}
				if ((f === "-C" || f === "--chdir") && idx + 1 < tokens.length) {
					if (context) {
						context.effectiveCwd = path.resolve(context.effectiveCwd || process.cwd(), expandHomePath(tokens[idx + 1]));
					}
					idx += 2;
				} else if (f.startsWith("--chdir=")) {
					if (context) {
						context.effectiveCwd = path.resolve(context.effectiveCwd || process.cwd(), expandHomePath(f.slice("--chdir=".length)));
					}
					idx++;
				} else if (f.startsWith("-C") && f.length > 2) {
					if (context) {
						context.effectiveCwd = path.resolve(context.effectiveCwd || process.cwd(), expandHomePath(f.slice(2)));
					}
					idx++;
				} else if ((f === "-u" || f === "--unset") && idx + 1 < tokens.length) {
					idx += 2;
				} else if (/^[A-Za-z_][A-Za-z0-9_]*\+?=.*/.test(f)) {
					if (context && f.startsWith("PYTHONPATH=")) {
						context.pythonPath = f.slice("PYTHONPATH=".length);
					}
					idx++;
				} else if (f.startsWith("-")) {
					idx++;
				} else {
					break;
				}
			}
			continue;
		}
		if (base === "flock") {
			idx++;
			let cmdHandled = false;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				const flockShort = f.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (flockShort || f === "--command") {
					const cmdStr = (flockShort && flockShort[1]) ? flockShort[1] : (idx + 1 < tokens.length ? tokens[idx + 1] : "");
					const consumed = (flockShort && flockShort[1]) ? 1 : (idx + 1 < tokens.length ? 2 : 1);
					if (cmdStr) {
						if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
						const expanded = tokenizeSegment(cmdStr);
						tokens.splice(idx, consumed, ...expanded);
						cmdHandled = true;
					}
					break;
				}
				if (f.startsWith("--command=")) {
					const cmdStr = f.slice("--command=".length);
					if (cmdStr && context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
					const expanded = tokenizeSegment(cmdStr);
					tokens.splice(idx, 1, ...expanded);
					cmdHandled = true;
					break;
				}
				if (/^(?:-w|--wait|--timeout|-E|--conflict-exit-code)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			if (!cmdHandled && idx < tokens.length) {
				idx++; // lock file or fd
				while (idx < tokens.length && tokens[idx].startsWith("-")) {
					const f = tokens[idx];
					if (f === "--") { idx++; break; }
					const flockShort2 = f.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
					if (flockShort2 || f === "--command") {
						const cmdStr = (flockShort2 && flockShort2[1]) ? flockShort2[1] : (idx + 1 < tokens.length ? tokens[idx + 1] : "");
						const consumed = (flockShort2 && flockShort2[1]) ? 1 : (idx + 1 < tokens.length ? 2 : 1);
						if (cmdStr) {
							if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
							const expanded = tokenizeSegment(cmdStr);
							tokens.splice(idx, consumed, ...expanded);
						}
						break;
					}
					if (f.startsWith("--command=")) {
						const cmdStr = f.slice("--command=".length);
						if (cmdStr && context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
						const expanded = tokenizeSegment(cmdStr);
						tokens.splice(idx, 1, ...expanded);
						break;
					}
					idx++;
				}
			}
			continue;
		}
		if (base === "nohup" || base === "time" || base === "setsid") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") {
					idx++;
					break;
				}
				if (base === "time") {
					if ((f === "-o" || f === "--output" || /^-(?!-)[A-Za-np-z]*o$/.test(f)) && idx + 1 < tokens.length) {
						const outTarget = tokens[idx + 1];
						if (outTarget && outTarget !== "/dev/null" && context && Array.isArray(context.wrapperOutputs)) context.wrapperOutputs.push(outTarget);
						idx += 2;
						continue;
					}
					if (f.startsWith("--output=")) {
						const outTarget = f.slice("--output=".length);
						if (outTarget && outTarget !== "/dev/null" && context && Array.isArray(context.wrapperOutputs)) context.wrapperOutputs.push(outTarget);
						idx++;
						continue;
					}
					const bundledOut = f.match(/^-(?!-)[A-Za-np-z]*o(.+)$/);
					if (bundledOut) {
						if (bundledOut[1] && bundledOut[1] !== "/dev/null" && context && Array.isArray(context.wrapperOutputs)) context.wrapperOutputs.push(bundledOut[1]);
						idx++;
						continue;
					}
					if ((f === "-f" || f === "--format" || /^-(?!-)[A-Za-eg-z]*f$/.test(f)) && idx + 1 < tokens.length) {
						idx += 2;
						continue;
					}
				}
				idx++;
			}
			continue;
		}
		if (base === "script") {
			idx++;
			let expandedCmd = false;
			let cmdIdx = -1;
			let cmdConsumed = 0;
			let cmdStr = "";
			const recordScriptOut = (target) => {
				if (target && target !== "/dev/null" && context && Array.isArray(context.wrapperOutputs)) {
					context.wrapperOutputs.push(target);
				}
			};
			let scan = idx;
			let firstPositional = -1;
			while (scan < tokens.length) {
				const f = tokens[scan];
				if (f === "--") { scan++; break; }
				if (!f.startsWith("-") || f === "-") {
					if (firstPositional < 0) firstPositional = scan;
					scan++;
					continue;
				}
				if (f === "--command") {
					const val = scan + 1 < tokens.length ? tokens[scan + 1] : "";
					const consumed = scan + 1 < tokens.length ? 2 : 1;
					if (val) {
						if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(val);
						cmdStr = val;
						cmdIdx = scan;
						cmdConsumed = consumed;
					}
					scan += consumed;
					continue;
				}
				if (f.startsWith("--command=")) {
					const val = f.slice("--command=".length);
					if (val) {
						if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(val);
						cmdStr = val;
						cmdIdx = scan;
						cmdConsumed = 1;
					}
					scan++;
					continue;
				}
				const eqOut = f.match(/^--(?:log-out|log-in|log-io|log-timing|timing)=(.+)$/);
				if (eqOut) {
					recordScriptOut(eqOut[1]);
					scan++;
					continue;
				}
				if (/^--(?:log-in|log-out|log-io|log-timing)$/.test(f) && scan + 1 < tokens.length) {
					recordScriptOut(tokens[scan + 1]);
					scan += 2;
					continue;
				}
				if (/^--(?:echo|output-limit|logging-format)$/.test(f) && scan + 1 < tokens.length) {
					scan += 2;
					continue;
				}
				if (f.startsWith("--")) {
					scan++;
					continue;
				}
				// Walk bundled short options left-to-right per POSIX getopt so a 'c' inside
				// an attached filename (-Ocache.log, -qOcache.log, -Tclock.log, -tclock.log,
				// -Irec.log, -Brec.log) or attached value (-Ecache, -mclassic) is never
				// mistaken for -c.
				let advanced = 1;
				for (let pos = 1; pos < f.length; pos++) {
					const ch = f[pos];
					if (ch === "c") {
						const attached = f.slice(pos + 1);
						const val = attached || (scan + 1 < tokens.length ? tokens[scan + 1] : "");
						const consumed = attached ? 1 : (scan + 1 < tokens.length ? 2 : 1);
						if (val) {
							if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(val);
							cmdStr = val;
							cmdIdx = scan;
							cmdConsumed = consumed;
						}
						advanced = consumed;
						break;
					}
					if ("OTIB".includes(ch)) {
						const attached = f.slice(pos + 1);
						if (attached) {
							recordScriptOut(attached);
							advanced = 1;
						} else if (scan + 1 < tokens.length) {
							recordScriptOut(tokens[scan + 1]);
							advanced = 2;
						}
						break;
					}
					if (ch === "t") {
						const attached = f.slice(pos + 1);
						if (attached) recordScriptOut(attached);
						advanced = 1;
						break;
					}
					if ("Eom".includes(ch)) {
						const attached = f.slice(pos + 1);
						advanced = attached ? 1 : (scan + 1 < tokens.length ? 2 : 1);
						break;
					}
				}
				scan += advanced;
			}
			if (cmdStr && cmdIdx >= 0) {
				const expanded = tokenizeSegment(cmdStr);
				tokens.splice(cmdIdx, cmdConsumed, ...expanded);
				idx = cmdIdx;
				expandedCmd = true;
			} else {
				if (context) {
					context.scriptReadsStdin = true;
					for (let k = idx; k < tokens.length; k++) {
						const tk = tokens[k];
						if (/^\d*<<<$/.test(tk) && k + 1 < tokens.length) {
							if (Array.isArray(context.extraCommands)) context.extraCommands.push(tokens[++k]);
							continue;
						}
						const gluedHere = tk.match(/^\d*<<<([\s\S]+)$/);
						if (gluedHere) {
							if (Array.isArray(context.extraCommands)) context.extraCommands.push(gluedHere[1]);
							continue;
						}
						if (/^\d*<$/.test(tk) && k + 1 < tokens.length) {
							if (Array.isArray(context.stdinFiles)) context.stdinFiles.push(tokens[++k]);
							continue;
						}
						const gluedIn = tk.match(/^\d*<(?![<&(>])(.+)$/);
						if (gluedIn) {
							if (Array.isArray(context.stdinFiles)) context.stdinFiles.push(gluedIn[1]);
						}
					}
				}
				idx = firstPositional >= 0 ? firstPositional : scan;
			}
			if (expandedCmd) continue;
			continue;
		}
		if (base === "stdbuf") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^(?:-i|-o|-e|--input|--output|--error)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			continue;
		}
		if (base === "taskset") {
			idx++;
			let sawCpuList = false;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^(?:-c|--cpu-list)$/.test(f) && idx + 1 < tokens.length) {
					sawCpuList = true;
					idx += 2;
				} else if (f.startsWith("--cpu-list=") || /^-c.+/.test(f)) {
					sawCpuList = true;
					idx++;
				} else if (/^(?:-p|--pid)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			if (!sawCpuList && idx < tokens.length) idx++; // skip affinity mask
			continue;
		}
		if (base === "ionice") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^(?:-c|-n|-p|-P|-u|--class|--classdata|--pid|--pgid|--uid)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			continue;
		}
		if (base === "chrt") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^(?:-p|--pid|-T|-P|-D|--sched-runtime|--sched-period|--sched-deadline|-(?!-)[A-Za-z]*[TPD])$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			if (idx < tokens.length && /^-?\d+$/.test(tokens[idx])) idx++; // skip priority
			continue;
		}
		if (base === "daemonize") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^(?:-c|-e|-o|-p|-l|-u|-E)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			continue;
		}
		if (base === "watch") {
			idx++;
			let watchExec = false;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (f === "-x" || f === "--exec" || /^-(?!-)[A-Za-z]*x[A-Za-z]*$/.test(f)) { watchExec = true; idx++; continue; }
				if (/^(?:-n|--interval|-q|--equexit)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			if (!watchExec && idx < tokens.length) {
				const remaining = tokens.slice(idx);
				const joined = remaining.join(" ");
				if (joined && context && Array.isArray(context.extraCommands)) context.extraCommands.push(joined);
				if (remaining.length === 1 && remaining[0]) {
					const expanded = tokenizeSegment(remaining[0]);
					tokens.splice(idx, 1, ...expanded);
				}
				// For multi-token `watch -n 1 sh -c "..."`, joined is queued in extraCommands
				// while remaining tokens stay intact so inner quotes are also preserved.
			}
			continue;
		}
		if (base === "eval") {
			idx++;
			if (tokens[idx] === "--") idx++;
			if (idx < tokens.length) {
				const cmdStr = tokens.slice(idx).join(" ");
				if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
				const expanded = tokenizeSegment(cmdStr);
				tokens.splice(idx, tokens.length - idx, ...expanded);
			}
			continue;
		}
		if (base === "su" || base === "runuser") {
			idx++;
			let expandedCmd = false;
			for (let k = idx; k < tokens.length; k++) {
				const f = tokens[k];
				if (f === "--") {
					const positional = tokens.slice(k + 1);
					if (positional.length > 0 && !positional[0].startsWith("-")) {
						if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(positional.join(" "));
						tokens.splice(idx, tokens.length - idx, ...positional);
						expandedCmd = true;
						break;
					}
					continue;
				}
				const shortC = f.match(/^-(?!-)[A-Za-bd-z]*c([\s\S]*)$/);
				if (shortC || f === "--command" || f === "--session-command") {
					const cmdStr = (shortC && shortC[1]) ? shortC[1] : (k + 1 < tokens.length ? tokens[k + 1] : "");
					const consumed = (shortC && shortC[1]) ? 1 : (k + 1 < tokens.length ? 2 : 1);
					if (cmdStr) {
						if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
						const expanded = tokenizeSegment(cmdStr);
						tokens.splice(idx, (k - idx) + consumed, ...expanded);
						expandedCmd = true;
					}
					break;
				}
				if (f.startsWith("--command=") || f.startsWith("--session-command=")) {
					const cmdStr = f.slice(f.indexOf("=") + 1);
					if (cmdStr && context && Array.isArray(context.extraCommands)) context.extraCommands.push(cmdStr);
					const expanded = tokenizeSegment(cmdStr);
					tokens.splice(idx, (k - idx) + 1, ...expanded);
					expandedCmd = true;
					break;
				}
				if (/^(?:-u|-g|-G|-s|--shell|--group|--supp-group|-w|--whitelist-environment)$/.test(f) && k + 1 < tokens.length) {
					k++;
				}
			}
			if (expandedCmd) continue;
			continue;
		}
		if (base === "start-stop-daemon") {
			idx++;
			let execBin = "";
			let startasBin = "";
			let execArgs = [];
			for (let k = idx; k < tokens.length; k++) {
				const f = tokens[k];
				if (f === "--") { execArgs = tokens.slice(k + 1); break; }
				if (f === "--exec" && k + 1 < tokens.length) { execBin = tokens[++k]; continue; }
				if (f.startsWith("--exec=")) { execBin = f.slice("--exec=".length); continue; }
				if (f === "--startas" && k + 1 < tokens.length) { startasBin = tokens[++k]; continue; }
				if (f.startsWith("--startas=")) { startasBin = f.slice("--startas=".length); continue; }
				if (/^--(?:chdir|pidfile|name|user|group|chuid|chroot|nicelevel|procsched|iosched|umask|output|signal|retry)$/.test(f) && k + 1 < tokens.length) { k++; continue; }
				if (f.startsWith("--")) continue;
				if (f.startsWith("-") && f.length > 1) {
					for (let j = 1; j < f.length; j++) {
						const ch = f[j];
						if (ch === "x") { execBin = j + 1 < f.length ? f.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
						if (ch === "a") { startasBin = j + 1 < f.length ? f.slice(j + 1) : (k + 1 < tokens.length ? tokens[++k] : ""); break; }
						if (/[dpnugcrNPIkOsR]/.test(ch)) {
							if (j + 1 >= f.length && k + 1 < tokens.length) k++;
							break;
						}
					}
				}
			}
			const primaryBin = startasBin || execBin;
			if (primaryBin) {
				const quoteSh = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, "'\\''")}'`);
				const inner = [primaryBin, ...execArgs];
				if (context && Array.isArray(context.extraCommands)) {
					context.extraCommands.push(inner.map(quoteSh).join(" "));
					if (execBin && startasBin && execBin !== startasBin) {
						context.extraCommands.push([execBin, ...execArgs].map(quoteSh).join(" "));
					}
				}
				tokens.splice(idx, tokens.length - idx, ...inner);
			}
			continue;
		}
		if (base === "doas") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^-(?!-)[A-Za-z]*[uC]$/.test(f) && idx + 1 < tokens.length) idx += 2;
				else idx++;
			}
			continue;
		}
		if (base === "systemd-run") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^(?:-p|-E|-u|-g|-H|-M|--property|--unit|--description|--slice|--setenv|--working-directory|--uid|--gid|--host|--machine|--on-active|--on-boot|--on-calendar|--nice)$/.test(f) && idx + 1 < tokens.length) {
					idx += 2;
				} else {
					idx++;
				}
			}
			continue;
		}
		if (base === "screen") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if ((f === "-Logfile" || /^-(?!-)[A-Za-z]*[SctehsTpX]$/.test(f)) && idx + 1 < tokens.length) idx += 2;
				else idx++;
			}
			continue;
		}
		if (base === "tmux") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const f = tokens[idx];
				if (f === "--") { idx++; break; }
				if (/^-[cfLST]$/.test(f) && idx + 1 < tokens.length) idx += 2;
				else idx++;
			}
			if (idx < tokens.length && /^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw|run-shell|run|display-popup|popup)$/.test(tokens[idx])) {
				idx++;
				while (idx < tokens.length && tokens[idx].startsWith("-")) {
					const f = tokens[idx];
					if (f === "--") { idx++; break; }
					if (/^-(?!-)[A-Za-z]*[stcneFxwyhl]$/.test(f) && idx + 1 < tokens.length) idx += 2;
					else idx++;
				}
				const remaining = tokens.slice(idx);
				if (remaining.length === 1) {
					if (context && Array.isArray(context.extraCommands)) context.extraCommands.push(remaining[0]);
					tokens.splice(idx, 1, ...tokenizeSegment(remaining[0]));
				}
			}
			continue;
		}
		if (MULTICALL_BINARIES.includes(base.toLowerCase())) {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) idx++;
			continue;
		}
		if (base === "nice") {
			idx++;
			if ((tokens[idx] === "-n" || tokens[idx] === "--adjustment") && idx + 1 < tokens.length) idx += 2;
			else if (tokens[idx] && tokens[idx].startsWith("-")) idx++;
			continue;
		}
		if (base === "timeout") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				if (
					(tokens[idx] === "-k" ||
						tokens[idx] === "-s" ||
						tokens[idx] === "--kill-after" ||
						tokens[idx] === "--signal") &&
					idx + 1 < tokens.length
				) {
					idx += 2;
				} else {
					idx++;
				}
			}
			if (idx < tokens.length) idx++; // skip duration
			continue;
		}
		if (base === "sudo") {
			idx++;
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const fl = tokens[idx];
				if (fl === "--") {
					idx++;
					break;
				}
				if ((fl === "-D" || fl === "--chdir") && idx + 1 < tokens.length) {
					if (context) {
						context.effectiveCwd = path.resolve(context.effectiveCwd || process.cwd(), expandHomePath(tokens[idx + 1]));
					}
					idx += 2;
				} else if (fl.startsWith("--chdir=")) {
					if (context) {
						context.effectiveCwd = path.resolve(context.effectiveCwd || process.cwd(), expandHomePath(fl.slice("--chdir=".length)));
					}
					idx++;
				} else if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)$/.test(fl) && idx + 1 < tokens.length) {
					idx += 2;
				} else if (/^--(?:user|group|close-from|host|prompt|role|type|command-timeout|other-user|chroot)=/.test(fl)) {
					idx++;
				} else if (fl.startsWith("--")) {
					idx++;
				} else if (fl.startsWith("-") && fl.length > 1) {
					let advance = 1;
					for (let j = 1; j < fl.length; j++) {
						const ch = fl[j];
						if (ch === "D") {
							const val = j + 1 < fl.length ? fl.slice(j + 1) : (idx + 1 < tokens.length ? (advance = 2, tokens[idx + 1]) : "");
							if (val && context) {
								context.effectiveCwd = path.resolve(context.effectiveCwd || process.cwd(), expandHomePath(val));
							}
							break;
						}
						if ("RTtChruUgp".includes(ch)) {
							if (j + 1 >= fl.length && idx + 1 < tokens.length) advance = 2;
							break;
						}
					}
					idx += advance;
				} else {
					idx++;
				}
			}
			continue;
		}
		if (base === "xargs") {
			idx++;
			let replacePlaceholder = "{}";
			while (idx < tokens.length && tokens[idx].startsWith("-")) {
				const flag = tokens[idx];
				if (flag === "--") {
					idx++;
					break;
				}
				if (flag === "-I" || flag === "--replace") {
					if (idx + 1 < tokens.length) {
						replacePlaceholder = tokens[idx + 1] || "{}";
						idx += 2;
					} else {
						idx++;
					}
					continue;
				}
				if (flag.startsWith("-I") && flag.length > 2) {
					replacePlaceholder = flag.slice(2);
					idx++;
					continue;
				}
				if (flag.startsWith("--replace=")) {
					replacePlaceholder = flag.slice("--replace=".length) || "{}";
					idx++;
					continue;
				}
				if (XARGS_TWO_ARG_FLAGS.has(flag) && idx + 1 < tokens.length) {
					idx += 2;
					continue;
				}
				idx++;
			}
			context.viaXargs = true;
			context.placeholder = replacePlaceholder;
			continue;
		}
		if (base === "find") {
			let execIdx = -1;
			let findNameCandidate = null;
			const searchPaths = [];
			for (let j = idx + 1; j < tokens.length; j++) {
				const ft = tokens[j];
				if (ft === "-exec" || ft === "-execdir" || ft === "-ok" || ft === "-okdir") {
					execIdx = j;
					break;
				}
				if ((ft === "-name" || ft === "-iname" || ft === "-path" || ft === "-wholename") && j + 1 < tokens.length) {
					findNameCandidate = tokens[j + 1];
					j++;
					continue;
				}
				if (!ft.startsWith("-") && ft !== "!" && ft !== "(" && ft !== ")" && searchPaths.length === 0 && j === idx + 1) {
					searchPaths.push(ft);
				}
			}
			if (execIdx >= 0 && execIdx + 1 < tokens.length) {
				context.viaFindExec = true;
				context.placeholder = "{}";
				if (findNameCandidate) {
					const baseDir = searchPaths[0] && searchPaths[0] !== "." ? searchPaths[0] : "";
					context.findCandidate = baseDir
						? `${baseDir.replace(/\/+$/, "")}/${findNameCandidate}`
						: findNameCandidate;
				}
				while (tokens.length > execIdx + 1) {
					const tail = tokens[tokens.length - 1];
					if (tail === ";" || tail === "\\;" || tail === "+") tokens.pop();
					else break;
				}
				idx = execIdx + 1;
				continue;
			}
		}
		break;
	}
	return idx;
}

const SCP_TWO_ARG_FLAGS = new Set(["-c", "-F", "-i", "-J", "-l", "-o", "-P", "-S", "-D", "-X"]);
const TAR_TWO_ARG_FLAGS = new Set(["-C", "--directory", "-T", "--files-from", "-X", "--exclude-from", "--exclude", "-I", "--use-compress-program"]);

function extractFileTransferOp(rawTokens) {
	const tokens = [...rawTokens];
	const idx = skipLeadingCommandWrappers(tokens, 0, {});
	if (idx >= tokens.length) return null;
	const cmdBase = path.basename(tokens[idx]);
	if (cmdBase === "dd") {
		let ifPath = null;
		let ofPath = null;
		for (let i = idx + 1; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok.startsWith("if=")) ifPath = tok.slice(3);
			else if (tok.startsWith("of=")) ofPath = tok.slice(3);
		}
		if (!ifPath) return null;
		return { cmd: "dd", sources: [ifPath], dest: ofPath || "<stdout>", destDir: null, forceNoTargetDir: true };
	}
	if (cmdBase === "tar") {
		let isCreate = false;
		let archiveDest = null;
		const sources = [];
		let i = idx + 1;
		let endOfFlags = false;
		// First arg may be old-style bundled flags without leading `-` (e.g. `tar czf out.tar.gz src.nva`)
		if (i < tokens.length && !tokens[i].startsWith("-") && /^[cxturdA][A-Za-z0-9]*$/.test(tokens[i])) {
			const bundle = tokens[i++];
			if (bundle.includes("c")) isCreate = true;
			if (bundle.includes("f") && i < tokens.length) archiveDest = tokens[i++];
		}
		while (i < tokens.length) {
			const tok = tokens[i];
			if (!endOfFlags && tok === "--") { endOfFlags = true; i++; continue; }
			if (!endOfFlags && tok.startsWith("-") && tok !== "-") {
				if (tok === "--create") { isCreate = true; i++; continue; }
				if ((tok === "-f" || tok === "--file") && i + 1 < tokens.length) { archiveDest = tokens[i + 1]; i += 2; continue; }
				if (tok.startsWith("--file=")) { archiveDest = tok.slice("--file=".length); i++; continue; }
				if (TAR_TWO_ARG_FLAGS.has(tok) && i + 1 < tokens.length) { i += 2; continue; }
				if (!tok.startsWith("--")) {
					if (tok.includes("c")) isCreate = true;
					if (tok.includes("f")) {
						const fIdx = tok.indexOf("f");
						if (fIdx < tok.length - 1) archiveDest = tok.slice(fIdx + 1);
						else if (i + 1 < tokens.length) { archiveDest = tokens[i + 1]; i += 2; continue; }
					}
				}
				i++;
				continue;
			}
			sources.push(tok);
			i++;
		}
		if (!isCreate || sources.length === 0) return null;
		return { cmd: "tar", sources, dest: archiveDest || "<stdout>", destDir: null, forceNoTargetDir: true };
	}
	if (
		cmdBase !== "cp" &&
		cmdBase !== "mv" &&
		cmdBase !== "ln" &&
		cmdBase !== "install" &&
		cmdBase !== "rsync" &&
		cmdBase !== "scp"
	) {
		return null;
	}

	let i = idx + 1;
	let targetDir = null;
	let forceNoTargetDir = false;
	const positional = [];
	let endOfFlags = false;

	while (i < tokens.length) {
		const tok = tokens[i];
		if (!endOfFlags && tok === "--") {
			endOfFlags = true;
			i++;
			continue;
		}
		if (/^(?:\d*>>?|\&>>?|\d*<&?\d*)/.test(tok)) {
			i++;
			continue;
		}
		if (!endOfFlags && tok.startsWith("-") && tok !== "-") {
			if ((tok === "-t" || tok === "--target-directory") && i + 1 < tokens.length) {
				targetDir = tokens[i + 1];
				i += 2;
				continue;
			}
			if (tok.startsWith("--target-directory=")) {
				targetDir = tok.slice("--target-directory=".length);
				i++;
				continue;
			}
			if (tok === "-T" || tok === "--no-target-directory") {
				forceNoTargetDir = true;
				i++;
				continue;
			}
			if (
				cmdBase === "install" &&
				(tok === "-m" ||
					tok === "--mode" ||
					tok === "-o" ||
					tok === "--owner" ||
					tok === "-g" ||
					tok === "--group" ||
					tok === "-S" ||
					tok === "--suffix" ||
					tok === "-Z" ||
					tok === "--context") &&
				i + 1 < tokens.length
			) {
				i += 2;
				continue;
			}
			if (
				(cmdBase === "cp" || cmdBase === "mv" || cmdBase === "ln") &&
				(tok === "-S" || tok === "--suffix") &&
				i + 1 < tokens.length
			) {
				i += 2;
				continue;
			}
			if (cmdBase === "rsync" && RSYNC_TWO_ARG_FLAGS.has(tok) && i + 1 < tokens.length) {
				i += 2;
				continue;
			}
			if (cmdBase === "scp" && SCP_TWO_ARG_FLAGS.has(tok) && i + 1 < tokens.length) {
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		positional.push(tok);
		i++;
	}

	if (targetDir) {
		if (positional.length === 0) return null;
		return { cmd: cmdBase, sources: positional, dest: null, destDir: targetDir, forceNoTargetDir };
	}
	if (positional.length < 2) return null;
	return {
		cmd: cmdBase,
		sources: positional.slice(0, -1),
		dest: positional[positional.length - 1],
		destDir: null,
		forceNoTargetDir,
	};
}

function resolvePlaceholderScript(rawScriptArg, context) {
	if (!rawScriptArg) return null;
	const placeholder = (context && context.placeholder) || "{}";
	if (rawScriptArg === placeholder || rawScriptArg === "{}" || rawScriptArg.includes(placeholder)) {
		if (context && context.findCandidate && !/[*?\[]/.test(context.findCandidate)) {
			return {
				scriptArg: rawScriptArg.replace(placeholder, context.findCandidate).replace("{}", context.findCandidate),
			};
		}
		if (context && Array.isArray(context.pipedCandidates) && context.pipedCandidates.length > 0) {
			const candidate = context.pipedCandidates[0];
			return {
				scriptArg: rawScriptArg.replace(placeholder, candidate).replace("{}", candidate),
			};
		}
		return {
			unresolvedPlaceholder: rawScriptArg,
			viaWrapper: context && context.viaFindExec ? "find -exec" : "xargs",
		};
	}
	return { scriptArg: rawScriptArg };
}


module.exports={PYTHON_BIN_RE,NODE_BIN_RE,OTHER_SCRIPT_BIN_RE,DIRECT_SCRIPT_EXT_RE,UV_TWO_ARG_FLAGS,NODE_TWO_ARG_FLAGS,isInterpreterName,isShellBin,skipLeadingCommandWrappers,extractFileTransferOp,resolvePlaceholderScript};
