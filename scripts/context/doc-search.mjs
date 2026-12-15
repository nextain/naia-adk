#!/usr/bin/env node
/**
 * Local SQLite FTS5 documentation search CLI using Node 22 built-in `node:sqlite`.
 *
 * Commands:
 *   node scripts/context/doc-search.mjs index [--root <dir>] [--db <path>] [--dirs docs,README.md,...]
 *   node scripts/context/doc-search.mjs search <query> [--db <path>] [--limit 10] [--json]
 *   node scripts/context/doc-search.mjs status [--db <path>] [--json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.turbo',
  'coverage',
  'build',
  'out',
]);

const DEFAULT_DB_REL = '.agents/cache/context/doc-search.sqlite';

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function resolveDbPath(rootDir, dbOpt) {
  if (!dbOpt) return path.resolve(rootDir, DEFAULT_DB_REL);
  return path.isAbsolute(dbOpt) ? dbOpt : path.resolve(rootDir, dbOpt);
}

function walkMarkdown(rootDir, currentDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => asciiCompare(a.name, b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(currentDir, entry.name);
    const rel = toPosix(path.relative(rootDir, full));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (rel === '.agents/cache' || rel.startsWith('.agents/cache/')) continue;
      walkMarkdown(rootDir, full, out);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      out.push({ full, rel });
    }
  }
}

export function collectMarkdownFiles(rootDir, dirs = null) {
  const resolvedRoot = path.resolve(rootDir);
  const found = [];

  if (Array.isArray(dirs) && dirs.length > 0) {
    for (const rawEntry of dirs) {
      const entry = String(rawEntry).trim();
      if (!entry) continue;
      const target = path.isAbsolute(entry) ? entry : path.resolve(resolvedRoot, entry);
      if (!fs.existsSync(target)) continue;
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        walkMarkdown(resolvedRoot, target, found);
      } else if (stat.isFile() && /\.md$/i.test(target)) {
        found.push({ full: target, rel: toPosix(path.relative(resolvedRoot, target)) });
      }
    }
  } else {
    walkMarkdown(resolvedRoot, resolvedRoot, found);
  }

  found.sort((a, b) => asciiCompare(a.rel, b.rel));
  const seen = new Set();
  const deduped = [];
  for (const item of found) {
    if (seen.has(item.rel)) continue;
    seen.add(item.rel);
    deduped.push(item);
  }
  return deduped;
}

function extractTitleAndHeadings(relPath, body) {
  const headings = [];
  let title = '';
  let inFence = false;

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
    if (m) {
      const text = m[2].trim();
      if (text) {
        headings.push(text);
        if (!title && m[1].length === 1) {
          title = text;
        }
      }
    }
  }

  if (!title) {
    title = headings[0] || path.posix.basename(relPath, path.posix.extname(relPath));
  }

  return {
    title,
    headings: headings.join(' | '),
  };
}

function initSchema(db) {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      rel_path,
      title,
      headings,
      body,
      tokenize='unicode61'
    );
    CREATE TABLE IF NOT EXISTS docs_meta (
      rel_path TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export function sanitizeFtsQuery(rawQuery) {
  if (typeof rawQuery !== 'string') return '';
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';

  const rawTokens = trimmed.split(/\s+/);
  const safeTokens = [];

  for (const token of rawTokens) {
    if (!/[\p{L}\p{N}]/u.test(token)) continue;
    const escaped = token.replace(/"/g, '""');
    safeTokens.push(`"${escaped}"`);
  }

  return safeTokens.join(' ');
}

export function indexDocs(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const dbPath = resolveDbPath(rootDir, options.dbPath || options.db);
  const dirs = options.dirs || null;

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    initSchema(db);

    const existingRows = db.prepare('SELECT rel_path, sha256 FROM docs_meta').all();
    const existingMap = new Map(existingRows.map((row) => [row.rel_path, row.sha256]));

    const files = collectMarkdownFiles(rootDir, dirs);
    const currentSet = new Set();
    const nowIso = new Date().toISOString();

    let indexed = 0;
    let unchanged = 0;
    let removed = 0;

    const deleteFtsStmt = db.prepare('DELETE FROM docs_fts WHERE rel_path = ?');
    const insertFtsStmt = db.prepare(
      'INSERT INTO docs_fts (rel_path, title, headings, body) VALUES (?, ?, ?, ?)'
    );
    const upsertMetaStmt = db.prepare(`
      INSERT INTO docs_meta (rel_path, sha256, bytes, mtime_ms, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(rel_path) DO UPDATE SET
        sha256 = excluded.sha256,
        bytes = excluded.bytes,
        mtime_ms = excluded.mtime_ms,
        updated_at = excluded.updated_at
    `);
    const deleteMetaStmt = db.prepare('DELETE FROM docs_meta WHERE rel_path = ?');

    db.exec('BEGIN');
    try {
      for (const { full, rel } of files) {
        let content;
        let stat;
        try {
          stat = fs.statSync(full);
          content = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        currentSet.add(rel);
        const digest = sha256Hex(content);
        if (existingMap.get(rel) === digest) {
          unchanged += 1;
          continue;
        }

        const { title, headings } = extractTitleAndHeadings(rel, content);
        deleteFtsStmt.run(rel);
        insertFtsStmt.run(rel, title, headings, content);
        upsertMetaStmt.run(rel, digest, stat.size, Math.floor(stat.mtimeMs), nowIso);
        indexed += 1;
      }

      for (const oldRel of existingMap.keys()) {
        if (!currentSet.has(oldRel)) {
          deleteFtsStmt.run(oldRel);
          deleteMetaStmt.run(oldRel);
          removed += 1;
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return {
      dbPath,
      total: currentSet.size,
      indexed,
      unchanged,
      removed,
      updatedAt: nowIso,
    };
  } finally {
    db.close();
  }
}

export function searchDocs(query, options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const dbPath = resolveDbPath(rootDir, options.dbPath || options.db);
  const limit = Math.max(1, Number.parseInt(String(options.limit ?? 10), 10) || 10);

  const sanitized = sanitizeFtsQuery(query);
  if (!sanitized) return [];
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Search index not found: ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT
        rel_path,
        title,
        bm25(docs_fts) AS score,
        snippet(docs_fts, 3, '[', ']', '...', 24) AS snippet
      FROM docs_fts
      WHERE docs_fts MATCH ?
      ORDER BY score ASC, rel_path ASC
      LIMIT ?
    `);
    const rows = stmt.all(sanitized, limit);
    return rows.map((row) => ({
      rel_path: row.rel_path,
      title: row.title,
      score: Number(row.score),
      snippet: row.snippet || '',
    }));
  } finally {
    db.close();
  }
}

export function getIndexStatus(options = {}) {
  const rootDir = path.resolve(options.root || process.cwd());
  const dbPath = resolveDbPath(rootDir, options.dbPath || options.db);

  if (!fs.existsSync(dbPath)) {
    return {
      exists: false,
      dbPath,
      docCount: 0,
      dbSizeBytes: 0,
      lastUpdated: null,
    };
  }

  const stat = fs.statSync(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS cnt, MAX(updated_at) AS last_updated FROM docs_meta')
      .get();
    return {
      exists: true,
      dbPath,
      docCount: Number(row?.cnt || 0),
      dbSizeBytes: stat.size,
      lastUpdated: row?.last_updated || null,
    };
  } finally {
    db.close();
  }
}

function parseCliArgs(argv) {
  const command = argv[0];
  const rest = argv.slice(1);
  const opts = {
    command,
    query: '',
    root: process.cwd(),
    db: null,
    dirs: null,
    limit: 10,
    json: false,
  };

  const positionals = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--root' && rest[i + 1]) opts.root = path.resolve(rest[++i]);
    else if (arg === '--db' && rest[i + 1]) opts.db = rest[++i];
    else if (arg === '--dirs' && rest[i + 1]) {
      opts.dirs = rest[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--limit' && rest[i + 1]) opts.limit = Number.parseInt(rest[++i], 10) || 10;
    else if (arg === '--json') opts.json = true;
    else positionals.push(arg);
  }

  if (command === 'search') {
    opts.query = positionals.join(' ');
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.command === 'index') {
    const res = indexDocs({ root: opts.root, dbPath: opts.db, dirs: opts.dirs });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `OK: indexed ${res.total} docs (new/updated: ${res.indexed}, unchanged: ${res.unchanged}, removed: ${res.removed}) -> ${res.dbPath}`
      );
    }
    return;
  }

  if (opts.command === 'search') {
    const results = searchDocs(opts.query, {
      root: opts.root,
      dbPath: opts.db,
      limit: opts.limit,
    });
    if (opts.json) {
      console.log(JSON.stringify({ query: opts.query, count: results.length, results }, null, 2));
    } else if (results.length === 0) {
      console.log(`No matches for "${opts.query}"`);
    } else {
      for (const hit of results) {
        console.log(`${hit.rel_path} (${hit.score.toFixed(3)}) — ${hit.title}`);
        if (hit.snippet) console.log(`  ${hit.snippet.replace(/\s+/g, ' ').trim()}`);
      }
    }
    return;
  }

  if (opts.command === 'status') {
    const status = getIndexStatus({ root: opts.root, dbPath: opts.db });
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
    } else if (!status.exists) {
      console.log(`Index missing: ${status.dbPath}`);
    } else {
      console.log(
        `Index: ${status.dbPath} | docs: ${status.docCount} | size: ${status.dbSizeBytes} bytes | updated: ${status.lastUpdated || 'n/a'}`
      );
    }
    return;
  }

  console.error(
    'Usage: node scripts/context/doc-search.mjs <index|search|status> [options]'
  );
  process.exit(2);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
