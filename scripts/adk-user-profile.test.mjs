import { test, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { loadMuseProfile, loadProfile, mergeMuseSettings, mergeRule, mergeSettings, MUSE_PROFILE_HOOKS, parseArgs, PROFILE_HOOKS, run, validateMuseProfileHooks, validateProfileHooks } from "./adk-user-profile.mjs"
import "../.claude/hooks/profile-role-guards.test.cjs"
import "../.claude/hooks/profile-user-guards.test.cjs"
import "../.claude/hooks/lead-write-guard.test.cjs"
import "../.claude/hooks/subagent-spawn-guard.test.cjs"
import "../.claude/hooks/plan-review-write-guard.test.cjs"
import "../.agents/hooks/muse-pretooluse-adapter.test.cjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
// Keep every fixture under the system temporary folder, never beside the checkout.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "naia-adk-user-profile-"))
after(() => fs.rmSync(scratch, { recursive: true, force: true }))
const tmpHome = () => fs.mkdtempSync(path.join(scratch, "adk-user-profile-"))
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"))
const costFile = (home) => path.join(home, ".claude/cost-guard/policy.json")
const modelFile = (home) => path.join(home, ".claude/subagent-model-policy.json")
const writeReadyPolicies = (home) => {
  fs.mkdirSync(path.dirname(costFile(home)), { recursive: true })
  fs.writeFileSync(costFile(home), JSON.stringify({ configDir: path.join(home, ".claude"), expectedEmail: "account@example.invalid" }))
  fs.copyFileSync(path.join(root, "templates/claude-user-profile/subagent-model.policy.example.json"), modelFile(home))
  if (process.platform !== "win32") fs.chmodSync(modelFile(home), 0o600)
}
const readyHome = () => { const home = tmpHome(); writeReadyPolicies(home); return home }

test("the installed lead launcher checks its real working directory and role before executing the profile command", { skip: process.platform === "win32" }, () => {
  const instance = tmpHome()
  const workspace = path.join(instance, "writer")
  fs.mkdirSync(path.join(instance, "config"))
  fs.mkdirSync(path.join(workspace, "memory/groups/team"), { recursive: true })
  fs.mkdirSync(path.join(workspace, "memory/common"), { recursive: true })
  fs.mkdirSync(path.join(workspace, ".claude"))
  fs.writeFileSync(path.join(workspace, "adk.json"), JSON.stringify({ kind: "agent", id: "writer", agent_config: { groups: ["team"] } }))
  fs.writeFileSync(path.join(instance, "config/work-ledger.json"), JSON.stringify({ roles: [{ role: "writer", handoff: { group: "team", workspace: "writer" } }] }))
  const settings = path.join(workspace, ".claude/settings.local.json")
  fs.writeFileSync(settings, JSON.stringify({ autoMemoryEnabled: false }))
  const marker = path.join(instance, "started")
  const launcher = path.join(instance, "role launcher")
  fs.symlinkSync(path.join(root, "scripts/work-ledger/start-role-session.sh"), launcher)
  const env = { PATH: process.env.PATH, HOME: instance, NAIA_ADK_ROOT: instance, NAIA_ROLE: "writer", MARKER: marker }
  for (const provider of ["claude", "codex"]) {
    const cli = path.join(instance, provider)
    fs.writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$MARKER"\nexit 17\n', { mode: 0o755 })
    const start = (extra, cwd = workspace) => spawnSync(launcher, [cli, "two words"], {
      cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 10000,
    })
    for (const [overrides, cwd] of [
      [{ NAIA_ROLE: "" }, workspace], [{ NAIA_ROLE: "other" }, workspace], [{}, instance],
      [{ ADK_ROLE: "other" }, workspace], [{ WORKER_RUNNER_ID: "child" }, workspace],
      [{ NAIA_ADK_ROOT: "" }, workspace],
    ]) {
      const denied = start(overrides, cwd)
      assert.ok(denied.status > 0 && denied.status !== 17, denied.stderr)
      assert.ok(denied.stderr.trim())
      assert.equal(fs.existsSync(marker), false)
    }
    if (provider === "claude") {
      fs.writeFileSync(settings, JSON.stringify({ autoMemoryEnabled: true }))
      const denied = start({})
      assert.match(denied.stderr, /Claude memory settings/)
      assert.equal(fs.existsSync(marker), false)
      fs.writeFileSync(settings, JSON.stringify({ autoMemoryEnabled: false }))
    }
    const started = start({ NAIA_ROLE: "", ADK_ROLE: "writer" })
    assert.equal(started.status, 17, started.stderr)
    assert.equal(started.stdout, "")
    assert.equal(fs.readFileSync(marker, "utf8"), "two words\n")
    fs.unlinkSync(marker)
  }
})

const nodeProcess = (args, options = {}) => new Promise((resolve, reject) => {
  // Regular descriptors preserve actual stdin JSON on hosts whose sandbox
  // does not support Node's subprocess pipe transport.
  const io = tmpHome()
  const input = path.join(io, "stdin"), output = path.join(io, "stdout"), errorFile = path.join(io, "stderr")
  fs.writeFileSync(input, options.input ?? "")
  const descriptors = [fs.openSync(input, "r"), fs.openSync(output, "w"), fs.openSync(errorFile, "w")]
  let child
  try { child = spawn(process.execPath, args, { ...options, stdio: descriptors }) }
  finally { descriptors.forEach((fd) => fs.closeSync(fd)) }
  const timer = setTimeout(() => { child.kill(); reject(new Error("Node subprocess timed out")) }, 10000)
  child.on("error", (error) => { clearTimeout(timer); reject(error) })
  child.on("close", (status) => {
    clearTimeout(timer)
    try { resolve({ status, stdout: fs.readFileSync(output, "utf8"), stderr: fs.readFileSync(errorFile, "utf8") }) }
    catch (error) { reject(error) }
    finally { fs.rmSync(io, { recursive: true, force: true }) }
  })
})
const hookOutput = async (args, options) => {
  const result = await nodeProcess(args, options)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test("apply adds env, absolute hooks and the rule block, keeping existing settings", () => {
  const home = readyHome()
  const existing = { model: "opus", env: { KEEP: "1" }, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "gate" }] }] } }
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify(existing))
  fs.writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "# mine\n")
  const result = run({ mode: "apply", home, adkRoot: root }, new Date("2026-11-05T06:00:00Z"))
  assert.equal(result.changed.length, 5)
  assert.ok(result.changed.includes(path.join(home, ".config", "muse", "settings.json")))
  assert.ok(result.changed.includes(path.join(home, ".gemini", "GEMINI.md")))
  assert.ok(result.changed.includes(path.join(home, ".config", "opencode", "AGENTS.md")))
  const s = read(path.join(home, ".claude", "settings.json"))
  assert.equal(s.model, "opus")
  assert.equal(s.env.KEEP, "1")
  assert.equal(s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "200000")
  assert.equal(s.env.NAIA_ADK_ROOT, root)
  assert.equal(s.env.NAIA_COST_GUARD_POLICY, path.join(home, ".claude/cost-guard/policy.json"))
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, "gate")
  assert.match(s.hooks.SessionStart[0].hooks[0].command, new RegExp(`${root}/\\.claude/hooks/role-compact-brief\\.js`))
  assert.equal(s.hooks.PostCompact, undefined)
  const muse = read(path.join(home, ".config", "muse", "settings.json"))
  assert.equal(muse.schema_version, 1)
  assert.match(muse.hooks.PreToolUse[0].hooks[0].command, /muse-pretooluse-adapter\.cjs/)
  const rule = fs.readFileSync(path.join(home, ".claude", "CLAUDE.md"), "utf8")
  assert.ok(rule.startsWith("# mine\n"))
  assert.match(rule, /naia-adk claude-user-profile: begin/)
  assert.ok(fs.existsSync(path.join(home, ".claude", "settings.json.bak-20261105T060000")))
})

