/**
 * naia-adk harness — pi adapter (G-OC01 part2).
 *
 * Makes the SAME tool-agnostic harness Claude Code runs available to pi
 * with ZERO core change. Reuses:
 *   .agents/hooks/core/harness-core.js   (session/anti-compact + sanitizers)
 *   .agents/hooks/policies/bash.js|edit.js (guard policies, host-neutral)
 *
 * pi event mapping (docs/extensions.md; src/core/extensions/types.ts):
 *   tool_call(bash)  → bash policies in settings.json order; first
 *                      {reason} ⇒ {block:true,reason}. PER-GUARD fail
 *                      mode: pr-guard throw ⇒ fail-CLOSED block; the
 *                      other 5 throw ⇒ fail-OPEN (continue) — matches
 *                      each Claude guard's main().catch (5 exit0, pr
 *                      blocks). [part2 ④ R1 fix: was whole-chain catch.]
 *   tool_call(edit|write) → edit policies; {block}⇒block, {allow}⇒no block.
 *   before_agent_start → harness session-state + the post-compact
 *                      re-read reminder, appended to systemPrompt
 *                      (AGENT-visible; survives compaction). [R1 fix:
 *                      reminder was session_start ctx.ui.notify =
 *                      user-only, agent-invisible.]
 *   tool_result(edit|write) → cascade mirror reminder appended to the
 *                      tool result content (AGENT-visible — pi analog of
 *                      Claude PostToolUse additionalContext). [R1 fix:
 *                      was tool_execution_end (no input field) + notify.]
 *
 * Session id: pi DOES expose a stable per-session id to extensions via
 * ctx.sessionManager.getSessionId() (ReadonlySessionManager, uuidv7,
 * created at session start — session-manager.ts:830). Used for P0/P1
 * binding exactly like Claude's stdin session_id: the AI is instructed
 * to write it into the progress file → next turn binds stable (P0).
 * [part2 ④ R2 fix: R1's sessionId:null was a factual error — it left pi
 * permanently UNBOUND even after the AI annotated the progress file.]
 * cwd comes from ctx.cwd (real pi workspace).
 *
 * pi-native: hostConfigDir ".pi" · optOutEnvVar "NAIA_HARNESS" ·
 * entryPoint "AGENTS.md" · unlock <ws>/.pi/design-doc-unlock. Deploy
 * approvals are workspace-level (.claude/deploy) → shared across hosts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const CURRENT_FILE =
	typeof __filename === "string" && path.isAbsolute(__filename)
		? __filename
		: fileURLToPath(import.meta.url);
const CURRENT_DIR =
	typeof __dirname === "string" && path.isAbsolute(__dirname)
		? __dirname
		: path.dirname(CURRENT_FILE);
const require = createRequire(CURRENT_FILE);
const WS = path.resolve(CURRENT_DIR, "..", ".."); // .pi/extensions → ws
const core = require(path.join(WS, ".agents", "hooks", "core", "harness-core.js"));
const bash = require(path.join(WS, ".agents", "hooks", "policies", "bash.js"));
const edit = require(path.join(WS, ".agents", "hooks", "policies", "edit.js"));
const protectedPaths = require(path.join(WS, ".agents", "hooks", "policies", "protected-paths.js"));
const webFetch = require(path.join(WS, ".agents", "hooks", "policies", "web-fetch.js"));
const remoteIdentity = require(path.join(WS, ".agents", "hooks", "core", "remote-identity.js"));
const remoteIdentityGate = require(path.join(WS, ".codex", "hooks", "remote-identity-gate.cjs"));
const sessionContractGate = require(path.join(WS, ".codex", "hooks", "session-contract-gate.cjs"));

const DEPLOY_DIR = path.join(WS, ".claude", "deploy"); // workspace-level approvals
const UNLOCK_FILE = path.join(WS, ".pi", "design-doc-unlock"); // pi-native marker
const UNLOCK_HINT = ".pi/design-doc-unlock"; // shown in the block message (pi-native)
const HOST = { optOutEnvVar: "NAIA_HARNESS", hostConfigDir: ".pi", entryPoint: "AGENTS.md" };

export default function (pi: ExtensionAPI) {
	// ── Bash guards: settings.json order; first block wins. Per-guard
	//    fail mode matches the Claude adapters (pr fail-CLOSED; the
	//    other 5 fail-OPEN — a throw must NOT block for them).
	pi.on("tool_call", async (event: any, ctx: any) => {
		const cwd = (ctx && ctx.cwd) || process.cwd();
		const sm = ctx && ctx.sessionManager;
		const sessionId =
			sm && typeof sm.getSessionId === "function" ? sm.getSessionId() || null : null;
		const toolName = String(event.toolName || "").toLowerCase();
		if (toolName === "bash") {
			const command = String(event.input?.command ?? event.input?.cmd ?? "");
			const workdir = typeof event.input?.workdir === "string" && event.input.workdir.trim() ? event.input.workdir.trim() : "";
			const effectiveCwd = workdir ? path.resolve(cwd, workdir) : cwd;
			const { workdir: _omittedWorkdir, ...inputWithoutWorkdir } = event.input || {};
			const data = { cwd: effectiveCwd, tool_input: { ...inputWithoutWorkdir, command } };
			// protected-paths: fail-CLOSED
			try {
				const prot = protectedPaths.commandPath(command, { cwd: effectiveCwd });
				if (prot && prot.reason) return { block: true, reason: prot.reason };
			} catch {
				return { block: true, reason: "[Harness] protected-paths guard error (fail-closed)." };
			}
			// remote-identity: fail-CLOSED
			try {
				const riEnv = {
					...process.env,
					CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR || cwd,
					...(process.env.NAIA_ADK_ROOT ? {} : { NAIA_ADK_ROOT: WS }),
				};
				const ri = remoteIdentityGate.evaluateProfile(command, effectiveCwd, riEnv);
				if (ri && ri.decision === "block") return { block: true, reason: ri.reason };
			} catch {
				return { block: true, reason: "[Harness] remote-identity guard error (fail-closed)." };
			}
			// pr-guard: fail-CLOSED
			try {
				const r = bash.prGuard(command, data);
				if (r && r.reason) return { block: true, reason: r.reason };
			} catch {
				return { block: true, reason: bash.PR_FAIL_REASON };
			}
			// catastrophicDelete & deploy: fail-CLOSED
			try {
				const r = bash.catastrophicDelete(command, data);
				if (r && r.reason) return { block: true, reason: r.reason };
			} catch {
				return { block: true, reason: "[Harness] catastrophicDelete guard error (fail-closed)." };
			}
			try {
				const r = await bash.deploy(command, data, { deployDir: DEPLOY_DIR });
				if (r && r.reason) return { block: true, reason: r.reason };
			} catch {
				return { block: true, reason: "[Harness] deploy guard error (fail-closed)." };
			}
			// shared bash policy guards: fail-CLOSED to match Claude & Codex
			const bashGuards = [
				["destructiveGit", () => bash.destructiveGit(command, data)],
				["commit", () => bash.commit(command, data)],
				["gitPush", () => bash.gitPush(command, data)],
				["emailSend", () => bash.emailSend(command, data)],
				["uncommittedArtifact", () => bash.uncommittedArtifact(command, data)],
				["detachedWorker", () => bash.detachedWorker(command, data)],
			];
			for (const [name, run] of bashGuards) {
				try {
					const r = await run();
					if (r && r.reason) return { block: true, reason: r.reason };
				} catch {
					return { block: true, reason: `[Harness] ${name} guard error (fail-closed).` };
				}
			}
			// session-contract-gate (includes gcsGuard + contract/routine/env enforcement): fail-CLOSED
			try {
				const scg = sessionContractGate.decide(
					{
						cwd,
						session_id: sessionId,
						tool_name: "Bash",
						tool_input: { command, ...(workdir ? { workdir } : {}) },
					},
					{ ...process.env, NAIA_ADK_ROOT: process.env.NAIA_ADK_ROOT || WS },
				);
				if (scg && scg.decision === "block") return { block: true, reason: scg.reason };
			} catch {
				return { block: true, reason: "[Harness] session-contract-gate error (fail-closed)." };
			}
			return;
		}
		if (toolName === "edit" || toolName === "write" || toolName === "multiedit" || toolName === "apply_patch") {
			// pi EditToolInput={path,edits:[{oldText,newText}]},
			// WriteToolInput={path,content} — the field is `path`, NOT
			// `file_path`. Policies are host-neutral, keyed to the Claude-
			// shaped contract (tool_input.file_path/content/new_string)
			// which Claude stdin provides natively; the adapter translates
			// pi's native shape into it. [part2 ④ R4 fix: raw event.input
			// had only `path` → designDoc/prodGateway/cascade silently
			// inoperative in pi = security regression.]
			const inp: any = event.input || {};
			const data = {
				cwd,
				tool_input: {
					...inp,
					file_path: inp.path ?? inp.file_path,
					content: inp.content,
					new_string: Array.isArray(inp.edits)
						? inp.edits.map((e: any) => (e && (e.newText ?? e.new_string)) || "").join("\n")
						: inp.new_string,
				},
			};
			try {
				const prot = protectedPaths.editPath(data, { cwd });
				if (prot && prot.block !== undefined) return { block: true, reason: prot.block };
			} catch {
				return { block: true, reason: "[Harness] protected-paths edit guard error (fail-closed)." };
			}
			const unlockFile = path.join(cwd || WS, ".pi", "design-doc-unlock");
			try {
				const dd = edit.designDoc(data, {
					unlockFile,
					unlockHint: UNLOCK_HINT,
				});
				if (dd && dd.block !== undefined) return { block: true, reason: dd.block };
				// {allow:true} → no block (pi has no explicit allow; absence = proceed)
			} catch {
				// design-doc original is fail-OPEN
			}
			try {
				const pg = edit.prodGateway(data);
				if (pg && pg.block !== undefined) return { block: true, reason: pg.block };
			} catch {
				// prod-gateway original is fail-OPEN
			}
			try {
				const cf = edit.duplicateCodeFile(data);
				if (cf && cf.block !== undefined) return { block: true, reason: cf.block };
			} catch {
				// copy-file-guard is fail-OPEN
			}
			const scgToolName =
				toolName === "write" ? "Write"
					: toolName === "multiedit" ? "MultiEdit"
						: toolName === "apply_patch" ? "apply_patch"
							: "Edit";
			try {
				const scg = sessionContractGate.decide(
					{
						cwd,
						session_id: sessionId,
						tool_name: scgToolName,
						tool_input: data.tool_input,
					},
					{ ...process.env, NAIA_ADK_ROOT: process.env.NAIA_ADK_ROOT || WS },
					{ unlockFile },
				);
				if (scg && scg.decision === "block") return { block: true, reason: scg.reason };
			} catch {
				return { block: true, reason: "[Harness] session-contract-gate error (fail-closed)." };
			}
			return;
		}
		if (toolName === "read" || toolName === "grep" || toolName === "glob" || toolName === "find" || toolName === "ls") {
			const inp: any = event.input || {};
			try {
				const readProt = protectedPaths.readPath(
					{
						tool_name: toolName === "grep" ? "Grep" : toolName === "glob" || toolName === "find" ? "Glob" : "Read",
						cwd,
						tool_input: {
							...inp,
							file_path: inp.path ?? inp.file_path,
							...(toolName === "grep" ? { output_mode: inp.output_mode ?? "content" } : {}),
						},
					},
					{ cwd },
				);
				if (readProt && readProt.block !== undefined) return { block: true, reason: readProt.block };
			} catch {
				return { block: true, reason: "[Harness] protected-paths read guard error (fail-closed)." };
			}
			return;
		}
		if (toolName === "webfetch" || toolName === "web_fetch" || toolName === "fetch") {
			const wf = webFetch.checkWebFetchGuard(event.input || {});
			if (wf && wf.reason) return { block: true, reason: wf.reason };
			return;
		}
	});

	// ── Anti-compact: session state + post-compact re-read reminder,
	//    appended to the system prompt (AGENT-visible, compaction-proof).
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		try {
			const cwd = (ctx && ctx.cwd) || process.cwd();
			const sm = ctx && ctx.sessionManager;
			const sessionId =
				sm && typeof sm.getSessionId === "function" ? sm.getSessionId() || null : null;
			const parts: string[] = [];
			const res = core.buildSessionInject({
				cwd,
				sessionId, // pi ReadonlySessionManager.getSessionId() — P0/P1 like Claude stdin
				hooksDir: CURRENT_DIR,
				...HOST,
			});
			if (res && res.text) parts.push(res.text);
			parts.push(core.compactReminderMessage({ entryPoint: "AGENTS.md" }));
			if (parts.length) {
				return { systemPrompt: (event.systemPrompt || "") + "\n\n" + parts.join("\n\n") };
			}
		} catch {
			// inject is best-effort; never break the agent
		}
	});

	// ── Mirror cascade reminder → appended to the tool RESULT content so
	//    the AGENT sees it (faithful analog of Claude PostToolUse
	//    additionalContext). tool_result carries input + content.
	pi.on("tool_result", async (event: any) => {
		try {
			const toolName = String(event.toolName || "").toLowerCase();
			if (toolName === "edit" || toolName === "write" || toolName === "multiedit" || toolName === "apply_patch") {
				// pi {path,...} → policy contract {file_path} (see tool_call note)
				const inp: any = event.input || {};
				const paths: string[] = [];
				const direct = inp.path ?? inp.file_path;
				if (typeof direct === "string" && direct) paths.push(direct);
				if (Array.isArray(inp.edits)) {
					for (const e of inp.edits) {
						const p = e && (e.path ?? e.file_path);
						if (typeof p === "string" && p && !paths.includes(p)) paths.push(p);
					}
				}
				if (toolName === "apply_patch") {
					for (const field of [inp.patch, inp.patchText, inp.diff, inp.input, inp.command]) {
						if (typeof field === "string" && field) {
							for (const p of edit.extractPatchPaths(field)) {
								if (p && !paths.includes(p)) paths.push(p);
							}
						}
					}
				}
				const notes: string[] = [];
				for (const fp of paths) {
					const r = edit.cascadeCheck({ tool_input: { file_path: fp } });
					if (r && r.postContext && !notes.includes(r.postContext)) notes.push(r.postContext);
				}
				if (notes.length > 0) {
					return {
						content: [
							...(event.content || []),
							{ type: "text", text: "\n" + notes.join("\n") },
						],
					};
				}
			}
		} catch {
			// best-effort
		}
	});
}
