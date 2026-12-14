import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import crypto from 'node:crypto';
import { hashToken, updateTokens } from './issue-agent-token.mjs';

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

test('F2 rotate keeps the exact scope object on the new hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-rotate-'));
  try {
    const file = join(dir, 'tokens.json');
    const scope = {
      role: 'ext-agent',
      allowedChannels: ['scoped-ch'],
      minCreatedAt: 123,
      external: true,
      rateLimitPerMin: 60,
    };
    const seedDigest = hash('seed-token');
    writeFileSync(file, JSON.stringify({ [seedDigest]: scope }));
    const rotated = updateTokens(file, 'rotate', 'ext-agent');
    assert.ok(rotated);
    assert.notEqual(hashToken(rotated), seedDigest);
    const next = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(next, { [hashToken(rotated)]: scope });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F2 rotate fails closed on conflicting scopes for the same role', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-rotate-conflict-'));
  try {
    const file = join(dir, 'tokens.json');
    writeFileSync(file, JSON.stringify({
      [hash('a-token')]: { role: 'ext-agent', allowedChannels: ['ch1'], external: true },
      [hash('b-token')]: { role: 'ext-agent', allowedChannels: ['ch2'], external: true },
    }));
    assert.throws(() => updateTokens(file, 'rotate', 'ext-agent'), /서로 다른 스코프/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
