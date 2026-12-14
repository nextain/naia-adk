import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  parseCidrList,
  isIpAllowed,
  normalizeAndValidatePath,
  sanitizeUpstreamHeaders,
  readAgentToken,
  createProxyServer,
  resolveTrustedProxyPeerIp,
  DEFAULT_MAX_BODY_BYTES,
} from './ext-agent-proxy.mjs';

// ---------------------------------------------------------------------------
// parseCidrList / isIpAllowed
// ---------------------------------------------------------------------------

test('parseCidrList accepts IPv4/IPv6 IPs and CIDRs, rejects malformed entries', () => {
  assert.deepEqual(parseCidrList(''), []);
  assert.deepEqual(parseCidrList('   '), []);
  const [v4] = parseCidrList('100.64.0.10');
  assert.equal(v4.family, 4);
  assert.equal(v4.bits, 32);
  const [range] = parseCidrList('100.64.0.0/10');
  assert.equal(range.family, 4);
  assert.equal(range.bits, 10);
  const [v6] = parseCidrList('2001:db8::1/128');
  assert.equal(v6.family, 6);
  assert.equal(v6.bits, 128);
  const [plainV6] = parseCidrList('::1');
  assert.equal(plainV6.family, 6);
  assert.equal(plainV6.bits, 128);
  assert.throws(() => parseCidrList('not-an-ip'), /Invalid CIDR entry/);
  assert.throws(() => parseCidrList('100.64.0.1/33'), /prefix out of range/);
  assert.throws(() => parseCidrList('100.64.0.1/-1'), /bad prefix/);
  assert.throws(() => parseCidrList('100.64.0.1/'), /bad prefix/);
  assert.throws(() => parseCidrList('1.2.3.4.5'), /not an IP address/);
  assert.throws(() => parseCidrList('100.64.0.1,,'), /empty value/);
  assert.throws(() => parseCidrList('2001:db8:::1'), /not an IP address/);
});

test('isIpAllowed matches CIDR ranges and normalizes ::ffff: IPv4 peers', () => {
  const matchers = parseCidrList('100.64.0.0/10,127.0.0.1/32,::1/128');
  assert.equal(isIpAllowed('100.64.0.10', matchers), true);
  assert.equal(isIpAllowed('100.127.255.255', matchers), true);
  assert.equal(isIpAllowed('100.128.0.1', matchers), false);
  assert.equal(isIpAllowed('127.0.0.1', matchers), true);
  assert.equal(isIpAllowed('::ffff:127.0.0.1', matchers), true);
  assert.equal(isIpAllowed('::1', matchers), true);
  assert.equal(isIpAllowed('192.0.2.5', matchers), false);
  assert.equal(isIpAllowed('garbage', matchers), false);
  assert.equal(isIpAllowed('127.0.0.1', []), false);
});

// ---------------------------------------------------------------------------
// normalizeAndValidatePath
// ---------------------------------------------------------------------------

test('normalizeAndValidatePath allows messenger paths and detects the stream', () => {
  assert.deepEqual(normalizeAndValidatePath('/api/portal/messenger'), {
    ok: true, targetPathAndQuery: '/api/portal/messenger', isStream: false,
  });
  assert.deepEqual(normalizeAndValidatePath('/api/portal/messenger/channels?limit=5'), {
    ok: true, targetPathAndQuery: '/api/portal/messenger/channels?limit=5', isStream: false,
  });
  const stream = normalizeAndValidatePath('/api/portal/messenger/stream');
  assert.equal(stream.ok, true);
  assert.equal(stream.isStream, true);
});

test('normalizeAndValidatePath rejects traversal, encodings, and non-messenger paths', () => {
  for (const bad of [
    'http://x/api/portal/messenger',
    '/api/portal/messenger/../docs',
    '/api/portal/messenger/./channels',
    '/api/portal/messenger/channels/..',
    '/api/portal/messenger//channels',
    '/api/portal/messenger/%2e%2e/docs',
    '/api/portal/messenger/%2Fchannels',
    '/api/portal/messenger/%5cchannels',
    '/api/portal/messenger/%00',
    '/api/portal/messenger/%zz',
  ]) {
    const result = normalizeAndValidatePath(bad);
    assert.equal(result.ok, false, bad);
    assert.equal(result.statusCode, 400, bad);
  }
  for (const outside of ['/api/portal/docs', '/api/portal/notes/1', '/', '/other']) {
    const result = normalizeAndValidatePath(outside);
    assert.equal(result.ok, false, outside);
    assert.equal(result.statusCode, 404, outside);
  }
});

