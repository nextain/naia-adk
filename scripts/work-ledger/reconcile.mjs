import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  atomicJson,
  changeLedger,
  driven,
  findUnfinishedDependencies,
  hasHumanMsgId,
  isReviewGatedCard,
  isReservedLedgerStem,
  isWorkerItem,
  ledgerPath,
  readLedger,
  resolveWorkLedgerLocation,
  safeName,
  validateLedger,
  verifyReviewReceipt,
  verifyP0ReceiptLive,
  withLock,
} from "./ledger.mjs";
import {
  defaultPidProbe,
  hasStructuredVerificationEvidence,
  probeSystemdUnit,
} from "./worker-run.mjs";
import { classifyIntakeMessage } from "./intake-filter.mjs";

const DEFAULT_COMPLETION_MARKER_RE =
  /^(?:#+\s*(?:RESULT|SUMMARY|완료|결과|DONE)\b|(?:STATUS|결과)\s*:\s*(?:DONE|COMPLETE|PASS|OK|완료)\b|<!--\s*COMPLETE\s*-->|---\s*$)/i;

const DEFAULT_VANISH_GRACE_MS = 15_000;
const RESULT_FLUSH_GRACE_MS = 10_000;
const STRUCTURED_VERIFICATION_TIERS = new Set(["T2", "T3", "IT", "E2E"]);
const UNFINISHED_CHILD_STATUSES = new Set([
  "waiting",
  "open",
  "in_progress",
  "running",
  "waiting_human",
  "escalated_human",
  "failed",
  "interrupted",
  "review_pending",
]);

export function parseDoneFileExit(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (/^-?\d+$/.test(text)) return Number(text);
  const kv = /(?:^|[\s,])(?:exit|exit_code)\s*(?:=\s*|\s+)(-?\d+)\b/i.exec(text);
  if (kv) return Number(kv[1]);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      if (Number.isInteger(parsed.exit)) return parsed.exit;
      if (Number.isInteger(parsed.exit_code)) return parsed.exit_code;
    }
  } catch {
    // not JSON
  }
  return null;
}

export function hasCompletionMarker(body, customPattern) {
  const lines = String(body ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 5);
  if (!lines.length) return false;
  let re = DEFAULT_COMPLETION_MARKER_RE;
  if (typeof customPattern === "string" && customPattern.trim() && customPattern.length <= 256) {
    try {
      re = new RegExp(customPattern, "i");
    } catch {
      re = DEFAULT_COMPLETION_MARKER_RE;
    }
  }
  return lines.some((line) => re.test(line));
}

function isUnitLive(probeResult) {
  if (!probeResult || probeResult.ok !== true) return false;
  const active = probeResult.activeState;
  const sub = probeResult.subState;
  if (active === "active" || active === "activating" || active === "reloading") return true;
  if (active === "deactivating" && sub !== "dead") return true;
  return false;
}

function clearLeaseFields(item) {
  delete item.lease;
}

function clearInterruptedFields(item) {
  delete item.interrupted_reason;
  delete item.interrupted_exit;
}

function makeCheckpoint(step, artifacts, nowIso) {
  const cleanStep = String(step ?? "interrupted")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 200) || "interrupted";
  const cleanArtifacts = [...new Set(
    (Array.isArray(artifacts) ? artifacts : [])
      .map((a) => String(a ?? "").replace(/[\r\n]+/g, " ").trim())
      .filter(Boolean),
  )].slice(0, 20);
  return {
    step: cleanStep,
    artifacts: cleanArtifacts,
    updated_at: nowIso,
  };
}

function findUnfinishedChildren(ledger, cardId) {
  return ledger.items.filter(
    (child) =>
      child.id !== cardId &&
      (child.parent === cardId || child.parent_id === cardId) &&
      UNFINISHED_CHILD_STATUSES.has(child.status),
  );
}

