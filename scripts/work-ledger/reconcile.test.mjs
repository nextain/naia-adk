import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { atomicJson, ledgerPath, main as ledgerMain, readLedger, changeLedger, workAckEvent } from "./ledger.mjs";
import { reconcileRoleCards, reconcileRoles } from "./reconcile.mjs";

const NOW = Date.parse("2026-12-13T06:00:00.000Z");
const OLD_ISO = new Date(NOW - 600_000).toISOString();
const DUE_ISO = new Date(NOW + 3_600_000).toISOString();

async function makeTempLedger(t, role, items) {
  const root = await mkdtemp(path.join(tmpdir(), "p6-reconcile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".agents/work/ledger"), { recursive: true });
  await mkdir(path.join(root, ".agents/work/runs"), { recursive: true });
  await atomicJson(ledgerPath(root, role), {
    version: 1,
    role,
    report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
    items,
  });
  return root;
}

function baseCard(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    from: { channel: "ch-1", msg_id: "msg-100", quote: "do work" },
    due: DUE_ISO,
    created_at: OLD_ISO,
    status: "open",
    require_review: false,
    worker: {
      name: `w-${id}`,
      done_file: `.agents/work/runs/${id}.done`,
      result: `.agents/work/runs/${id}/RESULT.md`,
      unit: `adk-worker-${id}.service`,
      pid: 999999,
      start_token: "12345",
    },
    checked_at: null,
    note: "",
    ...overrides,
  };
}

test("R1: SIGKILL mid-worker / vanished unit transitions open -> interrupted (worker-vanished)", async (t) => {
  const root = await makeTempLedger(t, "dev", [baseCard("sigkill1")]);
  const res = await reconcileRoleCards({
    root,
    role: "dev",
    now: NOW,
    unitProbe: async () => ({ ok: true, loadState: "not-found", activeState: "inactive", subState: "dead" }),
    pidProbe: () => false,
  });
  assert.equal(res.changed.length, 1);
  assert.equal(res.changed[0].to, "interrupted");
  assert.equal(res.changed[0].reason, "worker-vanished");

  const ledger = await readLedger(root, "dev");
  const card = ledger.items[0];
  assert.equal(card.status, "interrupted");
  assert.equal(card.interrupted_reason, "worker-vanished");
  assert.ok(card.checkpoint?.step);
  assert.equal(card.lease, undefined);
});

test('NAIA_WORK_LEDGER_DIR keeps add, ack, reconcile and reconcile --all on the external ledger',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'external-ledger-root-'));
  const external=path.join(await mkdtemp(path.join(tmpdir(),'external-ledger-shared-')),'ledger');
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(path.dirname(external),{recursive:true,force:true});});
  const env={...process.env,NAIA_WORK_LEDGER_DIR:external};
  const config=path.join(root,'config/work-ledger.json');await mkdir(path.dirname(config),{recursive:true});
  await writeFile(config,JSON.stringify({roles:[{role:'dev',channels:[],human_ids:[]}]}));
  await ledgerMain(['add','--root',root,'--role','dev','--id','external-card','--title','external','--due',DUE_ISO,'--channel','channel','--msg-id','external-msg'],{env,now:NOW,unitProbe:async()=>({ok:true,activeState:'inactive',subState:'dead'}),pidProbe:()=>false});
  assert.equal((await readLedger(root,'dev',env)).items[0].id,'external-card');
  assert.equal(existsSync(path.join(root,'.agents/work/ledger/dev.json')),false);
  await workAckEvent({root,role:'dev',cardId:'external-card',eventKey:'work-0123456789abcdef',env,now:NOW});
  const acked=await readLedger(root,'dev',env);assert.equal(acked.items[0].status,'in_progress');
  assert.ok(acked.items[0].wake_receipts['work-0123456789abcdef']);
  await changeLedger(root,'dev',ledger=>{ledger.items.push(baseCard('orphaned',{status:'open',worker:null,lease:{holder_session:'s',acquired_at:new Date(NOW-7200000).toISOString(),heartbeat_at:new Date(NOW-3600000).toISOString(),ttl_sec:60}}));},env);
  const reconciled=await reconcileRoleCards({root,role:'dev',now:NOW+3_600_000,env});
  assert.equal(reconciled.changed.length,1);
  assert.equal((await readLedger(root,'dev',env)).items.find(card=>card.id==='orphaned').status,'interrupted');
  const all=await ledgerMain(['reconcile','--all','--root',root,'--config',config,'--dry-run'],{env,now:NOW+3_600_000});
  assert.equal(all.errors.length,0);
  assert.equal((await readLedger(root,'dev',env)).items.some(card=>card.id==='external-card'),true);
});

