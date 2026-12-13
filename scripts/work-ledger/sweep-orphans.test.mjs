import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { atomicJson, ledgerPath, main as ledgerMain, readLedger } from "./ledger.mjs";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const OLD_10D = new Date(NOW - 10 * 24 * 3600_000).toISOString();
const OLD_3D = new Date(NOW - 3 * 24 * 3600_000).toISOString();
const RECENT_2H = new Date(NOW - 2 * 3600_000).toISOString();
const FUTURE_DUE = new Date(NOW + 24 * 3600_000).toISOString();

test("R10: sweep-orphans --dry-run makes zero writes; --apply backs up atomically and enforces all safety shields", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "p6-sweep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".agents/work/ledger"), { recursive: true });

  const initialLedger = {
    version: 1,
    role: "dev",
    report: { every_min: 0, channel: "", last_msg_id: null, last_at: null },
    items: [
      // 1. Active worker shield (old, but live unit -> MUST KEEP)
      {
        id: "active-worker",
        title: "Running worker",
        from: { channel: "ch-1", msg_id: "self-1", quote: "" },
        due: OLD_10D,
        created_at: OLD_10D,
        status: "open",
        worker: {
          name: "w-live",
          done_file: ".agents/work/runs/live.done",
          result: ".agents/work/runs/live/RESULT.md",
          unit: "adk-worker-live.service",
        },
        checked_at: null,
        note: "",
      },
      // 2. Unexpired lease shield (old, but fresh heartbeat -> MUST KEEP)
      {
        id: "leased-card",
        title: "Leased card",
        from: { channel: "ch-1", msg_id: "self-2", quote: "" },
        due: OLD_10D,
        created_at: OLD_10D,
        status: "open",
        worker: null,
        lease: {
          holder_session: "sess-live",
          acquired_at: OLD_3D,
          heartbeat_at: new Date(NOW - 60_000).toISOString(),
          ttl_sec: 1800,
          expired_at: null,
        },
        checked_at: null,
        note: "",
      },
      // 3. Recent <24h card matching noise text -> MUST KEEP (recency shield)
      {
        id: "recent-noise",
        title: "PLAN-999",
        from: { channel: "ch-1", msg_id: "m-recent", quote: "PLAN-999" },
        due: FUTURE_DUE,
        created_at: RECENT_2H,
        status: "open",
        worker: null,
        checked_at: null,
        note: "",
      },
      // 4. Old (>24h) approval-code noise -> DROP_NOISE
      {
        id: "old-noise",
        title: "PLAN-123 STEP-2",
        from: { channel: "ch-1", msg_id: "m-noise", quote: "PLAN-123 STEP-2" },
        due: FUTURE_DUE,
        created_at: OLD_3D,
        status: "open",
        worker: null,
        checked_at: null,
        note: "",
      },
      // 5. Dead worker without done_file -> INTERRUPT_DEAD_WORKER
      {
        id: "dead-worker",
        title: "Crashed worker",
        from: { channel: "ch-1", msg_id: "m-dead", quote: "run build" },
        due: FUTURE_DUE,
        created_at: OLD_3D,
        status: "open",
        worker: {
          name: "w-dead",
          done_file: ".agents/work/runs/dead.done",
          result: ".agents/work/runs/dead/RESULT.md",
          unit: "adk-worker-dead.service",
        },
        checked_at: null,
        note: "",
      },
      // 6. Stale >7d non-human card -> STALE_OVERDUE -> dropped
      {
        id: "stale-auto",
        title: "Old automated check",
        from: { channel: "ch-1", msg_id: "self-old", quote: "run nightly check" },
        due: OLD_10D,
        created_at: OLD_10D,
        status: "open",
        worker: null,
        checked_at: null,
        note: "",
      },
      // 7. Stale >7d human-originated card -> STALE_OVERDUE -> interrupted (never silently dropped)
      {
        id: "stale-human",
        title: "Human directive older than 7d",
        from: { channel: "ch-1", msg_id: "99887766", quote: "배포 스크립트 점검해줘" },
        due: OLD_10D,
        created_at: OLD_10D,
        status: "open",
        worker: null,
        checked_at: null,
        note: "",
      },
      // 8. in_progress card (even old/overdue) -> KEEP_ACTIVE shield
      {
        id: "in-progress-card",
        title: "Actively executing in_progress task",
        from: { channel: "ch-1", msg_id: "self-inprog", quote: "PLAN-000" },
        due: OLD_10D,
        created_at: OLD_10D,
        status: "in_progress",
        worker: null,
        checked_at: null,
        note: "",
      },
    ],
  };

  const file = ledgerPath(root, "dev");
  await atomicJson(file, initialLedger);
  const rawBefore = await readFile(file, "utf8");

  const unitProbe = async (unit) =>
    unit === "adk-worker-live.service"
      ? { ok: true, loadState: "loaded", activeState: "active", subState: "running" }
      : { ok: true, loadState: "not-found", activeState: "inactive", subState: "dead" };
  const pidProbe = () => false;

  // Default (no --apply) -> --dry-run, zero writes
  const dryRes = await ledgerMain(["sweep-orphans", "--all", "--root", root], {
    now: NOW,
    unitProbe,
    pidProbe,
  });
  assert.equal(dryRes.dry, true);
  assert.equal(dryRes.backups.length, 0);
  assert.equal(dryRes.reportPath, null);
  assert.equal(dryRes.changed.length, 4);
  const dryInProgAction = dryRes.actions.find((a) => a.id === "in-progress-card");
  assert.deepEqual(dryInProgAction, {
    role: "dev",
    id: "in-progress-card",
    classification: "KEEP_ACTIVE",
    reason: "in_progress",
  });
  assert.equal(await readFile(file, "utf8"), rawBefore, "dry-run must make zero writes");

  // --apply -> writes atomic backup + report, applies exact transitions
  const applyRes = await ledgerMain(["sweep-orphans", "--all", "--apply", "--root", root], {
    now: NOW,
    unitProbe,
    pidProbe,
  });
  assert.equal(applyRes.dry, false);
  assert.equal(applyRes.backups.length, 1);
  assert.ok((await stat(applyRes.backups[0])).size > 0);
  assert.ok(applyRes.reportPath && (await stat(applyRes.reportPath)).size > 0);

  const after = await readLedger(root, "dev");
  const byId = Object.fromEntries(after.items.map((c) => [c.id, c]));
  assert.equal(byId["active-worker"].status, "open");
  assert.equal(byId["leased-card"].status, "open");
  assert.equal(byId["recent-noise"].status, "open");
  assert.equal(byId["old-noise"].status, "dropped");
  assert.equal(byId["dead-worker"].status, "interrupted");
  assert.equal(byId["stale-auto"].status, "dropped");
  assert.equal(byId["stale-human"].status, "interrupted");
  assert.equal(byId["stale-human"].interrupted_reason, "stale-overdue");
  assert.equal(byId["in-progress-card"].status, "in_progress");
  assert.deepEqual(
    applyRes.actions.find((a) => a.id === "in-progress-card"),
    { role: "dev", id: "in-progress-card", classification: "KEEP_ACTIVE", reason: "in_progress" },
  );
});