async function readIfFile(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    const text = await readFile(filePath, "utf8");
    return { text, info };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function fileExists(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function resolveTargetRoles(root, config, { role, all = false, env = process.env } = {}) {
  if (role) {
    const normalized = safeName(role);
    if (isReservedLedgerStem(normalized)) throw new Error(`Reserved ledger stem cannot be reconciled: ${normalized}`);
    return [normalized];
  }
  const roleSet = new Set();
  if (Array.isArray(config?.roles)) {
    for (const entry of config.roles) {
      try {
        const stem = safeName(entry?.role);
        if (!isReservedLedgerStem(stem)) roleSet.add(stem);
      } catch {
        // ignore invalid role in config
      }
    }
  }
  if (all) {
    const ledgerDir = resolveWorkLedgerLocation(root, env).dir;
    try {
      const entries = await readdir(ledgerDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.name.endsWith(".json")) continue;
        const stem = entry.name.slice(0, -5);
        if (isReservedLedgerStem(stem)) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        try {
          roleSet.add(safeName(stem));
        } catch {
          // ignore non-role files
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const roles = [...roleSet].sort();
  if (!roles.length && !all) {
    throw new Error("Requires --role <role> or --all");
  }
  return roles;
}

async function probeCardWorkerLiveness({
  card,
  linkedWorkers,
  unitProbe,
  pidProbe,
  runner,
  env,
}) {
  // 1. Check linked running kind:"worker" rows
  for (const w of linkedWorkers) {
    if (w.status !== "running") continue;
    const controller = w.dispatch_controller ?? w.sensor_controller;
    if (controller && pidProbe(controller.pid, controller.start_token)) {
      return { live: true, probeError: null };
    }
    if (Number.isInteger(w.pid) && w.pid > 0 && pidProbe(w.pid, w.start_token ?? null)) {
      return { live: true, probeError: null };
    }
    if (w.unit) {
      const probed = await unitProbe(w.unit, { runner, env });
      if (!probed || probed.ok !== true) {
        return { live: false, probeError: probed?.error || `unit probe failed for ${w.unit}` };
      }
      if (isUnitLive(probed)) return { live: true, probeError: null };
    }
  }

  // 2. Check card.worker.unit
  if (card.worker?.unit) {
    const probed = await unitProbe(card.worker.unit, { runner, env });
    if (!probed || probed.ok !== true) {
      return { live: false, probeError: probed?.error || `unit probe failed for ${card.worker.unit}` };
    }
    if (isUnitLive(probed)) return { live: true, probeError: null };
  }

  // 3. Check card.worker.pid
  if (Number.isInteger(card.worker?.pid) && card.worker.pid > 0) {
    if (pidProbe(card.worker.pid, card.worker.start_token ?? null)) {
      return { live: true, probeError: null };
    }
  }

  // 4. Check card.drive.run.pid
  if (card.drive?.run && card.drive.run.ended_at === null && Number.isInteger(card.drive.run.pid)) {
    if (pidProbe(card.drive.run.pid, card.drive.run.start_token ?? null)) {
      return { live: true, probeError: null };
    }
  }

  return { live: false, probeError: null };
}

async function evaluateDoneFile({
  root,
  ledger,
  card,
  doneContent,
  roleConfig,
  config,
  env,
  nowIso,
}) {
  const exit = parseDoneFileExit(doneContent);
  const resultRel = card.worker?.result;
  const resultAbs = resultRel ? path.resolve(root, resultRel) : null;
  const artifacts = [];
  if (resultRel && resultAbs && await fileExists(resultAbs)) {
    artifacts.push(resultRel);
  }
  const linkedWorkers = ledger.items.filter((w) => isWorkerItem(w) && w.parent === card.id);
  for (const w of linkedWorkers) {
    if (w.log) artifacts.push(w.log);
  }

  if (exit !== 0) {
    const reason =
      exit === 124
        ? "worker-timeout"
        : exit === null
          ? "done-file-unparseable"
          : "worker-exit-nonzero";
    return {
      action: "interrupt",
      toStatus: "interrupted",
      reason,
      exit,
      checkpoint: makeCheckpoint(`reconcile: ${reason}${exit !== null ? ` (exit=${exit})` : ""}`, artifacts, nowIso),
    };
  }

  // exit === 0 -> verify RESULT.md
  const markerRe = roleConfig?.reconcile?.completion_marker_re ?? config?.reconcile?.completion_marker_re;
  const resultData = resultAbs ? await readIfFile(resultAbs) : null;
  if (!resultData || !resultData.text.trim() || !hasCompletionMarker(resultData.text, markerRe)) {
    return {
      action: "interrupt",
      toStatus: "interrupted",
      reason: "result-incomplete",
      exit: 0,
      checkpoint: makeCheckpoint("reconcile: exit 0 but RESULT.md missing or unmarked", artifacts, nowIso),
    };
  }

  // Check postwork verification gate for T2/T3/IT/E2E
  if (card.verification_tier) {
    const tier = String(card.verification_tier).trim().toUpperCase();
    if (STRUCTURED_VERIFICATION_TIERS.has(tier)) {
      const trackedId = card.drive?.run?.worker_id;
      const passedWorker = ledger.items.find(
        (w) =>
          isWorkerItem(w) &&
          w.status === "done" &&
          w.postwork_gate?.passed === true &&
          (w.parent === card.id || (trackedId && w.id === trackedId)),
      );
      if (!passedWorker) {
        const workCwd = card.drive?.cwd ? path.resolve(root, card.drive.cwd) : root;
        if (!hasStructuredVerificationEvidence(resultData.text, { workCwd })) {
          return {
            action: "interrupt",
            toStatus: "interrupted",
            reason: "postwork-gate-failed",
            exit: 0,
            checkpoint: makeCheckpoint(`reconcile: postwork verification failed (${tier})`, artifacts, nowIso),
          };
        }
      }
    }
  }

  const unfinishedDeps = findUnfinishedDependencies(ledger, card);
  const unfinishedChildren = findUnfinishedChildren(ledger, card.id);
  // `task_worker` + `require_review === true` never closes as `done` here
  // without a verified verdict receipt: it waits in `review_pending` instead.
  if (isReviewGatedCard(card)) {
    const ledgerDir = resolveWorkLedgerLocation(root, env).dir;
    let receipt = null;
    try {
      receipt = await verifyReviewReceipt({ ledgerDir, role: ledger.role, card });
      await verifyP0ReceiptLive({ ledgerDir, role: ledger.role, card, receipt, env, fetchImpl, verifyLiveP0Approval });
    } catch {
      receipt = null;
    }
    if (!receipt) {
      return {
        action: "review_pending",
        toStatus: "review_pending",
        reason: "review-receipt-missing",
        resultPath: resultAbs,
        checkpoint: makeCheckpoint("reconcile: require_review task_worker awaiting verified verdict receipt", artifacts, nowIso),
      };
    }
  }
  const reviewGated =
    card.review_gated === true ||
    card.worker?.review_gated === true ||
    roleConfig?.reconcile?.require_review === true ||
    config?.reconcile?.require_review === true ||
    unfinishedDeps.length > 0 ||
    unfinishedChildren.length > 0;

  if (reviewGated) {
    return {
      action: "review_pending",
      toStatus: "review_pending",
      reason: unfinishedDeps.length
        ? "unfinished-dependencies"
        : unfinishedChildren.length
          ? "unfinished-children"
          : "review-gated",
      resultPath: resultAbs,
      checkpoint: makeCheckpoint("reconcile: worker completed; awaiting review", artifacts, nowIso),
    };
  }

  return {
    action: "done",
    toStatus: "done",
    reason: "worker-completed",
    resultPath: resultAbs,
  };
}

function applyTransitionToCard(card, transition, nowIso) {
  const fromStatus = card.status;
  if (transition.toStatus === "done") {
    card.status = "done";
    if (transition.resultPath) card.result = transition.resultPath;
    card.completed_at = nowIso;
    card.checked_at = nowIso;
    if (driven(card)) {
      card.drive.closed = { by: "result", result: transition.resultPath || card.result || card.worker?.result || "", at: nowIso };
    }
    clearLeaseFields(card);
    clearInterruptedFields(card);
  } else if (transition.toStatus === "review_pending") {
    card.status = "review_pending";
    if (transition.resultPath) card.result = transition.resultPath;
    card.checked_at = nowIso;
    if (transition.checkpoint) card.checkpoint = transition.checkpoint;
    clearLeaseFields(card);
    clearInterruptedFields(card);
  } else if (transition.toStatus === "interrupted") {
    card.status = "interrupted";
    card.interrupted_reason = transition.reason;
    if (transition.exit !== undefined) card.interrupted_exit = transition.exit;
    else delete card.interrupted_exit;
    card.checked_at = nowIso;
    if (transition.checkpoint) card.checkpoint = transition.checkpoint;
    if (transition.preserveLeaseExpired) {
      if (card.lease) card.lease.expired_at = nowIso;
    } else {
      clearLeaseFields(card);
    }
    if (transition.event) {
      (card.events ??= []).push(transition.event);
    }
  } else if (transition.toStatus === "dropped") {
    card.status = "dropped";
    card.checked_at = nowIso;
    if (transition.note) card.note = transition.note;
    clearLeaseFields(card);
    clearInterruptedFields(card);
  }
  return { from: fromStatus, to: card.status, reason: transition.reason };
}

/**
 * Reconcile open task cards for a single role:
 *  - Worker done_file / systemd unit / PID reconciliation (race-free 3-stage)
 *  - Lease TTL expiration -> interrupted (preserving checkpoint)
 */
export async function reconcileRoleCards({
  root,
  role,
  config = {},
  roleConfig,
  now = Date.now(),
  dry = false,
  legacySentinelCompat = false,
  runner,
  unitProbe = probeSystemdUnit,
  pidProbe = defaultPidProbe,
  env = process.env,
  fetchImpl,
  verifyLiveP0Approval,
} = {}) {
  const safeRole = safeName(role);
  const nowIso = new Date(now).toISOString();
  const out = { role: safeRole, checked: 0, changed: [], errors: [], warnings: [] };

  let ledger;
  try {
    ledger = await readLedger(root, safeRole, env);
  } catch (error) {
    if (error.code === "ENOENT") return out;
    out.errors.push(`${safeRole}: ${error.message || String(error)}`);
    return out;
  }

  const vanishGraceMs =
    roleConfig?.reconcile?.vanish_grace_ms ??
    config?.reconcile?.vanish_grace_ms ??
    DEFAULT_VANISH_GRACE_MS;

  const planned = new Map(); // cardId -> { transition, verifyDoneAbsent?: string }

  for (const card of ledger.items) {
    if (isWorkerItem(card)) continue;
    if (card.status !== "open" && card.status !== "in_progress") continue;
    out.checked++;

    const linkedWorkers = ledger.items.filter((w) => isWorkerItem(w) && w.parent === card.id);
    const hasWorker = Boolean(card.worker) || linkedWorkers.length > 0;

    if (hasWorker) {
      const doneFileAbs = card.worker?.done_file ? path.resolve(root, card.worker.done_file) : null;
      const resultAbs = card.worker?.result ? path.resolve(root, card.worker.result) : null;

      // Stage 1: Fast-path done_file check
      let doneData = doneFileAbs ? await readIfFile(doneFileAbs).catch(() => null) : null;
      if (doneData) {
        const hasTrackableHandle = Boolean(
          card.worker?.unit ||
          (Number.isInteger(card.worker?.pid) && card.worker.pid > 0) ||
          linkedWorkers.length > 0,
        );
        if (legacySentinelCompat && !hasTrackableHandle && parseDoneFileExit(doneData.text) === null) {
          // Legacy sentinel done_file ("" or "done") without runtime handle: preserve legacy workerResult wake.
          continue;
        }
        const transition = await evaluateDoneFile({
          root,
          ledger,
          card,
          doneContent: doneData.text,
          roleConfig,
          config,
          env,
          nowIso,
        });
        planned.set(card.id, { transition });
        continue;
      }

      // Stage 2: Live probe
      const liveness = await probeCardWorkerLiveness({
        card,
        linkedWorkers,
        unitProbe,
        pidProbe,
        runner,
        env,
      });
      if (liveness.probeError) {
        out.errors.push(`${safeRole}/${card.id}: ${liveness.probeError}`);
        continue;
      }
      if (liveness.live) {
        continue;
      }

      // Stage 3: Post-probe re-stat done_file (closes systemd-run --collect TOCTOU)
      if (doneFileAbs) {
        doneData = await readIfFile(doneFileAbs).catch(() => null);
        if (doneData) {
          const transition = await evaluateDoneFile({
            root,
            ledger,
            card,
            doneContent: doneData.text,
            roleConfig,
            config,
            env,
            nowIso,
          });
          planned.set(card.id, { transition });
          continue;
        }
      }

      // Check superseded_by
      if (card.superseded_by && ledger.items.some((c) => c.id === card.superseded_by && c.id !== card.id)) {
        planned.set(card.id, {
          transition: {
            action: "drop",
            toStatus: "dropped",
            reason: "superseded",
            note: `reconcile: superseded by ${card.superseded_by}`,
          },
        });
        continue;
      }

      // Check sibling PAUSED.md
      if (resultAbs) {
        const pausedPath = path.join(path.dirname(resultAbs), "PAUSED.md");
        if (await fileExists(pausedPath)) {
          if (!hasHumanMsgId(card.from?.msg_id) || card.superseded_by) {
            planned.set(card.id, {
              transition: {
                action: "drop",
                toStatus: "dropped",
                reason: "worker-paused",
                note: "reconcile: paused/superseded",
              },
            });
          } else {
            planned.set(card.id, {
              transition: {
                action: "interrupt",
                toStatus: "interrupted",
                reason: "worker-paused",
                checkpoint: makeCheckpoint("reconcile: worker paused (PAUSED.md)", [card.worker?.result].filter(Boolean), nowIso),
              },
            });
          }
          continue;
        }
      }

      // Grace window check
      const latestWorker = linkedWorkers[linkedWorkers.length - 1];
      const startedMs = Date.parse(
        latestWorker?.started || card.drive?.run?.started_at || card.created_at || "",
      );
      if (Number.isFinite(startedMs) && now - startedMs < vanishGraceMs) {
        continue;
      }
      if (resultAbs) {
        const resInfo = await fileExists(resultAbs);
        if (resInfo && now - resInfo.mtimeMs < RESULT_FLUSH_GRACE_MS) {
          continue;
        }
      }

      // Confirmed dead & past grace -> interrupted (worker-vanished)
      // Only transition if we actually had a trackable worker signal (unit, pid, or linked worker row)
      const hasTrackableHandle = Boolean(
        card.worker?.unit ||
        (Number.isInteger(card.worker?.pid) && card.worker.pid > 0) ||
        linkedWorkers.length > 0 ||
        (card.drive?.run && card.drive.run.ended_at === null),
      );
      if (hasTrackableHandle) {
        const artifacts = [];
        if (card.worker?.result && resultAbs && await fileExists(resultAbs)) {
          artifacts.push(card.worker.result);
        }
        planned.set(card.id, {
          verifyDoneAbsent: doneFileAbs,
          transition: {
            action: "interrupt",
            toStatus: "interrupted",
            reason: "worker-vanished",
            checkpoint: makeCheckpoint(
              `reconcile: worker vanished without done_file (${card.worker?.unit || card.worker?.name || "worker"})`,
              artifacts,
              nowIso,
            ),
          },
        });
        continue;
      }
    }

    // Lease expiry sweep (only for open cards without a live worker)
    if (["open", "in_progress"].includes(card.status) && card.lease && typeof card.lease === "object") {
      const hbMs = Date.parse(card.lease.heartbeat_at);
      const ttlMs = Number(card.lease.ttl_sec) * 1000;
      if (Number.isFinite(hbMs) && Number.isFinite(ttlMs) && now > hbMs + ttlMs) {
        planned.set(card.id, {
          transition: {
            action: "lease_expired",
            toStatus: "interrupted",
            reason: "lease-expired",
            preserveLeaseExpired: true,
            event: {
              type: "ledger.lease_expired",
              at: nowIso,
              holder_session: card.lease.holder_session,
            },
          },
        });
      }
    }
  }

  if (!planned.size) return out;

  if (dry) {
    for (const [cardId, entry] of planned) {
      const card = ledger.items.find((c) => c.id === cardId);
      out.changed.push({
        role: safeRole,
        id: cardId,
        from: card?.status ?? "open",
        to: entry.transition.toStatus,
        reason: entry.transition.reason,
        dry: true,
      });
    }
    return out;
  }

  await changeLedger(root, safeRole, async (l) => {
    for (const [cardId, entry] of planned) {
      const card = l.items.find((c) => c.id === cardId);
      if (!card || (card.status !== "open" && card.status !== "in_progress")) continue;

      let transition = entry.transition;
      // In-lock final verification for vanished worker
      if (entry.verifyDoneAbsent) {
        const appeared = await readIfFile(entry.verifyDoneAbsent).catch(() => null);
        if (appeared) {
          transition = await evaluateDoneFile({
            root,
            ledger: l,
            card,
            doneContent: appeared.text,
            roleConfig,
            config,
            env,
            nowIso,
          });
        }
      }

      const applied = applyTransitionToCard(card, transition, nowIso);
      out.changed.push({ role: safeRole, id: cardId, ...applied });
    }
  }, env);

  return out;
}

/**
 * Reconcile cards across one or all roles.
 */
export async function reconcileRoles({
  root,
  config = {},
  role,
  all = false,
  now = Date.now(),
  dry = false,
  legacySentinelCompat = false,
  runner,
  unitProbe = probeSystemdUnit,
  pidProbe = defaultPidProbe,
  env = process.env,
  fetchImpl,
  verifyLiveP0Approval,
} = {}) {
  const roles = await resolveTargetRoles(root, config, { role, all, env });
  const summary = { checked: 0, changed: [], errors: [], warnings: [], roles: [] };
  for (const r of roles) {
    const roleConfig = config?.roles?.find((entry) => entry.role === r);
    const res = await reconcileRoleCards({
      root,
      role: r,
      config,
      roleConfig,
      now,
      dry,
      legacySentinelCompat,
      runner,
      unitProbe,
      pidProbe,
      env,
      fetchImpl,
      verifyLiveP0Approval,
    });
    summary.checked += res.checked;
    summary.changed.push(...res.changed);
    summary.errors.push(...res.errors);
    summary.warnings.push(...res.warnings);
    if (res.changed.length) summary.roles.push(r);
  }
  return summary;
}

function getCardLastActivityMs(item) {
  const candidates = [
    item.created_at,
    item.checked_at,
    item.updated_at,
    item.lease?.heartbeat_at,
    item.checkpoint?.updated_at,
  ]
    .map((v) => Date.parse(v ?? ""))
    .filter(Number.isFinite);
  return candidates.length ? Math.max(...candidates) : 0;
}

function formatBackupStamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Safe one-time / on-demand orphan cleanup with unconditional active/recency shields,
 * default --dry-run, and atomic backup + audit report before --apply.
 */
export async function sweepOrphans({
  root,
  config = {},
  role,
  all = false,
  dry = true,
  overdueDays = 7,
  minAgeHours = 24,
  allowDropHuman = false,
  includeRecent = false,
  now = Date.now(),
  runner,
  unitProbe = probeSystemdUnit,
  pidProbe = defaultPidProbe,
  env = process.env,
} = {}) {
  const roles = await resolveTargetRoles(root, config, { role, all, env });
  const nowIso = new Date(now).toISOString();
  const stamp = formatBackupStamp(now);
  const minAgeMs = Math.max(0, Number(minAgeHours) || 0) * 3600_000;
  const overdueMs = Math.max(1, Number(overdueDays) || 7) * 24 * 3600_000;
  const backupsDir = path.join(resolveWorkLedgerLocation(root, env).dir, ".backups");

  const result = {
    dry,
    checked: 0,
    actions: [],
    changed: [],
    backups: [],
    reportPath: null,
    errors: [],
    warnings: [],
    roles: [],
  };

  for (const r of roles) {
    const safeRole = safeName(r);
    const roleConfig = config?.roles?.find((entry) => entry.role === safeRole);
    let ledger;
    try {
      ledger = await readLedger(root, safeRole, env);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      result.errors.push(`${safeRole}: ${error.message || String(error)}`);
      continue;
    }

    const vanishGraceMs =
      roleConfig?.reconcile?.vanish_grace_ms ??
      config?.reconcile?.vanish_grace_ms ??
      DEFAULT_VANISH_GRACE_MS;

    const roleActions = [];
    const roleMutations = new Map();

    for (const item of ledger.items) {
      if (isWorkerItem(item)) continue;
      if (item.status === "done" || item.status === "dropped") continue;
      result.checked++;

      const linkedWorkers = ledger.items.filter((w) => isWorkerItem(w) && w.parent === item.id);
      const hasWorker = Boolean(item.worker) || linkedWorkers.length > 0;

      // 1. KEEP_ACTIVE shield
      if (item.status === "in_progress") {
        roleActions.push({ role: safeRole, id: item.id, classification: "KEEP_ACTIVE", reason: "in_progress" });
        continue;
      }

      // Unexpired lease shield
      if (item.lease && typeof item.lease === "object") {
        const hbMs = Date.parse(item.lease.heartbeat_at);
        const ttlMs = Number(item.lease.ttl_sec) * 1000;
        if (Number.isFinite(hbMs) && Number.isFinite(ttlMs) && now <= hbMs + ttlMs) {
          roleActions.push({ role: safeRole, id: item.id, classification: "KEEP_ACTIVE", reason: "active-lease" });
          continue;
        }
      }

      // Live worker shield
      if (hasWorker) {
        const liveness = await probeCardWorkerLiveness({
          card: item,
          linkedWorkers,
          unitProbe,
          pidProbe,
          runner,
          env,
        });
        if (liveness.probeError) {
          result.errors.push(`${safeRole}/${item.id}: ${liveness.probeError}`);
          roleActions.push({ role: safeRole, id: item.id, classification: "KEEP_ACTIVE", reason: "probe-error-fail-closed" });
          continue;
        }
        if (liveness.live) {
          roleActions.push({ role: safeRole, id: item.id, classification: "KEEP_ACTIVE", reason: "live-worker" });
          continue;
        }
      }

      // Recent card (< minAgeHours) shield
      const lastActivityMs = getCardLastActivityMs(item);
      if (!includeRecent && lastActivityMs > 0 && now - lastActivityMs < minAgeMs) {
        roleActions.push({ role: safeRole, id: item.id, classification: "KEEP_ACTIVE", reason: "recent-card" });
        continue;
      }

      // 2 & 3. Worker reconciliation (RECONCILE_DONE / RECONCILE_REVIEW / INTERRUPT_DEAD_WORKER)
      if (hasWorker) {
        const doneFileAbs = item.worker?.done_file ? path.resolve(root, item.worker.done_file) : null;
        const doneData = doneFileAbs ? await readIfFile(doneFileAbs).catch(() => null) : null;
        if (doneData) {
          const transition = await evaluateDoneFile({
            root,
            ledger,
            card: item,
            doneContent: doneData.text,
            roleConfig,
            config,
            env,
            nowIso,
          });
          const cls =
            transition.toStatus === "done"
              ? "RECONCILE_DONE"
              : transition.toStatus === "review_pending"
                ? "RECONCILE_REVIEW"
                : "INTERRUPT_DEAD_WORKER";
          roleActions.push({ role: safeRole, id: item.id, classification: cls, to: transition.toStatus, reason: transition.reason });
          roleMutations.set(item.id, { transition });
          continue;
        }

        // Dead worker without done_file (respect grace window)
        const latestWorker = linkedWorkers[linkedWorkers.length - 1];
        const startedMs = Date.parse(latestWorker?.started || item.drive?.run?.started_at || item.created_at || "");
        const resultAbs = item.worker?.result ? path.resolve(root, item.worker.result) : null;
        const resInfo = resultAbs ? await fileExists(resultAbs) : null;
        const withinGrace =
          (Number.isFinite(startedMs) && now - startedMs < vanishGraceMs) ||
          (resInfo && now - resInfo.mtimeMs < RESULT_FLUSH_GRACE_MS);
        if (!withinGrace && item.status !== "interrupted") {
          const transition = {
            action: "interrupt",
            toStatus: "interrupted",
            reason: "worker-vanished",
            checkpoint: makeCheckpoint("sweep-orphans: dead worker without done_file", [], nowIso),
          };
          roleActions.push({ role: safeRole, id: item.id, classification: "INTERRUPT_DEAD_WORKER", to: "interrupted", reason: "worker-vanished" });
          roleMutations.set(item.id, { transition, verifyDoneAbsent: doneFileAbs });
          continue;
        }
      }

      // 4. DROP_NOISE: no worker, no drive, no result, and strict intake filter rejects
      if (!hasWorker && !driven(item) && !item.result) {
        const rawText = item.from?.quote || item.title || "";
        const ownTargets = [...new Set([...(roleConfig?.user_ids ?? []), ...(roleConfig?.role_ids ?? [])])];
        const itemMentions = new Set([
          ...(Array.isArray(item.from?.mentions) ? item.from.mentions : []),
          ...(Array.isArray(item.from?.mention_roles) ? item.from.mention_roles : []),
        ]);
        const ownMention = ownTargets.some((id) => itemMentions.has(id));
        const verdict = classifyIntakeMessage(
          { body: rawText, mention_everyone: item.from?.mention_everyone === true },
          {
            mentions: { everyoneOrHere: item.from?.mention_everyone === true },
            ownMention,
            filterConfig: { enabled: true, mode: "strict" },
          },
        );
        if (!verdict.accept) {
          const transition = {
            action: "drop",
            toStatus: "dropped",
            reason: verdict.reason,
            note: `sweep-orphans: ${verdict.reason}`,
          };
          roleActions.push({ role: safeRole, id: item.id, classification: "DROP_NOISE", to: "dropped", reason: verdict.reason });
          roleMutations.set(item.id, { transition });
          continue;
        }
      }

      // 5. STALE_OVERDUE: overdue > overdueDays AND lastActivityMs older than overdueDays
      const dueMs = Date.parse(item.due ?? "");
      if (
        Number.isFinite(dueMs) &&
        now - dueMs > overdueMs &&
        (lastActivityMs === 0 || now - lastActivityMs > overdueMs)
      ) {
        const isHuman = hasHumanMsgId(item.from?.msg_id);
        if (!isHuman || allowDropHuman) {
          const transition = {
            action: "drop",
            toStatus: "dropped",
            reason: `stale-overdue >${overdueDays}d`,
            note: `sweep-orphans: stale-overdue >${overdueDays}d`,
          };
          roleActions.push({ role: safeRole, id: item.id, classification: "STALE_OVERDUE", to: "dropped", reason: transition.reason });
          roleMutations.set(item.id, { transition });
          continue;
        }
        if (item.status !== "interrupted") {
          const transition = {
            action: "interrupt",
            toStatus: "interrupted",
            reason: "stale-overdue",
            checkpoint: makeCheckpoint(`sweep-orphans: human card overdue >${overdueDays}d`, [], nowIso),
          };
          roleActions.push({ role: safeRole, id: item.id, classification: "STALE_OVERDUE", to: "interrupted", reason: "stale-overdue" });
          roleMutations.set(item.id, { transition });
          continue;
        }
      }

      // 6. Otherwise KEEP_ACTIVE
      roleActions.push({ role: safeRole, id: item.id, classification: "KEEP_ACTIVE", reason: "retained" });
    }

    result.actions.push(...roleActions);

    if (!roleMutations.size) continue;

    if (dry) {
      for (const [cardId, entry] of roleMutations) {
        const card = ledger.items.find((c) => c.id === cardId);
        result.changed.push({
          role: safeRole,
          id: cardId,
          from: card?.status ?? "open",
          to: entry.transition.toStatus,
          reason: entry.transition.reason,
          dry: true,
        });
      }
      continue;
    }

    // --apply: lock ledger, write atomic backup & verify size > 0, then mutate
      const file = ledgerPath(root, safeRole, env);
    await withLock(file, async () => {
      const liveLedger = await readLedger(root, safeRole, env);
      await mkdir(backupsDir, { recursive: true, mode: 0o700 });
      const backupPath = path.join(backupsDir, `${safeRole}.${stamp}.bak.json`);
      await atomicJson(backupPath, liveLedger);
      const bakStat = await stat(backupPath);
      if (!bakStat.isFile() || bakStat.size <= 0) {
        throw new Error(`Backup verification failed for ${backupPath}`);
      }
      result.backups.push(backupPath);

      let mutated = 0;
      for (const [cardId, entry] of roleMutations) {
        const card = liveLedger.items.find((c) => c.id === cardId);
        if (!card || card.status === "done" || card.status === "dropped") continue;

        let transition = entry.transition;
        if (entry.verifyDoneAbsent) {
          const appeared = await readIfFile(entry.verifyDoneAbsent).catch(() => null);
          if (appeared) {
            transition = await evaluateDoneFile({
              root,
              ledger: liveLedger,
              card,
              doneContent: appeared.text,
              roleConfig,
              config,
              env,
              nowIso,
            });
          }
        }
        const applied = applyTransitionToCard(card, transition, nowIso);
        result.changed.push({ role: safeRole, id: cardId, ...applied });
        mutated++;
      }

      if (mutated > 0) {
        validateLedger(liveLedger, safeRole);
        await atomicJson(file, liveLedger);
        result.roles.push(safeRole);
      }
    });
  }

  if (!dry && result.changed.length > 0) {
    await mkdir(backupsDir, { recursive: true, mode: 0o700 });
    const reportFile = path.join(backupsDir, `sweep-${stamp}.report.json`);
    await atomicJson(reportFile, {
      at: nowIso,
      overdue_days: overdueDays,
      min_age_hours: minAgeHours,
      allow_drop_human: allowDropHuman,
      include_recent: includeRecent,
      backups: result.backups,
      changed: result.changed,
      errors: result.errors,
    });
    result.reportPath = reportFile;
  }

  return result;
}
