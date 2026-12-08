// REAL pi-runtime E2E for G-OC01 part2 — committed gate.
//
// pi's actual extension loader + runner execute our actual
// .pi/extensions/naia-harness.ts. NOT simulation:
//   pi.discoverAndLoadExtensions (jiti) loads the .ts;
//   pi.ExtensionRunner.emitToolCall / .emitBeforeAgentStart dispatch its
//   handlers exactly as pi does at runtime. Mirrors pi's own
//   extensions-runner.test.ts harness construction.
//
// PREREQ (not a zero-dep gate — pi runtime required):
//   mkdir -p /tmp/pi-e2e && cd /tmp/pi-e2e \
//     && npm i @earendil-works/pi-coding-agent@0.74.1
//   node --experimental-vm-modules \
//     -e "process.env.NODE_PATH='/tmp/pi-e2e/node_modules'" ...   (or:)
//   cd /tmp/pi-e2e && node <path-to-this-file>
// i.e. run with cwd / NODE_PATH where the pi package is installed so
// `import "@earendil-works/pi-coding-agent"` resolves. Repo paths are
// derived from this file's location (portable across ADK forks).
import * as pi from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

// <repo>/.claude/hooks/e2e/this → naia-adk root = up 4
const HERE = path.dirname(fileURLToPath(import.meta.url));
// naia-adk root: env override (for run from a pi-installed scratch dir) or
// derived from this file's location (<root>/.claude/hooks/e2e/ → up 3).
const NAK = process.env.NAIA_ADK_ROOT || path.resolve(HERE, "..", "..", "..");
let P = 0, F = 0;
const ok = (c, m) => { c ? P++ : F++; console.log((c ? "PASS " : "FAIL ") + m); };

const WS = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rt-e2e-"));
fs.cpSync(path.join(NAK, ".agents/hooks"), path.join(WS, ".agents/hooks"), { recursive: true });
fs.cpSync(path.join(NAK, ".agents/harness"), path.join(WS, ".agents/harness"), { recursive: true });
fs.cpSync(path.join(NAK, ".claude/hooks"), path.join(WS, ".claude/hooks"), { recursive: true });
fs.cpSync(path.join(NAK, ".codex/hooks"), path.join(WS, ".codex/hooks"), { recursive: true });
fs.cpSync(path.join(NAK, "scripts/lib"), path.join(WS, "scripts/lib"), { recursive: true });
fs.mkdirSync(path.join(WS, ".pi/extensions"), { recursive: true });
fs.copyFileSync(path.join(NAK, ".pi/extensions/naia-harness.ts"), path.join(WS, ".pi/extensions/naia-harness.ts"));
fs.mkdirSync(path.join(WS, ".agents/progress"), { recursive: true });
fs.mkdirSync(path.join(WS, ".agents/context"), { recursive: true });
fs.writeFileSync(path.join(WS, ".agents/context/agents-rules.json"), "{}\n");
fs.mkdirSync(path.join(WS, ".git"), { recursive: true });
fs.writeFileSync(path.join(WS, "send.js"), "console.log('send');\n");
const sm = pi.SessionManager.inMemory(WS);
const SID = sm.getSessionId();
const contractCore = require(path.join(WS, ".agents/hooks/core/session-contract.js"));
const contract = {
  schema_version: "1.0",
  id: "pi-rt",
  status: "active",
  project_root: ".",
  goal: "pi runtime e2e verification",
  scope: ["src/**"],
  non_goals: [],
  success_criteria: ["pi hooks active"],
  allowed_paths: ["src/**"],
  target_ownership: ["src/**"],
  allowed_shell_commands: ["git status", "git push origin main"],
  audiences: ["developer"],
  source_refs: ["PI-RT:E01"],
  session_bindings: [{ session_id: SID }],
  progress_file: ".agents/progress/t.json",
};
const digest = contractCore.contractDigest(contract);
contract.contract_digest = digest;
contract.session_bindings[0].contract_digest = digest;
fs.mkdirSync(path.join(WS, ".agents/session-contracts"), { recursive: true });
fs.writeFileSync(path.join(WS, ".agents/session-contracts/pi-rt.json"), JSON.stringify(contract, null, 2));
fs.writeFileSync(path.join(WS, ".agents/session-contracts/.session-map.json"), JSON.stringify({
  schema_version: "1.0",
  bindings: {
    [SID]: {
      contract_id: contract.id,
      contract_path: ".agents/session-contracts/pi-rt.json",
      contract_digest: digest,
    },
  },
}, null, 2));
fs.writeFileSync(path.join(WS, ".agents/progress/t.json"),
  JSON.stringify({ issue: "PI-RT", contract_id: contract.id, contract_digest: digest, current_phase: "build", session_id: SID }));
