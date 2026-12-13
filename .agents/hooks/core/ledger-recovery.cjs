"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_LEDGER_FILE_BYTES = 8 * 1024 * 1024;
const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function safeRoleName(value) {
  const clean = nonEmpty(value);
  return clean && SAFE_NAME_RE.test(clean) ? clean : null;
}

function cleanInline(value) {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function trimUtf8(str, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const chars = Array.from(str);
  let out = "";
  let bytes = 0;
  for (const ch of chars) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function resolveRole({ role, cwd, env }) {
  const direct = safeRoleName(role);
  if (direct) return direct;
  const fromEnv = safeRoleName(env?.NAIA_ROLE) || safeRoleName(env?.ADK_ROLE);
  if (fromEnv) return fromEnv;
  if (cwd) {
    try {
      const roleFile = path.join(cwd, ".naia-role.json");
      const st = fs.lstatSync(roleFile);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= 64 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(roleFile, "utf8"));
        const fromFile = safeRoleName(parsed?.role);
        if (fromFile) return fromFile;
      }
    } catch {
      // fail-open
    }
  }
  return null;
}

function resolveLedgerDir({ root, cwd, env }) {
  const baseRoot = path.resolve(
    nonEmpty(root) ||
      nonEmpty(env?.NAIA_ADK_ROOT) ||
      nonEmpty(env?.ADK_PROJECT_ROOT) ||
      nonEmpty(env?.CLAUDE_PROJECT_DIR) ||
      nonEmpty(cwd) ||
      process.cwd(),
  );

  const envDir = nonEmpty(env?.NAIA_WORK_LEDGER_DIR);
  if (envDir) {
    return path.isAbsolute(envDir) ? envDir : path.resolve(baseRoot, envDir);
  }

  const envRoot = nonEmpty(env?.NAIA_WORK_LEDGER_ROOT);
  if (envRoot) {
    const resolvedRoot = path.isAbsolute(envRoot) ? envRoot : path.resolve(baseRoot, envRoot);
    return path.join(resolvedRoot, ".agents/work/ledger");
  }

  const envConfig = nonEmpty(env?.NAIA_WORK_LEDGER_CONFIG);
  const configPath = envConfig
    ? (path.isAbsolute(envConfig) ? envConfig : path.resolve(baseRoot, envConfig))
    : null;

  if (configPath) {
    try {
      const st = fs.lstatSync(configPath);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= 1024 * 1024) {
        const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
        let cfgRoot = null;
        const explicitRoot = nonEmpty(cfg?.ledger_root);
        if (explicitRoot) {
          cfgRoot = path.resolve(path.dirname(configPath), explicitRoot);
        } else {
          const parent = path.dirname(configPath);
          cfgRoot = parent.endsWith(`${path.sep}config`) || parent.endsWith("/config")
            ? path.dirname(parent)
            : parent;
        }
        const explicitDir = nonEmpty(cfg?.ledger_dir);
        const candidateDir = explicitDir
          ? path.resolve(cfgRoot, explicitDir)
          : path.join(cfgRoot, ".agents/work/ledger");
        if (fs.existsSync(candidateDir) || explicitDir || explicitRoot) {
          return candidateDir;
        }
      }
    } catch {
      // fall through to default
    }
  }

  return path.join(baseRoot, ".agents/work/ledger");
}

function formatDueShort(due) {
  if (typeof due !== "string" || !due) return "-";
  const m = /^\d{4}-(\d{2}-\d{2}T\d{2}:\d{2})/.exec(due);
  return m ? m[1] : cleanInline(due).slice(0, 11);
}

function parseMs(iso) {
  const ms = Date.parse(iso ?? "");
  return Number.isFinite(ms) ? ms : 0;
}

function selectRecoveryCards(items, { sessionId, maxCards }) {
  const candidates = items.filter(
    (item) =>
      item &&
      typeof item === "object" &&
      item.kind !== "worker" &&
      typeof item.id === "string" &&
      (item.status === "interrupted" || item.status === "open" || item.status === "review_pending"),
  );
  if (!candidates.length) return { total: 0, selected: [] };

  const tierOf = (item) => {
    if (item.status === "interrupted") return 0;
    if (item.status === "open" && item.lease && typeof item.lease === "object") return 1;
    return 2;
  };

  candidates.sort((a, b) => {
    const ta = tierOf(a);
    const tb = tierOf(b);
    if (ta !== tb) return ta - tb;
    if (ta === 0) {
      const aTs = Math.max(parseMs(a.checked_at), parseMs(a.updated_at), parseMs(a.checkpoint?.updated_at));
      const bTs = Math.max(parseMs(b.checked_at), parseMs(b.updated_at), parseMs(b.checkpoint?.updated_at));
      if (bTs !== aTs) return bTs - aTs;
    } else if (ta === 1) {
      const aMatch = sessionId && a.lease?.holder_session === sessionId ? 1 : 0;
      const bMatch = sessionId && b.lease?.holder_session === sessionId ? 1 : 0;
      if (bMatch !== aMatch) return bMatch - aMatch;
      const aHb = parseMs(a.lease?.heartbeat_at);
      const bHb = parseMs(b.lease?.heartbeat_at);
      if (bHb !== aHb) return bHb - aHb;
    } else {
      const aDue = parseMs(a.due) || Number.MAX_SAFE_INTEGER;
      const bDue = parseMs(b.due) || Number.MAX_SAFE_INTEGER;
      if (aDue !== bDue) return aDue - bDue;
    }
    return a.id.localeCompare(b.id);
  });

  return {
    total: candidates.length,
    selected: candidates.slice(0, Math.max(1, maxCards)),
  };
}

