#!/usr/bin/env node
/**
 * ctx-load.test.mjs — P5 Commit 2 tests for the atomic context store,
 * zero-dependency core (`ctx-core.cjs`) and ESM CLI (`ctx-load.mjs`).
 *
 * Covers T1 (negative/traversal), T2 (validate violations), T4 (caps),
 * T5 (session dedup), T6 (ledger reset), T7 (subagent isolation),
 * T8 (byte-identical build), T11 (latency), T12 (canonical tool names),
 * T13 (merged-rules snapshot), T14 (fork overlay + legacy fail-open).
 *
 * Run: node --test scripts/ctx-load.test.mjs
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const ctxCore = require(path.join(repoRoot, ".agents", "hooks", "core", "ctx-core.cjs"));
const { readAgentsRules } = require(path.join(repoRoot, ".agents", "hooks", "core", "agents-rules-load.js"));

const SESSION_BASE = `ctx-load-test-${process.pid}`;

// T13: merged-rules snapshot. Byte-identical across all 4 commits: any drift
// in these routine-policy or convention strings fails this test.
const EXPECTED_SNAPSHOT = {
  local_projects: {
    _description:
      "Projects checked out inside this workspace. Forks replace with their own. The entries below are shape examples only.",
    "naia-corp-web": {
      purpose: "Example — organization website",
      repo: "naia-corp/web",
      visibility: "public",
      entry_point: "naia-corp-web/AGENTS.md",
    },
  },
  submodules: {
    _description:
      "Repositories attached as submodules. Forks replace with their own. The entries below are shape examples only.",
    "docs-internal": {
      purpose: "Example — organization internal docs",
      repo: "naia-corp/docs-internal",
      visibility: "private",
      entry_point: "docs-internal/README.md",
    },
  },
  unbound_routine_commands: {
    _doc: "Default allow applies to routine local work. Contract-required operations remain explicit below. Commands are split into statements and every statement is checked; one refusal makes the whole call contract-required.",
    default: "allow",
    contract_required_heads: {
      _doc: "Heads whose normal use is irreversible: destroys data, escalates privilege, alters the host, or reaches another machine. Reversible operations such as stopping a process, restarting a user service or changing a permission bit are not listed.",
      destructive_filesystem: ["rm", "rmdir", "shred", "truncate", "dd", "mkfs", "mkswap", "fdisk", "parted", "wipefs"],
      privilege_and_system: ["sudo", "su", "doas", "mount", "umount", "modprobe", "insmod", "rmmod", "reboot", "shutdown", "poweroff", "halt"],
      remote_transfer: ["ssh", "scp", "sftp", "rsync", "nc", "ncat", "telnet"],
      package_publication: ["twine"],
    },
    contract_required_subcommands: {
      _doc: "Only the named subcommands are refused; harmless local subcommands remain routine. Installing or removing packages and pruning local images are reversible and are not listed.",
      git: ["reset", "clean", "filter-branch", "filter-repo", "gc", "prune", "reflog"],
      gh: ["create", "delete", "transfer", "archive", "unarchive", "rename"],
      glab: ["delete"],
      npm: ["publish", "unpublish", "deprecate"],
      pnpm: ["publish", "unpublish"],
      yarn: ["publish", "owner", "tag"],
      docker: ["push", "rm", "prune"],
      kubectl: ["apply", "delete", "patch", "replace", "scale", "rollout"],
      az: ["deployment", "webapp", "functionapp", "containerapp"],
      gcloud: ["deploy", "delete", "update", "replace", "run"],
      vercel: ["deploy", "remove", "alias", "env"],
      terraform: ["apply", "destroy", "import", "state"],
      cargo: ["publish", "yank"],
    },
    git_refused_subcommands: ["push"],
    contract_required_patterns: {
      _doc: "Patterns catch mutating forms where a safe command head has a dangerous option. Downloads (curl -o, wget -O) and global installs are reversible and are not listed.",
      patterns: [
        "(?:^|\\s)curl\\b[^\\n]*(?:\\s-X\\s*(?:POST|PUT|PATCH|DELETE)|\\s--request\\s|\\s-d\\b|\\s--data|\\s-T\\b|\\s--upload-file|\\s-F\\b|\\s--form)",
        "(?:^|\\s)wget\\b[^\\n]*(?:--post-data|--post-file|--method\\s*=?\\s*(?:POST|PUT|DELETE))",
        "(?:^|\\s)gh\\s+(?:(?:-[A-Za-z]\\s+\\S+|--[a-z-]+(?:=\\S+|\\s+\\S+))\\s+)*api\\b[^\\n]*(?:-X\\s*(?:POST|PUT|PATCH|DELETE)|--method(?:=|\\s+)(?:POST|PUT|PATCH|DELETE)|\\s-[fF](?:\\s|=|\\S)|--(?:raw-)?field(?:=|\\s)|--input(?:=|\\s))",
        "(?:^|\\s)git\\s[^\\n]*(?:--force\\b|--force-with-lease\\b)",
        "(?:^|\\s)git\\s+branch\\b[^\\n]*\\s-D\\b",
        "(?:^|\\s)mv\\s+[^\\n]*\\s/(?:etc|usr|bin|sbin|var|boot|dev|proc|sys)\\b",
        "(?:^|\\s)(?:tee|dd)\\s+[^\\n]*/(?:etc|usr|bin|sbin|boot)\\b",
        "(?:^|\\s)git\\s+(?:restore|checkout)\\b",
        "(?:^|\\s)git\\s+(?:config\\s+--global|remote\\s+(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)|stash\\s+(?:drop|clear))\\b",
        "(?:^|\\s)gh\\s+(?:pr\\s+(?:merge|comment|close|review|edit|reopen|lock)|issue\\s+comment)\\b",
        "(?:^|\\s)glab\\s+mr\\s+(?:create|merge|close|comment)\\b",
        "(?:^|\\s)az\\s+(?:group\\s+delete|vm\\s+(?:create|delete|start|stop|restart|update|resize|deallocate))\\b",
        "(?:^|\\s)gcloud\\s+compute\\s+instances\\s+(?:create|delete|update|start|stop|reset|suspend|resume)\\b",
        "(?:^|\\s)kubectl\\s+(?:create|edit|set|drain)\\b",
        "(?:^|\\s)helm\\s+(?:install|uninstall|upgrade|rollback|delete)\\b",
      ],
    },
    hidden_forms_are_resolved: {
      _doc: "Forms that hide the effective command are resolved, not refused. Environment-variable prefixes and wrappers such as env, timeout, nohup and nice are peeled so the real command is judged; an interpreter's inline -c program is judged by the same rule; when the head cannot be seen at all (command substitution, eval, xargs, shell control flow) every token on the line is checked. Launching another model runtime (claude, codex, opencode, gemini) is ordinary work. What still cannot be judged is allowed: the harness stops drift into irreversible actions; it does not out-guess a shell.",
    },
    still_requires_contract:
      "Governance and host-policy files, shared entrypoints, session contracts and registry changes remain contract-required regardless of command. All git checkout and git restore forms also require a contract; routine branch switching uses the non-destructive git switch forms.",
  },
  conventions: {
    evidence_first_review:
      "Apply interrogate (report only High/Medium defects proven by real execution: failing test, repro script, or command output; omit unexecuted speculation and style nitpicks) and blast-radius (verify 1-2 outside-the-diff boundary assumptions by execution, never naive grep lists) (docs/guides/evidence-first-review.md).",
    encode_lessons_in_structure:
      "If the same reminder is written twice, promote it to lint, metadata, or a gate script instead of bloating prompts; use hillclimb, runtime-forensics, and pause-safely playbooks when applicable (docs/guides/engineering-playbooks.md).",
    pqc_security_policy:
      "For new or modified auth, TLS, signing, encryption, or key-handling code: prefer X25519+ML-KEM (FIPS 203) hybrid key exchange, evaluate ML-DSA (FIPS 204) for new internal signatures, use AES-256-GCM AEAD and key rotation for at-rest/HNDL data, forbid custom crypto/hardcoded algorithms/downgrades, include alg/version fields for crypto agility, verify actual library support first, report key-exchange vs signature PQC separately, log exceptions with reason/scope/migration trigger, and never expose secrets/keys/tokens (docs/guides/pqc-security-policy.md).",
    zero_drift_audit_loop:
      "4-stage zero-drift loop: 2-clean design FREEZE -> build+review -> post-impl adversarial audit (CLOSED/PARTIAL/OPEN) until OPEN 0 + green CI + 2-clean (max 5) (docs/guides/development-method.md).",
    design_review_depth:
      "Planning reviews block architecture/API/security/state/schema/preservation only; defer line-level details to [IMPL-NOTE]; simplify first (Anti-Bloat); cap 2-3 (max 5), FREEZE at 0 CRITICAL (docs/guides/design-review-depth.md).",
  },
};

