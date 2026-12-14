import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeOriginSha256 } from './pipeline-core.mjs';

import {
  collectReplyChain,
  collectOriginContext,
  paginateThread,
  renderOriginFull,
  renderOriginBrief,
  classifyMeError,
  writeOriginArtifacts,
  createHttpTransport,
  MAX_ANCESTOR_HOPS,
} from './fetch-origin-context.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pipe-origin-'));
const SECRET = 'test-x-proxy-secret-0000111122223333';

function makeStore(messages, { threadPages = {} } = {}) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const cursors = new Map();
  return {
    getMessage: async (id) => byId.get(String(id)) ?? null,
    listThreadMessages: async ({ rootId, limit }) => {
      const pages = threadPages[String(rootId)] ?? [];
      const idx = cursors.get(String(rootId)) ?? 0;
      cursors.set(String(rootId), idx + 1);
      const page = pages[idx] ?? [];
      return { messages: page.slice(0, limit), hasMore: idx + 1 < pages.length };
    },
    listChannelMessages: async () => ({ messages: [] }),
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

test('saturated thread paginates 630+ messages via cursors to a cutoff', async () => {
  const total = 630;
  const pages = [];
  for (let start = 0; start < total; start += 200) {
    const page = [];
    for (let i = start; i < Math.min(start + 200, total); i += 1) {
      page.push({ id: `t-${i}`, thread_root_id: 'root-t', channel_id: 'ch-9', body: `msg ${i}` });
    }
    pages.push(page);
  }
  const store = makeStore([], { threadPages: { 'root-t': pages } });
  const byId = new Map();
  const { pages: drained } = await paginateThread('root-t', store.listThreadMessages, byId, { cutoffId: null });
  assert.equal(byId.size, total);
  assert.ok(drained >= 4);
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

test('bodies over 20KB survive in FULL but are capped in the brief', () => {
  const big = `x`.repeat(30 * 1024);
  const full = renderOriginFull([{ id: 'big-1', channel_id: 'dm:7', body: big }]);
  assert.ok(Buffer.byteLength(full, 'utf8') > 20 * 1024);
  const brief = renderOriginBrief(full);
  assert.ok(Buffer.byteLength(brief, 'utf8') <= 20 * 1024);
  assert.match(brief, /truncated/);
  // DM channels are preserved verbatim.
  assert.match(full, /dm:7/);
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

test('HTTP origin transport calls configured endpoint with bearer token', async () => {
  let seen;
  const transport = createHttpTransport({
    baseUrl: 'https://example.test/api/',
    token: 'test-token',
    fetchImpl: async (url, options) => {
      seen = { url: String(url), headers: options.headers };
      return { ok: true, json: async () => ({ id: 'm1', body: 'ok' }) };
    },
  });
  assert.deepEqual(await transport.getMessage('m1'), { id: 'm1', body: 'ok' });
  assert.equal(seen.url, 'https://example.test/api/messages/m1');
  assert.equal(seen.headers.authorization, 'Bearer test-token');
});

test('/me 404 falls back by scope: restricted vs genuinely missing', () => {
  assert.equal(classifyMeError({ status: 404, hasUnlimitedScope: false }), 'ORIGIN_AUTH_SCOPE_ERROR');
  assert.equal(classifyMeError({ status: 404, hasUnlimitedScope: true }), 'ORIGIN_NOT_FOUND');
  assert.equal(classifyMeError({ status: 200, hasUnlimitedScope: false }), 'ORIGIN_OK');
});

test('incomplete history raises ORIGIN_INCOMPLETE_HISTORY after resume budget', async () => {
  const store = { getMessage: async () => null };
  const target = { id: 'ghost', reply_to_id: null, channel_id: 'ch-1', body: 'x' };
  const ok = await collectOriginContext(target, store);
  assert.equal(ok.complete, true);
  // An id-less target can never join the map: resume, then raise.
  const idless = { id: '', channel_id: 'ch-1', body: 'y' };
  const partial = await collectOriginContext(idless, store, { attemptsUsed: 0 });
  assert.equal(partial.complete, false);
  await assert.rejects(
    collectOriginContext(idless, store, { attemptsUsed: 5 }),
    (e) => e?.code === 'ORIGIN_INCOMPLETE_HISTORY',
  );
});