test("instance root sets NAIA_ADK_ROOT while hook commands stay on the ADK root", () => {
  const home = readyHome()
  const instance = path.join(home, "instance")
  fs.mkdirSync(path.join(instance, ".claude"), { recursive: true })
  run({ mode: "apply", home, adkRoot: root, instanceRoot: instance }, new Date("2026-11-05T06:00:00Z"))
  const s = read(path.join(home, ".claude", "settings.json"))
  assert.equal(s.env.NAIA_ADK_ROOT, instance)
  assert.match(s.hooks.PreToolUse[0].hooks[0].command, new RegExp(`${root}/\\.claude/hooks/`))
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, instanceRoot: instance }).drift, [])
  assert.deepEqual(run({ mode: "check", home, adkRoot: root }).drift, [
    path.join(home, ".claude", "settings.json"),
    path.join(home, ".config", "muse", "settings.json"),
  ])
})

test("parseArgs defaults the instance root to the ADK root and refuses one without .claude", () => {
  assert.equal(parseArgs(["check", "--adk-root", root]).instanceRoot, root)
  const bare = tmpHome()
  assert.throws(() => parseArgs(["check", "--adk-root", root, "--instance-root", bare]), /missing instance \.claude/)
})

test("apply twice is a no-op and check then reports no drift", () => {
  const home = readyHome()
  run({ mode: "apply", home, adkRoot: root })
  const again = run({ mode: "apply", home, adkRoot: root })
  assert.deepEqual(again.changed, [])
  assert.deepEqual(run({ mode: "check", home, adkRoot: root }).drift, [])
})

test("check reports drift when a profile env value is changed", () => {
  const home = readyHome()
  run({ mode: "apply", home, adkRoot: root })
  const f = path.join(home, ".claude", "settings.json")
  const s = read(f)
  s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "1000000"
  fs.writeFileSync(f, JSON.stringify(s))
  assert.deepEqual(run({ mode: "check", home, adkRoot: root }).drift, [f])
})

test("mergeRule replaces only the marked block", () => {
  const once = mergeRule("a\n", "rule v1")
  const twice = mergeRule(`${once}tail\n`, "rule v2")
  assert.match(twice, /rule v2/)
  assert.doesNotMatch(twice, /rule v1/)
  assert.ok(twice.startsWith("a\n") && twice.endsWith("tail\n"))
})

test("mergeSettings does not duplicate a hook already present", () => {
  const profile = { env: {}, hooks: { PostCompact: [{ hooks: [{ type: "command", command: "x" }] }] } }
  const merged = mergeSettings(mergeSettings({}, profile), profile)
  assert.equal(merged.hooks.PostCompact.length, 1)
})

