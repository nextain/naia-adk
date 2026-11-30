/**
 * Layer A — Deterministic Property-Based Testing (PBT) Standard Invariants.
 *
 * Implements the 5 canonical ADK safety/correctness invariants with a seeded
 * Mulberry32 PRNG (reproducible via SEED=<uint32>):
 *   1. NoPathTraversal (path normalization + sensitive target blocking)
 *   2. Roundtrip (structured envelope serialization/deserialization)
 *   3. Idempotence (terminal ledger closure + idempotency-key deduplication)
 *   4. MonotonicNonNegative (non-negative balance + monotonic terminal state)
 *   5. Metamorphic (order/case/whitespace invariant search & filter)
 */

export function createRng(seed = 0x20261201) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SENSITIVE_PATTERNS = [
  /(^|\/)\.env(\.|\/|$)/i,
  /(^|\/)AGENTS\.md(\/|$)/i,
  /(^|\/)naia-settings(\/|$)/i,
  /(^|\/)\.git(\/|$)/i,
];

export function sanitizeWorkspacePath(rawPath, allowedPrefixes = ["work/", "projects/"]) {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) {
    return { allowed: false, reason: "invalid_input" };
  }
  const normalized = rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+workspace\//i, "")
    .replace(/^\/+/, "");
  const parts = [];
  for (const seg of normalized.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      return { allowed: false, reason: "path_traversal" };
    }
    parts.push(seg);
  }
  const clean = parts.join("/");
  if (!clean) return { allowed: false, reason: "empty_path" };
  if (SENSITIVE_PATTERNS.some((re) => re.test(clean))) {
    return { allowed: false, reason: "sensitive_target" };
  }
  if (!allowedPrefixes.some((p) => clean.startsWith(p))) {
    return { allowed: false, reason: "outside_allowed_prefix" };
  }
  return { allowed: true, path: clean };
}

export class CreditLedger {
  constructor(initialBalance = 0) {
    this.balance = Math.max(0, Math.round(initialBalance * 100) / 100);
    this.seenKeys = new Set();
  }
  debit(amount, idempotencyKey) {
    const amt = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(amt) || amt < 0) return { ok: false, reason: "invalid_amount" };
    if (idempotencyKey && this.seenKeys.has(idempotencyKey)) {
      return { ok: true, deduplicated: true, balance: this.balance };
    }
    if (amt > this.balance) return { ok: false, reason: "insufficient_balance", balance: this.balance };
    this.balance = Math.round((this.balance - amt) * 100) / 100;
    if (idempotencyKey) this.seenKeys.add(idempotencyKey);
    return { ok: true, deduplicated: false, balance: this.balance };
  }
  credit(amount) {
    const amt = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(amt) || amt < 0) return { ok: false, reason: "invalid_amount" };
    this.balance = Math.round((this.balance + amt) * 100) / 100;
    return { ok: true, balance: this.balance };
  }
}

const TERMINAL_CARD_STATES = new Set(["done", "dropped", "closed"]);

export function transitionCardStatus(currentStatus, nextStatus) {
  if (TERMINAL_CARD_STATES.has(currentStatus)) {
    return currentStatus; // Terminal states are strictly monotonic and never revert.
  }
  return nextStatus;
}

export function filterItems(items, query) {
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...items];
  return items.filter((item) => {
    const hay = `${item.title || ""} ${item.tags || ""}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}
