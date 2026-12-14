import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
const execFileAsync = promisify(execFile);
import {
  loadToken,
  createExtAgentClient,
  watchChannel,
  parseCliArgs,
  parseSseFrame,
  readCursorFile,
  writeCursorFile,
  pairWithInvite,
} from './ext-agent-client.mjs';

// ---------------------------------------------------------------------------
// loadToken
// ---------------------------------------------------------------------------

test('loadToken prefers the env token and rejects group-readable files on POSIX', () => {
  assert.equal(loadToken({ env: { NAIA_MESSENGER_TOKEN: '  env-token ' } }), 'env-token');
  const dir = mkdtempSync(join(tmpdir(), 'ext-client-token-'));
  try {
    const strict = join(dir, 'token');
    writeFileSync(strict, ' file-token\n', { mode: 0o600 });
    assert.equal(loadToken({ env: {}, tokenFile: strict }), 'file-token');
    if (process.platform !== 'win32') {
      const loose = join(dir, 'loose');
      writeFileSync(loose, 'x', { mode: 0o644 });
      chmodSync(loose, 0o644);
      assert.throws(() => loadToken({ env: {}, tokenFile: loose }), /0600/);
    }
    assert.throws(() => loadToken({ env: {} }), /No agent token/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// request retry / idempotency
// ---------------------------------------------------------------------------

function stubFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    const resolved = typeof next === 'function' ? next(calls.length) : next;
    if (resolved instanceof Error) throw resolved;
    return resolved;
  };
  return { calls, fetchImpl };
}

const jsonResponse = ({ status = 200, body = {}, retryAfter } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? retryAfter ?? null : null) },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  json: async () => body,
});

test('post retries 429 (honoring Retry-After) with the same txn_id', async () => {
  const { calls, fetchImpl } = stubFetch([
    jsonResponse({ status: 429, body: { error: 'slow' }, retryAfter: '0' }),
    jsonResponse({ status: 503, body: { error: 'down' } }),
    jsonResponse({ status: 200, body: { id: 'm1' } }),
  ]);
  const client = createExtAgentClient({ url: 'http://127.0.0.1:3141', token: 't', fetchImpl });
  const result = await client.post({ channel: 'ch1', body: 'hello' });
  assert.equal(result.id, 'm1');
  assert.equal(calls.length, 3);
  const txnIds = calls.map((c) => JSON.parse(c.options.body).txn_id);
  assert.ok(txnIds[0]);
  assert.equal(new Set(txnIds).size, 1);
  assert.equal(calls[0].options.headers['X-AX-Agent-Token'], 't');
});

test('request fails fast on 401/403 without retrying', async () => {
  const { calls, fetchImpl } = stubFetch([jsonResponse({ status: 401, body: { error: 'no' } })]);
  const client = createExtAgentClient({ url: 'http://127.0.0.1:3141', token: 't', fetchImpl });
  await assert.rejects(() => client.me(), /401/);
  assert.equal(calls.length, 1);
  const forbidden = stubFetch([jsonResponse({ status: 403, body: {} })]);
  const client2 = createExtAgentClient({ url: 'http://127.0.0.1:3141', token: 't', fetchImpl: forbidden.fetchImpl });
  await assert.rejects(() => client2.channels(), /403/);
  assert.equal(forbidden.calls.length, 1);
});

// ---------------------------------------------------------------------------
// pollMessages / cursor files
// ---------------------------------------------------------------------------

