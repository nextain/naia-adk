import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createExternalAgentAdapter,
  createMentionMatcher,
  loadAdapterState,
  saveAdapterState,
  ACK_TXN_PREFIX,
  MAX_SEEN_IDS,
} from './ext-agent-adapter.mjs';

// ---------------------------------------------------------------------------
// Mention matching: canonical id, label, and every alias
// ---------------------------------------------------------------------------

test('createMentionMatcher matches id, label, and aliases with Unicode boundaries', () => {
  const matcher = createMentionMatcher({ roleId: 'ext-bot', label: '봇', aliases: ['bot', 'helper'] });
  assert.deepEqual(matcher.spellings, ['ext-bot', '봇', 'bot', 'helper']);
  assert.equal(matcher.matches('@ext-bot please check'), true);
  assert.equal(matcher.matches('확인 부탁 @봇'), true);
  assert.equal(matcher.matches('@bot handle this'), true);
  assert.equal(matcher.matches('ping @helper!'), true);
  assert.equal(matcher.matches('no mention here'), false);
  assert.equal(matcher.matches('@botnet is different'), false);
  assert.equal(matcher.matches('email bot@example.com'), false);
  assert.equal(matcher.matches('@BOT upper case'), true);
});

test('createMentionMatcher ignores empty and duplicate spellings', () => {
  const matcher = createMentionMatcher({ roleId: 'ext-bot', label: 'ext-bot', aliases: ['EXT-BOT', '', '  '] });
  assert.deepEqual(matcher.spellings, ['ext-bot']);
  assert.equal(matcher.matches('@ext-bot hi'), true);
});

// ---------------------------------------------------------------------------
// Persistent state
// ---------------------------------------------------------------------------

test('adapter state round-trips atomically with mode 0600; corrupt files start fresh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-adapter-state-'));
  try {
    const stateFile = join(dir, 'sub', 'state.json');
    assert.deepEqual(loadAdapterState(stateFile), { cursors: {}, seen: [] });
    saveAdapterState(stateFile, { cursors: { ch1: 'm5' }, seen: ['m4', 'm5'] });
    assert.deepEqual(loadAdapterState(stateFile), { cursors: { ch1: 'm5' }, seen: ['m4', 'm5'] });
    if (process.platform !== 'win32') {
      assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    }
    writeFileSync(stateFile, 'not json{');
    assert.deepEqual(loadAdapterState(stateFile), { cursors: {}, seen: [] });
    // Seen lists are bounded.
    const big = Array.from({ length: MAX_SEEN_IDS + 50 }, (_, i) => `m${i}`);
    saveAdapterState(stateFile, { cursors: {}, seen: big });
    assert.equal(loadAdapterState(stateFile).seen.length, MAX_SEEN_IDS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// pollOnce end-to-end against a stub server
// ---------------------------------------------------------------------------

const jsonResponse = ({ status = 200, body = {} } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: async () => JSON.stringify(body),
  json: async () => body,
});

function stubServer() {
  const calls = { replies: [] };
  const messages = {
    ch1: [
      { id: 'm1', channel_id: 'ch1', author_id: 'owner', author_kind: 'human', body: 'plain update' },
      { id: 'm2', channel_id: 'ch1', author_id: 'owner', author_kind: 'human', body: '@helper please look' },
      { id: 'm3', channel_id: 'ch1', author_id: 'ext-bot', author_kind: 'agent', body: '@helper self note' },
    ],
    ch2: [
      { id: 'm4', channel_id: 'ch2', author_id: 'owner', author_kind: 'human', body: '다른 채널 @봇 확인' },
    ],
  };
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/portal/messenger/me') {
      return jsonResponse({ body: { id: 'ext-bot', kind: 'agent', external: true, allowedChannels: ['ch1', 'ch2'], aliases: ['bot', 'helper'] } });
    }
    if (path === '/api/portal/messenger/roles') {
      return jsonResponse({ body: { roles: [{ id: 'ext-bot', label: '봇', aliases: ['bot', 'helper'] }], assistantRoleId: null } });
    }
    if (path === '/api/portal/messenger/channels') {
      return jsonResponse({ body: [{ id: 'ch1' }, { id: 'ch2' }] });
    }
    const poll = path.match(/^\/api\/portal\/messenger\/channels\/([^/]+)\/messages$/);
    if (poll && (options.method ?? 'GET') === 'GET') {
      const query = new URL(url).searchParams;
      const since = query.get('since');
      const items = (messages[decodeURIComponent(poll[1])] ?? []).filter((m) => !since || m.id > since);
      return jsonResponse({ body: { messages: items } });
    }
    if (poll && options.method === 'POST') {
      const payload = JSON.parse(options.body);
      calls.replies.push({ channel: decodeURIComponent(poll[1]), payload });
      return jsonResponse({ body: { id: 'reply1' } });
    }
    return jsonResponse({ status: 404, body: { error: 'no' } });
  };
  return { calls, fetchImpl };
}

