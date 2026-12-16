import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeOriginSha256 } from './pipeline-core.mjs';

const execFileAsync = promisify(execFile);

import {
  collectReplyChain,
  collectOriginContext,
  paginateThread,
  renderOriginFull,
  renderOriginBrief,
  classifyMeError,
  extractMeMinCreatedAt,
  fetchTargetMessage,
  writeOriginArtifacts,
  createHttpTransport,
  channelBackfillLimits,
  MAX_ANCESTOR_HOPS,
  THREAD_PAGE_LIMIT,
} from './fetch-origin-context.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-origin-'));
const SECRET = 'test-x-proxy-secret-0000111122223333';

function makeStore(messages, { threadPages = {}, channelBefore = [], channelSince = [] } = {}) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const cursors = new Map();
  const channelCalls = [];
  return {
    channelCalls,
    getMessage: async (id) => byId.get(String(id)) ?? null,
    listThreadMessages: async ({ rootId, limit }) => {
      const pages = threadPages[String(rootId)] ?? [];
      const idx = cursors.get(String(rootId)) ?? 0;
      cursors.set(String(rootId), idx + 1);
      const page = pages[idx] ?? [];
      return { messages: page.slice(0, limit) };
    },
    listChannelMessages: async (params) => {
      channelCalls.push(params);
      if (params.before) return { messages: channelBefore };
      if (params.since) return { messages: channelSince };
      return { messages: [] };
    },
  };
}

const chainABCD = [
  { id: 'd4', reply_to_id: 'c3', channel_id: 'ch-1', body: 'leaf answer' },
  { id: 'c3', reply_to_id: 'b2', channel_id: 'ch-1', body: 'third' },
  { id: 'b2', reply_to_id: 'a1', channel_id: 'ch-1', body: 'second' },
  { id: 'a1', reply_to_id: null, channel_id: 'ch-1', body: 'root request' },
];

test('reply chain union keeps every hop without loss or loops', async () => {
  const store = makeStore(chainABCD);
  const target = { id: 'd4', reply_to_id: 'c3', channel_id: 'ch-1', body: 'leaf' };
  const { byId, chain } = await collectOriginContext(target, store);
  for (const id of ['a1', 'b2', 'c3', 'd4']) assert.ok(byId.has(id), `missing ${id}`);
  assert.equal(chain.length, 4);
});

