#!/usr/bin/env node
/**
 * pipeline-ack-fail.mjs - session-persistent ACK for pipeline failure wakes.
 *
 * Records `<NAIA_WORK_LEDGER_DIR>/wake-received/<role>/<fail_wake_key>.acked.json`
 * under `withLock()` with an atomic `0660` write. Replays are idempotent:
 * when the ACK already exists the existing receipt is returned
 * (`{ status: 'existing' }`) and no duplicate processing happens.
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, withLock } from './pipeline-core.mjs';

export const FAIL_WAKE_RE = /^\d{17}-pf-[0-9a-f]{16}-route-[a-z0-9_-]+\.md$/;

/** Resolve the ledger dir (explicit arg wins, then env, then cwd default). */
export function resolveLedgerDir(explicit = null) {
  return explicit ?? process.env.NAIA_WORK_LEDGER_DIR ?? path.resolve('work-ledger');
}

/**
 * Record one failure-wake ACK. Returns `{ status: 'recorded'|'existing', ack }`.
 * Throws `ACK_INVALID_KEY` for malformed wake keys.
 */
export function ackFail({ ledgerDir, role, failWakeKey, failWakeFile, workId }) {
  if (!/^[A-Za-z0-9_-]+$/.test(role ?? '')) throw Object.assign(new Error('bad role'), { code: 'ACK_INVALID_ROLE' });
  if (!/^pf-[0-9a-f]{16}$/.test(failWakeKey ?? '')) {
    throw Object.assign(new Error(`bad fail wake key: ${failWakeKey}`), { code: 'ACK_INVALID_KEY' });
  }
  const dir = path.join(resolveLedgerDir(ledgerDir), 'wake-received', role);
  fs.mkdirSync(dir, { recursive: true });
  const ackPath = path.join(dir, `${failWakeKey}.acked.json`);
  return withLock(`${ackPath}.lock`, () => {
    if (fs.existsSync(ackPath)) {
      const ack = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
      return { status: 'existing', ack };
    }
    const ack = {
      schema: 2,
      fail_wake_key: failWakeKey,
      fail_wake_file: failWakeFile,
      work_id: workId,
      role,
      acked_at: new Date().toISOString(),
    };
    atomicWriteJson(ackPath, ack, { mode: 0o660 });
    fs.chmodSync(ackPath, 0o660);
    return { status: 'recorded', ack };
  });
}

const isMain = process.argv[1] != null && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  const [, , role, failWakeKey, ...rest] = process.argv;
  const getFlag = (name) => {
    const i = rest.indexOf(name);
    return i === -1 ? null : rest[i + 1] ?? null;
  };
  const failWakeFile = getFlag('--file');
  const workId = getFlag('--work') ?? 'unknown';
  const ledgerDir = getFlag('--ledger-dir');
  if (!role || !failWakeKey || !failWakeFile) {
    console.error('usage: pipeline-ack-fail.mjs <role> <fail_wake_key> --file <fail_wake_file> [--work <work_id>] [--ledger-dir <dir>]');
    process.exit(2);
  }
  if (!FAIL_WAKE_RE.test(failWakeFile)) {
    console.error('result: failed code=ACK_INVALID_FILE');
    process.exit(1);
  }
  try {
    const { status } = ackFail({ ledgerDir, role, failWakeKey, failWakeFile, workId });
    console.log(`result: done status=${status} key=${failWakeKey}`);
  } catch (err) {
    console.error(`result: failed code=${err?.code ?? 'ACK_FAILED'}`);
    process.exit(1);
  }
}
