#!/usr/bin/env node
/**
 * Shared ADK Goal Stall Watch (`scripts/goal-stall-watch.mjs`).
 *
 * Monitors v1 work-ledger JSON envelopes (`{ version: 1, role, report, items }`),
 * separates parent progress timestamps from churn/activity timestamps, honors
 * `waiting`/`waiting_human`/`escalated_human` + `recheck_at`, and supports both
 * `--dry-run` (shadow preview) and `--enforce` (default live mode: writes wake
 * files, invokes optional notifier, returns structured `actions`, and exits
 * non-zero when stalls or overdue rechecks are detected).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const ROLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const DEFAULT_WINDOW_HOURS = 3;
export const DEFAULT_COOLDOWN_HOURS = 2;
export const DEFAULT_ESCALATION_ROLE = "coordinator";

export const ACTIVE_STATUSES = new Set(["open", "in_progress", "running", "active"]);
export const TERMINAL_STATUSES = new Set([
  "done",
  "closed",
  "dropped",
  "failed",
  "cancelled",
  "canceled",
  "moved",
]);
export const WAITING_STATUSES = new Set(["waiting", "waiting_human", "escalated_human"]);

const PROGRESS_TS_KEYS = [
  "last_milestone_at",
  "last_progress_at",
  "activated_at",
  "created_at",
];
const ACTIVITY_TS_KEYS = ["updated_at", "checked_at"];

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim() === "") return null;
  const s = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.exec(s);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const maxDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    if (mo < 1 || mo > 12 || d < 1 || d > maxDay) return null;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function maxKeyMs(item, keys) {
  let best = null;
  for (const k of keys) {
    const t = toMs(item?.[k]);
    if (t != null && (best == null || t > best)) best = t;
  }
  return best;
}

export function progressMsOf(item) {
  return maxKeyMs(item, PROGRESS_TS_KEYS);
}

export function activityMsOf(item) {
  return maxKeyMs(item, ACTIVITY_TS_KEYS);
}

export function classifyItem(item, sourceRole, nowMs) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { kind: "invalid", detail: "non-object item" };
  }
  if (item.kind === "worker") {
    return { kind: "unmapped", id: item.id ?? null, detail: "worker item" };
  }
  const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : null;
  const status = typeof item.status === "string" ? item.status.trim() : "";
  if (!id || !status) {
    return { kind: "invalid", id, detail: "missing id or status" };
  }
  const owner = typeof item.role === "string" && ROLE_RE.test(item.role) ? item.role : sourceRole;
  if (TERMINAL_STATUSES.has(status)) {
    return { kind: "terminal", id, owner };
  }
  if (WAITING_STATUSES.has(status)) {
    if (item.recheck_at == null || item.recheck_at === "") {
      return { kind: "waiting", id, owner };
    }
    const recheckMs = toMs(item.recheck_at);
    if (recheckMs == null) {
      return { kind: "invalidWait", id, owner, detail: `unparseable recheck_at: ${item.recheck_at}` };
    }
    if (recheckMs <= nowMs) {
      return { kind: "recheck_due", id, owner, detail: `recheck_at expired (${item.recheck_at})` };
    }
    return { kind: "waiting", id, owner };
  }
  if (!ACTIVE_STATUSES.has(status)) {
    return { kind: "invalid", id, owner, detail: `unknown status: ${status}` };
  }
  const progressMs = progressMsOf(item);
  return {
    kind: "eligible",
    id,
    owner,
    progressMs,
    coverage: progressMs != null ? "evidenced" : "unknown",
  };
}

export function evaluateParentClosure(criteria = []) {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { status: "OPEN_UNVERIFIED", missing: ["no acceptance criteria provided"] };
  }
  const missing = [];
  for (const c of criteria) {
    if (c?.required === false) continue;
    if (c?.state !== "accepted") {
      missing.push(`${c?.id ?? "criterion"}:${c?.state ?? "unverified"}`);
    }
  }
  return missing.length === 0
    ? { status: "CLOSED", missing: [] }
    : { status: "OPEN_UNVERIFIED", missing };
}

export function evaluateBusyTurnSilence({
  turnStartedMs,
  lastOutputMs,
  nowMs,
  busyThresholdMs = 15 * 60 * 1000,
  silenceThresholdMs = 30 * 60 * 1000,
  hasToolActivity = false,
} = {}) {
  const refOutput = lastOutputMs ?? turnStartedMs;
  if (!Number.isFinite(refOutput) || !Number.isFinite(nowMs)) {
    return { state: "unknown", silentMs: 0 };
  }
  const silentMs = Math.max(0, nowMs - refOutput);
  if (silentMs >= silenceThresholdMs) {
    return { state: "silent_hang", silentMs };
  }
  if (silentMs >= busyThresholdMs && !hasToolActivity) {
    return { state: "busy_quiet", silentMs };
  }
  return { state: "active", silentMs };
}

function scanLedgerDir(ledgerDir) {
  const entries = fs.readdirSync(ledgerDir, { withFileTypes: true });
  const sources = [];
  const skipped = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    if (entry.name.startsWith(".") || entry.name === "watch-state.json") {
      skipped.push(entry.name);
      continue;
    }
    const role = entry.name.replace(/\.json$/, "");
    sources.push({ role, path: path.join(ledgerDir, entry.name) });
  }
  return { sources, skipped };
}

function loadSources(sourcesPath) {
  const raw = JSON.parse(fs.readFileSync(sourcesPath, "utf8"));
  if (!Array.isArray(raw)) throw new Error("sources file must be a JSON array");
  return raw;
}

function loadLedgerItems(filePath) {
  const doc = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!doc || typeof doc !== "object" || doc.version !== 1 || !Array.isArray(doc.items)) {
    throw new Error("invalid v1 ledger envelope");
  }
  return { role: doc.role, items: doc.items };
}

function loadState(statePath) {
  if (!fs.existsSync(statePath)) return { version: 1, wakes: {} };
  const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (!raw || typeof raw !== "object" || raw.version !== 1 || !raw.wakes || typeof raw.wakes !== "object") {
    throw new Error("invalid goal-stall-watch state schema");
  }
  return raw;
}

function persistState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statePath);
}

function publishStallWake({ wakeDir, goalId, episodeId, recipient, cycle, body }) {
  fs.mkdirSync(wakeDir, { recursive: true, mode: 0o700 });
  const safeGoal = goalId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  const safeRecip = recipient.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32);
  const hash = crypto.createHash("sha256").update(`${goalId}::${episodeId}::${cycle}::${recipient}`).digest("hex").slice(0, 10);
  const fileName = `stall-${safeGoal}-${hash}-c${cycle}-route-${safeRecip}.md`;
  const target = path.join(wakeDir, fileName);
  const tmp = path.join(wakeDir, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  try {
    fs.linkSync(tmp, target);
    return { fileName, alreadySent: false };
  } catch (err) {
    if (err.code === "EEXIST") return { fileName, alreadySent: true };
    throw err;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export async function runWatch({
  sourcesPath = null,
  ledgerDir = null,
  wakeDir = null,
  stateFile = null,
  nowMs = Date.now(),
  dryRun = false,
  enforce = !dryRun,
  cooldownHours = DEFAULT_COOLDOWN_HOURS,
  escalationRole = DEFAULT_ESCALATION_ROLE,
  stallWindowHours = DEFAULT_WINDOW_HOURS,
  notifier = null,
} = {}) {
  const dry = Boolean(dryRun) && !enforce ? true : Boolean(dryRun);
  const mode = dry ? "dry-run" : "enforce";
  const enforced = !dry;
  const errors = [];
  let skipped = [];

  if (enforced && !wakeDir && !notifier) {
    throw new Error("wakeDir or notifier is required in enforce mode");
  }

  let configured;
  try {
    if (ledgerDir != null) {
      const scanned = scanLedgerDir(ledgerDir);
      configured = scanned.sources;
      skipped = scanned.skipped;
    } else if (sourcesPath != null) {
      configured = loadSources(sourcesPath);
    } else {
      throw new Error("either ledgerDir or sourcesPath is required");
    }
  } catch (e) {
    return {
      mode,
      enforced,
      blocked: false,
      nowMs,
      degraded: true,
      errors: [{ role: null, path: ledgerDir ?? sourcesPath, error: e?.message || String(e) }],
      skipped,
      sources: [],
      stalls: [],
      recheckDue: [],
      invalidWaits: [],
      actions: [],
      filesWritten: 0,
      dryRun: dry,
    };
  }

  const statePath = stateFile ?? path.join(process.cwd(), ".goal-stall-watch.state.json");
  let state;
  try {
    state = loadState(statePath);
  } catch (e) {
    return {
      mode,
      enforced,
      blocked: false,
      nowMs,
      degraded: true,
      errors: [{ role: null, path: statePath, error: e?.message || String(e) }],
      skipped,
      sources: [],
      stalls: [],
      recheckDue: [],
      invalidWaits: [],
      actions: [],
      filesWritten: 0,
      dryRun: dry,
    };
  }

  const windowMs = Number(stallWindowHours) * 3600 * 1000;
  const cooldownMs = Number(cooldownHours) * 3600 * 1000;
  const sources = [];
  const stalls = [];
  const recheckDue = [];
  const invalidWaits = [];
  const actions = [];
  let filesWritten = 0;

  for (const src of configured) {
    const role = typeof src?.role === "string" ? src.role : "(unregistered)";
    const srcPath = src?.path;
    const counts = {
      role,
      path: srcPath,
      loaded: 0,
      eligible: 0,
      waiting: 0,
      recheckDue: 0,
      invalidWait: 0,
      terminal: 0,
      invalid: 0,
      unmapped: 0,
    };
    let items;
    try {
      const loaded = loadLedgerItems(srcPath);
      items = loaded.items;
      counts.loaded = items.length;
    } catch (e) {
      errors.push({ role, path: srcPath, error: e?.message || String(e) });
      sources.push(counts);
      continue;
    }
    const sourceRole = ROLE_RE.test(role) ? role : escalationRole;

    for (const item of items) {
      const c = classifyItem(item, sourceRole, nowMs);
      counts[c.kind === "recheck_due" ? "recheckDue" : c.kind] += 1;

      if (c.kind === "recheck_due") {
        const dueEntry = {
          goalId: c.id,
          owner: c.owner,
          sourceRole,
          recheckAt: item.recheck_at ?? null,
          reason: c.detail,
        };
        recheckDue.push(dueEntry);
        if (enforced) {
          const action = { type: "recheck_due", goalId: c.id, owner: c.owner, recipients: [c.owner, escalationRole], reason: c.detail };
          actions.push(action);
          if (typeof notifier === "function") {
            await notifier(action);
          }
        }
        continue;
      }
      if (c.kind === "invalidWait") {
        invalidWaits.push({ goalId: c.id, owner: c.owner, sourceRole, recheckAt: item.recheck_at ?? null, reason: c.detail });
        continue;
      }
      if (c.kind !== "eligible" || c.progressMs == null) continue;
      if (nowMs - c.progressMs < windowMs) continue;

      const recipients = [...new Set([c.owner, escalationRole])];
      const entry = {
        goalId: c.id,
        owner: c.owner,
        sourceRole,
        progressMs: c.progressMs,
        activityMs: activityMsOf(item),
        recipients,
        files: [],
        filesWritten: 0,
        suppressedByCooldown: false,
        reason: `stalled: last progress ${new Date(c.progressMs).toISOString()} exceeded ${stallWindowHours}h window`,
      };

      if (enforced) {
        const episodeId = String(c.progressMs);
        const published = [];
        let suppressed = false;
        let newFiles = 0;
        for (const recipient of recipients) {
          const key = `${c.id}::${episodeId}::${recipient}`;
          const prior = state.wakes[key];
          let cycle = 0;
          if (prior != null) {
            const lastMs = Number(prior.lastWakeMs);
            if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
              suppressed = true;
              continue;
            }
            cycle = (prior.cycle ?? 0) + 1;
          }
          if (wakeDir) {
            const body = [
              `[goal-stall-watch] stalled goal: ${c.id}`,
              `owner: ${c.owner}`,
              `recipient: ${recipient}`,
              `last_progress: ${new Date(c.progressMs).toISOString()}`,
              `reason: ${entry.reason}`,
            ].join("\n") + "\n";
            const pub = publishStallWake({ wakeDir, goalId: c.id, episodeId, recipient, cycle, body });
            published.push(pub.fileName);
            state.wakes[key] = { lastWakeMs: nowMs, goalId: c.id, episodeId, recipient, cycle, fileName: pub.fileName };
            if (!pub.alreadySent) {
              filesWritten += 1;
              newFiles += 1;
            }
            persistState(statePath, state);
          }
        }
        entry.files = published;
        entry.filesWritten = newFiles;
        entry.suppressedByCooldown = suppressed && published.length === 0;
        const action = {
          type: published.length > 0 ? "wake" : "notify",
          goalId: c.id,
          owner: c.owner,
          recipients,
          files: published,
          reason: entry.reason,
        };
        actions.push(action);
        if (typeof notifier === "function") {
          await notifier(action);
        }
      }
      stalls.push(entry);
    }
    sources.push(counts);
  }

  if (enforced) {
    persistState(statePath, state);
  }

  const degraded = errors.length > 0;
  const blocked = enforced && (stalls.length > 0 || recheckDue.length > 0);
  return {
    mode,
    enforced,
    blocked,
    nowMs,
    degraded,
    errors,
    skipped,
    sources,
    stalls,
    recheckDue,
    invalidWaits,
    actions,
    filesWritten,
    dryRun: dry,
  };
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--enforce") out.enforce = true;
    else if (a.startsWith("--") && i + 1 < argv.length) {
      const key = a.slice(2);
      if (
        ["sources", "ledger-dir", "wake-dir", "state", "now",
          "cooldown-hours", "escalation-role", "stall-window-hours"].includes(key)
      ) {
        out[key] = argv[++i];
      }
    }
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const dryRun = Boolean(args.dryRun) && !args.enforce;
  const enforce = args.enforce ? true : !dryRun;
  if (enforce && !args["wake-dir"]) {
    process.stderr.write(
      "usage: goal-stall-watch.mjs [--enforce | --dry-run] --wake-dir <dir> (--ledger-dir <dir> | --sources <file>) [--state <file>] [--now <ms>] [--cooldown-hours <n>] [--escalation-role <role>] [--stall-window-hours <n>]\n",
    );
    process.exit(2);
  }
  let result;
  try {
    result = await runWatch({
      sourcesPath: args.sources ?? null,
      ledgerDir: args["ledger-dir"] ?? null,
      wakeDir: args["wake-dir"] ?? null,
      stateFile: args.state ?? null,
      nowMs: args.now != null ? Number(args.now) : Date.now(),
      dryRun,
      enforce,
      cooldownHours: args["cooldown-hours"] != null ? Number(args["cooldown-hours"]) : DEFAULT_COOLDOWN_HOURS,
      escalationRole: args["escalation-role"] ?? DEFAULT_ESCALATION_ROLE,
      stallWindowHours: args["stall-window-hours"] != null ? Number(args["stall-window-hours"]) : DEFAULT_WINDOW_HOURS,
    });
  } catch (e) {
    process.stderr.write(`goal-stall-watch failed: ${e?.message || e}\n`);
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (result.degraded) process.exitCode = 3;
  else if (result.blocked) process.exitCode = 1;
}

const isMain =
  typeof process !== "undefined" &&
  process.argv &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) main();