test('ancestor walk stops at the hop cap and tolerates cycles', async () => {
  const loop = [
    { id: 'm1', reply_to_id: 'm2', channel_id: 'ch-1', body: 'one' },
    { id: 'm2', reply_to_id: 'm1', channel_id: 'ch-1', body: 'two' },
  ];
  const store = makeStore(loop);
  const { chain } = await collectReplyChain({ id: 'm1', reply_to_id: 'm2' }, store.getMessage);
  assert.ok(chain.length <= MAX_ANCESTOR_HOPS + 1);
  const ids = chain.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('saturated thread paginates 630+ messages with limit <= 100 and no hasMore field', async () => {
  assert.ok(THREAD_PAGE_LIMIT <= 100);
  const total = 630;
  // ULID-like fixed-width IDs sorted ascending (oldest first) on each page,
  // walking backwards via `before=<oldest_id>` just like portal-messenger.ts.
  const all = Array.from({ length: total }, (_, i) => ({
    id: `01M9${String(i).padStart(6, '0')}`,
    thread_root_id: 'root-t',
    channel_id: 'ch-9',
    body: `msg ${i}`,
  }));
  const seenCalls = [];
  const listThreadMessages = async ({ channelId, rootId, limit, before }) => {
    seenCalls.push({ channelId, rootId, limit, before });
    assert.ok(limit <= 100, `limit must be <= 100, got ${limit}`);
    const eligible = before ? all.filter((m) => m.id < before) : all;
    const slice = eligible.slice(-limit);
    return { root: { id: 'root-t', channel_id: 'ch-9', body: 'root' }, messages: slice };
  };
  const byId = new Map();
  const { pages: drained } = await paginateThread('root-t', listThreadMessages, byId, { channelId: 'ch-9', cutoffId: null });
  assert.equal(byId.size, total + 1); // 630 replies + root
  assert.equal(drained, 7);
  assert.equal(seenCalls[0].before, null);
  assert.equal(seenCalls[1].before, '01M9000530');
  assert.equal(seenCalls[6].before, '01M9000030');
});

test('thread members merge with the reply chain (A,B,C,D plus T)', async () => {
  const target = { id: 'd4', reply_to_id: 'c3', thread_root_id: 'a1', channel_id: 'ch-1', body: 'leaf' };
  const thread = [
    { id: 't-side', thread_root_id: 'a1', channel_id: 'ch-1', body: 'side note' },
    { id: 'd4', thread_root_id: 'a1', channel_id: 'ch-1', body: 'leaf' },
  ];
  const store = makeStore(chainABCD, { threadPages: { a1: [thread] } });
  const { byId, complete } = await collectOriginContext(target, store);
  assert.equal(complete, true);
  for (const id of ['a1', 'b2', 'c3', 'd4', 't-side']) assert.ok(byId.has(id), `missing ${id}`);
});

test('non-thread message reaches channel backfill with ULID cursors even when listThreadMessages exists', async () => {
  const target = { id: '01M9TARGET0000000000000000', channel_id: 'ch-42', body: 'standalone' };
  const store = makeStore([target], {
    channelBefore: [{ id: '01M9OLDER00000000000000000', channel_id: 'ch-42', body: 'older' }],
    channelSince: [{ id: '01M9NEWER00000000000000000', channel_id: 'ch-42', body: 'newer' }],
  });
  const { byId, complete } = await collectOriginContext(target, store);
  assert.equal(complete, true);
  assert.equal(store.channelCalls.length, 2);
  assert.deepEqual(store.channelCalls[0], { channelId: 'ch-42', limit: 10, before: target.id });
  assert.deepEqual(store.channelCalls[1], { channelId: 'ch-42', limit: 10, since: target.id });
  assert.ok(byId.has('01M9OLDER00000000000000000'));
  assert.ok(byId.has('01M9NEWER00000000000000000'));
});

test('channel backfill window honors NAIA_ORIGIN_OLDER_LIMIT / NAIA_ORIGIN_NEWER_LIMIT', async () => {
  const target = { id: '01M9TARGET0000000000000000', channel_id: 'ch-42', body: 'standalone' };
  process.env.NAIA_ORIGIN_OLDER_LIMIT = '5';
  process.env.NAIA_ORIGIN_NEWER_LIMIT = '7';
  try {
    const store = makeStore([target], { channelBefore: [], channelSince: [] });
    await collectOriginContext(target, store);
    assert.deepEqual(store.channelCalls[0], { channelId: 'ch-42', limit: 5, before: target.id });
    assert.deepEqual(store.channelCalls[1], { channelId: 'ch-42', limit: 7, since: target.id });
    assert.deepEqual(channelBackfillLimits(), { older: 5, newer: 7 });
  } finally {
    delete process.env.NAIA_ORIGIN_OLDER_LIMIT;
    delete process.env.NAIA_ORIGIN_NEWER_LIMIT;
  }
  assert.deepEqual(channelBackfillLimits(), { older: 10, newer: 10 });
});

test('bodies over 6KB survive in FULL but are capped in the brief', () => {
  const big = 'x'.repeat(30 * 1024);
  const full = renderOriginFull([{ id: 'big-1', channel_id: 'dm:7', body: big }]);
  assert.ok(Buffer.byteLength(full, 'utf8') > 6 * 1024);
  const brief = renderOriginBrief(full);
  assert.ok(Buffer.byteLength(brief, 'utf8') <= 6144);
  assert.match(brief, /truncated/);
  assert.match(full, /dm:7/);
});

test('ORIGIN.md brief cap honors NAIA_ORIGIN_BRIEF_MAX_BYTES', () => {
  const big = 'y'.repeat(10 * 1024);
  const full = renderOriginFull([{ id: 'big-2', channel_id: 'dm:8', body: big }]);
  process.env.NAIA_ORIGIN_BRIEF_MAX_BYTES = '1024';
  try {
    const dir = tmp();
    const { verified } = writeOriginArtifacts({ outDir: dir, kind: 'ax', messages: [{ id: 'big-2', channel_id: 'dm:8', body: big }] });
    assert.ok(verified.brief_bytes <= 1024);
    assert.match(fs.readFileSync(path.join(dir, 'ORIGIN.md'), 'utf8'), /truncated/);
    assert.ok(!fs.readFileSync(path.join(dir, 'ORIGIN-FULL.md'), 'utf8').includes('[truncated: full context in ORIGIN-FULL.md]'));
  } finally {
    delete process.env.NAIA_ORIGIN_BRIEF_MAX_BYTES;
  }
  const dir2 = tmp();
  const res2 = writeOriginArtifacts({ outDir: dir2, kind: 'ax', messages: [{ id: 'big-2', channel_id: 'dm:8', body: big }] });
  assert.ok(res2.verified.brief_bytes <= 6144);
});

test('internal origins record hashes only; disk artifacts carry zero secrets', () => {
  const dir = tmp();
  const basis = [
    { relpath: 'evidence/a.md', bytes: `plan mentions ${SECRET} inline` },
    { relpath: 'evidence/b.md', bytes: 'clean notes' },
  ];
  const { verified, originSha256 } = writeOriginArtifacts({
    outDir: dir,
    kind: 'internal',
    messages: [{ id: 'i-1', channel_id: 'internal', body: `brief body carries ${SECRET}` }],
    originTarget: { token: SECRET },
    internalBasis: { rawBriefBytes: `raw ${SECRET} bytes`, basisFiles: basis },
    extraSecrets: [SECRET],
  });
  assert.equal(verified.origin_sha256, originSha256);
  assert.equal(verified.brief_raw_sha256.length, 64);
  for (const f of ['ORIGIN.md', 'ORIGIN-FULL.md', '.origin-verified.json']) {
    const body = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!body.includes(SECRET), `${f} leaks a secret`);
    assert.ok(!body.includes('0000111122223333'), `${f} leaks a secret fragment`);
  }
  assert.match(fs.readFileSync(path.join(dir, 'ORIGIN-FULL.md'), 'utf8'), /\[REDACTED\]/);
});

test('AX and Discord origin hashes bind to sanitized ORIGIN-FULL.md bytes', () => {
  for (const kind of ['ax', 'discord']) {
    const dir = tmp();
    const result = writeOriginArtifacts({
      outDir: dir,
      kind,
      messages: [{ id: 'secret-1', channel_id: 'ch', body: 'x-naia-proxy-secret: abcdef123456 api_key=secret987654' }],
    });
    const onDisk = fs.readFileSync(path.join(dir, 'ORIGIN-FULL.md'), 'utf8');
    assert.equal(result.verified.origin_sha256, computeOriginSha256(onDisk));
  }
});

test('HTTP origin transport sends x-ax-agent-token, real thread/channel endpoints, and limit <= 100', async () => {
  const requests = [];
  const transport = createHttpTransport({
    baseUrl: 'https://example.test/api/messenger/',
    token: 'agent-tok-123',
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), headers: options.headers });
      return { ok: true, json: async () => ({ id: 'm1', body: 'ok', messages: [] }) };
    },
  });
  await transport.getMessage('m1');
  await transport.listThreadMessages({ channelId: 'ch-1', rootId: 'r-9', limit: 200, before: '01M9AAA' });
  await transport.listChannelMessages({ channelId: 'ch-1', limit: 200, since: '01M9BBB' });
  await transport.getMe();

  for (const req of requests) {
    assert.equal(req.headers['x-ax-agent-token'], 'agent-tok-123');
    assert.equal(req.headers.authorization, undefined);
  }
  assert.equal(requests[0].url, 'https://example.test/api/messenger/messages/m1');
  assert.equal(requests[1].url, 'https://example.test/api/messenger/channels/ch-1/threads/r-9/messages?limit=100&before=01M9AAA');
  assert.equal(requests[2].url, 'https://example.test/api/messenger/channels/ch-1/messages?limit=100&since=01M9BBB');
  assert.equal(requests[3].url, 'https://example.test/api/messenger/me?min_created_at=0');
});