test('pollMessages paginates forward and the cursor file round-trips', async () => {
  const pages = [
    { messages: [{ id: 'm1' }, { id: 'm2' }] },
    { messages: [{ id: 'm3' }] },
  ];
  const { calls, fetchImpl } = stubFetch([async () => jsonResponse({ body: pages.shift() ?? { messages: [] } })]);
  const client = createExtAgentClient({ url: 'http://127.0.0.1:3141', token: 't', fetchImpl });
  const messages = await client.pollMessages('ch1', { limit: 2 });
  assert.deepEqual(messages.map((m) => m.id), ['m1', 'm2', 'm3']);
  assert.ok(calls[1].url.includes('since=m2'));

  const dir = mkdtempSync(join(tmpdir(), 'ext-client-cursor-'));
  try {
    const cursorFile = join(dir, 'cursor');
    assert.equal(readCursorFile(cursorFile), undefined);
    writeCursorFile(cursorFile, 'm3');
    assert.equal(readCursorFile(cursorFile), 'm3');
    assert.equal(readFileSync(cursorFile, 'utf8'), 'm3\n');
    if (process.platform !== 'win32') {
      assert.equal(statSync(cursorFile).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SSE parsing + watchChannel
// ---------------------------------------------------------------------------

test('parseSseFrame splits id/event/data and skips keepalive comments', () => {
  assert.deepEqual(parseSseFrame(': keepalive'), { id: undefined, event: 'message', data: '' });
  assert.deepEqual(parseSseFrame('id: 42\nevent: message\ndata: {"a":1}'), {
    id: '42', event: 'message', data: '{"a":1}',
  });
});

function sseResponse(chunks) {
  const queue = chunks.map((c) => new TextEncoder().encode(c));
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        async read() {
          const value = queue.shift();
          if (value === undefined) return { done: true, value: undefined };
          return { done: false, value };
        },
        async cancel() {},
      }),
    },
  };
}

test('watchChannel delivers SSE messages once and survives a restart via catch-up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-client-watch-'));
  try {
    const cursorFile = join(dir, 'cursor');
    const emitted = [];
    const polled = [{ id: 'm9', channel_id: 'ch1', body: '@ext-agent hi' }];
    const client = {
      baseUrl: 'http://127.0.0.1:3141',
      token: 't',
      pollMessages: async () => polled.splice(0),
      getMessage: async (id) => ({ id, channel_id: 'ch1', body: 'hydrated' }),
    };
    const frames = [
      'id: 7\nevent: message\ndata: {"id":"m9","channel_id":"ch1","body":"@ext-agent hi"}\n\n',
      'id: 8\nevent: message\ndata: {"id":"m9","channel_id":"ch1","body":"@ext-agent hi"}\n\n',
      'id: 9\nevent: message\ndata: {"id":"m10","channel_id":"other","body":"@ext-agent hi"}\n\n',
    ];
    let connects = 0;
    const fetchImpl = async (url, options) => {
      connects += 1;
      assert.ok(String(options.headers['Last-Event-ID'] ?? '') !== '' || connects === 1);
      if (connects === 1) return sseResponse(frames);
      // Second connection: stay silent until aborted.
      return sseResponse([]);
    };
    const controller = new AbortController();
    const seenConnects = new Promise((resolve) => {
      const check = () => (connects >= 2 ? resolve() : setTimeout(check, 10));
      check();
    });
    const watching = watchChannel(client, {
      channelId: 'ch1',
      cursorFile,
      signal: controller.signal,
      output: (line) => emitted.push(JSON.parse(line)),
      fetchImpl,
      reconnectMs: 10,
      maxBackoffMs: 20,
    });
    await seenConnects;
    controller.abort();
    await watching;
    const ids = emitted.map((e) => e.message.id);
    assert.deepEqual(ids, ['m9']);
    assert.equal(readCursorFile(cursorFile), 'm9');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watchChannel exits immediately on 401/403', async () => {
  const client = { baseUrl: 'http://127.0.0.1:1', token: 'bad', pollMessages: async () => [] };
  const fetchImpl = async () => ({ ok: false, status: 401, text: async () => 'no' });
  await assert.rejects(
    () => watchChannel(client, { channelId: 'ch1', fetchImpl }),
    /401/,
  );
});

test('F6 parseCliArgs rejects --token in both forms', () => {
  assert.throws(() => parseCliArgs(['health', '--token', 'secret']), /--token is not allowed/);
  assert.throws(() => parseCliArgs(['health', '--token=secret']), /--token is not allowed/);
});

test('F11 watchChannel aborts cleanly via AbortController', async () => {
  const client = { baseUrl: 'http://127.0.0.1:3141', token: 't', pollMessages: async () => [] };
  let calls = 0;
  const fetchImpl = async (_url, options = {}) => {
    calls += 1;
    assert.ok(options.signal, 'signal is forwarded to fetch');
    const signal = options.signal;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          async read() {
            await new Promise((resolve, reject) => {
              if (signal?.aborted) {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
                return;
              }
              signal?.addEventListener('abort', () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              }, { once: true });
            });
          },
          async cancel() {},
        }),
      },
    };
  };
  const controller = new AbortController();
  const watching = watchChannel(client, {
    channelId: 'ch1',
    signal: controller.signal,
    output: () => {},
    fetchImpl,
    reconnectMs: 10,
    maxBackoffMs: 20,
  });
  await new Promise((r) => setTimeout(r, 30));
  controller.abort();
  await watching;
  assert.ok(calls >= 1);
});