test('reconcile expires an in_progress lease after its TTL', async (t) => {
  const root = await makeTempLedger(t, "dev", [baseCard("lease-expiry", {
    status: "in_progress",
    worker: null,
    lease: { holder_session: "session", acquired_at: OLD_ISO, heartbeat_at: OLD_ISO, ttl_sec: 60 },
  })]);
  const result = await reconcileRoleCards({ root, role: "dev", now: NOW });
  assert.ok(result.changed.some((change) => change.reason === "lease-expired"));
  assert.equal((await readLedger(root, "dev")).items[0].status, "interrupted");
});

test("R2: systemd-run --collect TOCTOU race settles as done when done_file appears during probe", async (t) => {
  const root = await makeTempLedger(t, "dev", [baseCard("toctou1")]);
  const resultDir = path.join(root, ".agents/work/runs/toctou1");
  await mkdir(resultDir, { recursive: true });
  await writeFile(path.join(resultDir, "RESULT.md"), "# RESULT\nAll tests passed.\n");

  const res = await reconcileRoleCards({
    root,
    role: "dev",
    now: NOW,
    unitProbe: async () => {
      // Worker writes done_file while systemctl probe is in flight, then systemd collects unit!
      await writeFile(path.join(root, ".agents/work/runs/toctou1.done"), "0\n");
      return { ok: true, loadState: "not-found", activeState: "inactive", subState: "dead" };
    },
    pidProbe: () => false,
  });
  assert.equal(res.changed.length, 1);
  assert.equal(res.changed[0].to, "done");

  const ledger = await readLedger(root, "dev");
  assert.equal(ledger.items[0].status, "done");
});

test("R3: active worker protection leaves open card untouched when unit active or PID alive", async (t) => {
  const root = await makeTempLedger(t, "dev", [
    baseCard("live-unit"),
    baseCard("live-pid", {
      worker: {
        name: "w-pid",
        done_file: ".agents/work/runs/live-pid.done",
        result: ".agents/work/runs/live-pid/RESULT.md",
        pid: 4242,
      },
    }),
  ]);
  const res = await reconcileRoleCards({
    root,
    role: "dev",
    now: NOW,
    unitProbe: async (unit) =>
      unit === "adk-worker-live-unit.service"
        ? { ok: true, loadState: "loaded", activeState: "active", subState: "running" }
        : { ok: true, loadState: "not-found", activeState: "inactive", subState: "dead" },
    pidProbe: (pid) => pid === 4242,
  });
  assert.equal(res.changed.length, 0);
  const ledger = await readLedger(root, "dev");
  assert.equal(ledger.items[0].status, "open");
  assert.equal(ledger.items[1].status, "open");
});

test("R4: done_file exit parsing (plain, kv, space-separated, JSON) handles timeout, nonzero, and clean exit", async (t) => {
  const root = await makeTempLedger(t, "dev", [
    baseCard("t1"),
    baseCard("t2"),
    baseCard("t3"),
    baseCard("t4"),
    baseCard("t5"),
    baseCard("t6"),
    baseCard("t7"),
  ]);
  await writeFile(path.join(root, ".agents/work/runs/t1.done"), "124\n");
  await writeFile(path.join(root, ".agents/work/runs/t2.done"), "exit=124\n");
  await writeFile(path.join(root, ".agents/work/runs/t3.done"), JSON.stringify({ exit: 124 }));
  await writeFile(path.join(root, ".agents/work/runs/t4.done"), "exit 124\n");
  await writeFile(path.join(root, ".agents/work/runs/t5.done"), "exit 1\n");
  await writeFile(path.join(root, ".agents/work/runs/t6.done"), "exit 0\n");
  await mkdir(path.join(root, ".agents/work/runs/t6"), { recursive: true });
  await writeFile(path.join(root, ".agents/work/runs/t6/RESULT.md"), "# RESULT\nCompleted via space-form exit.\n");
  await writeFile(path.join(root, ".agents/work/runs/t7.done"), "exit 90 killed\n");

  const res = await reconcileRoleCards({ root, role: "dev", now: NOW });
  assert.equal(res.changed.length, 7);
  const ledger = await readLedger(root, "dev");
  const byId = Object.fromEntries(ledger.items.map((c) => [c.id, c]));

  for (const id of ["t1", "t2", "t3", "t4"]) {
    assert.equal(byId[id].status, "interrupted");
    assert.equal(byId[id].interrupted_reason, "worker-timeout");
    assert.equal(byId[id].interrupted_exit, 124);
  }
  assert.equal(byId["t5"].status, "interrupted");
  assert.equal(byId["t5"].interrupted_reason, "worker-exit-nonzero");
  assert.equal(byId["t5"].interrupted_exit, 1);

  assert.equal(byId["t6"].status, "done");

  assert.equal(byId["t7"].status, "interrupted");
  assert.equal(byId["t7"].interrupted_reason, "worker-exit-nonzero");
  assert.equal(byId["t7"].interrupted_exit, 90);
});