test('/me?min_created_at=0 seam classifies scoped 404 and floor responses as ORIGIN_AUTH_SCOPE_ERROR (R2-3)', async () => {
  const seenUrls = [];
  let mode = 'scoped_404';
  const server = http.createServer((req, res) => {
    seenUrls.push(req.url);
    if (req.url === '/messages/m-old') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    if (req.url.startsWith('/me')) {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      const hasMinParam = parsed.searchParams.has('min_created_at');
      if (mode === 'scoped_404') {
        if (hasMinParam) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'ORIGIN_AUTH_SCOPE_ERROR' }));
        } else {
          // Legacy unqueried /me omits minCreatedAt for scoped tokens.
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'scoped-agent', kind: 'agent', external: true }));
        }
        return;
      }
      if (mode === 'scoped_floor_200') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'scoped-agent',
          kind: 'agent',
          ...(hasMinParam ? { min_created_at: 1700000000, minCreatedAt: 1700000000 } : {}),
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'unrestricted-agent',
        kind: 'agent',
        ...(hasMinParam ? { min_created_at: null, minCreatedAt: null } : {}),
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const transport = createHttpTransport({
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'tok-r2-3',
    });
    mode = 'scoped_404';
    await assert.rejects(
      fetchTargetMessage('m-old', transport),
      (e) => e?.code === 'ORIGIN_AUTH_SCOPE_ERROR',
    );
    assert.ok(seenUrls.includes('/me?min_created_at=0'), 'must query /me?min_created_at=0');

    mode = 'scoped_floor_200';
    await assert.rejects(
      fetchTargetMessage('m-old', transport),
      (e) => e?.code === 'ORIGIN_AUTH_SCOPE_ERROR',
    );

    mode = 'unrestricted_200';
    await assert.rejects(
      fetchTargetMessage('m-old', transport),
      (e) => e?.code === 'ORIGIN_NOT_FOUND',
    );
  } finally {
    server.close();
  }
});