test("re-apply replaces a profile hook left at an old ADK path or on PostCompact", () => {
  const home = readyHome()
  const old = 'node "/old/adk/.claude/hooks/role-compact-brief.js" SessionStart'
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: old }, { type: "command", command: "mine" }] }],
    PostCompact: [{ hooks: [{ type: "command", command: 'node "/old/adk/.claude/hooks/role-compact-brief.js" PostCompact' }] }],
  } }))
  run({ mode: "apply", home, adkRoot: root })
  const s = read(path.join(home, ".claude", "settings.json"))
  const commands = s.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command))
  assert.deepEqual(commands.filter((c) => c.includes("role-compact-brief")), [`"${process.execPath}" "${root}/.claude/hooks/role-compact-brief.js"`])
  assert.ok(commands.includes("mine"))
  assert.equal(s.hooks.PostCompact, undefined)
})

test("apply refuses an ADK root without the hook file", () => {
  const fake = tmpHome()
  assert.throws(() => run({ mode: "check", home: tmpHome(), adkRoot: fake }), /missing hook/)
})

test("role-compact-brief lists only existing absolute paths from .naia-role.json", async () => {
  const cwd = tmpHome()
  const mission = path.join(cwd, "mission.md")
  fs.writeFileSync(mission, "secret text")
  fs.writeFileSync(path.join(cwd, ".naia-role.json"), JSON.stringify({ role: "dev", read: [mission, "/no/such/file", "relative.md"] }))
  const hook = async (input) => JSON.parse(await hookOutput([path.join(root, ".claude/hooks/role-compact-brief.js")], { input: JSON.stringify(input) })).hookSpecificOutput
  const compact = await hook({ cwd, source: "compact" })
  assert.equal(compact.hookEventName, "SessionStart")
  assert.match(compact.additionalContext, /압축됐습니다/)
  assert.match(compact.additionalContext, /역할: dev/)
  assert.ok(compact.additionalContext.includes(mission))
  assert.match(compact.additionalContext, /없는 경로: \/no\/such\/file/)
  assert.match(compact.additionalContext, /없는 경로: relative\.md/)
  assert.doesNotMatch(compact.additionalContext, /secret text/)
  assert.match((await hook({ cwd, source: "startup" })).additionalContext, /세션 시작/)
})

