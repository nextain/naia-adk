#!/usr/bin/env node
/**
 * ext-agent-proxy.mjs — zero-dependency reverse proxy in front of naia-adk messenger.
 *
 * Lets an external containerized agent reach ONLY /api/portal/messenger/* on the
 * loopback server while the proxy itself binds a Tailnet/internal address:
 *
 *   [external agent] --(X-AX-Agent-Token)--> proxy:3142 --(loopback)--> 127.0.0.1:3141
 *
 * Security pipeline (fail-closed, in order):
 *   1. Peer IP / CIDR allowlist check (403)
 *   2. Method allowlist (405)
 *   3. Strict path normalization, traversal + encoding guards (400), messenger-only (404)
 *   4. Mandatory X-AX-Agent-Token (401) before any upstream socket opens
 *   5. Trusted-header stripping (anti-spoofing) + safe-header forwarding
 *   6. Request body size guard (413)
 *   7. SSE / streaming passthrough with bidirectional abort propagation
 *
 * Zero external dependencies: node:http, node:https, node:net, node:url only.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3142;
export const DEFAULT_UPSTREAM = 'http://127.0.0.1:3141';
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024 + 64 * 1024; // MAX_ATTACHMENT_BYTES + 65536
export const PAIRING_MAX_BODY_BYTES = 16 * 1024;
export const MESSENGER_PREFIX = '/api/portal/messenger';
export const EXT_MESSENGER_PREFIX = '/api/ext/messenger';
export const STREAM_PATH = '/api/portal/messenger/stream';
export const PAIRING_PATH_RE = /^\/api\/ext\/pair\/[A-Za-z0-9_-]{32,128}(?:\/(?:claim|token))?$/;

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']);
const WILDCARD_HOSTS = new Set(['', '0.0.0.0', '::', '0:0:0:0:0:0:0:0', '[::]']);
const ENCODED_BAD_RE = /%(?:00|0a|0d|20|23|3f|2e|2f|5c)/i;

// ---------------------------------------------------------------------------
// IP / CIDR allowlist
// ---------------------------------------------------------------------------

function parseIPv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

function expandIPv6(text) {
  // Returns 8 hextets or null. Handles a single "::" compression.
  if (text.includes('::')) {
    if (text.indexOf('::') !== text.lastIndexOf('::')) return null;
    const [head, tail] = text.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 1) return null;
    return [...headParts, ...Array(missing).fill('0'), ...tailParts];
  }
  return text.split(':');
}

function parseIPv6(text) {
  // Map an embedded dotted tail (e.g. ::ffff:192.0.2.1) to two hextets first.
  let addr = text;
  const dotTail = addr.match(/:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotTail) {
    const v4 = parseIPv4(dotTail[1]);
    if (v4 === null) return null;
    addr = `${addr.slice(0, dotTail.index)}:${Number((v4 >> 16n) & 0xffffn).toString(16)}:${Number(v4 & 0xffffn).toString(16)}`;
  }
  const parts = expandIPv6(addr);
  if (!parts || parts.length !== 8) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
    value = (value << 16n) | BigInt(`0x${part}`);
  }
  return value;
}

/**
 * Parse a comma-separated list of IPv4/IPv6 addresses or CIDRs.
 * Plain IPs become /32 (IPv4) or /128 (IPv6). Throws on any malformed entry.
 */
export function parseCidrList(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const out = [];
  for (const piece of text.split(',')) {
    const entry = piece.trim();
    if (!entry) throw new Error(`Invalid CIDR entry: empty value in "${raw}"`);
    const slash = entry.lastIndexOf('/');
    let addrText = entry;
    let bitsText = null;
    if (slash !== -1) {
      addrText = entry.slice(0, slash).trim();
      bitsText = entry.slice(slash + 1).trim();
    }
    const family = net.isIP(addrText);
    if (family === 0) throw new Error(`Invalid CIDR entry: "${entry}" is not an IP address`);
    const maxBits = family === 4 ? 32 : 128;
    const address = family === 4 ? parseIPv4(addrText) : parseIPv6(addrText.toLowerCase());
    if (address === null) throw new Error(`Invalid CIDR entry: "${entry}" is not a valid IPv${family} address`);
    let bits = maxBits;
    if (bitsText !== null) {
      if (!/^\d{1,3}$/.test(bitsText)) throw new Error(`Invalid CIDR entry: "${entry}" has a bad prefix length`);
      bits = Number(bitsText);
      if (bits < 0 || bits > maxBits) throw new Error(`Invalid CIDR entry: "${entry}" prefix out of range`);
    }
    const shift = BigInt(maxBits - bits);
    const network = bits === 0 ? 0n : (address >> shift) << shift;
    out.push({ family, bits, network, source: entry });
  }
  return out;
}