test("R5: clean completion (exit 0) handles non-gated -> done, review-gated -> review_pending, missing/unmarked -> interrupted", async (t) => {
  const root = await makeTempLedger(t, "dev", [
    baseCard("ok-done"),
    baseCard("ok-review", { review_gated: true }),
    baseCard("bad-missing"),
    baseCard("bad-unmarked"),
  ]);
  for (const id of ["ok-done", "ok-review", "bad-missing", "bad-unmarked"]) {
    await writeFile(path.join(root, `.agents/work/runs/${id}.done`), "0\n");
  }
  await mkdir(path.join(root, ".agents/work/runs/ok-done"), { recursive: true });
  await writeFile(path.join(root, ".agents/work/runs/ok-done/RESULT.md"), "# RESULT\nDone cleanly.\n");
  await mkdir(path.join(root, ".agents/work/runs/ok-review"), { recursive: true });
  await writeFile(path.join(root, ".agents/work/runs/ok-review/RESULT.md"), "STATUS: COMPLETE\nReady for review.\n");
  await mkdir(path.join(root, ".agents/work/runs/bad-unmarked"), { recursive: true });
  await writeFile(path.join(root, ".agents/work/runs/bad-unmarked/RESULT.md"), "just some partial scratch notes\n");

  const res = await reconcileRoleCards({ root, role: "dev", now: NOW });
  assert.equal(res.changed.length, 4);

  const ledger = await readLedger(root, "dev");
  const byId = Object.fromEntries(ledger.items.map((c) => [c.id, c]));
  assert.equal(byId["ok-done"].status, "done");
  assert.equal(byId["ok-review"].status, "review_pending");
  assert.equal(byId["bad-missing"].status, "interrupted");
  assert.equal(byId["bad-missing"].interrupted_reason, "result-incomplete");
  assert.equal(byId["bad-unmarked"].status, "interrupted");
  assert.equal(byId["bad-unmarked"].interrupted_reason, "result-incomplete");
});

test("P0 receipt invalidation keeps reconciled worker card in review_pending", async (t) => {
  const root = await makeTempLedger(t, "dev", [baseCard("p0-stale", {
    status: "open", card_kind: "task_worker", require_review: true, completion_scope: "p0", current_attempt_id: 1,
  })]);
  await writeFile(path.join(root, ".agents/work/runs/p0-stale.done"), "exit 0\n");
  await mkdir(path.join(root, ".agents/work/runs/p0-stale"), { recursive: true });
  await writeFile(path.join(root, ".agents/work/runs/p0-stale/RESULT.md"), "# RESULT\nCompleted cleanly.\n");
  const { receiptKeyFor, receiptPathFor } = await import("./ledger.mjs");
  const ledgerDir = path.join(root, ".agents/work/ledger");
  const receiptFile = receiptPathFor(ledgerDir, "dev", receiptKeyFor("dev", "p0-stale", "1"));
  await mkdir(path.dirname(receiptFile), { recursive: true });
  await writeFile(receiptFile, JSON.stringify({ schema: 2, role: "dev", card_id: "p0-stale", attempt_id: 1, scope_mode: "p0", verdict: "PASS", reviewed_sha: "a".repeat(40), origin_sha256: "b".repeat(64), verified_at: new Date().toISOString(), approval_channel_id: "c", approval_message_id: "m" }));
  const result = await reconcileRoleCards({
    root, role: "dev", now: NOW,
    verifyLiveP0Approval: async () => { throw new Error("APPROVAL_STALE_OR_INVALIDATED"); },
    unitProbe: async () => ({ ok: true, loadState: "not-found", activeState: "inactive", subState: "dead" }),
    pidProbe: () => false,
  });
  assert.equal(result.changed[0].to, "review_pending");
  assert.equal((await readLedger(root, "dev")).items[0].status, "review_pending");
});