test("role-compact-brief warns without a role file and includes mandatory reads", async () => {
  const cwd = tmpHome()
  const out = await hookOutput([path.join(root, ".claude/hooks/role-compact-brief.js")], { input: JSON.stringify({ cwd, source: "compact" }) })
  assert.match(out, /역할 미션 파일 없음/)
  const require = createRequire(import.meta.url)
  const hook = require(path.join(root, ".claude/hooks/role-compact-brief.js"))
  const entry = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8").split("## Mandatory Reads")[1].split("When planning")[0]
  for (const item of hook.MANDATORY) { assert.ok(entry.includes(item)); assert.ok(out.includes(item)) }
  const declared = [...entry.matchAll(/`(\.agents\/context\/[^`]+)`/g)].map((m) => m[1])
  assert.deepEqual(hook.MANDATORY, declared)
})

test("duplicate headings and incomplete markers refuse writes and report check drift", () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, ".claude"))
  const file = path.join(home, ".claude", "CLAUDE.md")
  for (const [content, error] of [["# Compact instructions\nmanual\n", /line 1/], ["<!-- naia-adk claude-user-profile: begin -->\nkeep", /unmatched/]]) {
    fs.writeFileSync(file, content)
    assert.throws(() => run({ mode: "apply", home, adkRoot: root }), error)
    assert.match(run({ mode: "check", home, adkRoot: root }).error, error)
    assert.equal(fs.readFileSync(file, "utf8"), content)
  }
})

test("overridden environment keys are reported without values", () => {
  const home = readyHome()
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({env: {CLAUDE_CODE_AUTO_COMPACT_WINDOW: "old"}}))
  assert.deepEqual(run({ mode: "apply", home, adkRoot: root }).overridden, ["env.CLAUDE_CODE_AUTO_COMPACT_WINDOW"])
})

test("stateless safety hooks block dangerous input in a role directory", async () => {
  const cwd = tmpHome()
  const cases = [["destructive-git-guard.js", "git reset --hard"], ["catastrophic-delete-guard.js", "rm -rf /"], ["git-push-guard.js", "git push --force"], ["email-send-guard.js", "node send.js send --to example"]]
  for (const [name, command] of cases) {
    const invoke = (cmd) => hookOutput([path.join(root, ".claude/hooks", name)], { cwd, env: {...process.env, CLAUDE_PROJECT_DIR: cwd}, input: JSON.stringify({tool_name: "Bash", cwd, tool_input: {command: cmd}}) })
    assert.match(await invoke(command), /"block"/, name)
    assert.equal(await invoke("ls"), "", name)
  }
})

test("PROFILE_HOOKS exactly matches settings and repository hook matchers", () => {
  const { settings } = loadProfile(root)
  validateProfileHooks(settings)
  const repository = read(path.join(root, ".claude/settings.json"))
  for (const name of PROFILE_HOOKS.filter((name) => name.endsWith(".js") && name !== "role-compact-brief.js")) {
    const matchers = (source, event = "PreToolUse") => (source.hooks[event] ?? []).filter((group) => group.hooks.some((hook) => hook.command.includes(`/${name}`))).map((group) => group.matcher ?? null)
    assert.deepEqual(matchers(settings), matchers(repository), name)
    if (name === "subagent-spawn-guard.js") {
      for (const event of ["PostToolUse", "PostToolUseFailure", "SubagentStop"]) {
        assert.deepEqual(matchers(settings, event), matchers(repository, event), `${name} (${event})`)
        assert.equal(matchers(settings, event).length, 1, `${name} (${event}) registered`)
      }
    }
  }
  const missing = structuredClone(settings)
  missing.hooks.SessionStart = []
  assert.throws(() => validateProfileHooks(missing), /disagree/)
  const extra = structuredClone(settings)
  extra.hooks.SessionStart.push({ hooks: [{ command: '"node" "/adk/new-guard.cjs"' }] })
  assert.throws(() => validateProfileHooks(extra), /disagree/)
})

test("policies are copied once, preserved byte for byte, and checked without exposing values", () => {
  const home = tmpHome()
  const policy = costFile(home)
  assert.ok(run({ mode: "check", home, adkRoot: root }).drift.includes(policy))
  assert.throws(() => run({ mode: "apply", home, adkRoot: root }), /keys: configDir, expectedEmail/)
  assert.deepEqual(read(policy), read(path.join(root, "templates/claude-user-profile/cost-guard.policy.example.json")))
  assert.equal(fs.statSync(policy).mode & 0o777, 0o600)
  assert.equal(fs.existsSync(path.join(home, ".claude/settings.json")), false)
  assert.equal(fs.existsSync(path.join(home, ".claude/CLAUDE.md")), false)
  for (const content of ['{ "custom": "preserve formatting" }\n', '{broken']) {
    fs.writeFileSync(policy, content)
    assert.throws(() => run({ mode: "apply", home, adkRoot: root }), /policy required:/)
    assert.equal(fs.readFileSync(policy, "utf8"), content)
  }
  assert.ok(run({ mode: "check", home, adkRoot: root }).drift.includes(policy))
  writeReadyPolicies(home)
  run({ mode: "apply", home, adkRoot: root })
  assert.deepEqual(run({ mode: "check", home, adkRoot: root }).drift, [])
})

test("cost preflight reports keys for nested placeholders and runtime-invalid values without altering settings", () => {
  const home = readyHome()
  run({ mode: "apply", home, adkRoot: root })
  const settingsFile = path.join(home, ".claude/settings.json")
  const ruleFile = path.join(home, ".claude/CLAUDE.md")
  const settings = fs.readFileSync(settingsFile, "utf8"), rule = fs.readFileSync(ruleFile, "utf8")
  const valid = read(costFile(home))
  for (const [change, key] of [
    [{ configDir: "{{USER_HOME}}/.claude" }, "configDir"],
    [{ expectedEmail: "{{ACCOUNT}}@example.invalid" }, "expectedEmail"],
    [{ extraEmails: ["{{EXTRA}}@example.invalid"] }, "extraEmails.0"],
    [{ extraConfigDirs: ["{{DIRECTORY"] }, "extraConfigDirs.0"],
    [{ limits: { maxContextTokens: -1 } }, "limits.maxContextTokens"],
    [{ quotaFreshSeconds: 181 }, "quotaFreshSeconds"],
  ]) {
    const content = JSON.stringify({ ...valid, ...change })
    fs.writeFileSync(costFile(home), content)
    let message
    assert.throws(() => run({ mode: "apply", home, adkRoot: root }), (error) => { message = error.message; return message.includes(costFile(home)) && message.includes(`keys: ${key}`) })
    assert.doesNotMatch(message, /\{\{|account@example|181|USER_HOME|EXTRA/)
    assert.ok(run({ mode: "check", home, adkRoot: root }).drift.includes(costFile(home)))
    assert.equal(fs.readFileSync(costFile(home), "utf8"), content)
    assert.equal(fs.readFileSync(settingsFile, "utf8"), settings)
    assert.equal(fs.readFileSync(ruleFile, "utf8"), rule)
  }
})

test("model policy preflight blocks invalid and placeholder policies, preserving originals", () => {
  const home = readyHome()
  const policy = modelFile(home)
  const valid = read(policy)
  for (const content of ["{", "{}", JSON.stringify({ ...valid, allowedModels: ["{{MODEL}}"] }), JSON.stringify({ ...valid, overrideFile: "{{OVERRIDE}}" }), JSON.stringify({ ...valid, requireBrief: "yes" })]) {
    fs.writeFileSync(policy, content)
    assert.throws(() => run({ mode: "apply", home, adkRoot: root }), error => error.message.includes(policy) && !error.message.includes("{{"))
    assert.ok(run({ mode: "check", home, adkRoot: root }).drift.includes(policy))
    assert.equal(fs.readFileSync(policy, "utf8"), content)
    assert.equal(fs.existsSync(path.join(home, ".claude/settings.json")), false)
    assert.equal(fs.existsSync(path.join(home, ".config/muse/settings.json")), false)
  }
  fs.rmSync(policy)
  run({ mode: "apply", home, adkRoot: root })
  assert.deepEqual(read(policy), valid)
  assert.equal(fs.statSync(policy).mode & 0o777, 0o600)
  assert.deepEqual(run({ mode: "check", home, adkRoot: root }).drift, [])
})

test("check catches changed hook matchers and apply restores the declared events", () => {
  const home = readyHome()
  run({ mode: "apply", home, adkRoot: root })
  const file = path.join(home, ".claude/settings.json")
  const settings = read(file)
  settings.hooks.PreToolUse.find((group) => group.hooks.some((hook) => hook.command.includes("deploy-guard.js"))).matcher = "Read"
  const sessionHook = settings.hooks.SessionStart.pop()
  settings.hooks.PostCompact = [sessionHook]
  fs.writeFileSync(file, JSON.stringify(settings))
  assert.ok(run({ mode: "check", home, adkRoot: root }).drift.includes(file))
  run({ mode: "apply", home, adkRoot: root })
  assert.deepEqual(run({ mode: "check", home, adkRoot: root }).drift, [])
  const repaired = read(file)
  assert.equal(repaired.hooks.PreToolUse.find((group) => group.hooks.some((hook) => hook.command.includes("deploy-guard.js"))).matcher, "Bash")
  assert.equal(repaired.hooks.PostCompact, undefined)
})

test("role-compact-brief handles empty and mixed read arrays", async () => {
  const cwd = tmpHome()
  const mission = path.join(cwd, "mission.md")
  fs.writeFileSync(mission, "mission body")
  for (const entries of [[], [null, 1, {}, false, mission]]) {
    fs.writeFileSync(path.join(cwd, ".naia-role.json"), JSON.stringify({ read: entries }))
    const output = JSON.parse(await hookOutput([path.join(root, ".claude/hooks/role-compact-brief.js")], { cwd, input: JSON.stringify({ cwd }) })).hookSpecificOutput.additionalContext
    assert.ok(output.includes(path.join(root, ".agents/context/agents-rules.json")))
    if (!entries.length) assert.match(output, /역할 미션 파일 없음/)
    else assert.ok(output.includes(mission))
    assert.doesNotMatch(output, /mission body|\[object Object\]|없는 경로: (?:null|1|false)/)
  }
})

for (const manual of [false, true]) test(`CLI apply/check/apply/check preserves ${manual ? "manual summary rules" : "a prepared home"}`, async (t) => {
  const home = readyHome()
  const ruleFile = path.join(home, ".claude/CLAUDE.md")
  if (manual) {
    fs.mkdirSync(path.dirname(ruleFile), { recursive: true })
    fs.writeFileSync(ruleFile, "# My summary rules\nKeep the open task and the test results.\n")
  }
  const statuses = []
  for (const mode of ["apply", "check", "apply", "check"]) {
    const result = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), mode, "--home", home])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    statuses.push(result.status)
    if (statuses.length === 3) assert.match(result.stdout, /already up to date/)
  }
  if (manual) assert.ok(fs.readFileSync(ruleFile, "utf8").startsWith("# My summary rules\nKeep the open task and the test results.\n"))
  t.diagnostic(`apply/check/apply/check: ${statuses.join("/")}`)
})

test("CLI empty home stops before settings, reports only policy keys, then succeeds after configuration", async (t) => {
  const home = tmpHome()
  const statuses = []
  for (const mode of ["apply", "check", "apply", "check"]) {
    const result = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), mode, "--home", home])
    assert.equal(result.status, mode === "apply" ? 2 : 1)
    const output = result.stderr + result.stdout
    assert.ok(output.includes(costFile(home)))
    assert.match(output, /keys: configDir/)
    assert.match(output, /expectedEmail/)
    assert.doesNotMatch(output, /\{\{|ACCOUNT_EMAIL|USER_HOME/)
    statuses.push(result.status)
    assert.equal(fs.existsSync(path.join(home, ".claude/settings.json")), false)
    assert.equal(fs.existsSync(path.join(home, ".config/muse/settings.json")), false)
  }
  const policy = read(costFile(home))
  policy.configDir = path.join(home, ".claude")
  policy.expectedEmail = "account@example.invalid"
  fs.writeFileSync(costFile(home), JSON.stringify(policy))
  for (const mode of ["apply", "check", "apply", "check"]) {
    const result = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), mode, "--home", home])
    assert.equal(result.status, 0, result.stderr || result.stdout)
  }
  t.diagnostic(`empty apply/check/apply/check: ${statuses.join("/")}; configured: 0/0/0/0`)
})

test("CLI invalid configDir types report keys without exposing policy values", async () => {
  const home = readyHome()
  run({ mode: "apply", home, adkRoot: root })
  const settingsFile = path.join(home, ".claude/settings.json")
  const settings = fs.readFileSync(settingsFile, "utf8")
  for (const configDir of [987654321, true, ["private-value-marker"], { privateKey: "private-value-marker" }]) {
    fs.writeFileSync(costFile(home), JSON.stringify({ configDir, expectedEmail: "account@example.invalid" }))
    for (const mode of ["apply", "check"]) {
      const result = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), mode, "--home", home])
      assert.equal(result.status, mode === "apply" ? 2 : 1)
      const output = result.stdout + result.stderr
      assert.ok(output.includes(costFile(home)))
      assert.match(output, /keys: configDir/)
      assert.doesNotMatch(output, /987654321|private-value-marker|privateKey|Received|TypeError/)
      assert.equal(fs.readFileSync(settingsFile, "utf8"), settings)
    }
  }
})

test("MUSE_PROFILE_HOOKS matches templates/muse-user-profile/settings.json and validates mismatches", () => {
  const { settings } = loadMuseProfile(root)
  validateMuseProfileHooks(settings)
  assert.equal(settings.schema_version, 1)
  assert.deepEqual(MUSE_PROFILE_HOOKS, PROFILE_HOOKS)
  const missing = structuredClone(settings)
  missing.hooks.PreToolUse.pop()
  assert.throws(() => validateMuseProfileHooks(missing), /disagree/)
  const extra = structuredClone(settings)
  extra.hooks.PreToolUse.push({ hooks: [{ command: '"node" "/adk/muse-pretooluse-adapter.cjs" --hook "/adk/extra.js"' }] })
  assert.throws(() => validateMuseProfileHooks(extra), /disagree/)
  const withMatcher = structuredClone(settings)
  withMatcher.hooks.PreToolUse[0].matcher = "bash"
  assert.throws(() => validateMuseProfileHooks(withMatcher), /catch-all/)
  const noAdapter = structuredClone(settings)
  noAdapter.hooks.PreToolUse[0].hooks[0].command = '"node" "/adk/direct.js"'
  assert.throws(() => validateMuseProfileHooks(noAdapter), /muse-pretooluse-adapter\.cjs/)
})

test("--target muse applies ~/.config/muse/settings.json without Claude policies, preserves existing keys, and replaces stale adapter entries", async () => {
  const home = tmpHome()
  const museFile = path.join(home, ".config", "muse", "settings.json")
  fs.mkdirSync(path.dirname(museFile), { recursive: true })
  fs.writeFileSync(museFile, JSON.stringify({
    model: "test-model",
    hooks: {
      PreToolUse: [
        { hooks: [{ type: "command", command: "custom-user-hook" }] },
        { hooks: [{ type: "command", command: '"node" "/old/adk/.agents/hooks/muse-pretooluse-adapter.cjs" --hook "/old/hook.js"' }] },
      ],
    },
  }))

  const applied = run({ mode: "apply", home, adkRoot: root, target: "muse" }, new Date("2026-11-15T05:00:00Z"))
  assert.deepEqual(applied.changed, [museFile])
  assert.equal(fs.existsSync(path.join(home, ".claude")), false)
  assert.ok(fs.existsSync(`${museFile}.bak-20261115T050000`))

  const saved = read(museFile)
  assert.equal(saved.schema_version, 1)
  assert.equal(saved.model, "test-model")
  const cmds = saved.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command))
  assert.ok(cmds.includes("custom-user-hook"))
  assert.ok(!cmds.some((c) => c.includes("/old/adk/")))
  assert.equal(cmds.filter((c) => c.includes("muse-pretooluse-adapter.cjs")).length, 1)
  assert.equal(Object.keys(saved.hooks).length, 9)
  assert.equal(run({ mode: "check", home, adkRoot: root, target: "muse" }).drift.length, 0)

  // Mutate a matcher -> check catches drift -> CLI --target muse apply restores cleanly.
  saved.hooks.PreToolUse.find((g) => g.hooks.some((h) => h.command.includes("muse-pretooluse-adapter.cjs"))).matcher = "bogus"
  fs.writeFileSync(museFile, JSON.stringify(saved))
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, target: "muse" }).drift, [museFile])

  const cliApply = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), "apply", "--home", home, "--target", "muse"])
  assert.equal(cliApply.status, 0, cliApply.stderr || cliApply.stdout)
  const cliCheck = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), "check", "--home", home, "--target", "muse"])
  assert.equal(cliCheck.status, 0, cliCheck.stderr || cliCheck.stdout)
  assert.equal(mergeMuseSettings(saved, saved).schema_version, 1)
})

test("--target claude leaves ~/.config/muse untouched", () => {
  const home = readyHome()
  const result = run({ mode: "apply", home, adkRoot: root, target: "claude" })
  assert.equal(result.changed.includes(path.join(home, ".claude", "settings.json")), true)
  assert.equal(fs.existsSync(path.join(home, ".config", "muse", "settings.json")), false)
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, target: "claude" }).drift, [])
})

test("--target agy applies ~/.gemini/GEMINI.md, preserves user rules, and detects drift", async () => {
  const home = tmpHome()
  const agyFile = path.join(home, ".gemini", "GEMINI.md")
  fs.mkdirSync(path.dirname(agyFile), { recursive: true })
  fs.writeFileSync(agyFile, "# custom agy rules\n")

  const applied = run({ mode: "apply", home, adkRoot: root, target: "agy" }, new Date("2026-11-15T05:00:00Z"))
  assert.deepEqual(applied.changed, [agyFile])
  assert.equal(fs.existsSync(path.join(home, ".claude")), false)
  assert.ok(fs.existsSync(`${agyFile}.bak-20261115T050000`))
  const content = fs.readFileSync(agyFile, "utf8")
  assert.ok(content.startsWith("# custom agy rules\n"))
  assert.match(content, /naia-adk claude-user-profile: begin/)
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, target: "agy" }).drift, [])

  // Drift detection and CLI restore
  fs.writeFileSync(agyFile, content.replace("naia-adk claude-user-profile: begin -->\n", "naia-adk claude-user-profile: begin -->\n# tampered\n"))
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, target: "agy" }).drift, [agyFile])
  const cliApply = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), "apply", "--home", home, "--target", "agy"])
  assert.equal(cliApply.status, 0, cliApply.stderr || cliApply.stdout)
  const cliCheck = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), "check", "--home", home, "--target", "agy"])
  assert.equal(cliCheck.status, 0, cliCheck.stderr || cliCheck.stdout)
})

test("--target opencode applies ~/.config/opencode/AGENTS.md, preserves user rules, and detects drift", async () => {
  const home = tmpHome()
  const opencodeFile = path.join(home, ".config", "opencode", "AGENTS.md")
  fs.mkdirSync(path.dirname(opencodeFile), { recursive: true })
  fs.writeFileSync(opencodeFile, "# custom opencode rules\n")

  const applied = run({ mode: "apply", home, adkRoot: root, target: "opencode" }, new Date("2026-11-15T05:00:00Z"))
  assert.deepEqual(applied.changed, [opencodeFile])
  assert.equal(fs.existsSync(path.join(home, ".claude")), false)
  assert.ok(fs.existsSync(`${opencodeFile}.bak-20261115T050000`))
  const content = fs.readFileSync(opencodeFile, "utf8")
  assert.ok(content.startsWith("# custom opencode rules\n"))
  assert.match(content, /naia-adk claude-user-profile: begin/)
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, target: "opencode" }).drift, [])

  // Drift detection and CLI restore
  fs.writeFileSync(opencodeFile, "# wiped\n")
  assert.deepEqual(run({ mode: "check", home, adkRoot: root, target: "opencode" }).drift, [opencodeFile])
  const cliApply = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), "apply", "--home", home, "--target", "opencode"])
  assert.equal(cliApply.status, 0, cliApply.stderr || cliApply.stdout)
  const cliCheck = await nodeProcess([path.join(root, "scripts/adk-user-profile.mjs"), "check", "--home", home, "--target", "opencode"])
  assert.equal(cliCheck.status, 0, cliCheck.stderr || cliCheck.stdout)
})

test("Claude and Codex recover the same installed role's memory and open cards across a provider change", async () => {
  const { main: ledger } = await import("./work-ledger/ledger.mjs")
  const instance = tmpHome(), home = readyHome()
  fs.mkdirSync(path.join(instance, ".claude"))
  const roles = ["writer", "auditor"].map(role => ({
    role, handoff: {
      workspace: "agents/" + role, group: "team-a",
      notes: { common: ["preferences.md"], group: ["handoff.md"] },
      legacy_card_channels: ["approved-legacy"],
    },
  }))
  fs.mkdirSync(path.join(instance, "config"))
  const configFile = path.join(instance, "config/work-ledger.json")
  const configure = () => fs.writeFileSync(configFile, JSON.stringify({ roles }))
  for (const entry of roles) {
    const workspace = path.join(instance, entry.handoff.workspace)
    for (const group of ["team-a", "team-b"]) {
      const dir = path.join(workspace, "memory/groups", group)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "handoff.md"), entry.role + "-" + group)
    }
    fs.mkdirSync(path.join(workspace, "memory/common"))
    fs.writeFileSync(path.join(workspace, "memory/common/preferences.md"), "preference-" + entry.role)
    fs.writeFileSync(path.join(workspace, "adk.json"), JSON.stringify({
      kind: "agent", id: entry.role, agent_config: { groups: ["team-a", "team-b"] },
    }))
  }
  const add = (role, id, channel = "test-channel") => ledger(["add", "--root", instance, "--role", role, "--id", id,
    "--title", id, "--channel", channel, "--msg-id", "1100000000000000001", "--due", "2027-01-01T00:00:00Z"])
  await add("writer", "legacy-allowed", "approved-legacy")
  await add("writer", "legacy-unknown")
  configure()
  await add("writer", "writer-card")
  await add("auditor", "auditor-card")
  const cwd = path.join(instance, roles[0].handoff.workspace)
  const env = { ...process.env, NAIA_ROLE: "writer", NAIA_ADK_ROOT: instance, ADK_ROLE: "", LEDGER_ITEM_ID: "", WORKER_RUNNER_ID: "" }
  const codex = [path.join(root, "scripts/work-ledger/role-handoff.mjs"), "--codex-hook", instance]
  const claude = [path.join(root, ".claude/hooks/role-compact-brief.js")]
  const event = (where = cwd) => JSON.stringify({ hook_event_name: "SessionStart", cwd: where, source: "startup" })
  const fire = async (cmd, vars = env, where = cwd) => JSON.parse(await hookOutput(cmd, { env: vars, input: event(where), cwd: where }))

  const hooksFile = path.join(home, ".codex/hooks.json")
  fs.mkdirSync(path.dirname(hooksFile))
  fs.writeFileSync(hooksFile, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "another-hook" }] }] } }))
  const args = parseArgs(["apply", "--target", "codex", "--home", home, "--adk-root", root, "--instance-root", instance])
  assert.deepEqual(run(args).changed, [hooksFile])
  assert.deepEqual(run({ ...args, mode: "check" }).drift, [])
  assert.deepEqual(run(args).changed, [])
  const commands = read(hooksFile).hooks.SessionStart.flatMap(group => group.hooks.map(h => h.command))
  assert.equal(commands[0], "another-hook")
  assert.ok(commands[1].includes(codex[0]) && commands[1].includes(instance))

  roles[0].handoff.claude_auto_memory = true
  configure()
  const localSettings = path.join(cwd, ".claude/settings.local.json")
  fs.mkdirSync(path.dirname(localSettings))
  fs.writeFileSync(localSettings, JSON.stringify({ existingRoleSetting: 42 }))
  const fullArgs = { ...args, target: "all" }
  assert.ok(run(fullArgs).changed.includes(localSettings))
  const nativeDir = path.join(cwd, "memory/groups/team-a")
  assert.deepEqual(read(localSettings), { existingRoleSetting: 42, autoMemoryEnabled: true, autoMemoryDirectory: nativeDir })
  assert.deepEqual(run({ ...fullArgs, mode: "check" }).drift, [])
  fs.writeFileSync(path.join(nativeDir, "MEMORY.md"), "memory index from the existing Claude role")

  fs.writeFileSync(path.join(cwd, ".naia-role.json"), JSON.stringify({ role: "stale-role", read: ["/stale-mission"] }))
  const fromCodex = (await fire(codex)).hookSpecificOutput.additionalContext
  const fromClaude = (await fire(claude)).hookSpecificOutput.additionalContext
  assert.equal(fromClaude.slice(fromClaude.indexOf("Role handoff (")), fromCodex)
  assert.doesNotMatch(fromClaude, /stale-role|stale-mission/)
  const first = JSON.parse(fromCodex.split("\n").at(-1))
  assert.deepEqual(first.cards.map(card => card.id).sort(), ["legacy-allowed", "writer-card"])
  assert.equal(first.cards[0].source.msg_id, "1100000000000000001")
  assert.match(fromCodex, /preference-writer/)
  assert.match(fromCodex, /memory index from the existing Claude role/)
  assert.match(fromCodex, /writer-team-a/)
  assert.doesNotMatch(fromCodex, /auditor|writer-team-b|legacy-unknown/)

  fs.writeFileSync(path.join(cwd, "memory/groups/team-a/handoff.md"), "new shared memory")
  const next = (await fire(codex)).hookSpecificOutput.additionalContext
  assert.match(next, /new shared memory/)
  assert.notEqual(next.split("\n")[0], fromCodex.split("\n")[0])
  assert.deepEqual((await fire(claude)).hookSpecificOutput.additionalContext.split("Role handoff (").at(-1), next.split("Role handoff (").at(-1))
  assert.equal((await fire(codex, { ...env, NAIA_ROLE: "auditor" })).continue, false)
  assert.equal((await fire(codex, { ...env, ADK_ROLE: "auditor" })).continue, false)
  assert.equal(await hookOutput(codex, { input: event(), env: { ...env, LEDGER_ITEM_ID: "child" } }), "")
  for (const hook of [claude, codex]) {
    const outside = JSON.parse(await hookOutput(hook, { input: event(home), env }))
    assert.equal(outside.continue, false)
    assert.match(outside.stopReason, /directory differs/)
  }
  assert.equal(await hookOutput(codex, { input: event(home), env: { ...env, NAIA_ROLE: "", ADK_ROLE: "" } }), "")
  assert.equal(await hookOutput(codex, { input: event(home), env: { ...env, NAIA_ADK_ROOT: home } }), "")

  roles[0].handoff.group = "team-b"
  roles[0].handoff.legacy_card_channels = []
  configure()
  await add("writer", "writer-second-group")
  const switched = (await fire(codex)).hookSpecificOutput.additionalContext
  assert.match(switched, /writer-second-group/)
  assert.match(switched, /writer-team-b/)
  assert.doesNotMatch(switched, /writer-card|legacy-allowed|new shared memory|auditor/)
  assert.equal((await fire(claude)).continue, false)
  assert.ok(run(fullArgs).changed.includes(localSettings))
  assert.equal(read(localSettings).autoMemoryDirectory, path.join(cwd, "memory/groups/team-b"))
  roles[0].handoff.claude_auto_memory = false
  roles[0].handoff.group = "team-a"
  configure()
  assert.equal((await fire(claude)).continue, false)
  assert.ok(run({ ...fullArgs, mode: "check" }).drift.includes(localSettings))
  assert.ok(run(fullArgs).changed.includes(localSettings))
  assert.deepEqual(read(localSettings), { existingRoleSetting: 42, autoMemoryEnabled: false })
  const disabled = (await fire(claude)).hookSpecificOutput.additionalContext
  assert.match(disabled, /new shared memory/)
  assert.doesNotMatch(disabled, /writer-second-group|memory index from the existing Claude role/)
  roles[0].handoff.notes.group = ["../team-a/handoff.md"]
  configure()
  for (const hook of [claude, codex]) {
    const denied = await fire(hook)
    assert.equal(denied.continue, false)
    assert.equal(denied.hookSpecificOutput, undefined)
  }
})