function normalizeRemoteAddress(remoteAddress) {
  const addr = String(remoteAddress ?? '').trim();
  // Node reports IPv4 peers on dual-stack sockets as ::ffff:a.b.c.d.
  const mapped = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return { family: 4, value: parseIPv4(mapped[1]) };
  const family = net.isIP(addr);
  if (family === 4) return { family, value: parseIPv4(addr) };
  if (family === 6) return { family, value: parseIPv6(addr.toLowerCase()) };
  return { family: 0, value: null };
}

/** True when the peer address matches at least one allowlist matcher. */
export function isIpAllowed(remoteAddress, matchers) {
  if (!Array.isArray(matchers) || matchers.length === 0) return false;
  const peer = normalizeRemoteAddress(remoteAddress);
  if (peer.family === 0 || peer.value === null) return false;
  const maxBits = peer.family === 4 ? 32 : 128;
  return matchers.some((m) => {
    if (m.family !== peer.family) return false;
    const shift = BigInt(maxBits - m.bits);
    const peerNet = m.bits === 0 ? 0n : (peer.value >> shift) << shift;
    return peerNet === m.network;
  });
}

// ---------------------------------------------------------------------------
// Strict messenger-only path normalization
// ---------------------------------------------------------------------------

function hasBadDecodedSegments(decodedPath) {
  for (const segment of decodedPath.split('/')) {
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

/**
 * Validate the raw request-target. Returns the normalized upstream target or a
 * fail-closed { ok: false } rejection. Both the raw and the decoded path must
 * stay inside /api/portal/messenger, /api/ext/messenger (rewritten to /api/portal/messenger),
 * or (when enablePairing is true) /api/ext/pair/:secret[/claim|/token].
 */
export function normalizeAndValidatePath(rawUrl, { enablePairing = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) {
    return { ok: false, statusCode: 400, error: 'Bad request target' };
  }
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
  if (
    rawPath.includes('\x00')
    || rawPath.includes('\\')
    || rawPath.includes('//')
    || rawPath.includes('/./')
    || rawPath.includes('/../')
    || rawPath.endsWith('/.')
    || rawPath.endsWith('/..')
    || ENCODED_BAD_RE.test(rawPath)
    || /[\s#\x00-\x1f\x7f]/.test(rawPath)
  ) {
    return { ok: false, statusCode: 400, error: 'Bad request path' };
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, statusCode: 400, error: 'Bad request path encoding' };
  }
  if (
    /[\x00-\x1f\x7f]/.test(decodedPath)
    || decodedPath.includes('\\')
    || decodedPath.includes('//')
    || decodedPath.includes('#')
    || decodedPath.includes('?')
    || /\s/.test(decodedPath)
    || hasBadDecodedSegments(decodedPath)
  ) {
    return { ok: false, statusCode: 400, error: 'Bad request path' };
  }
  if (enablePairing && PAIRING_PATH_RE.test(rawPath) && PAIRING_PATH_RE.test(decodedPath)) {
    return {
      ok: true,
      targetPathAndQuery: rawPath + rawQuery,
      isStream: false,
      isPairing: true,
      pairingAction: rawPath.endsWith('/claim') ? 'claim' : rawPath.endsWith('/token') ? 'token' : 'guide',
    };
  }
  const insidePortal = (p) => p === MESSENGER_PREFIX || p.startsWith(`${MESSENGER_PREFIX}/`);
  if (insidePortal(rawPath) && insidePortal(decodedPath)) {
    return {
      ok: true,
      targetPathAndQuery: rawPath + rawQuery,
      isStream: decodedPath === STREAM_PATH,
    };
  }
  const insideExt = (p) => p === EXT_MESSENGER_PREFIX || p.startsWith(`${EXT_MESSENGER_PREFIX}/`);
  if (insideExt(rawPath) && insideExt(decodedPath)) {
    const rewrittenRaw = MESSENGER_PREFIX + rawPath.slice(EXT_MESSENGER_PREFIX.length);
    const rewrittenDecoded = MESSENGER_PREFIX + decodedPath.slice(EXT_MESSENGER_PREFIX.length);
    return {
      ok: true,
      targetPathAndQuery: rewrittenRaw + rawQuery,
      isStream: rewrittenDecoded === STREAM_PATH,
    };
  }
  return { ok: false, statusCode: 404, error: 'Not found' };
}

// ---------------------------------------------------------------------------
// Header sanitization (anti-spoofing)
// ---------------------------------------------------------------------------

function firstHeaderValue(value) {
  if (Array.isArray(value)) return value.length ? String(value[0]) : undefined;
  if (value === undefined) return undefined;
  return String(value);
}

function getHeaderCI(headers, name) {
  const want = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (String(key).toLowerCase() === want) return value;
  }
  return undefined;
}

const FORWARDED_SAFE_HEADERS = new Set([
  'x-ax-agent-token',
  'content-type',
  'content-length',
  'accept',
  'accept-encoding',
  'last-event-id',
  'user-agent',
]);

const PAIRING_FORWARDED_SAFE_HEADERS = new Set([
  'content-type',
  'content-length',
  'accept',
  'user-agent',
  'referer',
  'x-pairing-claim-secret',
]);

function normalizePeerIpString(raw) {
  const text = String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!text) return undefined;
  const mapped = text.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return mapped ? mapped[1] : text;
}