test('/me 404 invokes classifyMeError and supports both min_created_at and minCreatedAt', async () => {
  assert.equal(classifyMeError({ status: 404, hasUnlimitedScope: false }), 'ORIGIN_AUTH_SCOPE_ERROR');
  assert.equal(classifyMeError({ status: 404, hasUnlimitedScope: true }), 'ORIGIN_NOT_FOUND');
  assert.equal(classifyMeError({ status: 200, hasUnlimitedScope: false }), 'ORIGIN_OK');

  assert.equal(extractMeMinCreatedAt({ minCreatedAt: 1700000000 }), 1700000000);
  assert.equal(extractMeMinCreatedAt({ min_created_at: 1700000000 }), 1700000000);
  assert.equal(extractMeMinCreatedAt({ minCreatedAt: null }), null);
  assert.equal(extractMeMinCreatedAt({ id: 'agent-1' }), null);

  const notFound = async () => { throw Object.assign(new Error('404'), { status: 404 }); };
  await assert.rejects(
    fetchTargetMessage('m-old', { getMessage: notFound, getMe: async () => ({ minCreatedAt: 1700000000 }) }),
    (e) => e?.code === 'ORIGIN_AUTH_SCOPE_ERROR',
  );
  await assert.rejects(
    fetchTargetMessage('m-old', { getMessage: notFound, getMe: async () => ({ min_created_at: 1700000000 }) }),
    (e) => e?.code === 'ORIGIN_AUTH_SCOPE_ERROR',
  );
  await assert.rejects(
    fetchTargetMessage('m-gone', { getMessage: notFound, getMe: async () => ({ id: 'agent', minCreatedAt: null }) }),
    (e) => e?.code === 'ORIGIN_NOT_FOUND',
  );
});

