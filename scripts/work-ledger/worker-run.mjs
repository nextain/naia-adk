#!/usr/bin/env node
import { assertLedgerOwner } from "../lib/work-ledger-owner.mjs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkIndependentReviewer, commandDigest, resolveWorkerStep, workerProfilePath } from "./worker-profile.mjs";
import { isInitialCapacityRefusal, isNativeResult, openWorkerPrompt, readNativeResult } from "./native-session-result.mjs";
import { validateRequiredSkills } from "../check-skills-index.mjs";
import { evaluateReviewPreflight } from "../../.agents/skills/review-pass/scripts/review-preflight.mjs";
import {
  assertDependenciesDone,
  changeLedger,
  isWorkerItem,
  ledgerPath,
  loadLedgerConfig,
  oneLine,
  processStart,
  readLedger,
  runtimeEnv,
  safeName,
  systemRunner,
  validateCardBasis,
  validDate,
  validToolName,
  validUnitName,
} from "./ledger.mjs";

const SELF_PATH = fileURLToPath(import.meta.url);
const STARTUP_GRACE_MS = 5000;
const BOOLEAN_FLAGS = new Set([
  "dry",
  "wait",
  "foreground",
  "json",
  "strict-parent",
  "allow-unchanged-result",
]);
const KNOWN_TOOL_PATTERNS = [
  [/^agy(?:-cli)?$/i, "agy"],
  [/^codex(?:-cli)?$/i, "codex"],
  [/^muse(?:-bin)?(?:-[\d.]+)?$/i, "muse"],
  [/^claude(?:-code)?$/i, "claude"],
  [/^opencode(?:-cli)?$/i, "opencode"],
  [/^gemini(?:-cli)?$/i, "gemini"],
  [/^goose$/i, "goose"],
  [/^droid$/i, "droid"],
  [/^aider$/i, "aider"],
  [/^grok(?:-cli)?$/i, "grok"],
  [/^pi$/i, "pi"],
];
const STRIP_EXT_RE = /\.(?:c?js|mjs|sh|exe)$/i;

const hash = (value) => createHash("sha256").update(String(value)).digest("hex");

function normalizeUnitName(raw) {
  if (!oneLine(raw)) throw new Error("Invalid --unit");
  const trimmed = raw.trim();
  const unit = /\.(?:service|scope)$/.test(trimmed) ? trimmed : `${trimmed}.service`;
  if (!validUnitName(unit)) throw new Error(`Invalid systemd unit name: ${raw}`);
  return unit;
}

export function workerUnitName(root, role, id) {
  safeName(role);
  safeName(id);
  const rootTag = hash(root).slice(0, 8);
  const suffix = hash(JSON.stringify([root, role, id])).slice(0, 12);
  let base = `adk-worker-${rootTag}-${role}-${id}`;
  if (Buffer.byteLength(base) > 200) {
    base = `adk-worker-${rootTag}-${suffix}-${hash(id).slice(0, 16)}`;
  }
  return `${base}.service`;
}

export function makeWorkerId(name, now = Date.now()) {
  const slug = String(name ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+|[-_]+$/g, "")
    .slice(0, 32);
  const stamp = new Date(now).toISOString().replace(/[-:.]/g, "").slice(0, 16);
  const rand = randomBytes(3).toString("hex");
  const id = slug ? `w-${slug}-${stamp}-${rand}` : `w-${stamp}-${rand}`;
  return safeName(id);
}

export function detectTool(command, explicitTool) {
  if (explicitTool !== undefined) {
    if (!validToolName(explicitTool)) throw new Error(`Invalid --tool: ${explicitTool}`);
    return explicitTool;
  }
  if (!Array.isArray(command) || !command.length) throw new Error("Command is required");
  let idx = 0;
  while (idx < command.length) {
    const token = String(command[idx] || "");
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      idx++;
      continue;
    }
    const base = path.basename(token).replace(STRIP_EXT_RE, "");
    if (base === "env" || base === "nohup" || base === "setsid" || base === "nice" || base === "ionice") {
      idx++;
      while (idx < command.length && String(command[idx]).startsWith("-")) {
        if (command[idx] === "--") { idx++; break; }
        if (/^(?:-n|-u|--unset|-C|--chdir|-c|-p)$/.test(command[idx])) idx += 2;
        else idx++;
      }
      continue;
    }
    if (base === "timeout") {
      idx++;
      while (idx < command.length && String(command[idx]).startsWith("-")) {
        if (command[idx] === "--") { idx++; break; }
        if (/^(?:-k|-s|--kill-after|--signal)$/.test(command[idx])) idx += 2;
        else idx++;
      }
      if (idx < command.length) idx++;
      continue;
    }
    if (base === "heavy-run") {
      idx++;
      if (command[idx] === "--name") idx += 2;
      if (command[idx] === "--") idx++;
      continue;
    }
    for (const [pattern, toolName] of KNOWN_TOOL_PATTERNS) {
      if (pattern.test(base)) return toolName;
    }
    const sanitized = base.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^[^a-zA-Z0-9]+|[-.]+$/g, "");
    return sanitized && validToolName(sanitized) ? sanitized : "custom";
  }
  return "custom";
}

