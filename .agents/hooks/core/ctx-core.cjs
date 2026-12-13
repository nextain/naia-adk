"use strict";
/**
 * ctx-core.cjs — canonical zero-dependency CJS core for atomic dynamic context.
 *
 * Owned by P5 (Commit 2). Both `.agents/hooks/package.json` and
 * `.claude/hooks/package.json` are `{"type":"commonjs"}`, so CJS hooks
 * `require()` this file synchronously; ESM entrypoints (`scripts/ctx-load.mjs`,
 * `.agents/hooks/agy-ctx-inject.mjs`) import it via `createRequire`.
 *
 * Exports: buildIndex, validateAtoms, listAtoms, getAtoms, matchAtoms,
 * queuePendingAtoms, flushPendingAtoms, resetSessionLedgers,
 * filterSessionInjectDelta, canonicalToolName.
 *
 * Fail-open: matchAtoms / queuePendingAtoms / flushPendingAtoms /
 * resetSessionLedgers / filterSessionInjectDelta never throw — on any error
 * they return the empty (or emit-full for the session-inject delta) result.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const ATOMS_DIR_REL = path.join(".agents", "context", "atoms");
const FORK_DIR_REL = path.join(".agents", "context", "atoms.fork");
const INDEX_REL = path.join(".agents", "context", ".ctx-index.json");

const MAX_ATOM_BYTES = 2048;
const MAX_RULE_CHARS = 160;
const MAX_HINT_CHARS = 80;
const MAX_CMD_REGEX_CHARS = 128;

const DEFAULT_TURN_CAP_BYTES = 3000;
const TURN_CAP_CEILING_BYTES = 4000;
const DEFAULT_SESSION_CAP_BYTES = 24000;
const PROMPT_SCAN_CHARS = 2000;
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;

const TOOL_CANONICAL = {
  read_file: "Read",
  edit_file: "Edit",
  search_replace: "Edit",
  replace_in_file: "Edit",
  str_replace: "Edit",
  write_file: "Write",
  create_file: "Write",
  run_command: "Bash",
  shell_command: "Bash",
  exec_command: "Bash",
  multi_edit: "MultiEdit",
};

function canonicalToolName(name) {
  if (typeof name !== "string" || name.length === 0) return name;
  if (Object.prototype.hasOwnProperty.call(TOOL_CANONICAL, name)) return TOOL_CANONICAL[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(TOOL_CANONICAL)) {
    if (key.toLowerCase() === lower) return value;
  }
  return name;
}

function sha16Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

function resolveRepoRoot(repoRoot) {
  if (typeof repoRoot === "string" && repoRoot.length > 0) return path.resolve(repoRoot);
  return path.resolve(process.cwd());
}

function realRoot(repoRoot) {
  try {
    return fs.realpathSync(repoRoot);
  } catch {
    return path.resolve(repoRoot);
  }
}

function ledgerHash(repoRoot, sessionId, agentId) {
  return sha16Hex(`${realRoot(resolveRepoRoot(repoRoot))}:${sessionId}:${agentId || "root"}`);
}

function sessionInjectHash(repoRoot, sessionId) {
  return sha16Hex(`${realRoot(resolveRepoRoot(repoRoot))}:${sessionId}`);
}

function seenLedgerPath(repoRoot, sessionId, agentId) {
  return path.join(os.tmpdir(), `adk-ctx-seen-${ledgerHash(repoRoot, sessionId, agentId)}.json`);
}

function sessionInjectLedgerPath(repoRoot, sessionId) {
  return path.join(os.tmpdir(), `adk-session-inject-${sessionInjectHash(repoRoot, sessionId)}.json`);
}

function atomicWriteJson(dest, obj) {
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sortKeysDeep(obj), null, 2) + "\n", "utf8");
  fs.renameSync(tmp, dest);
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function cleanupOldLedgers() {
  try {
    const dir = os.tmpdir();
    const now = Date.now();
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (
        !name.startsWith("adk-ctx-seen-") &&
        !name.startsWith("adk-session-inject-") &&
        !name.startsWith("adk-ctx-shadow-")
      ) {
        continue;
      }
      if (!name.endsWith(".json") && !name.endsWith(".jsonl")) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > LEDGER_TTL_MS) fs.unlinkSync(full);
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* never crash the caller */
  }
}