test('pollOnce triggers onMention for id/label/alias mentions, skips self, and acks idempotently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-adapter-poll-'));
  try {
    const { calls, fetchImpl } = stubServer();
    const handled = [];
    const adapter = createExternalAgentAdapter({
      url: 'http://127.0.0.1:3141',
      token: 't',
      stateFile: join(dir, 'state.json'),
      ackBody: 'received',
      fetchImpl,
      logger: { warn: () => {} },
      onMention: async (message, ctx) => {
        handled.push(message.id);
        assert.equal(typeof ctx.reply, 'function');
        assert.equal(typeof ctx.upload, 'function');
        assert.equal(typeof ctx.getMessage, 'function');
        assert.equal(typeof ctx.getApproval, 'function');
        assert.equal(ctx.client, adapter.client);
      },
    });
    const first = await adapter.pollOnce();
    assert.deepEqual(handled, ['m2', 'm4']);
    assert.equal(first.handled, 2);
    assert.deepEqual(first.channels, ['ch1', 'ch2']);
    // Identity merged label + aliases from /roles and /me.
    assert.deepEqual(adapter.identity, {
      roleId: 'ext-bot',
      label: '봇',
      aliases: ['bot', 'helper'],
      allowedChannels: ['ch1', 'ch2'],
    });
    // One deterministic ack per handled mention.
    assert.deepEqual(calls.replies.map((r) => r.payload.txn_id), [`${ACK_TXN_PREFIX}m2`, `${ACK_TXN_PREFIX}m4`]);
    assert.ok(calls.replies.every((r) => r.payload.body === 'received'));
    // Self-authored @helper mention (m3) never triggered onMention.
    assert.ok(!handled.includes('m3'));

    // A second pass (and a fresh adapter on the same state file) retriggers nothing.
    handled.length = 0;
    const second = await adapter.pollOnce();
    assert.equal(second.handled, 0);
    const adapter2 = createExternalAgentAdapter({
      url: 'http://127.0.0.1:3141',
      token: 't',
      stateFile: join(dir, 'state.json'),
      fetchImpl,
      logger: { warn: () => {} },
      onMention: async (message) => { handled.push(message.id); },
    });
    await adapter2.pollOnce();
    assert.deepEqual(handled, []);
    assert.equal(calls.replies.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('adapter without ackBody sends no replies and still advances the cursor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-adapter-noack-'));
  try {
    const { calls, fetchImpl } = stubServer();
    const handled = [];
    const adapter = createExternalAgentAdapter({
      url: 'http://127.0.0.1:3141',
      token: 't',
      stateFile: join(dir, 'state.json'),
      fetchImpl,
      logger: { warn: () => {} },
      onMention: async (message) => { handled.push(message.id); },
    });
    await adapter.pollOnce();
    assert.deepEqual(handled, ['m2', 'm4']);
    assert.equal(calls.replies.length, 0);
    const persisted = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    assert.equal(persisted.cursors.ch1, 'm3');
    assert.equal(persisted.cursors.ch2, 'm4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start() performs catch-up then watches; stop() tears it down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-adapter-live-'));
  const sseBody = () => ({
    getReader: () => {
      let sent = false;
      return {
        async read() {
          if (!sent) {
            sent = true;
            return {
              done: false,
              value: new TextEncoder().encode(
                'id: 3\nevent: message\ndata: {"id":"m2","channel_id":"ch1","author_id":"owner","author_kind":"human","body":"@bot live"}\n\n',
              ),
            };
          }
          await new Promise((r) => setTimeout(r, 50));
          return { done: true, value: undefined };
        },
        async cancel() {},
      };
    },
  });
  const { fetchImpl: baseFetch } = stubServer();
  const handled = [];
  const fetchImpl = async (url, options = {}) => {
    if (new URL(url).pathname === '/api/portal/messenger/stream') {
      return { ok: true, status: 200, headers: { get: () => null }, body: sseBody() };
    }
    return baseFetch(url, options);
  };
  const adapter = createExternalAgentAdapter({
    url: 'http://127.0.0.1:3141',
    token: 't',
    stateFile: join(dir, 'state.json'),
    fetchImpl,
    reconnectMs: 10,
    maxBackoffMs: 20,
    logger: { warn: () => {} },
    onMention: async (message) => { handled.push(message.id); },
  });
  try {
    await adapter.start();
    assert.equal(adapter.running, true);
    const deadline = Date.now() + 5_000;
    while (!handled.includes('m2') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(handled.includes('m2'));
    adapter.stop();
    assert.equal(adapter.running, false);
  } finally {
    adapter.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F13 onMention failure does not persist seen/cursor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-adapter-f13-'));
  try {
    const { fetchImpl } = stubServer();
    const stateFile = join(dir, 'state.json');
    let attempts = 0;
    const failing = createExternalAgentAdapter({
      url: 'http://127.0.0.1:3141',
      token: 't',
      stateFile,
      fetchImpl,
      logger: { warn: () => {} },
      onMention: async () => {
        attempts += 1;
        throw new Error('transient');
      },
    });
    await failing._ensureInit();
    const msg = { id: 'm2', channel_id: 'ch1', author_id: 'owner', author_kind: 'human', body: '@helper please look' };
    await assert.rejects(() => failing._handleMessage(msg), /transient/);
    assert.equal(attempts, 1);
    assert.deepEqual(loadAdapterState(stateFile), { cursors: {}, seen: [] });
    // A retry after the transient failure succeeds and then persists.
    let okCalls = 0;
    const succeeding = createExternalAgentAdapter({
      url: 'http://127.0.0.1:3141',
      token: 't',
      stateFile,
      fetchImpl,
      logger: { warn: () => {} },
      onMention: async () => { okCalls += 1; },
    });
    await succeeding._ensureInit();
    assert.equal(await succeeding._handleMessage(msg), true);
    assert.equal(okCalls, 1);
    assert.deepEqual(loadAdapterState(stateFile).seen, ['m2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