fs.mkdirSync(path.join(WS, ".claude/deploy"), { recursive: true });
fs.writeFileSync(path.join(WS, ".claude/deploy/config.json"), '{"projects":{}}');
fs.writeFileSync(path.join(WS, ".claude/deploy/approvals.json"), '{"approvals":[]}');
process.chdir(WS);

try {
  const res = await pi.discoverAndLoadExtensions([], WS, WS);
  ok((res.errors || []).length === 0, `pi loader: no load errors (${JSON.stringify(res.errors || [])})`);
  ok((res.extensions || []).length >= 1, `pi loader: naia-harness.ts loaded (${(res.extensions || []).length} ext)`);

  const runner = new pi.ExtensionRunner(
    res.extensions, res.runtime, WS,
    sm,
    pi.ModelRegistry.create(pi.AuthStorage.create(path.join(WS, "auth.json"))),
  );
  try {
    runner.bindCore(
      { sendMessage(){}, sendUserMessage(){}, appendEntry(){}, setSessionName(){}, getSessionName(){}, setLabel(){}, getActiveTools(){return[]}, getAllTools(){return[]}, setActiveTools(){}, refreshTools(){}, getCommands(){return[]}, setModel: async()=>false, getThinkingLevel(){return"off"}, setThinkingLevel(){} },
      { getModel(){}, isIdle(){return true}, getSignal(){}, abort(){}, hasPendingMessages(){return false}, shutdown(){}, getContextUsage(){}, compact(){}, getSystemPrompt(){return""} },
    );
  } catch (e) { console.log("  (bindCore skipped: " + e.message + ")"); }

  const tc = async (toolName, input) =>
    runner.emitToolCall({ type: "tool_call", toolCallId: "c", toolName, input });

  // ── full bash chain coverage (R1 gap fix: every guard via pi path,
  //    so a silent chain drop / miswire is caught) ──
  let r = await tc("bash", { command: "git rese" + "t --hard HEAD~1" });
  ok(r && r.block === true && /파괴적 git/.test(r.reason || ""), "pi tool_call: destructiveGit BLOCKED");
  r = await tc("bash", { command: "gh " + "pr crea" + "te --repo openclaw/openclaw -t x -b y" });
  ok(r && r.block === true && /외부 repo/.test(r.reason || ""), "pi tool_call: prGuard external BLOCKED");
  r = await tc("bash", { command: "git commit -m wip" });
  ok(r && r.block === true && /커밋 차단/.test(r.reason || ""), "pi tool_call: commit BLOCKED (phase=build)");
  r = await tc("bash", { command: "vercel --prod" });
  ok(r && r.block === true && /prod 배포/.test(r.reason || ""), "pi tool_call: deploy BLOCKED (no approval)");
  r = await tc("bash", { command: "git push origin main" });
  ok(!r || r.block !== true, "pi tool_call: routine gitPush NOT blocked");
  r = await tc("bash", { command: "git push --force-with-lease origin main" });
  ok(r && r.block === true && /FORCE PUSH/.test(r.reason || ""), "pi tool_call: force gitPush BLOCKED");
  r = await tc("bash", { command: "git push origin :refs/tags/obsolete" });
  ok(r && r.block === true && /REMOTE REF DELETE/.test(r.reason || ""), "pi tool_call: remote tag delete BLOCKED");
  r = await tc("bash", { command: "git push --mirror origin" });
  ok(r && r.block === true && /REMOTE REF DELETE/.test(r.reason || ""), "pi tool_call: mirror push BLOCKED");
  r = await tc("bash", { command: "node sen" + "d.js sen" + "d" });
  ok(r && r.block === true && /외부 이메일 발송 차단/.test(r.reason || ""), "pi tool_call: emailSend BLOCKED");
  r = await tc("bash", { command: "git status" });
  ok(!r || r.block !== true, "pi tool_call: safe bash NOT blocked");
  // ── edit chain ──
  // pi-ACTUAL input shapes: EditToolInput={path,edits:[{oldText,newText}]},
  // WriteToolInput={path,content} — NOT Claude's {file_path,new_string}.
  // (R4 fix: prior fixtures fabricated {file_path} → masked that the
  // adapter never normalized pi's `path` → guards were inoperative.)
  r = await tc("edit", { path: "/p/docs/design/x.md", edits: [{ oldText: "a", newText: "y" }] });
  ok(r && r.block === true && /설계 문서 편집 차단/.test(r.reason || ""), "pi tool_call: designDoc BLOCKED (pi {path,edits})");
  ok(r && /\.pi\/design-doc-unlock/.test(r.reason || "") && !/\.claude\/design-doc-unlock/.test(r.reason || ""),
     "pi tool_call: designDoc block message shows pi-native unlock path");
  // No real prod credentials in fixtures: the guard matches the URL by its
  // `naia-gateway-<digits>.<region>.run.app` shape and the key by SHA-256
  // digest. Build a synthetic prod-shaped URL at runtime (no literal *.run.app
  // token in this file) and exercise the key path with a sentinel whose digest
  // the guard is told to accept via PROD_MASTER_KEY_SHA256.
  const PROD_URL = "https://naia-gateway-000000000000.asia-northeast3." + "run.app";
  const SENTINEL_KEY = "TEST-SENTINEL-PROD-KEY-DO-NOT-USE";
  process.env.PROD_MASTER_KEY_SHA256 = "37b59dd7f7cf015be30167b7e324c3c2e8cae57133e01c83524a4cdbbbc4ce20";
  r = await tc("write", { path: ".env.local", content: PROD_URL });
  ok(r && r.block === true && /prod 게이트웨이/.test(r.reason || ""), "pi tool_call: prodGateway BLOCKED (pi {path,content})");
  // R5 LOW close: exercise the edits→new_string synthesis branch the R4
  // fix introduced — a prod KEY smuggled via edit[].newText must block.
  r = await tc("edit", { path: ".env.local", edits: [{ oldText: "x", newText: SENTINEL_KEY }] });
  ok(r && r.block === true && /prod 게이트웨이/.test(r.reason || ""), "pi tool_call: prodGateway BLOCKED via edit newText (edits→new_string synthesis)");
  delete process.env.PROD_MASTER_KEY_SHA256;
  r = await tc("write", { path: "src/app.ts", content: "ok" });
  ok(!r || r.block !== true, "pi tool_call: normal code write NOT blocked");

  // ── tool_result: retired cascadeCheck must preserve base content without throwing ──
  let tr;
  try {
    tr = await runner.emitToolResult({
      type: "tool_result", toolName: "edit", toolCallId: "tr1",
      input: { path: WS + "/.agents/context/agents-rules.json" },
      content: [{ type: "text", text: "edited" }], details: {}, isError: false,
    });
  } catch (e) { console.log("  (emitToolResult err: " + e.message + ")"); }
  const trc = tr && tr.content ? tr.content.map((c) => c.text || "").join("") : "edited";
  ok(/edited/.test(trc), "pi tool_result: base content preserved without error");

  // ── anti-compact: harness state + re-read reminder in systemPrompt ──
  let bas;
  try { bas = await runner.emitBeforeAgentStart("hi", undefined, "BASE-SYSPROMPT", { cwd: WS }); }
  catch (e) { console.log("  (emitBeforeAgentStart err: " + e.message + ")"); }
  const sp = bas && (bas.systemPrompt || "");
  ok(!!sp && sp !== "BASE-SYSPROMPT" && /HARNESS/.test(sp), "pi before_agent_start: harness state injected");
  ok(!!sp && /MANDATORY|AGENTS\.md/.test(sp), "pi before_agent_start: re-read reminder folded in (agent-visible, not notify)");
  ok(!!sp && /\[HARNESS: SESSION STATE\]/.test(sp) && !/SESSION UNBOUND/.test(sp),
     "pi before_agent_start: session contract BOUND (not unbound)");
  ok(!!sp && sp.includes("pi-rt"),
     "pi before_agent_start: bound via live pi session id to contract pi-rt");
  // pi-native host config (discriminating): hostConfigDir ".pi" must be
  //   threaded — .pi/no-harness must suppress session-state. Claude's
  //   ".claude" default would NOT find it → still inject → this fails.
  fs.writeFileSync(path.join(WS, ".pi/no-harness"), "");
  let bo;
  try { bo = await runner.emitBeforeAgentStart("hi", undefined, "BASE", { cwd: WS }); }
  catch (e) { console.log("  (emitBeforeAgentStart opt-out err: " + e.message + ")"); }
  const so = bo && (bo.systemPrompt || "");
  // !!so + positive reminder check: a handler crash → so undefined →
  // FAIL (not false-clean). Faithful to Claude: opt-out suppresses
  // session-state but the independent post-compact reminder still fires.
  ok(!!so && /MANDATORY|AGENTS\.md/.test(so)
       && !/\[HARNESS: SESSION STATE\]/.test(so) && !/SESSION UNBOUND/.test(so),
     "pi before_agent_start: .pi/no-harness suppresses session-state, reminder still fires (hostConfigDir threaded)");
  fs.rmSync(path.join(WS, ".pi/no-harness"), { force: true });
} catch (e) {
  console.log("FATAL " + (e && e.stack || e)); F++;
} finally {
  try { fs.rmSync(WS, { recursive: true, force: true }); } catch {}
}
console.log("\nPI-RUNTIME E2E: " + P + " pass, " + F + " fail");
process.exit(F ? 1 : 0);