function freshLedger() {
  return { v: 1, seen: {}, pending: [], totalBytes: 0, updatedAt: Date.now() };
}

function loadLedger(ledgerPath) {
  try {
    const parsed = readJsonFile(ledgerPath);
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) return freshLedger();
    return {
      v: 1,
      seen: parsed.seen && typeof parsed.seen === "object" ? parsed.seen : {},
      pending: Array.isArray(parsed.pending) ? parsed.pending.filter((x) => typeof x === "string") : [],
      totalBytes: typeof parsed.totalBytes === "number" && parsed.totalBytes >= 0 ? parsed.totalBytes : 0,
      updatedAt: Date.now(),
    };
  } catch {
    return freshLedger();
  }
}

function saveLedger(ledgerPath, ledger) {
  ledger.updatedAt = Date.now();
  try {
    atomicWriteJson(ledgerPath, ledger);
  } catch {
    /* fail-open: ledger persistence is best-effort */
  }
  cleanupOldLedgers();
}

/* ------------------------------------------------------------------ */
/* Atom index                                                          */
/* ------------------------------------------------------------------ */

function readAtomFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  return names.map((file) => {
    const full = path.join(dir, file);
    return { file, full, bytes: fs.statSync(full).size, parsed: readJsonFile(full) };
  });
}

function wireOf(atom) {
  return JSON.stringify({ id: atom.id, enf: atom.enf, r: atom.r, refs: atom.refs });
}

