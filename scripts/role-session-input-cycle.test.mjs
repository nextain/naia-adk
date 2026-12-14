import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beginRegistration, observeRegistration, resolveRegistration } from './lib/role-session-registration.mjs';
import { main as inputMain } from './role-session-input.mjs';
import { payloadHash } from './lib/role-session-input.mjs';

// Same-config cycle: fresh launch discovers B -> process exits -> `resume B`
// rebinds the same lease -> `probe` reports ready -> the pump's per-try
// delivery key submits once (`submitted_ack`).
const THREAD_B = '44444444-5555-4666-8777-888888888888';

test('same-config fresh B, exit, resume B, probe ready, submitted_ack', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'role-cycle-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin', 'codex');
  const profile = {
    pane_id: 'w2:p9',
    session: { kind: 'codex-jsonl', thread_id: '11111111-2222-4333-8444-555555555555', cwd: dir, native_path: path.join(dir, 'native.jsonl') },
    registration: {
      state_dir: path.join(dir, 'state'), uid: 1000,
      frontend_executable: bin, launcher_executable: '/bin/bash', node_entry: path.join(dir, 'bin', 'codex.js'),
      backend: { kind: 'embedded' }, allow_new_thread: true, sessions_root: path.join(dir, 'sessions'),
    },
  };
  const nativePath = path.join(dir, 'sessions', `rollout-7-${THREAD_B}.jsonl`);
  const records = new Map(), processes = new Map();
  const launcher = { pid: 20, start: '200', uid: 1000, cwd: dir, exe: '/bin/bash', argv: ['bash', 'role-start.sh'], files: [] };
  processes.set(20, launcher);
  let locked = false, generation = 0;
  const store = {
    async lock(fn) { if (locked) return null; locked = true; try { return await fn(this); } finally { locked = false; } },
    async read(name) { return structuredClone(records.get(name) ?? null); },
    async write(name, value) { records.set(name, structuredClone(value)); },
  };
  const freshArgv = [bin, '-m', 'configured-model'];
  const resumeArgv = [bin, '-m', 'configured-model', 'resume', THREAD_B];
  const regDeps = {
    store: async () => store, bootId: async () => 'boot-a', uuid: () => `launch-${++generation}`, now: () => 1,
    realpath: async value => value,
    discoverNative: async () => [{ id: THREAD_B, path: nativePath, cwd: dir, file_id: '4:70' }],
    process: async pid => structuredClone(processes.get(pid) ?? null),
    children: async pid => structuredClone([...processes.values()].filter(p => p.ppid === pid)),
    native: async (_profile, opts) => ({ id: opts?.threadId, cwd: dir, path: opts?.nativePath, file_id: '4:70' }),
  };
  const runFrontend = (argv, start = '200') => {
    processes.set(20, { ...launcher, pid: 20, ppid: 1, start, exe: bin, argv: [...argv], files: ['4:70'] });
  };

  // Fresh launch: no resume anywhere, the new rollout is discovered.
  const one = await beginRegistration({ role: 'writer', profile, launcherPid: 20, argv: freshArgv }, regDeps);
  assert.equal(one.code, 0);
  assert.equal(one.intent.target_thread_id, null);
  runFrontend(freshArgv);
  assert.equal((await observeRegistration({ role: 'writer', profile, launchId: one.intent.launch_id }, regDeps)).code, 0);
  const first = await resolveRegistration({ role: 'writer', profile }, regDeps);
  assert.equal(first.code, 0);
  assert.equal(first.session.thread_id, THREAD_B);
  assert.equal(first.session.native_path, nativePath);

  // Exit, then restart on the same config with `resume B`.
  processes.set(20, { ...launcher, start: '300' });
  const two = await beginRegistration({ role: 'writer', profile, launcherPid: 20, argv: resumeArgv }, regDeps);
  assert.equal(two.code, 0, 'the owner lease re-admits its own thread id');
  assert.equal(two.intent.target_thread_id, THREAD_B);
  runFrontend(resumeArgv, '300');
  assert.equal((await observeRegistration({ role: 'writer', profile, launchId: two.intent.launch_id }, regDeps)).code, 0);
  const second = await resolveRegistration({ role: 'writer', profile }, regDeps);
  assert.equal(second.code, 0);
  assert.equal(second.session.thread_id, THREAD_B);
  assert.equal(second.session.native_path, nativePath);

  // Probe and submit through the session input receiver on that session.
  const config = path.join(dir, 'config.json');
  await fs.writeFile(config, JSON.stringify({
    state_dir: dir,
    roles: { writer: { pane_id: 'w2:p6', session: { kind: 'codex-jsonl', thread_id: THREAD_B, cwd: dir, native_path: nativePath, pid: 20, process_start: '300' } } },
  }));
  let submitted = 0;
  const snap = ack => ({
    thread_id: THREAD_B, cwd: dir, process_cwd: dir, process_start: '300',
    file_id: '4:70', byte_size: 120, bytes_read: 10, next_cursor: { offset: 120 }, state: 'idle', ...(ack ? { ack } : {}),
  });
  const inputDeps = {
    now: () => 0,
    sleep: async () => {},
    registration: async () => ({ code: 0, session: second.session, lease: second.lease }),
    inspect: async () => ({ foreground: [{ pid: 20, argv: [bin, '-m', 'configured-model', 'resume', THREAD_B] }], processes: [], screen: '› Ask Codex to do anything' }),
    native: async (session, hash) => ({ ...snap(submitted ? { offset: 120, thread_id: THREAD_B, payload_sha256: hash } : null),
      thread_id: session.thread_id, process_start: session.process_start, process_cwd: dir, cwd: dir }),
    submit: async () => { submitted++; },
  };
  assert.equal(await inputMain(['probe', '--config', config, '--role', 'writer'], inputDeps, {}), 0);
  const input = path.join(dir, 'input.txt');
  await fs.writeFile(input, 'cycle payload');
  const deliveryKey = 'work-cycle-try-1';
  assert.equal(await inputMain(['--config', config, '--role', 'writer', '--file', input], inputDeps, { NAIA_WAKE_DELIVERY_KEY: deliveryKey }), 0);
  assert.equal(submitted, 1);
  const { createHash } = await import('node:crypto');
  const saved = JSON.parse(await fs.readFile(
    path.join(dir, 'role-input', `writer-${createHash('sha256').update(deliveryKey).digest('hex')}.json`), 'utf8'));
  assert.equal(saved.source_key, deliveryKey);
  assert.equal(saved.status, 'accepted');
  assert.equal(saved.thread_id, THREAD_B);
});