export function parseWorkerArgs(args = []) {
  const tokens = [...args];
  const dashIdx = tokens.indexOf("--");
  const head = dashIdx >= 0 ? tokens.slice(0, dashIdx) : tokens;
  const command = dashIdx >= 0 ? tokens.slice(dashIdx + 1) : [];

  let subcommand = null;
  if (head[0] && !head[0].startsWith("-")) {
    subcommand = head.shift();
  }
  const opts = {};
  for (let i = 0; i < head.length; i++) {
    const arg = head[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf("=");
    if (eq > 2) {
      opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      opts[key] = true;
      continue;
    }
    if (head[i + 1] === undefined || (head[i + 1].startsWith("--"))) {
      throw new Error(`Missing --${key} value`);
    }
    opts[key] = head[++i];
  }
  if (opts["result-file"] !== undefined && opts.result === undefined) opts.result = opts["result-file"];
  if (opts.title !== undefined && opts.name === undefined) opts.name = opts.title;
  if (opts["parent-id"] !== undefined && opts.parent === undefined) opts.parent = opts["parent-id"];

  const cmd = subcommand ?? "start";
  if (!["start", "run", "finish", "reconcile", "list", "_exec"].includes(cmd)) {
    throw new Error("Commands: start finish reconcile list");
  }
  return { commandName: cmd === "run" ? "start" : cmd, opts, command };
}

export async function snapshotResultBaseline(resultPath) {
  if (!resultPath) return null;
  try {
    const st = await stat(resultPath, { bigint: true });
    if (st.isFile() && st.size > 0n) {
      return { size: Number(st.size), mtime_ns: st.mtimeNs.toString() };
    }
    return null;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

export async function inspectResultFile(resultPath, initialResult = null, { allowUnchanged = false } = {}) {
  if (!resultPath) return { valid: true, reason: null, size: null };
  let st;
  try {
    st = await stat(resultPath, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return { valid: false, reason: "result-missing", size: 0 };
    }
    throw error;
  }
  if (!st.isFile()) return { valid: false, reason: "result-missing", size: 0 };
  if (st.size === 0n) return { valid: false, reason: "result-empty", size: 0 };
  if (
    !allowUnchanged &&
    initialResult &&
    Number(st.size) === initialResult.size &&
    st.mtimeNs.toString() === initialResult.mtime_ns
  ) {
    return { valid: false, reason: "result-unchanged", size: Number(st.size) };
  }
  return { valid: true, reason: null, size: Number(st.size) };
}

export function parseSystemctlShowOutput(raw) {
  const props = {};
  for (const line of String(raw || "").split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  const exitRaw = props.ExecMainStatus;
  const pidRaw = props.ExecMainPID;
  const execMainStatus =
    exitRaw !== undefined && exitRaw !== "" && Number.isInteger(Number(exitRaw))
      ? Number(exitRaw)
      : null;
  const execMainPid =
    pidRaw !== undefined && pidRaw !== "" && Number.isInteger(Number(pidRaw))
      ? Number(pidRaw)
      : 0;
  return {
    id: props.Id || "",
    loadState: props.LoadState || "unknown",
    activeState: props.ActiveState || "unknown",
    subState: props.SubState || "unknown",
    result: props.Result || "unknown",
    execMainStatus,
    execMainPid,
  };
}

export async function probeSystemdUnit(unit, { runner = systemRunner, env = process.env } = {}) {
  try {
    const stdout = await runner(
      "systemctl",
      [
        "--user",
        "show",
        unit,
        "--no-pager",
        "--property=Id,LoadState,ActiveState,SubState,Result,ExecMainStatus,ExecMainPID",
      ],
      { env: runtimeEnv(env) },
    );
    return { ok: true, ...parseSystemctlShowOutput(stdout) };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export function defaultPidProbe(pid, startToken = null) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const observed = processStart(pid);
  if (observed === null) return false;
  if (startToken && observed !== "unknown" && observed !== startToken) return false;
  return true;
}

function buildChildEnv({ env, config, role, id, parent, resultPath, unit, tool, requiredSkills }) {
  const skillsList = parseRequiredSkillsList(requiredSkills);
  const childEnv = {
    ...env,
    LEDGER_ROLE: role,
    LEDGER_ITEM_ID: id,
    ...(parent ? { LEDGER_PARENT_ID: parent } : {}),
    ...(resultPath ? { LEDGER_RESULT_FILE: resultPath } : {}),
    ...(unit ? { LEDGER_UNIT: unit } : {}),
    ...(skillsList.length ? { LEDGER_REQUIRED_SKILLS: skillsList.join(",") } : {}),
    LEDGER_TOOL: tool,
  };
  delete childEnv[config?.provider?.token_env || "DISCORD_BOT_TOKEN"];
  delete childEnv.DISCORD_BOT_TOKEN;
  return childEnv;
}

async function resolveRootAndResult(opts, workCwd) {
  if (!oneLine(opts.result)) throw new Error("worker-run requires --result <path>");
  return path.isAbsolute(opts.result)
    ? path.resolve(opts.result)
    : path.resolve(workCwd, opts.result);
}

function missingReceipt(item) {
  if (item.profile && !item.profile_started_at) return "missing-launch-receipt";
  if (isNativeResult(item.profile?.result_mode) && !item.profile.session_id) return "missing-session-receipt";
  return null;
}

function controllerAlive(item, probe) {
  const controller = item.dispatch_controller ?? item.sensor_controller;
  return controller && probe(controller.pid, controller.start_token);
}

function recordWorkerEnd(ledger, worker, ended) {
  worker.ended = ended;
  const parent = ledger.items.find(row => row.id === worker.parent);
  if (parent?.drive?.run?.worker_id === worker.id && parent.drive.result_file === worker.result) {
    parent.drive.run.ended_at = ended;
  }
}

function parseRequiredSkillsList(raw) {
  if (typeof raw === "string") return raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(raw)) return raw;
  return [];
}

function assertRequiredSkillsAvailable(root, skills) {
  const list = parseRequiredSkillsList(skills);
  if (!list.length) return;
  const check = validateRequiredSkills(root, list);
  if (!check.ok) {
    const err = new Error(
      `ERR_MISSING_REQUIRED_SKILLS: missing or unindexed required skills: ${[...check.missing, ...check.invalid.map(String)].join(", ")}`,
    );
    err.code = "ERR_MISSING_REQUIRED_SKILLS";
    throw err;
  }
}

export const STRUCTURED_RECEIPT_TIERS = new Set(["T2", "T3", "IT", "E2E"]);

function resolveGitHead(workCwd) {
  if (!workCwd || typeof workCwd !== "string") return null;
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: workCwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return /^[0-9a-f]{7,64}$/i.test(head) ? head.toLowerCase() : null;
  } catch {
    return null;
  }
}

function isValidCommitSha(rawSha, gitHead = null) {
  if (typeof rawSha !== "string") return false;
  const sha = rawSha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(sha)) return false;
  if (/^0+$/.test(sha) || /^(.)\1+$/.test(sha)) return false;
  if (gitHead && !gitHead.startsWith(sha) && !sha.startsWith(gitHead)) return false;
  return true;
}

function isStructuredReceiptObject(obj, { gitHead = null } = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const hasPass =
    obj.exit_code === 0 ||
    obj.exitCode === 0 ||
    String(obj.status ?? obj.result ?? "").trim().toUpperCase() === "PASS" ||
    obj.passed === true;
  const hasCmd =
    (typeof obj.command === "string" && obj.command.trim().length > 0) ||
    (typeof obj.cmd === "string" && obj.cmd.trim().length > 0) ||
    (Array.isArray(obj.commands) && obj.commands.some((c) => typeof c === "string" && c.trim().length > 0));
  if (!hasPass || !hasCmd) return false;
  const shaField = obj.commit_sha ?? obj.commitSha ?? obj.sha ?? obj.commit ?? obj.revision ?? obj.rev;
  if (shaField === undefined || shaField === null || String(shaField).trim() === "") return false;
  if (!isValidCommitSha(String(shaField), gitHead)) return false;
  return true;
}

export function hasStructuredVerificationEvidence(raw, { workCwd } = {}) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const trimmed = raw.trim();
  const gitHead = workCwd ? resolveGitHead(workCwd) : null;
  if (trimmed.startsWith("{")) {
    try {
      if (isStructuredReceiptObject(JSON.parse(trimmed), { gitHead })) return true;
    } catch {
      /* fall through to markdown / fenced-json inspection */
    }
  }
  const fencedBlocks = trimmed.matchAll(/```json\s*([\s\S]*?)```/gi);
  for (const match of fencedBlocks) {
    try {
      if (isStructuredReceiptObject(JSON.parse(match[1].trim()), { gitHead })) return true;
    } catch {
      /* ignore non-receipt json blocks */
    }
  }
  const hasOutcome = /\bexit[_\s-]?code\s*[:=]\s*0\b/i.test(trimmed) || /\b(?:PASS|PASSED)\b/.test(trimmed);
  const hasCommand =
    /`[^`\r\n]*\S[^`\r\n]*`/.test(trimmed) ||
    /\b(?:command|cmd)\s*[:=]\s*\S+/i.test(trimmed) ||
    /^\s*\$\s+\S+/m.test(trimmed);
  const shaMatches = [...trimmed.matchAll(/\b(?:commit(?:[_\s-]?sha)?|sha(?:256)?|rev(?:ision)?)\s*[:=#]?\s*([0-9a-f]{7,64})\b/gi)];
  const hasCommitSha = shaMatches.some((match) => isValidCommitSha(match[1], gitHead));
  return hasOutcome && hasCommand && hasCommitSha;
}

export async function evaluatePostworkGate({
  workCwd,
  resultPath,
  preflightBase = null,
  verificationTier = null,
  verificationReceipt = null,
} = {}) {
  let reviewPreflight = null;
  if (preflightBase) {
    try {
      const report = evaluateReviewPreflight({ root: workCwd, base: preflightBase });
      reviewPreflight = {
        verdict: report.verdict,
        reason: report.reason,
        complexity_sha256: report.complexitySha256,
      };
      if (report.verdict === "NOT_CLEAN") {
        return {
          passed: false,
          reason: "review-preflight-not-clean",
          verification_tier: verificationTier || null,
          review_preflight: reviewPreflight,
        };
      }
    } catch (error) {
      return {
        passed: false,
        reason: `review-preflight-error:${error.message}`,
        verification_tier: verificationTier || null,
        review_preflight: null,
      };
    }
  }

  if (verificationTier) {
    const tier = String(verificationTier).trim().toUpperCase();
    const requiresReceipt = STRUCTURED_RECEIPT_TIERS.has(tier);
    if (requiresReceipt) {
      let hasReceipt = false;
      if (typeof verificationReceipt === "string" && verificationReceipt.trim()) {
        const trimmedReceipt = verificationReceipt.trim();
        if (hasStructuredVerificationEvidence(trimmedReceipt, { workCwd })) {
          hasReceipt = true;
        } else {
          try {
            const receiptBody = await readFile(path.resolve(workCwd || process.cwd(), trimmedReceipt), "utf8");
            hasReceipt = hasStructuredVerificationEvidence(receiptBody, { workCwd });
          } catch {
            hasReceipt = false;
          }
        }
      }
      if (!hasReceipt && resultPath) {
        try {
          const body = await readFile(resultPath, "utf8");
          hasReceipt = hasStructuredVerificationEvidence(body, { workCwd });
        } catch {
          hasReceipt = false;
        }
      }
      if (!hasReceipt) {
        return {
          passed: false,
          reason: "postwork-verification-missing",
          verification_tier: tier,
          review_preflight: reviewPreflight,
        };
      }
    }
  }

  return {
    passed: true,
    reason: null,
    verification_tier: verificationTier ? String(verificationTier).trim().toUpperCase() : null,
    review_preflight: reviewPreflight,
  };
}

export async function finishWorkerRun(
  opts,
  { now, clock = now === undefined ? Date.now : () => now } = {},
) {
  const root = path.resolve(opts.root || process.cwd());
  const role = safeName(opts.role);
  const id = safeName(opts.id);
  await loadLedgerConfig({ root, configPath: opts.config, role });

  let exitCode = null;
  if (opts.exit !== undefined && opts.exit !== null && opts.exit !== "") {
    const parsed = Number(opts.exit);
    if (!Number.isInteger(parsed)) throw new Error(`Invalid --exit: ${opts.exit}`);
    exitCode = parsed;
  } else if (!opts.reason) {
    throw new Error("finish requires integer --exit <code> (or --reason)");
  }

  const currentLedger = await readLedger(root, role);
  const existing = currentLedger.items.find((i) => i.id === id);
  if (!existing) throw new Error(`Unknown worker run: ${id}`);
  if (!isWorkerItem(existing)) throw new Error(`Item ${id} is not a worker run`);
  if (existing.status !== "running") {
    if (opts.ifRunning) return existing;
    throw new Error(`Worker run ${id} is already ${existing.status}`);
  }

  const workCwd = existing.cwd || root;
  const effectiveResult =
    opts.result !== undefined
      ? opts.result === null || opts.result === "-"
        ? null
        : path.isAbsolute(opts.result)
          ? path.resolve(opts.result)
          : path.resolve(workCwd, opts.result)
      : existing.result;

  if (existing.profile && effectiveResult !== existing.result) {
    throw new Error("A profiled worker must finish with its recorded result file");
  }
  const resultCheck = await inspectResultFile(effectiveResult, existing.initial_result, {
    allowUnchanged: !existing.profile && (opts.allowUnchangedResult === true || opts["allow-unchanged-result"] === true),
  });

  let nextStatus = "failed";
  let nextReason = opts.reason ? String(opts.reason) : null;
  if (exitCode === 0 && !opts.reason) {
    if (resultCheck.valid) {
      nextStatus = "done";
      nextReason = null;
    } else {
      nextStatus = "failed";
      nextReason = resultCheck.reason;
    }
  } else if (nextReason === null) {
    nextReason = exitCode === null ? "unit-missing" : "exit-nonzero";
  }

  const endedIso = new Date(clock()).toISOString();
  const parentItem = existing.parent
    ? currentLedger.items.find((r) => r.id === existing.parent && !isWorkerItem(r))
    : null;
  const preflightBase = opts["preflight-base"] ?? opts.preflightBase ?? existing.preflight_base ?? parentItem?.preflight_base ?? null;
  const verificationTier = opts["verification-tier"] ?? opts.verificationTier ?? existing.verification_tier ?? parentItem?.verification_tier ?? null;
  const verificationReceipt = opts["verification-receipt"] ?? opts.verificationReceipt ?? opts["postwork-receipt"] ?? null;
  let postworkGate = null;
  if (nextStatus === "done" && (preflightBase || verificationTier)) {
    postworkGate = await evaluatePostworkGate({
      workCwd,
      resultPath: effectiveResult,
      preflightBase,
      verificationTier,
      verificationReceipt,
    });
    if (!postworkGate.passed) {
      nextStatus = "failed";
      nextReason = postworkGate.reason;
    }
  }

  return changeLedger(root, role, async (l) => {
    const item = l.items.find((i) => i.id === id);
    if (!item) throw new Error(`Unknown worker run: ${id}`);
    if (!isWorkerItem(item)) throw new Error(`Item ${id} is not a worker run`);
    if (item.status !== "running") {
      if (opts.ifRunning) return item;
      throw new Error(`Worker run ${id} is already ${item.status}`);
    }
    const missing = missingReceipt(item);
    if (nextStatus === "done" && missing) {
      nextStatus = "failed";
      nextReason = missing;
    }
    item.status = nextStatus;
    recordWorkerEnd(l, item, endedIso);
    item.exit = exitCode;
    item.reason = nextReason;
    item.launch_pending = false;
    if (postworkGate) {
      item.postwork_gate = {
        passed: postworkGate.passed,
        checked_at: endedIso,
        ...(postworkGate.verification_tier ? { verification_tier: postworkGate.verification_tier } : {}),
        ...(postworkGate.reason ? { reason: postworkGate.reason } : {}),
      };
      if (postworkGate.review_preflight) {
        item.review_preflight = postworkGate.review_preflight;
      }
    }
    delete item.sensor_controller;
    delete item.dispatch_controller;
    if (effectiveResult !== existing.result) item.result = effectiveResult;
    if (opts.note !== undefined) item.note = String(opts.note);
    else if (nextStatus === "failed" && !item.note && nextReason) {
      item.note =
        nextReason === "result-missing" || nextReason === "result-empty" || nextReason === "result-unchanged"
          ? `종료 코드 0이나 결과 파일 확인 실패(${nextReason})`
          : `종료(${nextReason}, exit=${exitCode ?? "null"})`;
    }
    return item;
  });
}

// Keep partial output private. A later write by an inherited child descriptor
// cannot change the result inode once the finished snapshot has been published.
async function captureStdout(resultPath) {
  const dir = await mkdtemp(path.join(path.dirname(resultPath), ".adk-stdout-"));
  const output = path.join(dir, "output");
  let handle;
  try { handle = await open(output, "wx", 0o600); }
  catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  return {
    fd: handle.fd,
    directory: dir,
    async finish(publish, commit = snapshot => rename(snapshot, resultPath), inspectFailure) {
      try {
        await handle.close();
        if (!publish) return inspectFailure ? await inspectFailure(output) : false;
        const snapshot = path.join(dir, "finished");
        await copyFile(output, snapshot);
        if ((await stat(snapshot)).size === 0) throw new Error("Worker stdout was empty");
        await commit(snapshot);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

async function publishNativeAnswer({ root, role, id, pid, resultMode, resultPath }, snapshot) {
  const { session, answer } = await readNativeResult(resultMode, snapshot);
  await writeFile(snapshot, answer);
  await changeLedger(root, role, async ledger => {
    const item = ledger.items.find(row => row.id === id);
    if (item?.status !== "running" || item.pid !== pid || !item.profile_started_at || item.profile?.result_mode !== resultMode) {
      throw new Error("Native answer no longer belongs to the running worker");
    }
    if (ledger.items.some(row => row.profile?.session_id === session)) throw new Error("Native session already used by a worker");
    await rename(snapshot, resultPath);
    item.profile.session_id = session;
  });
}

async function runSubprocessAndRecord(params, { clock = Date.now } = {}) {
  if (!params.ordered) return runWorkerAttempt(params, { clock });
  for (const [index, route] of params.ordered.entries()) {
    const next = params.ordered[index + 1];
    const out = await runWorkerAttempt({
      ...params, command: route.command, tool: detectTool([route.binding.cli]), resultMode: route.binding.result_mode,
    }, { clock, next, unavailableExitCodes: route.unavailableExitCodes });
    if (!out.unavailable) return out;
    const advanced = await changeLedger(params.root, params.role, ledger => {
      const item = ledger.items.find(row => row.id === params.id);
      const card = ledger.items.find(row => row.id === params.parent);
      if (item?.status !== "running" || card?.status !== "open" || item.profile.argv_sha256 !== route.binding.argv_sha256) return false;
      if ((item.review_of ? "review" : card.worker_step ?? "implementation") !== route.binding.step) return false;
      if (item.review_of) {
        const producer = ledger.items.find(row => row.id === item.review_of && row.parent === card.id);
        if (producer?.status !== "done" || !producer.profile_started_at) return false;
        checkIndependentReviewer(producer.profile, next.binding);
      }
      (item.profile_attempts ??= []).push({
        profile: item.profile, pid: item.pid, started_at: item.profile_started_at ?? null,
        ended_at: new Date(clock()).toISOString(), exit: out.exitCode, reason: out.unavailable,
      });
      item.profile = next.binding;
      item.tool = detectTool([next.binding.cli]);
      if (card.drive?.run?.worker_id === item.id) {
        card.drive.run.profile = next.binding;
        card.drive.model = next.binding.model;
      }
      item.pid = null;
      item.start_token = null;
      item.profile_started_at = null;
      item.launch_pending = true;
      return true;
    });
    if (!advanced) {
      const item = await finishWorkerRun({
        root: params.root, config: params.configPath, role: params.role, id: params.id,
        exit: out.exitCode, reason: route.binding.selection === "ordered" ? "sensor-dispatch-stopped" : "worker-dispatch-stopped", ifRunning: true,
      }, { clock });
      return { item, exitCode: out.exitCode };
    }
  }
  throw new Error("Empty candidate list for worker dispatch");
}

function buildSkillsInjectedPrompt(original, requiredSkills) {
  const skills = parseRequiredSkillsList(requiredSkills);
  if (!skills.length) return original;
  if (original.startsWith("[Required Skills]\n")) return original;
  const skillsHeader = [
    "[Required Skills]",
    ...skills.map((s) => `- ${s} (.agents/skills/${s}/SKILL.md)`),
    "",
  ].join("\n");
  return `${skillsHeader}\n${original}`;
}

async function materializePromptWithSkills({ root, role, requestId, promptFile, requiredSkills, dry = false }) {
  const skills = parseRequiredSkillsList(requiredSkills);
  if (!skills.length || !promptFile) return promptFile;
  const original = await readFile(promptFile, "utf8");
  if (original.startsWith("[Required Skills]\n")) return promptFile;
  const injected = buildSkillsInjectedPrompt(original, skills);
  const injectedFile = path.join(
    path.dirname(ledgerPath(root, role)),
    "worker-runs",
    role,
    `${requestId}.prompt.md`,
  );
  if (!dry) {
    await mkdir(path.dirname(injectedFile), { recursive: true, mode: 0o700 });
    await writeFile(injectedFile, injected, { mode: 0o600 });
  }
  return injectedFile;
}

async function openWorkerPromptWithSkills(promptFile, resultMode, captureDir, requiredSkills) {
  const skills = parseRequiredSkillsList(requiredSkills);
  if (!skills.length) {
    return { handle: await openWorkerPrompt(promptFile, resultMode, captureDir), cleanup: async () => {} };
  }
  const original = await readFile(promptFile, "utf8");
  if (original.startsWith("[Required Skills]\n")) {
    return { handle: await openWorkerPrompt(promptFile, resultMode, captureDir), cleanup: async () => {} };
  }
  const injected = buildSkillsInjectedPrompt(original, skills);
  const tempDir = captureDir ? null : await mkdtemp(path.join(os.tmpdir(), "adk-prompt-skills-"));
  const targetDir = captureDir || tempDir;
  const injectedFile = path.join(targetDir, `prompt-skills-${randomBytes(4).toString("hex")}.md`);
  await writeFile(injectedFile, injected, { flag: "wx", mode: 0o600 });
  const handle = await openWorkerPrompt(injectedFile, resultMode, targetDir);
  return {
    handle,
    cleanup: async () => {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      else await rm(injectedFile, { force: true }).catch(() => {});
    },
  };
}

async function runWorkerAttempt(
  { root, configPath, config, role, id, parent, resultPath, unit, tool, workCwd, command, env, prompt, resultMode, requiredSkills, stdio = ["ignore", "inherit", "inherit"] },
  { clock, next, unavailableExitCodes },
) {
  const childEnv = buildChildEnv({ env, config, role, id, parent, resultPath, unit, tool, requiredSkills });
  let child;
  let input;
  let cleanupPrompt = async () => {};
  let capture;
  try {
    if (resultMode === "stdout" || isNativeResult(resultMode)) capture = await captureStdout(resultPath);
    if (prompt) {
      const opened = await openWorkerPromptWithSkills(prompt, resultMode, capture?.directory, requiredSkills);
      input = opened.handle;
      cleanupPrompt = opened.cleanup;
    }
    child = spawn(command[0], command.slice(1), {
      cwd: workCwd,
      env: childEnv,
      stdio: input ? [input.fd, capture?.fd ?? stdio[1], stdio[2]] : stdio,
    });
  } catch (error) {
    await input?.close();
    await cleanupPrompt();
    await capture?.finish(false);
    const item = await finishWorkerRun({ root, config: configPath, role, id, exit: 127, reason: "launch-failed", note: error.message, ifRunning: true }, { clock });
    return { exitCode: 127, item, error };
  }

  let spawnError = null;
  const spawned = await new Promise((resolve) => {
    child.once("spawn", () => resolve(true));
    child.once("error", (err) => {
      spawnError = err;
      resolve(false);
    });
  });
  if (input) void input.close().catch(() => {}).finally(() => cleanupPrompt());

  if (!spawned) {
    await capture?.finish(false);
    if (next && spawnError?.code === "ENOENT") return { exitCode: 127, unavailable: "executable-missing" };
    const item = await finishWorkerRun(
      {
        root,
        config: configPath,
        role,
        id,
        exit: 127,
        reason: unavailableExitCodes && spawnError?.code === "ENOENT" ? "executable-missing" : "launch-failed",
        note: spawnError?.message || "Failed to spawn worker command",
        ifRunning: true,
      },
      { clock },
    );
    return { exitCode: 127, item, error: spawnError };
  }

  const pid = child.pid;
  const startToken = processStart(pid);
  const spawnedAt = new Date(clock()).toISOString();
  const receipt = changeLedger(root, role, async (l) => {
    const item = l.items.find((i) => i.id === id);
    if (item && isWorkerItem(item) && item.status === "running") {
      item.pid = pid;
      item.start_token = startToken;
      item.launch_pending = false;
      if (item.profile) item.profile_started_at = spawnedAt;
    }
  }).then(() => null, error => error);

  let receivedSignal = null;
  const forwardSignal = (sig) => {
    receivedSignal = sig;
    try { child.kill(sig); } catch { /* child already gone */ }
  };
  process.on("SIGTERM", forwardSignal);
  process.on("SIGINT", forwardSignal);

  const { code, signal } = await new Promise((resolve) => {
    child.once("exit", (c, s) => resolve({ code: c, signal: s }));
  });
  process.removeListener("SIGTERM", forwardSignal);
  process.removeListener("SIGINT", forwardSignal);
  const receiptError = await receipt;

  const finalSig = signal || receivedSignal;
  const exitCode =
    code !== null
      ? code
      : 128 + (os.constants.signals[finalSig] || 15);
  let captureError;
  let capacityRefused;
  const commit = isNativeResult(resultMode)
    ? snapshot => publishNativeAnswer({ root, role, id, pid, resultMode, resultPath }, snapshot) : undefined;
  const inspectFailure = unavailableExitCodes && exitCode > 0 && !finalSig && !receiptError ? async file => {
    if ((await stat(file)).size === 0) return unavailableExitCodes.includes(exitCode);
    return isInitialCapacityRefusal(resultMode, file);
  } : undefined;
  try { capacityRefused = await capture?.finish(exitCode === 0 && !finalSig && !receiptError, commit, inspectFailure); }
  catch (error) { captureError = error; }
  if (capacityRefused && next) return { exitCode, unavailable: "provider-unavailable" };
  const item = await finishWorkerRun(
    {
      root,
      config: configPath,
      role,
      id,
      exit: exitCode,
      ...(capacityRefused ? { reason: "provider-unavailable" } : {}),
      ...(captureError ? { reason: "stdout-result-failed", note: captureError.message } : {}),
      ...(finalSig ? { reason: `signal-${finalSig}` } : {}),
      ...(prompt && receiptError ? { reason: "missing-launch-receipt", note: receiptError.message } : {}),
      ifRunning: true,
    },
    { clock },
  );
  return { exitCode: prompt && item.status === "failed" ? exitCode || 1 : exitCode, item, error: receiptError };
}

export async function execWorkerRun(
  opts,
  command,
  { now, clock = now === undefined ? Date.now : () => now, env = process.env, stdio } = {},
) {
  const root = path.resolve(opts.root || process.cwd());
  const role = safeName(opts.role);
  const id = safeName(opts.id);
  if (!command.length) throw new Error("_exec requires -- <command...>");
  const { config } = await loadLedgerConfig({ root, configPath: opts.config, role });
  const ledger = await readLedger(root, role);
  const item = ledger.items.find((i) => i.id === id);
  if (!item || !isWorkerItem(item)) throw new Error(`Unknown worker run: ${id}`);
  if (item.status !== "running") return { exitCode: item.exit ?? 1, item };
  const workCwd = opts.cwd ? path.resolve(root, opts.cwd) : item.cwd || root;
  let ordered;
  if (item.profile) {
    if (workCwd !== item.cwd || commandDigest(command) !== item.profile.argv_sha256) {
      throw new Error("Worker command or cwd differs from its recorded profile");
    }
    if (item.profile.selection || isNativeResult(item.profile.result_mode)) {
      const file = workerProfilePath(root, config, role);
      const card = ledger.items.find(row => row.id === item.parent);
      const step = item.review_of ? "review" : card?.worker_step ?? "implementation";
      if (card?.status !== "open" || step !== item.profile.step) {
        throw new Error("Worker requires its original open card and step");
      }
      const producer = item.review_of && ledger.items.find(row => row.id === item.review_of && row.parent === card.id);
      if (item.review_of && (producer?.status !== "done" || !producer.profile_started_at)) throw new Error("Missing completed review source");
      const selection = resolveWorkerStep(file, step, { workDir: workCwd, prompt: item.prompt, result: item.result, role, card, producer: producer?.profile });
      if (selection.binding.profile_sha256 !== item.profile.profile_sha256) throw new Error("Installed worker profile changed after reservation");
      if (selection.binding.argv_sha256 !== item.profile.argv_sha256) throw new Error("Selected worker changed after reservation");
      checkIndependentReviewer(producer?.profile, selection.binding);
      ordered = selection.ordered;
    }
    await changeLedger(root, role, ledger => {
      const run = ledger.items.find(row => row.id === id);
      if (run.status !== "running" || run.exec_claimed_at || run.profile_started_at) {
        throw new Error("Profiled worker launch already claimed");
      }
      if (!ledger.items.some(row => row.id === run.parent && row.status === "open" && !isWorkerItem(row))) {
        throw new Error("Worker requires an open parent card at launch");
      }
      run.exec_claimed_at = new Date(clock()).toISOString();
      if (ordered || isNativeResult(item.profile.result_mode)) run.dispatch_controller = { pid: process.pid, start_token: processStart(process.pid) };
    });
  }
  return runSubprocessAndRecord(
    {
      root,
      configPath: opts.config,
      config,
      role,
      id,
      parent: item.parent,
      resultPath: item.result,
      unit: item.unit,
      tool: item.tool,
      workCwd,
      command,
      prompt: item.prompt,
      resultMode: item.profile?.result_mode,
      requiredSkills: item.required_skills,
      ordered,
      env,
      stdio,
    },
    { clock },
  );
}

export async function startWorkerRun(
  opts,
  command,
  {
    runner = systemRunner,
    now,
    clock = now === undefined ? Date.now : () => now,
    env = process.env,
    stdio,
  } = {},
) {
  const root = path.resolve(opts.root || process.cwd());
  await assertLedgerOwner(root);
  const canonical = await realpath(root).catch(() => root);
  const role = safeName(opts.role);
  const { config, roleConfig } = await loadLedgerConfig({ root, configPath: opts.config, role });
  if (!oneLine(opts.name)) throw new Error("worker-run requires --name <name>");
  const workCwd = opts.cwd ? path.resolve(root, opts.cwd) : root;
  const resultPath = await resolveRootAndResult(opts, workCwd);
  const at = clock();
  const startedIso = new Date(at).toISOString();
  const requestId = opts.id ? safeName(opts.id) : makeWorkerId(opts.name, at);
  const profileFile = workerProfilePath(root, config, role);
  const supervised = profileFile && !opts.dry && env.WORKER_RUNNER_ID === requestId && env.WORKER_RUNNER_DISPATCH;
  const attempt = supervised ? Number(env.WORKER_RUNNER_ATTEMPT) : 1;
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("Invalid supervisor attempt");
  const id = attempt === 1 ? requestId : `${requestId}-attempt-${attempt}`;
  const parent =
    !opts.parent || opts.parent === "-" || opts.parent === "none"
      ? null
      : safeName(opts.parent);
  const requireParent = Boolean(profileFile || opts["strict-parent"]);
  if (requireParent && parent === null) {
    throw new Error("Worker requires --parent <card-id>");
  }
  if (parent === id || parent === requestId) throw new Error("parent cannot equal worker id");
  const dueIso = opts.due !== undefined ? opts.due : startedIso;
  if (!validDate(dueIso)) throw new Error("Invalid --due (UTC ISO required)");

  let selection;
  let prompt;
  const reviewOf = opts["review-of"];
  function findDuplicateActiveWorker(ledger) {
    if (!parent || !ledger?.items) return null;
    return ledger.items.find(
      (item) => isWorkerItem(item) && item.parent === parent && item.status === "running" && item.id !== id,
    ) ?? null;
  }
  function assertNoDuplicateActiveWorker(ledger) {
    const active = findDuplicateActiveWorker(ledger);
    if (active) {
      const err = new Error(
        `ERR_DUPLICATE_ACTIVE_WORKER: parent card ${parent} already has an active running worker (${active.id})`,
      );
      err.code = "ERR_DUPLICATE_ACTIVE_WORKER";
      throw err;
    }
  }
  function cardContext(ledger) {
    const card = ledger?.items.find(item => item.id === parent && (!requireParent || !isWorkerItem(item)));
    if (requireParent && !card) throw new Error(`Parent item not found: ${parent}`);
    if (requireParent && card.status !== "open") throw new Error("Worker requires an open parent card");
    const producer = reviewOf && ledger?.items.find(item => item.id === reviewOf && isWorkerItem(item));
    if (profileFile && card.worker_step === "review") throw new Error("Use --review-of to review a completed producer");
    if (reviewOf && (!producer?.profile_started_at || !producer.profile?.family || producer.status !== "done" || producer.parent !== parent || producer.profile.step === "review")) {
      throw new Error("Review requires a completed profiled producer on the same card");
    }
    return { card, step: reviewOf ? "review" : card?.worker_step ?? "implementation", producer };
  }
  if (profileFile) {
    if (command?.length || ["tool", "model", "effort", "step", "profile"].some(key => Object.hasOwn(opts, key))) {
      throw new Error("The role profile supplies the worker command, model, effort and step");
    }
    if (!oneLine(opts.prompt)) throw new Error("Profiled worker requires --prompt <file>");
    prompt = path.resolve(workCwd, opts.prompt);
    if (!(await stat(prompt)).isFile() || prompt === resultPath) throw new Error("Worker prompt must be a file distinct from the result");
  } else if (opts.prompt || reviewOf) {
    throw new Error("Profiled start requires a configured tier_profile for the role");
  } else if (!Array.isArray(command) || !command.length) {
    throw new Error("worker-run requires -- <command...>");
  }
  const requiredSkillsSet = new Set(parseRequiredSkillsList(opts["required-skills"]));
  if (requiredSkillsSet.size > 0) {
    assertRequiredSkillsAvailable(root, [...requiredSkillsSet]);
  }
  if (requireParent || (parent && !supervised)) {
    const ledger = await readLedger(root, role).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const parentCard = ledger?.items.find((item) => item.id === parent && !isWorkerItem(item));
    if (parentCard) {
      assertDependenciesDone(ledger, parentCard);
      await validateCardBasis(root, parentCard);
    }
    if (parentCard?.required_skills) {
      assertRequiredSkillsAvailable(root, parentCard.required_skills);
      for (const s of parseRequiredSkillsList(parentCard.required_skills)) requiredSkillsSet.add(s);
    }
    if (profileFile && prompt && requiredSkillsSet.size > 0) {
      prompt = await materializePromptWithSkills({
        root,
        role,
        requestId,
        promptFile: prompt,
        requiredSkills: [...requiredSkillsSet],
        dry: opts.dry === true,
      });
    }
    if (requireParent) {
      const { card, step, producer } = cardContext(ledger);
      if (profileFile) {
        selection = resolveWorkerStep(profileFile, step, { workDir: workCwd, prompt, result: resultPath, role, card, producer: producer?.profile });
        if (opts["expected-profile"] !== undefined && opts["expected-profile"] !== selection.binding.profile_sha256) {
          throw new Error("Installed profile changed after scheduling");
        }
        checkIndependentReviewer(producer?.profile, selection.binding);
        if (producer) {
          const previous = await realpath(producer.result);
          const target = await realpath(resultPath).catch(error => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (target === previous) throw new Error("Review output must be distinct from the producer result");
        }
        command = selection.command;
      }
    }
    if (!supervised) assertNoDuplicateActiveWorker(ledger);
  }
  const tool = selection ? detectTool([selection.binding.cli]) : detectTool(command, opts.tool);
  const foreground = opts.foreground === true;
  const unit = foreground
    ? null
    : opts.unit
      ? normalizeUnitName(opts.unit)
      : workerUnitName(canonical, role, id);
  const logFile = opts.log
    ? path.isAbsolute(opts.log)
      ? path.resolve(opts.log)
      : path.resolve(root, opts.log)
    : path.join(path.dirname(ledgerPath(root, role)), "worker-runs", role, `${id}.log`);

  const requiredSkills = [...requiredSkillsSet];
  if (opts.dry) {
    return {
      event: "worker-dry",
      id,
      kind: "worker",
      role,
      parent,
      name: opts.name.trim(),
      unit,
      tool,
      status: "running",
      started: startedIso,
      result: resultPath,
      log: logFile,
      cwd: workCwd,
      command,
      ...(requiredSkills.length ? { required_skills: requiredSkills } : {}),
      ...(selection ? { profile: selection.binding } : {}),
    };
  }

  await mkdir(path.dirname(resultPath), { recursive: true });
  await mkdir(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const initialResult = await snapshotResultBaseline(resultPath);

  const alreadyFinished = await changeLedger(root, role, async (l) => {
    if (l.report.every_min === 0 && roleConfig?.report) {
      l.report.every_min = roleConfig.report.every_min;
      l.report.channel = roleConfig.report.channel;
    }
    if (supervised && attempt > 1) {
      const previous = l.items.filter(run => run.supervisor?.dispatch === supervised && run.supervisor.id === requestId);
      for (const run of previous) {
        const initialProfile = run.profile_attempts?.[0]?.profile ?? run.profile;
        if (run.parent !== parent || run.result !== resultPath || run.prompt !== prompt || initialProfile.argv_sha256 !== selection.binding.argv_sha256 ||
            initialProfile.result_mode !== selection.binding.result_mode || (initialProfile.selection && initialProfile.profile_sha256 !== selection.binding.profile_sha256)) {
          throw new Error("Profiled supervisor resumption differs from its original dispatch");
        }
        if (run.status === "done") return run;
        if (run.status === "running") {
          if (defaultPidProbe(run.pid, run.start_token) || controllerAlive(run, defaultPidProbe)) {
            throw new Error("Previous worker attempt is still running");
          }
          run.status = "failed";
          recordWorkerEnd(l, run, startedIso);
          run.reason = "supervisor-preempted";
          run.launch_pending = false;
        }
      }
    }
    if (l.items.some((i) => i.id === id)) throw new Error("Duplicate id");
    assertNoDuplicateActiveWorker(l);
    const { card: parentItem, step, producer } = cardContext(l);
    if (parentItem) {
      assertDependenciesDone(l, parentItem);
    }
    if (selection) {
      if (step !== selection.binding.step) throw new Error("Card step changed before worker start");
      checkIndependentReviewer(producer?.profile, selection.binding);
    }
    l.items.push({
      id,
      kind: "worker",
      title: opts.name.trim(),
      name: opts.name.trim(),
      role,
      parent,
      unit,
      tool,
      status: "running",
      started: startedIso,
      ended: null,
      result: resultPath,
      exit: null,
      pid: null,
      start_token: null,
      log: logFile,
      cwd: workCwd,
      reason: null,
      launch_pending: true,
      initial_result: initialResult,
      ...(foreground && (selection?.ordered || isNativeResult(selection?.binding.result_mode))
        ? { dispatch_controller: { pid: process.pid, start_token: processStart(process.pid) } } : {}),
      ...(supervised ? { supervisor: { id: requestId, dispatch: supervised, attempt } } : {}),
      ...(selection ? { profile: selection.binding, prompt, ...(foreground ? { exec_claimed_at: startedIso } : {}), ...(reviewOf ? { review_of: reviewOf } : {}) } : {}),
      ...(requiredSkills.length ? { required_skills: requiredSkills } : {}),
      ...((opts["preflight-base"] ?? parentItem?.preflight_base) ? { preflight_base: String(opts["preflight-base"] ?? parentItem.preflight_base) } : {}),
      ...((opts["verification-tier"] ?? parentItem?.verification_tier) ? { verification_tier: String(opts["verification-tier"] ?? parentItem.verification_tier).trim().toUpperCase() } : {}),
      from: {
        channel: parentItem?.from?.channel || roleConfig?.report?.channel || "",
        msg_id: selection ? parentItem.from.msg_id : "-",
        quote: "",
      },
      due: dueIso,
      created_at: startedIso,
      worker: null,
      checked_at: null,
      note: opts.note ? String(opts.note) : "",
    });
  });

  if (isWorkerItem(alreadyFinished)) {
    return { event: "worker-finished", ...alreadyFinished, exitCode: 0, ledger_file: ledgerPath(root, role) };
  }

  if (foreground) {
    const out = await runSubprocessAndRecord(
      {
        root,
        configPath: opts.config,
        config,
        role,
        id,
        parent,
        resultPath,
        unit: null,
        tool,
        workCwd,
        command,
        prompt,
        resultMode: selection?.binding.result_mode,
        requiredSkills,
        ordered: selection?.ordered,
        env,
        stdio,
      },
      { clock },
    );
    return {
      event: "worker-finished",
      ...out.item,
      exitCode: out.exitCode,
      ledger_file: ledgerPath(root, role),
    };
  }

  const systemdArgs = [
    "--user",
    `--unit=${unit}`,
    "--collect",
    `--description=ADK worker ${role}/${id} (${tool})`,
    `--working-directory=${workCwd}`,
    `--setenv=LEDGER_ROLE=${role}`,
    `--setenv=LEDGER_ITEM_ID=${id}`,
    ...(parent ? [`--setenv=LEDGER_PARENT_ID=${parent}`] : []),
    `--setenv=LEDGER_RESULT_FILE=${resultPath}`,
    `--setenv=LEDGER_UNIT=${unit}`,
    `--setenv=LEDGER_TOOL=${tool}`,
    ...(env.PATH ? [`--setenv=PATH=${env.PATH}`] : []),
    `--property=StandardOutput=append:${logFile}`,
    `--property=StandardError=append:${logFile}`,
    ...(opts.wait ? ["--wait"] : []),
    "--",
    process.execPath,
    SELF_PATH,
    "_exec",
    "--root",
    root,
    "--role",
    role,
    "--id",
    id,
    ...(opts.config ? ["--config", path.resolve(root, opts.config)] : []),
    "--cwd",
    workCwd,
    "--",
    ...command,
  ];

  try {
    await runner("systemd-run", systemdArgs, { env: runtimeEnv(env) });
  } catch (error) {
    await finishWorkerRun(
      {
        root,
        config: opts.config,
        role,
        id,
        exit: null,
        reason: "launch-failed",
        note: error?.message || String(error),
        ifRunning: true,
      },
      { clock },
    ).catch(() => {});
    throw error;
  }

  if (opts.wait) {
    const latest = (await readLedger(root, role)).items.find((i) => i.id === id);
    if (latest && latest.status === "running") {
      const closed = await finishWorkerRun(
        {
          root,
          config: opts.config,
          role,
          id,
          exit: null,
          reason: "unit-exited-unclosed",
          ifRunning: true,
        },
        { clock },
      );
      return { event: "worker-finished", ...closed, ledger_file: ledgerPath(root, role) };
    }
    return { event: "worker-finished", ...latest, ledger_file: ledgerPath(root, role) };
  }

  await changeLedger(root, role, async (l) => {
    const item = l.items.find((i) => i.id === id);
    if (item && isWorkerItem(item) && item.status === "running" && !item.profile) {
      item.launch_pending = false;
    }
  });

  const current = (await readLedger(root, role)).items.find((i) => i.id === id);
  return {
    event: current?.status === "running" ? "worker-started" : "worker-finished",
    ...current,
    ledger_file: ledgerPath(root, role),
  };
}

export async function reconcileWorkerRuns({
  root,
  config,
  configPath,
  roles,
  now,
  clock = now === undefined ? Date.now : () => now,
  runner = systemRunner,
  unitProbe,
  pidProbe = defaultPidProbe,
  dry = false,
  env = process.env,
} = {}) {
  const resolvedRoot = path.resolve(root || process.cwd());
  let effectiveConfig = config;
  if (!effectiveConfig && !roles) {
    const loaded = await loadLedgerConfig({
      root: resolvedRoot,
      configPath,
      requireConfig: false,
      requireRole: false,
    });
    effectiveConfig = loaded.config;
  }
  const roleList = roles
    ? roles.map((r) => safeName(r))
    : Array.isArray(effectiveConfig?.roles)
      ? effectiveConfig.roles.map((r) => r?.role).filter(Boolean)
      : [];

  const at = now ?? clock();
  const endedIso = new Date(at).toISOString();
  const probeFn = unitProbe ?? ((unit) => probeSystemdUnit(unit, { runner, env }));
  const out = { checked: 0, closed: [], errors: [] };

  for (const rawRole of new Set(roleList)) {
    let role;
    try {
      role = safeName(rawRole);
    } catch (error) {
      out.errors.push(`${rawRole}: ${error.message}`);
      continue;
    }

    let ledger;
    try {
      ledger = await readLedger(resolvedRoot, role);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      out.errors.push(`${role}: ${error.message}`);
      continue;
    }

    const runningItems = ledger.items.filter((i) => isWorkerItem(i) && i.status === "running");
    if (!runningItems.length) continue;

    const planned = [];
    for (const item of runningItems) {
      if (controllerAlive(item, pidProbe)) continue;
      out.checked++;
      const startedMs = Date.parse(item.started);
      if (item.launch_pending === true && Number.isFinite(startedMs) && at - startedMs < STARTUP_GRACE_MS) {
        continue;
      }

      if (item.unit) {
        const probe = await probeFn(item.unit);
        if (!probe?.ok) {
          out.errors.push(`${role}/${item.id}: unit probe failed (${probe?.error || "unknown"})`);
          continue;
        }
        const active = probe.activeState;
        const sub = probe.subState;
        if (
          active === "active" ||
          active === "activating" ||
          active === "reloading" ||
          (active === "deactivating" && sub !== "dead")
        ) {
          continue;
        }

        const pidAlive =
          Number.isInteger(item.pid) && item.pid > 0 && pidProbe(item.pid, item.start_token);
        if (pidAlive) continue;

        if (probe.loadState === "not-found") {
          planned.push({
            id: item.id,
            status: "failed",
            exit: null,
            reason: "unit-missing",
            note: `systemd 유닛(${item.unit})이 없어 종료(failed)로 닫음`,
          });
          continue;
        }

        if (active === "failed" || probe.result === "failed") {
          planned.push({
            id: item.id,
            status: "failed",
            exit: probe.execMainStatus,
            reason: "unit-failed",
            note: `systemd 유닛(${item.unit}) 실패(ActiveState=${active}, Result=${probe.result})`,
          });
          continue;
        }

        if ((active === "inactive" || active === "deactivating") && sub === "dead") {
          if (probe.result === "success" && probe.execMainStatus === 0) {
            const missing = missingReceipt(item);
            const check = missing
              ? { valid: false, reason: missing }
              : await inspectResultFile(item.result, item.initial_result);
            if (check.valid) {
              const parentItem = item.parent
                ? ledger.items.find((r) => r.id === item.parent && !isWorkerItem(r))
                : null;
              const preflightBase = item.preflight_base ?? parentItem?.preflight_base ?? null;
              const verificationTier = item.verification_tier ?? parentItem?.verification_tier ?? null;
              let postworkGate = null;
              if (preflightBase || verificationTier) {
                postworkGate = await evaluatePostworkGate({
                  workCwd: item.cwd || resolvedRoot,
                  resultPath: item.result,
                  preflightBase,
                  verificationTier,
                });
              }
              if (postworkGate && !postworkGate.passed) {
                planned.push({
                  id: item.id,
                  status: "failed",
                  exit: 0,
                  reason: postworkGate.reason,
                  note: `유닛 종료(exit 0) 후 postwork gate 실패(${postworkGate.reason})`,
                  postworkGate,
                });
              } else {
                planned.push({
                  id: item.id,
                  status: "done",
                  exit: 0,
                  reason: null,
                  note: item.note || "",
                  postworkGate,
                });
              }
            } else {
              planned.push({
                id: item.id,
                status: "failed",
                exit: 0,
                reason: check.reason,
                note: `유닛 종료(exit 0) 후 결과 파일 확인 실패(${check.reason})`,
              });
            }
          } else {
            planned.push({
              id: item.id,
              status: "failed",
              exit: probe.execMainStatus,
              reason: "unit-failed",
              note: `systemd 유닛(${item.unit}) 비정상 종료(Result=${probe.result})`,
            });
          }
        }
        continue;
      }

      const pidAlive =
        Number.isInteger(item.pid) && item.pid > 0 && pidProbe(item.pid, item.start_token);
      if (pidAlive) continue;
      const baseReason = item.pid ? "process-missing" : "no-unit-or-pid";
      const parentItem = item.parent
        ? ledger.items.find((r) => r.id === item.parent && !isWorkerItem(r))
        : null;
      const preflightBase = item.preflight_base ?? parentItem?.preflight_base ?? null;
      const verificationTier = item.verification_tier ?? parentItem?.verification_tier ?? null;
      let postworkGate = null;
      if (preflightBase || verificationTier) {
        postworkGate = await evaluatePostworkGate({
          workCwd: item.cwd || resolvedRoot,
          resultPath: item.result,
          preflightBase,
          verificationTier,
        });
      }
      const reason = postworkGate && !postworkGate.passed ? postworkGate.reason : baseReason;
      planned.push({
        id: item.id,
        status: "failed",
        exit: null,
        reason,
        note:
          postworkGate && !postworkGate.passed
            ? `실행 프로세스(${item.pid ?? "없음"}) 종료 후 postwork gate 실패(${postworkGate.reason})`
            : `실행 프로세스(${item.pid ?? "없음"})가 사라져 종료(failed)로 닫음`,
        postworkGate,
      });
    }

    if (!planned.length) continue;

    if (dry) {
      for (const entry of planned) {
        const src = runningItems.find((i) => i.id === entry.id);
        out.closed.push({
          role,
          id: entry.id,
          title: src.title,
          parent: src.parent,
          unit: src.unit,
          tool: src.tool,
          result: src.result,
          log: src.log,
          status: entry.status,
          exit: entry.exit,
          reason: entry.reason,
          dry: true,
        });
      }
      continue;
    }

    await changeLedger(resolvedRoot, role, async (l) => {
      for (const entry of planned) {
        const target = l.items.find((i) => i.id === entry.id);
        if (!target || !isWorkerItem(target) || target.status !== "running") continue;
        target.status = entry.status;
        recordWorkerEnd(l, target, endedIso);
        target.exit = entry.exit;
        target.reason = entry.reason;
        target.launch_pending = false;
        if (entry.postworkGate) {
          target.postwork_gate = {
            passed: entry.postworkGate.passed,
            checked_at: endedIso,
            ...(entry.postworkGate.verification_tier ? { verification_tier: entry.postworkGate.verification_tier } : {}),
            ...(entry.postworkGate.reason ? { reason: entry.postworkGate.reason } : {}),
          };
          if (entry.postworkGate.review_preflight) {
            target.review_preflight = entry.postworkGate.review_preflight;
          }
        }
        if (entry.note && !target.note) target.note = entry.note;
        out.closed.push({
          role,
          id: target.id,
          title: target.title,
          parent: target.parent,
          unit: target.unit,
          tool: target.tool,
          result: target.result,
          log: target.log,
          status: target.status,
          exit: target.exit,
          reason: target.reason,
        });
      }
    });
  }

  return out;
}

export async function listWorkerRuns({ root, configPath, role, status } = {}) {
  const resolvedRoot = path.resolve(root || process.cwd());
  let roles = [];
  if (role !== undefined) {
    const safeRole = safeName(role);
    await loadLedgerConfig({ root: resolvedRoot, configPath, role: safeRole });
    roles = [safeRole];
  } else {
    const { config } = await loadLedgerConfig({
      root: resolvedRoot,
      configPath,
      requireConfig: false,
      requireRole: false,
    });
    roles = Array.isArray(config.roles) ? config.roles.map((r) => safeName(r.role)) : [];
  }

  const workers = [];
  for (const r of roles) {
    let ledger;
    try {
      ledger = await readLedger(resolvedRoot, r);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const item of ledger.items) {
      if (!isWorkerItem(item)) continue;
      if (status && item.status !== status) continue;
      workers.push(item);
    }
  }
  return workers;
}

export async function main(args = process.argv.slice(2), deps = {}) {
  const { commandName, opts, command } = parseWorkerArgs(args);
  if (commandName === "start") {
    const run = await startWorkerRun(opts, command, deps);
    if (run.profile && run.exitCode && deps.setExitCode !== false) process.exitCode = run.exitCode;
    return run;
  }
  if (commandName === "finish") {
    return finishWorkerRun(opts, deps);
  }
  if (commandName === "_exec") {
    const res = await execWorkerRun(opts, command, deps);
    if (res.exitCode !== 0 && deps.setExitCode !== false) process.exitCode = res.exitCode;
    return res;
  }
  if (commandName === "reconcile") {
    const root = path.resolve(opts.root || process.cwd());
    const { config } = await loadLedgerConfig({
      root,
      configPath: opts.config,
      role: opts.role,
      requireConfig: !opts.role,
      requireRole: Boolean(opts.role),
    });
    return reconcileWorkerRuns({
      root,
      config,
      configPath: opts.config,
      roles: opts.role ? [opts.role] : undefined,
      dry: opts.dry === true,
      ...deps,
    });
  }
  if (commandName === "list") {
    const items = await listWorkerRuns({
      root: opts.root,
      configPath: opts.config,
      role: opts.role,
      status: opts.status,
    });
    if (opts.json) return items;
    return (
      items
        .map((i) => `${i.id} [${i.status}] (${i.role}/${i.tool}) parent=${i.parent ?? "-"} unit=${i.unit ?? "-"} ${i.name ?? i.title}`)
        .join("\n") || "(일꾼 기록 없음)"
    );
  }
  throw new Error(`Unknown command: ${commandName}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main()
    .then((value) => {
      console.log(typeof value === "string" ? value : JSON.stringify(value));
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