function formatSnippet({ role, total, cards, sessionId, maxBytes }) {
  const header = `[LEDGER-RESUME role=${role} active=${total}]`;
  const firstId = cards[0]?.id || "<id>";
  const sid = cleanInline(sessionId) || "<sid>";
  const footer = `Resume: ledger.mjs lease ${firstId} --role ${role} --session ${sid}`;

  const renderLines = (rows, titleLimit, cpLimit, includeFooter) => {
    const lines = [header];
    rows.forEach((card, idx) => {
      const id8 = String(card.id).slice(0, 8);
      const status = String(card.status);
      const due = formatDueShort(card.due);
      const rawCp = cleanInline(card.checkpoint?.step || card.interrupted_reason || "");
      const cp = cpLimit > 0 && rawCp ? `|cp:${trimUtf8(rawCp, cpLimit)}` : "";
      const rawTitle = cleanInline(card.title || card.id);
      const title = titleLimit > 0 ? `|${trimUtf8(rawTitle, titleLimit)}` : "";
      lines.push(`${idx + 1}. ${id8}|${status}|due:${due}${cp}${title}`);
    });
    if (includeFooter) lines.push(footer);
    return lines.join("\n");
  };

  // Progressive trimming loop: title -> cp -> drop footer -> drop trailing rows
  const titleLimits = [90, 60, 40, 24, 12, 0];
  const cpLimits = [60, 36, 20, 0];

  for (let rowCount = cards.length; rowCount >= 1; rowCount--) {
    const slice = cards.slice(0, rowCount);
    for (const includeFooter of [true, false]) {
      for (const cpLimit of cpLimits) {
        for (const titleLimit of titleLimits) {
          const text = renderLines(slice, titleLimit, cpLimit, includeFooter);
          const bytes = Buffer.byteLength(text, "utf8");
          if (bytes <= maxBytes) {
            return { text, bytes, cards: slice };
          }
        }
      }
    }
  }

  const fallback = trimUtf8(header, maxBytes);
  return { text: fallback, bytes: Buffer.byteLength(fallback, "utf8"), cards: cards.slice(0, 1) };
}

/**
 * Build a synchronous, <= 600 B, fail-open work-ledger recovery snippet for
 * SessionStart and PostCompact hooks.
 */
function buildLedgerRecoverySnippet({
  cwd = process.cwd(),
  root,
  role,
  sessionId,
  env = process.env,
  maxCards = 3,
  maxBytes = 600,
} = {}) {
  try {
    const resolvedRole = resolveRole({ role, cwd, env });
    if (!resolvedRole) return null;

    const ledgerDir = resolveLedgerDir({ root, cwd, env });
    const filePath = path.join(ledgerDir, `${resolvedRole}.json`);

    let st;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LEDGER_FILE_BYTES) {
      return null;
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      const warnText = trimUtf8(
        `[LEDGER-RESUME role=${resolvedRole} ERROR: corrupt ledger JSON — run reconcile]`,
        maxBytes,
      );
      return { text: warnText, bytes: Buffer.byteLength(warnText, "utf8"), cards: [] };
    }

    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) {
      const warnText = trimUtf8(
        `[LEDGER-RESUME role=${resolvedRole} ERROR: corrupt ledger JSON — run reconcile]`,
        maxBytes,
      );
      return { text: warnText, bytes: Buffer.byteLength(warnText, "utf8"), cards: [] };
    }

    const { total, selected } = selectRecoveryCards(parsed.items, { sessionId, maxCards });
    if (!selected.length) return null;

    return formatSnippet({
      role: resolvedRole,
      total,
      cards: selected,
      sessionId,
      maxBytes,
    });
  } catch {
    return null;
  }
}

module.exports = {
  buildLedgerRecoverySnippet,
  resolveLedgerDir,
  resolveRole,
};