test("R6: superseded worker drops; human card with PAUSED.md alone interrupts", async (t) => {
  const root = await makeTempLedger(t, "dev", [
    baseCard("replacement", { worker: null }),
    baseCard("old-superseded", { superseded_by: "replacement" }),
    baseCard("human-paused", { from: { channel: "ch-1", msg_id: "999111", quote: "fix it" } }),
    baseCard("auto-paused", { from: { channel: "ch-1", msg_id: "self-auto", quote: "auto" } }),
  ]);
  for (const id of ["old-superseded", "human-paused", "auto-paused"]) {
    await mkdir(path.join(root, `.agents/work/runs/${id}`), { recursive: true });
    await writeFile(path.join(root, `.agents/work/runs/${id}/PAUSED.md`), "paused\n");
  }

  const res = await reconcileRoleCards({
    root,
    role: "dev",
    now: NOW,
    unitProbe: async () => ({ ok: true, loadState: "not-found", activeState: "inactive", subState: "dead" }),
    pidProbe: () => false,
  });
  assert.equal(res.changed.length, 3);
  const ledger = await readLedger(root, "dev");
  const byId = Object.fromEntries(ledger.items.map((c) => [c.id, c]));
  assert.equal(byId["old-superseded"].status, "dropped");
  assert.equal(byId["human-paused"].status, "interrupted");
  assert.equal(byId["human-paused"].interrupted_reason, "worker-paused");
  assert.equal(byId["auto-paused"].status, "dropped");
});

test("R7: idempotency, terminal monotonicity, probe error fail-closed, and corrupt JSON fail-closed", async (t) => {
  const root = await makeTempLedger(t, "dev", [
    baseCard("c1"),
    baseCard("already-done", { status: "done", completed_at: OLD_ISO, checked_at: OLD_ISO }),
    baseCard("already-dropped", { status: "dropped", checked_at: OLD_ISO }),
  ]);
  await writeFile(path.join(root, ".agents/work/runs/c1.done"), "1\n");

  // 1st pass
  const pass1 = await reconcileRoleCards({ root, role: "dev", now: NOW });
  assert.equal(pass1.changed.length, 1);
  // 2nd pass: 0 mutations
  const pass2 = await reconcileRoleCards({ root, role: "dev", now: NOW + 60_000 });
  assert.equal(pass2.changed.length, 0);

  // Terminal cards never mutated
  const ledger = await readLedger(root, "dev");
  assert.equal(ledger.items.find((i) => i.id === "already-done").status, "done");
  assert.equal(ledger.items.find((i) => i.id === "already-dropped").status, "dropped");

  // Probe error (ok: false) -> fail-closed (no mutation, recorded in errors)
  const rootErr = await makeTempLedger(t, "ops", [baseCard("probe-fail")]);
  const resErr = await reconcileRoleCards({
    root: rootErr,
    role: "ops",
    now: NOW,
    unitProbe: async () => ({ ok: false, error: "Failed to connect to bus" }),
    pidProbe: () => false,
  });
  assert.equal(resErr.changed.length, 0);
  assert.equal(resErr.errors.length, 1);
  assert.equal((await readLedger(rootErr, "ops")).items[0].status, "open");

  // Corrupt JSON -> fail-closed (not overwritten, errors populated via CLI reconcile --all)
  const corruptPath = ledgerPath(rootErr, "broken");
  await writeFile(corruptPath, "{not valid json", "utf8");
  const cliRes = await ledgerMain(["reconcile", "--all", "--root", rootErr], {
    now: NOW,
    unitProbe: async () => ({ ok: true, loadState: "loaded", activeState: "active", subState: "running" }),
    pidProbe: () => true,
  });
  assert.ok(cliRes.errors.some((e) => e.startsWith("broken:")));
});