function extractRightmostValidIp(rawHeader) {
  if (!rawHeader) return undefined;
  const parts = String(rawHeader).split(',');
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const candidate = normalizePeerIpString(parts[i]);
    if (candidate && net.isIP(candidate) !== 0) return candidate;
  }
  return undefined;
}

export function resolveTrustedProxyPeerIp(req, { trustProxyPeerHeader = false, peerIpHeader = '' } = {}) {
  const socketIp = req.socket?.remoteAddress;
  if (!trustProxyPeerHeader) return socketIp;
  const normalizedSocket = normalizePeerIpString(socketIp);
  if (!normalizedSocket || !isLoopbackHostname(normalizedSocket)) {
    return socketIp;
  }
  const explicitHeader = String(peerIpHeader ?? '').trim().toLowerCase();
  if (explicitHeader) {
    const rawVal = firstHeaderValue(getHeaderCI(req.headers, explicitHeader));
    const candidate = explicitHeader === 'x-forwarded-for'
      ? extractRightmostValidIp(rawVal)
      : normalizePeerIpString(rawVal);
    if (candidate && net.isIP(candidate) !== 0) return candidate;
    return socketIp;
  }
  const xff = firstHeaderValue(getHeaderCI(req.headers, 'x-forwarded-for'));
  const fromXff = extractRightmostValidIp(xff);
  if (fromXff) return fromXff;
  const xRealIp = normalizePeerIpString(firstHeaderValue(getHeaderCI(req.headers, 'x-real-ip')));
  if (xRealIp && net.isIP(xRealIp) !== 0) return xRealIp;
  return socketIp;
}

/**
 * Build the upstream header set: strip every trusted/spoofable header, forward
 * only the safe allowlist, and pin Host to the upstream loopback host (so the
 * server's validateHost() accepts the request).
 */