function compileAtoms(repoRoot) {
  const root = resolveRepoRoot(repoRoot);
  const base = readAtomFiles(path.join(root, ATOMS_DIR_REL));
  const fork = readAtomFiles(path.join(root, FORK_DIR_REL));
  const byId = new Map();
  for (const entry of base) byId.set(entry.parsed.id, entry);
  for (const entry of fork) byId.set(entry.parsed.id, entry); // fork-wins-by-id
  const atoms = [...byId.values()]
    .map((entry) => {
      const atom = entry.parsed;
      const wire = wireOf(atom);
      return {
        id: atom.id,
        scope: atom.scope,
        pri: atom.pri,
        enf: atom.enf,
        tags: atom.tags,
        hint: atom.hint,
        when: atom.when || {},
        wire,
        bytes: Buffer.byteLength(wire, "utf8"),
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { v: 1, atoms };
}

function canonicalIndexJson(repoRoot) {
  return JSON.stringify(sortKeysDeep(compileAtoms(repoRoot)), null, 2) + "\n";
}

function buildIndex(repoRoot) {
  const root = resolveRepoRoot(repoRoot);
  const dest = path.join(root, INDEX_REL);
  const text = canonicalIndexJson(root);
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, dest);
  const compiled = JSON.parse(text);
  return {
    path: dest,
    count: compiled.atoms.length,
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

function loadCompiledIndex(repoRoot) {
  const root = resolveRepoRoot(repoRoot);
  const parsed = readJsonFile(path.join(root, INDEX_REL));
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.atoms)) {
    throw new Error(`invalid compiled index at ${INDEX_REL}`);
  }
  return parsed;
}

const HANGUL_RE = /[가-힣]/;

function validateAtoms(repoRoot, opts = {}) {
  const root = resolveRepoRoot(repoRoot);
  const errors = [];
  const fail = (msg) => errors.push(msg);

  const atomsDir = path.join(root, ATOMS_DIR_REL);
  let base = [];
  try {
    base = readAtomFiles(atomsDir);
  } catch (err) {
    fail(`atoms dir unreadable: ${ATOMS_DIR_REL} (${err && err.code ? err.code : err})`);
    return { ok: false, errors };
  }

  const seenIds = new Set();
  const checkEntry = (entry, origin) => {
    const { file, bytes, parsed: a } = entry;
    const label = `${origin}${file}`;
    if (bytes > MAX_ATOM_BYTES) fail(`${label}: size ${bytes}B exceeds ${MAX_ATOM_BYTES}B cap`);
    if (!a || typeof a !== "object") {
      fail(`${label}: not a JSON object`);
      return;
    }
    if (a.v !== 1) fail(`${label}: missing or invalid v (want 1)`);
    if (typeof a.id !== "string" || a.id.length === 0) fail(`${label}: missing id`);
    else {
      if (file !== `${a.id}.json`) fail(`${label}: filename does not match id "${a.id}"`);
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(a.id)) fail(`${label}: id "${a.id}" is not kebab-case`);
    }
    if (a.scope !== "always" && a.scope !== "on_demand") {
      fail(`${label}: scope must be "always" or "on_demand"`);
    }
    if (typeof a.pri !== "number" || !Number.isFinite(a.pri)) fail(`${label}: pri must be a number`);
    if (typeof a.enf !== "string") fail(`${label}: missing enf`);
    else if (a.enf !== "none") {
      const m = a.enf.match(/^(hook|ci):(.+)$/);
      if (!m) fail(`${label}: enf "${a.enf}" must be "none" or "hook:<path>" or "ci:<path>"`);
      else if (!fs.existsSync(path.join(root, m[2]))) {
        fail(`${label}: enf target missing: ${m[2]}`);
      }
    }
    if (!Array.isArray(a.tags) || a.tags.some((t) => typeof t !== "string")) {
      fail(`${label}: tags must be an array of strings`);
    }
    if (typeof a.hint !== "string" || a.hint.length === 0 || a.hint.length > MAX_HINT_CHARS) {
      fail(`${label}: hint must be 1-${MAX_HINT_CHARS} chars`);
    }
    if (!a.when || typeof a.when !== "object" || Array.isArray(a.when)) {
      fail(`${label}: missing when object`);
    } else {
      for (const key of ["paths", "tools", "cmds", "tasks", "kw"]) {
        if (a.when[key] !== undefined) {
          if (!Array.isArray(a.when[key]) || a.when[key].some((x) => typeof x !== "string")) {
            fail(`${label}: when.${key} must be an array of strings`);
          }
        }
      }
      if (Array.isArray(a.when.cmds)) {
        for (const re of a.when.cmds) {
          if (re.length > MAX_CMD_REGEX_CHARS) {
            fail(`${label}: when.cmds pattern exceeds ${MAX_CMD_REGEX_CHARS} chars: ${re}`);
          }
          try {
            new RegExp(re);
          } catch {
            fail(`${label}: when.cmds invalid regex: ${re}`);
          }
        }
      }
    }
    if (!Array.isArray(a.r) || a.r.length === 0) fail(`${label}: missing r[]`);
    else {
      a.r.forEach((line, i) => {
        if (typeof line !== "string" || line.length === 0) fail(`${label}: r[${i}] must be a non-empty string`);
        else if (line.length > MAX_RULE_CHARS) {
          fail(`${label}: r[${i}] is ${line.length} chars (cap ${MAX_RULE_CHARS})`);
        }
      });
    }
    if (!Array.isArray(a.refs)) fail(`${label}: missing refs[]`);
    else {
      for (const ref of a.refs) {
        if (typeof ref !== "string" || !fs.existsSync(path.join(root, ref))) {
          fail(`${label}: refs target missing: ${ref}`);
        }
      }
    }
    // Language rule: Hangul forbidden outside when.kw[] and the terminology atom.
    if (a.id !== "terminology") {
      const { kw, ...whenRest } = (a.when && typeof a.when === "object" ? a.when : {});
      const scanned = JSON.stringify({
        v: a.v, id: a.id, scope: a.scope, pri: a.pri, enf: a.enf,
        tags: a.tags, hint: a.hint, when: whenRest, r: a.r, refs: a.refs,
      });
      if (HANGUL_RE.test(scanned)) fail(`${label}: Hangul outside when.kw[] (only terminology may use it)`);
    }
  };

  for (const entry of base) {
    checkEntry(entry, ATOMS_DIR_REL + "/");
    if (entry.parsed && typeof entry.parsed.id === "string") {
      if (seenIds.has(entry.parsed.id)) fail(`duplicate atom id: ${entry.parsed.id}`);
      seenIds.add(entry.parsed.id);
    }
  }
  let fork = [];
  try {
    fork = readAtomFiles(path.join(root, FORK_DIR_REL));
  } catch (err) {
    fail(`fork dir unreadable: ${FORK_DIR_REL} (${err && err.code ? err.code : err})`);
    return { ok: false, errors };
  }
  const forkIds = new Set();
  for (const entry of fork) {
    checkEntry(entry, FORK_DIR_REL + "/");
    if (entry.parsed && typeof entry.parsed.id === "string") {
      if (forkIds.has(entry.parsed.id)) fail(`duplicate fork atom id: ${entry.parsed.id}`);
      forkIds.add(entry.parsed.id);
    }
  }

  if (opts.checkIndex) {
    let committed;
    try {
      committed = fs.readFileSync(path.join(root, INDEX_REL), "utf8");
    } catch {
      fail(`${INDEX_REL} missing: run "node scripts/ctx-load.mjs build"`);
      return { ok: errors.length === 0, errors };
    }
    let fresh;
    try {
      fresh = canonicalIndexJson(root);
    } catch (err) {
      fail(`index rebuild failed: ${err && err.message ? err.message : err}`);
      return { ok: false, errors };
    }
    if (committed !== fresh) fail(`${INDEX_REL} is stale: run "node scripts/ctx-load.mjs build"`);
  }

  return { ok: errors.length === 0, errors };
}

function indexEntryToAtom(entry) {
  const wire = JSON.parse(entry.wire);
  return {
    v: 1,
    id: entry.id,
    scope: entry.scope,
    pri: entry.pri,
    enf: entry.enf,
    tags: entry.tags,
    hint: entry.hint,
    when: entry.when,
    r: wire.r,
    refs: wire.refs,
  };
}

function listAtoms(opts = {}) {
  const index = loadCompiledIndex(opts.repoRoot || opts.root);
  let atoms = index.atoms;
  if (opts.scope) atoms = atoms.filter((a) => a.scope === opts.scope);
  if (opts.tag) atoms = atoms.filter((a) => Array.isArray(a.tags) && a.tags.includes(opts.tag));
  return atoms.map((a) => ({
    id: a.id, scope: a.scope, pri: a.pri, enf: a.enf, tags: a.tags, hint: a.hint, bytes: a.bytes,
  }));
}

function getAtoms(opts = {}) {
  const ids = Array.isArray(opts.ids) ? opts.ids : [];
  const index = loadCompiledIndex(opts.repoRoot || opts.root);
  const byId = new Map(index.atoms.map((a) => [a.id, a]));
  const found = [];
  const missing = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry) found.push(indexEntryToAtom(entry));
    else missing.push(id);
  }
  return { found, missing };
}