// ---------------------------------------------------------------------------
// sanitizeUpstreamHeaders / readAgentToken
// ---------------------------------------------------------------------------

test('sanitizeUpstreamHeaders strips spoofable headers and pins host', () => {
  const out = sanitizeUpstreamHeaders({
    'x-ax-agent-token': 'tok',
    'x-ax-user': 'mallory',
    'x-ax-account-key': 'mallory',
    'x-ax-post-guard': 'off',
    'x-naia-proxy-secret': 's',
    'x-naia-gate-verified': '1',
    'x-naia-peer': '1.2.3.4',
    'x-forwarded-for': '9.9.9.9',
    forwarded: 'for=9.9.9.9',
    'x-real-ip': '9.9.9.9',
    'cf-ray': 'abc',
    cookie: 'a=b',
    authorization: 'Bearer x',
    host: 'evil.example',
    'content-type': 'application/json',
    'content-length': '12',
    accept: 'application/json',
    'user-agent': 'ext-agent/1.0',
    'accept-encoding': 'gzip',
    'x-custom': 'drop-me',
  }, '127.0.0.1:3141', { isStream: false });
  assert.deepEqual(out, {
    'content-type': 'application/json',
    'content-length': '12',
    accept: 'application/json',
    'user-agent': 'ext-agent/1.0',
    'accept-encoding': 'gzip',
    'x-ax-agent-token': 'tok',
    host: '127.0.0.1:3141',
  });
});

test('sanitizeUpstreamHeaders drops accept-encoding on the stream', () => {
  const out = sanitizeUpstreamHeaders({ 'accept-encoding': 'gzip' }, 'h', { isStream: true });
  assert.equal('accept-encoding' in out, false);
  assert.equal(out.host, 'h');
});

test('readAgentToken rejects missing, empty, and multi-value tokens', () => {
  assert.equal(readAgentToken({}), null);
  assert.equal(readAgentToken({ 'x-ax-agent-token': '' }), null);
  assert.equal(readAgentToken({ 'x-ax-agent-token': 'a,b' }), null);
  assert.equal(readAgentToken({ 'x-ax-agent-token': 'a\rb' }), null);
  assert.equal(readAgentToken({ 'x-ax-agent-token': 'sekret' }), 'sekret');
});

// ---------------------------------------------------------------------------
// createProxyServer integration
// ---------------------------------------------------------------------------