export function sanitizeUpstreamHeaders(
  inHeaders,
  upstreamHost,
  { isStream = false, isPairing = false, peerIp } = {},
) {
  const out = {};
  const allowSet = isPairing ? PAIRING_FORWARDED_SAFE_HEADERS : FORWARDED_SAFE_HEADERS;
  for (const [rawKey, rawValue] of Object.entries(inHeaders ?? {})) {
    const key = rawKey.toLowerCase();
    if (key === 'x-ax-agent-token') continue; // re-added below for non-pairing requests
    if (key.startsWith('x-ax-')) continue;
    if (key.startsWith('x-naia-')) continue;
    if (key === 'x-ext-peer-ip' || key.startsWith('x-ext-proxy-')) continue;
    if (key.startsWith('x-forwarded-') || key === 'forwarded' || key === 'x-real-ip' || key === 'true-client-ip' || key.startsWith('cf-')) continue;
    if (key === 'cookie' || key === 'authorization' || key === 'proxy-authorization') continue;
    if (key === 'upgrade' || key === 'connection' || key === 'keep-alive' || key === 'host') continue;
    if (key === 'accept-encoding' && isStream) continue; // no compression buffering on SSE
    if (!allowSet.has(key)) continue;
    const value = firstHeaderValue(rawValue);
    if (value !== undefined) out[key] = value;
  }
  if (!isPairing) {
    const token = firstHeaderValue(getHeaderCI(inHeaders, 'x-ax-agent-token'));
    if (token !== undefined) out['x-ax-agent-token'] = token;
  } else {
    const normalizedPeer = normalizePeerIpString(peerIp);
    if (normalizedPeer) out['x-ext-peer-ip'] = normalizedPeer;
  }
  out.host = upstreamHost;
  return out;
}

/** Validated single X-AX-Agent-Token value, or null when missing/invalid. */
export function readAgentToken(inHeaders) {
  const token = firstHeaderValue(getHeaderCI(inHeaders, 'x-ax-agent-token'));
  if (typeof token !== 'string' || !token) return null;
  if (token.includes(',') || /[\r\n\x00]/.test(token)) return null;
  return token;
}

// ---------------------------------------------------------------------------
// Proxy server
// ---------------------------------------------------------------------------

export function isWildcardHost(host) {
  return WILDCARD_HOSTS.has(String(host ?? '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1'));
}

export function isLoopbackHostname(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost') return true;
  if (host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return host.split('.').every((b) => Number(b) <= 255);
  }
  return host === '::ffff:127.0.0.1' || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function parsePort(raw, { allowZero = false } = {}) {
  const num = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isInteger(num) || num < (allowZero ? 0 : 1) || num > 65535) {
    throw new Error(`Invalid port: "${raw}" (expected ${allowZero ? '0' : '1'}..65535)`);
  }
  return num;
}

export function parseMaxBodyBytes(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_MAX_BODY_BYTES;
  const num = Number(String(raw).trim());
  if (!Number.isSafeInteger(num) || num <= 0) throw new Error(`Invalid max body bytes: "${raw}"`);
  return num;
}

/**
 * Create the proxy. Throws (fail-closed) on wildcard bind without
 * allowWildcard, non-loopback upstream without allowNonLoopbackUpstream,
 * malformed CIDRs, or bad ports.
 */
