import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withReclaimGuardForPath } from './relay-session-run.mjs';

test('P0-3 R9-H2: 0-byte stale .session-reclaim.lock is automatically reclaimed after grace period', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-reclaim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, '.session-reclaim.lock');
  await writeFile(lockPath, '');
  const staleSec = (Date.now() - 120_000) / 1000;
  await utimes(lockPath, staleSec, staleSec);

  let ran = false;
  const result = await withReclaimGuardForPath(lockPath, async () => {
    ran = true;
    const content = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(content);
    assert.equal(parsed.pid, process.pid);
    return 'reclaimed';
  }, { orphanGraceMs: 5_000 });

  assert.equal(ran, true);
  assert.equal(result, 'reclaimed');
});

test('P0-3 R9-H2: dead-PID .session-reclaim.lock is reclaimed immediately and live-PID lock with retry succeeds on release', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-reclaim-pid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, '.session-reclaim.lock');
  await writeFile(lockPath, JSON.stringify({ pid: 2147483647, start: '999', started: Date.now() }));

  const deadResult = await withReclaimGuardForPath(lockPath, async () => 'ok-after-dead');
  assert.equal(deadResult, 'ok-after-dead');

  // Concurrent holder releases quickly; retry succeeds instead of aborting releaseLock
  let secondResult = null;
  await withReclaimGuardForPath(lockPath, async () => {
    const second = withReclaimGuardForPath(lockPath, async () => 'acquired-on-retry', { retries: 10, retryDelayMs: 15 });
    await new Promise(resolve => setTimeout(resolve, 40));
    secondResult = second;
  });
  assert.equal(await secondResult, 'acquired-on-retry');
});
