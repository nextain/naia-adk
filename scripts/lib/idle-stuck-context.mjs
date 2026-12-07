/**
 * Generic Anti-Premature-Idle & Remaining-Checklist Context Inspector.
 *
 * Prevents coordinators and watchdogs from misclassifying an idle agent as
 * "waiting for human approval" when open cards or active checklists still have
 * unexecuted items or partial/failed RESULT files.
 */
import fs from "node:fs";

const PARTIAL_TOKENS = ["부분", "일부", "실패", "미실행", "보류", "FAIL", "PARTIAL", "INCOMPLETE", "UNEXECUTED"];

export function extractUncheckedItems(markdown, limit = 5) {
  if (typeof markdown !== "string" || !markdown.trim()) return [];
  const out = [];
  let inRemaining = false;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#{1,4}\s*(Remaining|미실행|남은|잔여)/i.test(line)) {
      inRemaining = true;
      continue;
    }
    if (line.startsWith("#") && inRemaining) {
      inRemaining = false;
      continue;
    }
    const chk = /^[-*]\s*\[\s*\]\s+(.+)$/.exec(line);
    if (chk) {
      out.push(chk[1].trim().slice(0, 120));
    } else if (inRemaining) {
      const bullet = /^[-*\d.]+\s+(.+)$/.exec(line);
      if (bullet) {
        const text = bullet[1].trim();
        if (!/^(none\.?|없음\.?|n\/a)$/i.test(text)) {
          out.push(text.slice(0, 120));
        }
      }
    }
    if (out.length >= limit) break;
  }
  return out;
}

export function inspectStuckCardContext({ card = null, resultText = null, nowText = null, limit = 5 } = {}) {
  const status = card && card.status ? String(card.status).trim() : "unknown";
  let resolvedResultText = typeof resultText === "string" ? resultText : null;
  if (resolvedResultText === null && card && typeof card.result === "string") {
    const ref = card.result.trim();
    if (ref && !/^https?:\/\//i.test(ref)) {
      try {
        if (fs.existsSync(ref) && fs.statSync(ref).isFile()) {
          resolvedResultText = fs.readFileSync(ref, "utf8").slice(0, 8192);
        }
      } catch {
        // Ignore unreadable local paths gracefully.
      }
    }
  }

  let firstResultLine = "";
  let partialFlag = false;
  const unexecuted = [];

  if (resolvedResultText) {
    const lines = resolvedResultText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    firstResultLine = (lines[0] || "").slice(0, 160);
    if (PARTIAL_TOKENS.some((tok) => firstResultLine.includes(tok))) {
      partialFlag = true;
    }
    for (const item of extractUncheckedItems(resolvedResultText, limit)) {
      if (!unexecuted.includes(item)) unexecuted.push(item);
    }
  }

  if (typeof nowText === "string" && nowText.trim()) {
    for (const item of extractUncheckedItems(nowText, limit)) {
      if (!unexecuted.includes(item) && unexecuted.length < limit) {
        unexecuted.push(item);
      }
    }
  }

  const canParkIdle = unexecuted.length === 0 && !partialFlag;
  const summaryLines = [];
  if (card) summaryLines.push(`status: ${status}`);
  if (firstResultLine) summaryLines.push(`last_result_line1: ${firstResultLine}`);
  if (unexecuted.length > 0) summaryLines.push(`unexecuted: ${unexecuted.join(" | ")}`);
  if (!canParkIdle) {
    summaryLines.push("warning: [UNEXECUTED_ITEMS_REMAINING — DO_NOT_DISMISS_AS_HUMAN_WAIT]");
  }

  return {
    status,
    firstResultLine,
    unexecuted,
    partialFlag,
    canParkIdle,
    formatted: summaryLines.length ? summaryLines.join("\n") + "\n" : "",
  };
}