/* ------------------------------------------------------------------ */
/* Matching, caps, session dedup ledger, wire envelope                 */
/* ------------------------------------------------------------------ */

function globToRegex(glob) {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) {
        re += "\\{";
        i += 1;
      } else {
        re += `(?:${glob.slice(i + 1, end).split(",").map((alt) => globToRegexAlt(alt)).join("|")})`;
        i = end + 1;
      }
    } else if ("\\.+^$()|[]".includes(c)) {
      re += `\\${c}`;
      i += 1;
    } else {
      re += c;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

function globToRegexAlt(alt) {
  return alt.replace(/[\\.+^$()|[\]]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
}

function safeGlobTest(glob, value) {
  try {
    return globToRegex(glob).test(value);
  } catch {
    return false;
  }
}

function normalizeRepoPath(repoRoot, filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return null;
  const posix = filePath.replace(/\\/g, "/");
  let rel;
  if (path.posix.isAbsolute(posix) || /^[A-Za-z]:\//.test(posix)) {
    rel = path.relative(repoRoot, posix);
    if (rel === "") return null;
    rel = rel.replace(/\\/g, "/");
  } else {
    rel = posix;
  }
  if (rel === "" || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  rel = path.posix.normalize(rel);
  if (rel === "" || rel === "." || rel.startsWith("..") || path.posix.isAbsolute(rel)) return null;
  return rel;
}

function nonEmptyString(v) {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function rankAtoms(entries) {
  return [...entries].sort((a, b) => {
    if (b.pri !== a.pri) return b.pri - a.pri;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function collectMatches(index, signals) {
  const { relPath, tool, cmd, prompt, task } = signals;
  const promptHead = typeof prompt === "string" ? prompt.slice(0, PROMPT_SCAN_CHARS) : "";
  const promptHeadLower = promptHead.toLowerCase();
  const out = [];
  for (const entry of index.atoms) {
    if (entry.scope !== "on_demand") continue;
    const when = entry.when || {};
    const hasPaths = Array.isArray(when.paths) && when.paths.length > 0;
    const hasCmds = Array.isArray(when.cmds) && when.cmds.length > 0;
    let hit = false;
    if (relPath && hasPaths) {
      for (const glob of when.paths) {
        if (typeof glob === "string" && safeGlobTest(glob, relPath)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit && !hasPaths && !hasCmds && tool && Array.isArray(when.tools) && when.tools.includes(tool)) hit = true;
    if (!hit && cmd && hasCmds) {
      for (const re of when.cmds) {
        try {
          if (new RegExp(re).test(cmd)) {
            hit = true;
            break;
          }
        } catch {
          /* invalid patterns are rejected by validate; ignore at runtime */
        }
      }
    }
    if (!hit && task && Array.isArray(when.tasks) && when.tasks.includes(task)) hit = true;
    if (!hit && promptHead && Array.isArray(when.kw)) {
      for (const kw of when.kw) {
        if (typeof kw === "string" && kw.length > 0 && promptHeadLower.includes(kw.toLowerCase())) {
          hit = true;
          break;
        }
      }
    }
    if (hit) out.push(entry);
  }
  return rankAtoms(out);
}

function wireSha(entry) {
  return sha16Hex(entry.wire);
}

function envelopeText(selected, more) {
  if (selected.length === 0) return "";
  const atoms = selected.map((entry) => JSON.parse(entry.wire));
  return "[adk-ctx]" + JSON.stringify({ atoms, more });
}

function turnCapBytes(env) {
  const raw = Number(env && env.NAIA_CTX_TURN_CAP_BYTES);
  if (Number.isFinite(raw) && raw > 0) return Math.min(Math.floor(raw), TURN_CAP_CEILING_BYTES);
  return DEFAULT_TURN_CAP_BYTES;
}

function sessionCapBytes(env) {
  const raw = Number(env && env.NAIA_CTX_SESSION_CAP_BYTES);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return DEFAULT_SESSION_CAP_BYTES;
}

function applyCaps(ranked, opts) {
  const perEventCap = opts.cap != null ? Math.min(opts.cap, TURN_CAP_CEILING_BYTES) : turnCapBytes(opts.env);
  const selected = [];
  let bytes = 0;
  for (const entry of ranked) {
    if (selected.length >= 2) break;
    if (selected.length >= 1 && bytes + entry.bytes > perEventCap) break;
    selected.push(entry);
    bytes += entry.bytes;
  }
  return { selected, bytes };
}

function dynamicMode(env) {
  const mode = env && typeof env.NAIA_CTX_DYNAMIC === "string" ? env.NAIA_CTX_DYNAMIC : "on";
  if (mode === "off" || mode === "shadow" || mode === "on") return mode;
  return "on";
}

function emptyMatch() {
  return { atoms: [], more: [], bytes: 0, text: "" };
}

function matchAtoms(opts = {}) {
  try {
    const env = opts.env || process.env;
    const mode = dynamicMode(env);
    const root = resolveRepoRoot(opts.repoRoot || opts.root);
    const relPath = normalizeRepoPath(root, opts.path != null ? opts.path : opts.file_path);
    const toolRaw = nonEmptyString(opts.tool);
    const tool = toolRaw ? canonicalToolName(toolRaw) : null;
    const cmd = nonEmptyString(opts.cmd);
    const prompt = nonEmptyString(opts.prompt);
    const task = nonEmptyString(opts.task);
    const sessionId = nonEmptyString(opts.sessionId != null ? opts.sessionId : opts.session);
    const agentId = nonEmptyString(opts.agentId != null ? opts.agentId : opts.agent);
    const noDedup = Boolean(opts.noDedup);

    if (!relPath && !tool && !cmd && !prompt && !task) return emptyMatch();

    const index = loadCompiledIndex(root);
    const ranked = collectMatches(index, { relPath, tool, cmd, prompt, task });
    if (ranked.length === 0) return emptyMatch();

    if (mode === "off") return emptyMatch();
    if (mode === "shadow") {
      try {
        const key = sessionId ? ledgerHash(root, sessionId, agentId) : "nosession";
        const line = JSON.stringify({ ts: Date.now(), ids: ranked.map((e) => e.id) }) + "\n";
        fs.appendFileSync(path.join(os.tmpdir(), `adk-ctx-shadow-${key}.jsonl`), line, "utf8");
      } catch {
        /* shadow logging is best-effort */
      }
      return emptyMatch();
    }

    let candidates = ranked;
    let ledger = null;
    let ledgerPath = null;
    if (sessionId && !noDedup) {
      ledgerPath = seenLedgerPath(root, sessionId, agentId);
      ledger = loadLedger(ledgerPath);
      candidates = ranked.filter((entry) => ledger.seen[entry.id] !== wireSha(entry));
      if (candidates.length === 0) return emptyMatch();
    }

    const { selected } = applyCaps(candidates, { cap: opts.cap, env });
    const selectedIds = new Set(selected.map((e) => e.id));
    const more = candidates.filter((e) => !selectedIds.has(e.id)).map((e) => e.id);

    let emitted = selected;
    if (ledger) {
      const cap = sessionCapBytes(env);
      let total = ledger.totalBytes;
      const admitted = [];
      for (const entry of selected) {
        if (total >= cap) break;
        if (total + entry.bytes > cap && admitted.length >= 1) break;
        if (total + entry.bytes > cap && total > 0) break;
        admitted.push(entry);
        total += entry.bytes;
      }
      for (const entry of selected.slice(admitted.length)) {
        if (!more.includes(entry.id)) more.push(entry.id);
      }
      emitted = admitted;
      for (const entry of emitted) ledger.seen[entry.id] = wireSha(entry);
      ledger.totalBytes = total;
      saveLedger(ledgerPath, ledger);
    }

    const text = envelopeText(emitted, more);
    const bytes = emitted.reduce((n, e) => n + e.bytes, 0);
    return {
      atoms: emitted.map((entry) => JSON.parse(entry.wire)),
      more,
      bytes,
      text,
    };
  } catch {
    return emptyMatch();
  }
}

function queuePendingAtoms(opts = {}) {
  try {
    const root = resolveRepoRoot(opts.repoRoot || opts.root);
    const sessionId = nonEmptyString(opts.sessionId != null ? opts.sessionId : opts.session);
    if (!sessionId) return { queued: 0 };
    const agentId = nonEmptyString(opts.agentId != null ? opts.agentId : opts.agent);
    const ids = Array.isArray(opts.ids) ? opts.ids.filter((x) => typeof x === "string") : [];
    if (ids.length === 0) return { queued: 0 };
    let known = null;
    try {
      known = new Set(loadCompiledIndex(root).atoms.map((a) => a.id));
    } catch {
      known = null;
    }
    const ledgerPath = seenLedgerPath(root, sessionId, agentId);
    const ledger = loadLedger(ledgerPath);
    let added = 0;
    for (const id of ids) {
      if (known && !known.has(id)) continue;
      if (!ledger.pending.includes(id)) {
        ledger.pending.push(id);
        added += 1;
      }
    }
    if (added > 0) saveLedger(ledgerPath, ledger);
    return { queued: added };
  } catch {
    return { queued: 0 };
  }
}

function flushPendingAtoms(opts = {}) {
  try {
    const env = opts.env || process.env;
    if (dynamicMode(env) !== "on") return emptyMatch();
    const root = resolveRepoRoot(opts.repoRoot || opts.root);
    const sessionId = nonEmptyString(opts.sessionId != null ? opts.sessionId : opts.session);
    if (!sessionId) return emptyMatch();
    const agentId = nonEmptyString(opts.agentId != null ? opts.agentId : opts.agent);
    const noDedup = Boolean(opts.noDedup);
    const index = loadCompiledIndex(root);
    const byId = new Map(index.atoms.map((a) => [a.id, a]));
    const ledgerPath = seenLedgerPath(root, sessionId, agentId);
    const ledger = loadLedger(ledgerPath);
    const pending = ledger.pending.filter((id) => byId.has(id));
    ledger.pending = [];
    const relPath = normalizeRepoPath(root, opts.path != null ? opts.path : opts.file_path);
    const toolRaw = nonEmptyString(opts.tool);
    const tool = toolRaw ? canonicalToolName(toolRaw) : null;
    const cmd = nonEmptyString(opts.cmd);
    const prompt = nonEmptyString(opts.prompt);
    const task = nonEmptyString(opts.task);
    const fresh = relPath || tool || cmd || prompt || task
      ? collectMatches(index, { relPath, tool, cmd, prompt, task })
      : [];
    const merged = new Map();
    for (const entry of [...pending.map((id) => byId.get(id)), ...fresh]) {
      if (entry && entry.scope === "on_demand") merged.set(entry.id, entry);
    }
    let candidates = rankAtoms([...merged.values()]);
    if (!noDedup) {
      candidates = candidates.filter((entry) => ledger.seen[entry.id] !== wireSha(entry));
    }
    if (candidates.length === 0) {
      saveLedger(ledgerPath, ledger);
      return emptyMatch();
    }
    const { selected } = applyCaps(candidates, { cap: opts.cap, env });
    const selectedIds = new Set(selected.map((e) => e.id));
    const more = candidates.filter((e) => !selectedIds.has(e.id)).map((e) => e.id);
    let emitted = selected;
    if (!noDedup) {
      const cap = sessionCapBytes(env);
      let total = ledger.totalBytes;
      const admitted = [];
      for (const entry of selected) {
        if (total >= cap) break;
        if (total + entry.bytes > cap && (admitted.length >= 1 || total > 0)) break;
        admitted.push(entry);
        total += entry.bytes;
      }
      for (const entry of selected.slice(admitted.length)) {
        if (!more.includes(entry.id)) more.push(entry.id);
      }
      emitted = admitted;
      for (const entry of emitted) ledger.seen[entry.id] = wireSha(entry);
      ledger.totalBytes = total;
    }
    saveLedger(ledgerPath, ledger);
    const text = envelopeText(emitted, more);
    return {
      atoms: emitted.map((entry) => JSON.parse(entry.wire)),
      more,
      bytes: emitted.reduce((n, e) => n + e.bytes, 0),
      text,
    };
  } catch {
    return emptyMatch();
  }
}

function resetSessionLedgers(opts = {}) {
  try {
    const root = resolveRepoRoot(opts.repoRoot || opts.root);
    const sessionId = nonEmptyString(opts.sessionId != null ? opts.sessionId : opts.session);
    if (!sessionId) return { cleared: 0 };
    const agentId = nonEmptyString(opts.agentId != null ? opts.agentId : opts.agent);
    let cleared = 0;
    for (const file of [seenLedgerPath(root, sessionId, agentId), sessionInjectLedgerPath(root, sessionId)]) {
      try {
        fs.unlinkSync(file);
        cleared += 1;
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
    }
    return { cleared };
  } catch {
    return { cleared: 0 };
  }
}

function filterSessionInjectDelta(opts = {}) {
  const text = typeof opts.text === "string" ? opts.text : "";
  try {
    const env = opts.env || process.env;
    const root = resolveRepoRoot(opts.repoRoot || opts.root);
    const sessionId = nonEmptyString(opts.sessionId != null ? opts.sessionId : opts.session);
    if (!sessionId) return { emit: true, text, hash: null, unacked: false, suppressed: false };
    if (env && env.NAIA_SESSION_INJECT_ALWAYS === "1") {
      return { emit: true, text, hash: sha16Hex(text), unacked: false, suppressed: false };
    }
    const hash = sha16Hex(text);
    const unacked = text.includes("⛔ Baseline UNACKED");
    const ledgerPath = sessionInjectLedgerPath(root, sessionId);
    let stored = null;
    try {
      stored = readJsonFile(ledgerPath);
    } catch {
      stored = null;
    }
    if (stored && stored.hash === hash && !unacked) {
      return { emit: false, text: "", hash, unacked, suppressed: true };
    }
    try {
      atomicWriteJson(ledgerPath, { v: 1, hash, updatedAt: Date.now() });
    } catch {
      /* ledger persistence is best-effort; still emit */
    }
    cleanupOldLedgers();
    return { emit: true, text, hash, unacked, suppressed: false };
  } catch {
    return { emit: true, text, hash: null, unacked: false, suppressed: false };
  }
}

module.exports = {
  buildIndex,
  validateAtoms,
  listAtoms,
  getAtoms,
  matchAtoms,
  queuePendingAtoms,
  flushPendingAtoms,
  resetSessionLedgers,
  filterSessionInjectDelta,
  canonicalToolName,
  // Internal helpers exposed for tests (not part of the hook contract):
  __internal: {
    globToRegex,
    normalizeRepoPath,
    collectMatches,
    envelopeText,
    seenLedgerPath,
    sessionInjectLedgerPath,
  },
};