function startUpstream(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function proxyRequest(port, { method = 'GET', path = '/api/portal/messenger/channels', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('proxy forwards messenger requests, strips spoof headers, and pins host', async () => {
  const seen = [];
  const { server: upstream, port: upstreamPort } = await startUpstream((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxy = createProxyServer({ host: '127.0.0.1', port: 0, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await proxy.listen();
  try {
    const res = await proxyRequest(port, {
      headers: {
        'x-ax-agent-token': 'tok',
        'x-ax-user': 'mallory',
        'x-naia-gate-verified': '1',
        cookie: 'a=b',
        host: 'evil.example',
      },
    });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/api/portal/messenger/channels');
    assert.equal(seen[0].headers['x-ax-agent-token'], 'tok');
    assert.equal(seen[0].headers['x-ax-user'], undefined);
    assert.equal(seen[0].headers['x-naia-gate-verified'], undefined);
    assert.equal(seen[0].headers.cookie, undefined);
    assert.equal(seen[0].headers.host, `127.0.0.1:${upstreamPort}`);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('proxy rejects missing token (401), outside paths (404), bad methods (405)', async () => {
  const { server: upstream, port: upstreamPort } = await startUpstream((_req, res) => {
    res.writeHead(200);
    res.end('upstream');
  });
  const proxy = createProxyServer({ host: '127.0.0.1', port: 0, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await proxy.listen();
  try {
    assert.equal((await proxyRequest(port)).status, 401);
    const ok = await proxyRequest(port, { headers: { 'x-ax-agent-token': 't' } });
    assert.equal(ok.status, 200);
    assert.equal((await proxyRequest(port, { path: '/api/portal/docs', headers: { 'x-ax-agent-token': 't' } })).status, 404);
    assert.equal((await proxyRequest(port, { path: '/api/portal/messenger/../x', headers: { 'x-ax-agent-token': 't' } })).status, 400);
    assert.equal((await proxyRequest(port, { method: 'TRACE', headers: { 'x-ax-agent-token': 't' } })).status, 405);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('proxy enforces CIDR allowlist (403) and body size guard (413)', async () => {
  const { server: upstream, port: upstreamPort } = await startUpstream((_req, res) => {
    res.writeHead(200);
    res.end('upstream');
  });
  const denyAll = createProxyServer({
    host: '127.0.0.1', port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, allowCidr: '100.64.0.0/10',
  });
  const denyPort = await denyAll.listen();
  try {
    const res = await proxyRequest(denyPort, { headers: { 'x-ax-agent-token': 't' } });
    assert.equal(res.status, 403);
  } finally {
    await denyAll.close();
  }
  const tiny = createProxyServer({
    host: '127.0.0.1', port: 0, upstream: `http://127.0.0.1:${upstreamPort}`, maxBodyBytes: 8,
  });
  const tinyPort = await tiny.listen();
  try {
    const res = await proxyRequest(tinyPort, {
      method: 'POST',
      path: '/api/portal/messenger/channels/x/messages',
      headers: { 'x-ax-agent-token': 't', 'content-type': 'text/plain', 'content-length': '64' },
      body: 'x'.repeat(64),
    });
    assert.equal(res.status, 413);
  } finally {
    await tiny.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('proxy refuses wildcard bind and non-loopback upstream without explicit flags', () => {
  assert.throws(() => createProxyServer({ host: '0.0.0.0' }), /wildcard/);
  assert.throws(() => createProxyServer({ host: '::' }), /wildcard/);
  assert.throws(() => createProxyServer({ upstream: 'http://203.0.113.9:3141' }), /non-loopback/);
  assert.throws(() => createProxyServer({ upstream: 'ftp://127.0.0.1/x' }), /Invalid upstream/);
  assert.throws(() => createProxyServer({ upstream: 'http://user@127.0.0.1/' }), /Invalid upstream/);
  assert.throws(() => createProxyServer({ allowCidr: 'bogus' }), /Invalid CIDR/);
  // Explicit opt-ins start fine on loopback with an ephemeral port.
  const proxy = createProxyServer({
    host: '0.0.0.0', port: 0, upstream: 'http://203.0.113.9:1',
    allowWildcard: true, allowNonLoopbackUpstream: true,
  });
  assert.ok(proxy.server);
  assert.equal(DEFAULT_MAX_BODY_BYTES, 25 * 1024 * 1024 + 64 * 1024);
});

// ---------------------------------------------------------------------------
// Fix Round 1 regression tests (F1, F7, F10)
// ---------------------------------------------------------------------------

test('F1 preserves percent-encoded UTF-8 channel IDs and rejects encoded ?/#', () => {
  const utf8 = normalizeAndValidatePath('/api/portal/messenger/channels/%EC%97%85%EB%AC%B4-%EC%9A%94%EC%B2%AD/messages');
  assert.equal(utf8.ok, true);
  assert.equal(utf8.targetPathAndQuery, '/api/portal/messenger/channels/%EC%97%85%EB%AC%B4-%EC%9A%94%EC%B2%AD/messages');
  for (const bad of [
    '/api/portal/messenger/channels/a%3Fb',
    '/api/portal/messenger/channels/a%23b',
    '/api/portal/messenger/channels/a%20b',
    '/api/portal/messenger/channels/a%00b',
    '/api/portal/messenger/channels/a%0Ab',
    '/api/portal/messenger/channels/a%0Db',
    '/api/portal/messenger/channels/a b',
    '/api/portal/messenger/channels/a#b',
  ]) {
    const result = normalizeAndValidatePath(bad);
    assert.equal(result.ok, false, bad);
    assert.equal(result.statusCode, 400, bad);
  }
});

test('F7 reads X-AX-Agent-Token case-insensitively', () => {
  assert.equal(readAgentToken({ 'X-AX-Agent-Token': 'sekret' }), 'sekret');
  assert.equal(readAgentToken({ 'X-Ax-Agent-Token': 'sekret' }), 'sekret');
  const out = sanitizeUpstreamHeaders({ 'X-AX-Agent-Token': 'tok', 'Content-Type': 'application/json' }, 'h', { isStream: false });
  assert.equal(out['x-ax-agent-token'], 'tok');
  assert.equal(out['content-type'], 'application/json');
});

test('F10 empty host throws fail-closed instead of falling back to loopback', () => {
  assert.throws(() => createProxyServer({ host: '' }), /wildcard/);
});

// ---------------------------------------------------------------------------
// WPS Pairing (--enable-pairing) & /api/ext/messenger/* prefix rewrite
// ---------------------------------------------------------------------------

test('pairing paths are blocked (404) by default and allowed when enablePairing=true', async () => {
  const secret = 'a'.repeat(43);
  assert.equal(normalizeAndValidatePath(`/api/ext/pair/${secret}`).ok, false);
  assert.equal(normalizeAndValidatePath(`/api/ext/pair/${secret}`, { enablePairing: true }).ok, true);
  assert.equal(normalizeAndValidatePath(`/api/ext/pair/${secret}/claim`, { enablePairing: true }).ok, true);
  assert.equal(normalizeAndValidatePath(`/api/ext/pair/${secret}/token`, { enablePairing: true }).ok, true);
  // Traversal under /api/ext/pair is still rejected with 400
  assert.equal(normalizeAndValidatePath('/api/ext/pair/../portal/decisions', { enablePairing: true }).statusCode, 400);

  // /api/ext/messenger/* rewrites to /api/portal/messenger/*
  const rewritten = normalizeAndValidatePath('/api/ext/messenger/channels/dev/messages?limit=10');
  assert.deepEqual(rewritten, {
    ok: true,
    targetPathAndQuery: '/api/portal/messenger/channels/dev/messages?limit=10',
    isStream: false,
  });
  const rewrittenStream = normalizeAndValidatePath('/api/ext/messenger/stream');
  assert.deepEqual(rewrittenStream, {
    ok: true,
    targetPathAndQuery: '/api/portal/messenger/stream',
    isStream: true,
  });
});

test('proxy with enablePairing forwards pairing without token, strips spoofed x-ext-peer-ip, and rewrites /api/ext/messenger', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const proxy = createProxyServer({
    host: '127.0.0.1',
    port: 0,
    upstream: `http://127.0.0.1:${upPort}`,
    enablePairing: true,
  });
  const proxyPort = await proxy.listen();
  const base = `http://127.0.0.1:${proxyPort}`;
  const secret = 'B'.repeat(43);

  try {
    // 1. Pairing POST /claim succeeds without X-AX-Agent-Token, strips spoofed x-ext-peer-ip, injects real peer IP
    const claimRes = await fetch(`${base}/api/ext/pair/${secret}/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ext-peer-ip': '198.51.100.99',
        'x-naia-gate-verified': '1',
        'user-agent': 'TestPairingClient/1.0',
        referer: 'https://client.example.test/pair',
      },
      body: JSON.stringify({ claimedName: 'TestBot' }),
    });
    assert.equal(claimRes.status, 200);
    assert.equal(seen[0].url, `/api/ext/pair/${secret}/claim`);
    assert.equal(seen[0].headers['x-ext-peer-ip'], '127.0.0.1');
    assert.equal(seen[0].headers['x-naia-gate-verified'], undefined);
    assert.equal(seen[0].headers['user-agent'], 'TestPairingClient/1.0');
    assert.equal(seen[0].headers.referer, 'https://client.example.test/pair');

    // 2. Pairing GET /token forwards x-pairing-claim-secret
    const tokenRes = await fetch(`${base}/api/ext/pair/${secret}/token`, {
      method: 'GET',
      headers: { 'x-pairing-claim-secret': 'C'.repeat(43) },
    });
    assert.equal(tokenRes.status, 200);
    assert.equal(seen[1].headers['x-pairing-claim-secret'], 'C'.repeat(43));

    // 3. Disallowed method on pairing returns 405
    const badMethod = await fetch(`${base}/api/ext/pair/${secret}`, { method: 'DELETE' });
    assert.equal(badMethod.status, 405);

    // 4. Oversized pairing claim body (>16 KiB) returns 413
    const tooBig = await fetch(`${base}/api/ext/pair/${secret}/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(20 * 1024) }),
    });
    assert.equal(tooBig.status, 413);

    // 5. /api/ext/messenger/* still requires X-AX-Agent-Token (401 without) and rewrites prefix upstream
    const noTok = await fetch(`${base}/api/ext/messenger/me`);
    assert.equal(noTok.status, 401);

    const withTok = await fetch(`${base}/api/ext/messenger/me`, {
      headers: { 'x-ax-agent-token': 'valid-tok', 'x-ext-peer-ip': '198.51.100.77' },
    });
    assert.equal(withTok.status, 200);
    assert.equal(seen[2].url, '/api/portal/messenger/me');
    assert.equal(seen[2].headers['x-ax-agent-token'], 'valid-tok');
    assert.equal(seen[2].headers['x-ext-peer-ip'], undefined);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('H4 proxy peer IP header trust: loopback-only, rightmost XFF, CF-Connecting-IP opt-in only', async () => {
  // Non-loopback TCP peer must NEVER trust forwarded headers
  assert.equal(
    resolveTrustedProxyPeerIp(
      {
        socket: { remoteAddress: '203.0.113.5' },
        headers: { 'x-forwarded-for': '198.51.100.1', 'cf-connecting-ip': '198.51.100.2' },
      },
      { trustProxyPeerHeader: true, peerIpHeader: 'cf-connecting-ip' },
    ),
    '203.0.113.5',
  );

  // Default trustProxyPeerHeader without explicit peerIpHeader ignores spoofed CF-Connecting-IP
  // and reads the RIGHTMOST valid IP from X-Forwarded-For
  assert.equal(
    resolveTrustedProxyPeerIp(
      {
        socket: { remoteAddress: '127.0.0.1' },
        headers: {
          'cf-connecting-ip': '198.51.100.99',
          'x-forwarded-for': '198.51.100.1, 203.0.113.77',
        },
      },
      { trustProxyPeerHeader: true },
    ),
    '203.0.113.77',
  );

  // Explicit peerIpHeader=cf-connecting-ip honors CF-Connecting-IP on loopback
  assert.equal(
    resolveTrustedProxyPeerIp(
      {
        socket: { remoteAddress: '::ffff:127.0.0.1' },
        headers: {
          'cf-connecting-ip': '198.51.100.42',
          'x-forwarded-for': '198.51.100.1, 203.0.113.77',
        },
      },
      { trustProxyPeerHeader: true, peerIpHeader: 'cf-connecting-ip' },
    ),
    '198.51.100.42',
  );

  // End-to-end proxy test: spoofed CF-Connecting-IP ignored, rightmost XFF forwarded
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const proxy = createProxyServer({
    host: '127.0.0.1',
    port: 0,
    upstream: `http://127.0.0.1:${upPort}`,
    enablePairing: true,
    trustProxyPeerHeader: true,
  });
  const proxyPort = await proxy.listen();
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/api/ext/pair/${'D'.repeat(43)}`, {
      headers: {
        'cf-connecting-ip': '198.51.100.99',
        'x-forwarded-for': '198.51.100.1, 203.0.113.88',
      },
    });
    assert.equal(res.status, 200);
    assert.equal(seen[0].headers['x-ext-peer-ip'], '203.0.113.88');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});