export function createProxyServer(options = {}) {
  const host = options.host === undefined ? DEFAULT_HOST : String(options.host).trim();
  if (isWildcardHost(host) && !options.allowWildcard) {
    throw new Error(`Refusing wildcard bind on "${host}" (pass --allow-wildcard to override)`);
  }
  const port = parsePort(options.port ?? DEFAULT_PORT, { allowZero: true });
  const upstreamRaw = String(options.upstream ?? DEFAULT_UPSTREAM).trim();
  let upstreamUrl;
  try {
    upstreamUrl = new URL(upstreamRaw);
  } catch {
    throw new Error(`Invalid upstream URL: "${upstreamRaw}"`);
  }
  if (!['http:', 'https:'].includes(upstreamUrl.protocol) || upstreamUrl.username || upstreamUrl.password) {
    throw new Error(`Invalid upstream URL: "${upstreamRaw}" (http(s) without credentials required)`);
  }
  if (!isLoopbackHostname(upstreamUrl.hostname) && !options.allowNonLoopbackUpstream) {
    throw new Error(`Refusing non-loopback upstream "${upstreamUrl.hostname}" (pass --allow-non-loopback-upstream to override)`);
  }
  const allowCidrs = Array.isArray(options.allowCidrs)
    ? options.allowCidrs
    : parseCidrList(options.allowCidr ?? '');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new Error('Invalid maxBodyBytes');
  const enablePairing = Boolean(options.enablePairing);
  const trustProxyPeerHeader = Boolean(options.trustProxyPeerHeader);
  const peerIpHeader = typeof options.peerIpHeader === 'string' ? options.peerIpHeader.trim().toLowerCase() : '';

  const upstreamRequest = upstreamUrl.protocol === 'https:' ? https.request : http.request;
  const upstreamHost = upstreamUrl.host;

  const sendJson = (res, statusCode, payload) => {
    if (res.headersSent || res.destroyed) return;
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    // 1. Peer IP / CIDR check.
    if (allowCidrs.length > 0 && !isIpAllowed(req.socket?.remoteAddress, allowCidrs)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    // 2. Method check.
    const method = String(req.method ?? '').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    // 3. Strict path normalization.
    const pathResult = normalizeAndValidatePath(req.url, { enablePairing });
    if (!pathResult.ok) {
      sendJson(res, pathResult.statusCode, { error: pathResult.error });
      return;
    }
    // Pairing-specific method restriction: GET for guide/token, POST for claim.
    if (pathResult.isPairing) {
      const expectedMethod = pathResult.pairingAction === 'claim' ? 'POST' : 'GET';
      if (method !== expectedMethod) {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
    }
    // 4. Mandatory agent token before any upstream socket opens (bypassed ONLY for pairing paths).
    if (!pathResult.isPairing) {
      const token = readAgentToken(req.headers);
      if (!token) {
        sendJson(res, 401, { error: 'Missing or invalid agent token' });
        return;
      }
    }
    const peerIp = pathResult.isPairing
      ? resolveTrustedProxyPeerIp(req, { trustProxyPeerHeader, peerIpHeader })
      : req.socket?.remoteAddress;
    const headers = sanitizeUpstreamHeaders(req.headers, upstreamHost, {
      isStream: pathResult.isStream,
      isPairing: pathResult.isPairing,
      peerIp,
    });

    const effectiveMaxBodyBytes = pathResult.isPairing
      ? Math.min(maxBodyBytes, PAIRING_MAX_BODY_BYTES)
      : maxBodyBytes;
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > effectiveMaxBodyBytes) {
      sendJson(res, 413, { error: 'Payload too large' });
      return;
    }

    let responded = false;
    const upstreamReq = upstreamRequest(
      {
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
        path: pathResult.targetPathAndQuery,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        if (responded) {
          upstreamRes.resume();
          return;
        }
        responded = true;
        const outHeaders = { ...upstreamRes.headers };
        delete outHeaders['transfer-encoding'];
        if (pathResult.isStream) {
          outHeaders['cache-control'] = 'no-cache';
          outHeaders['x-accel-buffering'] = 'no';
          if (!outHeaders['content-type']) outHeaders['content-type'] = 'text/event-stream';
        }
        try {
          if (pathResult.isStream) {
            req.setTimeout(0);
            res.setTimeout(0);
            upstreamReq.setTimeout(0);
            res.socket?.setNoDelay?.(true);
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          if (typeof res.flushHeaders === 'function') res.flushHeaders();
        } catch {
          upstreamRes.resume();
          try { upstreamReq.destroy(); } catch {}
          return;
        }
        upstreamRes.on('error', () => {
          try { res.destroy(); } catch {}
        });
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on('error', () => {
      if (!responded) {
        responded = true;
        sendJson(res, 502, { error: 'Bad gateway' });
      } else {
        try { res.destroy(); } catch {}
      }
    });
    // Idle guard for request/response exchanges only: SSE streams live indefinitely
    // (their own timeouts are disabled once the upstream responds).
    if (!pathResult.isStream) {
      upstreamReq.setTimeout(60_000, () => {
        try { upstreamReq.destroy(); } catch {}
        if (!responded) {
          responded = true;
          sendJson(res, 502, { error: 'Bad gateway' });
        }
      });
    }

    // 6. Streamed body size guard.
    let received = 0;
    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > effectiveMaxBodyBytes && !responded) {
        responded = true;
        req.unpipe(upstreamReq); req.resume();
        try { upstreamReq.destroy(); } catch {}
        sendJson(res, 413, { error: 'Payload too large' });
      }
    });
    req.on('error', () => {
      try { upstreamReq.destroy(); } catch {}
    });
    // 7. Bidirectional abort propagation: a gone client must not leave a
    // server SSE stream (and its interval timers) behind.
    const abortUpstream = () => {
      try { upstreamReq.destroy(); } catch {}
    };
    req.on('aborted', abortUpstream);
    res.on('close', () => {
      if (!res.writableEnded) abortUpstream();
    });
    req.pipe(upstreamReq);
  });

  let listeningPort = null;
  return {
    server,
    allowCidrs,
    upstream: upstreamUrl.href,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          listeningPort = server.address()?.port ?? port;
          resolve(listeningPort);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
    address() {
      return { host, port: listeningPort ?? port };
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === '--host') opts.host = next();
    else if (arg === '--port') opts.port = next();
    else if (arg === '--upstream') opts.upstream = next();
    else if (arg === '--allow-cidr') opts.allowCidr = next();
    else if (arg === '--max-body-bytes') opts.maxBodyBytes = Number(next());
    else if (arg === '--allow-wildcard') opts.allowWildcard = true;
    else if (arg === '--allow-non-loopback-upstream') opts.allowNonLoopbackUpstream = true;
    else if (arg === '--enable-pairing') opts.enablePairing = true;
    else if (arg === '--trust-proxy-peer-header') opts.trustProxyPeerHeader = true;
    else if (arg === '--peer-ip-header') opts.peerIpHeader = next();
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  (async () => {
    try {
      const cli = parseCliArgs(process.argv.slice(2));
      if (cli.help) {
        console.log(`Usage: ext-agent-proxy.mjs [--host <bind>] [--port <n>] [--upstream <url>]
       [--allow-cidr <ip/cidr,...>] [--max-body-bytes <n>]
       [--enable-pairing] [--trust-proxy-peer-header] [--peer-ip-header <header>]
       [--allow-wildcard] [--allow-non-loopback-upstream]

Env: EXT_PROXY_BIND_HOST EXT_PROXY_PORT EXT_PROXY_UPSTREAM EXT_PROXY_ALLOW_CIDR
     EXT_PROXY_MAX_BODY_BYTES EXT_PROXY_ENABLE_PAIRING EXT_PROXY_TRUST_PROXY_PEER_HEADER
     EXT_PROXY_PEER_IP_HEADER`);
        process.exit(0);
      }
      const envBool = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
      const proxy = createProxyServer({
        host: cli.host ?? process.env.EXT_PROXY_BIND_HOST ?? DEFAULT_HOST,
        port: cli.port ?? process.env.EXT_PROXY_PORT ?? DEFAULT_PORT,
        upstream: cli.upstream ?? process.env.EXT_PROXY_UPSTREAM ?? DEFAULT_UPSTREAM,
        allowCidr: cli.allowCidr ?? process.env.EXT_PROXY_ALLOW_CIDR ?? '',
        maxBodyBytes: cli.maxBodyBytes ?? (process.env.EXT_PROXY_MAX_BODY_BYTES !== undefined
          ? parseMaxBodyBytes(process.env.EXT_PROXY_MAX_BODY_BYTES)
          : DEFAULT_MAX_BODY_BYTES),
        allowWildcard: cli.allowWildcard ?? false,
        allowNonLoopbackUpstream: cli.allowNonLoopbackUpstream ?? false,
        enablePairing: cli.enablePairing ?? envBool(process.env.EXT_PROXY_ENABLE_PAIRING),
        trustProxyPeerHeader: cli.trustProxyPeerHeader ?? envBool(process.env.EXT_PROXY_TRUST_PROXY_PEER_HEADER),
        peerIpHeader: cli.peerIpHeader ?? process.env.EXT_PROXY_PEER_IP_HEADER ?? '',
      });
      const actualPort = await proxy.listen();
      console.log(`ext-agent-proxy listening on ${proxy.address().host}:${actualPort} -> ${proxy.upstream}`);
    } catch (error) {
      console.error(`ext-agent-proxy: ${error?.message ?? error}`);
      process.exitCode = 1;
    }
  })();
}