test('CLI handles --kind internal cleanly without crashing on null transport', () => {
  const dir = tmp();
  const outDir = path.join(dir, 'out');
  const briefPath = path.join(dir, 'brief.md');
  const basisPath = path.join(dir, 'basis.md');
  fs.writeFileSync(briefPath, `internal brief password=supersecret999\n`);
  fs.writeFileSync(basisPath, 'basis evidence\n');
  const out = execFileSync(process.execPath, [
    path.join(HERE, 'fetch-origin-context.mjs'),
    '--target', 'self-plan-1',
    '--channel', 'internal',
    '--kind', 'internal',
    '--out-dir', outDir,
    '--brief', briefPath,
    '--basis', basisPath,
  ], { encoding: 'utf8' });
  assert.match(out, /result: done kind=internal messages=1/);
  const full = fs.readFileSync(path.join(outDir, 'ORIGIN-FULL.md'), 'utf8');
  assert.ok(!full.includes('supersecret999'));
  const verified = JSON.parse(fs.readFileSync(path.join(outDir, '.origin-verified.json'), 'utf8'));
  assert.equal(verified.kind, 'internal');
  assert.equal(verified.brief_raw_sha256.length, 64);
  assert.equal(verified.basis_raw_sha256.length, 64);
});

test('CLI --kind ax fetches target via getMessage first and paginates thread via HTTP', async () => {
  const seenHeaders = [];
  const seenUrls = [];
  const server = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    seenUrls.push(req.url);
    if (req.headers['x-ax-agent-token'] !== 'live-tok') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Trusted dashboard required' }));
      return;
    }
    if (req.url === '/messages/01M9TARGET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: '01M9TARGET',
        channel_id: 'ch-7',
        reply_to_id: '01M9PARENT',
        thread_root_id: '01M9PARENT',
        body: 'real fetched target body',
      }));
      return;
    }
    if (req.url === '/messages/01M9PARENT') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: '01M9PARENT',
        channel_id: 'ch-7',
        reply_to_id: null,
        body: 'real ancestor body',
      }));
      return;
    }
    if (req.url.startsWith('/channels/ch-7/threads/01M9PARENT/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        root: { id: '01M9PARENT', channel_id: 'ch-7', body: 'real ancestor body' },
        messages: [{ id: '01M9SIDE', channel_id: 'ch-7', thread_root_id: '01M9PARENT', body: 'side msg' }],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const outDir = path.join(tmp(), 'out');
    const { stdout: out } = await execFileAsync(process.execPath, [
      path.join(HERE, 'fetch-origin-context.mjs'),
      '--target', '01M9TARGET',
      '--channel', 'ch-7',
      '--kind', 'ax',
      '--out-dir', outDir,
    ], {
      encoding: 'utf8',
      env: { ...process.env, NAIA_ORIGIN_API_BASE: '', NAIA_MESSENGER_URL: `http://127.0.0.1:${port}`, NAIA_MESSENGER_TOKEN: 'live-tok' },
    });
    assert.match(out, /result: done kind=ax messages=3/);
    const full = fs.readFileSync(path.join(outDir, 'ORIGIN-FULL.md'), 'utf8');
    assert.match(full, /real fetched target body/);
    assert.match(full, /real ancestor body/);
    assert.match(full, /side msg/);
    assert.ok(seenUrls.some((u) => u.startsWith('/channels/ch-7/threads/01M9PARENT/messages?limit=100')));
    assert.ok(seenHeaders.every((h) => h['x-ax-agent-token'] === 'live-tok' && !h.authorization));
  } finally {
    server.close();
  }
});

test('incomplete history raises ORIGIN_INCOMPLETE_HISTORY after resume budget', async () => {
  const store = { getMessage: async () => null };
  const target = { id: 'ghost', reply_to_id: null, channel_id: 'ch-1', body: 'x' };
  const ok = await collectOriginContext(target, store);
  assert.equal(ok.complete, true);
  const idless = { id: '', channel_id: 'ch-1', body: 'y' };
  const partial = await collectOriginContext(idless, store, { attemptsUsed: 0 });
  assert.equal(partial.complete, false);
  await assert.rejects(
    collectOriginContext(idless, store, { attemptsUsed: 5 }),
    (e) => e?.code === 'ORIGIN_INCOMPLETE_HISTORY',
  );
});