function sessionId(n) {
  return `${SESSION_BASE}-${n}`;
}

function freshEnv(extra = {}) {
  return { ...process.env, ...extra };
}

function makeScratchRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-load-scratch-"));
  fs.mkdirSync(path.join(dir, ".agents", "context", "atoms"), { recursive: true });
  return dir;
}

function writeAtom(root, atom, subdir = "atoms") {
  const dir = path.join(root, ".agents", "context", subdir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${atom.id}.json`);
  fs.writeFileSync(file, JSON.stringify(atom, null, 2) + "\n", "utf8");
  return file;
}

function baseAtom(id, pri = 70) {
  return {
    v: 1,
    id,
    scope: "on_demand",
    pri,
    enf: "none",
    tags: ["t"],
    hint: `hint for ${id}`,
    when: { kw: [`kw-${id}`] },
    r: [`Imperative rule for ${id}.`],
    refs: [],
  };
}

describe("ctx-load: validate + build (T2, T8)", () => {
  it("validate passes on the committed tree", () => {
    const res = ctxCore.validateAtoms(repoRoot);
    assert.equal(res.ok, true, `expected no violations, got: ${res.errors.join("; ")}`);
    assert.deepEqual(res.errors, []);
  });

  it("validate --check-index passes when the index is fresh", () => {
    const res = ctxCore.validateAtoms(repoRoot, { checkIndex: true });
    assert.equal(res.ok, true, `expected index in sync, got: ${res.errors.join("; ")}`);
  });

  it("build is byte-identical across runs (T8)", () => {
    const first = fs.readFileSync(path.join(repoRoot, ".agents", "context", ".ctx-index.json"), "utf8");
    const res = ctxCore.buildIndex(repoRoot);
    const second = fs.readFileSync(path.join(repoRoot, ".agents", "context", ".ctx-index.json"), "utf8");
    assert.equal(second, first, "rebuild must be byte-identical");
    assert.ok(res.count >= 13, `expected >=13 atoms, got ${res.count}`);
    assert.ok(!("generated_at" in JSON.parse(second)), "index must carry no timestamps");
  });

  it("validate rejects filename/id mismatch, duplicates, long r[] and bad regex (T2)", () => {
    const root = makeScratchRoot();
    try {
      fs.writeFileSync(path.join(root, "ref.md"), "x\n", "utf8");
      const good = { ...baseAtom("good"), refs: ["ref.md"] };
      writeAtom(root, good);
      writeAtom(root, { ...baseAtom("other"), refs: ["ref.md"] });
      // Duplicate id under a different filename.
      fs.writeFileSync(
        path.join(root, ".agents", "context", "atoms", "alias.json"),
        JSON.stringify({ ...baseAtom("good"), refs: ["ref.md"] }, null, 2),
        "utf8",
      );
      // Over-long rule line.
      writeAtom(root, { ...baseAtom("longrule"), r: ["x".repeat(161)], refs: ["ref.md"] });
      // Invalid cmds regex.
      writeAtom(root, { ...baseAtom("badre"), when: { cmds: ["(["] }, refs: ["ref.md"] });
      // Missing refs target.
      writeAtom(root, { ...baseAtom("badref"), refs: ["nope-missing.md"] });
      // Oversize atom.
      const big = { ...baseAtom("big"), refs: ["ref.md"] };
      big.r = ["ok rule", "y".repeat(1900)];
      writeAtom(root, big);
      const res = ctxCore.validateAtoms(root);
      assert.equal(res.ok, false, "expected violations");
      const joined = res.errors.join("\n");
      assert.match(joined, /filename does not match id/);
      assert.match(joined, /duplicate atom id: good/);
      assert.match(joined, /r\[0\] is 161 chars/);
      assert.match(joined, /invalid regex/);
      assert.match(joined, /refs target missing: nope-missing\.md/);
      assert.match(joined, /exceeds 2048B/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ctx-load: matching, caps, dedup (T1, T4-T7, T12)", () => {
  after(() => {
    for (let n = 0; n < 20; n += 1) ctxCore.resetSessionLedgers({ repoRoot, sessionId: sessionId(n) });
  });

  it("all-empty inputs match zero atoms (unbound silent contract, T1)", () => {
    const res = ctxCore.matchAtoms({ repoRoot, env: freshEnv() });
    assert.deepEqual(res, { atoms: [], more: [], bytes: 0, text: "" });
  });

  it("traversal and outside-repo paths are ignored (T1)", () => {
    const res = ctxCore.matchAtoms({ repoRoot, path: "../../etc/passwd", env: freshEnv() });
    assert.equal(res.text, "");
    assert.deepEqual(res.atoms, []);
    const abs = ctxCore.matchAtoms({ repoRoot, path: "/etc/passwd", env: freshEnv() });
    assert.equal(abs.text, "");
  });

  it("corrupt or missing index fails open with empty output (T1, T14 legacy)", () => {
    const root = makeScratchRoot();
    try {
      const res = ctxCore.matchAtoms({ repoRoot: root, prompt: "anything", env: freshEnv() });
      assert.equal(res.text, "");
      fs.mkdirSync(path.join(root, ".agents", "context"), { recursive: true });
      fs.writeFileSync(path.join(root, ".agents", "context", ".ctx-index.json"), "{oops", "utf8");
      const res2 = ctxCore.matchAtoms({ repoRoot: root, prompt: "anything", env: freshEnv() });
      assert.equal(res2.text, "");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("canonicalToolName covers cross-CLI spellings (T12)", () => {
    assert.equal(ctxCore.canonicalToolName("read_file"), "Read");
    assert.equal(ctxCore.canonicalToolName("edit_file"), "Edit");
    assert.equal(ctxCore.canonicalToolName("search_replace"), "Edit");
    assert.equal(ctxCore.canonicalToolName("replace_in_file"), "Edit");
    assert.equal(ctxCore.canonicalToolName("str_replace"), "Edit");
    assert.equal(ctxCore.canonicalToolName("write_file"), "Write");
    assert.equal(ctxCore.canonicalToolName("create_file"), "Write");
    assert.equal(ctxCore.canonicalToolName("run_command"), "Bash");
    assert.equal(ctxCore.canonicalToolName("shell_command"), "Bash");
    assert.equal(ctxCore.canonicalToolName("exec_command"), "Bash");
    assert.equal(ctxCore.canonicalToolName("multi_edit"), "MultiEdit");
    assert.equal(ctxCore.canonicalToolName("Edit"), "Edit");
    // edit_file and Edit resolve to identical matches.
    const a = ctxCore.matchAtoms({ repoRoot, tool: "edit_file", noDedup: true, env: freshEnv() });
    const b = ctxCore.matchAtoms({ repoRoot, tool: "Edit", noDedup: true, env: freshEnv() });
    assert.deepEqual(
      a.atoms.map((x) => x.id),
      b.atoms.map((x) => x.id),
    );
  });

  it("five Bash atoms collapse to <=2 atoms and <=3000B with ranked overflow in more[] (T4)", () => {
    const sid = sessionId(4);
    const first = ctxCore.matchAtoms({ repoRoot, tool: "Bash", sessionId: sid, env: freshEnv() });
    assert.ok(first.text.startsWith("[adk-ctx]"), "expected a wire envelope");
    assert.ok(first.atoms.length <= 2, `expected <=2 atoms, got ${first.atoms.length}`);
    assert.ok(first.bytes <= 3000, `expected <=3000B, got ${first.bytes}`);
    assert.deepEqual(
      first.atoms.map((x) => x.id),
      ["session-authority", "git-and-pr"],
      "expected pri DESC, id ASC ranking",
    );
    assert.deepEqual(first.more, ["drift-and-files", "external-comms", "dead-code-safety"]);
    // Overflow ids stay unmarked: the next call in the same session emits them.
    const second = ctxCore.matchAtoms({ repoRoot, tool: "Bash", sessionId: sid, env: freshEnv() });
    assert.deepEqual(
      second.atoms.map((x) => x.id),
      ["drift-and-files", "external-comms"],
    );
    const third = ctxCore.matchAtoms({ repoRoot, tool: "Bash", sessionId: sid, env: freshEnv() });
    assert.deepEqual(
      third.atoms.map((x) => x.id),
      ["dead-code-safety"],
    );
  });

  it("same trigger five times injects once per session (T5)", () => {
    const sid = sessionId(5);
    const seen = [];
    for (let i = 0; i < 5; i += 1) {
      seen.push(ctxCore.matchAtoms({ repoRoot, task: "test", sessionId: sid, env: freshEnv() }).text);
    }
    assert.ok(seen[0].startsWith("[adk-ctx]"), "first call must inject");
    assert.deepEqual(seen.slice(1), ["", "", "", ""], "repeat calls must emit nothing");
  });

  it("distinct agent or session gets an independent ledger (T7)", () => {
    const sid = sessionId(7);
    const parent = ctxCore.matchAtoms({ repoRoot, task: "review", sessionId: sid, env: freshEnv() });
    assert.ok(parent.text.startsWith("[adk-ctx]"));
    const repeat = ctxCore.matchAtoms({ repoRoot, task: "review", sessionId: sid, env: freshEnv() });
    assert.equal(repeat.text, "");
    const sub = ctxCore.matchAtoms({ repoRoot, task: "review", sessionId: sid, agentId: "sub-1", env: freshEnv() });
    assert.ok(sub.text.startsWith("[adk-ctx]"), "subagent ledger must be independent");
    assert.deepEqual(
      sub.atoms.map((x) => x.id),
      parent.atoms.map((x) => x.id),
    );
    const other = ctxCore.matchAtoms({ repoRoot, task: "review", sessionId: sessionId(70), env: freshEnv() });
    assert.ok(other.text.startsWith("[adk-ctx]"), "distinct session must be independent");
  });

  it("resetSessionLedgers clears both ledgers and re-injection works (T6)", () => {
    const sid = sessionId(6);
    const first = ctxCore.matchAtoms({ repoRoot, task: "test", sessionId: sid, env: freshEnv() });
    assert.ok(first.text.startsWith("[adk-ctx]"));
    const delta1 = ctxCore.filterSessionInjectDelta({ repoRoot, sessionId: sid, text: "hello", env: freshEnv() });
    assert.equal(delta1.emit, true);
    const seenPath = ctxCore.__internal.seenLedgerPath(repoRoot, sid, undefined);
    const injectPath = ctxCore.__internal.sessionInjectLedgerPath(repoRoot, sid);
    assert.ok(fs.existsSync(seenPath), "ctx ledger must exist");
    assert.ok(fs.existsSync(injectPath), "session-inject ledger must exist");
    ctxCore.resetSessionLedgers({ repoRoot, sessionId: sid });
    assert.ok(!fs.existsSync(seenPath), "ctx ledger must be cleared");
    assert.ok(!fs.existsSync(injectPath), "session-inject ledger must be cleared");
    const again = ctxCore.matchAtoms({ repoRoot, task: "test", sessionId: sid, env: freshEnv() });
    assert.ok(again.text.startsWith("[adk-ctx]"), "post-reset must re-inject exactly once");
  });

  it("queue + flush carry pending atoms exactly once", () => {
    const sid = sessionId(8);
    const q = ctxCore.queuePendingAtoms({ repoRoot, sessionId: sid, ids: ["pqc-security", "nope-unknown"] });
    assert.equal(q.queued, 1, "unknown ids must be skipped");
    const flushed = ctxCore.flushPendingAtoms({ repoRoot, sessionId: sid, env: freshEnv() });
    assert.deepEqual(
      flushed.atoms.map((x) => x.id),
      ["pqc-security"],
    );
    const flushed2 = ctxCore.flushPendingAtoms({ repoRoot, sessionId: sid, env: freshEnv() });
    assert.equal(flushed2.text, "", "flush must clear pending");
  });

  it("off emits nothing, shadow logs without emitting", () => {
    const sid = sessionId(9);
    const off = ctxCore.matchAtoms({ repoRoot, task: "test", sessionId: sid, env: freshEnv({ NAIA_CTX_DYNAMIC: "off" }) });
    assert.equal(off.text, "");
    const shadow = ctxCore.matchAtoms({
      repoRoot,
      task: "test",
      sessionId: sid,
      env: freshEnv({ NAIA_CTX_DYNAMIC: "shadow" }),
    });
    assert.equal(shadow.text, "");
    const after = ctxCore.matchAtoms({ repoRoot, task: "test", sessionId: sid, env: freshEnv() });
    assert.ok(after.text.startsWith("[adk-ctx]"), "shadow must not mark seen");
  });
});

describe("ctx-load: session-inject delta", () => {
  after(() => {
    for (let n = 0; n < 10; n += 1) ctxCore.resetSessionLedgers({ repoRoot, sessionId: `delta-${SESSION_BASE}-${n}` });
  });

  it("emits turn 1, suppresses repeats, emits on change and UNACKED", () => {
    const sid = `delta-${SESSION_BASE}-1`;
    const env = freshEnv();
    const turn1 = ctxCore.filterSessionInjectDelta({ repoRoot, sessionId: sid, text: "state-a", env });
    assert.equal(turn1.emit, true);
    assert.equal(turn1.text, "state-a");
    const turn2 = ctxCore.filterSessionInjectDelta({ repoRoot, sessionId: sid, text: "state-a", env });
    assert.equal(turn2.emit, false, "identical steady state must suppress");
    assert.equal(turn2.text, "");
    assert.equal(turn2.suppressed, true);
    const turn3 = ctxCore.filterSessionInjectDelta({ repoRoot, sessionId: sid, text: "state-b", env });
    assert.equal(turn3.emit, true, "phase delta must emit");
    const unacked = ctxCore.filterSessionInjectDelta({ repoRoot, sessionId: sid, text: "state-b ⛔ Baseline UNACKED", env });
    assert.equal(unacked.emit, true, "UNACKED must never be suppressed");
    const unacked2 = ctxCore.filterSessionInjectDelta({ repoRoot, sessionId: sid, text: "state-b ⛔ Baseline UNACKED", env });
    assert.equal(unacked2.emit, true, "UNACKED repeats must still emit");
  });

  it("always emits without sessionId or with NAIA_SESSION_INJECT_ALWAYS=1", () => {
    const noSession = ctxCore.filterSessionInjectDelta({ repoRoot, text: "x", env: freshEnv() });
    assert.equal(noSession.emit, true);
    const sid = `delta-${SESSION_BASE}-2`;
    const forced = ctxCore.filterSessionInjectDelta({
      repoRoot,
      sessionId: sid,
      text: "y",
      env: freshEnv({ NAIA_SESSION_INJECT_ALWAYS: "1" }),
    });
    assert.equal(forced.emit, true);
    assert.equal(forced.text, "y");
    const forced2 = ctxCore.filterSessionInjectDelta({
      repoRoot,
      sessionId: sid,
      text: "y",
      env: freshEnv({ NAIA_SESSION_INJECT_ALWAYS: "1" }),
    });
    assert.equal(forced2.emit, true, "ALWAYS=1 must never suppress");
  });
});

describe("ctx-load: fork overlay (T14)", () => {
  it("atoms.fork wins by id and validates independently", () => {
    const root = makeScratchRoot();
    try {
      writeAtom(root, baseAtom("shared", 70));
      writeAtom(root, baseAtom("base-only", 60));
      writeAtom(root, { ...baseAtom("shared", 95), hint: "fork override hint" }, "atoms.fork");
      const built = ctxCore.buildIndex(root);
      assert.equal(built.count, 2);
      const index = JSON.parse(
        fs.readFileSync(path.join(root, ".agents", "context", ".ctx-index.json"), "utf8"),
      );
      const shared = index.atoms.find((a) => a.id === "shared");
      assert.equal(shared.pri, 95, "fork entry must win by id");
      const res = ctxCore.validateAtoms(root, { checkIndex: true });
      assert.equal(res.ok, true, res.errors.join("; "));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("ctx-load: merged-rules snapshot (T13)", () => {
  it("readAgentsRules subset is byte-identical across commits", () => {
    const merged = readAgentsRules(repoRoot);
    const live = {
      local_projects: merged.local_projects,
      submodules: merged.submodules,
      unbound_routine_commands: merged.ai_workflow.routine_action_authorization.unbound_routine_commands,
      conventions: {
        evidence_first_review: merged.conventions.evidence_first_review,
        encode_lessons_in_structure: merged.conventions.encode_lessons_in_structure,
        pqc_security_policy: merged.conventions.pqc_security_policy,
        zero_drift_audit_loop: merged.conventions.zero_drift_audit_loop,
        design_review_depth: merged.conventions.design_review_depth,
      },
    };
    assert.deepEqual(live, EXPECTED_SNAPSHOT, "merged-rules snapshot drifted; see DESIGN-v3 T13");
  });
});

describe("ctx-load: latency + CLI (T11)", () => {
  it("matchAtoms p95 stays well under 30ms in-process (T11)", () => {
    const samples = [];
    for (let i = 0; i < 200; i += 1) {
      const start = process.hrtime.bigint();
      ctxCore.matchAtoms({ repoRoot, tool: "Bash", noDedup: true, env: freshEnv() });
      samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)];
    assert.ok(p95 < 30, `p95 ${p95.toFixed(2)}ms exceeds 30ms budget`);
  });

  it("CLI match with no signals exits 0 with empty stdout (fail-open)", () => {
    const res = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "ctx-load.mjs"), "match"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "");
  });

  it("CLI validate --check-index exits 0 on the committed tree", () => {
    const res = spawnSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "ctx-load.mjs"), "validate", "--check-index"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
  });
});