test('pairWithInvite claims, polls 202 -> 200, writes 0600 token file, and CLI never prints token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-pair-cli-'));
  const tokenFile = join(dir, 'secrets', 'agent.token');
  const issuedToken = 'TEST_PLACEHOLDER-super-agent-token-12345-do-not-print';
  let tokenPolls = 0;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/ext/pair/secret123/claim') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'pending', claimSecret: 'claim-sec-999' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/api/ext/pair/secret123/token') {
      assert.equal(req.headers['x-pairing-claim-secret'], 'claim-sec-999');
      tokenPolls += 1;
      if (tokenPolls < 2) {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'pending' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(issuedToken);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const inviteUrl = `http://127.0.0.1:${port}/api/ext/pair/secret123`;

  try {
    const cliPath = fileURLToPath(new URL('./ext-agent-client.mjs', import.meta.url));
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, 'pair', '--invite-url', inviteUrl, '--token-file', tokenFile, '--name', 'CLI Bot', '--poll-interval-ms', '50', '--timeout-ms', '5000'],
      { encoding: 'utf8' },
    );
    // Token MUST NEVER appear in stdout or stderr
    assert.ok(!stdout.includes(issuedToken), 'stdout must never contain plaintext token');
    assert.ok(!stderr.includes(issuedToken), 'stderr must never contain plaintext token');
    const summary = JSON.parse(stdout.trim());
    assert.equal(summary.ok, true);
    assert.equal(summary.tokenFile, tokenFile);
    assert.equal(summary.polls, 2);

    // Token file exists with mode 0600 and exact token content
    if (process.platform !== 'win32') {
      assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    }
    assert.equal(loadToken({ env: {}, tokenFile }), issuedToken);

    // Fails cleanly on 410 Gone
    const goneFetch = async (url) => {
      if (String(url).endsWith('/claim')) {
        return { ok: true, status: 200, json: async () => ({ claimSecret: 'c1' }) };
      }
      return { ok: false, status: 410, text: async () => 'gone' };
    };
    await assert.rejects(
      () => pairWithInvite({ inviteUrl, tokenFile, fetchImpl: goneFetch, pollIntervalMs: 10 }),
      /410/,
    );
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H2 pairWithInvite retries on 429 without losing claimSecret and honors NAIA_PAIR_URL env', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-pair-429-'));
  const tokenFile = join(dir, 'token');
  const issuedToken = 'TEST_PLACEHOLDER-tok-after-429-retry-0001';
  let tokenAttempts = 0;

  const mockFetch = async (url, init) => {
    if (String(url).endsWith('/claim')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ claimSecret: 'claim-keep-me', pollIntervalMs: 50 }),
      };
    }
    assert.equal(init.headers['X-Pairing-Claim-Secret'], 'claim-keep-me');
    tokenAttempts += 1;
    if (tokenAttempts === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0' : null) },
        text: async () => 'Too many requests',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/plain; charset=utf-8' },
      text: async () => issuedToken,
    };
  };

  try {
    const res = await pairWithInvite({
      inviteUrl: 'https://ext.example.test/api/ext/pair/secret429',
      tokenFile,
      fetchImpl: mockFetch,
      timeoutMs: 5000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.polls, 2);
    assert.equal(loadToken({ env: {}, tokenFile }), issuedToken);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M4 createExtAgentClient preserves /api/ext/messenger prefix and exposes matching streamUrl', async () => {
  const seenUrls = [];
  const fetchImpl = async (url) => {
    seenUrls.push(String(url));
    if (String(url).endsWith('/stream')) {
      return {
        ok: false,
        status: 403,
        text: async () => 'stop',
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: 'muse-ext', kind: 'agent' }),
    };
  };

  const client = createExtAgentClient({
    url: 'https://ext.example.test/api/ext/messenger/',
    token: 'tok-ext',
    fetchImpl,
  });
  assert.equal(client.streamUrl, 'https://ext.example.test/api/ext/messenger/stream');
  await client.me();
  assert.equal(seenUrls[0], 'https://ext.example.test/api/ext/messenger/me');

  await assert.rejects(
    () => watchChannel(client, { channelId: 'dev', fetchImpl }),
    /403/,
  );
  assert.equal(seenUrls[1], 'https://ext.example.test/api/ext/messenger/stream');
});
